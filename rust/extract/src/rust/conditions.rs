//! Which items of a Rust file may not be there in some build, and which files its `mod` lines name
//! at a place of their own (conditional-compilation.html, items/modules.html#the-path-attribute).
use tree_sitter::Node;

use super::test_marks::{CFG, INNER, OUTER, attribute_path, makes_test, predicates};
use super::{TOKEN_TREE, is_comment};
use crate::tree16::{Source16, children, named};

/// The attribute that writes others when its predicate holds, `#[cfg_attr(unix, cfg(test))]`
/// (conditional-compilation.html#the-cfg_attr-attribute).
const CFG_ATTR: &str = "cfg_attr";
/// The attribute that says where a module's file is.
const PATH: &str = "path";

/// The attributes of an item, of an inline module's or a function's body, or of the file: those
/// before it, whatever comments stand between, and those inside it.
fn attributes(item: Node<'_>) -> Vec<Node<'_>> {
    let mut written = Vec::new();
    let mut before = item.prev_sibling();
    while let Some(n) = before.filter(|n| n.kind() == OUTER || is_comment(*n)) {
        written.push(n);
        before = n.prev_sibling();
    }
    let holder = item.child_by_field_name("body").unwrap_or(item);
    written.extend(children(holder).into_iter().filter(|n| n.kind() == INNER));
    written
        .into_iter()
        .flat_map(named)
        .filter(|n| n.kind() == "attribute")
        .collect()
}

/// Whether some build leaves the item, or the file whose root it is, out: by a `cfg`, or by an
/// attribute that makes a function a test, which only a test build holds.
pub fn is_conditional(item: Node<'_>, src: &Source16) -> bool {
    attributes(item).into_iter().any(|attribute| {
        let input = attribute.child_by_field_name("arguments");
        attribute_path(attribute, src).is_some_and(|path| leaves_out(&path, input, src))
    })
}

/// Whether the attribute of the path `path` and the input `input` may leave out what it is on.
fn leaves_out(path: &str, input: Option<Node<'_>>, src: &Source16) -> bool {
    if path == CFG || makes_test(path) {
        return true;
    }
    let given = input
        .filter(|_| path == CFG_ATTR)
        .map(predicates)
        .unwrap_or_default();
    // The first is the predicate, each other an attribute.
    given.iter().skip(1).any(|attribute| {
        let input = attribute.iter().find(|n| n.kind() == TOKEN_TREE);
        let path = attribute.iter().take_while(|n| n.kind() != TOKEN_TREE);
        let path: String = path.map(|n| src.text(*n)).collect();
        leaves_out(&path, input.copied(), src)
    })
}

/// Whether an attribute places the module `item` in a file of another name, `#[path = "…"]`, one
/// written through `cfg_attr` included.
pub fn is_placed(item: Node<'_>, src: &Source16) -> bool {
    fn names_path(n: Node<'_>, src: &Source16) -> bool {
        !paths_written(n, src).is_empty() || named(n).into_iter().any(|c| names_path(c, src))
    }
    attributes(item).into_iter().any(|n| names_path(n, src))
}

/// The paths `path = "…"` gives among the tokens right in `node`, an attribute or a token tree.
fn paths_written(node: Node<'_>, src: &Source16) -> Vec<String> {
    let tokens = tokens_of(node);
    let written = tokens.windows(3).filter(|t| {
        src.text(t[0]) == PATH && t[1].kind() == "=" && t[2].kind().ends_with("string_literal")
    });
    written
        .filter_map(|t| {
            let text = src.text(t[2]);
            let (_, rest) = text.split_once('"')?;
            Some(rest.rsplit_once('"')?.0.to_string())
        })
        .collect()
}

/// The files the tokens right in `node`, an attribute or a token tree, may make modules, each as a
/// path: the one of a `path = "…"`, and in a macro's input those of a line `mod a;`.
pub fn files_placed(node: Node<'_>, src: &Source16) -> Vec<String> {
    let mut paths = paths_written(node, src);
    if node.kind() == TOKEN_TREE {
        for t in tokens_of(node).windows(3) {
            if src.text(t[0]) == "mod" && src.text(t[2]) == ";" {
                let name = src.text(t[1]);
                let name = name.strip_prefix("r#").unwrap_or(&name);
                paths.extend([format!("{name}.rs"), format!("{name}/mod.rs")]);
            }
        }
    }
    paths
}

fn tokens_of(node: Node<'_>) -> Vec<Node<'_>> {
    let tokens = children(node).into_iter();
    tokens.filter(|n| !is_comment(*n)).collect()
}

#[cfg(test)]
mod tests {
    use crate::contract::ExtractedExport;
    use crate::rust::extract_rust;

    /// Whether a read of `K` is taken for the `use` under `attributes`, beside a glob that may
    /// give the name in the builds without it.
    fn proves(attributes: &str) -> bool {
        let text =
            format!("mod a;\nmod b;\nuse a::*;\n{attributes}\nuse b::K;\nfn f() -> u8 {{ K }}\n");
        let extraction = extract_rust("src/lib.rs", &text).expect("a Rust file");
        extraction.edges.iter().any(|e| e.kind == "references")
    }

    #[test]
    fn an_item_is_conditional_by_each_way_a_cfg_is_written() {
        for always in [
            "",
            "#[allow(unused)]",
            "#[cfg_attr(windows, allow(unused))]",
            "#[cfg_attr(test, allow(unused))]",
            "#[doc = \"cfg\"]",
        ] {
            assert!(proves(always), "{always}");
        }
        for sometimes in [
            "#[cfg(windows)]",
            "#[cfg(windows)] // note",
            "#[cfg(windows)]\n/* note */\n#[allow(unused)]",
            "#[cfg_attr(unix, cfg(windows))]",
            "#[cfg_attr(unix, allow(unused), cfg_attr(all(), cfg(windows)))]",
        ] {
            assert!(!proves(sometimes), "{sometimes}");
        }
    }

    #[test]
    fn a_file_a_path_or_a_macro_places_is_named_with_its_module() {
        let text = "#[path = \"odd.rs\"] // note\nmod placed;\nmod a { #[cfg_attr(unix, path = \"../unix.rs\")] mod os; }\neither! { if #[cfg(unix)] { mod main; } else { #[path = r\"w.rs\"] mod r#main; } }\nfn f() { let path = \"no.rs\"; }\n";
        let extraction = extract_rust("src/lib.rs", text).expect("a Rust file");
        let placed: Vec<String> = extraction
            .exports
            .iter()
            .filter_map(|e| match e {
                ExtractedExport::Placed { module, path } => Some(format!("{module}/{path}")),
                _ => None,
            })
            .collect();
        assert_eq!(
            placed,
            [
                "/odd.rs",
                "a/../unix.rs",
                "/main.rs",
                "/main/mod.rs",
                "/main.rs",
                "/main/mod.rs",
                "/w.rs",
            ]
        );
    }
}
