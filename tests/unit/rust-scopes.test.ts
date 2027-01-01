// A Rust name past a macro written as a statement, and one a glob import of the same file gives
// (src/languages/rust/README.md, "What a macro written as a statement may declare" and "A name a glob
// of the file gives"): name-based resolution links it where nothing else may give the name, and to
// the same symbol rust-analyzer gives. The project compiles, and each expectation is read off the
// Rust Reference (macros-by-example.html, names/scopes.html, items/use-declarations.html).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, openGraphDb } from "../../src/index.ts";

setDefaultTimeout(30_000);

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const FILES: Record<string, string> = {
  "Cargo.toml": lines("[package]", 'name = "till"', 'version = "0.1.0"', 'edition = "2021"'),
  "src/lib.rs": lines(
    "#![allow(unused_macros, unused_imports, dead_code, path_statements, unused_must_use, non_upper_case_globals)]",
    "pub mod macros;",
    "pub mod globs;",
    "pub mod own;",
    "pub mod taken;",
    "pub mod free;",
  ),
  "src/macros.rs": lines(
    "pub fn helper() -> i32 { 1 }",
    "pub const RATE: i32 = 1;",
    "pub struct Row { pub size: i32 }",
    "macro_rules! quiet { ($e:expr) => { let _x = $e; println!(); } }",
    "macro_rules! loud { () => { fn helper() -> i32 { 2 } } }",
    "macro_rules! either { () => { 1; }; (a) => { const RATE: i32 = 2; } }",
    "macro_rules! bind { ($x:ident) => { let $x = || 3; } }",
    "macro_rules! boxed { ($($t:tt)*) => {{ $($t)* }} }",
    "macro_rules! shown { ($e:expr) => { $e; } }",
    "pub fn standard() -> i32 { println!(\"x\"); assert_eq!(1, 1); helper() }",
    "pub fn read() -> i32 { debug_assert!(true); RATE }",
    "pub fn typed() -> i32 { println!(); let r = Row { size: 1 }; r.size }",
    "pub fn of_file() -> i32 { quiet!(1); helper() }",
    "pub fn in_braces() -> i32 { boxed! { fn helper() -> i32 { 4 } helper(); } helper() }",
    "pub fn other_bound() -> i32 { bind!(other); other(); helper() }",
    "pub fn own_item() -> i32 { loud!(); fn nearer() -> i32 { 5 } nearer() }",
    // Unresolved by name, from here on.
    "pub fn declared() -> i32 { loud!(); helper() }",
    "pub fn by_an_arm() -> i32 { either!(a); RATE }",
    "pub fn bound() -> i32 { bind!(helper); helper() }",
    "pub fn by_its_input() -> i32 { shown!(loud!()); helper() }",
    "pub fn not_an_expression() -> i32 { thread_local! { static RATE: i32 = 1; } RATE.with(|n| *n) }",
  ),
  "src/globs.rs": lines(
    "use crate::macros::helper;",
    "fn local() -> i32 { 1 }",
    "const SIZE: i32 = 1;",
    "struct Coin(i32);",
    "enum Kind { Of(i32) }",
    "mod near { pub fn f() -> i32 { 1 } pub fn both() -> i32 { 1 } }",
    "fn both() -> i32 { 2 }",
    "mod tests {",
    "    use super::*;",
    "    fn called() -> i32 { local() }",
    "    fn read() -> i32 { SIZE }",
    "    fn made() -> Coin { Coin(1) }",
    "    fn variant() -> Kind { Kind::Of(1) }",
    "    fn imported() -> i32 { helper() }",
    "    fn by_path() -> i32 { near::f() }",
    "    fn past_a_macro() -> i32 { println!(); local() }",
    "    mod deeper { use super::*; fn twice() -> i32 { local() } }",
    "}",
    "mod nearer {",
    "    use super::*;",
    "    fn local() -> i32 { 2 }",
    "    fn called() -> i32 { local() }",
    "}",
    "mod named { use super::near::*; fn called() -> i32 { f() } }",
    "mod two { use super::*; use super::near::*; fn one() -> i32 { f() } }",
    // Unresolved by name, from here on.
    "mod beside { use super::*; use std::io::prelude::*; fn called() -> i32 { local() } }",
    "macro_rules! make { ($n:ident) => { fn $n() -> i32 { 3 } } }",
    "mod with_a_macro { use super::*; make!(other); fn called() -> i32 { local() } }",
  ),
  // A `println!` of the repo's own, which the modules inside this one have too.
  "src/own.rs": lines(
    "macro_rules! println { () => { fn helper() -> i32 { 2 } } }",
    "pub mod inner;",
    "pub fn helper() -> i32 { 1 }",
    "pub fn hidden() -> i32 { println!(); helper() }",
    "pub fn beside() -> i32 { assert!(true); helper() }",
  ),
  "src/own/inner.rs": lines(
    "fn helper() -> i32 { 1 }",
    "pub fn hidden() -> i32 { println!(); helper() }",
    "pub fn beside() -> i32 { assert!(true); helper() }",
    "pub fn nested() -> i32 { { println!(); } helper() }",
  ),
  // An import gives this file another `assert!`.
  "src/taken.rs": lines(
    "mod given { macro_rules! mine { ($e:expr) => { fn helper() -> i32 { 2 } } } pub(crate) use mine; }",
    "use given::mine as assert;",
    "fn helper() -> i32 { 1 }",
    "pub fn hidden() -> i32 { assert!(true); helper() }",
  ),
  "src/free.rs": lines("fn helper() -> i32 { 1 }", "pub fn called() -> i32 { println!(); helper() }"),
};

/** The same with a macro that `#[macro_use]` takes out of its file: it reaches every file. */
const TAKEN_OUT: Record<string, string> = {
  "Cargo.toml": FILES["Cargo.toml"]!,
  "src/lib.rs": lines("#[macro_use]", "mod shout;", "pub mod free;", "pub mod calm;"),
  "src/shout.rs": lines("macro_rules! println { () => { fn helper() -> i32 { 2 } } }"),
  "src/free.rs": FILES["src/free.rs"]!,
  "src/calm.rs": lines("fn helper() -> i32 { 1 }", "pub fn called() -> i32 { assert!(true); helper() }"),
};

/** The same where the crate's root takes the macros of another crate, of any name: one of the
 *  standard library's crates replaces none. */
const taking = (crate: string): Record<string, string> => ({
  "Cargo.toml": FILES["Cargo.toml"]!,
  "src/lib.rs": lines("#[macro_use]", `extern crate ${crate};`, "pub mod free;"),
  "src/free.rs": FILES["src/free.rs"]!,
});

const NAME = "name-based";
const TYPE = "type-based";
const HAS_RUST_ANALYZER = spawnSync("rust-analyzer", ["--version"]).status === 0;
const REQUIRED = (process.env.CODE_GRAPH_REQUIRE_RUST_ANALYZER ?? "") !== "";
const TYPED = HAS_RUST_ANALYZER || REQUIRED;
if (!TYPED) console.warn("skipped: the type-based test of rust-scopes.test.ts: no rust-analyzer on PATH");

const projects: string[] = [];
const databases: Database[] = [];

async function built(files: Record<string, string>, strategies: string[]): Promise<Database> {
  const project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-rust-scopes-")));
  projects.push(project);
  git(project, "init", "-q", "-b", "main");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files });
  const db = openGraphDb(project, null);
  databases.push(db);
  for (const strategy of strategies) await buildLayer(db, project, sha, strategy, { force: true, strategy: strategy as "name-based" });
  return db;
}

let db: Database;
let takenOut: Database;
let ofACrate: Database;
let ofStd: Database;

beforeAll(async () => {
  db = await built(FILES, TYPED ? [NAME, TYPE] : [NAME]);
  takenOut = await built(TAKEN_OUT, [NAME]);
  ofACrate = await built(taking("loudness"), [NAME]);
  ofStd = await built(taking("std"), [NAME]);
}, 600_000);

afterAll(() => {
  for (const each of databases) each.close();
  for (const project of projects) rmSync(project, { recursive: true, force: true });
});

/** Each call and read of a value in a file, as `its function: the name` and where that leads. */
const uses = (of: Database, layer: string, file: string): Record<string, string> => {
  const rows = of
    .query(
      `SELECT s.qualified_name || ': ' || e.dst_name AS use, COALESCE(d.path || ' ' || d.qualified_name, 'unresolved') AS target
         FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.kind IN ('calls', 'references') AND s.path = ? ORDER BY e.pos`,
    )
    .all(layer, file) as { use: string; target: string }[];
  return Object.fromEntries(rows.map((r) => [r.use, r.target.replace("src/", "")]));
};

describe("a Rust name past a macro written as a statement", () => {
  test("it resolves past a macro that declares no item, and not past one that may", () => {
    expect(uses(db, NAME, "src/macros.rs")).toEqual({
      "standard: helper": "macros.rs helper",
      "read: RATE": "macros.rs RATE",
      "of_file: helper": "macros.rs helper",
      "in_braces: helper": "macros.rs helper",
      "other_bound: other": "unresolved",
      "other_bound: helper": "macros.rs helper",
      "own_item: nearer": "macros.rs nearer",
      "declared: helper": "unresolved",
      "bound: helper": "unresolved",
      "by_its_input: helper": "unresolved",
      "not_an_expression: with": "unresolved",
    });
  });

  test("a type's use and a field's follow the same rule", () => {
    const rows = db
      .query(
        `SELECT e.kind AS kind, d.qualified_name AS target FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = ? AND s.qualified_name = 'typed' AND e.kind IN ('uses_type', 'writes_field') ORDER BY e.kind`,
      )
      .all(NAME);
    expect(rows).toEqual([{ kind: "uses_type", target: "Row" }, { kind: "writes_field", target: "Row.size" }]);
  });

  test("a standard macro's name that the repo or an import gives another macro is not taken for the standard one", () => {
    expect(uses(db, NAME, "src/own.rs")).toEqual({ "hidden: helper": "unresolved", "beside: helper": "own.rs helper" });
    expect(uses(db, NAME, "src/own/inner.rs")).toEqual({
      "hidden: helper": "unresolved",
      // The file takes two names for the standard library's, and one is not.
      "beside: helper": "unresolved",
      "nested: helper": "own/inner.rs helper",
    });
    expect(uses(db, NAME, "src/taken.rs")).toEqual({ "hidden: helper": "unresolved" });
    expect(uses(db, NAME, "src/free.rs")).toEqual({ "called: helper": "free.rs helper" });
    expect(uses(takenOut, NAME, "src/free.rs")).toEqual({ "called: helper": "unresolved" });
    expect(uses(takenOut, NAME, "src/calm.rs")).toEqual({ "called: helper": "calm.rs helper" });
    expect(uses(ofACrate, NAME, "src/free.rs")).toEqual({ "called: helper": "unresolved" });
    expect(uses(ofStd, NAME, "src/free.rs")).toEqual({ "called: helper": "free.rs helper" });
  });
});

describe("a Rust name a glob import of the same file gives", () => {
  test("`use super::*` gives what the module around declares and imports, where no other source may give the name", () => {
    expect(uses(db, NAME, "src/globs.rs")).toEqual({
      "tests.called: local": "globs.rs local",
      "tests.read: SIZE": "globs.rs SIZE",
      "tests.made: Coin": "globs.rs Coin",
      "tests.variant: Of": "globs.rs Kind",
      "tests.imported: helper": "macros.rs helper",
      "tests.by_path: f": "globs.rs near.f",
      "tests.past_a_macro: local": "globs.rs local",
      "tests.deeper.twice: local": "globs.rs local",
      "nearer.called: local": "globs.rs nearer.local",
      "named.called: f": "globs.rs near.f",
      "two.one: f": "globs.rs near.f",
      "beside.called: local": "unresolved",
      "with_a_macro.called: local": "unresolved",
    });
  });
});

test.skipIf(!TYPED)("each name resolved by name is the symbol rust-analyzer gives", () => {
  // rust-analyzer's index names an item of a block as it names its module's, so this one, which the
  // macros of the file declare again in blocks, has two definitions there and no answer.
  const TWICE = "macros.rs helper";
  // The tool follows a glob into another crate, and so knows that it gives no such name.
  expect(uses(db, TYPE, "src/globs.rs")["beside.called: local"]).toBe("globs.rs local");
  for (const file of Object.keys(FILES).filter((f) => f.endsWith(".rs"))) {
    const typed = uses(db, TYPE, file);
    for (const [use, target] of Object.entries(uses(db, NAME, file)))
      if (target !== "unresolved") expect(`${file} ${use} ${typed[use]}`).toBe(`${file} ${use} ${target === TWICE ? "unresolved" : target}`);
  }
});
