//! The calls written in a macro's input (macros.html#macro-invocation), and the names read there
//! as values. The parser reads the input as tokens, not expressions, so a call is found by its
//! shape: a name, then a group in parentheses. What the tokens before the name say decides whether
//! a scope of the file, or a `use` or a module of one, may prove its target, as it does for a call
//! written as code. A read is
//! found by its shape too: a name the tokens around it make nothing else of. So is a use of a field:
//! a name after a `.` that no call's group follows.
use std::collections::HashSet;

use tree_sitter::Node;

use super::keywords::{self, RUST_KEYWORDS};
use crate::tree16::{Source16, children};

/// A delimited token tree, and the delimiter that opens a call's arguments.
const TOKEN_TREE: &str = "token_tree";
const CALL_OPEN: &str = "(";
/// The token an attribute starts with, and the one that opens its input, after `#` or `#!`
/// (attributes.html).
const ATTRIBUTE_MARK: &str = "#";
const ATTRIBUTE_OPEN: &str = "[";
/// A path's separator (paths.html), and the token a method's name follows
/// (expressions/method-call-expr.html).
const PATH_SEPARATOR: &str = "::";
const MEMBER_ACCESS: &str = ".";
/// The keywords a name then a group in parentheses declares an item after: a function and a tuple
/// struct (items/functions.html, items/structs.html).
const DECLARING_KEYWORDS: &[&str] = &["fn", "struct"];
/// The token that makes the name before it a macro's (macros.html#macro-invocation).
const MACRO_MARK: &str = "!";
/// The type `Self` names inside an implementation (paths.html#self-1).
const SELF_TYPE: &str = "Self";
/// The first name of a path that starts at the crate's root, and of those that start at the module
/// it is written in (paths.html#path-qualifiers).
const CRATE_ROOT: &str = "crate";
const FROM_MODULE: &[&str] = &["self", "super"];
/// The keyword a module's name follows, and the one that opens its body (items/modules.html).
const MODULE_KEYWORD: &str = "mod";
const BODY_OPEN: &str = "{";
/// The keyword of an import, the token that ends one and the one that takes every name of a module
/// (items/use-declarations.html).
const IMPORT_KEYWORD: &str = "use";
const IMPORT_END: &str = ";";
const IMPORT_GLOB: &str = "*";
/// The tokens a name is no value before: `!` makes it a macro's, `::` a path's segment, `:` a
/// field's or a binding's with its type, `=` one that is assigned or a named argument, `=>` the
/// left side of an arm.
const NOT_READ_BEFORE: &[&str] = &[MACRO_MARK, PATH_SEPARATOR, ":", "=", "=>"];
/// The keywords that declare or bind the name after them (items.html,
/// patterns.html#identifier-patterns).
const BINDING_KEYWORDS: &[&str] = &[
    "fn", "struct", "enum", "union", "type", "trait", "mod", "const", "static", "let", "mut",
    "ref", "for", "use",
];
/// The tokens a name is no value after: a member's `.`, a path's `::`, the `'` of a lifetime or a
/// label, and the keywords that make it a type
/// (expressions/operator-expr.html#type-cast-expressions, types/impl-trait.html).
const NOT_READ_AFTER: &[&str] = &[MEMBER_ACCESS, PATH_SEPARATOR, "'", "as", "impl", "dyn"];
/// The keywords a whole pattern follows, each with the tokens that end the pattern
/// (statements.html#let-statements, expressions/loop-expr.html#iterator-loops).
const PATTERN_KEYWORDS: &[(&str, &[&str])] = &[("let", &["=", ":", ";"]), ("for", &["in"])];
/// The tokens that write the place before them (expressions/operator-expr.html#assignment-expressions).
const ASSIGNING: &[&str] = &[
    "=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", ">>=",
];
/// The token a closure's parameters are written between (expressions/closure-expr.html).
const CLOSURE_BAR: &str = "|";

/// How a name written as a call in a macro's input is written.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Written {
    /// A name alone, `parse(x)`: a path of one segment, which the scopes around the macro may prove.
    Bare,
    /// A name after a path, `Kind::Leaf(x)` or `crate::util::parse(x)`, with the path's names: one
    /// alone may name an enum of the file, and a path a module.
    In(Vec<String>),
    /// A name no scope of the file proves: a method's after `.`, one after type arguments or a
    /// leading `::`, one in an attribute, and one the input may declare or bind itself
    /// (`Names::may_be_bound`).
    Unproven,
}

/// A name written as a call in a macro's input, and how it is written.
#[derive(Clone, Debug)]
pub struct WrittenCall<'t> {
    pub name: Node<'t>,
    pub written: Written,
    /// Whether the name, or the first of its path, is what it is around the macro, as far as the
    /// input says: it is not in the body of a module the input writes, and the input neither
    /// declares it nor has a glob import, which may give it.
    pub is_of_around: bool,
}

/// What a macro's input writes, nested token trees included, in the order written.
#[derive(Default)]
pub struct MacroInput<'t> {
    /// The names written as calls: a name, then a group in parentheses. A name before `!` is a
    /// macro's and a name before `{` a struct's, so neither is one.
    pub calls: Vec<WrittenCall<'t>>,
    /// The names written as values: a name that is no call, with nothing before or after it that
    /// makes it a macro's, a member, a path's segment, a type or a field's name, outside an
    /// attribute, and that the input itself does not declare or bind (`Names::may_be_bound`).
    pub reads: Vec<Node<'t>>,
    /// The names written as a field's, `x` in `a.x`, each with whether it is assigned there.
    pub fields: Vec<(Node<'t>, bool)>,
}

/// The calls and the value reads a macro's input writes. A name the input may declare or bind
/// itself names no item of the file, neither where it is called nor where it is read.
pub fn names_written<'t>(input: Node<'t>, src: &Source16) -> MacroInput<'t> {
    let mut written = MacroInput::default();
    let mut names = Names::default();
    read_tokens(input, src, false, false, false, &mut written, &mut names);
    for call in &mut written.calls {
        if call.written == Written::Bare && names.may_be_bound(&src.text(call.name)) {
            call.written = Written::Unproven;
        }
        call.is_of_around &= match &call.written {
            Written::Bare => !names.imports_all,
            Written::In(path) => match path[0].as_str() {
                CRATE_ROOT => true,
                first if FROM_MODULE.contains(&first) => true,
                first => !names.imports_all && !names.bound.contains(first),
            },
            Written::Unproven => false,
        };
    }
    written
        .reads
        .retain(|name| !names.may_be_bound(&src.text(*name)));
    written
}

/// The names a macro's input writes, by what their tokens say of them.
#[derive(Default)]
struct Names {
    /// Written with nothing that makes them a call, a macro, a member or a path's segment.
    alone: HashSet<String>,
    /// Written as a call's bare name.
    called: HashSet<String>,
    /// Declared or bound: after a keyword that does so, by a `use`, in the pattern of a `let` or a
    /// `for`, or as a closure's parameter.
    bound: HashSet<String>,
    /// Whether a `use` takes every name of a module.
    imports_all: bool,
}

impl Names {
    /// Whether the input may declare or bind the name itself: it does so where its tokens say so,
    /// and it may where it writes the name both alone and as a call. Tokens do not always tell a
    /// binding from a use, as a `|` after a group opens a closure's parameters or is an operator,
    /// so the name written alone may be the binding of the one called.
    fn may_be_bound(&self, name: &str) -> bool {
        self.bound.contains(name) || (self.alone.contains(name) && self.called.contains(name))
    }
}

/// Whether a token is a name, `Self` included. The grammar makes an identifier of a keyword it has no
/// token for, such as `in`, which is none.
fn is_name_token(token: Node<'_>, src: &Source16) -> bool {
    if !keywords::is_name_token(token, src) {
        return false;
    }
    let text = src.text(token);
    text == SELF_TYPE || !RUST_KEYWORDS.contains(text.as_str())
}

/// Reads what an import brings in, from the tokens after its `use` or in a group of it, into
/// `names`: each name that no `::` follows.
fn read_import(tokens: &[Node<'_>], src: &Source16, names: &mut Names) {
    for (i, &token) in tokens.iter().enumerate() {
        match token.kind() {
            IMPORT_END => return,
            IMPORT_GLOB => names.imports_all = true,
            TOKEN_TREE => read_import(&children(token), src, names),
            _ if is_name_token(token, src)
                && tokens.get(i + 1).map(|t| t.kind()) != Some(PATH_SEPARATOR) =>
            {
                names.bound.insert(src.text(token));
            }
            _ => {}
        }
    }
}

/// Whether a token ends an operand, so that a `|` after it is an operator and opens no closure's
/// parameters: a name, a literal, `self` or a group.
fn ends_operand(token: Node<'_>, src: &Source16) -> bool {
    let kind = token.kind();
    kind == TOKEN_TREE
        || kind == "self"
        || kind == "metavariable"
        || kind.ends_with("_literal")
        || is_name_token(token, src)
}

/// For each token of a token tree, whether it is written between the two `|` of a closure's
/// parameters.
fn closure_parameters(tokens: &[Node<'_>], src: &Source16) -> Vec<bool> {
    let mut inside = vec![false; tokens.len()];
    let mut i = 0;
    while i < tokens.len() {
        let opens = tokens[i].kind() == CLOSURE_BAR
            && i.checked_sub(1)
                .is_none_or(|before| !ends_operand(tokens[before], src));
        let close = opens
            .then(|| (i + 1..tokens.len()).find(|j| tokens[*j].kind() == CLOSURE_BAR))
            .flatten();
        match close {
            Some(close) => {
                inside[i + 1..close].fill(true);
                i = close + 1;
            }
            None => i += 1,
        }
    }
    inside
}

/// For each token of a token tree, whether it is written in the pattern of a `let` or a `for`. With
/// no token that ends the pattern, as in `impl Till for Coin {}`, the keyword starts none.
fn keyword_patterns(tokens: &[Node<'_>], src: &Source16) -> Vec<bool> {
    let mut inside = vec![false; tokens.len()];
    for (i, token) in tokens.iter().enumerate() {
        let Some((_, ends)) = PATTERN_KEYWORDS.iter().find(|(k, _)| *k == token.kind()) else {
            continue;
        };
        // The grammar gives `in` no token of its own kind, so an end is told by its text.
        let ends_pattern =
            |t: &Node<'_>| t.kind() != TOKEN_TREE && ends.contains(&src.text(*t).as_str());
        if let Some(length) = tokens[i + 1..].iter().position(ends_pattern) {
            inside[i + 1..i + 1 + length].fill(true);
        }
    }
    inside
}

fn opens_with(tree: Node<'_>, delimiter: &str) -> bool {
    tree.kind() == TOKEN_TREE && tree.child(0).is_some_and(|open| open.kind() == delimiter)
}

/// Reads one token tree: its calls and value reads into `written`, and into `names` each name it
/// writes. In a pattern (`in_pattern`) a name written alone is bound; `in_module` in the body of a
/// module the input writes.
fn read_tokens<'t>(
    tree: Node<'t>,
    src: &Source16,
    in_attribute: bool,
    in_pattern: bool,
    in_module: bool,
    written: &mut MacroInput<'t>,
    names: &mut Names,
) {
    let tokens = children(tree);
    let parameters = closure_parameters(&tokens, src);
    let patterns = keyword_patterns(&tokens, src);
    let kind_at = |i: usize| tokens.get(i).map(|t| t.kind());
    for (i, &token) in tokens.iter().enumerate() {
        let before = i.checked_sub(1).and_then(kind_at);
        let binds = in_pattern || parameters[i] || patterns[i];
        if token.kind() == TOKEN_TREE {
            // `#[…]`, or `#![…]`; `vec![…]` is a macro's input.
            let marked = match before {
                Some(ATTRIBUTE_MARK) => true,
                Some(MACRO_MARK) => i.checked_sub(2).and_then(kind_at) == Some(ATTRIBUTE_MARK),
                _ => false,
            };
            let attribute = marked && opens_with(token, ATTRIBUTE_OPEN);
            let module = opens_with(token, BODY_OPEN)
                && i.checked_sub(2).and_then(kind_at) == Some(MODULE_KEYWORD);
            read_tokens(
                token,
                src,
                in_attribute || attribute,
                binds,
                in_module || module,
                written,
                names,
            );
            continue;
        }
        // `use<'a>` in a type is no import (types/impl-trait.html#precise-capturing).
        if token.kind() == IMPORT_KEYWORD && kind_at(i + 1) != Some("<") {
            read_import(&tokens[i + 1..], src, names);
        }
        if !is_name_token(token, src) {
            continue;
        }
        if tokens
            .get(i + 1)
            .is_some_and(|next| opens_with(*next, CALL_OPEN))
        {
            let how = if in_attribute {
                Written::Unproven
            } else {
                written_after(&tokens[..i], src)
            };
            if before.is_some_and(|kind| DECLARING_KEYWORDS.contains(&kind)) {
                names.bound.insert(src.text(token));
            } else if how == Written::Bare {
                names.called.insert(src.text(token));
            }
            let from_root = matches!(&how, Written::In(path) if path[0] == CRATE_ROOT);
            written.calls.push(WrittenCall {
                name: token,
                written: how,
                is_of_around: !in_module || from_root,
            });
        } else if before == Some(MEMBER_ACCESS) {
            // `a.f::<T>(…)` calls a method.
            if !in_attribute && kind_at(i + 1) != Some(PATH_SEPARATOR) {
                let is_write = kind_at(i + 1).is_some_and(|next| ASSIGNING.contains(&next));
                written.fields.push((token, is_write));
            }
        } else if before != Some(PATH_SEPARATOR)
            && ![Some(MACRO_MARK), Some(PATH_SEPARATOR)].contains(&kind_at(i + 1))
        {
            names.alone.insert(src.text(token));
            let after = kind_at(i + 1);
            if binds || before.is_some_and(|kind| BINDING_KEYWORDS.contains(&kind)) {
                names.bound.insert(src.text(token));
            } else if !in_attribute
                && before.is_none_or(|kind| !NOT_READ_AFTER.contains(&kind))
                && after.is_none_or(|kind| !NOT_READ_BEFORE.contains(&kind))
            {
                written.reads.push(token);
            }
        }
    }
}

/// How a name is written, from the tokens before it in its token tree.
fn written_after(before: &[Node<'_>], src: &Source16) -> Written {
    let Some((last, earlier)) = before.split_last() else {
        return Written::Bare;
    };
    let kind = last.kind();
    if kind == MEMBER_ACCESS || DECLARING_KEYWORDS.contains(&kind) {
        return Written::Unproven;
    }
    if kind != PATH_SEPARATOR {
        return Written::Bare;
    }
    // `a::b::f(…)`: names with `::` between them, and none before the first.
    let mut path = Vec::new();
    let mut before = earlier;
    loop {
        let Some((segment, rest)) = before.split_last() else {
            return Written::Unproven;
        };
        let text = src.text(*segment);
        let starts = text == CRATE_ROOT || FROM_MODULE.contains(&text.as_str());
        if !starts && !is_name_token(*segment, src) {
            return Written::Unproven;
        }
        path.push(text);
        match rest.split_last() {
            Some((separator, rest)) if separator.kind() == PATH_SEPARATOR => before = rest,
            _ => break,
        }
    }
    path.reverse();
    Written::In(path)
}

#[cfg(test)]
mod tests {
    use crate::rust::extract_rust;

    /// The calls a macro's input makes in `text`, as `name` and the row of the symbol the file's
    /// scopes prove for it, `-` for none.
    fn macro_calls(text: &str) -> Vec<String> {
        let extraction = extract_rust("src/cart.rs", text).expect("a Rust file");
        extraction
            .edges
            .iter()
            .filter(|e| e.in_macro == Some(1) && e.kind == "calls")
            .map(|e| {
                let target = e.target.map_or("-".to_string(), |t| {
                    extraction.symbols[t].qualified_name.clone()
                });
                format!("{} {target}", e.dst_name)
            })
            .collect()
    }

    const ITEMS: &str = "struct Coin(u32);\nstruct Till { open: u32 }\nenum Kind { Leaf(u32), Bare }\nfn total(n: u32) -> u32 { n }\nfn count() -> u32 { 0 }\n";

    fn in_function(body: &str) -> Vec<String> {
        macro_calls(&format!("{ITEMS}fn pay(xs: Vec<u32>) {{ {body} }}\n"))
    }

    #[test]
    fn a_call_in_a_macro_input_resolves_to_the_function_its_scopes_prove() {
        assert_eq!(in_function("assert_eq!(total(1), 3);"), ["total total"]);
        assert_eq!(
            in_function("println!(\"{}\", vec![total(1), total(2)]);"),
            ["total total", "total total"]
        );
        assert_eq!(
            in_function("write!(out, \"{}\", format!(\"{}\", count()));"),
            ["count count"]
        );
        assert_eq!(in_function("dbg!(Coin(1));"), ["Coin Coin"]);
        assert_eq!(in_function("matches!(k, Kind::Leaf(_));"), ["Leaf Kind"]);
        assert_eq!(
            in_function("let y = own::select! { x = total(1) => x, };"),
            ["total total"]
        );
    }

    #[test]
    fn a_macro_input_makes_no_target_of_a_method_a_longer_path_or_a_name_not_declared() {
        assert_eq!(in_function("assert!(xs.count() > 0);"), ["count -"]);
        assert_eq!(in_function("assert!(far::count() > 0);"), ["count -"]);
        assert_eq!(in_function("assert!(far::Kind::Leaf(1));"), ["Leaf -"]);
        assert_eq!(in_function("assert!(other(1) > 0);"), ["other -"]);
    }

    #[test]
    fn a_macro_input_makes_no_call_of_a_nested_macro_a_keyword_or_a_struct_expression() {
        assert_eq!(in_function("dbg!(total!(1));"), [""; 0]);
        assert_eq!(in_function("dbg!(if (a) { 1 } else { 2 });"), [""; 0]);
        assert_eq!(in_function("dbg!(match (a) { _ => return (1) });"), [""; 0]);
        assert_eq!(in_function("dbg!(Till { open: 1 });"), [""; 0]);
    }

    #[test]
    fn a_macro_input_that_declares_or_binds_a_name_proves_no_target_for_it() {
        assert_eq!(
            in_function("make!(fn total(n: u32) -> u32 { n });"),
            ["total -"]
        );
        assert_eq!(in_function("make!(struct Coin(u32););"), ["Coin -"]);
        assert_eq!(in_function("each!(|total| total(1));"), ["total -"]);
        assert_eq!(
            in_function("make!(fn total(n: u32) {} total(1));"),
            ["total -", "total -"]
        );
        assert_eq!(in_function("make!(#[count(1)] x);"), ["count -"]);
        // A local variable around the macro hides the function, as for a call written as code.
        assert_eq!(
            macro_calls(&format!(
                "{ITEMS}fn pay(total: fn(u32) -> u32) {{ dbg!(total(1)); }}\n"
            )),
            ["total -"]
        );
    }

    /// The calls in the macros' inputs of `body`, each with the module and the name there that
    /// another module may declare it by, `-` for none.
    fn through(body: &str) -> Vec<String> {
        let text = format!(
            "use crate::util::{{helper, other as again}};\nmod near;\nuse crate::far;\nfn pay() {{ {body} }}\n"
        );
        let extraction = extract_rust("src/cart.rs", &text).expect("a Rust file");
        extraction
            .edges
            .iter()
            .filter(|e| e.in_macro == Some(1) && e.kind == "calls")
            .map(|e| match e.key.as_deref() {
                Some([module, name]) => format!("{} {module} {name}", e.dst_name),
                _ => format!("{} -", e.dst_name),
            })
            .collect()
    }

    #[test]
    fn a_call_in_a_macro_input_names_the_module_the_same_call_written_as_code_does() {
        for (call, named) in [
            ("helper(1)", "helper crate::util helper"),
            ("again(1)", "again crate::util other"),
            ("near::cut(1)", "cut self::near cut"),
            ("far::deep::cut(1)", "cut crate::far::deep cut"),
            ("crate::a::b::cut(1)", "cut crate::a::b cut"),
            ("self::near::cut(1)", "cut self::near cut"),
            ("super::cut(1)", "cut self::super cut"),
            ("::near::cut(1)", "cut -"),
            ("near::<u8>::cut(1)", "cut -"),
            ("unknown::cut(1)", "cut -"),
            ("unknown(1)", "unknown -"),
            ("x.helper(1)", "helper -"),
        ] {
            assert_eq!(through(&format!("println!(\"{{}}\", {call});")), [named]);
        }
        // A macro before it that may declare an item proves nothing for a call written as code either;
        // the macro the call is in is none of those.
        assert_eq!(through("other::it!(); dbg!(helper(1));"), ["helper -"]);
        assert_eq!(
            through("other::it!(helper(1)); other::it!(crate::a::cut(1));"),
            ["helper -", "cut crate::a cut"]
        );
        assert_eq!(
            through("{ other::it!(helper(1)); }"),
            ["helper crate::util helper"]
        );
    }

    #[test]
    fn a_macro_input_that_declares_imports_or_moves_a_name_names_no_module_for_it() {
        for (body, named) in [
            ("make!(|helper| helper(1));", "helper -"),
            ("make!(use a::helper; helper(1));", "helper -"),
            ("make!(use a::{b, c as helper}; helper(1));", "helper -"),
            ("make!(use a::*; helper(1));", "helper -"),
            ("make!(use a::*; near::cut(1));", "cut -"),
            ("make!(use a::near; near::cut(1));", "cut -"),
            ("make!(mod near { } near::cut(1));", "cut -"),
            ("make!(mod m { use super::*; helper(1) });", "helper -"),
            ("make!(mod m { super::cut(1) });", "cut -"),
            ("make!(mod m { { near::cut(1) } });", "cut -"),
            // What an import's path goes through is not what it brings in.
            ("make!(use near::b; near::cut(1));", "cut self::near cut"),
            ("make!(mod m { crate::a::cut(1) });", "cut crate::a cut"),
        ] {
            assert_eq!(through(body), [named], "{body}");
        }
    }

    #[test]
    fn a_keyword_before_a_group_in_a_macro_input_is_no_call() {
        for body in [
            "each!(for x in (a) {});",
            "each!(if a {} else (b));",
            "each!(move (a));",
        ] {
            assert_eq!(in_function(body), [""; 0], "{body}");
        }
    }

    /// The names a macro's input in `body` reads as values, that the file's scopes prove.
    fn macro_reads(body: &str) -> Vec<String> {
        let text = format!("{ITEMS}fn pay(xs: Vec<u32>) {{ {body} }}\n");
        let extraction = extract_rust("src/cart.rs", &text).expect("a Rust file");
        extraction
            .edges
            .iter()
            .filter(|e| e.in_macro == Some(1) && e.kind == "references")
            .map(|e| e.dst_name.clone())
            .collect()
    }

    #[test]
    fn a_closure_parameter_of_a_macro_input_is_neither_called_nor_read_there() {
        for body in [
            "each!(|total| total(1));",
            "each!(|total| total(total));",
            // After a group a `|` may be an operator, or open the parameters.
            "each!(if (a) return (7) |total| total(1));",
            "each!((7) |n, total| total(1));",
            "each!(|(n, total)| total(1));",
        ] {
            assert_eq!(in_function(body), ["total -"], "{body}");
            assert_eq!(macro_reads(body), [""; 0], "{body}");
        }
        assert_eq!(macro_reads("each!(|(n, total)| total);"), [""; 0]);
    }

    #[test]
    fn a_let_or_for_pattern_of_a_macro_input_is_neither_called_nor_read_there() {
        for body in [
            "make!(let total = f; total(1));",
            "make!(let total: F = f; total(1));",
            "make!(let (n, total) = f; total(1));",
            "make!(let Till { open: total } = f; { total(1) });",
            "make!(for (n, total) in fs { total(1) });",
        ] {
            assert_eq!(in_function(body), ["total -"], "{body}");
            assert_eq!(macro_reads(body), [""; 0], "{body}");
        }
        assert_eq!(macro_reads("make!(let (n, total) = f; total);"), [""; 0]);
        // The value a `let` binds and what a `for` goes over are read, as is a name in the body of
        // an implementation.
        assert_eq!(macro_reads("make!(let n = total; n);"), ["total"]);
        assert_eq!(macro_reads("make!(for n in total { n });"), ["total"]);
        assert_eq!(
            macro_reads("make!(impl Shop for Till { [total] });"),
            ["total"]
        );
    }
}
