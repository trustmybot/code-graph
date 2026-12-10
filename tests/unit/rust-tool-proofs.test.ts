// Three Rust calls whose target type-based resolution proves beyond the symbol rust-analyzer gives at
// the call's name (the Rust module's README, "Type-based resolution: rust-analyzer"):
// - a call of a local closure runs code of the function it is written in: resolved, with no edge
//   (CODE_GRAPH.md, "A call proven to run code of its own named symbol is resolved, with no edge");
// - a call whose callee is a path to a free function keeps rust-analyzer's answer despite an error
//   inside the call: a path names its item by scope alone (The Rust Reference, "Paths", "Name resolution");
// - a method a built-in derive writes resolves to the type the derive is on (The Rust Reference, "Derive").
// Each expectation is read off the page and the Rust Reference, call by call. The fixture is a
// made-up workspace of its own, with no crate from a registry; the tests skip without rust-analyzer.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

const HAS_RUST_ANALYZER = spawnSync("rust-analyzer", ["--version"]).status === 0;
if (!HAS_RUST_ANALYZER) console.warn("skipped: the tests of rust-tool-proofs.test.ts that need rust-analyzer: none on PATH");

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const WORKSPACE = lines("[workspace]", 'members = ["kiln", "shape"]', 'resolver = "2"');

const KILN_TOML = lines("[package]", 'name = "kiln"', 'version = "0.1.0"', 'edition = "2021"', "", "[dependencies]", 'shape = { path = "../shape" }');

// A proc macro crate of the workspace: with proc macros off, its derive writes nothing rust-analyzer sees.
const SHAPE_TOML = lines("[package]", 'name = "shape"', 'version = "0.1.0"', 'edition = "2021"', "", "[lib]", "proc-macro = true");

const SHAPE = lines(
  "use proc_macro::TokenStream;",
  "#[proc_macro_derive(Mold)]",
  "pub fn mold(_input: TokenStream) -> TokenStream {",
  '    "impl Mold for Vase { fn cast() -> u32 { 1 } }".parse().unwrap()',
  "}",
);

const LIB = lines("pub mod closures;", "pub mod errors;", "pub mod derived;", "pub mod shelf;");

const SHELF = lines(
  "pub fn stack(n: u32) -> u32 {", //                             1
  "    n", //                                                     2
  "}", //                                                         3
);

const CLOSURES = lines(
  "pub struct Hook {", //                                         1
  "    pub cb: fn() -> u32,", //                                  2
  "}", //                                                         3
  "", //                                                          4
  "pub fn one() -> u32 {", //                                     5
  "    1", //                                                     6
  "}", //                                                         7
  "", //                                                          8
  "pub fn two() -> u32 {", //                                     9
  "    2", //                                                     10
  "}", //                                                         11
  "", //                                                          12
  "pub fn make() -> fn() -> u32 {", //                            13
  "    one", //                                                   14
  "}", //                                                         15
  "", //                                                          16
  "pub fn total(items: &[u32]) -> u32 {", //                      17
  "    let at = |i: usize| items[i];", //                         18
  "    let twice = || at(0) + at(1);", //                         19
  "    at(0) + twice()", //                                       20
  "}", //                                                         21
  "", //                                                          22
  "pub fn others(cb: fn() -> u32, hook: Hook, fast: bool, n: u32) -> u32 {", // 23
  "    let mut again = || 1;", //                                 24
  "    again = || 2;", //                                         25
  "    let held = hook.cb;", //                                   26
  "    let made = make();", //                                    27
  "    let pick = if fast { one } else { two };", //              28
  "    let chosen = match n { 0 => one, _ => two };", //          29
  "    let (pair, _) = (|| 3, 0);", //                            30
  "    let later;", //                                            31
  "    later = || 4;", //                                         32
  "    let shadow = || 5;", //                                    33
  "    let shadow = make();", //                                  34
  "    let wrong = |x: u32| x;", //                               35
  "    again() + cb() + held() + made() + pick() + chosen() + pair() + later() + shadow() + wrong(1, 2)", // 36
  "}", //                                                         37
  "", //                                                          38
  "pub fn recurse(n: u32) -> u32 {", //                           39
  "    if n == 0 { 0 } else { recurse(n - 1) }", //               40
  "}", //                                                         41
);

const ERRORS = lines(
  "use crate::shelf;", //                                         1
  "", //                                                          2
  "pub trait Glaze {", //                                         3
  "    fn coat(&self) -> u32;", //                                4
  "}", //                                                         5
  "", //                                                          6
  "pub trait Maker {", //                                         7
  "    fn build(n: u32) -> u32;", //                              8
  "}", //                                                         9
  "", //                                                          10
  "pub fn fire<T: Glaze>(t: T) -> u32 {", //                      11
  "    t.coat()", //                                              12
  "}", //                                                         13
  "", //                                                          14
  "pub fn bake(n: u32) -> u32 {", //                              15
  "    n", //                                                     16
  "}", //                                                         17
  "", //                                                          18
  "pub struct Pot;", //                                           19
  "", //                                                          20
  "impl Pot {", //                                                21
  "    pub fn spin(&self, n: u32) -> u32 {", //                   22
  "        n", //                                                 23
  "    }", //                                                     24
  "    pub fn make() -> Pot {", //                                25
  "        Self::make(1)", //                                     26
  "    }", //                                                     27
  "}", //                                                         28
  "", //                                                          29
  "impl Maker for Pot {", //                                      30
  "    fn build(n: u32) -> u32 {", //                             31
  "        n", //                                                 32
  "    }", //                                                     33
  "}", //                                                         34
  "", //                                                          35
  "pub fn run() -> u32 {", //                                     36
  "    let a = bake(1, 2);", //                                   37
  '    let b = bake("s");', //                                    38
  "    let c = bake(nope);", //                                   39
  "    let d = fire(3u32);", //                                   40
  "    let e = shelf::stack(true);", //                           41
  "    let p = Pot;", //                                          42
  "    let f = p.spin(1, 2);", //                                 43
  "    let _g = Pot::make(1);", //                                44
  "    let _h = <Pot>::make(9);", //                              45
  "    let i = <Pot as Maker>::build(1, 2);", //                  46
  "    assert_eq!(bake(1, 2), 1);", //                            47
  "    a + b + c + d + e + f + i", //                             48
  "}", //                                                         49
);

const DERIVED = lines(
  "pub mod a {", //                                               1
  "    #[derive(Default, Clone)]", //                             2
  "    pub struct Tables {", //                                   3
  "        pub n: u32,", //                                       4
  "    }", //                                                     5
  "}", //                                                         6
  "", //                                                          7
  "pub mod b {", //                                               8
  "    /// A second type of the same name, in another module.", // 9
  "    #[derive(Default)]", //                                    10
  "    pub struct Tables;", //                                    11
  "}", //                                                         12
  "", //                                                          13
  "#[derive(Default)]", //                                        14
  "pub enum Mode {", //                                           15
  "    #[default]", //                                            16
  "    Off,", //                                                  17
  "    On,", //                                                   18
  "}", //                                                         19
  "", //                                                          20
  "#[derive(Default)]", //                                        21
  "pub struct Bag<T> {", //                                       22
  "    pub t: T,", //                                             23
  "}", //                                                         24
  "", //                                                          25
  "pub trait Mold {", //                                          26
  "    fn cast() -> u32;", //                                     27
  "}", //                                                         28
  "", //                                                          29
  "#[derive(shape::Mold)]", //                                    30
  "pub struct Vase;", //                                          31
  "", //                                                          32
  "pub struct Manual;", //                                        33
  "", //                                                          34
  "impl Default for Manual {", //                                 35
  "    fn default() -> Self {", //                                36
  "        Manual", //                                            37
  "    }", //                                                     38
  "}", //                                                         39
  "", //                                                          40
  "pub fn use_all() -> u32 {", //                                 41
  "    let x = a::Tables::default();", //                         42
  "    let y = x.clone();", //                                    43
  "    let _z = b::Tables::default();", //                        44
  "    let _m = Mode::default();", //                             45
  "    let _g: Bag<u32> = Bag::default();", //                    46
  "    let _v = Vase::cast();", //                                47
  "    let _w = Manual::default();", //                           48
  "    y.n", //                                                   49
  "}", //                                                         50
);

type CallRow = { src: string; dst_name: string; line: number; dst: string | null; call_state: string; resolution: string; src_id: number; dst_id: number | null };

let project: string;
let cargoHome: string;
let db: Database;
let rows: CallRow[];

/** The one call named `name` that `src` makes on `line`, nth on that line from 0. */
function call(src: string, name: string, line: number, nth = 0): CallRow {
  const found = rows.filter((r) => r.src === src && r.dst_name === name && r.line === line);
  if (found.length <= nth) throw new Error(`${found.length} calls of ${name} in ${src} on line ${line}`);
  return found[nth]!;
}

const CLOSURES_FILE = "kiln/src/closures.rs";
const ERRORS_FILE = "kiln/src/errors.rs";
const DERIVED_FILE = "kiln/src/derived.rs";
const resolvedTo = (dst: string) => ({ dst, call_state: "resolved" });
const OWN = { dst: null, call_state: "resolved", resolution: "exact" };
const UNRESOLVED = { dst: null, call_state: "unresolved" };

describe.skipIf(!HAS_RUST_ANALYZER)("type-based resolution for Rust: calls proven beyond the symbol at the name", () => {
  beforeAll(async () => {
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-rust-proofs-")));
    git(project, "init", "-q", "-b", "main");
    // An empty Cargo home of the test's own: nothing is fetched, and nothing is needed.
    cargoHome = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-cargo-")));
    setEnv("CARGO_HOME", cargoHome);
    const sha = commitFiles(project, {
      ".gitignore": RECORD_IGNORE,
      "Cargo.toml": WORKSPACE,
      "kiln/Cargo.toml": KILN_TOML,
      "kiln/src/lib.rs": LIB,
      "kiln/src/shelf.rs": SHELF,
      "kiln/src/closures.rs": CLOSURES,
      "kiln/src/errors.rs": ERRORS,
      "kiln/src/derived.rs": DERIVED,
      "shape/Cargo.toml": SHAPE_TOML,
      "shape/src/lib.rs": SHAPE,
    });
    db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    rows = db
      .query(
        `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, e.line, d.path || ':' || d.qualified_name AS dst, e.call_state, e.resolution, e.src_id, e.dst_id
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'b' AND e.call_state IS NOT NULL ORDER BY e.pos`,
      )
      .all() as CallRow[];
  }, 120_000);

  afterAll(() => {
    db?.close();
    restoreEnv();
    rmSync(project, { recursive: true, force: true });
    rmSync(cargoHome, { recursive: true, force: true });
  });

  describe("a call of a local closure", () => {
    test("a local bound once, by `let`, to a closure written in the same function is resolved, with no edge", () => {
      expect(call(`${CLOSURES_FILE}:total`, "at", 20)).toMatchObject(OWN);
      expect(call(`${CLOSURES_FILE}:total`, "twice", 20)).toMatchObject(OWN);
    });

    test("a call of it inside another closure of the function is resolved too, with no edge", () => {
      const inner = rows.filter((r) => r.line === 19 && r.dst_name === "at");
      expect(inner).toHaveLength(2);
      for (const r of inner) expect(r).toMatchObject(OWN);
    });

    test("no edge goes from a symbol to itself, and a recursive call keeps its edge to its own node", () => {
      const own = rows.filter((r) => r.call_state === "resolved" && r.dst_id === null);
      expect(own.length).toBe(4);
      expect(rows.filter((r) => r.dst_id !== null && r.dst_id === r.src_id).map((r) => `${r.src} ${r.dst_name}`)).toEqual([`${CLOSURES_FILE}:recurse recurse`]);
    });

    test("a local bound with `mut`, or assigned again, stays unresolved", () => {
      expect(call(`${CLOSURES_FILE}:others`, "again", 36)).toMatchObject(UNRESOLVED);
    });

    test("a local holding a parameter, a field, a call's result, an `if` or a `match` stays unresolved", () => {
      for (const name of ["cb", "held", "made", "pick", "chosen"]) expect(call(`${CLOSURES_FILE}:others`, name, 36)).toMatchObject(UNRESOLVED);
    });

    test("a local bound by a pattern, bound by an assignment after its `let`, or shadowed by a later `let` stays unresolved", () => {
      for (const name of ["pair", "later", "shadow"]) expect(call(`${CLOSURES_FILE}:others`, name, 36)).toMatchObject(UNRESOLVED);
    });

    test("a call of a local closure that rust-analyzer reports an error in stays unresolved", () => {
      expect(call(`${CLOSURES_FILE}:others`, "wrong", 36)).toMatchObject(UNRESOLVED);
    });
  });

  describe("an error inside a call", () => {
    test("a path to a free function keeps its answer: an extra, a mismatched or an unknown argument, and an unmet bound on its callee", () => {
      for (const line of [37, 38, 39]) expect(call(`${ERRORS_FILE}:run`, "bake", line)).toMatchObject(resolvedTo(`${ERRORS_FILE}:bake`));
      expect(call(`${ERRORS_FILE}:run`, "fire", 40)).toMatchObject(resolvedTo(`${ERRORS_FILE}:fire`));
    });

    test("a path through a module to a free function keeps its answer", () => {
      expect(call(`${ERRORS_FILE}:run`, "stack", 41)).toMatchObject(resolvedTo("kiln/src/shelf.rs:stack"));
    });

    test("a method call, an associated path, `Self::f` and a call in a macro's input stay unresolved", () => {
      expect(call(`${ERRORS_FILE}:run`, "spin", 43)).toMatchObject(UNRESOLVED);
      expect(call(`${ERRORS_FILE}:run`, "make", 44)).toMatchObject(UNRESOLVED);
      expect(call(`${ERRORS_FILE}:run`, "make", 45)).toMatchObject(UNRESOLVED);
      expect(call(`${ERRORS_FILE}:run`, "build", 46)).toMatchObject(UNRESOLVED);
      expect(call(`${ERRORS_FILE}:Pot.make`, "make", 26)).toMatchObject(UNRESOLVED);
      expect(call(`${ERRORS_FILE}:run`, "bake", 47)).toMatchObject(UNRESOLVED);
    });
  });

  describe("a method a built-in derive writes", () => {
    test("an associated function and a method call resolve to the type the derive is on", () => {
      expect(call(`${DERIVED_FILE}:use_all`, "default", 42)).toMatchObject(resolvedTo(`${DERIVED_FILE}:a.Tables`));
      expect(call(`${DERIVED_FILE}:use_all`, "clone", 43)).toMatchObject(resolvedTo(`${DERIVED_FILE}:a.Tables`));
    });

    test("two types of one name in two modules each take their own calls, a doc comment between the derive and the type included", () => {
      expect(call(`${DERIVED_FILE}:use_all`, "default", 44)).toMatchObject(resolvedTo(`${DERIVED_FILE}:b.Tables`));
    });

    test("an enum and a generic struct resolve to their type", () => {
      expect(call(`${DERIVED_FILE}:use_all`, "default", 45)).toMatchObject(resolvedTo(`${DERIVED_FILE}:Mode`));
      expect(call(`${DERIVED_FILE}:use_all`, "default", 46)).toMatchObject(resolvedTo(`${DERIVED_FILE}:Bag`));
    });

    test("a proc macro's derive, not expanded, stays unresolved; a hand-written implementation resolves to its method", () => {
      expect(call(`${DERIVED_FILE}:use_all`, "cast", 47)).toMatchObject(UNRESOLVED);
      expect(call(`${DERIVED_FILE}:use_all`, "default", 48)).toMatchObject(resolvedTo(`${DERIVED_FILE}:Manual.default`));
    });
  });
});
