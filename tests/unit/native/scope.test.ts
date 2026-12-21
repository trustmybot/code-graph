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
    ];
    for (const result of areas) if ("reason" in result) throw new Error(result.reason);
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
    expect(viaOf(result, "tests/price.test.ts")).toBeUndefined();
    expect(viaOf(result, "src/core/checkout.ts")).toEqual(["caller:price", "import:price"]);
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
