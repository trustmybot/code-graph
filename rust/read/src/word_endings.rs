//! The other endings of a query's word: "closing" is also searched as close, closes and closed, so a
//! word finds what is named or described with another form of it. English inflections only (a plural,
//! a verb's -s, -ed and -ing), by the spelling rules that make them; no word list, so a form no text
//! holds is made too, and matches nothing.
use crate::words::is_stopword;

/// The fewest letters left of a word whose -ed or -ing is taken off: "used" is no form of "us".
const BASE_MIN: usize = 3;

fn is_vowel(c: u8) -> bool {
    matches!(c, b'a' | b'e' | b'i' | b'o' | b'u')
}

/// Whether a syllable is left: "string" is no form of "str".
fn has_vowel(word: &str) -> bool {
    word.bytes().any(|c| is_vowel(c) || c == b'y')
}

/// Whether the word ends in a consonant and `last`.
fn ends_after_consonant(word: &str, last: u8) -> bool {
    matches!(word.as_bytes(), [.., before, end] if *end == last && !is_vowel(*before))
}

/// The word less the second of two equal consonants at its end: "logg" of "logged" gives "log". Two
/// s or z are the word's own, as in "pass".
fn undoubled(word: &str) -> Option<&str> {
    match word.as_bytes() {
        [.., a, b] if a == b && !is_vowel(*b) && !matches!(b, b's' | b'z') => {
            Some(&word[..word.len() - 1])
        }
        _ => None,
    }
}

/// Whether the word ends in one consonant after one vowel, so its last letter may be doubled before
/// -ed and -ing, as in "map".
fn may_double(word: &str) -> bool {
    let bytes = word.as_bytes();
    let n = bytes.len();
    n >= 3
        && !is_vowel(bytes[n - 1])
        && !matches!(bytes[n - 1], b'w' | b'x' | b'y' | b's' | b'z')
        && is_vowel(bytes[n - 2])
        && !is_vowel(bytes[n - 3])
}

/// Adds to `out` the words `word` may be a form of, itself among them. Which one it is cannot be told
/// without a word list ("caches" is of "cache", "matches" of "match"), so each is given.
fn add_bases(word: &str, out: &mut Vec<String>) {
    let mut add = |base: &str, least: usize| {
        if base.len() >= least && has_vowel(base) && !out.iter().any(|known| known == base) {
            out.push(base.to_string());
            true
        } else {
            false
        }
    };
    add(word, 0);
    if let Some(root) = word.strip_suffix("ies").or(word.strip_suffix("ied")) {
        add(&format!("{root}y"), BASE_MIN);
    }
    for ending in ["ed", "ing"] {
        let Some(root) = word.strip_suffix(ending) else {
            continue;
        };
        if !has_vowel(root) {
            continue;
        }
        add(root, BASE_MIN);
        add(&format!("{root}e"), BASE_MIN);
        if let Some(single) = undoubled(root) {
            add(single, BASE_MIN);
        }
    }
    if let Some(root) = word.strip_suffix("es")
        && (root.ends_with(['s', 'x', 'z', 'o']) || root.ends_with("ch") || root.ends_with("sh"))
    {
        add(root, BASE_MIN);
    }
    // A plural may be of a word in -ing, as "mappings" is.
    if let Some(root) = word.strip_suffix('s')
        && !root.ends_with('s')
        && add(root, 2)
        && root.ends_with("ing")
    {
        add_bases(root, out);
    }
}

/// Adds the forms of a base word to `out`.
fn add_forms(base: &str, out: &mut Vec<String>) {
    let mut add = |form: String| {
        if !out.contains(&form) {
            out.push(form);
        }
    };
    add(base.to_string());
    add(format!("{base}s"));
    // What -ed and -ing are added to: "clos", "cop" with an i, "match", or "map" and "mapp".
    let mut roots = vec![base.to_string()];
    if let Some(root) = base.strip_suffix('e') {
        roots = vec![root.to_string()];
        add(format!("{root}ed"));
    } else if ends_after_consonant(base, b'y') {
        let root = &base[..base.len() - 1];
        add(format!("{root}ies"));
        add(format!("{root}ied"));
    } else {
        if may_double(base) {
            roots.push(format!("{base}{}", &base[base.len() - 1..]));
        }
        add(format!("{base}es"));
        for root in &roots {
            add(format!("{root}ed"));
        }
    }
    for root in &roots {
        add(format!("{root}ing"));
        add(format!("{root}ings"));
    }
}

/// The other forms of a word of a query that a search by the word's start does not find already, a
/// word too common to search by left out.
pub fn other_endings(word: &str) -> Vec<String> {
    let mut bases = Vec::new();
    add_bases(word, &mut bases);
    let mut forms = Vec::new();
    for base in &bases {
        add_forms(base, &mut forms);
    }
    forms.retain(|form| !form.starts_with(word) && !is_stopword(form));
    forms
}

#[cfg(test)]
mod tests {
    use super::other_endings;

    /// Whether a search for `query` finds a text that holds `held` alone: by its start or an ending.
    fn finds(query: &str, held: &str) -> bool {
        held.starts_with(query) || other_endings(query).iter().any(|form| form == held)
    }

    #[test]
    fn the_endings_of_one_word_find_each_other() {
        for family in [
            &["close", "closes", "closed", "closing"][..],
            &["parse", "parses", "parsed", "parsing"],
            &["match", "matches", "matched", "matching"],
            &["map", "maps", "mapped", "mapping", "mappings"],
            &["copy", "copies", "copied", "copying"],
            &["call", "calls", "called", "calling"],
            &["pass", "passes", "passed", "passing"],
            &["cache", "caches", "cached", "caching"],
            &["alias", "aliases", "aliased"],
            &["key", "keys", "keyed"],
            &["add", "adds", "added", "adding"],
            &["id", "ids"],
        ] {
            for query in family {
                for held in family {
                    assert!(finds(query, held), "{query} should find {held}");
                }
            }
        }
    }

    #[test]
    fn a_word_does_not_find_one_it_only_looks_like_a_form_of() {
        for (query, held) in [
            ("string", "str"),
            ("class", "clas"),
            ("used", "us"),
            ("pass", "pas"),
            ("closing", "closure"),
            ("user", "use"),
            ("number", "numb"),
        ] {
            assert!(!finds(query, held), "{query} should not find {held}");
        }
    }

    #[test]
    fn an_ending_never_makes_a_word_too_common_to_search_by() {
        // "set" is a stopword of a query, so "settings" does not bring it back.
        assert!(!other_endings("settings").iter().any(|form| form == "set"));
        assert!(
            other_endings("settings")
                .iter()
                .any(|form| form == "setting")
        );
    }

    #[test]
    fn a_word_typed_in_part_or_with_no_ending_is_left_as_it_is() {
        for word in ["organiza", "v2", "x86", "a1"] {
            assert!(finds(word, &format!("{word}tion")));
            assert!(other_endings(word).iter().all(|form| form != word));
        }
    }
}
