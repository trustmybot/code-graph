// The parity of the TypeScript compiler's Rust adapter (rust/tools/src/typescript.rs) with
// src/languages/typescript/tool.ts (docs/RUST_MIGRATION.md, "Step 3: the build, by type"): the
// adapter runs tool.ts in its own JS process (src/languages/typescript/process.ts) and answers each
// call of a repo as tool.ts does in the build's process, in value and in JSON text, with the same
// notes and the same places read. The cases: the TypeScript tool unit tests' fixtures
// (tests/unit/typescript/*.test.ts, read from their text), small repos for imports through tsconfig
// paths, a workspace package, classes with overrides, interfaces, generics, JSX, a .js file with
// JSDoc types, a call into an installed package and into a missing one, and a type error; the
// benchmark's hono at its pinned commit (skipped when it was not fetched); a compiler that does not
// load, a runtime that is not there and a script that exits early. Each case runs its process on
// Bun, the small repos on Node too. Each test asserts its case is present.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Node as TreeNode } from "web-tree-sitter";
import { isToolNode } from "../../../src/build.ts";
import { extractFile } from "../../../src/extract.ts";
import type { ToolAnswer, ToolCall, ToolNode } from "../../../src/languages/contract.ts";
import { javascript, tsx, typescript } from "../../../src/languages/typescript/index.ts";
import { typescriptCompiler } from "../../../src/languages/typescript/tool.ts";
import { loadParsers, type Parsers } from "../../../src/loader.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";
import { type CopyPlaces, findCopy } from "../../../src/tooling/tool-copy.ts";
import { missingTools } from "../../../src/tooling/tool-install.ts";
import { toolLine, type ToolRow, toolRows } from "../../../src/tooling/tool-report.ts";
import { PINNED_HONO, pinnedRepo } from "../../lib/pinned-repo.ts";
import { dependencyFolder } from "../../lib/pinned-tools.ts";
import { ensureNativeAddon, expectSameAnswer, lines, ROOT } from "./parity.ts";

setDefaultTimeout(600_000);

/** The TypeScript compiler's exports of the addon. */
type TypeScriptAddon = {
  typescriptAnswer(input: string, runtime: string, script: string, compiler: string, repoDir: string): string;
  typescriptBuiltWith(places: string[]): string;
  toolsFindCopy(copy: string, places: string): string;
  toolsMissing(languages: string[], places: string): string;
  toolsRows(languages: string[], places: string): string;
  toolsLine(row: string): string;
};

const addon = (): TypeScriptAddon => createRequire(import.meta.url)(nativeAddonPath()) as TypeScriptAddon;

/** The process's script, and the copy of the compiler at code-graph's pin the tests load. */
const SCRIPT = path.join(ROOT, "src", "languages", "typescript", "process.ts");
const COMPILER = dependencyFolder("typescript5");

/** Bun, which runs these tests, and Node, found on the PATH. */
const BUN = process.execPath;
const NODE = spawnSync("sh", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim();

/** Node, or a failure naming it missing. */
function node(): string {
  if (NODE === "") throw new Error("no `node` on the PATH: these tests run the TypeScript compiler's process on Node too; install Node");
  return NODE;
}

type Language = "typescript" | "tsx" | "javascript";
const MODULES = [typescript, tsx, javascript];
const languageOf = (file: string): Language | undefined => MODULES.find((m) => m.endings.some((e) => file.endsWith(e)))?.name as Language | undefined;

let parsers: Parsers;
beforeAll(async () => {
  ensureNativeAddon();
  parsers = await loadParsers(["typescript", "tsx", "javascript"]);
});

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-typescript-")));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A repo: its files by path. A file under a `node_modules` folder is installed, on disk alone, never the commit's. */
type Repo = Record<string, string>;

const isInstalled = (file: string): boolean => file.split("/").includes("node_modules");

/** What the build hands the compiler: the files of its languages, the settings files, every other file of the commit to read, the graph's nodes and calls. */
type Input = { files: [string, string][]; configs: [string, string][]; commit: Record<string, string>; nodes: ToolNode[]; calls: ToolCall[] };

/** The input for a repo's files (toolEdges in src/build.ts). */
function toolInput(repo: Repo): Input {
  const input: Input = { files: [], configs: [], commit: {}, nodes: [], calls: [] };
  for (const [file, text] of Object.entries(repo)) {
    if (isInstalled(file)) continue;
    input.commit[file] = text;
    const language = languageOf(file);
    if (language === undefined) {
      if (file.endsWith(".json")) input.configs.push([file, text]);
      continue;
    }
    input.files.push([file, text]);
    const { symbols, edges } = extractFile(parsers, file, language, text);
    for (const s of symbols) if (isToolNode(s)) input.nodes.push({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line });
    for (const e of edges) if (e.call === 1 && e.pos !== undefined) input.calls.push({ path: file, pos: e.pos, name: e.dst_name, ...(e.inMacro === 1 ? { inMacro: true as const } : {}) });
  }
  return input;
}

/** Writes the repo's files, the installed ones with them, under a folder. */
function writeRepo(dir: string, repo: Repo): void {
  for (const [file, text] of Object.entries(repo)) {
    const at = path.join(dir, file);
    mkdirSync(path.dirname(at), { recursive: true });
    writeFileSync(at, text);
  }
}

/** What a run of the compiler tells the build: its answers, notes and places read, or that it cannot run, or the error it throws. */
type Heard = { answers: ToolAnswer[]; notes: string[]; readFrom: string[] } | { unavailable: string } | { error: string };

/** tool.ts's answers in this process, as the build opens and runs it. */
async function inProcess(input: Input, repoDir: string, compiler: string = COMPILER): Promise<Heard> {
  const opened = await typescriptCompiler.open(repoDir, { whose: "code-graph", path: compiler, version: "" }, loadParsers);
  if ("unavailable" in opened) return { unavailable: opened.unavailable };
  const notes: string[] = [];
  const readFrom: string[] = [];
  try {
    const answered = await opened.answer(
      { files: new Map(input.files), configs: new Map(input.configs), read: (rel) => input.commit[rel], nodes: input.nodes, calls: input.calls },
      (text) => notes.push(text),
      (places) => readFrom.push(...places),
    );
    if ("unavailable" in answered) return { unavailable: answered.unavailable };
    return { answers: answered, notes, readFrom };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** The adapter's answers, its process run on `runtime`: its JSON text, or the error it throws. */
function native(input: Input, repoDir: string, runtime: string, script = SCRIPT, compiler = COMPILER): { text: string } | { error: string } {
  try {
    return { text: addon().typescriptAnswer(JSON.stringify(input), runtime, script, compiler, repoDir) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

type Result = { heard: Heard; input: Input; repo: Repo };

/** Asserts the adapter answers the input as tool.ts does, on each runtime, in value and in JSON text. */
async function expectSameInput(input: Input, repoDir: string, runtimes: string[]): Promise<Heard> {
  expect(input.calls.length).toBeGreaterThan(0);
  const expected = await inProcess(input, repoDir);
  for (const runtime of runtimes) {
    const got = native(input, repoDir, runtime);
    if ("error" in expected) {
      expect(got).toEqual({ error: expected.error });
      continue;
    }
    if ("error" in got) throw new Error(`the adapter on ${runtime} failed: ${got.error}`);
    expectSameAnswer(JSON.parse(got.text), expected);
    // The same JSON text, key order and all.
    expect(got.text).toBe(JSON.stringify(expected));
  }
  return expected;
}

/** Writes the repo to the scratch folder and asserts the adapter answers its calls as tool.ts does, on Bun and on Node. */
async function expectSameTypeScript(repo: Repo, runtimes: string[] = [BUN, node()]): Promise<Result> {
  const dir = path.join(scratch, "repo");
  writeRepo(dir, repo);
  const input = toolInput(repo);
  return { heard: await expectSameInput(input, dir, runtimes), input, repo };
}

/** The answers of a run that answered. */
function answersOf(result: Result): ToolAnswer[] {
  if (!("answers" in result.heard)) throw new Error(`no answers: ${JSON.stringify(result.heard)}`);
  return result.heard.answers;
}

/** The answer for the one call of `name`, written in `file` when given. */
function answerFor(result: Result, name: string, file?: string): ToolAnswer {
  const at = result.input.calls.flatMap((c, i) => (c.name === name && (file === undefined || c.path === file) ? [i] : []));
  if (at.length !== 1) throw new Error(`${at.length} calls of ${name}`);
  return answersOf(result)[at[0]!]!;
}

/** A node by its index, as `file:name@line`. */
const nodeAt = (result: Result, index: number): string => {
  const n = result.input.nodes[index]!;
  return `${n.path}:${n.name}@${n.start}`;
};

/** The nodes an answer resolves to. */
const targetsOf = (result: Result, answer: ToolAnswer): string[] => ("nodes" in answer ? answer.nodes.map((n) => nodeAt(result, n)) : []);

/** The nodes of an answer's may edges, sorted. */
const mayOf = (result: Result, answer: ToolAnswer): string[] => ("may" in answer && answer.may !== undefined ? answer.may.flatMap((g) => g.nodes.map((n) => nodeAt(result, n))).sort() : []);

const TSCONFIG = (options: Record<string, unknown> = {}, more: Record<string, unknown> = {}): string =>
  JSON.stringify({ compilerOptions: { target: "es2022", module: "esnext", moduleResolution: "bundler", strict: true, ...options }, ...more });

/**
 * The repos the TypeScript tool unit tests write: each object literal of a test file whose keys are
 * paths, at least one of them TypeScript or JavaScript, evaluated with `lines`, `JSON` and the file's
 * top-level constants made of those alone, such as a tsconfig maker or the installed packages.
 */
function fixtureRepos(testFile: string): Repo[] {
  const source = readFileSync(path.join(ROOT, testFile), "utf8");
  const tree = parsers.get("typescript")!.parse(source);
  if (!tree) throw new Error(`no tree for ${testFile}`);
  const known: Record<string, unknown> = { lines };
  const evaluate = (text: string): unknown => new Function(...Object.keys(known), `"use strict"; return (${text});`)(...Object.values(known));
  for (const statement of tree.rootNode.namedChildren) {
    if (statement?.type !== "lexical_declaration") continue;
    for (const declarator of statement.namedChildren) {
      const name = declarator?.childForFieldName("name");
      const value = declarator?.childForFieldName("value");
      if (name?.type !== "identifier" || value == null) continue;
      try {
        known[name.text] = evaluate(value.text);
      } catch {
        // A constant made of names the test imports.
      }
    }
  }
  const repos: Repo[] = [];
  const walk = (node: TreeNode): void => {
    if (node.type === "object") {
      try {
        const value = evaluate(node.text);
        if (value !== null && typeof value === "object") {
          const entries = Object.entries(value as Record<string, unknown>);
          const isRepo = entries.length > 0 && entries.every(([k, v]) => typeof v === "string" && /^[\w@.\-/]+\.\w+$/.test(k));
          if (isRepo && entries.some(([k]) => !isInstalled(k) && languageOf(k) !== undefined)) repos.push(value as Repo);
        }
      } catch {
        // An object of names the test makes at run time.
      }
    }
    for (const child of node.namedChildren) if (child) walk(child);
  };
  walk(tree.rootNode);
  return repos;
}

describe("the TypeScript compiler's copy", () => {
  test("with no copy installed: the find order, the tools report and the missing tools answer alike", () => {
    const empty: CopyPlaces = { searchPath: path.join(scratch, "empty"), stateDir: path.join(scratch, "state") };
    const found = expectSameAnswer(JSON.parse(addon().toolsFindCopy(JSON.stringify({ tool: "the TypeScript compiler" }), JSON.stringify(empty))), findCopy(typescriptCompiler.copy, empty));
    expect(found).toMatchObject({ missing: expect.stringContaining("the TypeScript compiler") });
    const languages = ["typescript", "tsx", "javascript", "json"];
    const rows = expectSameAnswer<ToolRow[]>(JSON.parse(addon().toolsRows(languages, JSON.stringify(empty))), toolRows(languages, empty));
    expect(rows.map((r) => r.language)).toEqual(["typescript", "tsx", "javascript"]);
    expect(rows.map((row) => addon().toolsLine(JSON.stringify(row)))).toEqual(rows.map((row) => toolLine(row)));
    const missing = missingTools(languages, empty);
    expect(JSON.parse(addon().toolsMissing(languages, JSON.stringify(empty)))).toEqual({ offers: missing.offers.map(({ tool, languages, why }) => ({ tool, languages, why })), notes: missing.notes });
    expect(missing.offers.map((o) => o.languages)).toEqual([["typescript", "tsx", "javascript"]]);
  });

  test("with code-graph's copy in its tools folder: found alike", () => {
    const state = path.join(scratch, "state");
    const folder = path.join(state, "tools", "typescript");
    mkdirSync(path.dirname(folder), { recursive: true });
    symlinkSync(COMPILER, folder, "dir");
    const where: CopyPlaces = { searchPath: "", stateDir: state };
    const found = expectSameAnswer(JSON.parse(addon().toolsFindCopy(JSON.stringify({ tool: "the TypeScript compiler" }), JSON.stringify(where))), findCopy(typescriptCompiler.copy, where));
    expect(found).toMatchObject({ version: "5.9.3" });
  });

  test("what the answers rest on: the same packages of each installed packages' folder", () => {
    const folder = path.join(scratch, "node_modules");
    writeRepo(scratch, {
      "node_modules/zed/package.json": JSON.stringify({ version: "1.0.0" }),
      "node_modules/@scope/inner/package.json": JSON.stringify({ version: "2.1.0" }),
      "node_modules/Alpha/package.json": JSON.stringify({ name: "alpha" }),
      "node_modules/numbered/package.json": JSON.stringify({ version: 3 }),
      "node_modules/broken/package.json": "not json",
      "node_modules/.bin/x": "",
    });
    const places = [folder, path.join(scratch, "nowhere", "node_modules")];
    const expected = typescriptCompiler.builtWith(scratch, places, { whose: "code-graph", path: COMPILER, version: "" }).packages;
    expect(addon().typescriptBuiltWith(places)).toBe(expected);
    expect(expected).toBe(`${folder}: @scope/inner@2.1.0 Alpha@? broken@? numbered@3 zed@1.0.0\n${places[1]}: none`);
  });
});

describe("the TypeScript tool unit tests' fixtures", () => {
  const files = readdirSync(path.join(ROOT, "tests", "unit", "typescript"))
    .filter((f) => f.endsWith(".test.ts"))
    .map((f) => `tests/unit/typescript/${f}`);

  test("every fixture repo of every test file is answered alike on Bun, and the first of each on Node", async () => {
    let repos = 0;
    let calls = 0;
    const from = new Set<string>();
    for (const file of files) {
      for (const [i, repo] of fixtureRepos(file).entries()) {
        const input = toolInput(repo);
        if (input.calls.length === 0) continue;
        const dir = path.join(scratch, `${path.basename(file, ".test.ts")}-${i}`);
        writeRepo(dir, repo);
        await expectSameInput(input, dir, i === 0 ? [BUN, node()] : [BUN]);
        repos++;
        calls += input.calls.length;
        from.add(file);
      }
    }
    // The fixtures of the may edge, outside, settled and reason tests, read from their text.
    for (const name of ["edges", "member-may-edges", "local-may-edges", "parameter-may-edges", "unresolved-reasons", "outside-produced", "outside-results", "settled-calls"]) {
      expect(from).toContain(`tests/unit/typescript/${name}.test.ts`);
    }
    expect(repos).toBeGreaterThan(10);
    expect(calls).toBeGreaterThan(100);
  });
});

describe("the TypeScript compiler's answers", () => {
  test("imports through tsconfig paths", async () => {
    const result = await expectSameTypeScript({
      "tsconfig.json": TSCONFIG({ baseUrl: ".", paths: { "@lib/*": ["src/lib/*"] } }, { include: ["src"] }),
      "src/lib/math.ts": lines("export function add(a: number, b: number): number {", "  return a + b;", "}"),
      "src/app.ts": lines('import { add } from "@lib/math";', "export function run(): number {", "  return add(1, 2);", "}"),
    });
    expect(targetsOf(result, answerFor(result, "add"))).toEqual(["src/lib/math.ts:add@1"]);
  });

  test("a workspace package, installed as a link to its folder", async () => {
    const repo = {
      "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }),
      "tsconfig.json": TSCONFIG(),
      "packages/core/package.json": JSON.stringify({ name: "@acme/core", version: "1.0.0", types: "src/index.ts", main: "src/index.ts" }),
      "packages/core/src/index.ts": lines("export function greet(name: string): string {", "  return `hi ${name}`;", "}"),
      "packages/app/src/main.ts": lines('import { greet } from "@acme/core";', "export function main(): string {", '  return greet("x");', "}"),
    };
    const dir = path.join(scratch, "repo");
    mkdirSync(path.join(dir, "node_modules", "@acme"), { recursive: true });
    symlinkSync(path.join(dir, "packages", "core"), path.join(dir, "node_modules", "@acme", "core"), "dir");
    const result = await expectSameTypeScript(repo);
    expect(targetsOf(result, answerFor(result, "greet"))).toEqual(["packages/core/src/index.ts:greet@1"]);
  });

  test("classes with overrides, and a member with no body that the repo fills: may edges", async () => {
    const file = "src/shapes.ts";
    const result = await expectSameTypeScript({
      "tsconfig.json": TSCONFIG(),
      [file]: lines(
        "export abstract class Shape {", //                    1
        "  abstract area(): number;", //                       2
        "  twice(): number {", //                              3
        "    return this.area() * 2;", //                      4
        "  }", //                                              5
        "}", //                                                6
        "export class Circle extends Shape {", //              7
        "  area(): number {", //                               8
        "    return 3;", //                                    9
        "  }", //                                              10
        "}", //                                                11
        "export class Square extends Shape {", //              12
        "  area(): number {", //                               13
        "    return 4;", //                                    14
        "  }", //                                              15
        "}", //                                                16
        "export function total(s: Shape): number {", //        17
        "  return s.area() + new Circle().area();", //         18
        "}", //                                                19
        "export interface Plugin {", //                        20
        "  run: () => number;", //                             21
        "}", //                                                22
        "export function alpha(): number {", //                23
        "  return 1;", //                                      24
        "}", //                                                25
        "export function beta(): number {", //                 26
        "  return 2;", //                                      27
        "}", //                                                28
        "const one: Plugin = { run: alpha };", //              29
        "const two: Plugin = { run: beta };", //               30
        "export function start(p: Plugin): number {", //       31
        "  return p.run() + one.run() + two.run();", //        32
        "}", //                                                33
      ),
    });
    const calls = result.input.calls.map((c, i) => [c.name, answersOf(result)[i]!] as const);
    const areas = calls.filter(([name]) => name === "area").map(([, answer]) => answer);
    expect(areas).toHaveLength(3);
    // The override a value of its class runs.
    expect(areas.some((answer) => targetsOf(result, answer).includes(`${file}:area@8`))).toBe(true);
    const runs = calls.filter(([name]) => name === "run").map(([, answer]) => answer);
    expect(runs).toHaveLength(3);
    expect(runs.some((answer) => mayOf(result, answer).length > 0)).toBe(true);
    expect(mayOf(result, runs[0]!)).toEqual([`${file}:alpha@23`, `${file}:beta@26`]);
  });

  test("interfaces, generics and JSX", async () => {
    const result = await expectSameTypeScript({
      "tsconfig.json": TSCONFIG({ jsx: "preserve" }),
      "src/store.ts": lines(
        "export interface Store {",
        "  save(n: number): void;",
        "}",
        "export class Memory implements Store {",
        "  save(n: number): void {}",
        "}",
        "export function keep(s: Store): void {",
        "  s.save(1);",
        "}",
        "export function first<T>(xs: T[]): T {",
        "  return xs[0]!;",
        "}",
        "export class Box<T> {",
        "  constructor(private v: T) {}",
        "  get(): T {",
        "    return this.v;",
        "  }",
        "}",
        "export function boxed(): number {",
        "  return new Box<number>(first([1])).get();",
        "}",
      ),
      "src/view.tsx": lines(
        'import { first } from "./store";',
        "export function Label(props: { text: string }) {",
        "  return <span>{props.text}</span>;",
        "}",
        "export function App() {",
        '  return <div>{Label({ text: first(["a"]) })}</div>;',
        "}",
      ),
    });
    // A method of an interface: its declaration, the node with no body.
    expect(targetsOf(result, answerFor(result, "save"))).toEqual(["src/store.ts:save@2"]);
    expect(targetsOf(result, answerFor(result, "get"))).toEqual(["src/store.ts:get@15"]);
    expect(targetsOf(result, answerFor(result, "Label"))).toEqual(["src/view.tsx:Label@2"]);
    expect(targetsOf(result, answerFor(result, "first", "src/view.tsx"))).toEqual(["src/store.ts:first@10"]);
  });

  test("a .js file with JSDoc types", async () => {
    const file = "src/run.js";
    const result = await expectSameTypeScript({
      "jsconfig.json": TSCONFIG({ allowJs: true, checkJs: true }),
      [file]: lines(
        "export class Runner {", //                      1
        "  /** @returns {number} */", //                 2
        "  run() {", //                                  3
        "    return 1;", //                              4
        "  }", //                                        5
        "}", //                                          6
        "/** @param {Runner} job */", //                 7
        "export function exec(job) {", //                8
        "  return job.run();", //                        9
        "}", //                                          10
      ),
    });
    expect(targetsOf(result, answerFor(result, "run"))).toEqual([`${file}:run@3`]);
  });

  test("a call into an installed package is external; into a missing one, unresolved", async () => {
    const result = await expectSameTypeScript({
      "tsconfig.json": TSCONFIG(),
      "node_modules/pad-kit/package.json": JSON.stringify({ name: "pad-kit", version: "1.2.0", types: "index.d.ts" }),
      "node_modules/pad-kit/index.d.ts": "export declare function pad(s: string): string;\n",
      "src/use.ts": lines('import { pad } from "pad-kit";', 'import { gone } from "ghost-kit";', "export function use(): string {", '  return pad("a") + gone();', "}"),
    });
    expect(answerFor(result, "pad")).toEqual({ state: "external" });
    expect(answerFor(result, "gone")).toMatchObject({ state: "unresolved" });
    if (!("readFrom" in result.heard)) throw new Error("no places read");
    expect(result.heard.readFrom).toContain(path.join(scratch, "repo", "node_modules"));
  });

  test("a type error", async () => {
    const result = await expectSameTypeScript({
      "tsconfig.json": TSCONFIG(),
      "src/bad.ts": lines("export function f(n: number): number {", "  return n;", "}", "export function g(): number {", '  return f("no") + h();', "}"),
    });
    expect(answersOf(result)).toHaveLength(2);
    expect(answerFor(result, "h")).toMatchObject({ state: "unresolved" });
  });
});

{
  const found = pinnedRepo(PINNED_HONO);
  const name = "every call of the benchmark's hono is answered alike";
  if ("skip" in found) console.warn(`skipped: ${name}: ${found.skip}`);
  test.skipIf("skip" in found)(name, async () => {
    if (!("folder" in found)) throw new Error("error" in found ? found.error : found.skip);
    const listed = spawnSync("git", ["ls-files", "-z"], { cwd: found.folder, encoding: "utf8" }).stdout.split("\0");
    const repo: Repo = {};
    for (const file of listed) if (file !== "" && (languageOf(file) !== undefined || file.endsWith(".json"))) repo[file] = readFileSync(path.join(found.folder, file), "utf8");
    const input = toolInput(repo);
    expect(input.calls.length).toBeGreaterThan(1000);
    const heard = await expectSameInput(input, found.folder, [BUN]);
    expect("answers" in heard).toBe(true);
  });
}

describe("when the process cannot answer", () => {
  test("a compiler that does not load: unavailable alike", async () => {
    const repo = { "src/a.ts": lines("export function a(): void {", "  b();", "}", "function b(): void {}") };
    writeRepo(scratch, repo);
    const input = toolInput(repo);
    const gone = path.join(scratch, "no-compiler");
    const expected = await inProcess(input, scratch, gone);
    if (!("unavailable" in expected)) throw new Error(`the compiler loaded from ${gone}`);
    expect(expected.unavailable).toStartWith(`the compiler at ${gone} did not load (`);
    const got = native(input, scratch, BUN, SCRIPT, gone);
    if (!("text" in got)) throw new Error(got.error);
    expect(got.text).toBe(JSON.stringify(expected));
  });

  test("a runtime that is not there fails, worded as every adapter words a program that does not start", () => {
    const input = toolInput({ "src/a.ts": lines("export function a(): void {", "  a();", "}") });
    const missing = path.join(scratch, "nowhere", "bun");
    expect(native(input, scratch, missing)).toEqual({ error: `the TypeScript compiler's process failed: ENOENT: no such file or directory, posix_spawn '${missing}'` });
  });

  test("a script that exits early fails with its status and what it wrote to its errors", () => {
    const input = toolInput({ "src/a.ts": lines("export function a(): void {", "  a();", "}") });
    const early = path.join(scratch, "early.ts");
    writeFileSync(early, 'console.error("stopped early");\nprocess.exit(3);\n');
    for (const runtime of [BUN, node()]) {
      expect(native(input, scratch, runtime, early)).toEqual({ error: "the TypeScript compiler's process failed: it ended with exit status: 3 before it answered (stopped early)" });
    }
  });
});
