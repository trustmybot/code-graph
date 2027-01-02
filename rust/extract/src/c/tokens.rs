//! The words and marks of C and C++ text, read where the parser's tree is broken.

use super::parse::end_of_logical_line;
use crate::js::is_space_unit;

/// The keywords of C (C11 6.4.1 p1).
const C_KEYWORDS: &[&str] = &[
    "auto", "break", "case", "char", "const", "continue", "default", "do", "double", "else",
    "enum", "extern", "float", "for", "goto", "if", "inline", "int", "long", "register",
    "restrict", "return", "short", "signed", "sizeof", "static", "struct", "switch", "typedef",
    "union", "unsigned", "void", "volatile", "while",
];

/// The keywords C++ has besides those ([lex.key] p1).
const CPP_KEYWORDS: &[&str] = &[
    "alignas",
    "alignof",
    "bool",
    "catch",
    "char16_t",
    "char32_t",
    "char8_t",
    "class",
    "concept",
    "const_cast",
    "consteval",
    "constexpr",
    "constinit",
    "decltype",
    "delete",
    "dynamic_cast",
    "explicit",
    "export",
    "false",
    "friend",
    "mutable",
    "namespace",
    "new",
    "noexcept",
    "nullptr",
    "operator",
    "private",
    "protected",
    "public",
    "reinterpret_cast",
    "requires",
    "static_assert",
    "static_cast",
    "template",
    "this",
    "thread_local",
    "throw",
    "true",
    "try",
    "typeid",
    "typename",
    "using",
    "virtual",
    "wchar_t",
];

/// The keywords that are a type, or a part of one (C11 6.7.2; [dcl.type.simple]).
const BUILTIN_TYPES: &[&str] = &[
    "bool", "char", "char16_t", "char32_t", "char8_t", "double", "float", "int", "long", "short",
    "signed", "unsigned", "void", "wchar_t",
];

/// Whether a word is a keyword that gives a type.
pub(super) fn is_builtin_type(word: &[u16]) -> bool {
    BUILTIN_TYPES.iter().any(|ty| is(word, ty))
}

/// Whether a word is a keyword of the language, which names nothing.
pub(super) fn is_keyword(word: &[u16], cpp: bool) -> bool {
    C_KEYWORDS.iter().any(|k| is(word, k)) || cpp && CPP_KEYWORDS.iter().any(|k| is(word, k))
}

/// Whether a token is `text`.
pub(super) fn is(token: &[u16], text: &str) -> bool {
    token.iter().copied().eq(text.encode_utf16())
}

/// A token: where it starts, where it ends, and its text.
pub(super) type Token<'s> = (usize, usize, &'s [u16]);

/// The tokens of `units` from an offset on, each with where it starts and ends: a word, a literal, `::`, or
/// one mark. Comments and the spaces between are left out.
pub(super) struct Tokens<'s> {
    units: &'s [u16],
    at: usize,
    /// Whether the preprocessor's lines are left out too.
    skips_directives: bool,
}

impl<'s> Tokens<'s> {
    pub fn new(units: &'s [u16], at: usize) -> Self {
        Self {
            units,
            at,
            skips_directives: false,
        }
    }

    /// The tokens from an offset on, without the lines of the preprocessor's directives (C11 6.10).
    pub fn outside_directives(units: &'s [u16], at: usize) -> Self {
        Self {
            skips_directives: true,
            ..Self::new(units, at)
        }
    }

    fn has(&self, at: usize, text: &str) -> bool {
        self.units
            .get(at..at + text.len())
            .is_some_and(|units| is(units, text))
    }

    /// Where the text after `from` has `mark`, or the end.
    fn mark_from(&self, from: usize, mark: &str) -> usize {
        (from..self.units.len())
            .find(|at| self.has(*at, mark))
            .unwrap_or(self.units.len())
    }

    /// Where the raw string whose first quote is at `quote` ends, `R"x(…)x"` ([lex.string]).
    fn raw_string_end(&self, quote: usize) -> usize {
        let open = self.mark_from(quote, "(");
        if open - quote > 17 {
            return quote;
        }
        let mut close: Vec<u16> = vec![u16::from(b')')];
        close.extend(&self.units[quote + 1..open]);
        close.push(u16::from(b'"'));
        let mut after = self.units[open..].windows(close.len());
        after
            .position(|w| w == close)
            .map_or(quote, |at| open + at + close.len())
    }

    fn skip_blanks(&mut self) {
        loop {
            if self.has(self.at, "//") {
                self.at = self.mark_from(self.at, "\n");
            } else if self.skips_directives && self.has(self.at, "#") {
                self.at = end_of_logical_line(self.units, self.at);
            } else if self.has(self.at, "/*") {
                self.at = (self.mark_from(self.at + 2, "*/") + 2).min(self.units.len());
            } else if self.units.get(self.at).is_some_and(|u| is_space_unit(*u)) {
                self.at += 1;
            } else {
                return;
            }
        }
    }
}

/// Whether a token is a word: an identifier or a keyword.
pub(super) fn is_word(token: &[u16]) -> bool {
    token
        .first()
        .is_some_and(|u| is_word_unit(*u) && !is_digit(*u))
}

fn is_digit(unit: u16) -> bool {
    (u16::from(b'0')..=u16::from(b'9')).contains(&unit)
}

pub(super) fn is_word_unit(unit: u16) -> bool {
    char::from_u32(u32::from(unit)).is_some_and(crate::js::is_word)
}

impl<'s> Iterator for Tokens<'s> {
    type Item = Token<'s>;

    fn next(&mut self) -> Option<Self::Item> {
        self.skip_blanks();
        let from = self.at;
        let first = *self.units.get(from)?;
        let mut to = from + 1;
        if is_word_unit(first) {
            let is_number = is_digit(first);
            let goes_on = |at: usize| self.units.get(at).is_some_and(|u| is_word_unit(*u));
            while goes_on(to) || is_number && self.has(to, "'") && goes_on(to + 1) {
                to += 1;
            }
            if self.units[to - 1] == u16::from(b'R') && to - from < 4 && self.has(to, "\"") {
                to = self.raw_string_end(to);
            }
        } else if first == u16::from(b'"') || first == u16::from(b'\'') {
            // A literal ends at its unescaped quote, and never past its line.
            while let Some(unit) = self.units.get(to) {
                to += 1;
                if *unit == first || *unit == u16::from(b'\n') {
                    break;
                }
                if *unit == u16::from(b'\\') {
                    to += 1;
                }
            }
            to = to.min(self.units.len());
        } else if self.has(from, "::") {
            to += 1;
        }
        self.at = to;
        Some((from, to, &self.units[from..to]))
    }
}

#[cfg(test)]
mod tests {
    use super::{Tokens, is_keyword};

    fn tokens(text: &str) -> Vec<String> {
        let units: Vec<u16> = text.encode_utf16().collect();
        let all = Tokens::new(&units, 0).map(|(_, _, t)| String::from_utf16_lossy(t));
        all.collect()
    }

    #[test]
    fn the_tokens_of_a_text_leave_out_its_comments_and_keep_a_literal_whole() {
        assert_eq!(
            tokens("M // a {\n ns::T /* } */ f(\"a\\\"}\", '{') {"),
            [
                "M",
                "ns",
                "::",
                "T",
                "f",
                "(",
                "\"a\\\"}\"",
                ",",
                "'{'",
                ")",
                "{"
            ]
        );
        assert_eq!(tokens(" /* open"), Vec::<String>::new());
        let units: Vec<u16> = "a\n#define M {\\\n {\nb".encode_utf16().collect();
        assert_eq!(Tokens::outside_directives(&units, 0).count(), 2);
    }

    #[test]
    fn a_keyword_of_cpp_is_a_name_in_c() {
        let class: Vec<u16> = "class".encode_utf16().collect();
        assert!(is_keyword(&class, true) && !is_keyword(&class, false));
    }
}
