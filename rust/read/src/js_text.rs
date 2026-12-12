//! Text as JavaScript handles it, where a lookup's answer depends on it: lengths in UTF-16 code
//! units, `trim` and `\s`, and `localeCompare`. A Rust twin that used Rust's own rules would order
//! or cut names differently from its TypeScript lookup.
use icu_collator::options::CollatorOptions;
use icu_collator::{CollatorBorrowed, CollatorPreferences};
use std::cmp::Ordering;
use std::sync::LazyLock;

/// Whether `c` is white space to JavaScript: what `String.prototype.trim` strips and `\s` matches
/// (ECMAScript's WhiteSpace and LineTerminator). Unlike Rust's `char::is_whitespace`, it holds
/// U+FEFF and not U+0085.
pub fn is_js_space(c: char) -> bool {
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

/// `text.trim()` as JavaScript trims.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `text.length` in JavaScript: its UTF-16 code units.
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `a < b` as JavaScript compares strings, and so as `Array.prototype.sort` orders them with no
/// compare function: by UTF-16 code units, which differs from Rust's order by code points when a
/// character outside the BMP meets one from U+E000 to U+FFFF.
pub fn utf16_compare(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// The collator of `localeCompare` with no locale and no options in Bun: ICU's collation for the
/// default locale (en-US, which tailors nothing of the root collation) at tertiary strength. A byte
/// compare differs from it on case (`a` < `B` < `b`), on punctuation against letters and digits
/// (`_` < `-` < `1` < `a`), so this is ICU4X's root collator with its compiled data.
static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    CollatorBorrowed::try_new(CollatorPreferences::default(), CollatorOptions::default())
        .expect("the root collation is compiled into icu_collator")
});

/// `a.localeCompare(b)` as Bun answers it, as an ordering.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    COLLATOR.compare(a, b)
}

#[cfg(test)]
mod tests {
    use super::{js_trim, locale_compare, utf16_compare, utf16_len};
    use std::cmp::Ordering;

    #[test]
    fn utf16_compare_orders_by_code_units() {
        assert_eq!(utf16_compare("a", "b"), Ordering::Less);
        assert_eq!(utf16_compare("B", "a"), Ordering::Less);
        // U+1F600 is the surrogate pair D83D DE00, below U+FF01 in code units, above it in code points.
        assert_eq!(utf16_compare("😀", "\u{FF01}"), Ordering::Less);
        assert!("😀" > "\u{FF01}");
    }

    #[test]
    fn trim_strips_what_javascript_strips() {
        assert_eq!(js_trim("\u{FEFF}\t name \u{3000}\n"), "name");
        assert_eq!(js_trim("\u{85}name"), "\u{85}name");
    }

    #[test]
    fn length_counts_utf16_code_units() {
        assert_eq!(utf16_len("abc"), 3);
        assert_eq!(utf16_len("é"), 1);
        assert_eq!(utf16_len("a😀"), 3);
    }

    #[test]
    fn locale_compare_sorts_as_bun_sorts() {
        // The order Bun's `localeCompare` gives these names.
        let expected = [
            "foo_bar", "Foo_bar", "foo-bar", "foo:bar", "foo.bar", "foo#bar", "foo$bar",
            "foo10bar", "foo1bar", "foo2bar", "foobar", "fooBar", "FooBar",
        ];
        let mut names = expected;
        names.reverse();
        names.sort_by(|a, b| locale_compare(a, b));
        assert_eq!(names, expected);
    }
}
