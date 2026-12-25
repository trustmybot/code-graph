//! Name-based resolution through the Rust build (docs/RUST_MIGRATION.md, "Step 2: the build, by
//! name"): code-graph-resolve's `Resolver` and import settings, as JavaScript
//! calls them. Inputs and answers cross as JSON text.
use std::collections::{HashMap, HashSet};

use code_graph_extract::contract::ExtractedExport;
use code_graph_resolve::{
    self as resolve, CallState, Candidate, ImportConfig, ImportTarget, Pending, ResolvedTarget,
    Resolver,
};
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;
use serde::{Deserialize, Serialize};

fn invalid(what: &str, error: impl std::fmt::Display) -> Error {
    Error::new(
        Status::InvalidArg,
        format!("{what} is not valid JSON of its shape: {error}"),
    )
}

fn to_json<T: Serialize>(value: &T) -> String {
    serde_json::to_string(value).expect("an answer holds only strings, numbers and booleans")
}

/// What `new Resolver(...)` is given, and the references each asked of it in turn.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveInput {
    candidates: Vec<Candidate>,
    pending: Vec<Pending>,
    /// Each config file's path and text, as the `ImportConfig`'s map lists them.
    #[serde(default)]
    configs: Vec<(String, String)>,
    /// Each file's exports, as the build's map lists them.
    #[serde(default)]
    exports: Vec<(String, Vec<ExtractedExport>)>,
    #[serde(default)]
    tree_files: Vec<String>,
    references: Vec<Pending>,
}

/// One reference's answer: its target, a call's state (null on any other reference), and why an
/// unresolved call has no target when name-based resolution can tell.
#[derive(Serialize)]
struct Answer {
    target: Option<ResolvedTarget>,
    state: Option<CallState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ResolveAnswer {
    answers: Vec<Answer>,
    unresolved_imports: usize,
}

/// Builds a `Resolver` from `input`'s candidates, pending references, configs, exports and tree
/// files, then answers each of its references in turn: `resolver.resolve(from, edge)`, and for a
/// call (`call: 1`) `callState(resolver, from, edge, target)`. JSON text in and out:
/// `{ answers: [{ target, state }], unresolvedImports }`.
#[napi(js_name = "resolveReferences")]
pub fn resolve_references(input: String) -> Result<String> {
    let input: ResolveInput =
        serde_json::from_str(&input).map_err(|e| invalid("the resolver's input", e))?;
    let tree: HashSet<String> = input.tree_files.into_iter().collect();
    let mut exports: HashMap<String, Vec<ExtractedExport>> = HashMap::new();
    for (path, list) in input.exports {
        exports.insert(path, list);
    }
    let resolver = Resolver::new(
        input.candidates,
        &input.pending,
        ImportConfig::new(&input.configs),
        exports,
        &tree,
    );
    let answers = input
        .references
        .iter()
        .map(|Pending { from, edge }| {
            let target = resolver.resolve(from, edge);
            let state =
                (edge.call == Some(1)).then(|| resolve::call_state(&resolver, from, edge, target));
            let reason = (state == Some(CallState::Unresolved))
                .then(|| resolve::unresolved_reason(&resolver, from, edge))
                .flatten();
            Answer {
                target,
                state,
                reason,
            }
        })
        .collect();
    Ok(to_json(&ResolveAnswer {
        answers,
        unresolved_imports: resolver.unresolved_imports,
    }))
}

/// One question for an `ImportConfig`: the importing file, its specifier and the repo's files.
#[derive(Deserialize)]
struct ImportQuery {
    from: String,
    spec: String,
    files: Vec<String>,
}

/// `new ImportConfig(configs).resolve(from, spec, files)` for each query, on one config: `configs`
/// is JSON text of `[path, text]` pairs, `queries` of `{ from, spec, files }`; the answers are JSON
/// text of `{ file, local }`.
#[napi(js_name = "importConfigResolve")]
pub fn import_config_resolve(configs: String, queries: String) -> Result<String> {
    let configs: Vec<(String, String)> =
        serde_json::from_str(&configs).map_err(|e| invalid("the configs", e))?;
    let queries: Vec<ImportQuery> =
        serde_json::from_str(&queries).map_err(|e| invalid("the queries", e))?;
    let config = ImportConfig::new(&configs);
    let answers: Vec<ImportTarget> = queries
        .into_iter()
        .map(|q| config.resolve(&q.from, &q.spec, &q.files.into_iter().collect()))
        .collect();
    Ok(to_json(&answers))
}

/// The files a specifier `base` may name, in the order they are tried.
#[napi(js_name = "fileCandidates")]
pub fn file_candidates(base: String) -> Vec<String> {
    resolve::file_candidates(&base)
}

/// Whether a repo path is a config file an index reads: package.json, tsconfig*.json,
/// jsconfig*.json or go.mod.
#[napi(js_name = "isImportConfigPath")]
pub fn is_import_config_path(rel_path: String) -> bool {
    resolve::is_import_config_path(&rel_path)
}

/// JSON with comments, read and written back as JSON text: null when the text is no object.
#[napi(js_name = "parseJsonc")]
pub fn parse_jsonc(text: String) -> Option<String> {
    resolve::parse_jsonc(&text).map(|value| resolve::json::stringify(&value))
}

/// A symbol's name as references use it: a method's own name, else its qualified name.
#[napi(js_name = "shortName")]
pub fn short_name(kind: String, qualified_name: String) -> String {
    resolve::short_name(&kind, &qualified_name)
}

/// The repo file an import of `spec` from `fromFile` names, among `files`.
#[napi(js_name = "resolveImport")]
pub fn resolve_import(
    from_file: String,
    spec: Option<String>,
    files: Vec<String>,
) -> Option<String> {
    resolve::resolve_import(&from_file, spec.as_deref(), &files.into_iter().collect())
}

/// The repo file a Python import of `spec` from `fromFile` names, among `files`.
#[napi(js_name = "resolvePythonImport")]
pub fn resolve_python_import(
    from_file: String,
    spec: Option<String>,
    files: Vec<String>,
) -> Option<String> {
    resolve::resolve_python_import(&from_file, spec.as_deref(), &files.into_iter().collect())
}

/// `settingName(path)` of src/languages/settings/keys.ts.
#[napi(js_name = "settingName")]
pub fn setting_name(path: Vec<String>) -> String {
    resolve::setting_name(&path)
}

/// The edge kinds the resolver treats apart, as JSON text `{ nameOnly, proofOnly, field }`:
/// `NAME_ONLY_EDGES`, `PROOF_ONLY_EDGES` and `FIELD_EDGES` in their sets' order.
#[napi(js_name = "resolveEdgeSets")]
pub fn resolve_edge_sets() -> String {
    to_json(&serde_json::json!({
        "nameOnly": resolve::NAME_ONLY_EDGES,
        "proofOnly": resolve::PROOF_ONLY_EDGES,
        "field": resolve::FIELD_EDGES,
    }))
}
