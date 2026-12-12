//! The helpers of src/languages/kit.ts and src/extract.ts that read text alone: banner lines, the
//! file's leading comment and the file's own row, which every code language's extraction starts with.
use crate::contract::{ExtractedSymbol, labels};
use crate::js::{DOC_MAX, clip, is_line_terminator, is_space, trim};
use crate::md5_hex::md5_hex;

/// The text after a comment line's marker, `/*`, `/**`, `//`, `#` or `*`, with the blanks before it
/// (the first `^\s*(\/\*\*?|\/\/|#|\*)` of `isRuleLine`).
fn after_marker(line: &str) -> &str {
    let rest = line.trim_start_matches(is_space);
    for marker in ["/**", "/*", "//", "#", "*"] {
        if let Some(after) = rest.strip_prefix(marker) {
            return after;
        }
    }
    line
}

/// The text of a comment line between its marker and a closing `*/` at its end, trimmed.
fn comment_text(line: &str) -> &str {
    let rest = after_marker(line);
    let end = rest.trim_end_matches(is_space);
    let rest = end.strip_suffix("*/").unwrap_or(rest);
    trim(rest)
}

/// `isRuleLine`: after its marker, three or more of -=#*_~/ and blanks, as `# -----`.
pub fn is_rule_line(line: &str) -> bool {
    let rest = comment_text(line);
    rest.encode_utf16().count() >= 3 && rest.chars().all(|c| "-=#*_~/ ".contains(c))
}

/// `isBannerLine`: a rule line, or a framed title, three or more of one of - or =, then text, then
/// three or more of the same, as `# --- Section ---`.
pub fn is_banner_line(line: &str) -> bool {
    if is_rule_line(line) {
        return true;
    }
    let rest: Vec<char> = comment_text(line).chars().collect();
    let Some(&frame) = rest.first() else {
        return false;
    };
    if frame != '-' && frame != '=' {
        return false;
    }
    let n = rest.len();
    let lead = rest.iter().take_while(|&&c| c == frame).count();
    let tail = rest.iter().rev().take_while(|&&c| c == frame).count();
    (3..=lead).any(|p| {
        (3..=tail).any(|q| {
            p + q <= n && {
                let middle: String = rest[p..n - q].iter().collect();
                let title = trim(&middle);
                !title.is_empty() && !title.chars().any(is_line_terminator)
            }
        })
    })
}

/// `afterLastBanner`: the lines after the last banner line.
pub fn after_last_banner<S: AsRef<str>>(lines: &[S]) -> &[S] {
    let last = lines.iter().rposition(|l| is_banner_line(l.as_ref()));
    &lines[last.map_or(0, |i| i + 1)..]
}

/// The text after a `#` or `--` marker as `moduleDoc`'s `^\s*(?:#|--)\s?(.*)$` captures it, or
/// `None` when the line is no comment. `.` reaches no line terminator, so a line holding one after
/// the marker's one optional blank is none.
fn hash_comment(line: &str) -> Option<&str> {
    let rest = line.trim_start_matches(is_space);
    let rest = rest.strip_prefix('#').or_else(|| rest.strip_prefix("--"))?;
    let mut chars = rest.chars();
    let after_blank = match chars.next() {
        Some(c) if is_space(c) => chars.as_str(),
        _ => rest,
    };
    if !after_blank.chars().any(is_line_terminator) {
        Some(after_blank)
    } else if !rest.chars().any(is_line_terminator) {
        Some(rest)
    } else {
        None
    }
}

/// `moduleDoc` for a language whose comments start with `#`: the comment lines at the top of the
/// file, a shebang skipped, up to the first line of code.
pub fn hash_module_doc(src: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for line in src.split('\n') {
        if line.starts_with("#!") {
            continue;
        }
        match hash_comment(line) {
            Some(text) => {
                let text = trim(text);
                if !text.is_empty() {
                    out.push(text);
                }
            }
            None if !out.is_empty() || !trim(line).is_empty() => break,
            None => {}
        }
    }
    clip(&out.join(" "), DOC_MAX)
}

/// The file's own row, as `extractFile` writes it, with the leading comment of a `#` language as its doc.
pub fn hash_file_row(rel_path: &str, src: &str) -> ExtractedSymbol {
    ExtractedSymbol {
        kind: labels::FILE.to_string(),
        qualified_name: rel_path.to_string(),
        signature: rel_path.to_string(),
        doc: hash_module_doc(src),
        start_line: 1,
        end_line: u32::try_from(src.matches('\n').count() + 1).unwrap_or(u32::MAX),
        body_hash: md5_hex(src),
        exported: 0,
        parent: None,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::{hash_module_doc, is_banner_line, is_rule_line};

    #[test]
    fn rule_and_banner_lines_are_told_from_comment_text() {
        assert!(is_rule_line("# -----"));
        assert!(is_rule_line("/* === */"));
        assert!(!is_rule_line("# --"));
        assert!(is_banner_line("# --- Section ---"));
        assert!(is_banner_line("// ===Title==="));
        assert!(!is_banner_line("# --- Section --"));
        assert!(!is_banner_line("# Says hello"));
    }

    #[test]
    fn the_module_doc_is_the_leading_comment_without_the_shebang() {
        assert_eq!(
            hash_module_doc("#!/bin/sh\n# Builds it.\n#  Twice.\n\ncode\n# later"),
            "Builds it. Twice."
        );
        assert_eq!(hash_module_doc("\n\n# after blanks\nx"), "after blanks");
        assert_eq!(hash_module_doc("# crlf\r\n# kept\r\n"), "");
        assert_eq!(hash_module_doc("#\r\n# next"), "next");
    }
}
