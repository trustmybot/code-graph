// The MCP library from the Rust addon (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch"):
// GraphSessionNative lists and answers every tool exactly as GraphSession of the deleted
// src/mcp/server.ts did on the same repos, refusals and the answer cap included, from the repo's own
// graph or from the graph and layer a source names; toolsNative is the deleted TOOLS; createServerNative
// and serveToolsNative serve MCP as createServer and serveTools did, over a transport and over stdio.
// The TypeScript answers are frozen in tests/fixtures/expected/unit/native/graph-session.json
// (tests/lib/frozen.ts), with each repo's path, commit and build time set to placeholders
// (frozen-repos.ts). Each case also asserts that the answer shows what the case names, so no case
// passes on a branch the fixture never reaches.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import path from "node:path";
import pkg from "../../../package.json" with { type: "json" };
import { graphDbPath } from "../../../src/index.ts";
import { createServerNative, GraphSessionNative, serveToolsNative, toolsNative } from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { commitFiles } from "../../lib/project.ts";
import { index, makeRepos } from "./cli-binary.ts";
import type { Repos } from "./cli-binary.ts";
import { neutral } from "./frozen-repos.ts";
import { CALLS, type RepoName } from "./mcp-calls.ts";
import { ensureNativeAddon, ROOT } from "./parity.ts";
import { openSqlite } from "../../lib/graph-file.ts";
import { MAIN_LAYER } from "../../lib/values.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const NAMES = ["shop", "plain", "bare", "behind"] as const;

let repos: Repos;
const frozen = frozenAnswers(import.meta.path);

beforeAll(async () => {
  ensureNativeAddon();
  repos = await makeRepos();
}, 600_000);

afterAll(() => repos?.remove());

/** The source a session answers from: a graph file or an open graph, and a layer. */
type GraphSource = ConstructorParameters<typeof GraphSessionNative>[1];

/** A Rust session on the repo and source. */
type Pair = { rust: GraphSessionNative };

function sessions(repo: string, source: GraphSource = {}): Pair {
  return { rust: new GraphSessionNative(repo, source) };
}

/** Asserts the Rust session answers the call with the JSON text the TypeScript one did, frozen as `name`, and returns the answer's text. */
async function sameCall(name: string, pair: Pair, tool: string, args: unknown): Promise<string> {
  const actual = await pair.rust.call(tool, args as Record<string, unknown> | undefined);
  frozen.expect(name, neutral(JSON.stringify(actual), repos));
  return actual.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
}

/** Asserts the Rust session lists the tools the TypeScript one did, frozen as `name`, and returns their names. */
function sameList(name: string, pair: Pair): string[] {
  const actual = pair.rust.listTools();
  frozen.expect(name, JSON.stringify(actual));
  return actual.map((tool) => tool.name);
}

describe("GraphSessionNative lists the tools as GraphSession did", () => {
  for (const name of NAMES) {
    test(name, () => {
      const listed = sameList(`listTools ${name}`, sessions(repos[name]));
      expect(listed).toHaveLength(Object.keys(toolsNative()).length);
    });
  }
});

describe("GraphSessionNative answers every tool as GraphSession did", () => {
  const pairs = new Map<RepoName, Pair>();
  const pairOf = (repo: RepoName) => {
    if (!pairs.has(repo)) pairs.set(repo, sessions(repos[repo]));
    return pairs.get(repo)!;
  };
  for (const c of CALLS) {
    const name = `${c.repo ?? "shop"}: ${c.tool} ${JSON.stringify(c.args)}`;
    test(name, async () => {
      const text = await sameCall(`call ${name}`, pairOf(c.repo ?? "shop"), c.tool, c.args);
      expect(text.toLowerCase()).toContain(c.shows.toLowerCase());
    });
  }
  test("every tool has a case", () => {
    expect(new Set(CALLS.map((c) => c.tool))).toEqual(new Set([...Object.keys(toolsNative()), "code_graph_nope"]));
  });
});

describe("GraphSessionNative answers from the graph and layer a source names", () => {
  test("a graph file named by path, from a repo with none", async () => {
    const pair = sessions(repos.bare, { db: graphDbPath(repos.shop) });
    expect(sameList("listTools bare, the shop's graph", pair)).toContain("code_graph_concept_list");
    expect(await sameCall("bare, the shop's graph: code_graph_find total", pair, "code_graph_find", { query: "total" })).toContain("src/shop.ts");
    expect(await sameCall("bare, the shop's graph: code_graph_concept_list", pair, "code_graph_concept_list", {})).toContain("checkout total");
  });

  test("an open graph database, answered from its file and left open", async () => {
    const db = openSqlite(graphDbPath(repos.shop), { readonly: true });
    try {
      const pair = sessions(repos.shop, { db });
      expect(await sameCall("shop, its graph open: code_graph_symbol tax", pair, "code_graph_symbol", { name: "tax" })).toContain("total");
      expect(db.query("SELECT count(*) AS n FROM symbols").get()).toBeTruthy();
    } finally {
      db.close();
    }
  });

  test("the checkout's layer named, and a layer the graph does not hold", async () => {
    expect(await sameCall(`shop, layer ${MAIN_LAYER}: code_graph_stats`, sessions(repos.shop, { layer: MAIN_LAYER }), "code_graph_stats", {})).toContain("TypeScript");
    const missing = sessions(repos.shop, { layer: "task:nope" });
    expect(await sameCall("shop, layer task:nope: code_graph_stats", missing, "code_graph_stats", {})).toContain('no layer "task:nope"');
    expect(sameList("listTools shop, layer task:nope", missing)).toContain("code_graph_concept_list");
  });

  test("a graph file that is not there", async () => {
    const pair = sessions(repos.shop, { db: path.join(repos.bare, "missing.db") });
    expect(await sameCall("shop, a missing graph: code_graph_find total", pair, "code_graph_find", { query: "total" })).toContain("no code graph at");
    expect(await sameCall("shop, a missing graph: code_graph_find", pair, "code_graph_find", {})).toContain("needs query");
  });

  test("a relative graph path resolves from the working folder", async () => {
    const relative = path.relative(process.cwd(), graphDbPath(repos.plain));
    expect(await sameCall("bare, the plain graph by a relative path: code_graph_find tax", sessions(repos.bare, { db: relative }), "code_graph_find", { query: "tax" })).toContain("src/shop.ts");
  });
});

describe("GraphSessionNative keeps the graph open and reads it afresh", () => {
  test("a graph built again between calls answers with what it holds now", async () => {
    const pair = sessions(repos.plain);
    expect(await sameCall("plain, before refund: code_graph_find refund", pair, "code_graph_find", { query: "refund" })).not.toContain("src/refund.ts");
    commitFiles(repos.plain, { "src/refund.ts": "export function refund(): number {\n  return 0;\n}\n" }, "refund");
    expect(await sameCall("plain, refund committed: code_graph_find refund", pair, "code_graph_find", { query: "refund" })).toContain("behind");
    await index(repos.plain);
    expect(await sameCall("plain, refund indexed: code_graph_find refund", pair, "code_graph_find", { query: "refund" })).toContain("src/refund.ts");
  });
});

describe("toolsNative is the TypeScript TOOLS", () => {
  test("each tool's name, group, description and input schema, in order", () => {
    frozen.expect("toolsNative", toolsNative()
    );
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

describe("createServerNative and serveToolsNative serve MCP as createServer and serveTools did", () => {
  test("a client lists and calls the tools of createServerNative as of createServer", async () => {
    const rust = await clientOf((t) => createServerNative(repos.shop).connect(t));
    try {
      expect(rust.getServerVersion()).toEqual({ name: "code-graph", version: pkg.version });
      frozen.expect("createServer capabilities", rust.getServerCapabilities());
      frozen.expect("createServer tools/list", JSON.stringify(await rust.listTools()));
      for (const [name, args] of [["code_graph_find", { query: "total" }], ["code_graph_find", {}], ["code_graph_dead", { limit: 200 }], ["code_graph_nope", {}]] as const) {
        frozen.expect(`createServer tools/call ${name} ${JSON.stringify(args)}`, neutral(JSON.stringify(await rust.callTool({ name, arguments: args })), repos));
      }
    } finally {
      await rust.close();
    }
  });

  test("serveToolsNative on a transport answers until the client closes it", async () => {
    /** The answer of serve's server to one call of code_graph_symbol. */
    const answerOf = async (serve: (repo: string, transport: Transport) => Promise<void>) => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const served = serve(repos.shop, serverSide);
      const client = new Client({ name: "parity", version: "0.0.0" });
      await client.connect(clientSide);
      const answer = neutral(JSON.stringify(await client.callTool({ name: "code_graph_symbol", arguments: { name: "tax" } })), repos);
      await client.close();
      await served;
      return answer;
    };
    const answer = await answerOf(serveToolsNative);
    frozen.expect("serveTools on a transport: code_graph_symbol tax", answer);
    expect(answer).toContain("total");
  });

  test("serveToolsNative over stdio answers as the TypeScript server did, and ends with stdin", async () => {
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
    const rust = run(["bun", "-e", `const { serveToolsNative } = await import(${JSON.stringify(native)}); await serveToolsNative(process.cwd());`]);
    expect(rust.stderr.toString()).toBe("");
    expect(rust.exitCode).toBe(0);
    expect(rust.stdout.toString()).toContain(`"serverInfo":{"name":"code-graph","version":"${pkg.version}"}`);
    frozen.expect("serveTools over stdio", neutral(rust.stdout.toString(), repos));
    expect(rust.stdout.toString()).toContain("src/shop.ts");
  });
});
