//! The names of Python's `builtins` module, each with its callable attributes
//! (src/languages/python/builtins.ts), read from that file itself, which builtins.gen.ts writes
//! from Python: both halves hold the same lists.
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// The text of src/languages/python/builtins.ts.
const SOURCE: &str = include_str!("../../../../src/languages/python/builtins.ts");

/// `BUILTINS`: each name of `builtins`, with the attributes of it that can be called.
pub static BUILTINS: LazyLock<HashMap<&'static str, HashSet<&'static str>>> = LazyLock::new(|| {
    entries()
        .into_iter()
        .map(|(name, members)| (name, members.into_iter().collect()))
        .collect()
});

/// The `["name", "members"]` rows of `ENTRIES` in the file's text, in the order written, each
/// member list split at its blanks.
pub fn entries() -> Vec<(&'static str, Vec<&'static str>)> {
    let rows: Vec<_> = SOURCE
        .lines()
        .filter_map(|line| line.trim().strip_prefix("[\""))
        .filter_map(|row| row.strip_suffix("\"],"))
        .filter_map(|row| row.split_once("\", \""))
        .map(|(name, members)| {
            let members = if members.is_empty() {
                Vec::new()
            } else {
                members.split(' ').collect()
            };
            (name, members)
        })
        .collect();
    assert!(
        !rows.is_empty(),
        "src/languages/python/builtins.ts holds ENTRIES as [\"name\", \"members\"] rows"
    );
    rows
}

#[cfg(test)]
mod tests {
    use super::BUILTINS;

    #[test]
    fn the_builtins_module_has_its_names_and_their_callables() {
        for name in ["len", "print", "str", "ValueError", "None"] {
            assert!(BUILTINS.contains_key(name), "{name}");
        }
        assert!(BUILTINS["str"].contains("join"));
        assert!(!BUILTINS["len"].contains("join"));
        assert!(!BUILTINS.contains_key(""));
    }
}
