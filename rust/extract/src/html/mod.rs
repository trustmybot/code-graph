//! HTML files (CODE_GRAPH.md, "Markup that names a selector"), read by a scan of their tags alone:
//! each class of a `class` attribute and the name of an `id` attribute is a use of the selector of
//! that name, from the file. A template's tags between the HTML are text to the scan, so no grammar
//! of one template language is needed; an attribute whose value a template writes names nothing.
use std::collections::HashSet;

use crate::contract::{ExtractedEdge, Extraction, SELECTOR_USE};
use crate::kit::hash_file_row;

/// What opens a part of an attribute's value that a template or a server page writes when it runs:
/// Jinja, Django, Liquid, Handlebars, Angular (`{{`, `{%`, `{#`), ERB, EJS, JSP and ASP (`<%`), PHP
/// (`<?`) and a template string (`${`).
const WRITTEN_AT_RUN_TIME: [&str; 6] = ["{{", "{%", "{#", "<%", "<?", "${"];

/// The elements whose content is text of another language, read up to their own closing tag.
const RAW_TEXT: [&str; 2] = ["script", "style"];

/// The names an attribute's value gives, each with the mark of its selector: every class of
/// `class`, the one name of `id`. A value written when the page runs gives none.
pub(crate) fn selector_names(attribute: &str, value: &str) -> Vec<String> {
    if WRITTEN_AT_RUN_TIME.iter().any(|open| value.contains(open)) {
        return Vec::new();
    }
    let mut words = value.split_ascii_whitespace();
    match attribute {
        "class" => words.map(|class| format!(".{class}")).collect(),
        // An id holds no blank: a value with one names no element a `#` selector finds.
        "id" => match (words.next(), words.next()) {
            (Some(id), None) => vec![format!("#{id}")],
            _ => Vec::new(),
        },
        _ => Vec::new(),
    }
}

/// A scan over the text of one file.
struct Scan<'s> {
    src: &'s str,
    at: usize,
}

impl<'s> Scan<'s> {
    fn rest(&self) -> &'s str {
        &self.src[self.at..]
    }

    fn peek(&self) -> Option<char> {
        self.rest().chars().next()
    }

    /// Moves past the characters `keep` holds for, and gives them.
    fn take_while(&mut self, keep: impl Fn(char) -> bool) -> &'s str {
        let rest = self.rest();
        let len = rest.find(|c| !keep(c)).unwrap_or(rest.len());
        self.at += len;
        &rest[..len]
    }

    /// Moves past the next `end`, matched whatever its case, or to the end of the text without one.
    fn skip_past(&mut self, end: &str) {
        let rest = self.rest().as_bytes();
        let found = rest
            .windows(end.len())
            .position(|w| w.eq_ignore_ascii_case(end.as_bytes()));
        self.at += found.map_or(rest.len(), |i| i + end.len());
    }

    /// The attributes of the tag the scan is inside, after its name: each name in lower case with
    /// its value and where the name starts. Leaves the scan after the tag's `>`.
    fn attributes(&mut self) -> Vec<(String, &'s str, usize)> {
        let mut out = Vec::new();
        loop {
            self.take_while(|c| c.is_ascii_whitespace() || c == '/');
            match self.peek() {
                None => return out,
                Some('>') => {
                    self.at += 1;
                    return out;
                }
                Some(_) => {}
            }
            let start = self.at;
            let name = self.take_while(|c| !c.is_ascii_whitespace() && !"=>/".contains(c));
            if name.is_empty() {
                // A `=` with no name before it: read as text of the tag.
                self.at += 1;
                continue;
            }
            self.take_while(|c| c.is_ascii_whitespace());
            if self.peek() != Some('=') {
                continue;
            }
            self.at += 1;
            self.take_while(|c| c.is_ascii_whitespace());
            let value = match self.peek() {
                Some(quote @ ('"' | '\'')) => {
                    self.at += 1;
                    let value = self.take_while(|c| c != quote);
                    self.at = (self.at + 1).min(self.src.len());
                    value
                }
                _ => self.take_while(|c| !c.is_ascii_whitespace() && c != '>'),
            };
            out.push((name.to_ascii_lowercase(), value, start));
        }
    }
}

pub fn extract_html(rel_path: &str, src: &str) -> Extraction {
    let mut file = hash_file_row(rel_path, src);
    file.doc = String::new();
    let mut edges = Vec::new();
    let mut seen = HashSet::new();
    let mut scan = Scan { src, at: 0 };
    let mut line = 1;
    let mut counted = 0;
    while let Some(open) = scan.rest().find('<') {
        scan.at += open + 1;
        if scan.rest().starts_with("!--") {
            scan.skip_past("-->");
            continue;
        }
        if !scan.peek().is_some_and(|c| c.is_ascii_alphabetic()) {
            continue;
        }
        let tag = scan
            .take_while(|c| !c.is_ascii_whitespace() && c != '>' && c != '/')
            .to_ascii_lowercase();
        for (attribute, value, start) in scan.attributes() {
            for name in selector_names(&attribute, value) {
                if !seen.insert(name.clone()) {
                    continue;
                }
                line += src[counted..start].matches('\n').count();
                counted = start;
                edges.push(ExtractedEdge {
                    src: 0,
                    kind: SELECTOR_USE.to_string(),
                    dst_name: name,
                    line: u32::try_from(line).unwrap_or(u32::MAX),
                    ..ExtractedEdge::default()
                });
            }
        }
        if RAW_TEXT.contains(&tag.as_str()) {
            scan.skip_past(&format!("</{tag}"));
        }
    }
    Extraction {
        symbols: vec![file],
        edges,
        ..Extraction::default()
    }
}

#[cfg(test)]
mod tests {
    use super::extract_html;

    /// Each use of a selector in `src`: its name and line.
    fn uses(src: &str) -> Vec<(String, u32)> {
        let out = extract_html("page.html", src);
        assert_eq!(out.symbols.len(), 1);
        assert_eq!(out.symbols[0].kind, "file");
        out.edges
            .iter()
            .map(|e| {
                assert_eq!((e.kind.as_str(), e.src), ("uses_selector", 0));
                (e.dst_name.clone(), e.line)
            })
            .collect()
    }

    fn names(src: &str) -> Vec<String> {
        uses(src).into_iter().map(|(name, _)| name).collect()
    }

    #[test]
    fn html_gives_each_class_and_id_once_at_its_first_line() {
        let src = "<main id=\"page\">\n<p class=\"card  wide\">a</p>\n<p\n  CLASS='card' id=side>b</p>\n</main>\n";
        let expected = [("#page", 1), (".card", 2), (".wide", 2), ("#side", 4)];
        assert_eq!(
            uses(src),
            expected.map(|(name, line)| (name.to_string(), line))
        );
    }

    #[test]
    fn a_value_a_template_writes_names_nothing() {
        let src = "<p class=\"{{ kind }}\">a</p><p class=\"row {% if on %}lit{% endif %}\">b</p>\n<p id=\"item-${n}\" class=\"<%= c %>\">c</p>{% if a < b %}<p class=\"kept\">d</p>{% endif %}";
        assert_eq!(names(src), [".kept"]);
    }

    #[test]
    fn comments_scripts_and_styles_hold_no_markup() {
        let src = "<!-- <p class=\"gone\"> -->\n<script>const a = '<p class=\"code\">';</script>\n<STYLE>p::before { content: '<p id=\"css\">' }</STYLE>\n<p class=\"shown\" data-class=\"other\" hidden>a</p><br/><p class=only";
        assert_eq!(names(src), [".shown", ".only"]);
    }

    #[test]
    fn an_id_with_a_blank_in_it_and_an_empty_value_name_nothing() {
        assert_eq!(
            names("<p id=\"a b\" class=\"\">a</p><p id=\" c \">b</p>"),
            ["#c"]
        );
    }
}
