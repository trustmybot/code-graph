// What the TypeScript compiler's process prints beside its answers, and what an error of the compiler
// costs (src/languages/typescript/process.ts, failures.ts; docs/CODE_GRAPH.md, "Name-based and
// type-based resolution"): an error thrown at one place costs that place, a file the compiler cannot
// read costs that file, and a note says what was lost. The errors are the compiler's own, a stack that
// runs out on made-up code nested deep enough, but for a project with no program and a file with no
// symbols, which a copy of the compiler that counts the programs it makes is told to fail at. Each case runs its process on Bun and on Node.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolAnswer, ToolCall, ToolNode } from "../../../src/languages/contract.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { REPO_ROOT } from "../../lib/paths.ts";
import { dependencyFolder } from "../../lib/pinned-tools.ts";
import { ensureNativeAddon, lines } from "../native/parity.ts";

setDefaultTimeout(120_000);
beforeAll(() => {
  ensureNativeAddon();
});

const SCRIPT = path.join(REPO_ROOT, "src", "languages", "typescript", "process.ts");
const COMPILER = dependencyFolder("typescript5");
const NODE = spawnSync("sh", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim();
const RUNTIMES: [string, string][] = [["Bun", process.execPath], ...(NODE === "" ? [] : [["Node", NODE] as [string, string]])];

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-compiler-failures-")));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

type Input = { files: [string, string][]; configs: [string, string][]; commit: Record<string, string>; nodes: ToolNode[]; calls: ToolCall[] };
type Heard = { answers: ToolAnswer[]; notes: string[] };

/** The build's input for a repo's files, the calls and nodes of `unread` left out, a file only the compiler reads. */
function inputOf(repo: Record<string, string>, unread: readonly string[] = []): Input {
  const input: Input = { files: [], configs: [], commit: repo, nodes: [], calls: [] };
  for (const [file, text] of Object.entries(repo)) {
    if (file.endsWith(".json")) {
      input.configs.push([file, text]);
      continue;
    }
    input.files.push([file, text]);
    if (unread.includes(file)) continue;
    const { symbols, edges } = extractFileNative("typescript", file, text);
    for (const s of symbols) if (s.kind !== "file" && s.kind !== "field" && s.unnamed !== 1 && s.reach !== "none") input.nodes.push({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line });
    for (const e of edges) if (e.call === 1 && e.pos !== undefined) input.calls.push({ path: file, pos: e.pos, name: e.dst_name });
  }
  return input;
}

function answersOf(input: Input, runtime: string, script = SCRIPT, compiler = COMPILER): Heard {
  const addon = createRequire(import.meta.url)(nativeAddonPath()) as { typescriptAnswer(input: string, runtime: string, script: string, compiler: string, repoDir: string): string };
  return JSON.parse(addon.typescriptAnswer(JSON.stringify(input), runtime, script, compiler, scratch)) as Heard;
}

/** How many times a run may make its programs anew (failures.ts). */
const FRESH_STARTS = 30;
/**
 * The answers, and how many programs the run made. The compiler is a copy that counts each one it is
 * asked for, and fails at one whose files hold `unmade` in their path and at giving a file of
 * such a path with `unbound` its symbols.
 */
function countedAnswersOf(input: Input, runtime: string): Heard & { programs: number } {
  const compiler = path.join(scratch, "compiler");
  const log = path.join(scratch, "programs");
  if (!existsSync(compiler)) {
    mkdirSync(path.join(compiler, "lib"), { recursive: true });
    for (const name of readdirSync(path.join(COMPILER, "lib"))) if (name.endsWith(".d.ts")) symlinkSync(path.join(COMPILER, "lib", name), path.join(compiler, "lib", name));
    writeFileSync(
      path.join(compiler, "lib", "typescript.js"),
      lines(
        readFileSync(path.join(COMPILER, "lib", "typescript.js"), "utf8"),
        "const real = module.exports;",
        "module.exports = {",
        "  ...real,",
        "  createProgram(made) {",
        `    require("node:fs").appendFileSync(${JSON.stringify(log)}, "1");`,
        '    if (made.rootNames.some((file) => file.includes("unmade"))) throw new Error("no program");',
        "    return real.createProgram(made);",
        "  },",
        "  bindSourceFile(file, options) {",
        '    if (file.fileName.includes("unbound")) throw new Error("no symbols");',
        "    return real.bindSourceFile(file, options);",
        "  },",
        "};",
      ),
    );
  }
  writeFileSync(log, "");
  const heard = answersOf(input, runtime, SCRIPT, compiler);
  return { ...heard, programs: programsMade() };
}
/** How many programs the last run of `countedAnswersOf` made, its runs of the process together. */
const programsMade = (): number => readFileSync(path.join(scratch, "programs"), "utf8").length;

const TSCONFIG = (options: Record<string, unknown> = {}): string => JSON.stringify({ compilerOptions: { strict: true, module: "esnext", moduleResolution: "bundler", ...options }, include: ["src"] });

/** The calls that are answered by a node of the graph in the small repo below, and the one that is not. */
const SHOP: Record<string, string> = {
  "tsconfig.json": TSCONFIG(),
  "src/price.ts": lines("export class Price {", "  total(): number {", "    return 1;", "  }", "}", "export const price = (): Price => new Price();"),
  "src/shop.ts": lines('import { price } from "./price";', "export function sell(): number {", "  return price().total();", "}"),
  "src/till.ts": lines('import { price } from "./price";', "export function ring(): number {", "  return price().total();", "}"),
};

/** How many functions call the next: more than either runtime's stack holds of the compiler reading them. */
const DEEP = 10_000;
/**
 * Functions whose return type is inferred each from the next one's, so the type of `f0()` alone needs
 * every one of them, while a call of a function by its name needs none.
 */
const chain = (last: string): string[] => [...Array.from({ length: DEEP }, (_, i) => `function f${i}() { return f${i + 1}(); }`), `function f${DEEP}() { return ${last}; }`];
const OVERFLOW = /RangeError: Maximum call stack size exceeded/;

/** The answers of the calls in the files other than `deep`, each node by its file and its name. */
const besides = (input: Input, heard: Heard, deep = ""): unknown[] => {
  const named = (nodes: readonly number[]): string[] => nodes.map((n) => `${input.nodes[n]!.path}:${input.nodes[n]!.name}`);
  return heard.answers.flatMap((answer, i) => {
    if (input.calls[i]!.path === deep) return [];
    const may = "may" in answer ? answer.may?.map((group) => ({ ...group, nodes: named(group.nodes) })) : undefined;
    return [{ ...answer, ...("nodes" in answer ? { nodes: named(answer.nodes) } : {}), may }];
  });
};
/** The same answers of a repo with no such file. */
const alone = (repo: Record<string, string>, runtime: string): unknown[] => {
  const input = inputOf(repo);
  return besides(input, answersOf(input, runtime));
};
/** `count` things made each from its number. */
const each = <T>(count: number, make: (i: number) => T): T[] => Array.from({ length: count }, (_, i) => make(i));
/** A module whose `f0()` gives a function the compiler runs out of stack to find the type of. */
const PRODUCER = lines(...chain("() => 1").map((line) => line.replace("function f0()", "export function f0()")));
/** A file of `count` functions that each call what `f0()` gave. */
const users = (count: number): string => lines('import { f0 } from "./deep";', ...each(count, (i) => `export function u${i}() { const g = f0(); g(); }`));
/** A file whose last call is of a function the compiler's library hands over: of the reason `outside-produced`. */
const OUTSIDE = lines("export const later = (): Promise<number> => new Promise<number>((resolve) => resolve(1));");
/** A module whose `f0()` gives a value of a type the compiler runs out of stack to find. */
const DEEP_PRICE = lines("export class Price { total(): number { return 1; } }", ...chain("new Price()").map((line) => line.replace("function f0()", "export function f0()")));
/** A file with `count` calls the compiler fails at, `total` of what `f0()` gives. */
const failing = (count: number, from = "./deep"): string => lines(`import { f0 } from "${from}";`, ...each(count, (i) => `export const a${i} = f0().total();`));
const lostIn = (heard: Heard): number => heard.answers.filter((answer) => "reason" in answer && answer.reason === "tool-error").length;

for (const [name, runtime] of RUNTIMES) {
  describe(`on ${name}`, () => {
    test("a config that makes the compiler print every module it resolves changes no answer", () => {
      const quiet = answersOf(inputOf(SHOP), runtime);
      expect(quiet.answers.some((answer) => "nodes" in answer)).toBe(true);
      expect(answersOf(inputOf({ ...SHOP, "tsconfig.json": TSCONFIG({ traceResolution: true }) }), runtime)).toEqual(quiet);
    });

    test("text printed to standard output or standard error, by whatever way, is no answer", () => {
      const script = path.join(scratch, "loud.mjs");
      writeFileSync(
        script,
        lines(
          'import { writeSync } from "node:fs";',
          `const line = JSON.stringify({ answers: [], notes: ["printed"] });`,
          "writeSync(1, `${line}\\n`);",
          "writeSync(2, `${line}\\n`);",
          "const loud = (what) => { console.log(what); console.error(what); console.info(what); process.stdout.write(`${what}\\n`); };",
          "loud(line);",
          "const { parse } = JSON;",
          // While it answers: each reading of JSON prints, with no end of its line.
          "JSON.parse = (...args) => { loud(line); writeSync(1, line); return parse(...args); };",
          `await import(${JSON.stringify(SCRIPT)});`,
        ),
      );
      expect(answersOf(inputOf(SHOP), runtime, script)).toEqual(answersOf(inputOf(SHOP), runtime));
    });

    test("a place whose question runs out of stack is the only one lost, and the note names it", () => {
      const deep = "src/deep.ts";
      const input = inputOf({ ...SHOP, [deep]: lines('import { Price } from "./price";', ...chain("new Price()"), "export const all = f0().total();", "export const one = new Price().total();") });
      const heard = answersOf(input, runtime);
      const at = input.calls.findIndex((call) => call.path === deep && call.name === "total");
      expect(heard.answers[at]).toEqual({ state: "unresolved", reason: "tool-error" });
      expect(lostIn(heard)).toBe(1);
      expect(heard.answers.every((answer, i) => i === at || "nodes" in answer)).toBe(true);
      expect(besides(input, heard, deep)).toEqual(alone(SHOP, runtime));
      expect(heard.notes).toHaveLength(1);
      expect(heard.notes[0]).toStartWith(`the compiler failed at some places, and the rest keep their type-based answers: 1 call or member read in 1 file got no answer and is stored unresolved, such as \`total\` at ${deep}:${DEEP + 3} (`);
      expect(heard.notes[0]).toMatch(OVERFLOW);
    });

    test("a file with many such places is given up, and the others are answered", () => {
      const deep = "src/deep.ts";
      const input = inputOf({ [deep]: lines('import { Price } from "./price";', ...chain("new Price()"), ...Array.from({ length: 12 }, (_, i) => `export const a${i} = f0().total();`)), ...SHOP });
      const heard = answersOf(input, runtime);
      const totals = input.calls.flatMap((call, i) => (call.path === deep && call.name === "total" ? [heard.answers[i]!] : []));
      expect(totals).toEqual(totals.map(() => ({ state: "unresolved", reason: "tool-error" })));
      expect(besides(input, heard, deep)).toEqual(alone(SHOP, runtime));
    });

    test("a file the compiler cannot parse is left out, and the others are answered", () => {
      const deep = "src/nested.ts";
      const input = inputOf({ [deep]: `export const nested = ${"[".repeat(100_000)}${"]".repeat(100_000)};\n`, ...SHOP }, [deep]);
      const heard = answersOf(input, runtime);
      expect(heard.answers).toEqual(answersOf(inputOf(SHOP), runtime).answers);
      expect(heard.notes.join("\n")).toContain(`1 file could not be read, such as ${deep} (`);
      expect(heard.notes.join("\n")).toMatch(OVERFLOW);
    });

    test("a place a may edge rule cannot read costs that place, not the rule's other edges", () => {
      const rule = lines("export type Deps = { run: () => void };", "export function alpha(): void {}", "const deps: Deps = { run: alpha };", "export function go(d: Deps): void {", "  d.run();", "}", "go(deps);");
      const repo = { "tsconfig.json": TSCONFIG(), "src/deps.ts": rule };
      expect(answersOf(inputOf(repo), runtime).answers.some((answer) => "may" in answer)).toBe(true);
      const deep = "src/deep.ts";
      const input = inputOf({ ...repo, [deep]: lines('import { type Deps, alpha } from "./deps";', ...chain("{} as Deps"), "f0().run = alpha;") });
      const heard = answersOf(input, runtime);
      expect(besides(input, heard, deep)).toEqual(alone(repo, runtime));
      expect(heard.notes.join("\n")).toContain(`1 place could not be read for may edges, such as ${deep}:${DEEP + 3} (`);
    });

    test("300 calls whose reason cannot be read keep their answers, and the rest of the repo its reasons", () => {
      const input = inputOf({ ...SHOP, "tsconfig.json": TSCONFIG({ target: "esnext" }), "src/deep.ts": PRODUCER, "src/use.ts": users(300), "src/z.ts": OUTSIDE });
      const heard = countedAnswersOf(input, runtime);
      const inUse = heard.answers.filter((_, i) => input.calls[i]!.path === "src/use.ts");
      const f0 = input.nodes.findIndex((node) => node.name === "f0");
      expect(inUse).toEqual(each(300, () => [{ nodes: [f0] }, { state: "unresolved", reason: "indirect" }]).flat() as ToolAnswer[]);
      expect(heard.answers.at(-1)).toEqual({ state: "unresolved", reason: "outside-produced" });
      expect(lostIn(heard)).toBe(0);
      expect(heard.notes).toHaveLength(1);
      expect(heard.notes[0]).toStartWith("the compiler failed at some places, and the rest keep their type-based answers: the reason of 2 unresolved calls could not be read, such as `g` at src/use.ts:2 (");
      expect(heard.notes[0]).toEndWith("; 298 unresolved calls were not asked whether outside code produced what they call");
      expect(heard.notes[0]).toMatch(OVERFLOW);
      expect(heard.notes[0]).not.toContain("may edges");
      // The first program, and one after each of the two errors.
      expect(heard.programs).toBe(3);
    });

    test("reasons that fail in many files are asked no more after ten, and no answer is lost", () => {
      const input = inputOf({ "tsconfig.json": TSCONFIG(), "src/deep.ts": PRODUCER, ...Object.fromEntries(each(8, (i) => [`src/use${i}.ts`, users(3)])) });
      const heard = countedAnswersOf(input, runtime);
      expect(lostIn(heard)).toBe(0);
      expect(heard.notes.join("\n")).toContain("the reason of 10 unresolved calls could not be read");
      expect(heard.notes.join("\n")).toContain("14 unresolved calls were not asked");
      expect(heard.programs).toBe(11);
    });

    test("may edge rules that fail at many places are asked no more after five, and no answer is lost", () => {
      const deps = lines("export type Deps = { run: () => void };", "export function alpha(): void {}", "export function go(d: Deps): void {", "  d.run();", "}");
      const input = inputOf({ "tsconfig.json": TSCONFIG(), "src/deps.ts": deps, "src/deep.ts": lines('import { type Deps, alpha } from "./deps";', ...chain("{} as Deps"), ...each(8, () => "f0().run = alpha;")) });
      const heard = countedAnswersOf(input, runtime);
      expect(lostIn(heard)).toBe(0);
      expect(heard.notes.join("\n")).toContain("not every call was read for may edges; 5 places could not be read for may edges, such as src/deep.ts:");
      expect(heard.notes.join("\n")).not.toContain("the reason of");
      expect(heard.programs).toBe(6);
    });

    test("files the compiler fails at cost the others nothing, and are finished after them", () => {
      const read = 'import { price } from "./price";\nexport const held = price().total;\n';
      // Four failures, then a call and a read that have answers: under the limit of a file, both are still asked.
      const four = lines(failing(4).trimEnd(), read.trimEnd());
      const input = inputOf({ "tsconfig.json": SHOP["tsconfig.json"]!, "src/a.ts": failing(5), "src/deep.ts": DEEP_PRICE, "src/m.ts": four, ...SHOP, "src/read.ts": read });
      for (const [file, text] of [["src/m.ts", four], ["src/read.ts", read]] as const) input.calls.push({ path: file, pos: text.lastIndexOf("total"), name: "total", read: true });
      const heard = countedAnswersOf(input, runtime);
      const others = heard.answers.filter((_, i) => !["src/a.ts", "src/m.ts"].includes(input.calls[i]!.path));
      expect(others.length).toBeGreaterThan(DEEP);
      expect(others.every((answer) => "nodes" in answer)).toBe(true);
      const total: ToolAnswer = { nodes: [input.nodes.findIndex((node) => node.path === "src/price.ts" && node.name === "total")] };
      expect(heard.answers.slice(-2)).toEqual([total, total]);
      const named = (file: string, name: string): ToolAnswer[] => heard.answers.filter((_, i) => input.calls[i]!.path === file && input.calls[i]!.name === name && input.calls[i]!.read !== true);
      const failed: ToolAnswer = { state: "unresolved", reason: "tool-error" };
      const f0: ToolAnswer = { nodes: [input.nodes.findIndex((node) => node.name === "f0")] };
      // A file set aside goes on where it stopped, at the call of `f0` in the call that failed, up to its fifth failure.
      expect(named("src/a.ts", "total")).toEqual(each(5, () => failed));
      expect(named("src/a.ts", "f0")).toEqual([...each(4, () => f0), failed]);
      expect(named("src/m.ts", "total")).toEqual(each(4, () => failed));
      expect(named("src/m.ts", "f0")).toEqual(each(4, () => f0));
      expect(named("src/m.ts", "price")).toEqual([{ nodes: [input.nodes.findIndex((node) => node.name === "price")] }]);
      expect(heard.notes.join("\n")).toContain("10 calls and member reads in 2 files got no answer and are stored unresolved");
      // The first program, and one after each of the nine errors: no failed place is asked twice.
      expect(heard.programs).toBe(10);
    });

    test("files set aside in many projects end at the run's bound, and every other file keeps its answers", () => {
      const project = (dir: string): [string, string][] => [[`${dir}/tsconfig.json`, JSON.stringify({ include: ["src"] })], ...each(2, (i): [string, string] => [`${dir}/src/lost${i}.ts`, failing(5, "../../deep")])];
      const input = inputOf({ "a/tsconfig.json": TSCONFIG(), "a/src/shop.ts": SHOP["src/price.ts"]!, "deep.ts": DEEP_PRICE, ...Object.fromEntries(each(4, (i) => project(`p${i}`)).flat()), "z/tsconfig.json": TSCONFIG(), "z/src/use.ts": users(1).replace("./deep", "../../deep"), "z/src/shop.ts": SHOP["src/price.ts"]! });
      const heard = countedAnswersOf(input, runtime);
      const of = (dir: string): ToolAnswer[] => heard.answers.filter((_, i) => input.calls[i]!.path.startsWith(dir));
      expect(of("a/").length).toBeGreaterThan(0);
      expect(of("a/").every((answer) => "nodes" in answer)).toBe(true);
      expect(of("z/").length).toBeGreaterThan(0);
      expect(of("z/").filter((answer) => "reason" in answer && answer.reason === "tool-error")).toEqual([]);
      // The files set aside are finished in order: the first has the answers between its five failures, the last none after its first.
      const answeredIn = (file: string): number => heard.answers.filter((answer, i) => input.calls[i]!.path === file && "nodes" in answer).length;
      expect(answeredIn("p0/src/lost0.ts")).toBe(4);
      expect(answeredIn("p3/src/lost1.ts")).toBe(0);
      expect(heard.notes.join("\n")).toContain("got no answer and are stored unresolved");
      expect(heard.notes.join("\n")).toContain("not every call was read for may edges");
      // Each fresh start makes the one program the next question needs, and the notes need each one made.
      expect(heard.programs).toBeGreaterThanOrEqual(FRESH_STARTS);
      expect(heard.programs).toBeLessThanOrEqual(FRESH_STARTS + 2 * 6);
    });

    test("more failing files than the run's bound end the tool, once, with why", () => {
      const lost = Object.fromEntries(each(FRESH_STARTS + 1, (i) => [`src/lost${String(i).padStart(2, "0")}.ts`, failing(1)]));
      const input = inputOf({ "tsconfig.json": TSCONFIG(), "src/deep.ts": DEEP_PRICE, ...lost, "src/shop.ts": SHOP["src/price.ts"]! });
      expect(() => countedAnswersOf(input, runtime)).toThrow(/^it started over 30 times, the most a run may, with files it never failed at still unanswered, such as src\/lost30\.ts; last error: RangeError: Maximum call stack size exceeded/);
      // Run again without a file, the process would make as many programs once more.
      expect(programsMade()).toBe(FRESH_STARTS);
    });

    test("as many failing files as the run's bound, and none after them, leave the repo its answers", () => {
      const lost = Object.fromEntries(each(FRESH_STARTS, (i) => [`src/lost${String(i).padStart(2, "0")}.ts`, failing(1)]));
      const input = inputOf({ "tsconfig.json": TSCONFIG(), "src/deep.ts": DEEP_PRICE, "src/shop.ts": SHOP["src/price.ts"]!, ...lost });
      const heard = countedAnswersOf(input, runtime);
      // In each file the call that failed, and the one after it, which the bound leaves unasked.
      expect(lostIn(heard)).toBe(2 * FRESH_STARTS);
      expect(heard.answers.filter((_, i) => !input.calls[i]!.path.startsWith("src/lost")).every((answer) => "nodes" in answer)).toBe(true);
      expect(heard.notes.join("\n")).toContain(`${2 * FRESH_STARTS} calls and member reads in ${FRESH_STARTS} files got no answer`);
    });

    for (const [what, file, error] of [
      ["projects the compiler can make no program of", "unmade.ts", "no program"],
      ["files the compiler can give no symbols", "unbound.ts", "no symbols"],
    ] as const) {
      const repoOf = (projects: number): Input =>
        inputOf(
          Object.fromEntries(
            each(projects, (i): [string, string][] => {
              const n = String(i).padStart(2, "0");
              // A good project's file before each that fails, so there is a program to make anew.
              return [[`${n}a/tsconfig.json`, TSCONFIG()], [`${n}a/src/price.ts`, SHOP["src/price.ts"]!], [`${n}b/tsconfig.json`, TSCONFIG()], [`${n}b/src/${file}`, "export const one = String(1);\n"], [`${n}b/src/z.ts`, SHOP["src/price.ts"]!]];
            }).flat(),
          ),
        );

      test(`a few ${what} cost the others nothing`, () => {
        const input = repoOf(3);
        const heard = countedAnswersOf(input, runtime);
        const good = heard.answers.filter((_, i) => /^\d+a/.test(input.calls[i]!.path));
        expect(good.length).toBeGreaterThan(0);
        expect(good.every((answer) => "nodes" in answer)).toBe(true);
        expect(heard.notes.join("\n")).toContain(error);
      });

      test(`${what} end the tool at the run's bound while others are unanswered`, () => {
        expect(() => countedAnswersOf(repoOf(40), runtime)).toThrow(new RegExp(`^it started over 30 times, the most a run may, .*${error}`));
        expect(programsMade()).toBeLessThanOrEqual(3 * FRESH_STARTS + 1);
      });
    }
  });
}

test("the process says which file it goes on to answer, on lines that start with its mark", () => {
  const input = inputOf(SHOP);
  mkdirSync(path.join(scratch, "src"));
  const request = JSON.stringify({ compiler: COMPILER, repoDir: scratch, files: input.files, configs: input.configs, nodes: input.nodes, calls: input.calls });
  const ran = spawnSync(process.execPath, [SCRIPT, "the-mark"], { input: `${request}\n`, encoding: "utf8" });
  const said = ran.stdout.split("\n").filter((line) => line !== "");
  expect(said.every((line) => line.startsWith("the-mark "))).toBe(true);
  const files = said.map((line) => (JSON.parse(line.slice("the-mark ".length)) as { answering?: string | null }).answering).filter((file) => file !== undefined);
  expect(files.slice(0, 3)).toEqual(["src/price.ts", "src/shop.ts", "src/till.ts"]);
  expect(files.at(-1)).toBeNull();
});
