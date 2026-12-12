//! The files of a layer per language, the twin of src/knowledge/language-counts.ts.
use rusqlite::Connection;

/// The same query as the TypeScript lookup, so both give the same rows in the same order.
const QUERY: &str = "SELECT language, COUNT(*) AS files FROM files WHERE layer = ? GROUP BY language ORDER BY language IS NULL, files DESC, language";

/// Each language of the layer with its file count; `None` stands for the files with no language.
pub fn of_layer(db: &Connection, layer: &str) -> rusqlite::Result<Vec<(Option<String>, i64)>> {
    let mut statement = db.prepare(QUERY)?;
    let rows = statement.query_map([layer], |row| Ok((row.get(0)?, row.get(1)?)))?;
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::of_layer;
    use crate::graph::open_read_only;
    use rusqlite::Connection;
    use std::path::PathBuf;

    /// A graph file in a fresh folder of its own, removed when dropped.
    struct ScratchGraph {
        folder: PathBuf,
        file: PathBuf,
    }

    impl ScratchGraph {
        fn new(name: &str, files: &[(&str, Option<&str>, &str)]) -> Self {
            let folder =
                std::env::temp_dir().join(format!("code-graph-core-{name}-{}", std::process::id()));
            std::fs::create_dir_all(&folder).unwrap();
            let file = folder.join("graph.db");
            let db = Connection::open(&file).unwrap();
            db.execute_batch("CREATE TABLE files (layer TEXT NOT NULL, path TEXT NOT NULL, language TEXT, PRIMARY KEY (layer, path))")
                .unwrap();
            for (path, language, layer) in files {
                db.execute(
                    "INSERT INTO files (layer, path, language) VALUES (?, ?, ?)",
                    (layer, path, language),
                )
                .unwrap();
            }
            drop(db);
            ScratchGraph { folder, file }
        }
    }

    impl Drop for ScratchGraph {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.folder);
        }
    }

    #[test]
    fn most_files_first_ties_by_name_no_language_last() {
        let graph = ScratchGraph::new(
            "order",
            &[
                ("a.md", Some("Markdown"), "base"),
                ("b.md", Some("Markdown"), "base"),
                ("a.json", Some("JSON"), "base"),
                ("b.json", Some("JSON"), "base"),
                ("a.ts", Some("TypeScript"), "base"),
                ("b.ts", Some("TypeScript"), "base"),
                ("c.ts", Some("TypeScript"), "base"),
                ("notes", None, "base"),
                ("other.ts", Some("TypeScript"), "other"),
            ],
        );
        let db = open_read_only(graph.file.to_str().unwrap()).unwrap();
        assert_eq!(
            of_layer(&db, "base").unwrap(),
            vec![
                (Some("TypeScript".to_string()), 3),
                (Some("JSON".to_string()), 2),
                (Some("Markdown".to_string()), 2),
                (None, 1),
            ]
        );
    }

    #[test]
    fn an_empty_layer_has_no_counts() {
        let graph = ScratchGraph::new("empty", &[("a.ts", Some("TypeScript"), "base")]);
        let db = open_read_only(graph.file.to_str().unwrap()).unwrap();
        assert_eq!(of_layer(&db, "none").unwrap(), vec![]);
    }

    #[test]
    fn the_graph_is_opened_read_only() {
        let graph = ScratchGraph::new("read-only", &[("a.ts", Some("TypeScript"), "base")]);
        let before = std::fs::read(&graph.file).unwrap();
        let db = open_read_only(graph.file.to_str().unwrap()).unwrap();
        of_layer(&db, "base").unwrap();
        assert!(db.execute("DELETE FROM files", []).is_err());
        drop(db);
        assert_eq!(std::fs::read(&graph.file).unwrap(), before);
    }

    #[test]
    fn a_missing_graph_is_an_error_and_is_not_created() {
        let folder =
            std::env::temp_dir().join(format!("code-graph-core-missing-{}", std::process::id()));
        let file = folder.join("graph.db");
        assert!(open_read_only(file.to_str().unwrap()).is_err());
        assert!(!file.exists());
    }
}
