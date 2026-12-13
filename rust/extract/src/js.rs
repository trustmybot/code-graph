//! What JavaScript's strings and regular expressions do that the TypeScript side's rules rely on:
//! `\s` and `trim`'s white space, `\w`, a length counted in UTF-16 code units, and `oneLine` and
//! `clip` in src/languages/kit.ts.

/// The longest doc a symbol keeps (`DOC_MAX`).
pub const DOC_MAX: usize = 1000;

/// Whether `c` is white space to a JavaScript regex's `\s` and to `trim`.
pub fn is_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// `is_space` for one UTF-16 code unit.
pub fn is_space_unit(unit: u16) -> bool {
    char::from_u32(u32::from(unit)).is_some_and(is_space)
}

/// Whether `c` is a line terminator, which a regex's `.` does not match.
pub fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// Whether `c` is a word character to a regex's `\w`: ASCII letters, digits and `_`.
pub fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `s.trim()`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `oneLine`: every run of white space one blank, and none at either end.
pub fn one_line(s: &str) -> String {
    s.split(is_space)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// `clip`: `s` cut to `n` UTF-16 code units, the last one an ellipsis, when it is longer.
pub fn clip(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().collect();
    if units.len() <= n {
        return s.to_string();
    }
    let mut out = String::from_utf16_lossy(&units[..n.saturating_sub(1)]);
    out.push('…');
    out
}

/// The text of UTF-16 code units, as a JavaScript string holds it.
pub fn text_of(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

#[cfg(test)]
mod tests {
    use super::{clip, one_line};

    #[test]
    fn one_line_folds_every_javascript_space_and_trims() {
        assert_eq!(one_line("  a\t\u{3000}b\r\n c\u{FEFF} "), "a b c");
        assert_eq!(one_line(" \n "), "");
    }

    #[test]
    fn clip_counts_utf16_code_units() {
        assert_eq!(clip("abc", 3), "abc");
        assert_eq!(clip("abcd", 3), "ab…");
        assert_eq!(clip("é😀x", 3), "é\u{FFFD}…");
    }
}
