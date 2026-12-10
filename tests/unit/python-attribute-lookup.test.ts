// A Python call of an attribute, `recv.attr(...)`, in type-based resolution (CODE_GRAPH.md, "A called
// value resolves by its type"; README.md of the Python module, "a call of an attribute whose answer is
// one def"): Python's attribute lookup walks the receiver's class's method resolution order and stops
// at the first class that binds `attr`. When pyright's definition names a def `A.attr` but a class
// before `A` in that order binds `attr` another way, the def is not what runs: the call is answered
// from that class's bindings by the called-value rule, else left unresolved. The fixtures are small
// programs of their own; each expectation is read off the rule, not off the graph's output.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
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

function commit(files: Record<string, string>): string {
  for (const [file, text] of Object.entries({ ".gitignore": ".code-graph/\n", ...files })) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  return git(project, "rev-parse", "HEAD");
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-lookup-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-lookup-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-lookup-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  // A stand-in Python on the PATH that names no package folder: the standard library's stubs are all pyright reads outside the repo.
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

type CallRow = { src: string; dst_name: string; dst: string | null; call_state: string | null; strategy: string };

/** Every row of every call, the further target rows with no state included. */
function rowsOf(db: Database): CallRow[] {
  return db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, d.path || ':' || d.qualified_name AS dst, e.call_state, e.strategy
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' AND e.kind = 'calls' ORDER BY s.path, e.line, e.dst_name`,
    )
    .all() as CallRow[];
}

/** The rows of the calls of `name` written in `src`: the call's own row first, then any further target rows. */
function callRows(rows: CallRow[], src: string, name: string): CallRow[] {
  const found = rows.filter((r) => r.src === src && r.dst_name === name);
  if (found.filter((r) => r.call_state !== null).length !== 1) throw new Error(`no single call of ${name} in ${src}: ${JSON.stringify(rows.filter((r) => r.src === src || r.dst_name === name))}`);
  return found;
}

/** The call's own row. */
const call = (rows: CallRow[], src: string, name: string): CallRow => callRows(rows, src, name).find((r) => r.call_state !== null)!;
/** Every target the call reaches, its own row's and its further rows'. */
const targets = (rows: CallRow[], src: string, name: string): (string | null)[] => callRows(rows, src, name).map((r) => r.dst);

async function typeBased(files: Record<string, string>) {
  const sha = commit(files);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  return { db, rows: rowsOf(db) };
}

const resolvedTo = (dst: string) => ({ dst, call_state: "resolved", strategy: "type-based" });
const unresolved = { dst: null, call_state: "unresolved", strategy: "type-based" };

/** A decorator factory written as a library would write it: it returns its nested def, typed by `functools.wraps` as the function it wraps. */
const LAZY = ["import functools", "", "", "def lazy(func):", "    @functools.wraps(func)", "    def decorator(self, *args, **kwargs):", "        return func(self, *args, **kwargs)", "", "    return decorator", ""];
const BASE = ["class Base:", "    def route(self, uri):", "        return uri", ""];

describe("a nearer class binds the name another way than the def pyright names", () => {
  test("a class attribute bound to a decorator's call reaches the decorator, not the base method, while a receiver of the base class keeps the base method", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/m.py": lines(
        ...LAZY,
        "",
        ...BASE,
        "",
        "class Group(Base):",
        "    route = lazy(Base.route)",
        "",
        "",
        "def use(g: Group):",
        '    return g.route("/x")',
        "",
        "",
        "def plain(b: Base):",
        '    return b.route("/x")',
      ),
    });
    expect(call(rows, "pkg/m.py:use", "route")).toMatchObject(resolvedTo("pkg/m.py:lazy"));
    expect(targets(rows, "pkg/m.py:use", "route")).not.toContain("pkg/m.py:Base.route");
    expect(call(rows, "pkg/m.py:plain", "route")).toMatchObject(resolvedTo("pkg/m.py:Base.route"));
    db.close();
  });

  test("a value the called-value rule cannot prove leaves the call unresolved: a call of a function that returns its parameter, and two bindings in if/else", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/m.py": lines(
        ...LAZY,
        "",
        "def other(func):",
        "    @functools.wraps(func)",
        "    def wrapper(self, *args, **kwargs):",
        "        return func(self, *args, **kwargs)",
        "",
        "    return wrapper",
        "",
        "",
        "def keep(func):",
        "    return func",
        "",
        "",
        "FLAG = True",
        "",
        "",
        ...BASE,
        "",
        "class Kept(Base):",
        "    route = keep(Base.route)",
        "",
        "",
        "class Branched(Base):",
        "    if FLAG:",
        "        route = lazy(Base.route)",
        "    else:",
        "        route = other(Base.route)",
        "",
        "",
        "def use_kept(k: Kept):",
        '    return k.route("/x")',
        "",
        "",
        "def use_branched(b: Branched):",
        '    return b.route("/x")',
      ),
    });
    expect(call(rows, "pkg/m.py:use_kept", "route")).toMatchObject(unresolved);
    expect(targets(rows, "pkg/m.py:use_kept", "route")).not.toContain("pkg/m.py:Base.route");
    expect(call(rows, "pkg/m.py:use_branched", "route")).toMatchObject(unresolved);
    expect(targets(rows, "pkg/m.py:use_branched", "route")).not.toContain("pkg/m.py:Base.route");
    db.close();
  });

  test("a class below the receiver's class that rebinds the name leaves the new answer unresolved", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/m.py": lines(
        ...LAZY,
        "",
        ...BASE,
        "",
        "class Group(Base):",
        "    route = lazy(Base.route)",
        "",
        "",
        "class Deeper(Group):",
        "    route = None",
        "",
        "",
        "def use(g: Group):",
        '    return g.route("/x")',
      ),
    });
    expect(call(rows, "pkg/m.py:use", "route")).toMatchObject(unresolved);
    db.close();
  });
});

describe("the walk follows the method resolution order", () => {
  test("a mixin before the base that binds the name by assignment hides the base's def; after the base it does not", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/m.py": lines(
        ...LAZY,
        "",
        "def handle(self, uri):",
        "    return uri",
        "",
        "",
        ...BASE,
        "",
        "class Mixin:",
        "    route = lazy(handle)",
        "",
        "",
        "class First(Mixin, Base):",
        "    pass",
        "",
        "",
        "class Last(Base, Mixin):",
        "    pass",
        "",
        "",
        "def use_first(s: First):",
        '    return s.route("/x")',
        "",
        "",
        "def use_last(s: Last):",
        '    return s.route("/x")',
      ),
    });
    expect(targets(rows, "pkg/m.py:use_first", "route")).not.toContain("pkg/m.py:Base.route");
    expect(call(rows, "pkg/m.py:use_first", "route")).toMatchObject(resolvedTo("pkg/m.py:lazy"));
    expect(call(rows, "pkg/m.py:use_last", "route")).toMatchObject(resolvedTo("pkg/m.py:Base.route"));
    db.close();
  });

  test("an ordinary override by a def keeps the override pyright names", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/m.py": lines(...BASE, "", "class Over(Base):", "    def route(self, uri):", "        return uri * 2", "", "", "def use(o: Over):", '    return o.route("/x")'),
    });
    expect(call(rows, "pkg/m.py:use", "route")).toMatchObject(resolvedTo("pkg/m.py:Over.route"));
    db.close();
  });

  test("a receiver whose class's order cannot be built, a base named through a variable, keeps the def pyright names", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/m.py": lines(
        ...LAZY,
        "",
        ...BASE,
        "",
        "Alias = Base",
        "",
        "",
        "class Group(Alias):",
        "    route = lazy(Base.route)",
        "",
        "",
        "def use(g: Group):",
        '    return g.route("/x")',
      ),
    });
    expect(call(rows, "pkg/m.py:use", "route")).toMatchObject(resolvedTo("pkg/m.py:Base.route"));
    db.close();
  });

  test("a receiver that is no one class, a union, keeps the answer it had", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/m.py": lines(
        ...LAZY,
        "",
        ...BASE,
        "",
        "class Group(Base):",
        "    route = lazy(Base.route)",
        "",
        "",
        "class Other(Base):",
        "    pass",
        "",
        "",
        "def use(g: Group | Other):",
        '    return g.route("/x")',
      ),
    });
    expect(call(rows, "pkg/m.py:use", "route")).toMatchObject(resolvedTo("pkg/m.py:Base.route"));
    db.close();
  });

  test("a class written in a function is a class of the repo: its own binding is what the lookup finds", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/m.py": lines(
        ...LAZY,
        "",
        ...BASE,
        "",
        "def factory():",
        "    class Local(Base):",
        "        route = lazy(Base.route)",
        "",
        "    def go(item: Local):",
        '        return item.route("/x")',
        "",
        "    return go",
      ),
    });
    expect(call(rows, "pkg/m.py:go", "route")).toMatchObject(resolvedTo("pkg/m.py:lazy"));
    db.close();
  });
});
