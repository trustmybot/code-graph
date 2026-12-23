// What the TypeScript compiler's process prints beside its answers, and what an error of the compiler
// costs (src/languages/typescript/process.ts, failures.ts; docs/CODE_GRAPH.md, "Name-based and
// type-based resolution"): an error thrown at one place costs that place, a file the compiler cannot
// read costs that file, and a note says what was lost. The errors are the compiler's own, a stack that
// runs out on made-up code nested deep enough. Each case runs its process on Bun and on Node.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

function answersOf(input: Input, runtime: string, script = SCRIPT): Heard {
  const addon = createRequire(import.meta.url)(nativeAddonPath()) as { typescriptAnswer(input: string, runtime: string, script: string, compiler: string, repoDir: string): string };
  return JSON.parse(addon.typescriptAnswer(JSON.stringify(input), runtime, script, COMPILER, scratch)) as Heard;
}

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
