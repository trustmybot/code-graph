//! The members a type declares that hold no function, so that a read of one is no use of a method
//! that shares its name. Only what the file itself shows counts: a member whose type is imported, a
//! type parameter, `any` or a function type may hold one.
use std::collections::HashMap;

use tree_sitter::Node;

use super::scope::type_parameter;
use super::{CLASS_DECLARATIONS, declaration_of, declares_type, field, key_text, named, text};
use crate::tree16::Source16;

/// The names the language gives types whose values are no function.
const BUILT_IN_DATA: &[&str] = &[
    "bigint",
    "Array",
    "ArrayBuffer",
    "Buffer",
    "Date",
    "Error",
    "Map",
    "Omit",
    "Pick",
    "Promise",
    "ReadonlyArray",
    "ReadonlyMap",
    "ReadonlySet",
    "Record",
    "RegExp",
    "Set",
    "URL",
    "Uint8Array",
    "WeakMap",
    "WeakSet",
];
/// The primitive types that say nothing of the value, or say that it is an object.
const MAY_BE_FUNCTION: &[&str] = &["any", "unknown", "object"];
/// The signatures that make an object type callable.
const CALLED: &[&str] = &["call_signature", "construct_signature"];
/// How many named types a member's type is followed through.
const MAX_FOLLOWED: usize = 8;

/// What the types of one file say of their members.
pub struct DataMembers<'s> {
    pub src: &'s Source16,
    /// The names the file imports, each with its module.
    pub imports: &'s HashMap<String, String>,
}

impl DataMembers<'_> {
    /// The properties of an interface, or of a type alias of an object type, that hold no function,
    /// or the members of an enum.
    pub fn of_type(&self, declaration: Node<'_>) -> Vec<String> {
        let enumerated = declaration.kind() == "enum_declaration";
        let mut out = Vec::new();
        for m in body_of(declaration).map(named).unwrap_or_default() {
            let name = match m.kind() {
                "enum_assignment" | "property_signature" => field(m, "name"),
                "comment" => None,
                _ if enumerated => Some(m),
                _ => None,
            };
            if let Some(name) = name
                && (enumerated || self.declared(m))
            {
                out.push(key_text(self.src, name));
            }
        }
        out
    }

    /// Whether a field, a parameter property or a property signature holds no function: by its
    /// written type, else by its first value.
    pub fn declared(&self, member: Node<'_>) -> bool {
        match field(member, "type") {
            Some(annotation) => annotation
                .named_child(0)
                .is_some_and(|t| self.is_data(t, MAX_FOLLOWED)),
            None => field(member, "value").is_some_and(|v| self.is_data_value(v)),
        }
    }

    /// Whether a value is no function. `null` and `undefined` say nothing of what comes later.
    fn is_data_value(&self, value: Node<'_>) -> bool {
        match value.kind() {
            "number" | "string" | "template_string" | "true" | "false" | "regex" | "array"
            | "object" => true,
            "parenthesized_expression" => {
                value.named_child(0).is_some_and(|v| self.is_data_value(v))
            }
            "new_expression" => field(value, "constructor").is_some_and(|c| {
                c.kind() == "identifier"
                    && !["Function", "Proxy"].contains(&text(self.src, c).as_str())
            }),
            _ => false,
        }
    }

    fn is_data(&self, t: Node<'_>, follow: usize) -> bool {
        match t.kind() {
            "predefined_type" => !MAY_BE_FUNCTION.contains(&text(self.src, t).as_str()),
            "literal_type"
            | "template_literal_type"
            | "array_type"
            | "tuple_type"
            | "index_type_query" => true,
            "readonly_type" | "parenthesized_type" | "union_type" => {
                let parts = named(t);
                !parts.is_empty() && parts.into_iter().all(|p| self.is_data(p, follow))
            }
            "object_type" => is_plain_object(t),
            "type_identifier" => self.is_data_type(t, follow),
            "generic_type" => field(t, "name")
                .is_some_and(|n| n.kind() == "type_identifier" && self.is_data_type(n, follow)),
            _ => false,
        }
    }

    /// Whether the type a name binds to holds no function: one the file declares where the name sees
    /// it, else one of the language's own.
    fn is_data_type(&self, name: Node<'_>, follow: usize) -> bool {
        let written = text(self.src, name);
        let mut around = name.parent();
        while let Some(at) = around {
            around = at.parent();
            if type_parameter(at, &written, self.src) {
                return false;
            }
            let here: Vec<Node<'_>> = named(at)
                .into_iter()
                .map(declaration_of)
                .filter(|d| {
                    declares_type(*d)
                        && field(*d, "name").is_some_and(|n| text(self.src, n) == written)
                })
                .collect();
            if !here.is_empty() {
                return follow > 0 && here.iter().all(|d| self.declares_data(*d, follow - 1));
            }
        }
        BUILT_IN_DATA.contains(&written.as_str()) && !self.imports.contains_key(&written)
    }

    fn declares_data(&self, declaration: Node<'_>, follow: usize) -> bool {
        match declaration.kind() {
            "enum_declaration" => true,
            kind if CLASS_DECLARATIONS.contains(&kind) => true,
            "type_alias_declaration" => {
                field(declaration, "value").is_some_and(|t| self.is_data(t, follow))
            }
            "interface_declaration" => {
                body_of(declaration).is_some_and(is_plain_object)
                    && named(declaration)
                        .into_iter()
                        .filter(|c| c.kind() == "extends_type_clause")
                        .flat_map(named)
                        .all(|base| self.is_data(base, follow))
            }
            _ => false,
        }
    }
}

/// The names of the types an interface extends as the file writes them, '' for one no lookup follows.
pub fn interface_bases(src: &Source16, declaration: Node<'_>) -> Vec<String> {
    named(declaration)
        .into_iter()
        .filter(|c| c.kind() == "extends_type_clause")
        .flat_map(named)
        .map(|base| {
            let name = if base.kind() == "generic_type" {
                field(base, "name").unwrap_or(base)
            } else {
                base
            };
            if name.kind() == "type_identifier" {
                text(src, name)
            } else {
                String::new()
            }
        })
        .collect()
}

/// The members an interface, an enum or a type alias of an object type lists.
fn body_of(declaration: Node<'_>) -> Option<Node<'_>> {
    if declaration.kind() == "type_alias_declaration" {
        field(declaration, "value").filter(|v| v.kind() == "object_type")
    } else {
        field(declaration, "body")
    }
}

/// Whether an object type lists a member and is not callable: `{}` is any value.
fn is_plain_object(body: Node<'_>) -> bool {
    let members = named(body);
    members.iter().any(|m| m.kind() != "comment")
        && !members.iter().any(|m| CALLED.contains(&m.kind()))
}
