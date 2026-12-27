//! The uses of a type a Go file writes: each name where the grammar takes a type ("Types"), with
//! the type of the file it means or the package that may declare it. A type a conversion calls,
//! `Row(x)`, has the call's edge, and the base type of a method's receiver says where the method
//! lives: neither is a use.
use tree_sitter::Node;

use super::{Go, exported_name, field_children, in_function, named, top_around};
use crate::contract::{ExtractedEdge, PACKAGE_NAME, PACKAGE_UNPROVEN, TYPE_USE};
use crate::tree16::{ancestors, descendants_of_type, start, start_line};

/// Whether a type's name is one a declaration writes, a part of a longer name, or what a
/// conversion calls, `Pair` in `Pair[Row](x)`.
fn is_other(node: Node<'_>) -> bool {
    let Some(parent) = node.parent() else {
        return true;
    };
    let is_field = |of: Node<'_>, field: &str, child| of.child_by_field_name(field) == Some(child);
    match parent.kind() {
        "type_spec" | "type_alias" => is_field(parent, "name", node),
        "qualified_type" | "ERROR" => true,
        "generic_type" => parent.parent().is_some_and(|p| {
            is_field(parent, "type", node)
                && p.kind() == "type_conversion_expression"
                && is_field(p, "type", parent)
        }),
        "parameter_declaration" => is_parameter_name(parent),
        _ => false,
    }
}

/// Whether a parameter the grammar reads as a type alone is a name: the parameters of one list are
/// all named or none is ("Function types"), and it reads the first names of a long `a, b, …, k int`
/// as types.
fn is_parameter_name(parameter: Node<'_>) -> bool {
    let has_name = |p: Node<'_>| p.child_by_field_name("name").is_some();
    !has_name(parameter)
        && parameter
            .parent()
            .is_some_and(|list| named(list).into_iter().any(has_name))
}

/// The part of an expression whose name may be a type's: `Row` in `(*Row)(x)` and in `f[Row]`.
fn maybe_type(node: Node<'_>) -> Option<Node<'_>> {
    if node.kind() == "index_expression" {
        return node.child_by_field_name("index");
    }
    let called = node.child_by_field_name("function")?;
    if called.kind() != "parenthesized_expression" {
        return None;
    }
    let pointer = named(called).first().copied()?;
    let is_pointer = pointer.kind() == "unary_expression"
        && pointer
            .child_by_field_name("operator")
            .is_some_and(|operator| operator.kind() == "*");
    pointer
        .child_by_field_name("operand")
        .filter(|_| is_pointer)
}

impl Go<'_> {
    /// Keeps the use of a type that `node` is, if it is one, from the symbol that writes it: the one
    /// a call there starts from, or the type or the interface's method whose declaration it is in.
    pub(super) fn type_use(&mut self, node: Node<'_>, scope: usize) {
        // The walk asks at each node, so its kind comes before its parent, which tree-sitter finds
        // from the root.
        let node = match node.kind() {
            "type_identifier" | "qualified_type" => node,
            "index_expression" | "call_expression" => match maybe_type(node) {
                Some(part) if matches!(part.kind(), "identifier" | "selector_expression") => part,
                _ => return,
            },
            _ => return,
        };
        let (package, name) = match node.kind() {
            "type_identifier" if !is_other(node) => (None, Some(node)),
            "qualified_type" => (
                node.child_by_field_name("package"),
                node.child_by_field_name("name"),
            ),
            "identifier" => (None, Some(node)),
            "selector_expression" => (
                node.child_by_field_name("operand")
                    .filter(|on| on.kind() == "identifier"),
                node.child_by_field_name("field"),
            ),
            _ => return,
        };
        let Some(at) = name else { return };
        if package.is_none() && matches!(node.kind(), "qualified_type" | "selector_expression") {
            return;
        }
        let (name, qualifier) = (self.text(at), package.map(|p| self.text(p)));
        let owner = self.declaring.unwrap_or(scope);
        let first = qualifier.as_ref().unwrap_or(&name);
        let top = top_around(node);
        let in_receiver = top.kind() == "method_declaration"
            && top
                .child_by_field_name("receiver")
                .is_some_and(|r| r.byte_range().contains(&node.start_byte()));
        if in_receiver || top.has_error() || self.is_parameter(node, first) {
            return;
        }
        let of_package = match &qualifier {
            Some(package) => exported_name(&name) == 1 && !self.declares(package),
            None => !(self.dot_import && exported_name(&name) == 1),
        };
        let (target, bound) = if let Some(near) = self.bound_at(node, first) {
            // The type the function around it declares; any other binding is no type of the repo.
            let near = near.of_type.filter(|_| qualifier.is_none());
            match near.and_then(|spec| self.declared.get(&spec)) {
                Some(&near) => (Some(near), None),
                None => return,
            }
        } else if in_function(node) && self.bound_around(node, first) {
            (None, Some(PACKAGE_UNPROVEN))
        } else if let Some(&own) = self.types.get(&name).filter(|_| qualifier.is_none()) {
            (Some(own), None)
        } else if of_package && (qualifier.is_some() || !self.declares(&name)) {
            (None, Some(PACKAGE_NAME))
        } else {
            (None, Some(PACKAGE_UNPROVEN))
        };
        if !self
            .typed
            .insert((owner, name.clone(), qualifier.clone(), target, bound))
        {
            return;
        }
        self.type_uses.push(ExtractedEdge {
            src: owner,
            kind: TYPE_USE.to_string(),
            dst_name: name,
            line: start_line(at),
            hint: qualifier,
            bound: bound.map(str::to_string),
            pos: Some(start(at)),
            target,
            ..Default::default()
        });
    }

    /// Whether `name`, the first of a type's written at `node`, is a type parameter's of a declaration
    /// around it ("Type parameter declarations").
    fn is_parameter(&self, node: Node<'_>, name: &str) -> bool {
        ancestors(node).any(|at| {
            let parameters = at.child_by_field_name("type_parameters");
            let is_parameter = parameters.is_some_and(|list| {
                let mut declared = named(list).into_iter();
                declared.any(|p| {
                    let mut names = field_children(p, "name").into_iter();
                    names.any(|n| self.text(n) == name)
                })
            });
            // The receiver's type arguments declare the method's type parameters.
            let receiver = at
                .child_by_field_name("receiver")
                .filter(|_| at.kind() == "method_declaration");
            let of_receiver = receiver.is_some_and(|receiver| {
                let mut arguments = descendants_of_type(receiver, &["type_arguments"]).into_iter();
                arguments.any(|list| {
                    let mut names = descendants_of_type(list, &["type_identifier"]).into_iter();
                    names.any(|n| self.text(n) == name)
                })
            });
            is_parameter || of_receiver
        })
    }
}
