// Why an unresolved Rust call has no target, in type-based resolution (the Rust module's README, "Why a
// call is unresolved"; CODE_GRAPH.md, "The three states of a call site"): each reason is read off
// rust-analyzer's facts at the call, its SCIP index and its diagnostics, never the call's text:
// - a local symbol at the name, a binding, or a definition that holds a value (a constant, a static
//   or a field) and is no node: indirect;
// - no symbol at the name, a file rust-analyzer does not load, or a symbol of the repo with no
//   definition: no-declaration;
// - an error rust-analyzer reports inside the call, or a file of a workspace it could not index:
//   tool-error;
// - a symbol defined at two places: ambiguous.
// A function that is no node, one a macro writes or one of an `extern` block, has no reason that is
// true of it, so it states none. The state of every call is as before: only the reason is new. The
// fixture is a made-up repo of its own, with no crate from a registry; the tests skip without
// rust-analyzer.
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
if (!HAS_RUST_ANALYZER) console.warn("skipped: the tests of rust-unresolved-reasons.test.ts that need rust-analyzer: none on PATH");

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const KILN_TOML = lines("[package]", 'name = "kiln"', 'version = "0.1.0"', 'edition = "2021"');

const LIB = lines(
  "pub mod imp;", //                                                    1
  "", //                                                                2
  "pub struct Pot;", //                                                 3
  "impl Pot {", //                                                      4
  "    pub fn spin(&self, n: u32) -> u32 {", //                         5
  "        n", //                                                       6
  "    }", //                                                           7
  "}", //                                                               8
  "", //                                                                9
  "pub struct Tup(pub u32);", //                                        10
  "impl Tup {", //                                                      11
  "    pub fn new() -> Self {", //                                      12
  "        Self(1)", //                                                 13
  "    }", //                                                           14
  "}", //                                                               15
  "", //                                                                16
  "macro_rules! make {", //                                             17
  "    ($n:ident) => {", //                                             18
  "        pub fn $n() -> u32 {", //                                    19
  "            7", //                                                   20
  "        }", //                                                       21
  "    };", //                                                          22
  "}", //                                                               23
  "make!(made);", //                                                    24
  "", //                                                                25
  'extern "C" {', //                                                    26
  "    pub fn abs(n: i32) -> i32;", //                                  27
  "}", //                                                               28
  "", //                                                                29
  "pub fn one() -> u32 {", //                                           30
  "    1", //                                                           31
  "}", //                                                               32
  "", //                                                                33
  "pub fn make_fn() -> fn() -> u32 {", //                               34
  "    one", //                                                         35
  "}", //                                                               36
  "", //                                                                37
  "pub fn run(cb: impl Fn() -> u32, p: Pot) -> u32 {", //               38
  "    const KEEP: fn() -> u32 = one;", //                              39
  "    static HOLD: fn() -> u32 = one;", //                             40
  "    struct Inner {", //                                              41
  "        g: fn() -> u32,", //                                         42
  "    }", //                                                           43
  "    let inner = Inner { g: one };", //                               44
  "    let got = make_fn();", //                                        45
  "    let s = String::new();", //                                      46
  "    let a = cb() + got() + KEEP() + HOLD() + (inner.g)();", //       47
  "    let b = nothing_here() + p.spin(1, 2) + made() + one();", //     48
  "    let c = unsafe { abs(1) } as u32;", //                           49
  "    a + b + c + s.len() as u32", //                                  50
  "}", //                                                               51
);

// The library's `imp` and the program's `imp` are two files that define the same symbol, `imp/f().`
// of the package `kiln`: a symbol defined at two places.
const IMP = lines("pub fn f() -> u32 {", "    1", "}");
const IMP2 = lines("pub fn f() -> u32 {", "    2", "}");
const MAIN = lines(
  '#[path = "imp2.rs"]', //                                             1
  "mod imp;", //                                                        2
  "", //                                                                3
  "fn main() {", //                                                     4
  "    imp::f();", //                                                   5
  "}", //                                                               6
);

// A workspace whose manifest Cargo cannot read: rust-analyzer cannot index it.
const BROKEN_TOML = lines("[package", 'name = "broken"');
const BROKEN = lines("pub fn a() -> u32 {", "    b()", "}", "", "fn b() -> u32 {", "    1", "}");

// A file of no Cargo package: rust-analyzer does not load it.
const LOOSE = lines("fn z() -> u32 {", "    y()", "}", "", "fn y() -> u32 {", "    1", "}");

type CallRow = { src: string; dst_name: string; line: number; call_state: string; reason: string | null };

let project: string;
let cargoHome: string;
let db: Database;
let rows: CallRow[];

const LIB_FILE = "kiln/src/lib.rs";

/** The one call named `name` that `src` makes on `line`. */
function call(src: string, name: string, line: number): CallRow {
  const found = rows.filter((r) => r.src === src && r.dst_name === name && r.line === line);
  if (found.length !== 1) throw new Error(`${found.length} calls of ${name} in ${src} on line ${line}`);
  return found[0]!;
}

const unresolved = (reason: string | null) => ({ call_state: "unresolved", reason });

describe.skipIf(!HAS_RUST_ANALYZER)("type-based resolution for Rust: why a call is unresolved", () => {
  beforeAll(async () => {
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-rust-reasons-")));
    git(project, "init", "-q", "-b", "main");
    // An empty Cargo home of the test's own: nothing is fetched, and nothing is needed.
    cargoHome = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-cargo-")));
    setEnv("CARGO_HOME", cargoHome);
    const sha = commitFiles(project, {
      ".gitignore": RECORD_IGNORE,
      "kiln/Cargo.toml": KILN_TOML,
      "kiln/src/lib.rs": LIB,
      "kiln/src/imp.rs": IMP,
      "kiln/src/imp2.rs": IMP2,
      "kiln/src/main.rs": MAIN,
      "broken/Cargo.toml": BROKEN_TOML,
      "broken/src/lib.rs": BROKEN,
      "loose/z.rs": LOOSE,
    });
    db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    rows = db
      .query(
        `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, e.line, e.call_state, e.reason
           FROM edges e JOIN symbols s ON s.id = e.src_id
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

  test("a call of a parameter or of a local holding a call's result is indirect", () => {
    expect(call(`${LIB_FILE}:run`, "cb", 47)).toMatchObject(unresolved("indirect"));
    expect(call(`${LIB_FILE}:run`, "got", 47)).toMatchObject(unresolved("indirect"));
  });

  test("a call of a constant, a static or a field that is no node, each holding a function, is indirect", () => {
    expect(call(`${LIB_FILE}:run`, "KEEP", 47)).toMatchObject(unresolved("indirect"));
    expect(call(`${LIB_FILE}:run`, "HOLD", 47)).toMatchObject(unresolved("indirect"));
    expect(call(`${LIB_FILE}:run`, "g", 47)).toMatchObject(unresolved("indirect"));
  });

  test("a name rust-analyzer gives no symbol is no-declaration, though it reports an error there", () => {
    expect(call(`${LIB_FILE}:run`, "nothing_here", 48)).toMatchObject(unresolved("no-declaration"));
  });

  test("a symbol of the repo with no definition, as `Self(…)`, is no-declaration", () => {
    expect(call(`${LIB_FILE}:Tup.new`, "Self", 13)).toMatchObject(unresolved("no-declaration"));
  });

  test("a call in a file of no Cargo package is no-declaration", () => {
    expect(call("loose/z.rs:z", "y", 2)).toMatchObject(unresolved("no-declaration"));
  });

  test("a call rust-analyzer reports an error in is tool-error", () => {
    expect(call(`${LIB_FILE}:run`, "spin", 48)).toMatchObject(unresolved("tool-error"));
  });

  test("a call in a workspace rust-analyzer could not index is tool-error", () => {
    expect(call("broken/src/lib.rs:a", "b", 2)).toMatchObject(unresolved("tool-error"));
  });

  test("a call of a symbol defined at two places is ambiguous", () => {
    expect(call("kiln/src/main.rs:main", "f", 5)).toMatchObject(unresolved("ambiguous"));
  });

  test("a function that is no node, one a macro writes or one of an `extern` block, states no reason", () => {
    expect(call(`${LIB_FILE}:run`, "made", 48)).toMatchObject(unresolved(null));
    expect(call(`${LIB_FILE}:run`, "abs", 49)).toMatchObject(unresolved(null));
  });

  test("a resolved or an external call has no reason, and every other unresolved call states one", () => {
    expect(call(`${LIB_FILE}:run`, "one", 48)).toMatchObject({ call_state: "resolved", reason: null });
    expect(call(`${LIB_FILE}:run`, "len", 50)).toMatchObject({ call_state: "external", reason: null });
    expect(rows.filter((r) => r.call_state !== "unresolved" && r.reason !== null)).toEqual([]);
    const none = rows.filter((r) => r.call_state === "unresolved" && r.reason === null).map((r) => `${r.dst_name}:${r.line}`);
    expect(none.sort()).toEqual(["abs:49", "made:48"]);
  });
});
