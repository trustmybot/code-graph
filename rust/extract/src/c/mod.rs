//! C, read through tree-sitter-c: its functions, its
//! structures, unions and enumerations, its global variables, and the calls each function makes. The
//! rules are in family.rs, which C++ shares; each names the section of the C standard it reads.
mod compare;
mod declarators;
pub mod family;
mod field_uses;
mod head_macros;
pub mod macro_functions;
mod names;
pub mod parse;
mod proofs;
mod scopes;
mod tokens;
pub mod type_uses;

use tree_sitter::Language;

use self::compare::{Choice, Comparison};
use self::parse::{FileParser, Reading, Rules};
use self::scopes::Scopes;
use crate::collector::Collector;
use crate::contract::Extraction;
use crate::kit::slash_file_row;
use crate::tree16;

/// The extraction of the C file at `rel_path` with text `text`, as `extractFile` gives it for `c`.
pub fn extract_c(rel_path: &str, text: &str) -> Result<Extraction, String> {
    extract_dialect(&tree_sitter_c::LANGUAGE.into(), false, rel_path, text)
}

/// A C or C++ file's extraction. The file is parsed twice, with the macros the grammar's own reading shows blanked
/// and with the ones the text proves blanked too. The second parse is taken where it keeps everything the first
/// declares ([`compare`]). Where it does not, the macros around what it loses are left as the first parse has them,
/// and after `SMALLER_PARSES` such tries the whole file is.
pub(crate) fn extract_dialect(
    language: &Language,
    cpp: bool,
    rel_path: &str,
    text: &str,
) -> Result<Extraction, String> {
    let mut parser = tree16::parser(language, rel_path)?;
    let mut parser = FileParser {
        parser: &mut parser,
        rel_path,
        cpp,
    };
    let whole = parser.whole(text)?;
    let scopes = Scopes::of(&whole.src.units);
    let extracted = |reading: &Reading, only_declared: bool| {
        let mut out = Collector::with_file(slash_file_row(rel_path, text));
        let root = reading.tree.root_node();
        let conditionals = reading.conditionals();
        let src = &reading.src;
        let answer = family::extract_family(
            cpp,
            root,
            src,
            &conditionals,
            &scopes,
            only_declared,
            &mut out,
        );
        (out, answer)
    };
    let whole_answer = |reading: &Reading| Ok(extracted(reading, false).0.finish());
    let first = parser.read(&whole, Rules::First)?;
    // Text nested too deep to read with more blanked keeps the first answer.
    let Ok(mut reading) = parser.read(&whole, Rules::Corrected) else {
        return whole_answer(&first);
    };
    let corrected_cuts = reading.cuts.clone();
    let mut choice = Choice::of(&first.cuts, &corrected_cuts);
    if choice.is_same() {
        return whole_answer(&first);
    }
    let (_, declared) = extracted(&first, true);
    for _ in 0..=SMALLER_PARSES {
        let (_, found) = extracted(&reading, true);
        let comparison = Comparison {
            first: &declared.declared,
            found: &found,
            reading: &reading,
            scopes: &scopes,
            whole: &whole.src,
        };
        let worse = comparison.worse();
        if worse.is_empty() {
            return whole_answer(&reading);
        }
        if !choice.leave_around(&worse) {
            break;
        }
        let Ok(next) = parser.with_cuts(&whole.src.units, choice.cuts()) else {
            break;
        };
        reading = next;
    }
    whole_answer(&first)
}

/// How many times a file is parsed again with fewer of the macros the text proves blanked.
const SMALLER_PARSES: usize = 2;
