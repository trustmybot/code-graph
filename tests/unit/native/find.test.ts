// find and nearestNames from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read side"): with
// and without area filters, each answers exactly what its TypeScript twin in the deleted src/lookups.ts
// answered on the same graph.db and layer, with the filter built as the deleted src/mcp/tools.ts built
// it; those answers are frozen in tests/fixtures/expected/unit/native/find.json (tests/lib/frozen.ts).
// The graph's areas are written with the package's area API, so hits carry areas and a type of code.
// Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, buildLayer, FIND_MAX, type Hit, openGraphDb, upsertArea } from "../../../src/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { type AreaOptions, findNative, impactNative, lookupSymbolNative, nearestNamesNative, scopeNative, unresolvedCallsNative } from "../../../src/native/index.ts";
import { git } from "../../lib/git.ts";
import { gitRepo } from "../../lib/project.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";
import { ensureNativeAddon } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
const frozen = frozenAnswers(import.meta.path);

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
  // Many files of one name in an area whose paths sort first, and one in an area whose path sorts last.
  ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`pkg/m${String(i).padStart(2, "0")}/entry.ts`, `export const entry${i} = ${i};\n`])),
  "zz/entry.ts": "export const lastEntry = 0;\n",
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
      upsertArea(db, HUMAN, { name: "_opening", purpose: "Opening.", include: [], exclude: [], symbols: [{ path: "src/store/graph-store.ts", qualifiedName: "GraphStore" }] }, commit),
      upsertArea(db, HUMAN, { name: "docs", purpose: "Docs.", include: ["docs/**", "**/*.md"], exclude: [] }, commit),
      upsertArea(db, HUMAN, { name: "packages", purpose: "Packages.", include: ["pkg/**"], exclude: [] }, commit),
      upsertArea(db, HUMAN, { name: "zlast", purpose: "Sorts last.", include: ["zz/**"], exclude: [] }, commit),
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

/** Asserts findNative answers what find answered with no filter for `query` and `k`, and returns the hits. */
function findParity(query: string, k?: number): Hit[] {
  return frozen.expect(`find ${JSON.stringify([query, k ?? null])}`, findNative(dbFile, BASE_LAYER, query, k));
}

/** Asserts nearestNamesNative answers what nearestNames answered with no filter for `query`, and returns the qualified names. */
function nearestParity(query: string): string[] {
  return frozen.expect(`nearestNames ${JSON.stringify(query)}`, nearestNamesNative(dbFile, BASE_LAYER, query)).map((near) => near.qualifiedName);
}

/** Asserts findNative with `areas` answers what find answered with the filter of `areas`, and returns the hits. */
function findInParity(query: string, areas: AreaOptions, k?: number): Hit[] {
  return frozen.expect(`find in areas ${JSON.stringify([query, areas, k ?? null])}`, findNative(dbFile, BASE_LAYER, query, k, areas));
}

/** Asserts nearestNamesNative with `areas` answers what nearestNames answered with the filter of `areas`, and returns the qualified names. */
function nearestInParity(query: string, areas: AreaOptions): string[] {
  return frozen
    .expect(`nearestNames in areas ${JSON.stringify([query, areas])}`, nearestNamesNative(dbFile, BASE_LAYER, query, areas))
    .map((near) => near.qualifiedName);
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
    // Single letters are no search words, and `docs/ab.x` ends with `b.x` inside a name: it is found as a name that holds it.
    expect(paths(findParity("b.x"), "file")).toEqual(["docs/ab.x"]);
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

  test("hits carry their areas, and a symbol its type of code", () => {
    const hits = findParity("graph store", 20);
    const graphStore = hits.find((hit) => hit.kind === "symbol" && hit.qualifiedName === "GraphStore.openGraph");
    expect(graphStore).toMatchObject({ areas: ["_opening", "storage"], codeType: "product" });
    const testCode = findParity("testOpenGraph")[0];
    expect(testCode).toMatchObject({ kind: "symbol", codeType: "test" });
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

describe("find and nearestNames from the Rust addon, narrowed to areas", () => {
  test("an area holds the areas nested in it", () => {
    const hits = findInParity("graph store reader rows", { area: "storage" }, 20);
    expect(paths(hits, "file")).toContain("src/store/reader.ts");
    expect(symbolNames(hits)).toContain("readRows");
    expect(hits.every((hit) => hit.kind !== "dir" && hit.path.startsWith("src/store/"))).toBe(true);
    // The nested area alone holds only its own file.
    const reading = findInParity("graph store reader rows", { area: "Reading" }, 20);
    expect(reading.length).toBeGreaterThan(0);
    expect(reading.every((hit) => hit.path === "src/store/reader.ts")).toBe(true);
  });

  test("skip alone, and an area with skip", () => {
    const skipped = findInParity("graph store reader rows", { skip: ["Reading"] }, 20);
    expect(skipped.length).toBeGreaterThan(0);
    expect(skipped.some((hit) => hit.path === "src/store/reader.ts")).toBe(false);
    const both = findInParity("graph store reader rows", { area: "storage", skip: ["Reading"] }, 20);
    expect(both.length).toBeGreaterThan(0);
    expect(both.every((hit) => hit.path === "src/store/graph-store.ts")).toBe(true);
    // Skipping a parent skips the areas nested in it.
    expect(symbolNames(findInParity("readRows", { skip: ["storage"] }))).not.toContain("readRows");
  });

  test("an area holds a symbol it places by name in a file of another area", () => {
    const names = symbolNames(findInParity("graph store open", { area: "_opening" }, 20));
    expect(names).toContain("GraphStore");
    expect(names).toContain("GraphStore.openGraph");
    // The file's other functions stay out of the area.
    expect(names).not.toContain("openGraph");
    expect(symbolNames(findInParity("GraphStore", { skip: ["_opening"] }))).not.toContain("GraphStore");
  });

  test("an area's files that sort after other areas' still fill k", () => {
    // Twenty files of the name sort before zz/entry.ts, more than the eight a filter ranks for k = 1.
    expect(findInParity("entry.ts", { area: "zlast" }, 1)).toMatchObject([{ kind: "file", path: "zz/entry.ts" }]);
    expect(paths(findInParity("entry.ts", { area: "packages" }, 3), "file")).toEqual(["pkg/m00/entry.ts", "pkg/m01/entry.ts", "pkg/m02/entry.ts"]);
  });

  test("a dir hit is dropped under a filter", () => {
    expect(findParity("src/store/")[0]).toMatchObject({ kind: "dir", path: "src/store" });
    const hits = findInParity("src/store/", { area: "storage" });
    expect(paths(hits, "dir")).toEqual([]);
    expect(paths(findInParity("src/store/", { skip: ["docs"] }), "dir")).toEqual([]);
  });

  test("nearestNames under an area and under skip", () => {
    expect(nearestInParity("openGrph", { area: "_opening" })).toEqual(["GraphStore.openGraph"]);
    const skipped = nearestInParity("openGrph", { skip: ["_opening"] });
    expect(skipped).toContain("openGraph");
    expect(skipped).not.toContain("GraphStore.openGraph");
    expect(nearestInParity("readR", { skip: ["storage"] })).toEqual([]);
  });

  test("an unknown area throws the words of UnknownAreaError", () => {
    for (const areas of [{ area: "nowhere" }, { area: "storage", skip: ["nowhere"] }, { skip: ["docs", "elsewhere"] }] as AreaOptions[]) {
      const expected = frozen.value<string>(`unknown area message ${JSON.stringify(areas)}`);
      expect(expected).toStartWith("no area ");
      expect(expected).toContain("; the areas are tests, ");
      expect(thrownMessage(() => findNative(dbFile, BASE_LAYER, "openGraph", 10, areas))).toBe(expected);
      expect(thrownMessage(() => nearestNamesNative(dbFile, BASE_LAYER, "openGrph", areas))).toBe(expected);
    }
  });

  test("skip: [] and no areas answer as no filter does", () => {
    for (const areas of [{ skip: [] }, {}] as AreaOptions[]) {
      frozen.expect(`find ${JSON.stringify(["graph store", 20])}`, findNative(dbFile, BASE_LAYER, "graph store", 20, areas));
      frozen.expect(`nearestNames ${JSON.stringify("openGrph")}`, nearestNamesNative(dbFile, BASE_LAYER, "openGrph", areas));
      expect(findInParity("src/store/", areas)[0]).toMatchObject({ kind: "dir", path: "src/store" });
    }
  });
});

// The order a lookup reads a name in (docs/CODE_GRAPH.md, "A lookup by name takes the exact name first").
describe("the order a name is read in", () => {
  const LAYER = "layer";
  let repo: string;
  let graph: string;

  beforeAll(async () => {
    repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-names-")));
    const sha = gitRepo(repo, {
      ".gitignore": ".code-graph/\n",
      "src/build.cc": "namespace build {\nint run() { return 1; }\nint retries() { return 2; }\nint sumUp() { return 3; }\n}\n",
      "src/check.cc": "namespace check {\nint run() { return 1; }\nint total() { return 2; }\n}\n",
      "src/total.cc": "int total() { return 1; }\nint SUMUP() { return 2; }\n",
      "src/status.h": "namespace n {\nstruct Status {\n  struct Code { int value; };\n  bool ok() { return true; }\n};\n}\n",
      "src/call.ts": "export function call(box) { return box.Status(); }\n",
      "config/app.json": '{ "retries": 3 }\n',
    });
    const db = openGraphDb(repo, null);
    try {
      await buildLayer(db, repo, sha, LAYER, { force: true, strategy: "name-based" });
    } finally {
      db.close();
    }
    graph = graphDbPath(repo);
  }, 120_000);

  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  /** What `symbol` and `impact` both answer for the name, as path#name. */
  function found(name: string, file?: string): string[] {
    const cards = lookupSymbolNative(graph, LAYER, name, file).cards.map((c) => `${c.symbol.path}#${c.symbol.qualifiedName}`).sort();
    const answer = impactNative(graph, LAYER, name, file === undefined ? {} : { path: file });
    const symbols = answer.symbol === null ? (answer.miss.candidates ?? []) : [answer.symbol];
    expect(symbols.map((s) => `${s.path}#${s.qualifiedName}`).sort()).toEqual(cards);
    return cards;
  }

  test("code that has the name exactly answers alone, though nested code ends in it", () => {
    expect(found("total")).toEqual(["src/total.cc#total"]);
  });

  test("then the code whose full name ends in it: a nested function, a type and a dotted ending", () => {
    expect(found("Status")).toEqual(["src/status.h#n.Status"]);
    expect(found("Code")).toEqual(["src/status.h#n.Status.Code"]);
    expect(found("Status.Code")).toEqual(["src/status.h#n.Status.Code"]);
    expect(found("Status.ok")).toEqual(["src/status.h#n.Status.ok"]);
    expect(found("sumUp")).toEqual(["src/build.cc#build.sumUp"]);
    expect(scopeNative(graph, LAYER, { objective: "", anchors: ["sumUp"] }).files.filter((f) => f.via.includes("anchor")).map((f) => f.path)).toEqual(["src/build.cc"]);
  });

  test("several are all candidates, and a file picks one, also where another file has the name exactly", () => {
    expect(found("run")).toEqual(["src/build.cc#build.run", "src/check.cc#check.run"]);
    expect(found("run", "src/check.cc")).toEqual(["src/check.cc#check.run"]);
    expect(found("src/check.cc#total")).toEqual(["src/check.cc#check.total"]);
  });

  test("then the whole name with letter case ignored; an ending in another case is only the first of the nearest names", () => {
    expect(found("sumup")).toEqual(["src/total.cc#SUMUP"]);
    const nearest = (name: string) => lookupSymbolNative(graph, LAYER, name).nearest?.map((n) => `${n.path}#${n.qualifiedName}`);
    for (const [name, nested] of [["RUN", ["src/build.cc#build.run", "src/check.cc#check.run"]], ["STATUS.code", ["src/status.h#n.Status.Code"]]] as const) {
      expect(found(name)).toEqual([]);
      expect(nearest(name)?.slice(0, nested.length)).toEqual([...nested]);
    }
  });

  test("a settings key gives way to nested code of its name, and its file reaches it", () => {
    expect(found("retries")).toEqual(["src/build.cc#build.retries"]);
    expect(lookupSymbolNative(graph, LAYER, "retries").leftOut).toBe(1);
    expect(found("config/app.json#retries")).toEqual(["config/app.json#retries"]);
  });

  test("a name that finds nothing is still a miss, and the unresolved calls of a nested name are listed", () => {
    expect(found("tatus")).toEqual([]);
    expect(unresolvedCallsNative(graph, LAYER, { name: "Status" }).totalCalls).toBe(1);
  });
});
