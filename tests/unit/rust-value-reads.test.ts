// A Rust name read as a value, not called (CODE_GRAPH.md, "A name read as a value, not called, is a
// `references` edge"): a `const`, a `static` or a function of the file, read where the file's scopes
// prove it, has a `references` edge from the symbol that owns the read. A table is the reader of the
// functions it holds, so `symbol`, `impact` and `dead` reach a function through the code that reads
// its table. A name a parameter, a `let` or a pattern binds hides the item. A read in a macro's
// input is one by its shape alone: a may edge, rule "macro-input", as a call there has.
// Each expectation is read off the page.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, deadCode, impact, lookupSymbol, openGraphDb } from "../../src/index.ts";

setDefaultTimeout(30_000);

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const CARGO_TOML = lines("[package]", 'name = "till"', 'version = "0.1.0"', 'edition = "2021"');

const FILE = "src/lib.rs";
const TILL = lines(
  "pub const RATE: u32 = 3;", //                                              1
  "static LIMIT: u32 = 9;", //                                                2
  "const FLOOR: u32 = 1;", //                                                 3
  "const SPARE: u32 = 0;", //                                                 4
  "", //                                                                      5
  "fn double(n: u32) -> u32 {", //                                            6
  "    n * 2", //                                                             7
  "}", //                                                                     8
  "fn hook_a() {}", //                                                        9
  "fn hook_b() {}", //                                                        10
  "fn hook_c() {}", //                                                        11
  "fn lost() {}", //                                                          12
  "static HOOKS: &[fn()] = &[hook_a, hook_b];", //                            13
  "", //                                                                      14
  "pub fn price(n: u32) -> u32 {", //                                         15
  "    if n > LIMIT {", //                                                    16
  "        return LIMIT * RATE;", //                                          17
  "    }", //                                                                 18
  "    n * RATE", //                                                          19
  "}", //                                                                     20
  "pub fn each(xs: &[u32]) -> Vec<u32> {", //                                 21
  "    xs.iter().copied().map(double).collect()", //                          22
  "}", //                                                                     23
  "pub fn run() {", //                                                        24
  "    for hook in HOOKS {", //                                               25
  "        hook();", //                                                       26
  "    }", //                                                                 27
  "}", //                                                                     28
  "pub fn parameter(RATE: u32) -> u32 {", //                                  29
  "    RATE + 1", //                                                          30
  "}", //                                                                     31
  "pub fn local() -> u32 {", //                                               32
  "    let LIMIT = 2;", //                                                    33
  "    LIMIT", //                                                             34
  "}", //                                                                     35
  "pub fn arm(x: Option<u32>) -> u32 {", //                                   36
  "    match x {", //                                                         37
  "        Some(double) => double,", //                                       38
  "        None => 0,", //                                                    39
  "    }", //                                                                 40
  "}", //                                                                     41
  "pub fn condition(x: Option<u32>) -> u32 {", //                             42
  "    if let Some(RATE) = x {", //                                           43
  "        return RATE;", //                                                  44
  "    }", //                                                                 45
  "    0", //                                                                 46
  "}", //                                                                     47
  "pub fn looped(xs: &[u32]) -> u32 {", //                                    48
  "    let mut n = 0;", //                                                    49
  "    for LIMIT in xs {", //                                                 50
  "        n += LIMIT;", //                                                   51
  "    }", //                                                                 52
  "    n", //                                                                 53
  "}", //                                                                     54
  "pub fn closure(xs: &[u32]) -> u32 {", //                                   55
  "    xs.iter().map(|double| double + 1).sum()", //                          56
  "}", //                                                                     57
  "pub fn printed() -> String {", //                                          58
  '    format!("{} {:?}", FLOOR, vec![hook_c as fn()].len())', //             59
  "}", //                                                                     60
  "pub mod shop {", //                                                        61
  "    const FEE: u32 = 1;", //                                               62
  "    pub fn charge(n: u32) -> u32 {", //                                    63
  "        n + FEE", //                                                       64
  "    }", //                                                                 65
  "}", //                                                                     66
);

let project: string;
let db: Database;
const LAYER = "b";

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-rust-value-reads-")));
  git(project, "init", "-q", "-b", "main");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, "Cargo.toml": CARGO_TOML, [FILE]: TILL });
  db = openGraphDb(project, null);
  await buildLayer(db, project, sha, LAYER, { force: true, strategy: "name-based" });
}, 120_000);

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

/** The `references` edges of the layer, as `reader -> target`, in the order written. */
function reads(): string[] {
  const rows = db
    .query(
      `SELECT s.qualified_name AS reader, d.qualified_name AS target, e.call_state AS state FROM edges e
         JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.kind = 'references' ORDER BY e.line, e.pos`,
    )
    .all(LAYER) as { reader: string; target: string | null; state: string | null }[];
  // A read is no call: it has no call state, and none is stored without its target.
  expect(rows.filter((r) => r.state !== null || r.target === null)).toEqual([]);
  return rows.map((r) => `${r.reader} -> ${r.target}`);
}

/** The may edges of the layer, as `line reader -> target kind rule candidates`. */
const mayEdges = (): string[] =>
  (
    db
      .query(
        `SELECT m.line, s.qualified_name AS reader, d.qualified_name AS target, m.kind, m.rule, m.candidates FROM may_edges m
           JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id WHERE m.layer = ? ORDER BY m.line, m.pos`,
      )
      .all(LAYER) as { line: number; reader: string; target: string; kind: string; rule: string; candidates: number }[]
  ).map((m) => `${m.line} ${m.reader} -> ${m.target} ${m.kind} ${m.rule} ${m.candidates}`);

const callersOf = (name: string): string[] =>
  lookupSymbol(db, LAYER, name)
    .cards[0]!.callers.map((c) => c.qualifiedName)
    .toSorted();

const impactOf = (name: string) => (impact(db, LAYER, name) as Extract<ReturnType<typeof impact>, { callers: unknown }>).callers;

describe("name-based resolution for Rust: a name read as a value", () => {
  test("a function that reads a const or a static of its file, or passes a function of it as a value, references it once", () => {
    expect(reads()).toEqual([
      "HOOKS -> hook_a",
      "HOOKS -> hook_b",
      // `LIMIT` is read on lines 16 and 17, `RATE` on 17 and 19: one edge each.
      "price -> LIMIT",
      "price -> RATE",
      "each -> double",
      "run -> HOOKS",
      "shop.charge -> shop.FEE",
    ]);
  });

  test("`symbol` on the value lists its reader", () => {
    expect(callersOf("RATE")).toEqual(["price"]);
    expect(callersOf("LIMIT")).toEqual(["price"]);
    expect(callersOf("double")).toEqual(["each"]);
    expect(callersOf("HOOKS")).toEqual(["run"]);
    expect(callersOf("shop.FEE")).toEqual(["shop.charge"]);
    expect(callersOf("SPARE")).toEqual([]);
  });

  test("`impact` reaches the reader, and from a function held in a table the code that reads the table", () => {
    expect(impactOf("RATE").map((c) => [c.qualifiedName, c.depth])).toEqual([["price", 1]]);
    expect(impactOf("double").map((c) => [c.qualifiedName, c.depth])).toEqual([["each", 1]]);
    expect(impactOf("hook_a").map((c) => [c.qualifiedName, c.depth, c.held ?? null])).toEqual([
      ["HOOKS", 1, null],
      ["run", 2, "held in HOOKS, referenced by run"],
    ]);
  });

  test("a name a parameter, a `let`, a match arm, an `if let`, a `for` or a closure's parameter binds makes no edge", () => {
    const readers = reads().map((r) => r.split(" -> ")[0]);
    for (const name of ["parameter", "local", "arm", "condition", "looped", "closure", "callback of `map`"]) expect(readers).not.toContain(name);
  });

  test("a read in a macro's input is a may edge to what the file's scopes give, once, and no must edge", () => {
    expect(mayEdges()).toEqual([`59 printed -> FLOOR references macro-input 1`, `59 printed -> hook_c references macro-input 1`]);
    expect(reads().filter((r) => r.startsWith("printed "))).toEqual([]);
  });

  test("`dead` lists no function held in a table, passed as a value or read in a macro's input, and still lists one nothing names", () => {
    const rows = deadCode(db, LAYER, { kind: "function", limit: 200 }).rows;
    const listed = rows.map((r) => r.qualifiedName);
    for (const name of ["hook_a", "hook_b", "hook_c", "double"]) expect(listed).not.toContain(name);
    expect(rows.filter((r) => r.category === "unused").map((r) => r.qualifiedName)).toContain("lost");
  });

  test("no other kind of edge is made of a read", () => {
    const kinds = db.query("SELECT kind, count(*) AS n FROM edges WHERE layer = ? AND kind <> 'references' GROUP BY kind ORDER BY kind").all(LAYER) as { kind: string; n: number }[];
    // The calls written as code: `copied`, `iter`, `map`, `collect` (22), `hook` (26), `iter`, `map`, `sum` (56), `len` (59).
    expect(kinds).toEqual([{ kind: "calls", n: 9 }]);
  });
});
