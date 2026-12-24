//! What the code takes of a module that a name of the file holds as a whole, as `import * as m from`
//! or `const m = require(p)` gives it, where it reads the module by no plain member `m.x`: the
//! exports it names, `const { a } = m`, `m["a"]` or `(m as any).a`; and the module as a whole,
//! `m[key]` or `f(m)`, where any export may be the one used.
use tree_sitter::Node;

use super::function_values::CHOOSING_OPERATORS;
use super::load::{is_exported, wrapped_whole};
use super::scope::Binder;
use super::{
    VALUE_REFERENCE, Walk, exports_name, field, in_value_position, is_field, key_text, kind_in,
};
use super::{ancestors, in_type_query, line, literal_text, named, text};
use crate::contract::{ExtractedEdge, WHOLE_MODULE, WHOLE_READ};
use crate::tree16::{Source16, descendants_of_type, start};

/// What one use of a module's name reads of the module.
#[derive(Default)]
struct Read<'t> {
    /// The exports it names, each with where.
    names: Vec<(String, Node<'t>)>,
    /// Whether it may read any export.
    whole: bool,
}

/// The nodes that give a pattern a value, each with the names of the pattern's field and the value's.
const PATTERN_VALUES: &[(&str, &str, &str)] = &[
    ("variable_declarator", "name", "value"),
    ("assignment_expression", "left", "right"),
    ("required_parameter", "pattern", "value"),
    ("optional_parameter", "pattern", "value"),
    ("assignment_pattern", "left", "right"),
];

/// The pattern `{ a, b: c }` that is given the value `value`.
fn object_pattern_of(value: Node<'_>) -> Option<Node<'_>> {
    let up = value.parent()?;
    let (_, pattern, given) = PATTERN_VALUES
        .iter()
        .find(|(kind, ..)| *kind == up.kind())?;
    field(up, pattern).filter(|p| p.kind() == "object_pattern" && is_field(up, given, value))
}

/// What an object pattern takes of its value: a key written as a name or a string names a member, a
/// computed key and a rest element may take any.
fn taken_by<'t>(src: &Source16, pattern: Node<'t>) -> Read<'t> {
    let mut read = Read::default();
    for part in named(pattern) {
        let key = match part.kind() {
            "comment" => continue,
            "shorthand_property_identifier_pattern" => Some(part),
            "object_assignment_pattern" => field(part, "left"),
            "pair_pattern" => field(part, "key"),
            _ => None,
        };
        let known = key.filter(|k| {
            k.kind() != "computed_property_name"
                || k.named_child(0)
                    .is_some_and(|k| literal_text(src, k).is_some())
        });
        match known {
            Some(key) => read.names.push((key_text(src, key), key)),
            None => read.whole = true,
        }
    }
    read
}

impl<'t> Walk<'t, '_> {
    /// Writes what the use at `node` of a name that holds a module as a whole reads of it.
    pub(super) fn module_use(&mut self, node: Node<'t>, scope: usize) {
        let name = text(self.src, node);
        let held = self.loads.whole_module(node, &self.types);
        // A name imported from a file that exports a module under it, `export * as ns from`, holds one
        // too. The resolver alone can tell, so what it proves of a member's name is left to it.
        let (module, export) = match (held, self.imported.get(&name)) {
            (Some(module), _) => (module, WHOLE_MODULE.to_string()),
            (None, Some((export, source)))
                if kind_in(wrapped_whole(node).parent(), &["subscript_expression"])
                    && self.loads.is_import(node, &self.types) =>
            {
                (source.clone(), export.clone())
            }
            _ => return,
        };
        let proven = export == WHOLE_MODULE;
        let read = self.read_of_module(node, proven);
        for (name, at) in read.names.into_iter().filter(|_| proven) {
            self.push_once(ExtractedEdge {
                src: scope,
                kind: VALUE_REFERENCE.to_string(),
                dst_name: name,
                line: line(at),
                hint: Some(module.clone()),
                bound: Some("import".to_string()),
                pos: Some(start(at)),
                ..Default::default()
            });
        }
        if read.whole {
            self.push_once(ExtractedEdge {
                src: scope,
                kind: WHOLE_READ.to_string(),
                dst_name: export,
                line: line(node),
                hint: Some(module),
                pos: Some(start(node)),
                ..Default::default()
            });
        }
    }

    /// What the use at `node` reads of the module its name holds. A name that is only imported may
    /// hold any value, so just an element access with a computed key counts there, not `proven`.
    fn read_of_module(&self, node: Node<'t>, proven: bool) -> Read<'t> {
        let src = self.src;
        let at = wrapped_whole(node);
        let nothing = Read::default();
        let whole = Read {
            whole: true,
            ..Read::default()
        };
        let one = |name: String, at| Read {
            names: vec![(name, at)],
            whole: false,
        };
        let Some(up) = at.parent() else {
            return nothing;
        };
        if is_field(up, "object", at) {
            if in_type_query(up) {
                return nothing;
            }
            if let Some(key) = field(up, "index") {
                return match literal_text(src, key) {
                    Some(name) => one(name, key),
                    None if writes(up) => nothing,
                    None => whole,
                };
            }
            // A plain `m.x` is read as any member is.
            return field(up, "property")
                .filter(|_| at != node)
                .map_or(nothing, |property| one(text(src, property), property));
        }
        if !proven || exports_name(at) {
            return nothing;
        }
        if let Some(pattern) = object_pattern_of(at) {
            return taken_by(src, pattern);
        }
        if let Some(read) = self.read_of_copy(up) {
            return read;
        }
        let kept = match up.kind() {
            // Only its own type or its presence is asked, or another name holds it from here.
            "unary_expression" | "if_statement" => false,
            "ternary_expression" => !is_field(up, "condition", at),
            "binary_expression" => {
                field(up, "operator").is_some_and(|o| CHOOSING_OPERATORS.contains(&o.kind()))
            }
            "variable_declarator" => !self.loads.follows(up, &self.types),
            _ => true,
        };
        if kept && in_value_position(at, self.typed) {
            whole
        } else {
            nothing
        }
    }

    /// What the file reads of a module through the copy `const api = { ...m }` of its exports, given
    /// the spread: the members it names of `api`. None for any other spread, and where the file reads
    /// `api` in another way or exports it, so that any export may be read there.
    fn read_of_copy(&self, spread: Node<'t>) -> Option<Read<'t>> {
        let src = self.src;
        let literal = spread
            .parent()
            .filter(|o| spread.kind() == "spread_element" && o.kind() == "object")?;
        let value = wrapped_whole(literal);
        let declarator = value
            .parent()
            .filter(|d| d.kind() == "variable_declarator" && is_field(*d, "value", value))?;
        let bound = field(declarator, "name").filter(|n| n.kind() == "identifier")?;
        if is_exported(declarator) {
            return None;
        }
        let name = text(src, bound);
        let root = ancestors(declarator).last()?;
        let mut read = Read::default();
        let kinds = &["identifier", "shorthand_property_identifier"];
        for node in descendants_of_type(root, kinds) {
            if node.id() == bound.id()
                || text(src, node) != name
                || self.types.binder(node, &name) != Binder::Node(declarator)
            {
                continue;
            }
            let at = wrapped_whole(node);
            let link = at.parent().filter(|up| is_field(*up, "object", at))?;
            let member = field(link, "property").or_else(|| field(link, "index"))?;
            let key = if member.kind() == "property_identifier" {
                text(src, member)
            } else {
                literal_text(src, member)?
            };
            read.names.push((key, member));
        }
        Some(read)
    }
}

/// Whether the member or element at `link` is only written.
fn writes(link: Node<'_>) -> bool {
    link.parent()
        .is_some_and(|up| up.kind() == "assignment_expression" && is_field(up, "left", link))
}
