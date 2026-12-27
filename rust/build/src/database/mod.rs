//! graph.db's writing side: its schema, opening it for write (made
//! when missing, an older one upgraded, a newer one refused), its layers, and the writers of a
//! layer's rows. The read side, rust/read, holds the schema version and the refusal's words, so both
//! halves of the Rust core agree on them with the TypeScript.
pub mod schema;
pub mod strategies;
pub mod write;

use crate::git_source::lazy_commit_reader;
use crate::id::new_id;
use code_graph_knowledge::{RecheckError, checked_layer, recheck_areas, recheck_concepts};
use code_graph_read::{GraphError, PROGRAM_NAME, newer_graph_refusal, open_read_only};
use code_graph_tools::ProcessEnv;
use rusqlite::{Connection, ErrorCode, OptionalExtension, TransactionBehavior};
use serde::Serialize;
use std::collections::HashSet;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub use code_graph_read::GRAPH_SCHEMA_VERSION;
pub use strategies::{NAME_BASED, RESOLUTION_STRATEGIES, TYPE_BASED};

/// How long an open for write waits on a lock another process holds: `BUSY_TIMEOUT_MS`.
const BUSY_TIMEOUT_MS: u32 = 30_000;
/// How long `switch_to_wal` sleeps before it tries again.
const WAL_SWITCH_PAUSE: Duration = Duration::from_millis(5);

/// The layer of the base branch's commit.
pub const BASE_LAYER: &str = "base";
/// The area every project has: the test files.
pub const TESTS_AREA: &str = "tests";
const TESTS_PURPOSE: &str =
    "Test code: every file the test rule matches, by the common conventions of each language.";

/// An open task's layer.
pub fn task_layer(task_id: &str) -> String {
    format!("task:{task_id}")
}

/// An open feature branch's layer.
pub fn feature_layer(feature_id: &str) -> String {
    format!("feature:{feature_id}")
}

/// The prefix of the layers `code-graph diff` builds, one per commit it compares.
pub const DIFF_LAYER_PREFIX: &str = "diff:";

/// How many of the most recently built diff layers a run never drops, whatever their age: those
/// another run is likeliest still reading.
pub const DIFF_LAYERS_KEPT_NEWEST: usize = 4;
/// How long after it was built a diff layer is never dropped: an hour, longer than a run takes.
pub const DIFF_LAYER_KEPT_FOR_MILLIS: i64 = 3_600_000;

/// The layer `code-graph diff` builds a commit into.
pub fn diff_layer(commit: &str) -> String {
    format!("{DIFF_LAYER_PREFIX}{commit}")
}

/// The prefix of the layers `code-graph index` builds, one per checkout of the repo.
pub use code_graph_knowledge::CHECKOUT_LAYER_PREFIX;
pub use code_graph_knowledge::host_mark;

/// The layer `code-graph index` builds in a checkout: the main checkout's when `worktree` is `None`,
/// else that of the linked worktree git keeps under the name `worktree` in its `worktrees` folder.
/// A worktree git names `main` gets `checkout:worktrees/main`: a worktree's name is one folder's
/// name, so it holds no `/`, and no other checkout's layer can be named so.
pub fn checkout_layer(worktree: Option<&str>) -> String {
    match worktree {
        None => format!("{CHECKOUT_LAYER_PREFIX}main"),
        Some("main") => format!("{CHECKOUT_LAYER_PREFIX}worktrees/main"),
        Some(name) => format!("{CHECKOUT_LAYER_PREFIX}{name}"),
    }
}

/// The checkout layers the graph holds, by name.
pub fn checkout_layers(db: &Connection) -> rusqlite::Result<Vec<String>> {
    db.prepare("SELECT layer FROM layers WHERE substr(layer, 1, length(?1)) = ?1 ORDER BY layer")?
        .query_map([CHECKOUT_LAYER_PREFIX], |row| row.get(0))?
        .collect()
}

/// Drops the layers named, all in one write transaction, so another connection sees each whole or
/// not at all; with none named it takes no write lock.
pub fn drop_layers(db: &mut Connection, layers: &[String]) -> rusqlite::Result<()> {
    if layers.is_empty() {
        return Ok(());
    }
    let dropping = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for layer in layers {
        drop_layer(&dropping, layer)?;
    }
    dropping.commit()
}

/// Drops the diff layers of earlier runs that no run is likely still reading, so they do not pile
/// up: a diff layer is dropped only when it is not in `keep` (the calling run's), not among the
/// `DIFF_LAYERS_KEPT_NEWEST` most recently built, and built more than `DIFF_LAYER_KEPT_FOR_MILLIS`
/// ago. Every other layer is left as it is. The drops are one write transaction, so another
/// connection sees each dropped layer whole or not at all, never its `layers` row with its rows gone.
pub fn drop_diff_layers(db: &mut Connection, keep: &[&str]) -> rusqlite::Result<()> {
    // `built_at` is `iso_time`'s fixed-width UTC text, so text order is time order.
    let cutoff = iso_time(now_millis() - DIFF_LAYER_KEPT_FOR_MILLIS);
    let dropping = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let held: Vec<(String, String)> = dropping
        .prepare(
            "SELECT layer, built_at FROM layers WHERE substr(layer, 1, length(?1)) = ?1 ORDER BY built_at DESC, layer",
        )?
        .query_map([DIFF_LAYER_PREFIX], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (layer, built_at) in held.iter().skip(DIFF_LAYERS_KEPT_NEWEST) {
        if !keep.contains(&layer.as_str()) && *built_at <= cutoff {
            drop_layer(&dropping, layer)?;
        }
    }
    dropping.commit()
}

/// Sets the `built_at` of the layer `layer` to now, so `drop_diff_layers` keeps a diff layer as built
/// in the last `DIFF_LAYER_KEPT_FOR_MILLIS`, and `checked_layer` takes a checkout's as built last; every other column and row is left as it is.
pub fn refresh_built_at(db: &Connection, layer: &str) -> rusqlite::Result<()> {
    db.execute(
        "UPDATE layers SET built_at = ?1 WHERE layer = ?2",
        rusqlite::params![iso_time(now_millis()), layer],
    )?;
    Ok(())
}

/// Why the `code-graph` command leaves the graph file `file`, of the older schema `version`, as it is:
/// a host uses it (`host_mark`), and a host of that schema could not read it once upgraded.
pub fn host_graph_refusal(file: &str, version: i64) -> String {
    format!(
        "the code graph at {file} is used by a host program and has schema {version}, older than the schema {GRAPH_SCHEMA_VERSION} of this {PROGRAM_NAME}, which does not upgrade a host's graph, as the host could then no longer read it; update the host, which upgrades the graph, or run the host's own {PROGRAM_NAME}, if it has one"
    )
}

/// `open_graph_db_at` with no repo to read a commit from.
pub fn open_graph_db(file: &Path, program: &str) -> Result<Connection, GraphError> {
    open_graph_db_at(file, program, None)
}

/// Opens the graph file at `file` for write, making it, its folder and its tables when missing and
/// upgrading an older schema in one transaction, as `openGraphDb` does; `program` names the
/// program that writes it, in its refusals and the built-in tests area. Refuses a graph a newer
/// program made.
///
/// Any program but code-graph is a host: its open marks the file as a host's (`host_mark`), and
/// does the re-check a first mark leaves due, reading `base`'s commit from the git repo at
/// `repo`, git run with the environment beside it. As code-graph, an older schema in a marked file is refused with the file untouched.
pub fn open_graph_db_at(
    file: &Path,
    program: &str,
    repo: Option<(&ProcessEnv, &str)>,
) -> Result<Connection, GraphError> {
    let shown = file.display().to_string();
    let failure = |error: rusqlite::Error| GraphError::of(format!("{shown}: {error}"), &error);
    let give_up_at = Instant::now() + Duration::from_millis(BUSY_TIMEOUT_MS.into());
    let is_host = program != PROGRAM_NAME;
    let refuse_of = |version: i64, marked: bool| -> Result<(), GraphError> {
        if version > GRAPH_SCHEMA_VERSION {
            Err(newer_graph_refusal(&shown, version, program).into())
        } else if version < GRAPH_SCHEMA_VERSION && marked && !is_host {
            Err(host_graph_refusal(&shown, version).into())
        } else {
            Ok(())
        }
    };
    if !is_host
        && file.exists()
        && let Some((version, marked)) = seen_unwritten(file).map_err(failure)?
    {
        refuse_of(version, marked)?;
    }
    if let Some(folder) = file.parent() {
        std::fs::create_dir_all(folder).map_err(|error| format!("{shown}: {error}"))?;
    }
    let mut db = Connection::open(file).map_err(failure)?;
    db.pragma_update(None, "busy_timeout", BUSY_TIMEOUT_MS)
        .map_err(failure)?;
    switch_to_wal(&db, give_up_at).map_err(failure)?;
    db.pragma_update(None, "foreign_keys", "ON")
        .map_err(failure)?;
    let (version, marked) = version_and_mark(&db).map_err(failure)?;
    refuse_of(version, marked)?;
    if version < GRAPH_SCHEMA_VERSION {
        let upgrade = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(failure)?;
        // Read again under the write lock: another open may have upgraded the file meanwhile, or a
        // host marked it.
        let (version, marked) = version_and_mark(&upgrade).map_err(failure)?;
        refuse_of(version, marked)?;
        if version < GRAPH_SCHEMA_VERSION {
            schema::upgrade(&upgrade, version).map_err(failure)?;
            ensure_tests_area(&upgrade, program).map_err(failure)?;
            upgrade
                .pragma_update(None, "user_version", GRAPH_SCHEMA_VERSION)
                .map_err(failure)?;
        }
        if is_host {
            host_mark::mark(&upgrade).map_err(failure)?;
        }
        upgrade.commit().map_err(failure)?;
    } else if is_host && !marked {
        let marking = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(failure)?;
        host_mark::mark(&marking).map_err(failure)?;
        marking.commit().map_err(failure)?;
    }
    // `switch_to_wal` may have left the open a shorter wait than its caller's own writes get.
    db.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS.into()))
        .map_err(failure)?;
    if is_host {
        recheck_if_due(&mut db, program, repo).map_err(failure)?;
    }
    Ok(db)
}

/// Puts the file `db` is open on in WAL mode, waiting until `give_up_at` for another connection that
/// is writing it.
///
/// SQLite's busy timeout alone does not wait here: the switch reads the file's header, then asks for
/// the write lock with that read still open, and SQLite never calls the busy handler to turn a read
/// into a write (`sqlite3BtreeSetVersion` and `btreeBeginTrans` in its source), as two such waits
/// could block each other. So two processes that make one graph file at once met "database is locked"
/// at once. The failed switch has changed nothing and let its locks go, so it is safe to repeat.
///
/// After a retry, `db`'s busy timeout is what is left until `give_up_at`, so the open's later waits
/// end by then too; the open sets it back.
fn switch_to_wal(db: &Connection, give_up_at: Instant) -> rusqlite::Result<()> {
    loop {
        let switched = db.pragma_update_and_check(None, "journal_mode", "WAL", |_| Ok(()));
        let left = give_up_at.saturating_duration_since(Instant::now());
        let is_busy = |error: &rusqlite::Error| {
            error
                .sqlite_error()
                .is_some_and(|error| error.extended_code.get() == rusqlite::ffi::SQLITE_BUSY)
        };
        match switched {
            Err(error) if is_busy(&error) && !left.is_zero() => {
                std::thread::sleep(WAL_SWITCH_PAUSE.min(left));
                db.busy_timeout(give_up_at.saturating_duration_since(Instant::now()))?;
            }
            switched => return switched,
        }
    }
}

/// The graph's schema version and whether it is marked as a host's. The mark is read first: a host's
/// upgrade commits both, so a file it upgrades in between is seen as current, never as marked and older.
fn version_and_mark(db: &Connection) -> rusqlite::Result<(i64, bool)> {
    let marked = host_mark::is_marked(db)?;
    let version = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    Ok((version, marked))
}

/// `version_and_mark` of the existing file `file`, read with no byte of it changed: SQLite opens it
/// read-only, so it can neither upgrade it, set its journal mode, nor copy the WAL into it as the last
/// read-write connection does when it closes, `query_only` or not. The SQLite this crate bundles
/// makes a WAL file's missing `-wal` and `-shm` beside it, as macOS's own does not.
///
/// `None` for a file whose write a crash cut short outside WAL mode: only a connection that writes
/// can undo it. No host's file is one, as a file is in WAL mode before it is marked.
fn seen_unwritten(file: &Path) -> rusqlite::Result<Option<(i64, bool)>> {
    let look = || {
        let db = open_read_only(&file.to_string_lossy())?;
        db.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS.into()))?;
        version_and_mark(&db)
    };
    match look() {
        Ok(seen) => Ok(Some(seen)),
        Err(error) if error.sqlite_error_code() == Some(ErrorCode::ReadOnly) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Does the re-check a first mark left due, if it still is, as `program`. It stays due, with every
/// row as it was, when `base`'s commit cannot be read from `repo` or another connection is
/// writing the file: the host's next open or build of `base` does it then, and this open never waits.
fn recheck_if_due(
    db: &mut Connection,
    program: &str,
    repo: Option<(&ProcessEnv, &str)>,
) -> rusqlite::Result<()> {
    if !host_mark::recheck_is_due(db)? {
        return Ok(());
    }
    db.busy_timeout(Duration::ZERO)?;
    let rechecked = recheck_against_base(db, program, repo);
    db.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS.into()))?;
    match rechecked {
        Ok(()) | Err(RecheckError::Git(_)) => Ok(()),
        Err(RecheckError::Graph(error))
            if error.sqlite_error_code() == Some(ErrorCode::DatabaseBusy) =>
        {
            Ok(())
        }
        Err(RecheckError::Graph(error)) => Err(error),
    }
}

/// Checks every concept and area against `base` at its commit and records it done, in one transaction.
fn recheck_against_base(
    db: &mut Connection,
    program: &str,
    repo: Option<(&ProcessEnv, &str)>,
) -> Result<(), RecheckError> {
    let checking = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Read again under the write lock: another open or build may have done it meanwhile.
    if !host_mark::recheck_is_due(&checking)? {
        return Ok(());
    }
    if let Some(base) = layer_row(&checking, BASE_LAYER)? {
        let mut commit_file = repo.map(|(env, dir)| lazy_commit_reader(env, dir, &base.commit_sha));
        let mut read = |path: &str| match &mut commit_file {
            Some(read) => read(path),
            None => Err("no repo was given to read the commit from".to_string()),
        };
        recheck_concepts(&checking, BASE_LAYER, &base.commit_sha, &mut read)?;
        recheck_areas(&checking, BASE_LAYER, &base.commit_sha, Some(program))?;
    }
    host_mark::recheck_done(&checking)?;
    checking.commit()?;
    Ok(())
}

/// Checks the declared rows against `layer`, which holds `commit` already and so is not built, as a
/// build of it would, as `program`: every concept and area, reading the commit from `repo_dir`, and
/// the layer's `built_at` set to now, so a write is checked against it too (`checked_layer`), in one
/// transaction. Nothing changes in a graph a host marked, when the layer is the one built last, or
/// when another process built it at another commit or dropped it meanwhile.
pub fn recheck_against_current(
    db: &mut Connection,
    program: &str,
    (env, repo_dir): (&ProcessEnv, &str),
    layer: &str,
    commit: &str,
) -> Result<(), GraphError> {
    let due = |db: &Connection| -> rusqlite::Result<bool> {
        Ok(!host_mark::is_marked(db)?
            && checked_layer(db)? != layer
            && layer_row(db, layer)?.is_some_and(|row| row.commit_sha == commit))
    };
    // Asked first with no write lock, which an `index` with nothing to do then never waits for.
    if !due(db)? {
        return Ok(());
    }
    let checking = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if due(&checking)? {
        let mut read = lazy_commit_reader(env, repo_dir, commit);
        recheck_concepts(&checking, layer, commit, &mut read)?;
        recheck_areas(&checking, layer, commit, Some(program))?;
        refresh_built_at(&checking, layer)?;
    }
    Ok(checking.commit()?)
}

/// The tables that hold what people and agents declared, each with the first schema that has it.
const DECLARED_TABLES: [(&str, i64); 5] = [
    ("areas", 1),
    ("concepts", 1),
    ("concept_anchors", 1),
    ("area_placements", 20),
    ("databases", 22),
];

/// Whether the graph file `file` lacks a table that its schema version says it has: any table of
/// this build's schema, a declared one of an older schema. False for a file of a newer schema, whose
/// tables this build does not know, and for one that cannot be read, whose own failure says why.
pub fn lacks_table(file: &Path) -> bool {
    let table_names = |db: &Connection| -> rusqlite::Result<HashSet<String>> {
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")?
            .query_map([], |row| row.get(0))?
            .collect()
    };
    let lacks = || -> rusqlite::Result<bool> {
        let db = open_read_only(&file.to_string_lossy())?;
        let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        let held = table_names(&db)?;
        if version == GRAPH_SCHEMA_VERSION {
            let whole = Connection::open_in_memory()?;
            schema::upgrade(&whole, 0)?;
            return Ok(!table_names(&whole)?.is_subset(&held));
        }
        Ok(version < GRAPH_SCHEMA_VERSION
            && DECLARED_TABLES
                .iter()
                .any(|(table, since)| *since <= version && !held.contains(*table)))
    };
    lacks().unwrap_or(false)
}

/// Opens the graph file at `file` for write as the code-graph program.
pub fn open_graph(file: &Path) -> Result<Connection, GraphError> {
    open_graph_db(file, PROGRAM_NAME)
}

/// Makes the built-in "tests" area when the graph has none yet, written as `program`: `ensureTestsArea`.
pub fn ensure_tests_area(db: &Connection, program: &str) -> rusqlite::Result<()> {
    let present = db
        .query_row("SELECT 1 FROM areas WHERE name = ?1", [TESTS_AREA], |_| {
            Ok(())
        })
        .optional()?;
    if present.is_some() {
        return Ok(());
    }
    let now = iso_time(now_millis());
    let writer = serde_json::to_string(program).expect("a string is JSON");
    db.execute(
        "INSERT INTO areas (id, name, purpose, parent_id, include, exclude, builtin, status, file_count, written_count, created_by, updated_by, created_at, updated_at) VALUES (?1, ?2, ?3, NULL, '[]', '[]', 1, 'ok', 0, 0, ?4, ?5, ?6, ?7)",
        rusqlite::params![new_id(None), TESTS_AREA, TESTS_PURPOSE, writer, writer, now, now],
    )?;
    Ok(())
}

/// Removes every row of one layer, and then the parses no remaining layer holds: `dropLayer`.
pub fn drop_layer(db: &Connection, layer: &str) -> rusqlite::Result<()> {
    clear_layer(db, layer)?;
    drop_unheld_parses(db)
}

/// Removes every row of one layer but leaves the `parsed` cache as it is: for a build that is about
/// to write the layer again, whose own new parses no file holds yet.
pub fn clear_layer(db: &Connection, layer: &str) -> rusqlite::Result<()> {
    for table in [
        "edges",
        "may_edges",
        "table_shapes",
        "shape_columns",
        "shape_foreign_keys",
        "symbols",
        "symbols_fts",
        "files",
        "files_fts",
        "dirs",
        "dirs_fts",
        "layers",
    ] {
        db.execute(&format!("DELETE FROM {table} WHERE layer = ?1"), [layer])?;
    }
    Ok(())
}

/// Removes the `parsed` rows whose blob no file of any layer holds, so the parses of dropped
/// layers do not pile up; a parse another layer still reads stays.
pub fn drop_unheld_parses(db: &Connection) -> rusqlite::Result<()> {
    db.execute(
        "DELETE FROM parsed WHERE blob NOT IN (SELECT blob FROM files)",
        [],
    )?;
    Ok(())
}

/// One row of the layers table: `LayerRow`, its fields in the table's column order.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct LayerRow {
    pub layer: String,
    pub commit_sha: String,
    pub extractor: i64,
    pub built_at: String,
    pub files: i64,
    pub symbols: i64,
    pub edges: i64,
    pub unresolved: i64,
    pub unresolved_imports: i64,
    pub functions: i64,
    pub not_parsed: i64,
    pub not_read: String,
    /// The resolution strategy the layer was asked to be built by.
    pub strategy: String,
    /// Why a language was resolved by name although type-based resolution was asked for, as
    /// `layer_note_column` writes it.
    pub strategy_note: Option<String>,
    /// What a type-based layer was built with, as JSON.
    pub built_with: Option<String>,
    /// The parts of `strategy_note` the user can act on, as `layer_note_column` writes them.
    pub actionable_note: Option<String>,
}

/// The row of `layer`, or `None` when the graph holds no such layer: `layerRow`.
pub fn layer_row(db: &Connection, layer: &str) -> rusqlite::Result<Option<LayerRow>> {
    db.query_row(
        "SELECT layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved, unresolved_imports, functions, not_parsed, not_read, strategy, strategy_note, built_with, actionable_note FROM layers WHERE layer = ?1",
        [layer],
        |row| {
            Ok(LayerRow {
                layer: row.get(0)?,
                commit_sha: row.get(1)?,
                extractor: row.get(2)?,
                built_at: row.get(3)?,
                files: row.get(4)?,
                symbols: row.get(5)?,
                edges: row.get(6)?,
                unresolved: row.get(7)?,
                unresolved_imports: row.get(8)?,
                functions: row.get(9)?,
                not_parsed: row.get(10)?,
                not_read: row.get(11)?,
                strategy: row.get(12)?,
                strategy_note: row.get(13)?,
                built_with: row.get(14)?,
                actionable_note: row.get(15)?,
            })
        },
    )
    .optional()
}

/// A layer's note column as a build writes it: its parts, each as one line of plain text, as a JSON
/// array of strings, `None` when there are none: `layerNoteColumn`.
pub fn layer_note_column(parts: &[String]) -> Option<String> {
    if parts.is_empty() {
        None
    } else {
        let lines: Vec<String> = parts
            .iter()
            .map(|part| code_graph_read::one_line(part))
            .collect();
        Some(serde_json::to_string(&lines).expect("strings are JSON"))
    }
}

/// The parts of a note column, as every read gives them: `layerNoteParts`.
pub fn layer_note_parts(column: Option<&str>) -> Vec<String> {
    code_graph_read::note_parts(column)
}

/// A layer's note column as one line of prose, its parts joined by "; ": `layerNoteText`.
pub fn layer_note_text(column: Option<&str>) -> Option<String> {
    let parts = layer_note_parts(column);
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("; "))
    }
}

/// The milliseconds since the Unix epoch now, as `Date.now()` gives them.
pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

/// The time `millis` after the Unix epoch as `Date.prototype.toISOString` writes it, for a time
/// from year 0 to 9999: `YYYY-MM-DDTHH:mm:ss.sssZ`, in UTC.
pub fn iso_time(millis: i64) -> String {
    let days = millis.div_euclid(86_400_000);
    let in_day = millis.rem_euclid(86_400_000);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        in_day / 3_600_000,
        in_day / 60_000 % 60,
        in_day / 1000 % 60,
        in_day % 1000
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> std::path::PathBuf {
        let folder = std::env::temp_dir().join(format!(
            "code-graph-build-db-{}-{name}-{}",
            std::process::id(),
            now_millis()
        ));
        let _ = std::fs::remove_dir_all(&folder);
        folder.join("nested").join("graph.db")
    }

    /// A graph holding `layers`, each `(name, minutes ago it was built)`.
    fn graph_with_layers(name: &str, layers: &[(&str, i64)]) -> Connection {
        let db = open_graph(&scratch(name)).unwrap();
        let now = now_millis();
        for (layer, minutes_ago) in layers {
            db.execute(
                "INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved) VALUES (?1, 'c', 1, ?2, 0, 0, 0, 0)",
                rusqlite::params![layer, iso_time(now - minutes_ago * 60_000)],
            )
            .unwrap();
        }
        db
    }

    fn layers_left(db: &Connection) -> Vec<String> {
        db.prepare("SELECT layer FROM layers ORDER BY layer")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    #[test]
    fn no_worktree_name_gives_the_main_checkouts_layer_or_another_worktrees() {
        assert_eq!(checkout_layer(None), "checkout:main");
        assert_eq!(checkout_layer(Some("fix")), "checkout:fix");
        assert_eq!(checkout_layer(Some("main")), "checkout:worktrees/main");
        // The names nearest to the escaped one; git's names are folder names, with no `/`.
        let names = ["main", "main1", "worktrees", "worktrees-main", "Main"];
        let mut layers: Vec<String> = names.map(|name| checkout_layer(Some(name))).to_vec();
        layers.push(checkout_layer(None));
        layers.sort();
        layers.dedup();
        assert_eq!(layers.len(), names.len() + 1);
    }

    #[test]
    fn dropping_named_layers_leaves_every_other_and_checkout_layers_lists_only_those() {
        let mut db = graph_with_layers(
            "drop-named",
            &[
                (BASE_LAYER, 0),
                ("checkout:a", 0),
                ("checkout:main", 0),
                ("diff:a", 0),
                ("later:checkout:x", 0),
            ],
        );
        assert_eq!(
            checkout_layers(&db).unwrap(),
            ["checkout:a", "checkout:main"]
        );
        drop_layers(&mut db, &[]).unwrap();
        drop_layers(&mut db, &["checkout:a".to_string()]).unwrap();
        assert_eq!(
            layers_left(&db),
            ["base", "checkout:main", "diff:a", "later:checkout:x"]
        );
    }

    #[test]
    fn drop_keeps_an_old_diff_layer_among_the_newest_four() {
        // All built days ago: only the newest four by built_at stay.
        let mut db = graph_with_layers(
            "drop-newest",
            &[
                ("diff:a", 5000),
                ("diff:b", 4000),
                ("diff:c", 3000),
                ("diff:d", 2000),
                ("diff:e", 1000),
            ],
        );
        drop_diff_layers(&mut db, &[]).unwrap();
        assert_eq!(layers_left(&db), ["diff:b", "diff:c", "diff:d", "diff:e"]);
    }

    #[test]
    fn drop_keeps_a_diff_layer_built_in_the_last_hour_outside_the_newest_four() {
        let mut db = graph_with_layers(
            "drop-recent",
            &[
                ("diff:a", 59),
                ("diff:b", 50),
                ("diff:c", 40),
                ("diff:d", 30),
                ("diff:e", 20),
                ("diff:f", 10),
            ],
        );
        drop_diff_layers(&mut db, &[]).unwrap();
        assert_eq!(
            layers_left(&db),
            ["diff:a", "diff:b", "diff:c", "diff:d", "diff:e", "diff:f"]
        );
    }

    #[test]
    fn drop_drops_a_diff_layer_outside_the_newest_four_built_over_an_hour_ago() {
        let mut db = graph_with_layers(
            "drop-stale",
            &[
                ("diff:old", 61),
                ("diff:a", 40),
                ("diff:b", 30),
                ("diff:c", 20),
                ("diff:d", 10),
            ],
        );
        drop_diff_layers(&mut db, &[]).unwrap();
        assert_eq!(layers_left(&db), ["diff:a", "diff:b", "diff:c", "diff:d"]);
    }

    #[test]
    fn drop_never_drops_the_runs_own_layers_or_a_layer_not_a_diff_layer() {
        let mut db = graph_with_layers(
            "drop-own",
            &[
                (BASE_LAYER, 9000),
                ("task:x", 9000),
                ("feature:y", 9000),
                ("diff:mine", 9000),
                ("diff:gone", 8000),
                ("diff:a", 70),
                ("diff:b", 70),
                ("diff:c", 70),
                ("diff:d", 70),
            ],
        );
        drop_diff_layers(&mut db, &[&diff_layer("mine"), BASE_LAYER]).unwrap();
        assert_eq!(
            layers_left(&db),
            [
                "base",
                "diff:a",
                "diff:b",
                "diff:c",
                "diff:d",
                "diff:mine",
                "feature:y",
                "task:x"
            ]
        );
    }

    /// A reader's view of one layer: whether its `layers` row is there, and how many symbols it holds.
    fn layer_seen(db: &Connection, layer: &str) -> (bool, i64) {
        let row: i64 = db
            .query_row(
                "SELECT count(*) FROM layers WHERE layer = ?1",
                [layer],
                |row| row.get(0),
            )
            .unwrap();
        let symbols: i64 = db
            .query_row(
                "SELECT count(*) FROM symbols WHERE layer = ?1",
                [layer],
                |row| row.get(0),
            )
            .unwrap();
        (row == 1, symbols)
    }

    struct Watch {
        reader: Connection,
        seen: Vec<(bool, i64)>,
    }

    /// SQLite's commit hook: runs just before each commit on the writer, while what it commits is
    /// not yet visible to the reader, and records what the reader sees of "diff:a" then.
    extern "C" fn read_before_commit(watch: *mut std::os::raw::c_void) -> std::os::raw::c_int {
        // SAFETY: the pointer is the `Watch` the test registered, alive until the hook is removed.
        let watch = unsafe { &mut *watch.cast::<Watch>() };
        let seen = layer_seen(&watch.reader, "diff:a");
        watch.seen.push(seen);
        0
    }

    #[test]
    fn dropping_diff_layers_shows_another_connection_each_layer_whole_or_not_at_all() {
        let file = scratch("drop-race");
        let mut db = open_graph(&file).unwrap();
        db.execute(
            "INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved) VALUES ('diff:a', 'c', 1, ?1, 0, 2, 0, 0)",
            [iso_time(now_millis() - 2 * DIFF_LAYER_KEPT_FOR_MILLIS)],
        )
        .unwrap();
        // Four newer layers, all past the hour, push "diff:a" out of the newest four, so it is dropped.
        for newer in ["diff:n1", "diff:n2", "diff:n3", "diff:n4"] {
            db.execute(
                "INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved) VALUES (?1, 'c', 1, ?2, 0, 0, 0, 0)",
                rusqlite::params![newer, iso_time(now_millis() - DIFF_LAYER_KEPT_FOR_MILLIS - 60_000)],
            )
            .unwrap();
        }
        for name in ["kept", "fresh"] {
            db.execute(
                "INSERT INTO symbols (layer, path, kind, qualified_name, name) VALUES ('diff:a', 'shop.py', 'function', ?1, ?1)",
                [name],
            )
            .unwrap();
        }
        let mut watch = Box::new(Watch {
            reader: open_graph(&file).unwrap(),
            seen: Vec::new(),
        });
        let pointer: *mut Watch = &mut *watch;
        // SAFETY: `watch` outlives the hook, which is removed before `watch` is read or dropped.
        unsafe {
            rusqlite::ffi::sqlite3_commit_hook(
                db.handle(),
                Some(read_before_commit),
                pointer.cast(),
            );
        }
        let dropped = drop_diff_layers(&mut db, &[]);
        unsafe {
            rusqlite::ffi::sqlite3_commit_hook(db.handle(), None, std::ptr::null_mut());
        }
        dropped.unwrap();
        assert!(!watch.seen.is_empty(), "the drop committed nothing");
        for seen in &watch.seen {
            assert!(
                *seen == (true, 2) || *seen == (false, 0),
                "a reader saw the layer half dropped: {seen:?} of {:?}",
                watch.seen
            );
        }
        assert_eq!(layer_seen(&watch.reader, "diff:a"), (false, 0));
    }

    /// Puts a file of blob `blob` into `layer`, and that blob's parse into the `parsed` cache.
    fn file_with_parse(db: &Connection, layer: &str, path: &str, blob: &str) {
        db.execute(
            "INSERT INTO files (layer, path, dir, lang, blob, size, lane) VALUES (?1, ?2, '', 'python', ?3, 1, 'code')",
            rusqlite::params![layer, path, blob],
        )
        .unwrap();
        db.execute(
            "INSERT OR REPLACE INTO parsed (blob, lang, extractor, extraction, error) VALUES (?1, 'python', 1, '{}', NULL)",
            [blob],
        )
        .unwrap();
    }

    fn parsed_blobs(db: &Connection) -> Vec<String> {
        db.prepare("SELECT blob FROM parsed ORDER BY blob")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    #[test]
    fn dropping_a_layer_drops_the_parses_no_remaining_layer_holds() {
        let db = graph_with_layers("drop-parsed", &[(BASE_LAYER, 0), ("diff:a", 0)]);
        file_with_parse(&db, BASE_LAYER, "shared.py", "shared");
        file_with_parse(&db, "diff:a", "shared.py", "shared");
        file_with_parse(&db, "diff:a", "own.py", "own");
        drop_layer(&db, "diff:a").unwrap();
        assert_eq!(parsed_blobs(&db), ["shared"]);
        // The base layer's file still reads its parse.
        let held: i64 = db
            .query_row(
                "SELECT count(*) FROM files JOIN parsed USING (blob) WHERE files.layer = ?1",
                [BASE_LAYER],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(held, 1);
    }

    #[test]
    fn dropping_diff_layers_drops_their_parses_and_keeps_the_ones_another_layer_holds() {
        let mut db = graph_with_layers(
            "drop-diff-parsed",
            &[
                (BASE_LAYER, 9000),
                ("diff:old", 9000),
                ("diff:a", 70),
                ("diff:b", 70),
                ("diff:c", 70),
                ("diff:d", 70),
            ],
        );
        file_with_parse(&db, BASE_LAYER, "base.py", "base");
        file_with_parse(&db, "diff:old", "base.py", "base");
        file_with_parse(&db, "diff:old", "gone.py", "gone");
        file_with_parse(&db, "diff:old", "kept.py", "kept");
        file_with_parse(&db, "diff:a", "kept.py", "kept");
        drop_diff_layers(&mut db, &[]).unwrap();
        assert!(!layers_left(&db).contains(&"diff:old".to_string()));
        assert_eq!(parsed_blobs(&db), ["base", "kept"]);
    }

    #[test]
    fn a_new_graph_is_made_with_its_folder_tables_and_tests_area() {
        let file = scratch("new");
        let db = open_graph(&file).unwrap();
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, GRAPH_SCHEMA_VERSION);
        let mode: String = db
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
        let (name, writer): (String, String) = db
            .query_row(
                "SELECT name, created_by FROM areas WHERE builtin = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            (name.as_str(), writer.as_str()),
            ("tests", "\"code-graph\"")
        );
        drop(db);
        // Opened again, it is neither upgraded nor given a second tests area.
        let db = open_graph(&file).unwrap();
        let areas: i64 = db
            .query_row("SELECT count(*) FROM areas", [], |row| row.get(0))
            .unwrap();
        assert_eq!(areas, 1);
    }

    #[test]
    fn concurrent_opens_of_a_schema_2_graph_all_upgrade_it() {
        let file = scratch("concurrent");
        drop(open_graph(&file).unwrap());
        let old = Connection::open(&file).unwrap();
        old.execute_batch("ALTER TABLE layers DROP COLUMN unresolved_imports")
            .unwrap();
        old.pragma_update(None, "user_version", 2).unwrap();
        drop(old);
        let start = std::sync::Arc::new(std::sync::Barrier::new(8));
        let opens: Vec<_> = (0..8)
            .map(|_| {
                let (file, start) = (file.clone(), start.clone());
                std::thread::spawn(move || {
                    start.wait();
                    open_graph(&file).map(drop)
                })
            })
            .collect();
        for open in opens {
            assert_eq!(open.join().unwrap(), Ok(()));
        }
        let db = open_graph(&file).unwrap();
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, GRAPH_SCHEMA_VERSION);
        let columns: i64 = db
            .query_row(
                "SELECT count(*) FROM pragma_table_info('layers') WHERE name = 'unresolved_imports'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(columns, 1);
    }

    #[test]
    fn a_graph_of_schema_30_gains_the_mark_of_a_type_only_import_and_has_its_layers_rebuilt() {
        let file = scratch("schema-30");
        let old = open_graph(&file).unwrap();
        old.execute_batch(
            "ALTER TABLE edges DROP COLUMN type_only;
             INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, resolution, line, hint) VALUES ('base', 1, 2, 'A', 'imports', 'exact', 3, './m');
             INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved) VALUES ('base', 'c', 154, 't', 1, 2, 1, 0);
             PRAGMA user_version = 30",
        )
        .unwrap();
        drop(old);
        let db = open_graph(&file).unwrap();
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, GRAPH_SCHEMA_VERSION);
        let edge: (String, i64) = db
            .query_row("SELECT dst_name, type_only FROM edges", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(edge, ("A".to_string(), 0));
        // An older extractor's layer is built again by the next index.
        let extractor: i64 = db
            .query_row("SELECT extractor FROM layers", [], |row| row.get(0))
            .unwrap();
        assert_eq!(extractor, 0);
    }

    /// The opens of the race below: enough that one with no wait for the switch fails in some.
    const RACES: usize = 300;

    #[test]
    fn opens_that_make_the_same_graph_at_once_all_succeed() {
        for openers in [2, 4] {
            let failed: Vec<String> = (0..RACES / openers)
                .flat_map(|round| {
                    let file = scratch(&format!("race-{openers}-{round}"));
                    let start = std::sync::Arc::new(std::sync::Barrier::new(openers));
                    let opens: Vec<_> = (0..openers)
                        .map(|_| {
                            let (file, start) = (file.clone(), start.clone());
                            std::thread::spawn(move || {
                                start.wait();
                                open_graph(&file).map(drop).map_err(String::from)
                            })
                        })
                        .collect();
                    let refused: Vec<String> = opens
                        .into_iter()
                        .filter_map(|open| open.join().unwrap().err())
                        .collect();
                    std::fs::remove_dir_all(file.ancestors().nth(2).unwrap()).unwrap();
                    refused
                })
                .collect();
            assert_eq!(failed, Vec::<String>::new(), "{openers} at once");
        }
    }

    /// A connection that holds the write lock of a new graph file not yet in WAL mode, as an open
    /// that is switching it does for a moment.
    fn holder_of_new_file(file: &Path) -> Connection {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let holder = Connection::open(file).unwrap();
        holder.execute_batch("BEGIN IMMEDIATE").unwrap();
        holder
    }

    #[test]
    fn an_open_waits_for_the_process_that_is_making_the_graph() {
        let file = scratch("being-made");
        let holder = holder_of_new_file(&file);
        let opening = {
            let file = file.clone();
            std::thread::spawn(move || open_graph(&file))
        };
        std::thread::sleep(Duration::from_millis(300));
        assert!(!opening.is_finished(), "the open did not wait");
        holder.execute_batch("COMMIT").unwrap();
        let db = opening.join().unwrap().unwrap();
        let pragma = |name: &str| -> rusqlite::types::Value {
            db.query_row(&format!("PRAGMA {name}"), [], |row| row.get(0))
                .unwrap()
        };
        assert_eq!(pragma("journal_mode"), "wal".to_string().into());
        assert_eq!(pragma("user_version"), GRAPH_SCHEMA_VERSION.into());
        // The wait left to the open is not what its caller's own writes wait.
        assert_eq!(pragma("busy_timeout"), i64::from(BUSY_TIMEOUT_MS).into());
    }

    #[test]
    fn a_switch_to_wal_gives_up_with_sqlites_error_when_its_wait_ends() {
        let file = scratch("kept-locked");
        let holder = holder_of_new_file(&file);
        let db = Connection::open(&file).unwrap();
        for wait in [Duration::ZERO, Duration::from_millis(300)] {
            let start = Instant::now();
            let error = switch_to_wal(&db, start + wait).unwrap_err();
            assert_eq!(error.to_string(), "database is locked");
            assert!(start.elapsed() >= wait);
            // Far below the 5 seconds rusqlite's own busy timeout would add.
            assert!(start.elapsed() < wait + Duration::from_secs(3));
        }
        // A lock no read gets past is waited for by SQLite itself, within the same limit.
        holder.execute_batch("COMMIT; BEGIN EXCLUSIVE").unwrap();
        db.busy_timeout(Duration::from_millis(300)).unwrap();
        let start = Instant::now();
        let error = switch_to_wal(&db, start + Duration::from_millis(300)).unwrap_err();
        assert_eq!(error.to_string(), "database is locked");
        assert!(start.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn a_switch_to_wal_raises_any_other_error_at_once() {
        let file = scratch("not-a-graph");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "notes on shipping\n".repeat(100)).unwrap();
        let db = Connection::open(&file).unwrap();
        let start = Instant::now();
        let error = switch_to_wal(&db, start + Duration::from_secs(30)).unwrap_err();
        assert_eq!(
            error.sqlite_error_code(),
            Some(ErrorCode::NotADatabase),
            "{error}"
        );
        assert!(start.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn a_schema_2_graph_holding_the_schema_3_column_upgrades() {
        let file = scratch("guarded");
        drop(open_graph(&file).unwrap());
        Connection::open(&file)
            .unwrap()
            .pragma_update(None, "user_version", 2)
            .unwrap();
        let db = open_graph(&file).unwrap();
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, GRAPH_SCHEMA_VERSION);
    }

    /// The host program of these tests, one of no real name.
    const HOST: &str = "acme";

    /// The mark of the graph at `file` and its schema version, read with nothing written.
    fn header_of(file: &Path) -> (i32, i64) {
        let db = open_read_only(&file.to_string_lossy()).unwrap();
        let one = |pragma: &str| -> i64 {
            db.query_row(&format!("PRAGMA {pragma}"), [], |row| row.get(0))
                .unwrap()
        };
        (
            i32::try_from(one("application_id")).unwrap(),
            one("user_version"),
        )
    }

    /// Takes the graph on `db` back to schema 2, as `concurrent_opens_of_a_schema_2_graph` does.
    fn to_schema_2(db: &Connection) {
        db.execute_batch(
            "ALTER TABLE layers DROP COLUMN unresolved_imports; PRAGMA user_version = 2",
        )
        .unwrap();
    }

    #[test]
    fn a_hosts_open_marks_the_graph_and_code_graphs_never_does() {
        let file = scratch("mark");
        drop(open_graph(&file).unwrap());
        assert_eq!(header_of(&file).0, 0);
        drop(open_graph_db(&file, HOST).unwrap());
        assert_eq!(header_of(&file).0, host_mark::HOST);
        drop(open_graph(&file).unwrap());
        assert_eq!(header_of(&file).0, host_mark::HOST);
        let made_by_host = scratch("mark-new");
        drop(open_graph_db(&made_by_host, HOST).unwrap());
        assert_eq!(header_of(&made_by_host).0, host_mark::HOST);
    }

    #[test]
    fn a_marked_graph_opened_again_takes_no_write_lock() {
        let file = scratch("mark-no-lock");
        let mut writer = open_graph_db(&file, HOST).unwrap();
        let writing = writer
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        let start = std::time::Instant::now();
        open_graph_db(&file, HOST).unwrap();
        assert!(start.elapsed() < Duration::from_millis(BUSY_TIMEOUT_MS.into()));
        writing.commit().unwrap();
    }

    #[test]
    fn code_graph_leaves_a_marked_older_graph_byte_for_byte_and_its_host_upgrades_it() {
        let file = scratch("mark-older");
        let host = open_graph_db(&file, HOST).unwrap();
        to_schema_2(&host);
        drop(host);
        // Closed cleanly, the graph has no -wal or -shm file.
        for side in ["-wal", "-shm"] {
            assert!(!Path::new(&format!("{}{side}", file.display())).exists());
        }
        let before = std::fs::read(&file).unwrap();
        let refusal = open_graph(&file).unwrap_err().message;
        assert_eq!(refusal, host_graph_refusal(&file.display().to_string(), 2));
        assert!(refusal.contains("update the host"), "{refusal}");
        assert!(
            refusal.contains("run the host's own code-graph, if it has one"),
            "{refusal}"
        );
        assert!(std::fs::read(&file).unwrap() == before, "the graph changed");
        assert_eq!(header_of(&file), (host_mark::HOST, 2));
        drop(open_graph_db(&file, HOST).unwrap());
        assert_eq!(header_of(&file), (host_mark::HOST, GRAPH_SCHEMA_VERSION));
        drop(open_graph(&file).unwrap());
    }

    #[test]
    fn a_mark_still_in_the_wal_is_seen_and_the_wal_is_not_copied_into_the_graph() {
        let file = scratch("mark-in-wal");
        drop(open_graph(&file).unwrap());
        let host = open_graph(&file).unwrap();
        host.query_row("PRAGMA wal_autocheckpoint = 0", [], |_| Ok(()))
            .unwrap();
        to_schema_2(&host);
        host_mark::mark(&host).unwrap();
        // The files as a host that crashed here leaves them.
        let crashed = scratch("mark-in-wal-crashed");
        std::fs::create_dir_all(crashed.parent().unwrap()).unwrap();
        for side in ["", "-wal"] {
            std::fs::copy(
                format!("{}{side}", file.display()),
                format!("{}{side}", crashed.display()),
            )
            .unwrap();
        }
        let before = std::fs::read(&crashed).unwrap();
        assert_eq!(
            open_graph(&crashed).unwrap_err().message,
            host_graph_refusal(&crashed.display().to_string(), 2)
        );
        assert!(
            std::fs::read(&crashed).unwrap() == before,
            "the graph changed"
        );
    }

    #[test]
    fn code_graph_upgrades_an_unmarked_older_graph_and_leaves_it_unmarked() {
        let file = scratch("unmarked-older");
        to_schema_2(&open_graph(&file).unwrap());
        drop(open_graph(&file).unwrap());
        assert_eq!(header_of(&file), (0, GRAPH_SCHEMA_VERSION));
    }

    #[test]
    fn a_recheck_whose_commit_cannot_be_read_stays_due_and_the_open_succeeds() {
        let file = scratch("mark-due");
        let db = open_graph(&file).unwrap();
        db.execute_batch(
            "INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved) VALUES ('base', 'c', 1, 't', 0, 0, 0, 0);
             INSERT INTO concepts (id, name, kind, body, design_page, status, created_by, updated_by, created_at, updated_at) VALUES ('C', 'flow', 'flow', 'b', 'd.md', 'broken', 'a', 'a', 't', 't');
             INSERT INTO concept_anchors (concept_id, ordinal, path, qualified_name, present) VALUES ('C', 0, 'gone.py', '', 1)",
        )
        .unwrap();
        drop(db);
        let nowhere = file.with_file_name("no-repo");
        let env = ProcessEnv::now();
        for repo in [None, nowhere.to_str().map(|dir| (&env, dir))] {
            let db = open_graph_db_at(&file, HOST, repo).unwrap();
            assert!(host_mark::recheck_is_due(&db).unwrap());
            // The anchor's mark, written before the page is read, is undone with the rest.
            let present: i64 = db
                .query_row("SELECT present FROM concept_anchors", [], |row| row.get(0))
                .unwrap();
            assert_eq!(present, 1);
        }
        // With no design page there is nothing to read from the commit.
        let db = open_graph(&file).unwrap();
        db.execute("UPDATE concepts SET design_page = NULL", [])
            .unwrap();
        drop(db);
        let db = open_graph_db(&file, HOST).unwrap();
        assert!(!host_mark::recheck_is_due(&db).unwrap());
        assert!(host_mark::is_marked(&db).unwrap());
    }

    #[test]
    fn a_newer_graph_is_refused() {
        let file = scratch("newer");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        Connection::open(&file)
            .unwrap()
            .pragma_update(None, "user_version", GRAPH_SCHEMA_VERSION + 1)
            .unwrap();
        let refusal = open_graph_db(&file, "tmb").unwrap_err().message;
        assert_eq!(
            refusal,
            format!(
                "the code graph at {} was made by a newer tmb (schema {}); update tmb",
                file.display(),
                GRAPH_SCHEMA_VERSION + 1
            )
        );
    }

    #[test]
    fn notes_round_trip_as_json_and_read_prose_whole() {
        let parts = vec!["a; b".to_string(), "c".to_string()];
        let column = layer_note_column(&parts);
        assert_eq!(column.as_deref(), Some(r#"["a; b","c"]"#));
        assert_eq!(layer_note_parts(column.as_deref()), parts);
        assert_eq!(
            layer_note_text(column.as_deref()).as_deref(),
            Some("a; b; c")
        );
        assert_eq!(
            layer_note_column(&["a\r\n b\u{1b}[31m".to_string()]).as_deref(),
            Some(r#"["a b"]"#)
        );
        assert_eq!(layer_note_column(&[]), None);
        assert_eq!(layer_note_text(None), None);
        assert_eq!(layer_note_parts(Some("[prose")), ["[prose"]);
        assert_eq!(layer_note_parts(Some("[1, 2]")), ["[1, 2]"]);
    }

    #[test]
    fn iso_time_writes_as_javascript_does() {
        assert_eq!(iso_time(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_time(951_782_400_123), "2000-02-29T00:00:00.123Z");
        assert_eq!(iso_time(1_765_500_000_999), "2025-12-12T00:40:00.999Z");
        assert_eq!(iso_time(-1), "1969-12-31T23:59:59.999Z");
    }

    #[test]
    fn layers_are_named_as_the_typescript_names_them() {
        assert_eq!(task_layer("X"), "task:X");
        assert_eq!(feature_layer("Y"), "feature:Y");
    }
}
