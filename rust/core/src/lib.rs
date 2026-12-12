//! The Node-API addon of code-graph's Rust core. Each export is the Rust twin of a TypeScript
//! lookup and answers exactly as it does, reading graph.db and never writing to it
//! (docs/RUST_MIGRATION.md, "Step 1: the read side").
pub mod answer_cap;
pub mod area_edges;
pub mod area_list;
mod areas;
mod card;
pub mod concepts;
pub mod dead_code;
pub mod duplicates;
mod find;
mod graph;
mod impact;
mod js_json;
mod js_number;
mod js_object;
mod js_text;
mod language_counts;
mod map;
mod near;
mod not_read;
mod notes;
mod scope;
pub mod settings;
pub mod sql;
mod stats;
pub mod text;
pub mod unresolved;
mod words;

use napi::bindgen_prelude::{Either3, Error, Result, Status};
use napi_derive::napi;

/// How many files of a layer are in one language; `language` is null for the files with none.
#[napi(object, use_nullable = true)]
pub struct LanguageCount {
    pub language: Option<String>,
    pub files: u32,
}

/// The layer's files per language, as `languageCounts` in src/knowledge/language-counts.ts gives
/// them: most files first, ties by name, the files with no language together and last.
#[napi(js_name = "languageCounts")]
pub fn language_counts(db_file: String, layer: String) -> Result<Vec<LanguageCount>> {
    let db = graph::open_read_only(&db_file).map_err(|error| lookup_error(&db_file, error))?;
    let counts =
        language_counts::of_layer(&db, &layer).map_err(|error| lookup_error(&db_file, error))?;
    language_count_objects(&db_file, counts)
}

fn language_count_objects(
    db_file: &str,
    counts: Vec<(Option<String>, i64)>,
) -> Result<Vec<LanguageCount>> {
    counts
        .into_iter()
        .map(|(language, files)| {
            let files = u32::try_from(files).map_err(|_| {
                Error::new(
                    Status::GenericFailure,
                    format!("{db_file}: a count of {files} files does not fit in 32 bits"),
                )
            })?;
            Ok(LanguageCount { language, files })
        })
        .collect()
}

/// A layer's calls by state, as `CallCounts` in src/lookups.ts.
#[napi(object)]
pub struct CallCounts {
    pub resolved: i64,
    pub external: i64,
    pub unresolved: i64,
}

/// How many unresolved calls of a layer have one reason, or state none ("not-stated").
#[napi(object)]
pub struct UnresolvedCallCount {
    pub reason: String,
    pub calls: i64,
}

/// A language the graph does not read, with its file count.
#[napi(object)]
pub struct UnreadLanguage {
    pub name: String,
    pub files: f64,
}

/// A rule that leaves files out of the graph, with its file count.
#[napi(object)]
pub struct LeftOut {
    pub rule: String,
    pub files: f64,
}

/// What the layer does not read, as `NotRead` in src/build.ts; `statements` is absent when there are none.
#[napi(object)]
pub struct NotRead {
    pub languages: Vec<UnreadLanguage>,
    pub left_out: Vec<LeftOut>,
    pub statements: Option<f64>,
}

/// The layer's notes, split into the parts the user can act on and the rest.
#[napi(object)]
pub struct Notes {
    pub actionable: Vec<String>,
    pub informational: Vec<String>,
}

/// What a layer holds, as `statsOf` in src/read/stats.ts answers it.
#[napi(object)]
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

/// What the layer of the graph at `db_file` holds, as `statsOf` answers it. A layer the graph lacks
/// and a graph of another schema are refused in the TypeScript read's words.
#[napi]
pub fn stats(db_file: String, layer: String) -> Result<Stats> {
    let stats = stats::of_layer(&db_file, &layer).map_err(|error| match error {
        stats::StatsError::Refused(refusal) => Error::new(Status::GenericFailure, refusal),
        stats::StatsError::Read(error) => lookup_error(&db_file, error),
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
        calls: CallCounts {
            resolved: stats.calls.resolved,
            external: stats.calls.external,
            unresolved: stats.calls.unresolved,
        },
        unresolved_calls: stats
            .unresolved_calls
            .into_iter()
            .map(|(reason, calls)| UnresolvedCallCount { reason, calls })
            .collect(),
        languages: language_count_objects(&db_file, stats.languages)?,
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

/// A hit on a function, a class or another symbol, as `Hit` in src/lookups.ts, with its own areas.
#[napi(object, use_nullable = true)]
pub struct SymbolHit {
    pub kind: String,
    pub name: String,
    pub qualified_name: String,
    pub symbol_kind: String,
    pub path: String,
    pub line: Option<i64>,
    pub signature: String,
    pub doc: String,
    pub areas: Vec<String>,
    pub lane: String,
}

/// A hit on a file, with the file's areas.
#[napi(object)]
pub struct FileHit {
    pub kind: String,
    pub path: String,
    pub summary: String,
    pub lane: String,
    pub areas: Vec<String>,
}

/// A hit on a directory, which is in no area.
#[napi(object)]
pub struct DirHit {
    pub kind: String,
    pub path: String,
    pub summary: String,
}

/// Opens the graph at `db_file` for a lookup, refusing a graph of another schema in the words of the
/// TypeScript read.
fn open_graph(db_file: &str) -> Result<rusqlite::Connection> {
    let db = graph::open_read_only(db_file).map_err(|error| lookup_error(db_file, error))?;
    if let Some(refusal) =
        graph::schema_refusal(&db, db_file).map_err(|error| lookup_error(db_file, error))?
    {
        return Err(Error::new(Status::GenericFailure, refusal));
    }
    Ok(db)
}

/// The areas a search looks in and leaves out, as the area fields of tmb's tools give them.
#[napi(object)]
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
) -> Result<Option<areas::AreaFilter>> {
    let Some(options) = areas else {
        return Ok(None);
    };
    let skip = options.skip.as_deref().unwrap_or_default();
    areas::AreaFilter::new(db, layer, options.area.as_deref(), skip).map_err(|error| match error {
        areas::AreaFilterError::UnknownArea(message) => Error::new(Status::InvalidArg, message),
        areas::AreaFilterError::Read(error) => lookup_error(db_file, error),
    })
}

/// A search's `k`, `absent` when not given; it must be a whole number.
fn whole_k(k: Option<f64>, absent: f64) -> Result<i64> {
    let k = k.unwrap_or(absent);
    if !k.is_finite() || k.fract() != 0.0 {
        return Err(Error::new(
            Status::InvalidArg,
            format!("k must be a whole number of hits, got {k}"),
        ));
    }
    // A whole number beyond i64 clamps to the same limit as i64's own bounds.
    Ok(k.clamp(i64::MIN as f64, i64::MAX as f64) as i64)
}

/// Where `query` lives in `layer` of the graph at `db_file`, as `find(db, layer, query, k, filter)`
/// answers it with the filter of `areas`; `k` (10 when absent) is clamped to 1 through 50 and must
/// be a whole number.
#[napi]
pub fn find(
    db_file: String,
    layer: String,
    query: String,
    k: Option<f64>,
    areas: Option<AreaOptions>,
) -> Result<Vec<Either3<SymbolHit, FileHit, DirHit>>> {
    let k = whole_k(k, 10.0)?;
    let db = open_graph(&db_file)?;
    let read = db
        .unchecked_transaction()
        .map_err(|error| lookup_error(&db_file, error))?;
    let filter = area_filter(&read, &db_file, &layer, areas.as_ref())?;
    let found = find::find(&read, &layer, &query, k, filter.as_ref())
        .map_err(|error| lookup_error(&db_file, error))?;
    Ok(found
        .into_iter()
        .map(|hit| match hit {
            find::Found::Symbol { hit, areas, lane } => Either3::A(SymbolHit {
                kind: "symbol".into(),
                name: hit.name,
                qualified_name: hit.qualified_name,
                symbol_kind: hit.kind,
                path: hit.path,
                line: hit.line,
                signature: hit.signature,
                doc: hit.doc,
                areas,
                lane: lane.into(),
            }),
            find::Found::File {
                path,
                summary,
                lane,
                areas,
            } => Either3::B(FileHit {
                kind: "file".into(),
                path,
                summary,
                lane,
                areas,
            }),
            find::Found::Dir { path, summary } => Either3::C(DirHit {
                kind: "dir".into(),
                path,
                summary,
            }),
        })
        .collect())
}

/// A name the graph holds, offered when a lookup finds nothing: `NearName` in src/lookups.ts.
#[napi(object)]
pub struct NearName {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
}

/// Up to five symbols of `layer` whose names are nearest `query`, as `nearestNames(db, layer, query,
/// filter)` answers it with the filter of `areas`.
#[napi(js_name = "nearestNames")]
pub fn nearest_names(
    db_file: String,
    layer: String,
    query: String,
    areas: Option<AreaOptions>,
) -> Result<Vec<NearName>> {
    let db = open_graph(&db_file)?;
    let read = db
        .unchecked_transaction()
        .map_err(|error| lookup_error(&db_file, error))?;
    let filter = area_filter(&read, &db_file, &layer, areas.as_ref())?;
    let names = near::nearest_names(&read, &layer, &query, filter.as_ref())
        .map_err(|error| lookup_error(&db_file, error))?;
    Ok(names
        .into_iter()
        .map(|near| NearName {
            qualified_name: near.qualified_name,
            kind: near.kind,
            path: near.path,
        })
        .collect())
}

/// Cards for every symbol of `layer` named `name` (or the file at that path), at most ten, as
/// `lookupSymbol(db, layer, name, path)` answers them; else the calls to that name, else the
/// nearest names.
#[napi(js_name = "lookupSymbol")]
pub fn lookup_symbol(
    db_file: String,
    layer: String,
    name: String,
    path: Option<String>,
) -> Result<card::LookupAnswer> {
    let db = open_graph(&db_file)?;
    let read = db
        .unchecked_transaction()
        .map_err(|error| lookup_error(&db_file, error))?;
    card::lookup_symbol(&read, &layer, &name, path.as_deref())
        .map_err(|error| lookup_error(&db_file, error))
}

/// What a map is asked: the dir it starts at and how many levels it shows.
#[napi(object)]
pub struct MapOptions {
    pub path: Option<String>,
    pub depth: Option<f64>,
}

/// The dirs and files of `layer` under `options.path` (the root when absent), `options.depth` levels
/// deep (2 when absent), as `projectMap(db, layer, options)` answers them.
#[napi(js_name = "projectMap")]
pub fn project_map(db_file: String, layer: String, options: MapOptions) -> Result<map::MapResult> {
    let db = open_graph(&db_file)?;
    let read = db
        .unchecked_transaction()
        .map_err(|error| lookup_error(&db_file, error))?;
    map::project_map(&read, &layer, options.path.as_deref(), options.depth)
        .map_err(|error| lookup_error(&db_file, error))
}

/// What a scope is asked: the objective, the anchors, the search's `k` (8 when absent) and the
/// areas to look in and leave out.
#[napi(object)]
pub struct ScopeOptions {
    pub objective: String,
    pub anchors: Vec<String>,
    pub k: Option<f64>,
    pub area: Option<String>,
    pub skip: Option<Vec<String>>,
}

/// The files in scope for a task in `layer`, as `scope(db, layer, { objective, anchors, k, filter })`
/// answers it with the filter src/mcp/tools.ts builds from `area` and `skip`; an area the graph lacks
/// is refused as findNative refuses it.
#[napi]
pub fn scope(db_file: String, layer: String, options: ScopeOptions) -> Result<scope::ScopeResult> {
    let k = whole_k(options.k, 8.0)?;
    let db = open_graph(&db_file)?;
    let read = db
        .unchecked_transaction()
        .map_err(|error| lookup_error(&db_file, error))?;
    let areas = AreaOptions {
        area: options.area,
        skip: options.skip,
    };
    let filter = area_filter(&read, &db_file, &layer, Some(&areas))?;
    let input = scope::ScopeInput {
        objective: &options.objective,
        anchors: &options.anchors,
        k,
        filter: filter.as_ref(),
    };
    scope::scope(&read, &layer, input).map_err(|error| lookup_error(&db_file, error))
}

/// The callers of the symbol `name` in `layer` at every depth, a page of them and the tests that
/// cover it, as `impact(db, layer, name, options)` answers; a name that resolves to no single symbol
/// answers its miss.
#[napi(js_name = "impact")]
pub fn impact_of(
    db_file: String,
    layer: String,
    name: String,
    options: Option<impact::ImpactOptions>,
) -> Result<impact::ImpactAnswer> {
    let options = options.unwrap_or(impact::ImpactOptions {
        path: None,
        max_depth: None,
        may: None,
        limit: None,
        offset: None,
    });
    let db = open_graph(&db_file)?;
    let read = db
        .unchecked_transaction()
        .map_err(|error| lookup_error(&db_file, error))?;
    impact::impact(&read, &layer, &name, &options).map_err(|error| lookup_error(&db_file, error))
}

/// The tests to run for a change to the symbols `names` in `layer`, as `testsFor(db, layer, names)`
/// answers them, the names that resolve to no single symbol as misses.
#[napi(js_name = "testsFor")]
pub fn tests_for(
    db_file: String,
    layer: String,
    names: Vec<String>,
) -> Result<impact::TestsForAnswer> {
    let db = open_graph(&db_file)?;
    let read = db
        .unchecked_transaction()
        .map_err(|error| lookup_error(&db_file, error))?;
    impact::tests_for(&read, &layer, &names).map_err(|error| lookup_error(&db_file, error))
}

/// The call paths in `layer` from the symbol `from` to the symbol `to`, at most `max_depth` calls
/// long (8 when absent), as `callPaths(db, layer, from, to, maxDepth)` answers them.
#[napi(js_name = "callPaths")]
pub fn call_paths(
    db_file: String,
    layer: String,
    from: String,
    to: String,
    max_depth: Option<f64>,
) -> Result<impact::PathAnswer> {
    let db = open_graph(&db_file)?;
    let read = db
        .unchecked_transaction()
        .map_err(|error| lookup_error(&db_file, error))?;
    impact::call_paths(&read, &layer, &from, &to, max_depth)
        .map_err(|error| lookup_error(&db_file, error))
}

fn lookup_error(db_file: &str, error: rusqlite::Error) -> Error {
    Error::new(
        Status::GenericFailure,
        format!("could not read the code graph {db_file}: {error}"),
    )
}
