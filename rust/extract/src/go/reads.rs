//! Where a Go name is read as a value and not called, told from its place in the tree alone.
use tree_sitter::Node;

/// The fields that hold what a statement binds or writes: a name alone there is no read.
const TARGET_FIELDS: [(&str, &str); 5] = [
    ("short_var_declaration", "left"),
    ("assignment_statement", "left"),
    ("range_clause", "left"),
    ("receive_statement", "left"),
    ("type_switch_statement", "alias"),
];
/// The literal types whose keys are expressions ("Composite literals"): a struct's keys are its
/// field names, and a named type shows no shape where the literal is written.
const KEYED_BY_VALUE: [&str; 4] = [
    "map_type",
    "slice_type",
    "array_type",
    "implicit_length_array_type",
];

/// Whether an identifier is read as a value: any use of a name but a declaration's own name, a
/// parameter, a result, a name a statement binds or writes (`x := v`, `x = v`, `x++`, a range
/// clause's, a receive's, a type switch's), and a key that may be a struct's field. A selector or
/// an element that is written reads its operand. `node` may be a selector too, `pkg.Name`, which is no
/// struct field's key.
pub fn is_read(node: Node<'_>) -> bool {
    let Some(parent) = node.parent() else {
        return false;
    };
    let is_field = |of: Node<'_>, field: &str, child: Node<'_>| {
        let mut cursor = of.walk();
        of.children_by_field_name(field, &mut cursor)
            .any(|c| c == child)
    };
    match parent.kind() {
        "function_declaration"
        | "parameter_declaration"
        | "variadic_parameter_declaration"
        | "type_parameter_declaration"
        | "var_spec"
        | "const_spec"
        | "inc_statement"
        | "dec_statement"
        | "ERROR" => false,
        "expression_list" => parent.parent().is_none_or(|statement| {
            !TARGET_FIELDS.iter().any(|(kind, field)| {
                statement.kind() == *kind && is_field(statement, field, parent)
            })
        }),
        "range_clause" | "receive_statement" => !is_field(parent, "left", node),
        "type_switch_statement" => !is_field(parent, "alias", node),
        "literal_element" => node.kind() != "identifier" || !field_key(parent),
        "keyed_element" => {
            node.kind() != "identifier" || !is_field(parent, "key", node) || keyed_by_value(parent)
        }
        _ => true,
    }
}

/// Whether a selector is written, in parentheses or not: a target of an assignment, `x.f += 1` among
/// them, of a range clause or of a receive, and what `++` or `--` steps ("Assignment statements",
/// "IncDec statements", "For statements"). An element written into `x.f[i]` reads `x.f`.
pub fn is_written(node: Node<'_>) -> bool {
    let mut at = node;
    while let Some(parent) = at.parent() {
        match parent.kind() {
            "parenthesized_expression" => at = parent,
            "expression_list" | "range_clause" | "receive_statement" => return !is_read(at),
            kind => return matches!(kind, "inc_statement" | "dec_statement"),
        }
    }
    false
}

/// Whether an identifier is a key that names a struct's field or is read, by the literal's type, which
/// is not written there.
pub fn may_be_read(node: Node<'_>) -> bool {
    let Some(parent) = node.parent().filter(|_| node.kind() == "identifier") else {
        return false;
    };
    match parent.kind() {
        "literal_element" => field_key(parent),
        "keyed_element" => {
            parent.child_by_field_name("key") == Some(node) && !keyed_by_value(parent)
        }
        _ => false,
    }
}

/// Whether an element is the key of one that may name a struct's field.
fn field_key(element: Node<'_>) -> bool {
    element.parent().is_some_and(|keyed| {
        keyed.kind() == "keyed_element"
            && keyed.child_by_field_name("key") == Some(element)
            && !keyed_by_value(keyed)
    })
}

/// Whether the literal a keyed element is written in states a map, slice or array type.
fn keyed_by_value(keyed: Node<'_>) -> bool {
    keyed
        .parent()
        .and_then(|value| value.parent())
        .filter(|literal| literal.kind() == "composite_literal")
        .and_then(|literal| literal.child_by_field_name("type"))
        .is_some_and(|t| KEYED_BY_VALUE.contains(&t.kind()))
}
