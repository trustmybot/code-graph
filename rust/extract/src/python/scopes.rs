//! How Python's scopes bind names, read from the tree alone: the names an assignment, a parameter,
//! a body or a `global` statement binds, and the `PyBinding` a scope gives a name.
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use crate::tree16::{Source16, ancestors, descendants_of_type, field_children, named};

/// Python's own scopes, each with names of its own: a function, a lambda and a comprehension
/// (`PY_SCOPES`). A class body is none for the functions inside it.
pub const PY_SCOPES: [&str; 6] = [
    "function_definition",
    "lambda",
    "list_comprehension",
    "set_comprehension",
    "dictionary_comprehension",
    "generator_expression",
];

/// Whether a node kind is one of PY_SCOPES.
pub fn is_scope(kind: &str) -> bool {
    PY_SCOPES.contains(&kind)
}

/// The parts of a definition or a lambda evaluated in the scope around it, where a `:=` binds: its
/// parameters, for their defaults, and a class's arguments.
fn outer_parts(definition: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    ["parameters", "superclasses"]
        .into_iter()
        .filter_map(move |field| definition.child_by_field_name(field))
}

/// The names a statement or an expression binds to a value in the scope it is written in, itself and
/// not what is inside it: an assignment, a loop, an `as`, a `:=` (one in a comprehension binds in
/// the scope around the comprehension), a `case`'s captures and a `type` statement.
fn value_names(node: Node<'_>, src: &Source16) -> Vec<String> {
    let mut names = Vec::new();
    match node.kind() {
        "assignment" | "augmented_assignment" | "for_statement" => {
            target_names(node.child_by_field_name("left"), src, &mut names);
        }
        "named_expression" => target_names(node.child_by_field_name("name"), src, &mut names),
        "as_pattern_target" => target_names(Some(node), src, &mut names),
        "case_clause" => {
            for pattern in named(node)
                .into_iter()
                .filter(|c| c.kind() == "case_pattern")
            {
                captures(pattern, src, &mut names);
            }
        }
        "type_alias_statement" => {
            let left = node.child_by_field_name("left");
            let name =
                left.and_then(|l| descendants_of_type(l, &["identifier"]).into_iter().next());
            names.extend(name.map(|n| src.text(n)));
        }
        _ => {}
    }
    names
}

/// The names a `case` pattern captures. A dotted name, the class of a class pattern and the keyword
/// of a keyword pattern are none, and neither is `_`.
fn captures(pattern: Node<'_>, src: &Source16, into: &mut Vec<String>) {
    let parts = named(pattern);
    match pattern.kind() {
        "dotted_name" if parts.len() > 1 => {}
        "class_pattern" | "keyword_pattern" => {
            for part in parts.into_iter().filter(|c| c.kind() != "comment").skip(1) {
                captures(part, src, into);
            }
        }
        "identifier" => into.extend(Some(src.text(pattern)).filter(|n| n != "_")),
        _ => {
            for part in parts {
                captures(part, src, into);
            }
        }
    }
}

/// Whether a function or a class has a type parameter `name` (`def f[T]()`, `class A[T]`).
pub fn has_type_parameter(definition: Node<'_>, name: &str, src: &Source16) -> bool {
    definition
        .child_by_field_name("type_parameters")
        .is_some_and(|params| {
            named(params).into_iter().any(|p| {
                // `T`, `T: Bound`, `*Ts` and `**P` each write the name first.
                descendants_of_type(p, &["identifier"])
                    .first()
                    .is_some_and(|n| src.text(*n) == name)
            })
        })
}

/// How a scope binds a name (`PyBinding`): an import of `name` from `module`, a module itself, a
/// function or a class defined there, an `@overload` stub, a `global` declaration, or any other
/// value. A function's, a class's and a stub's line is where its first decorator is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Binding {
    Import { name: String, module: String },
    Module { module: String },
    Function { line: u32 },
    Class { line: u32 },
    Stub { line: u32 },
    Global,
    Value,
}

/// The text of a node's child under `field`, when it has one.
pub fn field_text(node: Node<'_>, field: &str, src: &Source16) -> Option<String> {
    node.child_by_field_name(field).map(|c| src.text(c))
}

/// `targetNames`: the names a target binds, a plain name or each name of a tuple or list of
/// targets; an attribute or a subscript binds none.
pub fn target_names(node: Option<Node<'_>>, src: &Source16, into: &mut Vec<String>) {
    let Some(node) = node else { return };
    match node.kind() {
        "attribute" | "subscript" => {}
        "identifier" => into.push(src.text(node)),
        _ => {
            for c in named(node) {
                target_names(Some(c), src, into);
            }
        }
    }
}

/// `withTargets`: the targets a `with` statement binds, each `… as target` of its clause.
pub fn with_targets(stmt: Node<'_>) -> Vec<Node<'_>> {
    let Some(clause) = named(stmt).into_iter().find(|c| c.kind() == "with_clause") else {
        return Vec::new();
    };
    named(clause)
        .into_iter()
        .filter(|c| c.kind() == "with_item")
        .filter_map(|i| i.child_by_field_name("value"))
        .filter(|v| v.kind() == "as_pattern")
        .filter_map(|v| v.child_by_field_name("alias"))
        .collect()
}

/// `paramName`: a parameter's name, plain, defaulted, typed, or `*args` and `**kwargs`.
pub fn param_name(p: Node<'_>, src: &Source16) -> Option<String> {
    match p.kind() {
        "identifier" => Some(src.text(p)),
        "default_parameter" | "typed_default_parameter" => field_text(p, "name", src),
        "typed_parameter" | "list_splat_pattern" | "dictionary_splat_pattern" => {
            named(p).first().and_then(|inner| param_name(*inner, src))
        }
        _ => None,
    }
}

/// An import's original name and its alias, as `aliased_import` or a plain name writes it.
pub fn import_names(n: Node<'_>, src: &Source16) -> (Option<String>, Option<String>) {
    if n.kind() == "aliased_import" {
        (field_text(n, "name", src), field_text(n, "alias", src))
    } else {
        (Some(src.text(n)), None)
    }
}

/// What a scope's walk found: each name with its bindings in order, the names declared `nonlocal`,
/// those declared `global` and those a `del` names.
#[derive(Default)]
pub struct Found {
    pub names: Vec<(String, Vec<Binding>)>,
    index: HashMap<String, usize>,
    pub not_own: HashSet<String>,
    pub globals: Vec<String>,
    pub deleted: Vec<String>,
}

impl Found {
    pub fn add(&mut self, name: String, binding: Binding) {
        match self.index.get(&name) {
            Some(&i) => self.names[i].1.push(binding),
            None => {
                self.index.insert(name.clone(), self.names.len());
                self.names.push((name, vec![binding]));
            }
        }
    }

    /// The bindings of the scope (the end of `pyScopeBindings`): a name bound more than once is a
    /// value unless each time by the same import; `@overload` stubs with no other binding are one
    /// function, the first stub's.
    pub fn bindings(self) -> HashMap<String, Binding> {
        let mut out: HashMap<String, Binding> = HashMap::new();
        let globals: HashSet<String> = self.globals.into_iter().collect();
        for name in &globals {
            out.insert(name.clone(), Binding::Global);
        }
        for (name, all) in self.names {
            if self.not_own.contains(&name) || globals.contains(&name) {
                continue;
            }
            let is_stub = |b: &Binding| matches!(b, Binding::Stub { .. });
            let list: Vec<Binding> = match all.first() {
                Some(Binding::Stub { line }) if all.iter().all(is_stub) => {
                    vec![Binding::Function { line: *line }]
                }
                _ => all.into_iter().filter(|b| !is_stub(b)).collect(),
            };
            let Some(first) = list.first().cloned() else {
                continue;
            };
            let same_import = |b: &Binding| match (b, &first) {
                (
                    Binding::Import { name, module },
                    Binding::Import {
                        name: n2,
                        module: m2,
                    },
                ) => name == n2 && module == m2,
                (Binding::Module { module }, Binding::Module { module: m2 }) => module == m2,
                _ => false,
            };
            let same = list.len() == 1 || list.iter().all(same_import);
            out.insert(name, if same { first } else { Binding::Value });
        }
        // A `del` makes a name the scope's own, and says nothing of what another binding there gave it.
        for name in self.deleted {
            if !self.not_own.contains(&name) {
                out.entry(name).or_insert(Binding::Value);
            }
        }
        out
    }

    /// The names the scope binds once, each with that binding: `@overload` stubs are no
    /// binding beside the definition they describe, and one function when nothing follows them.
    /// `import pkg.a` and `import pkg.b` both bind `pkg` to the one module, which counts as once.
    fn once(self) -> HashMap<String, Binding> {
        let is_stub = |b: &Binding| matches!(b, Binding::Stub { .. });
        self.names
            .into_iter()
            .filter_map(|(name, all)| {
                if let Some(Binding::Stub { line }) = all.first()
                    && all.iter().all(is_stub)
                {
                    return Some((name, Binding::Function { line: *line }));
                }
                let mut own = all.into_iter().filter(|b| !is_stub(b));
                let first = own.next()?;
                own.all(|b| b == first && matches!(b, Binding::Module { .. }))
                    .then_some((name, first))
            })
            .collect()
    }
}

/// The line of a definition: where its first decorator is.
fn definition_line(c: Node<'_>) -> u32 {
    let anchor = match c.parent() {
        Some(p) if p.kind() == "decorated_definition" => p,
        _ => c,
    };
    crate::tree16::start_line(anchor)
}

/// The names a module's own body binds once, under `if` and `try` too, each with how it is bound.
pub fn module_bindings_once(
    root: Node<'_>,
    src: &Source16,
    is_stub: &dyn Fn(Node<'_>) -> bool,
) -> HashMap<String, Binding> {
    let mut found = Found::default();
    walk_scope(root, src, is_stub, &mut found);
    found.once()
}

/// The names a scope binds once and nothing gives another value: no `del` of the scope's own and no
/// `nonlocal` of a function inside it names them.
pub fn names_bound_once(scope: Node<'_>, src: &Source16) -> HashSet<String> {
    let found = scope_found(scope, src, &|_| false);
    let rebound: HashSet<String> = descendants_of_type(scope, &["nonlocal_statement"])
        .into_iter()
        .flat_map(named)
        .map(|n| src.text(n))
        .collect();
    let given_again = |name: &String| found.deleted.contains(name) || rebound.contains(name);
    found
        .names
        .iter()
        .filter(|(name, all)| all.len() == 1 && !given_again(name))
        .map(|(name, _)| name.clone())
        .collect()
}

/// `pyScopeBindings`: every name a scope binds, and how: its parameters, and in its body each
/// assignment, loop, `with … as`, `except … as`, `:=`, `case` capture, `type` statement, `del`,
/// import, and function or class defined there. Scopes inside it are not entered, except a
/// comprehension for its `:=`. `is_stub` says which definitions are `@overload` stubs.
pub fn scope_bindings(
    scope: Node<'_>,
    src: &Source16,
    is_stub: &dyn Fn(Node<'_>) -> bool,
) -> HashMap<String, Binding> {
    scope_found(scope, src, is_stub).bindings()
}

/// The names a scope binds by several definitions and nothing else, as one in each branch of an
/// `if`: each with the lines of the functions and classes it may mean.
pub fn defined_more_than_once(
    scope: Node<'_>,
    src: &Source16,
    is_stub: &dyn Fn(Node<'_>) -> bool,
) -> HashMap<String, Vec<u32>> {
    let found = scope_found(scope, src, is_stub);
    let line_of = |b: &Binding| match b {
        Binding::Function { line } | Binding::Class { line } => Some(*line),
        _ => None,
    };
    found
        .names
        .iter()
        .filter(|(name, all)| {
            all.len() > 1 && !found.deleted.contains(name) && !found.globals.contains(name)
        })
        .filter_map(|(name, all)| {
            let lines: Option<Vec<u32>> = all.iter().map(line_of).collect();
            lines.map(|lines| (name.clone(), lines))
        })
        .collect()
}

fn scope_found(scope: Node<'_>, src: &Source16, is_stub: &dyn Fn(Node<'_>) -> bool) -> Found {
    let mut found = Found::default();
    if let Some(params) = scope.child_by_field_name("parameters") {
        for p in named(params) {
            if let Some(n) = param_name(p, src).filter(|n| !n.is_empty()) {
                found.add(n, Binding::Value);
            }
        }
    }
    match scope.kind() {
        "function_definition" | "class_definition" => {
            if let Some(body) = scope.child_by_field_name("body") {
                walk_scope(body, src, is_stub, &mut found);
            }
        }
        "module" => walk_scope(scope, src, is_stub, &mut found),
        "lambda" => {
            if let Some(body) = scope.child_by_field_name("body") {
                walk_node(body, src, is_stub, &mut found);
            }
        }
        _ => {
            for clause in named(scope)
                .into_iter()
                .filter(|c| c.kind() == "for_in_clause")
            {
                let mut names = Vec::new();
                target_names(clause.child_by_field_name("left"), src, &mut names);
                for n in names {
                    found.add(n, Binding::Value);
                }
            }
        }
    }
    found
}

/// Finds what the statements and expressions under `node` bind in the scope they are written in.
pub fn walk_scope(
    node: Node<'_>,
    src: &Source16,
    is_stub: &dyn Fn(Node<'_>) -> bool,
    found: &mut Found,
) {
    for c in named(node) {
        walk_node(c, src, is_stub, found);
    }
}

/// `walk_scope` of one node, itself included.
pub fn walk_node(
    c: Node<'_>,
    src: &Source16,
    is_stub: &dyn Fn(Node<'_>) -> bool,
    found: &mut Found,
) {
    match c.kind() {
        "function_definition" | "class_definition" => {
            if let Some(n) = field_text(c, "name", src).filter(|n| !n.is_empty()) {
                let line = definition_line(c);
                let binding = if c.kind() != "function_definition" {
                    Binding::Class { line }
                } else if is_stub(c) {
                    Binding::Stub { line }
                } else {
                    Binding::Function { line }
                };
                found.add(n, binding);
            }
            for part in outer_parts(c) {
                walk_scope(part, src, is_stub, found);
            }
            return;
        }
        "lambda" => {
            for part in outer_parts(c) {
                walk_scope(part, src, is_stub, found);
            }
            return;
        }
        "delete_statement" => {
            target_names(Some(c), src, &mut found.deleted);
        }
        "global_statement" | "nonlocal_statement" => {
            for n in named(c).into_iter().filter(|n| n.kind() == "identifier") {
                let name = src.text(n);
                if c.kind() == "global_statement" {
                    if !found.globals.contains(&name) {
                        found.globals.push(name);
                    }
                } else {
                    found.not_own.insert(name);
                }
            }
            return;
        }
        "import_statement" => {
            for n in field_children(c, "name") {
                let (dotted, alias) = import_names(n, src);
                let name = match &alias {
                    Some(alias) => Some(alias.clone()),
                    None => dotted
                        .as_deref()
                        .map(|d| d.split('.').next().unwrap_or("").to_string()),
                };
                if let (Some(name), Some(dotted)) = (name, dotted)
                    && !name.is_empty()
                    && !dotted.is_empty()
                {
                    let module = if alias.as_deref().is_some_and(|a| !a.is_empty()) {
                        dotted
                    } else {
                        name.clone()
                    };
                    found.add(name, Binding::Module { module });
                }
            }
            return;
        }
        "import_from_statement" => {
            let module = field_text(c, "module_name", src);
            for n in field_children(c, "name") {
                let (original, alias) = import_names(n, src);
                if let (Some(original), Some(module)) = (original, &module)
                    && !original.is_empty()
                    && !module.is_empty()
                {
                    let name = alias.unwrap_or_else(|| original.clone());
                    found.add(
                        name,
                        Binding::Import {
                            name: original,
                            module: module.clone(),
                        },
                    );
                }
            }
            return;
        }
        _ => {
            for n in value_names(c, src) {
                found.add(n, Binding::Value);
            }
        }
    }
    walk_scope(c, src, is_stub, found);
}

/// The names a module's or a class's own body binds (`BodyNames`): `imports` holds each name
/// bound only once, and by an import, with its module as the file writes it; `star` is set by
/// `from m import *`.
#[derive(Default)]
pub struct BodyNames {
    pub bound: HashSet<String>,
    pub imports: HashMap<String, String>,
    pub star: bool,
}

/// `bodyNames`: each assignment, loop, `with … as`, `except … as`, `:=`, `case` capture, `type`
/// statement, import, and function or class defined in a body, under `if`, `try`, `for`, `while` and
/// `with` too, not inside the functions, lambdas and classes there.
pub fn body_names(body: Node<'_>, src: &Source16) -> BodyNames {
    let mut names = BodyNames::default();
    let mut once: HashMap<String, Option<String>> = HashMap::new();
    let mut bind = |names: &mut BodyNames, name: String, module: Option<String>| {
        names.bound.insert(name.clone());
        let value = if once.contains_key(&name) {
            None
        } else {
            module
        };
        once.insert(name, value);
    };
    walk_body(body, src, &mut names, &mut bind);
    names.imports = once
        .into_iter()
        .filter_map(|(name, module)| module.map(|m| (name, m)))
        .collect();
    names
}

fn walk_body(
    node: Node<'_>,
    src: &Source16,
    names: &mut BodyNames,
    bind: &mut dyn FnMut(&mut BodyNames, String, Option<String>),
) {
    for c in named(node) {
        match c.kind() {
            "function_definition" | "class_definition" => {
                if let Some(n) = field_text(c, "name", src) {
                    bind(names, n, None);
                }
                for part in outer_parts(c) {
                    walk_body(part, src, names, bind);
                }
                continue;
            }
            "lambda" => {
                for part in outer_parts(c) {
                    walk_body(part, src, names, bind);
                }
                continue;
            }
            "import_statement" => {
                for n in field_children(c, "name") {
                    let (module, alias) = import_names(n, src);
                    let first = module.as_deref().map(|m| m.split('.').next().unwrap_or(""));
                    match (alias, &module) {
                        (Some(alias), Some(module)) if !alias.is_empty() && !module.is_empty() => {
                            bind(names, alias, Some(module.clone()));
                        }
                        _ => {
                            if let Some(first) = first.filter(|f| !f.is_empty()) {
                                bind(names, first.to_string(), Some(first.to_string()));
                            }
                        }
                    }
                }
                continue;
            }
            "import_from_statement" => {
                let module = field_text(c, "module_name", src);
                if named(c).iter().any(|n| n.kind() == "wildcard_import") {
                    names.star = true;
                }
                for n in field_children(c, "name") {
                    let name = if n.kind() == "aliased_import" {
                        field_text(n, "alias", src)
                    } else {
                        Some(src.text(n))
                    };
                    if let Some(name) = name.filter(|n| !n.is_empty()) {
                        bind(names, name, module.clone());
                    }
                }
                continue;
            }
            _ => {
                for n in value_names(c, src) {
                    bind(names, n, None);
                }
            }
        }
        walk_body(c, src, names, bind);
    }
}

/// `globalNames`: the names `global` statements anywhere in a module make the module's own.
pub fn global_names(root: Node<'_>, src: &Source16) -> HashSet<String> {
    descendants_of_type(root, &["global_statement"])
        .into_iter()
        .flat_map(named)
        .filter(|n| n.kind() == "identifier")
        .map(|n| src.text(n))
        .collect()
}

/// The module's names a function or a class binds or deletes through its own `global` statement.
pub fn rebound_globals(root: Node<'_>, src: &Source16) -> HashSet<String> {
    let mut scopes = HashMap::new();
    for statement in descendants_of_type(root, &["global_statement"]) {
        for scope in ancestors(statement) {
            if matches!(scope.kind(), "function_definition" | "class_definition") {
                scopes.insert(scope.id(), scope);
                break;
            }
        }
    }
    scopes
        .into_values()
        .flat_map(|scope| {
            let found = scope_found(scope, src, &|_| false);
            let Found {
                globals,
                index,
                deleted,
                ..
            } = found;
            globals
                .into_iter()
                .filter(move |name| index.contains_key(name) || deleted.contains(name))
        })
        .collect()
}
