//! Opening graph.db, the contract between the Rust and TypeScript halves: the Rust side reads it
//! and never writes (docs/RUST_MIGRATION.md, "The boundary: graph.db").
use rusqlite::{Connection, OpenFlags};

/// Opens the graph file at `file` for reading only. A missing file is an error, never created.
pub fn open_read_only(file: &str) -> rusqlite::Result<Connection> {
    Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
}
