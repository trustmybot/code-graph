// A called pytest fixture parameter (src/languages/python/README.md, "A called fixture
// parameter"): pytest fills a test's parameter with its fixture's value, and when every value of the
// fixture is one def of the repo, a call of the parameter calls that def. The fixture module hands
// tool.ts each parameter's fixture, and the call resolves to the def's own node as a must edge; a
// def nested in a function, or a lambda, is no target, so the call is a use of the named symbol
// around it, the fixture or the factory (CODE_GRAPH.md, "Granularity"); any value the rule cannot
// prove leaves the call unresolved, as before. A fixture whose value is a class object leaves its
// parameter untyped. Each expectation is read off pytest's and Python's
// documented rules, not off the graph's output.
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
// A stand-in `python3` that names no package folder, then git alone: pyright runs with no package
// installed, pytest included, so the module reads pytest's decorators as written.
let bin: string;
let gitOnly: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-fixtures-called-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-fixtures-called-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-fixtures-called-git-")));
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

type CallRow = { src: string; dst_name: string; line: number; dst: string | null; call_state: string };

/** Every call edge of the type-based layer, one row per edge, the state on a call's first row. */
async function typeBased(files: Record<string, string>): Promise<{ db: Database; rows: CallRow[] }> {
  const sha = commit(files);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  const rows = db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, e.line, d.path || ':' || d.qualified_name AS dst, e.call_state
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' AND e.kind = 'calls' ORDER BY s.path, e.line, e.dst_name`,
    )
    .all() as CallRow[];
  return { db, rows };
}

/** What the one call of `name` that `src` makes reaches: its targets, sorted, or its state when it has none. */
function reached(rows: CallRow[], src: string, name: string): string[] | string {
  const found = rows.filter((r) => r.src === src && r.dst_name === name);
  if (found.length === 0) throw new Error(`no call of ${name} in ${src}: ${JSON.stringify(rows.filter((r) => r.src === src))}`);
  const states = found.map((r) => r.call_state).filter((s) => s !== null);
  if (states.length !== 1) throw new Error(`${states.length} calls of ${name} in ${src}: ${JSON.stringify(found)}`);
  return states[0] === "resolved" ? found.map((r) => r.dst!).sort() : states[0]!;
}

describe("a fixture whose value is a class object", () => {
  test("leaves its parameter untyped: `p()` and `p.make()` are unresolved; a fixture returning an instance still types its parameter", async () => {
    const { db, rows } = await typeBased({
      "tests/__init__.py": "",
      "tests/conftest.py": lines(
        "import pytest",
        "",
        "",
        "class Maker:",
        "    def __init__(self):",
        "        pass",
        "",
        "    def make(self):",
        "        return 1",
        "",
        "    def __call__(self):",
        "        return 2",
        "",
        "",
        "@pytest.fixture",
        "def class_object():",
        "    return Maker",
        "",
        "",
        "@pytest.fixture",
        "def instance():",
        "    return Maker()",
      ),
      "tests/test_x.py": lines(
        "def test_object(class_object):",
        "    class_object()",
        "    class_object.make(None)",
        "",
        "",
        "def test_instance(instance):",
        "    instance()",
        "    instance.make()",
      ),
    });
    // At run time `class_object()` constructs a Maker: neither `__call__` nor an instance method is proven.
    expect(reached(rows, "tests/test_x.py:test_object", "class_object")).toBe("unresolved");
    expect(reached(rows, "tests/test_x.py:test_object", "make")).toBe("unresolved");
    expect(reached(rows, "tests/test_x.py:test_instance", "instance")).toEqual(["tests/conftest.py:Maker.__call__"]);
    expect(reached(rows, "tests/test_x.py:test_instance", "make")).toEqual(["tests/conftest.py:Maker.make"]);
    db.close();
  });
});

/** A module-level factory whose every return is one nested def, and a plain module-level function. */
const HELPERS = lines(
  "def prepare(value):", // 1
  "    def prepared(*suffix):",
  "        return value",
  "",
  "    return prepared", // 5
  "",
  "",
  "def plain(x):",
  "    return x",
);

describe("a call of a fixture parameter resolves to the def its fixture's every value holds", () => {
  test("a module-level def is the target; a nested def returned, a generator's one yield and a def through functools.wraps reach the fixture, a factory's call the factory", async () => {
    const { db, rows } = await typeBased({
      "tests/__init__.py": "",
      "tests/helpers.py": HELPERS,
      "tests/conftest.py": lines(
        "import functools",
        "import pytest",
        "from tests.helpers import plain, prepare",
        "",
        "",
        "@pytest.fixture",
        "def own_nested(request):",
        "    def nested_inner(name):",
        "        return name",
        "",
        "    return nested_inner",
        "",
        "",
        "@pytest.fixture",
        "def via_factory():",
        "    return prepare(1)",
        "",
        "",
        "@pytest.fixture",
        "def yields_nested():",
        "    def started(x):",
        "        return x",
        "",
        "    yield started",
        "    print('cleanup')",
        "",
        "",
        "@pytest.fixture",
        "def module_level():",
        "    return plain",
        "",
        "",
        "@pytest.fixture",
        "def wrapped():",
        "    @functools.wraps(plain)",
        "    def kept(x):",
        "        return plain(x)",
        "",
        "    return kept",
      ),
      "tests/test_x.py": lines(
        "def test_a(own_nested, via_factory, yields_nested, module_level, wrapped):",
        '    own_nested("b")',
        '    via_factory("a")',
        '    yields_nested("c")',
        '    module_level("d")',
        '    wrapped("e")',
      ),
    });
    const src = "tests/test_x.py:test_a";
    // Each of these holds a def nested in a function: the call is a use of the named symbol around it.
    for (const name of ["own_nested", "yields_nested", "wrapped"]) expect([name, reached(rows, src, name)]).toEqual([name, [`tests/conftest.py:${name}`]]);
    expect(reached(rows, src, "via_factory")).toEqual(["tests/helpers.py:prepare"]);
    expect(reached(rows, src, "module_level")).toEqual(["tests/helpers.py:plain"]);
    db.close();
  });

  test("a test method's parameter, and a fixture's own parameter, resolve too", async () => {
    const { db, rows } = await typeBased({
      "tests/__init__.py": "",
      "tests/conftest.py": lines(
        "import pytest",
        "",
        "",
        "def run(x):",
        "    return x",
        "",
        "",
        "@pytest.fixture",
        "def runner():",
        "    return run",
        "",
        "",
        "@pytest.fixture",
        "def ran(runner):",
        "    return runner(1)",
      ),
      "tests/test_x.py": lines("class TestRun:", "    def test_m(self, runner):", "        runner(2)"),
    });
    expect(reached(rows, "tests/test_x.py:TestRun.test_m", "runner")).toEqual(["tests/conftest.py:run"]);
    expect(reached(rows, "tests/conftest.py:ran", "runner")).toEqual(["tests/conftest.py:run"]);
    db.close();
  });

  test("the nearest fixture by pytest's lookup decides: a nearer conftest.py and the test module override the name", async () => {
    const fixture = (inner: string) => lines("import pytest", "", "", `def ${inner}(x):`, "    return x", "", "", "@pytest.fixture", "def tool():", `    return ${inner}`);
    const { db, rows } = await typeBased({
      "tests/__init__.py": "",
      "tests/conftest.py": fixture("top_tool"),
      "tests/test_top.py": lines("def test_t(tool):", "    tool(1)"),
      "tests/sub/__init__.py": "",
      "tests/sub/conftest.py": fixture("sub_tool"),
      "tests/sub/test_sub.py": lines("def test_s(tool):", "    tool(1)"),
      "tests/sub/test_own.py": `${fixture("own_tool")}\n\n${lines("def test_o(tool):", "    tool(1)")}`,
    });
    expect(reached(rows, "tests/test_top.py:test_t", "tool")).toEqual(["tests/conftest.py:top_tool"]);
    expect(reached(rows, "tests/sub/test_sub.py:test_s", "tool")).toEqual(["tests/sub/conftest.py:sub_tool"]);
    expect(reached(rows, "tests/sub/test_own.py:test_o", "tool")).toEqual(["tests/sub/test_own.py:own_tool"]);
    db.close();
  });
});

describe("a value the rule cannot prove leaves the call unresolved", () => {
  test("different defs on different returns, functools.partial, an async fixture, `yield from`, a decorated nested def", async () => {
    const { db, rows } = await typeBased({
      "tests/__init__.py": "",
      "tests/helpers.py": HELPERS,
      "tests/conftest.py": lines(
        "import functools",
        "import pytest",
        "from tests.helpers import plain",
        "",
        "",
        "def cached(f):",
        "    return f",
        "",
        "",
        "@pytest.fixture",
        "def two_defs(request):",
        "    def first(x):",
        "        return x",
        "",
        "    def second(x):",
        "        return x",
        "",
        "    if request:",
        "        return first",
        "    return second",
        "",
        "",
        "@pytest.fixture",
        "def a_lambda():",
        "    return lambda x: x",
        "",
        "",
        "@pytest.fixture",
        "def a_partial():",
        "    return functools.partial(plain, 1)",
        "",
        "",
        "@pytest.fixture",
        "async def an_async():",
        "    def later(x):",
        "        return x",
        "",
        "    return later",
        "",
        "",
        "@pytest.fixture",
        "def delegated():",
        "    def gen(x):",
        "        return x",
        "",
        "    yield from [gen]",
        "",
        "",
        "@pytest.fixture",
        "def decorated():",
        "    @cached",
        "    def hidden(x):",
        "        return x",
        "",
        "    return hidden",
      ),
      "tests/test_x.py": lines(
        "def test_a(two_defs, a_lambda, a_partial, an_async, delegated, decorated):",
        "    two_defs(1)",
        "    a_lambda(1)",
        "    a_partial()",
        "    an_async(1)",
        "    delegated(1)",
        "    decorated(1)",
      ),
    });
    const src = "tests/test_x.py:test_a";
    for (const name of ["two_defs", "a_partial", "an_async", "delegated", "decorated"]) expect([name, reached(rows, src, name)]).toEqual([name, "unresolved"]);
    // A lambda written in the fixture's return is a use of the fixture.
    expect(reached(rows, src, "a_lambda")).toEqual(["tests/conftest.py:a_lambda"]);
    db.close();
  });

  test("the parameter rebound in the test, a name pytest.mark.parametrize gives, and a call inside a def nested in the test", async () => {
    const { db, rows } = await typeBased({
      "tests/__init__.py": "",
      "tests/conftest.py": lines(
        "import pytest",
        "",
        "",
        "def used(x):",
        "    return x",
        "",
        "",
        "@pytest.fixture",
        "def tool():",
        "    return used",
      ),
      "tests/test_x.py": lines(
        "import pytest",
        "",
        "",
        "def other(x):",
        "    return x",
        "",
        "",
        "def test_rebound(tool):",
        "    if tool:",
        "        tool = other",
        "    tool(1)",
        "",
        "",
        '@pytest.mark.parametrize("tool", [str.upper])',
        "def test_given(tool):",
        '    tool("a")',
        "",
        "",
        "def test_nested(tool):",
        "    def later():",
        "        return tool(1)",
        "",
        "    return later",
        "",
        "",
        "def test_control(tool):",
        "    tool(1)",
      ),
    });
    expect(reached(rows, "tests/test_x.py:test_rebound", "tool")).toBe("unresolved");
    expect(reached(rows, "tests/test_x.py:test_given", "tool")).toBe("unresolved");
    expect(reached(rows, "tests/test_x.py:later", "tool")).toBe("unresolved");
    expect(reached(rows, "tests/test_x.py:test_control", "tool")).toEqual(["tests/conftest.py:used"]);
    db.close();
  });
});

describe("a pytest_generate_tests hook on the lookup path", () => {
  /** A conftest.py with a fixture whose value is a def and one whose value is an instance, and the hook's body given. */
  const conftest = (hook: string[]) =>
    lines(
      "import pytest",
      "",
      "",
      "class Maker:",
      "    def make(self):",
      "        return 1",
      "",
      "",
      "def used(x):",
      "    return x",
      "",
      "",
      "@pytest.fixture",
      "def tool():",
      "    return used",
      "",
      "",
      "@pytest.fixture",
      "def maker():",
      "    return Maker()",
      "",
      "",
      "def pytest_generate_tests(metafunc):",
      ...hook.map((l) => `    ${l}`),
    );
  const test_x = lines("def test_a(tool, maker):", "    tool(1)", "    maker.make()");

  test("that parametrizes the name, or a name not written as a string literal, gives neither the class typing nor the called def", async () => {
    const { db, rows } = await typeBased({
      "tests/__init__.py": "",
      "tests/named/__init__.py": "",
      "tests/named/conftest.py": conftest(['if "tool" in metafunc.fixturenames:', '    metafunc.parametrize("maker, tool", [(1, 2)])']),
      "tests/named/test_x.py": test_x,
      "tests/dynamic/__init__.py": "",
      "tests/dynamic/conftest.py": conftest(["names = metafunc.fixturenames", "metafunc.parametrize(names[0], [1])"]),
      "tests/dynamic/test_x.py": test_x,
    });
    for (const folder of ["named", "dynamic"]) {
      expect([folder, reached(rows, `tests/${folder}/test_x.py:test_a`, "tool")]).toEqual([folder, "unresolved"]);
      expect([folder, reached(rows, `tests/${folder}/test_x.py:test_a`, "make")]).toEqual([folder, "unresolved"]);
    }
    db.close();
  });

  test("that parametrizes only another literal name leaves both answers", async () => {
    const { db, rows } = await typeBased({
      "tests/__init__.py": "",
      "tests/conftest.py": conftest(['metafunc.parametrize("other", [1])']),
      "tests/test_x.py": test_x,
    });
    expect(reached(rows, "tests/test_x.py:test_a", "tool")).toEqual(["tests/conftest.py:used"]);
    expect(reached(rows, "tests/test_x.py:test_a", "make")).toEqual(["tests/conftest.py:Maker.make"]);
    db.close();
  });
});
