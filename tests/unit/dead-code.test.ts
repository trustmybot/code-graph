// The dead-code listing (CODE_GRAPH.md, "Answers and the Code page"): over a small indexed repo, the
// production functions and classes nothing references are unused, those only tests call are
// test-only, exported ones used only in their own file are file-local, and a table production code
// reads but only tests write is unwritten. Types, interfaces and test code are never listed; a row
// whose name an unresolved call uses shows that count and sorts after the surer rows. The filters,
// the paging and the refusals hold alike for the query, `code-graph dead` and code_graph_dead.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Actor } from "../../src/index.ts";
import { errorsOf, runCli } from "./rust-cli.ts";
import { buildLayer, deadCode, type DeadCodeAnswer, type DeadCodeRow, EXTRACTOR_VERSION, GRAPH_SCHEMA_VERSION, impact, layerRow, lookupSymbol, OlderExtractorError, openGraphDb, openGraphDbReadOnly, upsertArea } from "../../src/index.ts";
import { createServer } from "../../src/mcp/index.ts";
import { gitRepo } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";

setDefaultTimeout(30_000);

const ACTOR: Actor = { kind: "human" };

const FILES: Record<string, string> = {
  "src/a.ts": [
    "export function unused() { return 1; }",
    "export function onlyTest() { return 2; }",
    "export function local() { return 3; }",
    "export function main() { return local() + used(); }",
    "export function used() { return 4; }",
    "export interface Shape { x: number }",
    "export type Count = number;",
    "export class Box { open() { return 1; } }",
    "export function recurse(n: number): number { return n > 0 ? recurse(n - 1) : 0; }",
    "",
  ].join("\n"),
  "src/b.ts": [
    'import { used } from "./a.ts";',
    "export function b() { return used(); }",
    "declare const db: { run(s: string): unknown; query(s: string): unknown };",
    'export function readOut() { return db.query("SELECT * FROM outcomes"); }',
    'export function saveOrder() { db.run("INSERT INTO orders (id) VALUES (1)"); return db.query("SELECT id FROM orders"); }',
    "",
  ].join("\n"),
  // A call of `open` the graph cannot prove: Box.open may be reached after all.
  "src/c.ts": 'declare function load(name: string): { open(): number };\nexport function c() { return load("x").open(); }\n',
  // A creating write defines a table and puts no row in it.
  "db/schema.sql": "CREATE TABLE outcomes (x INTEGER);\nCREATE TABLE orders (id INTEGER);\n",
  "tests/a.test.ts": [
    'import { onlyTest } from "../src/a.ts";',
    "declare const db: { run(s: string): unknown };",
    'export function insertOutcome() { return db.run("INSERT INTO outcomes (x) VALUES (1)"); }',
    "export function helperNeverCalled() { return 0; }",
    "onlyTest();",
    "",
  ].join("\n"),
};

let scratch: string;
let repo: string;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-dead-code-")));
  repo = path.join(scratch, "shop");
  const commit = gitRepo(repo, FILES);
  const err: string[] = [];
  expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: repo })).toBe(0);
  expect(err.join("\n")).toBe("");
  const db = openGraphDb(repo);
  try {
    expect("area" in upsertArea(db, ACTOR, { name: "core", purpose: "The a module.", include: ["src/a.ts"], exclude: [] }, commit)).toBe(true);
  } finally {
    db.close();
  }
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function dead(options: Parameters<typeof deadCode>[2] = {}): DeadCodeAnswer {
  const db = openGraphDb(repo);
  try {
    return deadCode(db, MAIN_LAYER, options);
  } finally {
    db.close();
  }
}

const names = (rows: DeadCodeRow[], category?: string): string[] => rows.filter((row) => category === undefined || row.category === category).map((row) => row.qualifiedName);

describe("the four lists", () => {
  test("a function nobody calls is unused, one only a test calls is test-only, an exported one used only in its file is file-local, and one product code calls is in none", () => {
    const { rows } = dead();
    expect(names(rows, "unused")).toContain("unused");
    expect(names(rows, "test-only")).toEqual(["onlyTest"]);
    expect(names(rows, "file-local")).toEqual(["local"]);
    expect(names(rows)).not.toContain("used");
    expect(rows.find((row) => row.qualifiedName === "unused")).toEqual({ category: "unused", kind: "function", qualifiedName: "unused", path: "src/a.ts", line: 1, unresolvedSameName: 0, reachability: "unused", lineCount: 1 });
  });

  test("a call of a function from itself is no use of it", () => {
    expect(names(dead().rows, "unused")).toContain("recurse");
  });

  test("the listing agrees with the card: a test-only function's card lists only the test file as caller", () => {
    const db = openGraphDb(repo);
    try {
      const [card] = lookupSymbol(db, MAIN_LAYER, "onlyTest").cards;
      expect(card!.callers.map((c) => c.path)).toEqual(["tests/a.test.ts"]);
      expect(card!.tests).toEqual(["tests/a.test.ts"]);
    } finally {
      db.close();
    }
  });

  test("a table product code reads and only a test writes is an unwritten table; one product code writes is not, and a CREATE is no write", () => {
    const { rows } = dead();
    expect(rows.filter((row) => row.category === "unwritten-table")).toEqual([{ category: "unwritten-table", kind: "data_source", qualifiedName: "outcomes", path: "db/schema.sql", line: 1, unresolvedSameName: 0, reachability: "production", lineCount: null }]);
    expect(names(rows)).not.toContain("orders");
  });

  test("a name an unresolved call also uses is listed with that count, after the surer rows of its list", () => {
    const unused = dead({ category: "unused" }).rows;
    const open = unused.find((row) => row.qualifiedName === "Box.open");
    expect(open).toMatchObject({ category: "unused", kind: "method", unresolvedSameName: 1 });
    expect(unused.at(-1)).toBe(open!);
    expect(unused.slice(0, -1).every((row) => row.unresolvedSameName === 0)).toBe(true);
    // The rest by path, then line.
    const sure = unused.slice(0, -1).map((row) => `${row.path}:${row.line}`);
    expect(sure).toEqual([...sure].sort((a, b) => a.split(":")[0]!.localeCompare(b.split(":")[0]!) || Number(a.split(":")[1]) - Number(b.split(":")[1])));
  });

  test("types and interfaces are never listed, a class is, and nothing in test code is", () => {
    const listed = names(dead().rows);
    expect(listed).not.toContain("Shape");
    expect(listed).not.toContain("Count");
    expect(listed).toContain("Box");
    expect(listed).not.toContain("insertOutcome");
    expect(listed).not.toContain("helperNeverCalled");
  });

  test("the totals count each list, and the lists come in order", () => {
    const answer = dead();
    expect(answer.totals).toEqual({ unused: 9, "test-only": 1, "file-local": 1, "unwritten-table": 1 });
    expect(answer.testOnlyLeftOut).toBe(0);
    expect([...new Set(answer.rows.map((row) => row.category))]).toEqual(["unused", "test-only", "file-local", "unwritten-table"]);
    expect(answer).toMatchObject({ offset: 0, limit: 50, more: 0 });
  });
});

describe("filters and pages", () => {
  test("category and kind narrow the rows; the totals stay per list", () => {
    const tests = dead({ category: "test-only" });
    expect(names(tests.rows)).toEqual(["onlyTest"]);
    expect(tests.totals.unused).toBe(9);
    expect(names(dead({ kind: "method" }).rows)).toEqual(["Box.open"]);
    expect(names(dead({ kind: "type" }).rows)).toEqual(["Box"]);
    expect(names(dead({ kind: "data_source" }).rows)).toEqual(["outcomes"]);
  });

  test("limit and offset page the rows", () => {
    const all = dead({ category: "unused" }).rows;
    const first = dead({ category: "unused", limit: 4 });
    const second = dead({ category: "unused", limit: 4, offset: 4 });
    expect(first.rows).toEqual(all.slice(0, 4));
    expect(first.more).toBe(5);
    expect(second.rows).toEqual(all.slice(4, 8));
    expect(second.more).toBe(1);
    expect(dead({ category: "unused", offset: 100 }).rows).toEqual([]);
  });
});

describe("the command line and the MCP tool", () => {
  async function cg(args: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd: repo });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  async function connect(): Promise<Client> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(repo).connect(serverSide);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientSide);
    return client;
  }

  const call = async (client: Client, args: Record<string, unknown>): Promise<CallToolResult> => (await client.callTool({ name: "code_graph_dead", arguments: args })) as CallToolResult;
  const text = (result: CallToolResult): string => (result.content[0]?.type === "text" ? result.content[0].text : "");

  test("`code-graph dead` prints the totals and the rows under their list, with the unresolved count", async () => {
    const run = await cg(["dead"]);
    expect(run.code).toBe(0);
    expect(run.out).toContain("Totals: unused 9, test-only 1, file-local 1, unwritten-table 1");
    expect(run.out).toContain("test-only:\n  function    onlyTest  src/a.ts:2");
    expect(run.out).toContain("Box.open  src/a.ts:8  (1 unresolved use shares its name)");
    expect(run.out).toContain("unwritten-table:\n  data_source outcomes  db/schema.sql:1");
  });

  test("`code-graph dead` filters, pages and answers JSON", async () => {
    const json = JSON.parse((await cg(["dead", "--category", "unused", "--kind", "function", "--limit", "2", "--offset", "1", "--json"])).out) as DeadCodeAnswer;
    expect(json.rows.map((row) => row.qualifiedName)).toEqual(dead({ category: "unused", kind: "function" }).rows.slice(1, 3).map((row) => row.qualifiedName));
    const inCore = await cg(["dead", "--area", "core", "--json"]);
    const core = JSON.parse(inCore.out) as DeadCodeAnswer;
    expect(core.rows.length).toBeGreaterThan(0);
    expect(core.rows.every((row) => row.path === "src/a.ts")).toBe(true);
    const skipped = JSON.parse((await cg(["dead", "--skip-area", "core", "--json"])).out) as DeadCodeAnswer;
    expect(skipped.rows.some((row) => row.path === "src/a.ts")).toBe(false);
    expect(names(skipped.rows)).toContain("outcomes");
  });

  test("`code-graph dead` refuses an unknown category, kind or area, naming what it takes", async () => {
    const category = await cg(["dead", "--category", "gone"]);
    expect(category.code).toBe(2);
    expect(category.err).toContain("--category must be one of unused, test-only, file-local, unwritten-table, got gone");
    const kind = await cg(["dead", "--kind", "interface"]);
    expect(kind.code).toBe(2);
    expect(kind.err).toContain("--kind must be one of function, method, type, data_source, got interface");
    const limit = await cg(["dead", "--limit", "500"]);
    expect(limit.code).toBe(2);
    const area = await cg(["dead", "--area", "billing"]);
    expect(area.code).toBe(1);
    expect(area.err).toContain("no area billing in the code graph; the areas are");
  });

  test("code_graph_dead is listed read-only and returns the rows as JSON, filtered by area", async () => {
    const client = await connect();
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === "code_graph_dead");
      expect(tool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(tool?.inputSchema.additionalProperties).toBe(false);
      expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(["category", "kind", "area", "skip_areas", "limit", "offset"]);
      expect(tool?.description).toMatch(/unresolved calls/);
      const result = await call(client, { category: "test-only" });
      expect(result.isError).toBeUndefined();
      const answer = JSON.parse(text(result)) as DeadCodeAnswer;
      expect(answer.rows).toEqual(dead({ category: "test-only" }).rows);
      expect(answer.totals).toEqual(dead().totals);
      const core = JSON.parse(text(await call(client, { area: "core", kind: "function" }))) as DeadCodeAnswer;
      expect(core.rows.every((row) => row.path === "src/a.ts")).toBe(true);
    } finally {
      await client.close();
    }
  });

  test("code_graph_dead refuses an unknown category, kind or area with an isError naming the fix", async () => {
    const client = await connect();
    try {
      const category = await call(client, { category: "gone" });
      expect(category.isError).toBe(true);
      expect(text(category)).toBe('category must be one of unused, test-only, file-local, unwritten-table, got "gone"');
      const kind = await call(client, { kind: "interface" });
      expect(kind.isError).toBe(true);
      expect(text(kind)).toBe('kind must be one of function, method, type, data_source, got "interface"');
      const area = await call(client, { area: "billing" });
      expect(area.isError).toBe(true);
      expect(text(area)).toContain("no area billing in the code graph; the areas are");
      const limit = await call(client, { limit: 201 });
      expect(limit.isError).toBe(true);
      expect(text(limit)).toBe("limit must be an integer from 1 to 200, got 201");
    } finally {
      await client.close();
    }
  });
});

// Classes and constructors as each language's own declaration states them, and the database's own
// catalog, over a second repo so the counts above stay as they are.
describe("classes, constructors and the catalog", () => {
  const LANG_FILES: Record<string, string> = {
    "src/kinds.ts": [
      "export type Place = 'module' | 'class';",
      "export type Klass = { class: string };",
      "export class Shop { constructor(private n: number) {} total() { return this.n; } }",
      "export class Idle { constructor() {} }",
      "",
    ].join("\n"),
    "src/use.ts": [
      'import { Shop } from "./kinds.ts";',
      "declare const db: { query(s: string): unknown };",
      "export function open() { return new Shop(1).total(); }",
      'export function catalog() { return [db.query("SELECT name FROM sqlite_master"), db.query("SELECT name FROM SQLITE_SCHEMA"), db.query("SELECT name FROM pragma_table_info(\'orders\')"), db.query("SELECT name FROM pragma_database_list")]; }',
      "",
    ].join("\n"),
    "store.py": ["class Store:", "    def __init__(self):", "        self.n = 1", "", "class Lonely:", "    def __init__(self):", "        self.n = 2", ""].join("\n"),
    "java/Cart.java": ["class Cart {", "  Cart() {}", "  void add() {}", "}", "record Point(int x) {", "  Point {}", "}", ""].join("\n"),
    "cpp/cart.cpp": ["class Basket {", " public:", "  Basket() {}", "  ~Basket() {}", "  int size() { return 0; }", "};", "struct Bag { Bag(int n); };", "Bag::Bag(int n) {}", ""].join("\n"),
    "main.py": ["from store import Store", "", "def make():", "    return Store()", ""].join("\n"),
  };
  let langRepo: string;

  beforeAll(async () => {
    langRepo = path.join(scratch, "langs");
    gitRepo(langRepo, LANG_FILES);
    const err: string[] = [];
    expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: langRepo })).toBe(0);
    expect(err.join("\n")).toBe("");
  });

  function langDead(options: Parameters<typeof deadCode>[2] = {}): DeadCodeAnswer {
    const db = openGraphDb(langRepo);
    try {
      return deadCode(db, MAIN_LAYER, options);
    } finally {
      db.close();
    }
  }

  test("a type alias whose text holds the word class is never listed; an unused TypeScript or Python class is", () => {
    const listed = names(langDead().rows);
    expect(listed).not.toContain("Place");
    expect(listed).not.toContain("Klass");
    expect(names(langDead().rows, "unused")).toEqual(expect.arrayContaining(["Idle", "Lonely"]));
    expect(names(langDead({ kind: "type" }).rows)).toEqual(expect.arrayContaining(["Idle", "Lonely"]));
    expect(names(langDead({ kind: "type" }).rows)).not.toContain("Shop");
  });

  test("a constructor is not listed when its class is constructed somewhere; one of a class nothing constructs is", () => {
    const listed = names(langDead().rows);
    expect(listed).not.toContain("Shop");
    expect(listed).not.toContain("Shop.constructor");
    expect(listed).not.toContain("Store");
    expect(listed).not.toContain("Store.__init__");
    expect(names(langDead().rows, "unused")).toEqual(expect.arrayContaining(["Idle.constructor", "Lonely.__init__"]));
  });

  test("the extractors mark classes and constructors as TypeScript, Python, Java and C++ declare them, and the graph stores both", () => {
    const db = openGraphDb(langRepo);
    try {
      const marked = db.query("SELECT qualified_name AS name, makes_objects, constructs FROM symbols WHERE layer = ? AND (makes_objects = 1 OR constructs = 1) ORDER BY qualified_name").all(MAIN_LAYER);
      expect(marked).toEqual([
        { name: "Bag", makes_objects: 1, constructs: 0 },
        { name: "Bag.Bag", makes_objects: 0, constructs: 1 },
        { name: "Basket", makes_objects: 1, constructs: 0 },
        { name: "Basket.Basket", makes_objects: 0, constructs: 1 },
        { name: "Cart", makes_objects: 1, constructs: 0 },
        { name: "Cart.Cart", makes_objects: 0, constructs: 1 },
        { name: "Idle", makes_objects: 1, constructs: 0 },
        { name: "Idle.constructor", makes_objects: 0, constructs: 1 },
        { name: "Lonely", makes_objects: 1, constructs: 0 },
        { name: "Lonely.__init__", makes_objects: 0, constructs: 1 },
        { name: "Point", makes_objects: 1, constructs: 0 },
        { name: "Point.Point", makes_objects: 0, constructs: 1 },
        { name: "Shop", makes_objects: 1, constructs: 0 },
        { name: "Shop.constructor", makes_objects: 0, constructs: 1 },
        { name: "Store", makes_objects: 1, constructs: 0 },
        { name: "Store.__init__", makes_objects: 0, constructs: 1 },
      ]);
    } finally {
      db.close();
    }
  });

  test("a graph of schema 27 is refused by a read-only open, and an ordinary open adds the columns and rebuilds its layers before any is read", async () => {
    const old = openGraphDb(langRepo);
    const sha = layerRow(old, MAIN_LAYER)!.commit_sha;
    // The symbols table as schema 27 made it: no columns for what a declaration says.
    old.run("ALTER TABLE symbols DROP COLUMN makes_objects");
    old.run("ALTER TABLE symbols DROP COLUMN constructs");
    old.run("ALTER TABLE symbols DROP COLUMN marked_test");
    old.run("ALTER TABLE symbols DROP COLUMN body_hash");
    old.run("ALTER TABLE symbols DROP COLUMN default_export");
    old.run("PRAGMA user_version = 27");
    old.close();
    expect(() => openGraphDbReadOnly(langRepo).close()).toThrow(`has schema 27, not ${GRAPH_SCHEMA_VERSION}`);
    const upgraded = openGraphDb(langRepo);
    try {
      expect(GRAPH_SCHEMA_VERSION).toBeGreaterThanOrEqual(28);
      expect(upgraded.query("SELECT name FROM pragma_table_info('symbols') WHERE name IN ('makes_objects', 'constructs') ORDER BY name").all()).toEqual([{ name: "constructs" }, { name: "makes_objects" }]);
      // Marked as built by an older extractor, which the listing refuses; a build at the same commit fills the columns.
      expect(layerRow(upgraded, MAIN_LAYER)).toMatchObject({ commit_sha: sha, extractor: 0 });
      expect(() => deadCode(upgraded, MAIN_LAYER)).toThrow(OlderExtractorError);
      await buildLayer(upgraded, langRepo, sha, MAIN_LAYER, { strategy: "name-based" });
      expect(layerRow(upgraded, MAIN_LAYER)).toMatchObject({ extractor: EXTRACTOR_VERSION });
      expect(upgraded.query("SELECT count(*) AS n FROM symbols WHERE layer = ? AND constructs = 1").get(MAIN_LAYER)).toEqual({ n: 8 });
    } finally {
      upgraded.close();
    }
    expect(names(langDead().rows)).not.toContain("Shop.constructor");
  });

  test("a layer built by an older extractor is refused by the query, `code-graph dead` and code_graph_dead, naming `code-graph index`; once rebuilt it answers", async () => {
    const before = langDead();
    const db = openGraphDb(langRepo);
    const sha = layerRow(db, MAIN_LAYER)!.commit_sha;
    db.run("UPDATE layers SET extractor = ? WHERE layer = ?", [EXTRACTOR_VERSION - 1, MAIN_LAYER]);
    db.close();

    expect(() => langDead()).toThrow(OlderExtractorError);
    expect(() => langDead()).toThrow("built by an older extractor");
    expect(() => langDead()).toThrow("`code-graph index` rebuilds it");

    const out: string[] = [];
    const err: string[] = [];
    expect(await runCli(["dead"], { out: (t) => out.push(t), err: (t) => err.push(t), cwd: langRepo })).toBe(1);
    expect(err.join("\n")).toContain("built by an older extractor");
    expect(err.join("\n")).toContain("`code-graph index` rebuilds it");
    expect(out.join("\n")).not.toContain("Totals:");

    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(langRepo).connect(serverSide);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientSide);
    try {
      const result = (await client.callTool({ name: "code_graph_dead", arguments: {} })) as CallToolResult;
      expect(result.isError).toBe(true);
      const message = result.content[0]?.type === "text" ? result.content[0].text : "";
      expect(message).toContain("built by an older extractor");
      expect(message).toContain("`code-graph index`");
    } finally {
      await client.close();
    }

    const rebuild = openGraphDb(langRepo);
    try {
      await buildLayer(rebuild, langRepo, sha, MAIN_LAYER, { strategy: "name-based" });
    } finally {
      rebuild.close();
    }
    expect(langDead()).toEqual(before);
  });

  test("unwritten-table never lists SQLite's own catalog: a sqlite_ table, whatever its case, or a pragma_ function", () => {
    // The graph holds them as tables production code reads and nothing writes: only the catalog rule leaves them out.
    const db = openGraphDb(langRepo);
    try {
      // The tables the graph holds: data_source symbols whose signature is `table` (tablesOf of the deleted src/lookups.ts).
      const tables = db.query("SELECT qualified_name FROM symbols WHERE layer = ? AND kind = 'data_source' AND signature = 'table'").all(MAIN_LAYER) as { qualified_name: string }[];
      expect(tables.map((table) => table.qualified_name)).toEqual(expect.arrayContaining(["sqlite_master", "sqlite_schema", "pragma_database_list"]));
    } finally {
      db.close();
    }
    const tables = names(langDead({ category: "unwritten-table" }).rows).map((name) => name.toLowerCase());
    expect(tables.filter((name) => name.startsWith("sqlite_") || name.startsWith("pragma_"))).toEqual([]);
    expect(langDead().totals["unwritten-table"]).toBe(0);
  });
});

// trustmybot/code-graph#58: TypeScript stores no may edge to an override, so a method that
// overrides one its base class's callers call is used through that base, up the extends chain.
describe("overrides called through their base", () => {
  const OVERRIDE_FILES: Record<string, string> = {
    "src/files.ts": [
      "export abstract class MarkedFiles {",
      "  abstract isEdited(): boolean;",
      "  check(): boolean { return this.isEdited(); }",
      "  label(): string { return 'm'; }",
      "}",
      "export class RoleFiles extends MarkedFiles { isEdited(): boolean { return true; } }",
      "export class SkillFiles extends MarkedFiles { isEdited(): boolean { return false; } label(): string { return 's'; } }",
      "export class DeepFiles extends RoleFiles { isEdited(): boolean { return super.isEdited(); } }",
      "export class Other { isEdited(): boolean { return true; } }",
      "",
    ].join("\n"),
    "src/use.ts": [
      'import { MarkedFiles, RoleFiles, SkillFiles, DeepFiles, Other } from "./files.ts";',
      "export function useFiles(f: MarkedFiles): boolean { return f.check(); }",
      "export function make(): unknown[] { return [new RoleFiles(), new SkillFiles(), new DeepFiles(), new Other()]; }",
      "",
    ].join("\n"),
  };

  for (const strategy of ["name-based", "type-based"] as const) {
    test(`an override of a base method that has callers is not unused, at any depth, and one of an uncalled or unrelated method still is (${strategy})`, async () => {
      const overrideRepo = path.join(scratch, `overrides-${strategy}`);
      gitRepo(overrideRepo, OVERRIDE_FILES);
      const err: string[] = [];
      expect(await runCli(["index", "--strategy", strategy], { out: () => {}, err: (t) => err.push(t), cwd: overrideRepo })).toBe(0);
      expect(errorsOf(err)).toBe("");
      const db = openGraphDb(overrideRepo);
      let answer: DeadCodeAnswer;
      try {
        answer = deadCode(db, MAIN_LAYER, {});
      } finally {
        db.close();
      }
      const unused = names(answer.rows, "unused");
      expect(unused).not.toContain("RoleFiles.isEdited");
      expect(unused).not.toContain("SkillFiles.isEdited");
      expect(unused).not.toContain("DeepFiles.isEdited");
      // Nothing calls MarkedFiles.label, so its override is still unused; Other extends nothing.
      expect(unused).toEqual(expect.arrayContaining(["SkillFiles.label", "Other.isEdited"]));
    });

    // A `new` in a field initializer is an `instantiates` edge from the class too, but no extends
    // clause: Helper is no base of Owner, so a caller of Helper.run is none of Owner.run.
    test(`a class a field initializer constructs is no base class (${strategy})`, async () => {
      const holderRepo = path.join(scratch, `field-holder-${strategy}`);
      gitRepo(holderRepo, {
        "src/a.ts": [
          "export class Helper {",
          "  run(): number { return 1; }",
          "}",
          "export class Owner {",
          "  helper = new Helper();",
          "  run(): number { return 2; }",
          "}",
          "export function main(h: Helper): number {",
          "  return h.run();",
          "}",
          "",
        ].join("\n"),
        "src/b.ts": ['import { main, Helper, Owner } from "./a";', "main(new Helper());", "new Owner();", ""].join("\n"),
      });
      const err: string[] = [];
      expect(await runCli(["index", "--strategy", strategy], { out: () => {}, err: (t) => err.push(t), cwd: holderRepo })).toBe(0);
      expect(errorsOf(err)).toBe("");
      const db = openGraphDb(holderRepo);
      let answer: DeadCodeAnswer;
      try {
        answer = deadCode(db, MAIN_LAYER, {});
      } finally {
        db.close();
      }
      const unused = names(answer.rows, "unused");
      expect(unused).toContain("Owner.run");
      expect(unused).not.toContain("Helper.run");
    });

    // As with a class declaration, code that reads the class calls none of its methods; a function
    // in a table, a constructor and a class a base or an interface may call stay with their holder.
    test(`a reader of a const that holds a class is no caller of the class's methods (${strategy})`, async () => {
      const classRepo = path.join(scratch, `held-class-${strategy}`);
      gitRepo(classRepo, {
        "src/held.ts": [
          "export class Base { start(): void { this.hook(); } hook(): void {} }",
          "export const Anon = class {",
          "  constructor() {}",
          "  run(): number { return 1; }",
          "  idle(): number { return 2; }",
          "  [Symbol.iterator]() {}",
          "};",
          "export const Heir = class extends Base {",
          "  hook(): void {}",
          "};",
          "export const table = { pick(): number { return 3; } };",
          "",
        ].join("\n"),
        "src/reader.ts": ['import { Anon, Heir, table } from "./held";', "export function read() { return [Anon, Heir, table]; }", "export function use() { return new Anon().run(); }", "read();", "use();", ""].join("\n"),
      });
      const err: string[] = [];
      expect(await runCli(["index", "--strategy", strategy], { out: () => {}, err: (t) => err.push(t), cwd: classRepo })).toBe(0);
      expect(errorsOf(err)).toBe("");
      const db = openGraphDb(classRepo);
      try {
        expect(names(deadCode(db, MAIN_LAYER, { limit: 100 }).rows, "unused").filter((name) => !name.startsWith("Base"))).toEqual(["idle"]);
        expect(impact(db, MAIN_LAYER, "idle")).toMatchObject({ symbol: { qualifiedName: "idle" }, callers: [], total: 0 });
      } finally {
        db.close();
      }
    });
  }
});

// A call the graph could not prove may be production's, so tests are not known to be the only callers.
describe("a function tests call, whose name an unresolved call uses too", () => {
  const LOAD = "declare function load(name: string): { [member: string]: () => number };\n";
  const SAME_NAME_FILES: Record<string, string> = {
    "src/till.ts": [
      "export function charged() { return 1; }",
      "export function refunded() { return 2; }",
      "export function voided() { return 3; }",
      "export function own() { return 4; }",
      "export function nobody() { return 5; }",
      "",
    ].join("\n"),
    "src/pay.ts": `${LOAD}export function pay() { return load("x").charged() + load("x").nobody(); }\n`,
    "src/start.ts": `${LOAD}load("x").own();\n`,
    "tests/till.test.ts": `import { charged, own, refunded, voided } from "../src/till.ts";\n${LOAD}charged();\nown();\nrefunded();\nvoided();\nload("x").voided();\n`,
    "store.py": "class Drawer:\n    def __init__(self):\n        self.n = 1\n\nclass Purse:\n    def __init__(self):\n        self.n = 1\n",
    "shop.py": "def fill(kinds):\n    return kinds.Drawer()\n",
    "tests/test_store.py": "from store import Drawer, Purse\n\ndef test_store():\n    assert Drawer() and Purse()\n",
  };
  let sameNameRepo: string;

  beforeAll(async () => {
    sameNameRepo = path.join(scratch, "same-name");
    const commit = gitRepo(sameNameRepo, SAME_NAME_FILES);
    const err: string[] = [];
    expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: sameNameRepo })).toBe(0);
    expect(err.join("\n")).toBe("");
    const db = openGraphDb(sameNameRepo);
    try {
      expect("area" in upsertArea(db, ACTOR, { name: "till", purpose: "The till.", include: ["src/till.ts"], exclude: [] }, commit)).toBe(true);
    } finally {
      db.close();
    }
  });

  function sameNameDead(options: Parameters<typeof deadCode>[2] = {}): DeadCodeAnswer {
    const db = openGraphDb(sameNameRepo);
    try {
      return deadCode(db, MAIN_LAYER, options);
    } finally {
      db.close();
    }
  }

  test("is in no list when production code makes that call, in a function or at the top of a file", () => {
    const listed = names(sameNameDead().rows);
    expect(listed).not.toContain("charged");
    expect(listed).not.toContain("own");
  });

  test("is test-only still when only tests make that call, or nothing does, and the total counts the listed rows", () => {
    const { rows, totals } = sameNameDead();
    expect(names(rows, "test-only").sort()).toEqual(["Purse", "Purse.__init__", "refunded", "voided"]);
    expect(totals["test-only"]).toBe(4);
  });

  test("takes a constructor with its class: a call by the class's name may construct it", () => {
    const listed = names(sameNameDead().rows);
    expect(listed).not.toContain("Drawer");
    expect(listed).not.toContain("Drawer.__init__");
  });

  test("is counted as left out of test-only, by the kind asked and whatever the category or the page", () => {
    // charged, own, Drawer and Drawer.__init__
    expect(sameNameDead().testOnlyLeftOut).toBe(4);
    expect(sameNameDead({ category: "unused", limit: 1 }).testOnlyLeftOut).toBe(4);
    expect(sameNameDead({ kind: "function" }).testOnlyLeftOut).toBe(2);
    expect(sameNameDead({ kind: "data_source" }).testOnlyLeftOut).toBe(0);
  });

  test("is counted by `code-graph dead` in the areas asked, in its text and its JSON", async () => {
    const run = async (...args: string[]): Promise<string> => {
      const out: string[] = [];
      expect(await runCli(["dead", ...args], { out: (t) => out.push(t), err: () => {}, cwd: sameNameRepo })).toBe(0);
      return out.join("\n");
    };
    expect(await run()).toContain("\nLeft out of test-only: 4 (an unresolved use in production code may name them or a caller of them)\n");
    expect((JSON.parse(await run("--area", "till", "--json")) as DeadCodeAnswer).testOnlyLeftOut).toBe(2);
    expect(await run("--area", "tests")).toContain("\nLeft out of test-only: 0 ");
  });

  test("leaves a function nothing calls in the unused list, with the count", () => {
    expect(sameNameDead().rows.find((row) => row.qualifiedName === "nobody")).toMatchObject({ category: "unused", unresolvedSameName: 1 });
  });
});

// What each row carries besides its list: the class of its uses, its lines and, for a table, its place.
describe("what a row carries", () => {
  const DB = "declare const db: { run(s: string): unknown; query(s: string): unknown };\n";
  const CHAIN_FILES: Record<string, string> = {
    "src/leaf.ts": "export function leaf() {\n  return 1;\n}\nexport function shared() { return 2; }\nexport function maybe() { return 3; }\n",
    "src/chain.ts": [
      'import { leaf, maybe, shared } from "./leaf.ts";',
      "export function mid(): number { return leaf(); }",
      "export function top() { return mid() + shared() + ping(1) + guarded(); }",
      "export function ping(n: number): number { return n > 0 ? pong(n - 1) : 0; }",
      "export function pong(n: number): number { return ping(n); }",
      "export function guarded() { return maybe(); }",
      // A cycle nothing outside it reaches.
      "export function tick(n: number): number { return n > 0 ? tock(n - 1) : 0; }",
      "export function tock(n: number): number { return tick(n); }",
      "",
    ].join("\n"),
    "src/run.ts": 'import { shared } from "./leaf.ts";\ndeclare function load(name: string): any;\nshared();\nload("x").guarded();\n',
    "src/up.ts": 'import { Transform } from "node:stream";\nexport class Up extends Transform { go() { return held(); } }\nexport function held() { return 4; }\n',
    "tests/chain.test.ts": 'import { top } from "../src/chain.ts";\nimport { Up } from "../src/up.ts";\ntop();\nnew Up().go();\n',
  };
  const TABLE_FILES: Record<string, string> = {
    "db/schema.sql": "CREATE TABLE stock (id INTEGER);\nCREATE TABLE orders (id INTEGER);\n",
    "src/read.ts": `${DB}db.run("CREATE TABLE logs (id INTEGER)");\nexport const read = () => [db.query("SELECT id FROM stock"), db.query("SELECT id FROM logs"), db.query("SELECT id FROM nowhere"), db.query("SELECT id FROM kit")];\nread();\n`,
    "tests/read.test.ts": `${DB}db.run("CREATE TABLE kit (id INTEGER)");\ndeclare const t: string;\ndb.run(\`INSERT INTO \${t} VALUES (1)\`);\n`,
  };
  const UNNAMED_WRITE = { "src/write.ts": `${DB}export const add = (t: string) => db.run(\`INSERT INTO \${t} VALUES (1)\`);\nadd("stock");\n` };

  async function listing(name: string, files: Record<string, string>): Promise<{ dir: string; list: (options?: Parameters<typeof deadCode>[2]) => DeadCodeAnswer }> {
    const dir = path.join(scratch, name);
    gitRepo(dir, files);
    expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: () => {}, cwd: dir })).toBe(0);
    return {
      dir,
      list: (options = {}) => {
        const db = openGraphDb(dir);
        try {
          return deadCode(db, MAIN_LAYER, options);
        } finally {
          db.close();
        }
      },
    };
  }

  test("a symbol that only a chain from a test reaches is a test-only chain, across files and through a cycle", async () => {
    const { dir, list } = await listing("chain", CHAIN_FILES);
    const of = Object.fromEntries(list().rows.map((row) => [row.qualifiedName, [row.category, row.reachability]]));
    expect(of).toEqual({
      top: ["test-only", "test-only"],
      mid: ["test-only", "test-only-chain"],
      leaf: ["test-only", "test-only-chain"],
      ping: ["test-only", "test-only-chain"],
      pong: ["test-only", "test-only-chain"],
      // An unresolved call in production code may reach guarded, so neither it nor what it calls is such a chain.
      guarded: ["file-local", "production"],
      // A base class outside the repo may call Up.go, so what it calls is no such chain.
      Up: ["test-only", "test-only"],
      held: ["file-local", "production"],
      tick: ["file-local", "production"],
      tock: ["file-local", "production"],
    });
    // The users of other kinds are read whatever the kind asked.
    expect(list({ kind: "function" }).rows).toEqual(list().rows.filter((row) => row.kind === "function"));
    expect(list({ kind: "method" }).rows).toEqual([]);
    const out: string[] = [];
    expect(await runCli(["dead"], { out: (t) => out.push(t), err: () => {}, cwd: dir })).toBe(0);
    expect(out.join("\n")).toContain("leaf  src/leaf.ts:1  3 lines  test-only chain");
  });

  test("the lines are the declaration's, and the total is over every matching row, not the page", async () => {
    const { list } = await listing("lines", CHAIN_FILES);
    expect(list().rows.find((row) => row.qualifiedName === "leaf")!.lineCount).toBe(3);
    expect(list({ category: "test-only", limit: 1 }).totalLineCount).toBe(8);
    expect(list({ limit: 1, offset: 5 }).totalLineCount).toBe(12);
    expect(list({ kind: "method" }).totalLineCount).toBe(0);
  });

  test("a line of a listed function nested in another, or of a method listed with its class, is counted once in the total", async () => {
    const { list } = await listing("nested-lines", {
      "src/a.ts": "export function outer() {\n  function inner() {\n    return 1;\n  }\n  return 2;\n}\nexport class Box {\n  open() {\n    return 1;\n  }\n}\n",
    });
    const { rows, totalLineCount } = list();
    expect(rows.map((row) => [row.qualifiedName, row.lineCount])).toEqual([["outer", 6], ["inner", 3], ["Box", 5], ["Box.open", 3]]);
    expect(totalLineCount).toBe(11);
    expect(list({ kind: "method" }).totalLineCount).toBe(3);
  });

  test("a table is listed where the repo creates it, else where production code reads it, and one nothing creates is left out", async () => {
    const { list } = await listing("tables", TABLE_FILES);
    const answer = list({ category: "unwritten-table" });
    expect(answer.rows.map((row) => [row.qualifiedName, `${row.path}:${row.line}`])).toEqual([
      ["stock", "db/schema.sql:1"],
      ["logs", "src/read.ts:2"],
      ["kit", "src/read.ts:3"],
    ]);
    expect(answer.unwrittenTablesHeldBack).toBe(0);
  });

  test("a production write to a table named at run time holds the tables back, with their count", async () => {
    const { dir, list } = await listing("held-back", { ...TABLE_FILES, ...UNNAMED_WRITE });
    const answer = list();
    expect(names(answer.rows, "unwritten-table")).toEqual([]);
    expect(answer.totals["unwritten-table"]).toBe(0);
    expect(answer.unwrittenTablesHeldBack).toBe(3);
    expect(list({ kind: "function" }).unwrittenTablesHeldBack).toBe(0);
    const out: string[] = [];
    expect(await runCli(["dead"], { out: (t) => out.push(t), err: () => {}, cwd: dir })).toBe(0);
    expect(out.join("\n")).toContain("\nHeld back from unwritten-table: 3 ");
  });
});
