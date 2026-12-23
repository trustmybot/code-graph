// `symbol <name>` for a name the project calls but never defines, such as a runtime or library
// function: the answer has no card but a callsTo block listing the calling symbols, grouped by call
// state with a count per state and capped like a card's lists. A name a project symbol defines keeps
// its cards. The lookup, the command line and the MCP tool give the same answer.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureCliBinary } from "./native/cli-binary.ts";
import { openGraphDb, type CallsTo, lookupSymbol } from "../../src/index.ts";
import { CARD_LIST_MAX } from "./helpers/lookups.ts";
import { createServer } from "../../src/mcp/index.ts";
import { gitRepo } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";

setDefaultTimeout(30_000);

const MANY = CARD_LIST_MAX + 5;

const FIXTURE: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/hash.ts": [
    'import { createHash } from "node:crypto";',
    "export function digest(text: string): string {",
    '  return createHash("sha1").update(text).digest("hex");',
    "}",
    "export function fingerprint(text: string): string {",
    '  return createHash("md5").update(text).digest("hex");',
    "}",
    "",
  ].join("\n"),
  "src/shout.ts": ["export function shout(text: string): void {", "  console.log(text);", "}", ""].join("\n"),
  // More callers of one undefined name than a list holds.
  "src/report.ts": ["declare const sink: any;", ...Array.from({ length: MANY }, (_, i) => `export function step${i}() { return sink.report(${i}); }`), ""].join("\n"),
  "src/shop.ts": ["export function total(prices: number[]): number {", "  return prices.length;", "}", "export function checkout(): number {", "  return total([1, 2]);", "}", ""].join("\n"),
};

let scratch: string;
let repo: string;
let db: Database;

async function cg(args: string[]): Promise<{ code: number; out: string; err: string }> {
  // The code-graph binary of rust/cli, which replaced src/cli.
  const run = Bun.spawnSync([ensureCliBinary(), ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode ?? 1, out: run.stdout.toString(), err: run.stderr.toString() };
}

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-external-callees-")));
  repo = path.join(scratch, "repo");
  gitRepo(repo, FIXTURE);
  const built = await cg(["index", "--strategy", "name-based"]);
  expect(built.err).toBe("");
  expect(built.code).toBe(0);
  db = openGraphDb(repo);
});

afterAll(() => {
  db?.close();
  rmSync(scratch, { recursive: true, force: true });
});

const callerNames = (calls: CallsTo): string[] => calls.states.flatMap((s) => s.callers.map((c) => c.qualifiedName));

describe("lookupSymbol for a name the project never defines", () => {
  test("createHash: no cards, and a callsTo block listing both callers with file and line", () => {
    const answer = lookupSymbol(db, MAIN_LAYER, "createHash");
    expect(answer.cards).toEqual([]);
    expect(answer.more).toBe(0);
    expect(answer.nearest).toBeUndefined();
    const calls = answer.callsTo!;
    expect(calls).toBeDefined();
    expect(calls.name).toBe("createHash");
    expect(calls.total).toBe(2);
    const sites = calls.states.flatMap((s) => s.callers.map((c) => ({ qualifiedName: c.qualifiedName, path: c.path, lines: c.lines })));
    expect(sites).toEqual([
      { qualifiedName: "digest", path: "src/hash.ts", lines: [3] },
      { qualifiedName: "fingerprint", path: "src/hash.ts", lines: [6] },
    ]);
  });

  test("the callers are grouped by call state, with a count per state that adds to the total", () => {
    const calls = lookupSymbol(db, MAIN_LAYER, "createHash").callsTo!;
    expect(calls.byState).toEqual({ external: 2 });
    expect(calls.states.map((s) => [s.state, s.count, s.more])).toEqual([["external", 2, 0]]);
    const report = lookupSymbol(db, MAIN_LAYER, "report").callsTo!;
    const counted = Object.values(report.byState).reduce((a, b) => a + b, 0);
    expect(counted).toBe(report.total);
    expect(report.states.map((s) => s.state)).toEqual(Object.keys(report.byState));
  });

  test("a list longer than the cap keeps the cap and says how many more", () => {
    const calls = lookupSymbol(db, MAIN_LAYER, "report").callsTo!;
    expect(calls.total).toBe(MANY);
    expect(calls.states).toHaveLength(1);
    const [state] = calls.states;
    expect(state!.count).toBe(MANY);
    expect(state!.callers).toHaveLength(CARD_LIST_MAX);
    expect(state!.more).toBe(MANY - CARD_LIST_MAX);
  });

  test("a member call matches as receiver.member, as the edge stores it, and by the member's name alone", () => {
    expect(callerNames(lookupSymbol(db, MAIN_LAYER, "console.log").callsTo!)).toEqual(["shout"]);
    expect(callerNames(lookupSymbol(db, MAIN_LAYER, "log").callsTo!)).toEqual(["shout"]);
    expect(lookupSymbol(db, MAIN_LAYER, "other.log").callsTo).toBeUndefined();
    expect(lookupSymbol(db, MAIN_LAYER, "sink.report").callsTo!.total).toBe(MANY);
  });

  test("the match is exact and case-sensitive; a name nothing calls still gives the nearest names", () => {
    expect(lookupSymbol(db, MAIN_LAYER, "createhash").callsTo).toBeUndefined();
    const miss = lookupSymbol(db, MAIN_LAYER, "totl");
    expect(miss.callsTo).toBeUndefined();
    expect((miss.nearest ?? []).map((n) => n.qualifiedName)).toContain("total");
  });

  test("a name a project symbol defines returns its cards as before, with no callsTo", () => {
    const answer = lookupSymbol(db, MAIN_LAYER, "total");
    expect(answer.cards).toHaveLength(1);
    expect(answer.cards[0]!.callers.map((c) => c.qualifiedName)).toEqual(["checkout"]);
    expect(Object.keys(answer).sort()).toEqual(["cards", "more"]);
    // With a path naming another file, the name is still defined: no callsTo.
    const elsewhere = lookupSymbol(db, MAIN_LAYER, "total", "src/hash.ts");
    expect(elsewhere.cards).toEqual([]);
    expect(elsewhere.callsTo).toBeUndefined();
  });
});

describe("the readers", () => {
  test("`code-graph symbol createHash` prints the callers by state", async () => {
    const run = await cg(["symbol", "createHash"]);
    expect(run.code).toBe(0);
    expect(run.out).toContain("No symbol createHash is defined; the project calls it 2 times (external 2):");
    expect(run.out).toContain("  external (2):");
    expect(run.out).toContain("    digest  src/hash.ts:3");
    expect(run.out).toContain("    fingerprint  src/hash.ts:6");
    expect(run.out).not.toContain("No such symbol or file.");
    const capped = await cg(["symbol", "report"]);
    expect(capped.out).toContain(`    …and ${MANY - CARD_LIST_MAX} more`);
  });

  test("`code-graph symbol createHash --json` gives the callsTo block", async () => {
    const json = JSON.parse((await cg(["symbol", "createHash", "--json"])).out) as { cards: unknown[]; callsTo: CallsTo };
    expect(json.cards).toEqual([]);
    expect(json.callsTo).toMatchObject({ name: "createHash", total: 2, byState: { external: 2 } });
  });

  test("the MCP tool code_graph_symbol returns callsTo in its JSON, and says so in its description", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(repo).connect(serverSide);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientSide);
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === "code_graph_symbol")!;
      expect(tool.description).toContain("callsTo");
      const result = (await client.callTool({ name: "code_graph_symbol", arguments: { name: "createHash" } })) as CallToolResult;
      expect(result.isError).toBeUndefined();
      const first = result.content[0]!;
      const answer = JSON.parse(first.type === "text" ? first.text : "{}") as { cards: unknown[]; callsTo: CallsTo };
      expect(answer.cards).toEqual([]);
      expect(answer.callsTo.total).toBe(2);
      expect(callerNames(answer.callsTo)).toEqual(["digest", "fingerprint"]);
    } finally {
      await client.close();
    }
  });
});
