// The parity of C and C++'s Rust adapter (rust/tools/src/clangd.rs) with src/languages/c/clangd.ts
// (docs/RUST_MIGRATION.md, "Step 3: the build, by type"): both halves find the same compile
// database, or give the same reason there is none to use, and the Rust adapter answers each call of
// a repo as the TypeScript one does, in value and in JSON text, with the same headers read, the same
// macro-made nodes and the same notes. The cases: the C and C++ tool unit tests' repos (c-tool,
// cpp-may-edges, read from their text) and c-macro-functions' stand-in clangd, the benchmark's
// pinned libuv and leveldb, small repos for functions across files with a header, a function-like
// macro expanding to a call, overloads, virtual methods with several overrides, templates,
// namespaces, lambdas, the C and C++ standard libraries, a missing header and a compile error, a repo
// with its compile database at its root and one in build/, repos with none or a partial one, a run
// with no clangd on the PATH, and a program that does not start, for C/C++ and for Java. Every
// answer is clangd's own, run with a real clangd: these tests fail, never skip, without one (the
// pinned repos skip when their copy is missing, as the benchmark does). Each test asserts its case
// is present.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { isToolNode } from "../../../src/build.ts";
import { extractFile, languageOf } from "../../../src/extract.ts";
import { clangdTool, DATABASE_PLACES, supportedClangd, UNTAGGED_NOTE } from "../../../src/languages/c/clangd.ts";
import type { MadeNode, MayEdgeGroup, ToolAnswer, ToolCall, ToolNode } from "../../../src/languages/contract.ts";
import { javacTool } from "../../../src/languages/java/tool.ts";
import { loadParsers, type Parsers } from "../../../src/loader.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";
import { type CopyPlaces, findCopy } from "../../../src/tooling/tool-copy.ts";
import { missingTools } from "../../../src/tooling/tool-install.ts";
import { toolLine, type ToolRow, toolRows } from "../../../src/tooling/tool-report.ts";
import { PINNED_LEVELDB, PINNED_LIBUV, type PinnedRepo, pinnedRepo } from "../../lib/pinned-repo.ts";
import { ensureNativeAddon, expectSameAnswer, lines, ROOT } from "./parity.ts";

setDefaultTimeout(300_000);

/** C and C++'s exports of the addon, and the tool layer's and Java's this file reads. */
type ClangdAddon = {
  toolsFindCopy(copy: string, places: string): string;
  toolsMissing(languages: string[], places: string): string;
  toolsRows(languages: string[], places: string): string;
  toolsLine(row: string): string;
  clangdSupported(report: string): boolean;
  clangdAnswer(input: string, program: string, repoDir: string): string;
  clangdBuiltWith(repoDir: string, places: string[]): string;
  javaAnswer(input: string, program: string): string;
};

const addon = (): ClangdAddon => createRequire(import.meta.url)(nativeAddonPath()) as ClangdAddon;

/** clangd, named as the addon names it. */
const CLANGD_TOOL = JSON.stringify({ tool: clangdTool.name });

/** The real clangd: the one on PATH when it runs, else Homebrew's LLVM's. None found fails the test. */
const realClangd: string = (() => {
  const runs = (program: string): boolean => spawnSync(program, ["--version"], { encoding: "utf8" }).status === 0;
  for (const candidate of ["clangd", "/opt/homebrew/opt/llvm/bin/clangd", "/usr/local/opt/llvm/bin/clangd"]) {
    if (!runs(candidate)) continue;
    if (candidate !== "clangd") return candidate;
    return spawnSync("sh", ["-c", "command -v clangd"], { encoding: "utf8" }).stdout.trim();
  }
  return "";
})();

/** The real clangd, or a failure naming the missing clangd. */
function clangd(): string {
  if (realClangd === "") throw new Error("no clangd found: `clangd --version` fails on PATH and in Homebrew's LLVM; these tests need a real clangd");
  return realClangd;
}

let parsers: Parsers;
beforeAll(async () => {
  ensureNativeAddon();
  parsers = await loadParsers(["c", "cpp"]);
});

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-clangd-")));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Writes the files into a folder, each under its path. */
function write(folder: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    writeFileSync(path.join(folder, file), text);
  }
}

/** A compile database entry for a file of the repo at `repo`, run in `directory`, as CMake writes one. */
const entry = (repo: string, directory: string, file: string, driver: string, ...flags: string[]): object => ({
  directory,
  command: [driver, ...flags, "-c", path.join(repo, file), "-o", `${file}.o`].join(" "),
  file: path.join(repo, file),
});

type ClangdInput = { files: [string, string][]; nodes: ToolNode[]; calls: ToolCall[] };
type Answer = { answers: ToolAnswer[]; readFrom: string[]; made: MadeNode[]; notes: string[] };

/** What the build hands clangd for the repo: each C and C++ file's text, the graph's nodes and calls (toolEdges in src/build.ts). */
function toolInput(repo: Record<string, string>): ClangdInput {
  const nodes: ToolNode[] = [];
  const calls: ToolCall[] = [];
  const files: [string, string][] = [];
  for (const [file, text] of Object.entries(repo)) {
    const language = languageOf(file, () => text);
    if (language !== "c" && language !== "cpp") continue;
    files.push([file, text]);
    const { symbols, edges } = extractFile(parsers, file, language, text);
    for (const s of symbols) if (isToolNode(s)) nodes.push({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line });
    for (const e of edges) if (e.call === 1 && e.pos !== undefined) calls.push({ path: file, pos: e.pos, name: e.dst_name, ...(e.inMacro === 1 ? { inMacro: true as const } : {}) });
  }
  return { files, nodes, calls };
}

/** The TypeScript adapter's answers, the headers it read, the nodes it made and its notes, opened with `program` on the repo as the build opens it. */
async function typeScriptClangd(input: ClangdInput, program: string, repoDir: string): Promise<Answer | { unavailable: string }> {
  const opened = await clangdTool.open(repoDir, { whose: "user", path: program, version: "" }, loadParsers, { searchPath: "", stateDir: path.join(scratch, "state") });
  if ("unavailable" in opened) return { unavailable: opened.unavailable };
  const readFrom: string[] = [];
  const made: MadeNode[] = [];
  const notes: string[] = [];
  const answered = await opened.answer(
    { files: new Map(input.files), configs: new Map(), read: () => undefined, nodes: input.nodes, calls: input.calls },
    (text) => notes.push(text),
    (places) => readFrom.push(...places),
    (nodes) => made.push(...nodes),
  );
  if ("unavailable" in answered) return { unavailable: answered.unavailable };
  return { answers: answered, readFrom, made, notes };
}

type Result = { answer: Answer; input: ClangdInput };

/** Asserts clangd's Rust adapter answers the repo's calls as the TypeScript one, run with `program`, and returns the answer beside the calls. */
async function expectSameClangd(repoDir: string, repo: Record<string, string>, program = clangd()): Promise<Result> {
  const input = toolInput(repo);
  expect(input.calls.length).toBeGreaterThan(0);
  const expected = await typeScriptClangd(input, program, repoDir);
  const native = addon().clangdAnswer(JSON.stringify(input), program, repoDir);
  expect(native).toBe(JSON.stringify(expected));
  expectSameAnswer(JSON.parse(native), expected);
  if ("unavailable" in expected) throw new Error(expected.unavailable);
  return { answer: expected, input };
}

/** Asserts both halves find no compile database to use in the repo, for the same reason, and returns it. */
async function expectSameUnavailable(repoDir: string, repo: Record<string, string>): Promise<string> {
  const input = toolInput(repo);
  const expected = await typeScriptClangd(input, clangd(), repoDir);
  expect(addon().clangdAnswer(JSON.stringify(input), clangd(), repoDir)).toBe(JSON.stringify(expected));
  if (!("unavailable" in expected)) throw new Error("the repo's compile database opened");
  return expected.unavailable;
}

/** Every answer of the calls of `name`, written in `file` when given. */
const answersFor = (result: Result, name: string, file?: string): ToolAnswer[] =>
  result.input.calls.flatMap((c, i) => (c.name === name && (file === undefined || c.path === file) ? [result.answer.answers[i]!] : []));

/** The node an answer resolves to, as `path:name`. */
const nodeOf = (result: Result, answer: ToolAnswer): string => {
  if (!("nodes" in answer)) throw new Error(`no node: ${JSON.stringify(answer)}`);
  const node = result.input.nodes[answer.nodes[0]!]!;
  return `${node.path}:${node.name}`;
};

/** An answer's may edge groups, or none. */
const groupsOf = (answer: ToolAnswer): readonly MayEdgeGroup[] => ("may" in answer ? (answer.may ?? []) : []);

/** The nodes of an answer's may edges, as `path:name`, by rule. */
const mayOf = (result: Result, answer: ToolAnswer): string[] =>
  groupsOf(answer).flatMap((group) => group.nodes.map((n) => `${group.rule} ${result.input.nodes[n]!.path}:${result.input.nodes[n]!.name}`));

// ---- The unit tests' repos, read from their text ----

/** The index after the bracket that closes the one at `open`, past strings and comments. */
function closing(text: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const stack: string[] = [];
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (pairs[c]) {
      stack.push(pairs[c]!);
    } else if (c === ")" || c === "]" || c === "}") {
      if (stack.pop() !== c) throw new Error(`unbalanced ${c} at ${i}`);
      if (stack.length === 0) return i + 1;
    }
  }
  throw new Error(`no close for ${open}`);
}

/**
 * The repo a unit test writes, read from its text: its `FILES` object and the constants it names,
 * each `lines(…)` of string literals. A constant of any other form is an error, so the test sees a
 * fixture it cannot read.
 */
function repoOf(testFile: string): Record<string, string> {
  const text = readFileSync(path.join(ROOT, testFile), "utf8");
  const statement = (name: string): string => {
    const at = text.indexOf(`\nconst ${name} = `);
    if (at < 0) throw new Error(`${testFile} has no constant ${name}`);
    const open = text.indexOf(name === "FILES" ? "{" : "(", at);
    return text.slice(at + 1, closing(text, open));
  };
  const files = statement("FILES");
  const names = [...files.matchAll(/:\s*([A-Z_]+)/g)].map((m) => m[1]!);
  for (const name of names) if (!/^const [A-Z_]+ = lines\(/.test(statement(name))) throw new Error(`${testFile}: ${name} is not lines(…)`);
  const body = `${names.map(statement).join(";\n")};\n${files};\nreturn FILES;`;
  return new Function("lines", body)(lines) as Record<string, string>;
}

describe("clangd's support and record", () => {
  test("the `clangd --version` reports the tool layer reads: the same supported versions", () => {
    const reports = [
      "Apple clangd version 17.0.0 (clang-1700.6.3.2)",
      "clangd version 16.0.0",
      "Ubuntu clangd version 18.1.3 (1ubuntu1)",
      "clangd version 23.1.0",
      "clangd version 15.0.7",
      "clangd version 9",
      "xclangd version 20.1.0",
      "clangd 20",
      "",
    ];
    const answers = reports.map((r) => addon().clangdSupported(r));
    expect(answers).toEqual(reports.map((r) => supportedClangd(r)));
    expect(answers.filter(Boolean)).toHaveLength(4);
  });

  test("the real clangd is found alike, and is supported", () => {
    const folder = path.dirname(clangd());
    const places: CopyPlaces = { searchPath: folder, stateDir: path.join(scratch, "state") };
    const found = expectSameAnswer(JSON.parse(addon().toolsFindCopy(CLANGD_TOOL, JSON.stringify(places))), findCopy(clangdTool.copy, places));
    expect(found).toMatchObject({ whose: "user", path: path.join(folder, "clangd") });
  });

  test("what the answers rest on: the compile database by its hash, or none, and each header read held or not", () => {
    const repo = path.join(scratch, "repo");
    const held = path.join(scratch, "held.h");
    write(scratch, { "held.h": "int f(void);\n" });
    const places = [held, path.join(scratch, "gone.h")];
    mkdirSync(repo);
    const none = clangdTool.builtWith(repo, places, { whose: "user", path: clangd(), version: "" }, { searchPath: "", stateDir: scratch });
    expect(addon().clangdBuiltWith(repo, places)).toBe(JSON.stringify(none));
    expect(none.packages).toBe(`compile database: none\n${held}: held\n${places[1]}: not held`);
    write(repo, { "build/compile_commands.json": "[]" });
    const some = clangdTool.builtWith(repo, [], { whose: "user", path: clangd(), version: "" }, { searchPath: "", stateDir: scratch });
    expect(addon().clangdBuiltWith(repo, [])).toBe(JSON.stringify(some));
    expect(some.packages).toMatch(/^compile database: build\/compile_commands\.json sha256:[0-9a-f]{64}$/);
  });
});

describe("clangd's answers", () => {
  test("the repo of tests/unit/c-tool.test.ts, its database in build/: every call answered alike", async () => {
    const repo = repoOf("tests/unit/c-tool.test.ts");
    expect(Object.keys(repo)).toContain("orchard/grove.c");
    write(scratch, repo);
    const build = path.join(scratch, "build");
    write(scratch, {
      "build/compile_commands.json": JSON.stringify([
        entry(scratch, build, "orchard/tree.c", "cc", "-std=c11"),
        entry(scratch, build, "orchard/grove.c", "cc", "-std=c11"),
        entry(scratch, build, "orchard/scale.c", "cc", "-x", "c++", "-std=c++17"),
        entry(scratch, build, "yard/shapes.cc", "c++", "-std=c++17"),
        entry(scratch, build, "yard/survey.cc", "c++", "-std=c++17"),
      ]),
    });
    const result = await expectSameClangd(scratch, repo);
    // Across files with a header; into libc; through a pointer; a call with an error at it.
    expect(answersFor(result, "ripen", "orchard/grove.c").map((a) => ("nodes" in a ? nodeOf(result, a) : "state" in a ? a.state : "own"))).toEqual([
      "orchard/tree.c:ripen",
      "orchard/tree.c:ripen",
      "unresolved",
      "unresolved",
    ]);
    expect(answersFor(result, "strlen")).toEqual([{ state: "external" }]);
    expect(answersFor(result, "sort")).toEqual([{ state: "unresolved" }]);
    expect(answersFor(result, "weigh").map((a) => nodeOf(result, a))).toEqual(["orchard/scale.c:weigh"]);
    expect(result.answer.readFrom.some((p) => /\/_?string\.h$/.test(p))).toBe(true);
    expect(result.answer.notes).toContain("1 file the compile database neither compiles nor includes, whose calls are unresolved");
  });

  test("the repo of tests/unit/cpp-may-edges.test.ts: virtual methods with several overrides and templates, may edges alike", async () => {
    const repo = repoOf("tests/unit/cpp-may-edges.test.ts");
    expect(Object.keys(repo)).toContain("templates.hpp");
    write(scratch, repo);
    const build = path.join(scratch, "build");
    const entries = ["circle.cc", "use.cc", "family.cc", "templates.cc"].map((f) => entry(scratch, build, f, "c++", "-std=c++17"));
    write(scratch, { "build/compile_commands.json": JSON.stringify(entries) });
    const result = await expectSameClangd(scratch, repo);
    const withMay = result.answer.answers.filter((a) => groupsOf(a).length > 0);
    expect(withMay.length).toBeGreaterThan(3);
    expect(withMay.some((a) => groupsOf(a)[0]!.nodes.length >= 2)).toBe(true);
    expect(withMay.every((a) => mayOf(result, a).every((m) => m.startsWith("override ")))).toBe(true);
  });

  test("a small C++ repo, its database at its root: overloads, namespaces, templates, lambdas, virtual dispatch, the standard library, a missing header and a compile error", async () => {
    const repo: Record<string, string> = {
      "zoo/animals.hpp": lines(
        "#pragma once",
        "#include <string>",
        "namespace zoo {",
        "struct Animal {",
        "  virtual ~Animal() = default;",
        "  virtual std::string sound() const = 0;",
        "  std::string greet() const { return sound(); }",
        "};",
        "struct Cat : Animal { std::string sound() const override; };",
        "struct Dog : Animal { std::string sound() const override; };",
        "struct Puppy : Dog { std::string sound() const override; };",
        "int feed(int grams);",
        "double feed(double kilos);",
        "template <typename T> T twice(T v) { return v + v; }",
        "}",
      ),
      "zoo/animals.cc": lines(
        '#include "animals.hpp"',
        "namespace zoo {",
        'std::string Cat::sound() const { return "meow"; }',
        'std::string Dog::sound() const { return "woof"; }',
        'std::string Puppy::sound() const { return "yip"; }',
        "int feed(int grams) { return grams; }",
        "double feed(double kilos) { return kilos * 1000; }",
        "}",
      ),
      "zoo/keeper.cc": lines(
        '#include "animals.hpp"',
        "#include <algorithm>",
        "#include <vector>",
        "int tend(const zoo::Animal &a, std::vector<int> &v) {",
        "  auto weigh = [](int g) { return zoo::feed(g); };",
        "  int n = weigh(3) + static_cast<int>(zoo::feed(2.5));",
        "  std::sort(v.begin(), v.end());",
        "  n += zoo::twice(n);",
        "  return n + static_cast<int>(a.sound().size()) + static_cast<int>(a.greet().size());",
        "}",
      ),
      "zoo/broken.cc": lines('#include "animals.hpp"', '#include "missing/cage.hpp"', "int pace() { return zoo::feed(1) + lock_cage(); }", "int roar() { return zoo::feed(no_such_thing); }"),
    };
    write(scratch, repo);
    write(scratch, {
      "compile_commands.json": JSON.stringify(["zoo/animals.cc", "zoo/keeper.cc", "zoo/broken.cc"].map((f) => entry(scratch, scratch, f, "c++", "-std=c++17"))),
    });
    const result = await expectSameClangd(scratch, repo);
    expect(answersFor(result, "feed", "zoo/keeper.cc").map((a) => nodeOf(result, a)).sort()).toEqual(["zoo/animals.cc:feed", "zoo/animals.cc:feed"]);
    expect(answersFor(result, "twice").map((a) => nodeOf(result, a))).toEqual(["zoo/animals.hpp:twice"]);
    expect(answersFor(result, "sort")).toEqual([{ state: "external" }]);
    const sound = answersFor(result, "sound", "zoo/keeper.cc")[0]!;
    expect(mayOf(result, sound).sort()).toEqual(["override zoo/animals.cc:sound", "override zoo/animals.cc:sound", "override zoo/animals.cc:sound"]);
    expect(answersFor(result, "lock_cage")).toEqual([{ state: "unresolved" }]);
    expect(answersFor(result, "feed", "zoo/broken.cc")).toContainEqual({ state: "unresolved" });
  });

  test("a function-like macro that expands to a call, in C, its database at the root", async () => {
    const repo = {
      "m/m.h": lines("int bump(int n);", "#define BUMP_TWICE(n) bump(bump(n))", "#define DEFINE_GETTER(name, v) int name(void) { return bump(v); }"),
      "m/m.c": lines('#include "m.h"', "int bump(int n) { return n + 1; }", "DEFINE_GETTER(seven, 6)", "int use(void) { return BUMP_TWICE(1) + seven(); }"),
    };
    write(scratch, repo);
    write(scratch, { "compile_commands.json": JSON.stringify([entry(scratch, scratch, "m/m.c", "cc", "-std=c11")]) });
    const result = await expectSameClangd(scratch, repo);
    // The macro's call is the parser's, and the function its expansion defines is called by name.
    expect(result.input.calls.map((c) => c.name)).toEqual(["DEFINE_GETTER", "BUMP_TWICE", "seven"]);
  });

  test("the stand-in clangd of tests/unit/c-macro-functions.test.ts: macro-made nodes alike, and the untagged note alike", async () => {
    const repo = {
      "src/signal.c": lines('#include "tree.h"', "", "RB_GENERATE_STATIC(uv__signal_tree_s,", "                   uv_signal_s, tree_entry,", "                   uv__signal_compare)", "", "static int ready(void) { return ready(); }"),
      "src/tree.h": "#define RB_GENERATE_STATIC(a, b, c, d)\n",
    };
    write(scratch, repo);
    write(scratch, { "compile_commands.json": JSON.stringify([entry(scratch, scratch, "src/signal.c", "cc")]) });
    const span = (start: number, end: number, endChar: number) => ({ start: { line: start, character: 0 }, end: { line: end, character: endChar } });
    const generated = (name: string) => ({ name, kind: 12, range: span(2, 4, 39), selectionRange: span(2, 2, 18), tags: [8, 18, 19] });
    const tagged = [
      { name: "RB_GENERATE_STATIC", kind: 15, range: span(2, 4, 39), selectionRange: span(2, 2, 18), children: [generated("uv__signal_tree_s_RB_INSERT"), generated("uv__signal_tree_s_RB_REMOVE")] },
      { name: "ready", kind: 12, range: span(6, 6, 42), selectionRange: span(6, 6, 20), tags: [8, 18, 19] },
    ];
    const untagged = tagged.map(({ tags: _, ...s }) => ("children" in s ? { ...s, children: s.children!.map(({ tags: __, ...c }) => c) } : s));
    for (const [name, symbols] of [
      ["tagged", tagged],
      ["untagged", untagged],
    ] as const) {
      const program = standIn(path.join(scratch, name), { "src/signal.c": symbols });
      const result = await expectSameClangd(scratch, repo, program);
      if (name === "tagged") expect(result.answer.made.length).toBe(2);
      else expect(result.answer.notes).toEqual([UNTAGGED_NOTE]);
    }
  });

  test("without a compile database, or with a partial one, both halves give the same reason", async () => {
    const repo = { "a.c": lines("int f(void) { return f(); }") };
    write(scratch, repo);
    const reasons: string[] = [];
    reasons.push(await expectSameUnavailable(scratch, repo));
    const cases: [string, string][] = [
      ["build/compile_commands.json", JSON.stringify([{ directory: scratch, file: "gone.c", command: "cc -c gone.c" }])],
      ["build/compile_commands.json", JSON.stringify([{ directory: scratch, file: "a.c" }])],
      ["build/compile_commands.json", JSON.stringify([{ directory: scratch, file: "a.c", arguments: [] }])],
      ["build/compile_commands.json", "[]"],
      ["build/compile_commands.json", "{}"],
      ["compile_commands.json", "[{"],
    ];
    for (const [place, text] of cases) {
      rmSync(path.join(scratch, "build"), { recursive: true, force: true });
      rmSync(path.join(scratch, "compile_commands.json"), { force: true });
      write(scratch, { [place]: text });
      reasons.push(await expectSameUnavailable(scratch, repo));
    }
    expect(reasons).toEqual([
      `no compile database: no ${DATABASE_PLACES.join(" or ")} in the repo`,
      "the compile database build/compile_commands.json is partial: entry 1 names gone.c, which is not on disk",
      "the compile database build/compile_commands.json is partial: entry 1 has no directory, file and command",
      "the compile database build/compile_commands.json is partial: entry 1 has no directory, file and command",
      "the compile database build/compile_commands.json is partial: it holds no entry",
      "the compile database build/compile_commands.json is partial: it holds no entry",
      "the compile database compile_commands.json is partial: it is not JSON (JSON Parse error: Expected '}')",
    ]);
  });

  test("a compile database that is not JSON: the runtime's own message, word for word, in both halves", async () => {
    const repo = { "a.c": lines("int f(void) { return f(); }") };
    write(scratch, repo);
    const texts = [
      "",
      "[",
      "[{",
      "x",
      "[1,]",
      "[1 2]",
      '"abc',
      '{"a"',
      '{"a":1,}',
      "-",
      "1.",
      "01",
      "1e",
      "[1e]",
      "[nulll]",
      '"\\q"',
      '"\\u12"',
      '"\\u00zz"',
      "}",
      "[.5]",
      "[+1]",
      "['a']",
      "[1] ",
      "﻿[]",
      '{"a" 1}',
      "[true false]",
      '["a\tb"]',
      "[] x",
    ];
    for (const text of texts) {
      write(scratch, { "compile_commands.json": text });
      const why = await expectSameUnavailable(scratch, repo);
      expect(why).toStartWith("the compile database compile_commands.json is partial: it is not JSON (JSON Parse error: ");
    }
  });
});

/** A stand-in for clangd at `dir/clangd`: it answers as clangd 23.1.0 did, with the document symbols given by file, as c-macro-functions.test.ts's does. */
function standIn(dir: string, symbols: Record<string, readonly object[]>): string {
  const script = `#!${process.execPath}
if (process.argv.includes("--version")) { console.log("clangd version 23.1.0"); process.exit(0); }
const SYMBOLS = ${JSON.stringify(symbols)};
let buffer = Buffer.alloc(0);
const send = (m) => { const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...m })); process.stdout.write(Buffer.concat([Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n"), body])); };
process.stdin.on("data", (data) => {
  buffer = Buffer.concat([buffer, data]);
  for (;;) {
    const head = buffer.indexOf("\\r\\n\\r\\n");
    if (head < 0) return;
    const length = Number(/Content-Length: *(\\d+)/i.exec(buffer.subarray(0, head).toString())[1]);
    if (buffer.length < head + 4 + length) return;
    const m = JSON.parse(buffer.subarray(head + 4, head + 4 + length).toString());
    buffer = buffer.subarray(head + 4 + length);
    if (m.method === "exit") process.exit(0);
    if (m.method === "textDocument/didOpen") send({ method: "textDocument/publishDiagnostics", params: { uri: m.params.textDocument.uri, diagnostics: [] } });
    if (m.id === undefined) continue;
    if (m.method === "initialize") send({ id: m.id, result: { capabilities: {} } });
    else if (m.method === "textDocument/documentLink") send({ id: m.id, result: [] });
    else if (m.method === "textDocument/documentSymbol") {
      const file = Object.keys(SYMBOLS).find((f) => m.params.textDocument.uri.endsWith("/" + f));
      send({ id: m.id, result: file === undefined ? [] : SYMBOLS[file] });
    } else send({ id: m.id, result: null });
  }
});
`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "clangd"), script);
  chmodSync(path.join(dir, "clangd"), 0o755);
  return path.join(dir, "clangd");
}

// The benchmark's C and C++ corpora: libuv and leveldb at their pinned commits. The benchmark
// measures type-based resolution only with the compile database at the repo's own place; without
// one, both halves give the same reason.
for (const repo of [PINNED_LIBUV, PINNED_LEVELDB] as PinnedRepo[]) {
  const found = pinnedRepo(repo);
  const name = `the benchmark's ${repo.name}: every call answered alike`;
  if ("skip" in found) console.warn(`skipped: ${name}: ${found.skip}`);
  test.skipIf("skip" in found)(
    name,
    async () => {
      if (!("folder" in found)) throw new Error("error" in found ? found.error : found.skip);
      const listed = spawnSync("git", ["ls-files", "-z", "*.c", "*.h", "*.cc", "*.cpp", "*.hpp"], { cwd: found.folder, encoding: "utf8" });
      const files = Object.fromEntries(
        listed.stdout
          .split("\0")
          .filter((f) => f !== "")
          .map((f) => [f, readFileSync(path.join(found.folder, f), "utf8")]),
      );
      expect(Object.keys(files).length).toBeGreaterThan(50);
      if (DATABASE_PLACES.some((p) => existsSync(path.join(found.folder, p)))) {
        const result = await expectSameClangd(found.folder, files);
        expect(result.answer.answers.some((a) => "nodes" in a)).toBe(true);
      } else {
        expect(await expectSameUnavailable(found.folder, files)).toStartWith("no compile database");
      }
    },
    3_600_000,
  );
}

describe("with no clangd on the PATH", () => {
  test("the find order, the tools report and the missing tools answer alike: type-based resolution for C and C++ cannot run", () => {
    const empty: CopyPlaces = { searchPath: path.join(scratch, "empty"), stateDir: path.join(scratch, "state") };
    const found = expectSameAnswer(JSON.parse(addon().toolsFindCopy(CLANGD_TOOL, JSON.stringify(empty))), findCopy(clangdTool.copy, empty));
    expect(found).toEqual({ missing: "clangd is missing: no `clangd` on PATH or in code-graph's tools folder; `code-graph tools install` installs it" });
    const languages = ["c", "cpp", "go", "json"];
    const rows = expectSameAnswer<ToolRow[]>(JSON.parse(addon().toolsRows(languages, JSON.stringify(empty))), toolRows(languages, empty));
    expect(rows.map((r) => r.language)).toEqual(["c", "cpp", "go"]);
    const written = rows.map((row) => toolLine(row));
    expect(rows.map((row) => addon().toolsLine(JSON.stringify(row)))).toEqual(written);
    expect(written[0]).toStartWith("c: clangd is missing");
    const missing = missingTools(languages, empty);
    expect(JSON.parse(addon().toolsMissing(languages, JSON.stringify(empty)))).toEqual({ offers: missing.offers.map(({ tool, languages, why }) => ({ tool, languages, why })), notes: missing.notes });
    expect(missing.offers.map((o) => o.tool)).toContain("clangd");
  });

  test("a clangd that is not there: both halves fail with the runtime's own words", async () => {
    const repo = { "a.c": lines("int f(void) { return f(); }") };
    write(scratch, repo);
    write(scratch, { "compile_commands.json": JSON.stringify([entry(scratch, scratch, "a.c", "cc")]) });
    const gone = path.join(scratch, "gone", "clangd");
    const input = toolInput(repo);
    let expected = "";
    try {
      await typeScriptClangd(input, gone, scratch);
    } catch (error) {
      expected = (error as Error).message;
    }
    expect(expected).toBe(`ENOENT: no such file or directory, posix_spawn '${gone}'`);
    expect(() => addon().clangdAnswer(JSON.stringify(input), gone, scratch)).toThrow(expected);
  });
});

describe("a program that does not start, worded alike by every adapter", () => {
  test("Java: a `java` that is not there fails both halves with the runtime's own words", async () => {
    const gone = path.join(scratch, "gone", "java");
    const file = "a/A.java";
    const text = lines("package a;", "class A { void f() { f(); } }");
    const java = await loadParsers(["java"]);
    const { symbols, edges } = extractFile(java, file, "java", text);
    const input = {
      files: [[file, text]] as [string, string][],
      nodes: symbols.filter(isToolNode).map((s) => ({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line })),
      calls: edges.filter((e) => e.call === 1 && e.pos !== undefined).map((e) => ({ path: file, pos: e.pos!, name: e.dst_name })),
    };
    expect(input.calls.length).toBe(1);
    let expected = "";
    try {
      const opened = await javacTool.open(ROOT, { whose: "user", path: gone, version: "" }, loadParsers);
      if ("unavailable" in opened) throw new Error(opened.unavailable);
      await opened.answer({ files: new Map(input.files), configs: new Map(), read: () => undefined, nodes: input.nodes, calls: input.calls }, () => {}, () => {});
    } catch (error) {
      expected = (error as Error).message;
    }
    expect(expected).toBe(`the javac adapter failed: ENOENT: no such file or directory, posix_spawn '${gone}'`);
    expect(() => addon().javaAnswer(JSON.stringify(input), gone)).toThrow(expected);
  });

  test("C and C++: a clangd that is a folder fails both halves with the runtime's own words", async () => {
    const repo = { "a.c": lines("int f(void) { return f(); }") };
    write(scratch, repo);
    write(scratch, { "compile_commands.json": JSON.stringify([entry(scratch, scratch, "a.c", "cc")]) });
    const folder = path.join(scratch, "folder");
    mkdirSync(folder);
    const input = toolInput(repo);
    let expected = "";
    try {
      await typeScriptClangd(input, folder, scratch);
    } catch (error) {
      expected = (error as Error).message;
    }
    expect(expected).toBe(`EACCES: permission denied, posix_spawn '${folder}'`);
    expect(() => addon().clangdAnswer(JSON.stringify(input), folder, scratch)).toThrow(expected);
  });
});
