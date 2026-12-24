// A code graph lookup that finds nothing offers the nearest names (trustmybot/tmb#145): an agent
// that guessed a name close to a real one is pointed at it instead of falling back to text search.
// Ported from tmb's handler tests to the package's own lookupSymbol, find and nearestNames.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { areaFilter, type AreaFilters, find, lookupSymbol, nearestNames, recordMiss, symbolAreaFilter, upsertArea } from "../../src/index.ts";
import { type GraphView, openProjectStore, openView, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

/** The misses recorded in a graph (countMisses of the deleted src/lookups.ts). */
const countMisses = (db: Database): number => (db.query("SELECT count(*) AS n FROM misses").get() as { n: number }).n;

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };

setDefaultTimeout(30_000);

let project: string;
let store: Store;

const FIXTURE: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/lookups.ts": [
    "export function symbolCard() { return 1; }",
    "export function symbolsNamed() { return 2; }",
    "export function serve() { return 3; }",
    "",
  ].join("\n"),
  "src/many.ts": [
    "export function render() { return 1; }",
    "export function renderA() { return 1; }",
    "export function renderB() { return 1; }",
    "export function renderC() { return 1; }",
    "export function renderD() { return 1; }",
    "export function renderE() { return 1; }",
    "export function renderF() { return 1; }",
    "export function callbackRunner() { [1].map(() => 1); return 0; }",
    "",
  ].join("\n"),
  "src/cart.ts": "export class Cart { total() { return 1; } }\nexport function tsConfig() { return 1; }\n",
};

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-near-names-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FIXTURE)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
});

afterEach(() => {
  store.close();
  rmSync(project, { recursive: true, force: true });
});

/** Runs `read` on the graph brought forward to the base branch, then closes it. */
async function onGraph<T>(read: (view: GraphView) => T): Promise<T> {
  const view = await openView(project, store);
  try {
    return read(view);
  } finally {
    view.db.close();
  }
}

const symbol = (name: string, file?: string) => onGraph((view) => lookupSymbol(view.db, view.layer, name, file));

/** A search as the lookup tool answers it: the hits, and the nearest names only when there are none. */
function search(view: GraphView, query: string, filter: AreaFilters | null = null) {
  const hits = find(view.db, view.layer, query, 10, filter);
  if (hits.length > 0) return { hits };
  const nearest = nearestNames(view.db, view.layer, query, filter);
  return { hits, ...(nearest.length === 0 ? {} : { nearest }) };
}

function filterFor(view: GraphView, options: { area?: string; skip?: string[] }): AreaFilters | null {
  const paths = areaFilter(view.db, view.layer, options);
  const symbols = symbolAreaFilter(view.db, view.layer, options);
  return paths === null || symbols === null ? null : { path: paths, symbol: symbols };
}

test("a symbol lookup that finds nothing names the nearest names, each with its file", async () => {
  const answer = await symbol("symbolCards");
  expect(answer.cards).toEqual([]);
  expect(answer.nearest?.[0]).toEqual({ qualifiedName: "symbolCard", kind: "function", path: "src/lookups.ts" });
  // A name of another case is no miss: with none of exactly that name, the lookup answers with the symbol that differs by case.
  const cased = await symbol("symbolcard");
  expect(cased.cards.map((c) => [c.symbol.qualifiedName, c.symbol.path])).toEqual([["symbolCard", "src/lookups.ts"]]);
  expect(cased.nearest).toBeUndefined();
});

test("a lookup narrowed to a file that does not hold the name offers the exact name first", async () => {
  const answer = await symbol("symbolcard", "src/many.ts");
  expect(answer.cards).toEqual([]);
  expect(answer.nearest?.[0]).toEqual({ qualifiedName: "symbolCard", kind: "function", path: "src/lookups.ts" });
});

test("at most five nearest names, the closest first and ties by the shorter name", async () => {
  const answer = await symbol("renderX");
  expect(answer.nearest?.length).toBe(5);
  expect(answer.nearest?.map((n) => n.qualifiedName)).toEqual(["render", "renderA", "renderB", "renderC", "renderD"]);
  for (const near of answer.nearest ?? []) expect(near.path).toBe("src/many.ts");
});

test("an unnamed function is never among the nearest names", async () => {
  const answer = await symbol("callback");
  expect(answer.cards).toEqual([]);
  // The graph holds an unnamed callback whose label starts with the query, so leaving it out is tested.
  const unnamed = await onGraph((view) => view.db.query("SELECT name FROM symbols WHERE layer = ? AND unnamed = 1").all(view.layer) as { name: string }[]);
  expect(unnamed.some((u) => u.name.toLowerCase().startsWith("callback"))).toBe(true);
  const names = answer.nearest?.map((n) => n.qualifiedName) ?? [];
  expect(names).toContain("callbackRunner");
  expect(names.some((n) => n.includes("`"))).toBe(false);
});

test("the empty lookup is still recorded as a miss", async () => {
  const before = await onGraph((view) => countMisses(view.db));
  await onGraph((view) => {
    if (lookupSymbol(view.db, view.layer, "symbolCards").cards.length === 0) recordMiss(view.db, PLANNER, "code_graph_symbol", "symbolCards");
  });
  expect(await onGraph((view) => countMisses(view.db))).toBe(before + 1);
});

test("a lookup that finds its symbol answers as before, with no nearest names", async () => {
  const answer = await symbol("symbolCard");
  expect(answer.cards.length).toBe(1);
  expect("nearest" in answer).toBe(false);
});

test("a name far from every name the graph holds offers none", async () => {
  const answer = await symbol("zzzqqqwww");
  expect(answer.cards).toEqual([]);
  expect("nearest" in answer).toBe(false);
});

test("a search with no hits names the nearest names too", async () => {
  // The search's own word match misses `servx`, which is one edit from `serve`.
  const [found, hit, none] = await onGraph((view) => [search(view, "servx"), search(view, "symbolCard"), search(view, "zzzqqqwww")]);
  expect(found!.hits).toEqual([]);
  expect(found!.nearest?.[0]).toEqual({ qualifiedName: "serve", kind: "function", path: "src/lookups.ts" });
  expect(hit!.hits.length).toBeGreaterThan(0);
  expect("nearest" in hit!).toBe(false);
  expect(none!.hits).toEqual([]);
  expect("nearest" in none!).toBe(false);
});

test("a miss on a file path offers no names, not names that start like its extension, while a qualified name is still compared by its last part", async () => {
  for (const name of ["src/missing.ts", "missing.ts"]) {
    const answer = await symbol(name);
    expect(answer.cards).toEqual([]);
    expect("nearest" in answer).toBe(false);
  }
  for (const name of ["Cart.totl", "src/cart.ts#totl"]) {
    const answer = await symbol(name);
    expect(answer.cards).toEqual([]);
    expect(answer.nearest?.map((n) => n.qualifiedName)).toContain("Cart.total");
  }
});

test("with more names sharing the prefix than the candidates read, the closest is still offered", async () => {
  // The fillers share `taz` with the query and sort before `tazzx`, but are far from `tazzy`.
  const fillers = Array.from({ length: 2100 }, (_, i) => `export function taz${String(i).padStart(4, "0")}filler() { return ${i}; }`);
  writeFileSync(path.join(project, "src/fill.ts"), `${fillers.join("\n")}\n`);
  writeFileSync(path.join(project, "src/near.ts"), "export function tazzx() { return 1; }\n");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "fillers");
  const answer = await symbol("tazzy");
  expect(answer.cards).toEqual([]);
  expect(answer.nearest?.[0]).toEqual({ qualifiedName: "tazzx", kind: "function", path: "src/near.ts" });
});

test("a search narrowed by an area offers only nearest names the area allows", async () => {
  await onGraph((view) => {
    upsertArea(view.db, PLANNER, { name: "names", purpose: "Lookups.", include: ["src/lookups.ts"], exclude: [] }, view.freshness.commit);
    upsertArea(view.db, PLANNER, { name: "render", purpose: "Rendering.", include: ["src/many.ts"], exclude: [] }, view.freshness.commit);
  });
  const [open, inside, skipped, allowed] = await onGraph((view) => [
    search(view, "servx"),
    search(view, "servx", filterFor(view, { area: "render" })),
    search(view, "servx", filterFor(view, { skip: ["names"] })),
    search(view, "servx", filterFor(view, { area: "names" })),
  ]);
  expect(open!.nearest?.[0]?.qualifiedName).toBe("serve");
  expect(inside!.hits).toEqual([]);
  expect("nearest" in inside!).toBe(false);
  expect(skipped!.hits).toEqual([]);
  expect("nearest" in skipped!).toBe(false);
  expect(allowed!.nearest?.[0]?.qualifiedName).toBe("serve");
});
