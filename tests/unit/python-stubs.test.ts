// Python stub files (`.pyi`, PEP 484 / PEP 561) in type-based resolution (CODE_GRAPH.md, "Name-based and
// type-based resolution"): a stub has no node; a declaration pyright finds in a stub resolves to its
// source when the repo or its environment has one, pyright's own "go to definition" rule, and stays
// unresolved when there is none. The fixtures are small programs of their own; each expectation is
// read off the rule, not off the graph's output.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, EXTRACTOR_VERSION } from "../../src/build.ts";
import { GRAPH_SCHEMA_VERSION, openGraphDb } from "../../src/database/db.ts";
import { lookupSymbol } from "../../src/lookups.ts";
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

function write(files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
}

/** Commits the files, and writes the untracked ones (a virtual environment) beside them. */
function commit(files: Record<string, string>, untracked: Record<string, string> = {}): string {
  write({ ".gitignore": ".code-graph/\n.venv/\n", ...files });
  write(untracked);
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  return git(project, "rev-parse", "HEAD");
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-stubs-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-stubs-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-stubs-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  // A stand-in Python on the PATH that names no package folder: type-based resolution runs with no packages but the repo's own environment.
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

type CallRow = { src: string; dst_name: string; dst: string | null; call_state: string; strategy: string };

function calls(db: Database): CallRow[] {
  return db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, d.path || ':' || d.qualified_name AS dst, e.call_state, e.strategy
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' AND e.call_state IS NOT NULL ORDER BY s.path, e.line, e.dst_name`,
    )
    .all() as CallRow[];
}

function call(rows: CallRow[], src: string, name: string): CallRow {
  const found = rows.filter((r) => r.src === src && r.dst_name === name);
  if (found.length !== 1) throw new Error(`${found.length} calls of ${name} in ${src}: ${JSON.stringify(rows.filter((r) => r.src === src))}`);
  return found[0]!;
}

/** Every may edge of the layer, as `caller -> path:target (candidates)`. */
function mayEdges(db: Database): string[] {
  return (
    db
      .query(
        `SELECT s.path || ':' || s.qualified_name AS src, d.path || ':' || d.qualified_name AS dst, m.candidates
         FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id WHERE m.layer = 'b' ORDER BY src, dst`,
      )
      .all() as { src: string; dst: string; candidates: number }[]
  ).map((r) => `${r.src} -> ${r.dst} (${r.candidates})`);
}

/** The paths of every node of the layer. */
function nodePaths(db: Database): string[] {
  return (db.query("SELECT DISTINCT path FROM symbols WHERE layer = 'b' ORDER BY path").all() as { path: string }[]).map((r) => r.path);
}

async function typeBased(files: Record<string, string>, untracked: Record<string, string> = {}) {
  const sha = commit(files, untracked);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  return { db, rows: calls(db) };
}

/** A virtual environment at `dir` that installs one package, as a tool that makes one leaves it. */
function environment(dir: string, pkg: Record<string, string>): Record<string, string> {
  const files: Record<string, string> = { [`${dir}/pyvenv.cfg`]: "home = /usr/bin\ninclude-system-site-packages = false\nversion = 3.12.0\n" };
  for (const [file, text] of Object.entries(pkg)) files[`${dir}/lib/python3.12/site-packages/${file}`] = text;
  return files;
}

describe("a class declared in a stub beside its source, for override may edges", () => {
  test("a base class with .py + .pyi gets a may edge from a call on a value typed as the base to a subclass's override in another file", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/base.py": lines("class Base:", "    def m(self):", "        return 0"),
      "pkg/base.pyi": lines("class Base:", "    def m(self) -> int: ..."),
      "app/__init__.py": "",
      "app/sub.py": lines("from pkg.base import Base", "", "", "class Sub(Base):", "    def m(self):", "        return 1"),
      "app/use.py": lines("from pkg.base import Base", "", "", "def call(b: Base):", "    return b.m()"),
    });
    // The must edge lands on the source's method, never on the stub.
    expect(call(rows, "app/use.py:call", "m")).toMatchObject({ dst: "pkg/base.py:Base.m", call_state: "resolved", strategy: "type-based" });
    expect(mayEdges(db)).toEqual(["app/use.py:call -> app/sub.py:Sub.m (1)"]);
    const card = lookupSymbol(db, "b", "Sub.m", "app/sub.py").cards[0]!;
    expect(card.mayCallers.map((r) => `${r.path}:${r.qualifiedName} ${r.label}`)).toEqual(["app/use.py:call may, 1 of 1"]);
    db.close();
  });

  test("a receiver typed as a middle class whose declaration is in a stub gets no may edge to a sibling class's override", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/shapes.py": lines(
        "class Base:",
        "    def m(self):",
        "        return 0",
        "",
        "",
        "class Mid(Base):",
        "    pass",
        "",
        "",
        "class Leaf(Mid):",
        "    def m(self):",
        "        return 1",
        "",
        "",
        "class Other(Base):",
        "    def m(self):",
        "        return 2",
      ),
      "pkg/shapes.pyi": lines(
        "class Base:",
        "    def m(self) -> int: ...",
        "",
        "class Mid(Base): ...",
        "",
        "class Leaf(Mid):",
        "    def m(self) -> int: ...",
        "",
        "class Other(Base):",
        "    def m(self) -> int: ...",
      ),
      "app/__init__.py": "",
      "app/use.py": lines("from pkg.shapes import Mid", "", "", "def call(x: Mid):", "    return x.m()"),
    });
    expect(call(rows, "app/use.py:call", "m")).toMatchObject({ dst: "pkg/shapes.py:Base.m", call_state: "resolved" });
    // Only overrides strictly below Mid: Leaf, not its sibling Other.
    expect(mayEdges(db)).toEqual(["app/use.py:call -> pkg/shapes.py:Leaf.m (1)"]);
    db.close();
  });
});

describe("a stub folder for code outside the repo", () => {
  test("a call into a package that has a stub folder in the repo and is installed in the repo's environment is external", async () => {
    const { db, rows } = await typeBased(
      {
        "typings/pkg/__init__.pyi": lines("def blot(n: int) -> int: ..."),
        "app/__init__.py": "",
        "app/main.py": lines("from pkg import blot", "", "", "def draw():", "    return blot(1)"),
      },
      environment(".venv", { "pkg/__init__.py": lines("def blot(n):", "    return n") }),
    );
    expect(call(rows, "app/main.py:draw", "blot")).toMatchObject({ dst: null, call_state: "external", strategy: "type-based" });
    db.close();
  });
});

describe("what a stub does not change", () => {
  test("a call into a stub with no source anywhere stays unresolved", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/native.pyi": lines("def fast(n: int) -> int: ...", "", "class Engine:", "    def run(self) -> None: ..."),
      "app/__init__.py": "",
      "app/main.py": lines("from pkg.native import Engine, fast", "", "", "def go():", "    fast(1)", "    return Engine().run()"),
    });
    for (const name of ["fast", "Engine", "run"]) expect(call(rows, "app/main.py:go", name)).toMatchObject({ dst: null, call_state: "unresolved", strategy: "type-based" });
    expect(mayEdges(db)).toEqual([]);
    db.close();
  });

  test("a must edge to a function with .py + .pyi lands on the .py node, and no .pyi file gets a node", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/mod.py": lines("def f():", "    return 0", "", "", "class C:", "    def m(self):", "        return 1"),
      "pkg/mod.pyi": lines("def f() -> int: ...", "", "class C:", "    def m(self) -> int: ..."),
      "pkg/native.pyi": lines("def fast() -> int: ..."),
      "typings/ext/__init__.pyi": lines("def blot() -> int: ..."),
      "app/__init__.py": "",
      "app/use.py": lines("from pkg.mod import C, f", "", "", "def run():", "    f()", "    return C().m()"),
    });
    expect(call(rows, "app/use.py:run", "f")).toMatchObject({ dst: "pkg/mod.py:f", call_state: "resolved" });
    expect(call(rows, "app/use.py:run", "C")).toMatchObject({ dst: "pkg/mod.py:C", call_state: "resolved" });
    expect(call(rows, "app/use.py:run", "m")).toMatchObject({ dst: "pkg/mod.py:C.m", call_state: "resolved" });
    expect(nodePaths(db).filter((p) => p.endsWith(".pyi"))).toEqual([]);
    db.close();
  });
});

describe("versions", () => {
  test("the extractor version and the graph schema version are at least those this change set", () => {
    expect(EXTRACTOR_VERSION).toBeGreaterThanOrEqual(106);
    expect(GRAPH_SCHEMA_VERSION).toBeGreaterThanOrEqual(20);
  });
});
