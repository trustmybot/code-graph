// Inputs renamed to standard terms (rust/cli/src/old_names.rs): a call, a command or a library
// option with an old name answers as with the new one, both together are refused, and no schema,
// usage text or description names an old one. What an earlier code-graph left on disk, a graph file
// and an exported knowledge file (tests/fixtures/old-names, written before the rename), reads as it is.
// The fields renamed in the package's answers (src/native/old-answer-fields.ts) are read by the old
// names too, and show in no serialized answer.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { type Actor, type Area, areaEdges, find, impact, listAreas, lookupSymbol, openGraphDb, projectMap, scope, symbolCard, upsertArea } from "../../src/index.ts";
import { OLD_ANSWER_FIELDS } from "../../src/native/old-answer-fields.ts";
import { gitRepo, RECORD_IGNORE } from "../lib/project.ts";
import { ensureCliBinary } from "./native/cli-binary.ts";
import { runCli } from "./rust-cli.ts";

setDefaultTimeout(60_000);

const OLD_FILES = path.resolve(import.meta.dir, "..", "fixtures", "old-names");
const OLD_KNOWLEDGE = path.join(OLD_FILES, "knowledge.json");
const LAYER = "checkout:main";
const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
/** The commit the old graph was built at: these files, at this time. */
const COMMIT = "08aa0b844dd78a11144598d8f27fcf2ea96af92a";
const COMMIT_DATE = "2026-01-01T00:00:00Z";
const lines = (...l: string[]) => [...l, ""].join("\n");
const FILES = {
  ".gitignore": RECORD_IGNORE,
  "src/shop.ts": lines(
    "type Named = { label: string };",
    "",
    "export type Pricer = Named & { price(): number };",
    "",
    "export class Sale implements Pricer {",
    '  label = "sale";',
    "",
    "  price(): number {",
    "    return 1;",
    "  }",
    "}",
    "",
    "export function total(pricer: Pricer): number {",
    "  return pricer.price();",
    "}",
  ),
  "src/cart.ts": lines('import { Sale, total } from "./shop.ts";', "", "export function pay(): number {", "  return total(new Sale());", "}"),
  "tests/shop.test.ts": lines('import { Sale, total } from "../src/shop.ts";', "", "export function totalTest(): number {", "  return total(new Sale());", "}"),
};

let repo: string;
let graphFile: string;
let client: Client;

function projectAtOldCommit(): string {
  const saved = { GIT_AUTHOR_DATE: process.env.GIT_AUTHOR_DATE, GIT_COMMITTER_DATE: process.env.GIT_COMMITTER_DATE };
  Object.assign(process.env, { GIT_AUTHOR_DATE: COMMIT_DATE, GIT_COMMITTER_DATE: COMMIT_DATE });
  try {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-old-names-")));
    expect(gitRepo(dir, FILES)).toBe(COMMIT);
    return dir;
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

beforeAll(async () => {
  repo = projectAtOldCommit();
  graphFile = path.join(repo, ".code-graph", "graph.db");
  mkdirSync(path.dirname(graphFile));
  writeFileSync(graphFile, gunzipSync(readFileSync(path.join(OLD_FILES, "graph.db.gz"))));
  client = new Client({ name: "old-names", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: ensureCliBinary(), args: ["mcp", "--repo", repo], stderr: "ignore" }));
});

afterAll(async () => {
  await client.close();
  rmSync(repo, { recursive: true, force: true });
});

async function cg(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { cwd: repo, out: (text) => out.push(text), err: (text) => err.push(text) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

async function tool(name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; text: string }> {
  const reply = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: reply.isError, text: reply.content[0]!.text };
}

function onGraph<T>(work: (db: ReturnType<typeof openGraphDb>) => T): T {
  const db = openGraphDb(repo);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

describe("a graph an earlier code-graph built", () => {
  test("answers with no rebuild, its possible callers, areas and types of code under the new names", async () => {
    const layer = () => onGraph((db) => db.query("SELECT commit_sha, extractor, built_at FROM layers").all());
    const before = layer();
    const { out, code } = await cg("impact", "Sale.price", "--include-possible", "--json");
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({
      callers: [],
      possibleCallers: [{ qualifiedName: "total", label: "possible, 1 of 1" }, { qualifiedName: "pay", label: "possible" }],
      possibleTests: [{ test: "tests/shop.test.ts" }],
      freshness: { commit: COMMIT, behind: false },
    });
    const found = JSON.parse((await tool("code_graph_find", { query: "tests/shop.test.ts" })).text) as { hits: Record<string, unknown>[] };
    expect(found.hits[0]).toMatchObject({ kind: "file", codeType: "test" });
    const areas = JSON.parse((await tool("code_graph_area_list", {})).text) as { areas: Record<string, unknown>[] };
    expect(areas.areas.find((area) => area.name === "billing")).toMatchObject({ symbols: [{ path: "src/cart.ts", name: "pay" }], placed: 1 });
    expect(layer()).toEqual(before);
    expect(before).toMatchObject([{ commit_sha: COMMIT }]);
  });
});

describe("an old input name", () => {
  test.each([
    ["code_graph_edges", { from_lane: "test" }, { from_code_type: "test" }],
    ["code_graph_edges", { to_lane: "product" }, { to_code_type: "product" }],
    ["code_graph_edges", { from: "cart", to: "billing", from_lane: "product", to_lane: "product" }, { from: "cart", to: "billing", from_code_type: "product", to_code_type: "product" }],
    ["code_graph_impact", { name: "Sale.price", may: true }, { name: "Sale.price", include_possible: true }],
    ["code_graph_impact", { name: "Sale.price", may: false }, { name: "Sale.price", include_possible: false }],
  ])("in an MCP call, %s %j answers as %j", async (name, old, renamed) => {
    const answer = await tool(name, old);
    expect(answer.isError).toBeUndefined();
    expect(answer).toEqual(await tool(name, renamed));
  });

  test.each([
    [["edges", "--from-lane", "test"], ["edges", "--from-code-type", "test"]],
    [["edges", "--to-lane=product"], ["edges", "--to-code-type=product"]],
    [["impact", "Sale.price", "--may"], ["impact", "Sale.price", "--include-possible"]],
  ])("in a command, %j prints what %j does", async (old, renamed) => {
    for (const json of [[], ["--json"]]) {
      const run = await cg(...old, ...json);
      expect(run).toMatchObject({ code: 0, err: "" });
      expect(run).toEqual(await cg(...renamed, ...json));
    }
    expect((await cg(...old)).out).not.toBe((await cg(...old.slice(0, old[0] === "impact" ? 2 : 1))).out);
  });

  test("in a library option answers as the new one", () => {
    onGraph((db) => {
      expect(areaEdges(db, LAYER, { fromLane: "test" })).toEqual(areaEdges(db, LAYER, { fromCodeType: "test" }));
      expect(areaEdges(db, LAYER, { toLane: "product" })).toEqual(areaEdges(db, LAYER, { toCodeType: "product" }));
      const possible = impact(db, LAYER, "Sale.price", { includePossible: true });
      expect(impact(db, LAYER, "Sale.price", { may: true })).toEqual(possible);
      expect(possible).toHaveProperty("possibleTotal", 2);
      const area = { name: "checkout", purpose: "Paying.", include: [], exclude: [] };
      const symbols = [{ path: "src/cart.ts", qualifiedName: "pay" }];
      expect(upsertArea(db, PLANNER, { ...area, placements: symbols }, COMMIT)).toHaveProperty("area.symbols", listAreas(db).find((held) => held.name === "billing")!.symbols);
    });
  });

  test("is looked for in no null options, which answer as none given", () => {
    onGraph((db) => {
      expect(areaEdges(db, LAYER, null as never)).toEqual(areaEdges(db, LAYER));
      expect(impact(db, LAYER, "Sale.price", null as never)).toEqual(impact(db, LAYER, "Sale.price"));
    });
  });

  test("given with the new one is refused, naming both", async () => {
    const both = (renamed: string, old: string) => `${renamed} and ${old} are the same input, ${old} being its old name; give ${renamed} alone`;
    for (const [name, renamed, old, value] of [
      ["code_graph_edges", "from_code_type", "from_lane", "test"],
      ["code_graph_edges", "to_code_type", "to_lane", "test"],
      ["code_graph_impact", "include_possible", "may", true],
    ] as const) {
      expect(await tool(name, { ...(name === "code_graph_impact" ? { name: "total" } : {}), [renamed]: value, [old]: value })).toEqual({ isError: true, text: both(renamed, old) });
    }
    for (const [args, renamed, old] of [
      [["edges", "--from-code-type", "test", "--from-lane", "test"], "--from-code-type", "--from-lane"],
      [["edges", "--to-lane", "test", "--to-code-type", "test"], "--to-code-type", "--to-lane"],
      [["impact", "total", "--may", "--include-possible"], "--include-possible", "--may"],
    ] as const) {
      const run = await cg(...args);
      expect(run.code).not.toBe(0);
      expect(run.err).toContain(both(renamed, old));
    }
    onGraph((db) => {
      expect(() => areaEdges(db, LAYER, { fromCodeType: "test", fromLane: "test" })).toThrow(both("fromCodeType", "fromLane"));
      expect(() => impact(db, LAYER, "total", { includePossible: true, may: true })).toThrow(both("includePossible", "may"));
      expect(() => upsertArea(db, PLANNER, { name: "x", purpose: "x", include: [], exclude: [], symbols: [], placements: [] }, COMMIT)).toThrow(both("symbols", "placements"));
    });
  });

  test("is in no schema, description or usage text", async () => {
    const { tools } = await client.listTools();
    expect(tools.flatMap((t) => Object.keys(t.inputSchema.properties ?? {})).filter((name) => /lane|^may$|placement/.test(name))).toEqual([]);
    const OLD_WORDS = /\blanes?\b|_lane|\bmay edges?\b|\bmay callers?\b|\bmay[A-Z]|\bplacements?\b/i;
    expect(JSON.stringify(tools)).not.toMatch(OLD_WORDS);
    const commands = [...(await cg("--help")).out.matchAll(/^ {2}([a-z-]+) {2,}/gm)].map((match) => match[1]!);
    expect(commands).toEqual(expect.arrayContaining(["impact", "edges", "area", "diff"]));
    for (const command of commands) {
      const { out } = await cg(command, "--help");
      expect(out).toContain("Usage:");
      expect(out).not.toMatch(OLD_WORDS);
      expect(out).not.toMatch(/--may\b/);
    }
  });
});

describe("an old answer field", () => {
  type Held = Record<string, unknown>;
  const PLACED = [{ path: "src/cart.ts", qualifiedName: "pay" }];
  const CARD_LISTS = [["possibleCallers", "mayCallers"], ["possibleCallees", "mayCallees"]] as const;

  function answersOf(db: ReturnType<typeof openGraphDb>) {
    const written = upsertArea(db, PLANNER, { name: "billing", purpose: "Paying.", include: [], exclude: [], symbols: PLACED }, COMMIT);
    if ("reason" in written) throw new Error(written.reason);
    const row = db.query("SELECT * FROM symbols WHERE layer = ? AND qualified_name = 'Sale.price'").get(LAYER) as Parameters<typeof symbolCard>[2];
    return {
      listAreas: listAreas(db),
      upsertArea: written,
      find: [...find(db, LAYER, "total"), ...find(db, LAYER, "tests/shop.test.ts")],
      projectMap: projectMap(db, LAYER, { path: "tests", depth: 1 }),
      scope: scope(db, LAYER, { objective: "total", anchors: ["src/shop.ts"] }),
      symbolCard: symbolCard(db, LAYER, row),
      lookupSymbol: lookupSymbol(db, LAYER, "total"),
      impact: impact(db, LAYER, "Sale.price", { includePossible: true }),
      areaEdges: areaEdges(db, LAYER, { fromCodeType: "test", toCodeType: "product" }),
    } satisfies Record<keyof typeof OLD_ANSWER_FIELDS, unknown>;
  }

  test("holds what its new name holds, in every answer that has one", () => {
    const answers = onGraph(answersOf);
    const same = (holders: readonly unknown[], names: readonly (readonly [renamed: string, old: string])[]) => {
      expect(holders.length).toBeGreaterThan(0);
      for (const holder of holders as Held[]) {
        for (const [renamed, old] of names) {
          expect(holder[renamed]).toBeDefined();
          expect(holder[old]).toEqual(holder[renamed]);
        }
      }
    };
    const codeType = [["codeType", "lane"]] as const;
    same(answers.listAreas, [["symbols", "placements"]]);
    same([answers.upsertArea.area], [["symbols", "placements"]]);
    for (const kind of ["symbol", "file"]) same(answers.find.filter((hit) => hit.kind === kind), codeType);
    same(answers.projectMap.dirs.flatMap((dir) => dir.files ?? []), codeType);
    same(answers.scope.files, codeType);
    same(answers.scope.tests, codeType);
    for (const cards of [[answers.symbolCard], answers.lookupSymbol.cards]) {
      same(cards, [...codeType, ...CARD_LISTS]);
      same(cards.map((card) => card.more), CARD_LISTS);
    }
    same([answers.impact], ["Callers", "Total", "More", "Tests", "TestTotal", "TestMore"].map((end) => [`possible${end}`, `may${end}`] as const));
    same([answers.areaEdges], [["fromCodeType", "fromLane"], ["toCodeType", "toLane"]]);

    expect(answers.symbolCard.mayCallers).toMatchObject([{ qualifiedName: "total" }]);
    expect(answers.impact).toHaveProperty("mayTotal", 2);
    expect(answers.areaEdges).toMatchObject({ fromLane: "test", toLane: "product" });
  });

  test("is absent where its new name is", () => {
    onGraph((db) => {
      expect("mayCallers" in impact(db, LAYER, "Sale.price")).toBe(false);
      expect("fromLane" in areaEdges(db, LAYER)).toBe(false);
      expect(find(db, LAYER, "src").filter((hit) => hit.kind === "dir" && "lane" in hit)).toEqual([]);
    });
  });

  test("is in no serialized answer, and only an area's placements are listed and copied", () => {
    const answers = onGraph(answersOf);
    const old = [...new Set(Object.values(OLD_ANSWER_FIELDS).flatMap((places) => Object.values(places).flatMap((names) => Object.values(names) as string[])))];
    expect(old.sort()).toEqual(["fromLane", "lane", "mayCallees", "mayCallers", "mayMore", "mayTestMore", "mayTestTotal", "mayTests", "mayTotal", "placements", "toLane"]);
    for (const answer of Object.values(answers)) {
      const text = JSON.stringify(answer);
      expect(old.filter((name) => text.includes(`"${name}"`))).toEqual([]);
    }
    const { listAreas: areas, upsertArea: written, ...others } = answers;
    for (const answer of Object.values(others)) expect(answer as unknown).toEqual(JSON.parse(JSON.stringify(answer)));
    for (const area of [...areas, written.area]) {
      expect(Object.keys(area).filter((name) => old.includes(name))).toEqual(["placements"]);
      expect(Object.keys(JSON.parse(JSON.stringify({ ...area })) as Held)).toEqual(Object.keys(area).filter((name) => name !== "placements"));
    }
    expect(JSON.stringify(written.area.placements)).toBe(JSON.stringify(written.area.symbols));
  });

  test("is read as tmb read an area before the rename", () => {
    const withWordsApart = (area: Area) => ({ ...area, purpose: area.purpose.trim(), askedAs: "" });
    const areaAnswer = (stored: Area) => {
      const area = withWordsApart(stored);
      const placements = area.placements.map((p) => ({ path: p.path, name: p.qualifiedName, ...(p.present ? {} : { gone: true as const }) }));
      return { ...area, placements, placed: placements.length };
    };
    const copied = ({ name, purpose, parent, include, exclude, placements }: Area) => ({ name, purpose, include, exclude, parent: parent ?? undefined, placements: placements.map(({ path, qualifiedName }) => ({ path, qualifiedName })) });
    onGraph((db) => {
      const written = answersOf(db).upsertArea.area;
      expect(areaAnswer(written)).toMatchObject({ name: "billing", placements: [{ path: "src/cart.ts", name: "pay" }], placed: 1 });
      expect(listAreas(db).map(areaAnswer).find((area) => area.name === "billing")).toEqual(areaAnswer(written));
      expect(upsertArea(db, PLANNER, copied(written), COMMIT)).toHaveProperty("area.symbols", written.symbols);
    });
  });

  test("goes back into upsertArea with the area it came with, and what the caller sets under either name is written", () => {
    onGraph((db) => {
      const { area } = answersOf(db).upsertArea;
      const sale = [{ path: "src/shop.ts", qualifiedName: "Sale" }];
      const symbolsOf = (input: object) => {
        const result = upsertArea(db, PLANNER, { ...area, parent: undefined, ...input }, COMMIT);
        return "reason" in result ? result.reason : result.area.symbols.map(({ qualifiedName }) => qualifiedName);
      };
      expect(symbolsOf({ placements: sale })).toEqual(["Sale"]);
      expect(symbolsOf({})).toEqual(["pay"]);
      expect(symbolsOf({ symbols: sale })).toEqual(["Sale"]);
    });
  });
});

test("a knowledge file an earlier code-graph exported is imported, and exported again byte for byte", async () => {
  const fresh = projectAtOldCommit();
  try {
    const inFresh = async (...args: string[]) => {
      const err: string[] = [];
      expect(await runCli(args, { cwd: fresh, out: () => {}, err: (text) => err.push(text) })).toBe(0);
      expect(err).toEqual([]);
    };
    await inFresh("index", "--strategy", "name-based");
    await inFresh("knowledge", "import", OLD_KNOWLEDGE);
    await inFresh("knowledge", "export", "--out", "again.json");
    const old = readFileSync(OLD_KNOWLEDGE, "utf8");
    expect(old).toContain('"placements"');
    expect(readFileSync(path.join(fresh, "again.json"), "utf8")).toBe(old);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
});
