// The MCP library from the Rust addon (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch"):
// GraphSessionNative lists and answers every tool exactly as GraphSession of src/mcp/server.ts does on
// the same repos, refusals and the answer cap included, from the repo's own graph or from the graph and
// layer a source names; toolsNative is TOOLS; createServerNative and serveToolsNative serve MCP as
// createServer and serveTools do, over a transport and over stdio. Each case also asserts that the
// TypeScript answer shows what the case names, so no parity passes on a branch the fixture never reaches.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import path from "node:path";
import { runCli } from "../../../src/cli/run.ts";
import { graphDbPath } from "../../../src/database/db.ts";
import { createServer, GraphSession, serveTools } from "../../../src/mcp/server.ts";
import { TOOLS, type ToolName } from "../../../src/mcp/tools.ts";
import { createServerNative, GraphSessionNative, serveToolsNative, toolsNative } from "../../../src/native/index.ts";
import type { GraphSource } from "../../../src/read/index.ts";
import { commitFiles } from "../../lib/project.ts";
import { makeRepos, TS_MAIN } from "./cli-binary.ts";
import type { Repos } from "./cli-binary.ts";
import { CALLS, type RepoName } from "./mcp-calls.ts";
import { ensureNativeAddon, ROOT } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const NAMES = ["shop", "plain", "bare", "behind"] as const;

let repos: Repos;

beforeAll(async () => {
  ensureNativeAddon();
  repos = await makeRepos();
}, 600_000);

afterAll(() => repos?.remove());

/** The TypeScript session and the Rust one, on the same repo and source. */
function sessions(repo: string, source: GraphSource = {}): { ts: GraphSession; rust: GraphSessionNative } {
  return { ts: new GraphSession(repo, source), rust: new GraphSessionNative(repo, source) };
}

/** Asserts both sessions answer the call with the same JSON text, and returns the TypeScript answer's text. */
async function sameCall(pair: { ts: GraphSession; rust: GraphSessionNative }, name: string, args: unknown): Promise<string> {
  const [expected, actual] = await Promise.all([pair.ts.call(name, args as Record<string, unknown> | undefined), pair.rust.call(name, args as Record<string, unknown> | undefined)]);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
  expect(actual).toStrictEqual(expected);
  return expected.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
}

/** Asserts both sessions list the same tools, and returns their names. */
function sameList(pair: { ts: GraphSession; rust: GraphSessionNative }): string[] {
  const expected = pair.ts.listTools();
  expect(JSON.stringify(pair.rust.listTools())).toBe(JSON.stringify(expected));
  return expected.map((tool) => tool.name);
}

describe("GraphSessionNative lists the tools as GraphSession", () => {
  for (const name of NAMES) {
    test(name, () => {
      const listed = sameList(sessions(repos[name]));
      if (name === "shop") expect(listed).toHaveLength(Object.keys(TOOLS).length);
      else expect(listed).not.toContain("code_graph_concept_list");
    });
  }
});

describe("GraphSessionNative answers every tool as GraphSession", () => {
  const pairs = new Map<RepoName, ReturnType<typeof sessions>>();
  const pairOf = (repo: RepoName) => {
    if (!pairs.has(repo)) pairs.set(repo, sessions(repos[repo]));
    return pairs.get(repo)!;
  };
  for (const c of CALLS) {
    test(`${c.repo ?? "shop"}: ${c.tool} ${JSON.stringify(c.args)}`, async () => {
      const text = await sameCall(pairOf(c.repo ?? "shop"), c.tool, c.args);
      expect(text.toLowerCase()).toContain(c.shows.toLowerCase());
    });
  }
  test("every tool has a case", () => {
    expect(new Set(CALLS.map((c) => c.tool))).toEqual(new Set([...Object.keys(TOOLS), "code_graph_nope"]));
  });
});

describe("GraphSessionNative answers from the graph and layer a source names", () => {
  test("a graph file named by path, from a repo with none", async () => {
    const pair = sessions(repos.bare, { db: graphDbPath(repos.shop) });
    expect(sameList(pair)).toContain("code_graph_concept_list");
    expect(await sameCall(pair, "code_graph_find", { query: "total" })).toContain("src/shop.ts");
    expect(await sameCall(pair, "code_graph_concept_list", {})).toContain("checkout total");
  });

  test("an open graph database, answered from its file and left open", async () => {
    const db = new Database(graphDbPath(repos.shop), { readonly: true });
    try {
      const pair = sessions(repos.shop, { db });
      expect(await sameCall(pair, "code_graph_symbol", { name: "tax" })).toContain("total");
      expect(db.query("SELECT count(*) AS n FROM symbols").get()).toBeTruthy();
    } finally {
      db.close();
    }
  });

  test("the base layer named, and a layer the graph does not hold", async () => {
    expect(await sameCall(sessions(repos.shop, { layer: "base" }), "code_graph_stats", {})).toContain("TypeScript");
    const missing = sessions(repos.shop, { layer: "task:nope" });
    expect(await sameCall(missing, "code_graph_stats", {})).toContain('no layer "task:nope"');
    expect(sameList(missing)).not.toContain("code_graph_concept_list");
  });

  test("a graph file that is not there", async () => {
    const pair = sessions(repos.shop, { db: path.join(repos.bare, "missing.db") });
    expect(await sameCall(pair, "code_graph_find", { query: "total" })).toContain("no code graph at");
    expect(await sameCall(pair, "code_graph_find", {})).toContain("needs query");
  });

  test("a relative graph path resolves from the working folder", async () => {
    const relative = path.relative(process.cwd(), graphDbPath(repos.plain));
    expect(await sameCall(sessions(repos.bare, { db: relative }), "code_graph_find", { query: "tax" })).toContain("src/shop.ts");
  });
});

describe("GraphSessionNative keeps the graph open and reads it afresh", () => {
  test("a graph built again between calls answers with what it holds now", async () => {
    const pair = sessions(repos.plain);
    expect(await sameCall(pair, "code_graph_find", { query: "refund" })).not.toContain("src/refund.ts");
    commitFiles(repos.plain, { "src/refund.ts": "export function refund(): number {\n  return 0;\n}\n" }, "refund");
    expect(await sameCall(pair, "code_graph_find", { query: "refund" })).toContain("behind");
    const err: string[] = [];
    expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: repos.plain })).toBe(0);
    expect(await sameCall(pair, "code_graph_find", { query: "refund" })).toContain("src/refund.ts");
  });
});

describe("toolsNative is TOOLS", () => {
  test("each tool's name, group, description and input schema, in order", () => {
    const expected = Object.fromEntries((Object.keys(TOOLS) as ToolName[]).map((name) => [name, { group: TOOLS[name].group, description: TOOLS[name].description, inputSchema: TOOLS[name].inputSchema }]));
    const actual = toolsNative();
    expect(actual).toEqual(expected);
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
  });
});

/** A client connected to `connect`'s server over an in-memory transport. */
async function clientOf(connect: (transport: Transport) => Promise<void>): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await connect(serverSide);
  const client = new Client({ name: "parity", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

describe("createServerNative and serveToolsNative serve MCP as createServer and serveTools", () => {
  test("a client lists and calls the tools of createServerNative as of createServer", async () => {
    const ts = await clientOf((t) => createServer(repos.shop).connect(t));
    const rust = await clientOf((t) => createServerNative(repos.shop).connect(t));
    try {
      expect(rust.getServerVersion()).toEqual(ts.getServerVersion());
      expect(rust.getServerCapabilities()).toEqual(ts.getServerCapabilities());
      expect(JSON.stringify(await rust.listTools())).toBe(JSON.stringify(await ts.listTools()));
      for (const [name, args] of [["code_graph_find", { query: "total" }], ["code_graph_find", {}], ["code_graph_dead", { limit: 200 }], ["code_graph_nope", {}]] as const) {
        expect(JSON.stringify(await rust.callTool({ name, arguments: args }))).toBe(JSON.stringify(await ts.callTool({ name, arguments: args })));
      }
    } finally {
      await Promise.all([ts.close(), rust.close()]);
    }
  });

  test("serveToolsNative on a transport answers until the client closes it", async () => {
    const answers: string[] = [];
    for (const serve of [serveTools, serveToolsNative]) {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const served = serve(repos.shop, serverSide);
      const client = new Client({ name: "parity", version: "0.0.0" });
      await client.connect(clientSide);
      answers.push(JSON.stringify(await client.callTool({ name: "code_graph_symbol", arguments: { name: "tax" } })));
      await client.close();
      await served;
    }
    expect(answers[1]).toBe(answers[0]);
    expect(answers[0]).toContain("total");
  });

  test("serveToolsNative over stdio answers as the TypeScript server, and ends with stdin", async () => {
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "code_graph_find", arguments: { query: "total" } } },
    ]
      .map((line) => `${JSON.stringify(line)}\n`)
      .join("");
    const native = path.join(ROOT, "src", "native", "index.ts");
    const run = (command: string[]) => Bun.spawnSync(command, { cwd: repos.shop, stdin: new TextEncoder().encode(lines), stdout: "pipe", stderr: "pipe" });
    const ts = run(["bun", TS_MAIN, "mcp"]);
    const rust = run(["bun", "-e", `const { serveToolsNative } = await import(${JSON.stringify(native)}); await serveToolsNative(process.cwd());`]);
    expect(rust.stderr.toString()).toBe("");
    expect(rust.exitCode).toBe(0);
    expect(rust.stdout.toString()).toBe(ts.stdout.toString());
    expect(ts.stdout.toString()).toContain("src/shop.ts");
  });
});
