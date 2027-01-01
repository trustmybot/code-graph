//! The fields a type or a namespace declares outside a class's body, and every read and write of a
//! field the file writes (docs/CODE_GRAPH.md, "A read or a write of a field links to the field, on
//! the proof a call needs"). An access is written with the type its object is proven to be of; one
//! of no proven object is written too, as the compiler may prove it.
use std::collections::HashMap;

use tree_sitter::Node;

use super::data_members::DataMembers;
use super::scope::{Local, Receiver, binding, local_binding, this_body};
use super::{
    CHAIN_LINKS, CLASS_DECLARATIONS, FUNCTION_NODES, TYPE_DECLARATIONS, VALUE_WRAPPERS, Walk,
    class_fields, end_line, field, in_type_query, in_value_position, inner_text,
    innermost_declaration, is_field, is_static, is_target, key_text, line, member_of, named,
    named_type_of, outermost_statement, pattern_names, text, type_place, unwrapped,
};
use crate::contract::{ExtractedEdge, ExtractedSymbol, ON_TYPE, labels};
use crate::tree16::{
    COMMENT_TYPES, Source16, ancestors, descendants_of_type, doc_of, normalized_hash, signature_of,
    start,
};

const READS: &str = "reads_field";
const WRITES: &str = "writes_field";
/// The nodes of a namespace, and of a `declare module "m"`, which is none.
const NAMESPACES: &[&str] = &["internal_module", "module"];

/// An access of the file, looked up once every symbol is made, and the symbol that owns it.
pub(super) struct FieldUse<'t> {
    pub scope: usize,
    pub at: Node<'t>,
}

/// The variables of the file's namespaces.
#[derive(Default)]
pub(super) struct NamespaceFields {
    /// The row of each, by what binds it, its declarator or its loop, and its name.
    declared: HashMap<(usize, String), usize>,
    /// The row of each, by the block of the namespace it is written in and its name.
    within: HashMap<(usize, String), usize>,
    /// The row of each one exported, by its namespace's `type_place` and its name.
    exported: HashMap<(String, String), usize>,
}

/// What the file proves of the object an access is written on: the type its name is looked up in,
/// and how.
type Holder = (String, Option<&'static str>);

/// Whether a node may hold an access of a field.
pub(super) fn may_use_field(kind: &str) -> bool {
    CHAIN_LINKS.contains(&kind)
        || matches!(
            kind,
            "object_pattern"
                | "object"
                | "identifier"
                | "shorthand_property_identifier"
                | "shorthand_property_identifier_pattern"
        )
}

/// Whether a member is what a call, a `new` or a JSX element runs, through the wrappers around it.
fn is_run(member: Node<'_>) -> bool {
    let mut at = member;
    for up in ancestors(member) {
        match up.kind() {
            kind if VALUE_WRAPPERS.contains(&kind) => at = up,
            "call_expression" => return is_field(up, "function", at),
            "new_expression" => return is_field(up, "constructor", at),
            kind => return kind.starts_with("jsx_") && is_field(up, "name", at),
        }
    }
    false
}

/// Whether a value is assigned, updated, bound by a loop or a pattern, or deleted.
fn is_written(value: Node<'_>) -> bool {
    if is_target(value) {
        return true;
    }
    let outer = ancestors(value).find(|up| !VALUE_WRAPPERS.contains(&up.kind()));
    outer.is_some_and(|up| {
        up.kind() == "unary_expression"
            && field(up, "operator").is_some_and(|o| o.kind() == "delete")
    })
}

/// The nodes a pattern is made of.
const PATTERNS: &[&str] = &[
    "array_pattern",
    "object_pattern",
    "pair_pattern",
    "rest_pattern",
    "assignment_pattern",
    "object_assignment_pattern",
];

/// Whether a name is one a declaration, a parameter, a loop or a `catch` binds.
fn declares(name: Node<'_>) -> bool {
    let mut at = name;
    for up in ancestors(name) {
        match up.kind() {
            kind if PATTERNS.contains(&kind) => {
                if is_field(up, "right", at) || is_field(up, "key", at) {
                    return false;
                }
                at = up;
            }
            "variable_declarator" => return is_field(up, "name", at),
            "required_parameter" | "optional_parameter" => return is_field(up, "pattern", at),
            "formal_parameters" => return true,
            "arrow_function" | "catch_clause" => return is_field(up, "parameter", at),
            "for_in_statement" => return is_field(up, "left", at) && field(up, "kind").is_some(),
            _ => return false,
        }
    }
    false
}

/// Whether `this` written at `node` is the class itself, in a static member of `body`.
fn on_class(node: Node<'_>, body: Node<'_>) -> bool {
    ancestors(node)
        .take_while(|a| a.id() != body.id())
        .last()
        .is_some_and(is_static)
}

/// Whether a node declares a namespace, which has a name of its own.
fn is_namespace(node: Node<'_>) -> bool {
    NAMESPACES.contains(&node.kind()) && field(node, "name").is_some_and(|n| n.kind() != "string")
}

/// The namespace around a node, when no function or class is between.
fn namespace_of_var(node: Node<'_>) -> Option<Node<'_>> {
    ancestors(node)
        .find(|a| {
            NAMESPACES.contains(&a.kind())
                || FUNCTION_NODES.contains(&a.kind())
                || ["class_static_block", "program"].contains(&a.kind())
        })
        .filter(|a| is_namespace(*a))
}

/// The whole name of a namespace, those around it first, as `A.B`.
fn namespace_name(src: &Source16, node: Node<'_>) -> String {
    let own = field(node, "name")
        .map(|n| text(src, n).split_whitespace().collect::<String>())
        .unwrap_or_default();
    match ancestors(node).find(|a| is_namespace(*a)) {
        Some(around) => format!("{}.{own}", namespace_name(src, around)),
        None => own,
    }
}

impl<'t> Walk<'t, '_> {
    /// The node of a property an interface or an alias of an object type declares. One the class
    /// merged with the interface declares too is the class's.
    pub(super) fn property_field(&mut self, node: Node<'t>, container: usize) {
        let src = self.src;
        let Some(body) = node.parent() else { return };
        let (Some(owner), Some(key)) = (named_type_of(src, body), field(node, "name")) else {
            return;
        };
        let name = key_text(src, key);
        let merged = body.parent().and_then(|holder| {
            self.classes
                .get(&type_place(src, holder, &owner))
                .copied()
                .filter(|_| holder.kind() == "interface_declaration")
        });
        if merged.is_some_and(|class| {
            member_of(src, class, &name).is_some()
                || field(class, "body")
                    .is_some_and(|b| class_fields(src, b).iter().any(|(_, n)| *n == name))
        }) {
            return;
        }
        // The declarations of one interface give each of its properties once.
        let key = format!("property\u{0}{container}\u{0}{name}");
        let qualified = format!("{owner}.{name}");
        self.definition(node, labels::FIELD, qualified, container, Some(key));
    }

    /// The type a namespace is, with its variables that hold no function as its fields. One merged
    /// with a class, a function or another type of its name is that symbol.
    pub(super) fn namespace(&mut self, node: Node<'t>) {
        if !is_namespace(node) {
            return;
        }
        let src = self.src;
        let whole = namespace_name(src, node);
        let row = self.namespace_row(node, &whole);
        let Some(body) = field(node, "body") else {
            return;
        };
        let place = self.namespace_place(node);
        let names = DataMembers {
            src,
            imports: &self.names.imports,
        };
        let mut data = Vec::new();
        let mut found = Vec::new();
        for d in descendants_of_type(body, &["variable_declarator"]) {
            let Some(statement) = d.parent() else {
                continue;
            };
            let outer = outermost_statement(statement);
            let own = if statement.kind() == "variable_declaration" {
                namespace_of_var(statement) == Some(node)
            } else {
                outer.parent() == Some(body)
            };
            let Some(pattern) = field(d, "name").filter(|_| own) else {
                continue;
            };
            let plain = pattern.kind() == "identifier";
            if plain
                && unwrapped(field(d, "value")).is_some_and(|v| FUNCTION_NODES.contains(&v.kind()))
            {
                continue;
            }
            if plain && names.declared(d) {
                data.push(text(src, pattern));
            }
            found.push((d, statement, outer, pattern));
        }
        for l in descendants_of_type(body, &["for_in_statement"]) {
            let is_var = field(l, "kind").is_some_and(|k| text(src, k) == "var");
            if is_var
                && namespace_of_var(l) == Some(node)
                && let Some(left) = field(l, "left")
            {
                found.push((l, left, left, left));
            }
        }
        let held_by = self.out.symbols()[row].qualified_name.clone();
        if held_by == whole {
            self.keep_data(row, data);
        }
        let ambient = ancestors(node).any(|a| a.kind() == "ambient_declaration");
        for (declarator, statement, outer, pattern) in found {
            let exported = ambient || outer.kind() == "export_statement";
            for name in pattern_names(src, Some(pattern)) {
                let symbol = ExtractedSymbol {
                    kind: labels::FIELD.to_string(),
                    qualified_name: format!("{held_by}.{name}"),
                    signature: signature_of(statement, src, COMMENT_TYPES),
                    doc: doc_of(statement, src),
                    start_line: line(outer),
                    end_line: end_line(statement),
                    body_hash: normalized_hash(declarator, src),
                    exported: u32::from(exported),
                    parent: Some(row),
                    on_type: Some(1),
                    ..Default::default()
                };
                let key = format!("variable\u{0}{row}\u{0}{name}");
                let made = self.out.symbol(symbol, Some(key));
                let held = &mut self.namespace_fields;
                held.declared.insert((declarator.id(), name.clone()), made);
                held.within.insert((node.id(), name.clone()), made);
                if exported {
                    held.exported.insert((place.clone(), name), made);
                }
            }
        }
    }

    /// What the blocks of one namespace share, and no other namespace of the file.
    fn namespace_place(&self, node: Node<'t>) -> String {
        let name = field(node, "name").map(|n| text(self.src, n));
        type_place(self.src, node, &name.unwrap_or_default())
    }

    /// The row of a namespace; one made by its first block is every block's.
    fn namespace_row(&mut self, node: Node<'t>, whole: &str) -> usize {
        let src = self.src;
        let around = ancestors(node).find(|a| is_namespace(*a));
        let mut container = match around {
            Some(around) => self.namespace_row(around, &namespace_name(src, around)),
            None => self.module,
        };
        let name = field(node, "name");
        // Each name of `A.B` but the last is a namespace with nothing else in it.
        let mut path = match around {
            Some(around) => namespace_name(src, around),
            None => String::new(),
        };
        let written: String = name
            .map(|n| text(src, n).split_whitespace().collect())
            .unwrap_or_default();
        let parts: Vec<&str> = written.split('.').collect();
        for part in &parts[..parts.len() - 1] {
            path = if path.is_empty() {
                part.to_string()
            } else {
                format!("{path}.{part}")
            };
            let key = format!("namespace\u{0}{container}\u{0}{part}");
            container = self.definition(node, labels::TYPE, path.clone(), container, Some(key));
        }
        if parts.len() == 1 {
            let place = type_place(src, node, &written);
            if let Some(row) = self.merged_row(node, &written, &place) {
                return row;
            }
        }
        let own = parts.last().copied().unwrap_or_default();
        let key = format!("namespace\u{0}{container}\u{0}{own}");
        self.definition(node, labels::TYPE, whole.to_string(), container, Some(key))
    }

    /// The row of the class, the function or the type a namespace is merged with.
    fn merged_row(&mut self, node: Node<'t>, name: &str, place: &str) -> Option<usize> {
        let src = self.src;
        if let Some(class) = self.classes.get(place).copied() {
            return Some(self.class_row(class, name.to_string(), self.module));
        }
        if let Some(row) = self.out.row_of(place) {
            return Some(row);
        }
        let mut statement = outermost_statement(node);
        if let Some(up) = statement
            .parent()
            .filter(|up| up.kind() == "expression_statement")
        {
            statement = up;
        }
        for d in named(statement.parent()?)
            .into_iter()
            .map(innermost_declaration)
        {
            if field(d, "name").is_none_or(|n| text(src, n) != name) {
                continue;
            }
            if FUNCTION_NODES.contains(&d.kind()) {
                return self.out.row_of(&super::function_key(start(d)));
            }
            if TYPE_DECLARATIONS.contains(&d.kind()) && !NAMESPACES.contains(&d.kind()) {
                let of = Some(type_place(src, d, name));
                return Some(self.definition(d, labels::TYPE, name.to_string(), self.module, of));
            }
        }
        None
    }

    /// Writes an edge for each access of a field the walk met.
    pub(super) fn write_field_uses(&mut self) {
        for FieldUse { scope, at } in std::mem::take(&mut self.field_uses) {
            self.either_way(|walk| match at.kind() {
                "object_pattern" => walk.destructured(scope, at),
                "object" => walk.object_literal(scope, at),
                kind if CHAIN_LINKS.contains(&kind) => walk.member_use(scope, at),
                _ => walk.namespace_use(scope, at),
            });
        }
    }

    fn field_edge(
        &mut self,
        scope: usize,
        written: bool,
        name: String,
        at: Node<'t>,
        (holder, target): (Option<Holder>, Option<usize>),
    ) {
        let (hint, bound) = match holder {
            Some((hint, bound)) => (Some(hint), bound),
            None => (None, Some("value")),
        };
        self.out.push_edge(ExtractedEdge {
            src: scope,
            kind: if written { WRITES } else { READS }.to_string(),
            dst_name: name,
            line: line(at),
            hint,
            bound: bound.map(str::to_string),
            pos: Some(start(at)),
            target,
            ..Default::default()
        });
    }

    /// `x.f` or `x["f"]`, not called.
    fn member_use(&mut self, scope: usize, node: Node<'t>) {
        let src = self.src;
        let Some(object) = field(node, "object") else {
            return;
        };
        let (name, at) = match field(node, "property") {
            Some(property) => (text(src, property), property),
            None => match field(node, "index").filter(|i| i.kind() == "string") {
                Some(key) => (inner_text(src, key), key),
                None => return,
            },
        };
        if is_run(node) || in_type_query(node) {
            return;
        }
        let proof = self.proof(object, &name);
        self.field_edge(scope, is_written(node), name, at, proof);
    }

    /// Each name an object pattern takes: `{ x }`, `{ x: y }` and `{ "x": y }`.
    fn destructured(&mut self, scope: usize, pattern: Node<'t>) {
        let src = self.src;
        let parent = pattern.parent();
        let typed = parent.filter(|p| field(*p, "type").is_some());
        let of_type = typed.map(|p| self.types.annotated(p));
        let value = parent.and_then(|p| match p.kind() {
            "variable_declarator" => field(p, "value"),
            "assignment_expression" => field(p, "right"),
            _ => None,
        });
        for part in named(pattern) {
            let key = match part.kind() {
                "shorthand_property_identifier_pattern" => part,
                "pair_pattern" => match field(part, "key") {
                    Some(key) if key.kind() != "computed_property_name" => key,
                    _ => continue,
                },
                "object_assignment_pattern" => match field(part, "left") {
                    Some(left) => left,
                    None => continue,
                },
                _ => continue,
            };
            let name = key_text(src, key);
            let proof = match &of_type {
                Some(Receiver::Class(t) | Receiver::Type(t)) => (Some((t.clone(), None)), None),
                Some(_) => (None, None),
                None => value.map_or((None, None), |v| self.proof(v, &name)),
            };
            self.field_edge(scope, false, name, key, proof);
        }
    }

    /// Each name an object literal gives a value: a write where the compiler proves its type.
    fn object_literal(&mut self, scope: usize, object: Node<'t>) {
        for part in named(object) {
            let key = match part.kind() {
                "shorthand_property_identifier" => Some(part),
                "pair" => field(part, "key"),
                "method_definition" if super::accessor_of(part).is_empty() => field(part, "name"),
                _ => None,
            };
            if let Some(key) = key.filter(|k| k.kind() != "computed_property_name") {
                let name = key_text(self.src, key);
                self.field_edge(scope, true, name, key, (None, None));
            }
        }
    }

    /// A namespace's variable named alone inside it.
    fn namespace_use(&mut self, scope: usize, name: Node<'t>) {
        let in_pattern = name.kind() == "shorthand_property_identifier_pattern";
        let written = in_pattern || is_written(name);
        if declares(name) || !written && !in_value_position(name, self.typed) {
            return;
        }
        let of = text(self.src, name);
        if let Some(row) = self.namespace_variable(name, &of) {
            self.field_edge(scope, written, of, name, (None, Some(row)));
        }
    }

    /// The row of the namespace's variable a name written at `node` is, with nothing nearer of that name.
    fn namespace_variable(&self, node: Node<'t>, name: &str) -> Option<usize> {
        let held = &self.namespace_fields;
        let bound = binding(node, name, self.src).map(|(_, by)| by);
        let hiding = self.types.hiding_scope(node, name);
        for around in ancestors(node).filter(|a| is_namespace(*a)) {
            let inside = |n: &Node<'_>| ancestors(*n).any(|a| a.id() == around.id());
            if let Some(by) = bound.filter(inside) {
                return held.declared.get(&(by.id(), name.to_string())).copied();
            }
            if hiding.is_some_and(|h| inside(&h) && Some(h) != field(around, "body")) {
                return None;
            }
            let own = held.within.get(&(around.id(), name.to_string()));
            let shared = || {
                let place = self.namespace_place(around);
                held.exported.get(&(place, name.to_string()))
            };
            if let Some(row) = own.or_else(shared) {
                return Some(*row);
            }
        }
        None
    }

    /// What the file proves of an access of `name` on `object`: the type to look it up in, or the
    /// field itself, when the class around `this` declares it.
    fn proof(&self, object: Node<'t>, name: &str) -> (Option<Holder>, Option<usize>) {
        let src = self.src;
        let mut object = object;
        // A cast says another type than the name's own.
        while ["parenthesized_expression", "non_null_expression"].contains(&object.kind())
            && let Some(inner) = object.named_child(0)
        {
            object = inner;
        }
        let holder = match object.kind() {
            "this" => return self.proof_of_this(object, name),
            "identifier" => {
                let written = text(src, object);
                match self.types.type_of(object) {
                    Receiver::Class(t) | Receiver::Type(t) => Some((t, None)),
                    Receiver::Unknown if self.holds_loaded(object) => {
                        Some((written, Some(ON_TYPE)))
                    }
                    Receiver::Unknown => None,
                    Receiver::Unbound => self.named_type(object, written),
                }
            }
            "member_expression" => match self.types.type_of(object) {
                Receiver::Class(t) | Receiver::Type(t) => Some((t, None)),
                _ => self.dotted_type(object),
            },
            _ => None,
        };
        (holder, None)
    }

    /// The class or the namespace a name no variable has names itself.
    fn named_type(&self, name: Node<'t>, written: String) -> Option<Holder> {
        let of_block = local_binding(name, &written, self.src);
        let hidden = match of_block {
            Some(Local::Function(_)) => false,
            Some(Local::Value) => true,
            None => self.types.hides(name, &written),
        };
        (!hidden).then_some((written, Some(ON_TYPE)))
    }

    /// The namespace `A.B` names, when `A` is no variable.
    fn dotted_type(&self, member: Node<'t>) -> Option<Holder> {
        let mut first = member;
        while first.kind() == "member_expression" {
            first = field(first, "object")?;
        }
        if first.kind() != "identifier" || self.types.type_of(first) != Receiver::Unbound {
            return None;
        }
        self.named_type(first, text(self.src, first))?;
        let written: String = text(self.src, member).split_whitespace().collect();
        (!written.contains('?')).then_some((written, Some(ON_TYPE)))
    }

    fn proof_of_this(&self, this: Node<'t>, name: &str) -> (Option<Holder>, Option<usize>) {
        let src = self.src;
        let Some(body) = this_body(this) else {
            return (None, None);
        };
        let on_class = on_class(this, body);
        let mut own = class_fields(src, body)
            .into_iter()
            .filter(|(f, n)| n == name && is_static(*f) == on_class);
        let target = match (own.next(), own.next()) {
            (Some((f, _)), None) => self.out.row_of(&format!("field\u{0}{}", start(f))),
            _ => None,
        };
        let holder = body
            .parent()
            .filter(|c| CLASS_DECLARATIONS.contains(&c.kind()))
            .and_then(|c| field(c, "name"))
            .map(|n| (text(src, n), Some(if on_class { ON_TYPE } else { "self" })));
        match holder {
            Some(holder) => (Some(holder), target),
            None => (None, target),
        }
    }
}
