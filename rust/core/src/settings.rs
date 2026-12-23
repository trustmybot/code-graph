//! The extraction of a settings file through the Rust build (docs/RUST_MIGRATION.md, "Step 2: the
//! build, by name"), for the parity tests to set beside `extractFile`.
use code_graph_extract::on_deep_stack;
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;

/// The `Extraction` of the file at `path` with text `text`, read as the settings format named
/// `language` (dotenv, ini, json, toml or yaml), as JSON text in the key order of the TypeScript
/// one. An unknown format throws naming the formats.
#[napi(js_name = "extractSettings")]
pub fn extract_settings(language: String, path: String, text: String) -> Result<String> {
    on_deep_stack(|| code_graph_extract::settings::extract_settings(&language, &path, &text))
        .flatten()
        .map(|extraction| extraction.to_json())
        .map_err(|message| Error::new(Status::InvalidArg, message))
}
