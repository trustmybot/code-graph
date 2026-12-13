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
import { CALLS, type RepoName } from "./mcp-calls.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const TOOLS_JSON = path.resolve(import.meta.dir, "..", "..", "..", "rust", "cli", "src", "tools.json");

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
