//! The knowledge re-check of a build through the Rust core (docs/RUST_MIGRATION.md, "Step 2: the
//! build, by name"): code-graph-knowledge's `recheckAreas`, `recheckConcepts` and `testFilesOf`, and
//! code-graph-read's `callsOf` and `countsOf`, for the parity tests to set beside the TypeScript's.
//! A re-check opens graph.db for writing and runs in one transaction, as the build runs it; the
//! commit's files are read from git as src/git-source.ts reads them.
use code_graph_build::git_source::{TreeEntry, list_tree, read_blobs};
use code_graph_knowledge as knowledge;
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use serde::Deserialize;
use std::collections::HashMap;
use std::time::Duration;

fn failure(error: impl std::fmt::Display) -> Error {
    Error::new(Status::GenericFailure, error.to_string())
}

/// The graph at `db_file`, opened to read and write but never made: a missing file is refused.
fn open(db_file: &str) -> Result<Connection> {
    let db = Connection::open_with_flags(
        db_file,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| {
        failure(format!(
            "could not open the code graph at {db_file}: {error}"
        ))
    })?;
    db.busy_timeout(Duration::from_secs(5)).map_err(failure)?;
    Ok(db)
}

/// Runs `write` on the graph at `db_file` in one immediate transaction, committed when it succeeds.
fn in_transaction(
    db_file: &str,
    write: impl FnOnce(&Connection) -> std::result::Result<(), knowledge::RecheckError>,
) -> Result<()> {
    let mut db = open(db_file)?;
    let transaction = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(failure)?;
    write(&transaction).map_err(failure)?;
    transaction.commit().map_err(failure)
}

/// `commitReader` over a tree listed when the first file is asked for, as `readerAt` reads it.
fn commit_reader(
    repo_dir: String,
    commit: String,
) -> impl FnMut(&str) -> std::result::Result<Option<String>, String> {
    let mut tree: Option<HashMap<String, String>> = None;
    let mut read: HashMap<String, Option<String>> = HashMap::new();
    move |path| {
        if let Some(text) = read.get(path) {
            return Ok(text.clone());
        }
        if tree.is_none() {
            let entries: Vec<TreeEntry> = list_tree(&repo_dir, &commit)?;
            tree = Some(entries.into_iter().map(|e| (e.path, e.blob)).collect());
        }
        let text = match tree.as_ref().and_then(|blobs| blobs.get(path)) {
            Some(blob) => read_blobs(&repo_dir, &[blob])?.remove(blob),
            None => None,
        };
        read.insert(path.to_string(), text.clone());
        Ok(text)
    }
}

/// `recheckAreas(db, commit, program)` on the graph at `db_file`.
#[napi(js_name = "recheckAreas")]
pub fn recheck_areas(db_file: String, commit: String, program: Option<String>) -> Result<()> {
    in_transaction(&db_file, |db| {
        Ok(knowledge::recheck_areas(db, &commit, program.as_deref())?)
    })
}

/// `recheckConcepts(db, { repoDir, commit })` on the graph at `db_file`.
#[napi(js_name = "recheckConcepts")]
pub fn recheck_concepts(db_file: String, repo_dir: String, commit: String) -> Result<()> {
    let mut read = commit_reader(repo_dir, commit.clone());
    in_transaction(&db_file, |db| {
        knowledge::recheck_concepts(db, &commit, &mut read)
    })
}

/// `[...testFilesOf(db, paths)]` on the graph at `db_file`.
#[napi(js_name = "testFilesOf")]
pub fn test_files_of(db_file: String, paths: Vec<String>) -> Result<Vec<String>> {
    knowledge::test_files_of(&open(&db_file)?, &paths).map_err(failure)
}

/// `callsOf(db, layer)` of src/build.ts on the graph at `db_file`, as JSON text.
#[napi(js_name = "callsOf")]
pub fn calls_of(db_file: String, layer: String) -> Result<String> {
    let counts = code_graph_read::calls_of(&open(&db_file)?, &layer).map_err(failure)?;
    serde_json::to_string(&counts).map_err(failure)
}

/// One row `countsOf` is given: a call state and how many calls are in it.
#[derive(Deserialize)]
struct StateCount {
    state: String,
    n: i64,
}

/// `countsOf(rows)` of src/lookups.ts, rows and answer as JSON text.
#[napi(js_name = "countsOf")]
pub fn counts_of(rows: String) -> Result<String> {
    let rows: Vec<StateCount> = serde_json::from_str(&rows).map_err(|error| {
        Error::new(
            Status::InvalidArg,
            format!("rows must be JSON of [{{ state, n }}]: {error}"),
        )
    })?;
    let rows: Vec<(String, i64)> = rows.into_iter().map(|row| (row.state, row.n)).collect();
    serde_json::to_string(&code_graph_read::counts_of(&rows)).map_err(failure)
}

/// `[...anchorsOf(markdown)]` of src/knowledge/markdown-headings.ts.
#[napi(js_name = "anchorsOf")]
pub fn anchors_of(markdown: String) -> Vec<String> {
    knowledge::anchors_of(&markdown)
}

/// `slugify(heading)` of src/knowledge/markdown-headings.ts.
#[napi]
pub fn slugify(heading: String) -> String {
    knowledge::slugify(&heading)
}
