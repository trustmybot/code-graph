// The edges from one area into another: a small repo with a ui area and a db area, indexed with the
// command line, whose calls and imports areaEdges groups by file pair, sums by area, or lays out as
// a matrix, narrowed by kind and paged.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "./rust-cli.ts";
import { type Actor, AREA_EDGE_SAMPLES, areaEdges, openGraphDb, UnknownAreaError, upsertArea } from "../../src/index.ts";
import { gitRepo } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";

setDefaultTimeout(30_000);

const ACTOR: Actor = { kind: "human" };

const SAVES = Array.from({ length: AREA_EDGE_SAMPLES + 2 }, (_, i) => `  save(${i});`);

const LAYERED = {
  "src/db/store.ts": ["export function save(value: number): number {", "  return value;", "}", ""].join("\n"),
  "src/ui/form.ts": [
    'import { save } from "../db/store.ts";',
    'import { log } from "../util/log.ts";',
    'import { show } from "./view.ts";',
    "",
    "export function submit(): number {",
    "  log();",
    "  show();",
    "  return save(1);",
    "}",
    "",
    "export function retry(): number {",
    "  return save(2);",
    "}",
    "",
  ].join("\n"),
  "src/ui/view.ts": ["export function show(): void {}", ""].join("\n"),
  "src/ui/bulk.ts": ['import { save } from "../db/store.ts";', "", "export function saveMany(): void {", ...SAVES, "}", ""].join("\n"),
  "src/util/log.ts": ["export function log(): void {}", ""].join("\n"),
};

let scratch: string;
let repo: string;
let db: Database;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-area-edges-")));
  repo = path.join(scratch, "layered");
  const commit = gitRepo(repo, LAYERED);
  const err: string[] = [];
  expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: repo })).toBe(0);
  expect(err.join("\n")).toBe("");
  db = openGraphDb(repo);
  expect("area" in upsertArea(db, ACTOR, { name: "ui", purpose: "The screens.", include: ["src/ui/**"], exclude: [] }, commit)).toBe(true);
  expect("area" in upsertArea(db, ACTOR, { name: "db", purpose: "The store.", include: ["src/db/**"], exclude: [] }, commit)).toBe(true);
});

afterAll(() => {
  db.close();
  rmSync(scratch, { recursive: true, force: true });
});

describe("from one area to another", () => {
  test("lists the file pairs from ui to db with counts and sample edges, calls and imports both", () => {
    const answer = areaEdges(db, MAIN_LAYER, { from: "ui", to: "db" });
    if (answer.view !== "pairs") throw new Error(`expected pairs, got ${answer.view}`);
    expect(answer.pairs.map((p) => [p.source, p.target, p.count])).toEqual([
      ["src/ui/bulk.ts", "src/db/store.ts", SAVES.length + 1],
      ["src/ui/form.ts", "src/db/store.ts", 3],
    ]);
    expect(answer.total).toBe(2);
    expect(answer.edges).toBe(SAVES.length + 4);
    const form = answer.pairs[1]!;
    expect(form.samples.filter((s) => s.kind === "call").map((s) => [s.caller, s.callee])).toEqual([
      ["submit", "save"],
      ["retry", "save"],
    ]);
    expect(form.samples.filter((s) => s.kind === "import").map((s) => s.callee)).toHaveLength(1);
    expect(form.samples.find((s) => s.caller === "submit")!.line).toBe(8);
    expect(form.more).toBe(0);
  });

  test("caps the sample edges of a pair and gives how many more", () => {
    const answer = areaEdges(db, MAIN_LAYER, { from: "ui", to: "db" });
    if (answer.view !== "pairs") throw new Error(`expected pairs, got ${answer.view}`);
    const bulk = answer.pairs[0]!;
    expect(bulk.samples).toHaveLength(AREA_EDGE_SAMPLES);
    expect(bulk.more).toBe(bulk.count - AREA_EDGE_SAMPLES);
  });

  test("kind narrows to calls or to imports", () => {
    const calls = areaEdges(db, MAIN_LAYER, { from: "ui", to: "db", kind: "call" });
    const imports = areaEdges(db, MAIN_LAYER, { from: "ui", to: "db", kind: "import" });
    if (calls.view !== "pairs" || imports.view !== "pairs") throw new Error("expected pairs");
    expect(calls.kind).toBe("call");
    expect(calls.edges).toBe(SAVES.length + 2);
    expect(calls.pairs.flatMap((p) => p.samples).every((s) => s.kind === "call")).toBe(true);
    expect(imports.edges).toBe(2);
    expect(imports.pairs.map((p) => [p.source, p.count])).toEqual([
      ["src/ui/bulk.ts", 1],
      ["src/ui/form.ts", 1],
    ]);
  });

  test("limit and offset page the pairs, and the answer gives the totals", () => {
    const first = areaEdges(db, MAIN_LAYER, { from: "ui", to: "db", limit: 1 });
    const second = areaEdges(db, MAIN_LAYER, { from: "ui", to: "db", limit: 1, offset: 1 });
    const past = areaEdges(db, MAIN_LAYER, { from: "ui", to: "db", offset: 5 });
    if (first.view !== "pairs" || second.view !== "pairs" || past.view !== "pairs") throw new Error("expected pairs");
    expect(first.pairs.map((p) => p.source)).toEqual(["src/ui/bulk.ts"]);
    expect(second.pairs.map((p) => p.source)).toEqual(["src/ui/form.ts"]);
    expect(past.pairs).toEqual([]);
    for (const answer of [first, second, past]) expect([answer.total, answer.edges]).toEqual([2, SAVES.length + 4]);
    expect([first.limit, second.offset, past.limit]).toEqual([1, 1, 20]);
  });

  test("an edge the other way is not listed", () => {
    const answer = areaEdges(db, MAIN_LAYER, { from: "db", to: "ui" });
    if (answer.view !== "pairs") throw new Error(`expected pairs, got ${answer.view}`);
    expect([answer.total, answer.edges, answer.pairs]).toEqual([0, 0, []]);
  });
});

describe("summaries and the matrix", () => {
  test("with only from, counts the edges to each other area, the files in no area included, most first, and leaves out ui's own", () => {
    const answer = areaEdges(db, MAIN_LAYER, { from: "ui" });
    if (answer.view !== "from") throw new Error(`expected from, got ${answer.view}`);
    // Two calls and an import to log.ts, in no area; view.ts is in ui and left out.
    expect(answer.rows).toEqual([
      { area: "db", count: SAVES.length + 4 },
      { area: null, count: 2 },
    ]);
    expect(answer.total).toBe(2);
    expect(answer.edges).toBe(SAVES.length + 6);
  });

  test("with only to, counts the edges into it from each other area", () => {
    const answer = areaEdges(db, MAIN_LAYER, { to: "db", kind: "import" });
    if (answer.view !== "to") throw new Error(`expected to, got ${answer.view}`);
    expect(answer.rows).toEqual([{ area: "ui", count: 2 }]);
  });

  test("with neither, a matrix of the area pairs that have edges, with no edge inside one area and no file outside the areas", () => {
    const answer = areaEdges(db, MAIN_LAYER);
    if (answer.view !== "matrix") throw new Error(`expected matrix, got ${answer.view}`);
    expect(answer.rows).toEqual([{ from: "ui", to: "db", count: SAVES.length + 4 }]);
    expect(answer.total).toBe(1);
  });

  test("a summary pages its rows", () => {
    const answer = areaEdges(db, MAIN_LAYER, { from: "ui", limit: 1, offset: 1 });
    if (answer.view !== "from") throw new Error(`expected from, got ${answer.view}`);
    expect(answer.rows).toEqual([{ area: null, count: 2 }]);
    expect(answer.total).toBe(2);
  });
});

describe("refusals", () => {
  test("an unknown area is refused with the areas the graph has", () => {
    expect(() => areaEdges(db, MAIN_LAYER, { from: "nowhere" })).toThrow(UnknownAreaError);
    expect(() => areaEdges(db, MAIN_LAYER, { from: "ui", to: "nowhere" })).toThrow("no area nowhere in the code graph; the areas are tests, db, ui");
  });

  test("a limit or offset out of range is refused with the value given", () => {
    expect(() => areaEdges(db, MAIN_LAYER, { limit: 0 })).toThrow("limit must be a whole number from 1 to 100, got 0");
    expect(() => areaEdges(db, MAIN_LAYER, { limit: 101 })).toThrow("limit must be a whole number from 1 to 100, got 101");
    expect(() => areaEdges(db, MAIN_LAYER, { offset: -1 })).toThrow("offset must be a whole number from 0, got -1");
  });
});

// A barrel: run.ts imports two names through graph/index.ts, whose import edges target the file itself.
const BARREL = {
  "src/engine/graph/node.ts": ["export function node(): void {}", ""].join("\n"),
  "src/engine/graph/walk.ts": ['import { node } from "./node.ts";', "", "export function walk(): void {", "  node();", "}", ""].join("\n"),
  "src/engine/graph/index.ts": ['export { node } from "./node.ts";', 'export { walk } from "./walk.ts";', ""].join("\n"),
  "src/engine/run.ts": ['import { node, walk } from "./graph/index.ts";', "", "export function run(): void {", "  walk();", "  node();", "}", ""].join("\n"),
};

describe("import samples", () => {
  let barrel: Database;

  beforeAll(async () => {
    const dir = path.join(scratch, "barrel");
    const commit = gitRepo(dir, BARREL);
    const err: string[] = [];
    expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: dir })).toBe(0);
    expect(err.join("\n")).toBe("");
    barrel = openGraphDb(dir);
    expect("area" in upsertArea(barrel, ACTOR, { name: "run", purpose: "The runner.", include: ["src/engine/run.ts"], exclude: [] }, commit)).toBe(true);
    expect("area" in upsertArea(barrel, ACTOR, { name: "graph", purpose: "The graph.", include: ["src/engine/graph/**"], exclude: [] }, commit)).toBe(true);
  });

  afterAll(() => barrel.close());

  test("an import through a barrel names each imported symbol, not the barrel's path", () => {
    const answer = areaEdges(barrel, MAIN_LAYER, { from: "run", to: "graph", kind: "import" });
    if (answer.view !== "pairs") throw new Error(`expected pairs, got ${answer.view}`);
    expect(answer.pairs.map((p) => [p.source, p.target, p.count])).toEqual([["src/engine/run.ts", "src/engine/graph/index.ts", 2]]);
    expect(answer.pairs[0]!.samples.map((s) => s.callee).sort()).toEqual(["node", "walk"]);
  });

  test("a call sample still names the target symbol", () => {
    const answer = areaEdges(barrel, MAIN_LAYER, { from: "run", to: "graph", kind: "call" });
    if (answer.view !== "pairs") throw new Error(`expected pairs, got ${answer.view}`);
    expect(answer.pairs.flatMap((p) => p.samples).map((s) => [s.caller, s.callee]).sort()).toEqual([
      ["run", "node"],
      ["run", "walk"],
    ]);
  });
});

// Nested areas: engine holds all of src/engine, graph only src/engine/graph. An edge between two graph
// files lies inside the part both areas share and counts in neither direction.
const NESTED = {
  "src/engine/graph/node.ts": ["export function node(): void {}", ""].join("\n"),
  "src/engine/graph/walk.ts": ['import { node } from "./node.ts";', 'import { step } from "../run.ts";', "", "export function walk(): void {", "  node();", "  step();", "}", ""].join("\n"),
  "src/engine/run.ts": ['import { walk } from "./graph/walk.ts";', "", "export function step(): void {}", "", "export function run(): void {", "  walk();", "}", ""].join("\n"),
};

describe("nested areas", () => {
  let nested: Database;

  beforeAll(async () => {
    const dir = path.join(scratch, "nested");
    const commit = gitRepo(dir, NESTED);
    const err: string[] = [];
    expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: dir })).toBe(0);
    expect(err.join("\n")).toBe("");
    nested = openGraphDb(dir);
    expect("area" in upsertArea(nested, ACTOR, { name: "engine", purpose: "The engine.", include: ["src/engine/**"], exclude: [] }, commit)).toBe(true);
    expect("area" in upsertArea(nested, ACTOR, { name: "graph", purpose: "The graph.", include: ["src/engine/graph/**"], exclude: [] }, commit)).toBe(true);
  });

  afterAll(() => nested.close());

  const pairsOf = (from: string, to: string): [string, string, number][] => {
    const answer = areaEdges(nested, MAIN_LAYER, { from, to });
    if (answer.view !== "pairs") throw new Error(`expected pairs, got ${answer.view}`);
    return answer.pairs.map((p) => [p.source, p.target, p.count]);
  };

  test("an edge from a file only in engine into graph counts engine to graph, and one between graph files counts for neither", () => {
    // run.ts imports and calls walk; walk.ts to node.ts is inside graph and left out.
    expect(pairsOf("engine", "graph")).toEqual([["src/engine/run.ts", "src/engine/graph/walk.ts", 2]]);
  });

  test("an edge from a graph file to a file only in engine counts graph to engine, and one between graph files counts for neither", () => {
    expect(pairsOf("graph", "engine")).toEqual([["src/engine/graph/walk.ts", "src/engine/run.ts", 2]]);
  });

  test("the summaries and the matrix agree with the pairs", () => {
    const from = areaEdges(nested, MAIN_LAYER, { from: "engine" });
    const to = areaEdges(nested, MAIN_LAYER, { to: "engine" });
    const matrix = areaEdges(nested, MAIN_LAYER);
    if (from.view !== "from" || to.view !== "to" || matrix.view !== "matrix") throw new Error("unexpected views");
    expect([from.rows, from.edges]).toEqual([[{ area: "graph", count: 2 }], 2]);
    expect([to.rows, to.edges]).toEqual([[{ area: "graph", count: 2 }], 2]);
    expect([matrix.rows, matrix.edges]).toEqual([
      [
        { from: "engine", to: "graph", count: 2 },
        { from: "graph", to: "engine", count: 2 },
      ],
      4,
    ]);
  });
});
