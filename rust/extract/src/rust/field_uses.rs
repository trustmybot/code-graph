//! The reads and the writes of a named field a Rust file writes (expressions/field-expr.html,
//! expressions/struct-expr.html, patterns.html#struct-patterns), each with the type that declares the
//! field where the syntax names that type: `Self` for `self.x` in an implementation, and the type of
//! a struct expression or a struct pattern. The type of any other object is for the tool to tell.
use std::collections::HashMap;

use tree_sitter::Node;

use super::conditions::is_there_with;
use super::{IMPL_ITEM, RustFile, SELF_TYPE, TRAIT_ITEM, generic_names, impl_self};
use crate::contract::ExtractedEdge;
use crate::tree16::{ancestors, named, start, start_line};

/// The edges of a field read and of a field written (`FIELD_EDGES` of rust/resolve).
const READS_FIELD: &str = "reads_field";
const WRITES_FIELD: &str = "writes_field";

/// A use of a field: its name, the node that owns it, and whether it is written.
pub(super) struct FieldUse<'t> {
    pub name: Node<'t>,
    pub owner: usize,
    pub is_write: bool,
    pub of: Of<'t>,
}

/// What the syntax says of the type that declares a used field.
#[derive(Clone, Copy)]
pub(super) enum Of<'t> {
    /// The implementation's, for `self.x`.
    SelfValue,
    /// The one a struct expression or a struct pattern names.
    Named(Node<'t>),
    /// Nothing: any other object, and every use in a macro's input.
    Object,
}

/// The fields of the file's types: their nodes and rows, by the type's row and the field's name.
pub(super) type FieldsOfTypes<'t> = HashMap<(usize, String), Vec<(Node<'t>, usize)>>;

/// Whether an expression is the target of an assignment, alone or as a part of a tuple, an array or a
/// struct that is taken apart (expressions/operator-expr.html#destructuring-assignments). What a
/// compound assignment changes is one too.
fn is_assigned(expression: Node<'_>) -> bool {
    let mut at = expression;
    for parent in ancestors(expression) {
        let is_field = |field: &str| parent.child_by_field_name(field) == Some(at);
        match parent.kind() {
            "assignment_expression" | "compound_assignment_expr" => return is_field("left"),
            "parenthesized_expression"
            | "tuple_expression"
            | "array_expression"
            | "arguments"
            | "field_initializer_list" => {}
            // `Coin(till.open) = coin`: a call there is a tuple struct that is taken apart.
            "call_expression" if is_field("arguments") => {}
            "field_initializer" if is_field("value") => {}
            "struct_expression" if is_field("body") => {}
            _ => return false,
        }
        at = parent;
    }
    false
}

/// Whether a field expression names the method a call calls. In parentheses it is a field that
/// holds a function (expressions/call-expr.html).
fn is_method(expression: Node<'_>) -> bool {
    expression.parent().is_some_and(|p| {
        p.kind() == "generic_function"
            || p.kind() == "call_expression"
                && p.child_by_field_name("function") == Some(expression)
    })
}

/// Whether an expression is `self`, in parentheses or not.
fn is_self(expression: Node<'_>) -> bool {
    match expression.kind() {
        "self" => true,
        "parenthesized_expression" => named(expression).first().is_some_and(|e| is_self(*e)),
        _ => false,
    }
}

/// The uses of a field the node itself writes; none for a tuple struct's field, which has no name.
fn uses_at<'t>(node: Node<'t>) -> Vec<(Node<'t>, bool, Of<'t>)> {
    let field = |n: Node<'t>, name: &str| n.child_by_field_name(name);
    match node.kind() {
        "field_expression" => {
            let name = field(node, "field").filter(|n| n.kind() == "field_identifier");
            let (Some(name), Some(object)) = (name, field(node, "value")) else {
                return Vec::new();
            };
            if is_method(node) {
                return Vec::new();
            }
            let of = if is_self(object) {
                Of::SelfValue
            } else {
                Of::Object
            };
            vec![(name, is_assigned(node), of)]
        }
        "struct_expression" => {
            let (Some(of), Some(body)) = (field(node, "name"), field(node, "body")) else {
                return Vec::new();
            };
            // Taken apart by an assignment, a struct is read as by a pattern.
            let is_write = !is_assigned(node);
            named(body)
                .into_iter()
                .filter_map(|given| match given.kind() {
                    "field_initializer" => field(given, "field"),
                    "shorthand_field_initializer" => named(given).pop(),
                    _ => None,
                })
                .filter(|name| matches!(name.kind(), "field_identifier" | "identifier"))
                .map(|name| (name, is_write, Of::Named(of)))
                .collect()
        }
        "struct_pattern" => {
            let Some(of) = field(node, "type") else {
                return Vec::new();
            };
            named(node)
                .into_iter()
                .filter(|part| part.kind() == "field_pattern")
                .filter_map(|part| field(part, "name"))
                .filter(|name| {
                    matches!(
                        name.kind(),
                        "field_identifier" | "shorthand_field_identifier"
                    )
                })
                .map(|name| (name, false, Of::Named(of)))
                .collect()
        }
        _ => Vec::new(),
    }
}

impl<'t> RustFile<'_, 't> {
    /// Keeps the uses of a field the node itself writes, for `write_field_uses`.
    pub(super) fn field_uses_at(&mut self, node: Node<'t>, owner: usize) {
        let uses = uses_at(node).into_iter();
        self.field_uses
            .extend(uses.map(|(name, is_write, of)| FieldUse {
                name,
                owner,
                is_write,
                of,
            }));
    }

    /// Writes an edge for each use of a field: to the field's node where the file proves it, else with
    /// the module that may declare its type, else with its name alone, for the tool.
    pub(super) fn write_field_uses(&mut self) {
        let mut of_self: HashMap<usize, Option<ExtractedEdge>> = HashMap::new();
        for used in std::mem::take(&mut self.field_uses) {
            let holder = match used.of {
                Of::Object => None,
                Of::SelfValue => self.self_named(used.name, &mut of_self),
                Of::Named(path) => {
                    // `Store::<Row> { … }` without its generic arguments.
                    let bare = path.child_by_field_name("type").unwrap_or(path);
                    if self.text(bare) == SELF_TYPE {
                        self.self_named(path, &mut of_self)
                    } else {
                        self.type_named(bare, used.owner)
                    }
                }
            };
            let name = self.text(used.name);
            let edge = ExtractedEdge {
                src: used.owner,
                kind: if used.is_write {
                    WRITES_FIELD
                } else {
                    READS_FIELD
                }
                .to_string(),
                line: start_line(used.name),
                pos: Some(start(used.name)),
                ..Default::default()
            };
            let edge = match holder {
                Some(holder) => match holder.target {
                    Some(of) => {
                        let field = self.field_of(of, &name, used.name);
                        ExtractedEdge {
                            target: field,
                            unless_included: holder.unless_included.filter(|_| field.is_some()),
                            ..edge
                        }
                    }
                    None => ExtractedEdge {
                        hint: holder.hint,
                        key: holder.key,
                        bound: holder.bound,
                        unless_included: holder.unless_included,
                        ..edge
                    },
                },
                None => edge,
            };
            self.out.push_edge(ExtractedEdge {
                dst_name: name,
                ..edge
            });
        }
    }

    /// The field of a type of the file, by its name: the one there is, or of several, as `cfg` writes
    /// them, the one that is there in each build with the use.
    fn field_of(&self, of: usize, name: &str, at: Node<'t>) -> Option<usize> {
        let fields = self.type_fields.get(&(of, name.to_string()))?;
        if let [(_, only)] = fields.as_slice() {
            return Some(*only);
        }
        let mut there = fields
            .iter()
            .filter(|(field, _)| is_there_with(*field, at, self.src));
        match (there.next(), there.next()) {
            (Some((_, one)), None) => Some(*one),
            _ => None,
        }
    }

    /// The type the implementation around `at` is for, as `type_named` gives one, kept in `known` by
    /// the implementation. None in a trait, whose `Self` is any type, and for a generic parameter.
    fn self_named(
        &mut self,
        at: Node<'t>,
        known: &mut HashMap<usize, Option<ExtractedEdge>>,
    ) -> Option<ExtractedEdge> {
        let around = ancestors(at).find(|n| [IMPL_ITEM, TRAIT_ITEM].contains(&n.kind()))?;
        if around.kind() == TRAIT_ITEM {
            return None;
        }
        if let Some(found) = known.get(&around.id()) {
            return found.clone();
        }
        let found = impl_self(around).and_then(|written| {
            let name = self.text(written);
            if generic_names(around, self.src).contains(&name) {
                return None;
            }
            // The items beside the implementation first: of two under `cfg`, its own.
            match self.implemented_item(around) {
                Some((item, true)) => Some(ExtractedEdge {
                    target: Some(*self.node_of.get(&item.id())?),
                    unless_included: self.is_alone_for(item, around).then_some(1),
                    ..Default::default()
                }),
                Some(_) => None,
                None => self.type_named(written, 0),
            }
        });
        known.insert(around.id(), found.clone());
        found
    }
}
