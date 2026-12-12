//! Helpers over a tree-sitter tree that every language's rules may use: `named` and `startLine` in
//! src/languages/kit.ts, and a parse that fails in the words of `extractFile`.
use tree_sitter::{Language, Node, Parser, Tree};

/// A node's named children, in order.
pub fn named(node: Node<'_>) -> Vec<Node<'_>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor).collect()
}

/// A node's first line, counted from 1.
pub fn start_line(node: Node<'_>) -> u32 {
    u32::try_from(node.start_position().row + 1).unwrap_or(u32::MAX)
}

/// A node's text in `src`, the text it was parsed from.
pub fn text<'a>(node: Node<'_>, src: &'a str) -> &'a str {
    src.get(node.byte_range()).unwrap_or("")
}

/// The tree of `src` in `language`; an error names the file, as `extractFile` does.
pub fn parse(language: Language, rel_path: &str, src: &str) -> Result<Tree, String> {
    let mut parser = Parser::new();
    parser
        .set_language(&language)
        .map_err(|error| format!("no parser loaded for {rel_path}: {error}"))?;
    parser
        .parse(src, None)
        .ok_or_else(|| format!("tree-sitter returned no tree for {rel_path}"))
}
