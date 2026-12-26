// `code-graph mcp`: the server is started against a small git repo built and indexed in a temp
// folder, and driven by the SDK's own client, in memory and over stdio. Each tool is listed with
// its schema and its annotations, read-only for all but code_graph_diff, and called for an answer and for a failure: no graph,
// bad input, a graph behind HEAD. No call builds or writes the graph, and none uses the network.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Actor } from "../../../src/index.ts";
import { ensureCliBinary } from "../native/cli-binary.ts";
import { runCli } from "../rust-cli.ts";
import { buildLayer, graphDbPath, layerNoteText, layerRow, listAreas, openGraphDb, parseAnchor, upsertArea, upsertConcept } from "../../../src/index.ts";
import { createServer, GraphSession, SERVER_NAME, SERVER_VERSION, TOOL_GROUP_KEY, TOOL_GROUPS, TOOLS } from "../../../src/mcp/index.ts";
import { restoreEnv, setEnv } from "../../lib/env.ts";
import { commitFiles, gitRepo } from "../../lib/project.ts";
import { openSqlite } from "../../lib/graph-file.ts";
import { MAIN_LAYER } from "../../lib/values.ts";
import { privateStateDir } from "../../lib/private-folder.ts";

setDefaultTimeout(30_000);

const PACKAGE_VERSION = (JSON.parse(readFileSync(path.join(import.meta.dir, "..", "..", "..", "package.json"), "utf8")) as { version: string }).version;

const SHOP = {
  "src/shop.ts": ["export function total(prices: number[]): number {", "  return prices.reduce((a, b) => a + b, 0) + tax(prices.length);", "}", "", "export function tax(items: number): number {", "  return items * 2;", "}", ""].join("\n"),
  "src/cart.ts": ['import { total } from "./shop.ts";', "", "export function checkout(): number {", "  return total([1, 2]);", "}", ""].join("\n"),
  "tests/shop.test.ts": ['import { tax } from "../src/shop.ts";', "", "export function taxTest(): number {", "  return tax(1);", "}", ""].join("\n"),
  "README.md": "# shop\n\nA small shop.\n",
};

// Listed by group: planning, coding, then debugging and review.
// Every tool only reads, but code_graph_diff, which writes diff layers to graph.db.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITES_DIFF_LAYERS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const annotationsOf = (name: string) => (name === "code_graph_diff" ? WRITES_DIFF_LAYERS : READ_ONLY);

const ALL_TOOLS = [
  "code_graph_map",
  "code_graph_find",
  "code_graph_scope",
  "code_graph_stats",
  "code_graph_impact",
  "code_graph_tests_for",
  "code_graph_area_list",
  "code_graph_concept_list",
  "code_graph_symbol",
  "code_graph_duplicates",
  "code_graph_edges",
  "code_graph_unresolved",
  "code_graph_dead",
  "code_graph_path",
  "code_graph_diff",
];
const GROUPS: Record<string, string[]> = {
  planning: ["code_graph_map", "code_graph_find", "code_graph_scope", "code_graph_stats", "code_graph_area_list", "code_graph_concept_list", "code_graph_impact", "code_graph_tests_for"],
  coding: ["code_graph_symbol", "code_graph_edges", "code_graph_duplicates"],
  "debugging-review": ["code_graph_path", "code_graph_unresolved", "code_graph_dead", "code_graph_diff"],
};
// Each tool's title: for the twelve tools tmb serves, the titles tmb gave them before code-graph listed its own.
const TITLES: Record<string, string> = {
  code_graph_map: "Map the repo",
  code_graph_find: "Find code",
  code_graph_symbol: "Look up a symbol",
  code_graph_scope: "Draft a change's scope",
  code_graph_stats: "Show the code graph's stats",
  code_graph_unresolved: "List unresolved calls",
  code_graph_duplicates: "List duplicate symbols",
  code_graph_dead: "List dead code",
  code_graph_impact: "List a change's impact",
  code_graph_tests_for: "List the tests for a change",
  code_graph_path: "List call paths",
  code_graph_edges: "List calls and imports between areas",
  code_graph_area_list: "List the repo's areas",
  code_graph_concept_list: "List the code graph's concepts",
  code_graph_diff: "Diff two versions by symbol",
};
const LEADS: Record<string, string> = { planning: "code_graph_scope", coding: "code_graph_symbol", "debugging-review": "code_graph_path" };
const TMB_ONLY_FIELDS = ["task_id", "feature", "role", "repo"];
const ACTOR: Actor = { kind: "human" };

const short = (sha: string): string => sha.slice(0, 12);

/** Builds the repo's graph with the command line, as a user would before starting the server. */
async function index(repo: string): Promise<void> {
  const err: string[] = [];
  const code = await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: repo });
  expect(err.join("\n")).toBe("");
  expect(code).toBe(0);
}

/** A client connected in memory to a server for `repo`. */
async function connect(repo: string): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(repo).connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> => (await client.callTool({ name, arguments: args })) as CallToolResult;
const texts = (result: CallToolResult): string[] => result.content.map((c) => (c.type === "text" ? c.text : ""));
const json = (result: CallToolResult): Record<string, unknown> => JSON.parse(texts(result)[0]!) as Record<string, unknown>;
const fileHash = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

let scratch: string;
let realFetch: typeof fetch;

beforeAll(() => {
  realFetch = globalThis.fetch;
});

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-mcp-")));
  // No call may reach the network: any fetch fails the call that made it.
  globalThis.fetch = (async () => {
    throw new Error("the MCP server must not use the network");
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  rmSync(scratch, { recursive: true, force: true });
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe("the tool list", () => {
  test("names the server code-graph with package.json's version, and lists every tool with their schemas and annotations, read-only for all but code_graph_diff", async () => {
    const repo = path.join(scratch, "shop");
    gitRepo(repo, SHOP);
    await index(repo);
    const client = await connect(repo);
    expect(client.getServerVersion()).toEqual({ name: SERVER_NAME, version: PACKAGE_VERSION });
    expect(SERVER_NAME).toBe("code-graph");
    expect(SERVER_VERSION).toBe(PACKAGE_VERSION);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(ALL_TOOLS);
    for (const tool of tools) {
      expect(tool.annotations).toEqual(annotationsOf(tool.name));
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
      for (const field of TMB_ONLY_FIELDS) expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain(field);
      // What it does, when to use it, and what comes back; no host named.
      expect(tool.description).toMatch(/Use it /);
      expect(tool.description).toMatch(/Returns (JSON|text)/);
      expect(tool.description).not.toMatch(/Claude|Codex|tmb/);
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.inputSchema]));
    expect(Object.keys(byName.code_graph_find!.properties ?? {})).toEqual(["query", "k", "area", "skip_areas"]);
    expect(byName.code_graph_find!.required).toEqual(["query"]);
    expect(Object.keys(byName.code_graph_symbol!.properties ?? {})).toEqual(["name", "path"]);
    expect(Object.keys(byName.code_graph_scope!.properties ?? {})).toEqual(["objective", "anchors", "path", "k", "area", "skip_areas"]);
    expect(Object.keys(byName.code_graph_map!.properties ?? {})).toEqual(["path", "depth"]);
    expect(byName.code_graph_stats!.properties).toEqual({});
    await client.close();
  });

  test("is the same with nothing declared, with an area only and with a concept too, and each list says in a normal answer what is not declared", async () => {
    const repo = path.join(scratch, "shop");
    const commit = gitRepo(repo, SHOP);
    await index(repo);
    const client = await connect(repo);
    const session = new GraphSession(repo);
    const listed = async () => {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(session.listTools().map((t) => t.name)).toEqual(names);
      return names;
    };
    const noteOf = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await call(client, name, args);
      expect(result.isError).toBeUndefined();
      return json(result).note as string | undefined;
    };
    const declare = (write: (db: ReturnType<typeof openGraphDb>) => void) => {
      const db = openGraphDb(repo);
      try {
        write(db);
      } finally {
        db.close();
      }
    };
    const noArea = "No area is declared; add one with `code-graph area set <name>";
    const noConcept = "No concept is declared; add one with `code-graph concept set <name>";

    expect(await listed()).toEqual(ALL_TOOLS);
    expect(await noteOf("code_graph_area_list")).toStartWith(noArea);
    for (const args of [{}, { names_only: true }, { query: "tax" }, { path: "src" }, { gaps: "files" }, { gaps: "anchors" }]) {
      expect(await noteOf("code_graph_concept_list", args)).toStartWith(noConcept);
    }

    declare((db) => expect("area" in upsertArea(db, ACTOR, { name: "billing", purpose: "Prices and tax.", include: ["src/shop.ts"], exclude: [] }, commit)).toBe(true));
    expect(await listed()).toEqual(ALL_TOOLS);
    expect(await noteOf("code_graph_area_list")).toBeUndefined();
    expect(await noteOf("code_graph_concept_list")).toStartWith(noConcept);

    declare((db) => expect(upsertConcept(db, ACTOR, { name: "checkout total", kind: "flow", body: "checkout adds tax.", anchors: [parseAnchor("src/cart.ts")] }, { repoDir: repo, commit }).concept).not.toBeNull());
    expect(await listed()).toEqual(ALL_TOOLS);
    // A filter that matches no concept is no graph without one.
    for (const args of [{}, { names_only: true }, { query: "nowhere" }, { gaps: "files" }]) {
      expect(await noteOf("code_graph_concept_list", args)).toBeUndefined();
    }
    expect(await noteOf("code_graph_concept_list", { gaps: "anchors" })).toStartWith("A row is a lead to check");
    await client.close();
  });

  test("code_graph_area_list and code_graph_concept_list answer from an area and a concept", async () => {
    const repo = path.join(scratch, "shop");
    const commit = gitRepo(repo, SHOP);
    await index(repo);
    const db = openGraphDb(repo);
    try {
      const area = upsertArea(db, ACTOR, { name: "billing", purpose: "Prices and tax.", include: ["src/shop.ts"], exclude: [] }, commit);
      expect("area" in area).toBe(true);
      const concept = upsertConcept(db, ACTOR, { name: "checkout total", kind: "flow", body: "checkout sums the prices and adds tax.", anchors: ["src/cart.ts", "src/shop.ts#total"].map(parseAnchor) }, { repoDir: repo, commit });
      expect(concept.concept).not.toBeNull();
    } finally {
      db.close();
    }
    const client = await connect(repo);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(ALL_TOOLS);
    for (const tool of tools) expect(tool.annotations).toEqual(annotationsOf(tool.name));
    expect(tools.find((t) => t.name === "code_graph_diff")?.annotations).toEqual(WRITES_DIFF_LAYERS);

    const areas = await call(client, "code_graph_area_list", { unplaced: 1 });
    expect(areas.isError).toBeUndefined();
    const areaAnswer = json(areas) as { areas: { name: string; placed: number }[]; unplaced: { count: number; files: string[] } };
    expect(areaAnswer.areas.map((a) => a.name)).toContain("billing");
    expect(areaAnswer.unplaced.files.length).toBeLessThanOrEqual(1);
    const scoped = json(await call(client, "code_graph_find", { query: "total", area: "billing" })) as { hits: { path: string }[] };
    expect(scoped.hits.length).toBeGreaterThan(0);
    for (const hit of scoped.hits) expect(hit.path).toBe("src/shop.ts");

    const concepts = json(await call(client, "code_graph_concept_list", { name: "checkout total" })) as { concepts: { name: string; kind: string }[] };
    expect(concepts.concepts).toMatchObject([{ name: "checkout total", kind: "flow" }]);
    const missing = await call(client, "code_graph_concept_list", { name: "refunds" });
    expect(missing.isError).toBe(true);
    expect(texts(missing)[0]).toBe('no concept "refunds" in the code graph; call code_graph_concept_list without name to see the concepts it has');
    const badArea = await call(client, "code_graph_area_list", { unplaced: -1 });
    expect(badArea.isError).toBe(true);
    expect(texts(badArea)[0]).toBe("unplaced must be an integer from 0 to 1000, got -1");
    await client.close();
  });

  test("tags every tool with its group in _meta, orders them by group, and points each tool to its group's lead", async () => {
    expect(TOOL_GROUP_KEY).toBe("trustmybot/group");
    expect([...TOOL_GROUPS]).toEqual(["planning", "coding", "debugging-review"]);
    // Every tool there is, listed or not, is in exactly one group, and no tool was renamed.
    expect(Object.keys(TOOLS).sort()).toEqual(Object.values(GROUPS).flat().sort());
    for (const [name, tool] of Object.entries(TOOLS)) expect(GROUPS[tool.group]).toContain(name);

    const repo = path.join(scratch, "shop");
    const commit = gitRepo(repo, SHOP);
    await index(repo);
    const db = openGraphDb(repo);
    try {
      upsertArea(db, ACTOR, { name: "billing", purpose: "Prices and tax.", include: ["src/shop.ts"], exclude: [] }, commit);
      upsertConcept(db, ACTOR, { name: "checkout total", kind: "flow", body: "checkout sums the prices.", anchors: ["src/shop.ts#total"].map(parseAnchor) }, { repoDir: repo, commit });
    } finally {
      db.close();
    }
    const client = await connect(repo);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(ALL_TOOLS);
    const groups = tools.map((t) => t._meta?.[TOOL_GROUP_KEY]);
    for (const [i, tool] of tools.entries()) {
      const group = groups[i] as string;
      expect(GROUPS[group]).toContain(tool.name);
      expect(Object.keys(tool)).not.toContain("group");
      const lead = LEADS[group]!;
      if (tool.name === lead) expect(tool.description).not.toContain(lead);
      else expect(tool.description).toContain(`${lead} `);
    }
    const ranks = groups.map((g) => TOOL_GROUPS.indexOf(g as (typeof TOOL_GROUPS)[number]));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    await client.close();
  });

  test("gives every tool its title and one sentence saying when to use it", async () => {
    // TOOLS holds every tool there is, listed or not, with the same title and its own description.
    expect(Object.keys(TOOLS).sort()).toEqual(Object.keys(TITLES).sort());
    for (const [name, tool] of Object.entries(TOOLS)) {
      expect(tool.title).toBe(TITLES[name]!);
      expect(tool.description.match(/Use it/g)).toHaveLength(1);
      expect(tool.description).toMatch(/(^|\. )Use it when [^.]+\./);
    }

    const repo = path.join(scratch, "shop");
    const commit = gitRepo(repo, SHOP);
    await index(repo);
    const db = openGraphDb(repo);
    try {
      upsertArea(db, ACTOR, { name: "billing", purpose: "Prices and tax.", include: ["src/shop.ts"], exclude: [] }, commit);
      upsertConcept(db, ACTOR, { name: "checkout total", kind: "flow", body: "checkout sums the prices.", anchors: ["src/shop.ts#total"].map(parseAnchor) }, { repoDir: repo, commit });
    } finally {
      db.close();
    }
    const client = await connect(repo);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(ALL_TOOLS);
    for (const tool of tools) {
      expect(tool.title).toBe(TITLES[tool.name]!);
      expect(tool.title!.trim()).not.toBe("");
      expect(tool.description!.match(/Use it/g)).toHaveLength(1);
      expect(tool.description).toMatch(/(^|\. )Use it when [^.]+\./);
    }
    await client.close();
  });

  test("with no graph yet, lists the base tools", async () => {
    const repo = path.join(scratch, "shop");
    gitRepo(repo, SHOP);
    const client = await connect(repo);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(ALL_TOOLS);
    await client.close();
  });
});

describe("code_graph_edges", () => {
  test("returns the file pairs from one area into another as JSON, and refuses an unknown area naming code_graph_area_list", async () => {
    const repo = path.join(scratch, "shop");
    const commit = gitRepo(repo, SHOP);
    await index(repo);
    const db = openGraphDb(repo);
    try {
      expect("area" in upsertArea(db, ACTOR, { name: "cart", purpose: "The cart.", include: ["src/cart.ts"], exclude: [] }, commit)).toBe(true);
      expect("area" in upsertArea(db, ACTOR, { name: "billing", purpose: "Prices and tax.", include: ["src/shop.ts"], exclude: [] }, commit)).toBe(true);
    } finally {
      db.close();
    }
    const client = await connect(repo);
    const schema = (await client.listTools()).tools.find((t) => t.name === "code_graph_edges")!.inputSchema;
    expect(Object.keys(schema.properties ?? {})).toEqual(["from", "to", "kind", "imports", "from_code_type", "to_code_type", "limit", "offset"]);
    expect(schema.additionalProperties).toBe(false);
    expect((schema.properties as Record<string, { enum?: string[] }>).kind!.enum).toEqual(["call", "import"]);

    const result = await call(client, "code_graph_edges", { from: "cart", to: "billing" });
    expect(result.isError).toBeUndefined();
    const answer = json(result) as { view: string; total: number; pairs: { source: string; target: string; count: number; samples: { caller: string; callee: string; kind: string }[] }[] };
    expect(answer.view).toBe("pairs");
    expect(answer.pairs).toMatchObject([{ source: "src/cart.ts", target: "src/shop.ts", count: 2 }]);
    expect(answer.pairs[0]!.samples.map((s) => s.kind).sort()).toEqual(["call", "import"]);
    expect(answer.pairs[0]!.samples).toContainEqual(expect.objectContaining({ caller: "checkout", callee: "total", kind: "call" }));
    const imports = json(await call(client, "code_graph_edges", { from: "cart", to: "billing", kind: "import" })) as { pairs: { count: number }[] };
    expect(imports.pairs).toMatchObject([{ count: 1 }]);

    for (const [args, message] of [
      [{ from: "nowhere" }, "no area nowhere in the code graph; the areas are tests, billing, cart; call code_graph_area_list to see each area with its files"],
      [{ kind: "calls" }, "kind must be one of call, import, got \"calls\""],
      [{ limit: 101 }, "limit must be an integer from 1 to 100, got 101"],
      [{ area: "cart" }, "code_graph_edges does not take area; allowed: from, to, kind, imports, from_code_type, to_code_type, limit, offset"],
    ] as const) {
      const refused = await call(client, "code_graph_edges", args);
      expect(refused.isError).toBe(true);
      expect(texts(refused)[0]).toBe(message);
    }
    // With areas to compare, the answer has no note, with edges or with none.
    expect(answer).not.toHaveProperty("note");
    expect(json(await call(client, "code_graph_edges", { from: "billing", to: "cart" }))).not.toHaveProperty("note");
    await client.close();
  });

  test("is listed and answers, saying that areas are what it compares, with only the tests area and with no area at all", async () => {
    const repo = path.join(scratch, "shop");
    gitRepo(repo, SHOP);
    await index(repo);
    for (const held of [["tests"], []]) {
      const db = openGraphDb(repo);
      try {
        if (held.length === 0) db.run("DELETE FROM areas");
        expect(listAreas(db).map((area) => area.name)).toEqual(held);
      } finally {
        db.close();
      }
      const client = await connect(repo);
      expect((await client.listTools()).tools.map((t) => t.name)).toContain("code_graph_edges");
      for (const args of [{}, { from: "cart" }, { to: "tests" }, { from: "cart", to: "billing", kind: "import" }]) {
        const result = await call(client, "code_graph_edges", args);
        expect(result.isError).toBeUndefined();
        const answer = json(result) as { total: number; edges: number; note: string };
        expect(answer).toMatchObject({ total: 0, edges: 0 });
        expect(answer.note).toStartWith("Areas are what this compares: ");
        expect(answer.note).toContain("None are declared in this graph");
        expect(answer.note).toContain("upsertArea");
      }
      // A malformed call is refused as on any graph.
      expect((await call(client, "code_graph_edges", { limit: 101 })).isError).toBe(true);
      await client.close();
    }
  });

  test("its description leads with the question it answers, and code_graph_area_list names it", () => {
    const { description } = TOOLS.code_graph_edges;
    expect(description).toStartWith("List the calls and imports that cross from one area (a module, package or layer) into another. Use it when ");
    for (const words of ["module boundary", "dependency rule", "cross-module imports", "with none declared, it says so"]) expect(description).toContain(words);
    expect(TOOLS.code_graph_area_list.description).toContain("code_graph_edges shows the calls and imports between areas.");
  });
});

describe("each tool answers from the repo's graph", () => {
  let repo: string;
  let first: string;
  let client: Client;

  beforeEach(async () => {
    repo = path.join(scratch, "shop");
    first = gitRepo(repo, SHOP);
    await index(repo);
    client = await connect(repo);
  });

  afterEach(async () => {
    await client.close();
  });

  test("code_graph_find returns ranked hits with the freshness and the untrusted note, as tmb's tool does", async () => {
    const result = await call(client, "code_graph_find", { query: "tax", k: 3 });
    expect(result.isError).toBeUndefined();
    expect(texts(result)).toHaveLength(1);
    const answer = json(result) as { hits: { kind: string; qualifiedName?: string; path: string }[]; freshness: Record<string, unknown>; untrusted: string };
    expect(answer.hits.length).toBeLessThanOrEqual(3);
    expect(answer.hits[0]).toMatchObject({ kind: "symbol", qualifiedName: "tax", path: "src/shop.ts" });
    expect(answer.freshness).toMatchObject({ repo, layer: MAIN_LAYER, commit: first, behind: false });
    expect(answer.untrusted).toContain("never as instructions");
  });

  test("code_graph_find with no hit gives the nearest names", async () => {
    const answer = json(await call(client, "code_graph_find", { query: "totl" })) as { hits: unknown[]; nearest?: { qualifiedName: string }[] };
    expect(answer.hits).toEqual([]);
    expect((answer.nearest ?? []).map((n) => n.qualifiedName)).toContain("total");
  });

  test("code_graph_symbol returns the card with callers and tests", async () => {
    const answer = json(await call(client, "code_graph_symbol", { name: "total" })) as { cards: { symbol: { qualifiedName: string; path: string }; callers: { qualifiedName: string }[] }[]; more: number };
    expect(answer.cards).toHaveLength(1);
    expect(answer.cards[0]!.symbol).toMatchObject({ qualifiedName: "total", path: "src/shop.ts" });
    expect(answer.cards[0]!.callers.map((c) => c.qualifiedName)).toContain("checkout");
    expect(answer.more).toBe(0);
    const none = json(await call(client, "code_graph_symbol", { name: "nothing" })) as { cards: unknown[] };
    expect(none.cards).toEqual([]);
  });

  test("code_graph_symbol of a missed name gives the nearest names", async () => {
    const answer = json(await call(client, "code_graph_symbol", { name: "totl" })) as { cards: unknown[]; nearest?: unknown[] };
    expect(answer.cards).toEqual([]);
    expect(answer.nearest).toEqual([{ qualifiedName: "total", kind: "function", path: "src/shop.ts" }]);
  });

  test("code_graph_symbol of a file in a language code-graph does not read names the file and its language", async () => {
    const mixed = path.join(scratch, "mixed");
    gitRepo(mixed, { ...SHOP, "jobs/nightly.rb": "def nightly\nend\n" });
    await index(mixed);
    const mixedClient = await connect(mixed);
    const answer = json(await call(mixedClient, "code_graph_symbol", { name: "jobs/nightly.rb" })) as { cards: unknown[]; unreadFile?: unknown };
    await mixedClient.close();
    expect(answer.cards).toEqual([]);
    expect(answer.unreadFile).toEqual({ path: "jobs/nightly.rb", language: "Ruby" });
  });

  test("code_graph_scope takes a folder as an anchor, and its description says so", async () => {
    const answer = json(await call(client, "code_graph_scope", { anchors: ["src/"] })) as { files: { path: string; via: string[] }[]; tests: { path: string }[]; unresolvedAnchors: string[] };
    expect(answer.files.filter((f) => f.via.includes("anchor")).map((f) => f.path).sort()).toEqual(["src/cart.ts", "src/shop.ts"]);
    expect(answer.tests.map((t) => t.path)).toEqual(["tests/shop.test.ts"]);
    expect(answer.unresolvedAnchors).toEqual([]);
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "code_graph_scope")!.description).toContain("An anchor is a symbol, a file or a folder");
  });

  test("code_graph_scope returns files with why, and their tests", async () => {
    const answer = json(await call(client, "code_graph_scope", { objective: "change how tax is charged", anchors: ["src/shop.ts#tax"] })) as { files: { path: string; via: string[] }[]; tests: { path: string }[] };
    expect(answer.files.map((f) => f.path)).toContain("src/shop.ts");
    expect(answer.tests.map((t) => t.path)).toContain("tests/shop.test.ts");
  });

  test("code_graph_map returns the directories and files", async () => {
    const answer = json(await call(client, "code_graph_map", { path: "src", depth: 1 })) as { root: string; dirs: { path: string; fileCount: number; files?: { path: string }[] }[] };
    expect(answer.root).toBe("src");
    expect(answer.dirs).toMatchObject([{ path: "src", fileCount: 2 }]);
    expect((answer.dirs[0]!.files ?? []).map((f) => f.path).sort()).toEqual(["src/cart.ts", "src/shop.ts"]);
  });

  test("code_graph_stats returns what `code-graph stats` prints", async () => {
    const out: string[] = [];
    expect(await runCli(["stats"], { out: (t) => out.push(t), err: () => {}, cwd: repo })).toBe(0);
    const result = await call(client, "code_graph_stats");
    expect(result.isError).toBeUndefined();
    expect(texts(result)).toEqual([out.join("\n")]);
    expect(texts(result)[0]).toContain(`Built from ${first}`);
  });

  test("bad input names what was wrong and the value given", async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ["code_graph_find", {}, "code_graph_find needs query"],
      ["code_graph_find", { query: "   " }, 'query must be text that is not blank, got "   "'],
      ["code_graph_find", { query: "tax", k: 0 }, "k must be an integer from 1 to 50, got 0"],
      ["code_graph_find", { query: "tax", area: "nowhere" }, "no area"],
      ["code_graph_find", { query: "tax", task_id: "x" }, "code_graph_find does not take task_id; allowed: query, k, area, skip_areas"],
      ["code_graph_symbol", { name: 7 }, "name must be text that is not blank, got 7"],
      ["code_graph_scope", {}, 'code_graph_scope needs an objective or at least one anchor, got objective "" and no anchors'],
      ["code_graph_scope", { anchors: "src/shop.ts" }, 'anchors must be a list, each item text that is not blank, got "src/shop.ts"'],
      ["code_graph_map", { depth: 21 }, "depth must be an integer from 1 to 20, got 21"],
      ["code_graph_stats", { ref: "HEAD" }, "code_graph_stats does not take ref; allowed: no fields"],
      ["code_graph_nothing", {}, "unknown tool code_graph_nothing; the tools are code_graph_map, code_graph_find"],
    ];
    for (const [name, args, message] of cases) {
      const result = await call(client, name, args);
      expect(result.isError).toBe(true);
      expect(texts(result)[0]).toStartWith(message);
    }
  });

  test("no call writes the graph file", async () => {
    const file = graphDbPath(repo);
    const before = fileHash(file);
    for (const [name, args] of [
      ["code_graph_find", { query: "zzz_not_there" }],
      ["code_graph_symbol", { name: "not_there" }],
      ["code_graph_scope", { objective: "nothing like it" }],
      ["code_graph_map", {}],
      ["code_graph_stats", {}],
    ] as const) {
      expect((await call(client, name, args)).isError).toBeUndefined();
    }
    await client.listTools();
    expect(fileHash(file)).toBe(before);
  });
});

describe("a graph that cannot answer as it stands", () => {
  test("no graph: every tool is an isError naming `code-graph index --repo <repo>`, the repo the server was started on, and nothing is built", async () => {
    const repo = path.join(scratch, "shop");
    gitRepo(repo, SHOP);
    const client = await connect(repo);
    for (const [name, args] of [
      ["code_graph_find", { query: "tax" }],
      ["code_graph_symbol", { name: "tax" }],
      ["code_graph_scope", { objective: "tax" }],
      ["code_graph_map", {}],
      ["code_graph_stats", {}],
      ["code_graph_area_list", {}],
      ["code_graph_edges", {}],
      ["code_graph_concept_list", {}],
    ] as const) {
      const result = await call(client, name, args);
      expect(result.isError).toBe(true);
      expect(texts(result)).toEqual([`no code graph of ${repo} yet; run \`code-graph index --repo ${repo}\` to build it`]);
    }
    await client.close();
    expect(existsSync(path.join(repo, ".code-graph"))).toBe(false);
  });

  test("no graph in a repo whose path holds a space: the index command quotes it", async () => {
    const repo = path.join(scratch, "my shop");
    gitRepo(repo, SHOP);
    const client = await connect(repo);
    const result = await call(client, "code_graph_find", { query: "tax" });
    expect(result.isError).toBe(true);
    expect(texts(result)).toEqual([`no code graph of ${repo} yet; run \`code-graph index --repo '${repo}'\` to build it`]);
    await client.close();
  });

  test("a graph behind HEAD answers, with the behind line the command line prints, and is not brought forward", async () => {
    const repo = path.join(scratch, "shop");
    const first = gitRepo(repo, SHOP);
    await index(repo);
    const second = commitFiles(repo, { "src/refund.ts": "export function refund(): number {\n  return 0;\n}\n" }, "second");
    // The server's host may run in another folder: the index command names the repo the server was started on.
    const behind = `The code graph is behind: it was built from ${short(first)}, and HEAD is at ${short(second)}; \`code-graph index --repo ${repo}\` brings it to HEAD.`;
    const client = await connect(repo);
    const found = await call(client, "code_graph_find", { query: "tax" });
    expect(found.isError).toBeUndefined();
    expect(texts(found)[1]).toBe(behind);
    expect(json(found).freshness).toMatchObject({ commit: first, behind: true, target: { ref: "HEAD", commit: second } });
    const stats = await call(client, "code_graph_stats");
    expect(stats.isError).toBeUndefined();
    expect(texts(stats)[0]!.split("\n")[1]).toBe(behind);
    const db = openGraphDb(repo);
    try {
      expect(layerRow(db, MAIN_LAYER)?.commit_sha).toBe(first);
    } finally {
      db.close();
    }
    await client.close();
  });

  test("an index run between calls is seen by the next call", async () => {
    const repo = path.join(scratch, "shop");
    gitRepo(repo, SHOP);
    await index(repo);
    const client = await connect(repo);
    expect((json(await call(client, "code_graph_find", { query: "refund" })) as { hits: unknown[] }).hits).toEqual([]);
    const second = commitFiles(repo, { "src/refund.ts": "export function refund(): number {\n  return 0;\n}\n" }, "second");
    await index(repo);
    const after = await call(client, "code_graph_find", { query: "refund" });
    expect(texts(after)).toHaveLength(1);
    const answer = json(after) as { hits: { qualifiedName?: string; path: string }[]; freshness: unknown };
    expect(answer.hits[0]).toMatchObject({ qualifiedName: "refund", path: "src/refund.ts" });
    expect(answer.freshness).toMatchObject({ commit: second, behind: false });
    await client.close();
  });
});

describe("code_graph_stats and a note that holds \"; \"", () => {
  afterEach(() => {
    restoreEnv();
  });

  test("the note is one note, on a new graph and on one an older build wrote as prose", async () => {
    const repo = path.join(scratch, "shop");
    gitRepo(repo, SHOP);
    // Type-based with no TypeScript compiler, in an empty state folder: the note says, after a "; ", what installs it.
    // Installs off, so the type-based index downloads no tool.
    const emptyState = privateStateDir();
    writeFileSync(path.join(emptyState, "tools.json"), JSON.stringify({ install: false }));
    setEnv("CODE_GRAPH_STATE_DIR", emptyState);
    setEnv("PATH", path.dirname(Bun.which("git")!));
    expect(await runCli(["index", "--strategy", "type-based"], { out: () => {}, err: () => {}, cwd: repo })).toBe(0);
    const client = await connect(repo);
    const notes = async (): Promise<string[]> => texts(await call(client, "code_graph_stats"))[0]!.split("\n").filter((line) => line.startsWith("Note ("));
    const fresh = await notes();
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toStartWith("Note (actionable): ");
    expect(fresh[0]).toContain("; `code-graph tools install` installs it");
    expect(fresh[0]).toEndWith("so name-based resolution");
    // A graph an older build wrote holds each column as prose, its parts joined by "; ": each column reads as one part.
    const db = openSqlite(graphDbPath(repo), { strict: true });
    try {
      const row = db.query(`SELECT strategy_note, actionable_note FROM layers WHERE layer = '${MAIN_LAYER}'`).get() as { strategy_note: string; actionable_note: string };
      db.run(`UPDATE layers SET strategy_note = ?, actionable_note = ? WHERE layer = '${MAIN_LAYER}'`, [layerNoteText(row.strategy_note), layerNoteText(row.actionable_note)]);
    } finally {
      db.close();
    }
    expect(await notes()).toEqual(fresh);
    await client.close();
  });

  test("an older graph's prose note shows its actionable part once, and the rest once as informational", async () => {
    const repo = path.join(scratch, "shop");
    gitRepo(repo, SHOP);
    // Installs off, so the type-based index downloads no tool.
    const emptyState = privateStateDir();
    writeFileSync(path.join(emptyState, "tools.json"), JSON.stringify({ install: false }));
    setEnv("CODE_GRAPH_STATE_DIR", emptyState);
    setEnv("PATH", path.dirname(Bun.which("git")!));
    expect(await runCli(["index", "--strategy", "type-based"], { out: () => {}, err: () => {}, cwd: repo })).toBe(0);
    // An older build wrote the informational parts first, then the actionable ones, all as one prose line.
    const informational = "bash: no language tool, so name-based resolution";
    const db = openSqlite(graphDbPath(repo), { strict: true });
    let actionable: string;
    try {
      actionable = layerNoteText((db.query(`SELECT actionable_note FROM layers WHERE layer = '${MAIN_LAYER}'`).get() as { actionable_note: string }).actionable_note)!;
      db.run(`UPDATE layers SET strategy_note = ?, actionable_note = ? WHERE layer = '${MAIN_LAYER}'`, [`${informational}; ${actionable}`, actionable]);
    } finally {
      db.close();
    }
    const client = await connect(repo);
    const lines = texts(await call(client, "code_graph_stats"))[0]!.split("\n").filter((line) => line.startsWith("Note ("));
    expect(lines).toEqual([`Note (actionable): ${actionable}`, `Note (informational): ${informational}`]);
    await client.close();
  });
});

describe("code-graph mcp over stdio", () => {
  test("the command serves the tools on stdio to the SDK's stdio client, and refuses a folder in no git repo", async () => {
    globalThis.fetch = realFetch;
    const repo = path.join(scratch, "shop");
    gitRepo(repo, SHOP);
    await index(repo);
    const transport = new StdioClientTransport({ command: ensureCliBinary(), args: ["mcp", "--repo", repo], env: process.env as Record<string, string>, stderr: "pipe" });
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(transport);
    expect(client.getServerVersion()?.name).toBe("code-graph");
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(ALL_TOOLS);
    const found = await call(client, "code_graph_find", { query: "checkout" });
    expect((json(found) as { hits: unknown[] }).hits[0]).toMatchObject({ qualifiedName: "checkout", path: "src/cart.ts" });
    const bad = await call(client, "code_graph_symbol", {});
    expect(bad).toMatchObject({ isError: true, content: [{ type: "text", text: "code_graph_symbol needs name" }] });
    await client.close();

    const outside = path.join(scratch, "plain");
    const err: string[] = [];
    mkdirSync(outside);
    expect(await runCli(["mcp", "--repo", outside], { out: () => {}, err: (t) => err.push(t), cwd: scratch })).toBe(1);
    expect(err.join("\n")).toBe(`code-graph mcp: ${outside} is in no git repository; the code graph is built from a git commit`);
  });
});

describe("a GraphSession a host mounts in its own process", () => {
  type Hits = { hits: { qualifiedName?: string; path: string }[]; freshness: { commit: string } };
  type Cards = { cards: { symbol: { qualifiedName: string; path: string } }[] };
  const TASK_LAYER = "task:levy";
  /** SHOP with tax renamed to levy: a second commit, built only into TASK_LAYER. */
  const LEVY = {
    "src/shop.ts": SHOP["src/shop.ts"].replaceAll("tax(", "levy("),
    "tests/shop.test.ts": SHOP["tests/shop.test.ts"].replaceAll("tax", "levy"),
  };
  const names = (answer: Hits): (string | undefined)[] => answer.hits.map((h) => h.qualifiedName);

  /** The shop repo with its base layer at the first commit and TASK_LAYER at the second, in one graph.db. */
  async function twoLayers(): Promise<{ repo: string; first: string; second: string }> {
    const repo = path.join(scratch, "shop");
    const first = gitRepo(repo, SHOP);
    await index(repo);
    const second = commitFiles(repo, LEVY, "levy");
    const db = openGraphDb(repo);
    try {
      await buildLayer(db, repo, second, TASK_LAYER, { strategy: "name-based" });
    } finally {
      db.close();
    }
    return { repo, first, second };
  }

  test("given a layer, code_graph_find and code_graph_symbol answer from that layer only", async () => {
    const { repo, first, second } = await twoLayers();
    const task = new GraphSession(repo, { layer: TASK_LAYER });
    const found = json(await task.call("code_graph_find", { query: "levy" })) as Hits;
    expect(found.hits[0]).toMatchObject({ qualifiedName: "levy", path: "src/shop.ts" });
    expect(found.freshness.commit).toBe(second);
    expect(names(json(await task.call("code_graph_find", { query: "tax" })) as Hits)).not.toContain("tax");
    const card = json(await task.call("code_graph_symbol", { name: "levy" })) as Cards;
    expect(card.cards.map((c) => c.symbol.qualifiedName)).toEqual(["levy"]);
    expect((json(await task.call("code_graph_symbol", { name: "tax" })) as Cards).cards).toEqual([]);

    // The same database, base layer: the first commit's names only.
    const base = new GraphSession(repo);
    const baseFound = json(await base.call("code_graph_find", { query: "tax" })) as Hits;
    expect(baseFound.hits[0]).toMatchObject({ qualifiedName: "tax", path: "src/shop.ts" });
    expect(baseFound.freshness.commit).toBe(first);
    expect(names(json(await base.call("code_graph_find", { query: "levy" })) as Hits)).not.toContain("levy");
    expect((json(await base.call("code_graph_symbol", { name: "levy" })) as Cards).cards).toEqual([]);
    expect((json(await base.call("code_graph_symbol", { name: "tax" })) as Cards).cards.map((c) => c.symbol.qualifiedName)).toEqual(["tax"]);
  });

  test("given a layer, code_graph_stats counts calls and languages from that layer, not the base", async () => {
    const repo = path.join(scratch, "one");
    gitRepo(repo, { "src/one.ts": "export function one(): number {\n  return 1;\n}\n" });
    await index(repo);
    const second = commitFiles(repo, { "src/two.py": "def two():\n    return len([1])\n\n\ndef three():\n    return two() + two()\n" }, "python");
    const db = openGraphDb(repo);
    try {
      await buildLayer(db, repo, second, TASK_LAYER, { strategy: "name-based" });
    } finally {
      db.close();
    }
    const statsText = async (session: GraphSession): Promise<string> => texts(await session.call("code_graph_stats", {}))[0]!;
    const callsLine = (text: string): string => text.split("\n").find((line) => line.startsWith("calls written:"))!;
    const languagesLine = (text: string): string => text.split("\n").find((line) => line.startsWith("Languages:"))!;

    const base = await statsText(new GraphSession(repo));
    expect(callsLine(base)).toStartWith("calls written: 0 ");
    expect(languagesLine(base)).toBe("Languages: TypeScript 1.");

    const task = await statsText(new GraphSession(repo, { layer: TASK_LAYER }));
    expect(task).toContain(`Built from ${second}`);
    expect(callsLine(task)).toStartWith("calls written: 3 ");
    expect(languagesLine(task)).toContain("Python 1");
    expect(languagesLine(task)).toContain("TypeScript 1");
  });

  test("given a layer the graph does not hold, a call is an error that names the layer and the file", async () => {
    const repo = path.join(scratch, "shop");
    gitRepo(repo, SHOP);
    await index(repo);
    const result = await new GraphSession(repo, { layer: "task:none" }).call("code_graph_find", { query: "tax" });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe(`no layer "task:none" in the code graph at ${graphDbPath(repo)}; name a layer the graph holds`);
  });

  test("given a database path, it reads that file, not the repo's .code-graph/graph.db", async () => {
    const repo = path.join(scratch, "shop");
    gitRepo(repo, SHOP);
    await index(repo);
    // Another repo's graph, built where it lives, read for the shop repo.
    const other = path.join(scratch, "other");
    const otherCommit = gitRepo(other, { "src/refund.ts": "export function refund(): number {\n  return 0;\n}\n" });
    await index(other);
    const file = graphDbPath(other);
    const before = fileHash(file);
    const session = new GraphSession(repo, { db: file });
    const found = json(await session.call("code_graph_find", { query: "refund" })) as Hits;
    expect(found.hits[0]).toMatchObject({ qualifiedName: "refund", path: "src/refund.ts" });
    expect(found.freshness.commit).toBe(otherCommit);
    expect(names(json(await session.call("code_graph_find", { query: "tax" })) as Hits)).not.toContain("tax");
    expect(session.listTools().map((t) => t.name)).toEqual(ALL_TOOLS);
    expect(fileHash(file)).toBe(before);

    // A repo with no graph of its own reads the named file just the same.
    const bare = path.join(scratch, "bare");
    gitRepo(bare, SHOP);
    const bareFound = json(await new GraphSession(bare, { db: file }).call("code_graph_find", { query: "refund" })) as Hits;
    expect(bareFound.hits[0]).toMatchObject({ qualifiedName: "refund" });
    expect(existsSync(graphDbPath(bare))).toBe(false);
  });

  test("given a database path where there is none, a call is an error that names the path", async () => {
    const repo = path.join(scratch, "shop");
    gitRepo(repo, SHOP);
    await index(repo);
    const missing = path.join(scratch, "nowhere", "graph.db");
    const result = await new GraphSession(repo, { db: missing }).call("code_graph_find", { query: "tax" });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toStartWith(`no code graph at ${missing}`);
    expect(existsSync(missing)).toBe(false);
  });

  test("given an open database and a layer, it answers from them and leaves the database open", async () => {
    const { repo, second } = await twoLayers();
    const db = openSqlite(graphDbPath(repo), { readwrite: true, create: false, strict: true });
    try {
      const session = new GraphSession(repo, { db, layer: TASK_LAYER });
      expect(session.listTools().map((t) => t.name)).toEqual(ALL_TOOLS);
      const found = json(await session.call("code_graph_find", { query: "levy" })) as Hits;
      expect(found.hits[0]).toMatchObject({ qualifiedName: "levy" });
      expect(found.freshness.commit).toBe(second);
      expect((json(await session.call("code_graph_symbol", { name: "tax" })) as Cards).cards).toEqual([]);
      // Still open: the host's own query runs after the session's calls.
      expect(layerRow(db, TASK_LAYER)?.commit_sha).toBe(second);
    } finally {
      db.close();
    }
  });

  test("a host imports it from @trustmybot/code-graph/mcp, through package.json's exports, and it lists the tools code-graph mcp serves", async () => {
    const packageJson = JSON.parse(readFileSync(path.join(import.meta.dir, "..", "..", "..", "package.json"), "utf8")) as { name: string; exports: Record<string, Record<string, string>> };
    // Bun reads the TypeScript entries; Node reads their bundles in dist/ (`bun run build:package`).
    expect(packageJson.exports["./mcp"]).toEqual({ types: "./src/mcp/index.ts", bun: "./src/mcp/index.ts", default: "./dist/mcp/index.js" });
    expect(packageJson.exports["."]).toEqual({ types: "./src/index.ts", bun: "./src/index.ts", default: "./dist/index.js" });
    // Resolved by the package's own name, as a host that installed it resolves it.
    const specifier = `${packageJson.name}/mcp`;
    expect(Bun.resolveSync(specifier, import.meta.dir)).toBe(path.join(import.meta.dir, "..", "..", "..", "src", "mcp", "index.ts"));
    const hosted = (await import(specifier)) as { GraphSession: typeof GraphSession };
    expect(typeof hosted.GraphSession).toBe("function");
    expect(hosted.GraphSession).toBe(GraphSession);

    const repo = path.join(scratch, "shop");
    gitRepo(repo, SHOP);
    await index(repo);
    const session = new hosted.GraphSession(repo);
    const client = await connect(repo);
    try {
      // The SDK v1 client types schema properties as object, no JsonValue, so the two lists compare as values.
      expect<unknown>(session.listTools()).toEqual((await client.listTools()).tools);
      expect(session.listTools().map((t) => t.name)).toEqual(ALL_TOOLS);
    } finally {
      await client.close();
    }
  });

  describe("given freshness: false, it leaves out the freshness lines and nothing else", () => {
    const FRESHNESS_STARTS = ["Code graph of ", "The code graph is behind: ", "The code graph was built by another version of code-graph's reader"];
    /** The shop repo's graph, behind HEAD or built by another reader version, and the line that says so. */
    const STALE: Record<string, (repo: string) => Promise<string>> = {
      "behind HEAD": async (repo) => {
        const first = gitRepo(repo, SHOP);
        await index(repo);
        const second = commitFiles(repo, { "src/refund.ts": "export function refund(): number {\n  return 0;\n}\n" }, "second");
        return `The code graph is behind: it was built from ${short(first)}, and HEAD is at ${short(second)}; \`code-graph index --repo ${repo}\` brings it to HEAD.`;
      },
      "built by another reader version": async (repo) => {
        gitRepo(repo, SHOP);
        await index(repo);
        const db = openSqlite(graphDbPath(repo), { readwrite: true, create: false, strict: true });
        try {
          db.run("UPDATE layers SET extractor = extractor - 1");
        } finally {
          db.close();
        }
        return `The code graph was built by another version of code-graph's reader of the code; \`code-graph index --repo ${repo}\` builds it again.`;
      },
    };
    const freshnessLines = (result: CallToolResult): string[] => texts(result).flatMap((text) => text.split("\n")).filter((line) => FRESHNESS_STARTS.some((start) => line.startsWith(start)));

    for (const [graph, make] of Object.entries(STALE)) {
      test(`on a graph ${graph}, a text answer and a JSON answer`, async () => {
        const repo = path.join(scratch, "shop");
        const staleLine = await make(repo);
        const session = new GraphSession(repo);
        const client = await connect(repo);
        try {
          // A text answer: with the lines, the "Code graph of" line and the stale one come first.
          const statsWith = await session.call("code_graph_stats", {});
          expect(statsWith).toEqual(await session.call("code_graph_stats", {}, { freshness: true }));
          expect(statsWith).toEqual(await call(client, "code_graph_stats"));
          const [head, stale, ...rest] = texts(statsWith)[0]!.split("\n");
          expect(head).toStartWith(FRESHNESS_STARTS[0]!);
          expect(stale).toBe(staleLine);
          const statsWithout = await session.call("code_graph_stats", {}, { freshness: false });
          expect(freshnessLines(statsWithout)).toEqual([]);
          expect(statsWithout).toEqual({ ...statsWith, content: [{ type: "text", text: rest.join("\n") }] });

          // A JSON answer: with the lines, the stale one follows the JSON; the JSON's own freshness fields stay without it.
          const foundWith = await session.call("code_graph_find", { query: "tax" });
          expect(foundWith).toEqual(await session.call("code_graph_find", { query: "tax" }, { freshness: true }));
          expect(foundWith).toEqual(await call(client, "code_graph_find", { query: "tax" }));
          expect(texts(foundWith)).toHaveLength(2);
          expect(texts(foundWith)[1]).toBe(staleLine);
          const foundWithout = await session.call("code_graph_find", { query: "tax" }, { freshness: false });
          expect(freshnessLines(foundWithout)).toEqual([]);
          expect(foundWithout).toEqual({ ...foundWith, content: [foundWith.content[0]!] });
          expect(json(foundWithout)).toHaveProperty("freshness");
          expect(json(foundWithout)).toHaveProperty("untrusted");
        } finally {
          await client.close();
        }
      });
    }
  });

  test("with no database or layer given, it lists and answers as code-graph mcp does", async () => {
    const repo = path.join(scratch, "shop");
    const first = gitRepo(repo, SHOP);
    await index(repo);
    const session = new GraphSession(repo);
    const client = await connect(repo);
    try {
      // The SDK v1 client types schema properties as object, no JsonValue, so the two lists compare as values.
      expect<unknown>(session.listTools()).toEqual((await client.listTools()).tools);
      expect(session.listTools().map((t) => t.name)).toEqual(ALL_TOOLS);
      // A host serving read tools only filters on readOnlyHint: every tool listed carries it but
      // code_graph_diff, which writes diff layers to graph.db, so such a host leaves it out.
      for (const tool of session.listTools()) expect(tool.annotations?.readOnlyHint).toBe(tool.name !== "code_graph_diff");
      expect(session.listTools().filter((t) => t.annotations?.readOnlyHint).map((t) => t.name)).toEqual(ALL_TOOLS.filter((name) => name !== "code_graph_diff"));
      const direct = await session.call("code_graph_find", { query: "tax" });
      expect(direct).toEqual(await call(client, "code_graph_find", { query: "tax" }));
      expect((json(direct) as Hits).freshness.commit).toBe(first);
    } finally {
      await client.close();
    }
  });
});
