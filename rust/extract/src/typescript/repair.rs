//! A repair of one misreading of tree-sitter-typescript 0.23 (trustmybot/tmb#247): a member of an
//! interface or object type that starts with `<` on its own line, a generic call signature, is read
//! as the type arguments of the type that ends the line before. The repair writes a `;` over the
//! space before each such `<`, the same length, so every line and column stays where it was, and is
//! kept only when the file then parses with fewer errors.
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
    let Some(fixed) = repaired_text(&src, tree.root_node()) else {
        return Ok((tree, src));
    };
    match tree16::parse(parser, rel_path, &fixed, &[]) {
        Ok(second) if parse_errors(second.root_node()) < parse_errors(tree.root_node()) => {
            Ok((second, fixed))
        }
        _ => Ok((tree, src)),
    }
}
