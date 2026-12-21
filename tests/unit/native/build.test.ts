// The name-based build in Rust (docs/RUST_MIGRATION.md, "Step 2: the build, by name"): the addon's
// `buildLayerByName` leaves the sqlite_master rows, the pragmas and the rows in every table, ordered by
// primary key with their rowids, the parse cache and the knowledge re-check's marks among them, and
// answers the BuildStats, that `buildLayer` of the deleted src/build.ts left and answered on the same
// commit, frozen in tests/fixtures/expected/unit/native/build.json (tests/lib/frozen.ts). Commits are
// made at a fixed date so their ids are the frozen ones. A time stamped at the build and an id made at
// it differ by nature: each is written as a placeholder. The cases: the build tests' fixture repos, a
// repo of every supported language, a repo with areas and concepts set before the build, a second
// commit built into the same graph, a commit built again (kept, then forced), a task layer, this repo
// at the commit the TypeScript was frozen at, and the benchmark's pinned repos when they are fetched,
// whose tables are frozen as row counts and digests. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, buildLayer, type BuildStats, graphDbPath, openGraphDb, taskLayer, TESTS_AREA, upsertArea, upsertConcept } from "../../../src/index.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { git } from "../../lib/git.ts";
import { PINNED_DATASETTE, PINNED_FLASK, PINNED_HONO, PINNED_HTTPX, PINNED_LEVELDB, PINNED_LIBUV, PINNED_REQUESTS, PINNED_RICH, PINNED_RIPGREP, pinnedRepo } from "../../lib/pinned-repo.ts";
import { commitFiles, gitRepo, RECORD_IGNORE, writeFiles } from "../../lib/project.ts";
import type { Actor } from "../../lib/workspace.ts";
import { FROZEN_COMMIT, FROZEN_COMMIT_SKIP, frozenRepo } from "./frozen-commit.ts";
import { contentsOf, fileJournalMode, schemaOf } from "./graph-db.ts";
import { ensureNativeAddon, lines, ROOT } from "./parity.ts";
import { openSqlite } from "../../lib/graph-file.ts";

setDefaultTimeout(600_000);

// Every commit at one date, so a fixture's commits have the ids its frozen answers name.
process.env.GIT_AUTHOR_DATE = "2026-12-01T00:00:00Z";
process.env.GIT_COMMITTER_DATE = "2026-12-01T00:00:00Z";

type BuildAddon = {
  buildLayerByName(dbFile: string, repoDir: string, commit: string, layer: string, force?: boolean, program?: string): string;
  recheckAreas(dbFile: string, commit: string, program?: string): void;
};

const addon = (): BuildAddon => createRequire(import.meta.url)(nativeAddonPath()) as BuildAddon;
const frozen = frozenAnswers(import.meta.path);

const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const TASK_LAYER = taskLayer("01TASK");
const ISO = /'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z'/g;
const ULID = /'[0-7][0-9A-HJKMNP-TV-Z]{25}'/g;

let scratch: string;

/** The graph of one case, and the TypeScript build's beside it while freezing. */
type Graphs = { home: string; typeScript: string; native: string };

let cases = 0;

/** A new graph file for a case, in a folder of its own outside every repo. */
function newGraphs(): Graphs {
  const home = path.join(scratch, `case-${++cases}`);
  mkdirSync(path.join(home, "rs"), { recursive: true });
  return { home, typeScript: graphDbPath(home, null, "ts"), native: graphDbPath(home, null, "rs") };
}

/**
 * Every row of the graph as text, as contentsOf reads it, with each time stamped and each id made at
 * the build written as a placeholder.
 */
function rowsOf(file: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [table, rows] of Object.entries(contentsOf(file))) {
    out[table] = rows.map((row) => row.replace(ISO, "'<time>'").replace(ULID, "'<id>'"));
  }
  return out;
}

/** The graph's schema, its journal mode and its schema version. */
function schemaAndPragmas(file: string): unknown {
  const db = openSqlite(file, { create: false });
  let version: number;
  try {
    version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
  return { schema: schemaOf(file), journalMode: fileJournalMode(file), userVersion: version };
}

/** A table's rows as their count and digest, for a graph too large to freeze. */
const summary = (rows: string[]): { rows: number; sha256: string } => ({ rows: rows.length, sha256: createHash("sha256").update(rows.join("\n")).digest("hex") });

/**
 * Asserts the graph of the case holds the frozen schema and pragmas, one for every case, and the
 * frozen rows of case `name`; returns the rows. With `summarized`, each table is frozen as its row count and digest.
 */
function expectFrozenGraph(name: string, graphs: Graphs, summarized: boolean): Record<string, string[]> {
  frozen.expect("every graph's schema and pragmas", schemaAndPragmas(graphs.native));
  const rows = rowsOf(graphs.native);
  frozen.expect(`${name}: tables`, Object.keys(rows));
  for (const table of Object.keys(rows)) {
    const shown = (all: Record<string, string[]>) => (summarized ? summary(all[table] ?? []) : (all[table] ?? []));
    frozen.expect(`${name}: rows of ${table}`, shown(rows));
  }
  return rows;
}

/** Builds `commit` into `layer` of the case's graph, asserts the build answers and holds what the TypeScript did for case `name`, and returns the answer and the rows. */
async function expectFrozenBuild(
  name: string,
  graphs: Graphs,
  repoDir: string,
  commit: string,
  layer = BASE_LAYER,
  force = true,
  summarized = false,
): Promise<{ stats: BuildStats; rows: Record<string, string[]> }> {
  const native = JSON.parse(addon().buildLayerByName(graphs.native, repoDir, commit, layer, force)) as BuildStats;
  const stats = frozen.expect(`${name}: stats`, native);
  return { stats, rows: expectFrozenGraph(name, graphs, summarized) };
}


/** One SQL query's rows on a graph, read-only. */
function query<T>(file: string, sql: string, ...values: (string | number)[]): T[] {
  const db = openSqlite(file, { readonly: true });
  try {
    return db.query(sql).all(...values) as T[];
  } finally {
    db.close();
  }
}

beforeAll(() => {
  ensureNativeAddon();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-build-")));
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

// The orchard of the graph.db writer's test, built by name: a README, a crate, TypeScript writing SQL,
// a schema, a test file, a language with no module and a folder left out.
const ORCHARD: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "README.md": "# Orchard\n\n[![ci](https://x/ci.svg)](https://x)\n\nAn orchard of **trees**, for the [graph](https://g).\n",
  "Cargo.toml": '[package]\nname = "orchard"\nversion = "0.1.0"\nedition = "2021"\n',
  "src/lib.rs": lines("pub fn walk(n: u32) -> u32 {", "    many(n) + walk(n - 1)", "}", "pub fn many(n: u32) -> u32 { n }", "pub struct Tray { pub size: u32 }", "impl Tray {", "    pub fn new() -> Tray { Tray { size: 0 } }", "}"),
  "src/store.ts": lines(
    "// The store of trays, written through SQL.",
    "declare const db: { run(s: string): unknown };",
    "export class Store {",
    "  clear() {",
    '    return db.run("DELETE FROM trays");',
    "  }",
    "  load() {",
    "    return [1, 2].map((n) => this.clear() && n);",
    "  }",
    "}",
    "export const shelf = new Store();",
  ),
  "src/sub/README": "Sub folder notes.\n",
  "src/sub/deep/notes.md": "# Notes on trays\n",
  "db/schema.sql": lines(
    "CREATE TABLE trays (id INTEGER PRIMARY KEY, size INTEGER NOT NULL);",
    "CREATE TABLE lids (id INTEGER, tray_id INTEGER REFERENCES trays(id), FOREIGN KEY (id, tray_id) REFERENCES pairs (a, b));",
    "ALTER TABLE lids DROP COLUMN id;",
  ),
  "tests/store.test.ts": 'import { shelf } from "../src/store";\nexport function check() { return shelf.load(); }\n',
  "scripts/tool.rb": "def tool\n  1\nend\n",
  "dist/bundle.js": "console.log(1);\n",
};

describe("the build tests' fixture repos", () => {
  test("the orchard of the graph.db writer's test: its base layer, then a task layer at a second commit", async () => {
    const repo = path.join(scratch, "orchard");
    const base = gitRepo(repo, ORCHARD);
    const task = commitFiles(repo, { "src/extra.ts": "/** Extra trays. */\nexport function extra() { return 1; }\n", "db/schema.sql": "CREATE TABLE trays (id INTEGER);\n" }, "second");
    const graphs = newGraphs();
    const { stats, rows } = await expectFrozenBuild("orchard base", graphs, repo, base);
    expect(stats.parsed).toBeGreaterThan(0);
    expect(stats.notRead.languages.map((l) => l.name)).toContain("Ruby");
    expect(stats.notRead.leftOut.length).toBeGreaterThan(0);
    expect(rows.table_shapes!.length).toBeGreaterThan(0);
    expect(rows.dirs!.some((d) => d.includes("Sub folder notes."))).toBe(true);
    const onTask = await expectFrozenBuild("orchard task layer", graphs, repo, task, TASK_LAYER);
    expect(onTask.stats.layer).toBe(TASK_LAYER);
    expect(onTask.stats.reused).toBeGreaterThan(0);
    expect(onTask.rows.layers!.length).toBe(2);
  });

  for (const fixture of ["benchmark-runtime", "benchmark-uses"]) {
    test(`tests/fixtures/${fixture}`, async () => {
      const repo = path.join(scratch, fixture);
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      cpSync(path.join(ROOT, "tests", "fixtures", fixture), repo, { recursive: true });
      const commit = commitFiles(repo, {});
      const { stats } = await expectFrozenBuild(`tests/fixtures/${fixture}`, newGraphs(), repo, commit);
      expect(stats.files).toBeGreaterThan(3);
      expect(stats.edges).toBeGreaterThan(0);
    });
  }
});

// One file of each language a module reads, with files Linguist names by their text, a minified
// bundle, a file too large to parse, files Linguist leaves out and files no module reads.
const EVERY_LANGUAGE: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  ".gitattributes": "gen/*.ts linguist-generated\nlegacy/*.txt linguist-language=Python\n",
  "README.md": "# Every language\n\nOne file of each.\n",
  "package.json": '{ "name": "every", "version": "1.0.0" }\n',
  "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["lib/*"] } } }\n',
  "lib/util.ts": lines("/** Utilities. */", "export function twice(n: number): number { return n * 2; }", "export default class Box { size = 1; grow() { return twice(this.size); } }"),
  "app/main.ts": lines('import Box, { twice } from "@lib/util";', 'import * as fs from "node:fs";', "export function main(): number { const b = new Box(); fs.existsSync(\"x\"); return twice(b.grow()); }"),
  "app/view.tsx": lines('import { main } from "./main";', "export const View = () => <div onClick={() => main()}>{main()}</div>;"),
  "app/plain.js": lines("const { main } = require('./main');", "function run() { return main(); }", "module.exports = { run };"),
  "app/plain.mjs": lines("export function go() { return 1; }"),
  "dist2/min.js": `${"var a=1;".repeat(40)}\n`,
  "gen/out.ts": "export const generated = 1;\n",
  "py/shop.py": lines('"""The shop."""', "from .money import price", "", "class Cart:", "    def total(self):", "        return price(self)", "", "def checkout():", "    return Cart().total()"),
  "py/money.py": lines("def price(x):", "    return 1"),
  "py/money.pyi": lines("def price(x: object) -> int: ..."),
  "py/__init__.py": "",
  "legacy/old.txt": "def legacy():\n    return 2\n",
  "go/main.go": lines("package main", "", "import \"fmt\"", "", "type Shop struct{ Name string }", "", "func (s Shop) Hello() { fmt.Println(s.Name) }", "", "func main() { Shop{}.Hello() }"),
  "go/go.mod": "module example.com/every\n\ngo 1.22\n",
  "java/App.java": lines("package app;", "public class App {", "  int n;", "  public int run() { return helper() + n; }", "  private int helper() { return 1; }", "}"),
  "c/lib.c": lines('#include "lib.h"', "int add(int a, int b) { return a + b; }", "int twice(int a) { return add(a, a); }"),
  "c/lib.h": lines("#ifndef LIB_H", "#define LIB_H", "int add(int a, int b);", "#endif"),
  "cpp/shape.cpp": lines("#include <vector>", "namespace geo {", "class Shape { public: int area() const { return side * side; } int side = 1; };", "int total() { Shape s; return s.area(); }", "}"),
  "cpp/shape.hpp": lines("namespace geo { int total(); }"),
  "cpp/header.h": lines("namespace geo {", "class Point { public: int x; };", "}"),
  "rs/lib.rs": lines("mod inner {", "    pub fn deep() -> u32 { 1 }", "}", "pub fn top() -> u32 { inner::deep() }", "macro_rules! m { () => { top() } }"),
  "rs/Cargo.toml": '[package]\nname = "every"\nversion = "0.1.0"\n',
  "sh/run.sh": lines("#!/bin/bash", "greet() { echo hi; }", "main() { greet; }", "main"),
  "sh/tool": lines("#!/usr/bin/env bash", "helper() { echo 1; }", "helper"),
  "perl/lib.pl": lines("sub price { return 1; }", "sub total { return price(); }", "1;"),
  "perl/Mod.pm": lines("package Mod;", "sub new { return bless {}, shift; }", "1;"),
  "sql/schema.sql": lines("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);", "CREATE TABLE posts (id INTEGER, user_id INTEGER REFERENCES users(id));", "CREATE VIEW names AS SELECT name FROM users;"),
  "config/.env": "PORT=1\n",
  "config/app.ini": "[server]\nport = 1\n",
  "config/app.yaml": "server:\n  port: 1\n",
  "config/app.toml": "[server]\nport = 1\n",
  "config/data.json": '{ "a": 1 }\n',
  "docs/guide.md": "# Guide\n\nHow it works.\n",
  "docs/notes.markdown": "Notes, no heading.\n",
  "ruby/tool.rb": "def tool\n  1\nend\n",
  "node_modules/dep/index.js": "module.exports = 1;\n",
  "vendor/lib.c": "int vendored(void) { return 1; }\n",
  "big/huge.ts": `export const huge = [\n${"  1,\n".repeat(270_000)}];\n`,
  "big/huge.h": `int huge(void);\n${"// pad\n".repeat(160_000)}`,
};

describe("a repo of every supported language", () => {
  let repo: string;
  let first: string;
  let second: string;
  let graphs: Graphs;

  beforeAll(() => {
    repo = path.join(scratch, "every");
    first = gitRepo(repo, EVERY_LANGUAGE);
    // The second commit adds, changes, deletes and renames files.
    git(repo, "mv", "py/money.py", "py/cash.py");
    rmSync(path.join(repo, "perl/Mod.pm"));
    writeFiles(repo, {
      "py/shop.py": lines('"""The shop."""', "from .cash import price", "", "class Cart:", "    def total(self):", "        return price(self) + 1"),
      "app/extra.ts": lines('import { twice } from "@lib/util";', "export const four = twice(2);"),
    });
    second = commitFiles(repo, {}, "second");
    graphs = newGraphs();
  });

  test("its first commit builds the same graph, every language's module among them", async () => {
    const { stats, rows } = await expectFrozenBuild("every language, first commit", graphs, repo, first);
    const langs = new Set(query<{ lang: string | null }>(graphs.native, "SELECT DISTINCT lang FROM files WHERE layer = ?", BASE_LAYER).map((r) => r.lang));
    for (const lang of ["typescript", "tsx", "javascript", "python", "go", "java", "c", "cpp", "rust", "bash", "perl", "sql"]) expect(langs).toContain(lang);
    const errors = query<{ path: string; parse_error: string }>(graphs.native, "SELECT path, parse_error FROM files WHERE parse_error IS NOT NULL ORDER BY path");
    expect(errors).toContainEqual({ path: "dist2/min.js", parse_error: "minified; not parsed" });
    expect(errors.map((e) => e.path)).toContain("big/huge.ts");
    expect(stats.notParsed).toBeGreaterThanOrEqual(2);
    expect(stats.notRead.leftOut.length).toBeGreaterThan(0);
    expect(rows.parsed!.length).toBeGreaterThan(10);
  });

  test("a second commit that adds, changes, deletes and renames files builds the same graph into the same graphs", async () => {
    const changes = git(repo, "diff", "--name-status", "-M", first, second).split("\n").map((l) => l[0]);
    for (const kind of ["A", "M", "D", "R"]) expect(changes).toContain(kind);
    const { stats } = await expectFrozenBuild("every language, second commit", graphs, repo, second);
    expect(stats.commit).toBe(second);
    expect(stats.reused).toBeGreaterThan(0);
    expect(stats.parsed).toBeGreaterThan(0);
    expect(query(graphs.native, "SELECT 1 FROM files WHERE path = 'py/cash.py'").length).toBe(1);
    expect(query(graphs.native, "SELECT 1 FROM files WHERE path = 'perl/Mod.pm'").length).toBe(0);
  });

  test("the same commit again is kept as built, and built anew when forced", async () => {
    const kept = await expectFrozenBuild("every language, second commit kept", graphs, repo, second, BASE_LAYER, false);
    expect(kept.stats.parsed).toBe(0);
    const forced = await expectFrozenBuild("every language, second commit forced", graphs, repo, second, BASE_LAYER, true);
    expect(forced.stats.reused).toBeGreaterThan(0);
  });
});

/**
 * Builds `first` of `repo` into the graph `db` opens, then sets the areas and concepts on it and
 * re-checks them, through the functions given, and closes it.
 */
async function setUpKnowledge(
  db: Database,
  repo: string,
  first: string,
  build: (db: Database) => Promise<void>,
  setArea: typeof upsertArea,
  setConcept: typeof upsertConcept,
  recheck: (db: Database) => void,
): Promise<void> {
  try {
    await build(db);
    const area = (result: unknown): void => {
      if (typeof result === "object" && result !== null && "reason" in result) throw new Error(String(result.reason));
    };
    area(setArea(db, PLANNER, { name: "core", purpose: "Prices.", include: ["src/core/**"], exclude: [], placements: [{ path: "src/core/tax.ts", qualifiedName: "tax" }] }, first));
    area(setArea(db, PLANNER, { name: "billing", purpose: "Invoices.", include: ["src/billing/**"], exclude: [] }, first));
    area(setArea(db, PLANNER, { name: "login", purpose: "Sign-in.", include: ["src/login/**"], exclude: [] }, first));
    area(setArea(db, PLANNER, { name: TESTS_AREA, purpose: "Test code.", include: ["qa/**"], exclude: [] }, first));
    const at = { repoDir: repo, commit: first };
    setConcept(db, PLANNER, { name: "pricing", kind: "rule", body: "Prices are rounded.", anchors: [{ path: "src/core/price.ts", qualifiedName: "price" }], designPage: "README.md#prices" }, at);
    setConcept(db, PLANNER, { name: "designed", kind: "flow", body: "Its page goes.", anchors: [{ path: "src/login/login.ts", qualifiedName: "login" }], designPage: "docs/design.md" }, at);
    setConcept(db, PLANNER, { name: "taxing", kind: "rule", body: "Tax.", anchors: [{ path: "src/core/tax.ts", qualifiedName: "tax" }] }, at);
    recheck(db);
  } finally {
    db.close();
  }
}

describe("areas and concepts set before the build", () => {
  test("the re-check marks what the second commit moves, breaks and grows", async () => {
    const repo = path.join(scratch, "known");
    const first = gitRepo(repo, {
      ".gitignore": RECORD_IGNORE,
      "README.md": lines("# Fixture", "", "## Prices", "", "How prices are made."),
      "docs/design.md": "# Design\n",
      "src/core/price.ts": lines("export function round(n: number): number { return n; }", "export function price(n: number): number { return round(n); }"),
      "src/core/tax.ts": "export function tax(n: number): number { return n; }\n",
      "src/billing/invoice.ts": "export function invoice(): number { return 1; }\n",
      "src/login/login.ts": "export function login(): void {}\n",
      "qa/smoke.ts": "export const smoke = 1;\n",
    });
    const graphs = newGraphs();
    await setUpKnowledge(
      openGraphDb(graphs.home, null, { dataDir: "rs" }),
      repo,
      first,
      async () => {
        addon().buildLayerByName(graphs.native, repo, first, BASE_LAYER, true);
      },
      upsertArea,
      upsertConcept,
      () => addon().recheckAreas(graphs.native, first),
    );
    rmSync(path.join(repo, "src/billing"), { recursive: true });
    rmSync(path.join(repo, "docs"), { recursive: true });
    const second = commitFiles(
      repo,
      {
        "README.md": lines("# Fixture", "", "## Price rules", "", "How prices are made."),
        "src/core/tax.ts": "export function taxOf(n: number): number { return n; }\n",
        "src/login/reset.ts": "export function reset(): void {}\n",
        "src/login/mfa.ts": "export function mfa(): void {}\n",
      },
      "move things",
    );
    const { stats } = await expectFrozenBuild("areas and concepts, second commit", graphs, repo, second, BASE_LAYER, false);
    expect(stats.reused).toBeGreaterThan(0);
    const areas = query<{ name: string; status: string; checked_sha: string }>(graphs.native, "SELECT name, status, checked_sha FROM areas ORDER BY name");
    expect(areas.find((a) => a.name === "billing")?.status).toBe("broken");
    expect(areas.find((a) => a.name === "core")?.status).toBe("broken");
    expect(areas.find((a) => a.name === "login")?.status).toBe("review");
    expect(areas.every((a) => a.checked_sha === second)).toBe(true);
    const concepts = query<{ name: string; status: string }>(graphs.native, "SELECT name, status FROM concepts ORDER BY name");
    expect(concepts).toEqual([
      { name: "designed", status: "broken" },
      { name: "pricing", status: "broken" },
      { name: "taxing", status: "broken" },
    ]);
    expect(query(graphs.native, "SELECT 1 FROM files WHERE lane = 'test'").length).toBe(1);
  });
});

describe("this repo", () => {
  if (FROZEN_COMMIT_SKIP) console.warn(`skipped: this repo's build in build.test.ts: ${FROZEN_COMMIT_SKIP}`);
  test.skipIf(FROZEN_COMMIT_SKIP !== null)("this repo at the commit the TypeScript was frozen at builds the same graph", async () => {
    const { stats } = await expectFrozenBuild("this repo", newGraphs(), frozenRepo(), FROZEN_COMMIT, BASE_LAYER, true, true);
    expect(stats.files).toBeGreaterThan(500);
    expect(query(newestGraph(), "SELECT 1 FROM files WHERE path = 'rust/build/src/layer.rs'").length).toBe(1);
  });
});

/**
 * Runs `work` while a timer set to fire every 50 ms records when it fires, and answers how long the
 * work took and the longest gap between the timer's firings, the work's start and its end.
 */
async function timerGaps<T>(work: () => Promise<T>): Promise<{ answer: T; took: number; longestGap: number }> {
  const ticks: number[] = [];
  const timer = setInterval(() => ticks.push(performance.now()), 50);
  const started = performance.now();
  let answer: T;
  try {
    answer = await work();
  } finally {
    clearInterval(timer);
  }
  const ended = performance.now();
  const marks = [started, ...ticks, ended];
  const gaps = marks.slice(1).map((mark, i) => mark - marks[i]!);
  return { answer, took: ended - started, longestGap: Math.max(...gaps) };
}

describe("the package's buildLayer, awaited", () => {
  test.skipIf(FROZEN_COMMIT_SKIP !== null)("builds off the JavaScript thread: a 50 ms timer keeps firing, and the answer is the build's by name", async () => {
    const graphs = newGraphs();
    const db = openGraphDb(graphs.home, null, { dataDir: "rs" });
    let awaited: Awaited<ReturnType<typeof timerGaps<BuildStats>>>;
    try {
      awaited = await timerGaps(() => buildLayer(db, frozenRepo(), FROZEN_COMMIT, BASE_LAYER, { force: true }));
    } finally {
      db.close();
    }
    // The build must take long enough for the timer's gaps to show a blocked event loop.
    expect(awaited.took).toBeGreaterThan(1_000);
    expect(awaited.longestGap).toBeLessThanOrEqual(250);

    // The negative control: the same harness around the synchronous build sees the loop blocked.
    const byName = newGraphs();
    const blocked = await timerGaps(async () => JSON.parse(addon().buildLayerByName(byName.native, frozenRepo(), FROZEN_COMMIT, BASE_LAYER, true)) as BuildStats);
    expect(blocked.longestGap).toBeGreaterThan(250);

    expect(awaited.answer).toEqual(blocked.answer);
  });

  test("an error the Rust build throws rejects with the error buildLayerByName throws", async () => {
    const repo = path.join(scratch, "refused");
    gitRepo(repo, { "a.ts": "export const a = 1;\n" });
    const missing = "0".repeat(40);
    let thrown: unknown;
    try {
      addon().buildLayerByName(newGraphs().native, repo, missing, BASE_LAYER, true);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    const graphs = newGraphs();
    const db = openGraphDb(graphs.home, null, { dataDir: "rs" });
    try {
      const rejected = await buildLayer(db, repo, missing, BASE_LAYER, { force: true }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(rejected).toBeInstanceOf(Error);
      expect((rejected as Error).constructor).toBe((thrown as Error).constructor);
      expect((rejected as Error).message).toBe((thrown as Error).message);
    } finally {
      db.close();
    }
  });
});

/** The Rust graph of the case built last. */
const newestGraph = (): string => path.join(scratch, `case-${cases}`, "rs", "graph.db");

describe("the benchmark's pinned repos", () => {
  for (const pinned of [PINNED_RIPGREP, PINNED_LIBUV, PINNED_LEVELDB, PINNED_HONO, PINNED_FLASK, PINNED_DATASETTE, PINNED_REQUESTS, PINNED_RICH, PINNED_HTTPX]) {
    const checkout = pinnedRepo(pinned);
    if ("skip" in checkout) console.warn(`skipped: the ${pinned.name} build of build.test.ts: ${checkout.skip}`);
    test.skipIf("skip" in checkout)(`${pinned.name} at its pinned commit builds the same graph`, async () => {
      if ("error" in checkout) throw new Error(checkout.error);
      if (!("folder" in checkout)) return;
      const { stats } = await expectFrozenBuild(pinned.name, newGraphs(), checkout.folder, pinned.commit, BASE_LAYER, true, true);
      expect(stats.files).toBeGreaterThan(10);
      expect(stats.edges).toBeGreaterThan(0);
    });
  }
});
