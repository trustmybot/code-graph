//! The name-based build through the Rust core (docs/RUST_MIGRATION.md, "Step 2: the build, by
//! name"): code-graph-build's `build_layer`, the twin of `buildLayer` in src/build.ts for a layer
//! built by name-based resolution, for the parity tests to set beside the TypeScript build.
use code_graph_build::database::open_graph_db;
use code_graph_build::layer::{BuildOptions, build_layer};
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;
use std::path::Path;

fn failure(message: impl ToString) -> Error {
    Error::new(Status::GenericFailure, message.to_string())
}

/// Builds `layer` of the graph file at `db_file` from the repo at `repo_dir` at `commit` by
/// name-based resolution, as `buildLayer(db, repoDir, commit, layer, { force })` does on a graph
/// opened by `openGraphDb`; the graph is made when missing, its tests area written as `program`
/// (code-graph when absent). Answers the build's `BuildStats` as JSON text, in the TypeScript's
/// key order.
#[napi(js_name = "buildLayerByName")]
pub fn build_layer_by_name(
    db_file: String,
    repo_dir: String,
    commit: String,
    layer: String,
    force: Option<bool>,
    program: Option<String>,
) -> Result<String> {
    let writer = program
        .as_deref()
        .unwrap_or(code_graph_read::PROGRAM_NAME)
        .to_string();
    let mut db = open_graph_db(Path::new(&db_file), &writer).map_err(failure)?;
    let options = BuildOptions {
        force: force.unwrap_or(false),
        program: Some(writer),
    };
    let stats = build_layer(&mut db, &repo_dir, &commit, &layer, &options).map_err(failure)?;
    serde_json::to_string(&stats).map_err(failure)
}
