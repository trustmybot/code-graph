// Three kinds of call whose callee is no name, which type-based resolution answers from the
// compiler's own facts (README.md beside the TypeScript rules, "Where a call goes"):
// - `super(...)` is answered as a construction of the class's base: the symbol of the `extends`
//   expression, as `new Base(...)` is. It resolves to the node `new Base(...)` gets, is external
//   when the base is declared only outside the repo, and is unresolved when the base is no name the
//   compiler gives a symbol for, such as a mixin call;
// - a dynamic `import(...)` calls the language's module loader, no code of the repo: external. An
//   `import("m")` written in a type runs nothing and is no call;
// - any other callee that is no name, as `f()()` or `a[k]()`, is external only when the call's
//   resolved signature is declared outside the repo by code that runs, a function, a method, a
//   constructor or a class; a signature that is only a type (a function type, an interface's call
//   signature or method signature) says nothing of which function runs, and leaves it unresolved,
//   as does one declared in the repo or none. A callee with several values (`a ?? b`, a
//   conditional) is external only when each value is proven external;
// - the callee's text is read through its parentheses and prefix operators the one way the rules
//   read it, so `(await getF())()` is named `getF()` by both;
// - two calls of one file that share a key (where the call starts, and the callee's text cut to
//   its longest) are both unresolved, whatever either one's answer would be.
// Each expectation is read off those rules, on a small made-up repo with a made-up installed package.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../../src/build.ts";
import { clip } from "../../../src/languages/kit.ts";
import { CALLEE_TEXT_MAX } from "../../../src/languages/typescript/rules.ts";
import { openGraphDb } from "../../../src/database/db.ts";
import { checkLayer, commitTexts, compilerProgram } from "../../benchmark/typescript_edges.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { git } from "../../lib/git.ts";
import { commitFiles, RECORD_IGNORE, writeFiles } from "../../lib/project.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const lines = (...l: string[]) => [...l, ""].join("\n");

// An installed package, which git does not hold: its declarations are outside the repo.
const INSTALLED = {
  "node_modules/shapes-kit/package.json": JSON.stringify({ name: "shapes-kit", version: "1.0.0", types: "index.d.ts" }),
  "node_modules/shapes-kit/index.d.ts": lines(
    "export declare class Shape {",
    "  constructor(name: string);",
    "}",
    "export declare function scaler(by: number): (n: number) => number;",
    "export type Handler = () => void;",
    "export interface Plugin {",
    "  (target: object): void;",
    "}",
    "export declare function inner(n: number): number;",
    "export declare function other(n: number): number;",
    "export declare function outer(): typeof inner;",
    "export declare function getF(): Promise<typeof inner>;",
    "export declare function run<T>(f: T): T;",
    "export declare function wrap(label: string): typeof run;",
    "export declare function shapeMaker(): typeof Shape;",
    "export declare function anyMaker(): new () => object;",
    "export declare function tag(parts: TemplateStringsArray): string;",
    "export declare function tagOf(): typeof tag;",
    "export declare function tagType(): (parts: TemplateStringsArray) => string;",
  ),
};

// A label long enough that the callee texts of the middle and the outer call of a curried chain
// both pass the cut (CALLEE_TEXT_MAX), so both are cut to the same text.
const LONG = "x".repeat(90);

const FILES = {
  "src/base.ts": lines(
    "export class Base {",
    "  constructor(public id: number) {}",
    "}",
    "export namespace kinds {",
    "  export class Plain {}",
    "}",
    "export function mix<T extends new (...a: any[]) => object>(c: T): T {",
    "  return c;",
    "}",
  ),
  "src/classes.ts": lines(
    'import { Base, kinds, mix } from "./base";',
    'import { Shape } from "shapes-kit";',
    "export function make(): Base {",
    "  return new Base(1);",
    "}",
    "export class Child extends Base {",
    "  constructor() {",
    "    super(2);",
    "  }",
    "}",
    "export class Qualified extends kinds.Plain {",
    "  constructor() {",
    "    super();",
    "  }",
    "}",
    "export class Failure extends Error {",
    "  constructor(message: string) {",
    "    super(message);",
    "  }",
    "}",
    "export class Square extends Shape {",
    "  constructor() {",
    '    super("square");',
    "  }",
    "}",
    "export class Mixed extends mix(Base) {",
    "  constructor() {",
    "    super(3);",
    "  }",
    "}",
  ),
  "src/other.ts": lines("export const answer = 42;"),
  "src/loads.ts": lines(
    "export async function loads() {",
    '  return await import("./other");',
    "}",
    'export function typed(a: import("./other").Missing): import("./other").Missing {',
    "  return a;",
    "}",
  ),
  "src/unnamed.ts": lines(
    'import { scaler } from "shapes-kit";',
    "export function pick(): typeof Math.max {",
    "  return Math.max;",
    "}",
    "export function pickParse(): typeof parseInt {",
    "  return parseInt;",
    "}",
    "export function fromLibraryFunction() {",
    '  return pickParse()("1");',
    "}",
    "export function own(): (n: number) => number {",
    "  return (n) => n;",
    "}",
    "export function fromLibrary() {",
    "  return pick()(1, 2);",
    "}",
    "export function byIndex() {",
    '  return Math["max"](1, 2);',
    "}",
    "export function fromPackage() {",
    "  return scaler(2)(3);",
    "}",
    "export function fromRepo() {",
    "  return own()(4);",
    "}",
    "export function untyped(x: any) {",
    "  return x.y()();",
    "}",
  ),
  "src/typed.ts": lines(
    'import { type Handler, type Plugin, anyMaker, getF, inner, other, outer, shapeMaker, tagOf, tagType, wrap } from "shapes-kit";',
    "export function work(): void {}",
    "export function mk(): Handler {",
    "  return () => work();",
    "}",
    "export function viaHandler() {",
    "  mk()();",
    "}",
    "export function deco(): Plugin {",
    "  return () => work();",
    "}",
    "export class Foo {}",
    "export function viaPlugin() {",
    "  deco()(Foo);",
    "}",
    "export function viaFunction() {",
    "  return outer()(1);",
    "}",
    "export async function viaAwait() {",
    "  return (await getF())(1);",
    "}",
    "export function repoFn(): void {}",
    "export function curriedLong() {",
    `  wrap("${LONG}")(repoFn)();`,
    "}",
    "export function curriedShort() {",
    '  wrap("s")(repoFn)();',
    "}",
    "export function constructs() {",
    "  return new (shapeMaker())();",
    "}",
    "export function constructsType() {",
    "  return new (anyMaker())();",
    "}",
    "export function tagged() {",
    "  return tagOf()`a`;",
    "}",
    "export function taggedType() {",
    "  return tagType()`a`;",
    "}",
    "export function local(n: number): number {",
    "  return n;",
    "}",
    "export function branches(c: boolean) {",
    "  return (c ? inner : other)(1);",
    "}",
    "export function branchInRepo(c: boolean) {",
    "  return (c ? inner : local)(1);",
    "}",
    "export function branchOfType(o: { f?: (n: number) => number }) {",
    "  return (o.f ?? inner)(1);",
    "}",
  ),
  "src/plain.js": lines(
    'import { outer, scaler } from "shapes-kit";',
    "export function jsFunction() {",
    "  return outer()(1);",
    "}",
    "export function jsType() {",
    "  return scaler(2)(3);",
    "}",
  ),
};

type Row = { src: string; name: string; pos: number; dst: string | null; state: string | null };

function rows(db: Database, layer: string): Row[] {
  return db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name AS name, e.pos, d.path || ':' || d.qualified_name AS dst, e.call_state AS state
         FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.kind IN ('calls', 'instantiates')`,
    )
    .all(layer) as Row[];
}

/** The one call of `name` that `src` makes: its state, and every node it resolves to, sorted. */
function callOf(all: Row[], src: string, name: string): { state: string | null; links: string[] } {
  const mine = all.filter((r) => r.src === src && r.name === name);
  const positions = new Set(mine.map((r) => r.pos));
  if (positions.size !== 1) throw new Error(`${positions.size} calls of ${name} in ${src}: ${JSON.stringify(all.filter((r) => r.src === src))}`);
  const states = mine.filter((r) => r.state !== null);
  if (states.length !== 1) throw new Error(`the call of ${name} in ${src} has ${states.length} states`);
  return { state: states[0]!.state, links: mine.flatMap((r) => (r.dst === null ? [] : [r.dst])).sort() };
}

let project: string;
let sha: string;
let db: Database;
let all: Row[];

beforeAll(async () => {
  // Type-based resolution loads the TypeScript compiler from code-graph's tools folder; the setup installs code-graph's pinned copy.
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-settled-calls-")));
  git(project, "init", "-q", "-b", "main");
  writeFiles(project, INSTALLED);
  sha = commitFiles(project, { ".gitignore": `${RECORD_IGNORE}node_modules/\n`, ...FILES });
  db = openGraphDb(project, null);
  await buildLayer(db, project, sha, "g", { force: true, strategy: "type-based" });
  all = rows(db, "g");
});

afterAll(() => {
  db.close();
  rmSync(project, { recursive: true, force: true });
});

const constructorOf = (cls: string) => `src/classes.ts:${cls}.constructor`;

describe("type-based resolution: super(...) is a construction of the class's base", () => {
  test("a base class of the repo: super resolves to the node a new of the base gets", () => {
    const made = callOf(all, "src/classes.ts:make", "Base");
    expect(made).toEqual({ state: "resolved", links: ["src/base.ts:Base"] });
    expect(callOf(all, constructorOf("Child"), "super")).toEqual(made);
  });

  test("a base written as a member of a namespace resolves to that class", () => {
    expect(callOf(all, constructorOf("Qualified"), "super")).toEqual({ state: "resolved", links: ["src/base.ts:Plain"] });
  });

  test("a base declared only outside the repo, by the compiler's library or an installed package, is external", () => {
    expect(callOf(all, constructorOf("Failure"), "super")).toEqual({ state: "external", links: [] });
    expect(callOf(all, constructorOf("Square"), "super")).toEqual({ state: "external", links: [] });
  });

  test("a base that is a mixin call, no name, leaves super unresolved", () => {
    expect(callOf(all, constructorOf("Mixed"), "super")).toEqual({ state: "unresolved", links: [] });
  });
});

describe("type-based resolution: a dynamic import calls the module loader", () => {
  test("import(...) in an expression is a call in state external, even of a file of the repo", () => {
    expect(callOf(all, "src/loads.ts:loads", "import")).toEqual({ state: "external", links: [] });
  });

  test('import("m") in a type is no call', () => {
    expect(all.filter((r) => r.src === "src/loads.ts:typed")).toEqual([]);
  });
});

describe("type-based resolution: a callee that is no name is answered by the call's resolved signature", () => {
  test("a signature declared by a function of the compiler's library is external", () => {
    expect(callOf(all, "src/unnamed.ts:fromLibraryFunction", "pickParse()")).toEqual({ state: "external", links: [] });
  });

  test("a signature declared by a function of an installed package is external", () => {
    expect(callOf(all, "src/typed.ts:viaFunction", "outer()")).toEqual({ state: "external", links: [] });
  });

  test("a method signature of an interface of the library, as Math's max, is only a type: f()() is unresolved", () => {
    expect(callOf(all, "src/unnamed.ts:fromLibrary", "pick()")).toEqual({ state: "unresolved", links: [] });
  });

  test("an element access with a string key is answered as its property access: Math[\"max\"] is external, as Math.max is", () => {
    expect(callOf(all, "src/unnamed.ts:byIndex", 'Math["max"]')).toEqual({ state: "external", links: [] });
  });

  test("a function type declared in an installed package says nothing of which function runs: unresolved", () => {
    expect(callOf(all, "src/unnamed.ts:fromPackage", "scaler(2)")).toEqual({ state: "unresolved", links: [] });
    expect(callOf(all, "src/typed.ts:viaHandler", "mk()")).toEqual({ state: "unresolved", links: [] });
  });

  test("a decorator factory whose return type is an outside interface's call signature leaves the call unresolved", () => {
    expect(callOf(all, "src/typed.ts:viaPlugin", "deco()")).toEqual({ state: "unresolved", links: [] });
  });

  test("a signature declared in the repo, or none, leaves the call unresolved", () => {
    expect(callOf(all, "src/unnamed.ts:fromRepo", "own()")).toEqual({ state: "unresolved", links: [] });
    expect(callOf(all, "src/unnamed.ts:untyped", "x.y()")).toEqual({ state: "unresolved", links: [] });
  });

  test("the named calls the callee is built from keep their own answers", () => {
    expect(callOf(all, "src/unnamed.ts:fromLibrary", "pick")).toEqual({ state: "resolved", links: ["src/unnamed.ts:pick"] });
    expect(callOf(all, "src/unnamed.ts:fromPackage", "scaler")).toEqual({ state: "external", links: [] });
  });

  test("a callee read through await and parentheses is named as the rules name it, and gets the compiler's answer", () => {
    expect(callOf(all, "src/typed.ts:viaAwait", "getF()")).toEqual({ state: "external", links: [] });
  });

  test("a callee that is no name in a new: a class of a package is external, a construct signature type unresolved", () => {
    expect(callOf(all, "src/typed.ts:constructs", "shapeMaker()")).toEqual({ state: "external", links: [] });
    expect(callOf(all, "src/typed.ts:constructsType", "anyMaker()")).toEqual({ state: "unresolved", links: [] });
  });

  test("a callee that is no name in a tagged template: a function of a package is external, a function type unresolved", () => {
    expect(callOf(all, "src/typed.ts:tagged", "tagOf()")).toEqual({ state: "external", links: [] });
    expect(callOf(all, "src/typed.ts:taggedType", "tagType()")).toEqual({ state: "unresolved", links: [] });
  });

  test("a callee with several values is external only when each value is", () => {
    expect(callOf(all, "src/typed.ts:branches", "c ? inner : other")).toEqual({ state: "external", links: [] });
    expect(callOf(all, "src/typed.ts:branchInRepo", "c ? inner : local")).toEqual({ state: "unresolved", links: [] });
    expect(callOf(all, "src/typed.ts:branchOfType", "o.f ?? inner")).toEqual({ state: "unresolved", links: [] });
  });

  test("a JavaScript file is answered by the same rules", () => {
    expect(callOf(all, "src/plain.js:jsFunction", "outer()")).toEqual({ state: "external", links: [] });
    expect(callOf(all, "src/plain.js:jsType", "scaler(2)")).toEqual({ state: "unresolved", links: [] });
  });
});

describe("type-based resolution: two calls that share a key are both unresolved", () => {
  /** The states of every call of `name` that `src` makes. */
  const statesOf = (src: string, name: string) =>
    all
      .filter((r) => r.src === src && r.name === name && r.state !== null)
      .map((r) => r.state)
      .sort();

  test("short callee texts: the middle call of a curried chain, through an outside function, is external, the outer call, a repo function, unresolved", () => {
    expect(callOf(all, "src/typed.ts:curriedShort", 'wrap("s")')).toEqual({ state: "external", links: [] });
    expect(callOf(all, "src/typed.ts:curriedShort", 'wrap("s")(repoFn)')).toEqual({ state: "unresolved", links: [] });
  });

  test("callee texts past the cut: the middle and the outer call share one key, and neither is external", () => {
    const cut = clip(`wrap("${LONG}")`, CALLEE_TEXT_MAX);
    expect(clip(`wrap("${LONG}")(repoFn)`, CALLEE_TEXT_MAX)).toBe(cut);
    expect(statesOf("src/typed.ts:curriedLong", cut)).toEqual(["unresolved", "unresolved"]);
  });
});

describe("type-based resolution: the three answers agree with the compiler", () => {
  test("the judge finds no edge wrong, and every call is counted once", () => {
    const texts = commitTexts(project, sha);
    const { edges, calls } = checkLayer(db, compilerProgram(project, sha, texts), texts, "g");
    expect(edges.wrong).toEqual([]);
    // The judge looks a call up by the name written at its position; `super` is a keyword, no
    // name, so the two edges of super calls into the repo have no ground truth there.
    expect(edges.notJudged.noGroundTruth).toBe(2);
    expect(edges.right + edges.notJudged.noGroundTruth).toBe(edges.edges);
    expect(calls.differ).toEqual([]);
    expect(calls.externalWrong).toEqual([]);
    expect(calls.classified).toBe(calls.compiler);
  });
});
