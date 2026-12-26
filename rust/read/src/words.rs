//! The words of a text for the search tables, in any script, and a search query's words with the
//! stopwords left out (`STOPWORDS` in src/languages/kit.ts).

use regex::Regex;
use std::sync::LazyLock;

/// Words too common to search by: `STOPWORDS` in src/languages/kit.ts.
const STOPWORDS: &[&str] = &[
    "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "by", "is", "are", "was",
    "were", "be", "been", "when", "where", "what", "which", "who", "how", "why", "does", "do",
    "did", "it", "its", "this", "that", "these", "those", "from", "as", "at", "into", "per", "not",
    "no", "than", "then", "there", "their", "them", "our", "we", "you", "i", "set", "get",
];

/// Whether `c` is part of a word, in any script: a letter, a digit, or a mark on the letter before it,
/// such as an accent written apart or a vowel sign.
fn in_word(previous: Option<char>, c: char) -> bool {
    static MARK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\p{M}$").expect("a valid pattern"));
    if c.is_ascii() {
        return c.is_ascii_alphanumeric();
    }
    c.is_alphanumeric()
        || (previous.is_some_and(|p| !p.is_ascii() || p.is_ascii_alphanumeric())
            && MARK.is_match(c.encode_utf8(&mut [0; 4])))
}

/// Whether a word starts at `c`, `previous` the character before it: after a character that is in no
/// word, and at a capital after a lower-case letter or a digit, as camelCase is written.
pub fn starts_word(previous: Option<char>, c: char) -> bool {
    let Some(before) = previous else {
        return in_word(None, c);
    };
    in_word(previous, c)
        && (!in_word(Some('a'), before)
            || (c.is_uppercase() && (before.is_lowercase() || before.is_numeric())))
}

/// Whether a word is long enough to search by: two characters, or one of a script with no capitals,
/// where a letter can be a word, as 订 is.
pub fn is_long(word: &str) -> bool {
    word.chars().count() > 1
        || word
            .chars()
            .any(|c| c.is_alphabetic() && !c.is_lowercase() && !c.is_uppercase())
}

/// The words of a text, for the search tables: camelCase split (`starts_word`), every run of
/// characters that are in no word made one space, lower case, trimmed.
pub fn split_words(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 8);
    let mut previous = None;
    for c in text.chars() {
        if in_word(previous, c) {
            if starts_word(previous, c) && !out.is_empty() {
                out.push(' ');
            }
            out.extend(c.to_lowercase());
        }
        previous = Some(c);
    }
    out
}

/// Whether a word is too common to search by.
pub fn is_stopword(word: &str) -> bool {
    STOPWORDS.contains(&word)
}

/// `queryWords`: the query's words that are long enough (`is_long`) and not stopwords, each once, in order.
pub fn query_words(query: &str) -> Vec<String> {
    let mut words: Vec<String> = Vec::new();
    for word in split_words(query).split(' ') {
        if is_long(word) && !is_stopword(word) && !words.iter().any(|w| w == word) {
            words.push(word.to_string());
        }
    }
    words
}

#[cfg(test)]
mod tests {
    use super::{query_words, split_words};

    #[test]
    fn split_words_splits_camel_case_and_punctuation() {
        assert_eq!(split_words("parseHTTPRequest"), "parse httprequest");
        assert_eq!(split_words("a1B2C"), "a1 b2 c");
        assert_eq!(split_words("  snake_case--name  "), "snake case name");
        assert_eq!(split_words("café au lait"), "café au lait");
        assert_eq!(split_words("___"), "");
        assert_eq!(
            split_words("处理订单，обработатьЗаказ2"),
            "处理订单 обработать заказ2"
        );
        // An accent written apart and a vowel sign stay in their word.
        assert_eq!(split_words("u\u{308}ber नमस्ते"), "u\u{308}ber नमस्ते");
    }

    #[test]
    fn query_words_drop_stopwords_short_words_and_repeats() {
        assert_eq!(
            query_words("how does the graphStore open a Graph"),
            ["graph", "store", "open"]
        );
        assert_eq!(query_words("the and of"), Vec::<String>::new());
        assert_eq!(query_words("x y é"), Vec::<String>::new());
        assert_eq!(query_words("订 über"), ["订", "über"]);
        assert_eq!(query_words(""), Vec::<String>::new());
    }
}
