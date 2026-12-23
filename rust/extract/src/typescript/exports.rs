//! The names a TypeScript or JavaScript file gives other files from its own declarations, each with
//! the name the file itself calls it by: an ES module's exported declarations, and what a CommonJS
//! module writes on `module.exports` and `exports`. The forms with a source, a clause or a default
//! are read where the walk meets them (`reexports`).
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use super::load::arguments_of;
use super::scope::ModuleBindings;
use super::{
    field, literal_text, local_binding, lone_export, named, pattern_names, text, unwrapped,
};
use crate::tree16::{Source16, children, descendants_of_type, start};

/// The endings of a declaration file, where every declaration is exported unless a statement of its
/// own says what is.
const DECLARATION_FILES: [&str; 3] = [".d.ts", ".d.mts", ".d.cts"];

/// Each name the file exports of its own declarations and, for a CommonJS module, of its exports
/// object, with the file's own name for it.
pub fn own_exports(
    src: &Source16,
    root: Node<'_>,
    rel_path: &str,
    bindings: &ModuleBindings,
) -> Vec<(String, String)> {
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
                names.object(src, unwrapped(named(top).into_iter().next()));
                found.extend(names.known());
            }
            field(top, "declaration").filter(|_| !parts.iter().any(|c| c.kind() == super::DEFAULT))
        } else {
            let exported = lone_export(src, top).is_some();
            module |= exported;
            (exported || ambient).then_some(top)
        };
        let names = declaration.map_or_else(Vec::new, |d| declared_names(src, d));
        found.extend(names.into_iter().map(|n| (n.clone(), n)));
    }
    if !module {
        found.extend(common_js(src, root, bindings));
    }
    let mut seen = HashSet::new();
    found.retain(|each| seen.insert(each.clone()));
    found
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

/// The names of an exports object, each with the file's own name for its value; None when that
/// value has no such name, or when the code gives the name two values.
#[derive(Default)]
struct Names {
    by_name: HashMap<String, Option<String>>,
    order: Vec<String>,
}

impl Names {
    fn add(&mut self, name: String, value: Option<String>) {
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
    fn object(&mut self, src: &Source16, value: Option<Node<'_>>) {
        let Some(object) = value.filter(|v| v.kind() == "object") else {
            return;
        };
        for part in named(object) {
            match part.kind() {
                "comment" => {}
                "shorthand_property_identifier" => {
                    let name = text(src, part);
                    self.add(name.clone(), own_name(src, part));
                }
                "pair" | "method_definition" => {
                    let key = field(part, "key").or_else(|| field(part, "name"));
                    match key.and_then(|k| plain_key(src, k)) {
                        Some(key) => {
                            let value = unwrapped(field(part, "value"));
                            self.add(key, value.and_then(|v| own_name(src, v)));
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

    fn known(mut self) -> Vec<(String, String)> {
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

/// The name a value reads of the file itself, when it is nothing but such a name.
fn own_name(src: &Source16, value: Node<'_>) -> Option<String> {
    let name = matches!(value.kind(), "identifier" | "shorthand_property_identifier")
        .then(|| text(src, value))?;
    local_binding(value, &name, src).is_none().then_some(name)
}

/// The value at the end of a chain of assignments, `a = b = value`.
fn assigned_value(assignment: Node<'_>) -> Option<Node<'_>> {
    let mut value = unwrapped(field(assignment, "right"));
    while let Some(v) = value.filter(|v| v.kind() == "assignment_expression") {
        value = unwrapped(field(v, "right"));
    }
    value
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
    let up = assignment
        .parent()
        .filter(|up| up.kind() == "assignment_expression")?;
    field(up, "left")
}

/// Whether a value is `undefined`, as compilers first set each export to.
fn is_undefined(src: &Source16, value: Option<Node<'_>>) -> bool {
    value.is_some_and(|v| matches!(text(src, v).as_str(), "void 0" | "undefined"))
}

/// What the file writes on its CommonJS exports, `exports.name = f`, `module.exports.name = f` and
/// `module.exports = { name, other: f }`, where `f` is a name of the file. Nothing when the code
/// hands the object on or replaces it twice, since what it then holds is not known here.
fn common_js(src: &Source16, root: Node<'_>, bindings: &ModuleBindings) -> Vec<(String, String)> {
    let free = |node: Node<'_>, name: &str| {
        text(src, node) == name
            && !bindings.names.contains(name)
            && !bindings.variables.contains(name)
            && local_binding(node, name, src).is_none()
    };
    // Each place the code writes the exports object, and whether as `module.exports`.
    let places: Vec<(Node<'_>, bool)> =
        descendants_of_type(root, &["identifier", "member_expression"])
            .into_iter()
            .filter_map(|n| {
                if n.kind() == "identifier" {
                    return free(n, "exports").then_some((n, false));
                }
                let object = field(n, "object").filter(|o| o.kind() == "identifier")?;
                let property = field(n, "property")?;
                (text(src, property) == "exports" && free(object, "module")).then_some((n, true))
            })
            .collect();
    let is_place = |node: Node<'_>| places.iter().any(|(place, _)| *place == node);
    let mut names = Names::default();
    let mut whole: Option<Node<'_>> = None;
    // Whether `exports` is given the object `module.exports` is given in the same statement.
    let mut rebound = false;
    let mut written: Vec<(String, Option<String>, usize, bool)> = Vec::new();
    for &(place, of_module) in &places {
        let Some(up) = place.parent() else {
            continue;
        };
        match up.kind() {
            "member_expression" | "subscript_expression" if field(up, "object") == Some(place) => {
                let Some(assignment) = assignment_of(up) else {
                    continue;
                };
                let key = field(up, "property").or_else(|| field(up, "index"));
                let Some(key) = key.and_then(|k| plain_key(src, k)) else {
                    return Vec::new();
                };
                let value = assigned_value(assignment);
                if !is_undefined(src, value) {
                    let value = value.and_then(|v| own_name(src, v));
                    written.push((key, value, start(place), of_module));
                }
            }
            "assignment_expression" if assignment_of(place).is_some() => {
                let right = unwrapped(field(up, "right"));
                if of_module {
                    if whole.replace(up).is_some() {
                        return Vec::new();
                    }
                } else if right.is_some_and(|r| {
                    is_place(r)
                        || (r.kind() == "assignment_expression"
                            && field(r, "left").is_some_and(is_place))
                }) || assigned_to(up).is_some_and(is_place)
                {
                    rebound = true;
                } else {
                    return Vec::new();
                }
            }
            // `exports = module.exports` alone; any other name for the object may write to it too.
            "assignment_expression" => {
                if !field(up, "left").is_some_and(is_place) {
                    return Vec::new();
                }
            }
            "arguments" => {
                let call = up.parent().filter(|c| c.kind() == "call_expression");
                let args = call.map_or_else(Vec::new, arguments_of);
                let defines = call
                    .and_then(|c| field(c, "function"))
                    .is_some_and(|f| text(src, f) == "Object.defineProperty");
                let key = args.get(1).and_then(|k| literal_text(src, *k));
                match key.filter(|_| defines && args.first() == Some(&place)) {
                    Some(key) => written.push((key, None, start(place), of_module)),
                    None => return Vec::new(),
                }
            }
            "variable_declarator" | "return_statement" | "pair" | "array" | "spread_element" => {
                return Vec::new();
            }
            _ => {}
        }
    }
    if let Some(whole) = whole {
        // The object may have another name, `const api = module.exports = { … }`.
        let mut top = whole;
        while assigned_to(top).is_some_and(is_place) {
            top = top.parent().unwrap_or(root);
        }
        if !top
            .parent()
            .is_some_and(|p| p.kind() == "expression_statement")
        {
            return Vec::new();
        }
        names.object(src, assigned_value(whole));
    }
    for (name, value, at, of_module) in written {
        // A name written before the object is replaced, or on the object it replaced, is lost.
        let holds = whole.is_none_or(|w| at > start(w) && (of_module || rebound));
        names.add(name, value.filter(|_| holds));
    }
    names.known()
}
