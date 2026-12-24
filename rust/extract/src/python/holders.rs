//! The default values a file writes for the holders a call may call: a function's parameters and a
//! class's attributes, read from the tree alone. What a default names is `Py::held_default`'s.
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use super::scopes::{field_text, names_bound_once, param_name};
use super::{
    assignment_targets, assignments_in, first_parameter, unparenthesized, written_attributes,
};
use crate::tree16::{Source16, named};

/// The value each name is given.
pub type Defaults<'t> = HashMap<String, Node<'t>>;

/// The default of each parameter of a function or a lambda that nothing in it binds again.
pub fn parameter_defaults<'t>(function: Node<'t>, src: &Source16) -> Defaults<'t> {
    let parameters = function.child_by_field_name("parameters");
    let mut defaults: Defaults<'t> = parameters
        .map(named)
        .unwrap_or_default()
        .into_iter()
        .filter(|p| matches!(p.kind(), "default_parameter" | "typed_default_parameter"))
        .filter_map(|p| Some((param_name(p, src)?, p.child_by_field_name("value")?)))
        .collect();
    if !defaults.is_empty() {
        let once = names_bound_once(function, src);
        defaults.retain(|name, _| once.contains(name));
    }
    defaults
}

/// What a class gives its attributes, before any other method runs.
#[derive(Default)]
pub struct AttributeDefaults<'t> {
    /// The value of each name the class's body binds once, by a plain assignment.
    on_class: Defaults<'t>,
    /// What `__init__` stores in each attribute: None when it is not one plain assignment, or when
    /// the class has a method of that name.
    on_instance: HashMap<String, Option<Node<'t>>>,
}

impl<'t> AttributeDefaults<'t> {
    /// The value `name` has when it is read on the class, or on an instance, whose own attribute
    /// hides the class's.
    pub fn get(&self, name: &str, on_instance: bool) -> Option<Node<'t>> {
        let stored = on_instance.then(|| self.on_instance.get(name)).flatten();
        match stored {
            Some(value) => *value,
            None => self.on_class.get(name).copied(),
        }
    }
}

/// The defaults of a class's attributes. `is_stub` says which definitions are `@overload` stubs.
pub fn attribute_defaults<'t>(
    class: Node<'t>,
    src: &Source16,
    is_stub: &dyn Fn(Node<'_>) -> bool,
) -> AttributeDefaults<'t> {
    let mut defaults = AttributeDefaults::default();
    let Some(body) = class.child_by_field_name("body") else {
        return defaults;
    };
    let (mut assignments, mut methods) = (Vec::new(), Vec::new());
    assignments_in(body, &mut assignments, &mut methods);
    methods.retain(|m| !is_stub(*m));
    let once = names_bound_once(class, src);
    for a in assignments {
        for (target, value) in plain_targets(a) {
            let name = src.text(target);
            if target.kind() == "identifier" && once.contains(&name) {
                defaults.on_class.insert(name, value);
            }
        }
    }
    let name_of = |m: &Node<'_>| field_text(*m, "name", src);
    let names: HashSet<String> = methods.iter().filter_map(name_of).collect();
    for init in methods
        .iter()
        .filter(|m| name_of(m).as_deref() == Some("__init__"))
    {
        let (Some(receiver), Some(body)) = (
            first_parameter(*init, src),
            init.child_by_field_name("body"),
        ) else {
            continue;
        };
        let (mut stores, mut nested) = (Vec::new(), Vec::new());
        assignments_in(body, &mut stores, &mut nested);
        for a in stores {
            let plain = plain_targets(a);
            let mut written = Vec::new();
            for target in assignment_targets(a).0 {
                written_attributes(Some(target), &mut written);
            }
            for attribute in written {
                if field_text(attribute, "object", src).as_ref() != Some(&receiver) {
                    continue;
                }
                let Some(name) = field_text(attribute, "attribute", src) else {
                    continue;
                };
                let value = plain
                    .iter()
                    .find(|(target, _)| *target == attribute)
                    .map(|(_, value)| *value)
                    .filter(|_| !names.contains(&name));
                defaults
                    .on_instance
                    .entry(name)
                    .and_modify(|stored| *stored = None)
                    .or_insert(value);
            }
        }
    }
    defaults
}

/// Each target an assignment gives its whole value, with that value: none for `+=`, for an
/// annotation alone and for a target inside a tuple or a list.
fn plain_targets(assignment: Node<'_>) -> Vec<(Node<'_>, Node<'_>)> {
    let (targets, value) = assignment_targets(assignment);
    let Some(value) = value.filter(|_| assignment.kind() == "assignment") else {
        return Vec::new();
    };
    targets
        .into_iter()
        .filter_map(|target| Some((unparenthesized(Some(target))?, value)))
        .collect()
}
