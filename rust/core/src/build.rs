//! The build through the Rust core (docs/RUST_MIGRATION.md, "Step 2: the build, by name" and "Step
//! 3: the build, by type"): code-graph-build's `build_layer`, as JavaScript
//! calls it.
use crate::handle::GraphRef;
use code_graph_build::database::open_graph_db_at;
use code_graph_build::layer::{BuildOptions, build_layer};
use code_graph_cli::build_setup::{Downloads, TYPE_BASED, install_build_tools};
use code_graph_tools::{CopyPlaces, ProcessEnv, machine_places};
use napi::bindgen_prelude::{AsyncTask, Error, Result, Status};
use napi::{Env, Task};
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
    let env = ProcessEnv::now();
    let repo = Some((&env, repo_dir.as_str()));
    let mut db = open_graph_db_at(Path::new(&db_file), &writer, repo).map_err(failure)?;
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

/// A layer's build, its inputs taken from JavaScript before it starts, run on libuv's thread pool
/// so the caller's event loop keeps running: the worker thread touches no JavaScript value.
pub struct BuildLayer {
    db: GraphRef,
    repo_dir: String,
    commit: String,
    layer: String,
    writer: String,
    /// Where the tools are found, with the environment copied as the call began: all the build
    /// reads of it, and what its programs start with.
    places: CopyPlaces,
    /// What a type-based build installs the tools it misses with; none when it installs nothing.
    downloads: Option<Downloads>,
    build: BuildOptions,
}

impl BuildLayer {
    fn run(&mut self) -> Result<String> {
        let places = &self.places;
        if let Some(downloads) = &self.downloads {
            // A failure never fails the build: the layer's note says why and names `tools install`.
            let fetch = |url: &str| downloads.fetch(url);
            let _ = install_build_tools(&self.repo_dir, &self.commit, places, &fetch);
        }
        let writer = &self.writer;
        let (repo_dir, commit, layer) = (&self.repo_dir, &self.commit, &self.layer);
        let open = |file: &str| {
            crate::forget_stale_graph(file);
            let repo = Some((&places.env, repo_dir.as_str()));
            open_graph_db_at(Path::new(file), writer, repo).map_err(failure)
        };
        let stats = self.db.on(open, |db| {
            build_layer(db, repo_dir, commit, layer, &self.build).map_err(failure)
        })?;
        serde_json::to_string(&stats).map_err(failure)
    }
}

impl Task for BuildLayer {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<String> {
        let _environment = crate::tools::environment_read();
        self.run()
    }

    fn resolve(&mut self, _env: Env, output: String) -> Result<String> {
        Ok(output)
    }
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
/// installs nothing). Answers a Promise of the build's `BuildStats` as JSON text, in the
/// TypeScript's key order; the build runs on libuv's thread pool, and a JavaScript call on the same
/// handle meanwhile waits on the handle's lock.
#[napi(js_name = "buildLayer", ts_return_type = "Promise<string>")]
pub fn build_layer_with(
    db: GraphRef,
    repo_dir: String,
    commit: String,
    layer: String,
    options: Option<String>,
) -> Result<AsyncTask<BuildLayer>> {
    let options: LayerOptions = match options {
        Some(text) => serde_json::from_str(&text).map_err(failure)?,
        None => LayerOptions::default(),
    };
    let writer = options
        .program
        .or_else(|| options.places.as_ref().and_then(|p| p.program.clone()))
        .unwrap_or_else(|| code_graph_read::PROGRAM_NAME.to_string());
    let strategy_is_type_based = options.strategy.as_deref() == Some(TYPE_BASED);
    // Here, on JavaScript's thread: while the build runs, JavaScript may change the environment.
    let places = options
        .places
        .unwrap_or_else(|| machine_places(&ProcessEnv::now(), &writer));
    let downloads = (options.install_tools && strategy_is_type_based).then(Downloads::now);
    let build = BuildOptions {
        force: options.force,
        program: Some(writer.clone()),
        strategy: options.strategy,
        places: Some(places.clone()),
        typescript_script: options.typescript_script,
    };
    Ok(AsyncTask::new(BuildLayer {
        db,
        repo_dir,
        commit,
        layer,
        writer,
        places,
        downloads,
        build,
    }))
}
