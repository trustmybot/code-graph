//! The Node-API addon of code-graph's Rust core. Each export is the Rust twin of a TypeScript
//! lookup and answers exactly as it does, reading graph.db and never writing to it
//! (docs/RUST_MIGRATION.md, "Step 1: the read side").
mod graph;
mod language_counts;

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
    language_counts::of_layer(&db, &layer)
        .map_err(|error| lookup_error(&db_file, error))?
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

fn lookup_error(db_file: &str, error: rusqlite::Error) -> Error {
    Error::new(
        Status::GenericFailure,
        format!("could not read the code graph {db_file}: {error}"),
    )
}
