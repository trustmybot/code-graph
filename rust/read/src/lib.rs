//! The read side of code-graph's Rust core: each lookup is the twin of a TypeScript one and answers
//! exactly as it does, reading graph.db and never writing to it (docs/RUST_MIGRATION.md, "Step 1:
//! the read side"). An answer is a serde type whose JSON text, written by `js_json::stringify` of
//! `serde_json::to_value`, is the TypeScript answer's `JSON.stringify`, key order included. No
//! Node-API here: the addon in ../core and a standalone binary both answer through this crate.
pub mod answer_cap;
pub mod area_edges;
pub mod area_list;
pub mod areas;
mod card;
pub mod concept_list;
pub mod concepts;
mod constructors;
pub mod dead_code;
pub mod diff;
pub mod duplicates;
mod error;
mod find;
mod graph;
mod impact;
pub mod js_json;
mod js_number;
mod js_order;
pub mod js_text;
mod language_counts;
mod layer;
mod linguist;
mod map;
mod near;
mod not_read;
mod notes;
mod scope;
mod stats;
pub mod symbol_reads;
pub mod text;
mod unreachable;
pub mod unresolved;
mod word_endings;
mod words;

pub use area_edges::{AreaEdges, AreaEdgesOptions};
pub use area_list::{AreaAnswer, UnplacedFiles};
pub use card::{LookupAnswer, SymbolCard};
pub use concept_list::{ConceptPage, ConceptPageOptions};
pub use concepts::ConceptAnswer;
pub use dead_code::{DeadCodeAnswer, DeadCodeOptions};
pub use diff::GraphDiff;
pub use duplicates::{DuplicatesOptions, DuplicatesResult};
pub use error::{ErrorKind, GraphError, LookupError};
pub use find::SymbolRow;
pub use graph::{
    GRAPH_SCHEMA_VERSION, Graph, GraphCache, PROGRAM_NAME, SharedGraph, newer_graph_refusal,
    open_read_only,
};
pub use impact::{ImpactAnswer, ImpactOptions, PathAnswer, TestsForAnswer};
pub use layer::{EXTRACTOR_VERSION, LayerInfo};
pub use map::MapResult;
pub use near::NearName;
pub use notes::{informational_note_parts, note_parts, one_line};
pub use scope::ScopeResult;
pub use stats::{CallCounts, calls_of, counts_of};
pub use unresolved::{UnresolvedCalls, UnresolvedOptions};
pub use words::split_words;

use serde::Serialize;

/// How many files of a layer are in one language; `language` is null for the files with none.
#[derive(Serialize)]
pub struct LanguageCount {
    pub language: Option<String>,
    pub files: u32,
}

/// The layer's files per language: most files first, ties by name, the files with no language
/// together and last. It reads a graph of any schema.
pub fn language_counts(graph: &Graph, layer: &str) -> Result<Vec<LanguageCount>, LookupError> {
    let counts = language_counts::of_layer(graph.unchecked(), layer)
        .map_err(|error| LookupError::read(graph.file(), error))?;
    language_count_objects(graph.file(), counts)
}

fn language_count_objects(
    db_file: &str,
    counts: Vec<(Option<String>, i64)>,
) -> Result<Vec<LanguageCount>, LookupError> {
    counts
        .into_iter()
        .map(|(language, files)| {
            let files = u32::try_from(files).map_err(|_| {
                LookupError::failure(format!(
                    "{db_file}: a count of {files} files does not fit in 32 bits"
                ))
            })?;
            Ok(LanguageCount { language, files })
        })
        .collect()
}

/// How many unresolved calls of a layer have one reason, or state none ("not-stated").
#[derive(Serialize)]
pub struct UnresolvedCallCount {
    pub reason: String,
    pub calls: i64,
}

/// A language the graph does not read, with its file count.
#[derive(Serialize)]
pub struct UnreadLanguage {
    pub name: String,
    pub files: f64,
}

/// A rule that leaves files out of the graph, with its file count.
#[derive(Serialize)]
pub struct LeftOut {
    pub rule: String,
    pub files: f64,
}

/// What the layer does not read; `statements` is absent when there are none.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotRead {
    pub languages: Vec<UnreadLanguage>,
    pub left_out: Vec<LeftOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub statements: Option<f64>,
}

/// The layer's notes, split into the parts the user can act on and the rest.
#[derive(Serialize)]
pub struct Notes {
    pub actionable: Vec<String>,
    pub informational: Vec<String>,
}

/// What a layer holds.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub commit: String,
    pub built_at: String,
    pub strategy: String,
    pub files: i64,
    pub symbols: i64,
    pub functions: i64,
    pub references: i64,
    pub unresolved_imports: i64,
    pub not_parsed: i64,
    pub calls: CallCounts,
    pub unresolved_calls: Vec<UnresolvedCallCount>,
    pub languages: Vec<LanguageCount>,
    pub not_read: NotRead,
    pub notes: Notes,
}

/// What `layer` of the graph holds, as `statsOf` answers it. A layer the graph lacks and a graph of
/// another schema are refused in the TypeScript read's words.
pub fn stats(graph: &Graph, layer: &str) -> Result<Stats, LookupError> {
    let stats = graph.read(|db| {
        stats::of_layer(db, graph.file(), layer).map_err(|error| match error {
            stats::StatsError::Refused(refusal) => LookupError::failure(refusal),
            stats::StatsError::Read(error) => LookupError::read(graph.file(), error),
        })
    })?;
    let row = stats.layer;
    Ok(Stats {
        commit: row.commit_sha,
        built_at: row.built_at,
        strategy: row.strategy,
        files: row.files,
        symbols: row.symbols,
        functions: row.functions,
        references: row.edges,
        unresolved_imports: row.unresolved_imports,
        not_parsed: row.not_parsed,
        calls: stats.calls,
        unresolved_calls: stats
            .unresolved_calls
            .into_iter()
            .map(|(reason, calls)| UnresolvedCallCount { reason, calls })
            .collect(),
        languages: language_count_objects(graph.file(), stats.languages)?,
        not_read: NotRead {
            languages: stats
                .not_read
                .languages
                .into_iter()
                .map(|(name, files)| UnreadLanguage { name, files })
                .collect(),
            left_out: stats
                .not_read
                .left_out
                .into_iter()
                .map(|(rule, files)| LeftOut { rule, files })
                .collect(),
            statements: stats.not_read.statements,
        },
        notes: Notes {
            actionable: stats.actionable_notes,
            informational: stats.informational_notes,
        },
    })
}

/// A hit on a function, a class or another symbol, with its own areas.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolHit {
    pub kind: &'static str,
    pub name: String,
    pub qualified_name: String,
    pub symbol_kind: String,
    pub path: String,
    pub line: Option<i64>,
    pub signature: String,
    pub doc: String,
    pub areas: Vec<String>,
    pub code_type: String,
}

/// A hit on a file, with the file's areas.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHit {
    pub kind: &'static str,
    pub path: String,
    pub summary: String,
    pub code_type: String,
    pub areas: Vec<String>,
}

/// A hit on a directory, which is in no area.
#[derive(Serialize)]
pub struct DirHit {
    pub kind: &'static str,
    pub path: String,
    pub summary: String,
}

/// One hit of `find`: a symbol, a file or a directory, each with its own keys.
#[derive(Serialize)]
#[serde(untagged)]
pub enum Hit {
    Symbol(SymbolHit),
    File(FileHit),
    Dir(DirHit),
}

/// The areas a search looks in and leaves out, as the area fields of tmb's tools give them.
#[derive(Clone, Debug, Default)]
pub struct AreaOptions {
    pub area: Option<String>,
    pub skip: Option<Vec<String>>,
}

/// The filter of `areas` as `areaFilter` and `symbolAreaFilter` build it, or none; an area the graph
/// lacks is refused in the words of `UnknownAreaError`.
fn area_filter(
    db: &rusqlite::Connection,
    db_file: &str,
    layer: &str,
    areas: Option<&AreaOptions>,
) -> Result<Option<areas::AreaFilter>, LookupError> {
    let Some(options) = areas else {
        return Ok(None);
    };
    let skip = options.skip.as_deref().unwrap_or_default();
    areas::AreaFilter::new(db, layer, options.area.as_deref(), skip).map_err(|error| match error {
        areas::AreaFilterError::UnknownArea(message) => LookupError::invalid(message),
        areas::AreaFilterError::Read(error) => LookupError::read(db_file, error),
    })
}

/// A search's `k`, `absent` when not given; it must be a whole number.
fn whole_k(k: Option<f64>, absent: f64) -> Result<i64, LookupError> {
    let k = k.unwrap_or(absent);
    if !k.is_finite() || k.fract() != 0.0 {
        return Err(LookupError::invalid(format!(
            "k must be a whole number of hits, got {k}"
        )));
    }
    // A whole number beyond i64 clamps to the same limit as i64's own bounds.
    Ok(k.clamp(i64::MIN as f64, i64::MAX as f64) as i64)
}

/// Where `query` lives in `layer`, as `find(db, layer, query, k, filter)` answers it with the filter
/// of `areas`; `k` (10 when absent) is clamped to 1 through 50 and must be a whole number.
pub fn find(
    graph: &Graph,
    layer: &str,
    query: &str,
    k: Option<f64>,
    areas: Option<&AreaOptions>,
) -> Result<Vec<Hit>, LookupError> {
    Ok(search(graph, layer, query, k, areas)?.0)
}

/// `find`, with the query's common words when the hits match no other word of it, else none.
pub fn search(
    graph: &Graph,
    layer: &str,
    query: &str,
    k: Option<f64>,
    areas: Option<&AreaOptions>,
) -> Result<(Vec<Hit>, Vec<String>), LookupError> {
    let k = whole_k(k, 10.0)?;
    let found = graph.read(|db| {
        let filter = area_filter(db, graph.file(), layer, areas)?;
        find::find(db, layer, query, k, filter.as_ref())
            .map_err(|error| LookupError::read(graph.file(), error))
    })?;
    let hits = found
        .hits
        .into_iter()
        .map(|hit| match hit {
            find::Found::Symbol { hit, areas, lane } => Hit::Symbol(SymbolHit {
                kind: "symbol",
                name: hit.name,
                qualified_name: hit.qualified_name,
                symbol_kind: hit.kind,
                path: hit.path,
                line: hit.line,
                signature: hit.signature,
                doc: hit.doc,
                areas,
                code_type: lane.into(),
            }),
            find::Found::File {
                path,
                summary,
                lane,
                areas,
            } => Hit::File(FileHit {
                kind: "file",
                path,
                summary,
                code_type: lane,
                areas,
            }),
            find::Found::Dir { path, summary } => Hit::Dir(DirHit {
                kind: "dir",
                path,
                summary,
            }),
        })
        .collect();
    Ok((hits, found.only_common_words))
}

/// Up to five symbols of `layer` whose names are nearest `query`, as `nearestNames(db, layer, query,
/// filter)` answers it with the filter of `areas`.
pub fn nearest_names(
    graph: &Graph,
    layer: &str,
    query: &str,
    areas: Option<&AreaOptions>,
) -> Result<Vec<NearName>, LookupError> {
    graph.read(|db| {
        let filter = area_filter(db, graph.file(), layer, areas)?;
        near::nearest_names(db, layer, query, filter.as_ref())
            .map_err(|error| LookupError::read(graph.file(), error))
    })
}

/// Refuses a name that gives its file as `path#name` when `path` gives another.
fn one_file_each<'a>(
    db: &rusqlite::Connection,
    graph: &Graph,
    layer: &str,
    names: impl IntoIterator<Item = &'a str>,
    path: Option<&str>,
) -> Result<(), LookupError> {
    let Some(path) = path else { return Ok(()) };
    for name in names {
        let asked = find::asked(db, layer, name, Some(path))
            .map_err(|error| LookupError::read(graph.file(), error))?;
        if let (Some(file), Some(other)) = (asked.file, asked.other_file) {
            return Err(LookupError::invalid(format!(
                "{name} names the file {file}, but the path given is {other}; give one file, as path#name or as the path"
            )));
        }
    }
    Ok(())
}

/// Cards for every symbol of `layer` named `name` (or the file at that path), at most ten, as
/// `lookupSymbol(db, layer, name, path)` answers them; else the calls to that name, else the
/// nearest names.
pub fn lookup_symbol(
    graph: &Graph,
    layer: &str,
    name: &str,
    path: Option<&str>,
) -> Result<LookupAnswer, LookupError> {
    graph.read(|db| {
        one_file_each(db, graph, layer, [name], path)?;
        card::lookup_symbol(db, layer, name, path)
            .map_err(|error| LookupError::read(graph.file(), error))
    })
}

/// The dirs and files of `layer` under `path` (the root when absent), `depth` levels deep (2 when
/// absent), as `projectMap(db, layer, options)` answers them.
pub fn project_map(
    graph: &Graph,
    layer: &str,
    path: Option<&str>,
    depth: Option<f64>,
) -> Result<MapResult, LookupError> {
    graph.read(|db| {
        map::project_map(db, layer, path, depth)
            .map_err(|error| LookupError::read(graph.file(), error))
    })
}

/// What a scope is asked: the objective, the anchors, the search's `k` (8 when absent) and the
/// areas to look in and leave out.
#[derive(Clone, Debug, Default)]
pub struct ScopeOptions {
    pub objective: String,
    pub anchors: Vec<String>,
    /// The file of the symbols among the anchors.
    pub path: Option<String>,
    pub k: Option<f64>,
    pub area: Option<String>,
    pub skip: Option<Vec<String>>,
}

/// The files in scope for a task in `layer`, as `scope(db, layer, { objective, anchors, k, filter })`
/// answers it with the filter built from `area` and `skip`; an area the graph lacks
/// is refused as `find` refuses it.
pub fn scope(
    graph: &Graph,
    layer: &str,
    options: &ScopeOptions,
) -> Result<ScopeResult, LookupError> {
    let k = whole_k(options.k, 8.0)?;
    graph.read(|db| {
        let areas = AreaOptions {
            area: options.area.clone(),
            skip: options.skip.clone(),
        };
        let filter = area_filter(db, graph.file(), layer, Some(&areas))?;
        let path = options.path.as_deref();
        let anchors = options.anchors.iter().map(String::as_str);
        one_file_each(db, graph, layer, anchors, path)?;
        let input = scope::ScopeInput {
            objective: &options.objective,
            anchors: &options.anchors,
            path,
            k,
            filter: filter.as_ref(),
        };
        scope::scope(db, layer, input).map_err(|error| LookupError::read(graph.file(), error))
    })
}

/// The callers of the symbol `name` in `layer` at every depth, a page of them and the tests that
/// cover it, as `impact(db, layer, name, options)` answers; a name that resolves to no single symbol
/// answers its miss.
pub fn impact(
    graph: &Graph,
    layer: &str,
    name: &str,
    options: &ImpactOptions,
) -> Result<ImpactAnswer, LookupError> {
    graph.read(|db| {
        one_file_each(db, graph, layer, [name], options.path.as_deref())?;
        impact::impact(db, layer, name, options)
            .map_err(|error| error.into_lookup_error(graph.file()))
    })
}

/// The tests to run for a change to the symbols `names` in `layer`, each in the file `path` when
/// given, as `testsFor(db, layer, names, path, limit)` answers them, the names that resolve to no single symbol as misses.
pub fn tests_for(
    graph: &Graph,
    layer: &str,
    names: &[String],
    path: Option<&str>,
    limit: Option<f64>,
) -> Result<TestsForAnswer, LookupError> {
    graph.read(|db| {
        one_file_each(db, graph, layer, names.iter().map(String::as_str), path)?;
        impact::tests_for(db, layer, names, path, limit)
            .map_err(|error| LookupError::read(graph.file(), error))
    })
}

/// The call paths in `layer` from the symbol `from` to the symbol `to`, at most `max_depth` calls
/// long (8 when absent), both in the file `path` when given, as
/// `callPaths(db, layer, from, to, maxDepth, path)` answers them.
pub fn call_paths(
    graph: &Graph,
    layer: &str,
    from: &str,
    to: &str,
    max_depth: Option<f64>,
    path: Option<&str>,
) -> Result<PathAnswer, LookupError> {
    graph.read(|db| {
        one_file_each(db, graph, layer, [from, to], path)?;
        impact::call_paths(db, layer, from, to, max_depth, path)
            .map_err(|error| LookupError::read(graph.file(), error))
    })
}

/// What the layer `candidate` added, removed and changed against the layer `base`, as
/// `diff::diff` answers it, listing only the symbols of `paths` when given; `blobs` hands the text
/// of the blobs it asks for.
pub fn graph_diff(
    graph: &Graph,
    base: &str,
    candidate: &str,
    paths: Option<&std::collections::BTreeSet<String>>,
    blobs: &mut diff::BlobReader,
) -> Result<GraphDiff, LookupError> {
    graph.read(|db| {
        diff::diff(db, base, candidate, paths, blobs).map_err(|error| match error {
            diff::DiffError::Read(error) => LookupError::read(graph.file(), error),
            diff::DiffError::Blobs(message) | diff::DiffError::MissingLayer(message) => {
                LookupError::failure(message)
            }
        })
    })
}

/// The answer's JSON text as the TypeScript twin's `JSON.stringify` writes it, key order included.
pub fn json_text<T: Serialize>(answer: &T) -> Result<String, LookupError> {
    serde_json::to_value(answer)
        .map(|value| js_json::stringify(&value))
        .map_err(|error| {
            LookupError::failure(format!("could not write the answer as JSON: {error}"))
        })
}
