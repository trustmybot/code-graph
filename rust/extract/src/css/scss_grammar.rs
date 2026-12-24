//! The SCSS grammar build.rs compiles from vendor/tree-sitter-scss.
use tree_sitter::Language;

unsafe extern "C" {
    fn tree_sitter_scss() -> Language;
}

pub(super) fn language() -> Language {
    // SAFETY: the generated parser's entry point takes nothing and returns a pointer to its static
    // tables, which `Language` wraps transparently.
    unsafe { tree_sitter_scss() }
}
