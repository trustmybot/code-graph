//! GitHub Linguist's language list and its rules for telling languages apart, the Rust twin of
//! src/linguist (table.ts, gitattributes.ts, index.ts): read once, from the same unedited data files
//! in src/linguist/data, which the build puts into the binary. The read side's not-read note and the
//! build's file choice both name a file's language through this crate, so the workspace loads
//! Linguist's data in one place.
mod gitattributes;
mod interpreter;
mod js_regex;
mod table;
mod text;

pub use gitattributes::{
    AttributeValue, Attributes, GITATTRIBUTES, GitAttributes, LINGUIST_ATTRIBUTES, attribute_flag,
};
pub use interpreter::interpreter_of;
pub use table::{HEURISTICS_CONSIDER, Language, Linguist, LinguistTexts, extensions_of};
pub use text::{base_name, js_lowercase, utf16_prefix};

use std::sync::LazyLock;

const LANGUAGES_YML: &str = include_str!("../../../src/linguist/data/languages.yml");
const HEURISTICS_YML: &str = include_str!("../../../src/linguist/data/heuristics.yml");
const GENERIC_YML: &str = include_str!("../../../src/linguist/data/generic.yml");

static TABLE: LazyLock<Result<Linguist, String>> = LazyLock::new(|| {
    Linguist::new(&LinguistTexts {
        languages: LANGUAGES_YML,
        heuristics: HEURISTICS_YML,
        generic: GENERIC_YML,
    })
});

/// `linguist()` of src/linguist/index.ts: Linguist's list, read once, at the first use. Refused, in
/// the words of the TypeScript, when a data file cannot be read.
pub fn linguist() -> Result<&'static Linguist, String> {
    TABLE.as_ref().map_err(Clone::clone)
}

#[cfg(test)]
mod tests {
    use super::linguist;

    #[test]
    fn the_carried_data_is_read() {
        let table = linguist().unwrap();
        assert!(table.languages().len() > 500);
        assert_eq!(table.language("Go").unwrap().kind, "programming");
    }
}
