//! C++, read through tree-sitter-cpp: the Rust twin of src/languages/cpp/index.ts. Its namespaces,
//! classes, structures, unions and enumerations, their member functions, the functions of its
//! namespaces, its lambdas, its variables of the global namespace, and the calls each function
//! makes. The rules are in ../c/family.rs, which C shares.
use tree_sitter::Node;

use crate::c::extract_dialect;
use crate::c::parse::Blank;
use crate::contract::Extraction;
use crate::tree16::{Source16, end, named, start};

/// The class specifiers the grammar reads as one with a name and no body.
const CLASS_KEYS: &[&str] = &["class_specifier", "struct_specifier", "union_specifier"];

/// The extraction of the C++ file at `rel_path` with text `text`, as `extractFile` gives it for `cpp`.
pub fn extract_cpp(rel_path: &str, text: &str) -> Result<Extraction, String> {
    extract_dialect(
        &tree_sitter_cpp::LANGUAGE.into(),
        true,
        class_head_macros,
        rel_path,
        text,
    )
}

/// `classHeadMacros`: a class head names one class ([class.pre] p1), so in `class M N {` the word
/// `M`, as an export macro writes it, is one too many. The grammar reads it as a function `N` of
/// type `class M`, whose declarator declares no function; each such word is blanked.
fn class_head_macros(root: Node<'_>, _src: &Source16) -> Vec<Blank> {
    let mut words = Vec::new();
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        if n.kind() == "function_definition" {
            let ty = n.child_by_field_name("type");
            let declarator = n.child_by_field_name("declarator");
            let name = ty
                .filter(|t| {
                    CLASS_KEYS.contains(&t.kind()) && t.child_by_field_name("body").is_none()
                })
                .and_then(|t| t.child_by_field_name("name"));
            if let Some(name) = name.filter(|n| n.kind() == "type_identifier")
                && declarator.is_some_and(|d| matches!(d.kind(), "identifier" | "field_identifier"))
            {
                words.push((start(name), end(name)));
            }
        }
        stack.extend(named(n).into_iter().rev());
    }
    words
}
