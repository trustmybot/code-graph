//! The knowledge re-check of a build through the Rust core (docs/RUST_MIGRATION.md, "Step 2: the
//! build, by name"): code-graph-knowledge's `recheckAreas`, `recheckConcepts` and `testFilesOf`, and
//! code-graph-read's `callsOf` and `countsOf`, for the parity tests to set beside the TypeScript's.
//! A re-check opens graph.db for writing and runs in one transaction, as the build runs it; the
//! commit's files are read from git as src/git-source.ts reads them.
use code_graph_build::git_source::{TreeEntry, commit_reader, list_tree};
use code_graph_knowledge as knowledge;
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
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
pub fn recheck_areas(db_file: String, commit: String, program: Option<String>) -> Result<()> {
    in_transaction(&db_file, |db| {
        Ok(knowledge::recheck_areas(db, &commit, program.as_deref())?)
    })
}

/// `recheckConcepts(db, { repoDir, commit })` on the graph at `db_file`.
#[napi(js_name = "recheckConcepts")]
pub fn recheck_concepts(db_file: String, repo_dir: String, commit: String) -> Result<()> {
    let mut read = lazy_commit_reader(repo_dir, commit.clone());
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

// The writes and reads of the planner's knowledge tools (docs/RUST_MIGRATION.md, "Step 4: the rest,
// and the switch"): each takes the actor and its input as JSON text, as JavaScript's JSON.stringify
// writes them, runs in one transaction, and answers JSON text its wrapper in src/native parses.

/// Runs `work` on the graph at `db_file` in one immediate transaction, committed when it succeeds,
/// and answers its value as JSON text.
fn json_in_transaction<T: serde::Serialize>(
    db_file: &str,
    work: impl FnOnce(&Connection) -> rusqlite::Result<T>,
) -> Result<String> {
    let mut db = open(db_file)?;
    let transaction = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(failure)?;
    let answer = work(&transaction).map_err(failure)?;
    transaction.commit().map_err(failure)?;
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
pub fn upsert_area(
    db_file: String,
    actor: String,
    input: String,
    commit: String,
) -> Result<String> {
    let input: knowledge::writes::AreaInput = input_of(
        &input,
        "{ name, purpose, include, exclude, parent?, placements? }",
    )?;
    json_in_transaction(&db_file, |db| {
        knowledge::writes::upsert_area(db, &actor, &input, &commit)
    })
}

/// `removeArea(db, name)` on the graph at `db_file`, as JSON text.
#[napi(js_name = "removeArea")]
pub fn remove_area(db_file: String, name: String) -> Result<String> {
    json_in_transaction(&db_file, |db| knowledge::writes::remove_area(db, &name))
}

/// `[...areasOf(db, paths)]` on the graph at `db_file`: each path and its areas, as JSON text.
#[napi(js_name = "areasOf")]
pub fn areas_of(db_file: String, paths: Vec<String>) -> Result<String> {
    let answer = knowledge::writes::areas_of(&open(&db_file)?, &paths).map_err(failure)?;
    serde_json::to_string(&answer).map_err(failure)
}

/// `mainAreasOfPaths(db, paths)` on the graph at `db_file`.
#[napi(js_name = "mainAreasOfPaths")]
pub fn main_areas_of_paths(db_file: String, paths: Vec<String>) -> Result<Vec<String>> {
    knowledge::writes::main_areas_of_paths(&open(&db_file)?, &paths).map_err(failure)
}

/// `areaFlags(db, layer)` on the graph at `db_file`, as JSON text.
#[napi(js_name = "areaFlags")]
pub fn area_flags(db_file: String, layer: String) -> Result<String> {
    let flags = knowledge::writes::area_flags(&open(&db_file)?, &layer).map_err(failure)?;
    serde_json::to_string(&flags).map_err(failure)
}

/// `listDatabases(db)` on the graph at `db_file`, as JSON text.
#[napi(js_name = "listDatabases")]
pub fn list_databases(db_file: String) -> Result<String> {
    let all = knowledge::databases::list_databases(&open(&db_file)?).map_err(failure)?;
    serde_json::to_string(&all).map_err(failure)
}

/// `getDatabase(db, idOrName)` on the graph at `db_file`, as JSON text: `null` for none.
#[napi(js_name = "getDatabase")]
pub fn get_database(db_file: String, id_or_name: String) -> Result<String> {
    let one = knowledge::databases::get_database(&open(&db_file)?, &id_or_name).map_err(failure)?;
    serde_json::to_string(&one).map_err(failure)
}

/// `upsertDatabase(db, actor, input)` on the graph at `db_file`, as JSON text.
#[napi(js_name = "upsertDatabase")]
pub fn upsert_database(db_file: String, actor: String, input: String) -> Result<String> {
    let input: knowledge::databases::DatabaseInput =
        input_of(&input, "{ name, purpose, include, exclude? }")?;
    json_in_transaction(&db_file, |db| {
        knowledge::databases::upsert_database(db, &actor, &input)
    })
}

/// `removeDatabase(db, name)` on the graph at `db_file`, as JSON text.
#[napi(js_name = "removeDatabase")]
pub fn remove_database(db_file: String, name: String) -> Result<String> {
    json_in_transaction(&db_file, |db| {
        knowledge::databases::remove_database(db, &name)
    })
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
    db_file: String,
    actor: String,
    input: String,
    repo_dir: String,
    commit: String,
) -> Result<String> {
    let input: knowledge::concepts::ConceptInput =
        input_of(&input, "{ name, kind, body, anchors, designPage? }")?;
    let mut read = lazy_commit_reader(repo_dir, commit.clone());
    let mut db = open(&db_file)?;
    let transaction = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(failure)?;
    let answer =
        knowledge::concepts::upsert_concept(&transaction, &actor, &input, &commit, &mut read)
            .map_err(failure)?;
    transaction.commit().map_err(failure)?;
    serde_json::to_string(&answer).map_err(failure)
}

// The same writes as plans for the caller's own connection (code-graph-knowledge's plan.rs): tmb
// runs a write inside a transaction it holds on graph.db, whose write lock a connection of the
// addon's own would wait on. A planned write is given the rows of the tables it changes, as the
// caller's connection reads them inside its transaction, runs on temporary copies of those tables
// without writing graph.db, and answers JSON text of `{ answer, plan }`: what the write answers, and
// the statements, each `{ sql, params }`, that its wrapper in src/native runs on the caller's
// connection.

/// The rows of each table a planned write is given, by table name, each row an object by column.
type GivenRows = std::collections::HashMap<String, Vec<serde_json::Map<String, serde_json::Value>>>;

/// Runs `work` on copies of the tables `given` (holding the rows given for them) and `copied`
/// (holding graph.db's committed rows), and answers its value and the plan that makes its changes.
fn planned<T: serde::Serialize, E: std::fmt::Display>(
    db_file: &str,
    rows: &str,
    given: &[&str],
    copied: &[&str],
    work: impl FnOnce(&Connection) -> std::result::Result<T, E>,
) -> Result<String> {
    let mut rows: GivenRows = input_of(rows, "{ [table]: [row] }")?;
    let mut db = open(db_file)?;
    db.execute_batch("PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY")
        .map_err(failure)?;
    // Deferred: it reads graph.db and writes only the temporary copies, so it never takes the write lock.
    let transaction = db.transaction().map_err(failure)?;
    let mut shadows = knowledge::plan::Shadows::default();
    for &table in given {
        let Some(table_rows) = rows.remove(table) else {
            return Err(Error::new(
                Status::InvalidArg,
                format!("rows must hold the rows of {table}, which this write changes"),
            ));
        };
        shadows
            .given(&transaction, table, &table_rows)
            .map_err(failure)?;
    }
    for &table in copied {
        shadows.copied(&transaction, table).map_err(failure)?;
    }
    let answer = work(&transaction).map_err(failure)?;
    let plan = shadows.plan(&transaction).map_err(failure)?;
    transaction.rollback().map_err(failure)?;
    serde_json::to_string(&serde_json::json!({ "answer": answer, "plan": plan })).map_err(failure)
}

const AREA_TABLES: &[&str] = &["areas", "area_placements"];
const CONCEPT_TABLES: &[&str] = &["concepts", "concept_anchors"];
const DATABASE_TABLES: &[&str] = &["databases"];

/// `upsertArea(db, actor, input, commit)` as a plan, given the rows of `areas` and `area_placements`.
/// Writing the "tests" area rewrites every file's lane, so its plan copies `files` as committed.
#[napi(js_name = "planUpsertArea")]
pub fn plan_upsert_area(
    db_file: String,
    rows: String,
    actor: String,
    input: String,
    commit: String,
) -> Result<String> {
    let input: knowledge::writes::AreaInput = input_of(
        &input,
        "{ name, purpose, include, exclude, parent?, placements? }",
    )?;
    let copied: &[&str] = if input.name == code_graph_read::areas::TESTS_AREA {
        &["files"]
    } else {
        &[]
    };
    planned(&db_file, &rows, AREA_TABLES, copied, |db| {
        knowledge::writes::upsert_area(db, &actor, &input, &commit)
    })
}

/// `removeArea(db, name)` as a plan, given the rows of `areas` and `area_placements`.
#[napi(js_name = "planRemoveArea")]
pub fn plan_remove_area(db_file: String, rows: String, name: String) -> Result<String> {
    planned(&db_file, &rows, AREA_TABLES, &[], |db| {
        knowledge::writes::remove_area(db, &name)
    })
}

/// `upsertConcept(db, actor, input, { repoDir, commit })` as a plan, given the rows of `concepts`
/// and `concept_anchors`.
#[napi(js_name = "planUpsertConcept")]
pub fn plan_upsert_concept(
    db_file: String,
    rows: String,
    actor: String,
    input: String,
    repo_dir: String,
    commit: String,
) -> Result<String> {
    let input: knowledge::concepts::ConceptInput =
        input_of(&input, "{ name, kind, body, anchors, designPage? }")?;
    let mut read = lazy_commit_reader(repo_dir, commit.clone());
    planned(&db_file, &rows, CONCEPT_TABLES, &[], |db| {
        knowledge::concepts::upsert_concept(db, &actor, &input, &commit, &mut read)
    })
}

/// `upsertDatabase(db, actor, input)` as a plan, given the rows of `databases`.
#[napi(js_name = "planUpsertDatabase")]
pub fn plan_upsert_database(
    db_file: String,
    rows: String,
    actor: String,
    input: String,
) -> Result<String> {
    let input: knowledge::databases::DatabaseInput =
        input_of(&input, "{ name, purpose, include, exclude? }")?;
    planned(&db_file, &rows, DATABASE_TABLES, &[], |db| {
        knowledge::databases::upsert_database(db, &actor, &input)
    })
}

/// `removeDatabase(db, name)` as a plan, given the rows of `databases`.
#[napi(js_name = "planRemoveDatabase")]
pub fn plan_remove_database(db_file: String, rows: String, name: String) -> Result<String> {
    planned(&db_file, &rows, DATABASE_TABLES, &[], |db| {
        knowledge::databases::remove_database(db, &name)
    })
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

fn areas_of_symbols_on(db_file: &str, layer: &str, symbols: &str) -> Result<Vec<Vec<String>>> {
    let symbols: Vec<SymbolAt> = input_of(symbols, "[{ path, qualifiedName }]")?;
    let db = open(db_file)?;
    let areas = code_graph_read::areas::list_areas(&db).map_err(failure)?;
    let pairs: Vec<(&str, &str)> = symbols
        .iter()
        .map(|s| (s.path.as_str(), s.qualified_name.as_str()))
        .collect();
    code_graph_read::areas::areas_of_symbols(&db, &areas, layer, &pairs).map_err(failure)
}

/// `areasOfSymbols(db, layer, symbols)` on the graph at `db_file`, the symbols as JSON text.
#[napi(js_name = "areasOfSymbols")]
pub fn areas_of_symbols(
    db_file: String,
    layer: String,
    symbols: String,
) -> Result<Vec<Vec<String>>> {
    areas_of_symbols_on(&db_file, &layer, &symbols)
}

/// `lanesOfSymbols(db, layer, symbols)` on the graph at `db_file`, the symbols as JSON text.
#[napi(js_name = "lanesOfSymbols")]
pub fn lanes_of_symbols(db_file: String, layer: String, symbols: String) -> Result<Vec<String>> {
    Ok(areas_of_symbols_on(&db_file, &layer, &symbols)?
        .iter()
        .map(|areas| code_graph_read::areas::lane_of_symbol_areas(areas).to_string())
        .collect())
}
