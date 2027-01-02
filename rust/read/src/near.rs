//! The names nearest a lookup that found nothing.
//! Lengths and edits count UTF-16 code units, as JavaScript counts them.
use crate::areas::AreaFilter;
use crate::find::{self, FILE_KIND, SYMBOL_ROW_COLUMNS, SymbolRow, symbol_row};
use crate::js_text::{is_js_space, js_trim, locale_compare, utf16_len};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashSet;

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

/// Whether `query` reads as a file path: it holds a `/`, or it ends in the extension of a file the
/// layer holds.
pub fn is_file_path(db: &Connection, layer: &str, query: &str) -> rusqlite::Result<bool> {
    if query.contains('/') {
        return Ok(true);
    }
    let Some(extension) = letters_extension(query) else {
        return Ok(false);
    };
    let held = db
        .prepare_cached("SELECT 1 FROM files WHERE layer = ? AND path LIKE ? LIMIT 1")?
        .query_row(params![layer, format!("%.{extension}")], |_| Ok(()))
        .optional()?;
    Ok(held.is_some())
}

/// `nearKey`: the name part of a lookup query, lower case; `None` for a file path (one holding a `/`,
/// or ending in the extension of a file the layer holds), whose last part is no name.
pub fn near_key(db: &Connection, layer: &str, query: &str) -> rusqlite::Result<Option<String>> {
    let parts: Vec<&str> = query.split("::").flat_map(|part| part.split('#')).collect();
    if parts.len() == 1 && is_file_path(db, layer, query)? {
        return Ok(None);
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

/// How a symbol has the name asked, the nearest first: code that has the whole name, in the order a lookup
/// by name takes it (`find::named_rows`) with a nested ending in another letter case last, then any other.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Has {
    Name,
    Ending,
    NameInOtherCase,
    EndingInOtherCase,
    Part,
}

impl Has {
    fn of(row: &SymbolRow, name: &str) -> Has {
        if !row.is_code() {
            return Has::Part;
        }
        let (full, asked) = (row.qualified_name.as_bytes(), name.as_bytes());
        let ends = full.len() > asked.len() && {
            let (before, end) = full.split_at(full.len() - asked.len());
            before.ends_with(b".") && end.eq_ignore_ascii_case(asked)
        };
        if row.name == name || row.qualified_name == name {
            Has::Name
        } else if find::is_named(row, name) {
            Has::Ending
        } else if row.name.eq_ignore_ascii_case(name)
            || row.qualified_name.eq_ignore_ascii_case(name)
        {
            Has::NameInOtherCase
        } else if ends {
            Has::EndingInOtherCase
        } else {
            Has::Part
        }
    }
}

/// The names nearest the one asked, and whether the first is that whole name but for letter case.
#[derive(Default)]
pub(crate) struct Nearest {
    pub(crate) names: Vec<NearName>,
    pub(crate) same_but_for_case: bool,
}

/// `nearestNames(db, layer, query, filter)`: up to five symbols whose names are nearest `query`, with
/// `filter` only those whose own areas it allows. Code that has the whole name, also nested and in any
/// letter case, comes first (`Has`). Then a name whose last part is equal but for case, then names sharing
/// a prefix with it or a small edit away, the closest first, ties by the shorter name, then by qualified
/// name and path as `localeCompare` orders them.
pub fn nearest_names(
    db: &Connection,
    layer: &str,
    query: &str,
    filter: Option<&AreaFilter>,
) -> rusqlite::Result<Vec<NearName>> {
    Ok(nearest(db, layer, query, filter)?.names)
}

/// `nearest_names` with what the first of them is to the name asked.
pub(crate) fn nearest(
    db: &Connection,
    layer: &str,
    query: &str,
    filter: Option<&AreaFilter>,
) -> rusqlite::Result<Nearest> {
    let Some(key) = near_key(db, layer, query)? else {
        return Ok(Nearest::default());
    };
    let asked = js_trim(query);
    let key_len = utf16_len(&key);
    let prefix = utf16_prefix(&key, NEAR_PREFIX);
    // Nested code is stored under its full name alone, which shares no prefix with its ending.
    let (mut rows, own_constructors) =
        find::without_own_constructors(db, find::code_ending_in(db, layer, asked)?)?;
    let listed: HashSet<i64> = rows
        .iter()
        .chain(&own_constructors)
        .map(|row| row.id)
        .collect();
    let near: Vec<SymbolRow> = db
        .prepare(&format!(
            "SELECT {SYMBOL_ROW_COLUMNS} FROM symbols s
              WHERE s.layer = ? AND s.kind <> 'file' AND s.unnamed = 0
                AND s.name >= ? COLLATE NOCASE AND s.name < ? COLLATE NOCASE
              ORDER BY abs(length(s.name) - ?), s.name
              LIMIT ?"
        ))?
        .query_map(
            params![
                layer,
                prefix,
                format!("{prefix}\u{10FFFF}"),
                i64::try_from(key_len).unwrap_or(i64::MAX),
                NEAR_CANDIDATES_MAX
            ],
            symbol_row,
        )?
        .collect::<rusqlite::Result<_>>()?;
    rows.extend(near.into_iter().filter(|row| !listed.contains(&row.id)));
    let max_edits = (key_len / 3).max(1);
    let mut ranked: Vec<(NearName, Has, usize, usize)> = Vec::new();
    for row in rows {
        if let Some(filter) = filter
            && !filter.keeps_symbol(db, layer, &row.path, &row.qualified_name)?
        {
            continue;
        }
        let has = Has::of(&row, asked);
        let lower = row.name.to_lowercase();
        let distance = edit_distance(&key, &lower);
        let shares_prefix = lower.starts_with(&key) || key.starts_with(&lower);
        if has == Has::Part && distance > max_edits && !shares_prefix {
            continue;
        }
        let length = utf16_len(&row.name);
        ranked.push((
            NearName {
                qualified_name: row.qualified_name,
                kind: row.kind,
                path: row.path,
            },
            has,
            // Code that has the whole name is as near however long the names around it are.
            if has == Has::Part { distance } else { 0 },
            length,
        ));
    }
    ranked.sort_by(|a, b| {
        a.1.cmp(&b.1)
            .then(a.2.cmp(&b.2))
            .then(a.3.cmp(&b.3))
            .then_with(|| locale_compare(&a.0.qualified_name, &b.0.qualified_name))
            .then_with(|| locale_compare(&a.0.path, &b.0.path))
    });
    ranked.truncate(NEAREST_MAX);
    Ok(Nearest {
        same_but_for_case: ranked.first().is_some_and(|near| near.1 != Has::Part),
        names: ranked.into_iter().map(|(near, ..)| near).collect(),
    })
}

/// `text` for a SQL `LIKE ? ESCAPE '\\'` pattern that matches it literally.
fn like_literal(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '%' | '_' | '\\') {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    escaped
}

/// How many leading folders two folder lists share.
fn shared_folders(a: &[&str], b: &[&str]) -> usize {
    a.iter().zip(b).take_while(|(x, y)| x == y).count()
}

/// `nearestFiles(db, layer, path)`: up to five files whose last path part is `path`'s last part, case
/// ignored, as a file that moved keeps its name. Those under `path`'s own folder or the nearest parent
/// of it come first (the most leading folders shared), then those the fewest folders below what they
/// share, then by path as `localeCompare` orders them. Each is offered as a name of kind `file`, its
/// qualified name its path.
pub fn nearest_files(db: &Connection, layer: &str, path: &str) -> rusqlite::Result<Vec<NearName>> {
    let mut parts: Vec<&str> = path.split('/').collect();
    let base = parts.pop().unwrap_or("");
    if base.is_empty() {
        return Ok(Vec::new());
    }
    let folders = parts;
    let literal = like_literal(base);
    let base_lower = base.to_lowercase();
    let candidates: Vec<String> = db
        .prepare_cached(
            "SELECT path FROM files WHERE layer = ? AND (path LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\')",
        )?
        .query_map(params![layer, literal, format!("%/{literal}")], |row| {
            row.get(0)
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut ranked: Vec<(String, usize, usize)> = candidates
        .into_iter()
        .filter_map(|candidate| {
            let mut candidate_parts: Vec<&str> = candidate.split('/').collect();
            let name = candidate_parts.pop()?;
            if name.to_lowercase() != base_lower {
                return None;
            }
            let shared = shared_folders(&folders, &candidate_parts);
            let below = candidate_parts.len() - shared;
            Some((candidate.clone(), shared, below))
        })
        .collect();
    ranked.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then(a.2.cmp(&b.2))
            .then_with(|| locale_compare(&a.0, &b.0))
    });
    ranked.truncate(NEAREST_MAX);
    Ok(ranked
        .into_iter()
        .map(|(path, _, _)| NearName {
            qualified_name: path.clone(),
            kind: FILE_KIND.to_string(),
            path,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::{edit_distance, like_literal, near_key, nearest_files, utf16_prefix};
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

    fn graph_with_files(paths: &[&str]) -> Connection {
        let db = graph_with_file(paths[0]);
        for path in &paths[1..] {
            db.execute("INSERT INTO files VALUES ('base', ?)", [path])
                .unwrap();
        }
        db
    }

    #[test]
    fn a_moved_file_is_found_by_its_name_nearest_the_old_folder_first() {
        let db = graph_with_files(&[
            "lib/queries.ts",
            "src/queries.ts",
            "src/dashboard/record/queries.ts",
            "src/dashboard/queries.tsx",
            "src/dashboard/a/b/Queries.ts",
            "src/dashboard/record/other.ts",
        ]);
        let paths = |query: &str| -> Vec<String> {
            nearest_files(&db, "base", query)
                .unwrap()
                .into_iter()
                .map(|near| near.path)
                .collect()
        };
        assert_eq!(
            paths("src/dashboard/queries.ts"),
            [
                "src/dashboard/record/queries.ts",
                "src/dashboard/a/b/Queries.ts",
                "src/queries.ts",
                "lib/queries.ts"
            ]
        );
        assert_eq!(paths("queries.tsx"), ["src/dashboard/queries.tsx"]);
        assert!(paths("src/nowhere.ts").is_empty());
        assert!(paths("src/").is_empty());
        let first = &nearest_files(&db, "base", "src/dashboard/queries.ts").unwrap()[0];
        assert_eq!(first.kind, "file");
        assert_eq!(first.qualified_name, first.path);
    }

    #[test]
    fn a_name_with_like_wildcards_matches_only_itself() {
        assert_eq!(like_literal("a_b%c\\d"), "a\\_b\\%c\\\\d");
        let db = graph_with_files(&["src/a_b.ts", "src/axb.ts"]);
        let found = nearest_files(&db, "base", "lib/a_b.ts").unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].path, "src/a_b.ts");
    }
}
