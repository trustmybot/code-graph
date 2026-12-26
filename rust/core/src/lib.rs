//! The Node-API addon of code-graph's Rust core: a thin layer over the lookups of code-graph-read.
//! Each export is the Rust twin of a TypeScript lookup and answers exactly as it does, reading
//! graph.db and never writing to it (docs/RUST_MIGRATION.md, "Step 1: the read side"). The graphs
//! stay open across calls, one per path, and are opened again once the indexer replaces the file.
pub mod build;
pub mod database;
pub mod extract;
pub mod file_choice;
pub mod handle;
pub mod knowledge;
pub mod layer_reads;
pub mod mcp_session;
pub mod resolve;
pub mod rest;
pub mod settings;
pub mod sql;
pub mod tools;

use code_graph_read::{
    self as read, ErrorKind, Graph, GraphCache, LookupError, answer_cap, area_edges, area_list,
    concept_list, concepts, dead_code, duplicates, text, unresolved,
};
use napi::bindgen_prelude::{Error, Result, Status, ToNapiValue, TypeName, ValueType};
use napi::{Env, JsValue, sys};
use napi_derive::napi;
use serde::Serialize;
use std::sync::{LazyLock, Mutex};

/// The graphs open for lookups, by path, shared by every export.
static GRAPHS: LazyLock<Mutex<GraphCache>> = LazyLock::new(|| Mutex::new(GraphCache::default()));

/// Closes the graph the lookups keep open at `db_file` when the file or the WAL beside it is no longer
/// the one it was opened on (`GraphCache::forget_stale` says why). Every connection the addon opens
/// on a graph outside the cache calls it first, so none shares a kept connection's stale view.
pub(crate) fn forget_stale_graph(db_file: &str) {
    GRAPHS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .forget_stale(db_file);
}

/// A lookup's answer, handed to JavaScript as the object its serde form describes: keys in the
/// order the TypeScript lookup builds them, a key it leaves out absent and a key it sets to null
/// null.
pub struct Js<T>(T);

impl<T> TypeName for Js<T> {
    fn type_name() -> &'static str {
        "Object"
    }

    fn value_type() -> ValueType {
        ValueType::Object
    }
}

impl<T: Serialize> ToNapiValue for Js<T> {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> Result<sys::napi_value> {
        Ok(Env::from(env).to_js_value(&val.0)?.raw())
    }
}

/// The JavaScript error for a lookup's refusal: an `InvalidArg` for a bad argument, else a `GenericFailure`.
pub(crate) fn js_error(error: LookupError) -> Error {
    let status = match error.kind {
        ErrorKind::InvalidArg => Status::InvalidArg,
        ErrorKind::Failure => Status::GenericFailure,
    };
    Error::new(status, error.message)
}

/// Runs `lookup` on the graph `db`, a handle's own or the one kept open at its path, and hands its
/// answer over.
fn with_graph<T: Serialize>(
    db: &handle::GraphRef,
    lookup: impl FnOnce(&Graph) -> std::result::Result<T, LookupError>,
) -> Result<Js<T>> {
    db.read(lookup)
}

/// Runs `lookup` on the graph at `db_file`, open already or opened now, and hands its answer over.
pub(crate) fn with_graph_at<T: Serialize>(
    db_file: &str,
    lookup: impl FnOnce(&Graph) -> std::result::Result<T, LookupError>,
) -> Result<Js<T>> {
    // A lookup that panicked left no state half-written: the cache only holds open graphs.
    let mut graphs = GRAPHS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let graph = graphs.graph(db_file).map_err(js_error)?;
    lookup(graph).map(Js).map_err(js_error)
}

/// The layer's files per language: most files first, ties by name, the files with no language
/// together and last.
#[napi(js_name = "languageCounts")]
pub fn language_counts(
    db: crate::handle::GraphRef,
    layer: String,
) -> Result<Js<Vec<read::LanguageCount>>> {
    with_graph(&db, |graph| read::language_counts(graph, &layer))
}

/// What the layer of the graph `db` holds, as `statsOf` answers it. A layer the graph lacks
/// and a graph of another schema are refused in the TypeScript read's words.
#[napi]
pub fn stats(db: crate::handle::GraphRef, layer: String) -> Result<Js<read::Stats>> {
    with_graph(&db, |graph| read::stats(graph, &layer))
}

/// The areas a search looks in and leaves out, as the area fields of tmb's tools give them.
#[napi(object)]
pub struct AreaOptions {
    pub area: Option<String>,
    pub skip: Option<Vec<String>>,
}

impl From<AreaOptions> for read::AreaOptions {
    fn from(options: AreaOptions) -> Self {
        Self {
            area: options.area,
            skip: options.skip,
        }
    }
}

/// Where `query` lives in `layer` of the graph `db`, as `find(db, layer, query, k, filter)`
/// answers it with the filter of `areas`; `k` (10 when absent) is clamped to 1 through 50 and must
/// be a whole number.
#[napi]
pub fn find(
    db: crate::handle::GraphRef,
    layer: String,
    query: String,
    k: Option<f64>,
    areas: Option<AreaOptions>,
) -> Result<Js<Vec<read::Hit>>> {
    let areas = areas.map(read::AreaOptions::from);
    with_graph(&db, |graph| {
        read::find(graph, &layer, &query, k, areas.as_ref())
    })
}

/// Up to five symbols of `layer` whose names are nearest `query`, as `nearestNames(db, layer, query,
/// filter)` answers it with the filter of `areas`.
#[napi(js_name = "nearestNames")]
pub fn nearest_names(
    db: crate::handle::GraphRef,
    layer: String,
    query: String,
    areas: Option<AreaOptions>,
) -> Result<Js<Vec<read::NearName>>> {
    let areas = areas.map(read::AreaOptions::from);
    with_graph(&db, |graph| {
        read::nearest_names(graph, &layer, &query, areas.as_ref())
    })
}

/// Cards for every symbol of `layer` named `name` (or the file at that path), at most ten, as
/// `lookupSymbol(db, layer, name, path)` answers them; else the calls to that name, else the
/// nearest names.
#[napi(js_name = "lookupSymbol")]
pub fn lookup_symbol(
    db: crate::handle::GraphRef,
    layer: String,
    name: String,
    path: Option<String>,
) -> Result<Js<read::LookupAnswer>> {
    with_graph(&db, |graph| {
        read::lookup_symbol(graph, &layer, &name, path.as_deref())
    })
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
pub fn project_map(
    db: crate::handle::GraphRef,
    layer: String,
    options: MapOptions,
) -> Result<Js<read::MapResult>> {
    with_graph(&db, |graph| {
        read::project_map(graph, &layer, options.path.as_deref(), options.depth)
    })
}

/// What a scope is asked: the objective, the anchors, the search's `k` (8 when absent) and the
/// areas to look in and leave out.
#[napi(object)]
pub struct ScopeOptions {
    pub objective: String,
    pub anchors: Vec<String>,
    /// The file of the symbols among the anchors.
    pub path: Option<String>,
    pub k: Option<f64>,
    pub area: Option<String>,
    pub skip: Option<Vec<String>>,
}

/// The files in scope for a task in `layer`, as `scope(db, layer, { objective, anchors, k, filter
/// })` answers it with the filter built from `area` and `skip`; an area the graph lacks is refused
/// as findNative refuses it.
#[napi]
pub fn scope(
    db: crate::handle::GraphRef,
    layer: String,
    options: ScopeOptions,
) -> Result<Js<read::ScopeResult>> {
    let options = read::ScopeOptions {
        objective: options.objective,
        anchors: options.anchors,
        path: options.path,
        k: options.k,
        area: options.area,
        skip: options.skip,
    };
    with_graph(&db, |graph| read::scope(graph, &layer, &options))
}

/// What an impact is asked besides the name: `impact`'s options.
#[napi(object)]
pub struct ImpactOptions {
    pub path: Option<String>,
    pub max_depth: Option<f64>,
    pub include_possible: Option<bool>,
    pub unreachable: Option<bool>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
}

impl From<ImpactOptions> for read::ImpactOptions {
    fn from(options: ImpactOptions) -> Self {
        Self {
            path: options.path,
            max_depth: options.max_depth,
            include_possible: options.include_possible,
            unreachable: options.unreachable,
            limit: options.limit,
            offset: options.offset,
        }
    }
}

/// The callers of the symbol `name` in `layer` at every depth, a page of them and the tests that
/// cover it, as `impact(db, layer, name, options)` answers; a name that resolves to no single symbol
/// answers its miss.
#[napi(js_name = "impact")]
pub fn impact_of(
    db: crate::handle::GraphRef,
    layer: String,
    name: String,
    options: Option<ImpactOptions>,
) -> Result<Js<read::ImpactAnswer>> {
    let options = options.map(read::ImpactOptions::from).unwrap_or_default();
    with_graph(&db, |graph| read::impact(graph, &layer, &name, &options))
}

/// The tests to run for a change to the symbols `names` in `layer`, each in the file `path` when
/// given, as `testsFor(db, layer, names, path, limit)` answers them, the names that resolve to no single symbol as misses.
#[napi(js_name = "testsFor")]
pub fn tests_for(
    db: crate::handle::GraphRef,
    layer: String,
    names: Vec<String>,
    path: Option<String>,
    limit: Option<f64>,
) -> Result<Js<read::TestsForAnswer>> {
    with_graph(&db, |graph| {
        read::tests_for(graph, &layer, &names, path.as_deref(), limit)
    })
}

/// The call paths in `layer` from the symbol `from` to the symbol `to`, at most `max_depth` calls
/// long (8 when absent), both in the file `path` when given, as
/// `callPaths(db, layer, from, to, maxDepth, path)` answers them.
#[napi(js_name = "callPaths")]
pub fn call_paths(
    db: crate::handle::GraphRef,
    layer: String,
    from: String,
    to: String,
    max_depth: Option<f64>,
    path: Option<String>,
) -> Result<Js<read::PathAnswer>> {
    with_graph(&db, |graph| {
        read::call_paths(graph, &layer, &from, &to, max_depth, path.as_deref())
    })
}

/// Every area of the graph `db`, as `listAreas(db)` answers.
#[napi(js_name = "listAreas")]
pub fn list_areas(db: crate::handle::GraphRef) -> Result<Js<Vec<read::AreaAnswer>>> {
    with_graph(&db, area_list::list_areas_of)
}

/// The files of `layer` in no area and how many there are, at most `limit` listed (50 when
/// absent), as `unplacedFiles(db, layer, limit)` answers.
#[napi(js_name = "unplacedFiles")]
pub fn unplaced_files(
    db: crate::handle::GraphRef,
    layer: String,
    limit: Option<f64>,
) -> Result<Js<read::UnplacedFiles>> {
    with_graph(&db, |graph| area_list::unplaced_files(graph, &layer, limit))
}

/// Every concept of the graph `db`, or those whose name or body holds each word of `query`,
/// as `listConcepts(db, query)` answers.
#[napi(js_name = "listConcepts")]
pub fn list_concepts(
    db: crate::handle::GraphRef,
    query: Option<String>,
) -> Result<Js<Vec<read::ConceptAnswer>>> {
    with_graph(&db, |graph| {
        concepts::list_concepts(graph, query.as_deref())
    })
}

/// What the page of concepts is asked: `ConceptPageOptions`.
#[napi(object)]
pub struct ConceptPageOptions {
    pub query: Option<String>,
    pub path: Option<String>,
    pub area: Option<String>,
    pub names_only: Option<bool>,
    pub gaps: Option<String>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
}

/// A page of the concepts of the graph `db`, by words and by place in `layer`, or what they leave
/// out there, as code_graph_concept_list answers it.
#[napi(js_name = "conceptPage")]
pub fn concept_page(
    db: crate::handle::GraphRef,
    layer: String,
    options: Option<ConceptPageOptions>,
) -> Result<Js<read::ConceptPage>> {
    let options = options.map_or_else(read::ConceptPageOptions::default, |options| {
        read::ConceptPageOptions {
            query: options.query,
            path: options.path,
            area: options.area,
            names_only: options.names_only.unwrap_or(false),
            gaps: options.gaps,
            limit: options.limit,
            offset: options.offset,
        }
    });
    with_graph(&db, |graph| {
        concept_list::concept_page(graph, &layer, &options)
    })
}

/// The concept of the graph `db` whose id or name is `id_or_name`, or null, as
/// `getConcept(db, idOrName)` answers.
#[napi(js_name = "getConcept")]
pub fn get_concept(
    db: crate::handle::GraphRef,
    id_or_name: String,
) -> Result<Js<Option<read::ConceptAnswer>>> {
    with_graph(&db, |graph| concepts::get_concept(graph, &id_or_name))
}

/// What the duplicates listing is asked: `DuplicatesOptions`.
#[napi(object)]
pub struct DuplicatesOptions {
    pub by: Option<String>,
    pub kind: Option<String>,
    pub min: Option<f64>,
    pub area: Option<String>,
    pub skip_areas: Option<Vec<String>>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
}

/// Groups of named symbols in `layer` of the graph `db` that look like copies, as
/// `duplicates(db, layer, options)` answers them; an unknown kind or area is refused in the words of
/// `UnknownKindError` and `UnknownAreaError`.
#[napi(js_name = "duplicates")]
pub fn duplicates_of(
    db: crate::handle::GraphRef,
    layer: String,
    options: Option<DuplicatesOptions>,
) -> Result<Js<read::DuplicatesResult>> {
    let options = options.map_or_else(read::DuplicatesOptions::default, |options| {
        read::DuplicatesOptions {
            by: options.by,
            kind: options.kind,
            min: options.min,
            area: options.area,
            skip_areas: options.skip_areas,
            limit: options.limit,
            offset: options.offset,
        }
    });
    with_graph(&db, |graph| {
        duplicates::duplicates_of(graph, &layer, &options)
    })
}

/// What the area-edges listing is asked: `AreaEdgesOptions`.
#[napi(object)]
pub struct AreaEdgesOptions {
    pub from: Option<String>,
    pub to: Option<String>,
    pub kind: Option<String>,
    pub imports: Option<String>,
    pub from_code_type: Option<String>,
    pub to_code_type: Option<String>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
}

/// The resolved calls and imports of `layer` of the graph `db` from one area into another,
/// as `areaEdges(db, layer, options)` answers them; an unknown area and a limit or offset out of
/// range are refused in the words of `UnknownAreaError` and the TypeScript `RangeError`.
/// With no area of its own, a graph answers any area with a note instead.
#[napi(js_name = "areaEdges")]
pub fn area_edges_of(
    db: crate::handle::GraphRef,
    layer: String,
    options: Option<AreaEdgesOptions>,
) -> Result<Js<read::AreaEdges>> {
    let options = options.map_or_else(read::AreaEdgesOptions::default, |options| {
        read::AreaEdgesOptions {
            from: options.from,
            to: options.to,
            kind: options.kind,
            imports: options.imports,
            from_code_type: options.from_code_type,
            to_code_type: options.to_code_type,
            limit: options.limit,
            offset: options.offset,
        }
    });
    with_graph(&db, |graph| {
        area_edges::area_edges_of(graph, &layer, &options)
    })
}

/// What the unresolved-calls listing is asked: `UnresolvedOptions`.
#[napi(object)]
pub struct UnresolvedOptions {
    pub by: Option<String>,
    pub reason: Option<String>,
    pub name: Option<String>,
    pub area: Option<String>,
    pub skip_areas: Option<Vec<String>>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
    pub sites: Option<f64>,
}

/// The unresolved calls of `layer` of the graph `db`, as `unresolvedCalls(db, layer, options)`
/// answers them; an unknown reason and an unknown area are refused in the TypeScript's words.
#[napi(js_name = "unresolvedCalls")]
pub fn unresolved_calls_of(
    db: crate::handle::GraphRef,
    layer: String,
    options: Option<UnresolvedOptions>,
) -> Result<Js<read::UnresolvedCalls>> {
    let options = options.map_or_else(read::UnresolvedOptions::default, |options| {
        read::UnresolvedOptions {
            by: options.by,
            reason: options.reason,
            name: options.name,
            area: options.area,
            skip_areas: options.skip_areas,
            limit: options.limit,
            offset: options.offset,
            sites: options.sites,
        }
    });
    with_graph(&db, |graph| {
        unresolved::unresolved_calls_of(graph, &layer, &options)
    })
}

/// What the dead-code listing is asked: `DeadCodeOptions` with the areas its filter is built from.
#[napi(object)]
pub struct DeadCodeOptions {
    pub category: Option<String>,
    pub kind: Option<String>,
    pub area: Option<String>,
    pub skip: Option<Vec<String>>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
}

/// The dead code of `layer` of the graph `db`, as code_graph_dead answers it from `deadCode(db,
/// layer, { category, kind, filter, limit, offset })` with the filter of `area` and `skip`; an
/// unknown area and a layer built by an older extractor are refused in the TypeScript's words.
#[napi(js_name = "deadCode")]
pub fn dead_code_of(
    db: crate::handle::GraphRef,
    layer: String,
    options: Option<DeadCodeOptions>,
) -> Result<Js<read::DeadCodeAnswer>> {
    let options = options.map_or_else(read::DeadCodeOptions::default, |options| {
        read::DeadCodeOptions {
            category: options.category,
            kind: options.kind,
            area: options.area,
            skip: options.skip,
            limit: options.limit,
            offset: options.offset,
        }
    });
    with_graph(&db, |graph| {
        dead_code::dead_code_of(graph, &layer, &options)
    })
}

/// A tool's answer cut to `cap` characters from `offset`; `offset` is `input.offset`
/// when it is a number, `cap` TOOL_ANSWER_CAP when absent.
#[napi(js_name = "capAnswer")]
pub fn cap_answer(
    text: String,
    input_fields: Vec<String>,
    cap: Option<u32>,
    offset: Option<f64>,
) -> String {
    let cap = cap.map_or(answer_cap::TOOL_ANSWER_CAP, |cap| cap as usize);
    answer_cap::cap_answer(&text, &input_fields, cap, offset)
}

/// The export of a formatter: the answer's JSON text in, its lines out.
macro_rules! lines_export {
    ($js_name:literal, $export:ident, $formatter:ident) => {
        #[doc = concat!("`", $js_name, "`: the answer's text lines, from its JSON text.")]
        #[napi(js_name = $js_name)]
        pub fn $export(answer: String) -> Result<Vec<String>> {
            let answer = text::answer_of(&answer).map_err(js_error)?;
            Ok(text::$formatter(&answer))
        }
    };
}

lines_export!("mapLines", map_lines, map_lines);
lines_export!("findLines", find_lines, find_lines);
lines_export!("cardLines", card_lines, card_lines);
lines_export!("symbolLines", symbol_lines, symbol_lines);
lines_export!("scopeLines", scope_lines, scope_lines);
lines_export!("areaEdgesLines", area_edges_lines, area_edges_lines);
lines_export!("unresolvedLines", unresolved_lines, unresolved_lines);
lines_export!("duplicatesLines", duplicates_lines, duplicates_lines);
lines_export!("deadLines", dead_lines, dead_lines);
lines_export!("impactLines", impact_lines, impact_lines);
lines_export!("testsForLines", tests_for_lines, tests_for_lines);
lines_export!("pathLines", path_lines, path_lines);
lines_export!("statsLines", stats_lines, stats_lines);
lines_export!("notReadLines", not_read_lines, not_read_lines);

/// The line `code-graph index` prints for a build, from the build stats' JSON text.
#[napi(js_name = "indexedLine")]
pub fn indexed_line(reference: String, stats: String) -> Result<String> {
    let stats = text::answer_of(&stats).map_err(js_error)?;
    Ok(text::indexed_line(&reference, &stats))
}

/// The summary of what a layer does not read, from the counts' JSON text.
#[napi(js_name = "notReadSummary")]
pub fn not_read_summary(not_read: String) -> Result<String> {
    let not_read = text::answer_of(&not_read).map_err(js_error)?;
    Ok(text::not_read_summary(&not_read))
}
