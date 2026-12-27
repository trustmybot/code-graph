//! The uses of a type a Python file writes: each name an annotation, a `type` statement or a type
//! written in a string holds, with the class of the file it is or the module that gives it (the
//! typing specification, "Type annotations" and "String annotations"). A name bound to anything but
//! one class or one import where it stands makes no edge.
use std::collections::HashSet;

use tree_sitter::Node;

use super::scopes::{Binding, has_type_parameter};
use super::{Py, dotted_parts, parse, plain_string};
use crate::contract::{ExtractedEdge, TYPE_USE, labels};
use crate::tree16::{Source16, ancestors, descendants_of_type, field_children, named, start_line};

/// The form whose arguments are values: a string there is no type.
const LITERAL: &str = "Literal";
/// The form whose first argument alone is a type.
const ANNOTATED: &str = "Annotated";
/// The function whose first argument is a type, and may be one in a string.
const CAST: &str = "cast";

/// A dotted name the walk met in a type, where the file writes it or the string that holds it.
pub(super) struct TypeUse<'t> {
    owner: usize,
    at: Node<'t>,
    names: Vec<String>,
}

/// The nodes a type is made of besides its names and the forms that take arguments.
const PARTS: &[&str] = &[
    "type",
    "type_parameter",
    "union_type",
    "constrained_type",
    "splat_type",
    "binary_operator",
    "list",
    "tuple",
    "list_splat",
    "parenthesized_expression",
    "expression_statement",
    "module",
];

/// The names of a dotted name, `m.Row`, or None for any other expression.
fn names_of(node: Node<'_>, src: &Source16) -> Option<Vec<String>> {
    if node.kind() == "member_type" {
        let parts = named(node);
        let (last, before) = parts.split_last()?;
        let mut names = names_of(*before.first()?, src)?;
        names.push(src.text(*last));
        return Some(names);
    }
    if node.kind() == "type" {
        return names_of(*named(node).first()?, src);
    }
    let parts = dotted_parts(node)?;
    Some(parts.into_iter().map(|p| src.text(p)).collect())
}

/// The names the type `node` holds, those of a type written in a string included, but not where
/// `strings` says that a string there is a value.
fn names_in(node: Node<'_>, src: &Source16, strings: bool, out: &mut Vec<Vec<String>>) {
    if let Some(names) = names_of(node, src) {
        out.push(names);
        return;
    }
    match node.kind() {
        "generic_type" | "subscript" => {
            let parts: Vec<Node<'_>> = named(node)
                .into_iter()
                .filter(|c| c.kind() != "comment")
                .collect();
            let Some((head, rest)) = parts.split_first() else {
                return;
            };
            names_in(*head, src, strings, out);
            let form = names_of(*head, src).and_then(|mut names| names.pop());
            let arguments = match rest {
                [list] if list.kind() == "type_parameter" => named(*list),
                _ => rest.to_vec(),
            };
            let types = match form.as_deref() {
                Some(ANNOTATED) => &arguments[..arguments.len().min(1)],
                _ => &arguments[..],
            };
            let strings = strings && form.as_deref() != Some(LITERAL);
            for argument in types {
                names_in(*argument, src, strings, out);
            }
        }
        "string" | "concatenated_string" if strings => {
            if let Some(text) = string_text(node, src) {
                names_in_text(&text, out);
            }
        }
        kind if PARTS.contains(&kind) => {
            for part in named(node) {
                names_in(part, src, strings, out);
            }
        }
        _ => {}
    }
}

/// The text of a plain string, or of plain strings written one after another.
fn string_text(node: Node<'_>, src: &Source16) -> Option<String> {
    match node.kind() {
        "concatenated_string" => named(node)
            .into_iter()
            .filter(|c| c.kind() != "comment")
            .map(|part| plain_string(part, src))
            .collect(),
        _ => plain_string(node, src),
    }
}

/// The names of the type a string holds, read as the expression in parentheses it is.
fn names_in_text(text: &str, out: &mut Vec<Vec<String>>) {
    let is_name = |part: &str| {
        !part.is_empty()
            && !part.starts_with(|c: char| c.is_ascii_digit())
            && part.chars().all(|c| c == '_' || c.is_alphanumeric())
    };
    let parts: Vec<&str> = text.trim().split('.').collect();
    if parts.iter().all(|part| is_name(part)) {
        out.push(parts.into_iter().map(str::to_string).collect());
        return;
    }
    let src = Source16::new(&format!("({text})"));
    let Ok(tree) = parse("", &src) else { return };
    let root = tree.root_node();
    if !root.has_error() {
        names_in(root, &src, true, out);
    }
}

/// Whether `node` stands where a type parameter `name` of a function, a class or a `type` statement
/// is seen: anywhere in it.
fn is_type_parameter(node: Node<'_>, name: &str, src: &Source16) -> bool {
    ancestors(node).any(|around| match around.kind() {
        "function_definition" | "class_definition" => has_type_parameter(around, name, src),
        "type_alias_statement" => around.child_by_field_name("left").is_some_and(|left| {
            descendants_of_type(left, &["type_parameter"])
                .into_iter()
                .flat_map(named)
                .any(|p| {
                    let names = descendants_of_type(p, &["identifier"]);
                    names.first().is_some_and(|n| src.text(*n) == name)
                })
        }),
        _ => false,
    })
}

impl<'t> Py<'t> {
    /// Keeps the names of the type `node`, which the symbol `owner` writes.
    pub(super) fn keep_type(&mut self, node: Node<'t>, owner: usize) {
        let mut found = Vec::new();
        names_in(node, self.src, true, &mut found);
        let uses = found.into_iter().map(|names| TypeUse {
            owner,
            at: node,
            names,
        });
        self.type_uses.extend(uses);
    }

    /// Keeps the types the strings of the expression `node` hold: its names are values it reads.
    fn keep_strings(&mut self, node: Node<'t>, owner: usize) {
        if matches!(node.kind(), "string" | "concatenated_string") {
            self.keep_type(node, owner);
            return;
        }
        if node.kind() != "subscript" {
            return;
        }
        let form = node
            .child_by_field_name("value")
            .and_then(|value| names_of(value, self.src))
            .and_then(|mut names| names.pop());
        let arguments = field_children(node, "subscript");
        let types = match form.as_deref() {
            Some(LITERAL) => 0,
            Some(ANNOTATED) => 1,
            _ => arguments.len(),
        };
        for argument in arguments.into_iter().take(types) {
            self.keep_strings(argument, owner);
        }
    }

    /// Keeps the types of a function's parameters, its return and its type parameters' bounds.
    pub(super) fn keep_signature_types(&mut self, function: Node<'t>, owner: usize) {
        let parameters = function.child_by_field_name("parameters");
        for parameter in parameters.map(named).unwrap_or_default() {
            if let Some(annotation) = parameter.child_by_field_name("type") {
                self.keep_type(annotation, owner);
            }
        }
        if let Some(annotation) = function.child_by_field_name("return_type") {
            self.keep_type(annotation, owner);
        }
        self.keep_bounds(function, owner);
    }

    /// Keeps the bounds of a function's or a class's type parameters, `Row` of `[T: Row]`.
    fn keep_bounds(&mut self, definition: Node<'t>, owner: usize) {
        if let Some(parameters) = definition.child_by_field_name("type_parameters") {
            self.keep_type(parameters, owner);
        }
    }

    /// Keeps the types a class's head writes: its type parameters' bounds, and a type argument of a
    /// base in a string, `Repo["Row"]`.
    pub(super) fn keep_class_types(&mut self, class: Node<'t>, owner: usize) {
        self.keep_bounds(class, owner);
        let bases = class.child_by_field_name("superclasses");
        for base in bases.map(named).unwrap_or_default() {
            self.keep_strings(base, owner);
        }
    }

    /// Keeps the types a statement or a call writes itself: the annotation of a variable or a field,
    /// the body of a `type` statement, and a `cast` to a type in a string.
    pub(super) fn keep_types_of(&mut self, node: Node<'t>, owner: usize) {
        match node.kind() {
            "assignment" => {
                if let Some(annotation) = node.child_by_field_name("type") {
                    self.keep_type(annotation, owner);
                }
            }
            "type_alias_statement" => {
                if let Some(body) = node.child_by_field_name("right") {
                    self.keep_type(body, owner);
                }
            }
            "call" => {
                let is_cast = node
                    .child_by_field_name("function")
                    .is_some_and(|f| self.is_import_of(f, &[CAST], &super::OVERLOAD_MODULES));
                let first = node
                    .child_by_field_name("arguments")
                    .filter(|_| is_cast)
                    .and_then(|list| named(list).into_iter().find(|c| c.kind() != "comment"));
                if let Some(first) = first {
                    self.keep_strings(first, owner);
                }
            }
            _ => {}
        }
    }

    /// The row of the class the names after `row`'s own lead to, each a class in the body of the one
    /// before, and how many of them do; a name that is no such class is of the last one that is.
    fn nested_class(&self, row: usize, names: &[String]) -> (usize, usize) {
        let mut at = row;
        for (taken, name) in names.iter().enumerate() {
            let symbols = self.out.symbols();
            let full = format!("{}.{name}", symbols[at].qualified_name);
            let mut inside = (0..symbols.len()).filter(|&i| {
                symbols[i].kind == labels::TYPE
                    && symbols[i].parent == Some(at)
                    && symbols[i].qualified_name == full
            });
            match (inside.next(), inside.next()) {
                (Some(next), None) => at = next,
                _ => return (at, taken),
            }
        }
        (at, names.len())
    }

    /// Writes an edge from the owner of each use of a type to what it names, one for each target.
    pub(super) fn write_type_uses(&mut self) {
        let mut seen = HashSet::new();
        for TypeUse { owner, at, names } in std::mem::take(&mut self.type_uses) {
            let (Some(first), Some(last)) = (names.first(), names.last()) else {
                continue;
            };
            if is_type_parameter(at, first, self.src) {
                continue;
            }
            let Some(binding) = self.proven_binding(at, first) else {
                continue;
            };
            let mut edge = ExtractedEdge {
                src: owner,
                kind: TYPE_USE.to_string(),
                dst_name: last.clone(),
                line: start_line(at),
                ..Default::default()
            };
            let rest = &names[1..];
            match binding {
                Binding::Class { line } => {
                    let Some(&row) = self.class_rows.get(&(line, first.clone())) else {
                        continue;
                    };
                    let (row, taken) = self.nested_class(row, rest);
                    edge.dst_name.clone_from(&names[taken]);
                    edge.target = Some(row);
                }
                Binding::Import { name, module } => {
                    edge.hint = Some(module);
                    edge.bound = Some("import".to_string());
                    edge.key = Some([&[name], rest].concat());
                }
                Binding::Module { module } if !rest.is_empty() => {
                    edge.hint = Some(module);
                    edge.key = Some(rest.to_vec());
                }
                _ => continue,
            }
            let place = (owner, edge.target, edge.hint.clone(), edge.key.clone());
            if seen.insert(place) {
                self.out.push_edge(edge);
            }
        }
    }
}
