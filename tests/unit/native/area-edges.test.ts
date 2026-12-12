// areaEdges from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read side"): each answer is
// exactly what areaEdges in src/audits/area-edges.ts answers on the same graph.db and layer, through
// expectNativeParity, on every option code_graph_edges takes: from, to, kind, limit and offset, and
// each refusal. The graph is built by today's TypeScript indexer, areas written with the TypeScript
// API. Each test also asserts the case it claims is in the answer, so no parity passes on an empty
// list. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Actor } from "../../../src/actor.ts";
import { AREA_EDGE_SAMPLES, type AreaEdges, areaEdges, type AreaEdgesOptions, AREA_EDGES_LIMIT_MAX } from "../../../src/audits/area-edges.ts";
import { runCli } from "../../../src/cli/run.ts";
import { BASE_LAYER, graphDbPath, openGraphDb } from "../../../src/database/db.ts";
import { upsertArea } from "../../../src/knowledge/index.ts";
import { areaEdgesNative } from "../../../src/native/index.ts";
import { gitRepo } from "../../lib/project.ts";
import { ensureNativeAddon, expectNativeParity } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const HUMAN: Actor = { kind: "human" };
const lines = (...l: string[]) => [...l, ""].join("\n");
/** More calls from one file into another than a pair lists as samples. */
const SAVES = Array.from({ length: AREA_EDGE_SAMPLES + 2 }, (_, i) => `  save(${i});`);

const FILES: Record<string, string> = {
  // ui calls and imports db, more often from bulk.ts than a pair samples, and log.ts in no area.
  "src/db/store.ts": lines("export function save(value: number): number {", "  return value;", "}"),
  "src/ui/form.ts": lines(
    'import { save } from "../db/store.ts";',
    'import { log } from "../util/log.ts";',
    'import { show } from "./view.ts";',
    "export function submit(): number {",
    "  log();",
    "  show();",
    "  return save(1);",
    "}",
    "export function retry(): number {",
    "  return save(2);",
    "}",
  ),
  "src/ui/view.ts": "export function show(): void {}\n",
  "src/ui/bulk.ts": lines('import { save } from "../db/store.ts";', "export function saveMany(): void {", ...SAVES, "}"),
  "src/util/log.ts": "export function log(): void {}\n",
  // cli and api each call db once: a tie in count, ordered by name.
  "src/cli/main.ts": lines('import { save } from "../db/store.ts";', "export function main(): number {", "  return save(3);", "}"),
  "src/api/route.ts": lines('import { save } from "../db/store.ts";', "export function route(): number {", "  return save(4);", "}"),
  // Nested areas: engine holds src/engine, graph src/engine/graph; edges between graph files count for neither.
  "src/engine/graph/node.ts": "export function node(): void {}\n",
  "src/engine/graph/walk.ts": lines('import { node } from "./node.ts";', 'import { step } from "../run.ts";', "export function walk(): void {", "  node();", "  step();", "}"),
  "src/engine/graph/index.ts": lines('export { node } from "./node.ts";', 'export { walk } from "./walk.ts";'),
  "src/engine/run.ts": lines('import { walk } from "./graph/walk.ts";', "export function step(): void {}", "export function run(): void {", "  walk();", "}"),
  // A barrel import: its edge targets the file, and the sample names the imported symbol.
  "src/engine/boot.ts": lines('import { node, walk } from "./graph/index.ts";', "export function boot(): void {", "  walk();", "  node();", "}"),
};

let scratch: string;
let repo: string;
let dbFile: string;

beforeAll(async () => {
  ensureNativeAddon();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-area-edges-")));
  repo = path.join(scratch, "repo");
  const commit = gitRepo(repo, FILES);
  const err: string[] = [];
  expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: repo })).toBe(0);
  expect(err.join("\n")).toBe("");
  dbFile = graphDbPath(repo);
  const db = openGraphDb(repo);
  try {
    for (const [name, include] of [
      ["ui", "src/ui/**"],
      ["db", "src/db/**"],
      ["cli", "src/cli/**"],
      ["api", "src/api/**"],
      ["engine", "src/engine/**"],
      ["graph", "src/engine/graph/**"],
    ] as const) {
      const written = upsertArea(db, HUMAN, { name, purpose: `The ${name}.`, include: [include], exclude: [] }, commit);
      if ("reason" in written) throw new Error(written.reason);
    }
  } finally {
    db.close();
  }
}, 600_000);

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** Asserts areaEdgesNative deep-equals areaEdges for `options`, and returns the answer. */
function edgesParity(options?: AreaEdgesOptions): AreaEdges {
  return expectNativeParity(
    dbFile,
    BASE_LAYER,
    (graph, layer) => areaEdgesNative(graph, layer, options),
    (db, layer) => areaEdges(db, layer, options),
  );
}

function pairsOf(options: AreaEdgesOptions): Extract<AreaEdges, { view: "pairs" }> {
  const answer = edgesParity(options);
  if (answer.view !== "pairs") throw new Error(`expected pairs, got ${answer.view}`);
  return answer;
}

function rowsOf(options: AreaEdgesOptions): Extract<AreaEdges, { view: "from" | "to" }> {
  const answer = edgesParity(options);
  if (answer.view !== "from" && answer.view !== "to") throw new Error(`expected rows, got ${answer.view}`);
  return answer;
}

/** The message `run` throws, or none: a refusal compared through expectNativeParity. */
function refusal(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function refusalParity(options: AreaEdgesOptions): string | null {
  return expectNativeParity(
    dbFile,
    BASE_LAYER,
    (graph, layer) => refusal(() => areaEdgesNative(graph, layer, options)),
    (db, layer) => refusal(() => areaEdges(db, layer, options)),
  );
}

describe("areaEdges from the Rust addon: from and to", () => {
  test("the file pairs from ui to db, calls and imports both, a pair's samples capped with more", () => {
    const answer = pairsOf({ from: "ui", to: "db" });
    expect(answer.pairs.map((p) => [p.source, p.count])).toEqual([
      ["src/ui/bulk.ts", SAVES.length + 1],
      ["src/ui/form.ts", 3],
    ]);
    expect(answer.pairs[0]!.samples).toHaveLength(AREA_EDGE_SAMPLES);
    expect(answer.pairs[0]!.more).toBeGreaterThan(0);
    expect(answer.kind).toBeNull();
  });

  test("an import through a barrel names the imported symbol", () => {
    const answer = pairsOf({ from: "engine", to: "graph", kind: "import" });
    const barrel = answer.pairs.find((p) => p.target === "src/engine/graph/index.ts");
    expect(barrel?.samples.map((s) => s.callee).sort()).toEqual(["node", "walk"]);
  });

  test("nested areas: an edge between graph files counts for neither direction", () => {
    const answer = pairsOf({ from: "graph", to: "engine" });
    expect(answer.pairs.map((p) => [p.source, p.target])).toEqual([["src/engine/graph/walk.ts", "src/engine/run.ts"]]);
  });

  test("an edge the other way is not listed", () => {
    expect(pairsOf({ from: "db", to: "ui" })).toMatchObject({ total: 0, edges: 0, pairs: [] });
  });
});

describe("areaEdges from the Rust addon: kind", () => {
  test("only calls", () => {
    const answer = pairsOf({ from: "ui", to: "db", kind: "call" });
    expect(answer.kind).toBe("call");
    expect(answer.pairs.flatMap((p) => p.samples).every((s) => s.kind === "call")).toBe(true);
    expect(answer.edges).toBe(SAVES.length + 2);
  });

  test("only imports, in the to view", () => {
    const answer = rowsOf({ to: "db", kind: "import" });
    expect(answer.view).toBe("to");
    expect(answer.rows.map((r) => r.area)).toEqual(["ui", "api", "cli"]);
  });
});

describe("areaEdges from the Rust addon: one side and the matrix", () => {
  test("only from: counts by the other area, the files in no area as null", () => {
    const answer = rowsOf({ from: "ui" });
    expect(answer.view).toBe("from");
    expect(answer.rows).toContainEqual({ area: null, count: 2 });
    expect(answer.rows[0]).toMatchObject({ area: "db" });
  });

  test("only to: ties in count ordered by area name", () => {
    const answer = rowsOf({ to: "db" });
    expect(answer.rows.map((r) => r.area)).toEqual(["ui", "api", "cli"]);
    expect(answer.rows[1]!.count).toBe(answer.rows[2]!.count);
  });

  test("neither: the matrix, nested areas both ways and ties by key", () => {
    const answer = edgesParity();
    if (answer.view !== "matrix") throw new Error(`expected matrix, got ${answer.view}`);
    expect(answer.rows).toContainEqual({ from: "engine", to: "graph", count: expect.any(Number) });
    expect(answer.rows).toContainEqual({ from: "graph", to: "engine", count: 2 });
    expect(answer.rows.some((r) => r.from === "ui" && r.to === "db")).toBe(true);
    expect(answer.rows.some((r) => r.from === r.to)).toBe(false);
  });
});

describe("areaEdges from the Rust addon: limit and offset", () => {
  test("pages of pairs", () => {
    expect(pairsOf({ from: "ui", to: "db", limit: 1 }).pairs.map((p) => p.source)).toEqual(["src/ui/bulk.ts"]);
    expect(pairsOf({ from: "ui", to: "db", limit: 1, offset: 1 }).pairs.map((p) => p.source)).toEqual(["src/ui/form.ts"]);
    expect(pairsOf({ from: "ui", to: "db", offset: 5 })).toMatchObject({ total: 2, pairs: [] });
  });

  test("pages of rows and of the matrix", () => {
    expect(rowsOf({ to: "db", limit: 2, offset: 1 }).rows.map((r) => r.area)).toEqual(["api", "cli"]);
    const matrix = edgesParity({ limit: AREA_EDGES_LIMIT_MAX, offset: 1 });
    if (matrix.view !== "matrix") throw new Error(`expected matrix, got ${matrix.view}`);
    expect(matrix.rows).toHaveLength(matrix.total - 1);
    expect([matrix.limit, matrix.offset]).toEqual([AREA_EDGES_LIMIT_MAX, 1]);
  });
});

describe("areaEdges from the Rust addon: refusals", () => {
  test("an unknown area, from or to, names the areas the graph has", () => {
    expect(refusalParity({ from: "nowhere" })).toStartWith("no area nowhere in the code graph; the areas are tests, ");
    expect(refusalParity({ from: "ui", to: "nowhere" })).toStartWith("no area nowhere in the code graph");
  });

  test("a limit or offset out of range names the value given", () => {
    expect(refusalParity({ limit: 0 })).toBe("limit must be a whole number from 1 to 100, got 0");
    expect(refusalParity({ limit: AREA_EDGES_LIMIT_MAX + 1 })).toBe("limit must be a whole number from 1 to 100, got 101");
    expect(refusalParity({ limit: 2.5 })).toBe("limit must be a whole number from 1 to 100, got 2.5");
    expect(refusalParity({ offset: -1 })).toBe("offset must be a whole number from 0, got -1");
  });
});
