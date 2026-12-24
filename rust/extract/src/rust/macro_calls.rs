//! The calls written in a macro's input (macros.html#macro-invocation), and the names read there
//! as values. The parser reads the input as tokens, not expressions, so a call is found by its
//! shape: a name, then a group in parentheses. What the tokens before the name say decides whether
//! a scope of the file may prove its target, as it does for a call written as code. A read is
//! found by its shape too: a name the tokens around it make nothing else of.
use std::collections::HashSet;

use tree_sitter::Node;

use super::keywords::is_name_token;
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
/// The token a closure's parameters are written between (expressions/closure-expr.html).
const CLOSURE_BAR: &str = "|";

/// How a name written as a call in a macro's input is written.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Written {
    /// A name alone, `parse(x)`: a path of one segment, which the scopes around the macro may prove.
    Bare,
    /// A name after one segment and `::`, `Kind::Leaf(x)`: the segment may name an enum of the file.
    In(String),
    /// A name no scope of the file proves: a method's after `.`, the end of a longer path, one a
    /// `fn` or `struct` declares there, one in an attribute, and one the input also writes alone,
    /// as a closure's parameter or a `let` there would.
    Unproven,
}

/// A name written as a call in a macro's input, and how it is written.
#[derive(Clone, Debug)]
pub struct WrittenCall<'t> {
    pub name: Node<'t>,
    pub written: Written,
}

/// What a macro's input writes, nested token trees included, in the order written.
#[derive(Default)]
pub struct MacroInput<'t> {
    /// The names written as calls: a name, then a group in parentheses. A name before `!` is a
    /// macro's and a name before `{` a struct's, so neither is one.
    pub calls: Vec<WrittenCall<'t>>,
    /// The names written as values: a name that is no call, with nothing before or after it that
    /// makes it a macro's, a member, a path's segment, a type or a field's name, outside an
    /// attribute, and that the input neither declares nor binds.
    pub reads: Vec<Node<'t>>,
}

/// The calls and the value reads a macro's input writes. A name the input itself declares or
/// binds, after a keyword that does so or as a closure's parameter, is read nowhere in it.
pub fn names_written<'t>(input: Node<'t>, src: &Source16) -> MacroInput<'t> {
    let mut written = MacroInput::default();
    let mut names = Names::default();
    read_tokens(input, src, false, &mut written, &mut names);
    for call in &mut written.calls {
        if call.written == Written::Bare && names.alone.contains(&src.text(call.name)) {
            call.written = Written::Unproven;
        }
    }
    written
        .reads
        .retain(|name| !names.bound.contains(&src.text(*name)));
    written
}

/// The names a macro's input writes with nothing that makes them a call, a macro, a member or a
/// path's segment (`alone`), and those of them it declares or binds (`bound`).
#[derive(Default)]
struct Names {
    alone: HashSet<String>,
    bound: HashSet<String>,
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

fn opens_with(tree: Node<'_>, delimiter: &str) -> bool {
    tree.kind() == TOKEN_TREE && tree.child(0).is_some_and(|open| open.kind() == delimiter)
}

/// Reads one token tree: its calls and value reads into `written`, and into `names` each name it
/// writes with nothing that makes it a call, a macro, a member or a path's segment.
fn read_tokens<'t>(
    tree: Node<'t>,
    src: &Source16,
    in_attribute: bool,
    written: &mut MacroInput<'t>,
    names: &mut Names,
) {
    let tokens = children(tree);
    let parameters = closure_parameters(&tokens, src);
    let kind_at = |i: usize| tokens.get(i).map(|t| t.kind());
    for (i, &token) in tokens.iter().enumerate() {
        let before = i.checked_sub(1).and_then(kind_at);
        if token.kind() == TOKEN_TREE {
            // `#[…]`, or `#![…]`; `vec![…]` is a macro's input.
            let marked = match before {
                Some(ATTRIBUTE_MARK) => true,
                Some(MACRO_MARK) => i.checked_sub(2).and_then(kind_at) == Some(ATTRIBUTE_MARK),
                _ => false,
            };
            let attribute = marked && opens_with(token, ATTRIBUTE_OPEN);
            read_tokens(token, src, in_attribute || attribute, written, names);
            continue;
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
            written.calls.push(WrittenCall {
                name: token,
                written: how,
            });
        } else if ![Some(MEMBER_ACCESS), Some(PATH_SEPARATOR)].contains(&before)
            && ![Some(MACRO_MARK), Some(PATH_SEPARATOR)].contains(&kind_at(i + 1))
        {
            names.alone.insert(src.text(token));
            let after = kind_at(i + 1);
            if parameters[i] || before.is_some_and(|kind| BINDING_KEYWORDS.contains(&kind)) {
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
    // `a::f(…)`: one segment, with no `::` before it.
    let Some((segment, rest)) = earlier.split_last() else {
        return Written::Unproven;
    };
    let text = src.text(*segment);
    let names = text == SELF_TYPE || is_name_token(*segment, src);
    let longer = rest.last().is_some_and(|t| t.kind() == PATH_SEPARATOR);
    if names && !longer {
        Written::In(text)
    } else {
        Written::Unproven
    }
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
        assert_eq!(in_function("make!(#[count(1)] x);"), ["count -"]);
        // A local variable around the macro hides the function, as for a call written as code.
        assert_eq!(
            macro_calls(&format!(
                "{ITEMS}fn pay(total: fn(u32) -> u32) {{ dbg!(total(1)); }}\n"
            )),
            ["total -"]
        );
    }
}
