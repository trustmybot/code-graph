//! The `<style>` blocks of a markup file (CODE_GRAPH.md, "Stylesheet selectors"): an HTML page, or
//! a Vue or Svelte component, whose blocks tree-sitter's HTML grammar finds as it finds a page's.
//! Each block is read as the stylesheet its `lang` names, and its lines are counted in the file.
use tree_sitter::Node;

use super::{Dialect, Selector, extraction_of, selectors_of};
use crate::contract::Extraction;
use crate::tree::{named, parse, text};

/// The value of the attribute `name` on a start tag, or `None` when the tag has none or gives it no
/// value.
fn attribute<'a>(start_tag: Node<'_>, name: &str, src: &'a str) -> Option<&'a str> {
    named(start_tag)
        .into_iter()
        .filter(|child| child.kind() == "attribute")
        .find_map(|attribute| {
            let parts = named(attribute);
            let key = parts.first().filter(|k| k.kind() == "attribute_name")?;
            if !text(*key, src).eq_ignore_ascii_case(name) {
                return None;
            }
            let value = parts.get(1)?;
            Some(match value.kind() {
                "quoted_attribute_value" => named(*value).first().map_or("", |v| text(*v, src)),
                _ => text(*value, src),
            })
        })
}

/// The stylesheet language a `<style>` block is written in: CSS unless its `lang` names SCSS or
/// Less, and `None` for a language no grammar here reads (`lang="stylus"`).
fn dialect_of(style: Node<'_>, src: &str) -> Option<Dialect> {
    let start_tag = named(style)
        .into_iter()
        .find(|child| child.kind() == "start_tag")?;
    match attribute(start_tag, "lang", src) {
        None => Some(Dialect::Css),
        Some(lang) if lang.eq_ignore_ascii_case("css") => Some(Dialect::Css),
        Some(lang) if lang.eq_ignore_ascii_case("scss") => Some(Dialect::Scss),
        Some(lang) if lang.eq_ignore_ascii_case("less") => Some(Dialect::Less),
        Some(_) => None,
    }
}

/// The classes and ids the `<style>` blocks in `node` name, each at its line in the file.
fn blocks_in(
    node: Node<'_>,
    rel_path: &str,
    src: &str,
    out: &mut Vec<Selector>,
) -> Result<(), String> {
    for child in named(node) {
        if child.kind() != "style_element" {
            blocks_in(child, rel_path, src, out)?;
            continue;
        }
        let Some(dialect) = dialect_of(child, src) else {
            continue;
        };
        for sheet in named(child) {
            if sheet.kind() != "raw_text" {
                continue;
            }
            let lines_before = u32::try_from(sheet.start_position().row).unwrap_or(u32::MAX);
            for selector in selectors_of(dialect, rel_path, text(sheet, src))? {
                out.push(Selector {
                    start_line: selector.start_line.saturating_add(lines_before),
                    end_line: selector.end_line.saturating_add(lines_before),
                    ..selector
                });
            }
        }
    }
    Ok(())
}

pub fn extract_style_blocks(rel_path: &str, src: &str) -> Result<Extraction, String> {
    let tree = parse(tree_sitter_html::LANGUAGE.into(), rel_path, src)?;
    let mut selectors = Vec::new();
    blocks_in(tree.root_node(), rel_path, src, &mut selectors)?;
    Ok(extraction_of(rel_path, src, selectors))
}
