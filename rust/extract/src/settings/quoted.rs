//! A quoted key's text as its format reads it, for JSON, YAML and TOML, as
//! src/languages/settings/quoted.ts reads it: a double-quoted key's escapes are YAML's, of which
//! JSON's and TOML's are a subset; a single-quoted key has no escapes but YAML's `''` for one
//! quote. An escape none of them knows is kept as written.

/// What a one-character escape `\c` stands for, or None for one no format knows.
fn single_escape(c: char) -> Option<char> {
    Some(match c {
        '0' => '\0',
        'a' => '\x07',
        'b' => '\x08',
        't' | '\t' => '\t',
        'n' => '\n',
        'v' => '\x0b',
        'f' => '\x0c',
        'r' => '\r',
        'e' => '\x1b',
        ' ' => ' ',
        '"' => '"',
        '/' => '/',
        '\\' => '\\',
        'N' => '\u{85}',
        '_' => '\u{a0}',
        'L' => '\u{2028}',
        'P' => '\u{2029}',
        _ => return None,
    })
}

/// How many hex digits a `\x`, `\u` or `\U` escape takes.
fn hex_width(c: char) -> Option<usize> {
    match c {
        'x' => Some(2),
        'u' => Some(4),
        'U' => Some(8),
        _ => None,
    }
}

fn unescaped(body: &str) -> String {
    let chars: Vec<char> = body.chars().collect();
    let mut out = String::with_capacity(body.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let Some(&escape) = chars.get(i + 1).filter(|_| c == '\\') else {
            out.push(c);
            i += 1;
            continue;
        };
        let Some(width) = hex_width(escape) else {
            match single_escape(escape) {
                Some(read) => out.push(read),
                None => out.extend([c, escape]),
            }
            i += 2;
            continue;
        };
        // The escape takes every hex digit that follows, and reads the first `width` of them.
        let digits_end = (i + 2..chars.len())
            .find(|&j| !chars[j].is_ascii_hexdigit())
            .unwrap_or(chars.len());
        let digits: String = chars[i + 2..digits_end].iter().collect();
        let code = (digits.len() >= width)
            .then(|| u32::from_str_radix(&digits[..width], 16).ok())
            .flatten()
            .filter(|&code| code <= 0x10ffff);
        match code {
            // A surrogate is no char in Rust: it reads as the replacement character, as a lone
            // surrogate of the TypeScript side does when it crosses into Rust.
            Some(code) => {
                out.push(char::from_u32(code).unwrap_or('\u{fffd}'));
                out.push_str(&digits[width..]);
            }
            None => out.extend(&chars[i..digits_end]),
        }
        i = digits_end;
    }
    out
}

/// A quoted key's name: its text without its quotes, its escapes read; a key the grammar left
/// unclosed loses only the quote it opens with.
pub fn unquoted(text: &str) -> String {
    let Some(quote) = text.chars().next().filter(|&c| c == '"' || c == '\'') else {
        return text.to_string();
    };
    let body = if text.len() > 1 && text.ends_with(quote) {
        &text[1..text.len() - 1]
    } else {
        &text[1..]
    };
    if quote == '"' {
        unescaped(body)
    } else {
        body.replace("''", "'")
    }
}

#[cfg(test)]
mod tests {
    use super::unquoted;

    #[test]
    fn reads_escapes_and_keeps_those_no_format_knows() {
        assert_eq!(unquoted(r#""tab\tandé""#), "tab\tand\u{e9}");
        assert_eq!(unquoted(r#""\x4142""#), "A42");
        assert_eq!(unquoted(r#""\u12""#), "\\u12");
        assert_eq!(unquoted(r#""\q""#), "\\q");
        assert_eq!(unquoted(r#""\U00110000""#), "\\U00110000");
        assert_eq!(unquoted("\"end\\"), "end\\");
    }

    #[test]
    fn a_single_quoted_key_reads_two_quotes_as_one_and_an_unclosed_key_loses_its_opening_quote() {
        assert_eq!(unquoted("'it''s'"), "it's");
        assert_eq!(unquoted("'open"), "open");
        assert_eq!(unquoted("\""), "");
        assert_eq!(unquoted("plain"), "plain");
    }
}
