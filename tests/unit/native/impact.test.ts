// impact, testsFor and callPaths from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read
// side"): each answers exactly what its twin in the deleted src/impact.ts answered on the same graph.db
// and layer, frozen in tests/fixtures/expected/unit/native/impact.json (tests/lib/frozen.ts). The graph
// is built with type-based resolution, so member calls get may edges; a test function placed in a
// production file is written with the package's area API. Each test also asserts the case it claims is in the answer, so no parity
// passes on an empty list. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, type ImpactAnswer, IMPACT_LIMIT, IMPACT_LIMIT_MAX, openGraphDb, type PathAnswer, PATH_MAX_DEPTH_CAP, PATHS_MAX, TESTS_AREA, type TestsForAnswer, upsertArea } from "../../../src/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { callPathsNative, type ImpactOptions, impactNative, testsForNative } from "../../../src/native/index.ts";
import { git } from "../../lib/git.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";
import { ensureNativeAddon } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const HUMAN: Actor = { kind: "human" };
const frozen = frozenAnswers(import.meta.path);
const lines = (...l: string[]) => [...l, ""].join("\n");
const pad = (i: number) => String(i).padStart(2, "0");
/** More callers of one function than an impact page lists by default. */
const HUB_CALLERS = IMPACT_LIMIT + 12;
/** More call paths between two functions than a path answer lists. */
const FAN = PATHS_MAX + 2;
/** A layered graph whose partial paths, WIDE ** WIDE_LAYERS, pass PATH_SEARCH_BUDGET (100 000) before any reaches the goal. */
const WIDE = 10;
const WIDE_LAYERS = 5;

const wideName = (layer: number, i: number) => `w${layer}_${i}`;
const wideCalls = (layer: number) => Array.from({ length: WIDE }, (_, i) => `${wideName(layer, i)}()`).join(" + ");

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\nnode_modules/\n",
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true } }),
  // Callers at depth 1, 2 and 3, and a cycle between ping and pong.
  "src/chain.ts": lines(
    "export function leaf(): number { return 1; }",
    "export function mid(): number { return leaf(); }",
    "export function top(): number { return mid(); }",
    "export function apex(): number { return top(); }",
    "export function ping(n: number): number { return n > 0 ? pong(n - 1) : leaf(); }",
    "export function pong(n: number): number { return ping(n); }",
    "export function twin(): number { return 4; }",
  ),
  "src/dup.ts": "export function twin(): number { return 5; }\n",
  // Covering tests at several depths: a call into leaf, a call into top, and an import of mid only.
  "tests/leaf.test.ts": lines('import { leaf } from "../src/chain";', "leaf();"),
  "tests/top.test.ts": lines('import { top } from "../src/chain";', "top();"),
  "tests/mid.test.ts": lines('import { mid } from "../src/chain";', "export const checked = mid;"),
  // A test function inside a production file, placed in the tests area.
  "src/selftest.ts": lines('import { leaf } from "./chain";', "export function testLeaf(): number { return leaf(); }"),
  // More callers of one function than a page lists.
  "src/hub.ts": lines("export function hub(): number { return 0; }", ...Array.from({ length: HUB_CALLERS }, (_, i) => `export function useHub${pad(i)}(): number { return hub(); }`)),
  // A member declared with no body, filled by two classes: may edges from the call in go, and a caller of go with a test.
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
    "  go(new FastRunner());",
    "}",
  ),
  "tests/runners.test.ts": lines('import { start } from "../src/runners";', "start();"),
  // A field, a settings key and a table, each with code that reads or writes it, and a test that reads the field.
  "src/basket.ts": lines(
    "export class Basket { size = 0; }",
    "export function fill(b: Basket): void { b.size += 1; }",
    "export function weigh(b: Basket): number { return b.size; }",
    "export function bill(b: Basket): number { return weigh(b); }",
  ),
  "tests/basket.test.ts": lines('import type { Basket } from "../src/basket";', "declare const b: Basket;", "b.size;"),
  "config/app.json": '{ "server": { "port": 1 } }\n',
  "src/serve.ts": lines('import conf from "../config/app.json";', "export function servePort(): number { return conf.server.port; }"),
  "src/rows.ts": lines(
    "declare const db: { query(sql: string): { all(): unknown[]; run(): void } };",
    'export function addRow(): void { db.query("INSERT INTO rows_kept (id) VALUES (1)").run(); }',
    'export function allRows(): unknown[] { return db.query("SELECT id FROM rows_kept").all(); }',
  ),
  // Two paths of equal length.
  "src/diamond.ts": lines(
    "export function dBottom(): number { return 0; }",
    "export function dLeft(): number { return dBottom(); }",
    "export function dRight(): number { return dBottom(); }",
    "export function dTop(): number { return dLeft() + dRight(); }",
  ),
  // More paths than a path answer lists.
  "src/fan.ts": lines(
    "export function fanEnd(): number { return 0; }",
    ...Array.from({ length: FAN }, (_, i) => `export function fan${pad(i)}(): number { return fanEnd(); }`),
    `export function fanStart(): number { return ${Array.from({ length: FAN }, (_, i) => `fan${pad(i)}()`).join(" + ")}; }`,
  ),
  // A graph wide enough to spend the path search budget.
  "src/wide.ts": lines(
    "export function wEnd(): number { return 0; }",
    ...Array.from({ length: WIDE }, (_, i) => `export function ${wideName(WIDE_LAYERS, i)}(): number { return wEnd(); }`),
    ...Array.from({ length: WIDE_LAYERS - 1 }, (_, k) => WIDE_LAYERS - 1 - k).flatMap((layer) =>
      Array.from({ length: WIDE }, (_, i) => `export function ${wideName(layer, i)}(): number { return ${wideCalls(layer + 1)}; }`),
    ),
    `export function wStart(): number { return ${wideCalls(1)}; }`,
  ),
};

let project: string;
let store: Store;
let dbFile: string;

beforeAll(async () => {
  ensureNativeAddon();
  // Type-based resolution loads the TypeScript compiler from code-graph's tools folder.
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-impact-")));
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
    const placed = upsertArea(db, HUMAN, { name: TESTS_AREA, purpose: "The tests.", include: [], exclude: [], symbols: [{ path: "src/selftest.ts", qualifiedName: "testLeaf" }] }, commit);
    if ("reason" in placed) throw new Error(placed.reason);
  } finally {
    db.close();
  }
}, 600_000);

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

type Found = Extract<ImpactAnswer, { symbol: object }>;
type PathsFound = Extract<PathAnswer, { paths: unknown }>;

/** Asserts impactNative answers what impact answered for `name` and `options`, and returns the answer. */
function impactParity(name: string, options?: ImpactOptions): ImpactAnswer {
  return frozen.expect(`impact ${JSON.stringify([name, options ?? null])}`, impactNative(dbFile, BASE_LAYER, name, options));
}

/** The answer of an impact in parity that found its symbol. */
function foundParity(name: string, options?: ImpactOptions): Found {
  const answer = impactParity(name, options);
  if (answer.symbol === null) throw new Error(`expected a symbol, got ${JSON.stringify(answer)}`);
  return answer as Found;
}

function testsForParity(names: string[]): TestsForAnswer {
  return frozen.expect(`testsFor ${JSON.stringify(names)}`, testsForNative(dbFile, BASE_LAYER, names));
}

function pathsParity(from: string, to: string, maxDepth?: number): PathAnswer {
  return frozen.expect(`callPaths ${JSON.stringify([from, to, maxDepth ?? null])}`, callPathsNative(dbFile, BASE_LAYER, from, to, maxDepth));
}

function foundPaths(from: string, to: string, maxDepth?: number): PathsFound {
  const answer = pathsParity(from, to, maxDepth);
  if (!("paths" in answer)) throw new Error(`expected paths, got ${JSON.stringify(answer)}`);
  return answer;
}

const depths = (answer: Found) => Object.fromEntries(answer.callers.map((c) => [c.qualifiedName, c.depth]));
const names = (path: PathsFound["paths"][number]) => path.steps.map((s) => s.qualifiedName);

describe("impact from the Rust addon: the walk", () => {
  test("callers at depth 1, 2 and 3, and a cycle walked once", () => {
    const answer = foundParity("leaf");
    expect(depths(answer)).toMatchObject({ mid: 1, ping: 1, top: 2, pong: 2, apex: 3 });
    expect(answer.callers.filter((c) => c.qualifiedName === "ping")).toHaveLength(1);
    expect(answer.callers.find((c) => c.qualifiedName === "apex")).toMatchObject({ calls: "top" });
    expect(answer.depth).toBeNull();
  });

  test("a maxDepth cut", () => {
    const answer = foundParity("leaf", { maxDepth: 2 });
    expect(answer.depth).toBe(2);
    expect(Math.max(...answer.callers.map((c) => c.depth))).toBe(2);
    expect(depths(answer).apex).toBeUndefined();
    expect(foundParity("leaf", { maxDepth: 0 }).callers).toEqual([]);
  });

  test("covering tests reached at several depths, by a call, by an import and by a test placed in a production file", () => {
    const answer = foundParity("leaf");
    const byTest = Object.fromEntries(answer.tests.map((t) => [t.test, t.depth]));
    expect(byTest).toMatchObject({ "tests/leaf.test.ts": 1, "src/selftest.ts#testLeaf": 1, "tests/mid.test.ts": 2, "tests/top.test.ts": 3 });
    expect(answer.callers.some((c) => c.path.startsWith("tests/") || c.qualifiedName === "testLeaf")).toBe(false);
  });

  test("a module given by path, and by ./ path", () => {
    const answer = foundParity("src/chain.ts");
    expect(answer.symbol.kind).toBe("file");
    expect(answer.tests.length).toBeGreaterThan(0);
    expect(foundParity("./src/chain.ts").symbol.kind).toBe("file");
  });
});

describe("impact from the Rust addon: paging", () => {
  test("the default page stops at IMPACT_LIMIT and counts the rest", () => {
    const answer = foundParity("hub");
    expect(answer.total).toBe(HUB_CALLERS);
    expect(answer.callers).toHaveLength(IMPACT_LIMIT);
    expect(answer.more).toBe(HUB_CALLERS - IMPACT_LIMIT);
  });

  test("limit and offset page past IMPACT_LIMIT, and an offset past the end", () => {
    const page = foundParity("hub", { limit: 5, offset: IMPACT_LIMIT + 3 });
    expect(page.callers).toHaveLength(5);
    expect(page).toMatchObject({ offset: IMPACT_LIMIT + 3, limit: 5, more: HUB_CALLERS - IMPACT_LIMIT - 8 });
    const past = foundParity("hub", { offset: HUB_CALLERS + 4 });
    expect(past.callers).toEqual([]);
    expect(past.more).toBe(0);
  });

  test("a limit above IMPACT_LIMIT_MAX is taken as given", () => {
    const answer = foundParity("hub", { limit: IMPACT_LIMIT_MAX + 1 });
    expect(answer.limit).toBe(IMPACT_LIMIT_MAX + 1);
    expect(answer.callers).toHaveLength(HUB_CALLERS);
    expect(answer.more).toBe(0);
  });
});

describe("impact from the Rust addon: data", () => {
  const uses = (answer: Found) => answer.callers.map((c) => c.dataUse ?? `${c.qualifiedName} calls ${c.calls}`);

  test("the code that reads or writes a field, a settings key or a table, and that of a type's fields and a section's keys", () => {
    const field = foundParity("Basket.size");
    expect(uses(field)).toEqual(["fill writes Basket.size", "weigh reads Basket.size", "bill calls weigh"]);
    expect(field.tests.map((t) => t.test)).toEqual(["tests/basket.test.ts"]);
    expect(uses(foundParity("server.port"))).toEqual(["servePort reads server.port"]);
    expect(uses(foundParity("server"))).toEqual(["servePort reads server.port"]);
    expect(uses(foundParity("rows_kept"))).toEqual(["addRow writes rows_kept", "allRows reads rows_kept"]);
    const type = foundParity("Basket");
    expect(uses(type)).toEqual(["bill calls Basket", "fill writes Basket.size", "weigh reads Basket.size"]);
    expect(type.callers.map((c) => c.typeUse)).toEqual(["bill uses Basket as a type", "fill uses Basket as a type", "weigh uses Basket as a type"]);
    expect(testsForParity(["Basket.size"]).tests.map((t) => t.test)).toEqual(["tests/basket.test.ts"]);
  });

  test("a writer does not reach the data's other readers", () => {
    expect(foundParity("fill")).toMatchObject({ callers: [], tests: [] });
    expect(foundParity("addRow")).toMatchObject({ callers: [], tests: [] });
  });
});

describe("impact from the Rust addon: may edges", () => {
  test("includePossible lists the callers through possible dispatch calls apart, labelled, with their tests", () => {
    const answer = foundParity("FastRunner.run", { includePossible: true });
    expect(answer.callers).toEqual([]);
    expect(answer.possibleCallers?.find((c) => c.qualifiedName === "go")?.label).toMatch(/^possible, 1 of \d+$/);
    expect(answer.possibleCallers?.find((c) => c.qualifiedName === "start")).toMatchObject({ depth: 2, label: "possible" });
    expect(answer.possibleTests?.map((t) => t.test)).toContain("tests/runners.test.ts");
    expect(answer.possibleTotal).toBe(answer.possibleCallers?.length);
  });

  test("without includePossible, no possible key is set", () => {
    const answer = foundParity("FastRunner.run");
    expect("possibleCallers" in answer).toBe(false);
  });

  test("possible callers page with the same limit and offset", () => {
    const answer = foundParity("FastRunner.run", { includePossible: true, limit: 1, offset: 1 });
    expect(answer.possibleCallers).toHaveLength(1);
    expect(answer.possibleMore).toBe(answer.possibleTotal! - 2);
    const tests = foundParity("FastRunner.run", { includePossible: true, limit: 1 });
    expect(tests.possibleTests).toHaveLength(1);
    expect(tests.possibleTestMore).toBe(tests.possibleTestTotal! - 1);
  });
});

describe("impact from the Rust addon: names", () => {
  test("a name with several candidates", () => {
    const answer = impactParity("twin");
    expect(answer.symbol === null && answer.miss.candidates?.map((c) => c.path).sort()).toEqual(["src/chain.ts", "src/dup.ts"]);
  });

  test("a typo answered with nearest", () => {
    const answer = impactParity("leaff");
    expect(answer.symbol === null && answer.miss.nearest?.map((n) => n.qualifiedName)).toContain("leaf");
  });

  test("path given, as an option and as path#name", () => {
    expect(foundParity("twin", { path: "src/dup.ts" }).symbol.path).toBe("src/dup.ts");
    expect(foundParity("src/dup.ts#twin").symbol.path).toBe("src/dup.ts");
  });
});

describe("testsFor from the Rust addon", () => {
  test("several names, one missing and one ambiguous", () => {
    const answer = testsForParity(["leaf", "top", "zzqqxxvv", "twin"]);
    expect(answer.symbols.map((s) => s.qualifiedName)).toEqual(["leaf", "top"]);
    expect(answer.misses.map((m) => m.name)).toEqual(["zzqqxxvv", "twin"]);
    expect(answer.misses[1]!.candidates).toHaveLength(2);
    expect(answer.tests.find((t) => t.test === "tests/top.test.ts")).toMatchObject({ symbol: "top", depth: 1 });
    expect(answer.tests.find((t) => t.test === "tests/leaf.test.ts")).toMatchObject({ symbol: "leaf" });
  });
});

describe("callPaths from the Rust addon", () => {
  test("a direct call, its first step with no callLine and the next with the call's line", () => {
    const answer = foundPaths("mid", "leaf");
    expect(answer.paths).toHaveLength(1);
    expect(answer.paths[0]!.length).toBe(1);
    expect("callLine" in answer.paths[0]!.steps[0]!).toBe(false);
    expect(answer.paths[0]!.steps[1]!.callLine).toBe(2);
  });

  test("two paths of equal length, in the same order", () => {
    const answer = foundPaths("dTop", "dBottom");
    expect(answer.paths.map(names)).toEqual(expect.arrayContaining([["dTop", "dLeft", "dBottom"], ["dTop", "dRight", "dBottom"]]));
    expect(answer.paths).toHaveLength(2);
  });

  test("more than PATHS_MAX paths are cut", () => {
    const answer = foundPaths("fanStart", "fanEnd");
    expect(answer.paths).toHaveLength(PATHS_MAX);
    expect(answer.cut).toBe(true);
  });

  test("no path, within the default depth and within a depth too short", () => {
    const none = foundPaths("leaf", "apex");
    expect(none.paths).toEqual([]);
    expect(none.note).toContain("No call path");
    const short = foundPaths("apex", "leaf", 2);
    expect(short.paths).toEqual([]);
    expect(short.note).toContain("within 2 calls");
  });

  test("a maxDepth above the cap is taken as given", () => {
    const answer = foundPaths("apex", "leaf", PATH_MAX_DEPTH_CAP + 5);
    expect(answer.maxDepth).toBe(PATH_MAX_DEPTH_CAP + 5);
    expect(answer.paths.map(names)).toContainEqual(["apex", "top", "mid", "leaf"]);
  });

  test("a from or a to missing, and one ambiguous", () => {
    const missing = pathsParity("zzqqxxvv", "leaf");
    expect("misses" in missing && missing.misses).toHaveLength(1);
    expect(missing.from).toBeNull();
    expect(missing.to?.qualifiedName).toBe("leaf");
    const ambiguous = pathsParity("leaf", "twin");
    expect("misses" in ambiguous && ambiguous.misses[0]!.candidates).toHaveLength(2);
    expect(ambiguous.to).toBeNull();
    const both = pathsParity("leaff", "twin");
    expect("misses" in both && both.misses).toHaveLength(2);
  });

  test("a cycle on the way is not walked twice", () => {
    const answer = foundPaths("pong", "leaf");
    expect(answer.paths.map(names)).toContainEqual(["pong", "ping", "leaf"]);
    for (const p of answer.paths) expect(new Set(names(p)).size).toBe(p.steps.length);
  });

  test("a graph wide enough to spend PATH_SEARCH_BUDGET is cut", () => {
    const answer = foundPaths("wStart", "wEnd");
    expect(answer.cut).toBe(true);
    expect(answer.paths).toEqual([]);
  });
});
