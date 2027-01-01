//! The uses of a type a TypeScript or TSX file writes: each name in a type position, with the
//! declaration of the file it means or the import that brings it. What binds a name there is looked
//! up scope by scope, as the language does; a name nothing in the file binds makes no edge.
use std::collections::HashMap;
use std::collections::hash_map::Entry;

use tree_sitter::Node;

use super::scope::{
    binding as value_binding, binds_name, exported_in, type_parameter, unwrapped_namespace,
};
use super::{
    CLASS_DECLARATIONS, Walk, declaring_scope, field, innermost_declaration, line, named, scope_id,
    scope_path, text,
};
use crate::contract::{ExtractedEdge, ExtractedSymbol, TYPE_USE, TYPE_USE_OF_VALUE, labels};
use crate::tree16::{Source16, ancestors, descendants_of_type};

/// The declarations, besides a class, whose name can stand in a type position.
const OTHER_TYPES: &[&str] = &[
    "interface_declaration",
    "type_alias_declaration",
    "enum_declaration",
];
/// The nodes whose field `name` is a name they bind, or the end of a longer name, and no use.
const NAMES_ITSELF: &[&str] = &[
    "class_declaration",
    "abstract_class_declaration",
    "class",
    "interface_declaration",
    "type_alias_declaration",
    "type_parameter",
    "mapped_type_clause",
    "nested_type_identifier",
];

/// A use the walk met, and the symbol that owns it.
pub(super) struct TypeUse<'t> {
    pub owner: usize,
    pub at: Node<'t>,
    /// Whether a heritage clause of the owner names it (`in_heritage`).
    pub heritage: bool,
}

/// What a name in a type position is looked up as.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Space {
    Type,
    /// The name before the dot of `ns.Row` and `Color.Red`: a namespace or an enum.
    Qualifier,
}

/// What the scopes around a use bind its name to.
pub(super) enum Binding<'t> {
    Declared(Node<'t>),
    /// A type parameter, or a declaration that is no node of the graph.
    Hidden,
    /// Nothing but, it may be, an import.
    Free,
}

/// Whether a node of a type is a use of a type or, in a `typeof`, of a value.
pub(super) fn is_type_use(node: Node<'_>) -> bool {
    match node.kind() {
        "type_identifier" => node.parent().is_none_or(|p| {
            !(NAMES_ITSELF.contains(&p.kind()) && field(p, "name") == Some(node)
                || p.kind() == "infer_type" && p.named_child(0) == Some(node))
        }),
        "nested_type_identifier" | "type_query" => true,
        _ => false,
    }
}

/// Whether `node` is what a class `implements` or an interface `extends`, itself and not a type
/// argument of it: `Store` in `implements Store<Row>`, never `Row`.
pub(super) fn in_heritage(node: Node<'_>) -> bool {
    let named = node
        .parent()
        .filter(|p| p.kind() == "generic_type" && field(*p, "name") == Some(node))
        .unwrap_or(node);
    named
        .parent()
        .is_some_and(|p| matches!(p.kind(), "implements_clause" | "extends_type_clause"))
}

/// The names of a dotted name or a chain of member reads, first to last; empty when it starts with
/// no name, as `this.row` and `import("./row")` do. An element access ends it.
fn dotted<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let (object, last) = match node.kind() {
        "identifier" | "type_identifier" => return vec![node],
        "nested_type_identifier" => (field(node, "module"), field(node, "name")),
        // In a `typeof`, the grammar gives the outer read of `a.b.c` the property of the inner one.
        "nested_identifier" | "member_expression" => {
            (node.named_child(0), named(node).last().copied())
        }
        "subscript_expression" => (field(node, "object"), None),
        "instantiation_expression" => (node.named_child(0), None),
        "type_query" => (node.named_child(0), None),
        _ => return Vec::new(),
    };
    let mut names = object.map(dotted).unwrap_or_default();
    if !names.is_empty() {
        names.extend(last);
    }
    names
}

/// The declarations written in a scope that holds statements.
pub(super) fn declarations_in(scope: Node<'_>) -> Vec<Node<'_>> {
    let statements = match scope.kind() {
        "program" | "statement_block" => named(scope),
        "switch_body" => named(scope).into_iter().flat_map(named).collect(),
        _ => return Vec::new(),
    };
    statements
        .into_iter()
        .map(innermost_declaration)
        // A namespace with no `export` before it is read as an expression.
        .map(|s| match s.kind() {
            "expression_statement" => s.named_child(0).unwrap_or(s),
            _ => s,
        })
        .collect()
}

/// Whether the type `within` names a type variable `name` by `infer`, one of a nested conditional
/// type's own left out.
fn infers(within: Node<'_>, name: &str, src: &Source16) -> bool {
    if within.kind() == "infer_type" && within.named_child(0).is_some_and(|n| text(src, n) == name)
    {
        return true;
    }
    named(within).into_iter().any(|c| {
        !(within.kind() == "conditional_type" && field(within, "right") == Some(c))
            && infers(c, name, src)
    })
}

/// Whether a declaration of a type is one of a value too: an enum or a class.
fn names_value(declaration: Node<'_>) -> bool {
    declaration.kind() == "enum_declaration" || CLASS_DECLARATIONS.contains(&declaration.kind())
}

/// The name a declaration gives a type or a namespace.
fn declared_name<'t>(declaration: Node<'t>) -> Option<Node<'t>> {
    match declaration.kind() {
        "import_alias" => declaration.named_child(0),
        "internal_module" | "module" => field(declaration, "name"),
        kind if CLASS_DECLARATIONS.contains(&kind) || OTHER_TYPES.contains(&kind) => {
            field(declaration, "name")
        }
        _ => None,
    }
}

/// Each scope read so far, with its declarations of a type or a namespace by name.
#[derive(Default)]
pub(super) struct Scopes<'t> {
    read: HashMap<usize, HashMap<String, Vec<Node<'t>>>>,
    /// The other blocks of each namespace (`ReceiverTypes::blocks`).
    blocks: HashMap<usize, Vec<Node<'t>>>,
}

impl<'t> Scopes<'t> {
    pub(super) fn new(blocks: HashMap<usize, Vec<Node<'t>>>) -> Self {
        Self {
            blocks,
            ..Default::default()
        }
    }
}

/// What binds `name`, written at `node`, in the scopes around it.
pub(super) fn binding<'t>(
    node: Node<'t>,
    name: &str,
    space: Space,
    src: &Source16,
    scopes: &mut Scopes<'t>,
) -> Binding<'t> {
    let is_named = |n: Node<'_>| field(n, "name").is_some_and(|written| text(src, written) == name);
    let mut from = node;
    for at in ancestors(node) {
        if space == Space::Type {
            let hidden = type_parameter(at, name, src)
                || match at.kind() {
                    "class" => is_named(at),
                    // A mapped type's key is seen in the whole member it makes.
                    "index_signature" => named(at)
                        .into_iter()
                        .any(|c| c.kind() == "mapped_type_clause" && is_named(c)),
                    "conditional_type" => {
                        field(at, "consequence") == Some(from)
                            && field(at, "right").is_some_and(|r| infers(r, name, src))
                    }
                    _ => false,
                };
            if hidden {
                return Binding::Hidden;
            }
        }
        let others = scopes.blocks.get(&at.id());
        let declared = scopes.read.entry(at.id()).or_insert_with(|| {
            let mut by_name: HashMap<String, Vec<Node<'t>>> = HashMap::new();
            let others = others.into_iter().flatten();
            let shared = others
                .flat_map(|block| exported_in(*block))
                .map(|s| unwrapped_namespace(innermost_declaration(s)));
            for d in declarations_in(at).into_iter().chain(shared) {
                if let Some(n) = declared_name(d) {
                    by_name.entry(text(src, n)).or_default().push(d);
                }
            }
            by_name
        });
        let mut found = None;
        for &d in declared.get(name).into_iter().flatten() {
            match d.kind() {
                // What `import R = ns.Row` names is not followed.
                "import_alias" => return Binding::Hidden,
                // A namespace merges with an enum or a class of its name: its members are its own.
                "internal_module" | "module" => {
                    if space == Space::Qualifier {
                        return Binding::Hidden;
                    }
                }
                "enum_declaration" => found = found.or(Some(d)),
                // A class merges with an interface of its name, and is the one that is a value.
                _ if space == Space::Type => {
                    found = found.filter(|f| names_value(*f)).or(Some(d));
                }
                _ => {}
            }
        }
        if let Some(d) = found {
            return Binding::Declared(d);
        }
        from = at;
    }
    Binding::Free
}

/// Whether a parameter or a declaration below the file hides the file's value `name` from the
/// `typeof` at `node`. The parameters of a function type are no function's.
fn parameter_hides(node: Node<'_>, name: &str, src: &Source16) -> bool {
    for at in ancestors(node) {
        if binds_name(field(at, "parameters"), name, src) {
            return true;
        }
    }
    false
}

/// Each name a file binds by `import * as ns`, with the module's specifier.
fn namespace_imports(src: &Source16, root: Node<'_>) -> HashMap<String, String> {
    descendants_of_type(root, &["namespace_import"])
        .into_iter()
        .filter_map(|n| Some((text(src, n.named_child(0)?), super::import_source(src, n)?)))
        .collect()
}

/// What a use names, as the edge to it says.
enum Named {
    /// A symbol of the file.
    Row(usize),
    /// What a module gives under a path of names, the first exported by the module itself.
    Exported { module: String, path: Vec<String> },
}

/// What the uses of a file are looked up in once the walk has made every symbol.
struct Lookup<'t> {
    namespaces: HashMap<String, String>,
    /// The rows of the file's functions and variables, by name.
    values: HashMap<String, Vec<usize>>,
    scopes: Scopes<'t>,
}

impl<'t> Walk<'t, '_> {
    /// Keeps `row` as the symbol the type declaration `node` is.
    pub(super) fn keep_type_row(&mut self, node: Node<'t>, row: usize) {
        self.type_rows.insert(node.id(), row);
        self.types_written.entry(row).or_default().push(node);
        if !scope_path(self.src, node).is_empty() {
            self.types_below.insert(row);
        }
    }

    /// Writes an edge from the owner of each use of a type to what it names, one for each target.
    pub(super) fn write_type_uses(&mut self, root: Node<'t>) {
        let uses = std::mem::take(&mut self.type_uses);
        if uses.is_empty() {
            return;
        }
        let of_file = |s: &ExtractedSymbol| {
            s.parent == Some(self.module)
                && s.reach.is_none()
                && s.unnamed != Some(1)
                && [labels::FUNCTION, labels::GLOBAL_VARIABLE].contains(&s.kind.as_str())
        };
        let mut values: HashMap<String, Vec<usize>> = HashMap::new();
        for (row, s) in self.out.symbols().iter().enumerate() {
            if of_file(s) {
                values
                    .entry(s.qualified_name.clone())
                    .or_default()
                    .push(row);
            }
        }
        let mut lookup = Lookup {
            namespaces: namespace_imports(self.src, root),
            values,
            scopes: Scopes::new(self.types.blocks().clone()),
        };
        // The place in `edges` of each use kept.
        let mut seen: HashMap<(usize, Option<usize>, String), usize> = HashMap::new();
        let mut edges: Vec<ExtractedEdge> = Vec::new();
        for TypeUse {
            owner,
            at,
            heritage,
        } in uses
        {
            let names = dotted(at);
            let of_value = at.kind() == "type_query";
            let Some((name, target)) = self.named_by(&names, of_value, &mut lookup) else {
                continue;
            };
            let bound = of_value.then(|| TYPE_USE_OF_VALUE.to_string());
            let mut edge = ExtractedEdge {
                src: owner,
                kind: TYPE_USE.to_string(),
                dst_name: text(self.src, name),
                line: line(name),
                bound,
                heritage: heritage.then_some(1),
                ..Default::default()
            };
            match target {
                Named::Row(row) => edge.target = Some(row),
                Named::Exported { module, path } => {
                    edge.hint = Some(module);
                    edge.key = Some(path);
                }
            }
            let place = format!("{:?}\u{0}{:?}\u{0}{of_value}", edge.hint, edge.key);
            match seen.entry((owner, edge.target, place)) {
                // One edge stands for every use, so it says when any of them is heritage.
                Entry::Occupied(kept) => {
                    let kept = &mut edges[*kept.get()];
                    kept.heritage = kept.heritage.or(edge.heritage);
                }
                Entry::Vacant(free) => {
                    free.insert(edges.len());
                    edges.push(edge);
                }
            }
        }
        for edge in edges {
            self.out.push_edge(edge);
        }
    }

    /// What the names of a use mean, with the one of them that names it.
    fn named_by(
        &self,
        names: &[Node<'t>],
        of_value: bool,
        lookup: &mut Lookup<'t>,
    ) -> Option<(Node<'t>, Named)> {
        let (&first, members) = names.split_first()?;
        let last = members.last().copied().unwrap_or(first);
        let name = text(self.src, first);
        if of_value {
            if parameter_hides(first, &name, self.src) {
                return None;
            }
            let bound = value_binding(first, &name, self.src).map(|(_, by)| by);
            if let Some(scope) = self.types.hiding_scope(first, &name) {
                // Of what a function declares, a class and an enum are values with a symbol.
                let found = binding(first, &name, Space::Type, self.src, &mut lookup.scopes);
                let Binding::Declared(d) = found else {
                    return None;
                };
                let nearer = bound.is_some_and(|by| by != d && ancestors(by).any(|a| a == scope));
                if nearer || declaring_scope(d) != scope_id(scope) || !names_value(d) {
                    return None;
                }
                return Some((first, Named::Row(*self.type_rows.get(&d.id())?)));
            }
            if bound.is_some() {
                return None;
            }
            // A function inside a namespace of the file is a symbol of the file, but no name of it.
            let of_file = !self.imported.contains_key(&name)
                && (self.bindings.names.contains(&name) || self.bindings.variables.contains(&name));
            if let Some(rows) = lookup.values.get(&name).filter(|_| of_file) {
                // A name the file declares twice names neither on proof.
                return (rows.len() == 1).then(|| (first, Named::Row(rows[0])));
            }
        }
        let space = if members.is_empty() || of_value {
            Space::Type
        } else {
            Space::Qualifier
        };
        match binding(first, &name, space, self.src, &mut lookup.scopes) {
            Binding::Hidden => return None,
            Binding::Declared(d) => {
                let means = if of_value {
                    names_value(d)
                } else {
                    // `Color.Red` is a use of the enum `Color`.
                    members.len() < 2
                };
                let row = self.type_rows.get(&d.id()).filter(|_| means)?;
                return Some((first, Named::Row(*row)));
            }
            Binding::Free => {}
        }
        let rest = members.iter().map(|m| text(self.src, *m));
        if let Some(module) = lookup.namespaces.get(&name) {
            let path: Vec<String> = rest.collect();
            let at = if of_value {
                members.first().copied()?
            } else {
                last
            };
            let module = module.clone();
            return (!path.is_empty()).then_some((at, Named::Exported { module, path }));
        }
        let (exported, module) = self.imported.get(&name)?.clone();
        let path = std::iter::once(exported).chain(rest).collect();
        let at = if of_value { first } else { last };
        Some((at, Named::Exported { module, path }))
    }
}
