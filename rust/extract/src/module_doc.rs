//! A file's doc, as `moduleDoc` in src/extract.ts writes it on the file's own row: the comment lines
//! at its top, joined on one line and clipped to `DOC_MAX`.
use crate::js_text::{clip, is_js_space, js_trim};

/// The longest doc a node keeps, in UTF-16 code units (`DOC_MAX` in src/languages/kit.ts).
pub const DOC_MAX: usize = 1000;

/// What JavaScript's `.` does not match: the line terminators.
fn is_js_line_end(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// The text a comment line holds after `#` or `--`, as `/^\s*(?:#|--)\s?(.*)$/` captures it; None
/// when the line does not match, as when a line terminator other than its end is in it.
fn hash_comment(line: &str) -> Option<&str> {
    let rest = line.trim_start_matches(is_js_space);
    let rest = rest.strip_prefix('#').or_else(|| rest.strip_prefix("--"))?;
    let mut chars = rest.chars();
    let first = chars.next();
    let after_first = chars.as_str();
    if !rest.contains(is_js_line_end) {
        // `\s?` takes one leading white space when there is one.
        return Some(if first.is_some_and(is_js_space) {
            after_first
        } else {
            rest
        });
    }
    // `.*` stops at a line terminator, so only one `\s?` can take is let through.
    match first {
        Some(c) if is_js_line_end(c) && !after_first.contains(is_js_line_end) => Some(after_first),
        _ => None,
    }
}

/// The doc of a file whose language writes comments with `#` or `--` (`comment: 'hash'`): its
/// leading comment lines, past a `#!` line, each trimmed, the empty ones left out, joined by a space.
pub fn hash_module_doc(src: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for line in src.split('\n') {
        if line.starts_with("#!") {
            continue;
        }
        match hash_comment(line) {
            Some(text) => {
                let text = js_trim(text);
                if !text.is_empty() {
                    out.push(text);
                }
            }
            None if !out.is_empty() || !js_trim(line).is_empty() => break,
            None => {}
        }
    }
    clip(&out.join(" "), DOC_MAX)
}

#[cfg(test)]
mod tests {
    use super::hash_module_doc;

    #[test]
    fn the_leading_comments_past_blank_lines_and_a_shebang() {
        assert_eq!(
            hash_module_doc("#!/bin/sh\n\n-- one\n#  two \n#\nSELECT 1;\n-- after"),
            "one two"
        );
    }

    #[test]
    fn a_carriage_return_ends_the_comment_unless_it_is_the_one_space() {
        assert_eq!(hash_module_doc("-- one\r\n-- two\r\n"), "");
        assert_eq!(hash_module_doc("--\rkept\n-- next"), "kept next");
    }
}
