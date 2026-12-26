//! SQL passed through a function of the repo (src/languages/sql/README.md, "SQL in strings", rule 6):
//! the parameters a function hands unchanged to a database call, and the call a string is passed to.
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use super::scopes::{Binding, field_text, names_bound_once, param_name};
use super::{Py, called_name, is_decorated, is_sql_call, sql_arguments, string_expression};
use crate::contract::{ArgumentPlace, PassedString};
use crate::sql::names_sql;
use crate::tree16::{Source16, descendants_of_type, named, start};

/// The names of PYTHON_SQL_CALLS much else is called by too: one takes a parameter as SQL only when
/// the parameter's name says SQL.
const SHARED_NAMES: [&str; 2] = ["raw", "text"];

/// Whether a function is a method that a call gives its first argument by the object it is called on.
fn takes_receiver(function: Node<'_>, src: &Source16) -> bool {
    let statement = function
        .parent()
        .filter(|p| p.kind() == "decorated_definition")
        .unwrap_or(function);
    let in_class = statement
        .parent()
        .and_then(|block| block.parent())
        .is_some_and(|c| c.kind() == "class_definition");
    in_class && !is_decorated(function, "staticmethod", src)
}

/// The ways a call may give `function` its parameter `name`; `None` when it takes several arguments,
/// `*args`, or is the object a method is called on.
fn place_of(function: Node<'_>, name: &str, src: &Source16) -> Option<ArgumentPlace> {
    let list: Vec<Node<'_>> = function
        .child_by_field_name("parameters")
        .map(named)?
        .into_iter()
        .filter(|p| p.kind() != "comment")
        .collect();
    let splat = |p: Node<'_>| matches!(p.kind(), "list_splat_pattern" | "dictionary_splat_pattern");
    let several = |p: Node<'_>| {
        splat(p) || (p.kind() == "typed_parameter" && named(p).first().is_some_and(|n| splat(*n)))
    };
    // Past a `*` or `*args` a parameter is given by its name alone, and before a `/` by its place.
    let named_from = list
        .iter()
        .position(|p| p.kind() == "keyword_separator" || several(*p))
        .unwrap_or(list.len());
    let unnamed_to = list.iter().position(|p| p.kind() == "positional_separator");
    let found = list
        .iter()
        .position(|p| !several(*p) && param_name(*p, src).as_deref() == Some(name))?;
    let before = list[..found]
        .iter()
        .filter(|p| p.kind() != "positional_separator")
        .count();
    let at = before.checked_sub(usize::from(takes_receiver(function, src)))?;
    Some(ArgumentPlace {
        at: (found < named_from).then_some(at),
        name: unnamed_to
            .is_none_or(|end| found > end)
            .then(|| name.to_string()),
    })
}

/// The functions of the file that hand a parameter unchanged to a database call as its SQL, with
/// those parameters.
pub fn sql_params<'t>(py: &Py<'t>) -> Vec<(Node<'t>, Vec<ArgumentPlace>)> {
    let src = py.src;
    let mut all: Vec<(Node<'t>, Vec<ArgumentPlace>)> = Vec::new();
    let mut at: HashMap<usize, usize> = HashMap::new();
    let mut once: HashMap<usize, HashSet<String>> = HashMap::new();
    for call in descendants_of_type(py.root, &["call"]) {
        if !is_sql_call(call, src) {
            continue;
        }
        let shared = called_name(call, src).is_some_and(|n| SHARED_NAMES.contains(&n.as_str()));
        for argument in sql_arguments(call, src) {
            if argument.kind() != "identifier" {
                continue;
            }
            let name = src.text(argument);
            if shared && !names_sql(&name) {
                continue;
            }
            let Some((Binding::Value, function)) = py.binding_where(true, argument, &name) else {
                continue;
            };
            let unchanged = function.kind() == "function_definition"
                && once
                    .entry(function.id())
                    .or_insert_with(|| names_bound_once(function, src))
                    .contains(&name);
            let Some(place) = place_of(function, &name, src).filter(|_| unchanged) else {
                continue;
            };
            let row = *at.entry(function.id()).or_insert_with(|| {
                all.push((function, Vec::new()));
                all.len() - 1
            });
            if !all[row].1.contains(&place) {
                all[row].1.push(place);
            }
        }
    }
    all
}

/// The call the string at `node` is an argument of, and its place there; `None` when a `*` before it
/// hides the place, or the call names nothing.
pub fn passed_string(node: Node<'_>, src: &Source16) -> Option<PassedString> {
    let value = string_expression(node, src);
    let parent = value.parent()?;
    let keyword = (parent.kind() == "keyword_argument"
        && parent.child_by_field_name("value") == Some(value))
    .then_some(parent);
    let argument = keyword.unwrap_or(value);
    let arguments = argument.parent().filter(|a| a.kind() == "argument_list")?;
    let call = arguments.parent().filter(|c| c.kind() == "call")?;
    let function = call.child_by_field_name("function")?;
    let called = match function.kind() {
        "identifier" => function,
        "attribute" => function.child_by_field_name("attribute")?,
        _ => return None,
    };
    let place = match keyword {
        Some(keyword) => ArgumentPlace {
            at: None,
            name: field_text(keyword, "name", src),
        },
        None => {
            let before: Vec<Node<'_>> = named(arguments)
                .into_iter()
                .filter(|a| a.kind() != "comment")
                .take_while(|a| *a != argument)
                .collect();
            if before.iter().any(|a| a.kind() == "list_splat") {
                return None;
            }
            ArgumentPlace {
                at: Some(before.len()),
                name: None,
            }
        }
    };
    Some(PassedString {
        call: start(called),
        place,
    })
}
