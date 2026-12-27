//! SQL passed through a function of the repo (src/languages/sql/README.md, "SQL in strings", rule 6):
//! the parameters a function hands unchanged to a database call, and the call a string is passed to.
use std::collections::{BTreeMap, HashMap};

use tree_sitter::Node;

use super::scope::{Local, binding, pattern_names};
use super::{
    TS_SQL_CALLS, called_name, callee_of, field, named, sql_arguments, string_expression, text,
    unwrapped,
};
use crate::contract::{ArgumentPlace, PassedString};
use crate::sql::{SQL_ARGUMENT_NAMES, names_sql};
use crate::tree16::{Source16, descendants_of_type, start};

/// The names of TS_SQL_CALLS much else is called by too, a map's `get` or a pattern's `exec`: one
/// takes a parameter as SQL only when the parameter's name says SQL.
const SHARED_NAMES: [&str; 6] = ["exec", "raw", "run", "all", "get", "each"];

/// The expressions that give a name another value.
const CHANGES: [&str; 4] = [
    "assignment_expression",
    "augmented_assignment_expression",
    "update_expression",
    "for_in_statement",
];

/// The arguments that hand a database call its SQL, `{ sql }` read as `{ sql: sql }`.
fn handed<'t>(call: Node<'t>, name: &str, src: &Source16) -> Vec<Node<'t>> {
    let mut all = sql_arguments(call, src);
    let object = field(call, "arguments")
        .filter(|a| a.kind() == "arguments" && TS_SQL_CALLS.contains(&name))
        .and_then(|a| named(a).into_iter().find(|a| a.kind() != "comment"))
        .filter(|a| a.kind() == "object");
    all.extend(
        object
            .map(named)
            .unwrap_or_default()
            .into_iter()
            .filter(|p| {
                p.kind() == "shorthand_property_identifier"
                    && SQL_ARGUMENT_NAMES.contains(&text(src, *p).as_str())
            }),
    );
    all
}

/// Whether `function` gives the parameter `name` another value anywhere in it.
fn changes(function: Node<'_>, name: &str, src: &Source16) -> bool {
    descendants_of_type(function, &CHANGES)
        .into_iter()
        .any(|n| {
            let target = field(n, "left").or_else(|| field(n, "argument"));
            pattern_names(src, unwrapped(target))
                .iter()
                .any(|t| t == name)
        })
}

/// The place of the parameter `name` in the parameters `list`, when it is written as a plain name.
fn place_of(list: Node<'_>, name: &str, src: &Source16) -> Option<ArgumentPlace> {
    let plain =
        |n: Option<Node<'_>>| n.is_some_and(|n| n.kind() == "identifier" && text(src, n) == name);
    let at = if list.kind() == "identifier" {
        plain(Some(list)).then_some(0)
    } else {
        named(list)
            .into_iter()
            .filter(|p| {
                p.kind() != "comment" && field(*p, "pattern").is_none_or(|p| p.kind() != "this")
            })
            .position(|p| match p.kind() {
                "required_parameter" | "optional_parameter" => plain(field(p, "pattern")),
                "assignment_pattern" => plain(field(p, "left")),
                _ => plain(Some(p)),
            })
    };
    at.map(|at| ArgumentPlace {
        at: Some(at),
        name: None,
    })
}

/// The functions of the file that hand a parameter unchanged to a database call as its SQL, each by
/// where it starts, with those parameters.
pub fn sql_params(root: Node<'_>, src: &Source16) -> BTreeMap<usize, Vec<ArgumentPlace>> {
    let mut all: BTreeMap<usize, Vec<ArgumentPlace>> = BTreeMap::new();
    let mut changed: HashMap<(usize, String), bool> = HashMap::new();
    for call in descendants_of_type(root, &["call_expression"]) {
        let Some(called) = called_name(call, src) else {
            continue;
        };
        let shared = SHARED_NAMES.contains(&called.as_str());
        for argument in handed(call, &called, src) {
            let Some(argument) = unwrapped(Some(argument))
                .filter(|a| matches!(a.kind(), "identifier" | "shorthand_property_identifier"))
            else {
                continue;
            };
            let name = text(src, argument);
            if shared && !names_sql(&name) {
                continue;
            }
            let Some((Local::Value, list)) = binding(argument, &name, src) else {
                continue;
            };
            let Some(function) = list.parent().filter(|f| {
                [field(*f, "parameters"), field(*f, "parameter")].contains(&Some(list))
            }) else {
                continue;
            };
            let Some(place) = place_of(list, &name, src) else {
                continue;
            };
            let changed = *changed
                .entry((function.id(), name.clone()))
                .or_insert_with(|| changes(function, &name, src));
            let own = all.entry(start(function)).or_default();
            if !changed && !own.contains(&place) {
                own.push(place);
            }
        }
    }
    all.retain(|_, params| !params.is_empty());
    all
}

/// The call the string at `node` is an argument of, and its place there; `None` when a spread before
/// it hides the place, or the call names nothing.
pub fn passed_string(node: Node<'_>, typed: bool) -> Option<PassedString> {
    let value = string_expression(node);
    let arguments = value.parent().filter(|p| p.kind() == "arguments")?;
    let call = arguments
        .parent()
        .filter(|c| c.kind() == "call_expression")?;
    let callee = callee_of(call, typed)?;
    let name = match callee.kind() {
        "identifier" => callee,
        "member_expression" => field(callee, "property")?,
        _ => return None,
    };
    let before: Vec<Node<'_>> = named(arguments)
        .into_iter()
        .filter(|a| a.kind() != "comment")
        .take_while(|a| *a != value)
        .collect();
    if before.iter().any(|a| a.kind() == "spread_element") {
        return None;
    }
    Some(PassedString {
        call: start(name),
        place: ArgumentPlace {
            at: Some(before.len()),
            name: None,
        },
    })
}
