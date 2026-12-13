//! The part every settings format shares, as src/languages/settings/keys.ts gives it: a format lists
//! the keys of a file, each by its path and line, and this turns them into `setting` nodes. No
//! value is ever stored: a node holds the key's name and line only.
use std::collections::{HashMap, HashSet};

use crate::contract::{ExtractedSymbol, Extraction, labels};
use crate::md5_hex::md5_hex;

/// One key as a format reads it: its path in the file, outermost part first, and its line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettingKey {
    pub path: Vec<String>,
    pub line: u32,
}

/// A part as it is written in a name: as it is, unless it would read as more than one part or as a
/// quoted one; then as a JSON string, so two different paths never share a name.
fn written_part(part: &str) -> String {
    if part.is_empty() || part.contains(['"', '.']) {
        serde_json::to_string(part).expect("a string always serializes")
    } else {
        part.to_string()
    }
}

/// A key's qualified name: its path's parts joined by a dot, `server.port`; a part that holds a dot
/// or a quote is quoted, `"a.b".c`.
pub fn setting_name<S: AsRef<str>>(path: &[S]) -> String {
    path.iter()
        .map(|part| written_part(part.as_ref()))
        .collect::<Vec<_>>()
        .join(".")
}

/// The file's own row, as `extractFile` writes it, with the empty doc a settings file keeps: its
/// leading comment may hold a value, such as a key commented out.
fn file_row(rel_path: &str, src: &str) -> ExtractedSymbol {
    let lines = src.matches('\n').count() + 1;
    ExtractedSymbol {
        kind: labels::FILE.to_string(),
        qualified_name: rel_path.to_string(),
        signature: rel_path.to_string(),
        doc: String::new(),
        start_line: 1,
        end_line: u32::try_from(lines).unwrap_or(u32::MAX),
        body_hash: md5_hex(src),
        exported: 0,
        parent: None,
        ..ExtractedSymbol::default()
    }
}

/// The extraction of a settings file whose format lists `keys`: the file's row, then one `setting`
/// node per key name, its parent the nearest key above it, else the file. A key written twice is
/// one node, at its first line; nodes come by depth, then line, so a parent's row comes first.
pub fn extraction(rel_path: &str, src: &str, mut keys: Vec<SettingKey>) -> Extraction {
    keys.sort_by_key(|key| key.line);
    let mut seen = HashSet::new();
    let mut first: Vec<(String, SettingKey)> = Vec::new();
    for key in keys {
        let name = setting_name(&key.path);
        if seen.insert(name.clone()) {
            first.push((name, key));
        }
    }
    first.sort_by_key(|(_, key)| (key.path.len(), key.line));

    let mut symbols = vec![file_row(rel_path, src)];
    let mut ids: HashMap<String, usize> = HashMap::new();
    for (name, key) in first {
        let parent = (1..key.path.len())
            .rev()
            .find_map(|depth| ids.get(&setting_name(&key.path[..depth])).copied())
            .unwrap_or(0);
        symbols.push(ExtractedSymbol {
            kind: labels::SETTING.to_string(),
            qualified_name: name.clone(),
            signature: String::new(),
            doc: String::new(),
            start_line: key.line,
            end_line: key.line,
            body_hash: md5_hex(&name),
            exported: 0,
            parent: Some(parent),
            ..ExtractedSymbol::default()
        });
        ids.insert(name, symbols.len() - 1);
    }
    Extraction {
        symbols,
        ..Extraction::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_quotes_a_part_that_holds_a_dot_or_a_quote() {
        assert_eq!(setting_name(&["server", "port"]), "server.port");
        assert_eq!(setting_name(&["a.b", "c"]), "\"a.b\".c");
        assert_eq!(setting_name(&["say \"hi\""]), "\"say \\\"hi\\\"\"");
        assert_eq!(setting_name(&[""]), "\"\"");
    }

    #[test]
    fn a_key_written_twice_is_one_node_at_its_first_line_under_the_key_above() {
        let key = |path: &[&str], line| SettingKey {
            path: path.iter().map(|p| p.to_string()).collect(),
            line,
        };
        let out = extraction(
            "x.ini",
            "a\nb\n",
            vec![key(&["s", "k"], 3), key(&["s"], 2), key(&["s"], 5)],
        );
        let rows: Vec<_> = out
            .symbols
            .iter()
            .map(|s| (s.qualified_name.as_str(), s.start_line, s.parent))
            .collect();
        assert_eq!(
            rows,
            vec![("x.ini", 1, None), ("s", 2, Some(0)), ("s.k", 3, Some(1))]
        );
        assert_eq!(out.symbols[0].end_line, 3);
    }
}
