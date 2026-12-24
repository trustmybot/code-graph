//! Compiles the vendored SCSS grammar (vendor/tree-sitter-scss/README.md says why it is vendored).
use std::path::Path;

fn main() {
    let src = Path::new("vendor/tree-sitter-scss/src");
    println!("cargo:rerun-if-changed={}", src.display());

    cc::Build::new()
        .std("c11")
        .include(src)
        // Left out where the compiler refuses it: MSVC stops on a GCC-style `-Wno-` flag.
        .flag_if_supported("-Wno-unused-parameter")
        .file(src.join("parser.c"))
        .file(src.join("scanner.c"))
        .compile("tree-sitter-scss");
}
