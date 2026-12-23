//! Each tool's own modules (docs/RUST_MIGRATION.md, "Step 8: each tool's own modules"): the gaps
//! one Python tool shows and the other does not. Each is an overlay of the repo's files that keeps
//! every position the tool is asked at: the tool answers again, on the overlay, the calls it left
//! unresolved where the overlay changed what it reads, and a call takes the answer when it
//! resolves. An answer that does not resolve leaves the call as it was: a missed edge, never a
//! wrong one.
//!
//! - **A class bound again** (`rebound`, Pyrefly's). `Attribute = _add_hash(_add_repr(Attribute))`
//!   at the top of a module, where `class Attribute` is written above it and each def called
//!   returns, on every path, the parameter the class is given to: Python binds the name to the class
//!   again. Pyrefly types the name by the def's return, `type` when the parameter is annotated so,
//!   and leaves each construction of it unresolved. The overlay writes the class's name in place of
//!   the call, `Attribute = Attribute`, padded with spaces.
//! - **Code after `assert obj.flag`** (`asserts`, ty's). ty narrows `obj.flag` by the assert; a flag
//!   that ty types `Literal[False]`, or narrowed to it by an earlier `assert not obj.flag`, makes
//!   the rest of the block unreachable, and ty answers nothing there. The overlay writes such an
//!   assert, `assert obj.flag` or `assert not obj.flag`, as the expression statement
//!   `0 or   obj.flag`, which narrows nothing and binds nothing; the calls after it in its def are
//!   asked again.
//! - **A submodule reached as an attribute** (`submodules`, ty's). `requests.cookies.X()` in a file
//!   that imports `requests` and never `requests.cookies`: Python finds the submodule as an attribute
//!   of the package once any module imported it, and the call ran, so it had. ty types the attribute
//!   only when the file imports the submodule itself. The overlay appends `import requests.cookies`
//!   at the file's end, where no position moves, for a submodule that is a file of the repo and that
//!   its package's `__init__.py` binds by no other statement.
use std::collections::{HashMap, HashSet};

use tree_sitter::{Node, Parser};

use crate::contract::{ToolAnswer, ToolCall, ToolInput};
use crate::pytest_fixtures::{
    Parsed, definition, module_file, named, own_nodes, parameter_name, rebinds,
};
use crate::python_init::Constructions;
use crate::python_types::RunAgain;
use crate::python_values::{Binding, bindings_of};

/// The text an assert's keyword is written as in the overlay: an expression statement, as long.
const NO_ASSERT: &str = "0 or  ";

/// The files of an overlay, and which unresolved calls the tool is asked again.
pub struct Overlay {
    pub files: Vec<(String, String)>,
    pub asked: Asked,
}

/// The calls asked again, by their file and UTF-16 position.
pub enum Asked {
    /// The calls within these ranges of a file.
    Within(HashMap<String, Vec<(u32, u32)>>),
    /// Every call but those within these ranges of a file: the text the overlay replaced.
    AllBut(HashMap<String, Vec<(u32, u32)>>),
}

impl Asked {
    fn asks(&self, call: &ToolCall) -> bool {
        let inside = |ranges: &HashMap<String, Vec<(u32, u32)>>| {
            ranges
                .get(&call.path)
                .is_some_and(|r| r.iter().any(|(s, e)| *s <= call.pos && call.pos < *e))
        };
        match self {
            Asked::Within(r) => inside(r),
            Asked::AllBut(r) => !inside(r),
        }
    }
}

/// Asks the tool again, on the overlay, each call the overlay asks that is still unresolved; a call
/// takes the second answer when it resolves the call.
pub fn answer_again(
    input: &ToolInput,
    overlay: &Overlay,
    again: RunAgain,
    constructions: &Constructions,
    answers: &mut [ToolAnswer],
) {
    let wanted: Vec<usize> = input
        .calls
        .iter()
        .enumerate()
        .filter(|(i, c)| {
            matches!(answers[*i], ToolAnswer::Unresolved { .. }) && overlay.asked.asks(c)
        })
        .map(|(i, _)| i)
        .collect();
    if wanted.is_empty() {
        return;
    }
    let Ok(types) = again(&overlay.files) else {
        return;
    };
    let calls: Vec<ToolCall> = wanted.iter().map(|i| input.calls[*i].clone()).collect();
    let second = types.answer_calls(&input.nodes, &calls, &overlay.files, constructions);
    for (i, answer) in wanted.iter().zip(second) {
        if matches!(answer, ToolAnswer::Resolved { .. }) {
            answers[*i] = answer;
        }
    }
}

fn parser() -> Parser {
    let mut parser = Parser::new();
    let _ = parser.set_language(&tree_sitter_python::LANGUAGE.into());
    parser
}

/// A file's text with each byte range replaced, every character of it by spaces as wide in UTF-16
/// and every line break kept, after the text written at its start: positions after it do not move.
fn blanked(p: &Parsed, ranges: &[(usize, usize, String)]) -> String {
    let mut out = String::with_capacity(p.text.len());
    let mut at = 0;
    let mut sorted: Vec<&(usize, usize, String)> = ranges.iter().collect();
    sorted.sort_by_key(|r| r.0);
    for (start, end, written) in sorted {
        out.push_str(&p.text[at..*start]);
        let mut left = written.chars();
        for c in p.text[*start..*end].chars() {
            if c == '\n' || c == '\r' {
                out.push(c);
                continue;
            }
            for _ in 0..c.len_utf16() {
                out.push(left.next().unwrap_or(' '));
            }
        }
        at = *end;
    }
    out.push_str(&p.text[at..]);
    out
}

/// The parameter a def of the top of a module returns on every path: every `return` gives that
/// parameter by its name, the body ends in such a `return`, nothing binds the name again, and the
/// def is neither decorated, async nor a generator. With its position among the positional
/// parameters.
fn returned_parameter<'p>(p: &'p Parsed, statement: Node<'_>) -> Option<(usize, &'p str)> {
    let (def, decorators) = definition(statement)?;
    if def.kind() != "function_definition"
        || !decorators.is_empty()
        || p.src(def).starts_with("async")
    {
        return None;
    }
    let body = def.child_by_field_name("body")?;
    let last = named(body).into_iter().rfind(|n| n.kind() != "comment")?;
    let name_of = |r: Node<'_>| {
        named(r)
            .into_iter()
            .next()
            .filter(|v| v.kind() == "identifier")
            .map(|v| p.src(v))
    };
    if last.kind() != "return_statement" {
        return None;
    }
    let name = name_of(last)?;
    for n in own_nodes(body) {
        match n.kind() {
            "yield" => return None,
            "return_statement" if name_of(n) != Some(name) => return None,
            _ => {}
        }
    }
    if rebinds(p, body, name) {
        return None;
    }
    let mut index = 0;
    for x in named(def.child_by_field_name("parameters")?) {
        match x.kind() {
            "identifier" | "default_parameter" | "typed_parameter" | "typed_default_parameter"
                if !p.src(x).starts_with('*') =>
            {
                if parameter_name(p, x) == Some(name) {
                    return Some((index, name));
                }
                index += 1;
            }
            // A parameter after `*` or `*args` is given by name only.
            "keyword_separator" | "list_splat_pattern" | "dictionary_splat_pattern" => break,
            "typed_parameter" => break,
            _ => {}
        }
    }
    None
}

/// Whether a value is the class `class`, as Python runs it: the name, or a call of a def of
/// `pass` given such a value for the parameter it returns, by its position or its name.
fn holds_class(
    p: &Parsed,
    value: Node<'_>,
    class: &str,
    pass: &HashMap<&str, (usize, &str)>,
) -> bool {
    match value.kind() {
        "identifier" => p.src(value) == class,
        "call" => {
            let Some(function) = value.child_by_field_name("function") else {
                return false;
            };
            let Some(&(index, name)) = pass.get(p.src(function)) else {
                return false;
            };
            if function.kind() != "identifier" {
                return false;
            }
            let mut positional = Vec::new();
            let mut by_name = None;
            let Some(arguments) = value.child_by_field_name("arguments") else {
                return false;
            };
            if arguments.kind() != "argument_list" {
                return false;
            }
            for a in named(arguments) {
                match a.kind() {
                    "list_splat" | "dictionary_splat" => return false,
                    "comment" => {}
                    "keyword_argument" => {
                        if a.child_by_field_name("name").map(|n| p.src(n)) == Some(name) {
                            by_name = a.child_by_field_name("value");
                        }
                    }
                    _ => positional.push(a),
                }
            }
            let given = positional.get(index).copied().or(by_name);
            given.is_some_and(|g| holds_class(p, g, class, pass))
        }
        _ => false,
    }
}

/// The `rebound` overlay, Pyrefly's: each name the top of a module binds to its class again, through
/// defs that return the class they are given. None when no file has one.
pub fn rebound_overlay(files: &[(String, String)]) -> Option<Overlay> {
    let mut parser = parser();
    let mut out = files.to_vec();
    let mut replaced: HashMap<String, Vec<(u32, u32)>> = HashMap::new();
    for (k, (rel, text)) in files.iter().enumerate() {
        if !rel.ends_with(".py") {
            continue;
        }
        let Some(p) = Parsed::new(&mut parser, rel, text) else {
            continue;
        };
        let root = p.tree.root_node();
        let statements = named(root);
        let bindings = bindings_of(&p, root);
        // The defs of the top that return a parameter, each bound by its def alone.
        let pass: HashMap<&str, (usize, &str)> = statements
            .iter()
            .filter_map(|s| {
                let returned = returned_parameter(&p, *s)?;
                let (def, _) = definition(*s)?;
                let name = p.src(def.child_by_field_name("name")?);
                matches!(
                    bindings.get(name).map(Vec::as_slice),
                    Some([Binding::Def(_)])
                )
                .then_some((name, returned))
            })
            .collect();
        if pass.is_empty() {
            continue;
        }
        // Each class of the top, by the byte its statement ends at.
        let classes: HashMap<&str, usize> = statements
            .iter()
            .filter_map(|s| {
                let (def, _) = definition(*s)?;
                (def.kind() == "class_definition")
                    .then(|| Some((p.src(def.child_by_field_name("name")?), s.end_byte())))?
            })
            .collect();
        let mut rebinding: HashMap<&str, Vec<Node<'_>>> = HashMap::new();
        for s in &statements {
            let Some(a) = named(*s)
                .into_iter()
                .next()
                .filter(|a| s.kind() == "expression_statement" && a.kind() == "assignment")
            else {
                continue;
            };
            let (Some(left), Some(right)) = (
                a.child_by_field_name("left"),
                a.child_by_field_name("right"),
            ) else {
                continue;
            };
            let name = p.src(left);
            if left.kind() == "identifier"
                && right.kind() == "call"
                && classes.get(name).is_some_and(|end| *end <= s.start_byte())
                && holds_class(&p, right, name, &pass)
            {
                rebinding.entry(name).or_default().push(right);
            }
        }
        let mut ranges: Vec<(usize, usize, String)> = Vec::new();
        for (name, values) in rebinding {
            // The class's statement and these assignments are the name's only bindings.
            if bindings.get(name).map_or(0, Vec::len) != values.len() + 1 {
                continue;
            }
            for v in values {
                ranges.push((v.start_byte(), v.end_byte(), name.to_string()));
            }
        }
        if ranges.is_empty() {
            continue;
        }
        out[k].1 = blanked(&p, &ranges);
        replaced.insert(
            rel.clone(),
            ranges
                .iter()
                .map(|(s, e, _)| (p.to16[*s], p.to16[*e]))
                .collect(),
        );
    }
    (!replaced.is_empty()).then_some(Overlay {
        files: out,
        asked: Asked::AllBut(replaced),
    })
}

/// Whether an assert's test is an attribute, `obj.flag`, or its negation, `not obj.flag`.
fn asserts_a_flag(statement: Node<'_>) -> bool {
    let tests = named(statement);
    let Some(mut test) = tests.first().copied() else {
        return false;
    };
    if test.kind() == "not_operator"
        && let Some(argument) = test.child_by_field_name("argument")
    {
        test = argument;
    }
    test.kind() == "attribute"
}

/// The `asserts` overlay, ty's: each `assert obj.flag` and `assert not obj.flag` written so it
/// narrows nothing; the calls after one, to the end of the def around it, are asked again.
pub fn assert_overlay(files: &[(String, String)]) -> Option<Overlay> {
    let mut parser = parser();
    let mut out = files.to_vec();
    let mut after: HashMap<String, Vec<(u32, u32)>> = HashMap::new();
    for (k, (rel, text)) in files.iter().enumerate() {
        if !rel.ends_with(".py") || !text.contains("assert") {
            continue;
        }
        let Some(p) = Parsed::new(&mut parser, rel, text) else {
            continue;
        };
        let mut ranges: Vec<(usize, usize, String)> = Vec::new();
        let mut asked: Vec<(u32, u32)> = Vec::new();
        let mut stack = vec![p.tree.root_node()];
        while let Some(n) = stack.pop() {
            stack.extend(named(n));
            if n.kind() != "assert_statement" || !asserts_a_flag(n) {
                continue;
            }
            let start = n.start_byte();
            ranges.push((start, start + "assert".len(), NO_ASSERT.to_string()));
            let mut scope = n;
            while let Some(up) = scope.parent() {
                scope = up;
                if up.kind() == "function_definition" {
                    break;
                }
            }
            asked.push((p.to16[n.end_byte()], p.to16[scope.end_byte()]));
        }
        if ranges.is_empty() {
            continue;
        }
        out[k].1 = blanked(&p, &ranges);
        after.insert(rel.clone(), asked);
    }
    (!after.is_empty()).then_some(Overlay {
        files: out,
        asked: Asked::Within(after),
    })
}

/// The dotted names a file's own `import` statements import, at any depth, and the names `import a`
/// binds at its top.
fn imported(p: &Parsed) -> (HashSet<String>, HashSet<String>) {
    let mut dotted = HashSet::new();
    let mut plain = HashSet::new();
    let mut stack = vec![p.tree.root_node()];
    while let Some(n) = stack.pop() {
        stack.extend(named(n));
        if n.kind() != "import_statement" {
            continue;
        }
        let top = n.parent().is_some_and(|b| b.kind() == "module");
        for name in named(n) {
            if name.kind() == "dotted_name" {
                let module = p.src(name).to_string();
                if top && !module.contains('.') {
                    plain.insert(module.clone());
                }
                dotted.insert(module);
            }
        }
    }
    (dotted, plain)
}

/// Whether a package's `__init__.py` binds `name` by nothing but an import of its submodule of that
/// name, so the attribute is the submodule.
fn binds_only_the_submodule(p: &Parsed, package: &str, name: &str) -> bool {
    use crate::pytest_fixtures::Import;
    let bindings = bindings_of(p, p.tree.root_node());
    bindings.get(name).is_none_or(|all| {
        all.iter().all(|b| match b {
            // `from . import sub` in `src/pkg/__init__.py` imports from `src.pkg`.
            Binding::Import(Import::Name { module, name: n }) => {
                n == name && (module == package || module.ends_with(&format!(".{package}")))
            }
            Binding::Import(Import::Module {
                module,
                alias: false,
            }) => *module == format!("{package}.{name}"),
            _ => false,
        })
    })
}

/// The `submodules` overlay, ty's: each submodule of the repo a file reaches as an attribute of a
/// package it imports, `pkg.sub.X`, and never imports itself, imported at the file's end.
pub fn submodule_overlay(files: &[(String, String)]) -> Option<Overlay> {
    let mut parser = parser();
    let by_rel: HashMap<&str, usize> = files
        .iter()
        .enumerate()
        .map(|(i, (r, _))| (r.as_str(), i))
        .collect();
    let mut inits: HashMap<usize, Option<Parsed>> = HashMap::new();
    let mut out = files.to_vec();
    let mut whole: HashMap<String, Vec<(u32, u32)>> = HashMap::new();
    for (k, (rel, text)) in files.iter().enumerate() {
        if !rel.ends_with(".py") {
            continue;
        }
        let Some(p) = Parsed::new(&mut parser, rel, text) else {
            continue;
        };
        let (dotted, plain) = imported(&p);
        if plain.is_empty() {
            continue;
        }
        let mut wanted: Vec<String> = Vec::new();
        let mut stack = vec![p.tree.root_node()];
        while let Some(n) = stack.pop() {
            if n.kind() != "attribute" {
                stack.extend(named(n));
                continue;
            }
            // An attribute chain of names from a package imported plainly, `pkg.sub.X`.
            let Some(chain) = crate::pytest_fixtures::dotted(&p, n) else {
                stack.extend(named(n));
                continue;
            };
            let parts: Vec<&str> = chain.split('.').collect();
            if !plain.contains(parts[0]) {
                continue;
            }
            for depth in 2..parts.len() {
                let module = parts[..depth].join(".");
                let package = parts[..depth - 1].join(".");
                let (Some(package_file), Some(_)) = (
                    module_file(&by_rel, &package, rel),
                    module_file(&by_rel, &module, rel),
                ) else {
                    break;
                };
                if dotted.contains(&module) {
                    continue;
                }
                if !files[package_file].0.ends_with("__init__.py") {
                    break;
                }
                let init = inits.entry(package_file).or_insert_with(|| {
                    let (r, t) = &files[package_file];
                    Parsed::new(&mut parser, r, t)
                });
                let Some(init) = init.as_ref() else {
                    break;
                };
                if !binds_only_the_submodule(init, &package, parts[depth - 1]) {
                    break;
                }
                if !wanted.contains(&module) {
                    wanted.push(module);
                }
            }
        }
        if wanted.is_empty() {
            continue;
        }
        wanted.sort();
        let mut text = text.clone();
        if !text.ends_with('\n') {
            text.push('\n');
        }
        for module in &wanted {
            text.push_str(&format!("import {module}\n"));
        }
        out[k].1 = text;
        whole.insert(rel.clone(), vec![(0, u32::MAX)]);
    }
    (!whole.is_empty()).then_some(Overlay {
        files: out,
        asked: Asked::Within(whole),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(files: &[(&str, &str)]) -> Vec<(String, String)> {
        files
            .iter()
            .map(|(a, b)| (a.to_string(), b.to_string()))
            .collect()
    }

    fn call(path: &str, pos: u32) -> ToolCall {
        ToolCall {
            path: path.to_string(),
            pos,
            name: "f".to_string(),
            in_macro: false,
            read: false,
        }
    }

    fn pos_of(text: &str, needle: &str) -> u32 {
        text[..text.find(needle).expect("needle")]
            .encode_utf16()
            .count() as u32
    }

    /// attrs' form: Python binds `Attribute` to the class again, as `_add_hash` returns its `cls`
    /// on every path, through `_add_repr`, whose parameter has a default.
    const ATTRS: &str = "def _add_hash(cls: type, attrs):\n    cls.__hash__ = None\n    return cls\n\ndef _add_repr(cls, ns=None, attrs=None):\n    if ns:\n        return cls\n    return cls\n\nclass Attribute:\n    def __init__(self, name):\n        self.name = name\n\nAttribute = _add_hash(\n    _add_repr(Attribute, attrs=1), attrs=2\n)  # é\nx = Attribute(\"a\")\n";

    #[test]
    fn a_class_bound_again_through_defs_that_return_it_is_written_as_the_class() {
        let files = repo(&[("m.py", ATTRS)]);
        let o = rebound_overlay(&files).expect("an overlay");
        let text = &o.files[0].1;
        assert!(text.contains("\nAttribute = Attribute \n"), "{text}");
        assert!(!text.contains("_add_hash(\n"), "{text}");
        // Every position the tool is asked at is the original's.
        assert_eq!(text.encode_utf16().count(), ATTRS.encode_utf16().count());
        assert_eq!(text.lines().count(), ATTRS.lines().count());
        assert_eq!(
            pos_of(text, "x = Attribute("),
            pos_of(ATTRS, "x = Attribute(")
        );
        // The construction after it is asked again; the calls the overlay removed are not.
        assert!(
            o.asked
                .asks(&call("m.py", pos_of(ATTRS, "Attribute(\"a\")")))
        );
        assert!(
            !o.asked
                .asks(&call("m.py", pos_of(ATTRS, "_add_repr(Attribute")))
        );
    }

    #[test]
    fn a_def_that_may_return_anything_else_proves_no_class() {
        for def in [
            // Falls off its end on one path.
            "def wrap(cls):\n    if cls:\n        return cls\n",
            // Returns another value on one path.
            "def wrap(cls):\n    if cls:\n        return None\n    return cls\n",
            // Binds its parameter again.
            "def wrap(cls):\n    cls = object\n    return cls\n",
            // A decorator may change what a call of it returns.
            "@cache\ndef wrap(cls):\n    return cls\n",
            // A generator.
            "def wrap(cls):\n    yield 1\n    return cls\n",
        ] {
            let text = format!("{def}\nclass C:\n    pass\n\nC = wrap(C)\n");
            assert!(
                rebound_overlay(&repo(&[("m.py", &text)])).is_none(),
                "{def}"
            );
        }
        // The class given for another parameter, or a name bound by anything else again.
        let other =
            "def wrap(cls, other):\n    return cls\n\nclass C:\n    pass\n\nC = wrap(1, C)\n";
        assert!(rebound_overlay(&repo(&[("m.py", other)])).is_none());
        let twice = "def wrap(cls):\n    return cls\n\nclass C:\n    pass\n\nC = wrap(C)\nC = 3\n";
        assert!(rebound_overlay(&repo(&[("m.py", twice)])).is_none());
        // The class written below the call: the name holds no class there.
        let below = "def wrap(cls):\n    return cls\n\nC = wrap(C)\n\nclass C:\n    pass\n";
        assert!(rebound_overlay(&repo(&[("m.py", below)])).is_none());
    }

    /// Starlette's form: ty types `modified` `Literal[False]` after `assert not session.modified`,
    /// so `assert session.modified` makes the rest of the def unreachable to it, though Python runs it.
    const SESSION: &str = "class Session(dict):\n    modified: bool = False\n\ndef test():\n    session = Session()\n    assert not session.modified\n    session[\"a\"] = 1\n    assert session.modified, \"set\"\n    session.clear()\n    assert len(session) == 0\n\ndef other():\n    session.clear()\n";

    #[test]
    fn an_assert_of_a_flag_is_written_so_it_narrows_nothing() {
        let files = repo(&[("t.py", SESSION)]);
        let o = assert_overlay(&files).expect("an overlay");
        let text = &o.files[0].1;
        assert!(text.contains("    0 or   not session.modified\n"), "{text}");
        assert!(
            text.contains("    0 or   session.modified, \"set\"\n"),
            "{text}"
        );
        // An assert of anything else narrows as it did.
        assert!(text.contains("    assert len(session) == 0\n"), "{text}");
        assert_eq!(text.len(), SESSION.len());
        let p = Parsed::new(&mut parser(), "t.py", text).expect("parsed");
        assert!(!p.tree.root_node().has_error(), "{text}");
        // The calls after a rewritten assert, in its def, are asked again; no other call is.
        assert!(
            o.asked
                .asks(&call("t.py", pos_of(SESSION, "session.clear()")))
        );
        assert!(!o.asked.asks(&call("t.py", pos_of(SESSION, "Session()"))));
        let in_other = SESSION.rfind("session.clear()").unwrap();
        assert!(!o.asked.asks(&call("t.py", in_other as u32)));
        assert!(assert_overlay(&repo(&[("t.py", "assert x == 1\n")])).is_none());
    }

    const INIT: &str = "from . import cookies\nfrom .auth import HTTPBasicAuth\n";

    #[test]
    fn a_submodule_reached_as_an_attribute_is_imported_at_the_files_end() {
        let test = "import requests\n\ndef test():\n    requests.auth.HTTPDigestAuth()\n    requests.cookies.Jar()\n    requests.get()\n";
        let files = repo(&[
            ("src/requests/__init__.py", INIT),
            ("src/requests/auth.py", "class HTTPDigestAuth:\n    pass\n"),
            ("src/requests/cookies.py", "class Jar:\n    pass\n"),
            ("tests/test_a.py", test),
        ]);
        let o = submodule_overlay(&files).expect("an overlay");
        let text = &o.files[3].1;
        assert_eq!(
            text,
            &format!("{test}import requests.auth\nimport requests.cookies\n")
        );
        assert!(
            o.asked
                .asks(&call("tests/test_a.py", pos_of(test, "HTTPDigestAuth")))
        );
        assert!(!o.asked.asks(&call("src/requests/auth.py", 0)));
    }

    #[test]
    fn a_submodule_imported_or_bound_otherwise_is_left_as_it_is() {
        let imported = "import requests\nimport requests.auth\n\nrequests.auth.HTTPDigestAuth()\n";
        let files = repo(&[
            ("requests/__init__.py", INIT),
            ("requests/auth.py", "class HTTPDigestAuth:\n    pass\n"),
            ("t.py", imported),
        ]);
        assert!(submodule_overlay(&files).is_none());
        // The package binds `auth` to something else than its submodule.
        let rebinding = "from .other import thing as auth\n";
        let files = repo(&[
            ("requests/__init__.py", rebinding),
            ("requests/auth.py", "class HTTPDigestAuth:\n    pass\n"),
            (
                "t.py",
                "import requests\n\nrequests.auth.HTTPDigestAuth()\n",
            ),
        ]);
        assert!(submodule_overlay(&files).is_none());
        // No file of the repo is that module.
        let files = repo(&[
            ("requests/__init__.py", INIT),
            (
                "t.py",
                "import requests\n\nrequests.adapters.HTTPAdapter()\n",
            ),
        ]);
        assert!(submodule_overlay(&files).is_none());
    }
}
