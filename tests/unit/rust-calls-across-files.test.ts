// A call of a Rust function another file declares (src/languages/rust/README.md, "A name another file
// declares"): name-based resolution links it where the module tree proves a read of that name, and to
// the same symbol rust-analyzer gives. A call with two possible declarations is unresolved by name.
// The project compiles, and each expectation is read off the Rust Reference (names/scopes.html,
// items/use-declarations.html, items/modules.html, conditional-compilation.html).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, impact, openGraphDb, testsFor } from "../../src/index.ts";

setDefaultTimeout(30_000);

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const FILES: Record<string, string> = {
  "Cargo.toml": lines("[package]", 'name = "till"', 'version = "0.1.0"', 'edition = "2021"'),
  "src/lib.rs": lines(
    "pub mod rates;",
    "pub mod face;",
    "pub mod star;",
    "pub mod reader;",
    '#[path = "odd.rs"]',
    "pub mod placed;",
    "macro_rules! twice { ($n:ident) => { pub fn $n() -> i32 { 2 } } }",
    "pub mod made { twice!(by_macro); #[cfg(windows)] pub fn beside() -> i32 { 1 } }",
    "pub fn at_root(n: i32) -> i32 { n }",
  ),
  "src/rates.rs": lines(
    "pub fn helper(n: i32) -> i32 { n }",
    "pub fn stack<T>(_: T) -> i32 { 1 }",
    "pub struct Coin(pub i32);",
    "impl Coin { pub fn new() -> Self { Coin(1) } pub fn worth(&self) -> i32 { self.0 } }",
    "pub enum Kind { Of(i32) }",
    "pub const HOOK: fn(i32) -> i32 = helper;",
    "#[cfg(unix)]",
    "pub fn by_system() -> i32 { 1 }",
    "#[cfg(not(unix))]",
    "pub fn by_system() -> i32 { 2 }",
    "pub mod deep;",
  ),
  "src/rates/deep.rs": lines("pub fn bottom() -> i32 { super::helper(1) + super::super::at_root(2) }"),
  "src/face.rs": lines("pub use crate::rates::helper as again;", "pub use crate::rates as whole;"),
  // The glob gives `k` in the builds without the function. No build here sets the option, so that
  // rust-analyzer, which reads one build, has the function on every system.
  "src/star.rs": lines("pub use crate::star::a::*;", "pub mod a { pub fn k() -> i32 { 1 } }", "#[cfg(not(spare))]", "pub fn k() -> i32 { 2 }", "pub fn beside_a_glob() -> i32 { k() }", "#[cfg(not(spare))]", "pub fn under_its_cfg() -> i32 { k() }"),
  "src/odd.rs": lines("pub fn spot() -> i32 { 1 }"),
  "src/reader.rs": lines(
    "use crate::rates::{self, helper, stack as pile, Coin};",
    "use crate::{face, star};",
    "pub fn by_use() -> i32 { helper(1) }",
    "pub fn renamed() -> i32 { pile::<u8>(1) }",
    "pub fn by_path() -> i32 { rates::helper(2) + crate::rates::deep::bottom() + super::at_root(1) }",
    "pub fn by_self() -> i32 { self::by_use() }",
    "pub fn again() -> i32 { face::again(1) + face::whole::helper(1) }",
    "pub fn made() -> Coin { Coin(1) }",
    "pub fn in_a_guard(o: Option<i32>) -> i32 { match o { Some(c) if helper(c) == 1 => c, _ => helper(0) } }",
    "pub fn held() -> i32 { rates::HOOK(1) }",
    // Unresolved by name, from here on.
    "pub fn hidden(helper: fn(i32) -> i32) -> i32 { helper(1) }",
    "pub fn hidden_in_a_guard(o: Option<fn(i32) -> i32>) -> i32 { match o { Some(helper) if helper(1) == 1 => helper(2), _ => 0 } }",
    "pub fn two_ways() -> i32 { rates::by_system() + star::k() }",
    "pub fn through_star() -> i32 { use crate::rates::deep::*; bottom() }",
    "pub fn by_attribute() -> i32 { crate::placed::spot() }",
    "pub fn by_macro() -> i32 { crate::made::by_macro() }",
    "pub fn of_a_type(c: Coin) -> i32 { Coin::new(); rates::Kind::Of(1); c.worth() }",
    "#[cfg(test)]",
    "mod tests {",
    "    #[test]",
    "    fn checks() { crate::rates::helper(1); }",
    "}",
  ),
};

const NAME = "name-based";
const TYPE = "type-based";
const HAS_RUST_ANALYZER = spawnSync("rust-analyzer", ["--version"]).status === 0;
const REQUIRED = (process.env.CODE_GRAPH_REQUIRE_RUST_ANALYZER ?? "") !== "";
const TYPED = HAS_RUST_ANALYZER || REQUIRED;
if (!TYPED) console.warn("skipped: the type-based test of rust-calls-across-files.test.ts: no rust-analyzer on PATH");

let project: string;
let db: Database;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-rust-calls-")));
  git(project, "init", "-q", "-b", "main");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...FILES });
  db = openGraphDb(project, null);
  for (const strategy of TYPED ? [NAME, TYPE] : [NAME]) await buildLayer(db, project, sha, strategy, { force: true, strategy: strategy as "name-based" });
}, 600_000);

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

type Call = { caller: string; name: string; state: string; at: string | null; target: string | null; pos: number; path: string };

/** Each call of a layer, in the order written. */
const callsIn = (layer: string): Call[] =>
  db
    .query(
      `SELECT s.path AS path, s.qualified_name AS caller, e.dst_name AS name, e.call_state AS state, e.pos AS pos, d.path AS at, d.qualified_name AS target
         FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.kind = 'calls' ORDER BY s.path, e.pos`,
    )
    .all(layer) as Call[];

const told = (c: Call): string => (c.target === null ? `${c.caller}: ${c.name} ${c.state}` : `${c.caller} -> ${c.at?.replace("src/", "")} ${c.target}`);

describe("a call of a Rust function another file declares", () => {
  test("each call a `use` or a module's path proves is resolved by name, and one with two declarations is not", () => {
    expect(callsIn(NAME).map(told)).toEqual([
      "Coin.new -> rates.rs Coin",
      "bottom -> rates.rs helper",
      "bottom -> lib.rs at_root",
      "by_use -> rates.rs helper",
      "renamed -> rates.rs stack",
      "by_path -> rates.rs helper",
      "by_path -> rates/deep.rs bottom",
      "by_path -> lib.rs at_root",
      "by_self -> reader.rs by_use",
      "again -> rates.rs helper",
      "again -> rates.rs helper",
      "made -> rates.rs Coin",
      "in_a_guard -> rates.rs helper",
      "in_a_guard -> rates.rs helper",
      "held -> rates.rs HOOK",
      "hidden: helper unresolved",
      "hidden_in_a_guard: helper unresolved",
      "hidden_in_a_guard: helper unresolved",
      "two_ways: by_system unresolved",
      "two_ways: k unresolved",
      "through_star: bottom unresolved",
      "by_attribute: spot unresolved",
      "by_macro: by_macro unresolved",
      "of_a_type: new unresolved",
      "of_a_type: Of unresolved",
      "of_a_type: worth unresolved",
      "tests.checks -> rates.rs helper",
      "beside_a_glob: k unresolved",
      "under_its_cfg -> star.rs k",
    ]);
  });

  test.if(TYPED)("rust-analyzer gives no other target to a call resolved by name", () => {
    const typed = new Map(callsIn(TYPE).map((c) => [`${c.path}:${c.pos}`, c]));
    const both = callsIn(NAME).filter((c) => c.target !== null && typed.get(`${c.path}:${c.pos}`)!.target !== null);
    expect(both.length).toBeGreaterThan(12);
    for (const call of both) expect(told(typed.get(`${call.path}:${call.pos}`)!)).toBe(told(call));
  });

  test("`impact` and `tests-for` reach the callers of the other files", () => {
    const reached = impact(db, NAME, "helper") as Extract<ReturnType<typeof impact>, { callers: unknown }>;
    const callers = reached.callers.map((c) => c.qualifiedName);
    for (const caller of ["bottom", "by_use", "again", "in_a_guard"]) expect(callers).toContain(caller);
    expect(testsFor(db, NAME, ["helper"]).tests.map((t) => [t.test, t.depth])).toEqual([["src/reader.rs#tests.checks", 1]]);
  });
});
