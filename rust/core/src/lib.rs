//! The Node-API addon of code-graph's Rust core. Each export is the Rust twin of a TypeScript
//! lookup and answers exactly as it does, reading graph.db and never writing to it
//! (docs/RUST_MIGRATION.md, "Step 1: the read side").
mod graph;
mod language_counts;
mod not_read;
mod notes;
mod stats;

use napi::bindgen_prelude::{Error, Result, Status};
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

fn lookup_error(db_file: &str, error: rusqlite::Error) -> Error {
    Error::new(
        Status::GenericFailure,
        format!("could not read the code graph {db_file}: {error}"),
    )
}
