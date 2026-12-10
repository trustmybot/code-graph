// Where a lambda or a nested def written as a value is evaluated, for the may edge candidate it gives
// (CODE_GRAPH.md, "Edges on proof"). Python evaluates a def's decorators, parameter defaults and
// annotations, and a class's decorators and base list, in the scope around the def or class, not in
// its body (The Python Language Reference, "Function definitions" and "Class definitions"). So a
// lambda written there gives the named symbol around that def or class, and nothing at a module's
// top. The call written in the decorator keeps the owner it has. Each call is found by the comment on
// its line.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(30_000);

// Type-based resolution loads pyright from code-graph's tools folder; the setup installs code-graph's pinned copy there.
beforeAll(installPinnedTools);

let project: string;
let bin: string;
let gitOnly: string;

const lines = (...l: string[]) => `${l.join("\n")}\n`;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-value-scope-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-value-scope-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-value-scope-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  // A stand-in Python on the PATH that names no package folder: type-based resolution runs with no packages.
  const python = path.join(bin, "python3");
  writeFileSync(python, `#!/bin/sh\necho '${JSON.stringify({ path: [], prefix: "/fake/prefix" })}'\n`);
  chmodSync(python, 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${gitOnly}`);
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  restoreEnv();
  rmSync(project, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
  rmSync(gitOnly, { recursive: true, force: true });
});

/** Functions that call what they are given, each passed a lambda or a nested def from one place only. */
const TAKERS = lines(
  "def at_top(factory):",
  "    factory()  # site:at_top",
  "    return lambda f: f",
  "",
  "",
  "def on_method(factory):",
  "    factory()  # site:on_method",
  "    return lambda f: f",
  "",
  "",
  "def on_nested(factory):",
  "    factory()  # site:on_nested",
  "    return lambda f: f",
  "",
  "",
  "def nested_name(factory):",
  "    factory()  # site:nested_name",
  "    return lambda f: f",
  "",
  "",
  "def on_class(factory):",
  "    factory()  # site:on_class",
  "    return lambda c: c",
  "",
  "",
  "def base_of(factory):",
  "    factory()  # site:base_of",
  "    return object",
  "",
  "",
  "def annotated(factory):",
  "    factory()  # site:annotated",
  "    return int",
  "",
  "",
  "def in_body(factory):",
  "    factory()  # site:in_body",
);

/** Lambdas and a nested def written in decorators, defaults, annotations and base lists, and one in a body. */
const USES = lines(
  "from takers import at_top, on_method, on_nested, nested_name, on_class, base_of, annotated, in_body",
  "",
  "",
  "@at_top(lambda: 1)  # site:decorator_call",
  "def first():",
  "    pass",
  "",
  "",
  "class K:",
  "    @on_method(lambda: 2)",
  "    def method(self):",
  "        pass",
  "",
  "",
  "def outer():",
  "    @on_nested(lambda: 3)",
  "    def inner():",
  "        pass",
  "    return inner",
  "",
  "",
  "def outer_name():",
  "    def helper():",
  "        return 4",
  "",
  "    @nested_name(helper)",
  "    def inner():",
  "        pass",
  "    return inner",
  "",
  "",
  "def defaulted(cb=lambda: 5):",
  "    return cb()  # site:defaulted",
  "",
  "",
  "def outer_default():",
  "    def inner(cb=lambda: 6):",
  "        return cb()  # site:inner_default",
  "    return inner",
  "",
  "",
  "def with_annotation(x: annotated(lambda: 7)):",
  "    return x",
  "",
  "",
  "@on_class(lambda: 8)",
  "class Decorated:",
  "    pass",
  "",
  "",
  "class Based(base_of(lambda: 9)):",
  "    pass",
  "",
  "",
  "def body():",
  "    in_body(lambda: 10)",
);

/** A pytest.mark.parametrize mark whose value is a lambda, written over a test at a module's top and over a test method. */
const PARAMETRIZED = lines(
  "import pytest",
  "",
  "",
  '@pytest.mark.parametrize("fn", [lambda: 1])',
  "def test_top(fn):",
  "    fn()  # site:parametrize_top",
  "",
  "",
  "class TestMethods:",
  '    @pytest.mark.parametrize("fn", [lambda: 2])',
  "    def test_method(self, fn):",
  "        fn()  # site:parametrize_method",
);

const FILES: Record<string, string> = { "takers.py": TAKERS, "uses.py": USES, "test_marked.py": PARAMETRIZED };

/** The line of the call a marker comment is on. */
function siteLine(text: string, marker: string): number {
  const at = text.split("\n").findIndex((l) => l.endsWith(`# site:${marker}`));
  if (at === -1) throw new Error(`no line marked # site:${marker}`);
  return at + 1;
}

type MayRow = { path: string; line: number; dst: string; candidates: number; rule: string };

async function typeBased(files: Record<string, string>) {
  write({ ".gitignore": ".code-graph/\n", ...files });
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const sha = git(project, "rev-parse", "HEAD");
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  const rows = db
    .query(
      `SELECT s.path, m.line, d.qualified_name AS dst, m.candidates, m.rule
       FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id
       WHERE m.layer = 'b' ORDER BY s.path, m.line, d.qualified_name`,
    )
    .all() as MayRow[];
  return { db, rows };
}

function write(files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
}

/** One rule's may edges of the call a marker names, as `target (candidates)`. */
function at(rows: MayRow[], file: string, marker: string, rule = "parameter"): string[] {
  const line = siteLine(FILES[file]!, marker);
  return rows.filter((r) => r.path === file && r.line === line && r.rule === rule).map((r) => `${r.dst} (${r.candidates})`);
}

/** The symbols that own the calls written on a marker's line, and what each call goes to. */
function ownersAt(db: Database, file: string, marker: string): string[] {
  const rows = db
    .query(
      `SELECT s.qualified_name AS src, d.qualified_name AS dst FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' AND s.path = ? AND e.line = ? AND e.call_state IS NOT NULL ORDER BY src, dst`,
    )
    .all(file, siteLine(FILES[file]!, marker)) as { src: string; dst: string | null }[];
  return rows.map((r) => `${r.src} -> ${r.dst ?? "?"}`);
}

describe("a lambda or nested def written as a value is the named symbol of the scope it is evaluated in, Python, type-based resolution", () => {
  test("a lambda in a def's decorator gives the named symbol around the def: nothing at a module's top or in a class body there, the outer function for a def nested in one", async () => {
    const { db, rows } = await typeBased(FILES);
    expect(at(rows, "takers.py", "at_top")).toEqual([]);
    // What a lambda written in K's body gives: nothing, as K is at the module's top.
    expect(at(rows, "takers.py", "on_method")).toEqual([]);
    expect(at(rows, "takers.py", "on_nested")).toEqual(["outer (1)"]);
    // A def nested in a function, passed by its name in a decorator there, still gives that function.
    expect(at(rows, "takers.py", "nested_name")).toEqual(["outer_name (1)"]);
    db.close();
  });

  test("a lambda as a parameter default or in an annotation gives the named symbol around the def: nothing at a module's top, the outer function for a def nested in one", async () => {
    const { db, rows } = await typeBased(FILES);
    expect(at(rows, "uses.py", "defaulted")).toEqual([]);
    expect(at(rows, "uses.py", "inner_default")).toEqual(["outer_default (1)"]);
    expect(at(rows, "takers.py", "annotated")).toEqual([]);
    db.close();
  });

  test("a lambda in a class's decorator or base list at a module's top gives nothing; one in a def's body still gives that def", async () => {
    const { db, rows } = await typeBased(FILES);
    expect(at(rows, "takers.py", "on_class")).toEqual([]);
    expect(at(rows, "takers.py", "base_of")).toEqual([]);
    expect(at(rows, "takers.py", "in_body")).toEqual(["body (1)"]);
    db.close();
  });

  test("a parametrize value that is a lambda gives the named symbol around the test: nothing for a test at a module's top or a test method of a class there", async () => {
    const { db, rows } = await typeBased(FILES);
    expect(at(rows, "test_marked.py", "parametrize_top", "parametrize")).toEqual([]);
    expect(at(rows, "test_marked.py", "parametrize_method", "parametrize")).toEqual([]);
    db.close();
  });

  test("the call written in a decorator keeps the symbol that owns it", async () => {
    const { db } = await typeBased(FILES);
    expect(ownersAt(db, "uses.py", "decorator_call")).toEqual(["uses.py -> at_top"]);
    db.close();
  });
});
