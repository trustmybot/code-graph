//! The fields a type or a namespace declares outside a class's body, and every read and write of a
//! field the file writes (docs/CODE_GRAPH.md, "A read or a write of a field links to the field, on
//! the proof a call needs"). An access is written with the type its object is proven to be of; one
//! of no proven object is written too, as the compiler may prove it.
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use tree_sitter::Node;

use super::data_members::DataMembers;
use super::scope::{Member, members_of, this_body};
use super::type_uses::{Binding, Scopes, Space, binding as type_binding};
use super::{
    CHAIN_LINKS, FUNCTION_NODES, TYPE_DECLARATIONS, VALUE_WRAPPERS, Walk, class_fields, end_line,
    extended, field, in_type_query, in_value_position, inner_text, innermost_declaration, is_field,
    is_static, is_target, key_text, line, member_key, named, named_type_of, outermost_statement,
    pattern_names, text, type_place, unwrapped,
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
    /// The row of the type each namespace is, by its node.
    rows: HashMap<usize, usize>,
    /// The name of each.
    names: HashSet<String>,
}

/// A type the file names, as the scopes around the name prove it.
#[derive(Clone, PartialEq, Eq)]
enum Named {
    /// The one of the file at this row.
    Row(usize),
    /// What an import or a load of the file brings under this name.
    Outside(String),
}

/// What the file proves of an access.
enum Proof {
    /// The field, by its row.
    Field(usize),
    /// The type the build looks the name up in, and how.
    Type(String, Option<&'static str>),
    None,
}

/// The members of one name a type of the file holds, by their rows.
#[derive(Default)]
struct Held {
    fields: Vec<usize>,
    methods: Vec<usize>,
    /// The namespaces written in it.
    types: Vec<usize>,
}

/// The fields a class body declares, by name: whether each is static, and where it starts.
type OwnFields = HashMap<String, Vec<(bool, usize)>>;

/// What the lookups of the file's accesses read once, each when it is first asked.
#[derive(Default)]
pub(super) struct FieldTypes<'t> {
    scopes: RefCell<Scopes<'t>>,
    /// The members of each type, by its row and their name.
    members: HashMap<usize, HashMap<String, Held>>,
    /// The fields of each class body.
    bodies: RefCell<HashMap<usize, OwnFields>>,
    /// How each class declares each of its members.
    classes: RefCell<HashMap<usize, HashMap<String, Member>>>,
    bases: RefCell<HashMap<usize, Rc<Vec<Option<Named>>>>>,
    none: Held,
}

impl<'t> FieldTypes<'t> {
    fn new(symbols: &[ExtractedSymbol], scopes: Scopes<'t>) -> Self {
        let mut members: HashMap<usize, HashMap<String, Held>> = HashMap::new();
        for (row, s) in symbols.iter().enumerate() {
            let Some(holder) = s.parent.filter(|p| symbols[*p].kind == labels::TYPE) else {
                continue;
            };
            let within = symbols[holder].qualified_name.as_str();
            let name = s.qualified_name.strip_prefix(within);
            let Some(name) = name.and_then(|n| n.strip_prefix('.')) else {
                continue;
            };
            let held = members.entry(holder).or_default();
            let held = held.entry(name.to_string()).or_default();
            match s.kind.as_str() {
                labels::FIELD => held.fields.push(row),
                labels::METHOD => held.methods.push(row),
                labels::TYPE => held.types.push(row),
                _ => {}
            }
        }
        Self {
            scopes: RefCell::new(scopes),
            members,
            ..Default::default()
        }
    }

    fn held(&self, row: usize, name: &str) -> &Held {
        let of = self.members.get(&row).and_then(|m| m.get(name));
        of.unwrap_or(&self.none)
    }
}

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
        if let Some(body) = merged.and_then(|class| field(class, "body")) {
            let names = self.merged_names.entry(body.id()).or_insert_with(|| {
                let keys = named(body).into_iter().filter_map(member_key);
                let fields = class_fields(src, body).into_iter().map(|(_, n)| n);
                keys.map(|k| key_text(src, k)).chain(fields).collect()
            });
            if names.contains(&name) {
                return;
            }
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
        self.namespace_fields.rows.insert(node.id(), row);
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
                held.names.insert(name.clone());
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
        self.drop_hidden_bases();
        let scopes = Scopes::new(self.types.blocks().clone());
        self.field_types = FieldTypes::new(self.out.symbols(), scopes);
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
        proof: Proof,
    ) {
        let (hint, bound, target) = match proof {
            Proof::Field(row) => (None, Some("value"), Some(row)),
            Proof::Type(hint, bound) => (Some(hint), bound, None),
            Proof::None => (None, Some("value"), None),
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
        let of_type = typed.map(|p| self.sole_type(&[p]));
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
                Some(Some(of)) => self.field_in(of.clone(), &name, false),
                Some(None) => Proof::None,
                None => value.map_or(Proof::None, |v| self.proof(v, &name)),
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
                self.field_edge(scope, true, name, key, Proof::None);
            }
        }
    }

    /// A namespace's variable named alone inside it.
    fn namespace_use(&mut self, scope: usize, name: Node<'t>) {
        let of = text(self.src, name);
        if !self.namespace_fields.names.contains(&of) {
            return;
        }
        let in_pattern = name.kind() == "shorthand_property_identifier_pattern";
        let written = in_pattern || is_written(name);
        if declares(name) || !written && !in_value_position(name, self.typed) {
            return;
        }
        if let Some(row) = self.namespace_variable(name, &of) {
            self.field_edge(scope, written, of, name, Proof::Field(row));
        }
    }

    /// The row of the namespace's variable a name written at `node` is, with nothing nearer of that name.
    fn namespace_variable(&self, node: Node<'t>, name: &str) -> Option<usize> {
        let held = &self.namespace_fields;
        let around: Vec<Node<'t>> = ancestors(node).collect();
        let bound = self.types.bound_in(around.iter().copied(), name);
        let bound = bound.and_then(|b| Some((around.iter().position(|a| *a == b.scope)?, b)));
        for (i, &around) in around.iter().enumerate() {
            if !is_namespace(around) {
                continue;
            }
            if let Some((_, bound)) = bound.as_ref().filter(|(at, _)| *at <= i) {
                if !bound.declarations.is_empty() {
                    return None;
                }
                let by = bound.variables.first().unwrap_or(&bound.scope);
                return held.declared.get(&(by.id(), name.to_string())).copied();
            }
            // A `var` of a loop's head is seen in the whole namespace.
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

    /// What the file proves of an access of `name` on `object`.
    fn proof(&self, object: Node<'t>, name: &str) -> Proof {
        let mut object = object;
        // A cast says another type than the name's own.
        while ["parenthesized_expression", "non_null_expression"].contains(&object.kind())
            && let Some(inner) = object.named_child(0)
        {
            object = inner;
        }
        if object.kind() == "this" {
            return self.proof_of_this(object, name);
        }
        let types = self.types.declarations_of(object);
        if let Some(of) = self.sole_type(&types) {
            return self.field_in(of, name, false);
        }
        let on_type = match object.kind() {
            "identifier" => self.named_by_value(object),
            "member_expression" => self.dotted_type(object),
            _ => None,
        };
        on_type.map_or(Proof::None, |of| self.field_in(of, name, true))
    }

    /// The one type the declarations of a variable or a field are written with.
    fn sole_type(&self, declarations: &[Node<'t>]) -> Option<Named> {
        let mut of = declarations.iter().map(|d| {
            let name = self.types.type_written(*d)?;
            if name.kind() == "type_identifier" {
                self.named_by_type(name)
            } else {
                self.named_by_value(name)
            }
        });
        let first = of.next()??;
        of.all(|other| other.as_ref() == Some(&first))
            .then_some(first)
    }

    /// What a name in a type position names, looked up from where it is written.
    fn named_by_type(&self, name: Node<'t>) -> Option<Named> {
        let written = text(self.src, name);
        let mut scopes = self.field_types.scopes.borrow_mut();
        match type_binding(name, &written, Space::Type, self.src, &mut scopes) {
            Binding::Declared(d) => self.type_rows.get(&d.id()).copied().map(Named::Row),
            Binding::Hidden => None,
            Binding::Free => self.imported_name(written),
        }
    }

    /// The class or the namespace a name read as a value names, looked up from where it is written.
    fn named_by_value(&self, name: Node<'t>) -> Option<Named> {
        let written = text(self.src, name);
        let Some(bound) = self.types.bound(name, &written) else {
            return self.imported_name(written);
        };
        if bound.declarations.is_empty() {
            return self.holds_loaded(name).then_some(Named::Outside(written));
        }
        if bound.by_head || !bound.variables.is_empty() {
            return None;
        }
        let row = |d: &Node<'t>| {
            let namespaces = &self.namespace_fields.rows;
            self.type_rows
                .get(&d.id())
                .or_else(|| namespaces.get(&d.id()))
        };
        let mut rows = bound.declarations.iter().map(row);
        let first = rows.next()??;
        rows.all(|other| other == Some(first))
            .then_some(Named::Row(*first))
    }

    fn imported_name(&self, written: String) -> Option<Named> {
        let imported = self.names.imports.contains_key(&written);
        imported.then_some(Named::Outside(written))
    }

    /// The namespace `A.B` names.
    fn dotted_type(&self, member: Node<'t>) -> Option<Named> {
        let mut members = Vec::new();
        let mut first = member;
        while first.kind() == "member_expression" {
            members.push(text(self.src, field(first, "property")?));
            first = field(first, "object")?;
        }
        let whole = text(self.src, member);
        if first.kind() != "identifier" || whole.contains('?') {
            return None;
        }
        match self.named_by_value(first)? {
            Named::Row(row) => {
                let mut at = row;
                for name in members.iter().rev() {
                    let [inner] = self.field_types.held(at, name).types[..] else {
                        return None;
                    };
                    at = inner;
                }
                Some(Named::Row(at))
            }
            Named::Outside(_) => Some(Named::Outside(whole.split_whitespace().collect())),
        }
    }

    fn proof_of_this(&self, this: Node<'t>, name: &str) -> Proof {
        let Some(body) = this_body(this) else {
            return Proof::None;
        };
        let on_class = on_class(this, body);
        let own = self.own_fields(body, name).into_iter();
        let mut own = own.filter(|(is_static, _)| *is_static == on_class);
        if let (Some((_, at)), None) = (own.next(), own.next())
            && let Some(row) = self.out.row_of(&format!("field\u{0}{at}"))
        {
            return Proof::Field(row);
        }
        let class = body.parent().and_then(|c| self.type_rows.get(&c.id()));
        class.map_or(Proof::None, |row| {
            self.field_in(Named::Row(*row), name, on_class)
        })
    }

    /// The fields a class body declares as `name`: whether each is static, and where it starts.
    fn own_fields(&self, body: Node<'t>, name: &str) -> Vec<(bool, usize)> {
        let mut bodies = self.field_types.bodies.borrow_mut();
        let fields = bodies.entry(body.id()).or_insert_with(|| {
            let mut fields = OwnFields::new();
            for (f, name) in class_fields(self.src, body) {
                let of = fields.entry(name).or_default();
                of.push((is_static(f), start(f)));
            }
            fields
        });
        fields.get(name).cloned().unwrap_or_default()
    }

    /// Whether a class body declares a field `name` that holds no function.
    pub(super) fn has_own_field(&self, body: Node<'t>, name: &str) -> bool {
        !self.own_fields(body, name).is_empty()
    }

    /// `member_of`, with the members of each class read once.
    pub(super) fn class_member(&self, class: Node<'t>, name: &str) -> Option<Member> {
        let mut classes = self.field_types.classes.borrow_mut();
        let members = classes
            .entry(class.id())
            .or_insert_with(|| members_of(self.src, class));
        members.get(name).copied()
    }

    /// The field an access of `name` on an object of a type, or with `on_type` on the type itself,
    /// reaches. The types of the file are followed here, each base from where it is written, so a
    /// name two scopes declare is never mixed; the build follows one the file takes from another.
    fn field_in(&self, of: Named, name: &str, on_type: bool) -> Proof {
        let bound = on_type.then_some(ON_TYPE);
        let row = match of {
            Named::Row(row) => row,
            Named::Outside(hint) => return Proof::Type(hint, bound),
        };
        let mut seen = HashSet::from([row]);
        let mut ahead = vec![row];
        let mut found = None;
        let mut outside: Vec<String> = Vec::new();
        while let Some(at) = ahead.pop() {
            let held = self.field_types.held(at, name);
            if !held.methods.is_empty() {
                return Proof::None;
            }
            let symbols = self.out.symbols();
            let is_it = |f: &&usize| (symbols[**f].on_type == Some(1)) == on_type;
            let own: Vec<usize> = held.fields.iter().filter(is_it).copied().collect();
            match own[..] {
                [] => {}
                [one] if found.is_none_or(|f| f == one) => {
                    found = Some(one);
                    continue;
                }
                _ => return Proof::None,
            }
            for base in self.bases_written(at).iter() {
                match base {
                    Some(Named::Row(base)) => {
                        if seen.insert(*base) {
                            ahead.push(*base);
                        }
                    }
                    Some(Named::Outside(name)) => outside.push(name.clone()),
                    None => return Proof::None,
                }
            }
        }
        outside.sort_unstable();
        outside.dedup();
        match (found, &outside[..]) {
            (Some(field), []) => Proof::Field(field),
            (None, []) => Proof::None,
            (None, [one]) => Proof::Type(one.clone(), bound),
            // Every path has to agree, and only the build sees them all, from the name of a type of
            // the file's top.
            _ if !self.types_below.contains(&row) => {
                Proof::Type(self.out.symbols()[row].qualified_name.clone(), bound)
            }
            _ => Proof::None,
        }
    }

    /// What each declaration of the type at `row` extends, None for what no lookup follows.
    fn bases_written(&self, row: usize) -> Rc<Vec<Option<Named>>> {
        if let Some(known) = self.field_types.bases.borrow().get(&row) {
            return Rc::clone(known);
        }
        let mut bases = Vec::new();
        for declaration in self.types_written.get(&row).into_iter().flatten() {
            for clause in named(*declaration) {
                if clause.kind() == "class_heritage" {
                    let value = std::iter::once(clause)
                        .chain(named(clause))
                        .find_map(extended);
                    bases.extend(value.map(|v| {
                        (v.kind() == "identifier")
                            .then(|| self.named_by_value(v))
                            .flatten()
                    }));
                } else if clause.kind() == "extends_type_clause" {
                    bases.extend(named(clause).into_iter().map(|base| {
                        let name = field(base, "name").filter(|_| base.kind() == "generic_type");
                        Some(name.unwrap_or(base))
                            .filter(|n| n.kind() == "type_identifier")
                            .and_then(|n| self.named_by_type(n))
                    }));
                }
            }
        }
        let bases = Rc::new(bases);
        // What a loaded name is may still be asked again as unknown (`either_way`).
        if self.types.loaded.is_empty() {
            let mut known = self.field_types.bases.borrow_mut();
            known.insert(row, Rc::clone(&bases));
        }
        bases
    }

    /// Takes the name of a base from each type of the file's top that means a global by it, where
    /// only a block or a namespace of the file declares a type of that name: no lookup of another file
    /// may find that one.
    fn drop_hidden_bases(&mut self) {
        let symbols = self.out.symbols();
        let names = |below: bool| -> HashSet<&str> {
            let types = self.types_written.keys();
            types
                .filter(|row| self.types_below.contains(row) == below)
                .map(|row| symbols[*row].qualified_name.as_str())
                .collect()
        };
        let top = names(false);
        let hidden: HashSet<String> = names(true)
            .into_iter()
            .filter(|n| !top.contains(n) && !self.names.imports.contains_key(*n))
            .filter(|n| !self.types.loaded.names(n))
            .map(str::to_string)
            .collect();
        if hidden.is_empty() {
            return;
        }
        let rows = self.types_written.keys().copied();
        for row in rows.filter(|row| !self.types_below.contains(row)) {
            for base in self.out.symbol_mut(row).bases.iter_mut().flatten() {
                if hidden.contains(base) {
                    base.clear();
                }
            }
        }
    }
}
