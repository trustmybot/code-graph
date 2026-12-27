// Where a Rust type use finds its type past the file's own items: a glob import, another crate of the
// workspace and an inline module of another file (names/scopes.html, names/preludes.html and
// items/use-declarations.html of the Rust Reference; docs/CODE_GRAPH.md, "A use of a type is a
// `uses_type` edge"). A use has an edge when one source alone can give the name. The edges expected
// are written by hand from the language's rules, and are the same by name and by type.
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { describeTypeUses } from "../lib/type-uses.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

const manifest = (name: string, more = "", edition = 'edition = "2021"\n') => `[package]\nname = "${name}"\nversion = "0.1.0"\n${edition}${more}`;

const FILES: Record<string, string> = {
  "Cargo.toml": `[workspace]
members = ["app", "store", "old"]
resolver = "2"

[workspace.dependencies]
shelf = { path = "store", package = "the-store" }
`,
  "Cargo.lock": `version = 3

[[package]]
name = "app"
version = "0.1.0"
dependencies = ["old", "the-store"]

[[package]]
name = "old"
version = "0.1.0"

[[package]]
name = "the-store"
version = "0.1.0"
`,
  "store/Cargo.toml": manifest("the-store"),
  "store/src/lib.rs": `pub mod rows;
mod hidden;
pub use rows::Row;
pub use hidden::*;
pub mod nested { pub struct Deep; pub mod more { pub enum Deeper { One } } }
struct Private;
pub fn private(p: Private) { let _ = p; }
`,
  "store/src/rows.rs": "pub struct Row { pub id: u32 }\npub trait Store {}\n",
  "store/src/hidden.rs": "pub struct Shown;\nstruct Result;\npub(crate) struct InCrate;\npub fn result(r: Result) { let _ = r; }\n",
  "old/Cargo.toml": manifest("old", "", ""),
  "old/src/lib.rs": "pub struct Era;\n",
  "app/Cargo.toml": manifest("app", '\n[lib]\nname = "shop"\n\n[dependencies]\nthe-store = { path = "../store" }\nshelf = { workspace = true }\nold = { path = "../old" }\n'),
  "app/src/lib.rs": `pub mod globs;
pub mod facade;
pub mod inline;
pub mod crates;
pub mod several;
mod one;
mod two;
pub struct Top;
`,
  "app/src/globs.rs": `use std::collections::HashMap;
use crate::Top;
pub struct Own { pub id: u32 }
struct Quiet;
pub fn seen(o: Own, q: Quiet, m: HashMap<u8, Top>) { let _ = (o, q, m); }
mod tests {
    use super::*;
    struct Near;
    fn private(o: Own, q: Quiet) { let _ = (o, q); }
    fn brought(t: Top, m: HashMap<u8, u8>) { let _ = (t, m); }
    fn nearer(n: Near) { let _ = n; }
    fn outside(o: Option<String>) { let _ = o; }
    mod deeper {
        use super::*;
        fn twice(o: Own, n: Near) { let _ = (o, n); }
    }
    mod blind {
        fn none(o: super::super::Own) { let _ = o; }
    }
}
`,
  "app/src/facade.rs": "pub use crate::one::*;\n",
  "app/src/one.rs": "pub struct Both;\npub struct First;\nstruct Vec;\npub fn vec(v: Vec) { let _ = v; }\n",
  "app/src/two.rs": "pub struct Both;\npub struct Second;\nstruct First;\npub fn first(f: First) { let _ = f; }\n",
  "app/src/several.rs": `use crate::one::*;
use crate::two::*;
pub fn first(f: First, s: Second) { let _ = (f, s); }
pub fn prelude(v: Vec<u8>) { let _ = v; }
pub mod through { use crate::facade::*; pub fn facade(f: First) { let _ = f; } }
pub fn by_path(f: crate::facade::First) { let _ = f; }
`,
  "app/src/inline.rs": `pub mod shapes { pub struct Square; pub mod round { pub struct Circle; } }
pub fn own(s: shapes::Square) { let _ = s; }
`,
  "app/src/crates.rs": `use crate::inline::shapes::{round::Circle, Square};
use the_store::nested::more::Deeper;
use the_store::{Row, Shown};
use shelf::rows::Store;
use old::Era;
pub fn inline(s: Square, c: Circle, w: crate::inline::shapes::Square) { let _ = (s, c, w); }
pub fn again(r: Row, s: Shown) { let _ = (r, s); }
pub fn nested(d: the_store::nested::Deep, e: Deeper) { let _ = (d, e); }
pub fn renamed(s: &dyn Store) { let _ = s; }
pub fn first_edition(e: Era) { let _ = e; }
`,
  "app/tests/whole.rs": "use shop::globs::Own;\nuse the_store::*;\nfn whole(o: Own, s: Shown) -> Result<u8, u8> { let _ = (o, s); Ok(1) }\n",
};

const RUST = {
  runs: spawnSync("rust-analyzer", ["--version"]).status === 0,
  required: (process.env["CODE_GRAPH_REQUIRE_RUST_ANALYZER"] ?? "") !== "",
  name: "rust-analyzer",
};

describeTypeUses("Rust", FILES, RUST, ({ from }) => {
  const own = (file: string, prefix: string) => from(file).filter((edge) => edge.startsWith(prefix));

  test("a glob import of the module around gives its private items, and what it brings in itself", () => {
    const file = "app/src/globs.rs";
    expect(own(file, "tests.")).toEqual(
      [
        `tests.private -> ${file}#Own`,
        `tests.private -> ${file}#Quiet`,
        "tests.brought -> app/src/lib.rs#Top",
        `tests.nearer -> ${file}#tests.Near`,
        `tests.deeper.twice -> ${file}#Own`,
        `tests.deeper.twice -> ${file}#tests.Near`,
        `tests.blind.none -> ${file}#Own`,
      ].sort(),
    );
  });

  test("a name of two globs goes to the one that may give it, and a private one is no other module's", () => {
    expect(from("app/src/several.rs")).toEqual(
      [
        "by_path -> app/src/one.rs#First",
        "first -> app/src/one.rs#First",
        "first -> app/src/two.rs#Second",
        "through.facade -> app/src/one.rs#First",
      ].sort(),
    );
  });

  test("a type of an inline module of another file is found by a `use` and by a path", () => {
    expect(own("app/src/crates.rs", "inline ->")).toEqual(["inline -> app/src/inline.rs#shapes.Square", "inline -> app/src/inline.rs#shapes.round.Circle"]);
    expect(from("app/src/inline.rs")).toEqual(["own -> app/src/inline.rs#shapes.Square"]);
  });

  test("a type of another crate of the workspace is found by the name its manifest gives the crate", () => {
    expect(from("app/src/crates.rs").filter((edge) => !edge.startsWith("inline"))).toEqual(
      [
        "again -> store/src/hidden.rs#Shown",
        "again -> store/src/rows.rs#Row",
        "first_edition -> old/src/lib.rs#Era",
        "nested -> store/src/lib.rs#nested.Deep",
        "nested -> store/src/lib.rs#nested.more.Deeper",
        "renamed -> store/src/rows.rs#Store",
      ].sort(),
    );
    expect(from("app/tests/whole.rs")).toEqual(["whole -> app/src/globs.rs#Own", "whole -> store/src/hidden.rs#Shown"]);
  });
});

const crate = (name: string, files: Record<string, string>, more = "") => ({
  "Cargo.toml": manifest(name, more),
  "Cargo.lock": `version = 3\n\n[[package]]\nname = "${name}"\nversion = "0.1.0"\n`,
  ...files,
});

// What no rule proves: by name alone, since most of it is no program that compiles on one system.
const NONE = {
  ...crate(
    "none",
    {
      "src/lib.rs": "pub mod a;\npub mod b;\npub mod uses;\n",
      "src/a.rs": "pub struct Row;\n#[cfg(unix)]\npub struct Os;\n#[cfg(windows)]\npub struct Os;\n",
      "src/b.rs": "pub struct Row;\nstruct Mine;\n",
      "src/uses.rs": `mod two { use crate::a::*; use crate::b::*; fn row(r: Row) {} }
mod outer { use crate::a::*; use other::*; fn row(r: Row) {} }
mod written { use crate::a::*; make!(); fn row(r: Row) {} }
mod hidden { use crate::b::*; fn mine(m: Mine) {} }
mod builds { use crate::a::*; fn os(o: Os) {} }
mod registry { use far::Row; fn row(r: Row, s: near::Row) {} }
mod block { use crate::a::*; fn row() { make!(); let r: Row; } }
`,
      "far/Cargo.toml": manifest("far"),
      "far/src/lib.rs": "pub struct Row;\n",
      "near/Cargo.toml": manifest("near"),
      "near/src/lib.rs": "pub struct Row;\n",
    },
    '\n[dependencies]\nfar = "1"\n',
  ),
};

describeTypeUses("Rust with nothing to prove it", NONE, { runs: false, required: false, name: "rust-analyzer" }, ({ from }) => {
  test("two sources, a source outside the repo, a macro, a private item and a crate no manifest places make no edge", () => {
    expect(from("src/uses.rs")).toEqual([]);
  });
});
