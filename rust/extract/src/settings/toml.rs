//! TOML files, as src/languages/settings/toml.ts reads them through tree-sitter's TOML grammar:
//! each key of a table or an inline table is a key, its path the keys above it then its own, so a
//! dotted key `a.b = 1` and a table head `[a.b]` each give `a` and `a.b`. An array, and an array of
//! tables `[[x]]`, is the one key that holds it, and nothing in it is a key: not the keys of each
//! `[[x]]`, nor a table `[x.y]` that extends its last element.
use std::collections::HashSet;

use tree_sitter::Node;

use super::keys::{SettingKey, setting_name};
use super::quoted::unquoted;
use crate::tree::{named, parse, start_line, text};

const KEYS: [&str; 3] = ["bare_key", "quoted_key", "dotted_key"];

/// The parts a key is written with: one for a bare or quoted key, each of a dotted key's.
fn key_parts(key: Node<'_>, src: &str) -> Vec<String> {
    match key.kind() {
        "dotted_key" => named(key)
            .into_iter()
            .flat_map(|part| key_parts(part, src))
            .collect(),
        "quoted_key" => vec![unquoted(text(key, src))],
        "bare_key" => vec![text(key, src).to_string()],
        _ => Vec::new(),
    }
}

/// The key a pair or a table head writes, or None when the grammar found none.
fn key_of(node: Node<'_>) -> Option<Node<'_>> {
    named(node).into_iter().find(|c| KEYS.contains(&c.kind()))
}

/// Each path a key written at `line` makes, from the first part past `above` to the whole key.
fn paths_of(above: &[String], parts: &[String], line: u32) -> Vec<SettingKey> {
    (1..=parts.len())
        .map(|end| SettingKey {
            path: [above, &parts[..end]].concat(),
            line,
        })
        .collect()
}

fn pair_keys(pair: Node<'_>, above: &[String], src: &str) -> Vec<SettingKey> {
    let Some(key) = key_of(pair) else {
        return Vec::new();
    };
    let parts = key_parts(key, src);
    if parts.is_empty() {
        return Vec::new();
    }
    let path = [above, &parts].concat();
    let mut out = paths_of(above, &parts, start_line(key));
    if let Some(value) = named(pair).pop().filter(|v| v.kind() == "inline_table") {
        for inner in named(value).into_iter().filter(|c| c.kind() == "pair") {
            out.extend(pair_keys(inner, &path, src));
        }
    }
    out
}

pub fn keys(rel_path: &str, src: &str) -> Result<Vec<SettingKey>, String> {
    let tree = parse(tree_sitter_toml_ng::LANGUAGE.into(), rel_path, src)?;
    // The arrays of tables written so far, by name: a head under one is inside a list.
    let mut arrays: HashSet<String> = HashSet::new();
    let under_array = |arrays: &HashSet<String>, path: &[String], up_to: usize| {
        (1..=up_to.min(path.len())).any(|end| arrays.contains(&setting_name(&path[..end])))
    };
    let mut out = Vec::new();
    for child in named(tree.root_node()) {
        if child.kind() == "pair" {
            out.extend(pair_keys(child, &[], src));
            continue;
        }
        if child.kind() != "table" && child.kind() != "table_array_element" {
            continue;
        }
        let Some(head) = key_of(child) else {
            continue;
        };
        let path = key_parts(head, src);
        if path.is_empty() {
            continue;
        }
        if child.kind() == "table_array_element" {
            if under_array(&arrays, &path, path.len() - 1) {
                continue;
            }
            arrays.insert(setting_name(&path));
            out.extend(paths_of(&[], &path, start_line(head)));
            continue;
        }
        if under_array(&arrays, &path, path.len()) {
            continue;
        }
        out.extend(paths_of(&[], &path, start_line(head)));
        for pair in named(child).into_iter().filter(|c| c.kind() == "pair") {
            out.extend(pair_keys(pair, &path, src));
        }
    }
    Ok(out)
}
