// A Rust name read as a value, not called, that another file declares (src/languages/rust/README.md,
// "A name read as a value"): through a `use`, `RATE`, or through a module's path, `rates::RATE`, it
// has the `references` edge the same read within a module has, by name and by type alike. The module
// tree proves it: each module on the way is one its parent declares, each `use` is followed. A name
// bound nearer, a glob, two declarations, one under `cfg` beside another, a `#[path]` module and
// another crate make no edge.
// The project compiles, and each expectation is read off the Rust Reference (names/scopes.html,
// items/use-declarations.html, items/modules.html).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, deadCode, impact, lookupSymbol, openGraphDb, testsFor } from "../../src/index.ts";

setDefaultTimeout(30_000);

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const FILES: Record<string, string> = {
  "Cargo.toml": lines("[package]", 'name = "till"', 'version = "0.1.0"', 'edition = "2021"', "[[bin]]", 'name = "t"', 'path = "app/start.rs"'),
  "src/lib.rs": lines(
    "pub mod rates;",
    "pub mod face;",
    "pub mod star;",
    "pub mod reader;",
    "pub mod starred;",
    "pub mod nested;",
    "pub mod shade;",
    "pub use shade::shade;",
    '#[path = "odd.rs"]',
    "pub mod placed;",
    "#[cfg(unix)]",
    "pub mod os;",
    "#[cfg(not(unix))]",
    "pub mod os { pub const SEP: i32 = 2; }",
    "pub mod cmd;",
    "pub mod systems;",
    "pub mod sys;",
    "pub const OPEN: i32 = 1;",
    "pub fn at_root() -> i32 { rates::RATE + crate::rates::LIMIT + self::face::FACE }",
    "pub fn of_the_name(xs: Vec<i32>) -> Vec<i32> { xs.into_iter().map(shade).collect() }",
  ),
  "src/rates.rs": lines(
    "pub const RATE: i32 = 3;",
    "pub static LIMIT: i32 = 9;",
    "pub const SPARE: i32 = 0;",
    "pub struct Coin(pub i32);",
    "pub struct Unit;",
    "pub enum Kind { Small = 1 }",
    "impl Kind { pub const SIZE: i32 = 4; }",
    "pub fn helper(x: i32) -> i32 { x }",
    "pub fn passed(x: i32) -> i32 { x }",
    "pub fn lost(x: i32) -> i32 { x }",
    "#[cfg(unix)]",
    "pub const TWICE: i32 = 1;",
    "#[cfg(not(unix))]",
    "pub const TWICE: i32 = 2;",
    "pub mod deep {",
    "    pub const DEPTH: i32 = 1;",
    "    pub mod deeper;",
    "}",
  ),
  "src/rates/deep/deeper.rs": lines("pub const BOTTOM: i32 = 1;", "pub fn climbs() -> i32 { super::super::RATE + crate::rates::deep::DEPTH }"),
  "src/face.rs": lines("pub use crate::rates::RATE as FACE;", "pub use crate::rates as whole;", "pub use self::inner::again;", "mod inner { pub use super::super::rates::helper as again; }"),
  // A module named as a crate's root is; rustc takes `crate` for lib.rs there.
  "src/cmd.rs": lines("pub mod main;", "pub mod system;"),
  "src/cmd/main.rs": lines("pub const OPEN: i32 = 2;", "pub mod step;", "pub fn of_root() -> i32 { crate::OPEN + self::OPEN + step::STEP }"),
  "src/cmd/main/step.rs": lines("pub const STEP: i32 = 1;", "#[cfg(unix)]", "pub fn of_system() -> i32 { crate::cmd::system::PID }"),
  // A root that Cargo.toml alone names declares a main.rs, whose own line is for app/main/x.rs.
  "app/start.rs": lines("pub const K: u8 = 1;", "mod main;", "mod x;", "fn main() { drop((main::of_start(), main::of_child(), x::K)); }"),
  "app/main.rs": lines("pub const K: u8 = 2;", "mod x;", "pub fn of_start() -> u8 { crate::K + super::K }", "pub fn of_child() -> u8 { x::K }"),
  "app/x.rs": lines("pub const K: u8 = 1;"),
  "app/main/x.rs": lines("pub const K: u8 = 2;"),
  // The file's `#![cfg]` leaves the module out of some builds, and nothing else may give its name.
  "src/cmd/system.rs": lines("#![cfg(unix)]", "pub const PID: i32 = 1;"),
  // A `use` under `cfg` hides neither a glob nor a scope further out.
  "src/systems.rs": lines(
    "use crate::rates::*;",
    "#[cfg(windows)]",
    "use crate::cmd::main::OPEN as LIMIT;",
    "use crate::rates::RATE as KEPT;",
    "pub fn beside_a_glob() -> i32 { LIMIT }",
    "pub fn in_a_block() -> i32 { #[cfg(windows)] use crate::cmd::main::OPEN as KEPT; KEPT }",
    "pub fn always() -> i32 { KEPT }",
    "pub mod closed {",
    "    #[cfg(windows)]",
    "    use crate::cmd::main::OPEN as ONLY;",
    "    #[cfg(windows)]",
    "    pub fn sole() -> i32 { ONLY }",
    "}",
  ),
  // A file a `#[path]` attribute names: its place tells the trait and what it gives again, no value.
  "src/sys/mod.rs": lines("pub trait Clock { fn now(&self) -> i32; }", "pub const TICK: i32 = 1;", "#[cfg(unix)]", '#[path = "unix_impl.rs"]', "pub mod imp;", "#[cfg(not(unix))]", '#[path = "other_impl.rs"]', "pub mod imp;"),
  "src/sys/unix_impl.rs": lines(
    "pub use crate::sys::TICK as BEAT;",
    "pub struct Sys;",
    "pub struct Two;",
    "impl super::Clock for Sys { fn now(&self) -> i32 { super::TICK } }",
    "impl crate::sys::Clock for Two { fn now(&self) -> i32 { crate::sys::TICK } }",
  ),
  "src/sys/other_impl.rs": lines("pub struct Sys;"),
  "src/star.rs": lines("pub use crate::rates::*;"),
  "src/shade.rs": lines("pub fn shade(x: i32) -> i32 { x }"),
  "src/odd.rs": lines("pub const SPOT: i32 = 1;"),
  "src/placed.rs": lines("pub const SPOT: i32 = 2;"),
  "src/os.rs": lines("pub const SEP: i32 = 1;"),
  "src/nested.rs": lines("pub mod ghost { pub const SEEN: i32 = 1; }"),
  "src/nested/ghost.rs": lines("pub const SEEN: i32 = 2;"),
  "src/starred.rs": lines("use crate::rates::*;", "pub fn through_glob() -> i32 { RATE }"),
  "src/reader.rs": lines(
    "use crate::rates::{self, helper, Coin, Kind, LIMIT as MOST, RATE, TWICE};",
    "use crate::face;",
    "const OWN: i32 = 1;",
    "pub fn by_use() -> i32 { RATE + RATE }",
    "pub fn renamed() -> i32 { MOST }",
    "pub fn given(xs: Vec<i32>) -> Vec<i32> { xs.into_iter().map(helper).collect() }",
    "pub fn made(xs: Vec<i32>) -> Vec<Coin> { xs.into_iter().map(Coin).collect() }",
    "pub fn by_path(xs: Vec<i32>) -> Vec<i32> { xs.into_iter().map(rates::passed).collect() }",
    "pub fn both() -> i32 { RATE + rates::RATE }",
    "pub fn by_parent() -> i32 { super::rates::RATE + super::rates::deep::deeper::BOTTOM }",
    "pub fn by_self() -> i32 { self::OWN }",
    "pub fn again() -> i32 { face::FACE }",
    "pub fn again_twice(xs: Vec<i32>) -> Vec<i32> { xs.into_iter().map(face::again).collect() }",
    "pub fn again_module() -> i32 { face::whole::LIMIT }",
    "pub fn of_root(xs: Vec<i32>) -> Vec<i32> { xs.into_iter().map(crate::shade).collect() }",
    "pub fn inline() -> i32 { crate::nested::ghost::SEEN }",
    "pub fn local_use() -> i32 { use crate::rates::SPARE as KEPT; KEPT }",
    "pub fn beside_a_local() -> i32 { let rates = 1; rates + rates::RATE }",
    "pub static HOOKS: &[fn(i32) -> i32] = &[helper, rates::passed];",
    "pub fn run() { for hook in HOOKS { hook(1); } }",
    "pub fn printed() -> String { format!(\"{} {}\", RATE, OWN) }",
    "pub fn printed_too() -> i32 { let n = dbg!(RATE); n + rates::RATE }",
    // No edge, from here on.
    "pub fn hidden_by_parameter(helper: i32) -> i32 { helper }",
    "pub fn hidden_by_let() -> i32 { let helper = 1; helper }",
    "pub fn hidden_by_arm(x: Option<i32>) -> i32 { match x { Some(helper) => helper, None => 0 } }",
    "pub fn hidden_by_closure(xs: Vec<i32>) -> Vec<i32> { xs.into_iter().map(|helper| helper + 1).collect() }",
    "pub fn hidden_by_item() -> i32 { const RATE: i32 = 5; RATE }",
    "pub fn hidden_by_module() -> i32 { mod rates { pub const RATE: i32 = 0; } rates::RATE }",
    "pub fn two_ways() -> i32 { TWICE + rates::TWICE + crate::os::SEP }",
    "pub fn through_star() -> i32 { crate::star::RATE }",
    "pub fn by_attribute() -> i32 { crate::placed::SPOT }",
    "pub fn of_a_type() -> i32 { Kind::SIZE + Kind::Small as i32 + rates::Kind::SIZE }",
    "pub fn unit() -> rates::Unit { rates::Unit }",
    "pub fn called() -> i32 { helper(1) + rates::helper(2) }",
    "pub fn outside() -> i32 { std::f64::consts::PI as i32 }",
    "pub mod inner {",
    "    use super::OWN;",
    "    pub fn of_file() -> i32 { OWN }",
    "    pub fn above() -> i32 { super::super::rates::RATE }",
    "}",
    "#[cfg(test)]",
    "mod tests {",
    "    use super::given;",
    "    #[test]",
    "    fn checks() { let f: fn(Vec<i32>) -> Vec<i32> = given; if !f(vec![]).is_empty() { panic!(); } }",
    "}",
  ),
  "src/bin/tool.rs": lines("use till::rates::RATE;", "fn main() { let n = RATE + till::rates::LIMIT; drop(n); }"),
};

const NAME = "name-based";
const TYPE = "type-based";
const HAS_RUST_ANALYZER = spawnSync("rust-analyzer", ["--version"]).status === 0;
const REQUIRED = (process.env.CODE_GRAPH_REQUIRE_RUST_ANALYZER ?? "") !== "";
if (!HAS_RUST_ANALYZER && !REQUIRED) console.warn("skipped: the type-based tests of rust-reads-across-files.test.ts: no rust-analyzer on PATH");
const LAYERS = HAS_RUST_ANALYZER || REQUIRED ? [NAME, TYPE] : [NAME];

let project: string;
let db: Database;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-rust-reads-")));
  git(project, "init", "-q", "-b", "main");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...FILES });
  db = openGraphDb(project, null);
  for (const strategy of LAYERS) await buildLayer(db, project, sha, strategy, { force: true, strategy: strategy as "name-based" });
}, 600_000);

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

/** The edges of `table` that are value reads, as `reader -> file target`, in the order read. */
const readsIn = (layer: string, table: "edges" | "may_edges"): string[] =>
  (
    db
      .query(
        `SELECT s.path AS file, s.qualified_name AS reader, d.path AS at, d.qualified_name AS target, d.start_line AS line FROM ${table} e
           JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = ? AND e.kind = 'references' ORDER BY s.path, e.pos`,
      )
      .all(layer) as { reader: string; at: string; target: string; line: number }[]
  ).map((r) => `${r.reader} -> ${r.at.replace("src/", "")} ${r.target}`);

const RATE = "rates.rs RATE";

describe.each(LAYERS)("a Rust value read of another file's name, %s", (layer) => {
  test("each read a `use` or a module's path proves makes one edge to the declaration, and no other read makes any", () => {
    expect(readsIn(layer, "edges")).toEqual([
      "of_start -> app/start.rs K",
      "of_child -> app/main/x.rs K",
      "main -> app/x.rs K",
      "of_root -> lib.rs OPEN",
      "of_root -> cmd/main.rs OPEN",
      "of_root -> cmd/main/step.rs STEP",
      "of_system -> cmd/system.rs PID",
      `at_root -> ${RATE}`,
      "at_root -> rates.rs LIMIT",
      "of_the_name -> shade.rs shade",
      `climbs -> ${RATE}`,
      "climbs -> rates.rs deep.DEPTH",
      `by_use -> ${RATE}`,
      "renamed -> rates.rs LIMIT",
      "given -> rates.rs helper",
      "made -> rates.rs Coin",
      "by_path -> rates.rs passed",
      `both -> ${RATE}`,
      `by_parent -> ${RATE}`,
      "by_parent -> rates/deep/deeper.rs BOTTOM",
      "by_self -> reader.rs OWN",
      `again -> ${RATE}`,
      "again_twice -> rates.rs helper",
      "again_module -> rates.rs LIMIT",
      "of_root -> shade.rs shade",
      "inline -> nested.rs ghost.SEEN",
      "local_use -> rates.rs SPARE",
      `beside_a_local -> ${RATE}`,
      "HOOKS -> rates.rs helper",
      "HOOKS -> rates.rs passed",
      "run -> reader.rs HOOKS",
      `printed_too -> ${RATE}`,
      "inner.of_file -> reader.rs OWN",
      `inner.above -> ${RATE}`,
      "tests.checks -> reader.rs given",
      `always -> ${RATE}`,
      "closed.sole -> cmd/main.rs OPEN",
    ]);
  });

  test("a file a `#[path]` attribute names keeps the edges of its traits and of what it gives again", () => {
    const rows = db
      .query(
        `SELECT e.kind AS kind, s.qualified_name AS source, d.path || ' ' || d.qualified_name AS target FROM edges e
           JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = ? AND s.path = 'src/sys/unix_impl.rs' AND e.kind IN ('implements', 'uses_type', 're_exports')`,
      )
      .all(layer) as { kind: string; source: string; target: string }[];
    expect(rows.map((r) => `${r.kind} ${r.source} -> ${r.target}`).toSorted()).toEqual([
      "implements Sys.now -> src/sys/mod.rs Clock",
      "implements Two.now -> src/sys/mod.rs Clock",
      "re_exports src/sys/unix_impl.rs -> src/sys/mod.rs TICK",
      "uses_type Sys -> src/sys/mod.rs Clock",
      "uses_type Two -> src/sys/mod.rs Clock",
    ]);
  });

  test("a read in a macro's input makes a may edge, and none where the symbol reads the name as code", () => {
    expect(readsIn(layer, "may_edges")).toEqual([`printed -> ${RATE}`, "printed -> reader.rs OWN"]);
  });

  test("the card, `impact`, `tests-for` and `dead` count the read as one within a module", () => {
    expect(lookupSymbol(db, layer, "src/shade.rs#shade").cards[0]!.callers.map((c) => c.qualifiedName).toSorted()).toEqual(["of_root", "of_the_name"]);
    const reached = impact(db, layer, "helper") as Extract<ReturnType<typeof impact>, { callers: unknown }>;
    const callers = reached.callers.map((c) => [c.qualifiedName, c.depth, c.held ?? null]);
    for (const caller of [["given", 1, null], ["HOOKS", 1, null], ["run", 2, "held in HOOKS, referenced by run"]]) expect(callers).toContainEqual(caller);
    expect(testsFor(db, layer, ["helper"]).tests.map((t) => [t.test, t.depth])).toEqual([["src/reader.rs#tests.checks", 2]]);
    const unused = deadCode(db, layer, { category: "unused", limit: 200 }).rows.map((r) => r.qualifiedName);
    expect(unused).toContain("lost");
    for (const name of ["helper", "passed", "shade"]) expect(unused).not.toContain(name);
  });
});
