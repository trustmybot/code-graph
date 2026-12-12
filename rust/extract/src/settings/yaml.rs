//! YAML files, as src/languages/settings/yaml.ts reads them through tree-sitter's YAML grammar: each
//! key of a mapping is a key, its path the keys above it then its own, in each document of the
//! file. A sequence is the one key that holds it, and nothing in it is a key. A merge key (`<<`) is
//! no key and an alias is not expanded. A scalar key is named by its text as written, its quotes
//! taken off; a key that is a mapping, a sequence or an alias is none. A document whose top is not
//! a mapping gives none.
use tree_sitter::Node;

use super::keys::SettingKey;
use super::quoted::unquoted;
use crate::tree::{named, parse, start_line, text};

const MAPPINGS: [&str; 2] = ["block_mapping", "flow_mapping"];
const SCALARS: [&str; 3] = ["plain_scalar", "double_quote_scalar", "single_quote_scalar"];

/// The mapping a node holds past its anchor and tag, or None when it holds anything else.
fn mapping_in(node: Option<Node<'_>>) -> Option<Node<'_>> {
    named(node?)
        .into_iter()
        .find(|c| MAPPINGS.contains(&c.kind()))
}

/// A key's scalar past its anchor and tag, or None for a key that is a mapping, a sequence, an
/// alias or empty.
fn scalar_in(key: Node<'_>) -> Option<Node<'_>> {
    named(key)
        .into_iter()
        .find(|c| c.kind() != "anchor" && c.kind() != "tag")
        .filter(|c| SCALARS.contains(&c.kind()))
}

fn mapping_keys(mapping: Node<'_>, above: &[String], src: &str) -> Vec<SettingKey> {
    let mut out = Vec::new();
    for entry in named(mapping) {
        // In a flow mapping, `{a, b: 1}`, an entry with no value is a key alone.
        let alone = entry.kind() == "flow_node";
        let key = match entry.kind() {
            "flow_node" => Some(entry),
            "block_mapping_pair" | "flow_pair" => entry.child_by_field_name("key"),
            _ => None,
        };
        let Some(scalar) = key.and_then(scalar_in) else {
            continue;
        };
        let written = text(scalar, src);
        let plain = scalar.kind() == "plain_scalar";
        if plain && written == "<<" {
            continue;
        }
        let mut path = above.to_vec();
        path.push(if plain {
            written.to_string()
        } else {
            unquoted(written)
        });
        out.push(SettingKey {
            path: path.clone(),
            line: start_line(scalar),
        });
        if !alone && let Some(inner) = mapping_in(entry.child_by_field_name("value")) {
            out.extend(mapping_keys(inner, &path, src));
        }
    }
    out
}

pub fn keys(rel_path: &str, src: &str) -> Result<Vec<SettingKey>, String> {
    let tree = parse(tree_sitter_yaml::LANGUAGE.into(), rel_path, src)?;
    Ok(named(tree.root_node())
        .into_iter()
        .filter(|c| c.kind() == "document")
        .flat_map(|document| {
            let top = named(document)
                .into_iter()
                .find(|c| c.kind() == "block_node" || c.kind() == "flow_node");
            mapping_in(top).map_or_else(Vec::new, |mapping| mapping_keys(mapping, &[], src))
        })
        .collect())
}
