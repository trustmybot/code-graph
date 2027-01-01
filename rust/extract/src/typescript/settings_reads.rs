//! The keys of a JSON file a TypeScript or JavaScript file reads (docs/CODE_GRAPH.md, "Settings
//! keys"): which expressions are the file's object, proven by an import, a `require()` or an awaited
//! `import()` of a literal path, and the key path each static access or destructuring of one reads.
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use super::load::{Loads, arguments_of, bare, wrapped_whole};
use super::scope::{Binder, ReceiverTypes};
use super::strings::string_value;
use super::{DEFAULT, field, in_type_query, is_target, key_text, literal_text, named, text};
use crate::tree16::{Source16, descendants_of_type};

/// What an expression is of a JSON file.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Settings {
    /// The file, as the code names it.
    file: String,
    /// The path of the key the expression is the value of, empty for the whole object.
    path: Vec<String>,
    /// Whether it is the module an `import()` gives, which holds the object as its `default`.
    module: bool,
}

impl Settings {
    /// The key path that `names`, read one after the other on it, reads; empty when that is no key.
    fn key(&self, names: &[String]) -> Vec<String> {
        let names = match names {
            [first, rest @ ..] if self.module && first == DEFAULT => rest,
            _ if self.module => &[],
            _ => names,
        };
        self.path.iter().chain(names).cloned().collect()
    }

    /// What the member `name` of it is, when that is a file's whole object.
    fn default_object(&self, name: &str) -> Option<Self> {
        (self.module && name == DEFAULT).then(|| Self {
            module: false,
            ..self.clone()
        })
    }
}

/// A key the code reads, and the node that names it.
pub(super) struct KeyRead<'t> {
    pub file: String,
    pub path: Vec<String>,
    pub at: Node<'t>,
}

/// The expressions of one file that are a JSON file's object, or a key's value an import names.
#[derive(Default)]
pub(super) struct SettingsReads {
    /// Each name an import statement binds.
    imports: HashMap<String, Settings>,
    /// Each `require()` and awaited `import()`, by its node.
    loads: HashMap<usize, Settings>,
    /// What each variable holds, by its declarator.
    held: HashMap<(usize, String), Settings>,
    /// The names of `held`.
    names: HashSet<String>,
}

impl SettingsReads {
    pub fn new<'t>(
        src: &Source16,
        root: Node<'t>,
        loads: &Loads<'t, '_>,
        types: &ReceiverTypes<'t, '_>,
    ) -> Self {
        let mut reads = Self {
            imports: json_imports(src, root),
            ..Self::default()
        };
        for call in descendants_of_type(root, &["call_expression"]) {
            if let Some((node, settings)) = json_load(src, call, loads, types) {
                reads.loads.insert(node.id(), settings);
            }
        }
        if reads.imports.is_empty() && reads.loads.is_empty() {
            return reads;
        }
        let declarators = descendants_of_type(root, &["variable_declarator"]);
        // A variable may be given one declared further down, so until nothing new is held.
        loop {
            let before = reads.held.len();
            for declarator in &declarators {
                reads.hold(src, *declarator, loads, types);
            }
            if reads.held.len() == before {
                return reads;
            }
        }
    }

    /// Records the name a declarator gives a file's object, or the module that holds it.
    fn hold<'t>(
        &mut self,
        src: &Source16,
        declarator: Node<'t>,
        loads: &Loads<'t, '_>,
        types: &ReceiverTypes<'t, '_>,
    ) {
        let (Some(name), Some(value)) = (field(declarator, "name"), field(declarator, "value"))
        else {
            return;
        };
        let Some(settings) = self
            .object(src, value, loads, types)
            .filter(|s| s.path.is_empty())
        else {
            return;
        };
        let (name, settings) = match name.kind() {
            "identifier" => (name, settings),
            "object_pattern" => {
                let object = named(name).into_iter().find_map(|part| {
                    let (key, value) = pattern_key(src, part)?;
                    let object = settings.default_object(&key)?;
                    value
                        .filter(|v| v.kind() == "identifier")
                        .map(|v| (v, object))
                });
                let Some(object) = object else {
                    return;
                };
                object
            }
            _ => return,
        };
        let name = text(src, name);
        self.names.insert(name.clone());
        self.held.insert((declarator.id(), name), settings);
    }

    /// What an expression is of a JSON file: a name that holds it, a load, or a module's `default`.
    fn object<'t>(
        &self,
        src: &Source16,
        node: Node<'t>,
        loads: &Loads<'t, '_>,
        types: &ReceiverTypes<'t, '_>,
    ) -> Option<Settings> {
        let node = bare(node);
        match node.kind() {
            "identifier" | "shorthand_property_identifier" => {
                let name = text(src, node);
                let import = self.imports.get(&name);
                if import.is_none() && !self.names.contains(&name) {
                    return None;
                }
                match types.binder(node, &name) {
                    Binder::Free => import.cloned(),
                    Binder::Node(binder) if loads.keeps_value(binder, &name) => {
                        self.held.get(&(binder.id(), name)).cloned()
                    }
                    _ => None,
                }
            }
            "member_expression" | "subscript_expression" => self
                .object(src, field(node, "object")?, loads, types)?
                .default_object(&accessed(src, node)?),
            _ => self.loads.get(&node.id()).cloned(),
        }
    }

    /// The keys read at `node`, a name or a load: the one a static access on it reads, and each one a
    /// destructuring of that names.
    pub fn read_at<'t>(
        &self,
        src: &Source16,
        node: Node<'t>,
        loads: &Loads<'t, '_>,
        types: &ReceiverTypes<'t, '_>,
        is_value: impl Fn(Node<'t>) -> bool,
    ) -> Vec<KeyRead<'t>> {
        let Some(settings) = self.object(src, node, loads, types) else {
            return Vec::new();
        };
        let (top, names) = static_access(src, node);
        if in_type_query(top) || is_written(src, chain_top(node)) {
            return Vec::new();
        }
        let mut reads = Vec::new();
        let mut read = |path: Vec<String>, at: Node<'t>| {
            if !path.is_empty() {
                reads.push(KeyRead {
                    file: settings.file.clone(),
                    path,
                    at,
                });
            }
        };
        // A name that is itself a key's value reads the key only where it is a value.
        if !names.is_empty() || is_value(node) {
            read(settings.key(&names), node);
        }
        for (keys, at) in taken_apart(top).map_or_else(Vec::new, |p| pattern_keys(src, p)) {
            read(settings.key(&[names.clone(), keys].concat()), at);
        }
        reads
    }
}

/// The names the file's import statements bind to a JSON file: its object by a default or a
/// namespace import and by `import x = require(p)`, and the value of a key by a named one.
fn json_imports(src: &Source16, root: Node<'_>) -> HashMap<String, Settings> {
    let mut bound = HashMap::new();
    for statement in named(root)
        .into_iter()
        .filter(|c| c.kind() == "import_statement")
    {
        let parts = named(statement);
        let required = parts.iter().find(|c| c.kind() == "import_require_clause");
        let Some(file) = field(*required.unwrap_or(&statement), "source")
            .and_then(|s| literal_text(src, s))
            .filter(|s| is_json(s) && (required.is_none() || s.starts_with('.')))
        else {
            continue;
        };
        let mut bind = |name: Node<'_>, path: Vec<String>| {
            let settings = Settings {
                file: file.clone(),
                path,
                module: false,
            };
            bound.insert(text(src, name), settings);
        };
        if let Some(name) = required.and_then(|clause| clause.named_child(0)) {
            bind(name, Vec::new());
        }
        let clause = parts.iter().find(|c| c.kind() == "import_clause");
        for part in clause.map(|c| named(*c)).unwrap_or_default() {
            match part.kind() {
                "identifier" => bind(part, Vec::new()),
                "namespace_import" => {
                    if let Some(name) = part.named_child(0) {
                        bind(name, Vec::new());
                    }
                }
                "named_imports" => {
                    for specifier in named(part) {
                        let Some(name) = field(specifier, "name") else {
                            continue;
                        };
                        let key = literal_text(src, name).unwrap_or_else(|| text(src, name));
                        // `default` is the whole object, as a default import binds it.
                        let path = if key == DEFAULT { vec![] } else { vec![key] };
                        bind(field(specifier, "alias").unwrap_or(name), path);
                    }
                }
                _ => {}
            }
        }
    }
    bound
}

fn is_json(path: &str) -> bool {
    path.ends_with(".json")
}

/// The JSON file a call loads by a literal path, with the expression that is what it gives: the
/// module system's `require()`, or an `import()` and the `await` on it.
fn json_load<'t>(
    src: &Source16,
    call: Node<'t>,
    loads: &Loads<'t, '_>,
    types: &ReceiverTypes<'t, '_>,
) -> Option<(Node<'t>, Settings)> {
    let function = field(call, "function")?;
    let module = function.kind() == "import";
    if !module && (function.kind() != "identifier" || text(src, function) != "require") {
        return None;
    }
    let path = arguments_of(call).into_iter().next()?;
    let file = literal_text(src, path).filter(|p| is_json(p) && (module || p.starts_with('.')))?;
    let node = if module {
        wrapped_whole(call)
            .parent()
            .filter(|up| up.kind() == "await_expression")?
    } else {
        loads.is_free(function, "require", types).then_some(call)?
    };
    let path = Vec::new();
    Some((node, Settings { file, path, module }))
}

/// The name a member or a subscript reads, when the code writes it.
fn accessed(src: &Source16, access: Node<'_>) -> Option<String> {
    match access.kind() {
        "member_expression" => field(access, "property")
            .filter(|p| p.kind() == "property_identifier")
            .map(|p| text(src, p)),
        "subscript_expression" => field(access, "index")
            .filter(|i| i.kind() == "string")
            .and_then(|i| string_value(i, src)),
        _ => None,
    }
}

/// The member or subscript read on `node`, through the parentheses and type assertions around it.
fn access_on(node: Node<'_>) -> Option<Node<'_>> {
    let whole = wrapped_whole(node);
    whole
        .parent()
        .filter(|up| matches!(up.kind(), "member_expression" | "subscript_expression"))
        .filter(|up| field(*up, "object") == Some(whole))
}

/// The static accesses on `node`, up to the first that is none or is called: the last of them, and
/// the name each reads.
fn static_access<'t>(src: &Source16, node: Node<'t>) -> (Node<'t>, Vec<String>) {
    let (mut at, mut names) = (node, Vec::new());
    while let Some(up) = access_on(at) {
        let whole = wrapped_whole(up);
        let called = up.kind() == "member_expression"
            && whole.parent().is_some_and(|c| {
                c.kind() == "call_expression" && field(c, "function") == Some(whole)
            });
        let Some(name) = accessed(src, up).filter(|_| !called) else {
            break;
        };
        names.push(name);
        at = up;
    }
    (at, names)
}

/// The whole chain of accesses on `node`, static or not.
fn chain_top(node: Node<'_>) -> Node<'_> {
    let mut top = node;
    while let Some(up) = access_on(top) {
        top = up;
    }
    top
}

/// Whether an assignment, a pattern, an update or a delete writes an expression.
fn is_written(src: &Source16, node: Node<'_>) -> bool {
    is_target(node)
        || wrapped_whole(node).parent().is_some_and(|up| {
            up.kind() == "unary_expression"
                && field(up, "operator").is_some_and(|o| text(src, o) == "delete")
        })
}

/// The object pattern a declaration or an assignment gives `node` to.
fn taken_apart(node: Node<'_>) -> Option<Node<'_>> {
    let whole = wrapped_whole(node);
    let up = whole.parent()?;
    let (pattern, given) = match up.kind() {
        "variable_declarator" => ("name", "value"),
        "assignment_expression" => ("left", "right"),
        _ => return None,
    };
    field(up, pattern).filter(|p| p.kind() == "object_pattern" && field(up, given) == Some(whole))
}

/// The key one part of an object pattern names, and what it gives the key's value to when the part
/// writes that apart from the key; None for a rest element and a computed key.
fn pattern_key<'t>(src: &Source16, part: Node<'t>) -> Option<(String, Option<Node<'t>>)> {
    match part.kind() {
        "shorthand_property_identifier_pattern" => Some((text(src, part), None)),
        "object_assignment_pattern" => Some((text(src, field(part, "left")?), None)),
        "pair_pattern" => {
            let key = field(part, "key")
                .filter(|k| ["property_identifier", "string"].contains(&k.kind()))?;
            Some((key_text(src, key), field(part, "value")))
        }
        _ => None,
    }
}

/// The path of each key an object pattern reads, with the part that names it. A key whose value is
/// taken apart in turn is read by the keys below it, or itself when the inner pattern names none.
fn pattern_keys<'t>(src: &Source16, pattern: Node<'t>) -> Vec<(Vec<String>, Node<'t>)> {
    let mut keys = Vec::new();
    for part in named(pattern) {
        let Some((key, value)) = pattern_key(src, part) else {
            continue;
        };
        let inner = value
            .and_then(|v| match v.kind() {
                "assignment_pattern" => field(v, "left"),
                _ => Some(v),
            })
            .filter(|v| v.kind() == "object_pattern")
            .map_or_else(Vec::new, |v| pattern_keys(src, v));
        if inner.is_empty() {
            keys.push((vec![key], part));
        } else {
            for (below, at) in inner {
                keys.push(([vec![key.clone()], below].concat(), at));
            }
        }
    }
    keys
}
