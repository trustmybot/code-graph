// The standalone code-graph binary's MCP server (docs/RUST_MIGRATION.md, "Step 1: the read side"):
// started over stdio beside `bun src/cli/main.ts mcp` on the same graph, it answers `initialize`,
// `tools/list` and a `tools/call` of every tool, each refusal and each listing rule with exactly the
// TypeScript server's JSON text. Each case also asserts that the TypeScript answer shows what the case
// names, so no parity passes on a branch the fixture never reaches.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Subprocess } from "bun";
import { readFileSync } from "node:fs";
import path from "node:path";
import { TOOLS, toolDescription } from "../../../src/mcp/tools.ts";
import type { ToolName } from "../../../src/mcp/tools.ts";
import { ensureCliBinary, makeRepos, TS_MAIN } from "./cli-binary.ts";
import type { Repos } from "./cli-binary.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const TOOLS_JSON = path.resolve(import.meta.dir, "..", "..", "..", "rust", "cli", "src", "tools.json");

type RepoName = keyof Omit<Repos, "remove">;

/** One MCP server over stdio, read a line at a time. */
class Server {
  private buffer = "";
  private readonly reader: { read(): Promise<{ value?: Uint8Array; done: boolean }> };
  private readonly decoder = new TextDecoder();
  private nextId = 1;

  constructor(private readonly process: Subprocess<"pipe", "pipe", "pipe">) {
    this.reader = process.stdout.getReader();
  }

  static start(command: string[], cwd: string): Server {
    return new Server(Bun.spawn(command, { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
  }

  /** Writes one line as it is. */
  send(line: string): void {
    this.process.stdin.write(`${line}\n`);
    this.process.stdin.flush();
  }

  /** Sends a request and returns the line of its response. */
  async request(method: string, params?: unknown): Promise<string> {
    const id = this.nextId++;
    this.send(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }));
    return this.line();
  }

  private async line(): Promise<string> {
    for (;;) {
      const end = this.buffer.indexOf("\n");
      if (end >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        return line;
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error(`the server closed stdout; stderr: ${await new Response(this.process.stderr).text()}`);
      this.buffer += this.decoder.decode(value, { stream: true });
    }
  }

  async stop(): Promise<number> {
    this.process.stdin.end();
    return this.process.exited;
  }
}

/** The TypeScript server and the binary's, both serving one repo. */
type Pair = { ts: Server; rust: Server };

let binary: string;
let repos: Repos;
const pairs = new Map<RepoName, Pair>();

beforeAll(async () => {
  binary = ensureCliBinary();
  repos = await makeRepos();
  for (const name of ["shop", "plain", "bare", "behind"] as const) {
    const cwd = repos[name];
    const pair = { ts: Server.start(["bun", TS_MAIN, "mcp"], cwd), rust: Server.start([binary, "mcp"], cwd) };
    pairs.set(name, pair);
    for (const server of [pair.ts, pair.rust]) await server.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "parity", version: "0.0.0" } });
  }
}, 600_000);

afterAll(async () => {
  for (const pair of pairs.values()) await Promise.all([pair.ts.stop(), pair.rust.stop()]);
  repos?.remove();
});

/** Sends the request to both servers of the repo, asserts the two answers are the same text, and returns it. */
async function same(repo: RepoName, method: string, params?: unknown): Promise<string> {
  const pair = pairs.get(repo)!;
  const [expected, actual] = await Promise.all([pair.ts.request(method, params), pair.rust.request(method, params)]);
  expect(actual).toBe(expected);
  return expected;
}

describe("the binary's MCP server answers the protocol as the TypeScript server", () => {
  test("initialize, for a version both speak and for one neither does", async () => {
    expect(await same("bare", "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "c", version: "1" } })).toContain('"protocolVersion":"2025-03-26"');
    expect(await same("bare", "initialize", { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "c", version: "1" } })).toContain('"serverInfo":{"name":"code-graph","version":"0.1.0"}');
  });

  test("ping, an unknown method, and a line that is no request", async () => {
    expect(await same("bare", "ping")).toContain('"result":{}');
    expect(await same("bare", "resources/list")).toContain("Method not found");
    const pair = pairs.get("bare")!;
    for (const server of [pair.ts, pair.rust]) {
      server.send("this is not json");
      server.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    }
    // Neither answers the two lines: the next answer is the ping's.
    expect(await same("bare", "ping")).toContain('"result":{}');
  });

  test("tools/call with params the SDK refuses", async () => {
    expect(await same("shop", "tools/call", { arguments: {} })).toContain('\\"name\\"');
    expect(await same("shop", "tools/call", { name: "code_graph_map", arguments: 3 })).toContain("record");
    expect(await same("shop", "tools/call", { name: 3 })).toContain("expected string, received number");
  });
});

describe("the binary lists the tools as the TypeScript server", () => {
  const listed = (text: string): string[] => (JSON.parse(text) as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name);
  test("a graph with areas and concepts lists every tool", async () => {
    expect(listed(await same("shop", "tools/list"))).toHaveLength(Object.keys(TOOLS).length);
  });
  test("a graph with neither lists the tools for every graph", async () => {
    expect(listed(await same("plain", "tools/list"))).not.toContain("code_graph_area_list");
  });
  test("with no graph, the tools for every graph", async () => {
    expect(listed(await same("bare", "tools/list"))).not.toContain("code_graph_concept_list");
  });
});

/** One tools/call: the tool, its arguments, the repo, and what the TypeScript answer must show. */
type Call = { tool: string; args?: unknown; repo?: RepoName; shows: string };

const CALLS: Call[] = [
  // An answer from each tool, and each tool's options.
  { tool: "code_graph_map", args: {}, shows: '"freshness"' },
  { tool: "code_graph_map", args: { path: "src", depth: 1 }, shows: "shop.ts" },
  { tool: "code_graph_map", shows: '"untrusted"' },
  { tool: "code_graph_find", args: { query: "total" }, shows: "src/shop.ts" },
  { tool: "code_graph_find", args: { query: "total", k: 1, area: "billing", skip_areas: ["cart"] }, shows: "total" },
  { tool: "code_graph_find", args: { query: "zzzqqq" }, shows: "Ruby" },
  { tool: "code_graph_symbol", args: { name: "total" }, shows: "checkout" },
  { tool: "code_graph_symbol", args: { name: "handle", path: "src/handlers/b.ts" }, shows: "src/handlers/b.ts" },
  { tool: "code_graph_symbol", args: { name: "nothing" }, shows: "Ruby" },
  { tool: "code_graph_scope", args: { objective: "change the tax" }, shows: '"files"' },
  { tool: "code_graph_scope", args: { objective: "", anchors: ["tax", "src/cart.ts"], k: 3, area: "billing", skip_areas: ["cart"] }, shows: '"files"' },
  { tool: "code_graph_scope", args: { objective: "zzzqqq" }, shows: "Ruby" },
  { tool: "code_graph_stats", args: {}, shows: "typescript" },
  { tool: "code_graph_unresolved", args: {}, shows: "spin" },
  { tool: "code_graph_unresolved", args: { by: "name", reason: "indirect", name: "spin", area: "cart", skip_areas: ["billing"], limit: 2, offset: 0 }, shows: '"groups"' },
  { tool: "code_graph_duplicates", args: {}, shows: "handle" },
  { tool: "code_graph_duplicates", args: { by: "signature", kind: "function", min: 2, area: "billing", skip_areas: ["cart"], limit: 3, offset: 1 }, shows: '"groups"' },
  { tool: "code_graph_dead", args: {}, shows: "unusedHelper" },
  { tool: "code_graph_dead", args: { category: "unused", kind: "function", area: "billing", skip_areas: ["cart"], limit: 5, offset: 3 }, shows: '"rows"' },
  { tool: "code_graph_dead", args: { limit: 200 }, shows: "answer_cut" },
  { tool: "code_graph_dead", args: { limit: 200, offset: 30 }, shows: "answer_cut" },
  { tool: "code_graph_impact", args: { name: "tax" }, shows: "total" },
  { tool: "code_graph_impact", args: { name: "handle", path: "src/handlers/a.ts", depth: 1, may: true, limit: 1, offset: 0 }, shows: "handle" },
  { tool: "code_graph_impact", args: { name: "handle" }, shows: '"candidates"' },
  { tool: "code_graph_impact", args: { name: "nothing" }, shows: "Ruby" },
  { tool: "code_graph_tests_for", args: { names: ["tax", "total"] }, shows: "tests/shop.test.ts" },
  { tool: "code_graph_path", args: { from: "checkout", to: "tax" }, shows: "total" },
  { tool: "code_graph_path", args: { from: "tax", to: "checkout", max_depth: 2 }, shows: '"paths"' },
  { tool: "code_graph_area_list", args: {}, shows: "billing" },
  { tool: "code_graph_area_list", args: { unplaced: 1 }, shows: '"unplaced"' },
  { tool: "code_graph_edges", args: {}, shows: "cart" },
  { tool: "code_graph_edges", args: { from: "cart", to: "billing", kind: "call", limit: 5, offset: 0 }, shows: "src/cart.ts" },
  { tool: "code_graph_concept_list", args: {}, shows: "checkout total" },
  { tool: "code_graph_concept_list", args: { query: "checkout" }, shows: "checkout total" },
  { tool: "code_graph_concept_list", args: { name: "checkout total" }, shows: "checkout sums" },
  // A graph behind HEAD answers, with the lines that say so as a second text.
  { tool: "code_graph_find", args: { query: "total" }, repo: "behind", shows: "behind" },
  { tool: "code_graph_stats", args: {}, repo: "behind", shows: "behind" },
  // The refusals.
  { tool: "code_graph_nope", args: {}, shows: "unknown tool code_graph_nope" },
  { tool: "code_graph_find", args: {}, shows: "needs query" },
  { tool: "code_graph_find", args: { query: "total", z: 1, y: 2 }, shows: "does not take z, y" },
  { tool: "code_graph_stats", args: { z: 1 }, shows: "allowed: no fields" },
  { tool: "code_graph_find", args: { query: "  " }, shows: "text that is not blank" },
  { tool: "code_graph_find", args: { query: 3 }, shows: "must be text that is not blank" },
  { tool: "code_graph_find", args: { query: "total", k: 0 }, shows: "must be an integer from" },
  { tool: "code_graph_find", args: { query: "total", k: 1.5 }, shows: "must be an integer from" },
  { tool: "code_graph_impact", args: { name: "tax", may: "yes" }, shows: "must be true or false" },
  { tool: "code_graph_scope", args: { anchors: "tax" }, shows: "must be a list, each item" },
  { tool: "code_graph_scope", args: { anchors: [" "] }, shows: "must be a list, each item" },
  { tool: "code_graph_unresolved", args: { by: "file" }, shows: "must be one of" },
  { tool: "code_graph_map", args: { path: 3 }, shows: "path must be text" },
  { tool: "code_graph_scope", args: { objective: " " }, shows: "needs an objective or at least one anchor" },
  { tool: "code_graph_tests_for", args: { names: [] }, shows: "at least one name" },
  { tool: "code_graph_find", args: { query: "total", area: "nope" }, shows: "nope" },
  { tool: "code_graph_scope", args: { objective: "tax", skip_areas: ["nope"] }, shows: "nope" },
  { tool: "code_graph_unresolved", args: { area: "nope" }, shows: "code_graph_area_list" },
  { tool: "code_graph_edges", args: { from: "nope" }, shows: "code_graph_area_list" },
  { tool: "code_graph_duplicates", args: { area: "nope" }, shows: "nope" },
  { tool: "code_graph_dead", args: { area: "nope" }, shows: "nope" },
  { tool: "code_graph_concept_list", args: { name: "nope" }, shows: "no concept" },
  { tool: "code_graph_path", args: { from: "nothing", to: "tax" }, shows: "nothing" },
  { tool: "code_graph_map", args: { path: "nowhere" }, shows: "nowhere" },
  { tool: "code_graph_find", args: { query: "total" }, repo: "bare", shows: "no code graph" },
  { tool: "code_graph_find", args: {}, repo: "bare", shows: "needs query" },
  { tool: "code_graph_area_list", args: {}, repo: "plain", shows: '"areas"' },
];

describe("the binary's tools answer as the TypeScript server's", () => {
  for (const c of CALLS) {
    test(`${c.repo ?? "shop"}: ${c.tool} ${JSON.stringify(c.args)}`, async () => {
      const text = await same(c.repo ?? "shop", "tools/call", { name: c.tool, ...(c.args === undefined ? {} : { arguments: c.args }) });
      const { result } = JSON.parse(text) as { result: { content: { text: string }[] } };
      expect(result.content.map((item) => item.text).join("\n").toLowerCase()).toContain(c.shows.toLowerCase());
    });
  }
});

describe("rust/cli/src/tools.json is the TypeScript TOOLS", () => {
  test("each tool's name, group, listing rule, description and schema, in order", () => {
    const actual = JSON.parse(readFileSync(TOOLS_JSON, "utf8")) as { name: string; group: string; listedWhen: string | null; description: string; inputSchema: unknown }[];
    const expected = (Object.keys(TOOLS) as ToolName[]).map((name) => {
      const tool = TOOLS[name] as { group: string; inputSchema: unknown; listedWhen?: unknown };
      return { name, group: tool.group, listed: tool.listedWhen !== undefined, description: toolDescription(name), inputSchema: tool.inputSchema };
    });
    expect(actual.map(({ listedWhen, ...rest }) => ({ ...rest, listed: listedWhen !== null }))).toEqual(expected.map(({ name, group, listed, description, inputSchema }) => ({ name, group, description, inputSchema, listed })));
    expect(JSON.stringify(actual.map((tool) => tool.inputSchema))).toBe(JSON.stringify(expected.map((tool) => tool.inputSchema)));
  });
});
