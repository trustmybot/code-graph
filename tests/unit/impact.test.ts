// The change-sizing reads (trustmybot/code-graph#25): impact lists a symbol's callers at every depth
// over must edges, a cycle walked once, may-edge callers apart only when asked, and the covering
// tests; tests-for gives the deduplicated tests for several symbols; path gives the call paths
// shortest first within a cap. Each is a CLI command and an MCP tool, and none builds the graph.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "./rust-cli.ts";
import { callPaths, impact, type ImpactAnswer, openGraphDb, type PathAnswer, testsFor, type TestsForAnswer } from "../../src/index.ts";
import { createServer } from "../../src/mcp/index.ts";
import { gitRepo } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";

setDefaultTimeout(30_000);

const FILES: Record<string, string> = {
  "src/core.ts": [
    "export function leaf() { return 1; }",
    "export function mid() { return leaf(); }",
    "export function top() { return mid(); }",
    "export function ping(n: number): number { return n > 0 ? pong(n - 1) : leaf(); }",
    "export function pong(n: number): number { return ping(n); }",
    "export function lonely() { return 0; }",
    "export function viaMay() { return 3; }",
    "export function callsViaMay() { return viaMay(); }",
    "export function twin() { return 4; }",
    "",
  ].join("\n"),
  "src/dup.ts": "export function twin() { return 5; }\n",
  "tests/core.test.ts": ['import { top, ping } from "../src/core.ts";', "top();", "ping(1);", ""].join("\n"),
  "tests/mid.test.ts": ['import { mid } from "../src/core.ts";', "export function checkMid() { return mid(); }", ""].join("\n"),
};

let scratch: string;
let repo: string;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-impact-")));
  repo = path.join(scratch, "shop");
  gitRepo(repo, FILES);
  const err: string[] = [];
  expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: repo })).toBe(0);
  expect(err.join("\n")).toBe("");
  // A may edge, as a type-based tool would make for a call it cannot pin to one target: viaMay may call leaf.
  const db = openGraphDb(repo);
  try {
    const id = (name: string) => (db.query("SELECT id FROM symbols WHERE layer = ? AND qualified_name = ? AND path = 'src/core.ts'").get(MAIN_LAYER, name) as { id: number }).id;
    db.query("INSERT INTO may_edges (layer, src_id, dst_id, kind, line, pos, candidates, rule) VALUES (?, ?, ?, 'calls', 7, 0, 2, 'override')").run(MAIN_LAYER, id("viaMay"), id("leaf"));
  } finally {
    db.close();
  }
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
const found = (answer: ImpactAnswer): Found => {
  if (answer.symbol === null) throw new Error(`expected a symbol, got ${JSON.stringify(answer)}`);
  return answer as Found;
};
const depths = (answer: Found) => Object.fromEntries(answer.callers.map((c) => [c.qualifiedName, c.depth]));

describe("impact", () => {
  test("lists the callers at every depth over must edges, each with its depth, a cycle walked once", () => {
    const answer = found(withDb((db) => impact(db, MAIN_LAYER, "leaf")));
    expect(answer.symbol).toEqual({ qualifiedName: "leaf", kind: "function", path: "src/core.ts", line: 1 });
    expect(depths(answer)).toEqual({ mid: 1, ping: 1, pong: 2, top: 2 });
    expect(answer.total).toBe(4);
    expect(answer.callers.map((c) => c.qualifiedName)).toEqual(["mid", "ping", "pong", "top"]);
    expect(answer.callers.find((c) => c.qualifiedName === "top")).toMatchObject({ calls: "mid", callLine: 3, path: "src/core.ts" });
    // The may edge from viaMay is neither listed nor counted without may.
    expect(answer.mayCallers).toBeUndefined();
    expect(answer.callers.some((c) => c.qualifiedName === "viaMay" || c.qualifiedName === "callsViaMay")).toBe(false);
  });

  test("ends with the tests covering the symbol or any caller, test code never listed as a caller", () => {
    const answer = found(withDb((db) => impact(db, MAIN_LAYER, "leaf")));
    expect(answer.callers.some((c) => c.path.startsWith("tests/"))).toBe(false);
    expect(answer.tests.map((t) => t.test)).toEqual(["tests/core.test.ts", "tests/mid.test.ts"]);
    expect(answer.tests.find((t) => t.test === "tests/core.test.ts")).toEqual({ test: "tests/core.test.ts", reaches: { qualifiedName: "ping", path: "src/core.ts" }, depth: 2 });
    expect(answer.tests.find((t) => t.test === "tests/mid.test.ts")?.depth).toBe(2);
  });

  test("caps the walk at depth and pages the callers", () => {
    const shallow = found(withDb((db) => impact(db, MAIN_LAYER, "leaf", { maxDepth: 1 })));
    expect(depths(shallow)).toEqual({ mid: 1, ping: 1 });
    expect(shallow.depth).toBe(1);
    const page = found(withDb((db) => impact(db, MAIN_LAYER, "leaf", { limit: 2, offset: 1 })));
    expect(page.callers.map((c) => c.qualifiedName)).toEqual(["ping", "pong"]);
    expect(page).toMatchObject({ total: 4, offset: 1, limit: 2, more: 1 });
  });

  test("with may, lists the callers reached only through may edges apart, labelled, and leaves the must list and counts as they are", () => {
    const plain = found(withDb((db) => impact(db, MAIN_LAYER, "leaf")));
    const answer = found(withDb((db) => impact(db, MAIN_LAYER, "leaf", { may: true })));
    expect(answer.callers).toEqual(plain.callers);
    expect(answer.total).toBe(plain.total);
    expect(answer.tests).toEqual(plain.tests);
    expect(answer.mayCallers?.map((c) => [c.qualifiedName, c.depth, c.label])).toEqual([
      ["viaMay", 1, "may, 1 of 2"],
      ["callsViaMay", 2, "may"],
    ]);
    expect(answer.mayTotal).toBe(2);
    expect(answer.mayTests).toEqual([]);
  });

  test("a file's impact is the callers of each of its symbols, from outside it", () => {
    const answer = found(withDb((db) => impact(db, MAIN_LAYER, "src/dup.ts")));
    expect(answer.symbol.kind).toBe("file");
    expect(answer.callers).toEqual([]);
    const core = found(withDb((db) => impact(db, MAIN_LAYER, "src/core.ts")));
    expect(core.callers).toEqual([]);
    expect(core.tests.map((t) => t.test)).toEqual(["tests/core.test.ts", "tests/mid.test.ts"]);
  });

  test("an ambiguous name answers with the candidates, and --path or path#name picks one; a missing name gives the nearest", () => {
    const ambiguous = withDb((db) => impact(db, MAIN_LAYER, "twin"));
    expect(ambiguous.symbol).toBeNull();
    if (ambiguous.symbol !== null) return;
    expect(ambiguous.miss.candidates?.map((c) => c.path).sort()).toEqual(["src/core.ts", "src/dup.ts"]);
    expect(found(withDb((db) => impact(db, MAIN_LAYER, "twin", { path: "src/dup.ts" }))).symbol.path).toBe("src/dup.ts");
    expect(found(withDb((db) => impact(db, MAIN_LAYER, "src/dup.ts#twin"))).symbol.path).toBe("src/dup.ts");
    const missing = withDb((db) => impact(db, MAIN_LAYER, "leafs"));
    expect(missing.symbol === null && missing.miss.nearest?.map((n) => n.qualifiedName)).toContain("leaf");
  });
});

describe("tests-for", () => {
  test("returns the deduplicated tests covering the symbols directly or through their callers", () => {
    const answer = withDb((db) => testsFor(db, MAIN_LAYER, ["mid", "leaf", "pong"]));
    expect(answer.symbols.map((s) => s.qualifiedName)).toEqual(["mid", "leaf", "pong"]);
    // Nearest first: mid.test.ts calls mid; core.test.ts calls top, which calls mid, so it is two calls away.
    expect(answer.tests.map((t) => [t.test, t.depth])).toEqual([
      ["tests/mid.test.ts", 1],
      ["tests/core.test.ts", 2],
    ]);
    expect(answer.tests.find((t) => t.test === "tests/mid.test.ts")).toEqual({ test: "tests/mid.test.ts", reaches: { qualifiedName: "mid", path: "src/core.ts" }, depth: 1, symbol: "mid" });
    expect(answer.misses).toEqual([]);
  });

  test("names a symbol with no test as covered by none, and an unknown name as a miss", () => {
    const answer = withDb((db) => testsFor(db, MAIN_LAYER, ["lonely", "nothingLikeThis"]));
    expect(answer.tests).toEqual([]);
    expect(answer.misses.map((m) => m.name)).toEqual(["nothingLikeThis"]);
  });
});

describe("path", () => {
  test("returns the call paths shortest first, with the line of each call", () => {
    const answer = withDb((db) => callPaths(db, MAIN_LAYER, "top", "leaf"));
    if ("misses" in answer) throw new Error("expected paths");
    expect(answer.paths).toEqual([
      {
        length: 2,
        steps: [
          { qualifiedName: "top", kind: "function", path: "src/core.ts", line: 3 },
          { qualifiedName: "mid", kind: "function", path: "src/core.ts", line: 2, callLine: 3 },
          { qualifiedName: "leaf", kind: "function", path: "src/core.ts", line: 1, callLine: 2 },
        ],
      },
    ]);
    expect(answer.cut).toBe(false);
  });

  test("orders several paths by length, a cycle never repeated in one", () => {
    const answer = withDb((db) => callPaths(db, MAIN_LAYER, "pong", "leaf"));
    if ("misses" in answer) throw new Error("expected paths");
    expect(answer.paths.map((p) => p.steps.map((s) => s.qualifiedName))).toEqual([["pong", "ping", "leaf"]]);
  });

  test("says so, with the cap, when no path is within it", () => {
    const none = withDb((db) => callPaths(db, MAIN_LAYER, "leaf", "top")) as Extract<PathAnswer, { paths: unknown }>;
    expect(none.paths).toEqual([]);
    expect(none.note).toBe("No call path from leaf to top within 8 calls; pass a larger max depth to look further.");
    const capped = withDb((db) => callPaths(db, MAIN_LAYER, "top", "leaf", 1)) as Extract<PathAnswer, { paths: unknown }>;
    expect(capped.paths).toEqual([]);
    expect(capped.note).toContain("within 1 calls");
  });

  test("an ambiguous end answers with its candidates", () => {
    const answer = withDb((db) => callPaths(db, MAIN_LAYER, "top", "twin"));
    expect("misses" in answer && answer.misses[0]?.candidates?.length).toBe(2);
  });
});

describe("the command line and the MCP tools", () => {
  async function cg(args: string[], cwd = repo): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  async function connect(): Promise<Client> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(repo).connect(serverSide);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientSide);
    return client;
  }

  const text = (result: CallToolResult): string => (result.content[0]?.type === "text" ? result.content[0].text : "");

  test("`code-graph impact` prints the callers by depth and the tests, may callers only with --may", async () => {
    const run = await cg(["impact", "leaf"]);
    expect(run.code).toBe(0);
    expect(run.out).toContain("Callers (4):");
    expect(run.out).toContain("   2  top  src/core.ts:3  calls mid");
    expect(run.out).toContain("Tests (2):");
    expect(run.out).not.toContain("viaMay");
    const may = await cg(["impact", "leaf", "--may"]);
    expect(may.out).toContain("May callers, reached only through a may edge (2):");
    expect(may.out).toContain("viaMay  src/core.ts:7  calls leaf  [may, 1 of 2]");
    const json = JSON.parse((await cg(["impact", "leaf", "--depth", "1", "--json"])).out) as Found;
    expect(json.callers.map((c) => c.qualifiedName)).toEqual(["mid", "ping"]);
    const ambiguous = await cg(["impact", "twin"]);
    expect(ambiguous.out).toContain("twin names 2 symbols; pick one with --path <file> or path#name:");
    const usage = await cg(["impact"]);
    expect(usage.code).toBe(2);
    expect((await cg(["impact", "leaf", "--depth", "0"])).err).toContain("--depth must be a whole number from 1, got 0");
  });

  test("`code-graph tests-for` and `code-graph path` print their answers", async () => {
    const tests = await cg(["tests-for", "mid", "leaf"]);
    expect(tests.code).toBe(0);
    expect(tests.out).toContain("Tests for mid, leaf (2):");
    expect(tests.out).toContain("tests/mid.test.ts  depth 1, reaches mid  src/core.ts, for mid");
    const json = JSON.parse((await cg(["tests-for", "leaf", "--json"])).out) as TestsForAnswer;
    expect(json.tests.map((t) => t.test)).toEqual(["tests/core.test.ts", "tests/mid.test.ts"]);
    expect((await cg(["tests-for"])).code).toBe(2);
    const paths = await cg(["path", "top", "leaf"]);
    expect(paths.code).toBe(0);
    expect(paths.out).toContain("Path 1 (2 calls):\n  top  src/core.ts:3\n  → mid  src/core.ts:2  (called at line 3)\n  → leaf  src/core.ts:1  (called at line 2)");
    expect((await cg(["path", "leaf", "top", "--max-depth", "3"])).out).toContain("No call path from leaf to top within 3 calls");
    expect((await cg(["path", "top"])).code).toBe(2);
    expect((await cg(["path", "top", "leaf", "--max-depth", "21"])).code).toBe(2);
  });

  test("the commands never build: with no graph they say to index, and make none", async () => {
    const bare = path.join(scratch, "bare");
    gitRepo(bare, { "a.ts": "export function a() { return 1; }\n" });
    for (const args of [["impact", "a"], ["tests-for", "a"], ["path", "a", "a"]]) {
      const run = await cg(args, bare);
      expect(run.code).toBe(1);
      expect(run.err).toContain("code-graph index");
    }
    expect(existsSync(path.join(bare, ".code-graph"))).toBe(false);
  });

  test("code_graph_impact, code_graph_tests_for and code_graph_path are listed read-only and answer as the queries do", async () => {
    const client = await connect();
    try {
      const tools = (await client.listTools()).tools;
      for (const name of ["code_graph_impact", "code_graph_tests_for", "code_graph_path"]) {
        const tool = tools.find((t) => t.name === name);
        expect(tool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
        expect(tool?.inputSchema.additionalProperties).toBe(false);
      }
      expect(Object.keys(tools.find((t) => t.name === "code_graph_impact")?.inputSchema.properties ?? {})).toEqual(["name", "path", "depth", "may", "limit", "offset"]);
      const impactAnswer = JSON.parse(text((await client.callTool({ name: "code_graph_impact", arguments: { name: "leaf", may: true } })) as CallToolResult)) as Found;
      expect(impactAnswer.callers).toEqual(withDb((db) => found(impact(db, MAIN_LAYER, "leaf"))).callers);
      expect(impactAnswer.mayCallers?.map((c) => c.label)).toEqual(["may, 1 of 2", "may"]);
      const testsAnswer = JSON.parse(text((await client.callTool({ name: "code_graph_tests_for", arguments: { names: ["mid", "leaf"] } })) as CallToolResult)) as TestsForAnswer;
      expect(testsAnswer.tests).toEqual(withDb((db) => testsFor(db, MAIN_LAYER, ["mid", "leaf"])).tests);
      const pathAnswer = JSON.parse(text((await client.callTool({ name: "code_graph_path", arguments: { from: "top", to: "leaf", max_depth: 2 } })) as CallToolResult)) as PathAnswer;
      expect("paths" in pathAnswer && pathAnswer.paths.length).toBe(1);
      const badMay = (await client.callTool({ name: "code_graph_impact", arguments: { name: "leaf", may: "yes" } })) as CallToolResult;
      expect(badMay.isError).toBe(true);
      expect(text(badMay)).toBe('may must be true or false, got "yes"');
      const noNames = (await client.callTool({ name: "code_graph_tests_for", arguments: { names: [] } })) as CallToolResult;
      expect(noNames.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});
