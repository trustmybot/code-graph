//! Opening graph.db, the contract between the Rust and TypeScript halves: the Rust side reads it
//! and never writes (docs/RUST_MIGRATION.md, "The boundary: graph.db").
use rusqlite::{Connection, OpenFlags};

/// The schema of graph.db this build reads: `GRAPH_SCHEMA_VERSION` in src/database/db.ts.
pub const GRAPH_SCHEMA_VERSION: i64 = 28;

/// The program's name in what it says to the user: `PROGRAM_NAME` in src/program.ts.
const PROGRAM_NAME: &str = "code-graph";

/// Opens the graph file at `file` for reading only. A missing file is an error, never created.
pub fn open_read_only(file: &str) -> rusqlite::Result<Connection> {
    Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
}

/// Why the graph at `file` cannot be read by this build, in the words of src/database/db.ts; `None`
/// when its schema is this build's.
pub fn schema_refusal(db: &Connection, file: &str) -> rusqlite::Result<Option<String>> {
    let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    Ok(schema_refusal_of(file, version))
}

fn schema_refusal_of(file: &str, version: i64) -> Option<String> {
    if version > GRAPH_SCHEMA_VERSION {
        // newerGraphRefusal
        Some(format!(
            "the code graph at {file} was made by a newer {PROGRAM_NAME} (schema {version}); update {PROGRAM_NAME}"
        ))
    } else if version < GRAPH_SCHEMA_VERSION {
        // openGraphFileReadOnly: a read never upgrades the file.
        Some(format!(
            "the code graph at {file} has schema {version}, not {GRAPH_SCHEMA_VERSION}; an ordinary open upgrades an older one, and a newer one needs a newer {PROGRAM_NAME}"
        ))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::{GRAPH_SCHEMA_VERSION, schema_refusal_of};

    #[test]
    fn this_schema_is_read() {
        assert_eq!(schema_refusal_of("g.db", GRAPH_SCHEMA_VERSION), None);
    }

    #[test]
    fn a_newer_schema_asks_for_a_newer_program() {
        assert_eq!(
            schema_refusal_of("g.db", GRAPH_SCHEMA_VERSION + 1).unwrap(),
            format!(
                "the code graph at g.db was made by a newer code-graph (schema {}); update code-graph",
                GRAPH_SCHEMA_VERSION + 1
            )
        );
    }

    #[test]
    fn an_older_schema_is_refused_not_upgraded() {
        assert!(
            schema_refusal_of("g.db", 1)
                .unwrap()
                .starts_with("the code graph at g.db has schema 1, not ")
        );
    }
}
