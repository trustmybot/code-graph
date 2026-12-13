//! The project's map: the twin of `projectMap` in src/lookups.ts, with the same SQL, row order,
//! node bound and cuts.
use crate::find::FILE_KIND;
use rusqlite::{Connection, OptionalExtension, params};

/// The most dirs and files one map lists: `MAP_MAX_NODES`.
pub const MAP_MAX_NODES: usize = 500;

/// The depth a map shows when none is asked.
const DEFAULT_DEPTH: f64 = 2.0;

/// A file of a map: `FileNode` in src/lookups.ts.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileNode {
    pub path: String,
    pub lane: String,
    pub summary: String,
    pub lang: Option<String>,
    pub symbols: i64,
}

/// A dir of a map: `DirNode`; `files` is absent on the dirs that list none.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirNode {
    pub path: String,
    pub summary: String,
    pub file_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<FileNode>>,
}

/// `MapResult`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapResult {
    pub root: String,
    pub depth: f64,
    pub dirs: Vec<DirNode>,
    pub truncated: bool,
}

/// The root a map starts at: a `./` prefix and trailing slashes stripped, an empty path `.`.
fn normalised_root(path: Option<&str>) -> String {
    let path = path.unwrap_or(".");
    let path = path.strip_prefix("./").unwrap_or(path);
    let path = path.trim_end_matches('/');
    if path.is_empty() {
        ".".to_string()
    } else {
        path.to_string()
    }
}

/// `prefix` escaped for a LIKE pattern with ESCAPE '\', as projectMap escapes it.
fn like_prefix(prefix: &str) -> String {
    let mut out = String::with_capacity(prefix.len() + 1);
    for c in prefix.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

/// `projectMap(db, layer, { path, depth })`.
pub fn project_map(
    db: &Connection,
    layer: &str,
    path: Option<&str>,
    depth: Option<f64>,
) -> rusqlite::Result<MapResult> {
    let root = normalised_root(path);
    let depth = depth.unwrap_or(DEFAULT_DEPTH);
    let root_depth: Option<f64> = db
        .prepare_cached("SELECT depth FROM dirs WHERE layer = ? AND path = ?")?
        .query_row(params![layer, root], |row| row.get(0))
        .optional()?;
    let Some(root_depth) = root_depth else {
        return Ok(MapResult {
            root,
            depth,
            dirs: Vec::new(),
            truncated: false,
        });
    };
    let prefix = if root == "." {
        String::new()
    } else {
        format!("{root}/")
    };
    let deepest = root_depth + depth - 1.0;
    let rows: Vec<(String, String, i64, f64)> = db
        .prepare_cached(
            "SELECT path, summary, file_count, depth FROM dirs WHERE layer = ? AND (path = ? OR path LIKE ? ESCAPE '\\') AND depth <= ? ORDER BY path",
        )?
        .query_map(params![layer, root, like_prefix(&prefix), deepest], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let files_sql = format!(
        "SELECT f.path, f.lane, f.summary, f.lang, (SELECT count(*) FROM symbols s WHERE s.layer = f.layer AND s.path = f.path AND s.kind <> '{FILE_KIND}' AND s.unnamed = 0) AS symbols FROM files f WHERE f.layer = ? AND f.dir = ? ORDER BY f.path"
    );
    let mut files_of = db.prepare_cached(&files_sql)?;
    let mut dirs = Vec::new();
    let mut nodes = 0usize;
    let mut truncated = false;
    for (dir, summary, file_count, dir_depth) in rows {
        if nodes >= MAP_MAX_NODES {
            truncated = true;
            break;
        }
        nodes += 1;
        let mut node = DirNode {
            path: dir,
            summary,
            file_count,
            files: None,
        };
        if dir_depth < deepest || depth == 1.0 {
            let mut files: Vec<FileNode> = files_of
                .query_map(params![layer, node.path], |row| {
                    Ok(FileNode {
                        path: row.get(0)?,
                        lane: row.get(1)?,
                        summary: row.get(2)?,
                        lang: row.get(3)?,
                        symbols: row.get(4)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?;
            let room = MAP_MAX_NODES.saturating_sub(nodes);
            if files.len() > room {
                truncated = true;
            }
            files.truncate(room);
            nodes += files.len();
            node.files = Some(files);
        }
        dirs.push(node);
    }
    Ok(MapResult {
        root,
        depth,
        dirs,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::{like_prefix, normalised_root};

    #[test]
    fn the_root_drops_a_dot_slash_and_trailing_slashes() {
        assert_eq!(normalised_root(None), ".");
        assert_eq!(normalised_root(Some("")), ".");
        assert_eq!(normalised_root(Some("./")), ".");
        assert_eq!(normalised_root(Some("./src/")), "src");
        assert_eq!(normalised_root(Some("src//")), "src");
        assert_eq!(normalised_root(Some("././src")), "./src");
    }

    #[test]
    fn the_prefix_escapes_like_wildcards() {
        assert_eq!(like_prefix(""), "%");
        assert_eq!(like_prefix("a_b%c\\/"), "a\\_b\\%c\\\\/%");
    }
}
