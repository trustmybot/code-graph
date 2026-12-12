// The text answers of the lookups from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read
// side"): findLines, cardLines, symbolLines, scopeLines, impactLines, testsForLines and pathLines
// write exactly the lines their twins in src/cli/format.ts write, for the same answer from the
// TypeScript lookup on a graph today's TypeScript indexer built with type-based resolution. Each
// test also asserts that the branch it names is in the lines, so no parity passes on a branch the
// fixture never reaches. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cardLines, findLines, impactLines, pathLines, scopeLines, symbolLines, testsForLines } from "../../../src/cli/format.ts";
import { BASE_LAYER, openGraphDb, openGraphFileReadOnly } from "../../../src/database/db.ts";
import { callPaths, impact, IMPACT_LIMIT, PATHS_MAX, testsFor } from "../../../src/impact.ts";
import { TESTS_AREA, upsertArea, upsertConcept } from "../../../src/knowledge/index.ts";
import { CARD_LIST_MAX, find, lookupSymbol, nearestNames, scope } from "../../../src/lookups.ts";
import { cardLinesNative, findLinesNative, impactLinesNative, pathLinesNative, scopeLinesNative, symbolLinesNative, testsForLinesNative } from "../../../src/native/index.ts";
import { notReadNote } from "../../../src/not-read.ts";
import { git } from "../../lib/git.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";
import { ensureNativeAddon, expectTextParity } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const lines = (...l: string[]) => [...l, ""].join("\n");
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
      upsertArea(db, HUMAN, { name: TESTS_AREA, purpose: "The tests.", include: [], exclude: [], placements: [] }, commit),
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

/** The TypeScript lookup's answer on the fixture's graph, opened read-only. */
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
  test("writes symbol hits with signatures and areas, file hits and dir hits as findLines does", () => {
    const symbols = expectTextParity(answer((db) => findAnswer(db, "price")), findLines, findLinesNative);
    expect(symbols.some((l) => l.startsWith("function  price  src/core/price.ts:") && l.includes("[core]") && l.includes("\n  "))).toBe(true);
    expect(symbols.some((l) => l.startsWith("file      src/core/price.ts  [core]"))).toBe(true);
    const dirs = expectTextParity(answer((db) => findAnswer(db, "handlers")), findLines, findLinesNative);
    expect(dirs.some((l) => l.startsWith("dir       src/handlers"))).toBe(true);
  });

  test("writes a miss with the languages the graph does not read as findLines does", () => {
    const miss = expectTextParity(answer((db) => findAnswer(db, "zzqqxx")), findLines, findLinesNative);
    expect(miss).toEqual(["No matches.", "The code graph does not read Ruby (1 file); what is there is not searched."]);
  });
});

describe("cardLines and symbolLines from the Rust addon", () => {
  test("a card with callers, importers, callees of every state, call counts, tests, areas and concepts", () => {
    const card = expectTextParity(cardOf("price", "src/core/price.ts"), cardLines, cardLinesNative);
    for (const section of ["  areas: core", "  called by:", "  imported by:", "  calls:", "  tests:", "  concepts: pricing (verified)"]) expect(card).toContain(section);
    expect(card.some((l) => l.startsWith("  calls written: "))).toBe(true);
    expect(card.some((l) => l.includes("  external  at ") || l.includes("  unresolved  at "))).toBe(true);
  });

  test("a card with more callers than it lists", () => {
    const card = expectTextParity(cardOf("round"), cardLines, cardLinesNative);
    expect(card.some((l) => /^ {4}…and \d+ more$/.test(l))).toBe(true);
  });

  test("cards with may labels, on both sides of a may edge", () => {
    const run = expectTextParity(cardOf("FastRunner.run"), cardLines, cardLinesNative);
    expect(run).toContain("  may be called by:");
    const go = expectTextParity(cardOf("go"), cardLines, cardLinesNative);
    expect(go).toContain("  may call:");
  });

  test("cards of a setting read and not, of a settings file, of a reader of settings and of a table's writer", () => {
    expect(expectTextParity(cardOf("server.port"), cardLines, cardLinesNative)).toContain("  read by:");
    expect(expectTextParity(cardOf("version"), cardLines, cardLinesNative)).toContain(
      "  read by: no read of it or of a key below it is proven; code may still read it in a way the graph does not prove.",
    );
    expect(expectTextParity(cardOf("config/app.json"), cardLines, cardLinesNative)).toContain("  read by:");
    expect(expectTextParity(cardOf("readPort"), cardLines, cardLinesNative)).toContain("  settings it reads:");
    expect(expectTextParity(cardOf("saveOrder"), cardLines, cardLinesNative)).toContain("  tables it writes are read by:");
  });

  test("symbolLines on more symbols of one name than it answers", () => {
    const handle = expectTextParity(answer((db) => symbolAnswer(db, "handle")), symbolLines, symbolLinesNative);
    expect(handle.at(-1)).toMatch(/^…and \d+ more with that name; pass --path\.$/);
  });

  test("symbolLines on calls to a name the project does not define", () => {
    const log = expectTextParity(answer((db) => symbolAnswer(db, "log")), symbolLines, symbolLinesNative);
    expect(log[0]).toMatch(/^No symbol log is defined; the project calls it \d+ times \(/);
  });

  test("symbolLines on a miss, and on a file in a language the graph does not read", () => {
    expect(expectTextParity(answer((db) => symbolAnswer(db, "zzqqxx")), symbolLines, symbolLinesNative)).toEqual([
      "No such symbol or file.",
      "The code graph does not read Ruby (1 file); what is there is not searched.",
    ]);
    expect(expectTextParity(answer((db) => symbolAnswer(db, "scripts/tool.rb")), symbolLines, symbolLinesNative)).toEqual([
      "No symbols.",
      "scripts/tool.rb is in the graph, but the code graph does not read Ruby, so it has no symbols.",
    ]);
  });
});

describe("scopeLines from the Rust addon", () => {
  test("files, tests, anchors not found and concepts", () => {
    const scoped = expectTextParity(answer((db) => scopeAnswer(db, "price", ["src/core/price.ts", "src/nowhere.ts"])), scopeLines, scopeLinesNative);
    expect(scoped[0]).toBe("Files:");
    for (const line of ["Tests:", "Not found: src/nowhere.ts", "Concepts: pricing (verified)"]) expect(scoped).toContain(line);
  });

  test("an empty scope with the note of what is not read", () => {
    expect(expectTextParity(answer((db) => scopeAnswer(db, "zzqqxx", [])), scopeLines, scopeLinesNative)).toEqual([
      "No files in scope.",
      "The code graph does not read Ruby (1 file); what is there is not searched.",
    ]);
  });
});

describe("impactLines from the Rust addon", () => {
  test("callers at every depth with their tests, and a depth asked for", () => {
    const leaf = expectTextParity(answer((db) => impact(db, BASE_LAYER, "leaf")), impactLines, impactLinesNative);
    expect(leaf[0]).toMatch(/^Impact of function leaf {2}src\/chain\.ts:1:$/);
    expect(leaf.some((l) => l.startsWith("Tests (") && !l.startsWith("Tests (0)"))).toBe(true);
    const deep = expectTextParity(answer((db) => impact(db, BASE_LAYER, "leaf", { maxDepth: 2 })), impactLines, impactLinesNative);
    expect(deep[0]).toEndWith(", to depth 2:");
  });

  test("more callers than a page lists", () => {
    const round = expectTextParity(answer((db) => impact(db, BASE_LAYER, "round")), impactLines, impactLinesNative);
    expect(round.some((l) => /^ {2}…and \d+ more; pass --offset \d+\.$/.test(l))).toBe(true);
  });

  test("no callers and no tests", () => {
    const apex = expectTextParity(answer((db) => impact(db, BASE_LAYER, "apex")), impactLines, impactLinesNative);
    expect(apex).toContain("  none proven");
    expect(apex).toContain("  none found");
  });

  test("may callers with their labels, and may tests", () => {
    const run = expectTextParity(answer((db) => impact(db, BASE_LAYER, "FastRunner.run", { may: true })), impactLines, impactLinesNative);
    expect(run.some((l) => l.startsWith("May callers, reached only through a may edge ("))).toBe(true);
    expect(run.some((l) => /\[[^\]]+\]$/.test(l))).toBe(true);
    expect(run.some((l) => l.startsWith("May tests ("))).toBe(true);
  });

  test("a name of several symbols lists its candidates, and an unknown name its nearest names", () => {
    const twin = expectTextParity(answer((db) => impact(db, BASE_LAYER, "twin")), impactLines, impactLinesNative);
    expect(twin[0]).toBe("twin names 2 symbols; pick one with --path <file> or path#name:");
    const near = expectTextParity(answer((db) => impact(db, BASE_LAYER, "leafy")), impactLines, impactLinesNative);
    expect(near).toContain("Nearest names:");
  });
});

describe("testsForLines from the Rust addon", () => {
  test("tests for several names with misses among them", () => {
    const tests = expectTextParity(answer((db) => testsFor(db, BASE_LAYER, ["leaf", "twin", "zzqqxx"])), testsForLines, testsForLinesNative);
    expect(tests[0]).toBe("twin names 2 symbols; pick one with --path <file> or path#name:");
    expect(tests).toContain("No symbol or file zzqqxx in the graph.");
    expect(tests.some((l) => l.startsWith("Tests for leaf (") && !l.endsWith("(0):"))).toBe(true);
  });

  test("a symbol no test covers, and misses alone", () => {
    expect(expectTextParity(answer((db) => testsFor(db, BASE_LAYER, ["dRight"])), testsForLines, testsForLinesNative)).toEqual(["Tests for dRight (0):", "  none found"]);
    expect(expectTextParity(answer((db) => testsFor(db, BASE_LAYER, ["twin"])), testsForLines, testsForLinesNative)[0]).toBe("twin names 2 symbols; pick one with --path <file> or path#name:");
  });
});

describe("pathLines from the Rust addon", () => {
  test("paths of one and of several calls", () => {
    const one = expectTextParity(answer((db) => callPaths(db, BASE_LAYER, "dLeft", "dBottom")), pathLines, pathLinesNative);
    expect(one[0]).toBe("Path 1 (1 call):");
    const two = expectTextParity(answer((db) => callPaths(db, BASE_LAYER, "dTop", "dBottom")), pathLines, pathLinesNative);
    expect(two).toContain("Path 2 (2 calls):");
  });

  test("more paths than an answer lists, and a search cut by its budget", () => {
    const fan = expectTextParity(answer((db) => callPaths(db, BASE_LAYER, "fanStart", "fanEnd")), pathLines, pathLinesNative);
    expect(fan.at(-1)).toBe(`…cut at ${PATHS_MAX} paths.`);
    const wide = answer((db) => callPaths(db, BASE_LAYER, "wStart", "wEnd"));
    expect("cut" in wide && wide.cut && wide.paths.length === 0 && wide.note === undefined).toBe(true);
    expect(expectTextParity(wide, pathLines, pathLinesNative)[0]).toMatch(/^No call path within \d+ calls\.$/);
  });

  test("no path, and names that resolve to no single symbol", () => {
    expect(expectTextParity(answer((db) => callPaths(db, BASE_LAYER, "leaf", "apex")), pathLines, pathLinesNative)[0]).toStartWith("No call path from leaf to apex within ");
    expect(expectTextParity(answer((db) => callPaths(db, BASE_LAYER, "twin", "zzqqxx")), pathLines, pathLinesNative)).toContain("No symbol or file zzqqxx in the graph.");
  });
});
