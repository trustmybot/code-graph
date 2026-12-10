// A call that can go to more than one declaration (trustmybot/tmb#344, CODE_GRAPH.md "Name-based and type-based
// resolution"): it resolves to each one that is a node, and is resolved when at least one is. This holds
// only where the language's rule proves each one:
// - a member of a union or an intersection type is each member type's own member, so a call of it
//   can go to each (the compiler gives one symbol per member type);
// - an overload set is one function: its signatures have no body, so its one definition is the node;
// - a merged declaration (a class with an interface and a namespace of its name, a function with a
//   namespace) is one name: a call of it goes to the declaration that runs, the class or the function;
//   when none runs, as a method of an interface declared twice, to each declaration (trustmybot/tmb#373).
// Several declarations that merely share a name, such as a function declared twice in one scope,
// stay unresolved: only one of them runs, and which is not proven here.
// Name-based resolution (name-based resolution) have no type for a value of a union, so they leave those calls unresolved,
// and they take an interface declared twice for two types of one name, so its method too.
// Each expectation is read off the rule, not off the graph's output.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { checkLayer, commitTexts, compilerProgram } from "../benchmark/typescript_edges.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

// Type-based resolution loads the TypeScript compiler from code-graph's tools folder; the setup installs code-graph's pinned copy.
beforeAll(installPinnedTools);

let project: string;

/** Commits the files with the record ignored, as the first commit, and returns it. */
function commit(files: Record<string, string>): string {
  return commitFiles(project, { ".gitignore": `${RECORD_IGNORE}node_modules/\n`, ...files });
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-several-")));
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

const lines = (...l: string[]) => [...l, ""].join("\n");

const FILES = {
  // Two classes of the repo, one with an overload set.
  "src/shapes.ts": lines(
    "export class Circle {",
    "  area(): number {",
    "    return 3;",
    "  }",
    "  scale(by: string): Circle;",
    "  scale(by: number): Circle;",
    "  scale(by: unknown): Circle {",
    "    return this;",
    "  }",
    "}",
    "export class Square {",
    "  area(): number {",
    "    return 4;",
    "  }",
    "  scale(by: number): Square {",
    "    return this;",
    "  }",
    "  toString(): string {",
    '    return "square";',
    "  }",
    "}",
  ),
  // A class merged with an interface and a namespace of its name; a function merged with a namespace.
  "src/cart.ts": lines(
    "export class Cart {",
    "  total(): number {",
    "    return 1;",
    "  }",
    "}",
    "export interface Cart {",
    "  total(): number;",
    "}",
    "export namespace Cart {",
    "  export const currency = 'EUR';",
    "}",
    "export class Basket {",
    "  total(): number {",
    "    return 2;",
    "  }",
    "}",
    "export function format(c: Cart): string {",
    "  return String(c.total());",
    "}",
    "export namespace format {",
    "  export const separator = ',';",
    "}",
  ),
  "src/use.ts": lines(
    'import { Circle, Square } from "./shapes";',
    'import { Basket, Cart, format } from "./cart";',
    "export function areaOf(shape: Circle | Square): number {",
    "  return shape.area();",
    "}",
    "export function both(shape: Circle & Square): number {",
    "  return shape.area();",
    "}",
    "export function grow(shape: Circle | Square): Circle | Square {",
    "  return shape.scale(2);",
    "}",
    "export function growCircle(circle: Circle): Circle {",
    '  return circle.scale("twice");',
    "}",
    "export function label(shape: Square | Date): string {",
    "  return shape.toString();",
    "}",
    "export function make(): Cart {",
    "  return new Cart();",
    "}",
    "export function shown(c: Cart): string {",
    "  return format(c);",
    "}",
    "export function sum(bag: Cart | Basket): number {",
    "  return bag.total();",
    "}",
  ),
  // An interface declared twice in one file: one merged interface, whose method has two declarations and no body (trustmybot/tmb#373).
  "src/store.ts": lines(
    "export interface Store {",
    "  get(k: string): string;",
    "}",
    "export interface Store {",
    "  get(k: number): string;",
    "}",
    "export function fetchOne(s: Store): string {",
    '  return s.get("a");',
    "}",
  ),
  // A function declared twice in one scope: only the second runs, so the two merely share a name.
  "src/legacy.js": lines("function pick() {", "  return 1;", "}", "function pick() {", "  return 2;", "}", "export function choose() {", "  return pick();", "}"),
};

type Row = { src: string; name: string; pos: number; dst: string | null; state: string | null; strategy: string | null };

function rows(db: Database, layer: string): Row[] {
  return db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name AS name, e.pos, d.path || ':' || d.qualified_name AS dst, e.call_state AS state, e.strategy
         FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.kind IN ('calls', 'instantiates')`,
    )
    .all(layer) as Row[];
}

/** The one call of `name` that `src` makes: its state, and every node it resolves to, sorted. */
function callOf(all: Row[], src: string, name: string): { state: string | null; links: string[] } {
  const mine = all.filter((r) => r.src === src && r.name === name);
  const positions = new Set(mine.map((r) => r.pos));
  if (positions.size !== 1) throw new Error(`${positions.size} calls of ${name} in ${src}`);
  // A call is in exactly one state, however many resolves it has.
  const states = mine.filter((r) => r.state !== null);
  if (states.length !== 1) throw new Error(`the call of ${name} in ${src} has ${states.length} states`);
  return { state: states[0]!.state, links: mine.flatMap((r) => (r.dst === null ? [] : [r.dst])).sort() };
}

async function build(strategy: "name-based" | "type-based") {
  const sha = commit(FILES);
  const db = openGraphDb(project, null);
  await buildLayer(db, project, sha, "g", { force: true, strategy });
  return { db, sha, all: rows(db, "g") };
}

describe("type-based resolution: a call that can go to more than one declaration", () => {
  test("a call on a value of a union of two classes of the repo resolves to each class's method", async () => {
    const { db, all } = await build("type-based");
    expect(callOf(all, "src/use.ts:areaOf", "area")).toEqual({ state: "resolved", links: ["src/shapes.ts:Circle.area", "src/shapes.ts:Square.area"] });
    expect(all.filter((r) => r.src === "src/use.ts:areaOf" && r.name === "area").every((r) => r.strategy === "type-based")).toBe(true);
    db.close();
  });

  test("a call on a value of an intersection resolves to each member type's method", async () => {
    const { db, all } = await build("type-based");
    expect(callOf(all, "src/use.ts:both", "area")).toEqual({ state: "resolved", links: ["src/shapes.ts:Circle.area", "src/shapes.ts:Square.area"] });
    db.close();
  });

  test("an overload set is its one definition; on a union it resolves to each class's", async () => {
    const { db, all } = await build("type-based");
    expect(callOf(all, "src/use.ts:growCircle", "scale")).toEqual({ state: "resolved", links: ["src/shapes.ts:Circle.scale"] });
    expect(callOf(all, "src/use.ts:grow", "scale")).toEqual({ state: "resolved", links: ["src/shapes.ts:Circle.scale", "src/shapes.ts:Square.scale"] });
    db.close();
  });

  test("a declaration outside the repo is left out; the call resolves to the node", async () => {
    const { db, all } = await build("type-based");
    expect(callOf(all, "src/use.ts:label", "toString")).toEqual({ state: "resolved", links: ["src/shapes.ts:Square.toString"] });
    db.close();
  });

  test("a merged declaration resolves to the declaration that runs: the class, the function, the class's method", async () => {
    const { db, all } = await build("type-based");
    expect(callOf(all, "src/use.ts:make", "Cart")).toEqual({ state: "resolved", links: ["src/cart.ts:Cart"] });
    expect(callOf(all, "src/use.ts:shown", "format")).toEqual({ state: "resolved", links: ["src/cart.ts:format"] });
    expect(callOf(all, "src/cart.ts:format", "total")).toEqual({ state: "resolved", links: ["src/cart.ts:Cart.total"] });
    expect(callOf(all, "src/use.ts:sum", "total")).toEqual({ state: "resolved", links: ["src/cart.ts:Basket.total", "src/cart.ts:Cart.total"] });
    db.close();
  });

  test("an interface declared twice is one merged interface: a call of its method resolves to each declaration of it", async () => {
    const { db, all } = await build("type-based");
    expect(callOf(all, "src/store.ts:fetchOne", "get")).toEqual({ state: "resolved", links: ["src/store.ts:Store.get", "src/store.ts:Store.get"] });
    db.close();
  });

  test("a function declared twice in one scope merely shares its name: the call is unresolved", async () => {
    const { db, all } = await build("type-based");
    expect(callOf(all, "src/legacy.js:choose", "pick")).toEqual({ state: "unresolved", links: [] });
    db.close();
  });

  test("the judge finds every edge right, and every call is counted once", async () => {
    const { db, sha } = await build("type-based");
    const texts = commitTexts(project, sha);
    const { edges, calls } = checkLayer(db, compilerProgram(project, sha, texts), texts, "g");
    expect(edges.wrong).toEqual([]);
    expect(edges.right).toBe(edges.edges);
    expect(calls.differ).toEqual([]);
    expect(calls.classified).toBe(calls.compiler);
    db.close();
  });
});

describe("name-based resolution: name-based resolution have no type for a value of a union", () => {
  test("the calls on a union are unresolved, and the twice-declared function is unresolved", async () => {
    const { db, all } = await build("name-based");
    expect(callOf(all, "src/use.ts:areaOf", "area").links).toEqual([]);
    expect(callOf(all, "src/use.ts:grow", "scale").links).toEqual([]);
    expect(callOf(all, "src/use.ts:sum", "total").links).toEqual([]);
    expect(callOf(all, "src/legacy.js:choose", "pick")).toEqual({ state: "unresolved", links: [] });
    // An interface declared twice is two types of one name to name-based resolution, which prove no one of them.
    expect(callOf(all, "src/store.ts:fetchOne", "get")).toEqual({ state: "unresolved", links: [] });
    db.close();
  });
});
