//! How Python's scopes bind names, read from the tree alone, as src/languages/python/index.ts reads
//! them: `targetNames`, `withTargets`, `paramName`, `bodyNames` and `globalNames`, and the
//! `PyBinding` a scope gives a name.
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use crate::tree16::{Source16, descendants_of_type, field_children, named};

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

/// The scopes a walk of a scope's own names does not enter: the comprehensions and lambdas.
fn is_inner_expression_scope(kind: &str) -> bool {
    matches!(
        kind,
        "lambda"
            | "list_comprehension"
            | "set_comprehension"
            | "dictionary_comprehension"
            | "generator_expression"
    )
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

/// What a scope's walk found: each name with its bindings in order, the names declared `nonlocal`
/// and those declared `global`.
#[derive(Default)]
pub struct Found {
    pub names: Vec<(String, Vec<Binding>)>,
    index: HashMap<String, usize>,
    pub not_own: HashSet<String>,
    pub globals: Vec<String>,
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
        out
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

/// `pyScopeBindings`: every name a scope binds, and how: its parameters, and in its body each
/// assignment, loop, `with … as`, `except … as`, `:=`, import, and function or class defined there.
/// Scopes inside it are not entered. `is_stub` says which definitions are `@overload` stubs.
pub fn scope_bindings(
    scope: Node<'_>,
    src: &Source16,
    is_stub: &dyn Fn(Node<'_>) -> bool,
) -> HashMap<String, Binding> {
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
        "lambda" => {}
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
    found.bindings()
}

fn walk_scope(
    node: Node<'_>,
    src: &Source16,
    is_stub: &dyn Fn(Node<'_>) -> bool,
    found: &mut Found,
) {
    for c in named(node) {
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
                continue;
            }
            kind if is_inner_expression_scope(kind) => continue,
            "assignment"
            | "augmented_assignment"
            | "for_statement"
            | "as_pattern_target"
            | "named_expression" => {
                let target = match c.kind() {
                    "named_expression" => c.child_by_field_name("name"),
                    "as_pattern_target" => Some(c),
                    _ => c.child_by_field_name("left"),
                };
                let mut names = Vec::new();
                target_names(target, src, &mut names);
                for n in names {
                    found.add(n, Binding::Value);
                }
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
                continue;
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
                continue;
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
                continue;
            }
            _ => {}
        }
        walk_scope(c, src, is_stub, found);
    }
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

/// `bodyNames`: each assignment, loop, `with … as`, `except … as`, `:=`, import, and function or
/// class defined in a body, under `if`, `try`, `for`, `while` and `with` too, not inside the
/// functions, lambdas, classes and comprehensions there.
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
                continue;
            }
            kind if is_inner_expression_scope(kind) => continue,
            "assignment"
            | "augmented_assignment"
            | "for_statement"
            | "as_pattern_target"
            | "named_expression" => {
                let target = match c.kind() {
                    "named_expression" => c.child_by_field_name("name"),
                    "as_pattern_target" => Some(c),
                    _ => c.child_by_field_name("left"),
                };
                let mut found = Vec::new();
                target_names(target, src, &mut found);
                for n in found {
                    bind(names, n, None);
                }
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
            _ => {}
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
