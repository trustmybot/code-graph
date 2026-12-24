// The duplicates listing: named symbols that share a short name across files, or a signature once
// parameter names are set aside, found without knowing their names. A small TypeScript repo is built
// and indexed in a temp folder, then read by the query, the command line and the MCP tool. No network.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Actor } from "../../src/index.ts";
import { runCli } from "./rust-cli.ts";
import {
  BASE_LAYER,
  buildLayer,
  DUPLICATE_MEMBERS_MAX,
  type DuplicateGroup,
  duplicates,
  type DuplicatesOptions,
  EXTRACTOR_VERSION,
  GRAPH_SCHEMA_VERSION,
  layerRow,
  normalizeSignature,
  openGraphDb,
  openGraphDbReadOnly,
  UnknownAreaError,
  UnknownKindError,
  upsertArea,
} from "../../src/index.ts";
import { createServer } from "../../src/mcp/index.ts";
import { gitRepo, RECORD_IGNORE } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";

setDefaultTimeout(30_000);

const ACTOR: Actor = { kind: "human" };
const GUARD = "Record<string, unknown>";
// More copies than a group lists, so its members are capped and the rest counted.
const COPIES = DUPLICATE_MEMBERS_MAX + 3;

const FILES: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "src/guards/record.ts": `export function isRecord(v: unknown): v is ${GUARD} {\n  return typeof v === "object" && v !== null;\n}\n`,
  "src/guards/plain.ts": `export function isPlainObject(value: unknown): value is ${GUARD} {\n  return typeof value === "object";\n}\n`,
  "src/tables/table.ts": `export const asTable = (x: unknown): x is ${GUARD} => typeof x === "object";\n`,
  "src/labels/one.ts": "export function scheduledLabel(at: Date): Date {\n  return at;\n}\n",
  "src/labels/two.ts": "export function scheduledLabel(when: Date[]): Date[] {\n  return when;\n}\n",
  "src/once.ts": "export function definedOnce(flag: boolean): boolean {\n  return !flag;\n}\n",
  // No parameters and no types: these would group unrelated code.
  "src/bare/alpha.ts": "export function alpha() {\n  return 1;\n}\nexport function untypedA(a, b) {\n  return a + b;\n}\n",
  "src/bare/beta.ts": "export function beta() {\n  return 2;\n}\nexport function untypedB(c, d) {\n  return c - d;\n}\n",
  // Unnamed functions with the same signature, in files of the same name: neither may appear.
  "src/left/index.ts": "export function leftRun(): number[] {\n  return [1].map((y: bigint): bigint => y);\n}\n",
  "src/right/index.ts": "export function rightRun(): string[] {\n  return [2].map((y: bigint): bigint => y);\n}\n",
  // Type aliases whose text holds parentheses: never a parameter list, so never a signature group.
  "src/kinds/one.ts": 'export const ONE = ["a"] as const;\nexport type OneKind = (typeof ONE)[number];\n',
  "src/kinds/two.ts": 'export const TWO = ["b"] as const;\nexport type TwoKind = (typeof TWO)[number];\n',
  ...Object.fromEntries(Array.from({ length: COPIES }, (_, i) => [`src/copies/c${String(i).padStart(2, "0")}.ts`, `export function copied(n: number, label: string): string {\n  return label + n;\n}\n`])),
};

let scratch: string;
let repo: string;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-duplicates-")));
  repo = path.join(scratch, "repo");
  const commit = gitRepo(repo, FILES);
  const err: string[] = [];
  const code = await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: repo });
  expect(err.join("\n")).toBe("");
  expect(code).toBe(0);
  const db = openGraphDb(repo);
  try {
    upsertArea(db, ACTOR, { name: "guards", purpose: "Type guards.", include: ["src/guards/**"], exclude: [] }, commit);
  } finally {
    db.close();
  }
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function listed(options: DuplicatesOptions = {}) {
  const db = openGraphDb(repo);
  try {
    return duplicates(db, MAIN_LAYER, options);
  } finally {
    db.close();
  }
}

const names = (group: DuplicateGroup | undefined) => (group?.members ?? []).map((m) => m.qualifiedName).sort();
const guardGroup = (groups: DuplicateGroup[]) => groups.find((g) => g.by === "signature" && g.key === `(unknown): _ is ${GUARD}`);
const groupNamed = (groups: DuplicateGroup[], name: string) => groups.find((g) => g.by === "name" && g.key === name);
const everyGroup = () => listed({ limit: 100 }).groups;

describe("normalizeSignature", () => {
  test("sets parameter names and the declaration head aside, keeping types and the return part", () => {
    const want = `(unknown): _ is ${GUARD}`;
    expect(normalizeSignature(`function isRecord(value: unknown): value is ${GUARD}`)).toBe(want);
    expect(normalizeSignature(`const asTable = (x: unknown):   x is ${GUARD} =>`)).toBe(want);
    expect(normalizeSignature(`isTable(v: unknown): v is ${GUARD}`)).toBe(want);
    expect(normalizeSignature("m(a: number, b = 2, ...rest: string[]): void")).toBe("(number, _, ...string[]): void");
    expect(normalizeSignature("def f(a: int, *args, **kw) -> str:")).toBe("(int, *_, **_) -> str");
    expect(normalizeSignature("func (r *R) Sum(a int, b string) (int, error)", "go")).toBe("(int, string) (int, error)");
    expect(normalizeSignature("public int add(int a, final long b)")).toBe("(int, final long)");
  });

  test("gives null for no parameter list, or no parameter type and no return part", () => {
    for (const bare of ["function none()", "()", "class C", "f = 1", "def m(self, x):", "(y) =>"]) expect([bare, normalizeSignature(bare)]).toEqual([bare, null]);
  });

  test("keeps a signature whose parameter list does not close as written, whitespace collapsed", () => {
    expect(normalizeSignature("function broken(a: number,   b")).toBe("function broken(a: number, b");
  });
});

describe("duplicates", () => {
  test("by signature, three guards with different names and parameter names form one group of 3", () => {
    const group = guardGroup(listed({ by: "signature" }).groups);
    expect(group).toMatchObject({ by: "signature", count: 3, more: 0 });
    expect(names(group)).toEqual(["asTable", "isPlainObject", "isRecord"]);
    expect(group!.members.find((m) => m.qualifiedName === "isRecord")).toEqual({ qualifiedName: "isRecord", kind: "function", path: "src/guards/record.ts", startLine: 1, endLine: 3 });
  });

  test("by name, two functions named scheduledLabel in two files form one group; a name defined once forms none", () => {
    const { groups } = listed({ by: "name", limit: 100 });
    expect(groups.every((g) => g.by === "name")).toBe(true);
    const group = groupNamed(groups, "scheduledLabel");
    expect(group).toMatchObject({ key: "scheduledLabel", family: "function", count: 2 });
    expect(group!.members.map((m) => m.path).sort()).toEqual(["src/labels/one.ts", "src/labels/two.ts"]);
    expect(groupNamed(groups, "definedOnce")).toBeUndefined();
    expect(groupNamed(groups, "isRecord")).toBeUndefined();
  });

  test("signatures with no parameters and no types form no group, and unnamed functions and files never appear", () => {
    const groups = everyGroup();
    const members = groups.flatMap((g) => g.members);
    for (const name of ["alpha", "beta", "untypedA", "untypedB"]) expect(members.map((m) => m.qualifiedName)).not.toContain(name);
    expect(members.some((m) => m.kind === "file" || m.qualifiedName.includes("callback"))).toBe(false);
    expect(groups.some((g) => g.key === "index.ts" || g.key === "(bigint): bigint")).toBe(false);
  });

  test("lists name groups then signature groups, each with shared bodies first and the rest by count, most first", () => {
    const groups = everyGroup();
    const firstSignature = groups.findIndex((g) => g.by === "signature");
    expect(firstSignature).toBeGreaterThan(0);
    expect(groups.slice(firstSignature).every((g) => g.by === "signature")).toBe(true);
    for (const part of [groups.slice(0, firstSignature), groups.slice(firstSignature)]) {
      const copies = part.findIndex((g) => g.bodyLines < 3);
      expect(part.slice(copies).every((g) => g.bodyLines < 3)).toBe(true);
      const counts = part.slice(copies).map((g) => g.count);
      expect(counts).toEqual([...counts].sort((a, b) => b - a));
    }
    expect(groups[0]).toMatchObject({ by: "name", key: "copied", count: COPIES, sameBody: COPIES, bodyLines: 3 });
  });

  test("caps a group's members and counts the rest", () => {
    const group = groupNamed(everyGroup(), "copied");
    expect(group!.members).toHaveLength(DUPLICATE_MEMBERS_MAX);
    expect(group!.more).toBe(COPIES - DUPLICATE_MEMBERS_MAX);
  });

  test("min leaves out smaller groups", () => {
    const groups = listed({ min: 3, limit: 100 }).groups;
    expect(groups.every((g) => g.count >= 3)).toBe(true);
    expect(groupNamed(groups, "scheduledLabel")).toBeUndefined();
    expect(guardGroup(groups)?.count).toBe(3);
    expect(guardGroup(listed({ min: 4, limit: 100 }).groups)).toBeUndefined();
  });

  test("kind keeps only symbols of that kind", () => {
    expect(listed({ kind: "type", limit: 100 }).groups).toEqual([]);
    expect(guardGroup(listed({ kind: "function", limit: 100 }).groups)?.count).toBe(3);
  });

  test("an area keeps only its members, and skipped areas leave theirs out", () => {
    const inside = guardGroup(listed({ area: "guards", by: "signature" }).groups);
    expect(names(inside)).toEqual(["isPlainObject", "isRecord"]);
    expect(listed({ area: "guards", by: "name" }).groups).toEqual([]);
    expect(guardGroup(listed({ skipAreas: ["guards"], limit: 100 }).groups)).toBeUndefined();
  });

  test("limit and offset page the groups, with the total and how many are past the page", () => {
    const all = everyGroup();
    const page = listed({ limit: 1, offset: 1 });
    expect(page.groups).toEqual([all[1]!]);
    expect(page).toMatchObject({ total: all.length, offset: 1, more: all.length - 2 });
    expect(listed({ offset: all.length }).groups).toEqual([]);
  });

  test("an unknown area or kind is refused, naming what it takes", () => {
    expect(() => listed({ area: "nowhere" })).toThrow(UnknownAreaError);
    expect(() => listed({ kind: "widget" })).toThrow(UnknownKindError);
    expect(() => listed({ kind: "widget" })).toThrow(/pass one of .*function/u);
  });
});

describe("signature groups hold functions and methods only", () => {
  test("type aliases with the same text never form a signature group", () => {
    const groups = everyGroup();
    expect(groups.filter((g) => g.by === "signature").flatMap((g) => g.members.map((m) => m.kind)).filter((kind) => kind !== "function" && kind !== "method")).toEqual([]);
    expect(groups.flatMap((g) => g.members).map((m) => m.qualifiedName)).not.toContain("OneKind");
  });
});

// One guard copied into three files, laid out and commented differently, beside larger groups that
// only share a name: constructors, the keys of an object, and a method two classes implement.
describe("identical bodies", () => {
  const guard = (body: string) => `export function isRecord(v: unknown): v is ${GUARD} {\n${body}\n}\n`;
  const CHECK = 'return typeof v === "object" && v !== null;';
  const others = (n: number) =>
    [
      `export class Holder${n} {`,
      "  constructor(readonly n: number) {",
      `    if (n > ${n}) {`,
      `      throw new Error("over ${n}");`,
      "    }",
      "  }",
      "}",
      "export const options = {",
      "  run: (s: string): string => {",
      `    return s + ${n};`,
      "  },",
      "  cell: (s: string): string => {",
      `    return s + "${n}";`,
      "  },",
      "};",
      `export function short(s: string): string { return s; }`,
      "",
    ].join("\n");
  const COPY_FILES: Record<string, string> = {
    ".gitignore": RECORD_IGNORE,
    "src/guard1.ts": guard(`  ${CHECK}`),
    "src/guard2.ts": guard(`    ${CHECK}`),
    "src/guard3.ts": guard(`  // Null is an object too.\n  ${CHECK}`),
    ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`src/other${n}.ts`, others(n)])),
    "db/one.sql": "CREATE TRIGGER touched AFTER INSERT ON orders\nBEGIN\n  UPDATE totals SET n = n + 1;\nEND;\n",
    "db/two.sql": "CREATE TRIGGER touched AFTER INSERT ON orders\nBEGIN\n  UPDATE totals SET n = n + 1;\nEND;\n",
    "css/one.css": ".card {\n  color: red;\n  top: 0;\n}\n",
    "css/two.css": ".card {\n  color: blue;\n  left: 0;\n}\n",
  };
  let copyRepo: string;
  let sha: string;

  beforeAll(async () => {
    copyRepo = path.join(scratch, "copies");
    sha = gitRepo(copyRepo, COPY_FILES);
    const db = openGraphDb(copyRepo);
    try {
      await buildLayer(db, copyRepo, sha, BASE_LAYER, { strategy: "name-based" });
    } finally {
      db.close();
    }
  });

  function groupsBy(by: "name" | "signature"): DuplicateGroup[] {
    const db = openGraphDb(copyRepo);
    try {
      return duplicates(db, BASE_LAYER, { by, limit: 100 }).groups;
    } finally {
      db.close();
    }
  }

  test("rank first by name, with how many members share the body and its lines; larger groups of one name follow", () => {
    const groups = groupsBy("name");
    expect(groups[0]).toMatchObject({ key: "isRecord", count: 3, sameBody: 3, bodyLines: 3 });
    for (const key of ["constructor", "run", "cell"]) expect(groupNamed(groups, key)).toMatchObject({ count: 5, sameBody: 0, bodyLines: 0 });
    // One line copied five times is told, and ranks by count.
    expect(groupNamed(groups, "short")).toMatchObject({ count: 5, sameBody: 5, bodyLines: 1 });
    expect(groups.findIndex((g) => g.key === "short")).toBeGreaterThan(0);
  });

  test("rank first by signature too, before a larger group of one type shape", () => {
    const groups = groupsBy("signature");
    expect(groups[0]).toMatchObject({ key: `(unknown): _ is ${GUARD}`, count: 3, sameBody: 3, bodyLines: 3 });
    expect(groups[1]!.count).toBeGreaterThan(3);
  });

  test("are not claimed of a selector or an SQL routine, whose code has no hash", () => {
    const groups = groupsBy("name");
    for (const key of ["card", "touched"]) expect(groupNamed(groups, key)).toMatchObject({ count: 2, sameBody: 0, bodyLines: 0 });
  });

  test("a graph of schema 29 is refused by a read-only open, and an ordinary open adds the column and has its layers rebuilt", async () => {
    const before = groupsBy("name");
    const old = openGraphDb(copyRepo);
    old.run("ALTER TABLE symbols DROP COLUMN body_hash");
    old.run("ALTER TABLE symbols DROP COLUMN default_export");
    old.run("PRAGMA user_version = 29");
    old.close();
    expect(() => openGraphDbReadOnly(copyRepo).close()).toThrow(`has schema 29, not ${GRAPH_SCHEMA_VERSION}`);
    const upgraded = openGraphDb(copyRepo);
    try {
      expect(layerRow(upgraded, BASE_LAYER)).toMatchObject({ commit_sha: sha, extractor: 0 });
      await buildLayer(upgraded, copyRepo, sha, BASE_LAYER, { strategy: "name-based" });
      expect(layerRow(upgraded, BASE_LAYER)).toMatchObject({ extractor: EXTRACTOR_VERSION });
    } finally {
      upgraded.close();
    }
    expect(groupsBy("name")).toEqual(before);
  });
});

// Go writes a parameter's name before its type; the build stores no language on a Go symbol, so the
// listing must read its file's. Indexed by name, which needs no Go toolchain.
describe("duplicates in a graph built from Go source", () => {
  const GO_FILES: Record<string, string> = {
    ".gitignore": RECORD_IGNORE,
    "go.mod": "module example.com/dups\n\ngo 1.21\n",
    "a.go": "package dups\n\nfunc a(dir string) {\n}\n\nfunc c(x string) bool {\n\treturn x == \"\"\n}\n",
    "b.go": "package dups\n\nfunc b(dir int) {\n}\n\nfunc d(y string) bool {\n\treturn y != \"\"\n}\n",
  };
  let goScratch: string;
  let goRepo: string;

  beforeAll(async () => {
    goScratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-duplicates-go-")));
    goRepo = path.join(goScratch, "repo");
    gitRepo(goRepo, GO_FILES);
    const err: string[] = [];
    const code = await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: goRepo });
    expect(err.join("\n")).toBe("");
    expect(code).toBe(0);
  });

  afterAll(() => {
    rmSync(goScratch, { recursive: true, force: true });
  });

  function goGroups() {
    const db = openGraphDb(goRepo);
    try {
      return duplicates(db, MAIN_LAYER, { by: "signature", limit: 100 }).groups;
    } finally {
      db.close();
    }
  }

  test("functions whose parameter types differ form no group; same types under different names form one", () => {
    const groups = goGroups();
    expect(groups.find((g) => names(g).includes("a") || names(g).includes("b"))).toBeUndefined();
    const group = groups.find((g) => g.key === "(string) bool");
    expect(names(group)).toEqual(["c", "d"]);
  });
});

describe("the command line and the MCP tool", () => {
  async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd: repo });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  test("code-graph duplicates prints the groups, and --json gives them as the query does", async () => {
    const text = await cli(["duplicates", "--by", "signature", "--kind", "function", "--area", "guards"]);
    expect(text.err).toBe("");
    expect(text.code).toBe(0);
    expect(text.out).toContain(`signature (unknown): _ is ${GUARD}: 2`);
    expect(text.out).toMatch(/function +isRecord {2}src\/guards\/record\.ts:1-3/u);
    const paged = await cli(["duplicates", "--limit", "1", "--min", "2", "--skip-area", "guards"]);
    expect(paged.out).toContain("name copied (function): 23, 23 sharing a body of 3 lines");
    expect(paged.out).toContain("…and 3 more");
    expect(paged.out).toMatch(/more groups; pass --offset 1\./u);
    const json = await cli(["duplicates", "--json", "--offset", "1", "--limit", "2"]);
    expect(json.code).toBe(0);
    const answer = JSON.parse(json.out) as { groups: DuplicateGroup[] };
    expect(answer.groups).toEqual(listed({ offset: 1, limit: 2 }).groups);
  });

  test("code-graph duplicates refuses an unknown --by, --kind or a bad number with its usage, and an unknown area by name", async () => {
    for (const args of [["--by", "colour"], ["--kind", "widget"], ["--min", "1"], ["--limit", "101"]]) {
      const result = await cli(["duplicates", ...args]);
      expect([args, result.code]).toEqual([args, 2]);
      expect(result.err).toContain("Usage: code-graph duplicates");
    }
    const area = await cli(["duplicates", "--area", "nowhere"]);
    expect(area.code).toBe(1);
    expect(area.err).toContain("no area nowhere in the code graph; the areas are");
  });

  test("code_graph_duplicates returns the groups as JSON, and refuses an unknown kind or area with isError naming the fix", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(repo).connect(serverSide);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientSide);
    try {
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === "code_graph_duplicates");
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true });
      expect(tool?.inputSchema).toMatchObject({ additionalProperties: false, properties: { by: { enum: ["name", "signature"] } } });
      const call = async (args: Record<string, unknown>) => (await client.callTool({ name: "code_graph_duplicates", arguments: args })) as CallToolResult;
      const text = (result: CallToolResult) => (result.content[0]?.type === "text" ? result.content[0].text : "");
      const ok = await call({ by: "signature", area: "guards" });
      expect(ok.isError).toBeUndefined();
      const answer = JSON.parse(text(ok)) as { groups: DuplicateGroup[]; total: number };
      expect(names(guardGroup(answer.groups))).toEqual(["isPlainObject", "isRecord"]);
      const kind = await call({ kind: "widget" });
      expect(kind.isError).toBe(true);
      expect(text(kind)).toContain("kind must be one of type, function, method");
      const area = await call({ area: "nowhere" });
      expect(area.isError).toBe(true);
      expect(text(area)).toContain("no area nowhere in the code graph; the areas are");
      const extra = await call({ name: "x" });
      expect(extra.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});
