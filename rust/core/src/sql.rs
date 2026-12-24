//! The extraction of an .sql file through the Rust build (docs/RUST_MIGRATION.md, "Step 2: the
//! build, by name"), for the parity tests to set beside `extractFile`.
use code_graph_extract::on_deep_stack;
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;

/// The `Extraction` of the .sql file at `path` with text `text`, as JSON text in the key order of
/// the TypeScript one.
#[napi(js_name = "extractSql")]
pub fn extract_sql(path: String, text: String) -> Result<String> {
    on_deep_stack(|| code_graph_extract::sql::extract_sql(&path, &text).to_json())
        .map_err(|message| Error::new(Status::GenericFailure, message))
}
