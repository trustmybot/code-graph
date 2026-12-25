//! The inputs that were renamed. A call, a command or a library option with an old name is read as
//! if it gave the new one; the usage texts, the schemas and the descriptions name the new ones alone.
use serde_json::{Map, Value};

/// Each renamed input as the MCP tools spell it: its old name and its new one. The command line
/// spells it with hyphens, the TypeScript library in camel case.
const OLD_NAMES: [(&str, &str); 4] = [
    ("from_lane", "from_code_type"),
    ("to_lane", "to_code_type"),
    ("may", "include_possible"),
    ("placements", "symbols"),
];

fn hyphenated(name: &str) -> String {
    name.replace('_', "-")
}

fn camel_case(name: &str) -> String {
    let mut words = name.split('_');
    let first = words.next().unwrap_or_default().to_string();
    words.fold(first, |out, word| {
        out + &word[..1].to_uppercase() + &word[1..]
    })
}

fn new_name(name: &str, spelling: fn(&str) -> String) -> Option<String> {
    OLD_NAMES
        .iter()
        .find(|(old, _)| spelling(old) == name)
        .map(|(_, new)| spelling(new))
}

/// The new name of the command line's option `--name`, when `name` is an old one.
pub fn new_option_name(name: &str) -> Option<String> {
    new_name(name, hyphenated)
}

/// Why an input given by its new name and its old one is refused.
pub fn both_given(new: &str, old: &str) -> String {
    format!("{new} and {old} are the same input, {old} being its old name; give {new} alone")
}

/// The names of a library call's options, each old one replaced by its new one.
pub fn new_library_names(given: &[String]) -> Result<Vec<String>, String> {
    given
        .iter()
        .map(|name| match new_name(name, camel_case) {
            Some(new) if given.contains(&new) => Err(both_given(&new, name)),
            Some(new) => Ok(new),
            None => Ok(name.clone()),
        })
        .collect()
}

/// The input of a tool that takes `properties`, each old name of one of them replaced by the new one.
pub fn with_new_names(
    given: &Map<String, Value>,
    properties: &Map<String, Value>,
) -> Result<Map<String, Value>, String> {
    given
        .iter()
        .map(|(name, value)| {
            let new = new_name(name, str::to_string).filter(|new| properties.contains_key(new));
            match new {
                Some(new) if given.contains_key(&new) => Err(both_given(&new, name)),
                Some(new) => Ok((new, value.clone())),
                None => Ok((name.clone(), value.clone())),
            }
        })
        .collect()
}
