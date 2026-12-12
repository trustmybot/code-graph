//! Text as JavaScript handles it, where an extraction depends on it: `trim` and `\s`, lengths in
//! UTF-16 code units, and `clip` in src/languages/kit.ts.

/// Whether JavaScript's `trim` and `\s` take `c` for white space: Unicode's White_Space but U+0085,
/// and the byte order mark.
pub fn is_js_space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

/// `text.trim()` as JavaScript trims.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `clip(text, max)` in src/languages/kit.ts: the text when it is at most `max` UTF-16 code units
/// long, else its first `max - 1` units and `…`. Where JavaScript's cut would split a surrogate
/// pair and keep its first half, which a Rust string cannot hold, the whole character is dropped.
pub fn clip(text: &str, max: usize) -> String {
    if text.encode_utf16().count() <= max {
        return text.to_string();
    }
    let mut units = 0;
    let mut out = String::new();
    for c in text.chars() {
        units += c.len_utf16();
        if units > max - 1 {
            break;
        }
        out.push(c);
    }
    out.push('…');
    out
}

#[cfg(test)]
mod tests {
    use super::{clip, js_trim};

    #[test]
    fn trim_takes_the_byte_order_mark_and_leaves_next_line() {
        assert_eq!(js_trim("\u{feff} a\u{85}\u{a0}"), "a\u{85}");
    }

    #[test]
    fn clip_counts_utf16_units() {
        assert_eq!(clip("abc", 3), "abc");
        assert_eq!(clip("abcd", 3), "ab…");
        assert_eq!(clip("😀éxy", 4), "😀é…");
        // JavaScript keeps the first half of the pair the cut splits; here the pair is dropped.
        assert_eq!(clip("a😀b", 3), "a…");
    }
}
