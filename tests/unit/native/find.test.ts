// find and nearestNames from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read side"): with
// no area filter, each answers exactly what its TypeScript twin in src/lookups.ts answers on the same
// graph.db and layer, through expectNativeParity. The graph is built by today's TypeScript indexer,
// and its areas are written with the TypeScript area API, so hits carry areas and a lane.
// Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, openGraphDb } from "../../../src/database/db.ts";
import { upsertArea } from "../../../src/knowledge/index.ts";
import { FIND_MAX, find, type Hit, nearestNames } from "../../../src/lookups.ts";
import { findNative, nearestNamesNative } from "../../../src/native/index.ts";
import { git } from "../../lib/git.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";
import { ensureNativeAddon, expectNativeParity } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };

// Names that tie on distance and length for nearestNames, differing in case, underscore and digits.
const TIED = ["foobar_", "fooBar_", "foobar1", "fooBar1", "FooBar1", "foobar2"];

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/store/graph-store.ts": [
    "/** Opens and closes the graph store on disk. */",
    "export class GraphStore {",
    "  /** Opens the graph file for reading. */",
    "  openGraph(file: string): number { return file.length; }",
    "  closeGraph(): void {}",
    "}",
    "/** Opens a graph by its project folder. */",
    "export function openGraph(folder: string): GraphStore { return new GraphStore(); }",
    "export function retryLimit(): number { return 3; }",
    "",
  ].join("\n"),
  "src/store/reader.ts": "/** Reads rows from the store. */\nexport function readRows(): string[] { return []; }\n",
  "src/util/a_b.ts": "export function underscored(): number { return 1; }\n",
  "src/util/axb.ts": "export function lettered(): number { return 2; }\n",
  "src/q_r/one.ts": "export const one = 1;\n",
  "src/qxr/two.ts": "export const two = 2;\n",
  "src/util/ties.ts": TIED.map((name, i) => `export function ${name}(): number { return ${i}; }\n`).join(""),
  "src/util/many.ts": Array.from({ length: 60 }, (_, i) => `/** Parses widget number ${i}. */\nexport function parseWidget${i}(): number { return ${i}; }\n`).join(""),
  "config/app.json": JSON.stringify({ retryLimit: 3, server: { port: 8080 } }, null, 2) + "\n",
  "docs/CODE_GRAPH.md": "# Code graph\n\nHow the graph is built.\n",
  "README.md": "# Fixture\n",
  "docs/ab.x": "plain\n",
  "tests/store.test.ts": "/** Tests the graph store. */\nexport function testOpenGraph(): void {}\n",
};

let project: string;
let store: Store;
let dbFile: string;

beforeAll(async () => {
  ensureNativeAddon();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-find-")));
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
  // Areas by pattern, a nested one, and one placing a single function by name.
  const commit = git(project, "rev-parse", "HEAD");
  const db = openGraphDb(project);
  try {
    const written = [
      upsertArea(db, HUMAN, { name: "storage", purpose: "The store.", include: ["src/store/**"], exclude: [] }, commit),
      upsertArea(db, HUMAN, { name: "Reading", purpose: "Reads.", include: ["src/store/reader.ts"], exclude: [], parent: "storage" }, commit),
      upsertArea(db, HUMAN, { name: "utilities", purpose: "Helpers.", include: ["src/util"], exclude: ["src/util/ties.ts"] }, commit),
      upsertArea(db, HUMAN, { name: "_opening", purpose: "Opening.", include: [], exclude: [], placements: [{ path: "src/store/graph-store.ts", qualifiedName: "GraphStore" }] }, commit),
      upsertArea(db, HUMAN, { name: "docs", purpose: "Docs.", include: ["docs/**", "**/*.md"], exclude: [] }, commit),
    ];
    for (const result of written) if ("reason" in result) throw new Error(result.reason);
  } finally {
    db.close();
  }
}, 600_000);

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

/** Asserts findNative deep-equals find with no filter for `query` and `k`, and returns the hits. */
function findParity(query: string, k?: number): Hit[] {
  return expectNativeParity(
    dbFile,
    BASE_LAYER,
    (file, layer) => findNative(file, layer, query, k),
    (db, layer) => find(db, layer, query, k),
  );
}

/** Asserts nearestNamesNative deep-equals nearestNames with no filter for `query`, and returns the qualified names. */
function nearestParity(query: string): string[] {
  return expectNativeParity(
    dbFile,
    BASE_LAYER,
    (file, layer) => nearestNamesNative(file, layer, query),
    (db, layer) => nearestNames(db, layer, query),
  ).map((near) => near.qualifiedName);
}

const symbolNames = (hits: Hit[]) => hits.flatMap((hit) => (hit.kind === "symbol" ? [hit.qualifiedName] : []));
const paths = (hits: Hit[], kind: Hit["kind"]) => hits.flatMap((hit) => (hit.kind === kind ? [hit.path] : []));

describe("find from the Rust addon", () => {
  test("an exact symbol name in two case forms, and a qualified name", () => {
    expect(symbolNames(findParity("openGraph")).slice(0, 2)).toEqual(["openGraph", "GraphStore.openGraph"]);
    expect(symbolNames(findParity("OPENGRAPH"))).toContain("openGraph");
    expect(symbolNames(findParity("GraphStore.openGraph"))[0]).toBe("GraphStore.openGraph");
  });

  test("a file path end matches at a folder boundary only", () => {
    // An exact match comes before every full-text hit; a full-text tie puts a symbol before a file.
    expect(findParity("CODE_GRAPH.md")[0]).toMatchObject({ kind: "file", path: "docs/CODE_GRAPH.md" });
    expect(findParity("docs/CODE_GRAPH.md")[0]).toMatchObject({ kind: "file", path: "docs/CODE_GRAPH.md" });
    // Single letters are no search words, so `b.x` finds by path end alone, and `docs/ab.x` ends with it inside a name.
    expect(findParity("b.x")).toEqual([]);
    expect(findParity("AB.X")[0]).toMatchObject({ kind: "file", path: "docs/ab.x" });
  });

  test("a dir with a trailing slash, and a ./ prefix", () => {
    expect(findParity("src/store/")[0]).toMatchObject({ kind: "dir", path: "src/store" });
    expect(findParity("./src/store/graph-store.ts")[0]).toMatchObject({ kind: "file", path: "src/store/graph-store.ts" });
  });

  test("a multi-word query that falls back to OR, and a query of stopwords only", () => {
    const hits = findParity("rows widget nothingmatches");
    expect(hits.length).toBeGreaterThan(0);
    expect(findParity("the and of")).toEqual([]);
  });

  test("a settings key sorts after the code symbols of the same name", () => {
    const hits = findParity("retryLimit");
    const kinds = hits.flatMap((hit) => (hit.kind === "symbol" ? [hit.symbolKind] : []));
    expect(kinds[0]).toBe("function");
    expect(kinds).toContain("setting");
    expect(kinds.indexOf("setting")).toBeGreaterThan(kinds.indexOf("function"));
  });

  test("k is clamped to 1 through FIND_MAX", () => {
    expect(findParity("parse widget", 0)).toHaveLength(1);
    expect(findParity("parse widget", 1)).toHaveLength(1);
    expect(findParity("parse widget", FIND_MAX + 25)).toHaveLength(FIND_MAX);
    expect(findParity("parse widget")).toHaveLength(10);
  });

  test("hits carry their areas, and a symbol its lane", () => {
    const hits = findParity("graph store", 20);
    const graphStore = hits.find((hit) => hit.kind === "symbol" && hit.qualifiedName === "GraphStore.openGraph");
    expect(graphStore).toMatchObject({ areas: ["_opening", "storage"], lane: "product" });
    const testCode = findParity("testOpenGraph")[0];
    expect(testCode).toMatchObject({ kind: "symbol", lane: "test" });
    const reader = findParity("src/store/reader.ts")[0];
    expect(reader).toMatchObject({ kind: "file", areas: ["Reading", "storage"] });
    const dir = findParity("src/store/")[0]!;
    expect("areas" in dir).toBe(false);
  });

  test("LIKE metacharacters in the query match only themselves", () => {
    // Single letters are no search words, so only the path ends match.
    expect(paths(findParity("q_r"), "dir")).toEqual(["src/q_r"]);
    expect(findParity("%")).toEqual([]);
    expect(findParity("a_b.ts")[0]).toMatchObject({ kind: "file", path: "src/util/a_b.ts" });
  });

  test("a whole number is asked of k", () => {
    expect(() => findNative(dbFile, BASE_LAYER, "openGraph", 2.5)).toThrow("k must be a whole number of hits, got 2.5");
  });
});

describe("nearestNames from the Rust addon", () => {
  test("a near-miss typo, a case-only difference and a shared prefix", () => {
    expect(nearestParity("openGrph")).toContain("openGraph");
    expect(nearestParity("OPENGRAPH")[0]).toBe("GraphStore.openGraph");
    expect(nearestParity("readR")).toContain("readRows");
  });

  test("a query with # and ::", () => {
    expect(nearestParity("src/store/graph-store.ts#GraphStore.closeGrap")).toContain("GraphStore.closeGraph");
    expect(nearestParity("store::reader::readRow")).toContain("readRows");
  });

  test("a file path has no near names", () => {
    expect(nearestParity("src/store/graph-store.ts")).toEqual([]);
    expect(nearestParity("graph-store.ts")).toEqual([]);
  });

  test("ties sort as localeCompare sorts names differing in case, underscore and digits", () => {
    const names = nearestParity("foobarx");
    // localeCompare's order, not the bytes' (which put "FooBar1" first and "foobar_" last).
    expect(names).toEqual(["foobar_", "fooBar_", "foobar1", "fooBar1", "FooBar1"]);
  });
});
