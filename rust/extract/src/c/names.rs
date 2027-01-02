//! The name a declarator of C or C++ gives its node (C11 6.7.6; [dcl.decl]), and none where the parser broke
//! the declaration so that the name cannot be told.
//!
//! The grammar expands no macro, so a macro in a declaration is a word too many. Its parser then skips words
//! as an error, or makes up a token nobody wrote. What it does to a name follows from the shape alone:
//! - **Words skipped before the name**, and a `*` or `&` among them, are specifiers, types or macros,
//!   `const char *ZEXPORT f(int)`: the name stands.
//! - **Any other token skipped before it**, a `(`, a `,` or a `.`, is the rest of another declaration, such
//!   as the head of the function whose parameter this is: no name. But a `;` ends that other declaration, and
//!   a group in parentheses right after the type is the arguments of a macro that gives it, `M(T) *f()`.
//! - **A `::` nobody wrote** joins a type to the name after it, `EXPORT ns::T f()` read as `ns::T::f`. A
//!   function's name is what follows; without parameters, `T m MACRO` and `MACRO T m` look the same: no name.
//! - **A word skipped after a name alone**, `A b c;`, leaves the same doubt: no name. So does a
//!   `;` nobody wrote after it, `FIELDS T` of `FIELDS T m;`, but not before a macro's call, `T m GUARDED(mu);`.
//! - **A keyword** is no name (C11 6.4.1; [lex.key]).
use tree_sitter::Node;

use super::declarators::is_misread_width;
use super::family::{NAME_TYPES, WRAPPERS};
use super::tokens::{Tokens, is, is_keyword, is_word, leaf_units};
use crate::tree16::{COMMENT_TYPES, Source16, children, end, named, start};

/// The wrappers that leave a declarator's type as it is: parentheses (C11 6.7.6 p6), an attribute and an initializer.
const TRANSPARENT_WRAPPERS: &[&str] = &[
    "parenthesized_declarator",
    "attributed_declarator",
    "init_declarator",
];

/// A pointer after a qualified name, `*f` of `T::*f`.
const MEMBER_POINTER: &str = "pointer_type_declarator";

/// The words of an error that may be specifiers, types or macros.
const WORDS: &[&str] = &[
    "identifier",
    "field_identifier",
    "type_identifier",
    "namespace_identifier",
    "primitive_type",
    "sized_type_specifier",
    "qualified_identifier",
    "template_type",
    "template_function",
    "storage_class_specifier",
    "type_qualifier",
    "virtual",
    "explicit",
];

/// What the declarator `declarator` of the declaration `holder` declares: its name, and whether it is a
/// function's.
pub(super) fn told<'t>(
    holder: Node<'t>,
    declarator: Node<'t>,
    cpp: bool,
    src: &Source16,
) -> Option<(Node<'t>, bool)> {
    let is_word = |name: Node<'_>| matches!(name.kind(), "identifier" | "field_identifier");
    // A type's name, which the parser lost the `typedef` of.
    let is_typedef = |error: &Node<'_>| {
        children(*error)
            .iter()
            .any(|c| is_word(*c) && is(leaf_units(*c, src), "typedef"))
    };
    if holder.has_error()
        && children(holder)
            .iter()
            .filter(|c| c.is_error())
            .any(is_typedef)
    {
        return None;
    }
    told_by_shape(holder, declarator, src)
        .filter(|(name, _)| !is_word(*name) || !is_keyword(leaf_units(*name, src), cpp))
}

/// [`told`], without asking whether the name is a keyword.
pub(super) fn told_by_shape<'t>(
    holder: Node<'t>,
    declarator: Node<'t>,
    src: &Source16,
) -> Option<(Node<'t>, bool)> {
    if !holder.has_error() {
        return walk(declarator);
    }
    let siblings = children(holder);
    let place = siblings.iter().position(|s| *s == declarator)?;
    if !is_whole_before(&siblings[..place], src) {
        return None;
    }
    let is_cut = is_cut_after(&siblings[place + 1..], src) && !declares_more(declarator);
    walk(declarator).filter(|(_, is_function)| *is_function || !is_cut)
}

/// Whether what the parser skipped among `before`, the siblings before a declarator, leaves it whole. A `;`
/// there ends another declaration the parser skipped, so only what follows it counts.
fn is_whole_before(before: &[Node<'_>], src: &Source16) -> bool {
    let start = before
        .iter()
        .rposition(|s| s.kind() == ";")
        .map_or(0, |end| end + 1);
    let own = &before[start..];
    let has_comma = own.iter().any(|s| s.kind() == ",");
    own.iter().filter(|s| s.is_error()).all(|error| {
        !has_comma
            && (is_words(*error)
                || ends_another(*error, src)
                || is_arguments(*error)
                || is_close(*error))
    })
}

/// Whether an error only closes the arguments of an attribute, the last `)` of `__declspec(align(8)) int x;`.
fn is_close(error: Node<'_>) -> bool {
    children(error).iter().all(|part| part.kind() == ")")
}

/// Whether an error holds a declaration to its `;`, and after it nothing but what the next one starts with:
/// words, `*` and `&`, and the heads of a template.
fn ends_another(error: Node<'_>, src: &Source16) -> bool {
    let to = end(error);
    let tokens = Tokens::outside_directives(&src.units, start(error));
    let tokens: Vec<_> = tokens.take_while(|(from, _, _)| *from < to).collect();
    let Some(last) = tokens.iter().rposition(|(_, _, token)| is(token, ";")) else {
        return false;
    };
    let mut rest = tokens[last + 1..].iter().map(|(_, _, token)| *token);
    while let Some(token) = rest.next() {
        if is(token, "template") {
            let mut depth = 0;
            for token in rest.by_ref() {
                depth += i32::from(is(token, "<")) - i32::from(is(token, ">"));
                if depth <= 0 {
                    break;
                }
            }
            if depth > 0 {
                return false;
            }
        } else if is(token, "typedef") || !is_word(token) && !is(token, "*") && !is(token, "&") {
            // A `typedef` names a type.
            return false;
        }
    }
    true
}

/// Whether an error is the arguments of a macro that gives a type, `(Sym)` of `ElfW(Sym) *f()`.
fn is_arguments(error: Node<'_>) -> bool {
    let parts = children(error);
    matches!(parts[..], [one] if one.kind() == "parenthesized_declarator")
}

/// Whether an error holds words alone, and the `*` and `&` of a type they give. A `>` first is the end of
/// the template's head, which the parser closed too early.
fn is_words(error: Node<'_>) -> bool {
    children(error)
        .iter()
        .enumerate()
        .filter(|(at, part)| *at > 0 || part.kind() != ">")
        .map(|(_, part)| part)
        .all(|c| is_word_or_pointer(c.kind()) || COMMENT_TYPES.contains(&c.kind()))
}

/// Whether a token's or a node's kind is a word's or a pointer's mark.
fn is_word_or_pointer(kind: &str) -> bool {
    WORDS.contains(&kind) || matches!(kind, "*" | "&" | "&&")
}

/// Whether the declarator says more than a name and pointers to it: what follows is then no part of its name.
fn declares_more(declarator: Node<'_>) -> bool {
    let mut at = declarator;
    loop {
        match at.kind() {
            "pointer_declarator" | "reference_declarator" => {}
            kind => return WRAPPERS.contains(&kind),
        }
        let Some(next) = inner(at) else { return false };
        at = next;
    }
}

/// Whether the parser skipped a word right after a declarator, ended the declaration there though more of it
/// follows, or read the rest of `N::*m` as a width.
fn is_cut_after(after: &[Node<'_>], src: &Source16) -> bool {
    let mut after = after.iter().filter(|s| !COMMENT_TYPES.contains(&s.kind()));
    after.next().is_some_and(|next| {
        next.is_error()
            && children(*next)
                .first()
                .is_some_and(|c| WORDS.contains(&c.kind()) || c.kind() == ":")
            || next.kind() == ";" && next.is_missing() && goes_on(end(*next), src)
            || is_misread_width(*next)
    })
}

/// Whether the text at `at`, where the parser made up a `;`, goes on with the declaration before it: with its
/// name, with the `*` of its type, or with the end of the file or of the class, which a macro alone stood before.
/// A word and a parenthesis may be a macro's call after the name, `T m GUARDED(mu);`.
fn goes_on(at: usize, src: &Source16) -> bool {
    let mut tokens = Tokens::outside_directives(&src.units, at).map(|(_, _, token)| token);
    let Some(first) = tokens.next() else {
        return true;
    };
    let is_mark = ["}", "*", "&"].iter().any(|mark| is(first, mark));
    is_mark || is_word(first) && !tokens.next().is_some_and(|second| is(second, "("))
}

/// The declarator or the name right in a declarator.
fn inner(declarator: Node<'_>) -> Option<Node<'_>> {
    declarator.child_by_field_name("declarator").or_else(|| {
        named(declarator)
            .into_iter()
            .find(|c| WRAPPERS.contains(&c.kind()) || NAME_TYPES.contains(&c.kind()))
    })
}

/// The name a declarator holds, when the parser left what is before it whole.
fn walk(declarator: Node<'_>) -> Option<(Node<'_>, bool)> {
    let mut near = "";
    let mut at = declarator;
    // Whether the name follows a `::` the parser made up.
    let mut is_joined = false;
    let mut in_parentheses = false;
    loop {
        let kind = at.kind();
        if at.is_missing() {
            return None;
        }
        if kind == "qualified_identifier" && at.has_error() {
            // In parentheses that shape is a parameter, `(ns::T *a)`.
            if let Some(after) = after_made_up_scope(at) {
                if in_parentheses {
                    return None;
                }
                is_joined = true;
                at = after;
                continue;
            }
            if !is_whole_name(at) {
                return None;
            }
        }
        if NAME_TYPES.contains(&kind) || is_joined && kind == "type_identifier" {
            let is_function = kind == "operator_cast" || near == "function_declarator";
            return (is_function || !is_joined).then_some((at, is_function));
        }
        let is_pointer = is_joined && kind == MEMBER_POINTER;
        if !WRAPPERS.contains(&kind) && !is_pointer {
            return None;
        }
        in_parentheses |= kind == "parenthesized_declarator";
        if !TRANSPARENT_WRAPPERS.contains(&kind) {
            near = kind;
        }
        let next = if is_joined {
            inner(at).or_else(|| {
                named(at)
                    .into_iter()
                    .find(|c| c.kind() == "type_identifier")
            })
        } else {
            inner(at)
        }?;
        if at.has_error() && !is_whole_to(at, next) {
            return None;
        }
        at = next;
    }
}

/// Whether what the parser skipped in the declarator `at` before `next` leaves `next` a declarator of its own.
fn is_whole_to(at: Node<'_>, next: Node<'_>) -> bool {
    children(at)
        .into_iter()
        .take_while(|c| *c != next)
        .filter(Node::is_error)
        .all(|error| is_words(error) || is_scope(error, next) || ends_macro(error, at))
}

/// Whether an error is the `N::` of a class's `void (N::*m)();`, where the grammar has no pointer to a member
/// and reads the rest as the pointer `next`; in a typedef the `::` is two `:`.
fn is_scope(error: Node<'_>, next: Node<'_>) -> bool {
    let parts = children(error);
    let is_colon = |part: &Node<'_>| matches!(part.kind(), "::" | ":");
    next.kind() == "pointer_declarator"
        && parts.last().is_some_and(is_colon)
        && parts
            .iter()
            .all(|p| is_colon(p) || WORDS.contains(&p.kind()) || p.kind() == "template_method")
}

/// Whether an error in the parentheses `at` ends a macro's arguments and holds the type after them,
/// `1) void` of `M(1) void f() {}`: the declarator is the one after that type.
fn ends_macro(error: Node<'_>, at: Node<'_>) -> bool {
    let parts = children(error);
    let Some(close) = parts.iter().rposition(|part| part.kind() == ")") else {
        return false;
    };
    let of_type = &parts[close + 1..];
    at.kind() == "parenthesized_declarator"
        && !of_type.is_empty()
        && of_type.iter().all(|part| WORDS.contains(&part.kind()))
}

/// What follows the last `::` nobody wrote in a qualified name.
fn after_made_up_scope(name: Node<'_>) -> Option<Node<'_>> {
    let mut found = None;
    let mut at = Some(name);
    while let Some(part) = at.filter(|n| n.kind() == "qualified_identifier") {
        let next = part.child_by_field_name("name");
        let is_made_up = |c: &Node<'_>| c.kind() == "::" && c.is_missing();
        if children(part).iter().any(is_made_up) {
            found = next;
        }
        at = next;
    }
    found
}

/// Whether the parser skipped nothing among the scopes of a qualified name.
fn is_whole_name(name: Node<'_>) -> bool {
    let mut at = Some(name);
    while let Some(part) = at.filter(|n| n.kind() == "qualified_identifier") {
        if children(part).iter().any(Node::is_error) {
            return false;
        }
        at = part.child_by_field_name("name");
    }
    true
}
