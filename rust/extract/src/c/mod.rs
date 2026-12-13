//! C, read through tree-sitter-c: the Rust twin of src/languages/c/index.ts. Its functions, its
//! structures, unions and enumerations, its global variables, and the calls each function makes. The
//! rules are in family.rs, which C++ shares; each names the section of the C standard it reads.
pub mod family;
pub mod macro_functions;
pub mod parse;

use tree_sitter::{Language, Node};

use crate::collector::Collector;
use crate::contract::Extraction;
use crate::kit::slash_file_row;
use crate::tree16::{self, Source16};
use parse::Blank;

/// The extraction of the C file at `rel_path` with text `text`, as `extractFile` gives it for `c`.
pub fn extract_c(rel_path: &str, text: &str) -> Result<Extraction, String> {
    extract_dialect(
        &tree_sitter_c::LANGUAGE.into(),
        false,
        |_, _| Vec::new(),
        rel_path,
        text,
    )
}

/// A C or C++ file's extraction: `parseFamily` with the dialect's own spans to blank, then
/// `extractFamily` over the text it parsed.
pub(crate) fn extract_dialect(
    language: &Language,
    cpp: bool,
    find: fn(Node<'_>, &Source16) -> Vec<Blank>,
    rel_path: &str,
    text: &str,
) -> Result<Extraction, String> {
    let mut parser = tree16::parser(language, rel_path)?;
    let parsed = parse::parse_family(&mut parser, text, cpp, find)
        .ok_or_else(|| format!("tree-sitter returned no tree for {rel_path}"))?;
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
