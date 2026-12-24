//! The extraction side of code-graph's build (docs/RUST_MIGRATION.md, "Step 2: the build, by
//! name"): a file's path and text in, the `Extraction` its language's rules find out. One module
//! per language, over the shared contract types.
pub mod bash;
pub mod c;
mod collector;
pub mod contract;
pub mod cpp;
pub mod css;
mod depth;
pub mod go;
pub mod html;
pub mod java;
mod js;
mod js_text;
mod kit;
mod md5_hex;
mod module_doc;
pub mod perl;
pub mod python;
pub mod rust;
pub mod settings;
pub mod sql;
mod tree;
mod tree16;
pub mod typescript;

pub use contract::{ExtractedEdge, ExtractedSymbol, Extraction};
pub use depth::{MAX_DEPTH, STACK_BYTES, TOO_DEEP, on_deep_stack, within_max_depth};

/// The languages ported so far but the settings formats, as their TypeScript modules name them.
pub const CODE_LANGUAGES: [&str; 18] = [
    "bash",
    "c",
    "cpp",
    "css",
    "go",
    "html",
    "java",
    "javascript",
    "less",
    "perl",
    "python",
    "rust",
    "scss",
    "sql",
    "svelte",
    "tsx",
    "typescript",
    "vue",
];

/// The stylesheet languages: a file in one holds rules and no code.
pub const STYLESHEETS: [&str; 3] = ["css", "scss", "less"];

/// The markup languages whose files are read for the selectors of their `<style>` blocks.
pub const STYLED_MARKUP: [&str; 3] = ["html", "vue", "svelte"];

/// Whether a language's files are read for no code, so no call in them waits on a tool: a settings
/// format's keys, a stylesheet's selectors, and a markup file's `<style>` blocks and tags.
pub fn holds_no_code(language: &str) -> bool {
    STYLESHEETS.contains(&language)
        || STYLED_MARKUP.contains(&language)
        || settings::FORMATS.contains(&language)
}

/// The extraction of the file at `rel_path` with text `src`, read as the language named `language`:
/// the symbols and references that language's module finds. A language with no module is an error
/// that names those that have one, and a file nested deeper than `MAX_DEPTH` is `TOO_DEEP`. Its walks
/// need the stack `on_deep_stack` gives.
pub fn extract_file(language: &str, rel_path: &str, src: &str) -> Result<Extraction, String> {
    match language {
        "bash" => bash::extract_bash(rel_path, src),
        "c" => c::extract_c(rel_path, src),
        "cpp" => cpp::extract_cpp(rel_path, src),
        "css" => css::extract_css(rel_path, src),
        "go" => go::extract_go(rel_path, src),
        "html" => {
            // The page's tags, then the selectors of its `<style>` blocks after the file's row. Blocks
            // that cannot be read are left out: the tags are read without a grammar, so they stay.
            let mut page = html::extract_html(rel_path, src);
            if let Ok(styled) = css::extract_style_blocks(rel_path, src) {
                page.symbols.extend(styled.symbols.into_iter().skip(1));
            }
            Ok(page)
        }
        "java" => java::extract_java(rel_path, src),
        "less" => css::extract_less(rel_path, src),
        "perl" => Ok(perl::extract_perl(rel_path, src)),
        "python" => python::extract_python(rel_path, src),
        "rust" => rust::extract_rust(rel_path, src),
        "scss" => css::extract_scss(rel_path, src),
        "sql" => Ok(sql::extract_sql(rel_path, src)),
        _ if STYLED_MARKUP.contains(&language) => css::extract_style_blocks(rel_path, src),
        _ if typescript::LANGUAGES.contains(&language) => {
            typescript::extract_typescript(language, rel_path, src)
        }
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

/// The lists of built-in names a language's rules read, as JSON text in the shape its TypeScript
/// builtins.ts exports them, for the test that both halves hold the same lists: Go's `BUILTINS`,
/// Java's `JAVA_LANG_TYPES` and `INHERITED`, Rust's `RUST_KEYWORDS`, TypeScript's `GLOBALS` (each
/// global with its members). A language with no lists is an error.
pub fn builtins_json(language: &str) -> Result<String, String> {
    let value = match language {
        "go" => serde_json::json!({ "BUILTINS": go::builtins::builtin_names() }),
        "java" => {
            let lists = &*java::builtins::BUILTINS;
            let inherited: serde_json::Map<String, serde_json::Value> = lists
                .inherited
                .iter()
                .map(|(kind, i)| {
                    let entry = serde_json::json!({ "methods": i.methods, "types": i.types, "fields": i.fields });
                    (kind.clone(), entry)
                })
                .collect();
            serde_json::json!({ "JAVA_LANG_TYPES": lists.java_lang_types, "INHERITED": inherited })
        }
        "python" => serde_json::json!({ "BUILTINS": python::builtins::entries() }),
        "rust" => serde_json::json!({ "RUST_KEYWORDS": rust::keywords::keyword_names() }),
        _ if typescript::LANGUAGES.contains(&language) => {
            serde_json::json!({ "GLOBALS": typescript::globals::entries() })
        }
        _ => {
            return Err(format!(
                "no built-in lists for {language} in rust/extract; go, java, python, rust, typescript, tsx and javascript have them"
            ));
        }
    };
    Ok(value.to_string())
}
