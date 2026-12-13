//! Short summaries of folders and files, taken from a README or a file's header: the twin of
//! src/summary.ts. They come from file contents, so they are untrusted text. Lengths count UTF-16
//! code units, as JavaScript's strings do, so a summary is clipped where the TypeScript clips it.
use regex::Regex;
use std::sync::LazyLock;

/// The longest summary, in UTF-16 code units.
pub const SUMMARY_MAX: usize = 300;
/// How much of a README is cleaned, in UTF-16 code units.
const README_CLEAN_MAX_CHARS: usize = 16 * 1024;

static LINKED_IMAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[!\[[^\[\]]*\]\([^()]*\)\]\([^()]*\)").expect("a pattern"));
static IMAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"!\[[^\[\]]*\]\([^()]*\)").expect("a pattern"));
static LINK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[([^\[\]]*)\]\([^()]*\)").expect("a pattern"));
static COMMENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<!--.*?-->").expect("a pattern"));
static LETTER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{L}").expect("a pattern"));
static MARKDOWN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\.(md|markdown)$").expect("a pattern"));
static README: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^readme(\.(md|markdown|txt|rst))?$").expect("a pattern"));

/// JavaScript's `\s`: its WhiteSpace and LineTerminator characters.
fn is_js_space(c: char) -> bool {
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

/// The first `units` UTF-16 code units of `text`, as `String.prototype.slice(0, units)` gives them;
/// a surrogate pair cut in two leaves its first half, which becomes U+FFFD.
fn utf16_prefix(text: &str, units: usize) -> String {
    let code: Vec<u16> = text.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&code)
}

fn until_stable(text: String, step: impl Fn(&str) -> String) -> String {
    let mut out = text;
    loop {
        let next = step(&out);
        if next == out {
            return out;
        }
        out = next;
    }
}

/// The newlines of a match, which is all of it a removed piece of markup leaves.
fn newlines_of(matched: &str) -> String {
    matched.chars().filter(|&c| c == '\n').collect()
}

fn replace_with_newlines(pattern: &Regex, text: &str) -> String {
    pattern
        .replace_all(text, |caps: &regex::Captures| newlines_of(&caps[0]))
        .into_owned()
}

fn opens_tag(c: Option<char>) -> bool {
    c.is_some_and(|c| c.is_ascii_alphabetic() || matches!(c, '/' | '!' | '?'))
}

/// Whether `rest`, the text after a newline, opens with a blank line: `[ \t]*\n`.
fn blank_line_follows(rest: &str) -> bool {
    rest.trim_start_matches([' ', '\t']).starts_with('\n')
}

/// The end of the tag that opens at `start` (a `<`), past its `>`: TAG in src/summary.ts,
/// `<[A-Za-z/!?](?:[^<>\n]|\n(?![ \t]*\n))*>`, which stops at a `<`, a `>` or a newline before a
/// blank line, and matches only when that stop is a `>`.
fn tag_end(text: &str, start: usize) -> Option<usize> {
    let mut chars = text[start + 1..].char_indices();
    if !opens_tag(chars.next().map(|(_, c)| c)) {
        return None;
    }
    for (offset, c) in chars {
        let at = start + 1 + offset;
        match c {
            '>' => return Some(at + 1),
            '<' => return None,
            '\n' if blank_line_follows(&text[at + 1..]) => return None,
            _ => {}
        }
    }
    None
}

/// Every tag replaced by its newlines, left to right, as a global replace of TAG does.
fn remove_tags(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    while let Some(found) = text[at..].find('<') {
        let start = at + found;
        match tag_end(text, start) {
            Some(end) => {
                out.push_str(&text[at..start]);
                out.push_str(&newlines_of(&text[start..end]));
                at = end;
            }
            None => {
                out.push_str(&text[at..=start]);
                at = start + 1;
            }
        }
    }
    out.push_str(&text[at..]);
    out
}

/// Every `<` that would open a tag dropped: STRAY_TAG_OPEN.
fn remove_stray_tag_opens(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '<' && opens_tag(chars.peek().copied()) {
            continue;
        }
        out.push(c);
    }
    out
}

fn strip_markup(text: &str) -> String {
    let no_comments = until_stable(text.to_string(), |t| replace_with_newlines(&COMMENT, t));
    let no_images = until_stable(no_comments, |t| {
        replace_with_newlines(&IMAGE, &replace_with_newlines(&LINKED_IMAGE, t))
    });
    let no_tags = until_stable(no_images, remove_tags);
    until_stable(no_tags, remove_stray_tag_opens)
}

/// `text` on one line, each run of white space one space, trimmed, and cut to `max` UTF-16 code
/// units with an ellipsis when longer: `clip`.
fn clip(text: &str, max: usize) -> String {
    let line = text
        .split(is_js_space)
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if line.encode_utf16().count() > max {
        format!("{}…", utf16_prefix(&line, max - 1))
    } else {
        line
    }
}

fn is_heading(block: &str) -> bool {
    if block.contains('\n') {
        return false;
    }
    let rest = block.trim_start_matches(is_js_space);
    let hashes = rest.len() - rest.trim_start_matches('#').len();
    (1..=6).contains(&hashes) && rest[hashes..].starts_with(is_js_space)
}

/// The text split at each blank line, `\n[ \t]*\n`.
fn blocks_of(text: &str) -> Vec<&str> {
    let mut blocks = Vec::new();
    let mut start = 0;
    let mut search = 0;
    while let Some(found) = text[search..].find('\n') {
        let newline = search + found;
        let rest = &text[newline + 1..];
        let after_spaces = rest.trim_start_matches([' ', '\t']);
        if after_spaces.starts_with('\n') {
            blocks.push(&text[start..newline]);
            start = text.len() - after_spaces.len() + 1;
            search = start;
        } else {
            search = newline + 1;
        }
    }
    blocks.push(&text[start..]);
    blocks
}

/// A README's first prose paragraph, with markup, images and badge rows removed; empty when it has
/// none, and its first heading when it has no prose: `readmeSummary`.
pub fn readme_summary(raw: &str) -> String {
    let head = utf16_prefix(raw, README_CLEAN_MAX_CHARS)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let text = strip_markup(&head);
    let blocks: Vec<&str> = blocks_of(&text)
        .into_iter()
        .map(|b| b.trim_matches(is_js_space))
        .filter(|b| !b.is_empty())
        .collect();
    let prose = blocks.iter().find(|b| {
        !is_heading(b)
            && !b.starts_with("```")
            && !b.starts_with('|')
            && LETTER.is_match(&LINK.replace_all(b, ""))
    });
    if let Some(prose) = prose {
        return clip(&LINK.replace_all(prose, "$1"), SUMMARY_MAX);
    }
    match blocks.iter().find(|b| is_heading(b)) {
        Some(heading) => {
            let rest = heading.trim_start_matches(is_js_space);
            clip(
                rest.trim_start_matches('#').trim_start_matches(is_js_space),
                SUMMARY_MAX,
            )
        }
        None => String::new(),
    }
}

/// A file's summary from its header comment (the extractor's module doc), else a Markdown file's
/// first prose paragraph: `fileSummary`.
pub fn file_summary(path: &str, module_doc: Option<&str>, text: Option<&str>) -> String {
    if let Some(doc) = module_doc.filter(|doc| !doc.is_empty()) {
        return clip(doc, SUMMARY_MAX);
    }
    match text {
        Some(text) if MARKDOWN.is_match(path) => readme_summary(text),
        _ => String::new(),
    }
}

/// Whether the file at `path` is a README: `isReadme`.
pub fn is_readme(path: &str) -> bool {
    README.is_match(path.rsplit('/').next().unwrap_or(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_readme_s_first_prose_paragraph_is_its_summary() {
        let readme = "# Title\n\n[![build](https://x/b.svg)](https://x)\n\n<!-- note -->\nA [tool](https://t) for\n  graphs.\n\nMore.";
        assert_eq!(readme_summary(readme), "A tool for graphs.");
    }

    #[test]
    fn a_readme_with_no_prose_gives_its_heading_or_nothing() {
        assert_eq!(
            readme_summary("## Only a heading\n\n```\ncode\n```"),
            "Only a heading"
        );
        assert_eq!(readme_summary("| a | b |\n\n123"), "");
    }

    #[test]
    fn tags_are_removed_but_not_across_a_blank_line() {
        assert_eq!(readme_summary("<p align=\"center\">\nHello</p>"), "Hello");
        assert_eq!(readme_summary("<a\n\nb> text"), "a");
        assert_eq!(readme_summary("1 < 2 and <b>bold</b>"), "1 < 2 and bold");
    }

    #[test]
    fn long_text_is_clipped_in_utf16_units() {
        let long = "é".repeat(400);
        let summary = clip(&long, SUMMARY_MAX);
        assert_eq!(summary.encode_utf16().count(), SUMMARY_MAX);
        assert!(summary.ends_with('…'));
    }

    #[test]
    fn a_file_s_summary_is_its_header_else_a_markdown_heading() {
        assert_eq!(
            file_summary("a.ts", Some("  The   header. "), None),
            "The header."
        );
        assert_eq!(file_summary("a.MD", None, Some("# Head")), "Head");
        assert_eq!(file_summary("a.ts", None, Some("# Head")), "");
        assert_eq!(file_summary("a.md", Some(""), None), "");
    }

    #[test]
    fn readmes_are_known_by_name() {
        assert!(is_readme("docs/README.md"));
        assert!(is_readme("readme"));
        assert!(is_readme("x/ReadMe.rst"));
        assert!(!is_readme("README.html"));
        assert!(!is_readme("docs/readme/x.md"));
    }
}
