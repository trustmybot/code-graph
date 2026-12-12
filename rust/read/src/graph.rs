//! Opening graph.db, the contract between the Rust and TypeScript halves: the Rust side reads it
//! and never writes (docs/RUST_MIGRATION.md, "The boundary: graph.db"). A `Graph` is one open file,
//! kept across lookups; a `GraphCache` keeps one per path and opens the file again once the
//! TypeScript indexer has replaced or rewritten it.
use crate::error::LookupError;
use rusqlite::{Connection, OpenFlags};
use std::path::Path;
use std::time::SystemTime;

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

/// graph.db opened read-only for lookups, with why this build cannot read it when its schema differs.
pub struct Graph {
    file: String,
    db: Connection,
    refusal: Option<String>,
}

impl Graph {
    /// Opens the graph file at `file` for reading only; a missing file is an error, never created.
    pub fn open(file: &str) -> Result<Graph, LookupError> {
        let db = open_read_only(file).map_err(|error| LookupError::read(file, error))?;
        let refusal = schema_refusal(&db, file).map_err(|error| LookupError::read(file, error))?;
        Ok(Graph {
            file: file.to_string(),
            db,
            refusal,
        })
    }

    /// The path the graph was opened at, as lookups name it in what they say.
    pub fn file(&self) -> &str {
        &self.file
    }

    /// The connection with no check of its schema, for the reads that take a graph of any schema.
    pub(crate) fn unchecked(&self) -> &Connection {
        &self.db
    }

    /// Runs `lookup` in one read transaction, so it reads one build of the graph; a graph of another
    /// schema is refused in the words of the TypeScript read.
    pub(crate) fn read<T>(
        &self,
        lookup: impl FnOnce(&Connection) -> Result<T, LookupError>,
    ) -> Result<T, LookupError> {
        if let Some(refusal) = &self.refusal {
            return Err(LookupError::failure(refusal.clone()));
        }
        let read = self
            .db
            .unchecked_transaction()
            .map_err(|error| LookupError::read(&self.file, error))?;
        lookup(&read)
    }
}

/// What tells one file at a path from another: the file's device and inode, which a replacement by
/// rename changes, and its modification time, which a rewrite in place changes.
#[derive(Clone, Debug, PartialEq, Eq)]
struct FileStamp {
    device: u64,
    inode: u64,
    modified: Option<SystemTime>,
}

impl FileStamp {
    /// The stamp of the file at `file`, or `None` when it cannot be read.
    fn of(file: &str) -> Option<FileStamp> {
        let metadata = std::fs::metadata(Path::new(file)).ok()?;
        #[cfg(unix)]
        let (device, inode) = {
            use std::os::unix::fs::MetadataExt;
            (metadata.dev(), metadata.ino())
        };
        #[cfg(not(unix))]
        let (device, inode) = (0, metadata.len());
        Some(FileStamp {
            device,
            inode,
            modified: metadata.modified().ok(),
        })
    }
}

/// The open graphs by path, most recently used first, at most `capacity` of them. A graph is opened
/// once and reused while its file is the same file; once the file is replaced or rewritten, the
/// next lookup opens it again, so no lookup reads a build the indexer has since replaced.
pub struct GraphCache {
    capacity: usize,
    entries: Vec<(String, FileStamp, Graph)>,
    opens: u64,
}

impl GraphCache {
    /// How many graphs a cache keeps open when not told: enough for a server and its tests, few
    /// enough that the files a test suite leaves behind are not all held open.
    pub const DEFAULT_CAPACITY: usize = 8;

    /// An empty cache that keeps at most `capacity` graphs open, at least one.
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            entries: Vec::new(),
            opens: 0,
        }
    }

    /// The graph at `file`: the one already open when its file is unchanged, else opened now.
    pub fn graph(&mut self, file: &str) -> Result<&Graph, LookupError> {
        let stamp = FileStamp::of(file);
        if let Some(index) = self.entries.iter().position(|(path, _, _)| path == file) {
            let entry = self.entries.remove(index);
            if stamp.as_ref() == Some(&entry.1) {
                self.entries.insert(0, entry);
                return Ok(&self.entries[0].2);
            }
        }
        let graph = Graph::open(file)?;
        self.opens += 1;
        // The stamp is taken before the open, so a file replaced in between is opened again next
        // time; a file whose stamp could not be read is opened again on every call, never reused.
        let stamp = stamp.unwrap_or_else(never_matched);
        self.entries.insert(0, (file.to_string(), stamp, graph));
        self.entries.truncate(self.capacity);
        Ok(&self.entries[0].2)
    }

    /// How many times the cache has opened a graph file, for the tests of its reuse.
    pub fn opens(&self) -> u64 {
        self.opens
    }
}

impl Default for GraphCache {
    fn default() -> Self {
        Self::new(Self::DEFAULT_CAPACITY)
    }
}

/// A stamp no file has, for a graph whose file could not be stamped.
fn never_matched() -> FileStamp {
    FileStamp {
        device: u64::MAX,
        inode: u64::MAX,
        modified: None,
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
