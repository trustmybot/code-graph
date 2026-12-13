//! Rust's keywords (src/languages/rust/keywords.ts), read from that file itself, for the words of a
//! macro's input, which the parser reads as tokens: both halves hold the same list.
use std::collections::HashSet;
use std::sync::LazyLock;

use tree_sitter::Node;

use crate::tree16::Source16;

/// The text of src/languages/rust/keywords.ts.
const SOURCE: &str = include_str!("../../../../src/languages/rust/keywords.ts");

/// `RUST_KEYWORDS`: Rust's strict and reserved keywords, and `_`.
pub static RUST_KEYWORDS: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| keyword_names().into_iter().collect());

/// The quoted words of `RUST_KEYWORDS = new Set([ … ])` in keywords.ts, in the order written, its
/// comment lines skipped.
pub fn keyword_names() -> Vec<&'static str> {
    let list = SOURCE
        .split_once("RUST_KEYWORDS: ReadonlySet<string> = new Set([")
        .and_then(|(_, rest)| rest.split_once("]);"))
        .map(|(list, _)| list)
        .expect("src/languages/rust/keywords.ts holds RUST_KEYWORDS as new Set([ … ])");
    list.lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .flat_map(|line| line.split('\'').skip(1).step_by(2))
        .collect()
}

/// `isNameToken`: a word of a token tree that is a name, an identifier, or a word the parser makes
/// a keyword that is none of Rust's.
pub fn is_name_token(token: Node<'_>, src: &Source16) -> bool {
    if token.kind() == "identifier" {
        return true;
    }
    if token.child_count() != 0 {
        return false;
    }
    let text = src.text(token);
    token.kind() == text && is_word(&text) && !RUST_KEYWORDS.contains(text.as_str())
}

/// `/^[A-Za-z_][A-Za-z0-9_]*$/`.
fn is_word(text: &str) -> bool {
    let mut chars = text.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

#[cfg(test)]
mod tests {
    use super::{RUST_KEYWORDS, keyword_names};

    #[test]
    fn the_keywords_are_read_from_keywords_ts() {
        let names = keyword_names();
        assert_eq!(names.first(), Some(&"as"));
        assert_eq!(names.last(), Some(&"_"));
        for word in ["fn", "Self", "self", "dyn", "gen", "try"] {
            assert!(RUST_KEYWORDS.contains(word), "{word}");
        }
        for word in ["union", "default", "macro_rules", ""] {
            assert!(!RUST_KEYWORDS.contains(word), "{word}");
        }
    }
}
