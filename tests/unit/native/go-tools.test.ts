// The parity of Go's Rust adapter (rust/tools/src/go.rs) with the deleted src/languages/go/tool.ts
// (docs/RUST_MIGRATION.md, "Step 3: the build, by type"): the Rust adapter answers each call of a repo
// as the TypeScript one did, in value and in JSON text, with the same places read from the module
// cache; those answers were frozen from the TypeScript before its delete, in
// tests/fixtures/expected/unit/native/go-tools.json (tests/lib/frozen.ts), with this machine's scratch
// folders and programs written as placeholders. The helper is built under the key the TypeScript gave
// for the same parts, and a built helper is reused, never built again. The cases: the fixtures of the
// deleted Go tool unit tests (go-*.test.ts, saved in tests/fixtures/saved-inputs), the Go benchmark's ground-truth file, small modules for methods on values and pointers, an
// interface with several implementations, embedded structs, generics, a closure held in a local, a
// call into the standard library, a call into a module missing from the module cache, a file left out
// by build constraints and a type error, and a run with no Go on the PATH. Every Go answer is
// go/types' own, run with a real `go`: these tests fail, never skip, without one. Each test asserts
// its case is present.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CopyPlaces, ToolRow } from "../../../src/index.ts";
import type { BuiltHelper, ToolAnswer, ToolCall, ToolNode } from "../../../src/languages/contract.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { ensureNativeAddon, lines, ROOT } from "./parity.ts";
import { savedInput, scrubbed } from "./saved-inputs.ts";

setDefaultTimeout(300_000);

/** Go's exports of the addon, and the tool layer's this file reads. */
type GoAddon = {
  toolsFindCopy(copy: string, places: string): string;
  toolsMissing(languages: string[], places: string): string;
  toolsRows(languages: string[], places: string): string;
  toolsLine(row: string): string;
  goSupported(report: string): boolean;
  goHelper(program: string, stateDir: string): string | null;
  goHelperKey(source: string, goMod: string, recipe: string, goVersion: string, host: string): string;
  goAnswer(input: string, program: string, stateDir: string): string;
  goBuiltWith(places: string[], program: string): string;
};

const addon = (): GoAddon => createRequire(import.meta.url)(nativeAddonPath()) as GoAddon;
const frozen = frozenAnswers(import.meta.path);

/** Go's type checker, named as the addon names it (goTypeChecker.name of the deleted src/languages/go/tool.ts). */
const GO_TOOL = JSON.stringify({ tool: "Go's type checker (go/types)" });

/**
 * The real `go`: the one on PATH when it runs, else Homebrew's or the official installer's. None
 * found fails the test: Go is never tested without its compiler.
 */
const realGo: string = (() => {
  const runs = (program: string): boolean => spawnSync(program, ["version"], { encoding: "utf8" }).status === 0;
  for (const candidate of ["go", "/opt/homebrew/bin/go", "/usr/local/go/bin/go", "/usr/local/bin/go"]) {
    if (!runs(candidate)) continue;
    if (candidate !== "go") return candidate;
    return spawnSync("sh", ["-c", "command -v go"], { encoding: "utf8" }).stdout.trim();
  }
  return "";
})();

/** What the real `go` reports as its version. */
const realGoVersion = realGo === "" ? "" : spawnSync(realGo, ["version"], { encoding: "utf8" }).stdout.trim();

/** The real `go`, or a failure naming the missing Go. */
function go(): string {
  if (realGo === "") throw new Error("no Go found: `go version` fails on PATH and in Homebrew's and the installer's folders; these tests need a real Go");
  return realGo;
}

/** A state folder the whole file shares, so the helper is built once for the answer tests. */
let sharedState: string;
beforeAll(async () => {
  ensureNativeAddon();
  sharedState = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-go-state-")));
});

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-go-")));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** The real Go's module cache, and its release as a helper's builtBy names it. */
const realModuleCache = realGo === "" ? "" : spawnSync(realGo, ["env", "GOMODCACHE"], { encoding: "utf8" }).stdout.trim();
const realGoRelease = realGoVersion.split(" ")[2] ?? "";

/**
 * `value` with this run's scratch and state folders, the real `go`, its version, release and module
 * cache, and a helper's key (a digest of the real Go's version) written as placeholders, as the
 * frozen answers name them.
 */
const scrub = <T>(value: T): T => {
  const text = JSON.stringify(scrubbed(value, { scratch, state: sharedState, go: realGo, "go version": realGoVersion, "go release": realGoRelease, "module cache": realModuleCache }));
  return text === undefined ? value : (JSON.parse(text.replace(/gotypes\/[0-9a-f]{64}/g, "gotypes/<key>")) as T);
};

type GoInput = { files: [string, string][]; reads: Record<string, string>; nodes: ToolNode[]; calls: ToolCall[] };
type Answer = { answers: ToolAnswer[]; readFrom: string[] };

/** A node a language's tool may answer with (isToolNode of the deleted src/build.ts): no file, field, unnamed or unreachable symbol. */
const isToolNodeOf = (s: { kind: string; unnamed?: number; reach?: string }): boolean => s.kind !== "file" && s.kind !== "field" && s.unnamed !== 1 && s.reach !== "none";

/** What the build hands Go's type checker for the repo: each Go file's text, every file to read, the graph's nodes and calls (toolEdges of the build), from the Rust extraction. */
function toolInput(repo: Record<string, string>): GoInput {
  const nodes: ToolNode[] = [];
  const calls: ToolCall[] = [];
  const files: [string, string][] = [];
  for (const [file, text] of Object.entries(repo)) {
    if (!file.endsWith(".go")) continue;
    files.push([file, text]);
    const { symbols, edges } = extractFileNative("go", file, text);
    for (const s of symbols) if (isToolNodeOf(s)) nodes.push({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line });
    for (const e of edges) if (e.call === 1 && e.pos !== undefined) calls.push({ path: file, pos: e.pos, name: e.dst_name, ...(e.inMacro === 1 ? { inMacro: true as const } : {}) });
  }
  return { files, reads: repo, nodes, calls };
}

type Result = { answers: ToolAnswer[]; input: GoInput };

/** Asserts Go's Rust adapter answers the repo's calls, run with the real Go, as the TypeScript one did in case `name`, and returns the answers beside the calls. */
async function expectSameGo(name: string, repo: Record<string, string>): Promise<Result> {
  const input = toolInput(repo);
  expect(input.calls.length).toBeGreaterThan(0);
  const native = JSON.parse(addon().goAnswer(JSON.stringify(input), go(), sharedState)) as Answer | { unavailable: string };
  frozen.expect(name, scrub(native));
  if ("unavailable" in native) throw new Error(native.unavailable);
  return { answers: native.answers, input };
}

/** The answer for the one call of `name`, written in `file` when given. */
function answerFor(result: Result, name: string, file?: string): ToolAnswer {
  const at = result.input.calls.flatMap((c, i) => (c.name === name && (file === undefined || c.path === file) ? [i] : []));
  if (at.length !== 1) throw new Error(`${at.length} calls of ${name}`);
  return result.answers[at[0]!]!;
}

/** Every answer of the calls of `name`. */
const answersFor = (result: Result, name: string): ToolAnswer[] => result.input.calls.flatMap((c, i) => (c.name === name ? [result.answers[i]!] : []));

/** The node an answer resolves to, as `file:name@line`. */
function targetOf(result: Result, answer: ToolAnswer): string {
  if (!("nodes" in answer)) return JSON.stringify(answer);
  const node = result.input.nodes[answer.nodes[0]]!;
  return `${node.path}:${node.name}@${node.start}`;
}

/** The nodes an answer's may edges name, as `file:name@line`, sorted. */
function mayOf(result: Result, answer: ToolAnswer): string[] {
  const may = "may" in answer ? (answer.may ?? []) : [];
  return may.flatMap((g) => g.nodes.map((n) => `${result.input.nodes[n]!.path}:${result.input.nodes[n]!.name}@${result.input.nodes[n]!.start}`)).sort();
}

const GO_MOD = (module: string): string => lines(`module ${module}`, "", "go 1.22");

/**
 * Each Go fixture of a unit test in a folder of its own, as one package, under one module: the
 * fixtures that are no Go file (a go.mod) are left out.
 */
function fixtureRepo(testFile: string): Record<string, string> {
  const repo: Record<string, string> = { "go.mod": GO_MOD("example.test/fixtures") };
  const name = path.basename(testFile, ".test.ts");
  savedInput<string[]>(`unit-tests/${name}`).forEach((text, i) => {
    const pkg = /^package\s+(\w+)/m.exec(text)?.[1];
    if (pkg === undefined) return;
    repo[`f${i}/${pkg}.go`] = text;
  });
  return repo;
}

/** The parts of the deleted TypeScript's helper key besides Go's version and host: its source digest, go.mod and build recipe. */
const helperKeyParts = (): { source: string; goMod: string; recipe: string } =>
  frozen.value("helper key parts");

const stateOf = (a: ToolAnswer): string => ("nodes" in a ? "resolved" : "state" in a ? a.state : "call" in a ? `call:${String(a.call)}` : "?");

describe("Go's helper", () => {
  test("the `go version` reports the tool layer reads: the same supported versions", () => {
    const reports = ["go version go1.22.0 darwin/arm64", "go version go1.27.5 linux/amd64", "go version go1.21.13 linux/amd64", "go version devel go1.24-abc123 linux/amd64", "nothing", "ergo1.30", "go version go2 x/y"];
    const native = reports.map((r) => addon().goSupported(r));
    frozen.expect("supported go version reports", native);
    expect(native).toEqual([true, true, false, true, false, false, true]);
  });

  test("the real Go is found alike, and is supported", () => {
    const where: CopyPlaces = { searchPath: path.dirname(go()), stateDir: sharedState };
    const found = frozen.expect("the real go found", scrub(JSON.parse(addon().toolsFindCopy(GO_TOOL, JSON.stringify(where)))));
    expect(found).toMatchObject({ whose: "user", path: "<go>" });
  });

  test("the helper's key is the same digest of the same parts", () => {
    // The parts of the deleted TypeScript's key: its source digest, go.mod and build recipe.
    const fixed = helperKeyParts();
    for (const goVersion of ["go1.22.0", "go1.27.5", "devel go1.24-é\"x\\"]) {
      const parts = { ...fixed, goVersion, host: "darwin/arm64" };
      frozen.expect(`helper key for ${goVersion}`, addon().goHelperKey(parts.source, parts.goMod, parts.recipe, parts.goVersion, parts.host));
    }
  });

  test("the helper's key and path are the same strings in both halves, before it is built", () => {
    const state = path.join(scratch, "state");
    const native = addon().goHelper(go(), state);
    const helper = JSON.parse(native!) as BuiltHelper;
    expect(helper.built).toBe(false);
    expect(helper.path).toBe(path.join(state, "tools", "gotypes", helper.key, "gotypes"));
    // The key is the digest of the frozen parts with this machine's Go, as the TypeScript's was.
    const parts = helperKeyParts();
    const [, goVersion, host] = /^go version (.+) (\S+)$/.exec(realGoVersion)!;
    expect(helper.key).toBe(addon().goHelperKey(parts.source, parts.goMod, parts.recipe, goVersion!, host!));
    frozen.expect("the helper not built yet", scrub({ ...helper, key: "<key>" }));
  });

  test("a helper built once is reused without building again, and a helper of another key is removed", async () => {
    const input = toolInput({ "go.mod": GO_MOD("example.test/reuse"), "a/a.go": lines("package a", "", "func F() int { return G() }", "", "func G() int { return 1 }") });
    // The first answer builds the helper, and removes a helper of another key.
    const state = path.join(scratch, "state");
    const stale = path.join(state, "tools", "gotypes", "an-older-key");
    mkdirSync(stale, { recursive: true });
    writeFileSync(path.join(stale, "gotypes"), "");
    const first = JSON.parse(addon().goAnswer(JSON.stringify(input), go(), state)) as Answer;
    expect(first.answers.some((a) => "nodes" in a)).toBe(true);
    expect(existsSync(stale)).toBe(false);
    const built = JSON.parse(addon().goHelper(go(), state)!) as BuiltHelper;
    expect(built.built).toBe(true);
    const mtime = statSync(built.path).mtimeMs;
    // The second answer runs that helper, and answers alike.
    const again = JSON.parse(addon().goAnswer(JSON.stringify(input), go(), state)) as Answer;
    expect(again).toEqual(first);
    expect(statSync(built.path).mtimeMs).toBe(mtime);
  });

  test("what the answers rest on: the module cache, each place held or not, and the Go settings", async () => {
    const places = ["example.test/faraway@v1.0.0", "golang.org/x/!never@v0.0.1"];
    const native = JSON.parse(addon().goBuiltWith(places, go())) as { packages: string };
    // Of Go's settings, only those the helper's build fixes are the same on every machine.
    const fixed = native.packages.split("\n").filter((line) => !line.startsWith("go env ") || /^go env (CGO_ENABLED|GOFLAGS|GOTOOLCHAIN|GOWORK):/.test(line));
    frozen.expect("what the answers rest on", scrub(fixed));
    expect(native.packages).toContain("example.test/faraway@v1.0.0: not held");
    expect(native.packages).toContain("go env GOOS: ");
  });
});

describe("Go's answers", () => {
  for (const testFile of ["go-types", "go-may-edges", "go-own-calls", "go-unresolved-reasons", "go-no-module", "go-fields", "go-helper", "go"]) {
    test(`the fixtures of tests/unit/${testFile}.test.ts: every call answered alike`, async () => {
      const repo = fixtureRepo(`tests/unit/${testFile}.test.ts`);
      expect(Object.keys(repo).length).toBeGreaterThan(1);
      const { answers } = await expectSameGo(`the fixtures of ${testFile}`, repo);
      expect(answers.length).toBeGreaterThan(0);
    });
  }

  test("the unit tests' fixtures together cover every state", async () => {
    const repo: Record<string, string> = { "go.mod": GO_MOD("example.test/fixtures") };
    for (const testFile of ["go-types", "go-may-edges", "go-own-calls", "go-unresolved-reasons"]) {
      for (const [file, text] of Object.entries(fixtureRepo(`tests/unit/${testFile}.test.ts`))) if (file !== "go.mod") repo[`${testFile}/${file}`] = text;
    }
    const { answers } = await expectSameGo("the unit tests' fixtures together", repo);
    const states = new Set(answers.map(stateOf));
    expect([...states].sort()).toEqual(["call:own", "external", "resolved", "unresolved"]);
    expect(answers.some((a) => "may" in a && a.may !== undefined)).toBe(true);
  });

  test("the Go benchmark's ground-truth file", async () => {
    const file = "tests/benchmark/go_ground_truth.go";
    const { answers } = await expectSameGo("the Go benchmark's ground-truth file", { "go.mod": GO_MOD("example.test/truth"), "truth/main.go": readFileSync(path.join(ROOT, file), "utf8") });
    expect(answers.length).toBeGreaterThan(20);
    expect(answers.some((a) => "nodes" in a)).toBe(true);
    expect(answers.some((a) => "state" in a && a.state === "external")).toBe(true);
  });

  test("methods on values and on pointers", async () => {
    const file = "shop/shop.go";
    const result = await expectSameGo("methods on values and on pointers", {
      "go.mod": GO_MOD("example.test/shop"),
      [file]: lines(
        "package shop", //                                         1
        "", //                                                     2
        "type Till struct{ n int }", //                            3
        "", //                                                     4
        "func (t Till) Count() int { return t.n }", //             5
        "", //                                                     6
        "func (t *Till) Ring() { t.n++ }", //                      7
        "", //                                                     8
        "func Use() int {", //                                     9
        "\tvar t Till", //                                         10
        "\tt.Ring()", //                                           11
        "\tp := &t", //                                            12
        "\treturn p.Count()", //                                   13
        "}", //                                                    14
      ),
    });
    expect(targetOf(result, answerFor(result, "Ring"))).toBe(`${file}:Ring@7`);
    expect(targetOf(result, answerFor(result, "Count"))).toBe(`${file}:Count@5`);
  });

  test("an interface with several implementations: the call is the interface's method, with may edges to each", async () => {
    const file = "shapes/shapes.go";
    const result = await expectSameGo("an interface with several implementations", {
      "go.mod": GO_MOD("example.test/shapes"),
      [file]: lines(
        "package shapes", //                                          1
        "", //                                                        2
        "type Shape interface {", //                                  3
        "\tArea() float64", //                                        4
        "}", //                                                       5
        "", //                                                        6
        "type Circle struct{}", //                                    7
        "", //                                                        8
        "func (Circle) Area() float64 { return 3 }", //               9
        "", //                                                        10
        "type Square struct{}", //                                    11
        "", //                                                        12
        "func (*Square) Area() float64 { return 4 }", //              13
        "", //                                                        14
        "func Sum(s Shape) float64 { return s.Area() }", //           15
      ),
    });
    const area = answerFor(result, "Area");
    expect(targetOf(result, area)).toBe(`${file}:Area@4`);
    expect(mayOf(result, area)).toEqual([`${file}:Area@13`, `${file}:Area@9`]);
  });

  test("embedded structs: a promoted method resolves to the embedded type's", async () => {
    const file = "zoo/zoo.go";
    const result = await expectSameGo("embedded structs", {
      "go.mod": GO_MOD("example.test/zoo"),
      [file]: lines(
        "package zoo", //                                   1
        "", //                                              2
        "type Animal struct{}", //                          3
        "", //                                              4
        "func (Animal) Breathe() {}", //                    5
        "", //                                              6
        "type Dog struct{ Animal }", //                     7
        "", //                                              8
        "func Walk(d Dog) { d.Breathe() }", //              9
      ),
    });
    expect(targetOf(result, answerFor(result, "Breathe"))).toBe(`${file}:Breathe@5`);
  });

  test("generics: a call of a generic function and of a method of a generic type", async () => {
    const file = "box/box.go";
    const result = await expectSameGo("generics", {
      "go.mod": GO_MOD("example.test/box"),
      [file]: lines(
        "package box", //                                                    1
        "", //                                                               2
        "type Box[T any] struct{ v T }", //                                  3
        "", //                                                               4
        "func (b Box[T]) Get() T { return b.v }", //                         5
        "", //                                                               6
        "func Map[T, U any](xs []T, f func(T) U) []U { return nil }", //     7
        "", //                                                               8
        "func Use(b Box[int]) []string {", //                                9
        "\t_ = b.Get()", //                                                  10
        "\treturn Map[int, string]([]int{1}, nil)", //                      11
        "}", //                                                              12
      ),
    });
    expect(targetOf(result, answerFor(result, "Get"))).toBe(`${file}:Get@5`);
    expect(targetOf(result, answerFor(result, "Map"))).toBe(`${file}:Map@7`);
  });

  test("a closure held in a local is resolved with no edge; a call into the standard library is external", async () => {
    const file = "lamp/lamp.go";
    const result = await expectSameGo("a closure and the standard library", {
      "go.mod": GO_MOD("example.test/lamp"),
      [file]: lines(
        "package lamp", //                                   1
        "", //                                               2
        'import "strings"', //                               3
        "", //                                               4
        "func Light(s string) string {", //                  5
        "\tglow := func() int { return 1 }", //              6
        "\tglow()", //                                       7
        "\treturn strings.ToUpper(s)", //                    8
        "}", //                                              9
      ),
    });
    expect(answerFor(result, "glow")).toEqual({ call: "own" });
    expect(answerFor(result, "ToUpper")).toEqual({ state: "external" });
  });

  test("a call into a module missing from the module cache is unresolved with its reason, and the module is a place read", async () => {
    const repo = {
      "go.mod": lines("module example.test/grove", "", "go 1.22", "", "require example.test/faraway v1.0.0"),
      "go.sum": lines("example.test/faraway v1.0.0 h1:AAAA=", "example.test/faraway v1.0.0/go.mod h1:BBBB="),
      "grove/grove.go": lines("package grove", "", 'import "example.test/faraway"', "", "func Fetch() int { return faraway.Pull() }"),
    };
    const input = toolInput(repo);
    const expected = frozen.expect("a module missing from the module cache", JSON.parse(addon().goAnswer(JSON.stringify(input), go(), sharedState)) as Answer | { unavailable: string });
    if ("unavailable" in expected) throw new Error(expected.unavailable);
    expect(expected.readFrom).toEqual(["example.test/faraway@v1.0.0"]);
    const pull = expected.answers[input.calls.findIndex((c) => c.name === "Pull")]!;
    expect(pull).toMatchObject({ state: "unresolved" });
    expect("reason" in pull && pull.reason).toBeTruthy();
  });

  test("a file left out by build constraints: its calls are unresolved, with no declaration", async () => {
    const result = await expectSameGo("a file left out by build constraints", {
      "go.mod": GO_MOD("example.test/tags"),
      "tags/kept.go": lines("package tags", "", "func Kept() int { return Helper() }", "", "func Helper() int { return 1 }"),
      "tags/skipped.go": lines("//go:build never", "", "package tags", "", "func Skipped() int { return Helper() }"),
    });
    expect(targetOf(result, answerFor(result, "Helper", "tags/kept.go"))).toBe("tags/kept.go:Helper@5");
    expect(answerFor(result, "Helper", "tags/skipped.go")).toEqual({ state: "unresolved", reason: "no-declaration" });
  });

  test("a type error leaves its call unresolved, a tool error", async () => {
    const result = await expectSameGo("a type error", {
      "go.mod": GO_MOD("example.test/broken"),
      "broken/broken.go": lines("package broken", "", "func Take(n int) int { return n }", "", 'func Use() int { return Take("x") }'),
    });
    expect(answerFor(result, "Take")).toEqual({ state: "unresolved", reason: "tool-error" });
    expect(answersFor(result, "Take")).toHaveLength(1);
  });
});

describe("with no Go on the PATH", () => {
  test("the find order, the tools report and the missing tools answer alike: type-based resolution for Go cannot run", () => {
    const empty: CopyPlaces = { searchPath: path.join(scratch, "empty"), stateDir: path.join(scratch, "state") };
    const found = frozen.expect("no go: found", scrub(JSON.parse(addon().toolsFindCopy(GO_TOOL, JSON.stringify(empty)))));
    expect(found).toEqual({ missing: "the `go` command is missing: no `go` on PATH; install the language's toolchain, as code-graph installs no language" });
    const languages = ["go", "java", "json"];
    const rows = frozen.expect("no go: rows", scrub(JSON.parse(addon().toolsRows(languages, JSON.stringify(empty))) as ToolRow[]));
    expect(rows.map((r) => r.language)).toEqual(["go", "java"]);
    const written = frozen.expect("no go: lines", rows.map((row) => addon().toolsLine(JSON.stringify(row))));
    expect(written[0]).toBe("go: Go's type checker (go/types) is missing (the `go` command is missing: no `go` on PATH; install the language's toolchain, as code-graph installs no language); name-based resolution makes its edges");
    const missing = frozen.expect("no go: missing tools", scrub(JSON.parse(addon().toolsMissing(languages, JSON.stringify(empty))) as { offers: unknown[]; notes: string[] }));
    expect(missing.notes[0]).toBe("go: the `go` command is missing: no `go` on PATH; install the language's toolchain, as code-graph installs no language; name-based resolution makes its edges");
  });

  test("a `go` that is not there: no helper, and the tool opens unavailable with the same reason", async () => {
    const gone = path.join(scratch, "gone", "go");
    const state = path.join(scratch, "state");
    expect(addon().goHelper(gone, state)).toBeNull();
    const input = toolInput({ "go.mod": GO_MOD("example.test/a"), "a/a.go": lines("package a", "", "func F() { F() }") });
    const native = addon().goAnswer(JSON.stringify(input), gone, state);
    frozen.expect("a go that is not there", scrub(native));
    expect(JSON.parse(native)).toEqual({ unavailable: `the Go helper could not be built: ENOENT: no such file or directory, posix_spawn '${gone}'` });
  });

  test("a supported Go on the PATH, as the tools report lists it, with its helper not built yet, then built", () => {
    const bin = path.join(scratch, "bin");
    mkdirSync(bin);
    const fake = path.join(bin, "go");
    // A `go` that reports its version and passes every other command to the real one.
    writeFileSync(fake, ["#!/bin/sh", `if [ "$1" = "version" ]; then echo 'go version go1.22.0 darwin/arm64'; exit 0; fi`, `exec '${go()}' "$@"`, ""].join("\n"));
    chmodSync(fake, 0o755);
    const where: CopyPlaces = { searchPath: bin, stateDir: path.join(scratch, "state") };
    const input = toolInput({ "go.mod": GO_MOD("example.test/a"), "a/a.go": lines("package a", "", "func F() { F() }") });
    for (const built of [false, true]) {
      // The Rust adapter builds the helper of the reported Go when it first answers.
      if (built) addon().goAnswer(JSON.stringify(input), fake, where.stateDir);
      const rows = frozen.expect(`a supported go, helper built ${built}: rows`, scrub(JSON.parse(addon().toolsRows(["go"], JSON.stringify(where))) as ToolRow[]));
      expect(rows[0]).toMatchObject({ whose: "user", version: "go version go1.22.0 darwin/arm64", helper: { name: "gotypes", built } });
      frozen.expect(`a supported go, helper built ${built}: line`, scrub(addon().toolsLine(JSON.stringify(JSON.parse(addon().toolsRows(["go"], JSON.stringify(where)))[0]))));
    }
  });
});
