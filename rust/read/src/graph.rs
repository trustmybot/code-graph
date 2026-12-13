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
pub const PROGRAM_NAME: &str = "code-graph";

/// Why `program` does not read the graph file `file` of schema `version`, one a newer program made:
/// `newerGraphRefusal` in src/database/db.ts.
pub fn newer_graph_refusal(file: &str, version: i64, program: &str) -> String {
    format!(
        "the code graph at {file} was made by a newer {program} (schema {version}); update {program}"
    )
}

/// Opens the graph file at `file` for reading only. A missing file is an error, never created.
pub fn open_read_only(file: &str) -> rusqlite::Result<Connection> {
    Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
}

/// Why the graph at `file` cannot be read by this build, in the words of src/database/db.ts; `None`
/// when its schema is this build's.
fn schema_refusal_of(file: &str, version: i64) -> Option<String> {
    if version > GRAPH_SCHEMA_VERSION {
        Some(newer_graph_refusal(file, version, PROGRAM_NAME))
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
    /// The file's stamp taken before a cache opened it, so the cache can keep it once handed back.
    stamp: Option<FileStamp>,
    db: Connection,
    version: i64,
    refusal: Option<String>,
}

impl Graph {
    /// Opens the graph file at `file` for reading only; a missing file is an error, never created.
    pub fn open(file: &str) -> Result<Graph, LookupError> {
        let db = open_read_only(file).map_err(|error| LookupError::read(file, error))?;
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|error| LookupError::read(file, error))?;
        Ok(Graph {
            file: file.to_string(),
            stamp: None,
            db,
            version,
            refusal: schema_refusal_of(file, version),
        })
    }

    /// The path the graph was opened at, as lookups name it in what they say.
    pub fn file(&self) -> &str {
        &self.file
    }

    /// The schema the graph file was written in (its `user_version`), for a reader that words its
    /// own refusal of another schema.
    pub fn schema_version(&self) -> i64 {
        self.version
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

    /// The graph at `file` to own for a while, as `graph` finds or opens it, then hand back with
    /// `put` to keep it open for later reads: the one already open when its file is unchanged.
    pub fn take(&mut self, file: &str) -> Result<Graph, LookupError> {
        let stamp = FileStamp::of(file);
        if let Some(index) = self.entries.iter().position(|(path, _, _)| path == file) {
            let (_, kept, mut graph) = self.entries.remove(index);
            if stamp.as_ref() == Some(&kept) {
                graph.stamp = Some(kept);
                return Ok(graph);
            }
        }
        let mut graph = Graph::open(file)?;
        self.opens += 1;
        graph.stamp = Some(stamp.unwrap_or_else(never_matched));
        Ok(graph)
    }

    /// Keeps a graph `take` handed out open again, as the most recently used.
    pub fn put(&mut self, mut graph: Graph) {
        let stamp = graph.stamp.take().unwrap_or_else(never_matched);
        let file = graph.file.clone();
        self.entries.retain(|(path, _, _)| *path != file);
        self.entries.insert(0, (file, stamp, graph));
        self.entries.truncate(self.capacity);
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
    use super::{GRAPH_SCHEMA_VERSION, Graph, GraphCache, schema_refusal_of};
    use crate::error::ErrorKind;
    use rusqlite::Connection;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, SystemTime};

    /// A fresh, empty folder under the system's temporary folder, removed when dropped.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let dir = std::env::temp_dir().join(format!(
                "code-graph-read-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn file(&self, name: &str) -> String {
            self.0.join(name).to_str().unwrap().to_string()
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Writes a graph file at `file` of `schema` that holds `build` as its one value.
    fn write_graph(file: &str, schema: i64, build: &str) {
        let db = Connection::open(file).unwrap();
        db.execute_batch(&format!(
            "PRAGMA user_version = {schema}; CREATE TABLE IF NOT EXISTS build (name TEXT); DELETE FROM build;"
        ))
        .unwrap();
        db.execute("INSERT INTO build (name) VALUES (?)", [build])
            .unwrap();
    }

    /// The build the graph holds, read in a lookup's transaction.
    fn build_of(graph: &Graph) -> String {
        graph
            .read(|db| {
                db.query_row("SELECT name FROM build", [], |row| row.get(0))
                    .map_err(|error| crate::LookupError::read(graph.file(), error))
            })
            .unwrap()
    }

    /// Moves the file's modification time `seconds` on, as a rewrite a moment later would.
    fn touch(file: &str, seconds: u64) {
        let handle = std::fs::File::options().write(true).open(file).unwrap();
        handle
            .set_modified(SystemTime::now() + Duration::from_secs(seconds))
            .unwrap();
    }

    #[test]
    fn an_unchanged_file_is_opened_once() {
        let dir = TempDir::new();
        let file = dir.file("graph.db");
        write_graph(&file, GRAPH_SCHEMA_VERSION, "first");
        let mut cache = GraphCache::default();
        assert_eq!(build_of(cache.graph(&file).unwrap()), "first");
        assert_eq!(build_of(cache.graph(&file).unwrap()), "first");
        assert_eq!(cache.opens(), 1);
    }

    #[test]
    fn a_file_replaced_by_rename_is_opened_again() {
        let dir = TempDir::new();
        let file = dir.file("graph.db");
        write_graph(&file, GRAPH_SCHEMA_VERSION, "first");
        let mut cache = GraphCache::default();
        assert_eq!(build_of(cache.graph(&file).unwrap()), "first");
        // The indexer writes a new file beside the graph and renames it over the old one: the
        // open handle still reads the old file, so only a reopen reads the new build.
        let next = dir.file("graph.db.next");
        write_graph(&next, GRAPH_SCHEMA_VERSION, "second");
        std::fs::rename(&next, &file).unwrap();
        assert_eq!(build_of(cache.graph(&file).unwrap()), "second");
        assert_eq!(cache.opens(), 2);
    }

    #[test]
    fn a_file_rewritten_in_place_is_opened_again() {
        let dir = TempDir::new();
        let file = dir.file("graph.db");
        write_graph(&file, GRAPH_SCHEMA_VERSION, "first");
        let mut cache = GraphCache::default();
        cache.graph(&file).unwrap();
        write_graph(&file, GRAPH_SCHEMA_VERSION, "second");
        touch(&file, 10);
        assert_eq!(build_of(cache.graph(&file).unwrap()), "second");
        assert_eq!(cache.opens(), 2);
        assert_eq!(build_of(cache.graph(&file).unwrap()), "second");
        assert_eq!(cache.opens(), 2);
    }

    #[test]
    fn a_missing_file_is_refused_and_opened_once_it_exists() {
        let dir = TempDir::new();
        let file = dir.file("graph.db");
        let mut cache = GraphCache::default();
        let error = cache.graph(&file).err().unwrap();
        assert_eq!(error.kind, ErrorKind::Failure);
        assert!(
            error
                .message
                .starts_with(&format!("could not read the code graph {file}: ")),
            "{}",
            error.message
        );
        assert!(!Path::new(&file).exists(), "a read never creates the file");
        write_graph(&file, GRAPH_SCHEMA_VERSION, "first");
        assert_eq!(build_of(cache.graph(&file).unwrap()), "first");
        assert_eq!(cache.opens(), 1);
    }

    #[test]
    fn a_graph_of_another_schema_is_refused_by_lookups() {
        let dir = TempDir::new();
        let file = dir.file("graph.db");
        write_graph(&file, 1, "old");
        let mut cache = GraphCache::default();
        let graph = cache.graph(&file).unwrap();
        let refusal = graph.read(|_| Ok(())).err().unwrap();
        assert_eq!(refusal.kind, ErrorKind::Failure);
        assert_eq!(Some(refusal.message), schema_refusal_of(&file, 1));
        // The reads that take a graph of any schema still see it.
        let build: String = graph
            .unchecked()
            .query_row("SELECT name FROM build", [], |row| row.get(0))
            .unwrap();
        assert_eq!(build, "old");
    }

    #[test]
    fn the_least_recently_used_graph_is_closed_past_the_capacity() {
        let dir = TempDir::new();
        let (a, b) = (dir.file("a.db"), dir.file("b.db"));
        write_graph(&a, GRAPH_SCHEMA_VERSION, "a");
        write_graph(&b, GRAPH_SCHEMA_VERSION, "b");
        let mut cache = GraphCache::new(1);
        assert_eq!(build_of(cache.graph(&a).unwrap()), "a");
        assert_eq!(build_of(cache.graph(&b).unwrap()), "b");
        assert_eq!(build_of(cache.graph(&a).unwrap()), "a");
        assert_eq!(cache.opens(), 3);
        let mut roomy = GraphCache::new(2);
        for _ in 0..3 {
            roomy.graph(&a).unwrap();
            roomy.graph(&b).unwrap();
        }
        assert_eq!(roomy.opens(), 2);
    }

    #[test]
    fn a_graph_taken_and_put_back_stays_open_until_its_file_changes() {
        let dir = TempDir::new();
        let file = dir.file("graph.db");
        write_graph(&file, GRAPH_SCHEMA_VERSION, "first");
        let mut cache = GraphCache::new(1);
        let graph = cache.take(&file).unwrap();
        assert_eq!(build_of(&graph), "first");
        cache.put(graph);
        let graph = cache.take(&file).unwrap();
        cache.put(graph);
        assert_eq!(cache.opens(), 1);
        write_graph(&file, GRAPH_SCHEMA_VERSION, "second");
        touch(&file, 10);
        let graph = cache.take(&file).unwrap();
        assert_eq!(build_of(&graph), "second");
        assert_eq!(cache.opens(), 2);
        cache.put(graph);
        assert_eq!(build_of(cache.graph(&file).unwrap()), "second");
        assert_eq!(cache.opens(), 2);
    }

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
