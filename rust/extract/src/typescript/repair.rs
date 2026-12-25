//! Repairs of two misreadings of tree-sitter-typescript 0.23. A member of an interface or object type
//! that starts with `<` on its own line, a generic call signature, is read as the type arguments of
//! the type that ends the line before (trustmybot/tmb#247): the repair writes a `;` over the space
//! before each such `<`. A member named as a modifier, `abstract() {}`, is read as the modifier of a
//! member with no name, which loses the members after it: the repair writes a plain name of the same
//! length over it. Every line and column stays where it was, the names are read from the file's own
//! text, and a repair is kept only when the file then parses with fewer errors.
use tree_sitter::{Node, Parser, Point, Tree};

use crate::tree16::{self, Source16, children};

/// The number of error and missing nodes of a tree (`parseErrors`).
pub fn parse_errors(root: Node<'_>) -> usize {
    if !root.has_error() {
        return 0;
    }
    let own = usize::from(root.is_error() || root.is_missing());
    own + children(root).into_iter().map(parse_errors).sum::<usize>()
}

/// Whether a node or one around it is an error (`insideError`).
fn inside_error(node: Option<Node<'_>>) -> bool {
    let mut at = node;
    while let Some(n) = at {
        if n.is_error() {
            return true;
        }
        at = n.parent();
    }
    false
}

/// Whether the `<` at `row` and `column` (UTF-16 code units) is read as type arguments or lies in
/// an error (`misread`).
fn misread(root: Node<'_>, row: usize, column: usize) -> bool {
    let point = Point::new(row, column * 2);
    let Some(node) = root.descendant_for_point_range(point, point) else {
        return false;
    };
    let parent = node.parent();
    if node.kind() == "<"
        && parent.is_some_and(|p| p.kind() == "type_arguments")
        && parent
            .and_then(|p| p.parent())
            .is_some_and(|g| g.kind() == "generic_type")
    {
        return true;
    }
    inside_error(Some(node))
}

/// The modifiers of a member the grammar never takes for a member's name.
const NAMING_MODIFIERS: [&str; 5] = ["abstract", "accessor", "private", "protected", "public"];

/// Each word of `NAMING_MODIFIERS` that what follows shows to be a name, by its place in the text and
/// its length: a modifier is followed by the member's name, never by its parameters, its type or its
/// value.
fn modifier_names(src: &Source16) -> Vec<(usize, usize)> {
    let text = &src.units;
    let is = |unit: Option<&u16>, of: &[u8]| {
        unit.is_some_and(|u| u8::try_from(*u).is_ok_and(|u| of.contains(&u)))
    };
    let in_word = |unit: Option<&u16>| {
        unit.is_some_and(|&u| {
            u > 0x7f
                || u8::try_from(u)
                    .is_ok_and(|u| u.is_ascii_alphanumeric() || matches!(u, b'_' | b'$' | b'#'))
        })
    };
    let mut names = Vec::new();
    for word in NAMING_MODIFIERS {
        let units: Vec<u16> = word.encode_utf16().collect();
        for at in 0..(text.len() + 1).saturating_sub(units.len()) {
            let end = at + units.len();
            if text[at..end] != units[..]
                || in_word(text.get(end))
                || at > 0 && in_word(text.get(at - 1))
            {
                continue;
            }
            let next = (end..text.len()).find(|&i| !is(text.get(i), b" \t\r\n"));
            if is(next.and_then(|i| text.get(i)), b"(<?!:=;") {
                names.push((at, units.len()));
            }
        }
    }
    names
}

/// The text with a `;` written over the space before each `<` that starts an indented line and is
/// misread, `/^([ \t]+)<(?![/=<])/`; `None` when there is none (`repairedText`).
fn repaired_text(src: &Source16, root: Node<'_>) -> Option<Source16> {
    let mut units = src.units.clone();
    let mut changed = false;
    let mut line_start = 0;
    for (row, line) in src.units.split(|&u| u == u16::from(b'\n')).enumerate() {
        let start = line_start;
        line_start += line.len() + 1;
        let lead = line
            .iter()
            .take_while(|&&u| u == u16::from(b' ') || u == u16::from(b'\t'))
            .count();
        let opens = lead > 0 && line.get(lead) == Some(&u16::from(b'<'));
        let next = line.get(lead + 1).copied();
        let excluded = (*b"/=<").map(u16::from);
        if opens && !next.is_some_and(|u| excluded.contains(&u)) && misread(root, row, lead) {
            units[start + lead - 1] = u16::from(b';');
            changed = true;
        }
    }
    changed.then_some(Source16 { units })
}

/// The tree of a file, repaired as above when that leaves fewer errors, with the text it was
/// parsed from (`parseRepaired`).
pub fn parse_repaired(
    parser: &mut Parser,
    rel_path: &str,
    src: Source16,
) -> Result<(Tree, Source16), String> {
    let tree = tree16::parse(parser, rel_path, &src, &[])?;
    if !tree.root_node().has_error() {
        return Ok((tree, src));
    }
    let mut best = (tree, src);
    let names = modifier_names(&best.1);
    if !names.is_empty() {
        let mut units = best.1.units.clone();
        for (at, length) in names {
            units[at..at + length].fill(u16::from(b'_'));
        }
        if let Some(tree) = fewer_errors(parser, rel_path, &best.0, &Source16 { units }) {
            best.0 = tree;
        }
    }
    if let Some(fixed) = repaired_text(&best.1, best.0.root_node()) {
        let mut units = fixed.units.clone();
        for (at, length) in modifier_names(&fixed) {
            units[at..at + length].fill(u16::from(b'_'));
        }
        if let Some(tree) = fewer_errors(parser, rel_path, &best.0, &Source16 { units }) {
            best = (tree, fixed);
        }
    }
    Ok(best)
}

/// The tree of `text` when it has fewer errors than `tree`.
fn fewer_errors(parser: &mut Parser, rel_path: &str, tree: &Tree, text: &Source16) -> Option<Tree> {
    tree16::parse(parser, rel_path, text, &[])
        .ok()
        .filter(|second| parse_errors(second.root_node()) < parse_errors(tree.root_node()))
}
