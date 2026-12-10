// A Python call of a module-level variable, in type-based resolution (README.md, "Calls"): a
// module-level name is a global variable node, so pyright's declaration answers the call with that
// node. When the called-value rule proves what the variable holds, a function or a class of the repo
// or an instance's `__call__`, the call keeps the variable's node as its target and gains those nodes
// as further targets, each a row of its own at the call's place; when the rule proves nothing, the
// call keeps the variable's node alone and its state. The fixtures are small programs of their own;
// each expectation is read off the rule, not off the graph's output.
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
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-module-values-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-module-values-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-module-values-git-")));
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

type Row = { file: string; src: string; dst_name: string; line: number; pos: number; dst: string | null; call_state: string | null; strategy: string; kind: string };

async function typeBased(files: Record<string, string>): Promise<{ db: Database; rows: Row[] }> {
  const sha = commit(files);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  const rows = db
    .query(
      `SELECT s.path AS file, s.qualified_name AS src, e.dst_name, e.line, e.pos, d.path || ':' || d.qualified_name AS dst, e.call_state, e.strategy, e.kind
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' ORDER BY s.path, e.line, e.pos, d.qualified_name`,
    )
    .all() as Row[];
  return { db, rows };
}

/**
 * The call of `name` written on `line` of `file`: its state and every node it reaches, the call's
 * own row first. The state is on the call's first row alone; each further target is a row of its own
 * at the call's place, with no state.
 */
function callAt(rows: Row[], file: string, name: string, line: number): { state: string; target: string | null; more: string[] } {
  const found = rows.filter((r) => r.file === file && r.dst_name === name && r.line === line && (r.kind === "calls" || r.kind === "instantiates"));
  const own = found.filter((r) => r.call_state !== null);
  if (own.length !== 1) throw new Error(`${own.length} calls of ${name} on ${file}:${line}: ${JSON.stringify(found)}`);
  // Every row of the call is at the same place.
  expect(new Set(found.map((r) => `${r.src}:${r.pos}`)).size).toBe(1);
  return { state: own[0]!.call_state!, target: own[0]!.dst, more: found.filter((r) => r.call_state === null).map((r) => r.dst!).sort() };
}

/** No row of a call or a use gets a target other than the variable's node at a call of it. */
const variableAlone = (dst: string) => ({ state: "resolved", target: dst, more: [] });

describe("a module-level variable whose every binding proves one function of the repo", () => {
  const MODULE = lines(
    "def attrs(x=None):", // 1
    "    return x",
    "",
    "",
    "s = attributes = attrs", // 5
    "g = attrs",
    "",
    "",
    "def use():",
    "    s(1)", // 10
    "    g(2)",
    "    return 3",
    "",
    "",
    "@s", // 15
    "def decorated():",
    "    return 0",
  );

  test("a written call and a bare decorator of `s = attributes = f` and `g = f` keep the variable's node and gain the function", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/marks.py": MODULE });
    expect(callAt(rows, "pkg/marks.py", "s", 10)).toEqual({ state: "resolved", target: "pkg/marks.py:s", more: ["pkg/marks.py:attrs"] });
    expect(callAt(rows, "pkg/marks.py", "g", 11)).toEqual({ state: "resolved", target: "pkg/marks.py:g", more: ["pkg/marks.py:attrs"] });
    expect(callAt(rows, "pkg/marks.py", "s", 15)).toEqual({ state: "resolved", target: "pkg/marks.py:s", more: ["pkg/marks.py:attrs"] });
    // The added targets are type-based rows like the call's own.
    expect(new Set(rows.filter((r) => r.file === "pkg/marks.py" && r.line === 10 && r.dst_name === "s").map((r) => r.strategy))).toEqual(new Set(["type-based"]));
    db.close();
  });

  test("a call and a bare decorator of the variable imported into another module gain the same function", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/marks.py": MODULE,
      "app/__init__.py": "",
      "app/main.py": lines(
        "from pkg.marks import g, s", // 1
        "",
        "",
        "def go():",
        "    return g(1)", // 5
        "",
        "",
        "@s",
        "def handler():",
        "    return 0", // 10
      ),
    });
    expect(callAt(rows, "app/main.py", "g", 5)).toEqual({ state: "resolved", target: "pkg/marks.py:g", more: ["pkg/marks.py:attrs"] });
    expect(callAt(rows, "app/main.py", "s", 8)).toEqual({ state: "resolved", target: "pkg/marks.py:s", more: ["pkg/marks.py:attrs"] });
    db.close();
  });

  test("a call of the variable reached as a module's attribute gains the function too", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/marks.py": MODULE,
      "app/__init__.py": "",
      "app/main.py": lines("import pkg.marks as marks", "", "", "def go():", "    return marks.g(1)"),
    });
    expect(callAt(rows, "app/main.py", "g", 5)).toEqual({ state: "resolved", target: "pkg/marks.py:g", more: ["pkg/marks.py:attrs"] });
    db.close();
  });

  test("a module-level alias of a decorated function gains the function, never the wrapper nested in its decorator", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/wrapped.py": lines(
        "import functools", // 1
        "",
        "",
        "def logged(fn):",
        "    @functools.wraps(fn)", // 5
        "    def wrapper(*args):",
        "        return fn(*args)",
        "    return wrapper",
        "",
        "", // 10
        "@logged",
        "def work():",
        "    return 0",
        "",
        "", // 15
        "run = work",
        "",
        "",
        "def go():",
        "    work()", // 20
        "    return run()",
      ),
    });
    // `@logged` returns the `wrapper` nested in it, so a call of `work` also reaches `logged`, the named symbol around it.
    expect(callAt(rows, "pkg/wrapped.py", "work", 20)).toEqual({ state: "resolved", target: "pkg/wrapped.py:work", more: ["pkg/wrapped.py:logged"] });
    expect(callAt(rows, "pkg/wrapped.py", "run", 21)).toEqual({ state: "resolved", target: "pkg/wrapped.py:run", more: ["pkg/wrapped.py:work"] });
    db.close();
  });
});

describe("a module-level instance with __call__, and a module-level class alias", () => {
  test("a call and a bare decorator of an instance of a repo class gain its __call__; `K = C; K()` gains what `C()` gets", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/marker.py": lines(
        "class Marker:", // 1
        "    def __init__(self, name):",
        "        self.name = name",
        "",
        "    def __call__(self, fn):", // 5
        "        return fn",
        "",
        "",
        "marker = Marker('x')",
        "K = Marker", // 10
        "",
        "",
        "@marker",
        "def f():",
        "    return 0", // 15
        "",
        "",
        "def go():",
        "    marker(f)",
        "    Marker('y')", // 20
        "    return K('z')",
      ),
      "app/__init__.py": "",
      "app/main.py": lines("from pkg.marker import marker", "", "", "@marker", "def g():", "    return 0"),
    });
    expect(callAt(rows, "pkg/marker.py", "marker", 13)).toEqual({ state: "resolved", target: "pkg/marker.py:marker", more: ["pkg/marker.py:Marker.__call__"] });
    expect(callAt(rows, "pkg/marker.py", "marker", 19)).toEqual({ state: "resolved", target: "pkg/marker.py:marker", more: ["pkg/marker.py:Marker.__call__"] });
    expect(callAt(rows, "app/main.py", "marker", 4)).toEqual({ state: "resolved", target: "pkg/marker.py:marker", more: ["pkg/marker.py:Marker.__call__"] });
    const direct = callAt(rows, "pkg/marker.py", "Marker", 20);
    expect(callAt(rows, "pkg/marker.py", "K", 21)).toEqual({ state: "resolved", target: "pkg/marker.py:K", more: [direct.target!, ...direct.more].sort() });
    db.close();
  });
});

describe("nothing is added when the bindings prove nothing", () => {
  test("a second binding of another value keeps the variable's node alone", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/two.py": lines("def a():", "    return 0", "", "", "def b():", "    return 1", "", "", "h = a", "h = b", "", "", "def go():", "    return h()"),
    });
    expect(callAt(rows, "pkg/two.py", "h", 14)).toEqual(variableAlone("pkg/two.py:h"));
    db.close();
  });

  test("a def of the module that rebinds the name under `global` keeps the variable's node alone, there and through an import", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/glob.py": lines(
        "def a():", // 1
        "    return 0",
        "",
        "",
        "def b():", // 5
        "    return 1",
        "",
        "",
        "t = a",
        "", // 10
        "",
        "def rebind():",
        "    global t",
        "    t = b",
        "", // 15
        "",
        "def go():",
        "    return t()",
      ),
      "app/__init__.py": "",
      "app/main.py": lines("from pkg.glob import t", "", "", "def go():", "    return t()"),
    });
    expect(callAt(rows, "pkg/glob.py", "t", 18)).toEqual(variableAlone("pkg/glob.py:t"));
    // Through the import pyright's own declarations already leave the call unresolved, as before: nothing is added.
    expect(callAt(rows, "app/main.py", "t", 5)).toEqual({ state: "unresolved", target: null, more: [] });
    db.close();
  });

  test("a value built by a call of a repo function, returning a function or an instance with __call__, keeps the variable's node alone", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/made.py": lines(
        "def a():", // 1
        "    return 0",
        "",
        "",
        "class Marker:", // 5
        "    def __call__(self, fn):",
        "        return fn",
        "",
        "",
        "def make():", // 10
        "    return a",
        "",
        "",
        "def build() -> Marker:",
        "    return Marker()", // 15
        "",
        "",
        "m = make()",
        "built = build()",
        "", // 20
        "",
        "def go():",
        "    m()",
        "    return built(a)",
      ),
    });
    expect(callAt(rows, "pkg/made.py", "m", 23)).toEqual(variableAlone("pkg/made.py:m"));
    expect(callAt(rows, "pkg/made.py", "built", 24)).toEqual(variableAlone("pkg/made.py:built"));
    db.close();
  });

  test("a value whose type is outside the repo keeps the variable's node alone", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/out.py": lines("import os.path", "from collections import OrderedDict", "", "base = os.path.basename", "kind = OrderedDict", "", "", "def go():", "    base('x')", "    return kind()"),
    });
    expect(callAt(rows, "pkg/out.py", "base", 9)).toEqual(variableAlone("pkg/out.py:base"));
    expect(callAt(rows, "pkg/out.py", "kind", 10)).toEqual(variableAlone("pkg/out.py:kind"));
    db.close();
  });

  test("an instance whose __call__ comes from a Protocol or a class of the builtins or types module keeps the variable's node alone", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/proto.py": lines(
        "import types", // 1
        "from typing import Protocol",
        "",
        "",
        "class Hook(Protocol):", // 5
        "    def __call__(self, value: int) -> int: ...",
        "",
        "",
        "class Impl:",
        "    def __call__(self, value: int) -> int:", // 10
        "        return value",
        "",
        "",
        "def pick(chosen):",
        "    return chosen", // 15
        "",
        "",
        "hook: Hook = Impl()",
        "fn: types.FunctionType = pick(lambda value: value)",
        "", // 20
        "",
        "def go():",
        "    hook(1)",
        "    return fn(2)",
      ),
    });
    expect(callAt(rows, "pkg/proto.py", "hook", 23)).toEqual(variableAlone("pkg/proto.py:hook"));
    expect(callAt(rows, "pkg/proto.py", "fn", 24)).toEqual(variableAlone("pkg/proto.py:fn"));
    db.close();
  });

  test("a subclass's instance held under its base class's type keeps the variable's node alone", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/sub.py": lines(
        "class Base:", // 1
        "    def __call__(self):",
        "        return 0",
        "",
        "", // 5
        "class Sub(Base):",
        "    def __call__(self):",
        "        return 1",
        "",
        "", // 10
        "held: Base = Sub()",
        "",
        "",
        "def go():",
        "    return held()", // 15
      ),
    });
    expect(callAt(rows, "pkg/sub.py", "held", 15)).toEqual(variableAlone("pkg/sub.py:held"));
    db.close();
  });
});
