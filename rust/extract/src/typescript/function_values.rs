//! The functions a file writes or reads as values. An expression is used where it is written, so a
//! named function in value position has a `references` edge from the symbol that owns the position;
//! one a local name holds, alone or in a literal, has it from each symbol that reads the name.
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use super::scope::{binding, pattern_names};
use super::{
    VALUE_REFERENCE, VALUE_WRAPPERS, Walk, field, in_value_position, is_field, line, text,
};
use crate::contract::{ExtractedEdge, labels};
use crate::tree16::start;

/// The operators that give one of their sides as it is.
pub(super) const CHOOSING_OPERATORS: &[&str] = &["||", "&&", "??"];

/// What the value a function is written in goes to.
enum Place<'t> {
    /// A variable's initial value: used where the variable is read. `direct` when the function is
    /// the whole value, so that a call of the name is a call of the function.
    Held { declarator: Node<'t>, direct: bool },
    /// Any other value position: used there.
    Used,
    /// No value a local name or a position holds: a declaration, a member of a class, a callee.
    Elsewhere,
}

/// The place of the function or the literal's method at `function`.
fn place_of(function: Node<'_>, typed: bool) -> Place<'_> {
    let mut at = function;
    let mut direct = true;
    while let Some(up) = at.parent() {
        match up.kind() {
            kind if VALUE_WRAPPERS.contains(&kind) => {}
            "object" | "array" | "spread_element" => direct = false,
            "pair" if is_field(up, "value", at) => direct = false,
            "ternary_expression" if !is_field(up, "condition", at) => direct = false,
            "binary_expression"
                if field(up, "operator")
                    .is_some_and(|o| CHOOSING_OPERATORS.contains(&o.kind())) =>
            {
                direct = false;
            }
            "variable_declarator" if is_field(up, "value", at) => {
                return Place::Held {
                    declarator: up,
                    direct,
                };
            }
            // A class's field is a symbol of its own, and a function exported as it is written is an
            // export like a declared one: neither is a use.
            "public_field_definition" | "field_definition" => return Place::Elsewhere,
            "export_statement" if direct => return Place::Elsewhere,
            _ if in_value_position(at, typed) => return Place::Used,
            _ => return Place::Elsewhere,
        }
        at = up;
    }
    Place::Elsewhere
}

/// A function or class that a local name holds.
struct Held {
    row: usize,
    direct: bool,
}

/// What the walk met of functions and classes as values, joined once every symbol is made.
#[derive(Default)]
pub(super) struct FunctionValues<'t> {
    /// Each function written in a value position: the symbol that owns the position, the function's
    /// row and its node.
    written: Vec<(usize, usize, Node<'t>)>,
    /// What each declarator or declaration holds, by its node.
    held: HashMap<usize, Vec<Held>>,
    names: HashSet<String>,
    /// Each name read as a value or called that the file does not bind, with the symbol that owns it.
    reads: Vec<(usize, Node<'t>)>,
}

impl<'t> Walk<'t, '_> {
    /// Keeps the declaration at `node`, whose own name holds it, as the symbol `row`.
    pub(super) fn keep_declared(&mut self, node: Node<'t>, row: usize) {
        if let Some(name) = field(node, "name") {
            let name = text(self.src, name);
            self.hold(node, [name], Held { row, direct: true });
        }
    }

    fn hold(&mut self, node: Node<'t>, names: impl IntoIterator<Item = String>, held: Held) {
        let values = &mut self.function_values;
        values.names.extend(names);
        values.held.entry(node.id()).or_default().push(held);
    }

    /// Keeps the named function at `node`, the symbol `row`, by the place it is written in, whose
    /// owner is `scope`.
    pub(super) fn keep_function(&mut self, node: Node<'t>, row: usize, scope: usize) {
        if node.kind() != "method_definition" {
            self.keep_declared(node, row);
        }
        match place_of(node, self.typed) {
            Place::Held { declarator, direct } => {
                let names = pattern_names(self.src, field(declarator, "name"));
                self.hold(declarator, names, Held { row, direct });
            }
            Place::Used => self.function_values.written.push((scope, row, node)),
            Place::Elsewhere => {}
        }
    }

    /// Keeps the name at `node`, owned by `scope`, when it is read as a value or called.
    pub(super) fn keep_read(&mut self, node: Node<'t>, scope: usize) {
        if in_value_position(node, self.typed) || is_called(node) {
            self.function_values.reads.push((scope, node));
        }
    }

    /// Writes the `references` edges of the functions met as values, each once for its source and
    /// target and none from a function to itself. `exported` has where each function starts that the
    /// file exports in place, as `exports.f = () => 1` does: an export is no use.
    pub(super) fn write_function_values(&mut self, exported: &HashSet<usize>) {
        let values = std::mem::take(&mut self.function_values);
        let mut uses: Vec<(usize, usize, Node<'t>)> = values
            .written
            .into_iter()
            .filter(|(_, _, node)| !exported.contains(&start(*node)))
            .collect();
        let sharing = self.sharing_a_line();
        for (scope, node) in values.reads {
            let name = text(self.src, node);
            if !values.names.contains(&name) {
                continue;
            }
            let called = is_called(node);
            let held = binding(node, &name, self.src).and_then(|(_, by)| values.held.get(&by.id()));
            for each in held.into_iter().flatten() {
                // A call of the function itself has its own edge, when its name and line prove it.
                if !(called && each.direct) || sharing.contains(&each.row) {
                    uses.push((scope, each.row, node));
                }
            }
        }
        let mut seen = HashSet::new();
        for (src, target, at) in uses {
            if src == target || !seen.insert((src, target)) {
                continue;
            }
            let dst_name = self.out.symbols()[target].qualified_name.clone();
            self.out.push_edge(ExtractedEdge {
                src,
                kind: VALUE_REFERENCE.to_string(),
                dst_name,
                line: line(at),
                pos: Some(start(at)),
                target: Some(target),
                ..Default::default()
            });
        }
    }

    /// The functions that share their name and first line with another a bare name may call, as both
    /// of `let f = () => 1; f = () => 2;`. A call finds a local function by those two, so a call of
    /// one of these is left unresolved.
    fn sharing_a_line(&self) -> HashSet<usize> {
        let mut by_line: HashMap<(&str, u32), Vec<usize>> = HashMap::new();
        for (row, symbol) in self.out.symbols().iter().enumerate() {
            let callable = symbol.kind == labels::FUNCTION || symbol.kind == labels::TYPE;
            if callable && symbol.reach.as_deref() != Some("member") {
                let key = (symbol.qualified_name.as_str(), symbol.start_line);
                by_line.entry(key).or_default().push(row);
            }
        }
        let shared = by_line.into_values().filter(|rows| rows.len() > 1);
        shared.flatten().collect()
    }
}

/// Whether a name is what a call or a `new` calls.
fn is_called(name: Node<'_>) -> bool {
    name.parent().is_some_and(|p| match p.kind() {
        "call_expression" => is_field(p, "function", name),
        "new_expression" => is_field(p, "constructor", name),
        _ => false,
    })
}
