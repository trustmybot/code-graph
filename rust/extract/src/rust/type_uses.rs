//! The uses of a type a Rust file writes: each path where the grammar takes a type (types.html,
//! trait-bounds.html), with the type of the file it means or the module that may declare it. The
//! type an implementation is for says where its items live, and the trait it is of has its heritage
//! clause's edge: neither is a use, but their generic arguments are.
use tree_sitter::Node;

use super::paths::{names_of, used};
use super::{Binding, IMPL_ITEM, Kept, RustFile, SELF_TYPE, Space, impl_self};
use crate::contract::{BY_GLOB, ExtractedEdge, TYPE_USE};
use crate::tree16::start_line;

/// The nodes whose field `name` is a name they declare, or an associated type's.
const NAMES_ITSELF: &[&str] = &[
    "struct_item",
    "enum_item",
    "union_item",
    "type_item",
    "trait_item",
    "associated_type",
    "type_parameter",
    "type_binding",
];

/// Whether a name or a path of the grammar's types is a use of a type.
pub(super) fn is_type_use(node: Node<'_>) -> bool {
    if !matches!(node.kind(), "type_identifier" | "scoped_type_identifier") {
        return false;
    }
    let Some(parent) = node.parent() else {
        return false;
    };
    if NAMES_ITSELF.contains(&parent.kind()) && parent.child_by_field_name("name") == Some(node) {
        return false;
    }
    // Past the generic arguments, `Store` in `Store<Row>`.
    let is_generic =
        parent.kind() == "generic_type" && parent.child_by_field_name("type") == Some(node);
    let whole = if is_generic { parent } else { node };
    match whole.parent() {
        // A part of a longer path, and `Store` in the expression `Store::<Row>::new`.
        Some(p) if p.kind().starts_with("scoped_") || p.kind() == "ERROR" => false,
        Some(p) if p.kind() == IMPL_ITEM && p.child_by_field_name("trait") == Some(whole) => false,
        _ => !is_implemented_for(node),
    }
}

/// Whether `node` is the type an implementation is for, past references and generic arguments.
fn is_implemented_for(node: Node<'_>) -> bool {
    let mut at = node;
    while let Some(parent) = at.parent() {
        match parent.kind() {
            "generic_type" | "reference_type" | "pointer_type"
                if parent.child_by_field_name("type") == Some(at) =>
            {
                at = parent;
            }
            IMPL_ITEM => return impl_self(parent) == Some(node),
            _ => return false,
        }
    }
    false
}

impl<'t> RustFile<'_, 't> {
    /// Writes an edge from the owner of each use of a type to what it names, one for each target.
    pub(super) fn write_type_uses(&mut self) {
        let mut kept = Kept::new();
        for (at, owner) in std::mem::take(&mut self.type_uses) {
            let Some(edge) = self.type_named(at, owner) else {
                continue;
            };
            let key = (owner, edge.target, edge.hint.clone(), edge.key.clone());
            kept.keep(key, edge);
        }
        for edge in kept.edges {
            self.out.push_edge(edge);
        }
    }

    /// The edge from `owner` to the type the path `at` names: one of the file by its row, any other
    /// by the module it is in. None for a generic parameter, `Self`, and a name no scope proves.
    pub(super) fn type_named(&mut self, at: Node<'t>, owner: usize) -> Option<ExtractedEdge> {
        let names = names_of(at, self.src)?;
        let first = names.first()?;
        if first == SELF_TYPE || self.generic_around(at, first) {
            return None;
        }
        self.assumed_here.clear();
        let edge = ExtractedEdge {
            src: owner,
            kind: TYPE_USE.to_string(),
            dst_name: names.last()?.clone(),
            line: start_line(at),
            ..Default::default()
        };
        let mut path = None;
        let mut unless_included = false;
        if names.len() == 1 {
            let written = self.text(at);
            let Some((found, alone)) = self.lookup_used(at, &written, Space::Types, false) else {
                let module = self.module_with_globs(at, &written)?;
                return Some(ExtractedEdge {
                    hint: Some(module),
                    unless_included: self.rests_on(false),
                    key: Some(names),
                    bound: Some(BY_GLOB.to_string()),
                    ..edge
                });
            };
            unless_included = alone;
            match found {
                Binding::Enum(item) | Binding::Trait(item) | Binding::Type(item) => {
                    return Some(ExtractedEdge {
                        target: Some(*self.node_of.get(&item.id())?),
                        unless_included: self.rests_on(alone),
                        ..edge
                    });
                }
                Binding::Used(declaration) => path = Some((declaration, written)),
                _ => return None,
            }
        }
        let (module, name) = match self.used_from(at, false, Space::Types) {
            Some((found, _)) => found,
            None => {
                let mut whole = match path {
                    Some((declaration, written)) => {
                        let brought = used(declaration, self.src)
                            .into_iter()
                            .find(|u| u.name.as_ref() == Some(&written))?;
                        self.path_from_crate(declaration, &brought.path, 0)?
                    }
                    None => self.path_from_crate(at, &names, 0)?,
                };
                let name = whole.pop()?;
                (whole.join("::"), name)
            }
        };
        Some(ExtractedEdge {
            dst_name: name.clone(),
            hint: Some(module),
            key: Some(vec![name]),
            unless_included: self.rests_on(unless_included),
            ..edge
        })
    }
}
