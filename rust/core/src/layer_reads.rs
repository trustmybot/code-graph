//! The symbol, call and layer reads tmb calls one by one, and the small helpers of graph files and
//! layers (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch"): the twins of
//! `unresolvedCallsOf`, `callerFilesOf`, `symbolCard`, `symbolsInFile`, `recordMiss`,
//! `layerNotRead`, `notReadNote`, `layerNoteParts`, `layerInformationalNoteParts`,
//! `newerGraphRefusal`, `graphDbPath`, `taskLayer` and `featureLayer`. The reads open graph.db
//! read-only through the addon's shared cache; `recordMiss` alone writes.
use crate::{Js, js_error, with_graph};
use code_graph_build::database::{iso_time, now_millis};
use code_graph_cli::repo::{DATA_DIR_NAME, graph_file};
use code_graph_read::{
    NotRead, PROGRAM_NAME, SymbolCard, UnresolvedCallCount, informational_note_parts, js_json,
    note_parts, symbol_reads,
};
use code_graph_tools::ProcessEnv;
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;
use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::time::Duration;

/// `unresolvedCallsOf(db, layer)`: the layer's unresolved calls by reason, most first, then by name.
#[napi(js_name = "unresolvedCallsOf")]
pub fn unresolved_calls_of(
    db: crate::handle::GraphRef,
    layer: String,
) -> Result<Js<Vec<UnresolvedCallCount>>> {
    with_graph(&db, |graph| {
        symbol_reads::unresolved_calls_of(graph, &layer)
    })
}

/// One entry of `callerFilesOf`'s `Map`: a symbol's id and its caller files.
type CallerFilesEntry = (i64, Vec<symbol_reads::CallerFile>);

/// `callerFilesOf(db, layer, ids, excluded)` as the entries of its `Map`, in its order: each symbol
/// with a caller, and the files outside `excluded` that call, import or read it, with their tests.
#[napi(js_name = "callerFilesOf")]
pub fn caller_files_of(
    db: crate::handle::GraphRef,
    layer: String,
    ids: Vec<i64>,
    excluded: Vec<String>,
) -> Result<Js<Vec<CallerFilesEntry>>> {
    let excluded: HashSet<String> = excluded.into_iter().collect();
    with_graph(&db, |graph| {
        symbol_reads::caller_files_of(graph, &layer, &ids, &excluded)
    })
}

/// `symbolCard(db, layer, row)`, the row given as the JSON text of a `SymbolRow`.
#[napi(js_name = "symbolCard")]
pub fn symbol_card(
    db: crate::handle::GraphRef,
    layer: String,
    row: String,
) -> Result<Js<SymbolCard>> {
    let value = js_json::parse(&row).ok_or_else(|| {
        Error::new(
            Status::InvalidArg,
            format!("the symbol row must be JSON text, got {row}"),
        )
    })?;
    let row = symbol_reads::symbol_row_of(&value).map_err(js_error)?;
    with_graph(&db, |graph| symbol_reads::symbol_card(graph, &layer, &row))
}

/// `symbolsInFile(db, layer, path)`: the named symbols defined in `path`, in line order.
#[napi(js_name = "symbolsInFile")]
pub fn symbols_in_file(
    db: crate::handle::GraphRef,
    layer: String,
    path: String,
) -> Result<Js<Vec<symbol_reads::SpanSymbol>>> {
    with_graph(&db, |graph| {
        symbol_reads::symbols_in_file(graph, &layer, &path)
    })
}

/// `layerNotRead(db, layer)`: the counts the layer's build stored of what it does not read.
#[napi(js_name = "layerNotRead")]
pub fn layer_not_read(db: crate::handle::GraphRef, layer: String) -> Result<Js<NotRead>> {
    with_graph(&db, |graph| symbol_reads::layer_not_read(graph, &layer))
}

/// `notReadNote(db, layer, asked)`: the note for a lookup that found nothing.
#[napi(js_name = "notReadNote")]
pub fn not_read_note(
    db: crate::handle::GraphRef,
    layer: String,
    asked: Option<String>,
) -> Result<Js<Map<String, Value>>> {
    with_graph(&db, |graph| {
        symbol_reads::not_read_note(graph, &layer, asked.as_deref())
    })
}

/// `recordMiss(db, actor, lookup, query, detail)` on the graph `db`, the actor given as
/// its JSON text: one row of `misses`, stamped now.
#[napi(js_name = "recordMiss")]
pub fn record_miss(
    db: crate::handle::GraphRef,
    actor: String,
    lookup: String,
    query: String,
    detail: Option<String>,
) -> Result<()> {
    let file = db.file().to_string();
    let failure = |error: rusqlite::Error| {
        Error::new(
            Status::GenericFailure,
            format!("could not record the miss in the code graph at {file}: {error}"),
        )
    };
    let open = |file: &str| {
        crate::forget_stale_graph(file);
        let db = Connection::open_with_flags(
            file,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(failure)?;
        db.busy_timeout(Duration::from_secs(5)).map_err(failure)?;
        Ok(db)
    };
    db.on(open, |db| {
        // A miss is recorded on a handle opened only to read as well: its query-only switch guards
        // the graph's own rows, and the miss is the one row a read writes.
        let query_only: bool = db
            .query_row("PRAGMA query_only", [], |row| row.get(0))
            .map_err(failure)?;
        if query_only {
            db.pragma_update(None, "query_only", "OFF")
                .map_err(failure)?;
        }
        let inserted = db.execute(
            "INSERT INTO misses (at, lookup, query, detail, actor) VALUES (?, ?, ?, ?, ?)",
            [
                iso_time(now_millis()),
                lookup,
                query,
                detail.unwrap_or_default(),
                actor,
            ],
        );
        if query_only {
            db.pragma_update(None, "query_only", "ON")
                .map_err(failure)?;
        }
        inserted.map_err(failure)?;
        Ok(())
    })
}

/// `layerNoteParts(column)`: the parts of a layer's note column.
#[napi(js_name = "layerNoteParts")]
pub fn layer_note_parts(column: Option<String>) -> Vec<String> {
    note_parts(column.as_deref())
}

/// `layerInformationalNoteParts({ strategy_note, actionable_note })`: the parts of a layer's note
/// the user cannot act on.
#[napi(js_name = "layerInformationalNoteParts")]
pub fn layer_informational_note_parts(
    strategy_note: Option<String>,
    actionable_note: Option<String>,
) -> Vec<String> {
    informational_note_parts(strategy_note.as_deref(), actionable_note.as_deref())
}

/// `newerGraphRefusal(file, version, program)`: why the program does not read a graph file a newer
/// program made; `program` is code-graph when absent.
#[napi(js_name = "newerGraphRefusal")]
pub fn newer_graph_refusal(file: String, version: f64, program: Option<String>) -> String {
    let program = program.as_deref().unwrap_or(PROGRAM_NAME);
    format!(
        "the code graph at {file} was made by a newer {program} (schema {}); update {program}",
        js_json::number_text(version)
    )
}

/// `graphDbPath(projectDir, repo, dataDir)`: the graph file of the project folder (no repo), or of
/// one repo of a workspace, in the data folder `data_dir` (.code-graph when absent). With neither
/// a repo nor a data folder it is the command's `graph_file`, so a linked worktree's is its main checkout's.
#[napi(js_name = "graphDbPath")]
pub fn graph_db_path(
    project_dir: String,
    repo: Option<String>,
    data_dir: Option<String>,
) -> String {
    match (repo, data_dir) {
        (None, None) => {
            path_normalize(&graph_file(&ProcessEnv::now(), &path_join(&[&project_dir])))
        }
        (None, Some(data_dir)) => path_join(&[&project_dir, &data_dir, "graph.db"]),
        (Some(repo), data_dir) => {
            let data_dir = data_dir.unwrap_or_else(|| DATA_DIR_NAME.to_string());
            let mut parts = vec![project_dir.as_str(), data_dir.as_str(), "graphs"];
            parts.extend(repo.split('/'));
            format!("{}.db", path_join(&parts))
        }
    }
}

/// `taskLayer(taskId)`: the layer of a task.
#[napi(js_name = "taskLayer")]
pub fn task_layer(task_id: String) -> String {
    format!("task:{task_id}")
}

/// `featureLayer(featureId)`: the layer of a feature branch.
#[napi(js_name = "featureLayer")]
pub fn feature_layer(feature_id: String) -> String {
    format!("feature:{feature_id}")
}

/// Node's POSIX `path.join(...parts)`: the parts that are not empty, joined by "/" and normalized;
/// "." when none is left.
fn path_join(parts: &[&str]) -> String {
    let joined: Vec<&str> = parts
        .iter()
        .copied()
        .filter(|part| !part.is_empty())
        .collect();
    if joined.is_empty() {
        return ".".into();
    }
    path_normalize(&joined.join("/"))
}

/// Node's POSIX `path.normalize(path)`: "." and ".." worked out by the letter, repeated slashes
/// made one, a trailing slash kept.
fn path_normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let absolute = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut segments: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if segments.last().is_some_and(|last| *last != "..") {
                    segments.pop();
                } else if !absolute {
                    segments.push("..");
                }
            }
            segment => segments.push(segment),
        }
    }
    let mut normal = segments.join("/");
    if normal.is_empty() {
        if absolute {
            return "/".into();
        }
        return if trailing { "./".into() } else { ".".into() };
    }
    if trailing {
        normal.push('/');
    }
    if absolute {
        format!("/{normal}")
    } else {
        normal
    }
}

#[cfg(test)]
mod tests {
    use super::{graph_db_path, path_join, path_normalize};

    #[test]
    fn paths_join_as_node_joins_them() {
        assert_eq!(
            path_join(&["/a/b", ".code-graph", "graph.db"]),
            "/a/b/.code-graph/graph.db"
        );
        assert_eq!(path_join(&["a/", "../b", "c"]), "b/c");
        assert_eq!(path_join(&["", ""]), ".");
        assert_eq!(path_join(&["/a", "..", ".."]), "/");
        assert_eq!(path_join(&["..", "x"]), "../x");
        assert_eq!(path_normalize("./"), "./");
        assert_eq!(path_normalize("a//b/"), "a/b/");
    }

    #[test]
    fn a_repo_s_graph_lies_under_graphs() {
        assert_eq!(
            graph_db_path("/p".into(), None, None),
            "/p/.code-graph/graph.db"
        );
        assert_eq!(
            graph_db_path("/p".into(), Some("org/app".into()), Some(".tmb".into())),
            "/p/.tmb/graphs/org/app.db"
        );
    }
}
