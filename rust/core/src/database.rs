//! graph.db's writing side through the Rust build (docs/RUST_MIGRATION.md, "Step 2: the build, by
//! name"): opening a graph for write, writing a layer's rows, the layer helpers, ids and summaries,
//! for the parity tests to set beside src/database/db.ts, src/build.ts's writes, src/id.ts and
//! src/summary.ts.
use crate::handle::GraphRef;
use code_graph_build::database::{
    self, BASE_LAYER, GRAPH_SCHEMA_VERSION, LayerRow, NAME_BASED, RESOLUTION_STRATEGIES,
    TYPE_BASED, write,
};
use code_graph_build::{id, summary};
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::path::Path;

fn failure(message: impl ToString) -> Error {
    Error::new(Status::GenericFailure, message.to_string())
}

fn json<T: Serialize + ?Sized>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(failure)
}

fn open(file: &str, program: Option<&str>) -> Result<Connection> {
    crate::forget_stale_graph(file);
    database::open_graph_db(
        Path::new(file),
        program.unwrap_or(code_graph_read::PROGRAM_NAME),
    )
    .map_err(failure)
}

/// The constants the halves share: `{ schemaVersion, baseLayer, nameBased, typeBased, strategies }`.
#[napi(js_name = "graphDbConstants")]
pub fn graph_db_constants() -> Result<String> {
    json(&serde_json::json!({
        "schemaVersion": GRAPH_SCHEMA_VERSION,
        "baseLayer": BASE_LAYER,
        "nameBased": NAME_BASED,
        "typeBased": TYPE_BASED,
        "strategies": RESOLUTION_STRATEGIES,
    }))
}

/// Opens the graph file at `file` for write as `program` (code-graph when absent), making or
/// upgrading it, and answers the pragmas of that connection: `{ user_version, journal_mode,
/// foreign_keys, busy_timeout }`. Throws the refusal of a newer graph.
#[napi(js_name = "graphDbOpen")]
pub fn graph_db_open(file: String, program: Option<String>) -> Result<String> {
    let db = open(&file, program.as_deref())?;
    let pragma = |name: &str| -> Result<serde_json::Value> {
        db.query_row(&format!("PRAGMA {name}"), [], |row| {
            row.get::<_, rusqlite::types::Value>(0)
        })
        .map(|value| match value {
            rusqlite::types::Value::Integer(n) => serde_json::json!(n),
            rusqlite::types::Value::Text(t) => serde_json::json!(t),
            _ => serde_json::Value::Null,
        })
        .map_err(failure)
    };
    json(&serde_json::json!({
        "user_version": pragma("user_version")?,
        "journal_mode": pragma("journal_mode")?,
        "foreign_keys": pragma("foreign_keys")?,
        "busy_timeout": pragma("busy_timeout")?,
    }))
}

/// A symbol to write: a node of a file, or the layer's node of a data source.
#[derive(Deserialize)]
#[serde(untagged)]
enum SymbolInput {
    DataSource { data_source: String, name: String },
    Symbol(write::SymbolRow),
}

/// One layer's rows, in the order the build writes them: its folders, files, symbols, table
/// shapes, edges and may edges, then its own row.
#[derive(Deserialize)]
struct LayerRows {
    layer: LayerRow,
    dirs: Vec<write::DirRow>,
    files: Vec<write::FileRow>,
    symbols: Vec<SymbolInput>,
    shapes: Vec<write::ShapeRow>,
    edges: Vec<write::EdgeRow>,
    may_edges: Vec<write::MayEdgeRow>,
}

/// Writes each layer of `rows` (JSON: an array of `{ layer, dirs, files, symbols, shapes, edges,
/// may_edges }`) into the graph file at `file`, opened for write, in one transaction, each layer
/// replacing what it held. Answers the ids its symbols were given, layer by layer.
#[napi(js_name = "graphDbWrite")]
pub fn graph_db_write(file: String, rows: String) -> Result<Vec<Vec<i64>>> {
    let layers: Vec<LayerRows> = serde_json::from_str(&rows).map_err(failure)?;
    let mut db = open(&file, None)?;
    let writing = db.transaction().map_err(failure)?;
    let mut ids = Vec::new();
    for rows in &layers {
        let layer = rows.layer.layer.as_str();
        database::drop_layer(&writing, layer).map_err(failure)?;
        for dir in &rows.dirs {
            write::write_dir(&writing, layer, dir).map_err(failure)?;
        }
        for file in &rows.files {
            write::write_file(&writing, layer, file).map_err(failure)?;
        }
        let mut layer_ids = Vec::new();
        for symbol in &rows.symbols {
            let id = match symbol {
                SymbolInput::DataSource { data_source, name } => {
                    write::write_data_source(&writing, layer, data_source, name)
                }
                SymbolInput::Symbol(symbol) => write::write_symbol(&writing, layer, symbol),
            };
            layer_ids.push(id.map_err(failure)?);
        }
        for shape in &rows.shapes {
            write::write_shape(&writing, layer, shape).map_err(failure)?;
        }
        for edge in &rows.edges {
            write::write_edge(&writing, layer, edge).map_err(failure)?;
        }
        for edge in &rows.may_edges {
            write::write_may_edge(&writing, layer, edge).map_err(failure)?;
        }
        write::write_layer(&writing, &rows.layer).map_err(failure)?;
        ids.push(layer_ids);
    }
    writing.commit().map_err(failure)?;
    Ok(ids)
}

/// Removes every row of `layer` from the graph `db`, in one transaction of its own: `dropLayer`.
#[napi(js_name = "graphDbDropLayer")]
pub fn graph_db_drop_layer(db: GraphRef, layer: String) -> Result<()> {
    db.write(
        |file| open(file, None),
        |db| database::drop_layer(db, &layer).map_err(failure),
    )
}

/// The row of `layer` in the graph `db`, as JSON text, `null` when there is none: `layerRow`.
#[napi(js_name = "graphDbLayerRow")]
pub fn graph_db_layer_row(db: GraphRef, layer: String) -> Result<String> {
    db.on(
        |file| open(file, None),
        |db| json(&database::layer_row(db, &layer).map_err(failure)?),
    )
}

/// `layerNoteColumn(parts)`.
#[napi(js_name = "layerNoteColumn")]
pub fn layer_note_column(parts: Vec<String>) -> Option<String> {
    database::layer_note_column(&parts)
}

/// `layerNoteText(column)`.
#[napi(js_name = "layerNoteText")]
pub fn layer_note_text(column: Option<String>) -> Option<String> {
    database::layer_note_text(column.as_deref())
}

/// The ids one generator makes, the `i`th call reading the time `clock[i]` and given the floor
/// `floors[i]`: `createIdFactory(clock)` called once per time. Throws what the generator throws.
#[napi(js_name = "idsAt")]
pub fn ids_at(clock: Vec<i64>, floors: Vec<Option<String>>) -> Result<Vec<String>> {
    let times = clock.clone();
    let mut next_time = 0;
    let mut ids = id::IdFactory::new(move || {
        let time = times.get(next_time).copied().unwrap_or(0);
        next_time += 1;
        time
    });
    (0..clock.len())
        .map(|i| {
            ids.next(floors.get(i).and_then(|floor| floor.as_deref()))
                .map_err(failure)
        })
        .collect()
}

/// `idTime(id)`; throws on what is no id.
#[napi(js_name = "idTime")]
pub fn id_time(id: String) -> Result<i64> {
    id::id_time(&id).map_err(failure)
}

/// `isId(value)`.
#[napi(js_name = "isId")]
pub fn is_id(value: String) -> bool {
    id::is_id(&value)
}

/// An id of the process-wide generator: `newId()`.
#[napi(js_name = "newId")]
pub fn new_id() -> String {
    id::new_id(None)
}

/// `readmeSummary(raw)`.
#[napi(js_name = "readmeSummary")]
pub fn readme_summary(raw: String) -> String {
    summary::readme_summary(&raw)
}

/// `fileSummary(path, moduleDoc, text)`.
#[napi(js_name = "fileSummary")]
pub fn file_summary(path: String, module_doc: Option<String>, text: Option<String>) -> String {
    summary::file_summary(&path, module_doc.as_deref(), text.as_deref())
}

/// `isReadme(path)`.
#[napi(js_name = "isReadme")]
pub fn is_readme(path: String) -> bool {
    summary::is_readme(&path)
}
