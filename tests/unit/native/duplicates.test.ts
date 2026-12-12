// duplicates from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read side"): each listing is
// exactly what duplicates in src/audits/duplicates.ts answers on the same graph.db and layer, through
// expectNativeParity, on every option code_graph_duplicates takes: by, kind, min, area, skip_areas,
// limit and offset, and each refusal. The graph is built by today's TypeScript indexer, areas written
// with the TypeScript API. Each test also asserts the case it claims is in the answer, so no parity
// passes on an empty list. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Actor } from "../../../src/actor.ts";
import { DUPLICATE_MEMBERS_MAX, type DuplicateGroup, duplicates, type DuplicatesOptions, type DuplicatesResult, DUPLICATES_LIMIT_MAX } from "../../../src/audits/duplicates.ts";
import { runCli } from "../../../src/cli/run.ts";
import { BASE_LAYER, graphDbPath, openGraphDb } from "../../../src/database/db.ts";
import { upsertArea } from "../../../src/knowledge/index.ts";
import { duplicatesNative } from "../../../src/native/index.ts";
import { gitRepo, RECORD_IGNORE } from "../../lib/project.ts";
import { ensureNativeAddon, expectNativeParity } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const HUMAN: Actor = { kind: "human" };
const lines = (...l: string[]) => [...l, ""].join("\n");
const GUARD = "Record<string, unknown>";
/** More copies than a group lists, so its members are capped and the rest counted. */
const COPIES = DUPLICATE_MEMBERS_MAX + 3;

const FILES: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  // One signature under three names: a function, a guard with another parameter name, an arrow.
  "src/guards/record.ts": `export function isRecord(v: unknown): v is ${GUARD} {\n  return typeof v === "object" && v !== null;\n}\n`,
  "src/guards/plain.ts": `export function isPlainObject(value: unknown): value is ${GUARD} {\n  return typeof value === "object";\n}\n`,
  "src/tables/table.ts": `export const asTable = (x: unknown): x is ${GUARD} => typeof x === "object";\n`,
  // One name in two files, and a method of that name: functions and methods are one family.
  "src/labels/one.ts": "export function scheduledLabel(at: Date): Date {\n  return at;\n}\n",
  "src/labels/two.ts": "export function scheduledLabel(when: Date[]): Date[] {\n  return when;\n}\n",
  "src/labels/three.ts": lines("export class Labels {", "  scheduledLabel(at: number, ...rest: string[]): number {", "    return at;", "  }", "}"),
  "src/once.ts": "export function definedOnce(flag: boolean): boolean {\n  return !flag;\n}\n",
  // Types of one name in two files: a type group, never a signature group.
  "src/kinds/one.ts": 'export const ONE = ["a"] as const;\nexport type Kind = (typeof ONE)[number];\n',
  "src/kinds/two.ts": 'export const TWO = ["b"] as const;\nexport type Kind = (typeof TWO)[number];\n',
  // Untyped parameters and defaults: no group for the untyped, one for the defaults with the same types.
  "src/bare/alpha.ts": lines("export function untypedA(a, b) {", "  return a + b;", "}", "export function withDefault(a: number = 1, b?: string): void {}"),
  "src/bare/beta.ts": lines("export function untypedB(c, d) {", "  return c - d;", "}", "export function withDefaultToo(x: number = 2, y?: string): void {}"),
  // Names that order differently by locale and by code unit, in groups of equal count.
  "src/order/a.ts": lines("export function Zeta(n: number): void {}", "export function alpha(s: string): void {}", "export function _under(b: boolean): void {}"),
  "src/order/b.ts": lines("export function Zeta(m: number): void {}", "export function alpha(t: string): void {}", "export function _under(c: boolean): void {}"),
  ...Object.fromEntries(Array.from({ length: COPIES }, (_, i) => [`src/copies/c${String(i).padStart(2, "0")}.ts`, `export function copied(n: number, label: string): string {\n  return label + n;\n}\n`])),
};

let scratch: string;
let repo: string;
let dbFile: string;

beforeAll(async () => {
  ensureNativeAddon();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-duplicates-")));
  repo = path.join(scratch, "repo");
  const commit = gitRepo(repo, FILES);
  const err: string[] = [];
  expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: repo })).toBe(0);
  expect(err.join("\n")).toBe("");
  dbFile = graphDbPath(repo);
  const db = openGraphDb(repo);
  try {
    for (const area of [
      { name: "guards", purpose: "Type guards.", include: ["src/guards/**"], exclude: [] },
      { name: "labels", purpose: "Labels.", include: ["src/labels/**"], exclude: [] },
      { name: "copies", purpose: "Copies.", include: ["src/copies/**"], exclude: [] },
      { name: "copies-early", purpose: "The first copies.", include: ["src/copies/c0*"], exclude: [], parent: "copies" },
    ]) {
      const written = upsertArea(db, HUMAN, area, commit);
      if ("reason" in written) throw new Error(written.reason);
    }
  } finally {
    db.close();
  }
}, 600_000);

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** Asserts duplicatesNative deep-equals duplicates for `options`, and returns the answer. */
function duplicatesParity(options?: DuplicatesOptions): DuplicatesResult {
  return expectNativeParity(
    dbFile,
    BASE_LAYER,
    (graph, layer) => duplicatesNative(graph, layer, options),
    (db, layer) => duplicates(db, layer, options),
  );
}

/** The message `run` throws, or none: a refusal compared through expectNativeParity. */
function refusal(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function refusalParity(options: DuplicatesOptions): string | null {
  return expectNativeParity(
    dbFile,
    BASE_LAYER,
    (graph, layer) => refusal(() => duplicatesNative(graph, layer, options)),
    (db, layer) => refusal(() => duplicates(db, layer, options)),
  );
}

const keyed = (result: DuplicatesResult, key: string): DuplicateGroup | undefined => result.groups.find((g) => g.key === key);

describe("duplicates from the Rust addon: by", () => {
  test("both ways when left out: name groups first, the capped group of copies with more", () => {
    const answer = duplicatesParity({ limit: DUPLICATES_LIMIT_MAX });
    const firstSignature = answer.groups.findIndex((g) => g.by === "signature");
    expect(firstSignature).toBeGreaterThan(0);
    expect(answer.groups.slice(firstSignature).every((g) => g.by === "signature")).toBe(true);
    const copied = answer.groups.find((g) => g.by === "name" && g.key === "copied");
    expect(copied).toMatchObject({ count: COPIES, more: COPIES - DUPLICATE_MEMBERS_MAX, family: "function" });
    expect(copied!.members).toHaveLength(DUPLICATE_MEMBERS_MAX);
  });

  test("by name: a method groups with functions of its name, types in their own family", () => {
    const answer = duplicatesParity({ by: "name", limit: DUPLICATES_LIMIT_MAX });
    expect(answer.groups.every((g) => g.by === "name")).toBe(true);
    expect(keyed(answer, "scheduledLabel")).toMatchObject({ count: 3, family: "function" });
    expect(keyed(answer, "scheduledLabel")!.members.map((m) => m.kind)).toContain("method");
    expect(keyed(answer, "Kind")).toMatchObject({ family: "type" });
    expect(keyed(answer, "definedOnce")).toBeUndefined();
    // Equal counts ordered by localeCompare, not by code unit.
    const order = answer.groups.filter((g) => ["Zeta", "alpha", "_under"].includes(g.key)).map((g) => g.key);
    expect(order).toEqual(["_under", "alpha", "Zeta"]);
  });

  test("by signature: guards under three names, defaults set aside, untyped never grouped", () => {
    const answer = duplicatesParity({ by: "signature", limit: DUPLICATES_LIMIT_MAX });
    expect(answer.groups.every((g) => g.by === "signature" && !("family" in g))).toBe(true);
    expect(keyed(answer, `(unknown): _ is ${GUARD}`)).toMatchObject({ count: 3 });
    expect(keyed(answer, "(number, ?string): void")).toMatchObject({ count: 2 });
    expect(answer.groups.some((g) => g.key.includes("(_, _)"))).toBe(false);
    expect(answer.groups.some((g) => g.key.includes("typeof"))).toBe(false);
  });
});

describe("duplicates from the Rust addon: kind and min", () => {
  test("kind keeps only symbols of that kind", () => {
    const answer = duplicatesParity({ kind: "type" });
    expect(answer.groups.map((g) => g.key)).toEqual(["Kind"]);
    expect(duplicatesParity({ kind: "method" }).groups).toEqual([]);
  });

  test("min leaves out smaller groups", () => {
    const answer = duplicatesParity({ min: 3 });
    expect(answer.groups.length).toBeGreaterThan(0);
    expect(answer.groups.every((g) => g.count >= 3)).toBe(true);
    expect(keyed(answer, "alpha")).toBeUndefined();
  });
});

describe("duplicates from the Rust addon: area and skip_areas", () => {
  test("an area keeps only its members", () => {
    const answer = duplicatesParity({ area: "guards" });
    expect(answer.groups.map((g) => [g.by, g.count])).toEqual([["signature", 2]]);
  });

  test("an area keeps the areas nested in it", () => {
    const answer = duplicatesParity({ area: "copies", by: "name" });
    expect(answer.groups).toEqual([expect.objectContaining({ key: "copied", count: COPIES })]);
  });

  test("skipped areas leave theirs out, with the areas nested in them", () => {
    const answer = duplicatesParity({ skipAreas: ["copies", "labels"], limit: DUPLICATES_LIMIT_MAX });
    expect(keyed(answer, "copied")).toBeUndefined();
    expect(keyed(answer, "scheduledLabel")).toBeUndefined();
    expect(keyed(answer, "alpha")).toBeDefined();
  });

  test("skipping only the nested area leaves the rest of its parent", () => {
    const answer = duplicatesParity({ skipAreas: ["copies-early"], by: "name" });
    const copied = keyed(answer, "copied")!;
    expect(copied.count).toBeLessThan(COPIES);
    expect(copied.members.every((m) => !m.path.startsWith("src/copies/c0"))).toBe(true);
  });
});

describe("duplicates from the Rust addon: limit and offset", () => {
  test("pages of groups with the total and how many are past the page", () => {
    const all = duplicatesParity({ limit: DUPLICATES_LIMIT_MAX });
    const first = duplicatesParity({ limit: 2 });
    const second = duplicatesParity({ limit: 2, offset: 2 });
    expect(all.total).toBeGreaterThan(4);
    expect(first).toMatchObject({ total: all.total, offset: 0, more: all.total - 2 });
    expect(second.groups.map((g) => g.key)).toEqual(all.groups.slice(2, 4).map((g) => g.key));
    expect(duplicatesParity({ offset: all.total + 3 })).toMatchObject({ groups: [], more: 0 });
  });

  test("a limit out of range is clamped, and a negative offset read as 0", () => {
    expect(duplicatesParity({ limit: 0 }).groups).toHaveLength(1);
    expect(duplicatesParity({ limit: DUPLICATES_LIMIT_MAX + 50 }).groups.length).toBeLessThanOrEqual(DUPLICATES_LIMIT_MAX);
    expect(duplicatesParity({ offset: -4 }).offset).toBe(0);
  });
});

describe("duplicates from the Rust addon: refusals", () => {
  test("an unknown kind names the kinds it takes", () => {
    expect(refusalParity({ kind: "file" })).toBe("no symbol kind file; pass one of type, function, method, field, global_variable, data_source, setting");
  });

  test("an unknown area or skipped area names the areas the graph has", () => {
    expect(refusalParity({ area: "nowhere" })).toStartWith("no area nowhere in the code graph; the areas are tests, ");
    expect(refusalParity({ skipAreas: ["guards", "nowhere"] })).toStartWith("no area nowhere in the code graph");
  });

  test("an unknown kind is refused before an unknown area", () => {
    expect(refusalParity({ kind: "file", area: "nowhere" })).toStartWith("no symbol kind file");
  });
});
