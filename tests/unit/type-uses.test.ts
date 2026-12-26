// Uses of a type (trustmybot/code-graph#76): in TypeScript and TSX a type named in an annotation, a
// type argument or another type's body, and the value a `typeof` names there, have a `uses_type` edge
// from the symbol that writes them. A card lists them apart, impact and diff follow them one step,
// and the dead-code listing takes a class used so for used; no test and no edge between areas does.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorsOf, runCli } from "./rust-cli.ts";
import { type Actor, areaEdges, deadCode, impact, lookupSymbol, openGraphDb, testsFor, upsertArea } from "../../src/index.ts";
import { commitFiles, gitRepo } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";

setDefaultTimeout(30_000);

const ACTOR: Actor = { kind: "human" };

const ROWS = [
  "export interface Row { id: number }",
  "export type Rows = Row[];",
  "export enum Color { Red, Blue }",
  "export const CONFIG = { size: 1 };",
  "export function load(): number { return 1; }",
  "export class Shelf { copy(): Shelf | null { return null; } }",
  "export class Lonely { next?: Lonely; copy(): Lonely | null { return null; } }",
  "export default interface Main { row: Row }",
  "export function own(r: Row) { return r.id; }",
  "",
].join("\n");

/** Each way to use a type, by the symbol that writes it, for each way to import it. */
const uses = (imports: string, row: string, main: string): string =>
  [
    imports,
    `export function parameter(r: ${row}) { return r; }`,
    `export function returned(): ${row} | null { return null; }`,
    `export function local() { const r: ${row} | null = null; return r; }`,
    `export const variable: ${row}[] = [];`,
    `export class Property { row?: ${row}; }`,
    `export function argument() { return new Map<string, ${row}>(); }`,
    `export function asserted(x: unknown) { return x as ${row}; }`,
    `export function satisfied() { return { id: 1 } satisfies ${row}; }`,
    `export function guard(x: unknown): x is ${row} { return !!x; }`,
    `export type Alias = { row: ${row} };`,
    `export interface Member { row: ${row}; save(r: ${row}): void }`,
    `export interface Extended extends ${row} { more: 1 }`,
    `export abstract class Implemented implements ${row} { id = 1; }`,
    `export function byDefault(m: ${main}) { return m; }`,
    "",
  ].join("\n");

const USERS = ["Alias", "Extended", "Implemented", "Member", "Member.save", "Property", "argument", "asserted", "guard", "local", "parameter", "returned", "satisfied", "variable"];

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "package.json": '{"type":"module"}\n',
  "tsconfig.json": '{"compilerOptions":{"jsx":"preserve","strict":true,"allowImportingTsExtensions":true,"noEmit":true}}\n',
  "src/db/rows.ts": ROWS,
  "src/db/index.ts": "export * from './rows.ts';\nexport type { Row as Line } from './rows.ts';\nexport { default as Main } from './rows.ts';\nexport * as shapes from './rows.ts';\n",
  "src/direct.ts": uses("import type Main from './db/rows.ts';\nimport { type Row } from './db/rows.ts';", "Row", "Main"),
  "src/through.tsx": uses("import type { Line as R, Main } from './db/index.ts';", "R", "Main"),
  "src/spaced.ts": uses("import type * as ns from './db/index.ts';", "ns.Row", "ns.Main"),
  "src/nested.ts": uses("import { shapes } from './db/index.ts';", "shapes.Row", "shapes.default"),
  "src/values.ts": [
    "import { CONFIG, Color, type load } from './db/index.ts';",
    "import type { Shelf } from './db/index.ts';",
    "export function size(k: keyof typeof CONFIG) { return k; }",
    "export type Loaded = ReturnType<typeof load>;",
    "export function red(c: Color.Red) { return c; }",
    "export function names(c: keyof typeof Color) { return c; }",
    "export function hold(s: Shelf) { return s; }",
    "export function callsUser() { return hold(null as never); }",
    "",
  ].join("\n"),
  "src/none.ts": [
    "import type { Database } from 'bun:sqlite';",
    "import type { Gone } from './db/index.ts';",
    "export function generic<Row>(r: Row): Row { return r; }",
    "export function shadowed() { type Row = 1; const r: Row = 1; return r; }",
    "export type Inferred<T> = T extends (infer Row)[] ? Row : never;",
    "export type Mapped<T> = { [Row in keyof T]: Row };",
    "export function outside(p: Promise<string>, d: Database, g: Gone, w: Row) { return [p, d, g, w]; }",
    "",
  ].join("\n"),
  "src/local.ts": [
    "interface Item { file: 1 }", //                                      1
    "export function first() {", //                                       2
    "  interface Item { a: 1 }", //                                       3
    "  interface Item { b: 2 }", //                                       4
    "  class Cell { x = 1; }", //                                         5
    "  function reads(i: Item, c: Cell) { return [i, c]; }", //           6
    "  if (reads.length) {", //                                           7
    "    type Item = 2;", //                                              8
    "    const within = (i: Item) => i;", //                              9
    "    return within;", //                                              10
    "  }", //                                                             11
    "  return reads;", //                                                 12
    "}", //                                                               13
    "export function second() {", //                                      14
    "  type Item = 3;", //                                                15
    "  class Cell { y = 2; }", //                                         16
    "  const takes = (i: Item, c: Cell, of: typeof Cell) => [i, c, of];", // 17
    "  return takes;", //                                                 18
    "}", //                                                               19
    "export function third(i: Item) { return i; }", //                    20
    "",
  ].join("\n"),
  "tests/rows.test.ts": "import type { Row } from '../src/db/rows.ts';\nexport function fake(): Row { return { id: 1 }; }\n",
};

let scratch: string;

beforeAll(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-type-uses-")));
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe.each(["name-based", "type-based"])("a use of a type, %s", (strategy) => {
  let repo: string;
  let commit: string;

  const run = async (...args: string[]): Promise<string> => {
    const [out, err]: [string[], string[]] = [[], []];
    const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd: repo });
    expect([code, errorsOf(err)]).toEqual([0, ""]);
    return out.join("\n");
  };
  const ask = <T>(answer: (db: ReturnType<typeof openGraphDb>) => T): T => {
    const db = openGraphDb(repo);
    try {
      return answer(db);
    } finally {
      db.close();
    }
  };
  const card = (name: string) => ask((db) => lookupSymbol(db, MAIN_LAYER, name, "src/db/rows.ts")).cards[0]!;
  /** The type users of a symbol of src/db/rows.ts, as "path name", sorted. */
  const users = (name: string): string[] => (card(name).typeUsers ?? []).map((r) => `${r.path} ${r.qualifiedName}`).sort();
  const ofRow = (strings: readonly string[]) =>
    [...["src/direct.ts", "src/nested.ts", "src/spaced.ts", "src/through.tsx"].flatMap((file) => USERS.map((user) => `${file} ${user}`)), ...["Main", "Rows", "own"].map((n) => `src/db/rows.ts ${n}`), ...strings].sort();

  beforeAll(async () => {
    repo = path.join(scratch, strategy);
    commit = gitRepo(repo, FILES);
    await run("index", "--strategy", strategy);
  });

  test("the edges of a type hold every kind of use, by each way to import it, and none from a name that hides it or is not of the repo", () => {
    const edges = ask(
      (db) =>
        db
          .query(
            `SELECT s.path || ' ' || s.qualified_name AS user, d.qualified_name AS type FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
             WHERE e.layer = ? AND e.kind = 'uses_type' AND d.path = 'src/db/rows.ts' ORDER BY 1`,
          )
          .all(MAIN_LAYER) as { user: string; type: string }[],
    );
    const into = (type: string) => edges.filter((e) => e.type === type).map((e) => e.user);
    expect(into("Row").sort()).toEqual(ofRow(["tests/rows.test.ts fake"]));
    expect(into("Main").sort()).toEqual(["src/direct.ts byDefault", "src/nested.ts byDefault", "src/spaced.ts byDefault", "src/through.tsx byDefault"]);
    expect(edges.filter((e) => e.user.startsWith("src/none.ts"))).toEqual([]);
    expect(ask((db) => db.query("SELECT count(*) AS n FROM edges WHERE kind = 'uses_type' AND dst_id IS NULL").get())).toEqual({ n: 0 });
  });

  test("a use links to the type of its name declared nearest around it, each scope's a symbol of its own", async () => {
    const rows = ask(
      (db) =>
        db
          .query(
            `SELECT s.qualified_name || ' ' || d.qualified_name || '@' || d.start_line AS edge FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
             WHERE e.layer = ? AND e.kind = 'uses_type' AND s.path = 'src/local.ts' ORDER BY 1`,
          )
          .all(MAIN_LAYER) as { edge: string }[],
    );
    expect(rows.map((r) => r.edge)).toEqual(["reads Cell@5", "reads Item@3", "takes Cell@16", "takes Item@15", "third Item@1", "within Item@8"]);
    // The two declarations of one scope are one interface.
    const items = ask((db) => db.query("SELECT start_line AS line FROM symbols WHERE layer = ? AND path = 'src/local.ts' AND name = 'Item' ORDER BY 1").all(MAIN_LAYER)) as { line: number }[];
    expect(items.map((i) => i.line)).toEqual([1, 3, 8, 15]);
    const unused = ask((db) => deadCode(db, MAIN_LAYER, { category: "unused", kind: "type", limit: 200 })).rows.map((r) => r.qualifiedName);
    expect(unused).not.toContain("Cell");
  });

  test("a card lists its type users apart from its callers, capped and counted", async () => {
    const row = card("Row");
    expect(row.callers).toEqual([]);
    expect(row.typeUsers).toHaveLength(50);
    expect(row.more.typeUsers).toBe(ofRow(["tests/rows.test.ts fake"]).length - 50);
    expect(users("Color")).toEqual(["src/values.ts names", "src/values.ts red"]);
    expect(users("CONFIG")).toEqual(["src/values.ts size"]);
    expect(users("load")).toEqual(["src/values.ts Loaded"]);
    expect(card("own").typeUsers).toBeUndefined();
    expect(card("own").more.typeUsers).toBeUndefined();
    expect(await run("symbol", "Color")).toContain("  used as a type by:\n    red  src/values.ts:5\n    names  src/values.ts:6");
  });

  test("impact lists the production code that uses a type one step from it, and goes no further", async () => {
    const answer = ask((db) => impact(db, MAIN_LAYER, "Shelf"));
    if (answer.symbol === null) throw new Error("no Shelf");
    expect(answer.callers.map((c) => [c.qualifiedName, c.depth, c.typeUse])).toEqual([["hold", 1, "hold uses Shelf as a type"]]);
    expect(await run("impact", "Shelf")).toContain("   1  hold  src/values.ts:7  uses Shelf as a type");
    const row = ask((db) => impact(db, MAIN_LAYER, "Row", { path: "src/db/rows.ts", limit: 200 }));
    if (row.symbol === null) throw new Error("no Row");
    expect(row.callers.map((c) => `${c.path} ${c.qualifiedName}`).sort()).toEqual(ofRow([]));
  });

  test("no test comes by a use of a type, and no edge between areas", () => {
    const answer = ask((db) => testsFor(db, MAIN_LAYER, ["src/values.ts#hold", "src/direct.ts#guard"]));
    expect(answer.tests).toEqual([]);
    // The test file imports Row; the function in it that names Row adds nothing to that.
    expect(card("Row").tests).toEqual(["tests/rows.test.ts"]);
    expect(card("Rows").tests).toEqual([]);
    const db = openGraphDb(repo);
    try {
      upsertArea(db, ACTOR, { name: "db", purpose: "The rows.", include: ["src/db/**"], exclude: [] }, commit);
      upsertArea(db, ACTOR, { name: "values", purpose: "The values.", include: ["src/values.ts"], exclude: [] }, commit);
      const between = areaEdges(db, MAIN_LAYER, { from: "values", to: "db" });
      if (between.view !== "pairs") throw new Error(`expected pairs, got ${between.view}`);
      expect(new Set(between.pairs.flatMap((p) => p.samples.map((s) => s.kind)))).toEqual(new Set(["import"]));
    } finally {
      db.close();
    }
  });

  test("a class used as a type is not unused; one only it names is", () => {
    const unused = ask((db) => deadCode(db, MAIN_LAYER, { category: "unused", kind: "type", limit: 200 })).rows.map((r) => r.qualifiedName);
    expect(unused).toContain("Lonely");
    expect(unused).not.toContain("Shelf");
  });

  test("diff lists the users of a changed type among its callers, their edge a use of a type", async () => {
    const after = commitFiles(repo, { "src/db/rows.ts": ROWS.replace("Red, Blue", "Red, Green") }, "green");
    const text = await run("diff", commit, after, "--strategy", strategy);
    expect(text).toContain("    callers (2):\n      function src/values.ts#red:5 (uses_type)\n      function src/values.ts#names:6 (uses_type)");
  });

  test("diff names a type of a function by the function, and changes that one alone", async () => {
    const after = commitFiles(repo, { "src/local.ts": FILES["src/local.ts"]!.replace("type Item = 3;", "type Item = 4;") }, "four");
    const answer = JSON.parse(await run("diff", `${after}~1`, after, "--strategy", strategy, "--json")) as { changed: { items: { base: { kind: string; qualifiedName: string } }[] } };
    expect(answer.changed.items.map((r) => r.base).filter((s) => s.kind === "type").map((s) => s.qualifiedName)).toEqual(["second › Item"]);
  });
});
