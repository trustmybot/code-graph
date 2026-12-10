// A Python call proven to run a function nested in another function, or a lambda, is a use of the
// named symbol around it (CODE_GRAPH.md, "Granularity"): its must edge ends at the nearest def
// around the nested one that is a node target, a top-level function or a method held by classes
// alone. The proof is one of the rules that already prove a called value: a called fixture
// parameter, a called variable, a called instance; a value is read as a def nested directly in its
// owner, through the standard library's wrappers, or as a call of a factory whose every return gives
// that one nested def (src/languages/python/README.md). No edge leads into a nested def
// or a lambda; a call written in the named symbol around the nested def gains none and keeps its
// state; a value no reading proves gains nothing. Each expectation is read off Python's semantics
// and that rule, not off the graph's output.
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
// A stand-in `python3` that names no package folder, then git alone: pyright reads the standard library's stubs alone.
let bin: string;
let gitOnly: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-enclosing-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-enclosing-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-enclosing-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  setEnv("PATH", `${bin}${path.delimiter}${gitOnly}`);
  writeFileSync(path.join(bin, "python3"), `#!/bin/sh\necho '${JSON.stringify({ path: [], prefix: "/fake/prefix" })}'\n`);
  chmodSync(path.join(bin, "python3"), 0o755);
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  restoreEnv();
  rmSync(project, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
  rmSync(gitOnly, { recursive: true, force: true });
});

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

/** A call edge: where it is written, what it calls, its target, and whether that target is a def nested in a function or a lambda. */
type CallRow = { file: string; dst_name: string; line: number; dst: string | null; call_state: string | null; nested: number };

/** Every call edge of the type-based layer, one row per target, the state on a call's own row. */
async function typeBased(files: Record<string, string>): Promise<{ db: Database; rows: CallRow[] }> {
  const sha = commit(files);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  const rows = db
    .query(
      `SELECT s.path AS file, e.dst_name, e.line, d.path || ':' || d.qualified_name AS dst, e.call_state,
              CASE WHEN d.unnamed = 1 OR EXISTS (SELECT 1 FROM symbols up WHERE up.id = d.parent_id AND up.kind IN ('function', 'method')) THEN 1 ELSE 0 END AS nested
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' AND e.kind = 'calls' ORDER BY s.path, e.line, e.pos, d.qualified_name`,
    )
    .all() as CallRow[];
  return { db, rows };
}

/** The 1-based line of the one line of `text` that holds `needle`. */
function lineOf(text: string, needle: string): number {
  const at = text.split("\n").flatMap((l, i) => (l.includes(needle) ? [i + 1] : []));
  if (at.length !== 1) throw new Error(`${at.length} lines hold ${needle}`);
  return at[0]!;
}

/** What the one call of `name` on the line of `file` that holds `needle` reaches: its targets, sorted, or its state when it has none. */
function reached(rows: CallRow[], files: Record<string, string>, file: string, name: string, needle: string): string[] | string {
  const line = lineOf(files[file]!, needle);
  const found = rows.filter((r) => r.file === file && r.dst_name === name && r.line === line);
  const states = found.map((r) => r.call_state).filter((s) => s !== null);
  if (states.length !== 1) throw new Error(`${states.length} calls of ${name} on ${file}:${line}: ${JSON.stringify(found)}`);
  return states[0] === "resolved" ? found.map((r) => r.dst!).sort() : states[0]!;
}

/** Module-level factories whose every return gives one def nested in them, or one lambda. */
const FACTORIES = lines(
  "import functools",
  "import typing",
  "",
  "",
  "def make(value):",
  "    def made(*rest):",
  "        return value",
  "",
  "    if value:",
  "        return made",
  "    return made",
  "",
  "",
  "def wrapping(target):",
  "    @functools.wraps(target)",
  "    def wrapper(*a):",
  "        return target(*a)",
  "",
  "    return functools.update_wrapper(wrapper, target)",
  "",
  "",
  "def casting():",
  "    def kept(x):",
  "        return x",
  "",
  "    return typing.cast(typing.Callable[[int], int], kept)",
  "",
  "",
  "def anonymous():",
  "    return lambda x: x",
  "",
  "",
  "class Holder:",
  "    def build(self):",
  "        def built(x):",
  "            return x",
  "",
  "        return built",
  "",
  "",
  "def plain(x):",
  "    return x",
);

describe("a call proven to run a nested def or lambda is a use of the named symbol around it", () => {
  const files = {
    "tests/__init__.py": "",
    "tests/factories.py": FACTORIES,
    "tests/conftest.py": lines(
      "import pytest",
      "from tests.factories import Holder, casting, make, plain, wrapping",
      "",
      "",
      "@pytest.fixture",
      "def via_factory():",
      "    return make(1)",
      "",
      "",
      "@pytest.fixture",
      "def via_wrapping():",
      "    return wrapping(plain)",
      "",
      "",
      "@pytest.fixture",
      "def via_cast():",
      "    return casting()",
      "",
      "",
      "@pytest.fixture",
      "def via_method():",
      "    return Holder().build()",
      "",
      "",
      "@pytest.fixture",
      "def own_nested():",
      "    def inner(x):",
      "        return x",
      "",
      "    return inner",
      "",
      "",
      "@pytest.fixture",
      "def own_lambda():",
      "    return lambda x: x",
    ),
    "tests/test_x.py": lines(
      "def test_a(via_factory, via_wrapping, via_cast, via_method, own_nested, own_lambda):",
      "    via_factory(1)",
      "    via_wrapping(2)",
      "    via_cast(3)",
      "    via_method(4)",
      "    own_nested(5)",
      "    own_lambda(6)",
    ),
    "pkg/__init__.py": "",
    "pkg/factories.py": FACTORIES,
    "pkg/held.py": lines(
      "from pkg.factories import anonymous, casting, make, wrapping, plain",
      "",
      "held = make(1)",
      "wrapped = wrapping(plain)",
      "cast_held = casting()",
      "anon = anonymous()",
      "again = held",
      "",
      "",
      "def use():",
      "    held(1)",
      "    wrapped(2)",
      "    cast_held(3)",
      "    anon(4)",
      "    again(5)",
      "    local = make(2)",
      "    local(6)",
    ),
  };

  test("a called fixture parameter whose fixture returns a factory's call reaches the factory; one returning its own nested def or lambda reaches the fixture", async () => {
    const { db, rows } = await typeBased(files);
    const at = (name: string, needle: string) => reached(rows, files, "tests/test_x.py", name, needle);
    expect(at("via_factory", "via_factory(1)")).toEqual(["tests/factories.py:make"]);
    expect(at("via_wrapping", "via_wrapping(2)")).toEqual(["tests/factories.py:wrapping"]);
    expect(at("via_cast", "via_cast(3)")).toEqual(["tests/factories.py:casting"]);
    expect(at("via_method", "via_method(4)")).toEqual(["tests/factories.py:Holder.build"]);
    expect(at("own_nested", "own_nested(5)")).toEqual(["tests/conftest.py:own_nested"]);
    expect(at("own_lambda", "own_lambda(6)")).toEqual(["tests/conftest.py:own_lambda"]);
    db.close();
  });

  test("a called module-level variable bound once to a factory's call, or an alias of it, adds the factory beside the variable; a local one reaches the factory", async () => {
    const { db, rows } = await typeBased(files);
    const at = (name: string, needle: string) => reached(rows, files, "pkg/held.py", name, needle);
    expect(at("held", "held(1)")).toEqual(["pkg/factories.py:make", "pkg/held.py:held"]);
    expect(at("wrapped", "wrapped(2)")).toEqual(["pkg/factories.py:wrapping", "pkg/held.py:wrapped"]);
    expect(at("cast_held", "cast_held(3)")).toEqual(["pkg/factories.py:casting", "pkg/held.py:cast_held"]);
    expect(at("anon", "anon(4)")).toEqual(["pkg/factories.py:anonymous", "pkg/held.py:anon"]);
    expect(at("again", "again(5)")).toEqual(["pkg/factories.py:make", "pkg/held.py:again"]);
    expect(at("local", "local(6)")).toEqual(["pkg/factories.py:make"]);
    db.close();
  });

  test("no edge of the graph targets a nested def or a lambda", async () => {
    const { db, rows } = await typeBased(files);
    expect(rows.filter((r) => r.nested === 1)).toEqual([]);
    db.close();
  });
});

describe("a call written in the named symbol around the nested def gains no edge and keeps its state", () => {
  const SELF = lines(
    "def outer():",
    "    def helper(x):",
    "        return x",
    "",
    "    def mid():",
    "        def deep(x):",
    "            return x",
    "",
    "        return deep",
    "",
    "    def user():",
    "        alias = helper",
    "        alias(1)",
    "",
    "    class Local:",
    "        def __call__(self, x):",
    "            return x",
    "",
    "    named = helper",
    "    named(2)",
    "    got = mid()",
    "    got(3)",
    "    obj = Local()",
    "    obj(4)",
    "    anon = lambda x: x",
    "    anon(5)",
    "    return user",
    "",
    "",
    "def factory():",
    "    def made(x):",
    "        return x",
    "",
    "    again = factory()",
    "    again(6)",
    "    return made",
    "",
    "",
    "def recurse():",
    "    me = recurse",
    "    me()",
  );
  const files = { "pkg/__init__.py": "", "pkg/self.py": SELF };

  test("a function's own local helper, at any nesting depth, called through a value, stays unresolved; a call of the function itself through a value still reaches it", async () => {
    const { db, rows } = await typeBased(files);
    const at = (name: string, needle: string) => reached(rows, files, "pkg/self.py", name, needle);
    for (const [name, needle] of [["alias", "alias(1)"], ["named", "named(2)"], ["got", "got(3)"], ["obj", "obj(4)"], ["anon", "anon(5)"], ["again", "again(6)"]] as const) {
      expect([name, at(name, needle)]).toEqual([name, "unresolved"]);
    }
    expect(at("me", "me()")).toEqual(["pkg/self.py:recurse"]);
    db.close();
  });
});

describe("a value no reading proves gains nothing", () => {
  const UNPROVEN = lines(
    "import functools",
    "",
    "",
    "def cached(f):",
    "    return f",
    "",
    "",
    "def two_defs(flag):",
    "    def first(x):",
    "        return x",
    "",
    "    def second(x):",
    "        return x",
    "",
    "    if flag:",
    "        return first",
    "    return second",
    "",
    "",
    "def decorated():",
    "    @cached",
    "    def hidden(x):",
    "        return x",
    "",
    "    return hidden",
    "",
    "",
    "async def later():",
    "    def inner(x):",
    "        return x",
    "",
    "    return inner",
    "",
    "",
    "def generated():",
    "    def inner(x):",
    "        return x",
    "",
    "    yield inner",
    "    return inner",
    "",
    "",
    "def other(x):",
    "    return x",
    "",
    "",
    "def rebound(flag):",
    "    def inner(x):",
    "        return x",
    "",
    "    if flag:",
    "        inner = other",
    "    return inner",
    "",
    "",
    "def passed(f):",
    "    return f",
    "",
    "",
    "@cached",
    "def wrapped_factory():",
    "    def inner(x):",
    "        return x",
    "",
    "    return inner",
    "",
    "",
    "def two_lambdas(flag):",
    "    if flag:",
    "        return lambda x: x",
    "    return lambda x: x + 1",
    "",
    "",
    "v_two = two_defs(1)",
    "v_decorated = decorated()",
    "v_rebound = rebound(1)",
    "v_passed = passed(lambda x: x)",
    "v_wrapped = wrapped_factory()",
    "v_partial = functools.partial(other, 1)",
    "v_lambdas = two_lambdas(1)",
    "",
    "",
    "def use():",
    "    v_two(1)",
    "    v_decorated(2)",
    "    v_rebound(3)",
    "    v_passed(4)",
    "    v_wrapped(5)",
    "    v_partial()",
    "    v_lambdas(7)",
    "    g = generated()",
    "    g(8)",
  );
  const files = { "pkg/__init__.py": "", "pkg/unproven.py": UNPROVEN };

  test("two returns giving different nested defs or lambdas, a decorated nested def, a rebound name, a parameter, a decorated factory, functools.partial and a generator add nothing", async () => {
    const { db, rows } = await typeBased(files);
    const at = (name: string, needle: string) => reached(rows, files, "pkg/unproven.py", name, needle);
    for (const name of ["v_two", "v_decorated", "v_rebound", "v_passed", "v_wrapped", "v_partial", "v_lambdas"]) {
      const needle = name === "v_partial" ? "v_partial()" : `${name}(`;
      expect([name, at(name, needle)]).toEqual([name, [`pkg/unproven.py:${name}`]]);
    }
    expect(at("g", "g(8)")).toEqual("unresolved");
    expect(rows.filter((r) => r.nested === 1)).toEqual([]);
    db.close();
  });

  test("a fixture whose value is an async factory's call or a parameter of the fixture gains nothing", async () => {
    const fixtureFiles = {
      "tests/__init__.py": "",
      "tests/unproven.py": UNPROVEN,
      "tests/conftest.py": lines(
        "import pytest",
        "from tests.unproven import later",
        "",
        "",
        "@pytest.fixture",
        "def via_async():",
        "    return later()",
        "",
        "",
        "@pytest.fixture",
        "def via_parameter(request):",
        "    return request",
      ),
      "tests/test_x.py": lines("def test_a(via_async, via_parameter):", "    via_async(1)", "    via_parameter(2)"),
    };
    const { db, rows } = await typeBased(fixtureFiles);
    expect(reached(rows, fixtureFiles, "tests/test_x.py", "via_async", "via_async(1)")).toEqual("unresolved");
    expect(reached(rows, fixtureFiles, "tests/test_x.py", "via_parameter", "via_parameter(2)")).toEqual("unresolved");
    db.close();
  });
});
