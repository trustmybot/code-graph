//! Stylesheets (CODE_GRAPH.md, "Stylesheet selectors"), read through tree-sitter's CSS grammar and
//! the SCSS and Less grammars built on it: each class and each id a rule selects by is one `selector`
//! node per file, `.name` or `#name`, at the first rule that names it. Only a rule's own selector
//! list counts, wherever the rule is nested: a name in `:not()` is one the rule leaves out, and an
//! at-rule's prelude (`@scope (.card)`, `@supports selector(.card)`) selects nothing. In SCSS and
//! Less a name written on its parent's (`&-part`) is read in full when the parent rule names one
//! class or id and nothing else, and a name built at compile time (`#{$x}`, `@{x}`) is none. No
//! reference is read from a stylesheet. `markup` reads the `<style>` blocks of a markup file.
use std::collections::HashSet;

use tree_sitter::{Language, Node};

use crate::contract::{ExtractedSymbol, Extraction, labels};
use crate::kit::slash_file_row;
use crate::md5_hex::md5_hex;
use crate::tree::{named, parse, start_line, text};

mod markup;
mod scss_grammar;

pub use markup::extract_style_blocks;

/// The language a stylesheet is written in.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Dialect {
    Css,
    Scss,
    Less,
}

impl Dialect {
    fn grammar(self) -> Language {
        match self {
            Dialect::Css => tree_sitter_css::LANGUAGE.into(),
            Dialect::Scss => scss_grammar::language(),
            Dialect::Less => tree_sitter_less::language(),
        }
    }
}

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

/// Whether `name` is written right after its mark, as `.card` is and the part of `&-part` is not.
fn follows_mark(mark: char, name: Node<'_>, src: &str) -> bool {
    src.get(..name.start_byte())
        .is_some_and(|before| before.ends_with(mark))
}

/// Whether `selector` is a part written on its parent's name and nothing else, as `&-part` is:
/// `name` starts where the `&` ends. `a&-part`, `&.part` and one the grammar could not read are not.
fn written_on_parent(selector: Node<'_>, name: Node<'_>) -> bool {
    let on_parent = match named(selector)[..] {
        [parent, part] => {
            parent.kind() == "nesting_selector"
                && part == name
                && parent.end_byte() == name.start_byte()
                && name.end_byte() > name.start_byte()
        }
        _ => false,
    };
    on_parent && !selector.has_error()
}

/// The full name `selector` gives the class or id it writes as `name` after `mark`, or `None` when
/// it has none to read: a part built at compile time (`.icon-#{$name}`, `.@{name}`), or one written
/// on the parent's name (`&-part`) where `parent`, the one class or id the rule around it names, is
/// unknown.
fn full_name(
    mark: char,
    selector: Node<'_>,
    name: Node<'_>,
    src: &str,
    parent: Option<&str>,
) -> Option<String> {
    if named(name)
        .iter()
        .any(|part| part.kind() == "interpolation")
    {
        return None;
    }
    let own = unescaped(text(name, src));
    if follows_mark(mark, name, src) {
        Some(format!("{mark}{own}"))
    } else if written_on_parent(selector, name) {
        parent.map(|parent| format!("{parent}{own}"))
    } else {
        None
    }
}

/// The mark and the name of the class or id `node` names, when it is a class or an id selector.
fn written_name(node: Node<'_>) -> Option<(char, Node<'_>)> {
    let (mark, kind) = match node.kind() {
        "class_selector" => ('.', "class_name"),
        "id_selector" => ('#', "id_name"),
        _ => return None,
    };
    let name = named(node).into_iter().find(|c| c.kind() == kind)?;
    Some((mark, name))
}

/// The classes and ids named in `node`, a selector or a list of them, in the order written.
fn names_in(
    node: Node<'_>,
    src: &str,
    rule_end: u32,
    parent: Option<&str>,
    out: &mut Vec<Selector>,
) {
    let children = named(node);
    let leaves_out = node.kind() == "pseudo_class_selector"
        && children
            .iter()
            .find(|c| c.kind() == "class_name")
            .is_some_and(|name| text(*name, src).eq_ignore_ascii_case("not"));
    for &child in &children {
        if !(leaves_out && child.kind() == "arguments") {
            names_in(child, src, rule_end, parent, out);
        }
    }
    if let Some((mark, name)) = written_name(node)
        && let Some(qualified_name) = full_name(mark, node, name, src, parent)
    {
        out.push(Selector {
            qualified_name,
            start_line: start_line(name),
            end_line: rule_end,
        });
    }
}

/// The one class or id a rule's selector list names when it names nothing else, `.card` or, below
/// that rule, `&-title`: the name a `&-part` in the rule's block is written on.
fn sole_name(selectors: Node<'_>, src: &str, parent: Option<&str>) -> Option<String> {
    let [only] = named(selectors)[..] else {
        return None;
    };
    let (mark, name) = written_name(only)?;
    let literal = match named(only)[..] {
        [_] => true,
        [_, _] => written_on_parent(only, name),
        _ => false,
    };
    literal
        .then(|| full_name(mark, only, name, src, parent))
        .flatten()
}

/// The classes and ids each rule in `node` names, nested rules after the rule that holds them.
/// `parent` is the sole name of the rule around `node`, which only SCSS and Less write names on.
fn rules_in(
    node: Node<'_>,
    src: &str,
    dialect: Dialect,
    parent: Option<&str>,
    out: &mut Vec<Selector>,
) {
    let mut inner = parent.map(str::to_string);
    for child in named(node) {
        match child.kind() {
            "selectors" => {
                let rule_end = u32::try_from(node.end_position().row + 1).unwrap_or(u32::MAX);
                names_in(child, src, rule_end, parent, out);
                inner = (dialect != Dialect::Css)
                    .then(|| sole_name(child, src, parent))
                    .flatten();
            }
            // A mixin's block is written for the rules that include it, so `&` there names none.
            "mixin_statement" | "mixin_definition" => rules_in(child, src, dialect, None, out),
            _ => rules_in(child, src, dialect, inner.as_deref(), out),
        }
    }
}

/// The classes and ids the rules of `src`, a stylesheet in `dialect`, name, in the order written.
fn selectors_of(dialect: Dialect, rel_path: &str, src: &str) -> Result<Vec<Selector>, String> {
    let tree = parse(dialect.grammar(), rel_path, src)?;
    let mut selectors = Vec::new();
    rules_in(tree.root_node(), src, dialect, None, &mut selectors);
    Ok(selectors)
}

/// The extraction of the file at `rel_path` with text `src` that names `selectors`: the file's row,
/// then one node per name, at the first place that names it.
fn extraction_of(rel_path: &str, src: &str, selectors: Vec<Selector>) -> Extraction {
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
    Extraction {
        symbols,
        ..Extraction::default()
    }
}

pub fn extract_css(rel_path: &str, src: &str) -> Result<Extraction, String> {
    Ok(extraction_of(
        rel_path,
        src,
        selectors_of(Dialect::Css, rel_path, src)?,
    ))
}

pub fn extract_scss(rel_path: &str, src: &str) -> Result<Extraction, String> {
    Ok(extraction_of(
        rel_path,
        src,
        selectors_of(Dialect::Scss, rel_path, src)?,
    ))
}

pub fn extract_less(rel_path: &str, src: &str) -> Result<Extraction, String> {
    Ok(extraction_of(
        rel_path,
        src,
        selectors_of(Dialect::Less, rel_path, src)?,
    ))
}

#[cfg(test)]
mod tests {
    use super::{extract_css, extract_less, extract_scss, extract_style_blocks, unescaped};
    use crate::contract::Extraction;

    /// Each selector node of `src`: its name and lines.
    fn selectors(src: &str) -> Vec<(String, u32, u32)> {
        selectors_of(extract_css("site.css", src))
    }

    /// Each selector node of an extraction: its name and lines.
    fn selectors_of(extraction: Result<Extraction, String>) -> Vec<(String, u32, u32)> {
        let out = extraction.expect("a stylesheet");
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

    fn names_of(extraction: Result<Extraction, String>) -> Vec<String> {
        let selectors = selectors_of(extraction);
        selectors.into_iter().map(|(name, ..)| name).collect()
    }

    fn scss(src: &str) -> Vec<String> {
        names_of(extract_scss("site.scss", src))
    }

    fn less(src: &str) -> Vec<String> {
        names_of(extract_less("site.less", src))
    }

    fn page(src: &str) -> Vec<(String, u32, u32)> {
        selectors_of(extract_style_blocks("page.html", src))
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

    #[test]
    fn css_part_written_on_a_parent_is_no_name_in_plain_css() {
        assert_eq!(names(".a { &-b { top: 0 } &.c { top: 0 } }"), [".a", ".c"]);
    }

    #[test]
    fn css_scss_and_less_read_plain_and_nested_rules() {
        let src = ".card,\n#main {\n  .title > .icon { top: 0 }\n  &.active:hover { top: 0 }\n  @media print { .note { top: 0 } }\n}\n.card { top: 1px }\n";
        let expected = [
            (".card", 1, 6),
            ("#main", 2, 6),
            (".title", 3, 3),
            (".icon", 3, 3),
            (".active", 4, 4),
            (".note", 5, 5),
        ]
        .map(|(name, start, end)| (name.to_string(), start, end));
        assert_eq!(selectors_of(extract_scss("site.scss", src)), expected);
        assert_eq!(selectors_of(extract_less("site.less", src)), expected);
    }

    #[test]
    fn css_part_on_a_sole_literal_parent_has_its_full_name() {
        let src = ".card { &-title { top: 0 } &__body, &--wide { &-inner { top: 0 } } .x & + &-next:hover { top: 0 } @media print { &-print { top: 0 } } }\n#main { &-part { top: 0 } }\n.menu { &__item { &--on { top: 0 } } .entry { &-icon { top: 0 } } }";
        let expected = [
            ".card",
            ".card-title",
            ".card__body",
            ".card--wide",
            ".x",
            ".card-next",
            ".card-print",
            "#main",
            "#main-part",
            ".menu",
            ".menu__item",
            ".menu__item--on",
            ".entry",
            ".entry-icon",
        ];
        assert_eq!(scss(src), expected);
        assert_eq!(less(src), expected);
        assert_eq!(
            selectors_of(extract_scss(
                "site.scss",
                ".card {\n  top: 0;\n  &-title {\n    top: 0;\n  }\n}\n"
            )),
            [
                (".card".to_string(), 1, 6),
                (".card-title".to_string(), 3, 5)
            ]
        );
    }

    #[test]
    fn css_part_on_any_other_parent_gives_no_node() {
        let src = ".a, .b { &-x { top: 0 } }\n.c.d { &-x { top: 0 } }\n.e .f { &-x { top: 0 } }\nli { &-x { top: 0 } }\n.g:hover { &-x { top: 0 } }\n.h { &.i { &-x { top: 0 } } }\n&-top { top: 0 }";
        let expected = [".a", ".b", ".c", ".d", ".e", ".f", ".g", ".h", ".i"];
        assert_eq!(scss(src), expected);
        assert_eq!(less(src), expected);
    }

    #[test]
    fn css_parent_written_beside_a_tag_or_a_state_adds_no_name() {
        let src = ".thumb {\n  a&:focus,\n  a&.active { top: 0 }\n  &:hover, &::before, &[x], & > & { top: 0 }\n  &-a:hover &-b.c { top: 0 }\n  &#id { top: 0 }\n  &_u { top: 0 }\n}";
        let expected = [
            ".thumb", ".active", ".thumb-a", ".thumb-b", ".c", "#id", ".thumb_u",
        ];
        assert_eq!(scss(src), expected);
        assert_eq!(less(src), expected);
    }

    #[test]
    fn css_scss_names_built_at_compile_time_and_what_is_no_rule_give_no_node() {
        assert_eq!(
            scss(
                "$gap: 4px;\n.icon-#{$name} { top: $gap }\n#{$sel}-x { top: 0 }\n#pane-#{$i} { top: 0 }\n.set-#{$a} { &-part { top: 0 } }\n.card { &-#{$b} { top: 0 } }"
            ),
            [".card"]
        );
        assert_eq!(
            scss(
                "%quiet { top: 0 }\n%loud { &-part { top: 0 } }\n.card { @extend %quiet; @extend .base; }"
            ),
            [".card"]
        );
        assert_eq!(
            scss(
                "@mixin box($x) { top: $x; &-edge { top: 0 } .inside { top: 0 } }\n@function half($a) { @return $a / 2; }\n.card { @include box(1px); &-title { top: half(2px) } }\n// .gone { top: 0 }"
            ),
            [".inside", ".card", ".card-title"]
        );
        assert_eq!(
            scss(
                "@use \"sass:math\";\n@if $on { .lit { top: 0 } } @else { .dim { top: 0 } }\n.card { @include wide { &-row { top: 0 } } }"
            ),
            [".lit", ".dim", ".card", ".card-row"]
        );
    }

    #[test]
    fn css_less_names_built_at_compile_time_and_what_is_no_rule_give_no_node() {
        assert_eq!(
            less(
                "@gap: 4px;\n.@{name} { top: @gap }\n.icon-@{name} { top: 0 }\n.card { &-@{part} { top: 0 } }"
            ),
            [".card"]
        );
        assert_eq!(
            less(
                ".box(@x) { top: @x; &-edge { top: 0 } .inside { top: 0 } }\n.quiet() { top: 0 }\n.card { .box(1px); .quiet(); .plain; &:extend(.base all); &-title { top: 0 } }\n.plain { top: 0 }\n// .gone { top: 0 }"
            ),
            [".inside", ".card", ".card-title", ".plain"]
        );
    }

    #[test]
    fn css_style_blocks_are_read_at_their_lines_in_the_file() {
        let src = "<!doctype html>\n<html><head>\n<style>\n.box,\n#top { top: 0 }\n</style>\n<script>const s = \"<style>.in-script { }</style>\";</script>\n</head>\n<body><!-- <style>.in-comment { }</style> -->\n<p class=\"in-markup\">a</p><style>.late {\n top: 0 }</style><style></style>\n</body></html>\n";
        assert_eq!(
            page(src),
            [(".box", 4, 5), ("#top", 5, 5), (".late", 10, 11)].map(|(name, start, end)| (
                name.to_string(),
                start,
                end
            ))
        );
        assert_eq!(page("<p class=\"a\">no block</p>\n"), []);
        assert_eq!(page(""), []);
    }

    #[test]
    fn css_style_block_is_read_in_the_language_its_lang_names() {
        let component = "<template>\n  <p :class=\"{ on: a < b }\">{{ a > b }}</p>\n</template>\n<script>\nexport default {};\n</script>\n<style lang=\"scss\" scoped>\n.card {\n  &-title { top: 0 }\n}\n</style>\n<style lang='less'>\n.pane { &-edge { top: 0 } .@{x} { top: 0 } }\n</style>\n<style lang=\"css\">\n.plain { &-not { top: 0 } }\n</style>\n<style lang=\"stylus\">\n.other\n  top 0\n</style>\n<style>\n.card { top: 1px }\n.last { top: 0 }\n</style>\n";
        assert_eq!(
            selectors_of(extract_style_blocks("Card.vue", component)),
            [
                (".card", 8, 10),
                (".card-title", 9, 9),
                (".pane", 13, 13),
                (".pane-edge", 13, 13),
                (".plain", 16, 16),
                (".last", 24, 24),
            ]
            .map(|(name, start, end)| (name.to_string(), start, end))
        );
        let svelte = "<script>\n  let n = 0;\n</script>\n{#if n < 1}<b class=\"x\">{n}</b>{/if}\n<style>\n  .count { top: 0 }\n  :global(.app) #n { top: 0 }\n</style>\n";
        assert_eq!(
            names_of(extract_style_blocks("Count.svelte", svelte)),
            [".count", ".app", "#n"]
        );
    }

    #[test]
    fn css_html_file_gives_its_style_blocks_and_the_names_its_tags_write() {
        let page = "<style>\n.card { top: 0 }\n</style>\n<p class=\"card\" id=\"main\">a</p>\n";
        let out = crate::extract_file("html", "page.html", page).expect("an HTML file is read");
        let symbols: Vec<(&str, &str)> = out
            .symbols
            .iter()
            .map(|s| (s.kind.as_str(), s.qualified_name.as_str()))
            .collect();
        assert_eq!(symbols, [("file", "page.html"), ("selector", ".card")]);
        let uses: Vec<(&str, &str, u32)> = out
            .edges
            .iter()
            .map(|e| (e.kind.as_str(), e.dst_name.as_str(), e.line))
            .collect();
        assert_eq!(
            uses,
            [("uses_selector", ".card", 4), ("uses_selector", "#main", 4)]
        );
    }

    #[test]
    fn css_html_file_whose_style_block_is_too_deep_to_read_keeps_the_names_its_tags_write() {
        let deep = crate::MAX_DEPTH;
        let sheet = format!("{}{}", ".a { ".repeat(deep), "}".repeat(deep));
        let page = format!("<style>{sheet}</style>\n<p class=\"card\">a</p>\n");
        let out = crate::on_deep_stack(|| {
            assert!(extract_style_blocks("page.html", &page).is_err());
            crate::extract_file("html", "page.html", &page)
        })
        .expect("a thread")
        .expect("an HTML file is read");
        assert_eq!(out.symbols.len(), 1);
        let uses: Vec<&str> = out.edges.iter().map(|e| e.dst_name.as_str()).collect();
        assert_eq!(uses, [".card"]);
    }
}
