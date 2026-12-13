//! src/knowledge/markdown-headings.ts: markdown headings and the anchors GitHub makes for them, by
//! which a concept's design page is matched. JavaScript's `\s` and `.` are spelled out, since
//! Rust's differ from them on a few characters.
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// JavaScript's `\s`: its WhiteSpace and LineTerminator characters.
const JS_SPACE: &str = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";

/// JavaScript's `.`: any character but a line terminator.
const JS_ANY: &str = r"[^\n\r\x{2028}\x{2029}]";

static FENCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"^{JS_SPACE}{{0,3}}(`{{3,}}|~{{3,}})")).expect("a valid regex")
});

static HEADING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"^{JS_SPACE}{{0,3}}#{{1,6}}{JS_SPACE}+({JS_ANY}*?){JS_SPACE}*#*{JS_SPACE}*$"
    ))
    .expect("a valid regex")
});

static LINK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"!?\[([^\]]*)\]\([^)]*\)").expect("a valid regex"));

static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").expect("a valid regex"));

static NOT_SLUG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[^\p{L}\p{M}\p{N}_\- ]").expect("a valid regex"));

/// `slugify`: GitHub's heading anchor; lowercase, punctuation dropped except hyphens and
/// underscores, spaces to hyphens. A link keeps only its text and an HTML tag is dropped.
pub fn slugify(heading: &str) -> String {
    let text = LINK.replace_all(heading, "${1}");
    let text = TAG.replace_all(&text, "");
    let lower = code_graph_read::js_text::js_trim(&text).to_lowercase();
    NOT_SLUG.replace_all(&lower, "").replace(' ', "-")
}

/// `proseLines`: the lines outside fenced code blocks, each with its 1-based number.
pub fn prose_lines(markdown: &str) -> Vec<(String, usize)> {
    let mut lines = Vec::new();
    let mut fence: Option<String> = None;
    for (index, line) in markdown.split('\n').enumerate() {
        let text = line.strip_suffix('\r').unwrap_or(line);
        let marker = FENCE
            .captures(text)
            .and_then(|captures| captures.get(1))
            .map(|m| m.as_str());
        if let Some(open) = &fence {
            if let Some(marker) = marker
                && marker.as_bytes()[0] == open.as_bytes()[0]
                && marker.len() >= open.len()
            {
                fence = None;
            }
            continue;
        }
        if let Some(marker) = marker {
            fence = Some(marker.to_string());
            continue;
        }
        lines.push((text.to_string(), index + 1));
    }
    lines
}

/// `anchorsOf`: every anchor a markdown file defines, in the order first made, a repeated heading
/// numbered -1, -2… as GitHub does.
pub fn anchors_of(markdown: &str) -> Vec<String> {
    let mut anchors = Vec::new();
    let mut made = HashSet::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    for (text, _) in prose_lines(markdown) {
        let Some(heading) = HEADING.captures(&text).and_then(|captures| captures.get(1)) else {
            continue;
        };
        let slug = slugify(heading.as_str());
        let count = seen.entry(slug.clone()).or_insert(0);
        let anchor = if *count == 0 {
            slug
        } else {
            format!("{slug}-{count}")
        };
        *count += 1;
        if made.insert(anchor.clone()) {
            anchors.push(anchor);
        }
    }
    anchors
}

#[cfg(test)]
mod tests {
    use super::{anchors_of, prose_lines, slugify};

    #[test]
    fn slugs_follow_github() {
        assert_eq!(slugify("Build order"), "build-order");
        assert_eq!(
            slugify("The gate: what it checks?"),
            "the-gate-what-it-checks"
        );
        assert_eq!(
            slugify("`tmb init` and [links](x.md)"),
            "tmb-init-and-links"
        );
        assert_eq!(slugify("Pre-merge snake_case"), "pre-merge-snake_case");
        assert_eq!(slugify("Été <b>naïf</b> 日本語"), "été-naïf-日本語");
    }

    #[test]
    fn repeated_headings_are_numbered_and_fenced_ones_skipped() {
        assert_eq!(
            anchors_of("# Intro\n## Intro\n```\n# not a heading\n```\n"),
            vec!["intro", "intro-1"]
        );
        assert_eq!(anchors_of("## Closed ##\n#nospace\n"), vec!["closed"]);
    }

    #[test]
    fn a_fence_closes_only_on_its_own_marker() {
        let lines = prose_lines("a\r\n~~~\n```\n~~~~\nb");
        assert_eq!(lines, vec![("a".to_string(), 1), ("b".to_string(), 5)]);
    }
}
