//! A Python string's value as SQL reads it (`stringValue` in src/languages/python/index.ts):
//! escapes as what they stand for, and each value the code puts in as SQL_HOLE.
use tree_sitter::Node;

use crate::sql::SQL_HOLE;
use crate::tree16::{Source16, end, named, start};

/// Whether a node is a `+` of two operands (`isPlus`).
pub fn is_plus(node: Option<Node<'_>>, src: &Source16) -> bool {
    node.is_some_and(|n| {
        n.kind() == "binary_operator"
            && n.child_by_field_name("operator")
                .is_some_and(|o| src.text(o) == "+")
    })
}

/// Whether a node joins strings, by `+` or by writing them side by side (`joinsStrings`).
pub fn joins_strings(node: Option<Node<'_>>, src: &Source16) -> bool {
    is_plus(node, src) || node.is_some_and(|n| n.kind() == "concatenated_string")
}

/// The value of a string, as `stringValue` reads it: an f-string's replacement field, a field of
/// a string `.format` is called on, and a conversion `%s` or `%(name)s` are SQL_HOLE, joined across
/// implicit concatenation and `+` with any operand that is no string literal as SQL_HOLE. `None`
/// when no part is a string literal. An escape of a code point past U+10FFFF is an error, as
/// `String.fromCodePoint` throws on it.
pub fn string_value(node: Node<'_>, src: &Source16) -> Result<Option<String>, String> {
    match node.kind() {
        "string" => {
            let parts = named(node);
            let open = parts.iter().find(|c| c.kind() == "string_start");
            let close = parts.iter().find(|c| c.kind() == "string_end");
            let (Some(open), Some(close)) = (open, close) else {
                return Ok(None);
            };
            let prefix = src.text(*open).trim_end_matches(['\'', '"']).to_lowercase();
            let mut text = spliced(node, end(*open), start(*close), src);
            let call = node.parent().is_some_and(|p| {
                p.kind() == "attribute"
                    && p.child_by_field_name("attribute")
                        .is_some_and(|a| src.text(a) == "format")
            });
            if call {
                text = format_fields_as_holes(&text);
            }
            if prefix.contains('f') || call {
                text = text.replace("{{", "{").replace("}}", "}");
            }
            if !prefix.contains('r') {
                text = unescaped(&text)?;
            }
            Ok(Some(percent_conversions_as_holes(&text).replace("%%", "%")))
        }
        "concatenated_string" => {
            let parts = named(node)
                .into_iter()
                .map(|p| string_value(p, src))
                .collect::<Result<Vec<_>, _>>()?;
            if parts.iter().all(Option::is_none) {
                return Ok(None);
            }
            Ok(Some(
                parts
                    .into_iter()
                    .map(|p| p.unwrap_or_else(|| SQL_HOLE.to_string()))
                    .collect(),
            ))
        }
        _ if is_plus(Some(node), src) => {
            let side = |field: &str| match node.child_by_field_name(field) {
                Some(n) => string_value(n, src),
                None => Ok(None),
            };
            let (left, right) = (side("left")?, side("right")?);
            if left.is_none() && right.is_none() {
                return Ok(None);
            }
            let hole = || SQL_HOLE.to_string();
            Ok(Some(format!(
                "{}{}",
                left.unwrap_or_else(hole),
                right.unwrap_or_else(hole)
            )))
        }
        _ => Ok(None),
    }
}

/// The text of the string from `from` to `to`, with each interpolation as SQL_HOLE (`spliced`).
fn spliced(node: Node<'_>, from: usize, to: usize, src: &Source16) -> String {
    let mut text: Vec<u16> = Vec::new();
    let mut at = from;
    for c in named(node) {
        if start(c) < at || end(c) > to || c.kind() != "interpolation" {
            continue;
        }
        text.extend_from_slice(src.slice(at, start(c)));
        text.extend(SQL_HOLE.encode_utf16());
        at = end(c);
    }
    if at < to {
        text.extend_from_slice(src.slice(at, to));
    }
    String::from_utf16_lossy(&text)
}

/// `text.replace(/\{[^{}]*\}/g, SQL_HOLE)`: each field of a `.format` template.
fn format_fields_as_holes(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '{'
            && let Some(close) = chars[i + 1..].iter().position(|&c| c == '{' || c == '}')
            && chars[i + 1 + close] == '}'
        {
            out.push_str(SQL_HOLE);
            i += close + 2;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// The length of a `%` conversion at the start of `chars`, as
/// `/%(\([^)]*\))?[-#0 +]*\d*(\.\d+)?[sdifrxXeEgGc]/` matches it there.
fn conversion_at(chars: &[char]) -> Option<usize> {
    if chars.first() != Some(&'%') {
        return None;
    }
    let mut i = 1;
    if chars.get(i) == Some(&'(') {
        let close = chars[i..].iter().position(|&c| c == ')')?;
        i += close + 1;
    }
    while chars.get(i).is_some_and(|c| "-#0 +".contains(*c)) {
        i += 1;
    }
    while chars.get(i).is_some_and(char::is_ascii_digit) {
        i += 1;
    }
    if chars.get(i) == Some(&'.') && chars.get(i + 1).is_some_and(char::is_ascii_digit) {
        i += 1;
        while chars.get(i).is_some_and(char::is_ascii_digit) {
            i += 1;
        }
    }
    chars
        .get(i)
        .is_some_and(|c| "sdifrxXeEgGc".contains(*c))
        .then_some(i + 1)
}

/// Each `%` conversion of the text as SQL_HOLE.
fn percent_conversions_as_holes(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        if let Some(len) = conversion_at(&chars[i..]) {
            out.push_str(SQL_HOLE);
            i += len;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

/// The character a Python escape sequence stands for (`ESCAPED`); an unknown one stays as written.
fn escaped(c: char) -> Option<&'static str> {
    Some(match c {
        'n' => "\n",
        't' => "\t",
        'r' => "\r",
        'b' => "\u{8}",
        'f' => "\u{c}",
        'v' => "\u{b}",
        'a' => "\u{7}",
        '0' => "\0",
        '\\' => "\\",
        '\'' => "'",
        '"' => "\"",
        '\n' => "",
        _ => return None,
    })
}

/// `unescaped`: each escape sequence as what it stands for. A code point no string holds alone,
/// such as half a surrogate pair, is U+FFFD, as the text the SQL parser is given encodes it.
fn unescaped(text: &str) -> Result<String, String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] != '\\' || i + 1 >= chars.len() {
            out.push(chars[i]);
            i += 1;
            continue;
        }
        let hex = |len: usize| {
            let digits = chars.get(i + 2..i + 2 + len)?;
            digits
                .iter()
                .all(char::is_ascii_hexdigit)
                .then(|| u32::from_str_radix(&digits.iter().collect::<String>(), 16).ok())
                .flatten()
        };
        let code = match chars[i + 1] {
            'x' => hex(2).map(|c| (c, 2)),
            'u' => hex(4).map(|c| (c, 4)),
            'U' => hex(8).map(|c| (c, 8)),
            _ => None,
        };
        if let Some((code, len)) = code {
            if code > 0x10FFFF {
                return Err(format!("RangeError: Invalid code point {code}"));
            }
            out.push(char::from_u32(code).unwrap_or('\u{FFFD}'));
            i += 2 + len;
            continue;
        }
        match escaped(chars[i + 1]) {
            Some(value) => out.push_str(value),
            None => {
                out.push('\\');
                out.push(chars[i + 1]);
            }
        }
        i += 2;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::{format_fields_as_holes, percent_conversions_as_holes, unescaped};

    #[test]
    fn conversions_and_fields_are_holes() {
        let hole = crate::sql::SQL_HOLE;
        assert_eq!(
            percent_conversions_as_holes("a %s %(id)s %-5.2f %% %q"),
            format!("a {hole} {hole} {hole} %% %q")
        );
        assert_eq!(
            format_fields_as_holes("{} {a} {{x}"),
            format!("{hole} {hole} {{{hole}")
        );
    }

    #[test]
    fn escapes_read_as_python_reads_them() {
        assert_eq!(
            unescaped(r"a\nb\x41\u00e9\q\\").unwrap(),
            "a\nbA\u{e9}\\q\\"
        );
        assert_eq!(unescaped("a\\\nb").unwrap(), "ab");
        assert_eq!(unescaped(r"\xZZ").unwrap(), r"\xZZ");
        assert!(unescaped(r"\U00110000").is_err());
    }
}
