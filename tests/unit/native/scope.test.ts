// scope from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read side"): each scope answers
// exactly what scope in the deleted src/lookups.ts answered on the same graph.db and layer, its filter
// built as the deleted src/mcp/tools.ts built it; those answers are frozen in
// tests/fixtures/expected/unit/native/scope.json (tests/lib/frozen.ts). Areas and concepts are written
// with the package's API. Each test also asserts the case it claims is in the answer, so no parity passes on
// an empty scope. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, openGraphDb, type ScopeResult, upsertArea, upsertConcept } from "../../../src/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { type ScopeOptions, scopeNative } from "../../../src/native/index.ts";
import { git } from "../../lib/git.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";
import { ensureNativeAddon } from "./parity.ts";

type ScopeFile = ScopeResult["files"][number];

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const HUMAN: Actor = { kind: "human" };
const frozen = frozenAnswers(import.meta.path);
/** The most defining files a table brings into a scope (TABLE_DEFINERS_MAX of the deleted src/lookups.ts). */
const TABLE_DEFINERS_MAX = 5;
const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const lines = (...l: string[]) => [...l, ""].join("\n");
const pad = (i: number) => String(i).padStart(2, "0");
/** More symbols of one name than an anchor widens. */
const HANDLERS = 12;
/** More files creating one table than a scope brings in. */
const MIGRATIONS = TABLE_DEFINERS_MAX + 3;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "README.md": "# Fixture\n\nPrices and handlers.\n",
  // A function with a caller, an importer in a test, and a concept on its file.
  "src/core/price.ts": lines("export function round(n: number): number { return n; }", "export function price(n: number): number { return round(n); }"),
  "src/core/checkout.ts": lines('import { price } from "./price";', "export function checkout(): number { return price(2); }"),
  "tests/price.test.ts": lines('import { price } from "../src/core/price";', "price(3);"),
  // Many symbols of one name, each imported and called by its own file.
  ...Object.fromEntries(Array.from({ length: HANDLERS }, (_, i) => [`src/handlers/h${pad(i)}.ts`, `export function handle(): number { return ${i}; }\n`])),
  ...Object.fromEntries(
    Array.from({ length: HANDLERS }, (_, i) => [`src/callers/c${pad(i)}.ts`, lines(`import { handle } from "../handlers/h${pad(i)}";`, `export function call${pad(i)}(): number { return handle(); }`)]),
  ),
  // A table read by a seed and created in more files than a scope brings in.
  ...Object.fromEntries(Array.from({ length: MIGRATIONS }, (_, i) => [`migrations/${String(i).padStart(3, "0")}.sql`, "CREATE TABLE IF NOT EXISTS events (id INTEGER);\n"])),
  "src/events.ts": lines("declare const db: { query(s: string): unknown };", "export function readEvents() {", '  return db.query("SELECT id FROM events");', "}"),
  // Callers of one function whose paths differ in case, so their weights tie.
  "src/case/fruit.ts": "export function fruit(): number { return 1; }\n",
  "src/case/apple.ts": lines('import { fruit } from "./fruit";', "export function apple(): number { return fruit(); }"),
  "src/case/Banana.ts": lines('import { fruit } from "./fruit";', "export function banana(): number { return fruit(); }"),
  "src/case/cherry.ts": lines('import { fruit } from "./fruit";', "export function cherry(): number { return fruit(); }"),
  // Files of one name in different folders, for an anchor naming a path none of them is at.
  "src/dashboard/record/queries.ts": "export function loadRecords(): number { return 1; }\n",
  "src/queries.ts": "export function srcQueries(): number { return 2; }\n",
  "lib/queries.ts": "export function libQueries(): number { return 3; }\n",
  // A function used in its own area and outside it, by product code and by tests.
  "src/ledger/balance.ts": "export function balance(): number { return 1; }\n",
  "src/ledger/entry.ts": lines('import { balance } from "./balance";', "export function entry(): number { return balance(); }"),
  "src/report/print.ts": lines('import { balance } from "../ledger/balance";', "export function print(): number { return balance(); }"),
  "tests/balance.test.ts": lines('import { balance } from "../src/ledger/balance";', "balance();"),
  "tests/entry.test.ts": lines('import { entry } from "../src/ledger/entry";', "entry();"),
  // A table only test code creates: in a fixture that tests nothing, and in a test of the function that writes it.
  "src/ledger/audit.ts": lines("declare const db: { query(s: string): unknown };", "export function audit() {", '  return db.query("INSERT INTO audits (id) VALUES (1)");', "}"),
  "tests/audits.sql": "CREATE TABLE audits (id INTEGER);\n",
  "tests/audit.test.ts": lines('import { audit } from "../src/ledger/audit";', "declare const db: { query(s: string): unknown };", "export function setUp() {", '  db.query("CREATE TABLE audits (id INTEGER)");', "  audit();", "}"),
  // A product file whose own test calls a function of another file.
  "crate/Cargo.toml": lines("[package]", 'name = "rates"', 'version = "0.1.0"', 'edition = "2021"'),
  "crate/src/lib.rs": lines("pub mod rate;", "pub mod tax;"),
  "crate/src/rate.rs": lines("pub fn base_rate() -> u32 {", "    1", "}"),
  "crate/src/tax.rs": lines("pub fn tax() -> u32 {", "    2", "}", "", "#[cfg(test)]", "mod tests {", "    #[test]", "    fn adds_the_rate() {", "        let rate = crate::rate::base_rate();", "        assert_eq!(rate, 1);", "    }", "}"),
  // A product file whose check a placement by name, and not its language, makes test code.
  "src/ship/rate.ts": lines("export function shipRate(): number { return 1; }"),
  "src/ship/zone.ts": lines('import { shipRate } from "./rate";', "export function zone(): number { return 2; }", "export function checkShipRate(): boolean { return shipRate() === 1; }"),
};

let project: string;
let store: Store;
let dbFile: string;

beforeAll(async () => {
  ensureNativeAddon();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-scope-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FILES)) {
    const full = path.join(project, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "fixture");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  writeSetting(store, HUMAN, "branching_strategy", "feature-branch");
  writeSetting(store, HUMAN, "checks", ["true"]);
  await indexProject(project, store, { rebuild: false });
  dbFile = graphDbPath(project);
  const commit = git(project, "rev-parse", "HEAD");
  const db = openGraphDb(project);
  try {
    const areas = [
      upsertArea(db, HUMAN, { name: "core", purpose: "Prices.", include: ["src/core/**"], exclude: [] }, commit),
      upsertArea(db, HUMAN, { name: "handlers", purpose: "Handlers.", include: ["src/handlers/**"], exclude: [] }, commit),
      upsertArea(db, HUMAN, { name: "callers", purpose: "Callers.", include: ["src/callers/**"], exclude: [] }, commit),
      upsertArea(db, HUMAN, { name: "ledger", purpose: "The ledger.", include: ["src/ledger/**"], exclude: [] }, commit),
      upsertArea(db, HUMAN, { name: "rates", purpose: "Rates.", include: ["crate/src/rate.rs"], exclude: [] }, commit),
      upsertArea(db, HUMAN, { name: "ship", purpose: "Shipping.", include: ["src/ship/**"], exclude: [] }, commit),
    ];
    const tests = upsertArea(db, HUMAN, { name: "tests", purpose: "Tests.", include: [], exclude: [], symbols: [{ path: "src/ship/zone.ts", qualifiedName: "checkShipRate" }] }, commit);
    for (const result of [...areas, tests]) if ("reason" in result) throw new Error(result.reason);
    const concept = upsertConcept(db, PLANNER, { name: "pricing", kind: "rule", body: "Prices are rounded.", anchors: [{ path: "src/core/price.ts", qualifiedName: "price" }] }, { repoDir: project, commit });
    if (concept.concept === null) throw new Error(`concept not written: ${concept.missing.join(", ")}`);
  } finally {
    db.close();
  }
}, 600_000);

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

/** Asserts scopeNative answers what scope answered for `options`, with the filter of its areas, and returns the scope. */
function scopeParity(options: Partial<ScopeOptions>): ScopeResult {
  const { objective = "", anchors = [], k, area, skip } = options;
  return frozen.expect(`scope ${JSON.stringify(options)}`, scopeNative(dbFile, BASE_LAYER, { objective, anchors, k, area, skip }));
}

const all = (result: ScopeResult): ScopeFile[] => [...result.files, ...result.tests];
const viaOf = (result: ScopeResult, file: string): string[] | undefined => all(result).find((f) => f.path === file)?.via;
const withVia = (result: ScopeResult, via: string): string[] => all(result).flatMap((f) => (f.via.includes(via) ? [f.path] : []));

describe("scope from the Rust addon", () => {
  test("an objective alone: search hits, with at most 3 symbol hits widened", () => {
    const result = scopeParity({ objective: "handle" });
    expect(withVia(result, "search").length).toBeGreaterThan(3);
    // Each handler is imported by its own caller file, so the widened handlers count the importers.
    expect(withVia(result, "import:handle")).toHaveLength(3);
  });

  test("anchors alone: a file, a module, a symbol name, path#name and one that resolves to nothing", () => {
    const result = scopeParity({ anchors: ["README.md", "./src/core/checkout.ts", "fruit", "src/handlers/h01.ts#handle", " nothingHere "] });
    for (const file of ["README.md", "src/core/checkout.ts", "src/case/fruit.ts", "src/handlers/h01.ts"]) expect(viaOf(result, file)).toContain("anchor");
    expect(viaOf(result, "src/handlers/h00.ts")).toBeUndefined();
    expect(viaOf(result, "src/callers/c01.ts")).toEqual(["caller:handle", "import:handle"]);
    expect(result.unresolvedAnchors).toEqual([" nothingHere "]);
  });

  test("an anchor naming more symbols than it widens stops at ten", () => {
    const result = scopeParity({ anchors: ["handle"] });
    expect(withVia(result, "anchor")).toHaveLength(10);
  });

  test("an objective and anchors, with a test reached through the card", () => {
    const result = scopeParity({ objective: "checkout", anchors: ["price"] });
    expect(viaOf(result, "tests/price.test.ts")).toContain("test:price");
    expect(result.draft.tests).toContain("tests/price.test.ts");
    expect(viaOf(result, "src/core/checkout.ts")).toEqual(expect.arrayContaining(["caller:price", "search"]));
  });

  test("a table the seeds only read brings in none of its defining files (#57)", () => {
    const result = scopeParity({ anchors: ["readEvents"] });
    expect(withVia(result, "defines:events")).toEqual([]);
  });

  test(`a table read by a seed and named by the objective brings in the first ${TABLE_DEFINERS_MAX} of its ${MIGRATIONS} defining files`, () => {
    const result = scopeParity({ objective: "events", anchors: ["readEvents"] });
    expect(withVia(result, "defines:events")).toHaveLength(TABLE_DEFINERS_MAX);
  });

  test("an old path whose file moved gets the files of its name, nearest its folder first; a typo gets the nearest names (#56)", () => {
    const result = scopeParity({ anchors: ["src/dashboard/queries.ts", "loadRecrds"] });
    expect(result.unresolvedAnchors).toEqual(["src/dashboard/queries.ts", "loadRecrds"]);
    expect(result.anchorSuggestions?.map((s) => [s.anchor, s.nearest.map((n) => `${n.kind} ${n.qualifiedName} ${n.path}`)])).toEqual([
      ["src/dashboard/queries.ts", ["file src/dashboard/record/queries.ts src/dashboard/record/queries.ts", "file src/queries.ts src/queries.ts", "file lib/queries.ts lib/queries.ts"]],
      ["loadRecrds", ["function loadRecords src/dashboard/record/queries.ts"]],
    ]);
    expect(all(result)).toEqual([]);
  });

  test("a scope whose anchors all resolve has no suggestions", () => {
    expect("anchorSuggestions" in scopeParity({ anchors: ["fruit"] })).toBe(false);
  });

  test("an area keeps an anchor outside it, and its defining files out", () => {
    const result = scopeParity({ anchors: ["readEvents", "price"], area: "core" });
    expect(viaOf(result, "src/events.ts")).toEqual(["anchor"]);
    expect(withVia(result, "defines:events")).toEqual([]);
    expect(viaOf(result, "src/core/checkout.ts")).toEqual(["caller:price", "import:price"]);
    expect(result.draft.tests).toEqual(["tests/price.test.ts"]);
  });

  test("an area chooses the product files an anchor brings in, and none of its tests (#193)", () => {
    const whole = scopeParity({ anchors: ["balance"] });
    expect(whole.draft.files).toEqual(["src/ledger/balance.ts", "src/ledger/entry.ts", "src/report/print.ts"]);
    expect(whole.draft.tests).toEqual(["tests/balance.test.ts", "tests/entry.test.ts"]);
    const kept = scopeParity({ anchors: ["balance"], area: "ledger" });
    expect(kept.draft.files).toEqual(["src/ledger/balance.ts", "src/ledger/entry.ts"]);
    expect(kept.tests).toEqual(whole.tests);
  });

  test("a test file in scope for another reason than a test is kept to the area, and a kept test keeps every reason (#193)", () => {
    const whole = scopeParity({ anchors: ["audit"] });
    expect(viaOf(whole, "tests/audits.sql")).toEqual(["defines:audits"]);
    expect(viaOf(whole, "tests/audit.test.ts")).toEqual(expect.arrayContaining(["defines:audits", "test:audit"]));
    const kept = scopeParity({ anchors: ["audit"], area: "ledger" });
    expect(kept.tests).toEqual(whole.tests.filter((f) => f.path === "tests/audit.test.ts"));
  });

  test("skipping the tests' area leaves the tests out, with and without an area to keep (#193)", () => {
    for (const area of [undefined, "ledger"]) {
      const result = scopeParity({ anchors: ["balance"], area, skip: ["tests"] });
      expect(result.tests).toEqual([]);
      expect(result.draft.files).toContain("src/ledger/entry.ts");
    }
  });

  test("a product file outside the area stays out, though a test written in it calls the anchor (#193)", () => {
    const whole = scopeParity({ anchors: ["base_rate"] });
    expect(whole.draft.files).toEqual(["crate/src/rate.rs", "crate/src/tax.rs"]);
    const kept = scopeParity({ anchors: ["base_rate"], area: "rates" });
    expect(all(kept).map((f) => f.path)).toEqual(["crate/src/rate.rs"]);
  });

  test("a test written in a product file is named with its file and symbol, whatever the area to keep (#195)", () => {
    for (const area of [undefined, "rates"]) {
      const result = scopeParity({ anchors: ["base_rate"], area });
      expect(result.productFileTests).toEqual([
        { test: "crate/src/tax.rs#tests.adds_the_rate", path: "crate/src/tax.rs", qualifiedName: "tests.adds_the_rate", via: ["test:base_rate"], areas: [] },
      ]);
      expect([result.tests, result.draft.tests]).toEqual([[], []]);
    }
  });

  test("so is a symbol of a product file placed in the tests area by name (#195)", () => {
    const result = scopeParity({ anchors: ["shipRate"] });
    expect(result.productFileTests?.map((t) => [t.test, t.areas])).toEqual([["src/ship/zone.ts#checkShipRate", ["tests", "ship"]]]);
  });

  test("an area to skip leaves out its tests in product files, and tests every one (#195)", () => {
    expect("productFileTests" in scopeParity({ anchors: ["base_rate"], skip: ["tests"] })).toBe(false);
    expect("productFileTests" in scopeParity({ anchors: ["shipRate"], skip: ["tests"] })).toBe(false);
    expect("productFileTests" in scopeParity({ anchors: ["base_rate"], skip: ["tests", "ledger"] })).toBe(false);
    expect("productFileTests" in scopeParity({ anchors: ["shipRate"], skip: ["ship"] })).toBe(false);
    expect(scopeParity({ anchors: ["base_rate"], skip: ["ledger"] }).productFileTests).toHaveLength(1);
  });

  test("a scope with no test in a product file has no such list", () => {
    expect("productFileTests" in scopeParity({ anchors: ["balance"] })).toBe(false);
  });

  test("skipped areas leave out what the anchors bring in, and the search's hits", () => {
    const result = scopeParity({ objective: "handle", anchors: ["src/handlers/h02.ts#handle"], skip: ["callers"] });
    expect(viaOf(result, "src/handlers/h02.ts")).toContain("anchor");
    expect(all(result).filter((f) => f.path.startsWith("src/callers/"))).toEqual([]);
    expect(withVia(result, "search").length).toBeGreaterThan(0);
  });

  test("an area the graph lacks is refused", () => {
    expect(() => scopeNative(dbFile, BASE_LAYER, { objective: "x", anchors: [], area: "nowhere" })).toThrow("no area nowhere");
  });

  test("a concept on a scoped file", () => {
    const result = scopeParity({ anchors: ["src/core/price.ts"] });
    expect(result.concepts).toEqual([{ name: "pricing", kind: "rule", status: "verified", statusReason: null }]);
  });

  test("a file anchor widens through its own symbols, as anchors naming them would (#59)", () => {
    const byFile = scopeParity({ anchors: ["src/core/price.ts"] });
    expect(viaOf(byFile, "src/core/checkout.ts")).toContain("caller:price");
    expect(viaOf(byFile, "tests/price.test.ts")).toContain("test:price");
    const bySymbols = scopeParity({ anchors: ["round", "price"] });
    expect(all(byFile).map((f) => f.path)).toEqual(expect.arrayContaining(all(bySymbols).map((f) => f.path)));
  });

  test("weight ties are broken by path, as localeCompare orders paths that differ in case", () => {
    const result = scopeParity({ anchors: ["fruit"] });
    const callers = result.files.filter((f) => f.via.join(" ") === "caller:fruit import:fruit").map((f) => f.path);
    // A byte order would put Banana first.
    expect(callers).toEqual(["src/case/apple.ts", "src/case/Banana.ts", "src/case/cherry.ts"]);
  });
});
