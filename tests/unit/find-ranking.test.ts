// How `find` matches a file or folder by the end of its path, and how it merges the full-text hits of
// symbols, files and folders (trustmybot/code-graph#1): exact matches come first, and the three
// tables' hits merge by reciprocal rank fusion, so a table with more rows cannot fill the list.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { find, type Hit } from "../../src/lookups.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
// More symbols mentioning the file's words than the default list (10) holds.
const SYMBOLS = 40;
const LIST = 10;

// Unrelated symbols make the words rare among symbols, and files named for them make the words
// common among files, so raw bm25 scores the symbols' matches far above the files' and folders'.
const UNRELATED = 400;
const NAMED_FILES = 20;

const symbolSource = Array.from({ length: SYMBOLS }, (_, i) => `export function rankingNotesMd${i}(): number {\n  return ${i};\n}\n`).join("");
const unrelatedSource = Array.from({ length: UNRELATED }, (_, i) => `export function otherValue${i}(): number {\n  return ${i};\n}\n`).join("");

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/ranking.ts": symbolSource,
  "src/other.ts": unrelatedSource,
  ...Object.fromEntries(Array.from({ length: NAMED_FILES }, (_, i) => [`misc/ranking_notes_${i}.txt`, "text\n"])),
  "docs/guide/RANKING_NOTES.md": "# Ranking notes\n\nHow results are ordered, with a long text that dilutes the match of the words in the summary.\n",
  "a/NOTES.md": "# A\n",
  "b/NOTES.md": "# B\n",
  "aa/XNOTES.md": "# AA\n",
  "pkg/ranking_notes/index.ts": "export const unrelatedValue = 1;\n",
};

let project: string;
let store: Store;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-find-ranking-")));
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

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

type Db = Parameters<typeof find>[0];

async function withView<T>(use: (db: Db, layer: string) => T): Promise<T> {
  const view = await openView(project, store);
  try {
    return use(view.db, view.layer);
  } finally {
    view.db.close();
  }
}

const key = (hit: Hit) => `${hit.kind}:${hit.path}`;

/** The full-text hits as raw bm25 would order them across the three tables: the order this change replaces. */
function rawBm25Order(db: Db, layer: string, match: string): string[] {
  const rows = [
    ...(db
      .query("SELECT s.path AS path, bm25(symbols_fts) AS rank FROM symbols_fts JOIN symbols s ON s.id = symbols_fts.symbol_id WHERE symbols_fts MATCH ? AND symbols_fts.layer = ?")
      .all(match, layer) as { path: string; rank: number }[]).map((row) => ({ key: `symbol:${row.path}`, rank: row.rank })),
    ...(db.query("SELECT path, bm25(files_fts) AS rank FROM files_fts WHERE files_fts MATCH ? AND layer = ?").all(match, layer) as { path: string; rank: number }[]).map((row) => ({
      key: `file:${row.path}`,
      rank: row.rank,
    })),
    ...(db.query("SELECT path, bm25(dirs_fts) AS rank FROM dirs_fts WHERE dirs_fts MATCH ? AND layer = ?").all(match, layer) as { path: string; rank: number }[]).map((row) => ({
      key: `dir:${row.path}`,
      rank: row.rank,
    })),
  ];
  return rows.sort((a, b) => a.rank - b.rank).map((row) => row.key);
}

test("a file's name finds the file first, ahead of more symbols than the list holds that mention it", async () => {
  const hits = await withView((db, layer) => find(db, layer, "RANKING_NOTES.md"));
  expect(hits.length).toBe(LIST);
  expect(key(hits[0]!)).toBe("file:docs/guide/RANKING_NOTES.md");
  expect(hits.filter((hit) => hit.kind === "symbol").length).toBeGreaterThan(0);
});

test("the end of a file's path at a folder boundary, case ignored or with a leading ./, finds the file first", async () => {
  for (const query of ["guide/RANKING_NOTES.md", "docs/guide/RANKING_NOTES.md", "./docs/guide/RANKING_NOTES.md", "ranking_notes.MD", "  GUIDE/ranking_notes.md  "]) {
    const hits = await withView((db, layer) => find(db, layer, query));
    expect([query, key(hits[0]!)]).toEqual([query, "file:docs/guide/RANKING_NOTES.md"]);
  }
});

test("several files matched exactly come first, by path, and a name that ends mid-word is no exact match", async () => {
  const hits = await withView((db, layer) => find(db, layer, "NOTES.md"));
  // aa/XNOTES.md sorts between the two by path, so it would show here if the folder boundary were ignored.
  expect(hits.slice(0, 2).map(key)).toEqual(["file:a/NOTES.md", "file:b/NOTES.md"]);
  expect(hits.slice(0, 3).map(key)).not.toContain("file:aa/XNOTES.md");
});

test("a folder's path end finds the folder among the exact matches, with or without a trailing slash", async () => {
  for (const query of ["ranking_notes", "pkg/ranking_notes/", "RANKING_NOTES/"]) {
    const hits = await withView((db, layer) => find(db, layer, query));
    expect([query, key(hits[0]!)]).toEqual([query, "dir:pkg/ranking_notes"]);
  }
});

test("a path end that matches nothing adds no exact hit: the root folder and an empty path are not matched", async () => {
  for (const query of ["./", ".", "/"]) {
    const hits = await withView((db, layer) => find(db, layer, query));
    expect([query, hits.filter((hit) => hit.kind === "dir").map(key)]).toEqual([query, []]);
  }
});

test("full-text hits merge by reciprocal rank fusion, keeping a file and a folder that raw bm25 would push out with symbols", async () => {
  const query = "ranking notes";
  const { raw, hits } = await withView((db, layer) => ({ raw: rawBm25Order(db, layer, '"ranking"* AND "notes"*'), hits: find(db, layer, query) }));
  // The premise: under raw bm25 every place in the list goes to a symbol.
  expect(raw.slice(0, LIST).every((hitKey) => hitKey.startsWith("symbol:"))).toBe(true);
  expect(raw.some((hitKey) => hitKey.startsWith("file:"))).toBe(true);
  expect(raw.some((hitKey) => hitKey.startsWith("dir:"))).toBe(true);
  // Merged by rank, each table's best hit shares the top score; a tie keeps symbols, files, folders order.
  expect(hits.length).toBe(LIST);
  expect(hits.slice(0, 3).map((hit) => hit.kind)).toEqual(["symbol", "file", "dir"]);
  expect(hits.filter((hit) => hit.kind === "file").length).toBeGreaterThan(1);
});

test("a query with no hit returns an empty list", async () => {
  const hits = await withView((db, layer) => find(db, layer, "zzqqxx"));
  expect(hits).toEqual([]);
});

test("an exact symbol name still comes first, before files", async () => {
  const hits = await withView((db, layer) => find(db, layer, "rankingNotesMd7"));
  expect(hits[0]).toMatchObject({ kind: "symbol", qualifiedName: "rankingNotesMd7", path: "src/ranking.ts" });
});
