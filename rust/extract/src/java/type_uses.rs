//! The uses of a type a Java file writes: each name where the grammar takes a type (4.11), and the
//! record a pattern names (14.30.1), with the type of the file it means or how the file names it. A
//! creation has its call's edge and a heritage clause its own, and a method reference names the
//! method: none of the three is a use, but their type arguments are.
use std::collections::{HashMap, HashSet};
use std::iter;

use tree_sitter::Node;

use super::{
    Elsewhere, Java, Lookup, Place, body_members, canonical_name, place_of, qualified_type_name,
};
use crate::contract::{ExtractedEdge, JavaName, JavaUse, TYPE_USE};
use crate::tree16::{ancestors, named, start, start_line};

/// What stands in a local variable's type for the type of its value (14.4.1), and names none.
const INFERRED: &str = "var";
/// The clauses that name types above a type, or those a sealed one lets below it (8.1.6).
const HERITAGE_CLAUSES: &[&str] = &[
    "superclass",
    "super_interfaces",
    "extends_interfaces",
    "permits",
];

/// The type a node of the tree names, when it is a use of one: the node itself, or the name of the
/// record a pattern tests. The walk asks at each node, so its kind comes before its parent, which
/// tree-sitter finds from the root.
pub(super) fn type_use_at(node: Node<'_>) -> Option<Node<'_>> {
    match node.kind() {
        "record_pattern" => named(node)
            .first()
            .copied()
            .filter(|n| n.kind() == "identifier"),
        "type_identifier" | "scoped_type_identifier" => Some(node).filter(|n| is_type_use(*n)),
        _ => None,
    }
}

/// Whether the name of a type is a use of it.
fn is_type_use(node: Node<'_>) -> bool {
    // Past the type arguments and the annotations, `Store` in `Store<Row>`.
    let mut whole = node;
    while let Some(around) = whole.parent().filter(|p| {
        p.kind() == "generic_type" && named(*p).first() == Some(&whole)
            || p.kind() == "annotated_type"
    }) {
        whole = around;
    }
    let Some(parent) = whole.parent() else {
        return false;
    };
    match parent.kind() {
        "scoped_type_identifier"
        | "type_parameter"
        | "receiver_parameter"
        | "method_reference"
        | "ERROR" => false,
        "object_creation_expression" => parent.child_by_field_name("type") != Some(whole),
        "type_list" => parent
            .parent()
            .is_none_or(|clause| !HERITAGE_CLAUSES.contains(&clause.kind())),
        kind => !HERITAGE_CLAUSES.contains(&kind),
    }
}

/// The member types a type of the file itself declares, by the type and by name.
pub(super) type Members = HashMap<usize, HashMap<String, Vec<usize>>>;

fn declared_in<'a>(members: &'a Members, t: usize, name: &str) -> &'a [usize] {
    let named = members.get(&t).and_then(|names| names.get(name));
    named.map_or(&[], Vec::as_slice)
}

/// What a use of a type names.
pub(super) enum Named {
    /// A type of the file, as an index into its declarations.
    Decl(usize),
    /// One the resolver finds, by how the file names it.
    Elsewhere(Elsewhere),
}

impl<'t> Lookup<'_, '_, 't> {
    /// An edge from the owner of each use of a type to what it names, one for each target. One the
    /// file's own text does not prove keeps where it is written, for the language's tool to answer.
    pub(super) fn type_uses(&self) -> Vec<ExtractedEdge> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for &(node, owner, from) in &self.java.type_uses {
            let names = match node.kind() {
                "identifier" => Some(vec![self.text(node)]),
                _ => qualified_type_name(node, self.java.src),
            };
            let Some(names) = names.filter(|names| names[..] != [INFERRED]) else {
                continue;
            };
            let from = self.record_of(node).or(from);
            // One name means one type wherever the same type is the innermost around it.
            if !seen.insert((owner, from, names.clone())) {
                continue;
            }
            let (target, elsewhere) = match self.type_used(&names, JavaName::Type, from) {
                Some(Named::Decl(t)) => (Some(self.decl(t).symbol), None),
                Some(Named::Elsewhere(elsewhere)) => (None, Some(elsewhere)),
                None => (None, None),
            };
            let (key, java) = kept(target, elsewhere);
            out.push(ExtractedEdge {
                src: owner,
                kind: TYPE_USE.to_string(),
                dst_name: names.last().cloned().unwrap_or_default(),
                line: start_line(node),
                pos: target.is_none().then(|| start(last_name(node))),
                key,
                java,
                target,
                ..Default::default()
            });
        }
        out
    }

    /// The record whose header `node` is in: its member types are in scope there too (8.5).
    fn record_of(&self, node: Node<'t>) -> Option<usize> {
        let mut inner = node;
        for at in ancestors(node) {
            if at.kind() == "record_declaration" {
                let is_header = at.child_by_field_name("parameters") == Some(inner);
                return self.java.types.get(&at.id()).copied().filter(|_| is_header);
            }
            if at.kind().ends_with("body") || at.kind() == "block" {
                return None;
            }
            inner = at;
        }
        None
    }

    /// The type a name written by its parts means where `from` is the innermost type around it
    /// (6.4.1, 6.5.5): a member type of the nearest type around that declares one of the first name,
    /// else a top-level type of the file, else a type of another. A type in between that has a
    /// supertype may inherit a nearer one, which the resolver looks up, as it does what an expression
    /// writes, `JavaName::Value`, whose names may be fields'. None when nothing tells what a type in
    /// between is below, and when a syntax error may hide a nearer type.
    pub(super) fn type_used(
        &self,
        names: &[String],
        is: JavaName,
        from: Option<usize>,
    ) -> Option<Named> {
        let (first, members) = names.split_first()?;
        if self.hiding.contains(first) {
            return None;
        }
        let mut found = None;
        let within = self.scopes(first, is, from, |t| {
            match declared_in(&self.declared, t, first) {
                [] => Some(false),
                [one] => {
                    found = Some(*one);
                    Some(true)
                }
                _ => None,
            }
        })?;
        let Some(outermost) = found.or_else(|| self.top_types.get(first).copied()) else {
            return self.elsewhere(names, is, within).map(Named::Elsewhere);
        };
        if within.is_empty() && is == JavaName::Type {
            // A member type the type itself declares hides any it inherits (8.5).
            let declared = members.iter().try_fold(outermost, |at, member| {
                match declared_in(&self.declared, at, member) {
                    [one] => Some(*one),
                    _ => None,
                }
            });
            if let Some(t) = declared {
                return Some(Named::Decl(t));
            }
        }
        let used = JavaUse {
            name: first.clone(),
            is,
            members: members.to_vec(),
            within,
            ..Default::default()
        };
        let name = self.canonical_name_of(outermost)?;
        Some(Named::Elsewhere((vec![name], used)))
    }

    /// The canonical name of a type of the file; None for a local class and what is in one, which
    /// have none (6.7), and when the file's package is not known.
    pub(super) fn canonical_name_of(&self, t: usize) -> Option<String> {
        let has_one = iter::successors(Some(t), |&t| self.decl(t).outer)
            .all(|t| matches!(place_of(self.decl(t).node), Place::Top | Place::Member(_)));
        let package = self.imports.package.as_ref().filter(|_| has_one)?;
        Some(canonical_name(package, &self.decl(t).name))
    }
}

/// How a use that is not proven is kept: with how the file names it, or, when no rule does, with
/// nothing the resolver could look up, so that the language's tool alone may answer it.
pub(super) fn kept(
    target: Option<usize>,
    elsewhere: Option<Elsewhere>,
) -> (Option<Vec<String>>, Option<Box<JavaUse>>) {
    let (key, java) = elsewhere.unzip();
    let java = java.or_else(|| target.is_none().then(JavaUse::default));
    (key, java.map(Box::new))
}

/// The last name a type is written by, `Inner` in `Outer.Inner`.
pub(super) fn last_name(node: Node<'_>) -> Node<'_> {
    // The type arguments follow the name in `Outer.Inner<Row>`.
    if node.kind() == "generic_type"
        && let Some(&generic) = named(node).first()
    {
        return last_name(generic);
    }
    let parts = named(node).into_iter().rev();
    let mut names = parts.filter(|part| part.kind() == "type_identifier");
    names.next().unwrap_or(node)
}

/// The member types each type of the file itself declares.
pub(super) fn members_declared(java: &Java<'_, '_>) -> Members {
    let mut out = Members::new();
    for (t, decl) in java.decls.iter().enumerate() {
        for member in body_members(decl.node) {
            if let Some(&own) = java.types.get(&member.id())
                && let Some(name) = member.child_by_field_name("name")
            {
                let names = out.entry(t).or_default();
                names.entry(java.text(name)).or_default().push(own);
            }
        }
    }
    out
}
