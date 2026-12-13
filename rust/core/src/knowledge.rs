//! The knowledge re-check of a build through the Rust core (docs/RUST_MIGRATION.md, "Step 2: the
//! build, by name"): code-graph-knowledge's `recheckAreas`, `recheckConcepts` and `testFilesOf`, and
//! code-graph-read's `callsOf` and `countsOf`, for the parity tests to set beside the TypeScript's.
//! A re-check opens graph.db for writing and runs in one transaction, as the build runs it; the
//! commit's files are read from git as src/git-source.ts reads them.
use crate::handle::GraphRef;
use code_graph_build::git_source::{TreeEntry, commit_reader, list_tree};
use code_graph_knowledge as knowledge;
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use std::time::Duration;

fn failure(error: impl std::fmt::Display) -> Error {
    Error::new(Status::GenericFailure, error.to_string())
}

/// The graph at `db_file`, opened to read and write but never made: a missing file is refused.
fn open(db_file: &str) -> Result<Connection> {
    crate::forget_stale_graph(db_file);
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

/// Runs `write` on the graph `db` in a transaction of its own (`GraphRef::write`), committed or
/// released when it succeeds.
fn in_transaction(
    db: &GraphRef,
    write: impl FnOnce(&Connection) -> std::result::Result<(), knowledge::RecheckError>,
) -> Result<()> {
    db.write(open, |db| write(db).map_err(failure))
}

/// A reader of a commit's files by path.
type FileReader = Box<dyn FnMut(&str) -> std::result::Result<Option<String>, String>>;

/// The build's `commit_reader` over a tree listed when the first file is asked for, as `readerAt`
/// reads it: a re-check that reads no file never lists the tree.
fn lazy_commit_reader(
    repo_dir: String,
    commit: String,
) -> impl FnMut(&str) -> std::result::Result<Option<String>, String> {
    let mut reader: Option<FileReader> = None;
    move |path| {
        if reader.is_none() {
            let entries: Vec<TreeEntry> = list_tree(&repo_dir, &commit)?;
            reader = Some(Box::new(commit_reader(&repo_dir, &entries)));
        }
        reader.as_mut().expect("the reader was just made")(path)
    }
}

/// `recheckAreas(db, commit, program)` on the graph at `db_file`.
#[napi(js_name = "recheckAreas")]
pub fn recheck_areas(db: GraphRef, commit: String, program: Option<String>) -> Result<()> {
    in_transaction(&db, |db| {
        Ok(knowledge::recheck_areas(db, &commit, program.as_deref())?)
    })
}

/// `recheckConcepts(db, { repoDir, commit })` on the graph at `db_file`.
#[napi(js_name = "recheckConcepts")]
pub fn recheck_concepts(db: GraphRef, repo_dir: String, commit: String) -> Result<()> {
    let mut read = lazy_commit_reader(repo_dir, commit.clone());
    in_transaction(&db, |db| {
        knowledge::recheck_concepts(db, &commit, &mut read)
    })
}

/// `[...testFilesOf(db, paths)]` on the graph at `db_file`.
#[napi(js_name = "testFilesOf")]
pub fn test_files_of(db: GraphRef, paths: Vec<String>) -> Result<Vec<String>> {
    db.on(open, |db| {
        knowledge::test_files_of(db, &paths).map_err(failure)
    })
}

/// `callsOf(db, layer)` of src/build.ts on the graph at `db_file`, as JSON text.
#[napi(js_name = "callsOf")]
pub fn calls_of(db: GraphRef, layer: String) -> Result<String> {
    let counts = db.on(open, |db| {
        code_graph_read::calls_of(db, &layer).map_err(failure)
    })?;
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

// The writes and reads of the planner's knowledge tools (docs/RUST_MIGRATION.md, "Step 4: the rest,
// and the switch"): each takes the actor and its input as JSON text, as JavaScript's JSON.stringify
// writes them, runs in one transaction, and answers JSON text its wrapper in src/native parses.

/// Runs `work` on the graph `db` in a transaction of its own (`GraphRef::write`), committed or
/// released when it succeeds, and answers its value as JSON text.
fn json_in_transaction<T: serde::Serialize>(
    db: &GraphRef,
    work: impl FnOnce(&Connection) -> rusqlite::Result<T>,
) -> Result<String> {
    let answer = db.write(open, |db| work(db).map_err(failure))?;
    serde_json::to_string(&answer).map_err(failure)
}

fn input_of<T: serde::de::DeserializeOwned>(input: &str, shape: &str) -> Result<T> {
    serde_json::from_str(input).map_err(|error| {
        Error::new(
            Status::InvalidArg,
            format!("input must be JSON of {shape}: {error}"),
        )
    })
}

/// `upsertArea(db, actor, input, commit)` on the graph at `db_file`, as JSON text.
#[napi(js_name = "upsertArea")]
pub fn upsert_area(db: GraphRef, actor: String, input: String, commit: String) -> Result<String> {
    let input: knowledge::writes::AreaInput = input_of(
        &input,
        "{ name, purpose, include, exclude, parent?, placements? }",
    )?;
    json_in_transaction(&db, |db| {
        knowledge::writes::upsert_area(db, &actor, &input, &commit)
    })
}

/// `removeArea(db, name)` on the graph at `db_file`, as JSON text.
#[napi(js_name = "removeArea")]
pub fn remove_area(db: GraphRef, name: String) -> Result<String> {
    json_in_transaction(&db, |db| knowledge::writes::remove_area(db, &name))
}

/// `[...areasOf(db, paths)]` on the graph at `db_file`: each path and its areas, as JSON text.
#[napi(js_name = "areasOf")]
pub fn areas_of(db: GraphRef, paths: Vec<String>) -> Result<String> {
    let answer = db.on(open, |db| {
        knowledge::writes::areas_of(db, &paths).map_err(failure)
    })?;
    serde_json::to_string(&answer).map_err(failure)
}

/// `mainAreasOfPaths(db, paths)` on the graph at `db_file`.
#[napi(js_name = "mainAreasOfPaths")]
pub fn main_areas_of_paths(db: GraphRef, paths: Vec<String>) -> Result<Vec<String>> {
    db.on(open, |db| {
        knowledge::writes::main_areas_of_paths(db, &paths).map_err(failure)
    })
}

/// `areaFlags(db, layer)` on the graph at `db_file`, as JSON text.
#[napi(js_name = "areaFlags")]
pub fn area_flags(db: GraphRef, layer: String) -> Result<String> {
    let flags = db.on(open, |db| {
        knowledge::writes::area_flags(db, &layer).map_err(failure)
    })?;
    serde_json::to_string(&flags).map_err(failure)
}

/// `listDatabases(db)` on the graph at `db_file`, as JSON text.
#[napi(js_name = "listDatabases")]
pub fn list_databases(db: GraphRef) -> Result<String> {
    let all = db.on(open, |db| {
        knowledge::databases::list_databases(db).map_err(failure)
    })?;
    serde_json::to_string(&all).map_err(failure)
}

/// `getDatabase(db, idOrName)` on the graph at `db_file`, as JSON text: `null` for none.
#[napi(js_name = "getDatabase")]
pub fn get_database(db: GraphRef, id_or_name: String) -> Result<String> {
    let one = db.on(open, |db| {
        knowledge::databases::get_database(db, &id_or_name).map_err(failure)
    })?;
    serde_json::to_string(&one).map_err(failure)
}

/// `upsertDatabase(db, actor, input)` on the graph at `db_file`, as JSON text.
#[napi(js_name = "upsertDatabase")]
pub fn upsert_database(db: GraphRef, actor: String, input: String) -> Result<String> {
    let input: knowledge::databases::DatabaseInput =
        input_of(&input, "{ name, purpose, include, exclude? }")?;
    json_in_transaction(&db, |db| {
        knowledge::databases::upsert_database(db, &actor, &input)
    })
}

/// `removeDatabase(db, name)` on the graph at `db_file`, as JSON text.
#[napi(js_name = "removeDatabase")]
pub fn remove_database(db: GraphRef, name: String) -> Result<String> {
    json_in_transaction(&db, |db| knowledge::databases::remove_database(db, &name))
}

/// `parseAnchor(text)` of src/knowledge/concepts.ts, as JSON text of `{ path, qualifiedName }`.
#[napi(js_name = "parseAnchor")]
pub fn parse_anchor(text: String) -> Result<String> {
    let (path, qualified_name) = knowledge::parse_anchor(&text);
    serde_json::to_string(&serde_json::json!({ "path": path, "qualifiedName": qualified_name }))
        .map_err(failure)
}

/// `proseLines(markdown)` of src/knowledge/markdown-headings.ts, as JSON text of `[{ text, line }]`.
#[napi(js_name = "proseLines")]
pub fn prose_lines(markdown: String) -> Result<String> {
    let lines: Vec<serde_json::Value> = knowledge::prose_lines(&markdown)
        .into_iter()
        .map(|(text, line)| serde_json::json!({ "text": text, "line": line }))
        .collect();
    serde_json::to_string(&lines).map_err(failure)
}

/// `upsertConcept(db, actor, input, { repoDir, commit })` on the graph at `db_file`, as JSON text.
#[napi(js_name = "upsertConcept")]
pub fn upsert_concept(
    db: GraphRef,
    actor: String,
    input: String,
    repo_dir: String,
    commit: String,
) -> Result<String> {
    let input: knowledge::concepts::ConceptInput =
        input_of(&input, "{ name, kind, body, anchors, designPage? }")?;
    let mut read = lazy_commit_reader(repo_dir, commit.clone());
    let answer = db.write(open, |db| {
        knowledge::concepts::upsert_concept(db, &actor, &input, &commit, &mut read).map_err(failure)
    })?;
    serde_json::to_string(&answer).map_err(failure)
}

/// `laneOf(path)` of src/knowledge/test-paths.ts: "test" or "product" by the test rule alone.
#[napi(js_name = "laneOf")]
pub fn lane_of(path: String) -> String {
    let lane = if code_graph_read::areas::is_test_path(&path) {
        code_graph_read::areas::TEST_LANE
    } else {
        code_graph_read::areas::PRODUCT_LANE
    };
    lane.to_string()
}

/// One symbol as `areasOfSymbols` is given it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SymbolAt {
    path: String,
    qualified_name: String,
}

fn areas_of_symbols_on(db: &GraphRef, layer: &str, symbols: &str) -> Result<Vec<Vec<String>>> {
    let symbols: Vec<SymbolAt> = input_of(symbols, "[{ path, qualifiedName }]")?;
    let pairs: Vec<(&str, &str)> = symbols
        .iter()
        .map(|s| (s.path.as_str(), s.qualified_name.as_str()))
        .collect();
    db.on(open, |db| {
        let areas = code_graph_read::areas::list_areas(db).map_err(failure)?;
        code_graph_read::areas::areas_of_symbols(db, &areas, layer, &pairs).map_err(failure)
    })
}

/// `areasOfSymbols(db, layer, symbols)` on the graph at `db_file`, the symbols as JSON text.
#[napi(js_name = "areasOfSymbols")]
pub fn areas_of_symbols(db: GraphRef, layer: String, symbols: String) -> Result<Vec<Vec<String>>> {
    areas_of_symbols_on(&db, &layer, &symbols)
}

/// `lanesOfSymbols(db, layer, symbols)` on the graph at `db_file`, the symbols as JSON text.
#[napi(js_name = "lanesOfSymbols")]
pub fn lanes_of_symbols(db: GraphRef, layer: String, symbols: String) -> Result<Vec<String>> {
    Ok(areas_of_symbols_on(&db, &layer, &symbols)?
        .iter()
        .map(|areas| code_graph_read::areas::lane_of_symbol_areas(areas).to_string())
        .collect())
}
