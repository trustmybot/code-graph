//! CSS files (CODE_GRAPH.md, "Stylesheet selectors"), read through tree-sitter's CSS grammar: each
//! class and each id a rule selects by is one `selector` node per file, `.name` or `#name`, at the
//! first rule that names it. Only a rule's own selector list counts, wherever the rule is nested:
//! a name in `:not()` is one the rule leaves out, and an at-rule's prelude (`@scope (.card)`,
//! `@supports selector(.card)`) selects nothing. No reference is read from a stylesheet.
use std::collections::HashSet;

use tree_sitter::Node;

use crate::contract::{ExtractedSymbol, Extraction, labels};
use crate::kit::slash_file_row;
use crate::md5_hex::md5_hex;
use crate::tree::{named, parse, start_line, text};

/// Where a rule names a class or an id: its qualified name, and the lines from the name to the
/// rule's end.
struct Selector {
    qualified_name: String,
    start_line: u32,
    end_line: u32,
}

/// A name as CSS reads it, each escape made the character it stands for: `\:` is `:`, and one to
/// six hex digits, with one blank after them, the code point they give.
fn unescaped(written: &str) -> String {
    let mut out = String::with_capacity(written.len());
    let mut rest = written.chars().peekable();
    while let Some(c) = rest.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        let mut digits = String::new();
        while digits.len() < 6
            && let Some(digit) = rest.next_if(char::is_ascii_hexdigit)
        {
            digits.push(digit);
        }
        if digits.is_empty() {
            out.extend(rest.next());
            continue;
        }
        rest.next_if(char::is_ascii_whitespace);
        // CSS reads a code point that is no character, and zero, as U+FFFD.
        let code = u32::from_str_radix(&digits, 16).unwrap_or(0);
        out.push(
            char::from_u32(code)
                .filter(|&c| c != '\0')
                .unwrap_or('\u{FFFD}'),
        );
    }
    out
}

/// The classes and ids named in `node`, a selector or a list of them, in the order written.
fn names_in(node: Node<'_>, src: &str, rule_end: u32, out: &mut Vec<Selector>) {
    let children = named(node);
    let of_kind = |kind: &str| children.iter().copied().find(|c| c.kind() == kind);
    let leaves_out = node.kind() == "pseudo_class_selector"
        && of_kind("class_name").is_some_and(|name| text(name, src).eq_ignore_ascii_case("not"));
    for &child in &children {
        if !(leaves_out && child.kind() == "arguments") {
            names_in(child, src, rule_end, out);
        }
    }
    let written = match node.kind() {
        "class_selector" => of_kind("class_name").map(|name| ('.', name)),
        "id_selector" => of_kind("id_name").map(|name| ('#', name)),
        _ => None,
    };
    if let Some((mark, name)) = written {
        out.push(Selector {
            qualified_name: format!("{mark}{}", unescaped(text(name, src))),
            start_line: start_line(name),
            end_line: rule_end,
        });
    }
}

/// The classes and ids each rule in `node` names, nested rules after the rule that holds them.
fn rules_in(node: Node<'_>, src: &str, out: &mut Vec<Selector>) {
    for child in named(node) {
        if child.kind() == "selectors" {
            let rule_end = u32::try_from(node.end_position().row + 1).unwrap_or(u32::MAX);
            names_in(child, src, rule_end, out);
        } else {
            rules_in(child, src, out);
        }
    }
}

pub fn extract_css(rel_path: &str, src: &str) -> Result<Extraction, String> {
    let tree = parse(tree_sitter_css::LANGUAGE.into(), rel_path, src)?;
    let mut selectors = Vec::new();
    rules_in(tree.root_node(), src, &mut selectors);
    let mut seen = HashSet::new();
    let mut symbols = vec![slash_file_row(rel_path, src)];
    for selector in selectors {
        if !seen.insert(selector.qualified_name.clone()) {
            continue;
        }
        symbols.push(ExtractedSymbol {
            kind: labels::SELECTOR.to_string(),
            body_hash: md5_hex(&selector.qualified_name),
            qualified_name: selector.qualified_name,
            start_line: selector.start_line,
            end_line: selector.end_line,
            parent: Some(0),
            ..ExtractedSymbol::default()
        });
    }
    Ok(Extraction {
        symbols,
        ..Extraction::default()
    })
}

#[cfg(test)]
mod tests {
    use super::{extract_css, unescaped};

    /// Each selector node of `src`: its name and lines.
    fn selectors(src: &str) -> Vec<(String, u32, u32)> {
        let out = extract_css("site.css", src).expect("a stylesheet");
        assert_eq!(out.symbols[0].kind, "file");
        assert!(out.edges.is_empty());
        out.symbols[1..]
            .iter()
            .map(|s| {
                assert_eq!((s.kind.as_str(), s.parent), ("selector", Some(0)));
                (s.qualified_name.clone(), s.start_line, s.end_line)
            })
            .collect()
    }

    fn names(src: &str) -> Vec<String> {
        selectors(src).into_iter().map(|(name, ..)| name).collect()
    }

    #[test]
    fn css_gives_one_node_per_name_at_its_first_rule() {
        let src = ".card,\n#main {\n  color: red;\n}\n.card { top: 0 }\n#card {}\n";
        let expected = [(".card", 1, 4), ("#main", 2, 4), ("#card", 6, 6)];
        assert_eq!(
            selectors(src),
            expected.map(|(name, start, end)| (name.to_string(), start, end))
        );
    }

    #[test]
    fn css_reads_compound_nested_and_at_rule_selectors() {
        assert_eq!(
            names(".a .b > #c.d:hover ~ li.e::before, .f + .g {}"),
            [".a", ".b", "#c", ".d", ".e", ".f", ".g"]
        );
        assert_eq!(
            names(
                "@media (min-width: 1px) { .m {} }\n@layer base { @supports (top: 0) { .s {} } }\n@container (width > 1px) { .q {} }"
            ),
            [".m", ".s", ".q"]
        );
        assert_eq!(
            names(".a { color: red; &.b { top: 0; } .c & {} > .d {} @media print { .e {} } }"),
            [".a", ".b", ".c", ".d", ".e"]
        );
        assert_eq!(
            names(":is(.a, .b):has(> .c) :where(#d) li:nth-child(2n of .e) {}"),
            [".a", ".b", ".c", "#d", ".e"]
        );
    }

    #[test]
    fn css_names_that_define_nothing_give_no_node() {
        assert_eq!(names(".a:not(.b):not(:is(#c, .d)) .e {}"), [".a", ".e"]);
        assert_eq!(names("li:NOT(.b) {}"), [""; 0]);
        assert_eq!(
            names("[class=\".b\"], a[href=\"#c\"], [data-d] {}"),
            [""; 0]
        );
        assert_eq!(
            names("li { color: #abc; background: url(img.b.png); content: \".c #d\"; }"),
            [""; 0]
        );
        assert_eq!(
            names("/* .b {} */ @keyframes c { from { top: 0 } 50.5% { top: 1px } }"),
            [""; 0]
        );
        assert_eq!(
            names(
                "@import \"d.css\"; @supports selector(.e) { li {} } @scope (.f) to (.g) { .h {} }"
            ),
            [".h"]
        );
        assert_eq!(names(""), [""; 0]);
    }

    #[test]
    fn css_escapes_in_a_name_are_read() {
        assert_eq!(
            names(".sm\\:w-1\\.5 {} .w-1\\/2:hover {}"),
            [".sm:w-1.5", ".w-1/2"]
        );
        assert_eq!(unescaped("\\31 0x"), "10x");
        assert_eq!(unescaped("\\000041b"), "Ab");
        assert_eq!(unescaped("\\0 a"), "\u{FFFD}a");
        assert_eq!(unescaped("a\\"), "a");
    }

    #[test]
    fn css_name_the_grammar_cannot_read_costs_no_other_rule() {
        assert_eq!(
            names(".a {}\n.按钮 { top: 0 }\n.b {}\n#\\31 c {}\n.d {}"),
            [".a", ".b", ".d"]
        );
    }

    #[test]
    fn css_rules_around_a_part_that_does_not_parse_are_kept() {
        assert_eq!(
            names(".a { *zoom: 1; }\n.b { color: ; }\n.c {}\n}\n.d { top: 0 }"),
            [".a", ".b", ".c", ".d"]
        );
    }
}
