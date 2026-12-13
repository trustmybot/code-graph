//! The global values of the TypeScript compiler's default library, each with the callable members
//! it declares (src/languages/typescript/globals.ts), read from that file itself, which
//! globals.gen.ts writes: both halves hold the same list.
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// The text of src/languages/typescript/globals.ts.
const SOURCE: &str = include_str!("../../../../src/languages/typescript/globals.ts");

/// `GLOBALS`: each global value with the set of its callable members.
pub static GLOBALS: LazyLock<HashMap<&'static str, HashSet<&'static str>>> = LazyLock::new(|| {
    entries()
        .into_iter()
        .map(|(name, members)| (name, members.into_iter().collect()))
        .collect()
});

/// The entries of `ENTRIES` in the order globals.ts writes them: each line `  ["Name", "a b c"],`.
pub fn entries() -> Vec<(&'static str, Vec<&'static str>)> {
    let list: Vec<_> = SOURCE
        .lines()
        .filter_map(|line| line.strip_prefix("  [\"")?.strip_suffix("\"],"))
        .filter_map(|entry| entry.split_once("\", \""))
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
        !list.is_empty(),
        "src/languages/typescript/globals.ts holds ENTRIES as [\"Name\", \"members\"] lines"
    );
    list
}

#[cfg(test)]
mod tests {
    use super::GLOBALS;

    #[test]
    fn the_default_library_has_its_globals_and_members() {
        assert!(GLOBALS["Math"].contains("max"));
        assert!(GLOBALS["JSON"].contains("stringify"));
        assert!(GLOBALS.contains_key("console"));
        assert!(!GLOBALS.contains_key("notAGlobal"));
    }
}
