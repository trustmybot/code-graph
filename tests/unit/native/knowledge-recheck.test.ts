// The knowledge re-check a build runs after writing a commit, from the Rust addon (docs/RUST_MIGRATION.md,
// "Step 2: the build, by name"): recheckAreas, recheckConcepts and testFilesOf of the deleted src/knowledge,
// callsOf of the deleted src/build.ts and countsOf of the deleted src/lookups.ts. Each graph is built through
// the package's exports; the Rust re-check runs on a copy of it, and the rows of the area, placement and
// concept tables must then be the rows the TypeScript re-check left on a copy of the same graph, frozen in
// tests/fixtures/expected/unit/native/knowledge-recheck.json (tests/lib/frozen.ts, ids, commits and times
// named by stable-answer.ts). The marks are cleared on the copies first, so each re-check writes every one
// of them. This repo's own graph is built at OWN_COMMIT, the last commit with the TypeScript, so its answers
// stay the frozen ones; a clone without that commit reads it from its frozen bundle (frozen-commit.ts). Each test also
// asserts the case it is there for, so no parity passes on an empty table. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, buildLayer, type CallState, graphDbPath, openGraphDb, TESTS_AREA, upsertArea, upsertConcept } from "../../../src/index.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";
import { git } from "../../lib/git.ts";
import type { Actor } from "../../lib/workspace.ts";
import { FROZEN_COMMIT, FROZEN_REPO, frozenRepo } from "./frozen-commit.ts";
import { ensureNativeAddon } from "./parity.ts";
import { stableFrozen } from "./stable-answer.ts";
import { openSqlite } from "../../lib/graph-file.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

type RecheckAddon = {
  recheckAreas(dbFile: string, commit: string, program?: string): void;
  recheckConcepts(dbFile: string, repoDir: string, commit: string): void;
  testFilesOf(dbFile: string, paths: string[]): string[];
  callsOf(dbFile: string, layer: string): string;
  countsOf(rows: string): string;
  anchorsOf(markdown: string): string[];
  slugify(heading: string): string;
};

const addon = (): RecheckAddon => createRequire(import.meta.url)(nativeAddonPath()) as RecheckAddon;

const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const same = stableFrozen(import.meta.path);

/** The last commit of this repo with the TypeScript the answers were frozen from: its own graph is built there. */
const OWN_COMMIT = FROZEN_COMMIT;
/** Whether OWN_COMMIT can be read: from this clone, or from its frozen bundle (frozen-commit.ts). */
const HAS_OWN_COMMIT = FROZEN_REPO !== null;
const lines = (...l: string[]) => [...l, ""].join("\n");

let scratch: string;
let fixture: { dir: string; dbFile: string; commit: string };
let own: { dir: string; dbFile: string; commit: string };

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(dir, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
}

function written<T>(result: T | { reason: string }): T {
  if (typeof result === "object" && result !== null && "reason" in result) throw new Error(result.reason);
  return result as T;
}

function wroteConcept(result: { concept: unknown; missing: string[]; pageGone: string | null }): void {
  if (result.concept === null) throw new Error(`concept not written: ${[...result.missing, result.pageGone].join(", ")}`);
}

let copies = 0;

/** A copy of the graph at `dbFile`, with `change` run on it; with `clear`, every mark a re-check writes is cleared first. */
function copyOf(dbFile: string, options: { clear?: boolean; change?: (db: Database) => void } = {}): string {
  const copy = path.join(scratch, `graph-${++copies}.db`);
  // Not read-only: the Rust build leaves the graph in WAL mode without a -shm file, which a read-only connection cannot open.
  const source = openSqlite(dbFile);
  try {
    source.run("VACUUM INTO ?", [copy]);
  } finally {
    source.close();
  }
  const db = openSqlite(copy, { strict: true });
  try {
    if (options.clear !== false) {
      db.run("UPDATE areas SET status = 'ok', status_reason = NULL, file_count = -1, checked_sha = NULL");
      db.run("UPDATE area_placements SET present = 1");
      db.run("UPDATE concepts SET status = 'verified', status_reason = NULL, checked_at = 'never', checked_sha = NULL");
      db.run("UPDATE concept_anchors SET present = 1");
    }
    options.change?.(db);
  } finally {
    db.close();
  }
  return copy;
}

/** Runs `write` on the graph at `file` in one transaction, as the build runs the re-check. */
function onCopy<T>(file: string, write: (db: Database) => T): T {
  const db = openSqlite(file, { strict: true });
  try {
    return db.transaction(() => write(db)).immediate();
  } finally {
    db.close();
  }
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * The rows a re-check writes, as JSON text: every area, placement, concept and anchor, in key order.
 * A time the re-check stamps now is written as <now>, and the id of a "tests" area it makes as <id>,
 * once each is checked to be one.
 */
function tablesOf(file: string): string {
  const db = openSqlite(file, { readonly: true });
  try {
    const areas = (db.query("SELECT * FROM areas ORDER BY name").all() as Record<string, unknown>[]).map((row) => ({
      ...row,
      id: row.name === TESTS_AREA && ULID.test(String(row.id)) ? "<id>" : row.id,
      created_at: row.name === TESTS_AREA && ISO.test(String(row.created_at)) ? "<now>" : row.created_at,
      updated_at: row.name === TESTS_AREA && ISO.test(String(row.updated_at)) ? "<now>" : row.updated_at,
    }));
    const placements = db.query("SELECT a.name, p.ordinal, p.path, p.qualified_name, p.present FROM area_placements p JOIN areas a ON a.id = p.area_id ORDER BY a.name, p.ordinal").all();
    const concepts = (db.query("SELECT * FROM concepts ORDER BY name").all() as Record<string, unknown>[]).map((row) => ({
      ...row,
      checked_at: ISO.test(String(row.checked_at)) ? "<now>" : row.checked_at,
    }));
    const anchors = db.query("SELECT c.name, a.ordinal, a.path, a.qualified_name, a.present FROM concept_anchors a JOIN concepts c ON c.id = a.concept_id ORDER BY c.name, a.ordinal").all();
    return JSON.stringify({ areas, placements, concepts, anchors }, null, 1);
  } finally {
    db.close();
  }
}

type Tables = { areas: Record<string, unknown>[]; placements: Record<string, unknown>[]; concepts: Record<string, unknown>[]; anchors: Record<string, unknown>[] };


/**
 * Runs the Rust re-check on a copy of the graph, as the build runs it (concepts, then areas) or one of
 * them alone, and asserts it leaves the rows the TypeScript one left, case `name`; returns them.
 */
function expectSameRecheck(
  name: string,
  dbFile: string,
  at: { dir: string; commit: string },
  options: { only?: "areas" | "concepts"; program?: string; clear?: boolean; change?: (db: Database) => void } = {},
): Tables {
  const native = copyOf(dbFile, options);
  if (options.only !== "areas") addon().recheckConcepts(native, at.dir, at.commit);
  if (options.only !== "concepts") addon().recheckAreas(native, at.commit, options.program);
  return same(name, JSON.parse(tablesOf(native)) as Tables);
}

const testFilesParity = (name: string, dbFile: string, paths: string[]): string[] =>
  same(`testFilesOf ${name}`, addon().testFilesOf(dbFile, paths));

const callsParity = (name: string, dbFile: string, layer: string): { resolved: number; external: number; unresolved: number } =>
  same(`callsOf ${name}`, JSON.parse(addon().callsOf(dbFile, layer)));

const area = (tables: Tables, name: string) => tables.areas.find((a) => a.name === name)!;
const concept = (tables: Tables, name: string) => tables.concepts.find((c) => c.name === name)!;

// The fixture's README: its headings are what the design pages name, non-ASCII ones among them.
const README_FIRST = lines("# Fixture", "", "## Prices", "", "How prices are made.", "", "## Été naïf — 日本語 <b>titre</b>", "", "## Ünïcödé gone", "", "```", "## Not a heading", "```");
const README_SECOND = lines("# Fixture", "", "## Price rules", "", "How prices are made.", "", "## Été naïf — 日本語 <b>titre</b>", "", "## Été naïf — 日本語 <b>titre</b>");

beforeAll(async () => {
  ensureNativeAddon();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-recheck-")));

  // A fixture repo: areas and concepts written at a first commit, then a second commit moves files,
  // renames a symbol and rewords headings, and the build of it gives the graph the re-checks start from.
  const dir = path.join(scratch, "fixture");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFiles(dir, {
    ".gitignore": ".code-graph/\n",
    "README.md": README_FIRST,
    "docs/design.md": "# Design\n",
    "src/core/price.ts": lines("export function round(n: number): number { return n; }", "export function price(n: number): number { return round(n); }"),
    "src/core/tax.ts": "export function tax(n: number): number { return n; }\n",
    "src/billing/invoice.ts": "export function invoice(): number { return 1; }\n",
    "src/login/login.ts": "export function login(): void {}\n",
    "src/login/session.ts": "export function session(): void {}\n",
    "src/misc/placed.ts": lines("export class Placed {", "  run(): number { return 1; }", "}", "export function other(): number { return 2; }"),
    "qa/smoke.ts": "export const smoke = 1;\n",
    "tests/price.test.ts": lines('import { price } from "../src/core/price";', "price(3);"),
  });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "fixture");
  const first = git(dir, "rev-parse", "HEAD");
  const db = openGraphDb(dir);
  try {
    await buildLayer(db, dir, first, BASE_LAYER, { force: true });
    written(upsertArea(db, PLANNER, { name: "core", purpose: "Prices.", include: ["src/core/**"], exclude: [], placements: [{ path: "src/misc/placed.ts", qualifiedName: "Placed" }] }, first));
    written(upsertArea(db, PLANNER, { name: "core-tax", purpose: "Tax.", include: ["src/core/tax.ts"], exclude: [], parent: "core", placements: [{ path: "src/core/tax.ts", qualifiedName: "tax" }] }, first));
    written(upsertArea(db, PLANNER, { name: "billing", purpose: "Invoices.", include: ["src/billing/**"], exclude: [] }, first));
    written(upsertArea(db, PLANNER, { name: "login", purpose: "Sign-in.", include: ["src/login"], exclude: ["src/login/old/**"] }, first));
    written(upsertArea(db, PLANNER, { name: "placed-only", purpose: "One function.", include: [], exclude: [], placements: [{ path: "src/misc/placed.ts", qualifiedName: "other" }] }, first));
    written(upsertArea(db, PLANNER, { name: TESTS_AREA, purpose: "Test code.", include: ["qa/**"], exclude: [] }, first));
    const at = { repoDir: dir, commit: first };
    wroteConcept(upsertConcept(db, PLANNER, { name: "pricing", kind: "rule", body: "Prices are rounded.", anchors: [{ path: "src/core/price.ts", qualifiedName: "price" }], designPage: "README.md#prices" }, at));
    wroteConcept(upsertConcept(db, PLANNER, { name: "accents", kind: "rule", body: "Kept.", anchors: [{ path: "src/core/price.ts", qualifiedName: "" }], designPage: "README.md#été-naïf--日本語-titre" }, at));
    wroteConcept(upsertConcept(db, PLANNER, { name: "unicode-gone", kind: "rule", body: "Its heading goes.", anchors: [], designPage: "README.md#ÜNÏCÖDÉ-GONE" }, at));
    wroteConcept(upsertConcept(db, PLANNER, { name: "designed", kind: "flow", body: "Its page goes.", anchors: [{ path: "src/login/login.ts", qualifiedName: "login" }], designPage: "docs/design.md" }, at));
    wroteConcept(upsertConcept(db, PLANNER, { name: "taxing", kind: "rule", body: "Tax.", anchors: [{ path: "src/core/price.ts", qualifiedName: "" }, { path: "src/core/tax.ts", qualifiedName: "tax" }, { path: "src/billing/invoice.ts", qualifiedName: "" }] }, at));
    wroteConcept(upsertConcept(db, PLANNER, { name: "members", kind: "flow", body: "A member.", anchors: [{ path: "src/misc/placed.ts", qualifiedName: "Placed.run" }] }, at));
  } finally {
    db.close();
  }
  // Billing goes, login grows past a quarter, tax is renamed, the design page goes and the README's
  // headings are reworded: one kept, one gone, one repeated.
  rmSync(path.join(dir, "src/billing"), { recursive: true });
  rmSync(path.join(dir, "docs"), { recursive: true });
  writeFiles(dir, {
    "README.md": README_SECOND,
    "src/core/tax.ts": "export function taxOf(n: number): number { return n; }\n",
    "src/login/reset.ts": "export function reset(): void {}\n",
    "src/login/mfa.ts": "export function mfa(): void {}\n",
    "src/login/old/legacy.ts": "export function legacy(): void {}\n",
  });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "move things");
  const second = git(dir, "rev-parse", "HEAD");
  const rebuilt = openGraphDb(dir);
  try {
    await buildLayer(rebuilt, dir, second, BASE_LAYER, { force: true });
  } finally {
    rebuilt.close();
  }
  fixture = { dir, dbFile: graphDbPath(dir), commit: second };

  // This repo, at OWN_COMMIT, in a shared clone so its graph is written outside the repo.
  if (!HAS_OWN_COMMIT) return;
  const clone = path.join(scratch, "own");
  git(scratch, "clone", "-q", "--shared", "--no-checkout", frozenRepo(), clone);
  const commit = OWN_COMMIT;
  const ownDb = openGraphDb(clone);
  try {
    await buildLayer(ownDb, clone, commit, BASE_LAYER, { force: true });
    written(upsertArea(ownDb, PLANNER, { name: "knowledge", purpose: "Areas and concepts.", include: ["src/knowledge/**"], exclude: ["src/knowledge/index.ts"], placements: [{ path: "src/build.ts", qualifiedName: "callsOf" }] }, commit));
    written(upsertArea(ownDb, PLANNER, { name: "rust", purpose: "The Rust core.", include: ["rust/**"], exclude: [] }, commit));
    written(upsertArea(ownDb, PLANNER, { name: "rust-knowledge", purpose: "The re-check in Rust.", include: ["rust/knowledge"], exclude: [], parent: "rust" }, commit));
    written(upsertArea(ownDb, PLANNER, { name: TESTS_AREA, purpose: "Test code.", include: ["scripts/test-*.ts"], exclude: ["tests/fixtures/**"] }, commit));
    const at = { repoDir: clone, commit };
    wroteConcept(upsertConcept(ownDb, PLANNER, { name: "migration", kind: "flow", body: "Step 2.", anchors: [{ path: "src/build.ts", qualifiedName: "buildLayer" }, { path: "src/knowledge/areas.ts", qualifiedName: "recheckAreas" }], designPage: "docs/RUST_MIGRATION.md#step-2-the-build-by-name" }, at));
    wroteConcept(upsertConcept(ownDb, PLANNER, { name: "readme", kind: "rule", body: "The readme.", anchors: [{ path: "README.md", qualifiedName: "" }], designPage: "README.md" }, at));
    // A concept and an area whose anchors are gone, as a later commit would leave them.
    ownDb.run("UPDATE concept_anchors SET qualified_name = 'recheckAreasGone' WHERE qualified_name = 'recheckAreas'");
    ownDb.run("UPDATE concepts SET design_page = 'docs/RUST_MIGRATION.md#no-such-step' WHERE name = 'migration'");
    ownDb.run("UPDATE area_placements SET qualified_name = 'callsOfGone' WHERE qualified_name = 'callsOf'");
  } finally {
    ownDb.close();
  }
  own = { dir: clone, dbFile: graphDbPath(clone), commit };
}, 900_000);

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

describe("the re-check of a fixture repo's graph", () => {
  test("areas that match, match nothing, grew, place a symbol gone or hold placements alone are marked as recheckAreas marks them", () => {
    const tables = expectSameRecheck("fixture areas", fixture.dbFile, fixture, { only: "areas" });
    expect(area(tables, "core")).toMatchObject({ status: "ok", status_reason: null, file_count: 2 });
    expect(area(tables, "billing")).toMatchObject({ status: "broken", file_count: 0, status_reason: `matches no file at ${fixture.commit.slice(0, 12)}` });
    expect(area(tables, "core-tax")).toMatchObject({ status: "broken", status_reason: `places symbols gone: src/core/tax.ts#tax at ${fixture.commit.slice(0, 12)}` });
    expect(area(tables, "login")).toMatchObject({ status: "review", file_count: 4, written_count: 2 });
    expect(area(tables, "placed-only")).toMatchObject({ status: "ok", file_count: 0 });
    expect(area(tables, TESTS_AREA)).toMatchObject({ status: "ok", file_count: 2, checked_sha: fixture.commit });
    expect(tables.placements).toContainEqual({ name: "core-tax", ordinal: 0, path: "src/core/tax.ts", qualified_name: "tax", present: 0 });
    expect(tables.placements).toContainEqual({ name: "core", ordinal: 0, path: "src/misc/placed.ts", qualified_name: "Placed", present: 1 });
  });

  test("concepts whose anchors or design pages moved or vanished, non-ASCII headings among them, are marked as recheckConcepts marks them", () => {
    const tables = expectSameRecheck("fixture concepts", fixture.dbFile, fixture, { only: "concepts" });
    const at = fixture.commit.slice(0, 12);
    expect(concept(tables, "pricing")).toMatchObject({ status: "broken", status_reason: `design page gone at ${at}: no heading #prices in README.md`, checked_at: "<now>" });
    expect(concept(tables, "accents")).toMatchObject({ status: "verified", status_reason: null, design_page: "README.md#été-naïf--日本語-titre" });
    expect(concept(tables, "unicode-gone")).toMatchObject({ status: "broken", status_reason: `design page gone at ${at}: no heading #ünïcödé-gone in README.md` });
    expect(concept(tables, "designed")).toMatchObject({ status: "broken", status_reason: `design page gone at ${at}: no file docs/design.md` });
    expect(concept(tables, "taxing")).toMatchObject({ status: "broken", status_reason: `gone at ${at}: src/core/tax.ts#tax, src/billing/invoice.ts` });
    expect(concept(tables, "members")).toMatchObject({ status: "verified" });
    expect(tables.anchors).toContainEqual({ name: "taxing", ordinal: 0, path: "src/core/price.ts", qualified_name: "", present: 1 });
  });

  test("both, in the build's order, leave the same rows", () => {
    const tables = expectSameRecheck("fixture both", fixture.dbFile, fixture);
    expect(tables.concepts.filter((c) => c.status === "broken").length).toBe(4);
    expect(tables.areas.filter((a) => a.status === "broken").length).toBe(2);
  });

  test("a graph with no tests area gets it, written as the program named or code-graph", () => {
    const dropTests = (db: Database) => db.run("DELETE FROM areas WHERE name = ?", [TESTS_AREA]);
    const named = expectSameRecheck("fixture no tests area, tmb", fixture.dbFile, fixture, { only: "areas", program: "tmb", change: dropTests });
    expect(area(named, TESTS_AREA)).toMatchObject({ id: "<id>", builtin: 1, include: "[]", created_by: '"tmb"', updated_by: '"tmb"', created_at: "<now>", file_count: 1 });
    const unnamed = expectSameRecheck("fixture no tests area, code-graph", fixture.dbFile, fixture, { only: "areas", change: dropTests });
    expect(area(unnamed, TESTS_AREA)).toMatchObject({ id: "<id>", created_by: '"code-graph"' });
  });

  test("a re-check of marks already right changes nothing", () => {
    const tables = expectSameRecheck("fixture marks already right", fixture.dbFile, fixture, { clear: false });
    expect(tables.areas.length).toBe(6);
    expect(area(tables, "billing")).toMatchObject({ status: "broken" });
  });
});

describe("testFilesOf", () => {
  // The paths of the areas and lanes unit tests, the glob's cases, and duplicates.
  const PATHS = [
    "src/checks/smoke.ts",
    "tests/legacy/old.ts",
    "src/new.test.ts",
    "src/new.ts",
    "src/billing/invoice.test.ts",
    "__tests__/login.ts",
    "py/tests/test_tax.py",
    "py/shop/tax_test.py",
    "py/conftest.py",
    "rb/cart_spec.rb",
    "go/cart/cart_test.go",
    "go/cart/cart.go",
    "src/a/b/c.ts",
    "src/c.ts",
    "src/billing/x/y.ts",
    "src/billing-old/y.ts",
    "lib\\tests\\win.ts",
    "./e2e/flow.ts",
    "src/tests",
    "src/latest.ts",
    "qa/smoke.ts",
    "src/new.test.ts",
  ];

  test("by the test rule alone, on a graph whose tests area has no patterns", () => {
    const file = copyOf(fixture.dbFile, { change: (db) => db.run("UPDATE areas SET include = '[]', exclude = '[]' WHERE name = ?", [TESTS_AREA]) });
    const tests = testFilesParity("by the rule", file, PATHS);
    expect(tests).toEqual(["tests/legacy/old.ts", "src/new.test.ts", "src/billing/invoice.test.ts", "__tests__/login.ts", "py/tests/test_tax.py", "py/shop/tax_test.py", "py/conftest.py", "rb/cart_spec.rb", "go/cart/cart_test.go", "lib\\tests\\win.ts", "./e2e/flow.ts"]);
    expect(testFilesParity("of no paths", file, [])).toEqual([]);
  });

  test("by the tests area's include and exclude patterns, globs of every kind", () => {
    const patterns = (include: string[], exclude: string[]) =>
      copyOf(fixture.dbFile, { change: (db) => db.run("UPDATE areas SET include = ?, exclude = ? WHERE name = ?", [JSON.stringify(include), JSON.stringify(exclude), TESTS_AREA]) });
    const checks = testFilesParity("include src/checks", patterns(["src/checks"], ["tests/legacy"]), PATHS);
    expect(checks).toContain("src/checks/smoke.ts");
    expect(checks).not.toContain("tests/legacy/old.ts");
    const globs = testFilesParity("globs", patterns(["src/**/*.ts", "./src/billing/"], ["src/billing-old", "**/*.test.ts"]), PATHS);
    expect(globs).toEqual(expect.arrayContaining(["src/a/b/c.ts", "src/c.ts", "src/billing/x/y.ts", "src/latest.ts"]));
    expect(globs).not.toContain("src/billing-old/y.ts");
    expect(globs).not.toContain("src/new.test.ts");
    const questions = testFilesParity("question marks", patterns(["src/?.ts", "go/*/cart.go"], []), PATHS);
    expect(questions).toEqual(expect.arrayContaining(["src/c.ts", "go/cart/cart.go"]));
  });

  test("on a graph with no tests area, by the test rule", () => {
    const file = copyOf(fixture.dbFile, { change: (db) => db.run("DELETE FROM areas WHERE name = ?", [TESTS_AREA]) });
    expect(testFilesParity("no tests area", file, PATHS)).toContain("go/cart/cart_test.go");
  });

  test.skipIf(!HAS_OWN_COMMIT)("on every file of this repo's graph", () => {
    const db = openSqlite(own.dbFile);
    const files = (db.query("SELECT path FROM files WHERE layer = ? ORDER BY path").all(BASE_LAYER) as { path: string }[]).map((r) => r.path);
    db.close();
    const tests = testFilesParity("this repo's files", own.dbFile, files);
    expect(tests).toContain("scripts/test-rust.ts");
    expect(tests).toContain("rust/knowledge/tests/recheck.rs");
    expect(tests.some((t) => t.startsWith("tests/fixtures/"))).toBe(false);
  });
});

describe("callsOf and countsOf", () => {
  test("callsOf counts the calls of a layer by state, on the fixture's graph", () => {
    expect(callsParity("fixture", fixture.dbFile, BASE_LAYER).resolved).toBeGreaterThan(0);
    expect(callsParity("fixture, no such layer", fixture.dbFile, "no-such-layer")).toEqual({ resolved: 0, external: 0, unresolved: 0 });
  });

  test.skipIf(!HAS_OWN_COMMIT)("callsOf counts the calls of a layer by state, on this repo's graph", () => {
    const calls = callsParity("this repo", own.dbFile, BASE_LAYER);
    expect(calls.resolved).toBeGreaterThan(0);
    expect(calls.unresolved + calls.external).toBeGreaterThan(0);
    expect(callsParity("this repo, no such layer", own.dbFile, "no-such-layer")).toEqual({ resolved: 0, external: 0, unresolved: 0 });
  });

  test("countsOf takes each state's first row and counts a state with none as 0", () => {
    const cases: { state: CallState; n: number }[][] = [
      [],
      [{ state: "resolved", n: 3 }],
      [
        { state: "unresolved", n: 2 },
        { state: "resolved", n: 3 },
        { state: "resolved", n: 9 },
        { state: "other" as CallState, n: 1 },
        { state: "external", n: 0 },
      ],
    ];
    for (const [i, rows] of cases.entries()) same(`countsOf case ${i}`, JSON.parse(addon().countsOf(JSON.stringify(rows))));
    expect(JSON.parse(addon().countsOf(JSON.stringify(cases[2])))).toEqual({ resolved: 3, external: 0, unresolved: 2 });
  });
});

describe("the anchors of markdown headings", () => {
  test("slugify and anchorsOf answer the links and design-page tests' cases and non-ASCII headings as the TypeScript does", () => {
    const headings = ["Build order", "The gate: what it checks?", "`tmb init` and [links](x.md)", "Pre-merge snake_case", "Été naïf — 日本語 <b>titre</b>", "  ΣΟΦΟΣ  ", "İstanbul", "emoji 🎉 ok", "![img](a.png) text"];
    for (const heading of headings) same(`slugify ${heading}`, addon().slugify(heading));
    expect(addon().slugify("Été naïf — 日本語 <b>titre</b>")).toBe("été-naïf--日本語-titre");
    const texts = ["# Intro\n## Intro\n```\n# not a heading\n```\n", README_FIRST, README_SECOND, "~~~\n# hidden\n```\n# hidden too\n~~~~\n# shown #\r\n####### seven\n   ### three spaces\n    #### four spaces\n"];
    for (const [i, text] of texts.entries()) same(`anchorsOf text ${i}`, addon().anchorsOf(text));
    expect(addon().anchorsOf(texts[0]!)).toEqual(["intro", "intro-1"]);
  });

  test.skipIf(!HAS_OWN_COMMIT)("every markdown file of this repo at OWN_COMMIT has the same anchors", () => {
    const listed = Bun.spawnSync(["git", "ls-tree", "-r", "-z", "--name-only", OWN_COMMIT], { cwd: frozenRepo() });
    const files = listed.stdout.toString().split("\0").filter((file) => file.endsWith(".md"));
    expect(files.length).toBeGreaterThan(10);
    let anchors = 0;
    for (const file of files) {
      const text = Bun.spawnSync(["git", "show", `${OWN_COMMIT}:${file}`], { cwd: frozenRepo() }).stdout.toString();
      anchors += same(`anchorsOf ${file}`, addon().anchorsOf(text)).length;
    }
    expect(anchors).toBeGreaterThan(100);
  });
});

describe("this repo's own graph", () => {
  test.skipIf(!HAS_OWN_COMMIT)("the re-check leaves the same rows, an area and a concept marked broken among them", () => {
    const tables = expectSameRecheck("this repo", own.dbFile, own);
    const at = own.commit.slice(0, 12);
    expect(area(tables, "knowledge")).toMatchObject({ status: "broken", status_reason: `places symbols gone: src/build.ts#callsOfGone at ${at}` });
    expect(area(tables, "rust-knowledge")).toMatchObject({ status: "ok" });
    expect(concept(tables, "migration")).toMatchObject({
      status: "broken",
      status_reason: `gone at ${at}: src/knowledge/areas.ts#recheckAreasGone; design page gone at ${at}: no heading #no-such-step in docs/RUST_MIGRATION.md`,
    });
    expect(concept(tables, "readme")).toMatchObject({ status: "verified" });
  });
});
