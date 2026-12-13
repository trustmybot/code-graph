//! The names nearest a lookup that found nothing: the twin of `nearestNames` in src/lookups.ts.
//! Lengths and edits count UTF-16 code units, as JavaScript counts them.
use crate::areas::AreaFilter;
use crate::js_text::{is_js_space, js_trim, locale_compare, utf16_len};
use rusqlite::{Connection, OptionalExtension, params};

/// How many names are offered: `NEAREST_MAX`.
const NEAREST_MAX: usize = 5;
/// The letters a candidate shares with the query, so the SQL index bounds them: `NEAR_PREFIX`.
const NEAR_PREFIX: usize = 3;
const NEAR_CANDIDATES_MAX: i64 = 2000;

/// A name the graph holds, offered when a lookup finds nothing: `NearName`.
#[derive(Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NearName {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
}

/// `editDistance`: the Levenshtein distance between `a` and `b` over their UTF-16 code units.
pub fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<u16> = a.encode_utf16().collect();
    let b: Vec<u16> = b.encode_utf16().collect();
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    for i in 1..=a.len() {
        let mut current = vec![i; b.len() + 1];
        for j in 1..=b.len() {
            let substitution = previous[j - 1] + usize::from(a[i - 1] != b[j - 1]);
            current[j] = (previous[j] + 1).min(current[j - 1] + 1).min(substitution);
        }
        previous = current;
    }
    previous[b.len()]
}

/// The extension of `query` as `/\.([A-Za-z]+)$/` finds it.
fn letters_extension(query: &str) -> Option<&str> {
    let (_, extension) = query.rsplit_once('.')?;
    (!extension.is_empty() && extension.chars().all(|c| c.is_ascii_alphabetic()))
        .then_some(extension)
}

/// `nearKey`: the name part of a lookup query, lower case; `None` for a file path (one holding a `/`,
/// or ending in the extension of a file the layer holds), whose last part is no name.
pub fn near_key(db: &Connection, layer: &str, query: &str) -> rusqlite::Result<Option<String>> {
    let parts: Vec<&str> = query.split("::").flat_map(|part| part.split('#')).collect();
    if parts.len() == 1 {
        if query.contains('/') {
            return Ok(None);
        }
        if let Some(extension) = letters_extension(query) {
            let held = db
                .prepare_cached("SELECT 1 FROM files WHERE layer = ? AND path LIKE ? LIMIT 1")?
                .query_row(params![layer, format!("%.{extension}")], |_| Ok(()))
                .optional()?;
            if held.is_some() {
                return Ok(None);
            }
        }
    }
    let last = parts.last().copied().unwrap_or("");
    let name = last.rsplit('.').next().unwrap_or("");
    let key = js_trim(name).to_lowercase();
    Ok((!key.is_empty() && !key.chars().any(|c| is_js_space(c) || c == '/')).then_some(key))
}

/// The first `units` UTF-16 code units of `text`, as `text.slice(0, units)`; a surrogate pair cut in
/// two leaves U+FFFD, as a lone surrogate becomes when bound to SQLite.
fn utf16_prefix(text: &str, units: usize) -> String {
    let prefix: Vec<u16> = text.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&prefix)
}

/// `nearestNames(db, layer, query, filter)`: up to five symbols whose names are nearest `query`, with
/// `filter` only those whose own areas it allows; a name
/// equal but for case first, then names sharing a prefix with it or a small edit away, the closest
/// first, ties by the shorter name, then by qualified name and path as `localeCompare` orders them.
pub fn nearest_names(
    db: &Connection,
    layer: &str,
    query: &str,
    filter: Option<&AreaFilter>,
) -> rusqlite::Result<Vec<NearName>> {
    let Some(key) = near_key(db, layer, query)? else {
        return Ok(Vec::new());
    };
    let key_len = utf16_len(&key);
    let prefix = utf16_prefix(&key, NEAR_PREFIX);
    let rows: Vec<(String, String, String, String)> = db
        .prepare(
            "SELECT s.qualified_name, s.name, s.kind, s.path FROM symbols s
              WHERE s.layer = ? AND s.kind <> 'file' AND s.unnamed = 0
                AND s.name >= ? COLLATE NOCASE AND s.name < ? COLLATE NOCASE
              ORDER BY abs(length(s.name) - ?), s.name
              LIMIT ?",
        )?
        .query_map(
            params![
                layer,
                prefix,
                format!("{prefix}\u{10FFFF}"),
                i64::try_from(key_len).unwrap_or(i64::MAX),
                NEAR_CANDIDATES_MAX
            ],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?
        .collect::<rusqlite::Result<_>>()?;
    let max_edits = (key_len / 3).max(1);
    let mut ranked: Vec<(NearName, usize, usize)> = Vec::new();
    for (qualified_name, name, kind, path) in rows {
        if let Some(filter) = filter
            && !filter.keeps_symbol(db, layer, &path, &qualified_name)?
        {
            continue;
        }
        let lower = name.to_lowercase();
        let distance = edit_distance(&key, &lower);
        let shares_prefix = lower.starts_with(&key) || key.starts_with(&lower);
        if distance > max_edits && !shares_prefix {
            continue;
        }
        let length = utf16_len(&name);
        ranked.push((
            NearName {
                qualified_name,
                kind,
                path,
            },
            distance,
            length,
        ));
    }
    ranked.sort_by(|a, b| {
        a.1.cmp(&b.1)
            .then(a.2.cmp(&b.2))
            .then_with(|| locale_compare(&a.0.qualified_name, &b.0.qualified_name))
            .then_with(|| locale_compare(&a.0.path, &b.0.path))
    });
    ranked.truncate(NEAREST_MAX);
    Ok(ranked.into_iter().map(|(near, _, _)| near).collect())
}

#[cfg(test)]
mod tests {
    use super::{edit_distance, near_key, utf16_prefix};
    use rusqlite::Connection;

    #[test]
    fn edit_distance_counts_utf16_code_units() {
        assert_eq!(edit_distance("", ""), 0);
        assert_eq!(edit_distance("kitten", "sitting"), 3);
        assert_eq!(edit_distance("abc", ""), 3);
        assert_eq!(edit_distance("café", "cafe"), 1);
        // A character outside the BMP is two code units in JavaScript, so it takes two edits.
        assert_eq!(edit_distance("a😀", "a"), 2);
        assert_eq!(edit_distance("😀", "😁"), 1);
    }

    fn graph_with_file(path: &str) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE files (layer TEXT NOT NULL, path TEXT NOT NULL)")
            .unwrap();
        db.execute("INSERT INTO files VALUES ('base', ?)", [path])
            .unwrap();
        db
    }

    #[test]
    fn near_key_takes_the_last_part_of_a_qualified_name() {
        let db = graph_with_file("src/a.ts");
        let key = |query: &str| near_key(&db, "base", query).unwrap();
        assert_eq!(key("Store.openGraph").as_deref(), Some("opengraph"));
        assert_eq!(key("src/a.ts#Store.Open ").as_deref(), Some("open"));
        assert_eq!(key("crate::graph::Reader").as_deref(), Some("reader"));
        assert_eq!(key("Plain").as_deref(), Some("plain"));
    }

    #[test]
    fn near_key_is_none_for_a_file_path_or_no_name() {
        let db = graph_with_file("src/a.ts");
        let key = |query: &str| near_key(&db, "base", query).unwrap();
        assert_eq!(key("src/a"), None);
        // The layer holds a .ts file, so `index.ts` is a file name; it holds no .md file.
        assert_eq!(key("index.ts"), None);
        assert_eq!(key("README.md").as_deref(), Some("md"));
        assert_eq!(key("Store."), None);
        assert_eq!(key("a#two words"), None);
        assert_eq!(key("a#b/c"), None);
    }

    #[test]
    fn a_prefix_cut_in_a_surrogate_pair_is_lossy() {
        assert_eq!(utf16_prefix("abcd", 3), "abc");
        assert_eq!(utf16_prefix("ab😀", 3), "ab\u{FFFD}");
    }
}
