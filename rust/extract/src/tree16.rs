//! A tree-sitter tree over a file's text in UTF-16, as web-tree-sitter parses it: indices and
//! columns are UTF-16 code units, so they are the TypeScript side's own. With `docOf` and
//! `normalizedHash` of src/languages/kit.ts, which read a node's text and comments.
use tree_sitter::{Language, Node, Parser, Point, Range, Tree, ffi};

use crate::js::{DOC_MAX, clip, one_line};
use crate::kit::after_last_banner;
use crate::md5_hex::md5_hex;
use crate::tree::measured;

/// A place in the text, in UTF-16 code units: `startPosition` and `endPosition` of web-tree-sitter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Point16 {
    pub row: usize,
    pub column: usize,
}

/// A file's text as UTF-16 code units, which its trees index.
pub struct Source16 {
    pub units: Vec<u16>,
}

impl Source16 {
    pub fn new(src: &str) -> Self {
        Self {
            units: src.encode_utf16().collect(),
        }
    }

    /// The code units from `from` to `to`, clamped to the text.
    pub fn slice(&self, from: usize, to: usize) -> &[u16] {
        let to = to.min(self.units.len());
        &self.units[from.min(to)..to]
    }

    /// A node's text.
    pub fn text(&self, node: Node<'_>) -> String {
        String::from_utf16_lossy(self.slice(start(node), end(node)))
    }
}

/// A node's `startIndex`.
pub fn start(node: Node<'_>) -> usize {
    node.start_byte() / 2
}

/// A node's `endIndex`.
pub fn end(node: Node<'_>) -> usize {
    node.end_byte() / 2
}

/// A node's `startPosition`.
pub fn start_point(node: Node<'_>) -> Point16 {
    let p = node.start_position();
    Point16 {
        row: p.row,
        column: p.column / 2,
    }
}

/// A node's `endPosition`.
pub fn end_point(node: Node<'_>) -> Point16 {
    let p = node.end_position();
    Point16 {
        row: p.row,
        column: p.column / 2,
    }
}

/// A stretch of the text tree-sitter reads, in code units (web-tree-sitter's `Range`).
#[derive(Debug, Clone, Copy)]
pub struct Range16 {
    pub start_index: usize,
    pub start: Point16,
    pub end_index: usize,
    pub end: Point16,
}

/// The parser of `language`; an error names the file, as `extractFile` does.
pub fn parser(language: &Language, rel_path: &str) -> Result<Parser, String> {
    let mut parser = Parser::new();
    parser
        .set_language(language)
        .map_err(|error| format!("no parser loaded for {rel_path}: {error}"))?;
    Ok(parser)
}

/// The tree of `src` read over `ranges` only, or over the whole text when there are none. Ranges
/// tree-sitter refuses leave the ones it read last, as web-tree-sitter's parse does. Every tree of a
/// code file comes from here, so none is walked that is `TOO_DEEP`; an error is that, or names the
/// file at `rel_path`.
pub fn parse(
    parser: &mut Parser,
    rel_path: &str,
    src: &Source16,
    ranges: &[Range16],
) -> Result<Tree, String> {
    let bytes = |units: usize| units.saturating_mul(2).min(u32::MAX as usize);
    let point = |p: Point16| Point::new(p.row.min(u32::MAX as usize), bytes(p.column));
    let ranges: Vec<Range> = ranges
        .iter()
        .map(|r| Range {
            start_byte: bytes(r.start_index),
            end_byte: bytes(r.end_index),
            start_point: point(r.start),
            end_point: point(r.end),
        })
        .collect();
    // A refusal keeps the ranges set before, as the C library's own call does.
    let _ = parser.set_included_ranges(&ranges);
    measured(parser.parse_utf16_le(&src.units, None), rel_path)
}

/// The named node before `node`; a block that starts at its first statement leaves a comment above
/// that statement to the block's parent (`before` in kit.ts).
fn before(node: Node<'_>) -> Option<Node<'_>> {
    let mut at = node;
    while at.prev_named_sibling().is_none() {
        match at.parent() {
            Some(parent) if parent.start_byte() == at.start_byte() => at = parent,
            _ => break,
        }
    }
    at.prev_named_sibling()
}

/// `docOf` with `comment` as the one comment type: the comment block right above a definition,
/// with no blank row between, from after its last banner line on.
pub fn doc_of(node: Node<'_>, src: &Source16) -> String {
    doc_of_with(node, src, COMMENT_TYPES)
}

/// The node type most grammars give a comment (`COMMENT_TYPES` in kit.ts).
pub const COMMENT_TYPES: &[&str] = &["comment"];

/// `docOf` with `comment_types` as the grammar's node types for a comment.
pub fn doc_of_with(node: Node<'_>, src: &Source16, comment_types: &[&str]) -> String {
    let anchor = match node.parent() {
        Some(parent) if parent.kind() == "export_statement" => parent,
        _ => node,
    };
    let mut blocks: Vec<String> = Vec::new();
    let mut edge = anchor.start_position().row;
    let mut prev = before(anchor);
    while let Some(p) = prev.filter(|p| p.kind() == "decorator") {
        edge = p.start_position().row;
        prev = before(p);
    }
    while let Some(p) = prev.filter(|p| {
        comment_types.contains(&p.kind())
            && p.end_position().row + 1 == edge
            && starts_its_line(*p, src)
    }) {
        blocks.insert(0, src.text(p));
        edge = p.start_position().row;
        prev = before(p);
    }
    let lines: Vec<&str> = blocks.iter().flat_map(|b| b.split('\n')).collect();
    let raw: Vec<String> = after_last_banner(&lines)
        .iter()
        .map(|l| without_comment_markers(&l.replace("*/", " ")))
        .collect();
    clip(&one_line(&raw.join(" ")), DOC_MAX)
}

/// Whether only blanks come before `node` on its first row: a comment after code on its line is a
/// note on that line, never the doc of what follows (trustmybot/code-graph#10).
fn starts_its_line(node: Node<'_>, src: &Source16) -> bool {
    let from = start(node);
    src.slice(from - start_point(node).column, from)
        .iter()
        .all(|&u| crate::js::is_space_unit(u))
}

/// `s.replace(/^\s*(\/\*\*?|\*|\/\/+|#+)/gm, ' ')`: each line's comment marker, with the blanks
/// before it, one blank. A line starts the text and follows each line terminator.
fn without_comment_markers(s: &str) -> String {
    use crate::js::{is_line_terminator, is_space};
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let line_start = i == 0 || is_line_terminator(chars[i - 1]);
        if line_start && let Some(len) = marker_at(&chars[i..], is_space) {
            out.push(' ');
            i += len;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// The length of `\s*(\/\*\*?|\*|\/\/+|#+)` at the start of `chars`, if it matches there.
fn marker_at(chars: &[char], is_space: fn(char) -> bool) -> Option<usize> {
    let lead = chars.iter().take_while(|&&c| is_space(c)).count();
    let rest = &chars[lead..];
    let run = |c: char| rest.iter().take_while(|&&x| x == c).count();
    let len = match rest {
        ['/', '*', '*', ..] => 3,
        ['/', '*', ..] => 2,
        ['*', ..] => 1,
        ['/', '/', ..] => run('/'),
        ['#', ..] => run('#'),
        _ => return None,
    };
    Some(lead + len)
}

/// `normalizedHash` with `comment` as the one comment type: the MD5 of the node's text, its
/// comments cut out, on one line.
pub fn normalized_hash(node: Node<'_>, src: &Source16) -> String {
    normalized_hash_with(node, src, COMMENT_TYPES)
}

/// `normalizedHash` with `comment_types` as the grammar's node types for a comment.
pub fn normalized_hash_with(node: Node<'_>, src: &Source16, comment_types: &[&str]) -> String {
    let comments: Vec<(usize, usize)> = descendants_of_type(node, comment_types)
        .into_iter()
        .map(|c| (start(c), end(c)))
        .collect();
    let mut comments = comments;
    comments.sort_by_key(|c: &(usize, usize)| std::cmp::Reverse(c.0));
    let base = start(node);
    let mut text: Vec<u16> = src.slice(base, end(node)).to_vec();
    for (from, to) in comments {
        let (from, to) = (from - base, (to - base).min(text.len()));
        text.splice(from.min(to)..to, std::iter::empty());
    }
    md5_hex(&one_line(&String::from_utf16_lossy(&text)))
}

/// Every node around `node`, its parent first and the root last. A `parent()` walks down from the
/// root each time; this walks down once for the whole climb, so a loop over the nodes around a
/// node takes time in its depth and not in the square of it.
pub fn ancestors<'t>(node: Node<'t>) -> impl Iterator<Item = Node<'t>> {
    // SAFETY: the tree is the one `node` was read from, borrowed for `'t`, and the root of a tree is
    // never null.
    let root: Node<'t> = unsafe { Node::from_raw(ffi::ts_tree_root_node(node.into_raw().tree)) };
    let mut around = Vec::new();
    let mut at = root;
    while at != node {
        around.push(at);
        match at.child_with_descendant(node) {
            Some(next) => at = next,
            None => break,
        }
    }
    around.into_iter().rev()
}

/// `descendantsOfType`: every node below `node`, named or not, of one of `kinds`, in the order of the text.
pub fn descendants_of_type<'t>(node: Node<'t>, kinds: &[&str]) -> Vec<Node<'t>> {
    let mut out = Vec::new();
    let mut stack: Vec<Node<'t>> = children(node).into_iter().rev().collect();
    while let Some(at) = stack.pop() {
        if kinds.contains(&at.kind()) {
            out.push(at);
        }
        stack.extend(children(at).into_iter().rev());
    }
    out
}

/// A node's named children, in order (`named` in kit.ts).
pub fn named(node: Node<'_>) -> Vec<Node<'_>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor).collect()
}

/// A node's children under the field `field` (`childrenForFieldName`).
pub fn field_children<'t>(node: Node<'t>, field: &str) -> Vec<Node<'t>> {
    let mut cursor = node.walk();
    node.children_by_field_name(field, &mut cursor).collect()
}

/// A node's first line, counted from 1 (`startLine`).
pub fn start_line(node: Node<'_>) -> u32 {
    u32::try_from(node.start_position().row + 1).unwrap_or(u32::MAX)
}

/// A node's last line, counted from 1 (`endLine`).
pub fn end_line(node: Node<'_>) -> u32 {
    u32::try_from(node.end_position().row + 1).unwrap_or(u32::MAX)
}

/// `signatureOf`: a definition's text up to its body, else its first 160 code units, on one line
/// and clipped to 200, without the comments among its own children before that end.
pub fn signature_of(node: Node<'_>, src: &Source16, comment_types: &[&str]) -> String {
    let stop = match node.child_by_field_name("body") {
        Some(body) => start(body),
        None => end(node).min(start(node) + 160),
    };
    clip(&head_of(node, src, comment_types, stop), SIGNATURE_MAX)
}

/// The longest a signature is kept (`SIGNATURE_MAX`).
const SIGNATURE_MAX: usize = 200;

/// `signature_of` a function or a method. One a language declares with no body ends with the `;` that
/// says so, however long it is: the dead-code listing reads it (`has_no_body` in
/// rust/read/src/dead_code.rs).
pub fn callable_signature(node: Node<'_>, src: &Source16, comment_types: &[&str]) -> String {
    if node.child_by_field_name("body").is_some() {
        return signature_of(node, src, comment_types);
    }
    let whole = head_of(node, src, comment_types, end(node));
    match whole.strip_suffix(';') {
        Some(head) => clip(head, SIGNATURE_MAX - 1) + ";",
        None => clip(&whole, SIGNATURE_MAX),
    }
}

/// The text of `node` up to `stop` on one line, less its comments.
fn head_of(node: Node<'_>, src: &Source16, comment_types: &[&str], stop: usize) -> String {
    let mut text: Vec<u16> = Vec::new();
    let mut at = start(node);
    for c in named(node) {
        if start(c) >= stop {
            break;
        }
        if !comment_types.contains(&c.kind()) {
            continue;
        }
        text.extend_from_slice(src.slice(at, start(c)));
        at = end(c);
    }
    text.extend_from_slice(src.slice(at, stop));
    one_line(&String::from_utf16_lossy(&text))
}

/// A node's children, named or not, in order.
pub fn children(node: Node<'_>) -> Vec<Node<'_>> {
    let mut cursor = node.walk();
    node.children(&mut cursor).collect()
}
