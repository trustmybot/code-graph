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
import type { Actor } from "../../src/actor.ts";
import { runCli } from "../../src/cli/run.ts";
import { BASE_LAYER, deadCode, type DeadCodeAnswer, type DeadCodeRow, lookupSymbol, openGraphDb, upsertArea } from "../../src/index.ts";
import { createServer } from "../../src/mcp/index.ts";
import { gitRepo } from "../lib/project.ts";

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
    return deadCode(db, BASE_LAYER, options);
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
    expect(rows.find((row) => row.qualifiedName === "unused")).toEqual({ category: "unused", kind: "function", qualifiedName: "unused", path: "src/a.ts", line: 1, unresolvedSameName: 0 });
  });

  test("a call of a function from itself is no use of it", () => {
    expect(names(dead().rows, "unused")).toContain("recurse");
  });

  test("the listing agrees with the card: a test-only function's card lists only the test file as caller", () => {
    const db = openGraphDb(repo);
    try {
      const [card] = lookupSymbol(db, BASE_LAYER, "onlyTest").cards;
      expect(card!.callers.map((c) => c.path)).toEqual(["tests/a.test.ts"]);
      expect(card!.tests).toEqual(["tests/a.test.ts"]);
    } finally {
      db.close();
    }
  });

  test("a table product code reads and only a test writes is an unwritten table; one product code writes is not, and a CREATE is no write", () => {
    const { rows } = dead();
    expect(rows.filter((row) => row.category === "unwritten-table")).toEqual([{ category: "unwritten-table", kind: "data_source", qualifiedName: "outcomes", path: "", line: null, unresolvedSameName: 0 }]);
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
    expect(run.out).toContain("Box.open  src/a.ts:8  (1 unresolved call shares its name)");
    expect(run.out).toContain("unwritten-table:\n  data_source outcomes");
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
