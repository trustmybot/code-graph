//! The build through the Rust core (docs/RUST_MIGRATION.md, "Step 2: the build, by name" and "Step
//! 3: the build, by type"): code-graph-build's `build_layer`, as JavaScript
//! calls it.
use crate::handle::GraphRef;
use code_graph_build::database::open_graph_db;
use code_graph_build::layer::{BuildOptions, build_layer};
use code_graph_cli::build_setup::{TYPE_BASED, download, install_build_tools};
use code_graph_tools::{CopyPlaces, machine_places};
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;
use serde::Deserialize;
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
    crate::forget_stale_graph(&db_file);
    let mut db = open_graph_db(Path::new(&db_file), &writer).map_err(failure)?;
    let options = BuildOptions {
        force: force.unwrap_or(false),
        program: Some(writer),
        ..BuildOptions::default()
    };
    let stats = build_layer(&mut db, &repo_dir, &commit, &layer, &options).map_err(failure)?;
    serde_json::to_string(&stats).map_err(failure)
}

/// The options of a layer's build, as JSON: `{ force?, strategy?, places? }`, with
/// `program` naming the program that builds, `typescriptScript` the TypeScript compiler's
/// process script and `installTools` whether a type-based build installs the tools it misses.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct LayerOptions {
    #[serde(default)]
    force: bool,
    strategy: Option<String>,
    places: Option<CopyPlaces>,
    program: Option<String>,
    typescript_script: Option<String>,
    #[serde(default)]
    install_tools: bool,
}

/// Builds `layer` of the graph `db`, a handle or a path, from the repo at `repo_dir` at `commit`, as
/// `buildLayer(db, repoDir, commit, layer, options)` does on a graph opened by `openGraphDb`.
/// `options` is JSON text: `force`, `strategy` (name-based when absent; type-based asks each
/// language's tool), `places` (`{ searchPath, stateDir, program? }`, where the tools' copies are
/// found; this machine's when absent), `program` (the writer, code-graph when absent) and
/// `typescriptScript` (src/languages/typescript/process.ts, which the TypeScript compiler's
/// process runs; without it, TypeScript and JavaScript keep name-based edges) and `installTools`
/// (a host's build, as `code-graph index` is: a type-based build first installs the pinned tool of
/// each language of the commit the find order finds no copy of; a read's rebuild leaves it out and
/// installs nothing). Answers
/// the build's `BuildStats` as JSON text, in the TypeScript's key order.
#[napi(js_name = "buildLayer")]
pub fn build_layer_with(
    db: GraphRef,
    repo_dir: String,
    commit: String,
    layer: String,
    options: Option<String>,
) -> Result<String> {
    let options: LayerOptions = match options {
        Some(text) => serde_json::from_str(&text).map_err(failure)?,
        None => LayerOptions::default(),
    };
    let writer = options
        .program
        .or_else(|| options.places.as_ref().and_then(|p| p.program.clone()))
        .unwrap_or_else(|| code_graph_read::PROGRAM_NAME.to_string());
    let open = |file: &str| {
        crate::forget_stale_graph(file);
        open_graph_db(Path::new(file), &writer).map_err(failure)
    };
    let strategy_is_type_based = options.strategy.as_deref() == Some(TYPE_BASED);
    if options.install_tools && strategy_is_type_based {
        let places = options.places.clone().unwrap_or_else(|| {
            let env: std::collections::HashMap<String, String> = std::env::vars().collect();
            machine_places(&env, &writer)
        });
        // A failure never fails the build: the layer's note says why and names `tools install`.
        let _ = install_build_tools(&repo_dir, &commit, &places, &download);
    }
    let build = BuildOptions {
        force: options.force,
        program: Some(writer.clone()),
        strategy: options.strategy,
        places: options.places,
        typescript_script: options.typescript_script,
    };
    let stats = db.on(open, |db| {
        build_layer(db, &repo_dir, &commit, &layer, &build).map_err(failure)
    })?;
    serde_json::to_string(&stats).map_err(failure)
}
