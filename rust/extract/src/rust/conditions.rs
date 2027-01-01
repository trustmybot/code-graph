//! Which items of a Rust file may not be there in some build, and which files its `mod` lines name
//! at a place of their own (conditional-compilation.html, items/modules.html#the-path-attribute).
use std::collections::BTreeSet;
use std::iter;

use tree_sitter::Node;

use super::test_marks::{
    CFG, INNER, OUTER, TEST, attribute_path, makes_test, only_in_tests, predicates,
};
use super::{MOD_ITEM, TOKEN_TREE, is_comment};
use crate::tree16::{Source16, ancestors, children, named};

/// The attribute that writes others when its predicate holds, `#[cfg_attr(unix, cfg(test))]`
/// (conditional-compilation.html#the-cfg_attr-attribute).
const CFG_ATTR: &str = "cfg_attr";
/// The attribute that says where a module's file is.
const PATH: &str = "path";
/// The macro that is replaced by the code of a file.
const INCLUDE: &[&str] = &["include", "std::include", "core::include"];

/// The nodes the grammar holds the attributes before them in.
const ATTRIBUTES_INSIDE: &[&str] = &[
    "match_arm",
    "field_initializer",
    "shorthand_field_initializer",
];

/// The attributes of an item, of an inline module's or a function's body, or of the file: those
/// before it, whatever comments stand between, and those inside it.
fn attributes(item: Node<'_>) -> Vec<Node<'_>> {
    let mut written = Vec::new();
    let mut before = item.prev_sibling();
    while let Some(n) = before.filter(|n| n.kind() == OUTER || is_comment(*n)) {
        written.push(n);
        before = n.prev_sibling();
    }
    if ATTRIBUTES_INSIDE.contains(&item.kind()) {
        written.extend(
            children(item)
                .into_iter()
                .take_while(|n| n.kind() == OUTER || is_comment(*n)),
        );
    }
    let holder = item.child_by_field_name("body").unwrap_or(item);
    // Those inside come before all it holds, which may be thousands of items.
    let mut cursor = holder.walk();
    let inside = holder.children(&mut cursor);
    let first = inside.take_while(|n| n.kind() == INNER || n.kind() == "{" || is_comment(*n));
    written.extend(first.filter(|n| n.kind() == INNER));
    written
        .into_iter()
        .filter(|n| !is_comment(*n))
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
        let (path, input) = attribute_among(attribute, src);
        leaves_out(&path, input, src)
    })
}

/// The path and the input of the attribute that `tokens`, among those a `cfg_attr` is given, write.
fn attribute_among<'t>(tokens: &[Node<'t>], src: &Source16) -> (String, Option<Node<'t>>) {
    let input = tokens.iter().find(|n| n.kind() == TOKEN_TREE);
    let path = tokens.iter().take_while(|n| n.kind() != TOKEN_TREE);
    (path.map(|n| src.text(*n)).collect(), input.copied())
}

/// The most options whose every setting is tried to see whether one predicate follows from others.
const OPTIONS_MAX: usize = 10;

/// A predicate of a `cfg` (conditional-compilation.html). An option is its text, which has one value
/// in all of a build.
enum Predicate {
    Option(String),
    Not(Box<Predicate>),
    All(Vec<Predicate>),
    Any(Vec<Predicate>),
}

impl Predicate {
    fn of(tokens: &[Node<'_>], src: &Source16) -> Self {
        if let [combinator, input] = tokens
            && input.kind() == TOKEN_TREE
        {
            let mut parts = predicates(*input).into_iter().map(|p| Self::of(&p, src));
            match src.text(*combinator).as_str() {
                "all" => return Self::All(parts.collect()),
                "any" => return Self::Any(parts.collect()),
                "not" if let Some(part) = parts.next() => return Self::Not(Box::new(part)),
                _ => {}
            }
        }
        Self::Option(tokens.iter().map(|n| src.text(*n)).collect())
    }

    /// Adds the options it is made of.
    fn options<'p>(&'p self, into: &mut BTreeSet<&'p str>) {
        match self {
            Self::Option(option) => {
                into.insert(option);
            }
            Self::Not(part) => part.options(into),
            Self::All(parts) | Self::Any(parts) => parts.iter().for_each(|p| p.options(into)),
        }
    }

    /// Whether it holds in a build with the options `set`.
    fn holds(&self, set: &dyn Fn(&str) -> bool) -> bool {
        match self {
            Self::Option(option) => set(option),
            Self::Not(part) => !part.holds(set),
            Self::All(parts) => parts.iter().all(|p| p.holds(set)),
            Self::Any(parts) => parts.iter().any(|p| p.holds(set)),
        }
    }
}

/// Whether each build in which all of `known` hold is one in which all of `needed` do.
fn follow(needed: &[Predicate], known: &[Predicate]) -> bool {
    let mut options = BTreeSet::new();
    for predicate in needed.iter().chain(known) {
        predicate.options(&mut options);
    }
    let options: Vec<&str> = options.into_iter().collect();
    options.len() <= OPTIONS_MAX
        && (0..1_usize << options.len()).all(|build| {
            let set = |option: &str| {
                let at = options.iter().position(|o| *o == option);
                at.is_some_and(|at| build >> at & 1 == 1)
            };
            !known.iter().all(|p| p.holds(&set)) || needed.iter().all(|p| p.holds(&set))
        })
}

/// The predicate the attribute of the path `path` and the input `input` puts what it is on under:
/// `Some(None)` when it leaves it out by a rule of its own.
fn condition(path: &str, input: Option<Node<'_>>, src: &Source16) -> Option<Option<Predicate>> {
    if !leaves_out(path, input, src) {
        return None;
    }
    let given = input.map(predicates).unwrap_or_default();
    Some(match (path, given.as_slice()) {
        (CFG, [predicate]) => Some(Predicate::of(predicate, src)),
        (TEST, _) => Some(Predicate::Option(TEST.to_string())),
        (CFG_ATTR, [predicate, attributes @ ..]) => {
            let written = attributes.iter().filter_map(|attribute| {
                let (path, input) = attribute_among(attribute, src);
                condition(&path, input, src)
            });
            let all: Option<Vec<Predicate>> = written.collect();
            let without = Predicate::Not(Box::new(Predicate::of(predicate, src)));
            all.map(|all| Predicate::Any(vec![without, Predicate::All(all)]))
        }
        _ => None,
    })
}

/// The predicates the attributes of `item` put it under, None for one no `cfg` writes.
fn conditions(item: Node<'_>, src: &Source16) -> Vec<Option<Predicate>> {
    let given = attributes(item).into_iter().filter_map(|attribute| {
        let input = attribute.child_by_field_name("arguments");
        condition(&attribute_path(attribute, src)?, input, src)
    });
    given.collect()
}

/// Whether each build that holds the node `at` holds the item too: the predicates `at` and what is
/// around it are under, the file's included, prove the item's.
pub fn is_there_with(item: Node<'_>, at: Node<'_>, src: &Source16) -> bool {
    let around = iter::once(at).chain(ancestors(at));
    let known: Vec<Predicate> = around.flat_map(|n| conditions(n, src)).flatten().collect();
    let needed: Option<Vec<Predicate>> = conditions(item, src).into_iter().collect();
    needed.is_some_and(|needed| follow(&needed, &known))
}

/// Whether an attribute `macro_use`, one written through `cfg_attr` included, gives the code after the
/// item the macros of it (macros-by-example.html#the-macro_use-attribute).
pub fn is_under_macro_use(item: Node<'_>, src: &Source16) -> bool {
    let mut given = attributes(item).into_iter();
    given.any(|attribute| src.text(attribute).contains("macro_use"))
}

/// Whether an attribute places the module `item` in a file of another name, `#[path = "…"]`, one
/// written through `cfg_attr` included.
pub fn is_placed(item: Node<'_>, src: &Source16) -> bool {
    !paths_of(item, src).is_empty()
}

/// The paths `path = "…"` gives among the tokens right in `node`, an attribute or a token tree.
fn paths_written(node: Node<'_>, src: &Source16) -> Vec<String> {
    let tokens = tokens_of(node);
    let written = tokens
        .windows(3)
        .filter(|t| src.text(t[0]) == PATH && t[1].kind() == "=");
    written.filter_map(|t| literal(t[2], src)).collect()
}

/// The text of a string literal, raw or not.
fn literal(node: Node<'_>, src: &Source16) -> Option<String> {
    let text = src.text(node);
    let (_, rest) = text
        .split_once('"')
        .filter(|_| node.kind().ends_with("string_literal"))?;
    Some(rest.rsplit_once('"')?.0.to_string())
}

/// The same at any depth in `node`.
fn paths_within(node: Node<'_>, src: &Source16) -> Vec<String> {
    let below = named(node).into_iter().flat_map(|c| paths_within(c, src));
    paths_written(node, src).into_iter().chain(below).collect()
}

/// The paths an attribute of the module `item` gives it, `cfg_attr` included.
pub fn paths_of(item: Node<'_>, src: &Source16) -> Vec<String> {
    let attributes = attributes(item).into_iter();
    attributes.flat_map(|n| paths_within(n, src)).collect()
}

/// The paths the `#[path]` attributes of the module `item` give it, each with whether only a test
/// build takes it, and whether a build may look for the module by its name.
pub fn places_of(item: Node<'_>, src: &Source16) -> (Vec<(String, bool)>, bool) {
    let mut given = Vec::new();
    let mut by_name = true;
    for attribute in attributes(item) {
        match attribute_path(attribute, src).as_deref() {
            Some(PATH) => {
                by_name = false;
                given.extend(
                    paths_written(attribute, src)
                        .into_iter()
                        .map(|p| (p, false)),
                );
            }
            Some(CFG_ATTR) => {
                let input = attribute.child_by_field_name("arguments");
                let predicate = input.and_then(|input| predicates(input).into_iter().next());
                let in_test = predicate.is_some_and(|p| only_in_tests(&p, src));
                given.extend(
                    paths_within(attribute, src)
                        .into_iter()
                        .map(|p| (p, in_test)),
                );
            }
            _ => {}
        }
    }
    (given, by_name)
}

/// Whether `node`, an attribute, a token tree or a module, is a `mod` line or in an attribute that
/// says where a module's file is.
pub fn is_of_line(node: Node<'_>, src: &Source16) -> bool {
    if node.kind() == MOD_ITEM {
        return true;
    }
    let mut around = iter::once(node).chain(ancestors(node));
    let Some(attribute) = around.find(|n| n.kind() == "attribute") else {
        return false;
    };
    let places = [PATH, CFG_ATTR].map(|path| Some(path.to_string()));
    let mut after = iter::successors(attribute.parent(), Node::next_sibling);
    let item = after.find(|n| n.kind() != OUTER && !is_comment(*n));
    places.contains(&attribute_path(attribute, src)) && item.is_some_and(|n| n.kind() == MOD_ITEM)
}

/// The files the tokens right in `node`, an attribute or a token tree, may make modules, each as a
/// path: those of a `path = "…"`, and in a macro's input those of a line `mod a;` too.
pub fn files_placed(node: Node<'_>, src: &Source16) -> Vec<String> {
    let mut paths = paths_written(node, src);
    if node.kind() == TOKEN_TREE {
        for t in tokens_of(node).windows(3) {
            if src.text(t[0]) == "mod" && src.text(t[2]) == ";" {
                paths.extend(files_of(&src.text(t[1])));
            }
        }
    }
    paths
}

/// The modules a macro's input writes with a body around the token tree `tree`, its own included,
/// outermost first: `a` and `b` for the inner one of `mod a { mod b { … } }`. Each has its name and
/// the paths its attributes give it.
pub fn modules_written_around(tree: Node<'_>, src: &Source16) -> Vec<Vec<String>> {
    let trees = iter::successors(Some(tree), Node::parent).take_while(|n| n.kind() == TOKEN_TREE);
    let mut modules: Vec<Vec<String>> = trees
        .filter_map(|tree| {
            let before = iter::successors(tree.prev_sibling(), Node::prev_sibling);
            let mut before = before.filter(|n| !is_comment(*n));
            let name = src.text(before.next()?);
            if src.text(before.next()?) != "mod" {
                return None;
            }
            // A visibility, `pub(crate)`, may stand between the module and its attributes.
            let leading = before.take_while(|n| {
                n.kind() == TOKEN_TREE || ["pub", "#"].contains(&src.text(*n).as_str())
            });
            let mut given: Vec<String> = leading.flat_map(|n| paths_within(n, src)).collect();
            given.push(name.strip_prefix("r#").unwrap_or(&name).to_string());
            Some(given)
        })
        .collect();
    modules.reverse();
    modules
}

/// The path of the file the macro invocation `call` takes in, `include!("a.rs")`
/// (macros in the standard library, `include`): None for another macro, and for a path that is no
/// literal alone.
pub fn file_included(call: Node<'_>, src: &Source16) -> Option<String> {
    let name = src.text(call.child_by_field_name("macro")?);
    if !INCLUDE.contains(&name.as_str()) {
        return None;
    }
    path_in(
        named(call).into_iter().find(|n| n.kind() == TOKEN_TREE)?,
        src,
    )
}

/// The path the input `input` of an `include!` writes as a literal alone.
fn path_in(input: Node<'_>, src: &Source16) -> Option<String> {
    match tokens_of(input).as_slice() {
        [_, path, _] => literal(*path, src),
        [_, path, comma, _] if comma.kind() == "," => literal(*path, src),
        _ => None,
    }
}

/// The paths of the files that `node`, a macro invocation or the token tree of a macro's input or
/// of its body, takes in by an `include!` written right in it.
pub fn files_included(node: Node<'_>, src: &Source16) -> Vec<String> {
    if node.kind() != TOKEN_TREE {
        return file_included(node, src).into_iter().collect();
    }
    let tokens = tokens_of(node);
    let written = tokens.windows(3).filter(|t| {
        src.text(t[0]) == INCLUDE[0] && t[1].kind() == "!" && t[2].kind() == TOKEN_TREE
    });
    written.filter_map(|t| path_in(t[2], src)).collect()
}

/// The two files of a module `name`, from the folder it is looked for in.
pub fn files_of(name: &str) -> [String; 2] {
    let name = name.strip_prefix("r#").unwrap_or(name);
    [format!("{name}.rs"), format!("{name}/mod.rs")]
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
                ExtractedExport::Placed { module, path, .. } => Some(format!("{module}/{path}")),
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

    #[test]
    fn a_line_in_a_macros_input_is_named_with_the_modules_written_around_it() {
        let text = "mod a { m! { pub mod /* c */ b { mod r#in { mod c; } } mod d; } }\nm! { #[path = \"p\"] /* c */ #[allow(x)] pub(crate) mod e { mod f; } #[path = \"no\"] use g; mod h { mod i; } }\n";
        let extraction = extract_rust("src/lib.rs", text).expect("a Rust file");
        let placed = extraction.exports.iter().filter_map(|e| match e {
            ExtractedExport::Placed { module, path, .. } => Some(format!("{module}/{path}")),
            _ => None,
        });
        assert_eq!(
            placed.collect::<Vec<_>>(),
            [
                "a/d.rs",
                "a/d/mod.rs",
                "a::b::in/c.rs",
                "a::b::in/c/mod.rs",
                "/p",
                "p/f.rs",
                "e/f.rs",
                "p/f/mod.rs",
                "e/f/mod.rs",
                "/no",
                "h/i.rs",
                "h/i/mod.rs"
            ]
        );
    }

    #[test]
    fn a_macro_in_an_items_place_is_named_with_its_module() {
        let text = "mod a { line!(x); #[path = \"cmd\"] mod b { line! { y } } }\nmod c { fn f() { call!(); } include!(\"c.rs\"); include!(concat!(\"c\", \".rs\")); }\n";
        let extraction = extract_rust("src/lib.rs", text).expect("a Rust file");
        let callers = extraction.exports.iter().filter_map(|e| match e {
            ExtractedExport::Macro {
                module,
                by_path,
                includes,
            } => Some((module.as_str(), *by_path, includes.as_deref())),
            _ => None,
        });
        assert_eq!(
            callers.collect::<Vec<_>>(),
            [
                ("a", false, None),
                ("a::cmd", true, None),
                ("a::b", false, None),
                ("c", false, None),
                ("c", false, Some("c.rs")),
            ]
        );
    }

    #[test]
    fn a_line_in_a_folder_a_path_moves_is_named_with_that_folder() {
        let text = "mod a {\n#[path = \"cmd\"]\nmod b { mod r#main; }\n#[cfg_attr(unix, path = \"u\")]\nmod c { mod d; }\nmod e;\n}\n";
        let extraction = extract_rust("src/lib.rs", text).expect("a Rust file");
        let placed: Vec<String> = extraction
            .exports
            .iter()
            .filter_map(|e| match e {
                ExtractedExport::Placed { module, path, .. } => Some(format!("{module}/{path}")),
                _ => None,
            })
            .collect();
        assert_eq!(
            placed,
            [
                "a/cmd",
                "a::cmd/main.rs",
                "a::b/main.rs",
                "a::cmd/main/mod.rs",
                "a::b/main/mod.rs",
                "a/u",
                "a::u/d.rs",
                "a::c/d.rs",
                "a::u/d/mod.rs",
                "a::c/d/mod.rs",
            ]
        );
    }
}
