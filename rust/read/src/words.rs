//! The words of a search query: `splitWords` and `STOPWORDS` in src/languages/kit.ts, and the
//! query's words with the stopwords left out.

/// Words too common to search by: `STOPWORDS` in src/languages/kit.ts.
const STOPWORDS: &[&str] = &[
    "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "by", "is", "are", "was",
    "were", "be", "been", "when", "where", "what", "which", "who", "how", "why", "does", "do",
    "did", "it", "its", "this", "that", "these", "those", "from", "as", "at", "into", "per", "not",
    "no", "than", "then", "there", "their", "them", "our", "we", "you", "i", "set", "get",
];

/// `splitWords`: camelCase split at each lower-case letter or digit before a capital, every run of
/// characters other than ASCII letters and digits made one space, lower case, trimmed.
pub fn split_words(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 8);
    let mut previous: Option<char> = None;
    let mut in_gap = false;
    for c in text.chars() {
        if c.is_ascii_alphanumeric() {
            if in_gap {
                out.push(' ');
                in_gap = false;
            } else if c.is_ascii_uppercase()
                && previous.is_some_and(|p| p.is_ascii_lowercase() || p.is_ascii_digit())
            {
                out.push(' ');
            }
            out.push(c.to_ascii_lowercase());
        } else {
            in_gap = true;
        }
        previous = Some(c);
    }
    // A gap at the start would have been one leading space, which trim drops; one at the end likewise.
    out.trim_start().to_string()
}

/// Whether a word is too common to search by.
pub fn is_stopword(word: &str) -> bool {
    STOPWORDS.contains(&word)
}

/// `queryWords`: the query's words longer than one letter and not stopwords, each once, in order.
pub fn query_words(query: &str) -> Vec<String> {
    let mut words: Vec<String> = Vec::new();
    for word in split_words(query).split(' ') {
        if word.len() > 1 && !is_stopword(word) && !words.iter().any(|w| w == word) {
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
        assert_eq!(split_words("café au lait"), "caf au lait");
        assert_eq!(split_words("___"), "");
    }

    #[test]
    fn query_words_drop_stopwords_short_words_and_repeats() {
        assert_eq!(
            query_words("how does the graphStore open a Graph"),
            ["graph", "store", "open"]
        );
        assert_eq!(query_words("the and of"), Vec::<String>::new());
        assert_eq!(query_words("x y"), Vec::<String>::new());
        assert_eq!(query_words(""), Vec::<String>::new());
    }
}
