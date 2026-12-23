//! The extraction of a file through the Rust build (docs/RUST_MIGRATION.md, "Step 2: the build, by
//! name"), for any language rust/extract ports, for the parity tests to set beside `extractFile`.
use code_graph_extract::on_deep_stack;
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;

/// The `Extraction` of the file at `path` with text `text`, read as the language named `language`,
/// as JSON text in the key order of the TypeScript one. A language rust/extract does not port, or a
/// file it cannot read, throws saying so.
#[napi(js_name = "extractFile")]
pub fn extract_file(language: String, path: String, text: String) -> Result<String> {
    on_deep_stack(|| code_graph_extract::extract_file(&language, &path, &text))
        .flatten()
        .map(|extraction| extraction.to_json())
        .map_err(|message| Error::new(Status::InvalidArg, message))
}

/// The built-in names rust/extract reads for `language`, as JSON text in the shape of the
/// language's builtins.ts exports, for the test that both halves hold the same lists.
#[napi(js_name = "extractBuiltins")]
pub fn extract_builtins(language: String) -> Result<String> {
    code_graph_extract::builtins_json(&language)
        .map_err(|message| Error::new(Status::InvalidArg, message))
}

/// The functions a C or C++ file's macro calls define, from clangd's document symbols, as JSON text
/// `{ made, untagged }`.
/// `symbols` is clangd's answer as JSON text, `nodes` the parser's nodes in the file as JSON text.
#[napi(js_name = "extractMacroFunctions")]
pub fn extract_macro_functions(path: String, symbols: String, nodes: String) -> Result<String> {
    code_graph_extract::c::macro_functions::macro_functions(&path, &symbols, &nodes)
        .map_err(|message| Error::new(Status::InvalidArg, message))
}
