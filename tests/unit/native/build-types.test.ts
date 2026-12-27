// The type-based build in Rust (docs/RUST_MIGRATION.md, "Step 3: the build, by type"): the addon's
// `buildLayer` with the type-based strategy builds each case's commit into its graph.db, and its
// sqlite_master rows, pragmas, rows in every table and BuildStats answer are frozen from the deleted
// TypeScript `buildLayer` of src/build.ts, as it built the same commit with the same places, in
// tests/fixtures/expected/unit/native/build-types.json; the places of this machine (the scratch
// folder, the tools' paths and versions) are written as placeholders. Python is the one designed
// difference: the Rust build asks Pyrefly, so the TypeScript build was frozen asking Pyrefly too,
// through the addon's adapter. The build runs in a process of its own
// (build-types-run.ts), whose environment the case sets: the adapters read the process's own.
// The cases: a repo per language with its real tool (javac, Go's type checker, rust-analyzer,
// clangd for C and for C++, Pyrefly, the TypeScript compiler), a repo mixing them, a second commit
// built on the first, a run with every tool missing, a run with tools off by setting, and the
// benchmark's pinned repos when they and what they depend on are fetched, their answers' counts and each table's row count
// frozen, with Python's recall gate on the Rust graph. A static language is never tested without its
// compiler: a missing tool fails the test. Each test asserts its case is present.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, type BuildStats, type CopyPlaces, layerNoteParts } from "../../../src/index.ts";
import { languageTexts } from "../../benchmark/graph.ts";
import { scoreRuntime } from "../../benchmark/python.ts";
import { readRuntime, runtimeKeysNeed } from "../../benchmark/python_runtime.ts";
import { BENCH_REPOS } from "../../benchmark/repos.ts";
import { compileDatabaseNeed, cratesNeed, type Need, pinnedTest } from "../../lib/pinned-needs.ts";
import { type PinnedRepo, PINNED_DATASETTE, PINNED_FLASK, PINNED_HTTPX, PINNED_REQUESTS, PINNED_RICH } from "../../lib/pinned-repo.ts";
import { dependencyFolder } from "../../lib/pinned-tools.ts";
import { commitFiles, gitRepo, RECORD_IGNORE } from "../../lib/project.ts";
import type { BuildRun } from "./build-types-run.ts";
import { contentsOf, fileJournalMode, schemaOf } from "./graph-db.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { ensureNativeAddon, lines } from "./parity.ts";
import { statsNative } from "../../../src/native/index.ts";
import { pyrefly, UNJUDGED_CEILING } from "./pyrefly-tool.ts";
import { scrubbed } from "./saved-inputs.ts";
import { openSqlite } from "../../lib/graph-file.ts";
import { privateStateDir, stateScrubbed } from "../../lib/private-folder.ts";

setDefaultTimeout(600_000);

/** What the build's note says of a language resolved by name though type-based was asked for (NAME_BASED_FALLBACK of the deleted src/build.ts). */
const NAME_BASED_FALLBACK = ", so name-based resolution";

const frozen = frozenAnswers(import.meta.path);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const RUNNER = path.join(import.meta.dir, "build-types-run.ts");
/** The TypeScript compiler's process script, and the copy of the compiler at code-graph's pin, put in the tools folder as `code-graph tools install` puts it. */
const TYPESCRIPT_SCRIPT = path.join(import.meta.dir, "..", "..", "..", "src", "languages", "typescript", "process.ts");
const COMPILER = dependencyFolder("typescript5");

// ---- The real tools ----

/** The first candidate that runs with `args`, as a path: a bare name is looked up on PATH; "" when none runs. */
function firstRunning(candidates: readonly string[], args: readonly string[]): string {
  for (const candidate of candidates) {
    if (candidate === "" || spawnSync(candidate, [...args], { encoding: "utf8" }).status !== 0) continue;
    if (candidate.includes("/")) return candidate;
    return Bun.which(candidate) ?? "";
  }
  return "";
}

const javaHome = spawnSync("/usr/libexec/java_home", [], { encoding: "utf8" });
/** The `java` of a real JDK, as java-tools.test.ts finds it: PATH, JAVA_HOME, java_home, Homebrew's openjdk. */
const realJava = firstRunning(
  [
    "java",
    process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", "java") : "",
    javaHome.status === 0 ? path.join(javaHome.stdout.trim(), "bin", "java") : "",
    "/opt/homebrew/opt/openjdk/bin/java",
    "/usr/local/opt/openjdk/bin/java",
  ],
  ["-version"],
);
const cargoHome = process.env.CARGO_HOME?.trim() ? path.resolve(process.env.CARGO_HOME.trim()) : path.join(homedir(), ".cargo");
const TOOLS = {
  java: realJava,
  go: firstRunning(["go", "/opt/homebrew/bin/go", "/usr/local/go/bin/go"], ["version"]),
  "rust-analyzer": firstRunning(["rust-analyzer", path.join(cargoHome, "bin", "rust-analyzer")], ["--version"]),
  clangd: firstRunning(["clangd", "/opt/homebrew/opt/llvm/bin/clangd", "/usr/local/opt/llvm/bin/clangd"], ["--version"]),
} as const;

/** Each real tool's folder, or a failure naming the missing tool: these tests never run without one. */
function toolFolders(): string[] {
  const missing = Object.entries(TOOLS).filter(([, program]) => program === "");
  if (missing.length > 0) throw new Error(`no ${missing.map(([name]) => name).join(", ")} found; these tests need every real tool`);
  return [...new Set([...Object.values(TOOLS).map((program) => path.dirname(program)), path.dirname(pyrefly())])];
}

// ---- The graphs of a case ----

let scratch: string;
let stateDir: string;
let searchPath: string;
let cases = 0;

beforeAll(() => {
  ensureNativeAddon();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-build-types-")));
  // One state folder for every case, so Go's helper is built once, and both builds use the same.
  stateDir = privateStateDir();
  mkdirSync(path.join(stateDir, "tools"), { recursive: true });
  symlinkSync(COMPILER, path.join(stateDir, "tools", "typescript"), "dir");
  // A `ty` older than code-graph supports comes first, so no machine's own ty is found, whatever
  // folder the real tools share with it: Python's tool is the user's Pyrefly on every machine.
  const noTy = path.join(scratch, "no-ty");
  mkdirSync(noTy, { recursive: true });
  writeFileSync(path.join(noTy, "ty"), "#!/bin/sh\necho 'ty 0.0.0'\n");
  chmodSync(path.join(noTy, "ty"), 0o755);
  // Bun's folder too: the TypeScript compiler's process runs on the first of Node or Bun found.
  searchPath = [noTy, ...toolFolders(), path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter);
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

type Graphs = { native: string };

function newGraphs(): Graphs {
  const home = path.join(scratch, `case-${++cases}`);
  mkdirSync(home, { recursive: true });
  return { native: path.join(home, "graph.db") };
}

/** The machine's places of a case: the real tools' folders, and the shared state folder. */
const places = (): CopyPlaces => ({ searchPath, stateDir });

type Built = { native: BuildStats };

/** This machine's places, each written as its placeholder in the frozen answers: the scratch folder, the real tools, Cargo's home, the compiler's copy, Bun's folder and the home folder. */
function machine(): Record<string, string> {
  return {
    scratch,
    ...Object.fromEntries(Object.entries(TOOLS).map(([name, program]) => [name, program])),
    pyrefly: pyrefly(),
    "cargo home": cargoHome,
    compiler: COMPILER,
    bun: process.execPath,
    home: homedir(),
  };
}

/**
 * A layer's built_with record (as JSON text, alone or in a row) with what differs by machine written
 * as placeholders: each tool's own words of its version (`tool`), the digest of what its answers rest
 * on (`packages`), Go's helper's key and the Go that built it, and the places it read outside the repo and the scratch folder, such as the
 * system's headers or Python's site-packages.
 */
function builtWithFree(text: string): string {
  return text
    // Whether each tool was opened, and why not, came after the answers were frozen (tool-cannot-run.test.ts checks it).
    .replace(/,"opened":(?:true|false)(?:,"why":"(?:[^"\\]|\\.)*")?(?:,"openConditions":"(?:[^"\\]|\\.)*")?/g, "")
    .replace(/"tool":"(?:[^"\\]|\\.)*"/g, '"tool":"<tool>"')
    .replace(/"packages":"(?:[^"\\]|\\.)*"/g, '"packages":"<packages>"')
    // Go's helper: its key and the Go that built it name this machine's Go.
    .replace(/"key":"[0-9a-f]{64}"/g, '"key":"<helper key>"')
    .replace(/"builtBy":"(?:[^"\\]|\\.)*"/g, '"builtBy":"<go version>"')
    .replace(/"places":(\[(?:"(?:[^"\\]|\\.)*",?)*\])/g, (_, list: string) => `"places":${JSON.stringify((JSON.parse(list) as string[]).filter((place) => place.startsWith("<")))}`);
}

/** `value` with each string's built_with record machine-free. */
function stringsBuiltWithFree<T>(value: T): T {
  if (typeof value === "string") return builtWithFree(value) as T;
  if (Array.isArray(value)) return value.map((v) => stringsBuiltWithFree(v)) as T;
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stringsBuiltWithFree(v)])) as T;
  return value;
}

/**
 * The folders that hold the repo, from its parent up to the file system's root, short of the scratch
 * folder and the folders in it: where the checkout sits on this machine, as CODE_GRAPH_PINNED_*
 * names it. A pinned repo under the home folder, as on CI or in the default cache folder, would
 * otherwise keep their places as `<home>/…`, and one elsewhere drop them.
 */
function foldersAbove(repo: string): Set<string> {
  const above = new Set<string>();
  for (let folder = path.dirname(repo); ; folder = path.dirname(folder)) {
    if (folder === scratch || folder.startsWith(`${scratch}${path.sep}`)) break;
    above.add(folder);
    if (path.dirname(folder) === folder) break;
  }
  return above;
}

/** `value` with each built_with record's places in a folder that holds the repo left out: see foldersAbove. */
function placesAboveRepoFree<T>(value: T, repo: string | undefined): T {
  if (repo === undefined) return value;
  const above = foldersAbove(path.resolve(repo));
  const free = (v: unknown): unknown => {
    if (typeof v === "string") return v.replace(/"places":(\[(?:"(?:[^"\\]|\\.)*",?)*\])/g, (_, list: string) => `"places":${JSON.stringify((JSON.parse(list) as string[]).filter((place) => !above.has(path.dirname(place))))}`);
    if (Array.isArray(v)) return v.map(free);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, free(x)]));
    return v;
  };
  return free(value) as T;
}

/** `value` with this machine's places and its tools' versions written as placeholders, as the frozen answers name them. */
function machineFree<T>(value: T, more: Record<string, string> = {}): T {
  const text = JSON.stringify(stringsBuiltWithFree(scrubbed(stateScrubbed(placesAboveRepoFree(value, more.repo)), { ...machine(), ...more })));
  return JSON.parse(text) as T;
}

/** Asserts `native`, machine-free, is the deleted TypeScript's frozen answer of case `name`, and returns `native`. */
function same<T>(name: string, native: T, more: Record<string, string> = {}): T {
  frozen.expect(name, machineFree(native, more));
  return native;
}

/** Runs the build in a process of its own, its environment the test's with `env` over it. */
function runBuilds(run: BuildRun, env: Record<string, string> = {}): Built {
  const child = spawnSync(process.execPath, [RUNNER, JSON.stringify(run)], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PATH: `${searchPath}${path.delimiter}${process.env.PATH ?? ""}`, ...env },
  });
  if (child.status !== 0) throw new Error(`the builds failed (${child.status}): ${child.stderr}`);
  return JSON.parse(child.stdout.trim().split("\n").at(-1)!) as Built;
}

/**
 * Every row of the graph as text, as rowsOf gives it, without the rows of the compile database: it
 * names the scratch folder, whose path differs by machine and by run, so its blob, size and hashes do.
 */
function frozenRowsOf(file: string): Record<string, string[]> {
  return Object.fromEntries(Object.entries(rowsOf(file)).map(([table, rows]) => [table, rows.filter((row) => !row.includes("compile_commands.json"))]));
}

/** Every row of the graph as text, with each time stamped now and the tests area's id written as placeholders, once each is checked to be one. */
function rowsOf(file: string): Record<string, string[]> {
  const db = openSqlite(file, { readonly: true });
  const stamped = new Map<string, string>();
  try {
    const mark = (value: unknown, form: RegExp, placeholder: string): void => {
      if (value === null) return;
      expect(String(value)).toMatch(form);
      stamped.set(`'${String(value)}'`, `'<${placeholder}>'`);
    };
    for (const { built_at } of db.query("SELECT built_at FROM layers").all() as { built_at: string }[]) mark(built_at, ISO, "built_at");
    for (const { checked_at } of db.query("SELECT checked_at FROM concepts").all() as { checked_at: string }[]) mark(checked_at, ISO, "checked_at");
    for (const area of db.query("SELECT id, created_at, updated_at FROM areas WHERE builtin = 1").all() as { id: string; created_at: string; updated_at: string }[]) {
      mark(area.id, ULID, "tests area id");
      mark(area.created_at, ISO, "tests area created_at");
      mark(area.updated_at, ISO, "tests area updated_at");
    }
  } finally {
    db.close();
  }
  const out: Record<string, string[]> = {};
  for (const [table, rows] of Object.entries(contentsOf(file))) out[table] = rows.map((row) => row.replace(/'[^']*'/g, (value) => stamped.get(value) ?? value));
  return out;
}

const userVersion = (file: string): number => query<{ user_version: number }>(file, "PRAGMA user_version")[0]!.user_version;

/**
 * Asserts the case's graph holds the schema, pragmas and rows the deleted TypeScript build's held in
 * case `name`; with `counted`, for a pinned repo, only each table's row count.
 */
function expectSameGraph(name: string, graphs: Graphs, counted: boolean, more: Record<string, string>): void {
  // The schema read first, read-write: the build left the graph in WAL mode with no -shm file, which rowsOf's read-only connection cannot create.
  const schema = schemaOf(graphs.native);
  const rows = frozenRowsOf(graphs.native);
  if (counted) {
    const count = (of: Record<string, string[]>) => Object.fromEntries(Object.entries(of).map(([table, list]) => [table, list.length]));
    same(`${name}: each table's rows, counted`, count(rows), more);
    return;
  }
  // One schema and one pair of pragmas for every case: the graph's, whatever it holds.
  same("the schema of every case", schema, more);
  same("journal mode and user_version of every case", [fileJournalMode(graphs.native), userVersion(graphs.native)], more);
  same(`${name}: the tables`, Object.keys(rows), more);
  for (const table of Object.keys(rows)) same(`${name}: ${table}`, rows[table], more);
}

/**
 * Builds `commit` type-based into the case's graph, asserts its answer and rows are the deleted
 * TypeScript build's of case `name`, and returns the answer. `counted`, for a pinned repo: the
 * answer and each table's row count only, not the whole graph.
 */
function expectSameBuild(name: string, graphs: Graphs, repoDir: string, commit: string, options: { force?: boolean; places?: CopyPlaces; env?: Record<string, string>; counted?: boolean } = {}): BuildStats {
  const { native } = runBuilds(
    { repoDir, commit, layer: BASE_LAYER, force: options.force ?? true, strategy: "type-based", places: options.places ?? places(), native: graphs.native, typescriptScript: TYPESCRIPT_SCRIPT },
    options.env,
  );
  // The commit's id names the time it was made, so the frozen answers name it as a placeholder.
  const more = { repo: repoDir, commit, ...(options.env?.CARGO_HOME ? { "case cargo home": options.env.CARGO_HOME } : {}) };
  const stats = same(`${name}: the answer`, native, more);
  expectSameGraph(name, graphs, options.counted === true, more);
  return stats;
}

function query<T>(file: string, sql: string, ...values: (string | number)[]): T[] {
  const db = openSqlite(file, { readonly: true });
  try {
    return db.query(sql).all(...values) as T[];
  } finally {
    db.close();
  }
}

/** The calls from files ending in `ending` that a tool resolved: type-based edges in the resolved state. */
const toolResolved = (file: string, ending: string): number =>
  query<{ n: number }>(file, "SELECT count(*) AS n FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.strategy = 'type-based' AND e.call_state = 'resolved' AND s.path LIKE ?", `%${ending}`)[0]!.n;

/** The parts of the base layer's note column `column` in the graph at `file`. */
const noteParts = (file: string, column: "strategy_note" | "actionable_note"): string[] =>
  layerNoteParts(query<Record<string, string | null>>(file, `SELECT ${column} FROM layers WHERE layer = ?`, BASE_LAYER)[0]?.[column] ?? null);

/** The parts of the layer's note that fall back for `language`. */
const fallbacks = (file: string, language: string): string[] =>
  noteParts(file, "strategy_note").filter((part) => part.endsWith(NAME_BASED_FALLBACK) && part.split(":")[0]!.split(", ").includes(language));

/** A new repo of `files` in a folder of the scratch's; returns the folder and its commit. */
function repoOf(name: string, files: (dir: string) => Record<string, string>): { dir: string; commit: string } {
  const dir = path.join(scratch, name);
  mkdirSync(dir, { recursive: true });
  return { dir, commit: gitRepo(dir, { ".gitignore": `${RECORD_IGNORE}target/\n`, ...files(dir) }) };
}

// ---- The fixtures, one per language ----

const JAVA = (): Record<string, string> => ({
  "src/main/java/app/Main.java": lines(
    "package app;",
    "",
    "import app.util.Greeter;",
    "",
    "public class Main {",
    "  public static void main(String[] args) {",
    "    Greeter g = new Greeter(\"x\");",
    "    g.greet();",
    "    Shape s = args.length > 0 ? new Circle() : new Square();",
    "    s.area();",
    "    System.out.println(helper(2));",
    "  }",
    "",
    "  static int helper(int n) {",
    "    return n * 2;",
    "  }",
    "}",
  ),
  "src/main/java/app/Shape.java": lines("package app;", "", "public interface Shape {", "  double area();", "}"),
  "src/main/java/app/Circle.java": lines("package app;", "", "public class Circle implements Shape {", "  public double area() {", "    return Math.PI;", "  }", "}"),
  "src/main/java/app/Square.java": lines("package app;", "", "public class Square implements Shape {", "  public double area() {", "    return 1.0;", "  }", "}"),
  "src/main/java/app/util/Greeter.java": lines(
    "package app.util;",
    "",
    "public class Greeter {",
    "  private final String name;",
    "",
    "  public Greeter(String name) {",
    "    this.name = name;",
    "  }",
    "",
    "  public String greet() {",
    "    return \"hi \" + name.trim();",
    "  }",
    "}",
  ),
});

const GO = (): Record<string, string> => ({
  "go.mod": lines("module example.com/shapes", "", "go 1.22"),
  "main.go": lines(
    "package main",
    "",
    "import (",
    "\t\"fmt\"",
    "",
    "\t\"example.com/shapes/geo\"",
    ")",
    "",
    "func main() {",
    "\ts := geo.NewSquare(2)",
    "\tvar sh geo.Shape = s",
    "\tfmt.Println(sh.Area(), describe(s))",
    "}",
    "",
    "func describe(s *geo.Square) string {",
    "\treturn s.Name()",
    "}",
  ),
  "geo/geo.go": lines(
    "package geo",
    "",
    "type Shape interface {",
    "\tArea() float64",
    "}",
    "",
    "type Square struct {",
    "\tside float64",
    "}",
    "",
    "func NewSquare(n float64) *Square {",
    "\treturn &Square{side: n}",
    "}",
    "",
    "func (s *Square) Area() float64 {",
    "\treturn s.side * s.side",
    "}",
    "",
    "func (s *Square) Name() string {",
    "\treturn \"square\"",
    "}",
  ),
});

const RUST = (): Record<string, string> => ({
  "Cargo.toml": lines("[package]", 'name = "shapes"', 'version = "0.1.0"', 'edition = "2021"'),
  "src/main.rs": lines(
    "mod geo;",
    "",
    "use geo::{Shape, Square};",
    "",
    "fn main() {",
    "    let s = Square::new(2.0);",
    "    let d: &dyn Shape = &s;",
    '    println!("{}", d.area());',
    '    println!("{}", describe(&s));',
    "}",
    "",
    "fn describe(s: &Square) -> String {",
    "    s.name()",
    "}",
  ),
  "src/geo.rs": lines(
    "pub trait Shape {",
    "    fn area(&self) -> f64;",
    "}",
    "",
    "pub struct Square {",
    "    side: f64,",
    "}",
    "",
    "impl Square {",
    "    pub fn new(side: f64) -> Self {",
    "        Square { side }",
    "    }",
    "",
    "    pub fn name(&self) -> String {",
    '        "square".to_string()',
    "    }",
    "}",
    "",
    "impl Shape for Square {",
    "    fn area(&self) -> f64 {",
    "        self.side * self.side",
    "    }",
    "}",
  ),
});

/** A compile database entry for `file` of the repo at `dir`, under `prefix`. */
const compileEntry = (dir: string, file: string, driver: string, ...flags: string[]): object => ({
  directory: dir,
  command: [driver, ...flags, "-c", path.join(dir, file), "-o", `${file}.o`].join(" "),
  file: path.join(dir, file),
});

const C_FILES = (prefix = ""): Record<string, string> => ({
  [`${prefix}util.h`]: lines("int add(int a, int b);", "#define DEFINE_GETTER(name, value) int get_##name(void) { return value; }", "int get_seven(void);"),
  [`${prefix}util.c`]: lines('#include "util.h"', "", "int add(int a, int b) {", "  return a + b;", "}", "", "DEFINE_GETTER(seven, 7)"),
  [`${prefix}main.c`]: lines(
    "#include <stdio.h>",
    '#include "util.h"',
    "",
    "static int apply(int (*op)(int, int)) {",
    "  return op(1, 2);",
    "}",
    "",
    "int main(void) {",
    '  printf("%d %d %d\\n", add(1, 2), get_seven(), apply(add));',
    "  return 0;",
    "}",
  ),
});

const CPP_FILES = (prefix = ""): Record<string, string> => ({
  [`${prefix}shapes.hpp`]: lines(
    "#pragma once",
    "",
    "struct Shape {",
    "  virtual ~Shape() = default;",
    "  virtual double area() const = 0;",
    "};",
    "",
    "struct Square : Shape {",
    "  double side;",
    "  explicit Square(double s) : side(s) {}",
    "  double area() const override { return side * side; }",
    "};",
    "",
    "struct Circle : Shape {",
    "  double r;",
    "  explicit Circle(double radius) : r(radius) {}",
    "  double area() const override { return 3.14 * r * r; }",
    "};",
    "",
    "double twice(int n);",
    "double twice(double n);",
  ),
  [`${prefix}shapes.cpp`]: lines('#include "shapes.hpp"', "", "double twice(int n) { return n * 2; }", "double twice(double n) { return n * 2; }"),
  [`${prefix}main.cpp`]: lines(
    "#include <memory>",
    "#include <vector>",
    '#include "shapes.hpp"',
    "",
    "double total(const std::vector<std::unique_ptr<Shape>>& shapes) {",
    "  double sum = 0;",
    "  for (const auto& s : shapes) sum += s->area();",
    "  return sum;",
    "}",
    "",
    "int main() {",
    "  std::vector<std::unique_ptr<Shape>> shapes;",
    "  shapes.push_back(std::make_unique<Square>(2));",
    "  shapes.push_back(std::make_unique<Circle>(1));",
    "  return static_cast<int>(total(shapes) + twice(1) + twice(1.5));",
    "}",
  ),
});

const C = (dir: string): Record<string, string> => ({
  ...C_FILES(),
  "compile_commands.json": JSON.stringify([compileEntry(dir, "util.c", "cc"), compileEntry(dir, "main.c", "cc")], null, 2),
});

const CPP = (dir: string): Record<string, string> => ({
  ...CPP_FILES(),
  "compile_commands.json": JSON.stringify([compileEntry(dir, "shapes.cpp", "c++", "-std=c++17"), compileEntry(dir, "main.cpp", "c++", "-std=c++17")], null, 2),
});

const PYTHON = (): Record<string, string> => ({
  "pyproject.toml": lines("[project]", 'name = "shapes"', 'version = "0.1.0"'),
  "pkg/__init__.py": "",
  "pkg/shapes.py": lines(
    "class Shape:",
    "    def area(self) -> float:",
    "        raise NotImplementedError",
    "",
    "",
    "class Square(Shape):",
    "    def __init__(self, side: float) -> None:",
    "        self.side = side",
    "",
    "    def area(self) -> float:",
    "        return self.side * self.side",
  ),
  "main.py": lines(
    "from pkg.shapes import Shape, Square",
    "",
    "",
    "def describe(s: Shape) -> str:",
    "    return str(s.area())",
    "",
    "",
    "def main() -> None:",
    "    sq = Square(2.0)",
    "    print(describe(sq))",
    "    unknown_thing()",
  ),
});

const TYPESCRIPT = (): Record<string, string> => ({
  "tsconfig.json": JSON.stringify({ compilerOptions: { target: "es2022", module: "nodenext", strict: true, allowJs: true } }),
  "src/shapes.ts": lines(
    "export interface Shape { area(): number }",
    "export class Square implements Shape {",
    "  constructor(private side: number) {}",
    "  area(): number { return this.side * this.side; }",
    "}",
    "export const describe = (s: Shape): string => `area ${s.area()}`;",
  ),
  "src/main.ts": lines('import { Square, describe } from "./shapes.js";', "const s = new Square(2);", "console.log(describe(s), s.area());", "unknownThing();"),
  "src/util.js": lines("export function twice(f) { return f() + f(); }", "twice(() => 1);"),
});

/** Each language's case: its fixture, and the ending of its files. */
const LANGUAGE_CASES: { language: string; ending: string; files: (dir: string) => Record<string, string> }[] = [
  { language: "java", ending: ".java", files: JAVA },
  { language: "go", ending: ".go", files: GO },
  { language: "rust", ending: ".rs", files: RUST },
  { language: "c", ending: ".c", files: C },
  { language: "cpp", ending: ".cpp", files: CPP },
  { language: "python", ending: ".py", files: PYTHON },
  { language: "typescript", ending: ".ts", files: TYPESCRIPT },
];

/** Every language's files in one repo, each in a folder of its own, with one compile database for C and C++. */
const MIXED = (dir: string): Record<string, string> => {
  const under = (prefix: string, files: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(files).map(([file, text]) => [`${prefix}${file}`, text]));
  return {
    ...under("java/", JAVA()),
    ...GO(),
    ...under("py/", PYTHON()),
    ...under("web/", TYPESCRIPT()),
    ...C_FILES("native/c/"),
    ...CPP_FILES("native/cpp/"),
    "compile_commands.json": JSON.stringify(
      [
        compileEntry(dir, "native/c/util.c", "cc"),
        compileEntry(dir, "native/c/main.c", "cc"),
        compileEntry(dir, "native/cpp/shapes.cpp", "c++", "-std=c++17"),
        compileEntry(dir, "native/cpp/main.cpp", "c++", "-std=c++17"),
      ],
      null,
      2,
    ),
    "notes.sh": lines("#!/bin/sh", "greet() { echo hi; }", "greet"),
  };
};

describe("a repo per language, its real tool asked", () => {
  for (const { language, ending, files } of LANGUAGE_CASES) {
    test(`${language}: both builds give the same type-based graph and answer`, () => {
      const repo = repoOf(language, files);
      const graphs = newGraphs();
      const stats = expectSameBuild(language, graphs, repo.dir, repo.commit);
      // The case is present: the tool ran and resolved calls, with no fallback for the language.
      expect(stats.strategy).toBe("type-based");
      expect(fallbacks(graphs.native, language)).toEqual([]);
      expect(toolResolved(graphs.native, ending)).toBeGreaterThan(0);
      expect(stats.builtWith).not.toBeNull();
    });
  }
});

/** A stand-in for clangd at `dir/clangd`: it answers as clangd 23.1.0 did, with the document symbols given by file, as c-cpp-tools.test.ts's does. Apple's clangd 17 tags no symbol, so it makes no node of a macro's expansion. */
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

describe("nodes a tool makes", () => {
  test("clangd's functions of a macro's expansion: both add the same nodes, and move the later files' symbols alike", () => {
    const repo = repoOf("macro-made", (dir) => ({
      "src/signal.c": lines('#include "tree.h"', "", "RB_GENERATE_STATIC(uv__signal_tree_s,", "                   uv_signal_s, tree_entry,", "                   uv__signal_compare)", "", "static int ready(void) { return ready(); }"),
      "src/tree.h": "#define RB_GENERATE_STATIC(a, b, c, d)\n",
      "src/z.c": lines("int later(void) { return later(); }"),
      "compile_commands.json": JSON.stringify([compileEntry(dir, "src/signal.c", "cc"), compileEntry(dir, "src/z.c", "cc")]),
    }));
    const span = (start: number, end: number, endChar: number) => ({ start: { line: start, character: 0 }, end: { line: end, character: endChar } });
    const generated = (name: string) => ({ name, kind: 12, range: span(2, 4, 39), selectionRange: span(2, 2, 18), tags: [8, 18, 19] });
    const program = standIn(path.join(scratch, "stand-in"), {
      "src/signal.c": [
        { name: "RB_GENERATE_STATIC", kind: 15, range: span(2, 4, 39), selectionRange: span(2, 2, 18), children: [generated("uv__signal_tree_s_RB_INSERT"), generated("uv__signal_tree_s_RB_REMOVE")] },
        { name: "ready", kind: 12, range: span(6, 6, 42), selectionRange: span(6, 6, 20), tags: [8, 18, 19] },
      ],
    });
    const graphs = newGraphs();
    expectSameBuild("clangd's functions of a macro's expansion", graphs, repo.dir, repo.commit, { places: { searchPath: `${path.dirname(program)}${path.delimiter}${searchPath}`, stateDir } });
    // The case is present: the stand-in was the clangd asked, and its two functions are nodes of signal.c.
    expect(JSON.parse(query<{ built_with: string }>(graphs.native, "SELECT built_with FROM layers")[0]!.built_with).clangd.path).toBe(program);
    const made = query<{ name: string }>(graphs.native, "SELECT name FROM symbols WHERE path = 'src/signal.c' AND name LIKE 'uv__signal_tree_s_RB_%' ORDER BY id");
    expect(made.map((s) => s.name)).toEqual(["uv__signal_tree_s_RB_INSERT", "uv__signal_tree_s_RB_REMOVE"]);
  });
});

describe("a repo mixing languages, then a second commit on it", () => {
  test("the first commit, then a second built over it without force, give the same graphs", () => {
    const repo = repoOf("mixed", MIXED);
    const graphs = newGraphs();
    const first = expectSameBuild("mixed, the first commit", graphs, repo.dir, repo.commit);
    for (const [language, ending] of [
      ["java", ".java"],
      ["go", ".go"],
      ["python", ".py"],
      ["c", ".c"],
      ["cpp", ".cpp"],
      ["typescript", ".ts"],
    ] as const) {
      expect(fallbacks(graphs.native, language)).toEqual([]);
      expect(toolResolved(graphs.native, ending)).toBeGreaterThan(0);
    }
    // bash has no tool: its note is the informational one, in both.
    expect(first.strategyNote).toContain(`bash: no language tool${NAME_BASED_FALLBACK}`);
    // Only bash, which has no tool, fell back, so stats still says type-based.
    expect(statsNative(graphs.native, BASE_LAYER).strategy).toBe("type-based");
    // Python's note names whose copy ran, where, and why it was chosen, once it has run.
    expect(first.strategyNote).toMatch(/python: \S.* (Pyrefly|ty) \S+ at \S+ \(.+\), so type-based resolution/);
    const second = commitFiles(
      repo.dir,
      {
        "geo/geo.go": GO()["geo/geo.go"]!.replace('return "square"', 'return "a square"') + lines("", "func Unused() int {", "\treturn len(NewSquare(1).Name())", "}"),
        "py/main.py": PYTHON()["main.py"]!.replace("unknown_thing()", "describe(Square(3.0))"),
      },
      "second",
    );
    expect(second).not.toBe(repo.commit);
    const again = expectSameBuild("mixed, the second commit", graphs, repo.dir, second, { force: false });
    expect(again.commit).toBe(second);
    expect(query<{ commit_sha: string }>(graphs.native, "SELECT commit_sha FROM layers WHERE layer = ?", BASE_LAYER)[0]!.commit_sha).toBe(second);
    // Built again at the same commit, with the same tools, both keep the layer.
    const kept = expectSameBuild("mixed, the second commit again", graphs, repo.dir, second, { force: false });
    expect(kept.parsed).toBe(0);
  });
});

describe("no tool to ask", () => {
  test("every tool missing: both fall back to name-based resolution with the same notes", () => {
    const repo = repoOf("missing", MIXED);
    const graphs = newGraphs();
    const empty = path.join(scratch, "empty-state");
    const noCargo = path.join(scratch, "no-cargo");
    mkdirSync(empty, { recursive: true });
    mkdirSync(noCargo, { recursive: true });
    const stats = expectSameBuild("every tool missing", graphs, repo.dir, repo.commit, { places: { searchPath: "", stateDir: empty }, env: { CARGO_HOME: noCargo } });
    // The case is present: every language with a tool says its tool cannot run, and no edge is a tool's.
    const actionable = noteParts(graphs.native, "actionable_note");
    for (const language of ["typescript, tsx, javascript", "java", "go", "python", "c, cpp"]) expect(actionable.filter((part) => part.startsWith(`${language}: `) && part.includes(" cannot run (") && part.includes("missing"))).toHaveLength(1);
    expect(query<{ n: number }>(graphs.native, "SELECT count(*) AS n FROM edges WHERE strategy = 'type-based'")[0]!.n).toBe(0);
    // Asked to be type-based, every language fell back: the build answers the strategy asked, and stats says name-based.
    expect(stats.strategy).toBe("type-based");
    expect(statsNative(graphs.native, BASE_LAYER).strategy).toBe("name-based");
    expect(Object.values(JSON.parse(stats.builtWith!) as Record<string, { whose: string }>).every((entry) => entry.whose === "missing")).toBe(true);
  });

  test("tools off by setting: installs off and a setting naming no program give the same layer and notes", () => {
    const repo = repoOf("off", MIXED);
    const graphs = newGraphs();
    const off = path.join(scratch, "off-state");
    mkdirSync(off, { recursive: true });
    const notGo = path.join(scratch, "not-a-go");
    writeFileSync(notGo, "not a program");
    writeFileSync(path.join(off, "tools.json"), JSON.stringify({ install: false, paths: { go: notGo } }));
    const noCargo = path.join(scratch, "no-cargo-off");
    mkdirSync(noCargo, { recursive: true });
    const stats = expectSameBuild("tools off by setting", graphs, repo.dir, repo.commit, { places: { searchPath: "", stateDir: off }, env: { CARGO_HOME: noCargo } });
    // The case is present: Go's setting names a file that is no program, and installs are off for the rest.
    expect(stats.actionableNote).toContain(`go: Go's type checker (go/types) cannot run (the setting names ${notGo} for \`go\`, which is not a program that runs; point \`paths.go\` in ${path.join(off, "tools.json")} at a \`go\` that runs, or remove it)${NAME_BASED_FALLBACK}`);
    expect(stats.actionableNote).toContain("installs are off in");
    expect(query<{ n: number }>(graphs.native, "SELECT count(*) AS n FROM edges WHERE strategy = 'type-based'")[0]!.n).toBe(0);
  });
});

// ---- The benchmark ----

describe("the benchmark's pinned repos, type-based", () => {
  /** What a language's saved answer needs beside the repo; TypeScript's, Java's and Go's were saved with none of the repo's packages. */
  const NEEDS: Partial<Record<string, readonly Need[]>> = { rust: [cratesNeed], c: [compileDatabaseNeed], cpp: [compileDatabaseNeed] };
  // TypeScript, Java, Go, Rust, C and C++: the Rust graph's answer and row counts are the TypeScript one's.
  for (const r of BENCH_REPOS.filter((r) => ["typescript", "java", "go", "rust", "c", "cpp"].includes(r.language))) {
    pinnedTest(`${r.repo} (${r.language}): the Rust graph's answer and row counts are the TypeScript one's`, [{ repo: r.fetched, needs: NEEDS[r.language] }], (folder) => {
      const graphs = newGraphs();
      // An empty module cache, whatever this machine's holds.
      const noModules = path.join(scratch, "no-modules");
      mkdirSync(noModules, { recursive: true });
      expectSameBuild(`${r.repo} (${r.language})`, graphs, folder, r.pinned.commit, { counted: true, env: { GOMODCACHE: noModules } });
      // The TypeScript compiler's process answers for TypeScript and JavaScript alike, so none of the three falls back.
      for (const language of r.language === "typescript" ? ["typescript", "tsx", "javascript"] : [r.language]) expect(fallbacks(graphs.native, language)).toEqual([]);
    }, 3_600_000);
  }

  /** The 11 Python repos with runtime keys, as python-tools.test.ts names them. */
  const pinned = (name: string, url: string, commit: string): PinnedRepo => ({ name, url, commit, env: `CODE_GRAPH_PINNED_${name.toUpperCase()}` });
  const RUNTIME_REPOS: readonly PinnedRepo[] = [
    PINNED_FLASK,
    PINNED_DATASETTE,
    PINNED_REQUESTS,
    PINNED_RICH,
    PINNED_HTTPX,
    pinned("attrs", "https://github.com/python-attrs/attrs.git", "7bfc49e9b22d5ba25b6e429524c3d49fee27cb36"),
    pinned("click", "https://github.com/pallets/click.git", "cf19179e8e2fd54c601378cec9e0d21bb12b6fb1"),
    pinned("marshmallow", "https://github.com/marshmallow-code/marshmallow.git", "a38b7f6842042e65fd1a485ed152ca99f87880c0"),
    pinned("pluggy", "https://github.com/pytest-dev/pluggy.git", "4c7f6365f2dde09c11e72db67d0f615231d64c19"),
    pinned("sanic", "https://github.com/sanic-org/sanic.git", "ef9240ce844472745fa213de216a37e188431fa6"),
    pinned("starlette", "https://github.com/Kludex/starlette.git", "8aa828ceaff764a2e57932fb42fdf105a47c4c83"),
  ];
  const PYTHON_FILES = new Set(["python"]) as Parameters<typeof languageTexts>[2];
  pinnedTest("Python on the Rust graph: pooled runtime recall at least 82.6% and must precision at least 98.0%, with few must edges unjudged", RUNTIME_REPOS.map((repo) => ({ repo, needs: [runtimeKeysNeed(repo)] })), (...folders) => {
    let n = 0;
    let of = 0;
    let right = 0;
    let contradicted = 0;
    let unjudged = 0;
    const report: string[] = [];
    for (const [i, repo] of RUNTIME_REPOS.entries()) {
      const folder = folders[i]!;
      const runtime = readRuntime(repo.name, repo.commit);
      if ("error" in runtime) throw new Error(runtime.error);
      const graphs = newGraphs();
      runBuilds({ repoDir: folder, commit: repo.commit, layer: BASE_LAYER, force: true, strategy: "type-based", places: places(), native: graphs.native, typescriptScript: TYPESCRIPT_SCRIPT });
      // Read-write, as contentsOf opens: the graph is in WAL mode and its build left no -shm file, which a read-only connection cannot create.
      const db = openSqlite(graphs.native, { create: false });
      try {
        const score = scoreRuntime(db, runtime, languageTexts(folder, repo.commit, PYTHON_FILES));
        n += score.recall.n;
        of += score.recall.of;
        right += score.must.asJudged.right;
        // A must edge to a class the runtime cannot name is not judged (python-tools.test.ts).
        const unnamed = score.must.withMay.notJudged.unnamedClass;
        const seen = score.must.asJudged.contradicted - unnamed;
        unjudged += unnamed;
        contradicted += seen;
        report.push(`${repo.name}: recall ${score.recall.n}/${score.recall.of}, must ${score.must.asJudged.right} right ${seen} contradicted ${unnamed} unjudged`);
      } finally {
        db.close();
      }
    }
    const recall = n / of;
    const precision = right / (right + contradicted);
    console.log(`${report.join("\n")}\npooled: recall ${(recall * 100).toFixed(1)}%, must precision ${(precision * 100).toFixed(1)}%, ${unjudged} must edges unjudged`);
    expect(recall).toBeGreaterThanOrEqual(0.826);
    expect(precision).toBeGreaterThanOrEqual(0.98);
    expect(unjudged).toBeLessThanOrEqual(UNJUDGED_CEILING);
  }, 3_600_000);
});
