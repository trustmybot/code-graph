//! src/languages/bash/repair.ts: repairs of two gaps of tree-sitter-bash 0.25 (trustmybot/tmb#141),
//! and the heads of the functions whose body still does not parse.
//!
//! bash takes any compound command as a function's body, but the grammar takes only `{ }`, `( )`,
//! `[[ ]]`, `(( ))` and `if`; a head followed by `for`, `select`, `while`, `until` or `case` is left
//! out of the text tree-sitter reads, so the body parses as the command it is. A case pattern whose
//! scanner swallowed an opening quote has the blanks up to the closing quote left out the same way.
//! The repaired tree is kept only when it has no more errors than the first.
use std::collections::HashSet;

use tree_sitter::{Node, Parser, Tree};

use crate::js::is_space;
use crate::tree16::{
    self, Point16, Range16, Source16, children, end, end_point, start, start_point,
};

/// A function definition whose body the grammar does not take: its name, where it starts, and
/// where its body starts.
#[derive(Debug, Clone)]
pub struct Head {
    pub name: String,
    pub start_index: usize,
    pub start: Point16,
    pub body_start: usize,
    pub body_point: Point16,
}

const BODY_KEYWORDS: [&str; 5] = ["for", "select", "while", "until", "case"];
// bash's reserved words (Bash Reference Manual, "Reserved Words"), which no function head starts with.
const RESERVED: [&str; 22] = [
    "if", "then", "elif", "else", "fi", "time", "for", "in", "until", "while", "do", "done",
    "case", "esac", "coproc", "select", "function", "{", "}", "[[", "]]", "!",
];
// The tokens after which a new command starts on the same line (Bash Reference Manual, "Lists of
// Commands", "Compound Commands"); a token on an earlier line ends the command before it too.
const COMMAND_START: [&str; 18] = [
    ";", ";;", ";&", ";;&", "&", "&&", "||", "|", "|&", "{", "(", "`", "$(", "do", "then", "else",
    "elif", "!",
];

/// A word with no quote, expansion or operator in it, as a function name is written.
fn is_function_name(text: &str) -> bool {
    !text.is_empty()
        && !text
            .chars()
            .any(|c| is_space(c) || "$`'\"\\;&|<>(){}".contains(c))
}

/// A leaf of the tree, with its text and whether it lies in an error.
struct Token<'t> {
    node: Node<'t>,
    text: String,
    in_error: bool,
}

/// The tree's tokens in order, comments and zero-width ones left out.
fn tokens<'t>(node: Node<'t>, in_error: bool, src: &Source16, out: &mut Vec<Token<'t>>) {
    let err = in_error || node.is_error() || node.is_missing();
    if node.child_count() == 0 {
        if node.kind() != "comment" && end(node) > start(node) {
            out.push(Token {
                node,
                text: src.text(node),
                in_error: err,
            });
        }
    } else {
        for child in children(node) {
            tokens(child, err, src, out);
        }
    }
}

fn all_tokens<'t>(root: Node<'t>, src: &Source16) -> Vec<Token<'t>> {
    let mut out = Vec::new();
    tokens(root, false, src, &mut out);
    out
}

fn error_count(node: Node<'_>) -> usize {
    if !node.has_error() {
        return 0;
    }
    let own = usize::from(node.is_error() || node.is_missing());
    own + children(node).into_iter().map(error_count).sum::<usize>()
}

fn at<'a, 't>(toks: &'a [Token<'t>], i: isize) -> Option<&'a Token<'t>> {
    usize::try_from(i).ok().and_then(|i| toks.get(i))
}

fn text_at<'a>(toks: &'a [Token<'_>], i: isize) -> Option<&'a str> {
    at(toks, i).map(|t| t.text.as_str())
}

fn heads_in(root: Node<'_>, src: &Source16) -> Vec<Head> {
    let toks = all_tokens(root, src);
    let mut found = Vec::new();
    for (i, keyword) in toks.iter().enumerate() {
        if !BODY_KEYWORDS.contains(&keyword.text.as_str()) {
            continue;
        }
        let i = i as isize;
        let mut name_at = i - 1;
        let parens =
            text_at(&toks, name_at) == Some(")") && text_at(&toks, name_at - 1) == Some("(");
        if parens {
            name_at -= 2;
        }
        let Some(name) = at(&toks, name_at) else {
            continue;
        };
        if !is_function_name(&name.text) || RESERVED.contains(&name.text.as_str()) {
            continue;
        }
        let keyword_before = text_at(&toks, name_at - 1) == Some("function");
        if !keyword_before && !parens {
            continue;
        }
        let from = if keyword_before { name_at - 1 } else { name_at } as usize;
        let head = &toks[from..=i as usize];
        if !head.iter().any(|t| t.in_error) {
            continue;
        }
        let first = head[0].node;
        found.push(Head {
            name: name.text.clone(),
            start_index: start(first),
            start: start_point(first),
            body_start: start(keyword.node),
            body_point: start_point(keyword.node),
        });
    }
    found
}

/// The number of `'` in `text` that no backslash escapes (`\\.` reaches no line terminator).
fn unescaped_quotes(text: &str) -> usize {
    let mut count = 0;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\'
            && chars
                .peek()
                .is_some_and(|&n| !crate::js::is_line_terminator(n))
        {
            chars.next();
        } else if c == '\'' {
            count += 1;
        }
    }
    count
}

// The second gap (trustmybot/tmb#141): in a case pattern the grammar's scanner reads a word and the
// opening quote of a single-quoted part after it as one `extglob_pattern` token, and stops at the first
// blank inside the quotes. The blanks from its end to the closing quote, on the pattern's own line,
// are left out of the text tree-sitter reads.
fn pattern_gaps_in(root: Node<'_>, src: &Source16) -> Vec<Range16> {
    let mut gaps = Vec::new();
    for token in all_tokens(root, src) {
        let node = token.node;
        if !token.in_error
            || node.kind() != "extglob_pattern"
            || unescaped_quotes(&token.text).is_multiple_of(2)
        {
            continue;
        }
        let from = end(node);
        let Some(close) = src.units[from.min(src.units.len())..]
            .iter()
            .position(|&u| u == u16::from(b'\''))
            .map(|k| from + k)
        else {
            continue;
        };
        let between = src.slice(from, close);
        if between.contains(&u16::from(b'\n')) {
            continue;
        }
        let Point16 { row, column } = end_point(node);
        let point = |i: usize| Point16 {
            row,
            column: column + i - from,
        };
        let mut k = 0;
        while k < between.len() {
            if crate::js::is_space_unit(between[k]) {
                let blank_start = k;
                while k < between.len() && crate::js::is_space_unit(between[k]) {
                    k += 1;
                }
                let (a, b) = (from + blank_start, from + k);
                gaps.push(Range16 {
                    start_index: a,
                    start: point(a),
                    end_index: b,
                    end: point(b),
                });
            } else {
                k += 1;
            }
        }
    }
    gaps
}

fn head_gap(h: &Head) -> Range16 {
    Range16 {
        start_index: h.start_index,
        start: h.start,
        end_index: h.body_start,
        end: h.body_point,
    }
}

/// The file's text but the gaps.
fn outside(gaps: &[Range16]) -> Vec<Range16> {
    let mut sorted = gaps.to_vec();
    sorted.sort_by_key(|g| g.start_index);
    let mut ranges = Vec::new();
    let (mut from_index, mut from_point) = (0, Point16 { row: 0, column: 0 });
    for g in sorted {
        ranges.push(Range16 {
            start_index: from_index,
            start: from_point,
            end_index: g.start_index,
            end: g.start,
        });
        (from_index, from_point) = (g.end_index, g.end);
    }
    let far = u32::MAX as usize;
    ranges.push(Range16 {
        start_index: from_index,
        start: from_point,
        end_index: far,
        end: Point16 {
            row: far,
            column: far,
        },
    });
    ranges
}

/// A file's tree, and the heads the repair left out of the text it read: empty unless the repaired
/// tree was kept.
pub struct Repaired {
    pub tree: Tree,
    pub heads: Vec<Head>,
}

/// `parseRepaired`: the file's tree, repaired as above when that leaves no more errors.
pub fn parse_repaired(parser: &mut Parser, src: &Source16) -> Option<Repaired> {
    let first = tree16::parse(parser, src, &[])?;
    if !first.root_node().has_error() {
        return Some(Repaired {
            tree: first,
            heads: Vec::new(),
        });
    }
    let mut found: Vec<Head> = Vec::new();
    let mut pattern_gaps: Vec<Range16> = Vec::new();
    let mut tree: Option<Tree> = None;
    loop {
        let current = tree.as_ref().unwrap_or(&first).root_node();
        if !current.has_error() {
            break;
        }
        let known: HashSet<usize> = found.iter().map(|h| h.body_start).collect();
        let fresh: Vec<Head> = heads_in(current, src)
            .into_iter()
            .filter(|h| !known.contains(&h.body_start))
            .collect();
        let known_gaps: HashSet<usize> = pattern_gaps.iter().map(|g| g.start_index).collect();
        let fresh_gaps: Vec<Range16> = pattern_gaps_in(current, src)
            .into_iter()
            .filter(|g| !known_gaps.contains(&g.start_index))
            .collect();
        if fresh.is_empty() && fresh_gaps.is_empty() {
            break;
        }
        // A Map keeps the first of two keys alike; so does this.
        for h in fresh {
            if !found.iter().any(|f| f.body_start == h.body_start) {
                found.push(h);
            }
        }
        for g in fresh_gaps {
            if !pattern_gaps.iter().any(|p| p.start_index == g.start_index) {
                pattern_gaps.push(g);
            }
        }
        let gaps: Vec<Range16> = found
            .iter()
            .map(head_gap)
            .chain(pattern_gaps.iter().copied())
            .collect();
        let Some(next) = tree16::parse(parser, src, &outside(&gaps)) else {
            break;
        };
        tree = Some(next);
    }
    let Some(tree) = tree else {
        return Some(Repaired {
            tree: first,
            heads: Vec::new(),
        });
    };
    if error_count(tree.root_node()) > error_count(first.root_node()) {
        return Some(Repaired {
            tree: first,
            heads: Vec::new(),
        });
    }
    Some(Repaired { tree, heads: found })
}

/// A function head tree-sitter left in an error, whose body does not parse: its name, its first
/// token, its name's token, and the last row (from 0) its node reaches.
pub struct UnparsedHead<'t> {
    pub name: String,
    pub first: Node<'t>,
    pub name_token: Node<'t>,
    pub end_row: usize,
}

fn starts_command(prev: Option<&Token<'_>>, first: Node<'_>) -> bool {
    match prev {
        None => true,
        Some(p) => {
            p.node.end_position().row < first.start_position().row
                || COMMAND_START.contains(&p.text.as_str())
        }
    }
}

fn is_name(t: Option<&Token<'_>>) -> bool {
    t.is_some_and(|t| {
        t.node.kind() == "word"
            && is_function_name(&t.text)
            && !t.text.starts_with('#')
            && !RESERVED.contains(&t.text.as_str())
    })
}

fn outermost_error(node: Node<'_>) -> Node<'_> {
    let mut top = node;
    let mut at = Some(node);
    while let Some(n) = at {
        if n.is_error() {
            top = n;
        }
        at = n.parent();
    }
    top
}

/// Whether `[ \t]*\([ \t]*\)` matches at `from`.
fn parens_at(src: &Source16, from: usize) -> bool {
    let units = src.slice(from, src.units.len());
    let blank = |u: &u16| *u == u16::from(b' ') || *u == u16::from(b'\t');
    let mut k = units.iter().take_while(|u| blank(u)).count();
    if units.get(k) != Some(&u16::from(b'(')) {
        return false;
    }
    k += 1;
    k += units[k..].iter().take_while(|u| blank(u)).count();
    units.get(k) == Some(&u16::from(b')'))
}

fn function_definitions<'t>(node: Node<'t>, out: &mut Vec<Node<'t>>) {
    if node.kind() == "function_definition" {
        out.push(node);
    }
    for child in children(node) {
        function_definitions(child, out);
    }
}

/// `unparsedHeads`: the function heads tree-sitter's own tokens show at the start of a command
/// inside an error node, `name ( )` with the `(` in the error, or `function name` and `function name
/// ( )` with the `function` in it, neither a parsed definition's own. Each head's node ends on the
/// line before the next function definition, parsed or not, or at the end of the outermost error
/// holding the head, whichever comes first.
pub fn unparsed_heads<'t>(
    root: Node<'t>,
    src: &Source16,
    repaired: &[Head],
) -> Vec<UnparsedHead<'t>> {
    if !root.has_error() {
        return Vec::new();
    }
    let toks = all_tokens(root, src);
    // Each head's name, first token, name token and the node in the error it was seen by.
    let mut found: Vec<(String, Node<'t>, Node<'t>, Node<'t>)> = Vec::new();
    for (i, tok) in toks.iter().enumerate() {
        let i = i as isize;
        let t = tok.node;
        let prev = at(&toks, i - 1);
        if tok.text == "function" {
            let name = at(&toks, i + 1);
            let parent_is_definition = t
                .parent()
                .is_some_and(|p| p.kind() == "function_definition");
            if tok.in_error && !parent_is_definition && is_name(name) && starts_command(prev, t) {
                let name = name.expect("is_name holds a token");
                found.push((name.text.clone(), t, name.node, t));
            }
            continue;
        }
        let paren = at(&toks, i + 1);
        if !is_name(Some(tok)) || prev.is_some_and(|p| p.text == "function") {
            continue;
        }
        if !parens_at(src, end(t)) {
            continue;
        }
        let Some(paren) = paren else {
            continue;
        };
        if !paren.in_error
            || !paren.text.starts_with('(')
            || paren
                .node
                .parent()
                .is_some_and(|p| p.kind() == "function_definition")
        {
            continue;
        }
        if starts_command(prev, t) {
            found.push((tok.text.clone(), t, t, paren.node));
        }
    }
    let mut definitions = Vec::new();
    function_definitions(root, &mut definitions);
    let mut starts: Vec<(usize, usize)> = definitions
        .iter()
        .map(|n| (start(*n), n.start_position().row))
        .chain(repaired.iter().map(|h| (h.start_index, h.start.row)))
        .chain(
            found
                .iter()
                .map(|(_, first, _, _)| (start(*first), first.start_position().row)),
        )
        .collect();
    starts.sort_by_key(|s| s.0);
    found
        .into_iter()
        .map(|(name, first, name_token, in_error)| {
            let row = first.start_position().row;
            let next = starts.iter().find(|s| s.0 > start(first));
            let error_end = outermost_error(in_error).end_position().row;
            // The row before the next definition is -1 when that one is on the first row.
            let end_row = match next {
                Some(&(_, 0)) => row,
                Some(&(_, next_row)) => row.max(error_end.min(next_row - 1)),
                None => row.max(error_end),
            };
            UnparsedHead {
                name,
                first,
                name_token,
                end_row,
            }
        })
        .collect()
}
