// TypeScript and JavaScript code that runs a script of the repo in a process of its own, or reads a
// file of the repo as text, links to that file by a `runs` or a `reads_file` edge, on proof alone; the
// tests of what a script loads and calls, the card, impact and the dead-code listing follow the runs
// (CODE_GRAPH.md, "How a name is looked up" and "Answers and the Code page").
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, callPaths, deadCode, impact, lookupSymbol, openGraphDb, scope, testsFor } from "../../src/index.ts";
import { runCli } from "./rust-cli.ts";

setDefaultTimeout(60_000);

const LAYER = "checkout:main";
const lines = (...l: string[]) => [...l, ""].join("\n");
const CHILD = 'import { spawnSync } from "node:child_process";\nimport { join } from "node:path";';

const FILES: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "src/store.ts": lines(
    "export function insertRows() { return clean(); }",
    "export function clean() { return 1; }",
    "export function onlyLoaded() { return 2; }",
    "export function lonely() { return 3; }",
  ),
  // Its top calls main, which calls insertRows; onlyLoaded is imported and called by code nothing calls.
  "scripts/seed.ts": lines(
    'import { insertRows, onlyLoaded } from "../src/store.ts";',
    "function main() { insertRows(); }",
    "export function spare() { return onlyLoaded(); }",
    "main();",
  ),
  "src/worker.ts": lines('import { resize } from "./image.ts";', "resize();"),
  "src/image.ts": lines("export function resize() { return 1; }"),
  "src/pool.ts": lines("export function startPool() { return new Worker(new URL('./worker.ts', import.meta.url)); }"),
  "src/page.ts": lines("export function render() { return 1; }", "render();"),
  "src/schema.sql": "CREATE TABLE orders (id INTEGER);\n",
  "src/style.css": "a { color: red; }\n",
  "src/notes.md": "# Notes\n",
  "config/app.json": '{ "port": 1 }\n',
  "tests/seed.test.ts": lines(CHILD, 'spawnSync("bun", [join(import.meta.dir, "../scripts/seed.ts"), "--dry"]);'),
  "tests/pool.test.ts": lines('import { startPool } from "../src/pool.ts";', "startPool();"),
  "tests/page.test.ts": lines(
    'import { readFileSync } from "node:fs";',
    'export function pageText() { return readFileSync(new URL("../src/page.ts", import.meta.url), "utf8"); }',
    'Bun.file(import.meta.dir + "/../src/schema.sql");',
    'Bun.file(import.meta.dir + "/../src/style.css");',
    'Bun.file(import.meta.dir + "/../src/notes.md");',
  ),
  // A script that is itself test code, run by a test, which another test runs.
  "tests/fixtures/check.ts": lines('import { clean } from "../../src/store.ts";', "clean();"),
  "tests/check.test.ts": lines(CHILD, 'spawnSync("bun", [join(import.meta.dir, "fixtures/check.ts")]);'),
  "tests/all.test.ts": lines(CHILD, 'spawnSync("bun", ["test", join(import.meta.dir, "check.test.ts")]);'),
  // Each names no file it runs or reads on proof.
  "tests/none/shell.test.ts": lines('import { execSync } from "node:child_process";', "execSync(`bun ${import.meta.dir}/../../scripts/seed.ts`);"),
  "tests/none/own.test.ts": lines('import { join } from "node:path";', "const spawnSync = (...a: unknown[]) => a;", 'spawnSync("bun", [join(import.meta.dir, "../../scripts/seed.ts")]);'),
  "tests/none/unknown.test.ts": lines(CHILD, 'export const run = (p: string) => spawnSync("bun", [p, join(import.meta.dir, p)]);'),
  "tests/none/outside.test.ts": lines(CHILD, 'spawnSync("bun", [join(import.meta.dir, "../../../scripts/seed.ts"), "/bin/ls", "scripts/seed.ts"]);'),
  "tests/none/ending.test.ts": lines(CHILD, 'spawnSync("bun", [join(import.meta.dir, "../../scripts/seed"), join(import.meta.dir, "../../scripts/seed.js")]);'),
  "tests/none/data.test.ts": lines(CHILD, 'spawnSync("serve", ["--config", join(import.meta.dir, "../../config/app.json")]);'),
  "tests/none/itself.test.ts": lines(CHILD, 'spawnSync("bun", [join(import.meta.dir, "itself.test.ts")]);'),
};

let repo: string;
let db: Database;

beforeAll(async () => {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-run-scripts-")));
  git(repo, "init", "-q", "-b", "main");
  const sha = commitFiles(repo, FILES);
  db = openGraphDb(repo, null);
  await buildLayer(db, repo, sha, LAYER, { force: true, strategy: "name-based" });
});

afterAll(() => {
  db?.close();
  if (repo !== undefined) rmSync(repo, { recursive: true, force: true });
});

const testsOf = (name: string) => testsFor(db, LAYER, [name]).tests;
const cardOf = (name: string) => lookupSymbol(db, LAYER, name).cards[0]!;
const impactOf = (name: string) => {
  const answer = impact(db, LAYER, name);
  if (answer.symbol === null) throw new Error(`no symbol ${name}`);
  return answer;
};

describe("the edges", () => {
  test("are those of the files each call proves, from the function that holds the call, and no others", () => {
    const rows = db
      .query(
        `SELECT s.qualified_name || ' ' || e.kind || ' ' || d.path AS edge FROM edges e
         JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
         WHERE e.layer = ? AND e.kind IN ('runs', 'reads_file') ORDER BY edge`,
      )
      .all(LAYER) as { edge: string | null }[];
    expect(rows.map((r) => r.edge)).toEqual([
      "pageText reads_file src/page.ts",
      "startPool runs src/worker.ts",
      "tests/all.test.ts runs tests/check.test.ts",
      "tests/check.test.ts runs tests/fixtures/check.ts",
      "tests/page.test.ts reads_file src/schema.sql",
      "tests/page.test.ts reads_file src/style.css",
      "tests/seed.test.ts runs scripts/seed.ts",
    ]);
  });
});

describe("a test that runs a script", () => {
  const SEED = { test: "tests/seed.test.ts", through: "tests/seed.test.ts runs scripts/seed.ts" };

  test("covers the script, what it calls and what it only imports, one step past the script", () => {
    expect(testsOf("scripts/seed.ts")).toMatchObject([{ ...SEED, depth: 1 }]);
    expect(testsOf("insertRows")).toMatchObject([{ ...SEED, depth: 2, reaches: { path: "scripts/seed.ts" } }]);
    expect(testsOf("onlyLoaded")).toMatchObject([{ ...SEED, depth: 2 }]);
    expect(testsOf("lonely")).toEqual([]);
    expect(testsOf("spare")).toEqual([]);
  });

  test("is reached through production code that runs a script", () => {
    expect(testsOf("resize")).toMatchObject([{ test: "tests/pool.test.ts", depth: 3, through: "startPool runs src/worker.ts" }]);
  });

  test("is listed beside a script that is test code, and so is what runs that test", () => {
    expect(testsOf("clean").map((t) => [t.test, t.depth, t.through])).toEqual([
      ["tests/fixtures/check.ts", 1, undefined],
      ["tests/check.test.ts", 2, "tests/check.test.ts runs tests/fixtures/check.ts"],
      ["tests/all.test.ts", 3, "tests/all.test.ts runs tests/check.test.ts"],
      ["tests/seed.test.ts", 3, SEED.through],
    ]);
  });
});

test("a test that reads a file as text covers the file and no symbol in it", () => {
  const through = "pageText reads src/page.ts as text";
  expect(testsOf("src/page.ts")).toMatchObject([{ test: "tests/page.test.ts", depth: 1, through }]);
  expect(cardOf("src/page.ts").testsThrough).toEqual([{ test: "tests/page.test.ts", through }]);
  expect(testsOf("render")).toEqual([]);
  expect(testsOf("src/schema.sql").map((t) => t.test)).toEqual(["tests/page.test.ts"]);
});

test("the card, a scope and tests-for agree on the tests of each symbol", () => {
  const names = ["insertRows", "clean", "onlyLoaded", "lonely", "resize", "startPool", "render", "main", "src/page.ts", "src/store.ts", "scripts/seed.ts", "src/worker.ts", "src/schema.sql", "tests/check.test.ts"];
  for (const name of names) {
    const tests = testsOf(name).map((t) => t.test);
    expect({ name, tests: cardOf(name).tests }).toEqual({ name, tests });
    const scoped = scope(db, LAYER, { objective: "", anchors: [name] }).tests.filter((f) => f.via.some((v) => v.startsWith("test:")));
    expect({ name, tests: scoped.map((f) => f.path).sort() }).toEqual({ name, tests: tests.filter((t) => t !== name).sort() });
  }
});

test("impact and the card say which caller runs a script, and path never goes through one", () => {
  expect(impactOf("resize").callers.map((c) => [c.qualifiedName, c.depth, c.through])).toEqual([
    ["src/worker.ts", 1, undefined],
    ["startPool", 2, "startPool runs src/worker.ts"],
  ]);
  expect(cardOf("src/worker.ts").callers).toMatchObject([{ qualifiedName: "startPool", through: "startPool runs src/worker.ts" }]);
  expect(cardOf("startPool").callees.filter((c) => c.edge === "runs")).toMatchObject([{ name: "worker.ts", target: { path: "src/worker.ts" } }]);
  expect(callPaths(db, LAYER, "startPool", "resize")).toMatchObject({ paths: [] });
  const none = impact(db, LAYER, "resize", { maxDepth: 1 });
  expect(none).toMatchObject({ total: 1, tests: [] });
});

test("what a run script's top calls is not dead code, and what nothing calls still is", () => {
  const rows = deadCode(db, LAYER, { limit: 200 }).rows.map((r) => [r.qualifiedName, r.category]);
  expect(rows).toEqual(expect.arrayContaining([["spare", "unused"], ["lonely", "unused"]]));
  for (const used of ["insertRows", "onlyLoaded", "resize", "main"]) expect(rows.map(([name]) => name)).not.toContain(used);
});

test("the text output says a run and a read, never a call", async () => {
  const print = async (...args: string[]) => {
    const out: string[] = [];
    expect(await runCli(args, { out: (t) => out.push(t), err: () => {}, cwd: repo })).toBe(0);
    return out.join("\n");
  };
  expect(await print("tests-for", "insertRows")).toContain("tests/seed.test.ts  depth 2, reaches scripts/seed.ts  scripts/seed.ts  (tests/seed.test.ts runs scripts/seed.ts), for insertRows");
  expect(await print("impact", "resize")).toContain("startPool  src/pool.ts:1  runs src/worker.ts");
  expect(await print("symbol", "resize")).toContain("    tests/pool.test.ts  (startPool runs src/worker.ts)");
  expect(await print("symbol", "startPool")).toContain("worker.ts  src/worker.ts  at 1  (runs it)");
});

describe("a card with no test", () => {
  let other: string;
  let graph: Database;

  beforeAll(async () => {
    other = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-card-not-followed-")));
    git(other, "init", "-q", "-b", "main");
    const sha = commitFiles(other, {
      ".gitignore": RECORD_IGNORE,
      "src/a.ts": "export function lonely() { return 1; }\nexport function covered() { return 2; }\n",
      "tests/a.test.ts": 'import { covered } from "../src/a.ts";\ncovered();\nawait import(process.argv[2]!);\n',
    });
    graph = openGraphDb(other, null);
    await buildLayer(graph, other, sha, LAYER, { force: true, strategy: "name-based" });
  });

  afterAll(() => {
    graph?.close();
    if (other !== undefined) rmSync(other, { recursive: true, force: true });
  });

  test("names the test files whose load could not be followed, as tests-for does", async () => {
    const card = lookupSymbol(graph, LAYER, "lonely").cards[0]!;
    expect(card.tests).toEqual([]);
    expect(card.notFollowed).toEqual({ files: [{ path: "tests/a.test.ts", line: 3 }], more: 0 });
    expect(card.notFollowed).toEqual(testsFor(graph, LAYER, ["lonely"]).notFollowed!);
    expect(lookupSymbol(graph, LAYER, "covered").cards[0]).not.toHaveProperty("notFollowed");
    const out: string[] = [];
    expect(await runCli(["symbol", "lonely"], { out: (t) => out.push(t), err: () => {}, cwd: other })).toBe(0);
    expect(out.join("\n")).toContain("so they may test it:\n    tests/a.test.ts:3");
  });
});

describe("a process whose arguments a constant array holds", () => {
  const PLACE = 'const SCRIPT = join(import.meta.dir, "../scripts/draw.ts");';
  const started = (...l: string[]) => lines(CHILD, PLACE, ...l);
  const PROVEN: Record<string, string> = {
    "spread.test.ts": started('const args = [SCRIPT, "--dry"];', 'Bun.spawn(["bun", ...args], { stdout: "pipe" });'),
    "whole.test.ts": started("const args = [SCRIPT] as const;", 'spawnSync("node", args, { stdio: "pipe" });'),
    "command.test.ts": started('const cmd = ["bun", SCRIPT];', "Bun.spawnSync({ cmd });"),
    "nested.test.ts": started("const last = [SCRIPT];", 'const args = ["--smol", ...last];', "function draw() {", '  return spawnSync("bun", [...["run"], ...args]);', "}", "draw();"),
    // What stands beside the script may be unknown.
    "unread.test.ts": started("const args = [SCRIPT, JSON.stringify({}), String(process.pid)];", 'spawnSync("bun", [...args, ...process.argv]);'),
    // The array is read, and another of its name is written to.
    "read.test.ts": started(
      'const args = [SCRIPT, "a"];',
      'console.log(args.join(" "), args.length, args[1], [...args]);',
      "for (const a of args) console.log(a);",
      "export const other = (args: string[]) => args.push(SCRIPT);",
      'spawnSync("bun", args);',
    ),
  };
  const UNPROVEN: Record<string, string> = {
    "push.test.ts": started("const args = [SCRIPT];", 'args.push("--dry");', 'spawnSync("bun", args);'),
    "index.test.ts": started("const args = [SCRIPT];", 'args[0] = "other.ts";', 'spawnSync("bun", [...args]);'),
    "length.test.ts": started("const args = [SCRIPT];", "args.length = 0;", 'spawnSync("bun", [...args]);'),
    "key.test.ts": started("const args = [SCRIPT];", 'args["pop"]();', 'spawnSync("bun", args);'),
    "handed.test.ts": started('import { change } from "./change.ts";', "const args = [SCRIPT];", "change(args);", 'spawnSync("bun", args);'),
    "alias.test.ts": started("const args = [SCRIPT];", "const same = args;", "same.pop();", 'spawnSync("bun", args);'),
    "exported.test.ts": started("export const args = [SCRIPT];", 'spawnSync("bun", args);'),
    "let.test.ts": started("let args = [SCRIPT];", "args = [];", 'spawnSync("bun", args);'),
    "inner.test.ts": started("const last = [SCRIPT];", "last.pop();", "const args = [...last];", 'spawnSync("bun", args);'),
    "parameter.test.ts": started('export const run = (args: string[]) => spawnSync("bun", args);'),
    "cycle.test.ts": started('const a = ["x", ...b];', "const b = [...a, ...a];", 'spawnSync("bun", a);'),
  };
  // No list, or one that is known and names no script.
  const SETTLED: Record<string, string> = {
    "options.test.ts": started('const options = { cwd: "/" };', 'spawnSync("ls", { cwd: "/" });', 'spawnSync("ls", options);', 'spawnSync("ls");'),
    "words.test.ts": started('const args = ["status", String(process.pid)];', 'spawnSync("git", args);'),
  };
  const inTests = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([name, text]) => [`tests/${name}`, text]));
  const paths = (files: Record<string, string>) => Object.keys(inTests(files)).sort();
  let other: string;
  let graph: Database;

  beforeAll(async () => {
    other = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-run-arrays-")));
    git(other, "init", "-q", "-b", "main");
    const sha = commitFiles(other, {
      ".gitignore": RECORD_IGNORE,
      "src/page.ts": lines("export function drawn() { return 1; }", "export function lonely() { return 2; }"),
      "scripts/draw.ts": lines('import { drawn } from "../src/page.ts";', "drawn();"),
      ...inTests({ ...PROVEN, ...UNPROVEN, ...SETTLED }),
    });
    graph = openGraphDb(other, null);
    await buildLayer(graph, other, sha, LAYER, { force: true, strategy: "name-based" });
  });

  afterAll(() => {
    graph?.close();
    if (other !== undefined) rmSync(other, { recursive: true, force: true });
  });

  test("runs the script when the array stays as it is written, spread, whole or nested", () => {
    expect(testsFor(graph, LAYER, ["drawn"]).tests.map((t) => t.test).sort()).toEqual(paths(PROVEN));
    const spread = testsFor(graph, LAYER, ["scripts/draw.ts"]).tests.find((t) => t.test === "tests/spread.test.ts");
    expect(spread).toMatchObject({ depth: 1, through: "tests/spread.test.ts runs scripts/draw.ts" });
    // The run is told at the call, not where the array is written.
    const run = lookupSymbol(graph, LAYER, "tests/spread.test.ts").cards[0]!.callees.find((c) => c.edge === "runs");
    expect(run).toMatchObject({ lines: [5], target: { path: "scripts/draw.ts" } });
  });

  test("names the test as one not followed when the array's content is not proven", async () => {
    const { tests, notFollowed } = testsFor(graph, LAYER, ["lonely"]);
    expect(tests).toEqual([]);
    expect(notFollowed!.files.map((f) => f.path)).toEqual(paths(UNPROVEN));
    expect(notFollowed!.files.find((f) => f.path === "tests/push.test.ts")).toEqual({ path: "tests/push.test.ts", line: 6 });
    const out: string[] = [];
    expect(await runCli(["tests-for", "lonely"], { out: (t) => out.push(t), err: () => {}, cwd: other })).toBe(0);
    expect(out.join("\n")).toContain("load a module or start a process by a path the graph could not follow");
  });

  test("counts no such process as an unresolved reference or a call of the array's name", () => {
    expect(lookupSymbol(graph, LAYER, "args")).not.toHaveProperty("callsTo");
  });
});
