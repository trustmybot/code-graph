// `find` searches a symbol's signature words, so a planner finds functions by what they take and
// return without knowing their names; a name match still ranks above a match through the signature
// alone, and a layer or a graph file made before the signature was indexed is rebuilt.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EXTRACTOR_VERSION } from "../../src/build.ts";
import { GRAPH_SCHEMA_VERSION } from "../../src/database/db.ts";
import { find, type Hit } from "../../src/lookups.ts";
import { git } from "../lib/git.ts";
import { type Actor, graphDbPath, indexProject, openProjectStore, openView, type Store, writeSetting } from "../lib/workspace.ts";

setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
// The extractor version of the layers built before signatures were indexed.
const VERSION_BEFORE_SIGNATURES = 121;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/guards.ts": [
    "export function isRecord(value: unknown): value is Record<string, unknown> {",
    "  return typeof value === 'object' && value !== null;",
    "}",
    "export function isPlainObject(value: unknown): value is Record<string, unknown> {",
    "  return typeof value === 'object' && value !== null && !Array.isArray(value);",
    "}",
    "export function isText(value: unknown): value is string {",
    "  return typeof value === 'string';",
    "}",
    "",
  ].join("\n"),
  // Signatures heavy with the query's word, against one function that has it in its name only.
  "src/many.ts": [
    ...Array.from({ length: 5 }, (_, i) => `export function pick${i}(a: unknown, b: unknown, c: unknown): unknown {\n  return a ?? b ?? c;\n}`),
    "export function unknownTotal(): number {\n  return 0;\n}",
    "",
  ].join("\n"),
};

let project: string;
let store: Store;

beforeEach(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-signature-search-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  await indexProject(project, store, { rebuild: false });
});

afterEach(() => {
  store.close();
  rmSync(project, { recursive: true, force: true });
});

async function found(query: string): Promise<{ hits: Hit[]; readerChanged: boolean }> {
  const view = await openView(project, store);
  try {
    return { hits: find(view.db, view.layer, query), readerChanged: view.freshness.readerChanged };
  } finally {
    view.db.close();
  }
}

const symbolNames = (hits: Hit[]) => hits.flatMap((hit) => (hit.kind === "symbol" ? [hit.qualifiedName] : []));

test("two functions of different names sharing a signature are both found by its text, ahead of those matching some of its words", async () => {
  const { hits } = await found("value is Record<string, unknown>");
  // Few symbols match every word, so find adds those matching any word after them.
  expect(symbolNames(hits).slice(0, 2).sort()).toEqual(["isPlainObject", "isRecord"]);
});

test("a symbol matched by its name ranks above symbols matched only through their signature's words", async () => {
  const { hits } = await found("unknown");
  const names = symbolNames(hits);
  // The premise: the signature-only matches are found too.
  expect(names).toContain("pick0");
  expect(names[0]).toBe("unknownTotal");
});

test("a layer built by the extractor before signatures were indexed is judged stale and re-indexed", async () => {
  expect(EXTRACTOR_VERSION).toBeGreaterThan(VERSION_BEFORE_SIGNATURES);
  const db = new Database(graphDbPath(project, null));
  // As the older extractor left it: no signature words in the index.
  db.run("UPDATE symbols_fts SET signature = NULL");
  db.run("UPDATE layers SET extractor = ?", [VERSION_BEFORE_SIGNATURES]);
  db.close();
  const { hits, readerChanged } = await found("value is Record<string, unknown>");
  expect(readerChanged).toBe(true);
  expect(symbolNames(hits)).toEqual(expect.arrayContaining(["isRecord", "isPlainObject"]));
});

test("a graph file of the schema before signatures were indexed opens, upgrades and is rebuilt without error", async () => {
  const file = graphDbPath(project, null);
  const db = new Database(file);
  db.run("DROP TABLE symbols_fts");
  db.run("CREATE VIRTUAL TABLE symbols_fts USING fts5(symbol_id UNINDEXED, layer UNINDEXED, terms, doc)");
  db.run("INSERT INTO symbols_fts (symbol_id, layer, terms, doc) SELECT id, layer, name, '' FROM symbols");
  db.run("UPDATE layers SET extractor = ?", [VERSION_BEFORE_SIGNATURES]);
  db.run("PRAGMA user_version = 26");
  db.close();
  const { hits, readerChanged } = await found("value is Record<string, unknown>");
  expect(readerChanged).toBe(true);
  expect(symbolNames(hits)).toEqual(expect.arrayContaining(["isRecord", "isPlainObject"]));
  const upgraded = new Database(file, { readonly: true });
  try {
    expect(upgraded.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
    expect(upgraded.query("SELECT 1 AS present FROM pragma_table_info('symbols_fts') WHERE name = 'signature'").get()).toEqual({ present: 1 });
  } finally {
    upgraded.close();
  }
});
