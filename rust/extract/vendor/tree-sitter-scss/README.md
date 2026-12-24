# tree-sitter-scss 1.0.0, vendored

The generated C sources of the SCSS grammar [tree-sitter-scss](https://github.com/tree-sitter-grammars/tree-sitter-scss), by Amaan Qureshi, under the MIT licence in [LICENSE](LICENSE).

- **Source.** The crate `tree-sitter-scss` 1.0.0 on [crates.io](https://crates.io/crates/tree-sitter-scss/1.0.0), SHA-256 `33909a9ca86390ebbf3461e9949c4bbe2767d2d024b486306d27616641d4ba24`, published from commit `eb69c8f55ecc17235f43358c65ec644578554f92`. The files under `src` are byte for byte the crate's; its two headers that neither C file includes, `alloc.h` and `array.h`, are left out.
- **Licence text.** The crate names MIT and ships no licence file. `LICENSE` is the one its repo added in commit `8f47fa8be72ac299cab4c6aa02668635f2dcd4be`.
- **Why vendored.** The crate's build script passes the flag `-Wno-unused-parameter` to every C compiler, and MSVC refuses it (command line error D8021). The repo is archived, so no fix will come. [build.rs](../../build.rs) of code-graph-extract compiles the sources instead.
