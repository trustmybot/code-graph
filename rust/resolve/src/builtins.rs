//! The methods a value of a JavaScript built-in type has, for name-based resolution of TypeScript
//! and JavaScript: a call of one on a local or a parameter goes to the runtime, not the repo, so its
//! state is external, as a call of a global such as `JSON.parse` is. The globals and their own
//! (static) members are src/languages/typescript/globals.ts's; the members their values have are
//! builtins.txt's, generated from the TypeScript compiler's default library by
//! tests/unit/native/builtins-list.test.ts, never written by hand.
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// Each built-in type with the set of its values' methods, read from builtins.txt.
static METHODS: LazyLock<HashMap<&'static str, HashSet<&'static str>>> = LazyLock::new(|| {
    include_str!("builtins.txt")
        .lines()
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            Some((words.next()?, words.collect()))
        })
        .collect()
});

/// Whether a value of the built-in type `type_name` has the method `method`.
pub fn has_method(type_name: &str, method: &str) -> bool {
    METHODS.get(type_name).is_some_and(|m| m.contains(method))
}

/// The built-in type a call's receiver, as the extractor writes it, is known to be: a type it is
/// annotated with (`Map<string, number>` is `Map`), or a literal of one (a string, a template, an
/// array, a regular expression, a number) or `String(...)`. None for any other receiver.
pub fn type_of_receiver(receiver: &str) -> Option<&'static str> {
    let receiver = receiver.trim();
    let first = receiver.chars().next()?;
    let literal = match first {
        '"' | '\'' | '`' => Some("String"),
        '[' => Some("Array"),
        '/' if receiver.len() > 1 && !receiver.starts_with("//") => Some("RegExp"),
        '0'..='9'
            if receiver
                .chars()
                .all(|c| c.is_ascii_digit() || c == '.' || c == '_') =>
        {
            Some("Number")
        }
        _ if receiver.starts_with("String(") && receiver.ends_with(')') => Some("String"),
        _ => None,
    };
    if literal.is_some() {
        return literal;
    }
    let name = receiver.split('<').next().unwrap_or("").trim();
    METHODS.get_key_value(name).map(|(name, _)| *name)
}

/// Whether `path` is a TypeScript or JavaScript file, whose calls these methods are of.
pub fn is_script(path: &str) -> bool {
    const ENDINGS: [&str; 8] = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
    ENDINGS.iter().any(|ending| path.ends_with(ending))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_in_types_have_their_prototype_methods() {
        assert!(has_method("Map", "get"));
        assert!(has_method("Set", "add"));
        assert!(has_method("Array", "push"));
        assert!(has_method("Uint8Array", "subarray"));
        assert!(has_method("Uint8Array", "map"));
        assert!(has_method("Promise", "then"));
        assert!(!has_method("Map", "push"));
        assert!(!has_method("Database", "query"));
        assert_eq!(type_of_receiver("Map<string, number>"), Some("Map"));
        assert_eq!(type_of_receiver("\"a\""), Some("String"));
        assert_eq!(type_of_receiver("[1, 2]"), Some("Array"));
        assert_eq!(type_of_receiver("seen"), None);
        assert_eq!(type_of_receiver("Database"), None);
        assert!(is_script("src/a.ts") && is_script("b.mjs") && !is_script("c.py"));
    }
}
