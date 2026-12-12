//! JSON files and JSON with Comments, as src/languages/settings/json.ts reads them through
//! tree-sitter's JSON grammar: each key of an object is a key, its path the keys above it then its
//! own. An array is the one key that holds it, and nothing in it is a key. A file whose top is not
//! an object gives none.
use tree_sitter::Node;

use super::keys::SettingKey;
use super::quoted::unquoted;
use crate::tree::{named, parse, start_line, text};

fn object_keys(object: Node<'_>, above: &[String], src: &str) -> Vec<SettingKey> {
    let mut out = Vec::new();
    for pair in named(object).into_iter().filter(|c| c.kind() == "pair") {
        let Some(key) = pair
            .child_by_field_name("key")
            .filter(|k| k.kind() == "string")
        else {
            continue;
        };
        let mut path = above.to_vec();
        path.push(unquoted(text(key, src)));
        out.push(SettingKey {
            path: path.clone(),
            line: start_line(key),
        });
        if let Some(value) = pair
            .child_by_field_name("value")
            .filter(|v| v.kind() == "object")
        {
            out.extend(object_keys(value, &path, src));
        }
    }
    out
}

pub fn keys(rel_path: &str, src: &str) -> Result<Vec<SettingKey>, String> {
    let tree = parse(tree_sitter_json::LANGUAGE.into(), rel_path, src)?;
    Ok(named(tree.root_node())
        .into_iter()
        .filter(|c| c.kind() == "object")
        .flat_map(|object| object_keys(object, &[], src))
        .collect())
}
