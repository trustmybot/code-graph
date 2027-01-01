//! The name a declarator of C or C++ declares (C11 6.7.6; [dcl.decl]), in each shape tree-sitter-c and
//! tree-sitter-cpp give one. Three of these shapes are no plain nesting of declarators:
//! - `N::*m` is a qualified name whose last name is the pointer with what it declares ([dcl.mptr]);
//! - a statement such as `void (*m)() = f;` or `int (m);` is an expression, a call of its type's name;
//! - `int N::*m;` in a class is a field `N` whose width is `*m`, after a `:` the grammar does not read.
use tree_sitter::Node;

use crate::tree16::{
    COMMENT_TYPES, ancestors, children, descendants_of_type, end, field_children, named, start,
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

/// What `declarator` declares, a typedef's type included; None when it has no name, or one that
/// cannot be told.
pub(super) fn declarator_of(declarator: Node<'_>) -> Option<Declarator<'_>> {
    if let Some(misread) = misread_member(declarator) {
        let (name, is_function) = in_expression(misread?)?;
        return Some(Declarator {
            name,
            is_function,
            to_member: true,
        });
    }
    if is_misread_list(declarator) {
        return None;
    }
    let mut near = "";
    let mut to_member = false;
    let mut is_qualifier_lost = false;
    let mut at = declarator;
    loop {
        let kind = at.kind();
        if let Some(pointer) = member_pointer(at) {
            at = pointer;
            to_member = true;
            near = MEMBER_POINTER;
            // `int N::*S::f()` loses its `S`.
            is_qualifier_lost |= named(at).iter().any(Node::is_error);
        } else if NAME_TYPES.contains(&kind) || TYPE_NAMES.contains(&kind) {
            let is_function = kind == "operator_cast" || near == "function_declarator";
            let is_known = !(is_function && is_qualifier_lost) && !(to_member && at.is_missing());
            return is_known.then_some(Declarator {
                name: at,
                is_function,
                to_member,
            });
        } else if !WRAPPERS.contains(&kind) {
            return None;
        } else if !TRANSPARENT_WRAPPERS.contains(&kind) {
            near = kind;
        }
        at = at.child_by_field_name("declarator").or_else(|| {
            named(at).into_iter().find(|c| {
                [WRAPPERS, NAME_TYPES, TYPE_NAMES]
                    .iter()
                    .any(|kinds| kinds.contains(&c.kind()))
            })
        })?;
    }
}

/// The name a declarator declares, and whether it declares a function; None for a typedef's type.
pub fn declared(declarator: Option<Node<'_>>) -> Option<(Node<'_>, bool)> {
    declarator_of(declarator?)
        .filter(|d| d.to_member || NAME_TYPES.contains(&d.name.kind()))
        .map(|d| (d.name, d.is_function))
}

/// Whether the parentheses are a list of parameters: C reads `K (API *m)(T)` as a declarator `(T)`
/// after a macro `K` that makes a type of `API *m`, which is an error in it.
fn is_misread_list(declarator: Node<'_>) -> bool {
    declarator.kind() == "parenthesized_declarator"
        && declarator
            .prev_named_sibling()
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
fn misread_member(declarator: Node<'_>) -> Option<Option<Node<'_>>> {
    let error = declarator.next_named_sibling().filter(Node::is_error)?;
    // A function's body ends the error after the width.
    let width = children(error)
        .into_iter()
        .chain(error.next_named_sibling())
        .find(|n| n.kind() == "bitfield_clause")
        .filter(|width| is_misread_width(*width))?;
    let is_whole = !width.next_named_sibling().is_some_and(|n| n.is_error());
    Some(named(width).into_iter().next().filter(|_| is_whole))
}

/// Whether the width of a field is what follows a `::` the grammar did not read.
pub(super) fn is_misread_width(width: Node<'_>) -> bool {
    let colon = width.prev_sibling().and_then(|before| {
        if before.is_error() {
            children(before).into_iter().next_back()
        } else {
            Some(before)
        }
    });
    width.kind() == "bitfield_clause"
        && colon.is_some_and(|c| c.kind() == ":" && end(c) == start(width))
}

/// Whether `function` is read as a field with a width, `int N::*f(int m) { … }` in a class, whose
/// parameters are read as values.
pub(super) fn is_misread_function(function: Node<'_>) -> bool {
    function.kind() == "function_definition"
        && function
            .child_by_field_name("declarator")
            .is_some_and(|d| misread_member(d).is_some())
}

/// The name a declarator read as an expression declares, and whether it is a function's.
fn in_expression(expression: Node<'_>) -> Option<(Node<'_>, bool)> {
    let mut is_function = false;
    let mut at = expression;
    loop {
        let kind = at.kind();
        let next = match kind {
            "identifier" => return Some((at, is_function)),
            "qualified_identifier" => {
                let d = member_pointer(at).and_then(|_| declarator_of(at))?;
                return Some((d.name, d.is_function));
            }
            "assignment_expression" => at.child_by_field_name("left"),
            "pointer_expression" | "subscript_expression" => at.child_by_field_name("argument"),
            "call_expression" => at.child_by_field_name("function"),
            "parenthesized_expression" => only(at),
            // `N::*m{}`
            "compound_literal_expression" => {
                let ty = at.child_by_field_name("type")?;
                return (ty.kind() == "type_identifier").then_some((ty, false));
            }
            _ => None,
        };
        if kind != "parenthesized_expression" && kind != "assignment_expression" {
            is_function = kind == "call_expression";
        }
        at = next?;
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
    /// Whether it may be a type's instead, as `T` in the parameter `int (T)` ([dcl.ambig.res]).
    pub may_be_type: bool,
}

/// The names the declarators of `node` itself bind in the scope around it. `is_type` says which
/// names are a type's of the file.
pub(super) fn bound_by<'t>(node: Node<'t>, is_type: impl Fn(Node<'t>) -> bool) -> Vec<Bound<'t>> {
    let kind = node.kind();
    let mut out = Vec::new();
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
        for d in field_children(node, "declarator") {
            if let Some(declares) = declarator_of(d) {
                out.push(Bound {
                    name: declares.name,
                    declarator: Some(d),
                    may_be_type: false,
                });
            } else if let Some(name) = in_parentheses(d) {
                out.push(Bound {
                    name,
                    declarator: Some(d),
                    may_be_type: true,
                });
            }
        }
    }
    let names = match kind {
        "expression_statement" => only(node).map(|e| (e, false)),
        "for_statement" => node.child_by_field_name("initializer").map(|e| (e, false)),
        // A condition that declares a name gives it a value ([stmt.stmt]).
        "condition_clause" => node.child_by_field_name("value").map(|e| (e, true)),
        // `int *__ptr32 m`: the parser stops before the name.
        "parameter_list" => {
            let errors = named(node).into_iter().filter(Node::is_error);
            out.extend(
                errors
                    .flat_map(named)
                    .filter(|n| n.kind() == "identifier")
                    .map(|name| Bound {
                        name,
                        declarator: None,
                        may_be_type: true,
                    }),
            );
            None
        }
        _ => None,
    };
    if let Some((expression, needs_value)) = names {
        out.extend(
            misread_declaration(expression, needs_value, is_type)
                .into_iter()
                .map(|name| Bound {
                    name,
                    declarator: None,
                    may_be_type: false,
                }),
        );
    }
    out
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

/// The names a declaration read as an expression declares: one that starts with a type and a `(` is a
/// declaration wherever it may be one ([stmt.ambig]). `K (m);` calls `K` unless the file has such a type.
fn misread_declaration<'t>(
    expression: Node<'t>,
    needs_value: bool,
    is_type: impl Fn(Node<'t>) -> bool,
) -> Vec<Node<'t>> {
    let mut parts = vec![expression];
    while let Some(last) = parts.pop() {
        if last.kind() != "comma_expression" {
            parts.push(last);
            break;
        }
        parts.extend(last.child_by_field_name("left"));
        parts.extend(last.child_by_field_name("right"));
    }
    let Some(first) = parts
        .first()
        .and_then(|p| first_declarator(*p, needs_value, is_type))
    else {
        return Vec::new();
    };
    parts[0] = first;
    parts
        .into_iter()
        .filter_map(in_expression)
        .map(|(name, _)| name)
        .filter(|name| !name.is_missing())
        .collect()
}

/// The declarator after the type an expression starts with, when it is a declaration.
fn first_declarator<'t>(
    expression: Node<'t>,
    needs_value: bool,
    is_type: impl Fn(Node<'t>) -> bool,
) -> Option<Node<'t>> {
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
        return declares.then_some(right);
    }
    let whole = value_of(expression)?;
    if member_pointer(whole).is_some() {
        return Some(whole);
    }
    let mut around = None;
    let mut at = whole;
    while matches!(at.kind(), "call_expression" | "subscript_expression") {
        let inner = called(at)?;
        if at.kind() == "call_expression" && (is_name(inner) || inner.kind() == "primitive_type") {
            let declarator = only(at.child_by_field_name("arguments")?)?;
            // `K (*m)()` may call what `K(*m)` gives: it says nothing of `m` for sure.
            let is_pointer = || {
                around == Some("call_expression")
                    && declarator.kind() == "pointer_expression"
                    && declarator
                        .child_by_field_name("operator")
                        .is_some_and(|o| o.kind() == "*")
            };
            let declares = inner.kind() == "primitive_type"
                || holds_member_pointer(declarator)
                || is_type(inner)
                || is_pointer();
            return declares.then_some(declarator);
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
/// parameters of its templates. A tag of C is no such name alone (C11 6.2.3).
pub(super) fn type_names(root: Node<'_>, cpp: bool) -> Vec<Node<'_>> {
    const CPP: &[&str] = &[
        "class_specifier",
        "struct_specifier",
        "union_specifier",
        "enum_specifier",
        "alias_declaration",
        "type_parameter_declaration",
        "optional_type_parameter_declaration",
    ];
    let typedefs = descendants_of_type(root, &["type_definition"])
        .into_iter()
        .flat_map(|t| field_children(t, "declarator"))
        .filter_map(|d| declarator_of(d).map(|d| d.name));
    let others = descendants_of_type(root, if cpp { CPP } else { &[] });
    let others = others.into_iter().filter_map(|n| {
        n.child_by_field_name("name").or_else(|| {
            let is_parameter = n.kind() == "type_parameter_declaration";
            named(n)
                .into_iter()
                .find(|c| is_parameter && c.kind() == "type_identifier")
        })
    });
    typedefs.chain(others).collect()
}

/// The node that holds the declarator `node` is in.
pub(super) fn holder_of(node: Node<'_>) -> Option<Node<'_>> {
    ancestors(node).find(|p| !p.kind().ends_with("_declarator") && member_pointer(*p).is_none())
}
