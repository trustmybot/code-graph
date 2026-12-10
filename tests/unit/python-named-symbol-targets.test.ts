// The graph builds on named symbols (CODE_GRAPH.md, "Granularity"): a function nested in another
// function, and a lambda, is no target. A decorator line reaches the decorator, and a call of a
// decorated def reaches that def, never the wrapper or the nested def a decorator or a factory
// returns (CODE_GRAPH.md, "A decorator's calls"). The rules that prove a call's target from source,
// a called value, a called fixture parameter, a called module-level variable and a called instance
// or construction, answer with no def nested in a function nor a lambda: a call proven to run one
// is a use of the named symbol around it, and none when that is the symbol the call is written in
// or there is none, while a top-level function, a method or a class stays its target. Each
// expectation is read off Python's semantics and that rule, not off the graph's output.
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
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-named-targets-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-named-targets-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-named-targets-git-")));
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

type Row = { file: string; src: string; dst_name: string; line: number; pos: number; dst: string | null; call_state: string | null; kind: string };

async function typeBased(files: Record<string, string>): Promise<{ db: Database; rows: Row[] }> {
  const sha = commit(files);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  const rows = db
    .query(
      `SELECT s.path AS file, s.qualified_name AS src, e.dst_name, e.line, e.pos, d.path || ':' || d.qualified_name AS dst, e.call_state, e.kind
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' ORDER BY s.path, e.line, e.pos, d.qualified_name`,
    )
    .all() as Row[];
  return { db, rows };
}

/** The 1-based line of the one line of `text` that holds `needle`. */
function lineOf(text: string, needle: string): number {
  const at = text.split("\n").flatMap((l, i) => (l.includes(needle) ? [i + 1] : []));
  if (at.length !== 1) throw new Error(`${at.length} lines hold ${needle}`);
  return at[0]!;
}

/**
 * The call of `name` written on the line of `file` that holds `needle`: its state and every node it
 * reaches, the call's own row first; each further target is a row of its own at the call's place.
 */
function callAt(rows: Row[], files: Record<string, string>, file: string, name: string, needle: string): { state: string; target: string | null; more: string[] } {
  const line = lineOf(files[file]!, needle);
  const found = rows.filter((r) => r.file === file && r.dst_name === name && r.line === line && (r.kind === "calls" || r.kind === "instantiates"));
  const own = found.filter((r) => r.call_state !== null);
  if (own.length !== 1) throw new Error(`${own.length} calls of ${name} on ${file}:${line}: ${JSON.stringify(found)}`);
  return { state: own[0]!.call_state!, target: own[0]!.dst, more: found.filter((r) => r.call_state === null).map((r) => r.dst!).sort() };
}

const resolvedTo = (target: string, more: string[] = []) => ({ state: "resolved", target, more });
const UNRESOLVED = { state: "unresolved", target: null, more: [] };

describe("a decorator's calls reach named symbols alone", () => {
  const DECO = lines(
    "import functools",
    "",
    "",
    "def logged(fn):",
    "    @functools.wraps(fn)",
    "    def wrapper(*a):",
    "        return fn(*a)",
    "",
    "    return wrapper",
    "",
    "",
    "def route(rule):",
    "    def decorator(f):",
    "        return f",
    "",
    "    return decorator",
    "",
    "",
    "def task(fn=None, *, name=None):",
    "    def wrap(f):",
    "        return f",
    "",
    "    if fn is None:",
    "        return wrap",
    "    return wrap(fn)",
    "",
    "",
    "@logged",
    "def work():",
    "    return 0",
    "",
    "",
    '@route("/")',
    "def home():",
    "    return 1",
    "",
    "",
    '@task(name="x")',
    "def job():",
    "    return 2",
    "",
    "",
    "def go():",
    "    return work()",
  );
  const files = { "pkg/__init__.py": "", "pkg/deco.py": DECO };

  test("a call of a decorated def, a `@f(...)` line and a dual-use factory line reach the decorated def, the factory or the decorator, never a def nested in it", async () => {
    const { db, rows } = await typeBased(files);
    // `@logged` returns the `wrapper` nested in it: the call also reaches `logged`, the named symbol around it.
    expect(callAt(rows, files, "pkg/deco.py", "work", "return work()")).toEqual(resolvedTo("pkg/deco.py:work", ["pkg/deco.py:logged"]));
    expect(callAt(rows, files, "pkg/deco.py", "route", '@route("/")')).toEqual(resolvedTo("pkg/deco.py:route"));
    expect(callAt(rows, files, "pkg/deco.py", "task", '@task(name="x")')).toEqual(resolvedTo("pkg/deco.py:task"));
    // A bare decorator is a call of the decorator itself.
    expect(callAt(rows, files, "pkg/deco.py", "logged", "@logged")).toEqual(resolvedTo("pkg/deco.py:logged"));
    const nested = new Set(["pkg/deco.py:wrapper", "pkg/deco.py:decorator", "pkg/deco.py:wrap"]);
    // `wrap(fn)` written in `task` itself is a call pyright's own definition answers, not this rule's.
    expect(rows.filter((r) => r.src !== "task" && r.dst !== null && nested.has(r.dst) && r.kind === "calls")).toEqual([]);
    db.close();
  });
});

describe("a rule that proves a call's target from source gives no nested def nor lambda, only the named symbol around it", () => {
  const VALUES = lines(
    "def top(x):",
    "    return x",
    "",
    "",
    "class Callable:",
    "    def __call__(self, x):",
    "        return x",
    "",
    "",
    "def make():",
    "    def made_inner(x):",
    "        return x",
    "",
    "    return made_inner",
    "",
    "",
    "def local_values():",
    "    def inner(x):",
    "        return x",
    "",
    "    class Local:",
    "        def __call__(self, x):",
    "            return x",
    "",
    "    alias = inner",
    "    alias(1)",
    "    fn = lambda x: x",
    "    fn(2)",
    "    named = top",
    "    named(3)",
    "    obj = Local()",
    "    obj(4)",
    "    held = Callable()",
    "    held(5)",
    "    Local()(6)",
    "    Callable()(7)",
    "",
    "",
    "made = make()",
    "lam = lambda x: x",
    "kept = top",
    "",
    "",
    "def module_values():",
    "    made(1)",
    "    lam(2)",
    "    kept(3)",
  );

  test("a called value: a nested def or a lambda of the function the call is written in leaves the call unresolved; a top-level function stays its target", async () => {
    const files = { "pkg/__init__.py": "", "pkg/vals.py": VALUES };
    const { db, rows } = await typeBased(files);
    expect(callAt(rows, files, "pkg/vals.py", "alias", "alias(1)")).toEqual(UNRESOLVED);
    expect(callAt(rows, files, "pkg/vals.py", "fn", "fn(2)")).toEqual(UNRESOLVED);
    expect(callAt(rows, files, "pkg/vals.py", "named", "named(3)")).toEqual(resolvedTo("pkg/vals.py:top"));
    db.close();
  });

  test("a called instance and a called construction: a `__call__` of a class written in the function the call is written in leaves the call unresolved; a module-level class's `__call__` stays its target", async () => {
    const files = { "pkg/__init__.py": "", "pkg/vals.py": VALUES };
    const { db, rows } = await typeBased(files);
    expect(callAt(rows, files, "pkg/vals.py", "obj", "obj(4)")).toEqual(UNRESOLVED);
    expect(callAt(rows, files, "pkg/vals.py", "held", "held(5)")).toEqual(resolvedTo("pkg/vals.py:Callable.__call__"));
    expect(callAt(rows, files, "pkg/vals.py", "Local()", "Local()(6)")).toEqual(UNRESOLVED);
    expect(callAt(rows, files, "pkg/vals.py", "Callable()", "Callable()(7)")).toEqual(resolvedTo("pkg/vals.py:Callable.__call__"));
    db.close();
  });

  test("a called module-level variable: a factory's nested def adds the factory, a module-level lambda adds nothing beside the variable's node; a top-level function is added", async () => {
    const files = { "pkg/__init__.py": "", "pkg/vals.py": VALUES };
    const { db, rows } = await typeBased(files);
    expect(callAt(rows, files, "pkg/vals.py", "made", "made(1)")).toEqual(resolvedTo("pkg/vals.py:made", ["pkg/vals.py:make"]));
    expect(callAt(rows, files, "pkg/vals.py", "lam", "lam(2)")).toEqual(resolvedTo("pkg/vals.py:lam"));
    expect(callAt(rows, files, "pkg/vals.py", "kept", "kept(3)")).toEqual(resolvedTo("pkg/vals.py:kept", ["pkg/vals.py:top"]));
    db.close();
  });

  test("a called fixture parameter: a fixture's nested def or lambda reaches the fixture function; a top-level function stays its target", async () => {
    const files = {
      "tests/__init__.py": "",
      "tests/conftest.py": lines(
        "import pytest",
        "",
        "",
        "def top(x):",
        "    return x",
        "",
        "",
        "@pytest.fixture",
        "def nested():",
        "    def inner(x):",
        "        return x",
        "",
        "    return inner",
        "",
        "",
        "@pytest.fixture",
        "def anonymous():",
        "    return lambda x: x",
        "",
        "",
        "@pytest.fixture",
        "def named():",
        "    return top",
      ),
      "tests/test_x.py": lines("def test_a(nested, anonymous, named):", "    nested(1)", "    anonymous(2)", "    named(3)"),
    };
    const { db, rows } = await typeBased(files);
    expect(callAt(rows, files, "tests/test_x.py", "nested", "nested(1)")).toEqual(resolvedTo("tests/conftest.py:nested"));
    expect(callAt(rows, files, "tests/test_x.py", "anonymous", "anonymous(2)")).toEqual(resolvedTo("tests/conftest.py:anonymous"));
    expect(callAt(rows, files, "tests/test_x.py", "named", "named(3)")).toEqual(resolvedTo("tests/conftest.py:top"));
    db.close();
  });
});
