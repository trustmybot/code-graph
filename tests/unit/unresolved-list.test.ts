// The listing of a layer's unresolved calls (CODE_GRAPH.md, "Answers and the Code page"): grouped by
// reason or by called name, filtered by reason, name and the caller's area, paged, each group's call
// sites capped; and served as `code-graph unresolved` (the Rust binary) and the MCP tool code_graph_unresolved. The
// query's layer is written by hand, so each call's reason is known; the command and the tool read a
// small repo indexed by name.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Io, runCli } from "./rust-cli.ts";
import {
  type Actor,
  BASE_LAYER,
  openGraphDb,
  UnknownAreaError,
  UnknownReasonError,
  unresolvedCalls,
  type UnresolvedNameGroup,
  type UnresolvedReasonGroup,
  upsertArea,
} from "../../src/index.ts";
import { GraphSession, TOOLS } from "../../src/mcp/index.ts";
import { commitFiles, gitRepo } from "../lib/project.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
const CAP_LAYER = "cap";
const SHARED_LAYER = "shared";

let scratch: string;
let db: Database;

/** Inserts a symbol and returns its id. */
function symbol(layer: string, file: string, qualifiedName: string, namedId: number | null = null): number {
  const row = db
    .query("INSERT INTO symbols (layer, path, kind, qualified_name, name, unnamed, named_id) VALUES (?, ?, 'function', ?, ?, ?, ?) RETURNING id")
    .get(layer, file, qualifiedName, qualifiedName, namedId === null ? 0 : 1, namedId) as { id: number };
  return row.id;
}

/** Inserts a call from `src` to `name` at `line`, in a call state, with a reason when unresolved. */
function call(layer: string, src: number, name: string, line: number, state: string, reason: string | null = null, hint: string | null = null): void {
  db.query("INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, reason) VALUES (?, ?, NULL, ?, 'calls', 'unresolved', ?, ?, ?, ?, ?)").run(
    layer,
    src,
    name,
    line,
    line * 100,
    hint,
    state,
    reason,
  );
}

beforeAll(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-unresolved-list-")));
  db = openGraphDb(path.join(scratch, "graph"));
  for (const file of ["src/web/app.ts", "src/web/view.ts", "src/core/db.ts"]) {
    db.query("INSERT INTO files (layer, path, dir, lang, blob, size, lane) VALUES (?, ?, ?, 'TypeScript', 'b', 1, 'code')").run(BASE_LAYER, file, path.dirname(file));
  }
  const render = symbol(BASE_LAYER, "src/web/app.ts", "render");
  const callback = symbol(BASE_LAYER, "src/web/app.ts", "render.<anonymous>", render);
  const paint = symbol(BASE_LAYER, "src/web/view.ts", "paint");
  const query = symbol(BASE_LAYER, "src/core/db.ts", "query");
  // Seven unresolved calls: no-declaration 3 (console.log 3), indirect 3 (db.exec 2, run 1), not stated 1 (sql).
  call(BASE_LAYER, render, "log", 3, "unresolved", "no-declaration", "console");
  call(BASE_LAYER, callback, "log", 5, "unresolved", "no-declaration", "console");
  call(BASE_LAYER, paint, "log", 2, "unresolved", "no-declaration", "console");
  call(BASE_LAYER, paint, "run", 4, "unresolved", "indirect");
  call(BASE_LAYER, query, "exec", 7, "unresolved", "indirect", "db");
  call(BASE_LAYER, query, "exec", 8, "unresolved", "indirect", "db");
  call(BASE_LAYER, query, "sql", 9, "unresolved");
  // Calls in the other states are not listed.
  call(BASE_LAYER, query, "parse", 10, "external");
  call(BASE_LAYER, paint, "render", 6, "resolved");
  const added = upsertArea(db, HUMAN, { name: "web", purpose: "The front end.", include: ["src/web/**"], exclude: [] }, "c0ffee");
  expect("area" in added).toBe(true);

  // A layer with one name called 60 times and twelve names under one reason, for the caps.
  const spammer = symbol(CAP_LAYER, "src/spam.ts", "spammer");
  for (let line = 1; line <= 60; line++) call(CAP_LAYER, spammer, "spam", line, "unresolved", "ambiguous");
  for (let n = 1; n <= 12; n++) call(CAP_LAYER, spammer, `name${String(n).padStart(2, "0")}`, 100 + n, "unresolved", "ambiguous");

  // Names that code shares with a settings key, in another case and in the same.
  const opener = symbol(SHARED_LAYER, "src/ui.ts", "Modal");
  const insert = "INSERT INTO symbols (layer, path, kind, qualified_name, name) VALUES (?, ?, ?, ?, ?)";
  db.query(insert).run(SHARED_LAYER, "src/ui.ts", "method", "cache.size", "size");
  for (const key of ["modal", "cache.size"]) db.query(insert).run(SHARED_LAYER, "config/ui.json", "setting", key, key);
  call(SHARED_LAYER, opener, "Modal", 1, "unresolved", "indirect");
  call(SHARED_LAYER, opener, "size", 2, "unresolved", "untyped-receiver", "store");
});

afterAll(() => {
  db?.close();
  rmSync(scratch, { recursive: true, force: true });
});

describe("by reason", () => {
  test("one group per reason with its count and its top called names, most calls first, then by reason", () => {
    const answer = unresolvedCalls(db, BASE_LAYER);
    expect(answer.by).toBe("reason");
    const groups = answer.groups as UnresolvedReasonGroup[];
    expect(groups.map((g) => [g.reason, g.calls])).toEqual([
      ["indirect", 3],
      ["no-declaration", 3],
      ["not-stated", 1],
    ]);
    expect(groups[0]!.names).toEqual([
      { name: "db.exec", calls: 2 },
      { name: "run", calls: 1 },
    ]);
    expect(groups[1]!.names).toEqual([{ name: "console.log", calls: 3 }]);
    expect(groups[2]!.names).toEqual([{ name: "sql", calls: 1 }]);
    expect(answer.totalGroups).toBe(3);
    expect(answer.totalCalls).toBe(7);
  });

  test("each group lists its call sites with caller, file and line; a call in an unnamed function is its owner's", () => {
    const groups = unresolvedCalls(db, BASE_LAYER).groups as UnresolvedReasonGroup[];
    const noDeclaration = groups.find((g) => g.reason === "no-declaration")!;
    expect(noDeclaration.sites).toEqual([
      { caller: "render", path: "src/web/app.ts", line: 3 },
      { caller: "render", path: "src/web/app.ts", line: 5 },
      { caller: "paint", path: "src/web/view.ts", line: 2 },
    ]);
    expect(noDeclaration.more).toBe(0);
  });

  test("the reason filter keeps one reason; not-stated keeps the calls with none", () => {
    const indirect = unresolvedCalls(db, BASE_LAYER, { reason: "indirect" });
    expect((indirect.groups as UnresolvedReasonGroup[]).map((g) => g.reason)).toEqual(["indirect"]);
    expect(indirect.totalCalls).toBe(3);
    const notStated = unresolvedCalls(db, BASE_LAYER, { reason: "not-stated" });
    expect((notStated.groups as UnresolvedReasonGroup[]).map((g) => [g.reason, g.calls])).toEqual([["not-stated", 1]]);
  });

  test("an unknown reason is refused, naming the reasons there are", () => {
    expect(() => unresolvedCalls(db, BASE_LAYER, { reason: "guess" })).toThrow(UnknownReasonError);
    expect(() => unresolvedCalls(db, BASE_LAYER, { reason: "guess" })).toThrow(/no reason guess .*indirect.*not-stated/);
  });

  test("a layer with no unresolved call has no group", () => {
    expect(unresolvedCalls(db, "empty")).toEqual({ by: "reason", groups: [], totalGroups: 0, totalCalls: 0, offset: 0, limit: 20 });
  });
});

describe("by name", () => {
  test("one group per called name, written receiver.member when the receiver is stored, with its count and reasons", () => {
    const answer = unresolvedCalls(db, BASE_LAYER, { by: "name" });
    expect(answer.by).toBe("name");
    const groups = answer.groups as UnresolvedNameGroup[];
    expect(groups.map((g) => [g.name, g.calls, g.reasons])).toEqual([
      ["console.log", 3, [{ reason: "no-declaration", calls: 3 }]],
      ["db.exec", 2, [{ reason: "indirect", calls: 2 }]],
      ["run", 1, [{ reason: "indirect", calls: 1 }]],
      ["sql", 1, [{ reason: "not-stated", calls: 1 }]],
    ]);
    expect(groups[1]!.sites).toEqual([
      { caller: "query", path: "src/core/db.ts", line: 7 },
      { caller: "query", path: "src/core/db.ts", line: 8 },
    ]);
  });

  test("the name filter keeps one called name: receiver.member, or the member's name alone", () => {
    const full = unresolvedCalls(db, BASE_LAYER, { by: "name", name: "console.log" });
    expect((full.groups as UnresolvedNameGroup[]).map((g) => [g.name, g.calls])).toEqual([["console.log", 3]]);
    expect(full.totalCalls).toBe(3);
    const member = unresolvedCalls(db, BASE_LAYER, { by: "name", name: "exec" });
    expect((member.groups as UnresolvedNameGroup[]).map((g) => [g.name, g.calls])).toEqual([["db.exec", 2]]);
    expect(unresolvedCalls(db, BASE_LAYER, { name: "nothing" }).totalCalls).toBe(0);
  });

  test("a name code shares with a settings key keeps the calls the code may be meant by", () => {
    const named = (name: string) => (unresolvedCalls(db, SHARED_LAYER, { by: "name", name }).groups as UnresolvedNameGroup[]).map((g) => [g.name, g.calls]);
    expect(named("modal")).toEqual([["Modal", 1]]);
    expect(named("cache.size")).toEqual([["store.size", 1]]);
  });

  test("the reason and name filters combine", () => {
    const answer = unresolvedCalls(db, BASE_LAYER, { by: "name", reason: "indirect" });
    expect((answer.groups as UnresolvedNameGroup[]).map((g) => g.name)).toEqual(["db.exec", "run"]);
    expect(unresolvedCalls(db, BASE_LAYER, { by: "name", reason: "indirect", name: "console.log" }).totalCalls).toBe(0);
  });
});

describe("by area of the caller's file", () => {
  test("area keeps only the calls whose caller's file is in the area", () => {
    const answer = unresolvedCalls(db, BASE_LAYER, { by: "name", area: "web" });
    expect((answer.groups as UnresolvedNameGroup[]).map((g) => [g.name, g.calls])).toEqual([
      ["console.log", 3],
      ["run", 1],
    ]);
    expect(answer.totalCalls).toBe(4);
    expect(answer.groups.flatMap((g) => g.sites).every((s) => s.path.startsWith("src/web/"))).toBe(true);
  });

  test("skipAreas leaves those calls out", () => {
    const answer = unresolvedCalls(db, BASE_LAYER, { by: "name", skipAreas: ["web"] });
    expect((answer.groups as UnresolvedNameGroup[]).map((g) => g.name)).toEqual(["db.exec", "sql"]);
    expect(answer.totalCalls).toBe(3);
  });

  test("an unknown area is refused, naming the areas there are", () => {
    expect(() => unresolvedCalls(db, BASE_LAYER, { area: "nowhere" })).toThrow(UnknownAreaError);
  });
});

describe("paging and caps", () => {
  test("limit and offset page the groups, with the totals on every page and the next offset until the last", () => {
    const first = unresolvedCalls(db, BASE_LAYER, { by: "name", limit: 2 });
    expect((first.groups as UnresolvedNameGroup[]).map((g) => g.name)).toEqual(["console.log", "db.exec"]);
    expect(first).toMatchObject({ totalGroups: 4, totalCalls: 7, offset: 0, limit: 2, nextOffset: 2 });
    const last = unresolvedCalls(db, BASE_LAYER, { by: "name", limit: 2, offset: 2 });
    expect((last.groups as UnresolvedNameGroup[]).map((g) => g.name)).toEqual(["run", "sql"]);
    expect(last).toMatchObject({ totalGroups: 4, totalCalls: 7, offset: 2, limit: 2 });
    expect(last.nextOffset).toBeUndefined();
    const past = unresolvedCalls(db, BASE_LAYER, { by: "name", offset: 10 });
    expect(past.groups).toEqual([]);
    expect(past.totalGroups).toBe(4);
  });

  test("a limit past the most is held to 100, and one under 1 to 1", () => {
    expect(unresolvedCalls(db, BASE_LAYER, { limit: 1000 }).limit).toBe(100);
    expect(unresolvedCalls(db, BASE_LAYER, { limit: 0 }).groups).toHaveLength(1);
  });

  test("a group lists 5 call sites by default and counts the rest; a reason lists its ten top names and counts the rest", () => {
    const byName = unresolvedCalls(db, CAP_LAYER, { by: "name", name: "spam" }).groups as UnresolvedNameGroup[];
    expect(byName[0]!.calls).toBe(60);
    expect(byName[0]!.sites).toHaveLength(5);
    expect(byName[0]!.more).toBe(55);
    const byReason = unresolvedCalls(db, CAP_LAYER).groups as UnresolvedReasonGroup[];
    expect(byReason[0]!.calls).toBe(72);
    expect(byReason[0]!.names[0]).toEqual({ name: "spam", calls: 60 });
    expect(byReason[0]!.names).toHaveLength(10);
    expect(byReason[0]!.moreNames).toBe(3);
    expect(byReason[0]!.more).toBe(67);
  });

  test("the sites option lists more call sites per group, from 1 to 100", () => {
    const all = unresolvedCalls(db, CAP_LAYER, { by: "name", name: "spam", sites: 60 }).groups as UnresolvedNameGroup[];
    expect(all[0]!.sites).toHaveLength(60);
    expect(all[0]!.more).toBe(0);
    const one = unresolvedCalls(db, CAP_LAYER, { by: "name", name: "spam", sites: 0 }).groups as UnresolvedNameGroup[];
    expect(one[0]!.sites).toHaveLength(1);
    const byReason = unresolvedCalls(db, CAP_LAYER, { sites: 1000 }).groups as UnresolvedReasonGroup[];
    expect(byReason[0]!.sites).toHaveLength(72);
  });
});

describe("the MCP tool's schema", () => {
  test("its schema takes no other field and names the groupings and reasons as enums", () => {
    const schema = TOOLS.code_graph_unresolved.inputSchema;
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties)).toEqual(["by", "reason", "name", "area", "skip_areas", "limit", "offset", "sites"]);
    // Read into copies: bun's toMatchObject with an asymmetric matcher writes the matcher into the object it checks.
    expect([...((schema.properties.by as { enum: string[] }).enum)]).toEqual(["reason", "name"]);
    const reasons = [...(schema.properties.reason as { enum: string[] }).enum];
    expect(reasons).toContain("indirect");
    expect(reasons).toContain("not-stated");
  });
});

describe("on an indexed repo", () => {
  let repo: string;

  /** Runs the command line in the repo, collecting what it writes. */
  async function cg(args: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = { out: (t) => out.push(t), err: (t) => err.push(t), cwd: repo };
    const code = await runCli(args, io);
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  beforeAll(async () => {
    repo = path.join(scratch, "app");
    // Under name-based resolution both calls are unresolved, and no-declaration: no symbol of the repo is named `gone` or `map`.
    gitRepo(repo, { "src/app.ts": ['import { gone } from "./gone";', "export function run(items: number[]) {", "  gone();", "  return items.map((n) => n + 1);", "}", ""].join("\n") });
    expect((await cg(["index", "--strategy", "name-based"])).code).toBe(0);
  });

  test("code-graph unresolved prints the groups with their names and call sites", async () => {
    const run = await cg(["unresolved"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    const lines = run.out.split("\n");
    expect(lines.slice(1)).toEqual([
      "Unresolved calls: 2 in 1 group by reason; showing 1 to 1.",
      "no-declaration  2 calls",
      "  names: gone 1, items.map 1",
      "  called at:",
      "    run  src/app.ts:3",
      "    run  src/app.ts:4",
    ]);
  });

  test("code-graph unresolved --by name --json prints the listing; --name, --limit and --offset narrow it", async () => {
    const json = JSON.parse((await cg(["unresolved", "--by", "name", "--json"])).out);
    expect(json.groups.map((g: UnresolvedNameGroup) => g.name)).toEqual(["gone", "items.map"]);
    expect(json).toMatchObject({ by: "name", totalGroups: 2, totalCalls: 2 });
    expect(json.freshness).toBeDefined();
    const page = JSON.parse((await cg(["unresolved", "--by", "name", "--limit", "1", "--offset", "1", "--json"])).out);
    expect(page.groups.map((g: UnresolvedNameGroup) => g.name)).toEqual(["items.map"]);
    expect((await cg(["unresolved", "--by", "name", "--name", "items.map"])).out).toContain("items.map  1 call\n  reasons: no-declaration 1");
    expect((await cg(["unresolved", "--reason", "indirect"])).out).toContain("No unresolved calls.");
    const capped = JSON.parse((await cg(["unresolved", "--sites", "1", "--json"])).out);
    expect(capped.groups[0]).toMatchObject({ calls: 2, more: 1 });
    expect(capped.groups[0].sites).toHaveLength(1);
  });

  test("bad options are usage errors (exit 2); an unknown area is a failure it explains (exit 1)", async () => {
    for (const [args, says] of [
      [["unresolved", "--by", "file"], "--by must be reason or name, got file"],
      [["unresolved", "--reason", "guess"], "--reason must be one of indirect"],
      [["unresolved", "--limit", "0"], "--limit must be a whole number from 1 to 100, got 0"],
      [["unresolved", "--offset=-1"], "--offset must be a whole number"],
      [["unresolved", "--sites", "0"], "--sites must be a whole number from 1 to 100, got 0"],
      [["unresolved", "now"], "unresolved takes no arguments"],
    ] as const) {
      const run = await cg([...args]);
      expect(run.code).toBe(2);
      expect(run.err).toContain(says);
    }
    const area = await cg(["unresolved", "--area", "nowhere"]);
    expect(area.code).toBe(1);
    expect(area.err).toContain("no area nowhere in the code graph; the areas are tests");
    const help = await cg(["unresolved", "--help"]);
    expect(help.out).toStartWith("Usage: code-graph unresolved");
  });

  test("the MCP tool code_graph_unresolved returns the groups as JSON, and refuses an unknown area or reason as isError", async () => {
    const session = new GraphSession(repo);
    expect(session.listTools().map((t) => t.name)).toContain("code_graph_unresolved");
    const result = await session.call("code_graph_unresolved", { by: "name" });
    expect(result.isError).toBeUndefined();
    const answer = JSON.parse((result.content[0] as { text: string }).text);
    expect(answer.groups.map((g: UnresolvedNameGroup) => [g.name, g.calls])).toEqual([
      ["gone", 1],
      ["items.map", 1],
    ]);
    expect(answer).toMatchObject({ totalGroups: 2, totalCalls: 2 });
    const area = await session.call("code_graph_unresolved", { area: "nowhere" });
    expect(area.isError).toBe(true);
    expect((area.content[0] as { text: string }).text).toContain("call code_graph_area_list to see them");
    const reason = await session.call("code_graph_unresolved", { reason: "guess" });
    expect(reason.isError).toBe(true);
    expect((reason.content[0] as { text: string }).text).toContain('reason must be one of');
    const by = await session.call("code_graph_unresolved", { by: "file" });
    expect(by.isError).toBe(true);
    expect((by.content[0] as { text: string }).text).toMatch(/by must be one of reason, name, got "file"/);
    const limit = await session.call("code_graph_unresolved", { limit: 101 });
    expect(limit.isError).toBe(true);
    expect((limit.content[0] as { text: string }).text).toMatch(/limit must be an integer from 1 to 100/);
    const one = JSON.parse((((await session.call("code_graph_unresolved", { sites: 1 })).content[0]) as { text: string }).text);
    expect(one.groups[0]).toMatchObject({ calls: 2, more: 1 });
    expect(one.groups[0].sites).toHaveLength(1);
    const sites = await session.call("code_graph_unresolved", { sites: 101 });
    expect(sites.isError).toBe(true);
    expect((sites.content[0] as { text: string }).text).toMatch(/sites must be an integer from 1 to 100/);
  });
});

describe("a name filter and the unresolved references diff lists", () => {
  type Site = { path: string; line: number };
  type Listed = { groups: { calls: number; sites: (Site & { kind?: string })[] }[]; totalCalls: number };
  let repo: string;
  let changed: { base: { qualifiedName: string }; unresolved: { items: Site[] } }[];

  /** What a command prints in the repo. */
  async function printed(args: string[]): Promise<string> {
    const out: string[] = [];
    const err: string[] = [];
    expect({ code: await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd: repo }), err }).toEqual({ code: 0, err: [] });
    return out.join("\n");
  }
  const listed = async (...args: string[]): Promise<Listed> => JSON.parse(await printed(["unresolved", "--sites", "100", "--json", ...args]));
  const at = (sites: Site[]) => sites.map((s) => `${s.path}:${s.line}`).sort();
  const sitesOf = (answer: Listed) => at(answer.groups.flatMap((g) => g.sites));

  beforeAll(async () => {
    repo = path.join(scratch, "names");
    const shop = (n: number) =>
      ["export class Shop {", `  release() { return ${n}; }`, `  onOpen() { return ${n}; }`, "}", `export const table = { a: ${n} };`, `export function Totals() { return ${n}; }`, `export function starts() { return ${n}; }`, ""].join("\n");
    gitRepo(repo, {
      ".gitignore": ".code-graph\n",
      "src/shop.ts": shop(1),
      "src/app.ts": [
        "export function run(shop: any, bag: any) {",
        "  shop.release();",
        "  bag.on(shop.onOpen);",
        "  bag.table();",
        "  bag.totals();",
        "  bag.Totals();",
        "}",
        "declare const outer: any;",
        "outer.starts();",
        "",
      ].join("\n"),
    });
    commitFiles(repo, { "src/shop.ts": shop(2) }, "change every body");
    await printed(["index", "--strategy", "name-based"]);
    changed = JSON.parse(await printed(["diff", "HEAD~1", "HEAD", "--strategy", "name-based", "--json"])).changed.items;
  });

  test("a listing by a changed symbol's name holds every reference diff lists for it: a method, a value read, an object, a top-level call", async () => {
    const withReferences = changed.filter((c) => c.unresolved.items.length > 0);
    expect(withReferences.map((c) => c.base.qualifiedName).sort()).toEqual(["Shop.onOpen", "Shop.release", "Totals", "starts", "table"]);
    for (const { base, unresolved } of withReferences) {
      const short = base.qualifiedName.split(".").at(-1)!;
      for (const name of new Set([base.qualifiedName, short])) {
        for (const by of ["name", "reason"]) {
          expect({ name, by, sites: sitesOf(await listed("--by", by, "--name", name)) }).toEqual({ name, by, sites: at(unresolved.items) });
        }
      }
    }
  });

  test("a read of a value is marked as no call, and a call is not", async () => {
    expect((await listed("--name", "onOpen")).groups[0]!.sites[0]!.kind).toBe("references");
    expect(await printed(["unresolved", "--name", "onOpen"])).toContain("run  src/app.ts:3 (read, not a call)");
    expect((await listed("--name", "starts")).groups[0]!.sites[0]).not.toHaveProperty("kind");
  });

  test("the exact name comes first, and one that differs by case is taken only when nothing has the name asked", async () => {
    expect(sitesOf(await listed("--name", "totals"))).toEqual(["src/app.ts:5"]);
    expect(sitesOf(await listed("--name", "Totals"))).toEqual(["src/app.ts:6"]);
    expect(sitesOf(await listed("--name", "SHOP.RELEASE"))).toEqual(["src/app.ts:2"]);
  });

  test("with no name, the listing is the unresolved calls alone, no read of a value", async () => {
    const all = await listed();
    expect(sitesOf(all)).toEqual(["src/app.ts:2", "src/app.ts:3", "src/app.ts:4", "src/app.ts:5", "src/app.ts:6", "src/app.ts:9"]);
    expect(all.groups.flatMap((g) => g.sites).some((s) => "kind" in s)).toBe(false);
  });
});
