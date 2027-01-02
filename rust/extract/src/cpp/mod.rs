//! C++, read through tree-sitter-cpp: its namespaces,
//! classes, structures, unions and enumerations, their member functions, the functions of its
//! namespaces, its lambdas, its variables of the global namespace, and the calls each function
//! makes. The rules are in ../c/family.rs, which C shares.
pub(crate) mod constructions;

use crate::c::extract_dialect;
use crate::contract::Extraction;

/// The class specifiers the grammar reads as one with a name and no body.
pub(crate) const CLASS_KEYS: &[&str] = &["class_specifier", "struct_specifier", "union_specifier"];

/// The extraction of the C++ file at `rel_path` with text `text`, as `extractFile` gives it for `cpp`.
pub fn extract_cpp(rel_path: &str, text: &str) -> Result<Extraction, String> {
    extract_dialect(&tree_sitter_cpp::LANGUAGE.into(), true, rel_path, text)
}
