//! The extraction side of code-graph's build (docs/RUST_MIGRATION.md, "Step 2: the build, by
//! name"): a file's path and text in, the `Extraction` its language's rules find out, the Rust twin
//! of `extractFile` in src/extract.ts. One module per language, over the shared contract types.
pub mod contract;
mod js_text;
mod md5_hex;
mod module_doc;
pub mod settings;
pub mod sql;
mod tree;

pub use contract::{ExtractedEdge, ExtractedSymbol, Extraction};
