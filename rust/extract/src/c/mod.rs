//! C, read through tree-sitter-c: its functions, its
//! structures, unions and enumerations, its global variables, and the calls each function makes. The
//! rules are in family.rs, which C++ shares; each names the section of the C standard it reads.
mod declarators;
pub mod family;
mod field_uses;
mod head_macros;
pub mod macro_functions;
mod names;
pub mod parse;
mod proofs;
mod tokens;
pub mod type_uses;

use tree_sitter::Language;

use crate::collector::Collector;
use crate::contract::Extraction;
use crate::kit::slash_file_row;
use crate::tree16;

/// The extraction of the C file at `rel_path` with text `text`, as `extractFile` gives it for `c`.
pub fn extract_c(rel_path: &str, text: &str) -> Result<Extraction, String> {
    extract_dialect(&tree_sitter_c::LANGUAGE.into(), false, rel_path, text)
}

/// A C or C++ file's extraction: `parseFamily`, then `extractFamily` over the text it parsed.
pub(crate) fn extract_dialect(
    language: &Language,
    cpp: bool,
    rel_path: &str,
    text: &str,
) -> Result<Extraction, String> {
    let mut parser = tree16::parser(language, rel_path)?;
    let parsed = parse::parse_family(&mut parser, rel_path, text, cpp)?;
    let mut out = Collector::with_file(slash_file_row(rel_path, text));
    family::extract_family(
        cpp,
        parsed.tree.root_node(),
        &parsed.src,
        &parsed.reading,
        &mut out,
    );
    Ok(out.finish())
}
