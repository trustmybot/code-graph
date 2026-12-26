// `impact` with `unreachable` (CODE_GRAPH.md, "Answers and the Code page"): what nothing in production
// code uses once a symbol is removed, followed to the end and through cycles, and the tests that reach
// nothing else, judged by the uses the dead-code listing reads.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "./rust-cli.ts";
import { deadCode, impact, type ImpactAnswer, openGraphDb } from "../../src/index.ts";
import { createServer } from "../../src/mcp/index.ts";
import { gitRepo } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";

setDefaultTimeout(30_000);

const FILES: Record<string, string> = {
  // report -> format -> pad, format -> shared; keep -> shared.
  "src/report.ts": [
    'import { format } from "./format.ts";',
    "export function report() { return format(1); }",
    "export function keep() { return 1; }",
    "keep();",
    "",
  ].join("\n"),
  "src/format.ts": [
    'import { pad, shared } from "./text.ts";',
    "export function format(n: number) {",
    "  return pad(shared(String(n)));",
    "}",
    "",
  ].join("\n"),
  "src/text.ts": ["export function pad(s: string) { return s; }", "export function shared(s: string) { return s; }", "export function never() { return 0; }", ""].join("\n"),
  "src/other.ts": ['import { shared } from "./text.ts";', 'shared("x");', ""].join("\n"),
  // even and odd use each other; begin alone reaches them. ping and pong are used by each other alone.
  "src/cycle.ts": [
    "export function begin() { return even(4); }",
    "function even(n: number): boolean { return n === 0 || odd(n - 1); }",
    "function odd(n: number): boolean { return n !== 0 && even(n - 1); }",
    "export function ping(): number { return pong(); }",
    "function pong(): number { return ping(); }",
    "",
  ].join("\n"),
  // shop makes a Cart, which goes with its methods; Cart.total uses sum. Till is used by a static call.
  "src/shop.ts": [
    'import { sum } from "./sum.ts";',
    "class Cart {",
    "  items: number[] = [];",
    "  constructor() { fill(); }",
    "  total() { return sum(this.items); }",
    "  again(): Cart { return new Cart(); }",
    "}",
    "function fill() { return 0; }",
    "export function shop() { return new Cart().total(); }",
    "",
  ].join("\n"),
  "src/sum.ts": "export function sum(ns: number[]) { return ns.length; }\n",
  // Only a possible use keeps these.
  "src/maybe.ts": [
    'import { api } from "./api.ts";',
    'import { named } from "./named.ts";',
    "export function maybe() { return api() + named() + mayUsed() + sure(); }",
    "export function mayUsed() { return below(); }",
    "function below() { return 1; }",
    "function sure() { return 1; }",
    "export function caller() { return 0; }",
    "",
  ].join("\n"),
  "src/api.ts": "export function api() { return 1; }\n",
  "src/named.ts": "export function named() { return 1; }\n",
  "src/index.ts": 'export { api } from "./api.ts";\n',
  "src/loose.ts": 'declare function load(name: string): any;\nload("x").named();\n',
  // A constant, a function it holds and what that uses.
  "src/table.ts": ["const TABLE = { first() { return inner(); } };", "function inner() { return 1; }", "export function readTable() { return TABLE; }", ""].join("\n"),
  // A symbol test code uses too, and a chain below it.
  "src/tested.ts": ["export function outer() { return helper(); }", "export function helper() { return leaf(); }", "function leaf() { return 1; }", ""].join("\n"),
  "tests/report.test.ts": ['import { report } from "../src/report.ts";', "report();", ""].join("\n"),
  "tests/format.test.ts": ['import { format } from "../src/format.ts";', "format(2);", ""].join("\n"),
  "tests/both.test.ts": ['import { format } from "../src/format.ts";', 'import { shared } from "../src/text.ts";', 'format(2); shared("y");', ""].join("\n"),
  "tests/through.test.ts": ['import { format } from "../src/format.ts";', 'import { help } from "./help.ts";', "format(2); help();", ""].join("\n"),
  "tests/help.ts": ['import { shared } from "../src/text.ts";', 'export function help() { return shared("z"); }', ""].join("\n"),
  "tests/loose.test.ts": ['import { format } from "../src/format.ts";', "declare const thing: any;", "format(2); thing.keep();", ""].join("\n"),
  "tests/helper.test.ts": ['import { helper } from "../src/tested.ts";', "helper();", ""].join("\n"),
};

let scratch: string;
let repo: string;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-unreachable-")));
  repo = path.join(scratch, "shop");
  gitRepo(repo, FILES);
  const err: string[] = [];
  expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: repo })).toBe(0);
  expect(err.join("\n")).toBe("");
  // A may edge, as a language's tool makes for a call it cannot pin to one target: caller may call mayUsed.
  withDb((db) => {
    const id = (name: string) => (db.query("SELECT id FROM symbols WHERE layer = ? AND qualified_name = ?").get(MAIN_LAYER, name) as { id: number }).id;
    db.query("INSERT INTO may_edges (layer, src_id, dst_id, kind, line, pos, candidates, rule) VALUES (?, ?, ?, 'calls', 7, 0, 2, 'override')").run(MAIN_LAYER, id("caller"), id("mayUsed"));
  });
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function withDb<T>(read: (db: ReturnType<typeof openGraphDb>) => T): T {
  const db = openGraphDb(repo);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

type Found = Extract<ImpactAnswer, { symbol: object }>;
const removed = (name: string, options: Parameters<typeof impact>[3] = {}): Found => {
  const answer = withDb((db) => impact(db, MAIN_LAYER, name, { unreachable: true, ...options }));
  if (answer.symbol === null) throw new Error(`no symbol ${name}`);
  return answer;
};
const names = (answer: Found) => answer.unreachable!.map((row) => row.qualifiedName);
const lastUsers = (answer: Found) => Object.fromEntries(answer.unreachable!.map((row) => [row.qualifiedName, row.lastUser.qualifiedName]));

describe("what a removal leaves without a use", () => {
  test("is followed to the end, each row with its place, its lines and its last user, and leaves out what something else uses", () => {
    const answer = removed("report");
    expect(answer.unreachable).toEqual([
      { qualifiedName: "format", kind: "function", path: "src/format.ts", line: 2, lineCount: 3, reachability: "test-only", lastUser: { qualifiedName: "report", path: "src/report.ts" } },
      { qualifiedName: "pad", kind: "function", path: "src/text.ts", line: 1, lineCount: 1, reachability: "unused", lastUser: { qualifiedName: "format", path: "src/format.ts" } },
    ]);
    expect([answer.unreachableTotal, answer.unreachableMore, answer.unreachableLineCount, answer.unreachableLeftOut]).toEqual([2, 0, 4, 0]);
  });

  test("holds a cycle whose last outside user goes, and never one that had none", () => {
    expect(lastUsers(removed("begin"))).toEqual({ even: "begin", odd: "even" });
    expect(names(removed("keep"))).toEqual([]);
    expect(lastUsers(removed("ping"))).toEqual({ pong: "ping" });
  });

  test("lists a class and not its members, with what they use, though the class uses itself", () => {
    const answer = removed("shop");
    expect(lastUsers(answer)).toEqual({ Cart: "shop", fill: "Cart.constructor", sum: "Cart.total" });
    expect(answer.unreachable!.find((row) => row.qualifiedName === "Cart")).toMatchObject({ kind: "type", lineCount: 6 });
    // From the class asked about, its members are what goes, and no row.
    expect(names(removed("Cart"))).toEqual(["fill", "sum"]);
  });

  test("starts from a constant or a whole file too", () => {
    expect(names(removed("TABLE"))).toEqual(["inner"]);
    expect(names(removed("src/report.ts"))).toEqual(["format", "pad"]);
    expect(names(removed("src/format.ts"))).toEqual(["pad"]);
  });

  test("counts what only a possible use, an unresolved call of its name or a re-export keeps, with what it uses", () => {
    const answer = removed("maybe");
    expect(names(answer)).toEqual(["sure"]);
    // api is re-exported, named has the name of an unresolved call, mayUsed a may edge, and mayUsed alone uses below.
    expect(answer.unreachableLeftOut).toBe(4);
  });

  test("agrees with the dead-code listing: it had no row as unused, and never lists what that listing had", () => {
    const before = withDb((db) => deadCode(db, MAIN_LAYER, { limit: 200 })).rows.filter((row) => row.category === "unused");
    const had = new Set(before.map((row) => row.qualifiedName));
    for (const name of ["report", "begin", "shop", "maybe", "outer", "TABLE"]) {
      expect(names(removed(name)).filter((row) => had.has(row))).toEqual([]);
    }
  });

  test("the page cuts the rows and the tests, and counts what follows; a depth does not cut the chain", () => {
    const first = removed("report", { limit: 1, maxDepth: 1 });
    expect([names(first), first.unreachableTotal, first.unreachableMore, first.unreachableLineCount]).toEqual([["format"], 2, 1, 4]);
    expect([first.unreachableTests!.length, first.unreachableTestTotal, first.unreachableTestMore]).toEqual([1, 2, 1]);
    expect(names(removed("report", { limit: 1, offset: 1 }))).toEqual(["pad"]);
  });

  test("without the option no field is added", () => {
    for (const options of [{}, { unreachable: false }, { includePossible: true }]) {
      const answer = withDb((db) => impact(db, MAIN_LAYER, "report", options));
      expect(Object.keys(answer).filter((key) => key.startsWith("unreachable"))).toEqual([]);
    }
  });
});

describe("the tests that reach nothing else", () => {
  test("are those whose every production use goes, helpers they call included; a possible use is counted", () => {
    const answer = removed("report");
    expect(answer.unreachableTests).toEqual([
      { test: "tests/format.test.ts", reaches: { qualifiedName: "format", path: "src/format.ts" } },
      { test: "tests/report.test.ts", reaches: { qualifiedName: "report", path: "src/report.ts" } },
    ]);
    expect(answer.unreachableTestsLeftOut).toBe(1);
  });

  test("a use by test code alone keeps no symbol, unless a test is what goes", () => {
    const answer = removed("outer");
    expect(answer.unreachable!.map((row) => [row.qualifiedName, row.reachability])).toEqual([["helper", "test-only"], ["leaf", "unused"]]);
    expect(answer.unreachableTests!.map((row) => row.test)).toEqual(["tests/helper.test.ts"]);
    // format has other tests.
    expect(names(removed("tests/report.test.ts"))).toEqual(["report"]);
  });
});

describe("the command and the tool", () => {
  test("`code-graph impact --unreachable` prints both lists and what is left out", async () => {
    const run = async (...args: string[]) => {
      const out: string[] = [];
      expect(await runCli(["impact", ...args], { out: (t) => out.push(t), err: () => {}, cwd: repo })).toBe(0);
      return out.join("\n");
    };
    const text = await run("report", "--unreachable");
    expect(text).toContain("Without a use once it is removed (2, 4 lines):\n  format  src/format.ts:2  3 lines, last used by report  src/report.ts, tests still use it\n  pad  src/text.ts:1  1 lines, last used by format  src/format.ts\n");
    expect(text).toContain("Tests that reach nothing else (2):\n  tests/format.test.ts  reaches format  src/format.ts\n  tests/report.test.ts  reaches report  src/report.ts\n  Left out, since only a possible use keeps them: 1 tests.");
    expect(await run("maybe", "--unreachable")).toContain("  Left out, since only a possible use keeps them: 4 symbols.");
    expect(await run("report", "--unreachable", "--limit", "1")).toMatch(/last used by report.*\n {2}…and 1 more; pass --offset 1\./);
    expect(await run("report")).not.toContain("Without a use");
    expect(JSON.parse(await run("report", "--unreachable", "--json"))).toMatchObject(removed("report"));
  });

  test("code_graph_impact takes unreachable, and refuses one that is no boolean", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(repo).connect(serverSide);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientSide);
    try {
      const call = async (unreachable: unknown) => (await client.callTool({ name: "code_graph_impact", arguments: { name: "report", unreachable } })) as CallToolResult;
      const text = (result: CallToolResult) => (result.content[0]?.type === "text" ? result.content[0].text : "");
      expect(JSON.parse(text(await call(true)))).toMatchObject(removed("report"));
      const refused = await call("yes");
      expect(refused.isError).toBe(true);
      expect(text(refused)).toBe('unreachable must be true or false, got "yes"');
    } finally {
      await client.close();
    }
  });
});
