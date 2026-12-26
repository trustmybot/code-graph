// A symbol its own language marks as a test is test code with nothing set up (CODE_GRAPH.md, "The
// language's own mark"), Rust first: on a made-up crate, the tests of a function are the marked tests
// that call it, in tests-for, on its card, in a diff and for a caller file; a test is no production
// caller; a function only tests call is test-only; and a placement by name overrides the mark both
// ways, which an area given to a path does not. In a test file, no placement does. The calls into another file need the real
// rust-analyzer, and fail without one when CODE_GRAPH_REQUIRE_RUST_ANALYZER is set.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { commitFiles, gitRepo, RECORD_IGNORE } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";
import {
  type Actor,
  BASE_LAYER,
  buildLayer,
  callerFilesOf,
  deadCode,
  EXTRACTOR_VERSION,
  find,
  getConcept,
  GRAPH_SCHEMA_VERSION,
  lanesOfSymbols,
  layerRow,
  listAreas,
  lookupSymbol,
  openGraphDb,
  removeArea,
  type SymbolCard,
  testsFor,
  upsertArea,
  upsertConcept,
} from "../../src/index.ts";
import { runCli } from "./rust-cli.ts";

setDefaultTimeout(60_000);

const HAS_RUST_ANALYZER = spawnSync("rust-analyzer", ["--version"]).status === 0;
const REQUIRED = (process.env.CODE_GRAPH_REQUIRE_RUST_ANALYZER ?? "") !== "";
if (!HAS_RUST_ANALYZER && !REQUIRED) console.warn("skipped: the tests of rust-test-marks.test.ts that need rust-analyzer: none on PATH");

const ACTOR: Actor = { kind: "human" };
const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const MONEY = "src/money.rs";
const STOCK = "src/stock.rs";

const FILES: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "Cargo.toml": lines("[package]", 'name = "shop"', 'version = "0.1.0"', 'edition = "2021"'),
  "src/lib.rs": lines("pub mod money;", "pub mod stock;"),
  [MONEY]: lines(
    "pub fn round(n: u32) -> u32 { n }",
    "pub fn total() -> u32 { round(1) }",
    "fn only_tested() -> u32 { 3 }",
    "fn never() -> u32 { 4 }",
    "#[cfg(not(test))]",
    "fn live() -> u32 { live_rate() }",
    "fn live_rate() -> u32 { 5 }",
    '#[cfg(any(test, feature = "demo"))]',
    "fn demo() -> u32 { demo_rate() }",
    "fn demo_rate() -> u32 { 6 }",
    "#[test]",
    "fn rounds() { let n = round(2); let m = only_tested(); drop((n, m)); }",
    "#[tokio::test]",
    "async fn totals() { let n = total(); drop(n); }",
    "#[cfg(test)]",
    "mod checks {",
    "    fn sample() -> u32 { 7 }",
    "    #[test]",
    "    fn samples() { let n = sample(); drop(n); }",
    "}",
    // Not a mark: the name alone.
    "mod tests {",
    "    fn helper() -> u32 { 8 }",
    "    fn uses_helper() -> u32 { helper() }",
    "}",
    "#[cfg(test)]",
    "fn clock() -> u32 { frozen() }",
    "#[cfg(not(test))]",
    "fn clock() -> u32 { ticking() }",
    "fn frozen() -> u32 { 9 }",
    "fn ticking() -> u32 { 10 }",
  ),
  [STOCK]: lines(
    "use crate::money::total;",
    "pub fn worth() -> u32 { total() }",
    "#[test]",
    "fn totals_from_here() { let n = total(); drop(n); }",
  ),
};

let scratch: string;
let repo: string;
let commit: string;
let db: Database;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-rust-marks-")));
  repo = path.join(scratch, "shop");
  commit = gitRepo(repo, FILES);
  db = openGraphDb(repo);
  await buildLayer(db, repo, commit, BASE_LAYER, { strategy: "name-based" });
});

afterAll(() => {
  db?.close();
  rmSync(scratch, { recursive: true, force: true });
});

const card = (name: string, file = MONEY): SymbolCard => {
  const { cards } = lookupSymbol(db, BASE_LAYER, name, file);
  expect(cards.length).toBe(1);
  return cards[0]!;
};
const laneOf = (qualifiedName: string): string => lanesOfSymbols(db, BASE_LAYER, [{ path: MONEY, qualifiedName }])[0]!;
const testsOf = (name: string): string[] => testsFor(db, BASE_LAYER, [`${MONEY}#${name}`]).tests.map((t) => t.test);
const deadNames = (category: "unused" | "test-only"): string[] => deadCode(db, BASE_LAYER, { category }).rows.map((row) => row.qualifiedName);

/** Runs `body` with `area` written, and takes the area out again. */
function withArea(area: { name: string; include?: string[]; symbols?: string[] }, body: () => void): void {
  const symbols = (area.symbols ?? []).map((qualifiedName) => ({ path: MONEY, qualifiedName }));
  const written = upsertArea(db, ACTOR, { name: area.name, purpose: "a part of the shop", include: area.include ?? [], exclude: [], symbols }, commit);
  expect(written).toHaveProperty("area");
  try {
    body();
  } finally {
    // The built-in area cannot be removed, nor written with nothing to hold.
    if (area.name === "tests") db.run("DELETE FROM area_placements");
    else removeArea(db, area.name);
  }
}

describe("a Rust test inside a production file, with nothing set up", () => {
  test("is a test of what it calls, in tests-for and on the card, and through a production caller", () => {
    expect(testsOf("only_tested")).toEqual([`${MONEY}#rounds`]);
    expect(testsOf("round")).toEqual([`${MONEY}#rounds`, `${MONEY}#totals`, `${STOCK}#totals_from_here`]);
    expect(card("round").tests).toEqual([`${MONEY}#rounds`, `${MONEY}#totals`, `${STOCK}#totals_from_here`]);
    expect(card("total").tests).toEqual([`${MONEY}#totals`, `${STOCK}#totals_from_here`]);
  });

  test("a function only tests call is test-only, one nothing calls is unused, and a test and its helper are in no list", () => {
    // `total` is not: production code in stock.rs calls it.
    expect(deadNames("test-only").sort()).toEqual(["frozen", "only_tested"]);
    const unused = deadNames("unused");
    expect(unused).toContain("never");
    for (const name of ["rounds", "totals", "checks.sample", "checks.samples"]) expect(unused).not.toContain(name);
  });

  test("a helper under cfg(test) is test code on its card and in find; the file and a module only named tests are not", () => {
    expect(card("checks.sample").codeType).toBe("test");
    expect(card("checks").codeType).toBe("test");
    expect(find(db, BASE_LAYER, "samples").find((hit) => hit.kind === "symbol")).toMatchObject({ qualifiedName: "checks.samples", codeType: "test" });
    expect(card(MONEY, undefined).codeType).toBe("product");
    expect(card("tests.helper").codeType).toBe("product");
    expect(testsOf("tests.helper")).toEqual([]);
  });

  test("cfg(not(test)) and cfg(any(test, feature)) mark nothing", () => {
    expect([laneOf("live"), laneOf("demo")]).toEqual(["product", "product"]);
    expect([testsOf("live_rate"), testsOf("demo_rate")]).toEqual([[], []]);
    expect(deadNames("test-only")).not.toContain("demo_rate");
  });

  test("of two functions of one name, each goes by its own mark", () => {
    const lanes = lookupSymbol(db, BASE_LAYER, "clock", MONEY).cards.map((c) => [c.symbol.startLine, c.codeType]);
    expect(lanes).toEqual([[25, "test"], [27, "product"]]);
    expect([testsOf("frozen"), testsOf("ticking")]).toEqual([[`${MONEY}#clock`], []]);
    expect(laneOf("clock")).toBe("product");
  });

  test("a caller file names the tests inside it, of the calling code and of the symbol itself", () => {
    const id = (name: string) => (db.query("SELECT id FROM symbols WHERE layer = ? AND path = ? AND qualified_name = ?").get(BASE_LAYER, MONEY, name) as { id: number }).id;
    const files = callerFilesOf(db, BASE_LAYER, [id("round"), id("live_rate")], new Set());
    expect(files.get(id("round"))).toEqual([{ path: MONEY, tests: [`${MONEY}#rounds`, `${MONEY}#totals`, `${STOCK}#totals_from_here`] }]);
    expect(files.get(id("live_rate"))).toEqual([{ path: MONEY, tests: [] }]);
  });
});

describe("who decides", () => {
  test("a placement by name in another area makes a marked test production code, its helpers with it", () => {
    withArea({ name: "billing", symbols: ["checks", "rounds"] }, () => {
      expect([laneOf("checks"), laneOf("checks.sample"), laneOf("rounds"), laneOf("totals")]).toEqual(["product", "product", "product", "test"]);
      expect(testsOf("only_tested")).toEqual([]);
      expect(deadNames("test-only")).not.toContain("only_tested");
    });
    expect(laneOf("rounds")).toBe("test");
  });

  test("a placement by name in tests makes an unmarked function test code", () => {
    withArea({ name: "tests", symbols: ["tests"] }, () => {
      expect(laneOf("tests.helper")).toBe("test");
      expect(testsOf("tests.helper")).toEqual([`${MONEY}#tests.uses_helper`]);
    });
    expect(laneOf("tests.helper")).toBe("product");
  });

  test("an area given to a path does not undo the mark", () => {
    withArea({ name: "core", include: ["src/**"] }, () => {
      expect(card("rounds")).toMatchObject({ areas: ["core"], codeType: "test" });
      expect(testsOf("only_tested")).toEqual([`${MONEY}#rounds`]);
    });
  });
});

test("a helper in a test file placed by name in another area stays test code, on its card, in tests-for, the dead-code list and diff", async () => {
  const TILL = "tests/till.rs";
  const till = (float: number): string =>
    lines(`fn opening() -> u32 { ${float} }`, "fn open_till() -> u32 { opening() }", "#[test]", "fn opens() { let n = opening(); drop(n); }");
  const shop = path.join(scratch, "till");
  const first = gitRepo(shop, { ...FILES, [TILL]: till(1) });
  const graph = openGraphDb(shop);
  try {
    await buildLayer(graph, shop, first, BASE_LAYER, { strategy: "name-based" });
    const symbols = ["open_till", "opens"].map((qualifiedName) => ({ path: TILL, qualifiedName }));
    expect(upsertArea(graph, ACTOR, { name: "billing", purpose: "the till", include: [], exclude: [], symbols }, first)).toHaveProperty("area");
    for (const name of ["open_till", "opens"]) {
      const placed = lookupSymbol(graph, BASE_LAYER, name, TILL).cards[0]!;
      expect(placed.areas).toContain("billing");
      expect(placed.codeType).toBe("test");
    }
    expect(testsFor(graph, BASE_LAYER, [`${TILL}#opening`]).tests.map((t) => t.test)).toEqual([TILL]);
    const dead = (["unused", "test-only"] as const).flatMap((category) => deadCode(graph, BASE_LAYER, { category }).rows);
    expect(dead.filter((row) => row.path === TILL)).toEqual([]);
  } finally {
    graph.close();
  }
  commitFiles(shop, { [TILL]: till(2) }, "second");
  const out: string[] = [];
  expect(await runCli(["diff", "--strategy", "name-based", "--json", first, "HEAD"], { out: (t) => out.push(t), err: () => {}, cwd: shop })).toBe(0);
  const { changed } = JSON.parse(out.join("\n")) as { changed: { items: { base: { qualifiedName: string }; callers: { items: unknown[] }; testCallers: { items: { qualifiedName: string }[] }; tests: { items: string[] } }[] } };
  const opening = changed.items.find((item) => item.base.qualifiedName === "opening")!;
  expect(opening.callers.items).toEqual([]);
  expect(opening.testCallers.items.map((caller) => caller.qualifiedName).sort()).toEqual(["open_till", "opens"]);
  expect(opening.tests.items).toEqual([TILL]);
});

test("a graph of schema 28 gains the column, keeps its areas and concepts, and has its layers rebuilt", async () => {
  const old = path.join(scratch, "old");
  const sha = gitRepo(old, FILES);
  const before = openGraphDb(old);
  await buildLayer(before, old, sha, BASE_LAYER, { strategy: "name-based" });
  upsertArea(before, ACTOR, { name: "core", purpose: "the shop", include: ["src/**"], exclude: [], symbols: [{ path: MONEY, qualifiedName: "checks" }] }, sha);
  upsertConcept(before, ACTOR, { name: "rounding", kind: "rule", body: "Money is rounded once.", anchors: [{ path: MONEY, qualifiedName: "round" }] }, { repoDir: old, commit: sha });
  const declared = (graph: Database) => ({ areas: listAreas(graph), placed: graph.query("SELECT * FROM area_placements").all(), concept: getConcept(graph, "rounding") });
  const kept = declared(before);
  expect(kept.concept).toMatchObject({ name: "rounding" });
  before.run("ALTER TABLE symbols DROP COLUMN marked_test");
  before.run("ALTER TABLE symbols DROP COLUMN body_hash");
  before.run("ALTER TABLE symbols DROP COLUMN default_export");
  before.run("PRAGMA user_version = 28");
  before.close();
  const upgraded = openGraphDb(old);
  try {
    expect(upgraded.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
    expect(declared(upgraded)).toEqual(kept);
    expect(layerRow(upgraded, BASE_LAYER)).toMatchObject({ commit_sha: sha, extractor: 0 });
    await buildLayer(upgraded, old, sha, BASE_LAYER, { strategy: "name-based" });
    expect(layerRow(upgraded, BASE_LAYER)).toMatchObject({ extractor: EXTRACTOR_VERSION });
    expect(declared(upgraded).placed).toEqual(kept.placed);
    const marked = upgraded.query("SELECT qualified_name AS name FROM symbols WHERE layer = ? AND path = ? AND marked_test = 1 ORDER BY start_line").all(BASE_LAYER, MONEY);
    expect(marked.map((row) => (row as { name: string }).name)).toEqual(["rounds", "totals", "checks", "checks.sample", "checks.samples", "clock"]);
  } finally {
    upgraded.close();
  }
});

describe("a file a `mod` line loads in a test build alone", () => {
  const UTIL = "src/testutil.rs";
  const DEEP = "src/testutil/deep.rs";
  const CRATE: Record<string, string> = {
    ".gitignore": RECORD_IGNORE,
    "Cargo.toml": FILES["Cargo.toml"]!,
    "src/lib.rs": lines("mod shop;", "#[cfg(test)]", "mod testutil;"),
    "src/shop.rs": lines("pub fn price() -> u32 { 1 }", "pub fn priced() -> u32 { crate::shop::price() }"),
    [UTIL]: lines(
      "mod deep;",
      "pub struct Fake { pub size: u32 }",
      "impl Fake { pub fn new() -> Fake { let n = crate::shop::price(); Fake { size: n } } }",
      "#[test]",
      "fn makes() { deep::sample(); }",
    ),
    [DEEP]: lines("pub fn sample() -> u32 { 2 }"),
  };
  const PUBLIC = CRATE["src/lib.rs"]!.replace("#[cfg(test)]\n", "");
  const HELPERS = [`${UTIL}#Fake`, `${UTIL}#Fake.new`, `${UTIL}#Fake.size`, `${UTIL}#makes`, `${DEEP}#sample`].sort();
  const marked = (graph: Database): string[] =>
    (graph.query("SELECT path || '#' || qualified_name AS name FROM symbols WHERE layer = ? AND marked_test = 1").all(BASE_LAYER) as { name: string }[]).map((row) => row.name).sort();

  test("has each of its symbols marked, and so have the files below it, in tests-for and the dead-code list too", async () => {
    const dir = path.join(scratch, "loaded");
    const sha = gitRepo(dir, CRATE);
    const graph = openGraphDb(dir);
    try {
      await buildLayer(graph, dir, sha, BASE_LAYER, { strategy: "name-based" });
      expect(marked(graph)).toEqual(HELPERS);
      expect(lookupSymbol(graph, BASE_LAYER, "Fake.new", UTIL).cards[0]!.codeType).toBe("test");
      expect(testsFor(graph, BASE_LAYER, ["src/shop.rs#price"]).tests.map((t) => t.test)).toEqual([`${UTIL}#Fake.new`]);
      const dead = (["unused", "test-only"] as const).flatMap((category) => deadCode(graph, BASE_LAYER, { category }).rows);
      expect(dead.filter((row) => row.path !== "src/shop.rs")).toEqual([]);
    } finally {
      graph.close();
    }
  });

  test("follows the declaring file when that alone changes, as a full build gives it", async () => {
    const dir = path.join(scratch, "followed");
    const shas = [gitRepo(dir, CRATE), commitFiles(dir, { "src/lib.rs": PUBLIC }, "public"), commitFiles(dir, { "src/lib.rs": CRATE["src/lib.rs"]! }, "tests again")];
    const graph = openGraphDb(dir);
    try {
      for (const [at, expected] of [HELPERS, [`${UTIL}#makes`], HELPERS].entries()) {
        await buildLayer(graph, dir, shas[at]!, BASE_LAYER, { strategy: "name-based" });
        expect(marked(graph)).toEqual(expected);
      }
    } finally {
      graph.close();
    }
  });

  test.skipIf(!HAS_RUST_ANALYZER)("is marked in a type-based build as in a name-based one", async () => {
    setEnv("CARGO_HOME", path.join(scratch, "cargo-home"));
    const dir = path.join(scratch, "loaded-typed");
    const sha = gitRepo(dir, CRATE);
    const graph = openGraphDb(dir);
    try {
      await buildLayer(graph, dir, sha, BASE_LAYER, { strategy: "type-based" });
      expect(marked(graph)).toEqual(HELPERS);
    } finally {
      graph.close();
      restoreEnv();
    }
  });
});

test("rust-analyzer is on PATH when CODE_GRAPH_REQUIRE_RUST_ANALYZER is set", () => {
  expect(HAS_RUST_ANALYZER || !REQUIRED).toBe(true);
});

describe.skipIf(!HAS_RUST_ANALYZER)("a test in another file of the crate", () => {
  test("is a test of what it calls, in tests-for, on the card and in diff, where it is no production caller", async () => {
    // An empty Cargo home of the test's own: nothing is fetched, and nothing is needed.
    setEnv("CARGO_HOME", path.join(scratch, "cargo-home"));
    try {
      const typed = path.join(scratch, "typed");
      const base = gitRepo(typed, FILES);
      commitFiles(typed, { [MONEY]: FILES[MONEY]!.replace("{ round(1) }", "{ round(1) + 1 }") }, "second");
      const out: string[] = [];
      const err: string[] = [];
      expect(await runCli(["diff", base, "HEAD", "--json"], { out: (t) => out.push(t), err: (t) => err.push(t), cwd: typed })).toBe(0);
      const { changed } = JSON.parse(out.join("\n")) as { changed: { items: Record<string, unknown>[] } };
      const names = (list: unknown): string[] => (list as { items: { qualifiedName: string }[] }).items.map((c) => c.qualifiedName);
      const total = changed.items.find((c) => (c.base as { qualifiedName?: string } | undefined)?.qualifiedName === "total" || (c as { qualifiedName?: string }).qualifiedName === "total")!;
      expect(names(total.callers)).toEqual(["worth"]);
      expect(names(total.testCallers).sort()).toEqual(["totals", "totals_from_here"]);
      expect((total.tests as { items: string[] }).items.sort()).toEqual([`${MONEY}#totals`, `${STOCK}#totals_from_here`]);

      expect(await runCli(["index"], { out: () => {}, err: () => {}, cwd: typed })).toBe(0);
      const graph = openGraphDb(typed);
      try {
        const expected = [`${MONEY}#totals`, `${STOCK}#totals_from_here`];
        expect(testsFor(graph, MAIN_LAYER, [`${MONEY}#total`]).tests.map((t) => t.test).sort()).toEqual(expected);
        expect(lookupSymbol(graph, MAIN_LAYER, "total", MONEY).cards[0]!.tests.sort()).toEqual(expected);
      } finally {
        graph.close();
      }
    } finally {
      restoreEnv();
    }
  });
});
