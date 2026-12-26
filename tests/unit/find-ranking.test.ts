// How `find` matches a file or folder by the end of its path, and how it merges the full-text hits of
// symbols, files and folders (trustmybot/code-graph#1): exact matches come first, and the three
// tables' hits merge by reciprocal rank fusion, so a table with more rows cannot fill the list.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type AreaFilters, areaFilter, find, type Hit, symbolAreaFilter, upsertArea } from "../../src/index.ts";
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

// A name many files share, more than `find` ranks even under an area filter (8 times the list),
// and one few files share: the exact path-end matches of both must cost the same queries.
const SHARED_NAME = "shared_settings.cfg";
const SHARED_FILES = 40;
const RARE_NAME = "rare_settings.cfg";
const RARE_FILES = 4;
const SHARED_LIST = 3;
const sharedPath = (i: number) => `many/m${String(i).padStart(2, "0")}/${SHARED_NAME}`;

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

// In a project of their own, so their many files leave the ranking project's bm25 statistics alone.
const SHARED_PROJECT_FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  ...Object.fromEntries(Array.from({ length: SHARED_FILES }, (_, i) => [sharedPath(i), "x = 1\n"])),
  ...Object.fromEntries(Array.from({ length: RARE_FILES }, (_, i) => [`few/r${i}/${RARE_NAME}`, "x = 1\n"])),
};

type Indexed = { project: string; store: Store };

let ranking: Indexed;
let shared: Indexed;

async function indexed(files: Record<string, string>): Promise<Indexed> {
  const project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-find-ranking-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  const store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  await indexProject(project, store, { rebuild: false });
  return { project, store };
}

beforeAll(async () => {
  ranking = await indexed(FILES);
  shared = await indexed(SHARED_PROJECT_FILES);
  // The areas the filtered lists read: every third shared folder, the shared folders m30 to m39, and the rare name's folders.
  const view = await openView(shared.project, shared.store);
  try {
    const folders = (keep: (i: number) => boolean) => Array.from({ length: SHARED_FILES }, (_, i) => i).filter(keep).map((i) => path.dirname(sharedPath(i)));
    upsertArea(view.db, HUMAN, { name: "third", purpose: "Every third shared folder.", include: folders((i) => i % 3 === 2), exclude: [] }, view.freshness.commit);
    upsertArea(view.db, HUMAN, { name: "m3", purpose: "The shared folders m30 to m39.", include: folders((i) => i >= 30), exclude: [] }, view.freshness.commit);
    upsertArea(view.db, HUMAN, { name: "few", purpose: "The rare name's folders.", include: ["few"], exclude: [] }, view.freshness.commit);
  } finally {
    view.db.close();
  }
});

afterAll(() => {
  for (const done of [ranking, shared]) {
    done?.store.close();
    if (done) rmSync(done.project, { recursive: true, force: true });
  }
});

type Db = Parameters<typeof find>[0];

async function withView<T>(use: (db: Db, layer: string) => T, { project, store }: Indexed = ranking): Promise<T> {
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

test("a half-typed word finds a name in any script, as the build indexes it", async () => {
  const names = ["über", "处理订单", "обработатьЗаказ"];
  const project = await indexed({ ".gitignore": ".code-graph/\n", "src/names.ts": names.map((name) => `export function ${name}(): void {}\n`).join("") });
  try {
    await withView((db, layer) => {
      for (const [query, name] of [["üb", "über"], ["处理", "处理订单"], ["обраб", "обработатьЗаказ"], ["Зак", "обработатьЗаказ"]] as const) {
        expect([query, find(db, layer, query)[0]]).toMatchObject([query, { kind: "symbol", name }]);
      }
    }, project);
  } finally {
    project.store.close();
    rmSync(project.project, { recursive: true, force: true });
  }
});

test("a query with no hit returns an empty list", async () => {
  const hits = await withView((db, layer) => find(db, layer, "zzqqxx"));
  expect(hits).toEqual([]);
});

test("an exact symbol name still comes first, before files", async () => {
  const hits = await withView((db, layer) => find(db, layer, "rankingNotesMd7"));
  expect(hits[0]).toMatchObject({ kind: "symbol", qualifiedName: "rankingNotesMd7", path: "src/ranking.ts" });
});

/** `db` with each statement it prepares counted, so a test can see how many queries a lookup runs. */
function countingQueries(db: Db): { db: Db; count: () => number } {
  let count = 0;
  const counted = new Proxy(db, {
    get(target, property) {
      if (property === "query" || property === "prepare") {
        return (sql: string) => {
          count++;
          return target[property](sql);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: counted, count: () => count };
}

test("a name many files share returns at most the list's length of exact matches, by path", async () => {
  const hits = await withView((db, layer) => find(db, layer, SHARED_NAME, SHARED_LIST), shared);
  expect(hits.map(key)).toEqual([0, 1, 2].map((i) => `file:${sharedPath(i)}`));
});

test("a name many files share fills an area-filtered list from the files in the area, by path", async () => {
  // Every third file is in the area, so the list's files lie past the first `limit` matches.
  const hits = await withView((db, layer) => find(db, layer, SHARED_NAME, SHARED_LIST, inArea(db, layer, "third")), shared);
  expect(hits.map(key)).toEqual([2, 5, 8].map((i) => `file:${sharedPath(i)}`));
});

// Rust differs: find runs in the Rust core, so the queries it runs are not counted through bun:sqlite's Database.
test.skip("the exact path-end matches cost the same queries however many files share the name", async () => {
  const counts = await withView((db, layer) => {
    const sharedRun = countingQueries(db);
    const sharedHits = find(sharedRun.db, layer, SHARED_NAME, SHARED_LIST);
    const rareRun = countingQueries(db);
    const rareHits = find(rareRun.db, layer, RARE_NAME, SHARED_LIST);
    return { shared: sharedRun.count(), rare: rareRun.count(), sharedHits: sharedHits.length, rareHits: rareHits.length };
  }, shared);
  // The premise: both lists are full of exact matches, from ten times as many files for the shared name.
  expect([counts.sharedHits, counts.rareHits]).toEqual([SHARED_LIST, SHARED_LIST]);
  expect(counts.shared).toBe(counts.rare);
});

/** The filter of one area's files and symbols, as the package makes it: find takes no other. */
function inArea(db: Db, layer: string, area: string): AreaFilters {
  return { path: areaFilter(db, layer, { area })!, symbol: symbolAreaFilter(db, layer, { area })! };
}

test("an area-filtered list fills from the area's files even when all of them sort after the matches ranked unfiltered", async () => {
  // many/m30 to many/m39 come after the first 8 x SHARED_LIST matches by path, so a cap before the filter drops them all.
  const hits = await withView((db, layer) => find(db, layer, SHARED_NAME, SHARED_LIST, inArea(db, layer, "m3")), shared);
  expect(hits.map(key)).toEqual([30, 31, 32].map((i) => `file:${sharedPath(i)}`));
});

// Rust differs: find runs in the Rust core, so the queries it runs are not counted through bun:sqlite's Database.
test.skip("an area-filtered list costs the same queries however many files share the name, and as many as an unfiltered one", async () => {
  const counts = await withView((db, layer) => {
    const run = (name: string, filter: AreaFilters | null) => {
      const counted = countingQueries(db);
      const hits = find(counted.db, layer, name, SHARED_LIST, filter);
      return { queries: counted.count(), files: hits.filter((hit) => hit.kind === "file").length };
    };
    return {
      shared: run(SHARED_NAME, inArea(db, layer, "m3")),
      rare: run(RARE_NAME, inArea(db, layer, "few")),
      unfiltered: run(SHARED_NAME, null),
    };
  }, shared);
  // The premise: both lists are full of exact matches, the shared name's from files past the unfiltered cap.
  expect([counts.shared.files, counts.rare.files, counts.unfiltered.files]).toEqual([SHARED_LIST, SHARED_LIST, SHARED_LIST]);
  expect(counts.shared.queries).toBe(counts.rare.queries);
  expect(counts.shared.queries).toBe(counts.unfiltered.queries);
});
