//! The names a TypeScript or JavaScript file gives other files from its own declarations, each with
//! the name the file itself calls it by: an ES module's exported declarations, and what a CommonJS
//! module writes on `module.exports` and `exports`. The forms with a source, a clause or a default
//! are read where the walk meets them (`reexports`).
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use super::load::{Loads, arguments_of, wrapped_whole};
use super::scope::ModuleBindings;
use super::type_uses::declarations_in;
use super::{
    FUNCTION_NODES, accessor_of, declares_type, field, innermost_declaration, literal_text,
    local_binding, lone_export, named, pattern_names, text, unwrapped,
};
use crate::contract::WHOLE_EXPORT;
use crate::tree16::{Source16, ancestors, children, descendants_of_type, start};

/// The endings of a declaration file, where every declaration is exported unless a statement of its
/// own says what is.
const DECLARATION_FILES: [&str; 3] = [".d.ts", ".d.mts", ".d.cts"];

/// The most namespaces one exported name is followed through.
const NAMESPACE_STEPS_MAX: usize = 4;

/// What a file gives under an exported name.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Own {
    /// What the file itself calls by this name.
    Name(String),
    /// The function written in place that starts here.
    Function(usize),
    /// The type whose declaration is the node of this id.
    Type(usize),
    /// The variable of this name, which holds the whole module at this specifier.
    Module(String, String),
}

/// Each name the file exports of its own declarations and, for a CommonJS module, of its exports
/// object, with what the file gives under it.
pub fn own_exports(
    src: &Source16,
    root: Node<'_>,
    rel_path: &str,
    bindings: &ModuleBindings,
    loads: &Loads<'_, '_>,
) -> Vec<(String, Own)> {
    let mut found = Vec::new();
    let mut module = false;
    let tops = named(root);
    let ambient = DECLARATION_FILES.iter().any(|e| rel_path.ends_with(e))
        && !tops
            .iter()
            .any(|t| t.kind() == "export_statement" && field(*t, "declaration").is_none());
    for top in tops {
        let declaration = if top.kind() == "export_statement" {
            module = true;
            let parts = children(top);
            if parts.iter().any(|c| c.kind() == "=") {
                // TypeScript's `export = { a, b: c }` is `module.exports = { a, b: c }`.
                let mut names = Names::default();
                let value = unwrapped(named(top).into_iter().next());
                names.object(src, value.filter(|v| v.kind() == "object"));
                found.extend(names.known());
                // `export = N` gives `N` as the whole, and what the namespaces of that name export.
                if let Some(name) = value.filter(|v| v.kind() == "identifier") {
                    let name = text(src, name);
                    found.extend(namespace_exports(src, root, &name, NAMESPACE_STEPS_MAX));
                    found.push((WHOLE_EXPORT.to_string(), Own::Name(name)));
                }
            }
            if let Some(alias) = field(top, "declaration") {
                found.extend(aliased_export(src, root, alias, NAMESPACE_STEPS_MAX));
            }
            field(top, "declaration").filter(|_| !parts.iter().any(|c| c.kind() == super::DEFAULT))
        } else {
            let exported = lone_export(src, top).is_some();
            module |= exported;
            (exported || ambient).then_some(top)
        };
        let names = declaration.map_or_else(Vec::new, |d| declared_names(src, d));
        found.extend(names.into_iter().map(|n| (n.clone(), Own::Name(n))));
    }
    if !module {
        found.extend(common_js(src, root, bindings, loads));
    }
    let mut seen = HashSet::new();
    found.retain(|each| seen.insert(each.clone()));
    found
}

/// The types and functions the file's namespaces named `name` export, each name once: the first of
/// those declared under it. An ambient namespace exports every declaration unless a statement of its
/// own says what is. `steps` bounds the namespaces an `export import` leads through.
fn namespace_exports(
    src: &Source16,
    root: Node<'_>,
    name: &str,
    steps: usize,
) -> Vec<(String, Own)> {
    let mut found: Vec<(String, Own)> = Vec::new();
    let namespaces = declarations_in(root).into_iter().filter(|d| {
        matches!(d.kind(), "internal_module" | "module")
            && field(*d, "name").is_some_and(|n| n.kind() == "identifier" && text(src, n) == name)
    });
    for body in namespaces.filter_map(|n| field(n, "body")) {
        let statements = named(body);
        let ambient = ancestors(body).any(|a| a.kind() == "ambient_declaration")
            && !statements
                .iter()
                .any(|s| s.kind() == "export_statement" && field(*s, "declaration").is_none());
        for statement in statements {
            if !ambient && statement.kind() != "export_statement" {
                continue;
            }
            let declared = innermost_declaration(statement);
            let own = match declared.kind() {
                "function_declaration" | "generator_function_declaration" => {
                    Some(Own::Function(start(declared)))
                }
                _ if declares_type(declared) => Some(Own::Type(declared.id())),
                _ => None,
            };
            let own = own.zip(field(declared, "name"));
            let own = own
                .map(|(own, n)| (text(src, n), own))
                .or_else(|| aliased_export(src, root, declared, steps));
            found.extend(own.filter(|(n, _)| !found.iter().any(|(known, _)| known == n)));
        }
    }
    found
}

/// What `import parse = N.parse` gives under its name, when `N` is a namespace of the file that
/// exports the member.
fn aliased_export(
    src: &Source16,
    root: Node<'_>,
    alias: Node<'_>,
    steps: usize,
) -> Option<(String, Own)> {
    let [name, from] = named(alias)
        .try_into()
        .ok()
        .filter(|_| alias.kind() == "import_alias" && steps > 0)?;
    let namespace = field(from, "object").filter(|o| o.kind() == "identifier")?;
    let member = text(src, field(from, "property")?);
    namespace_exports(src, root, &text(src, namespace), steps - 1)
        .into_iter()
        .find(|(n, _)| *n == member)
        .map(|(_, own)| (text(src, name), own))
}

/// The names a declaration of a file binds.
fn declared_names(src: &Source16, declaration: Node<'_>) -> Vec<String> {
    match declaration.kind() {
        "lexical_declaration" | "variable_declaration" => named(declaration)
            .into_iter()
            .flat_map(|d| pattern_names(src, field(d, "name")))
            .collect(),
        "ambient_declaration" | "expression_statement" => named(declaration)
            .into_iter()
            .flat_map(|d| declared_names(src, d))
            .collect(),
        _ => field(declaration, "name")
            .map(|n| text(src, n))
            .into_iter()
            .collect(),
    }
}

/// The names of an exports object, each with what the file gives under it; None when that is not
/// known, or when the code gives the name two values.
#[derive(Default)]
struct Names {
    by_name: HashMap<String, Option<Own>>,
    order: Vec<String>,
}

impl Names {
    fn add(&mut self, name: String, value: Option<Own>) {
        match self.by_name.get_mut(&name) {
            Some(known) if *known != value => *known = None,
            Some(_) => {}
            None => {
                self.order.push(name.clone());
                self.by_name.insert(name, value);
            }
        }
    }

    /// Reads the properties of an object written as the exports.
    fn object(&mut self, src: &Source16, object: Option<Node<'_>>) {
        let Some(object) = object else {
            return;
        };
        for part in named(object) {
            match part.kind() {
                "comment" => {}
                "shorthand_property_identifier" => {
                    let name = text(src, part);
                    self.add(name, own_value(src, part));
                }
                "pair" | "method_definition" => {
                    let key = field(part, "key").or_else(|| field(part, "name"));
                    match key.and_then(|k| plain_key(src, k)) {
                        Some(key) => {
                            let value = if part.kind() == "pair" {
                                unwrapped(field(part, "value"))
                            } else {
                                // A getter gives what it returns, not itself.
                                Some(part).filter(|p| accessor_of(*p).is_empty())
                            };
                            self.add(key, value.and_then(|v| own_value(src, v)));
                        }
                        None => self.forget(),
                    }
                }
                // What a spread or a computed key gives may replace any name before it.
                _ => self.forget(),
            }
        }
    }

    /// Makes every name so far one whose value is not known.
    fn forget(&mut self) {
        self.by_name.values_mut().for_each(|value| *value = None);
    }

    fn known(mut self) -> Vec<(String, Own)> {
        self.order
            .into_iter()
            .filter_map(|name| {
                let value = self.by_name.remove(&name)??;
                Some((name, value))
            })
            .collect()
    }
}

/// A key written as a name or a string.
fn plain_key(src: &Source16, key: Node<'_>) -> Option<String> {
    if key.kind() == "property_identifier" {
        return Some(text(src, key));
    }
    literal_text(src, key)
}

/// What a value is, when it is a function written there or nothing but a name of the file itself.
fn own_value(src: &Source16, value: Node<'_>) -> Option<Own> {
    if FUNCTION_NODES.contains(&value.kind()) {
        return Some(Own::Function(start(value)));
    }
    let name = matches!(value.kind(), "identifier" | "shorthand_property_identifier")
        .then(|| text(src, value))?;
    local_binding(value, &name, src)
        .is_none()
        .then_some(Own::Name(name))
}

/// The value at the end of a chain of assignments, `a = b = value`.
fn assigned_value(assignment: Node<'_>) -> Option<Node<'_>> {
    let mut value = unwrapped(field(assignment, "right"));
    while let Some(v) = value.filter(|v| v.kind() == "assignment_expression") {
        value = unwrapped(field(v, "right"));
    }
    value
}

/// The function a variable `name` holds when its value is also exported under that name, as in
/// `const name = exports.name = function () {}`: one function, called by one name.
pub fn exported_too<'t>(src: &Source16, value: Option<Node<'t>>, name: &str) -> Option<Node<'t>> {
    let mut last = value.filter(|v| v.kind() == "assignment_expression")?;
    let mut value = unwrapped(field(last, "right"));
    while let Some(next) = value.filter(|v| v.kind() == "assignment_expression") {
        last = next;
        value = unwrapped(field(last, "right"));
    }
    let target = field(last, "left").filter(|l| l.kind() == "member_expression")?;
    let object = text(src, field(target, "object")?);
    let exported = matches!(object.as_str(), "exports" | "module.exports")
        && text(src, field(target, "property")?) == name;
    value.filter(|v| exported && FUNCTION_NODES.contains(&v.kind()))
}

/// The assignment that writes to `target`.
fn assignment_of(target: Node<'_>) -> Option<Node<'_>> {
    target.parent().filter(|a| {
        matches!(
            a.kind(),
            "assignment_expression" | "augmented_assignment_expression"
        ) && field(*a, "left") == Some(target)
    })
}

/// What the assignment an assignment is the value of writes to.
fn assigned_to(assignment: Node<'_>) -> Option<Node<'_>> {
    let up = wrapped_whole(assignment)
        .parent()
        .filter(|up| up.kind() == "assignment_expression")?;
    field(up, "left")
}

/// Whether a value is `undefined`, as compilers first set each export to.
fn is_undefined(src: &Source16, value: Option<Node<'_>>) -> bool {
    value.is_some_and(|v| matches!(text(src, v).as_str(), "void 0" | "undefined"))
}

/// Whether a node is inside a function, whose code may run at any time or never.
fn in_function(node: Node<'_>) -> bool {
    ancestors(node).any(|at| FUNCTION_NODES.contains(&at.kind()))
}

/// The argument of `Object.freeze(value)`, which gives that very value.
fn frozen<'t>(src: &Source16, call: Node<'t>) -> Option<Node<'t>> {
    let freezes = call.kind() == "call_expression"
        && field(call, "function").is_some_and(|f| text(src, f) == "Object.freeze");
    let args = arguments_of(freezes.then_some(call)?);
    unwrapped(args.first().copied())
}

/// Where the file writes each name, for the names it exports.
struct Uses<'t, 's> {
    src: &'s Source16,
    by_name: HashMap<String, Vec<Node<'t>>>,
}

/// The declaration of a name of the file bound once, at its top level.
#[derive(Clone, Copy)]
enum Once<'t> {
    Declared(Node<'t>),
    Variable(Node<'t>),
}

impl<'t> Once<'t> {
    /// Whether the name holds its value where `at` reads it. A function is there from the start.
    fn holds_at(self, at: Node<'t>) -> bool {
        match self {
            Self::Declared(d) => FUNCTION_NODES.contains(&d.kind()) || start(d) < start(at),
            Self::Variable(d) => start(d) < start(at),
        }
    }

    /// The value of a variable.
    fn value(self) -> Option<Node<'t>> {
        match self {
            Self::Declared(_) => None,
            Self::Variable(d) => unwrapped(field(d, "value")),
        }
    }
}

impl<'t, 's> Uses<'t, 's> {
    fn new(src: &'s Source16, root: Node<'t>) -> Self {
        let kinds = [
            "identifier",
            "shorthand_property_identifier",
            "shorthand_property_identifier_pattern",
        ];
        let mut by_name: HashMap<String, Vec<Node<'t>>> = HashMap::new();
        for each in descendants_of_type(root, &kinds) {
            by_name.entry(text(src, each)).or_default().push(each);
        }
        Self { src, by_name }
    }

    /// Each place that means the file's own `name`.
    fn of(&self, name: &str) -> impl Iterator<Item = Node<'t>> {
        self.by_name
            .get(name)
            .into_iter()
            .flatten()
            .copied()
            .filter(move |n| local_binding(*n, name, self.src).is_none())
    }

    fn once(&self, name: &str) -> Option<Once<'t>> {
        let mut found = None;
        for each in self.of(name) {
            if let Some(declaration) = declared_by(each) {
                let (once, holder) = if declaration.kind() == "variable_declarator" {
                    let statement = declaration.parent().and_then(|d| d.parent());
                    (Once::Variable(declaration), statement)
                } else {
                    (Once::Declared(declaration), declaration.parent())
                };
                let of_file = holder.is_some_and(|h| h.kind() == "program");
                if !of_file || found.replace(once).is_some() {
                    return None;
                }
            } else if each.kind() == "shorthand_property_identifier_pattern"
                || is_changed(each)
                || assignment_of(wrapped_whole(each)).is_some()
            {
                return None;
            }
        }
        found
    }
}

/// The declaration a name is the name of.
fn declared_by(name: Node<'_>) -> Option<Node<'_>> {
    const DECLARATIONS: &[&str] = &[
        "function_declaration",
        "generator_function_declaration",
        "class_declaration",
        "abstract_class_declaration",
        "variable_declarator",
    ];
    name.parent()
        .filter(|p| DECLARATIONS.contains(&p.kind()) && field(*p, "name") == Some(name))
}

/// Whether the code writes or removes what `target` names in another way than an assignment to it.
fn is_changed(target: Node<'_>) -> bool {
    let target = wrapped_whole(target);
    target.parent().is_some_and(|up| match up.kind() {
        "update_expression" | "array_pattern" | "rest_pattern" => true,
        "unary_expression" => field(up, "operator").is_some_and(|o| o.kind() == "delete"),
        "pair_pattern" => field(up, "value") == Some(target),
        "assignment_pattern" | "for_in_statement" => field(up, "left") == Some(target),
        _ => false,
    })
}

/// Whether the code around an object gives it another name, by which it may be written to.
fn is_renamed(object: Node<'_>, up: Node<'_>) -> bool {
    match up.kind() {
        "variable_declarator" => field(up, "name").is_none_or(|n| n.kind() != "object_pattern"),
        "arrow_function" => field(up, "body") == Some(object),
        "ternary_expression" => field(up, "condition") != Some(object),
        "binary_expression" => {
            field(up, "operator").is_some_and(|o| matches!(o.kind(), "&&" | "||" | "??"))
        }
        "return_statement"
        | "pair"
        | "array"
        | "object"
        | "spread_element"
        | "yield_expression"
        | "assignment_pattern"
        | "field_definition"
        | "public_field_definition" => true,
        _ => false,
    }
}

/// How the code writes the object a CommonJS module exports.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Place {
    Exports,
    ModuleExports,
    /// A name of the file bound once, which holds the object.
    Name,
}

/// What the file writes on its CommonJS exports, `exports.name = f`, `module.exports.name = f`,
/// `module.exports = { name, other: f }`, and `api.name = f` where `api` is the name of the file
/// whose value it exports, and that value as WHOLE_EXPORT. `f` is a name of the file or a function
/// written there. No name when the code gives the object another name or replaces it twice, since
/// what it then holds is not known here; a call it is handed to can only add names.
fn common_js(
    src: &Source16,
    root: Node<'_>,
    bindings: &ModuleBindings,
    loads: &Loads<'_, '_>,
) -> Vec<(String, Own)> {
    let free = |node: Node<'_>, name: &str| {
        text(src, node) == name
            && !bindings.names.contains(name)
            && !bindings.variables.contains(name)
            && local_binding(node, name, src).is_none()
    };
    // Each place the code writes the exports object.
    let mut places: Vec<(Node<'_>, Place)> =
        descendants_of_type(root, &["identifier", "member_expression"])
            .into_iter()
            .filter_map(|n| {
                if n.kind() == "identifier" {
                    return free(n, "exports").then_some((n, Place::Exports));
                }
                let object = field(n, "object").filter(|o| o.kind() == "identifier")?;
                let property = field(n, "property")?;
                (text(src, property) == "exports" && free(object, "module"))
                    .then_some((n, Place::ModuleExports))
            })
            .collect();
    if places.is_empty() {
        return Vec::new();
    }
    let uses = Uses::new(src, root);
    let wholes: Vec<Node<'_>> = places
        .iter()
        .filter(|(_, place)| *place == Place::ModuleExports)
        .filter_map(|(node, _)| assignment_of(wrapped_whole(*node)))
        .collect();
    let mut found = Vec::new();
    let mut held = None;
    let whole = match wholes.as_slice() {
        [] => None,
        [whole] if !in_function(*whole) => Some(*whole),
        _ => return Vec::new(),
    };
    if let Some(whole) = whole {
        let is_exports = |node: Node<'_>| places.iter().any(|(place, _)| *place == node);
        let mut top = wrapped_whole(whole);
        while assigned_to(top).is_some_and(is_exports) {
            top = wrapped_whole(top.parent().unwrap_or(root));
        }
        // The object's name in `const api = module.exports = { … }`.
        let given = top
            .parent()
            .filter(|p| p.kind() == "variable_declarator")
            .and_then(|p| field(p, "name"))
            .filter(|n| n.kind() == "identifier")
            .map(|n| text(src, n));
        let value = assigned_value(whole);
        let own = value.and_then(|v| own_value(src, v));
        let named = match &own {
            Some(Own::Name(name)) => Some(name.clone()),
            _ => None,
        };
        let of_file = |name: &String| uses.once(name).is_some();
        if let Some(own) = own.or_else(|| given.clone().filter(of_file).map(Own::Name)) {
            found.push((WHOLE_EXPORT.to_string(), own));
        }
        let known = top
            .parent()
            .is_some_and(|p| p.kind() == "expression_statement")
            || given.as_ref().is_some_and(of_file);
        if !known {
            return known_modules(found, &uses, loads);
        }
        held = value;
        if let Some(name) = &named {
            let once = uses.once(name).filter(|o| o.holds_at(whole));
            held = once.and_then(Once::value);
            if once.is_none() {
                // What a name bound twice holds is not known, so neither is what is set on it.
                let set = |n: Node<'_>| {
                    n.parent().is_some_and(|up| {
                        field(up, "object") == Some(n) && assignment_of(wrapped_whole(up)).is_some()
                    })
                };
                if uses.of(name).any(set) {
                    return known_modules(found, &uses, loads);
                }
            } else {
                places.extend(uses.of(name).map(|n| (n, Place::Name)));
            }
        }
        if let Some(given) = given.filter(|g| Some(g) != named.as_ref()) {
            places.extend(uses.of(&given).map(|n| (n, Place::Name)));
        }
    }
    let held = held.map(|v| frozen(src, v).unwrap_or(v));
    let names = names_of(src, &places, whole, held.filter(|v| v.kind() == "object"));
    found.extend(names.map_or_else(Vec::new, Names::known));
    known_modules(found, &uses, loads)
}

/// The names of the exports object, which is `object` at first when the code writes it whole; None
/// when no name of it is known.
fn names_of(
    src: &Source16,
    places: &[(Node<'_>, Place)],
    whole: Option<Node<'_>>,
    object: Option<Node<'_>>,
) -> Option<Names> {
    let is_place = |node: Node<'_>| places.iter().any(|(place, _)| *place == node);
    let mut names = Names::default();
    names.object(src, object);
    // Whether `exports` is given the object `module.exports` is given in the same statement.
    let mut rebound = false;
    let mut written: Vec<(String, Option<Own>, usize, Place)> = Vec::new();
    // The names the object itself is set as, `api.default = api`, and those the code writes below.
    let mut itself: HashSet<String> = HashSet::new();
    let mut below: HashSet<String> = HashSet::new();
    for &(at, place) in places {
        let node = wrapped_whole(at);
        let Some(up) = node.parent().filter(|_| declared_by(at).is_none()) else {
            continue;
        };
        match up.kind() {
            "member_expression" | "subscript_expression" if field(up, "object") == Some(node) => {
                let key = field(up, "property").or_else(|| field(up, "index"));
                let key = key.and_then(|k| plain_key(src, k));
                let member = wrapped_whole(up);
                if is_changed(member) {
                    return None;
                }
                let Some(assignment) = assignment_of(member) else {
                    let next = member.parent().filter(|p| {
                        matches!(p.kind(), "member_expression" | "subscript_expression")
                            && field(*p, "object") == Some(member)
                    });
                    let next = next.map(wrapped_whole);
                    if next.is_some_and(|n| assignment_of(n).is_some() || is_changed(n)) {
                        below.extend(key);
                    }
                    continue;
                };
                let key = key?;
                let value = assigned_value(assignment);
                if value.is_some_and(is_place) {
                    itself.insert(key.clone());
                }
                if !is_undefined(src, value) {
                    let known = assignment.kind() == "assignment_expression" && !in_function(at);
                    let value = value.filter(|_| known).and_then(|v| own_value(src, v));
                    written.push((key, value, start(at), place));
                }
            }
            "assignment_expression" if assignment_of(node).is_some() => {
                let right = unwrapped(field(up, "right"));
                match place {
                    Place::ModuleExports => {}
                    Place::Exports
                        if right.is_some_and(|r| {
                            is_place(r)
                                || (r.kind() == "assignment_expression"
                                    && field(r, "left").is_some_and(is_place))
                        }) || assigned_to(up).is_some_and(is_place) =>
                    {
                        rebound = true;
                    }
                    _ => return None,
                }
            }
            // `exports = module.exports` and `api.default = api`; any other name for the object may
            // write to it too.
            "assignment_expression" => {
                let mut left = field(up, "left");
                while let Some(inner) = left.filter(|l| !is_place(*l)) {
                    left = field(inner, "object");
                }
                left?;
            }
            "arguments" => {
                let call = up.parent().filter(|c| c.kind() == "call_expression");
                let args = call.map_or_else(Vec::new, arguments_of);
                let function = call.and_then(|c| field(c, "function"));
                let function = function.map(|f| text(src, f)).unwrap_or_default();
                if args.first() == Some(&node) {
                    match function.as_str() {
                        "Object.assign" | "Object.defineProperties" => return None,
                        "Object.defineProperty" => {
                            let key = args.get(1).and_then(|k| literal_text(src, *k))?;
                            written.push((key, None, start(at), place));
                        }
                        _ => {}
                    }
                }
            }
            _ if is_renamed(node, up) || is_changed(node) => return None,
            _ => {}
        }
    }
    if itself.intersection(&below).next().is_some() {
        return None;
    }
    let first = names.by_name.clone();
    for (name, value, at, place) in written {
        // A name written before the object is replaced, or on the object it replaced, is lost.
        let holds = match place {
            Place::Name => true,
            Place::ModuleExports => whole.is_none_or(|w| at > start(w)),
            Place::Exports => whole.is_none_or(|w| at > start(w) && rebound),
        };
        let value = value.filter(|_| holds);
        // An object changed through its own name after it was written shows none of its names.
        if place == Place::Name && first.get(&name).is_some_and(|v| v.is_some() && *v != value) {
            return None;
        }
        names.add(name, value);
    }
    Some(names)
}

/// The exports, with each variable that holds a whole module told from the file's other names.
fn known_modules(
    mut found: Vec<(String, Own)>,
    uses: &Uses<'_, '_>,
    loads: &Loads<'_, '_>,
) -> Vec<(String, Own)> {
    for (_, own) in &mut found {
        if let Own::Name(name) = own
            && let Some(source) = uses
                .once(name)
                .and_then(Once::value)
                .and_then(|value| loads.required(value))
        {
            *own = Own::Module(name.clone(), source);
        }
    }
    found
}
