//! The functions a macro's expansion defines, from clangd's document symbols: the Rust twin of
//! `macroFunctions` in src/languages/c/macro-functions.ts, which gives the rule. It reads only the
//! symbols' kinds, tags, nesting and ranges, never a macro's name.
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
struct Position {
    line: i64,
}

#[derive(Debug, Deserialize)]
struct SymbolRange {
    start: Position,
    end: Position,
}

/// One symbol of clangd's hierarchical `textDocument/documentSymbol` answer (`DocumentSymbol`).
#[derive(Debug, Deserialize)]
struct DocumentSymbol {
    name: String,
    kind: i64,
    detail: Option<String>,
    range: Option<SymbolRange>,
    tags: Option<Vec<i64>>,
    children: Option<Vec<DocumentSymbol>>,
}

/// A node the parser made in the file (`ParserNode`): its index among the tool's nodes, its own
/// name and its lines, from 1.
#[derive(Debug, Deserialize)]
struct ParserNode {
    index: i64,
    name: String,
    start: i64,
    end: i64,
}

/// A node the tool found that the parser cannot (`MadeNode`): a parser node renamed, or a new one.
#[derive(Debug, Serialize, PartialEq)]
#[serde(untagged)]
enum MadeNode {
    Renamed {
        node: i64,
        name: String,
        kind: &'static str,
    },
    New {
        path: String,
        name: String,
        kind: &'static str,
        start: i64,
        end: i64,
        signature: String,
    },
}

#[derive(Debug, Serialize)]
struct Answer {
    made: Vec<MadeNode>,
    untagged: bool,
}

/// LSP's symbol kinds the rule reads, clangd's kind for a macro call, and its tag for a definition.
const METHOD: i64 = 6;
const CONSTRUCTOR: i64 = 9;
const FUNCTION: i64 = 12;
const MACRO: i64 = 15;
const DEFINITION: i64 = 19;

/// `macroFunctions`: the nodes the file's macro calls make, as JSON text `{ made, untagged }`.
/// `symbols` is clangd's answer for the file as JSON text (an array or `null`), `nodes` the parser's
/// nodes in it as a JSON array. Text that is not those shapes is an error naming which.
pub fn macro_functions(path: &str, symbols: &str, nodes: &str) -> Result<String, String> {
    let symbols: Option<Vec<DocumentSymbol>> = serde_json::from_str(symbols).map_err(|e| {
        format!("the document symbols are no array of clangd's DocumentSymbol: {e}")
    })?;
    let nodes: Vec<ParserNode> = serde_json::from_str(nodes).map_err(|e| {
        format!("the parser nodes are no array of {{ index, name, start, end }}: {e}")
    })?;
    let answer = macro_nodes(path, symbols.unwrap_or_default(), &nodes);
    Ok(serde_json::to_string(&answer).expect("the answer holds only strings and numbers"))
}

fn macro_nodes(path: &str, symbols: Vec<DocumentSymbol>, nodes: &[ParserNode]) -> Answer {
    // A flat answer (SymbolInformation, with no range of its own) has no nesting to read.
    let tree: Vec<DocumentSymbol> = symbols.into_iter().filter(|s| s.range.is_some()).collect();
    let mut all: Vec<&DocumentSymbol> = Vec::new();
    let mut stack: Vec<&DocumentSymbol> = tree.iter().rev().collect();
    while let Some(s) = stack.pop() {
        all.push(s);
        stack.extend(s.children.iter().flatten().rev());
    }
    if all.is_empty() {
        return Answer {
            made: Vec::new(),
            untagged: false,
        };
    }
    if !all.iter().any(|s| s.tags.is_some()) {
        return Answer {
            made: Vec::new(),
            untagged: true,
        };
    }
    let mut made = Vec::new();
    let mut renamed: Vec<i64> = Vec::new();
    for call in all.iter().filter(|s| s.kind == MACRO) {
        for s in call.children.iter().flatten() {
            if ![FUNCTION, METHOD, CONSTRUCTOR].contains(&s.kind) {
                continue;
            }
            if !s.tags.as_ref().is_some_and(|t| t.contains(&DEFINITION)) {
                continue;
            }
            // A symbol under a macro call has a range: clangd's hierarchical answer gives each one.
            let Some(range) = &s.range else { continue };
            let start = range.start.line + 1;
            let end = range.end.line + 1;
            let own = s.name.rsplit("::").next().unwrap_or_default();
            if nodes.iter().any(|n| n.name == own && n.start == start) {
                continue;
            }
            let name = s.name.split("::").collect::<Vec<_>>().join(".");
            let kind = if s.kind == FUNCTION {
                "function"
            } else {
                "method"
            };
            let same = nodes.iter().find(|n| {
                n.start == start && n.end == end && n.name != own && !renamed.contains(&n.index)
            });
            if let Some(same) = same {
                renamed.push(same.index);
                made.push(MadeNode::Renamed {
                    node: same.index,
                    name,
                    kind,
                });
            } else {
                let signature = match &s.detail {
                    Some(detail) => format!("{} {detail}", s.name),
                    None => s.name.clone(),
                };
                made.push(MadeNode::New {
                    path: path.to_string(),
                    name,
                    kind,
                    start,
                    end,
                    signature,
                });
            }
        }
    }
    Answer {
        made,
        untagged: false,
    }
}

#[cfg(test)]
mod tests {
    use super::macro_functions;

    #[test]
    fn a_function_defined_under_a_macro_call_is_a_new_node() {
        let symbols = r#"[{"name":"GEN","kind":15,"range":{"start":{"line":1,"character":0},"end":{"line":2,"character":1}},
            "children":[{"name":"a::f","kind":12,"detail":"void ()","range":{"start":{"line":1,"character":0},"end":{"line":2,"character":1}},"tags":[19]}]}]"#;
        assert_eq!(
            macro_functions("x.c", symbols, "[]").unwrap(),
            r#"{"made":[{"path":"x.c","name":"a.f","kind":"function","start":2,"end":3,"signature":"a::f void ()"}],"untagged":false}"#
        );
    }

    #[test]
    fn no_answer_and_an_untagged_answer_add_nothing() {
        assert_eq!(
            macro_functions("x.c", "null", "[]").unwrap(),
            r#"{"made":[],"untagged":false}"#
        );
        let untagged = r#"[{"name":"f","kind":12,"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}]"#;
        assert_eq!(
            macro_functions("x.c", untagged, "[]").unwrap(),
            r#"{"made":[],"untagged":true}"#
        );
    }

    #[test]
    fn text_of_another_shape_is_an_error() {
        assert!(
            macro_functions("x.c", "{}", "[]")
                .unwrap_err()
                .contains("document symbols")
        );
        assert!(
            macro_functions("x.c", "[]", "[1]")
                .unwrap_err()
                .contains("parser nodes")
        );
    }
}
