//! The name a declarator of C or C++ declares (C11 6.7.6; [dcl.decl]), in each shape tree-sitter-c and
//! tree-sitter-cpp give one. Three of these shapes are no plain nesting of declarators:
//! - `N::*m` is a qualified name whose last name is the pointer with what it declares ([dcl.mptr]);
//! - a statement such as `void (*m)() = f;` or `int (m);` is an expression, a call of its type's name;
//! - `int N::*m;` in a class is a field `N` whose width is `*m`, after a `:` the grammar does not read.
//!
//! Where the parser broke a declarator before its name, the name cannot be told ([`Reading::Broken`]).
use std::cell::OnceCell;
use std::collections::HashSet;

use tree_sitter::Node;

use super::family::last_part;
use crate::tree16::{
    COMMENT_TYPES, Source16, ancestors, children, descendants_of_type, end, field_children, named,
    start,
};

/// The nodes a declarator names its entity by (C11 6.7.6; [dcl.decl]).
pub(super) const NAME_TYPES: &[&str] = &[
    "identifier",
    "field_identifier",
    "qualified_identifier",
    "destructor_name",
    "operator_name",
    "operator_cast",
    "template_function",
];

/// The nodes a typedef's declarator names its type by.
const TYPE_NAMES: &[&str] = &["type_identifier", "primitive_type"];

/// The declarators that wrap a name (C11 6.7.6; [dcl.meaning]).
pub(super) const WRAPPERS: &[&str] = &[
    "function_declarator",
    "pointer_declarator",
    "reference_declarator",
    "variadic_declarator",
    "array_declarator",
    "init_declarator",
    "attributed_declarator",
    "parenthesized_declarator",
];

/// The wrappers that leave a declarator's type as it is: parentheses (C11 6.7.6 p6), an attribute and an initializer.
const TRANSPARENT_WRAPPERS: &[&str] = &[
    "parenthesized_declarator",
    "attributed_declarator",
    "init_declarator",
];

/// A pointer to a member, `*m` of `N::*m` ([dcl.mptr]).
const MEMBER_POINTER: &str = "pointer_type_declarator";

/// The declarations that bind a name in a block or a parameter list (C11 6.2.1 p4; [basic.scope.block]).
pub(crate) const DECLARATION_HOLDERS: &[&str] = &[
    "parameter_declaration",
    "optional_parameter_declaration",
    "variadic_parameter_declaration",
    "declaration",
    "type_definition",
    "for_range_loop",
    "condition_clause",
];

/// What a declarator declares.
pub(super) struct Declarator<'t> {
    pub name: Node<'t>,
    pub is_function: bool,
    /// Whether a pointer to a member is among what it is made of.
    pub to_member: bool,
}

/// What can be told of a declarator.
pub(super) enum Reading<'t> {
    Declares(Declarator<'t>),
    /// The parser broke it before its name, so the name cannot be told. It may be one of these, which
    /// may hide another name and name nothing themselves.
    Broken(Vec<Node<'t>>),
    /// It has no name.
    Unnamed,
}

impl<'t> Reading<'t> {
    pub fn told(self) -> Option<Declarator<'t>> {
        match self {
            Self::Declares(declarator) => Some(declarator),
            _ => None,
        }
    }

    /// The name told, and whether it is a function's; None for a typedef's type.
    pub fn name(self) -> Option<(Node<'t>, bool)> {
        self.told()
            .filter(|d| d.to_member || NAME_TYPES.contains(&d.name.kind()))
            .map(|d| (d.name, d.is_function))
    }
}

/// The declarators of the declaration `holder`, each with what can be told of it.
pub(super) fn readings_in(holder: Node<'_>) -> Vec<(Node<'_>, Reading<'_>)> {
    let siblings = if holder.has_error() {
        children(holder)
    } else {
        Vec::new()
    };
    field_children(holder, "declarator")
        .into_iter()
        .map(|d| (d, read(d, &siblings)))
        .collect()
}

/// What can be told of `declarator`, one of those of `holder`.
pub(super) fn reading_in<'t>(holder: Node<'t>, declarator: Node<'t>) -> Reading<'t> {
    let siblings = if holder.has_error() {
        children(holder)
    } else {
        Vec::new()
    };
    read(declarator, &siblings)
}

/// The names the declarators of `holder` declare, each after its declarator and with whether it is a
/// function's; none for a typedef's type.
pub(super) fn all_declared(holder: Node<'_>) -> Vec<(Node<'_>, Node<'_>, bool)> {
    let readings = readings_in(holder).into_iter();
    readings
        .filter_map(|(d, reading)| {
            let (name, is_function) = reading.name()?;
            Some((d, name, is_function))
        })
        .collect()
}

/// What can be told of `declarator`, one of `siblings`, which are none when no error is among them.
///
/// A name comes out of a declarator only when no error is between the declarator's start and it, and
/// the parser did not make the name up. What the grammar cannot read there is as a rule the rest of
/// another declaration: after a macro with no `;`, the parameters of a function are read as a
/// declarator in parentheses, and after the name in `T* m MACRO(x)`, the macro is read as the name.
fn read<'t>(declarator: Node<'t>, siblings: &[Node<'t>]) -> Reading<'t> {
    if let Some(misread) = misread_member(declarator, siblings) {
        return match misread.map(in_expression) {
            Some(Expression::Names(name, is_function)) => Reading::Declares(Declarator {
                name,
                is_function,
                to_member: true,
            }),
            Some(Expression::Broken(names)) => Reading::Broken(names),
            _ => Reading::Unnamed,
        };
    }
    if is_misread_list(declarator, siblings) {
        return Reading::Unnamed;
    }
    let after_type = name_after_type(declarator, siblings);
    let mut lost = Vec::new();
    let mut is_broken = false;
    let mut near = "";
    let mut to_member = false;
    let mut pass = |at: Node<'t>, next: Node<'t>, to_member: &mut bool| {
        for error in errors_before(at, next) {
            if is_scope(error, next) {
                *to_member = true;
            } else if !ends_macro(error, at) {
                is_broken = true;
                lost.extend(names_in(error));
            }
        }
    };
    let mut at = declarator;
    let name = loop {
        let kind = at.kind();
        if kind == "qualified_identifier" {
            let mut last = at;
            // What is broken in the type leaves the name after it whole.
            let mut in_type = after_type.is_some();
            while let Some(next) = Some(last)
                .filter(|n| n.kind() == "qualified_identifier")
                .and_then(|n| n.child_by_field_name("name"))
            {
                if !in_type {
                    pass(last, next, &mut to_member);
                }
                in_type &= after_type != Some(next);
                last = next;
            }
            if last.kind() != MEMBER_POINTER {
                break after_type.unwrap_or(at);
            }
            at = last;
            to_member = true;
            near = MEMBER_POINTER;
        } else if NAME_TYPES.contains(&kind) || TYPE_NAMES.contains(&kind) {
            break at;
        } else if !WRAPPERS.contains(&kind) {
            return Reading::Unnamed;
        } else if !TRANSPARENT_WRAPPERS.contains(&kind) {
            near = kind;
        }
        let next = at.child_by_field_name("declarator").or_else(|| {
            named(at).into_iter().find(|c| {
                [WRAPPERS, NAME_TYPES, TYPE_NAMES]
                    .iter()
                    .any(|kinds| kinds.contains(&c.kind()))
            })
        });
        let Some(next) = next else {
            return Reading::Unnamed;
        };
        pass(at, next, &mut to_member);
        at = next;
    };
    if let Some(error) = error_after_comma(declarator, siblings) {
        is_broken = true;
        lost.extend(names_in(error));
    }
    if name.is_missing() {
        return Reading::Broken(lost);
    }
    // `class EXPORT T;` and `struct UNUSED { int a; } s;` have that `::` too, and declare no name there.
    is_broken |= after_type.is_some() && !to_member && near != "function_declarator";
    if is_broken {
        lost.push(name);
        return Reading::Broken(lost);
    }
    Reading::Declares(Declarator {
        name,
        is_function: name.kind() == "operator_cast" || near == "function_declarator",
        to_member,
    })
}

/// What `EXPORT ns::T f();` declares: the parser takes the macro for the type and reads the type with the
/// name as `ns::T::f`, by a `::` it made up where the type ends. In parentheses and after a `,` that
/// shape is a parameter, `(ns::T* a, ns::T* b)`.
fn name_after_type<'t>(declarator: Node<'t>, siblings: &[Node<'t>]) -> Option<Node<'t>> {
    let is_first = !before(declarator, siblings).any(|s| s.kind() == ",");
    if !is_first || !declarator.has_error() {
        return None;
    }
    let mut at = declarator;
    while at.kind() != "qualified_identifier" {
        let is_open = WRAPPERS.contains(&at.kind()) && at.kind() != "parenthesized_declarator";
        at = is_open.then_some(at)?.child_by_field_name("declarator")?;
    }
    let mut found = None;
    while at.kind() == "qualified_identifier" {
        let next = at.child_by_field_name("name")?;
        if children(at)
            .iter()
            .any(|c| c.kind() == "::" && c.is_missing())
        {
            found = Some(next);
        }
        at = next;
    }
    found
}

/// The siblings before `declarator`.
fn before<'s, 't>(
    declarator: Node<'t>,
    siblings: &'s [Node<'t>],
) -> impl Iterator<Item = &'s Node<'t>> {
    siblings.iter().take_while(move |s| **s != declarator)
}

/// What the parser could not read, or made up, among the children of `at` before `next`: after
/// `ns::View a, ` it reads `ns::Str* error` as `ns::Str::*error`, with a `::` that is not there.
fn errors_before<'t>(at: Node<'t>, next: Node<'t>) -> Vec<Node<'t>> {
    if !at.has_error() {
        return Vec::new();
    }
    children(at)
        .into_iter()
        .take_while(|c| *c != next)
        .filter(|c| c.is_error() || c.is_missing())
        .collect()
}

/// Whether an `error` is the `N::` of a class's `void (N::*m)();`, where the grammar has no pointer to a
/// member and reads the rest as the pointer `next`; in a typedef the `::` is two `:`.
fn is_scope(error: Node<'_>, next: Node<'_>) -> bool {
    let parts = children(error);
    next.kind() == "pointer_declarator"
        && parts
            .last()
            .is_some_and(|last| matches!(last.kind(), "::" | ":"))
        && parts.iter().all(|part| {
            matches!(
                part.kind(),
                "::" | ":"
                    | "identifier"
                    | "field_identifier"
                    | "type_identifier"
                    | "template_method"
            )
        })
}

/// Whether an `error` in the parentheses `at` ends a macro's arguments and holds the type after them,
/// `1) void` of `M(1) void f() {}`: the declarator is the one after that type.
fn ends_macro(error: Node<'_>, at: Node<'_>) -> bool {
    let parts = children(error);
    let Some(end) = parts.iter().rposition(|part| part.kind() == ")") else {
        return false;
    };
    let is_word = |part: &Node<'_>| {
        !part.is_error()
            && !part.kind().ends_with("expression")
            && part.kind().starts_with(|c: char| c.is_ascii_alphabetic())
    };
    let of_type = &parts[end + 1..];
    at.kind() == "parenthesized_declarator" && !of_type.is_empty() && of_type.iter().all(is_word)
}

/// The names right in an `error` that may be what a declaration declares; none when it holds code.
fn names_in(error: Node<'_>) -> Vec<Node<'_>> {
    let parts = children(error);
    if parts
        .iter()
        .any(|part| matches!(part.kind(), "(" | "{" | ";"))
    {
        return Vec::new();
    }
    let is_name = |part: &Node<'_>| {
        matches!(
            part.kind(),
            "identifier" | "field_identifier" | "type_identifier"
        )
    };
    parts.into_iter().filter(is_name).collect()
}

/// The error between the declarator before `declarator` and it: one right after the type may be the
/// rest of the type, `int` of `EXPORT int x;`, but after a `,` there is no more of it.
fn error_after_comma<'t>(declarator: Node<'t>, siblings: &[Node<'t>]) -> Option<Node<'t>> {
    let mut before: Vec<_> = before(declarator, siblings)
        .filter(|s| !COMMENT_TYPES.contains(&s.kind()))
        .collect();
    let error = before.pop().filter(|s| s.is_error())?;
    before.iter().any(|s| s.kind() == ",").then_some(*error)
}

/// The name the first declarator of `holder` declares, and whether it declares a function.
pub(super) fn declared_by(holder: Node<'_>) -> Option<(Node<'_>, bool)> {
    let (_, reading) = readings_in(holder).into_iter().next()?;
    reading.name()
}

/// The name a declarator declares, and whether it declares a function; None for a typedef's type. Where
/// what holds the declarator is at hand, [`declared_by`] and [`all_declared`] need no walk to it.
pub fn declared(declarator: Option<Node<'_>>) -> Option<(Node<'_>, bool)> {
    let declarator = declarator?;
    let holder = declarator.parent().filter(Node::has_error);
    read(declarator, &holder.map(children).unwrap_or_default()).name()
}

/// Whether the parentheses are a list of parameters: C reads `K (API *m)(T)` as a declarator `(T)`
/// after a macro `K` that makes a type of `API *m`, which is an error in it.
fn is_misread_list(declarator: Node<'_>, siblings: &[Node<'_>]) -> bool {
    declarator.kind() == "parenthesized_declarator"
        && before(declarator, siblings)
            .filter(|s| s.is_named())
            .last()
            .is_some_and(|ty| ty.kind() == "macro_type_specifier" && ty.has_error())
}

/// The pointer to a member a qualified name ends in.
fn member_pointer(node: Node<'_>) -> Option<Node<'_>> {
    let mut at = node;
    while at.kind() == "qualified_identifier" {
        at = at.child_by_field_name("name")?;
    }
    (at != node && at.kind() == MEMBER_POINTER).then_some(at)
}

/// What a class's `int N::*m;` is read to have for the width of a field `N`, by the declarator of that
/// field: the `::` is two `:`, the first an error. None in it when more of the declarator is lost.
fn misread_member<'t>(declarator: Node<'t>, siblings: &[Node<'t>]) -> Option<Option<Node<'t>>> {
    let place = siblings.iter().position(|s| *s == declarator)?;
    let mut after = siblings[place + 1..].iter().filter(|s| s.is_named());
    let error = after.next().filter(|s| s.is_error())?;
    // A function's body ends the error after the width.
    let width = children(*error)
        .into_iter()
        .chain(after.next().copied())
        .find(|n| n.kind() == "bitfield_clause")
        .filter(|width| is_misread_width(*width))?;
    let is_whole = !width.next_named_sibling().is_some_and(|n| n.is_error());
    Some(named(width).into_iter().next().filter(|_| is_whole))
}

/// Whether the width of a field is what follows a `::` the grammar did not read, whose first `:` is
/// the whole error before it, or starts the error that holds both.
pub(super) fn is_misread_width(width: Node<'_>) -> bool {
    let colon = width.prev_sibling().and_then(|before| {
        if !before.is_error() {
            return Some(before).filter(|b| b.prev_sibling().is_none());
        }
        let parts = children(before);
        (parts.len() == 1).then(|| parts[0])
    });
    width.kind() == "bitfield_clause"
        && colon.is_some_and(|c| c.kind() == ":" && end(c) == start(width))
}

/// Whether `function` is read as a field with a width, `int N::*f(int m) { … }` in a class, whose
/// parameters are read as values.
pub(super) fn is_misread_function(function: Node<'_>) -> bool {
    function.kind() == "function_definition"
        && function.has_error()
        && function
            .child_by_field_name("declarator")
            .is_some_and(|d| misread_member(d, &children(function)).is_some())
}

/// What a declarator read as an expression declares.
enum Expression<'t> {
    /// A name, and whether it is a function's.
    Names(Node<'t>, bool),
    /// One of these, which the parser broke the expression before.
    Broken(Vec<Node<'t>>),
    Nothing,
}

fn in_expression(expression: Node<'_>) -> Expression<'_> {
    let mut is_function = false;
    let mut at = expression;
    loop {
        let kind = at.kind();
        let next = match kind {
            "identifier" if at.is_missing() => return Expression::Nothing,
            "identifier" => return Expression::Names(at, is_function),
            "qualified_identifier" if member_pointer(at).is_some() => {
                return match read(at, &[]) {
                    Reading::Declares(d) => Expression::Names(d.name, d.is_function),
                    Reading::Broken(names) => Expression::Broken(names),
                    Reading::Unnamed => Expression::Nothing,
                };
            }
            // `API *m`: a macro before the declarator.
            "binary_expression" => return Expression::Broken(names_in(at)),
            "assignment_expression" => at.child_by_field_name("left"),
            "pointer_expression" | "subscript_expression" => at.child_by_field_name("argument"),
            "call_expression" => at.child_by_field_name("function"),
            "parenthesized_expression" => only(at),
            // `N::*m{}`
            "compound_literal_expression" => {
                return match at.child_by_field_name("type") {
                    Some(ty) if ty.kind() == "type_identifier" => Expression::Names(ty, false),
                    _ => Expression::Nothing,
                };
            }
            _ => None,
        };
        let Some(next) = next else {
            return Expression::Nothing;
        };
        let errors = errors_before(at, next);
        if !errors.is_empty() {
            let mut names: Vec<_> = errors.into_iter().flat_map(names_in).collect();
            names.extend(Some(next).filter(|n| n.kind() == "identifier"));
            return Expression::Broken(names);
        }
        if kind != "parenthesized_expression" && kind != "assignment_expression" {
            is_function = kind == "call_expression";
        }
        at = next;
    }
}

/// The one thing between brackets.
fn only(list: Node<'_>) -> Option<Node<'_>> {
    let all: Vec<Node<'_>> = named(list)
        .into_iter()
        .filter(|c| !COMMENT_TYPES.contains(&c.kind()))
        .collect();
    (all.len() == 1).then(|| all[0])
}

/// A name `node` binds.
pub(super) struct Bound<'t> {
    pub name: Node<'t>,
    /// What declares it, when that is a declarator.
    pub declarator: Option<Node<'t>>,
    /// Whether the node may bind no such name: `T` in the parameter `int (T)` may be a type's
    /// ([dcl.ambig.res]), `K (m);` may call `K`, and the parser may have broken the declarator.
    pub is_unsure: bool,
}

/// The names the declarators of `node` itself bind in the scope around it. `is_type` says which
/// names are a type's of the file.
pub(super) fn bound_by<'t>(node: Node<'t>, is_type: impl Fn(Node<'t>) -> bool) -> Vec<Bound<'t>> {
    let kind = node.kind();
    let mut out = Vec::new();
    let bind = |name, declarator, is_unsure| Bound {
        name,
        declarator,
        is_unsure,
    };
    // A member of an anonymous union is a name of the scope around the union.
    let is_open_member = || {
        // Finding a parent walks down from the root, so the kind is asked first.
        kind == "field_declaration"
            && node
                .parent()
                .and_then(|body| body.parent())
                .is_some_and(is_anonymous)
    };
    if DECLARATION_HOLDERS.contains(&kind) || is_open_member() {
        for (d, reading) in readings_in(node) {
            match reading {
                Reading::Declares(declares) => out.push(bind(declares.name, Some(d), false)),
                Reading::Broken(names) => {
                    out.extend(names.into_iter().map(|name| bind(name, None, true)));
                }
                Reading::Unnamed => {
                    out.extend(in_parentheses(d).map(|name| bind(name, Some(d), true)));
                }
            }
        }
        // `int ALIGNED(4) m;`: the parser takes the macro for the name.
        out.extend(names_in_errors_of(node).map(|name| bind(name, None, true)));
    }
    let names = match kind {
        "expression_statement" => only(node).map(|e| (e, false)),
        "for_statement" => node.child_by_field_name("initializer").map(|e| (e, false)),
        // A condition that declares a name gives it a value ([stmt.stmt]).
        "condition_clause" => node.child_by_field_name("value").map(|e| (e, true)),
        // `int *__ptr32 m`: the parser stops before the name.
        "parameter_list" => {
            out.extend(names_in_errors_of(node).map(|name| bind(name, None, true)));
            None
        }
        _ => None,
    };
    if let Some((expression, needs_value)) = names {
        let names = misread_declaration(expression, needs_value, is_type).into_iter();
        out.extend(names.map(|(name, is_unsure)| bind(name, None, is_unsure)));
    }
    out
}

/// The names in the errors right in `node` that may be what it declares.
fn names_in_errors_of(node: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    let parts = if node.has_error() {
        named(node)
    } else {
        Vec::new()
    };
    parts.into_iter().filter(Node::is_error).flat_map(names_in)
}

/// The name of a parameter in parentheses, `int (m)`, which the grammar reads as the type of a
/// function with a parameter of a type `m`.
fn in_parentheses(declarator: Node<'_>) -> Option<Node<'_>> {
    let mut at = declarator;
    while at.kind().starts_with("abstract_") {
        let inner = at.child_by_field_name("declarator").or_else(|| {
            named(at)
                .into_iter()
                .find(|c| c.kind().starts_with("abstract_"))
        });
        let Some(inner) = inner else {
            let parameter = only(at.child_by_field_name("parameters")?)?;
            let name = only(parameter)?;
            return (name.kind() == "type_identifier").then_some(name);
        };
        at = inner;
    }
    None
}

/// The names a declaration read as an expression declares, each with whether the expression may declare
/// none: one that starts with a type and a `(` is a declaration wherever it may be one ([stmt.ambig]).
/// `K (m);` calls `K` unless `K` is such a type there.
fn misread_declaration<'t>(
    expression: Node<'t>,
    needs_value: bool,
    is_type: impl Fn(Node<'t>) -> bool,
) -> Vec<(Node<'t>, bool)> {
    let mut parts = vec![expression];
    while let Some(last) = parts.pop() {
        if last.kind() != "comma_expression" {
            parts.push(last);
            break;
        }
        parts.extend(last.child_by_field_name("left"));
        parts.extend(last.child_by_field_name("right"));
    }
    let Some((first, is_unsure)) = parts
        .first()
        .and_then(|p| first_declarator(*p, needs_value, is_type))
    else {
        return Vec::new();
    };
    parts[0] = first;
    let mut out = Vec::new();
    for part in parts {
        match in_expression(part) {
            Expression::Names(name, _) => out.push((name, is_unsure)),
            Expression::Broken(names) => out.extend(names.into_iter().map(|name| (name, true))),
            Expression::Nothing => {}
        }
    }
    out
}

/// The declarator after the type an expression starts with, when it may be a declaration, and whether
/// it may be none.
fn first_declarator<'t>(
    expression: Node<'t>,
    needs_value: bool,
    is_type: impl Fn(Node<'t>) -> bool,
) -> Option<(Node<'t>, bool)> {
    let is_name = |n: Node<'_>| {
        matches!(
            n.kind(),
            "identifier" | "qualified_identifier" | "template_function"
        )
    };
    let value_of = |n: Node<'t>| match n.kind() {
        "assignment_expression" => n
            .child_by_field_name("operator")
            .filter(|o| o.kind() == "=")
            .and_then(|_| n.child_by_field_name("left")),
        _ => (!needs_value).then_some(n),
    };
    // `K *(m);` multiplies for no use, as `K * m;` does, which the grammar takes for a declaration.
    if expression.kind() == "binary_expression" {
        let operator = expression.child_by_field_name("operator")?;
        let left = expression.child_by_field_name("left")?;
        let mut at = value_of(expression.child_by_field_name("right")?)?;
        let right = at;
        while matches!(at.kind(), "call_expression" | "subscript_expression") {
            at = called(at)?;
        }
        let declares = matches!(operator.kind(), "*" | "&")
            && is_name(left)
            && at.kind() == "parenthesized_expression";
        return declares.then_some((right, true));
    }
    let whole = value_of(expression)?;
    if member_pointer(whole).is_some() {
        return Some((whole, false));
    }
    let mut around = None;
    let mut at = whole;
    while matches!(at.kind(), "call_expression" | "subscript_expression") {
        let inner = called(at)?;
        if at.kind() == "call_expression" && (is_name(inner) || inner.kind() == "primitive_type") {
            let declarator = only(at.child_by_field_name("arguments")?)?;
            // `K (*m)()` may call what `K(*m)` gives.
            let is_pointer = || {
                around == Some("call_expression")
                    && declarator.kind() == "pointer_expression"
                    && declarator
                        .child_by_field_name("operator")
                        .is_some_and(|o| o.kind() == "*")
            };
            let is_sure = inner.kind() == "primitive_type" || holds_member_pointer(declarator);
            let declares = is_sure || is_pointer() || is_type(inner);
            return declares.then_some((declarator, !is_sure));
        }
        around = Some(at.kind());
        at = inner;
    }
    None
}

/// What a call calls, and what an index is into.
fn called(node: Node<'_>) -> Option<Node<'_>> {
    let field = if node.kind() == "call_expression" {
        "function"
    } else {
        "argument"
    };
    node.child_by_field_name(field)
}

/// Whether an expression holds a pointer to a member with a name, which only a declarator does.
fn holds_member_pointer(expression: Node<'_>) -> bool {
    let mut at = Some(expression);
    while let Some(n) = at {
        if member_pointer(n).is_some() {
            return true;
        }
        at = match n.kind() {
            "pointer_expression" => n.child_by_field_name("argument"),
            "parenthesized_expression" => only(n),
            _ => None,
        };
    }
    false
}

/// The names a using-declaration brings in, each as its parts and whether it starts with `::`. The
/// grammar reads one alone, and the `,` after each other as an error in the next ([namespace.udecl]).
pub(super) fn using_names(
    using: Node<'_>,
    parts_of: impl Fn(Node<'_>) -> (Vec<String>, bool),
) -> Vec<(Vec<String>, bool)> {
    let mut all = vec![(Vec::new(), false)];
    let mut stack: Vec<Node<'_>> = children(using);
    stack.reverse();
    while let Some(n) = stack.pop() {
        let (path, global) = all.last_mut().expect("one name is open");
        match n.kind() {
            "qualified_identifier" | "ERROR" => stack.extend(children(n).into_iter().rev()),
            "," => all.push((Vec::new(), false)),
            "::" => *global |= path.is_empty(),
            _ if n.is_named() && !COMMENT_TYPES.contains(&n.kind()) => {
                path.extend(parts_of(n).0);
            }
            _ => {}
        }
    }
    all.retain(|(path, _)| !path.is_empty());
    all
}

/// Whether the members of the class `specifier` are names of the block around it: a union with no
/// name that declares nothing else ([class.union.anon]), or such a struct, which compilers take too.
pub(super) fn is_anonymous(specifier: Node<'_>) -> bool {
    let is_class = matches!(
        specifier.kind(),
        "union_specifier" | "struct_specifier" | "class_specifier"
    );
    if !is_class
        || specifier.child_by_field_name("name").is_some()
        || specifier.child_by_field_name("body").is_none()
    {
        return false;
    }
    let Some(parent) = specifier.parent() else {
        return false;
    };
    match parent.kind() {
        // `static union { int m; };` is given a name that is not there, or that of the next statement.
        "declaration" | "field_declaration" => {
            let ends = specifier
                .next_named_sibling()
                .filter(Node::is_error)
                .and_then(|error| children(error).into_iter().next());
            ends.is_some_and(|c| c.kind() == ";")
                || field_children(parent, "declarator")
                    .iter()
                    .all(Node::is_missing)
        }
        kind => kind == "compound_statement" || kind == "case_statement",
    }
}

/// The names of the types a file declares: its classes, enumerations, typedefs and aliases, and the
/// parameters of its templates. A tag of C is no such name alone (C11 6.2.3). Only a statement that may
/// be a declaration asks for them, and the first that does reads the file for them.
pub(super) struct TypeNames<'t> {
    root: Node<'t>,
    cpp: bool,
    names: OnceCell<HashSet<String>>,
}

impl<'t> TypeNames<'t> {
    pub fn new(root: Node<'t>, cpp: bool) -> Self {
        Self {
            root,
            cpp,
            names: OnceCell::new(),
        }
    }

    /// Whether `name` ends in the name of a type of the file, in any scope.
    pub fn hold(&self, name: Node<'_>, src: &Source16) -> bool {
        let names = self.names.get_or_init(|| {
            let all = type_names(self.root, self.cpp).into_iter();
            all.map(|n| last_part(n, src)).collect()
        });
        names.contains(&last_part(name, src))
    }
}

fn type_names(root: Node<'_>, cpp: bool) -> Vec<Node<'_>> {
    const C: &[&str] = &["type_definition"];
    const CPP: &[&str] = &[
        "type_definition",
        "class_specifier",
        "struct_specifier",
        "union_specifier",
        "enum_specifier",
        "alias_declaration",
        "type_parameter_declaration",
        "optional_type_parameter_declaration",
    ];
    let mut out = Vec::new();
    for n in descendants_of_type(root, if cpp { CPP } else { C }) {
        if n.kind() == "type_definition" {
            let readings = readings_in(n).into_iter();
            out.extend(readings.filter_map(|(_, r)| r.told().map(|d| d.name)));
            continue;
        }
        out.extend(n.child_by_field_name("name").or_else(|| {
            let is_parameter = n.kind() == "type_parameter_declaration";
            named(n)
                .into_iter()
                .find(|c| is_parameter && c.kind() == "type_identifier")
        }));
    }
    out
}

/// The node that holds the declarator `node` is in.
pub(super) fn holder_of(node: Node<'_>) -> Option<Node<'_>> {
    ancestors(node).find(|p| !p.kind().ends_with("_declarator") && member_pointer(*p).is_none())
}
