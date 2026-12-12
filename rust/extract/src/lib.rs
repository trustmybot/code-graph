//! The extraction side of code-graph's build (docs/RUST_MIGRATION.md, "Step 2: the build, by
//! name"): a file's path and text in, the `Extraction` its language's rules find out, the Rust twin
//! of `extractFile` in src/extract.ts. One module per language, over the shared contract types.
pub mod bash;
mod collector;
pub mod contract;
mod js;
mod js_text;
mod kit;
mod md5_hex;
mod module_doc;
pub mod perl;
pub mod settings;
pub mod sql;
mod tree;
mod tree16;

pub use contract::{ExtractedEdge, ExtractedSymbol, Extraction};

/// The code languages ported so far, as their TypeScript modules name them.
pub const CODE_LANGUAGES: [&str; 3] = ["bash", "perl", "sql"];

/// The extraction of the file at `rel_path` with text `src`, read as the language named `language`:
/// what `extractFile` in src/extract.ts gives for that language's module. A language not ported yet
/// is an error that names those that are.
pub fn extract_file(language: &str, rel_path: &str, src: &str) -> Result<Extraction, String> {
    match language {
        "bash" => bash::extract_bash(rel_path, src),
        "perl" => Ok(perl::extract_perl(rel_path, src)),
        "sql" => Ok(sql::extract_sql(rel_path, src)),
        _ if settings::FORMATS.contains(&language) => {
            settings::extract_settings(language, rel_path, src)
        }
        _ => Err(format!(
            "no language module for {language} in rust/extract; it reads {} and {}",
            CODE_LANGUAGES.join(", "),
            settings::FORMATS.join(", ")
        )),
    }
}
