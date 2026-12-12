// unresolvedCalls and deadCode from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read
// side"): each answers exactly what its twin in src/audits/ answers on the same graph.db and layer,
// through expectNativeParity, on every option code_graph_unresolved and code_graph_dead take, and
// refuses what they refuse in the same words. The graph is built by today's TypeScript indexer with
// type-based resolution, so its unresolved calls state reasons and its member calls get may edges.
// Each test also asserts the case it claims is in the answer, so no parity passes on an empty list.
// Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deadCode, type DeadCodeAnswer, type DeadCodeRow } from "../../../src/audits/dead-code.ts";
import { unresolvedCalls, type UnresolvedCalls, type UnresolvedNameGroup, type UnresolvedOptions, type UnresolvedReasonGroup } from "../../../src/audits/unresolved.ts";
import { buildLayer, EXTRACTOR_VERSION } from "../../../src/build.ts";
import { BASE_LAYER, openGraphDb } from "../../../src/database/db.ts";
import { areaFilter, symbolAreaFilter, TESTS_AREA, upsertArea } from "../../../src/knowledge/index.ts";
import type { AreaFilters } from "../../../src/lookups.ts";
import { type DeadCodeNativeOptions, deadCodeNative, unresolvedCallsNative } from "../../../src/native/index.ts";
import { git } from "../../lib/git.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";
import { ensureNativeAddon, expectNativeParity } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const HUMAN: Actor = { kind: "human" };
/** A second layer of the same commit, resolved by name. */
const NAMED_LAYER = "named";
const lines = (...l: string[]) => [...l, ""].join("\n");
const pad = (i: number) => String(i).padStart(2, "0");
/** More calls of one name than a group lists as sites (CARD_LIST_MAX, 50). */
const SPAM_CALLS = 60;
/** More names under one reason than a reason's group lists (TOP_NAMES_MAX, 10), and more groups by name than a page holds by default (20). */
const SPREAD_NAMES = 24;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\nnode_modules/\n",
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true } }),
  // One unresolved call per reason the TypeScript tool states.
  "src/web/reasons.ts": lines(
    "export function viaParameter(cb: () => void) {",
    "  cb();",
    "}",
    "export function viaAny(x: any) {",
    "  x.grow();",
    "  x.grow();",
    "}",
    "export function viaNothing() {",
    "  // @ts-ignore",
    "  missing();",
    "}",
    "var twice = () => 1;",
    "var twice = () => 2;",
    "export function viaTwice() {",
    "  twice();",
    "}",
    "export function inCallback(x: any) {",
    "  return [1].map(() => x.grow());",
    "}",
  ),
  // One name called more often than a group lists, and many names under one reason.
  "src/core/spam.ts": lines(
    "export function spammer(x: any) {",
    ...Array.from({ length: SPAM_CALLS }, () => "  x.spam();"),
    "}",
    "export function spreader(y: any) {",
    ...Array.from({ length: SPREAD_NAMES }, (_, i) => `  y.name${pad(i)}();`),
    "  y.spam();",
    "}",
  ),
  // The dead-code lists: unused, test-only, file-local, used, recursion, types and a class.
  "src/a.ts": lines(
    "export function unused() { return 1; }",
    "export function onlyTest() { return 2; }",
    "export function local() { return 3; }",
    "export function main() { return local() + used(); }",
    "export function used() { return 4; }",
    "export interface Shape { x: number }",
    "export type Count = number;",
    "export class Box { open() { return 1; } }",
    "export function recurse(n: number): number { return n > 0 ? recurse(n - 1) : 0; }",
    "export function grow() { return 5; }",
  ),
  "src/b.ts": lines(
    'import { used } from "./a";',
    "export function b() { return used(); }",
    "declare const db: { run(s: string): unknown; query(s: string): unknown };",
    'export function readOut() { return db.query("SELECT * FROM outcomes"); }',
    'export function saveOrder() { db.run("INSERT INTO orders (id) VALUES (1)"); return db.query("SELECT id FROM orders"); }',
  ),
  // Classes and constructors: one constructed, one nothing constructs.
  "src/kinds.ts": lines(
    "export class Shop { constructor(private n: number) {} total() { return this.n; } }",
    "export class Idle { constructor() {} }",
    'import { onlyTest } from "./a";',
  ),
  "src/use.ts": lines('import { Shop } from "./kinds";', "export function openShop() { return new Shop(1).total(); }"),
  // A member declared with no body, filled by two classes: may edges from the call in go, which only a test calls.
  "src/runners.ts": lines(
    "export type Named = { label: string };",
    "export type Runner = Named & { run(input: string): void };",
    "export class FastRunner implements Runner {",
    '  label = "fast";',
    "  run(input: string): void {}",
    "}",
    "export class SlowRunner implements Runner {",
    '  label = "slow";',
    "  run(input: string): void {}",
    "}",
    "export function go(r: Runner): void {",
    '  r.run("go");',
    "}",
    "export function start(): void {",
    "  go(new SlowRunner());",
    "}",
  ),
  // A test function inside a production file, placed in the tests area.
  "src/selftest.ts": lines('import { onlyTest } from "./a";', "export function testOnly(): number { return onlyTest(); }"),
  "db/schema.sql": "CREATE TABLE outcomes (x INTEGER);\nCREATE TABLE orders (id INTEGER);\n",
  "tests/a.test.ts": lines(
    'import { onlyTest } from "../src/a";',
    'import { go, FastRunner } from "../src/runners";',
    "declare const db: { run(s: string): unknown };",
    'export function insertOutcome() { return db.run("INSERT INTO outcomes (x) VALUES (1)"); }',
    "export function helperNeverCalled(z: any) { return z.fromTest(); }",
    "onlyTest();",
    "go(new FastRunner());",
  ),
};

let project: string;
let store: Store;
let dbFile: string;
let scratch: string;

beforeAll(async () => {
  ensureNativeAddon();
  // Type-based resolution loads the TypeScript compiler from code-graph's tools folder.
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-audits-")));
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-audits-copy-")));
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
  writeSetting(store, HUMAN, "graph_resolution", "type-based");
  await indexProject(project, store, { rebuild: false });
  dbFile = graphDbPath(project);
  const commit = git(project, "rev-parse", "HEAD");
  const db = openGraphDb(project);
  try {
    for (const area of [
      { name: "web", purpose: "The front end.", include: ["src/web/**"], exclude: [] },
      { name: "core", purpose: "The core.", include: ["src/core/**", "src/a.ts"], exclude: [] },
      { name: "front", purpose: "Nested in web.", include: ["src/web/reasons.ts"], exclude: [], parent: "web" },
      { name: TESTS_AREA, purpose: "The tests.", include: [], exclude: [], placements: [{ path: "src/selftest.ts", qualifiedName: "testOnly" }] },
    ]) {
      const placed = upsertArea(db, HUMAN, area, commit);
      if ("reason" in placed) throw new Error(placed.reason);
    }
    // The same commit resolved by name: its unresolved calls state no reason.
    await buildLayer(db, project, commit, NAMED_LAYER, { strategy: "name-based" });
  } finally {
    db.close();
  }
}, 600_000);

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** The filter of `area` and `skip` as src/mcp/tools.ts builds it for code_graph_dead: null unless both halves are asked. */
function filterOf(db: Database, layer: string, area: string | undefined, skip: string[] | undefined): AreaFilters | null {
  const pathFilter = areaFilter(db, layer, { area, skip });
  const symbol = symbolAreaFilter(db, layer, { area, skip });
  return pathFilter === null || symbol === null ? null : { path: pathFilter, symbol };
}

/** The message `run` throws, failing the test when it throws none. */
function thrownMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected a throw");
}

function unresolvedParity(options?: UnresolvedOptions, file: string = dbFile): UnresolvedCalls {
  return expectNativeParity(
    file,
    BASE_LAYER,
    (graph, layer) => unresolvedCallsNative(graph, layer, options),
    (db, layer) => unresolvedCalls(db, layer, options),
  );
}

function deadParity(options: DeadCodeNativeOptions = {}, file: string = dbFile): DeadCodeAnswer {
  const { area, skip, ...rest } = options;
  return expectNativeParity(
    file,
    BASE_LAYER,
    (graph, layer) => deadCodeNative(graph, layer, options),
    (db, layer) => deadCode(db, layer, { ...rest, filter: filterOf(db, layer, area, skip) }),
  );
}

/** Asserts both sides throw the same message for `run`, through expectNativeParity, and returns it. */
function refusalParity(native: (file: string, layer: string) => unknown, typeScript: (db: Database, layer: string) => unknown, file: string = dbFile): string {
  return expectNativeParity(
    file,
    BASE_LAYER,
    (graph, layer) => thrownMessage(() => native(graph, layer)),
    (db, layer) => thrownMessage(() => typeScript(db, layer)),
  );
}

const reasonGroups = (answer: UnresolvedCalls) => answer.groups as UnresolvedReasonGroup[];
const nameGroups = (answer: UnresolvedCalls) => answer.groups as UnresolvedNameGroup[];
const deadNames = (rows: DeadCodeRow[], category?: string) => rows.filter((row) => category === undefined || row.category === category).map((row) => row.qualifiedName);

describe("unresolvedCalls from the Rust addon", () => {
  test("by reason, the default: each reason with its top names, more names, sites and more sites", () => {
    const answer = unresolvedParity();
    expect(answer.by).toBe("reason");
    const groups = reasonGroups(answer);
    expect(groups.map((g) => g.reason)).toEqual(expect.arrayContaining(["untyped-receiver", "indirect", "ambiguous", "no-declaration"]));
    const untyped = groups.find((g) => g.reason === "untyped-receiver")!;
    expect(untyped.names[0]).toEqual({ name: "x.spam", calls: SPAM_CALLS });
    expect(untyped.moreNames).toBeGreaterThan(0);
    expect(untyped.more).toBeGreaterThan(0);
  });

  test("a call in an unnamed function is listed under the named symbol that owns it", () => {
    const sites = reasonGroups(unresolvedParity({ name: "x.grow" }))[0]!.sites;
    expect(sites.map((s) => s.caller)).toContain("inCallback");
  });

  test("by name: each called name with its reasons, paged at the default limit", () => {
    const answer = unresolvedParity({ by: "name" });
    expect(answer.by).toBe("name");
    expect(answer.totalGroups).toBeGreaterThan(answer.limit);
    expect(answer.nextOffset).toBe(answer.limit);
    expect(nameGroups(answer)[0]).toMatchObject({ name: "x.spam", calls: SPAM_CALLS, reasons: [{ reason: "untyped-receiver", calls: SPAM_CALLS }] });
  });

  test("the reason filter keeps one reason; not-stated keeps the calls whose language states none", () => {
    expect(reasonGroups(unresolvedParity({ reason: "indirect" })).map((g) => g.reason)).toEqual(["indirect"]);
    expect(unresolvedParity({ reason: "not-stated" }).totalCalls).toBe(0);
    const named = expectNativeParity(
      dbFile,
      NAMED_LAYER,
      (graph, layer) => unresolvedCallsNative(graph, layer, { reason: "not-stated", by: "name" }),
      (db, layer) => unresolvedCalls(db, layer, { reason: "not-stated", by: "name" }),
    );
    expect(named.totalCalls).toBeGreaterThan(0);
    expect(nameGroups(named)[0]!.reasons).toEqual([{ reason: "not-stated", calls: nameGroups(named)[0]!.calls }]);
  });

  test("the name filter: receiver.member matches that receiver, a bare member every receiver, and blanks are trimmed", () => {
    expect(nameGroups(unresolvedParity({ by: "name", name: "x.spam" })).map((g) => g.name)).toEqual(["x.spam"]);
    expect(nameGroups(unresolvedParity({ by: "name", name: " spam " })).map((g) => g.name)).toEqual(["x.spam", "y.spam"]);
    expect(nameGroups(unresolvedParity({ by: "name", name: "cb" })).map((g) => g.name)).toEqual(["cb"]);
    expect(nameGroups(unresolvedParity({ by: "name", name: ".spam" })).map((g) => g.name)).toEqual([]);
    expect(unresolvedParity({ name: "   " }).totalCalls).toBeGreaterThan(SPAM_CALLS);
  });

  test("the area filter keeps the callers in an area and those nested in it; skip leaves areas out", () => {
    const web = unresolvedParity({ by: "name", area: "web" });
    expect(nameGroups(web).map((g) => g.name)).toContain("x.grow");
    expect(nameGroups(web).map((g) => g.name)).not.toContain("x.spam");
    expect(nameGroups(unresolvedParity({ by: "name", area: "front" })).map((g) => g.name)).toContain("x.grow");
    const skipped = unresolvedParity({ by: "name", skipAreas: ["core", TESTS_AREA] });
    expect(nameGroups(skipped).map((g) => g.name)).not.toContain("x.spam");
    expect(nameGroups(skipped).map((g) => g.name)).toContain("x.grow");
    expect(unresolvedParity({ skipAreas: [] }).totalCalls).toBe(unresolvedParity().totalCalls);
  });

  test("limit and offset page the groups, clamped and truncated as the TypeScript does", () => {
    const page = unresolvedParity({ by: "name", limit: 5, offset: 5 });
    expect(page.groups).toHaveLength(5);
    expect(page.nextOffset).toBe(10);
    const last = unresolvedParity({ by: "name", limit: 100, offset: 30 });
    expect(last.nextOffset).toBeUndefined();
    expect(last.groups.length).toBeGreaterThan(0);
    expect(unresolvedParity({ by: "name", limit: 1000 }).limit).toBe(100);
    expect(unresolvedParity({ by: "name", limit: 0, offset: -3 })).toMatchObject({ limit: 1, offset: 0 });
    expect(unresolvedParity({ by: "name", limit: 2.7, offset: 1.9 })).toMatchObject({ limit: 2, offset: 1 });
    expect(unresolvedParity({ offset: 500 }).groups).toEqual([]);
  });

  test("an unknown reason and an unknown area are refused in the TypeScript's words, the reason first", () => {
    const reason = refusalParity(
      (graph, layer) => unresolvedCallsNative(graph, layer, { reason: "guess", area: "nowhere" }),
      (db, layer) => unresolvedCalls(db, layer, { reason: "guess", area: "nowhere" }),
    );
    expect(reason).toStartWith("no reason guess for an unresolved call; the reasons are indirect,");
    expect(reason).toEndWith(", not-stated");
    for (const options of [{ area: "nowhere" }, { skipAreas: ["web", "elsewhere"] }] as UnresolvedOptions[]) {
      const area = refusalParity(
        (graph, layer) => unresolvedCallsNative(graph, layer, options),
        (db, layer) => unresolvedCalls(db, layer, options),
      );
      expect(area).toStartWith("no area ");
    }
  });
});

describe("deadCode from the Rust addon", () => {
  test("the four lists, each surest first, with the unresolved calls of each name", () => {
    const answer = deadParity();
    expect(deadNames(answer.rows, "unused")).toEqual(expect.arrayContaining(["unused", "recurse", "Box", "Idle", "Idle.constructor"]));
    expect(deadNames(answer.rows, "test-only")).toContain("onlyTest");
    expect(deadNames(answer.rows, "file-local")).toContain("local");
    expect(deadNames(answer.rows, "unwritten-table")).toEqual(["outcomes"]);
    expect(answer.rows.find((row) => row.qualifiedName === "grow")!.unresolvedSameName).toBeGreaterThan(0);
    expect(Object.keys(answer.totals)).toEqual(["unused", "test-only", "file-local", "unwritten-table"]);
  });

  test("types and test code are never listed; a constructed class and its constructor are not; a may edge from production code is a use", () => {
    const listed = deadNames(deadParity().rows);
    for (const name of ["Shape", "Count", "testOnly", "insertOutcome", "Shop", "Shop.constructor", "FastRunner.run", "SlowRunner.run", "used"]) expect(listed).not.toContain(name);
  });

  test("the category and kind filters, the totals kept per list", () => {
    const testOnly = deadParity({ category: "test-only" });
    expect(new Set(testOnly.rows.map((row) => row.category))).toEqual(new Set(["test-only"]));
    expect(testOnly.totals.unused).toBeGreaterThan(0);
    for (const kind of ["function", "method", "type", "data_source"] as const) {
      const rows = deadParity({ kind }).rows;
      expect(rows.length).toBeGreaterThan(0);
      expect(new Set(rows.map((row) => row.kind))).toEqual(new Set([kind]));
    }
    expect(deadParity({ category: "unwritten-table", kind: "function" }).rows).toEqual([]);
  });

  test("the area filter keeps a symbol by its own areas and a table by its readers; skip leaves areas out", () => {
    const core = deadNames(deadParity({ area: "core" }).rows);
    expect(core).toEqual(expect.arrayContaining(["unused", "spammer"]));
    expect(core).not.toContain("viaAny");
    expect(deadNames(deadParity({ area: "web" }).rows)).toContain("viaAny");
    const skipped = deadNames(deadParity({ skip: ["core"] }).rows);
    expect(skipped).not.toContain("unused");
    expect(skipped).toContain("outcomes");
    expect(deadParity({ skip: [] })).toEqual(deadParity());
  });

  test("limit and offset page the rows, clamped as the TypeScript does", () => {
    const page = deadParity({ limit: 3, offset: 2 });
    expect(page.rows).toHaveLength(3);
    expect(page.more).toBeGreaterThan(0);
    expect(deadParity({ limit: 1000 }).limit).toBe(200);
    expect(deadParity({ limit: 0, offset: -1 })).toMatchObject({ limit: 1, offset: 0 });
    expect(deadParity({ offset: 1000 })).toMatchObject({ rows: [], more: 0 });
  });

  test("the name-based layer answers alike", () => {
    const answer = expectNativeParity(
      dbFile,
      NAMED_LAYER,
      (graph, layer) => deadCodeNative(graph, layer),
      (db, layer) => deadCode(db, layer),
    );
    expect(answer.totals.unused).toBeGreaterThan(0);
  });

  test("an unknown area is refused in the words of UnknownAreaError, before an older extractor", () => {
    const area = refusalParity(
      (graph, layer) => deadCodeNative(graph, layer, { area: "nowhere" }),
      (db, layer) => deadCode(db, layer, { filter: filterOf(db, layer, "nowhere", undefined) }),
    );
    expect(area).toStartWith("no area nowhere in the code graph; the areas are ");
    const older = olderCopy();
    expect(
      refusalParity(
        (graph, layer) => deadCodeNative(graph, layer, { skip: ["nowhere"] }),
        (db, layer) => deadCode(db, layer, { filter: filterOf(db, layer, undefined, ["nowhere"]) }),
        older,
      ),
    ).toStartWith("no area nowhere");
  });

  test("a layer built by an older extractor is refused in the words of OlderExtractorError", () => {
    const message = refusalParity(
      (graph, layer) => deadCodeNative(graph, layer),
      (db, layer) => deadCode(db, layer),
      olderCopy(),
    );
    expect(message).toContain(`built by an older extractor (${EXTRACTOR_VERSION - 1}, now ${EXTRACTOR_VERSION})`);
  });
});

/** A copy of the graph whose base layer claims an older extractor. */
function olderCopy(): string {
  const copy = path.join(scratch, `older-${crypto.randomUUID()}.db`);
  const source = new Database(dbFile, { readonly: true });
  try {
    source.run(`VACUUM INTO '${copy}'`);
  } finally {
    source.close();
  }
  const db = new Database(copy);
  try {
    db.run("UPDATE layers SET extractor = ? WHERE layer = ?", [EXTRACTOR_VERSION - 1, BASE_LAYER]);
  } finally {
    db.close();
  }
  return copy;
}
