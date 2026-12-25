// The text answers of the lookups from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read
// side"): findLines, cardLines, symbolLines, scopeLines, impactLines, testsForLines and pathLines
// write exactly the lines their twins in the deleted src/cli/format.ts wrote, for the same answer from
// the package's lookup on a graph built with type-based resolution. The TypeScript lines are frozen in
// tests/fixtures/expected/unit/native/text-lookups.json (tests/lib/frozen.ts). Each test also asserts
// that the branch it names is in the lines, so no case passes on a branch the fixture never reaches.
// Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BASE_LAYER,
  callPaths,
  find,
  impact,
  IMPACT_LIMIT,
  lookupSymbol,
  nearestNames,
  notReadNote,
  openGraphDb,
  openGraphFileReadOnly,
  PATHS_MAX,
  scope,
  testsFor,
  TESTS_AREA,
  upsertArea,
  upsertConcept,
} from "../../../src/index.ts";
import { cardLinesNative, findLinesNative, impactLinesNative, pathLinesNative, scopeLinesNative, symbolLinesNative, testsForLinesNative } from "../../../src/native/index.ts";
import { git } from "../../lib/git.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { ensureNativeAddon } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const lines = (...l: string[]) => [...l, ""].join("\n");
/** The most callers, callees and tests a card lists (CARD_LIST_MAX of the deleted src/lookups.ts). */
const CARD_LIST_MAX = 50;
const pad = (i: number) => String(i).padStart(2, "0");
/** More callers of one function than a card and an impact page list. */
const OVER_PAGE = Math.max(CARD_LIST_MAX, IMPACT_LIMIT) + 5;
/** More symbols of one name than a lookup answers. */
const HANDLERS = 12;
/** More call paths between two functions than a path answer lists. */
const FAN = PATHS_MAX + 2;
/** A layered graph whose partial paths pass the path search's budget before any reaches the goal. */
const WIDE = 10;
const WIDE_LAYERS = 5;
const wideName = (layer: number, i: number) => `w${layer}_${i}`;
const wideCalls = (layer: number) => Array.from({ length: WIDE }, (_, i) => `${wideName(layer, i)}()`).join(" + ");

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\nnode_modules/\n",
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, resolveJsonModule: true } }),
  // Callers, importers and callees of every state, tests, and a concept.
  "src/core/price.ts": lines(
    'import { spin } from "spinner-kit";',
    "export function round(n: number): number { return n; }",
    "export function price(n: number): number {",
    "  console.log(n);",
    "  return round(n) + spin(n) + (() => n)();",
    "}",
  ),
  "src/core/checkout.ts": lines('import { price } from "./price";', "export function checkout(): number { return price(2); }"),
  "tests/checkout.test.ts": lines('import { checkout } from "../src/core/checkout";', "checkout();"),
  "tests/price.test.ts": lines('import { price } from "../src/core/price";', "price(3);"),
  // More callers of round than a card and an impact page list.
  "src/core/many.ts": lines('import { round } from "./price";', ...Array.from({ length: OVER_PAGE }, (_, i) => `export function useRound${pad(i)}(): number { return round(${i}); }`)),
  // More symbols of one name than a lookup answers.
  ...Object.fromEntries(Array.from({ length: HANDLERS }, (_, i) => [`src/handlers/h${pad(i)}.ts`, `export function handle(): number { return ${i}; }\n`])),
  // Calls of `log` in two states and no definition of it.
  "py/notes.py": lines("def note(x):", '    return x.log("n")'),
  // A member filled by two classes: may edges from the call in go, and a caller of go with a test.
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
  // Settings keys, read and not.
  "config/app.json": lines("{", '  "version": "1.0.0",', '  "server": {', '    "host": "h",', '    "port": 1', "  }", "}"),
  "src/server.ts": lines('import app from "../config/app.json";', "export function readPort(): number {", "  return app.server.port + app.server.port;", "}"),
  // A table written in one function and read in another.
  "db/schema.sql": "CREATE TABLE orders (id INTEGER PRIMARY KEY);\n",
  "src/orders.ts": lines("declare const db: { run(s: string): unknown };", "export function saveOrder(id: number) {", '  db.run("INSERT INTO orders (id) VALUES (" + id + ")");', "}"),
  "src/report.ts": lines("declare const db: { query(s: string): unknown };", "export function countOrders() {", '  return db.query("SELECT count(*) FROM orders");', "}"),
  // A chain of callers with a cycle, two symbols of one name, and tests at several depths.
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
  "tests/leaf.test.ts": lines('import { leaf } from "../src/chain";', "leaf();"),
  "tests/top.test.ts": lines('import { top } from "../src/chain";', "top();"),
  // Two paths of one length, more paths than an answer lists, and a graph that spends the search budget.
  "src/diamond.ts": lines(
    "export function dBottom(): number { return 0; }",
    "export function dLeft(): number { return dBottom(); }",
    "export function dRight(): number { return dBottom(); }",
    "export function dTop(): number { return dLeft() + dRight(); }",
  ),
  "src/fan.ts": lines(
    "export function fanEnd(): number { return 0; }",
    ...Array.from({ length: FAN }, (_, i) => `export function fan${pad(i)}(): number { return fanEnd(); }`),
    `export function fanStart(): number { return ${Array.from({ length: FAN }, (_, i) => `fan${pad(i)}()`).join(" + ")}; }`,
  ),
  "src/wide.ts": lines(
    "export function wEnd(): number { return 0; }",
    ...Array.from({ length: WIDE }, (_, i) => `export function ${wideName(WIDE_LAYERS, i)}(): number { return wEnd(); }`),
    ...Array.from({ length: WIDE_LAYERS - 1 }, (_, k) => WIDE_LAYERS - 1 - k).flatMap((layer) =>
      Array.from({ length: WIDE }, (_, i) => `export function ${wideName(layer, i)}(): number { return ${wideCalls(layer + 1)}; }`),
    ),
    `export function wStart(): number { return ${wideCalls(1)}; }`,
  ),
  // A language the graph does not read.
  "scripts/tool.rb": "def tool\n  1\nend\n",
};

let project: string;
let store: Store;
let dbFile: string;

beforeAll(async () => {
  ensureNativeAddon();
  // Type-based resolution loads the TypeScript compiler and pyright from code-graph's tools folder.
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-text-lookups-")));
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
    const areas = [
      upsertArea(db, HUMAN, { name: "core", purpose: "Prices.", include: ["src/core/**"], exclude: [] }, commit),
      upsertArea(db, HUMAN, { name: TESTS_AREA, purpose: "The tests.", include: [], exclude: [], symbols: [] }, commit),
    ];
    for (const result of areas) if ("reason" in result) throw new Error(result.reason);
    const at = { repoDir: project, commit };
    const concept = upsertConcept(db, PLANNER, { name: "pricing", kind: "rule", body: "Prices are rounded.", anchors: [{ path: "src/core/price.ts", qualifiedName: "price" }] }, at);
    if (concept.concept === null) throw new Error(`concept not written: ${concept.missing.join(", ")}`);
  } finally {
    db.close();
  }
}, 600_000);

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

const frozen = frozenAnswers(import.meta.path);

/** The lines `native` writes for `answer`, asserted equal to the lines the TypeScript formatter wrote for it, frozen as `name`. */
function textParity<T>(name: string, answer: T, native: (answer: T) => string[]): string[] {
  const got = native(answer);
  frozen.expect(name, got);
  return got;
}

/** The package lookup's answer on the fixture's graph, opened read-only. */
function answer<T>(lookup: (db: Database) => T): T {
  const db = openGraphFileReadOnly(dbFile);
  try {
    return lookup(db);
  } finally {
    db.close();
  }
}

/** The answer `code-graph find` formats: the hits, or with none the nearest names and the note of what is not read. */
function findAnswer(db: Database, query: string) {
  const hits = find(db, BASE_LAYER, query);
  if (hits.length > 0) return { hits };
  const nearest = nearestNames(db, BASE_LAYER, query);
  return { hits, ...(nearest.length === 0 ? {} : { nearest }), ...notReadNote(db, BASE_LAYER) };
}

/** The answer `code-graph symbol` formats. */
function symbolAnswer(db: Database, name: string, file?: string) {
  const result = lookupSymbol(db, BASE_LAYER, name, file);
  return result.cards.length > 0 ? result : { ...result, ...notReadNote(db, BASE_LAYER, file ?? name) };
}

/** The answer `code-graph scope` formats. */
function scopeAnswer(db: Database, objective: string, anchors: string[]) {
  const result = scope(db, BASE_LAYER, { objective, anchors });
  return result.files.length === 0 && result.tests.length === 0 ? { ...result, ...notReadNote(db, BASE_LAYER) } : result;
}

const cardOf = (name: string, file?: string) => {
  const card = answer((db) => lookupSymbol(db, BASE_LAYER, name, file)).cards[0];
  if (card === undefined) throw new Error(`no card for ${name}`);
  return card;
};

describe("findLines from the Rust addon", () => {
  test("writes symbol hits with signatures and areas, file hits and dir hits as findLines did", () => {
    const symbols = textParity('findLines findAnswer("price")', answer((db) => findAnswer(db, "price")), findLinesNative);
    expect(symbols.some((l) => l.startsWith("function  price  src/core/price.ts:") && l.includes("[core]") && l.includes("\n  "))).toBe(true);
    expect(symbols.some((l) => l.startsWith("file      src/core/price.ts  [core]"))).toBe(true);
    const dirs = textParity('findLines findAnswer("handlers")', answer((db) => findAnswer(db, "handlers")), findLinesNative);
    expect(dirs.some((l) => l.startsWith("dir       src/handlers"))).toBe(true);
  });

  test("writes a miss with the languages the graph does not read as findLines did", () => {
    const miss = textParity('findLines findAnswer("zzqqxx")', answer((db) => findAnswer(db, "zzqqxx")), findLinesNative);
    expect(miss).toEqual(["No matches.", "The code graph does not read Ruby (1 file); what is there is not searched."]);
  });
});

describe("cardLines and symbolLines from the Rust addon", () => {
  test("a card with callers, importers, callees of every state, call counts, tests, areas and concepts", () => {
    const card = textParity('cardLines cardOf("price", "src/core/price.ts")', cardOf("price", "src/core/price.ts"), cardLinesNative);
    for (const section of ["  areas: core", "  called by:", "  imported by:", "  calls:", "  tests:", "  concepts: pricing (verified)"]) expect(card).toContain(section);
    expect(card.some((l) => l.startsWith("  calls written: "))).toBe(true);
    expect(card.some((l) => l.includes("  external  at ") || l.includes("  unresolved  at "))).toBe(true);
  });

  test("a card with more callers than it lists", () => {
    const card = textParity('cardLines cardOf("round")', cardOf("round"), cardLinesNative);
    expect(card.some((l) => /^ {4}…and \d+ more$/.test(l))).toBe(true);
  });

  test("cards with may labels, on both sides of a may edge", () => {
    const run = textParity('cardLines cardOf("FastRunner.run")', cardOf("FastRunner.run"), cardLinesNative);
    expect(run).toContain("  possible callers:");
    const go = textParity('cardLines cardOf("go")', cardOf("go"), cardLinesNative);
    expect(go).toContain("  possible callees:");
  });

  test("cards of a setting read and not, of a settings file, of a reader of settings and of a table's writer", () => {
    expect(textParity('cardLines cardOf("server.port")', cardOf("server.port"), cardLinesNative)).toContain("  read by:");
    expect(textParity('cardLines cardOf("version")', cardOf("version"), cardLinesNative)).toContain(
      "  read by: no read of it or of a key below it is proven; code may still read it in a way the graph does not prove.",
    );
    expect(textParity('cardLines cardOf("config/app.json")', cardOf("config/app.json"), cardLinesNative)).toContain("  read by:");
    expect(textParity('cardLines cardOf("readPort")', cardOf("readPort"), cardLinesNative)).toContain("  settings it reads:");
    expect(textParity('cardLines cardOf("saveOrder")', cardOf("saveOrder"), cardLinesNative)).toContain("  tables it writes are read by:");
  });

  test("symbolLines on more symbols of one name than it answers", () => {
    const handle = textParity('symbolLines symbolAnswer("handle")', answer((db) => symbolAnswer(db, "handle")), symbolLinesNative);
    expect(handle.at(-1)).toMatch(/^…and \d+ more with that name; pass --path\.$/);
  });

  test("symbolLines on calls to a name the project does not define", () => {
    const log = textParity('symbolLines symbolAnswer("log")', answer((db) => symbolAnswer(db, "log")), symbolLinesNative);
    expect(log[0]).toMatch(/^No symbol log is defined; the project calls it \d+ times \(/);
  });

  test("symbolLines on a miss, and on a file in a language the graph does not read", () => {
    expect(textParity('symbolLines symbolAnswer("zzqqxx")', answer((db) => symbolAnswer(db, "zzqqxx")), symbolLinesNative)).toEqual([
      "No such symbol or file.",
      "The code graph does not read Ruby (1 file); what is there is not searched.",
    ]);
    expect(textParity('symbolLines symbolAnswer("scripts/tool.rb")', answer((db) => symbolAnswer(db, "scripts/tool.rb")), symbolLinesNative)).toEqual([
      "No symbols.",
      "scripts/tool.rb is in the graph, but the code graph does not read Ruby, so it has no symbols.",
    ]);
  });
});

describe("scopeLines from the Rust addon", () => {
  test("files, tests, anchors not found and concepts", () => {
    const scoped = textParity('scopeLines scopeAnswer("price", ["src/core/price.ts", "src/nowhere.ts"])', answer((db) => scopeAnswer(db, "price", ["src/core/price.ts", "src/nowhere.ts"])), scopeLinesNative);
    expect(scoped[0]).toBe("Files:");
    for (const line of ["Tests:", "Not found: src/nowhere.ts", "Concepts: pricing (verified)"]) expect(scoped).toContain(line);
  });

  test("an empty scope with the note of what is not read", () => {
    expect(textParity('scopeLines scopeAnswer("zzqqxx", [])', answer((db) => scopeAnswer(db, "zzqqxx", [])), scopeLinesNative)).toEqual([
      "No files in scope.",
      "The code graph does not read Ruby (1 file); what is there is not searched.",
    ]);
  });
});

describe("impactLines from the Rust addon", () => {
  test("callers at every depth with their tests, and a depth asked for", () => {
    const leaf = textParity('impactLines impact("leaf")', answer((db) => impact(db, BASE_LAYER, "leaf")), impactLinesNative);
    expect(leaf[0]).toMatch(/^Impact of function leaf {2}src\/chain\.ts:1:$/);
    expect(leaf.some((l) => l.startsWith("Tests (") && !l.startsWith("Tests (0)"))).toBe(true);
    const deep = textParity('impactLines impact("leaf", { maxDepth: 2 })', answer((db) => impact(db, BASE_LAYER, "leaf", { maxDepth: 2 })), impactLinesNative);
    expect(deep[0]).toEndWith(", to depth 2:");
  });

  test("more callers than a page lists", () => {
    const round = textParity('impactLines impact("round")', answer((db) => impact(db, BASE_LAYER, "round")), impactLinesNative);
    expect(round.some((l) => /^ {2}…and \d+ more; pass --offset \d+\.$/.test(l))).toBe(true);
  });

  test("no callers and no tests", () => {
    const apex = textParity('impactLines impact("apex")', answer((db) => impact(db, BASE_LAYER, "apex")), impactLinesNative);
    expect(apex).toContain("  none proven");
    expect(apex).toContain("  none found");
  });

  test("possible callers with their labels, and possible tests", () => {
    const run = textParity('impactLines impact("FastRunner.run", { includePossible: true })', answer((db) => impact(db, BASE_LAYER, "FastRunner.run", { includePossible: true })), impactLinesNative);
    expect(run.some((l) => l.startsWith("Possible callers, reached only through a possible, unproven call ("))).toBe(true);
    expect(run.some((l) => /\[[^\]]+\]$/.test(l))).toBe(true);
    expect(run.some((l) => l.startsWith("Possible tests ("))).toBe(true);
  });

  test("a name of several symbols lists its candidates, and an unknown name its nearest names", () => {
    const twin = textParity('impactLines impact("twin")', answer((db) => impact(db, BASE_LAYER, "twin")), impactLinesNative);
    expect(twin[0]).toBe("twin names 2 symbols; pick one with --path <file> or path#name:");
    const near = textParity('impactLines impact("leafy")', answer((db) => impact(db, BASE_LAYER, "leafy")), impactLinesNative);
    expect(near).toContain("Nearest names:");
  });
});

describe("testsForLines from the Rust addon", () => {
  test("tests for several names with misses among them", () => {
    const tests = textParity('testsForLines testsFor(["leaf", "twin", "zzqqxx"])', answer((db) => testsFor(db, BASE_LAYER, ["leaf", "twin", "zzqqxx"])), testsForLinesNative);
    expect(tests[0]).toBe("twin names 2 symbols; pick one with --path <file> or path#name:");
    expect(tests).toContain("No symbol or file zzqqxx in the graph.");
    expect(tests.some((l) => l.startsWith("Tests for leaf (") && !l.endsWith("(0):"))).toBe(true);
  });

  test("a symbol no test covers, and misses alone", () => {
    expect(textParity('testsForLines testsFor(["dRight"])', answer((db) => testsFor(db, BASE_LAYER, ["dRight"])), testsForLinesNative)).toEqual(["Tests for dRight (0):", "  none found"]);
    expect(textParity('testsForLines testsFor(["twin"])', answer((db) => testsFor(db, BASE_LAYER, ["twin"])), testsForLinesNative)[0]).toBe("twin names 2 symbols; pick one with --path <file> or path#name:");
  });
});

describe("pathLines from the Rust addon", () => {
  test("paths of one and of several calls", () => {
    const one = textParity('pathLines callPaths("dLeft", "dBottom")', answer((db) => callPaths(db, BASE_LAYER, "dLeft", "dBottom")), pathLinesNative);
    expect(one[0]).toBe("Path 1 (1 call):");
    const two = textParity('pathLines callPaths("dTop", "dBottom")', answer((db) => callPaths(db, BASE_LAYER, "dTop", "dBottom")), pathLinesNative);
    expect(two).toContain("Path 2 (2 calls):");
  });

  test("more paths than an answer lists, and a search cut by its budget", () => {
    const fan = textParity('pathLines callPaths("fanStart", "fanEnd")', answer((db) => callPaths(db, BASE_LAYER, "fanStart", "fanEnd")), pathLinesNative);
    expect(fan.at(-1)).toBe(`…cut at ${PATHS_MAX} paths.`);
    const wide = answer((db) => callPaths(db, BASE_LAYER, "wStart", "wEnd"));
    expect("cut" in wide && wide.cut && wide.paths.length === 0 && wide.note === undefined).toBe(true);
    expect(textParity('pathLines callPaths("wStart", "wEnd")', wide, pathLinesNative)[0]).toMatch(/^No call path within \d+ calls\.$/);
  });

  test("no path, and names that resolve to no single symbol", () => {
    expect(textParity('pathLines callPaths("leaf", "apex")', answer((db) => callPaths(db, BASE_LAYER, "leaf", "apex")), pathLinesNative)[0]).toStartWith("No call path from leaf to apex within ");
    expect(textParity('pathLines callPaths("twin", "zzqqxx")', answer((db) => callPaths(db, BASE_LAYER, "twin", "zzqqxx")), pathLinesNative)).toContain("No symbol or file zzqqxx in the graph.");
  });
});
