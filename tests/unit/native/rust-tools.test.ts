// Rust's adapter in rust/tools (docs/RUST_MIGRATION.md, "Step 3: the build, by type"):
// rust-analyzer's Rust adapter answers each call of a repo, tells the build its notes and the places
// it read, and reads the packages it rests on. Every answer is frozen from the deleted TypeScript
// (src/languages/rust/tool.ts), as it answered the same case, in
// tests/fixtures/expected/unit/native/rust-tools.json. The cases: the Rust tool unit tests' fixtures
// (rust-tool.test.ts, saved in tests/fixtures/saved-inputs), the in-repo crate
// src/languages/sql/parser with its registry crates in Cargo's cache (the benchmark's Rust repo,
// ripgrep, is fetched over the network, which the tests never use), small crates for inherent and
// trait methods, a trait with several implementations, generics with trait bounds, macros that
// expand to calls, closures, a workspace of two crates, a call into the standard library, a registry
// crate in the cache and one not in it, a type error, a failing rust-analyzer, and a run with no
// rust-analyzer found. Every answer is the real rust-analyzer's: these tests fail, never skip,
// without one. Each test asserts its case is present.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { ToolAnswer, ToolCall, ToolNode } from "../../../src/languages/contract.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { restoreEnv, setEnv } from "../../lib/env.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { ensureNativeAddon, lines, ROOT } from "./parity.ts";
import { savedInput, scrubbed } from "./saved-inputs.ts";
import { privateStateDir } from "../../lib/private-folder.ts";

setDefaultTimeout(300_000);

/** Rust's exports of the addon. */
type RustAddon = {
  toolsFindCopy(copy: string, places: string): string;
  rustSupported(report: string): boolean;
  rustAnswer(input: string, program: string, env: string): string;
  rustBuiltWith(places: string[], env: string): string;
};

const addon = (): RustAddon => createRequire(import.meta.url)(nativeAddonPath()) as RustAddon;

/** The real rust-analyzer: on PATH, else in Cargo's bin folder. */
const realRustAnalyzer = ((): string => {
  const runs = (program: string): boolean => spawnSync(program, ["--version"], { encoding: "utf8" }).status === 0;
  const onPath = spawnSync("sh", ["-c", "command -v rust-analyzer"], { encoding: "utf8" }).stdout.trim();
  const home = process.env.CARGO_HOME?.trim() ? path.resolve(process.env.CARGO_HOME.trim()) : path.join(homedir(), ".cargo");
  for (const candidate of [onPath, path.join(home, "bin", "rust-analyzer")]) if (candidate !== "" && runs(candidate)) return candidate;
  return "";
})();

/** The real rust-analyzer, or a failure naming it missing. */
function ra(): string {
  if (realRustAnalyzer === "") throw new Error("no rust-analyzer found: `rust-analyzer --version` fails on PATH and in Cargo's bin folder; these tests need a real one");
  return realRustAnalyzer;
}

/** Cargo's home the tests start with, which holds the registry crates the machine fetched. */
const machineCargoHome = process.env.CARGO_HOME?.trim() ? path.resolve(process.env.CARGO_HOME.trim()) : path.join(homedir(), ".cargo");

const frozen = frozenAnswers(import.meta.path);

beforeAll(() => {
  ensureNativeAddon();
});

/** The settings files of a Rust repo the build hands rust-analyzer (MANIFESTS of the deleted src/languages/rust/tool.ts). */
const MANIFESTS = ["Cargo.toml", "Cargo.lock"];
const isManifest = (file: string): boolean => MANIFESTS.includes(path.posix.basename(file));

/** The toolchain and its sysroot `rustBuiltWith` names differ by machine, so the frozen answers name them as placeholders. */
const toolchainLess = (packages: string): string => packages.replace(/^toolchain: .*$/m, "toolchain: <toolchain>").replace(/^sysroot: .*$/m, "sysroot: <sysroot>");

/** A node a language's tool may answer with (isToolNode of the deleted src/build.ts): no file, field, unnamed or unreachable symbol. */
const isToolNodeOf = (s: { kind: string; unnamed?: number; reach?: string }): boolean => s.kind !== "file" && s.kind !== "field" && s.unnamed !== 1 && s.reach !== "none";

let scratch: string;
let emptyCargoHome: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-rust-")));
  emptyCargoHome = path.join(scratch, "cargo-home");
  mkdirSync(emptyCargoHome);
  // rust-analyzer finds cargo and rustc beside it; both halves run in this one environment.
  setEnv("PATH", `${path.dirname(ra())}${path.delimiter}${process.env.PATH ?? ""}`);
});

afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

/** `value` with this run's scratch folder, the real rust-analyzer and Cargo's home written as placeholders, as the frozen answers name them. */
const scrub = <T>(value: T): T => scrubbed(value, { scratch, "rust-analyzer": realRustAnalyzer, "cargo home": machineCargoHome });

/** Asserts `native`, scrubbed, is the deleted TypeScript's frozen answer of case `name`, and returns `native`. */
function same<T>(name: string, native: T): T {
  frozen.expect(name, scrub(native));
  return native;
}

/** A repo: its Rust files, and its Cargo manifests, which the build hands the tool as settings files. */
type Repo = Record<string, string>;

type Input = { files: [string, string][]; configs: [string, string][]; nodes: ToolNode[]; calls: ToolCall[] };

/** What the build hands rust-analyzer for the repo (toolEdges of the build), from the Rust extraction. */
function toolInput(repo: Repo): Input {
  const nodes: ToolNode[] = [];
  const calls: ToolCall[] = [];
  const files: [string, string][] = [];
  const configs: [string, string][] = [];
  for (const [file, text] of Object.entries(repo)) {
    if (isManifest(file)) {
      configs.push([file, text]);
      continue;
    }
    files.push([file, text]);
    const { symbols, edges } = extractFileNative("rust", file, text);
    for (const s of symbols) if (isToolNodeOf(s)) nodes.push({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line });
    for (const e of edges) if (e.call === 1 && e.pos !== undefined) calls.push({ path: file, pos: e.pos, name: e.dst_name, ...(e.inMacro === 1 ? { inMacro: true as const } : {}) });
  }
  return { files, configs, nodes, calls };
}

/** What a run of the tool tells the build. */
type Heard = { answers: ToolAnswer[]; notes: string[]; readFrom: string[] };

type Result = Heard & { input: Input; repo: Repo };

/** Asserts rust-analyzer's Rust adapter, run with `program` in the process's environment, answers the repo's calls as the deleted TypeScript one did in case `name`, and returns the answers beside the calls. */
async function expectSameRust(name: string, repo: Repo, program: string = ra()): Promise<Result> {
  const input = toolInput(repo);
  expect(input.calls.length).toBeGreaterThan(0);
  const text = addon().rustAnswer(JSON.stringify(input), program, JSON.stringify(process.env));
  // The same JSON text, key order and all: frozen.expect compares the JSON text.
  const native = same(name, JSON.parse(text) as Heard);
  return { ...native, input, repo };
}

/** The 1-based line of a call. */
function lineOf(result: Result, call: ToolCall): number {
  const text = result.repo[call.path]!;
  return text.slice(0, call.pos).split("\n").length;
}

/** The answer for the one call of `name`, written in `file` and on `line` when given. */
function answerFor(result: Result, name: string, file?: string, line?: number): ToolAnswer {
  const at = result.input.calls.flatMap((c, i) => (c.name === name && (file === undefined || c.path === file) && (line === undefined || lineOf(result, c) === line) ? [i] : []));
  if (at.length !== 1) throw new Error(`${at.length} calls of ${name}`);
  return result.answers[at[0]!]!;
}

/** The node an answer resolves to, as `file:name@line`. */
function targetOf(result: Result, answer: ToolAnswer): string {
  if (!("nodes" in answer)) return JSON.stringify(answer);
  const node = result.input.nodes[answer.nodes[0]]!;
  return `${node.path}:${node.name}@${node.start}`;
}

/** The nodes of an answer's may edges, as `file:name@line`, sorted. */
function mayOf(result: Result, answer: ToolAnswer): string[] {
  if (!("may" in answer) || answer.may === undefined) return [];
  return answer.may.flatMap((g) => g.nodes.map((n) => { const node = result.input.nodes[n]!; return `${node.path}:${node.name}@${node.start}`; })).sort();
}

const isState = (answer: ToolAnswer, state: string): boolean => "state" in answer && answer.state === state;

const CARGO = (name: string, more: string[] = []): string => lines("[package]", `name = "${name}"`, 'version = "0.1.0"', 'edition = "2021"', ...more);

describe("rust-analyzer's reports", () => {
  test("the reports the tool layer reads: the same supported versions", () => {
    const reports = [
      "rust-analyzer 1.100.1 (20ddd0171 2026-11-25)",
      "rust-analyzer 1.92.0 (abc 2025-12-01)",
      "rust-analyzer 1.91.0 (abc 2025-10-01)",
      "rust-analyzer 0.3.2700-standalone (abc 2025-09-14)",
      "rust-analyzer 0.3.2600-standalone (abc 2025-09-13)",
      "  rust-analyzer 1.95.0-nightly (abc 2026-01-01)\n",
      "nothing",
    ];
    const native = reports.map((r) => addon().rustSupported(r));
    frozen.expect("the reports supported", native);
    expect(native).toEqual([true, true, false, true, false, true, false]);
  });

  test("the real rust-analyzer is found alike, and is supported", () => {
    const where = { searchPath: path.dirname(ra()), stateDir: privateStateDir() };
    const found = JSON.parse(addon().toolsFindCopy(JSON.stringify({ tool: "rust-analyzer" }), JSON.stringify(where))) as { whose: string; path: string; version: string };
    // rust-analyzer's version differs by machine, so the frozen answer names it as a placeholder.
    const version = (f: { version?: string }) => ({ ...f, version: "<version>" });
    same("the real rust-analyzer found", version(found));
    expect(found).toMatchObject({ whose: "user", path: ra() });
  });
});

/** The Rust tool unit tests' fixtures, each at the path rust-tool.test.ts commits it to. */
function fixtureRepo(): Repo {
  const at: [RegExp, string][] = [
    [/^\[package\]\nname = "grove"/, "Cargo.toml"],
    [/^pub mod orchard;/, "src/lib.rs"],
    [/^pub trait Fruit \{/, "src/orchard.rs"],
    [/^pub fn stack\(\)/, "src/crates.rs"],
    [/^fn unused\(\)/, "src/leftout.rs"],
    [/^macro_rules! both/, "src/sieve.rs"],
    [/^fn main\(\) \{\n {4}grove::/, "src/main.rs"],
  ];
  const repo: Repo = {};
  for (const text of savedInput<string[]>("unit-tests/rust-tool")) {
    const file = at.find(([pattern]) => pattern.test(text))?.[1];
    if (file !== undefined && !(file in repo)) repo[file] = text;
  }
  expect(Object.keys(repo).sort()).toEqual(at.map(([, file]) => file).sort());
  return repo;
}

describe("rust-analyzer's answers", () => {
  test("the Rust tool unit tests' fixtures: every call answered alike", async () => {
    // An empty Cargo home: the crate `faraway` the package depends on is not on disk.
    setEnv("CARGO_HOME", emptyCargoHome);
    const result = await expectSameRust("the Rust tool unit tests' fixtures: every call answered alike / 1", fixtureRepo());
    const { answers } = result;
    expect(targetOf(result, answerFor(result, "stack"))).toBe("src/crates.rs:stack@1");
    expect(targetOf(result, answerFor(result, "Bushel"))).toBe("src/orchard.rs:Crop@23");
    expect(answerFor(result, "from")).toEqual({ state: "external" });
    // A local closure is its function's own code.
    expect(answerFor(result, "pluck")).toEqual({ call: "own" });
    // A crate not on disk: unresolved.
    expect(isState(answerFor(result, "away"), "unresolved")).toBe(true);
    // A name in a macro's input that is no call is dropped; one rust-analyzer reports an error in is unresolved.
    expect(answers.some((a) => "call" in a && a.call === false)).toBe(true);
    expect(answerFor(result, "weigh", "src/sieve.rs", 32)).toEqual({ state: "unresolved", reason: "tool-error" });
    expect(targetOf(result, answerFor(result, "weigh", "src/sieve.rs", 24))).toBe("src/sieve.rs:weigh@15");
    // A file `cfg` leaves out is one rust-analyzer gives no document for.
    expect(answerFor(result, "near")).toEqual({ state: "unresolved", reason: "no-declaration" });
  });

  test("inherent and trait methods, a trait with several implementations, generics with trait bounds, and the standard library", async () => {
    const lib = "src/lib.rs";
    const result = await expectSameRust("inherent and trait methods, a trait with several implementations, generics with trait bounds, and the standard library / 1", {
      "Cargo.toml": CARGO("shapes"),
      [lib]: lines(
        "pub trait Shape {", //                                                 1
        "    fn area(&self) -> f64;", //                                        2
        "    fn twice(&self) -> f64 {", //                                      3
        "        self.area() * 2.0", //                                         4
        "    }", //                                                             5
        "}", //                                                                 6
        "pub struct Circle(pub f64);", //                                       7
        "pub struct Square(pub f64);", //                                       8
        "impl Shape for Circle {", //                                           9
        "    fn area(&self) -> f64 {", //                                       10
        "        3.0 * self.0 * self.0", //                                     11
        "    }", //                                                             12
        "}", //                                                                 13
        "impl Shape for Square {", //                                           14
        "    fn area(&self) -> f64 {", //                                       15
        "        self.0.powi(2)", //                                            16
        "    }", //                                                             17
        "}", //                                                                 18
        "impl Circle {", //                                                     19
        "    pub fn radius(&self) -> f64 {", //                                 20
        "        self.0", //                                                    21
        "    }", //                                                             22
        "}", //                                                                 23
        "pub fn total<S: Shape>(xs: &[S]) -> f64 {", //                         24
        "    xs.iter().map(|s| s.area()).sum()", //                             25
        "}", //                                                                 26
        "pub fn dynamic(s: &dyn Shape) -> f64 {", //                            27
        "    s.area()", //                                                      28
        "}", //                                                                 29
        "pub fn all() -> f64 {", //                                             30
        "    let c = Circle(1.0);", //                                          31
        "    let r = c.radius();", //                                           32
        "    let a = c.area();", //                                             33
        "    let v = vec![Square(1.0)];", //                                    34
        "    let n = String::from(\"x\").len() as f64;", //                     35
        "    r + a + total(&v) + dynamic(&c) + n", //                           36
        "}", //                                                                 37
      ),
    });
    expect(targetOf(result, answerFor(result, "radius"))).toBe(`${lib}:radius@20`);
    // A trait's method through a value of the type: the implementation's.
    expect(targetOf(result, answerFor(result, "area", lib, 33))).toBe(`${lib}:area@10`);
    // Through a trait object and through a bound: the trait's method, with may edges to each implementation.
    for (const line of [25, 28, 4]) {
      const area = answerFor(result, "area", lib, line);
      expect(targetOf(result, area)).toBe(`${lib}:area@2`);
      expect(mayOf(result, area)).toEqual([`${lib}:area@10`, `${lib}:area@15`]);
    }
    expect(targetOf(result, answerFor(result, "total"))).toBe(`${lib}:total@24`);
    expect(answerFor(result, "from")).toEqual({ state: "external" });
    expect(answerFor(result, "powi")).toEqual({ state: "external" });
  });

  test("a trait of the standard library implemented in the repo: an external call with may edges to the repo's implementations", async () => {
    const lib = "src/lib.rs";
    const result = await expectSameRust("a trait of the standard library implemented in the repo: an external call with may edges to the repo's implementations / 1", {
      "Cargo.toml": CARGO("shown"),
      [lib]: lines(
        "use std::fmt;", //                                                                                  1
        "pub struct A;", //                                                                                  2
        "impl fmt::Display for A {", //                                                                      3
        "    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {", //                                     4
        "        f.write_str(\"a\")", //                                                                     5
        "    }", //                                                                                          6
        "}", //                                                                                              7
        "pub fn show(x: &dyn fmt::Display, f: &mut fmt::Formatter) -> fmt::Result {", //                    8
        "    x.fmt(f)", //                                                                                   9
        "}", //                                                                                              10
      ),
    });
    const fmt = answerFor(result, "fmt", lib, 9);
    expect(isState(fmt, "external")).toBe(true);
    expect(mayOf(result, fmt)).toEqual([`${lib}:fmt@4`]);
  });

  test("macros that expand to calls, and closures", async () => {
    const lib = "src/lib.rs";
    const result = await expectSameRust("macros that expand to calls, and closures / 1", {
      "Cargo.toml": CARGO("mac"),
      [lib]: lines(
        "macro_rules! call_twice {", //                         1
        "    ($f:ident) => {", //                               2
        "        $f() + $f()", //                               3
        "    };", //                                            4
        "}", //                                                 5
        "pub fn one() -> u32 {", //                             6
        "    1", //                                             7
        "}", //                                                 8
        "pub fn two(n: u32) -> u32 {", //                       9
        "    n * 2", //                                         10
        "}", //                                                 11
        "pub fn run() -> u32 {", //                             12
        "    let a = call_twice!(one);", //                     13
        "    let b = format!(\"{}\", two(3)).len() as u32;", // 14
        "    let add = |x: u32| x + one();", //                 15
        "    let mut later = |x: u32| x;", //                   16
        "    later = |x: u32| x + 1;", //                       17
        "    let c = add(1) + later(2);", //                    18
        "    a + b + c + Some(4).map(two).unwrap_or(0)", //     19
        "}", //                                                 20
      ),
    });
    expect(targetOf(result, answerFor(result, "two", lib, 14))).toBe(`${lib}:two@9`);
    expect(targetOf(result, answerFor(result, "one", lib, 15))).toBe(`${lib}:one@6`);
    expect(answerFor(result, "add")).toEqual({ call: "own" });
    // A closure bound with `mut` and assigned again is no call of its own code.
    expect(answerFor(result, "later")).toEqual({ state: "unresolved", reason: "indirect" });
    expect(answerFor(result, "len")).toEqual({ state: "external" });
  });

  test("a workspace of two crates, one calling into the other; a crate in no workspace's members is not loaded", async () => {
    const result = await expectSameRust("a workspace of two crates, one calling into the other; a crate in no workspace's members is not loaded / 1", {
      "Cargo.toml": lines("[workspace]", 'members = ["base", "app"]', 'resolver = "2"'),
      "base/Cargo.toml": CARGO("base"),
      "base/src/lib.rs": lines("pub trait Hook {", "    fn fire(&self) -> u32;", "}", "pub fn call(h: &dyn Hook) -> u32 {", "    h.fire()", "}"),
      "app/Cargo.toml": CARGO("app", ["", "[dependencies]", 'base = { path = "../base" }']),
      "app/src/main.rs": lines("struct Mine;", "impl base::Hook for Mine {", "    fn fire(&self) -> u32 {", "        7", "    }", "}", "fn main() {", "    base::call(&Mine);", "}"),
      "other/Cargo.toml": CARGO("other"),
      "other/src/lib.rs": lines("pub fn a() -> u32 {", "    b()", "}", "fn b() -> u32 {", "    0", "}"),
    });
    expect(targetOf(result, answerFor(result, "call"))).toBe("base/src/lib.rs:call@4");
    const fire = answerFor(result, "fire");
    expect(targetOf(result, fire)).toBe("base/src/lib.rs:fire@2");
    expect(mayOf(result, fire)).toEqual(["app/src/main.rs:fire@3"]);
    expect(answerFor(result, "b")).toEqual({ state: "unresolved", reason: "no-declaration" });
  });

  test("two workspaces side by side, each run in its own folder", async () => {
    const result = await expectSameRust("two workspaces side by side, each run in its own folder / 1", {
      "left/Cargo.toml": CARGO("left"),
      "left/src/lib.rs": lines("pub fn a() -> u32 {", "    b()", "}", "fn b() -> u32 {", "    0", "}"),
      "right/Cargo.toml": CARGO("right"),
      "right/src/lib.rs": lines("pub fn c() -> u32 {", "    d()", "}", "fn d() -> u32 {", "    0", "}"),
    });
    expect(targetOf(result, answerFor(result, "b"))).toBe("left/src/lib.rs:b@4");
    expect(targetOf(result, answerFor(result, "d"))).toBe("right/src/lib.rs:d@4");
  });

  test("a type error leaves a method call unresolved; a free function by its path keeps its answer", async () => {
    const lib = "src/lib.rs";
    const result = await expectSameRust("a type error leaves a method call unresolved; a free function by its path keeps its answer / 1", {
      "Cargo.toml": CARGO("typed"),
      [lib]: lines(
        "pub struct W;", //                          1
        "impl W {", //                               2
        "    pub fn take(&self, n: u32) -> u32 {", // 3
        "        n", //                              4
        "    }", //                                  5
        "}", //                                      6
        "pub fn f(n: u32) -> u32 {", //              7
        "    n", //                                  8
        "}", //                                      9
        "pub fn g(w: W) -> u32 {", //                10
        "    w.take(\"no\") + f(\"no\")", //         11
        "}", //                                      12
      ),
    });
    expect(answerFor(result, "take")).toEqual({ state: "unresolved", reason: "tool-error" });
    expect(targetOf(result, answerFor(result, "f"))).toBe(`${lib}:f@7`);
  });

  test("a registry crate in Cargo's cache and one not in it: the crate src/languages/sql/parser, then its lock with a crate the cache lacks", async () => {
    setEnv("CARGO_HOME", machineCargoHome);
    const dir = "src/languages/sql/parser";
    const repo: Repo = {};
    for (const file of ["Cargo.toml", "Cargo.lock", ...readdirSync(path.join(ROOT, dir, "src")).map((f) => `src/${f}`)]) repo[file] = readFileSync(path.join(ROOT, dir, file), "utf8");
    const held = await expectSameRust("a registry crate in Cargo's cache and one not in it: the crate src/languages/sql/parser, then its lock with a crate the cache lacks / 1", repo);
    expect(held.readFrom).toContain("sqlparser-0.64.0");
    expect(held.answers.some((a) => isState(a, "external"))).toBe(true);
    expect(held.answers.some((a) => "nodes" in a)).toBe(true);
    expect(held.notes).toEqual([]);
    // What the answers rest on: the crates held, and the toolchain.
    const nativeBuiltWith = addon().rustBuiltWith(held.readFrom, JSON.stringify(process.env));
    same("what the answers rest on, the crates held", toolchainLess(nativeBuiltWith));
    expect(nativeBuiltWith).toContain("sqlparser-0.64.0: held");
    expect(nativeBuiltWith).toContain("toolchain: ");

    // The same lock in an empty Cargo home: no crate is held, and a call into one is unresolved.
    setEnv("CARGO_HOME", emptyCargoHome);
    const lacking = await expectSameRust("a registry crate in Cargo's cache and one not in it: the crate src/languages/sql/parser, then its lock with a crate the cache lacks / 2", repo);
    expect(lacking.answers.some((a) => isState(a, "unresolved"))).toBe(true);
    expect(lacking.notes).toHaveLength(1);
    expect(lacking.notes[0]).toContain("dependencies Cargo.lock names, for all platforms together, are not downloaded (");
    const none = addon().rustBuiltWith(lacking.readFrom, JSON.stringify(process.env));
    same("what the answers rest on, no crate held", toolchainLess(none));
    expect(none).toContain("sqlparser-0.64.0: not held");
  });

  test("a lock's git packages are places read alike, held or not", () => {
    const home = path.join(scratch, "git-home");
    mkdirSync(path.join(home, "git", "checkouts", "far-0123", "0123abc"), { recursive: true });
    setEnv("CARGO_HOME", home);
    const places = ["git:far-0.2.0#0123abcdef", "git:near-0.1.0#ffff", "serde-1.0.0"];
    const native = addon().rustBuiltWith(places, JSON.stringify(process.env));
    same("a lock's git packages", toolchainLess(native));
    expect(native).toContain("git:far-0.2.0#0123abcdef: held\ngit:near-0.1.0#ffff: not held\nserde-1.0.0: not held");
  });

  test("no Cargo.toml: rust-analyzer loads no file, and says so alike", async () => {
    const result = await expectSameRust("no Cargo.toml: rust-analyzer loads no file, and says so alike / 1", { "src/lone.rs": lines("fn a() {", "    b();", "}", "fn b() {}") });
    expect(result.notes).toEqual(["no Cargo.toml: rust-analyzer loads no file"]);
    expect(result.answers).toEqual([{ state: "unresolved", reason: "no-declaration" }]);
  });

  test("a rust-analyzer that fails, and one that is not there, fail alike: each workspace's call is a tool error", async () => {
    const failing = path.join(scratch, "bad", "rust-analyzer");
    mkdirSync(path.dirname(failing), { recursive: true });
    writeFileSync(failing, ["#!/bin/sh", "echo 'warming up' >&2", "echo 'Error: no workspace' >&2", "echo 'Caused by: nothing' >&2", "exit 3", ""].join("\n"));
    chmodSync(failing, 0o755);
    const repo = { "Cargo.toml": CARGO("broken"), "src/lib.rs": lines("pub fn a() {", "    b();", "}", "fn b() {}") };
    const failed = await expectSameRust("a rust-analyzer that fails, and one that is not there, fail alike: each workspace's call is a tool error / 1", repo, failing);
    expect(failed.notes).toEqual([".: `rust-analyzer scip` failed (Error: no workspace Caused by: nothing)"]);
    expect(failed.answers).toEqual([{ state: "unresolved", reason: "tool-error" }]);
    const gone = await expectSameRust("a rust-analyzer that fails, and one that is not there, fail alike: each workspace's call is a tool error / 2", repo, path.join(scratch, "nowhere", "rust-analyzer"));
    expect(gone.notes).toEqual([`.: \`rust-analyzer scip\` failed (ENOENT: no such file or directory, posix_spawn '${path.join(scratch, "nowhere", "rust-analyzer")}')`]);
    const unnamed = await expectSameRust("a rust-analyzer that fails, and one that is not there, fail alike: each workspace's call is a tool error / 3", repo, "rust-analyzer-nowhere");
    expect(unnamed.notes).toEqual(['.: `rust-analyzer scip` failed (Executable not found in $PATH: "rust-analyzer-nowhere")']);
  });
});

describe("with no rust-analyzer found", () => {
  test("the find order, the tools report and the missing tools answer alike: type-based resolution for Rust cannot run", () => {
    const empty = path.join(scratch, "empty");
    mkdirSync(empty);
    const where = { searchPath: empty, stateDir: privateStateDir() };
    const run = spawnSync(process.execPath, [path.join(import.meta.dir, "rust-tools-no-tool.ts"), JSON.stringify(where)], {
      encoding: "utf8",
      env: { PATH: empty, HOME: scratch, CARGO_HOME: emptyCargoHome, TMPDIR: scratch },
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    const { native } = JSON.parse(run.stdout);
    same("no rust-analyzer found", native);
    expect(native.found).toEqual({ missing: `rust-analyzer is missing: no \`rust-analyzer\` on PATH or in ${path.join(emptyCargoHome, "bin")} or in code-graph's tools folder; \`code-graph tools install\` installs it` });
    expect(native.lines[0]).toStartWith("rust: rust-analyzer is missing (");
    expect(native.missing.offers.map((o: { tool: string }) => o.tool)).toEqual(["rust-analyzer"]);
    expect(existsSync(path.join(where.stateDir, "tools"))).toBe(false);
  });
});
