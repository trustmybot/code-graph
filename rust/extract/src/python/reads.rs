//! Where a Python name is read as a value and not called, told from its place in the tree alone.
use tree_sitter::Node;

use super::{TARGET_GROUPS, is_dotted_name};
use crate::tree16::{ancestors, named};

/// Whether an identifier, or an attribute, is read as a value: any use of a name but the callee of a call, a bare or
/// dotted decorator, a base class, a name in an annotation, a target of an assignment, a loop, an
/// `as` or a `del`, a keyword's name, a parameter, a definition's name, the names of `global` and
/// `nonlocal`, and a pattern's captures. An attribute or a subscript that is a target reads its
/// object; a dotted name or a class in a `case` is read too.
pub fn is_read(node: Node<'_>) -> bool {
    let Some(parent) = node.parent() else {
        return false;
    };
    let is_field = |field: &str| parent.child_by_field_name(field) == Some(node);
    let read = match parent.kind() {
        "attribute" => is_field("object") && !is_decorator_name(parent),
        "argument_list" => parent
            .parent()
            .is_none_or(|p| p.kind() != "class_definition"),
        "keyword_argument"
        | "named_expression"
        | "default_parameter"
        | "typed_default_parameter" => is_field("value"),
        "function_definition"
        | "class_definition"
        | "global_statement"
        | "nonlocal_statement"
        | "keyword_pattern"
        | "splat_pattern"
        | "ERROR" => false,
        "dotted_name" => named(parent).first() == Some(&node) && dotted_pattern(parent),
        // In a `case`, the name after `as` is the pattern's; elsewhere it is an `as_pattern_target`.
        "as_pattern" => parent.parent().is_none_or(|p| p.kind() != "case_pattern"),
        _ => !is_callee(node) && !is_target(node),
    };
    read && !in_annotation(node)
}

/// Whether an attribute gives what it names as a value: it is no callee, no target and in no
/// annotation.
pub fn gives_value(attribute: Node<'_>) -> bool {
    !is_callee(attribute) && !is_target(attribute) && !in_annotation(attribute)
}

/// Whether a dotted name is one a `case` reads, `conf.RATE` or the class of `Point()`, and no
/// capture.
pub fn dotted_pattern(name: Node<'_>) -> bool {
    named(name).len() > 1 || name.parent().is_some_and(|p| p.kind() == "class_pattern")
}

/// Whether an expression is what a call calls or a decorator names, in parentheses or not.
fn is_callee(node: Node<'_>) -> bool {
    let mut at = node;
    for parent in ancestors(node) {
        match parent.kind() {
            "parenthesized_expression" => at = parent,
            "call" => return parent.child_by_field_name("function") == Some(at),
            "decorator" => return true,
            _ => return false,
        }
    }
    false
}

/// Whether an attribute is part of a dotted decorator, `@app.hooks.start`.
fn is_decorator_name(attribute: Node<'_>) -> bool {
    let mut whole = attribute;
    let around = ancestors(attribute).find(|p| {
        if p.kind() == "attribute" {
            whole = *p;
        }
        p.kind() != "attribute"
    });
    around.is_some_and(|p| p.kind() == "decorator") && is_dotted_name(whole)
}

/// Whether a name is written to, itself or as an item of a tuple or list of targets, or is a
/// parameter.
pub fn is_target(node: Node<'_>) -> bool {
    let mut child = node;
    let parent = ancestors(node).find(|p| {
        let group = TARGET_GROUPS.contains(&p.kind()) || p.kind() == "dictionary_splat_pattern";
        if group {
            child = *p;
        }
        !group
    });
    parent.is_some_and(|p| match p.kind() {
        "assignment" | "augmented_assignment" | "for_statement" | "for_in_clause" => {
            p.child_by_field_name("left") == Some(child)
        }
        "delete_statement" | "as_pattern_target" | "parameters" | "lambda_parameters"
        | "typed_parameter" => true,
        _ => false,
    })
}

/// Whether a node is inside an annotation, a type parameter or a `type` statement.
fn in_annotation(node: Node<'_>) -> bool {
    ancestors(node)
        .take_while(|p| !matches!(p.kind(), "block" | "module"))
        .any(|p| p.kind() == "type")
}
