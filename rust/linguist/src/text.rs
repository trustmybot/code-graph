//! What the TypeScript's string functions do, where Rust's own differ: JavaScript's `\s`, a slice
//! counted in UTF-16 code units, and a path's last part split on either slash.
use std::borrow::Cow;

/// The characters JavaScript's `\s` and `String.prototype.trim` take for white space: its white
/// space and its line terminators.
pub(crate) const JS_SPACE: &str = "\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

/// JavaScript's `\s` as a class body of the regex crate.
pub(crate) const JS_SPACE_CLASS: &str =
    r"\t\n\x0B\x0C\r \xA0\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

/// Whether JavaScript's `\s` matches `c`.
pub(crate) fn is_js_space(c: char) -> bool {
    JS_SPACE.contains(c)
}

/// `relPath.split(/[\\/]/).pop()`: the path's last part, split on either slash.
pub fn base_name(rel_path: &str) -> &str {
    rel_path.rsplit(['/', '\\']).next().unwrap_or("")
}

/// `toLowerCase()`: Rust's lowering, which, as JavaScript's, follows Unicode's full mappings and
/// a final sigma's context.
pub fn js_lowercase(text: &str) -> String {
    text.to_lowercase()
}

/// `text.slice(0, units)`: the start of the text up to `units` UTF-16 code units. A cut through a
/// surrogate pair leaves JavaScript a lone surrogate, which Rust cannot hold: it becomes U+FFFD,
/// which every pattern here reads as JavaScript reads the lone surrogate, as a character that is
/// no space, no word character and no line terminator.
pub fn utf16_prefix(text: &str, units: usize) -> Cow<'_, str> {
    let mut count = 0;
    for (at, c) in text.char_indices() {
        let width = c.len_utf16();
        if count + width > units {
            if count < units {
                return Cow::Owned(format!("{}\u{fffd}", &text[..at]));
            }
            return Cow::Borrowed(&text[..at]);
        }
        count += width;
    }
    Cow::Borrowed(text)
}

#[cfg(test)]
mod tests {
    use super::{base_name, is_js_space, utf16_prefix};

    #[test]
    fn a_slice_counts_utf16_units() {
        assert_eq!(utf16_prefix("abc", 2), "ab");
        assert_eq!(utf16_prefix("ab", 5), "ab");
        assert_eq!(utf16_prefix("a\u{1F600}b", 3), "a\u{1F600}");
        assert_eq!(utf16_prefix("a\u{1F600}b", 2), "a\u{fffd}");
        assert_eq!(utf16_prefix("é", 0), "");
    }

    #[test]
    fn either_slash_ends_a_folder() {
        assert_eq!(base_name("src\\win\\main.rs"), "main.rs");
        assert_eq!(base_name("a/b.ts"), "b.ts");
        assert_eq!(base_name("README"), "README");
    }

    #[test]
    fn javascript_space_is_not_unicode_white_space() {
        assert!(is_js_space('\u{feff}'));
        assert!(!is_js_space('\u{85}'));
    }
}
