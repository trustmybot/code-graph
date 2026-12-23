// C and C++'s Rust adapter (rust/tools/src/clangd.rs; docs/RUST_MIGRATION.md, "Step 3: the build,
// by type"): it finds the compile database, or gives the reason there is none to use, and answers
// each call of a repo, with the headers read, the macro-made nodes and the notes. Every answer is
// frozen from the deleted TypeScript (src/languages/c/clangd.ts), as it answered the same case, in
// tests/fixtures/expected/unit/native/c-cpp-tools.json; a header read outside the repo is left out,
// as the system's headers differ by machine. The cases: the C and C++ tool unit tests' repos
// (c-tool, cpp-may-edges, saved in tests/fixtures/saved-inputs) and c-macro-functions' stand-in
// clangd, the benchmark's pinned libuv and leveldb (their counts only), small repos for functions
// across files with a header, a function-like macro expanding to a call, overloads, virtual methods
// with several overrides, templates, namespaces, lambdas, the C and C++ standard libraries, a
// missing header and a compile error, a repo with its compile database at its root and one in
// build/, repos with none or a partial one, a run with no clangd on the PATH, and a program that
// does not start, for C/C++ and for Java. Every answer is clangd's own, run with a real clangd:
// these tests fail, never skip, without one (the pinned repos skip when their copy is missing, as
// the benchmark does). Each test asserts its case is present.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CopyPlaces, ToolRow } from "../../../src/index.ts";
import type { MadeNode, MayEdgeGroup, ToolAnswer, ToolCall, ToolNode } from "../../../src/languages/contract.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { PINNED_LEVELDB, PINNED_LIBUV, type PinnedRepo, pinnedRepo } from "../../lib/pinned-repo.ts";
import { ensureNativeAddon, lines } from "./parity.ts";
import { savedInput, scrubbed } from "./saved-inputs.ts";
import { privateStateDir } from "../../lib/private-folder.ts";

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
  javaAnswer(input: string, program: string, stateDir: string): string;
  fileLanguages(files: [string, string | null][], gitattributes: [string, string][]): string;
};

const addon = (): ClangdAddon => createRequire(import.meta.url)(nativeAddonPath()) as ClangdAddon;

const frozen = frozenAnswers(import.meta.path);

/** clangd, named as the addon names it (clangdTool.name of the deleted src/languages/c/clangd.ts). */
const CLANGD_TOOL = JSON.stringify({ tool: "clangd" });

/** Where a repo's compile database is looked for (DATABASE_PLACES of the deleted src/languages/c/clangd.ts). */
const DATABASE_PLACES = ["compile_commands.json", "build/compile_commands.json"] as const;

/** The note of document symbols with no tags (UNTAGGED_NOTE of the deleted src/languages/c/clangd.ts). */
const UNTAGGED_NOTE = "its document symbols carry no tags, which tell a definition from a declaration, so no function a macro's expansion defines is a node";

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

beforeAll(() => {
  ensureNativeAddon();
});

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-clangd-")));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** `value` with this run's scratch folder and the real clangd written as placeholders, as the frozen answers name them. */
const scrub = <T>(value: T): T => scrubbed(value, { scratch, clangd: realClangd });

/** Asserts `native`, scrubbed, is the deleted TypeScript's frozen answer of case `name`, and returns `native`. */
function same<T>(name: string, native: T): T {
  frozen.expect(name, scrub(native));
  return native;
}

/** The language module that reads a C or C++ file: the first Linguist language the Rust file choice gives it. */
function cLanguageOf(file: string, text: string): "c" | "cpp" | null {
  const [first] = (JSON.parse(addon().fileLanguages([[file, text]], [])) as string[][])[0]!;
  const language = first === "C" ? "c" : first === "C++" ? "cpp" : null;
  return language;
}

/** A node a language's tool may answer with (isToolNode of the deleted src/build.ts): no file, field, unnamed or unreachable symbol. */
const isToolNodeOf = (s: { kind: string; unnamed?: number; reach?: string }): boolean => s.kind !== "file" && s.kind !== "field" && s.unnamed !== 1 && s.reach !== "none";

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

/** What the build hands clangd for the repo: each C and C++ file's text, the graph's nodes and calls (toolEdges of the build), from the Rust extraction. */
function toolInput(repo: Record<string, string>): ClangdInput {
  const nodes: ToolNode[] = [];
  const calls: ToolCall[] = [];
  const files: [string, string][] = [];
  for (const [file, text] of Object.entries(repo)) {
    const language = cLanguageOf(file, text);
    if (language === null) continue;
    files.push([file, text]);
    const { symbols, edges } = extractFileNative(language, file, text);
    for (const s of symbols) if (isToolNodeOf(s)) nodes.push({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line });
    for (const e of edges) if (e.call === 1 && e.pos !== undefined) calls.push({ path: file, pos: e.pos, name: e.dst_name, ...(e.inMacro === 1 ? { inMacro: true as const } : {}) });
  }
  return { files, nodes, calls };
}

type Result = { answer: Answer; input: ClangdInput };

/** The message `run` fails with, or "" when it does not fail. */
async function failureOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "";
  } catch (error) {
    return (error as Error).message;
  }
}

/** An answer as it is frozen: the headers read outside the repo, the system's, differ by machine and are left out. */
const frozenForm = (answer: Answer | { unavailable: string }, repoDir: string): unknown =>
  "unavailable" in answer ? answer : { ...answer, readFrom: answer.readFrom.filter((p) => p.startsWith(`${repoDir}/`)) };

/** Asserts clangd's Rust adapter, run with `program`, answers the repo's calls as the deleted TypeScript one did in case `name`, and returns the answer beside the calls. */
async function expectSameClangd(name: string, repoDir: string, repo: Record<string, string>, program = clangd()): Promise<Result> {
  const input = toolInput(repo);
  expect(input.calls.length).toBeGreaterThan(0);
  const text = addon().clangdAnswer(JSON.stringify(input), program, repoDir);
  const native = JSON.parse(text) as Answer | { unavailable: string };
  same(name, frozenForm(native, repoDir));
  if ("unavailable" in native) throw new Error(native.unavailable);
  return { answer: native, input };
}

/** Asserts the Rust adapter finds no compile database to use in the repo, for the reason the deleted TypeScript gave in case `name`, and returns it. */
async function expectSameUnavailable(name: string, repoDir: string, repo: Record<string, string>): Promise<string> {
  const input = toolInput(repo);
  const native = JSON.parse(addon().clangdAnswer(JSON.stringify(input), clangd(), repoDir)) as Answer | { unavailable: string };
  same(name, native);
  if (!("unavailable" in native)) throw new Error("the repo's compile database opened");
  return native.unavailable;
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

// ---- The unit tests' repos, saved from their text ----

/** The repo a unit test writes: its `FILES` object with the constants it names, saved from its text in tests/fixtures/saved-inputs. */
const repoOf = (testFile: string): Record<string, string> => savedInput(`unit-tests/${path.basename(testFile, ".test.ts")}`);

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
    frozen.expect("the clangd reports supported", answers);
    expect(answers.filter(Boolean)).toHaveLength(4);
  });

  test("the real clangd is found alike, and is supported", () => {
    const folder = path.dirname(clangd());
    const places: CopyPlaces = { searchPath: folder, stateDir: privateStateDir() };
    const found = JSON.parse(addon().toolsFindCopy(CLANGD_TOOL, JSON.stringify(places))) as { whose: string; path: string; version: string };
    // clangd's version differs by machine, so the frozen answer names it as a placeholder.
    const version = (f: { version?: string }) => ({ ...f, version: "<version>" });
    same("the real clangd found", version(found));
    expect(found).toMatchObject({ whose: "user", path: path.join(folder, "clangd") });
  });

  test("what the answers rest on: the compile database by its hash, or none, and each header read held or not", () => {
    const repo = path.join(scratch, "repo");
    const held = path.join(scratch, "held.h");
    write(scratch, { "held.h": "int f(void);\n" });
    const places = [held, path.join(scratch, "gone.h")];
    mkdirSync(repo);
    const none = same("what the answers rest on with no compile database", JSON.parse(addon().clangdBuiltWith(repo, places)) as { packages: string });
    expect(none.packages).toBe(`compile database: none\n${held}: held\n${places[1]}: not held`);
    write(repo, { "build/compile_commands.json": "[]" });
    const some = same("what the answers rest on with a compile database", JSON.parse(addon().clangdBuiltWith(repo, [])) as { packages: string });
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
    const result = await expectSameClangd("the repo of tests/unit/c-tool.test.ts, its database in build/: every call answered alike / 1", scratch, repo);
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
    const result = await expectSameClangd("the repo of tests/unit/cpp-may-edges.test.ts: virtual methods with several overrides and templates, may edges alike / 1", scratch, repo);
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
    const result = await expectSameClangd("a small C++ repo, its database at its root: overloads, namespaces, templates, lambdas, virtual dispatch, the standard library, a missing header and a compile error / 1", scratch, repo);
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
    const result = await expectSameClangd("a function-like macro that expands to a call, in C, its database at the root / 1", scratch, repo);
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
      const result = await expectSameClangd(`the stand-in clangd of tests/unit/c-macro-functions.test.ts: macro-made nodes alike, and the untagged note alike / ${name}`, scratch, repo, program);
      if (name === "tagged") expect(result.answer.made.length).toBe(2);
      else expect(result.answer.notes).toEqual([UNTAGGED_NOTE]);
    }
  });

  test("without a compile database, or with a partial one, both halves give the same reason", async () => {
    const repo = { "a.c": lines("int f(void) { return f(); }") };
    write(scratch, repo);
    const reasons: string[] = [];
    reasons.push(await expectSameUnavailable("without a compile database, or with a partial one, both halves give the same reason / 1", scratch, repo));
    const cases: [string, string][] = [
      ["build/compile_commands.json", JSON.stringify([{ directory: scratch, file: "gone.c", command: "cc -c gone.c" }])],
      ["build/compile_commands.json", JSON.stringify([{ directory: scratch, file: "a.c" }])],
      ["build/compile_commands.json", JSON.stringify([{ directory: scratch, file: "a.c", arguments: [] }])],
      ["build/compile_commands.json", "[]"],
      ["build/compile_commands.json", "{}"],
      ["compile_commands.json", "[{"],
    ];
    for (const [i, [place, text]] of cases.entries()) {
      rmSync(path.join(scratch, "build"), { recursive: true, force: true });
      rmSync(path.join(scratch, "compile_commands.json"), { force: true });
      write(scratch, { [place]: text });
      reasons.push(await expectSameUnavailable(`without a compile database, or with a partial one, both halves give the same reason / ${i + 2}`, scratch, repo));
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
    for (const [i, text] of texts.entries()) {
      write(scratch, { "compile_commands.json": text });
      const why = await expectSameUnavailable(`a compile database that is not JSON: the runtime's own message, word for word, in both halves / ${i + 1}`, scratch, repo);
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
      // A pinned repo's answers are frozen as counts: how many calls, answers of each kind, headers, made nodes and notes.
      const input = toolInput(files);
      const counts = (answer: Answer | { unavailable: string }): unknown => {
        if ("unavailable" in answer) return answer;
        const kinds: Record<string, number> = {};
        for (const a of answer.answers) {
          const kind = "nodes" in a ? ("may" in a && a.may !== undefined ? "nodes with may edges" : "nodes") : "state" in a ? a.state : "other";
          kinds[kind] = (kinds[kind] ?? 0) + 1;
        }
        return { calls: input.calls.length, answers: kinds, readFrom: answer.readFrom.filter((p) => p.startsWith(`${found.folder}/`)).length, made: answer.made.length, notes: answer.notes };
      };
      const native = JSON.parse(addon().clangdAnswer(JSON.stringify(input), clangd(), found.folder)) as Answer | { unavailable: string };
      frozen.expect(`the benchmark's ${repo.name}`, counts(native));
      if (DATABASE_PLACES.some((p) => existsSync(path.join(found.folder, p)))) {
        expect("answers" in native && native.answers.some((a) => "nodes" in a)).toBe(true);
      } else {
        expect("unavailable" in native && native.unavailable).toStartWith("no compile database");
      }
    },
    3_600_000,
  );
}

describe("with no clangd on the PATH", () => {
  test("the find order, the tools report and the missing tools answer alike: type-based resolution for C and C++ cannot run", () => {
    const empty: CopyPlaces = { searchPath: path.join(scratch, "empty"), stateDir: privateStateDir() };
    const found = same("no clangd: found", JSON.parse(addon().toolsFindCopy(CLANGD_TOOL, JSON.stringify(empty))));
    expect(found).toEqual({ missing: "clangd is missing: no `clangd` on PATH or in code-graph's tools folder; `code-graph tools install` installs it" });
    const languages = ["c", "cpp", "go", "json"];
    const rows = same("no clangd: rows", JSON.parse(addon().toolsRows(languages, JSON.stringify(empty))) as ToolRow[]);
    expect(rows.map((r) => r.language)).toEqual(["c", "cpp", "go"]);
    const written = same("no clangd: lines", rows.map((row) => addon().toolsLine(JSON.stringify(row))));
    expect(written[0]).toStartWith("c: clangd is missing");
    const missing = same("no clangd: missing tools", JSON.parse(addon().toolsMissing(languages, JSON.stringify(empty))) as { offers: { tool: string }[]; notes: string[] });
    expect(missing.offers.map((o) => o.tool)).toContain("clangd");
  });

  test("a clangd that is not there: both halves fail with the runtime's own words", async () => {
    const repo = { "a.c": lines("int f(void) { return f(); }") };
    write(scratch, repo);
    write(scratch, { "compile_commands.json": JSON.stringify([entry(scratch, scratch, "a.c", "cc")]) });
    const gone = path.join(scratch, "gone", "clangd");
    const input = toolInput(repo);
    const native = same("a clangd that is not there", await failureOf(async () => addon().clangdAnswer(JSON.stringify(input), gone, scratch)));
    expect(native).toBe(`ENOENT: no such file or directory, posix_spawn '${gone}'`);
  });
});

describe("a program that does not start, worded alike by every adapter", () => {
  test("Java: a `java` that is not there fails both halves with the runtime's own words", async () => {
    const gone = path.join(scratch, "gone", "java");
    const file = "a/A.java";
    const text = lines("package a;", "class A { void f() { f(); } }");
    const { symbols, edges } = extractFileNative("java", file, text);
    const input = {
      files: [[file, text]] as [string, string][],
      nodes: symbols.filter(isToolNodeOf).map((s) => ({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line })),
      calls: edges.filter((e) => e.call === 1 && e.pos !== undefined).map((e) => ({ path: file, pos: e.pos!, name: e.dst_name })),
    };
    expect(input.calls.length).toBe(1);
    const native = same("a java that is not there", await failureOf(async () => addon().javaAnswer(JSON.stringify(input), gone, process.env.CODE_GRAPH_STATE_DIR!)));
    expect(native).toBe(`the javac adapter failed: ENOENT: no such file or directory, posix_spawn '${gone}'`);
  });

  test("C and C++: a clangd that is a folder fails both halves with the runtime's own words", async () => {
    const repo = { "a.c": lines("int f(void) { return f(); }") };
    write(scratch, repo);
    write(scratch, { "compile_commands.json": JSON.stringify([entry(scratch, scratch, "a.c", "cc")]) });
    const folder = path.join(scratch, "folder");
    mkdirSync(folder);
    const input = toolInput(repo);
    const native = same("a clangd that is a folder", await failureOf(async () => addon().clangdAnswer(JSON.stringify(input), folder, scratch)));
    expect(native).toBe(`EACCES: permission denied, posix_spawn '${folder}'`);
  });
});
