// The fixture module's fixtures bound by import (src/languages/python/README.md, "The
// fixture module"): pytest registers every attribute of a collected module or conftest.py that is a
// fixture function (`FixtureManager.parsefactories` walks the module's attributes), so a
// `from m import f` there makes `f` a fixture, by its `name=` else by the name the import binds,
// even when `m` is no file pytest reads. Each expectation is read off that rule and Python's import
// binding: `from m import *` binds `m`'s public names or its `__all__`. A control in each repo, a
// file pytest does not read, shows what pyright answers alone.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { FIXTURE_NODE } from "../../src/languages/python/syntax.ts";
import { loadPyright } from "../../src/languages/python/load.ts";
import { machinePlaces, toolFolder } from "../../src/tooling/tool-copy.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(30_000);

// Type-based resolution loads pyright from code-graph's tools folder; the setup installs code-graph's pinned copy there.
beforeAll(installPinnedTools);

let project: string;
// The test's own PATH: a stand-in `python3` that names no package folder, then git alone, so
// pyright runs with no package installed, pytest included.
let bin: string;
let gitOnly: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-fixtures-imported-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-fixtures-imported-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-fixtures-imported-git-")));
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

function calls(db: Database, layer: string): CallRow[] {
  return db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, e.line, d.path || ':' || d.qualified_name AS dst, e.call_state
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = ? AND e.call_state IS NOT NULL ORDER BY s.path, e.line, e.dst_name`,
    )
    .all(layer) as CallRow[];
}

/** The one call of `name` that `src` makes. */
function call(rows: CallRow[], src: string, name: string): CallRow {
  const found = rows.filter((r) => r.src === src && r.dst_name === name);
  if (found.length !== 1) throw new Error(`${found.length} calls of ${name} in ${src}: ${JSON.stringify(rows.filter((r) => r.src === src))}`);
  return found[0]!;
}

/** The repo's graph built by type-based resolution, and its call rows. */
async function typeBased(files: Record<string, string>) {
  const sha = commit(files);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  return { db, rows: calls(db, "b") };
}

/** The resolved callee of a call, or its state when it has none. */
const target = (row: CallRow): string => row.dst ?? row.call_state;

/** Classes in the repo's own package, each with a method of its own name, so a call says which class pyright gave. */
const SHOP = {
  "shop/__init__.py": "",
  "shop/app.py": lines(
    "class Client:",
    "    def get(self):",
    "        return 1",
    "",
    "",
    "class App:",
    "    def route(self):",
    "        return 1",
    "",
    "    def test_client(self):",
    "        return Client()",
    "",
    "",
    "class Other:",
    "    def other(self):",
    "        return 1",
  ),
};

/** Fixtures in a module pytest does not discover: no `test_*.py`, no `conftest.py`. */
const FIXTURES = lines(
  "import pytest",
  "from shop.app import App, Other",
  "",
  "",
  "@pytest.fixture",
  "def app():",
  "    return App()",
  "",
  "",
  '@pytest.fixture(name="client")',
  "def make_client():",
  "    return App().test_client()",
  "",
  "",
  "@pytest.fixture",
  "def _hidden():",
  "    return App()",
  "",
  "",
  "@pytest.fixture",
  "def other():",
  "    return Other()",
  "",
  "",
  "def plain():",
  "    return App()",
);

describe("fixtures bound by import, with code-graph's pinned pyright", () => {
  test("a conftest.py or a test module that imports a fixture from a file pytest does not discover gets it, and calls on the parameter resolve", async () => {
    const test_x = lines("def test_x(app):", "    app.route()");
    const { db, rows } = await typeBased({
      ...SHOP,
      "shop/fixtures.py": FIXTURES,
      "tests/conftest.py": lines("from shop.fixtures import app"),
      "tests/test_x.py": test_x,
      // The same test in a file pytest does not read: pyright alone does not know the parameter.
      "tests/check_x.py": test_x,
      // A test module imports one itself.
      "mod/test_m.py": lines("from shop.fixtures import other", "", "", "def test_m(other):", "    other.other()"),
      // A re-export: pyright's definition goes on to the def.
      "shop/reexport.py": lines("from shop.fixtures import app"),
      "chain/conftest.py": lines("from shop.reexport import app"),
      "chain/test_c.py": test_x,
    });
    expect(call(rows, "tests/test_x.py:test_x", "route")).toMatchObject({ dst: "shop/app.py:App.route", call_state: "resolved" });
    expect(call(rows, "tests/check_x.py:test_x", "route")).toMatchObject({ dst: null, call_state: "unresolved" });
    expect(target(call(rows, "mod/test_m.py:test_m", "other"))).toBe("shop/app.py:Other.other");
    expect(target(call(rows, "chain/test_c.py:test_x", "route"))).toBe("shop/app.py:App.route");
    db.close();
  });

  test("`from m import f as g` registers `g`, and a decorator's `name=` wins over both", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "shop/fixtures.py": FIXTURES,
      "tests/conftest.py": lines("from shop.fixtures import app as web", "from shop.fixtures import make_client as browser"),
      "tests/test_x.py": lines(
        "def test_web(web):",
        "    web.route()",
        "",
        "",
        "def test_app(app):",
        "    app.route()",
        "",
        "",
        "def test_client(client):",
        "    client.get()",
        "",
        "",
        "def test_browser(browser):",
        "    browser.get()",
        "",
        "",
        "def test_make(make_client):",
        "    make_client.get()",
      ),
    });
    expect(target(call(rows, "tests/test_x.py:test_web", "route"))).toBe("shop/app.py:App.route");
    // The import binds `web`, so no attribute of the conftest is `app`.
    expect(target(call(rows, "tests/test_x.py:test_app", "route"))).toBe("unresolved");
    expect(target(call(rows, "tests/test_x.py:test_client", "get"))).toBe("shop/app.py:Client.get");
    expect(target(call(rows, "tests/test_x.py:test_browser", "get"))).toBe("unresolved");
    expect(target(call(rows, "tests/test_x.py:test_make", "get"))).toBe("unresolved");
    db.close();
  });

  test("`from m import *` registers m's public fixtures, or those a literal `__all__` lists; any other `__all__` registers none", async () => {
    const tests = lines(
      "def test_app(app):",
      "    app.route()",
      "",
      "",
      "def test_hidden(_hidden):",
      "    _hidden.route()",
      "",
      "",
      "def test_other(other):",
      "    other.other()",
      "",
      "",
      "def test_client(client):",
      "    client.get()",
    );
    const { db, rows } = await typeBased({
      ...SHOP,
      "shop/fixtures.py": FIXTURES,
      "shop/listed.py": lines('__all__ = ["other"]', "from shop.fixtures import app, other"),
      "shop/built.py": lines('__all__ = ["app"] + ["other"]', "from shop.fixtures import app, other"),
      "shop/extended.py": lines('__all__ = ["app"]', '__all__.append("other")', "from shop.fixtures import app, other"),
      "star/conftest.py": lines("from shop.fixtures import *"),
      "star/test_s.py": tests,
      "listed/conftest.py": lines("from shop.listed import *"),
      "listed/test_l.py": tests,
      "built/conftest.py": lines("from shop.built import *"),
      "built/test_b.py": tests,
      "extended/conftest.py": lines("from shop.extended import *"),
      "extended/test_e.py": tests,
    });
    expect(target(call(rows, "star/test_s.py:test_app", "route"))).toBe("shop/app.py:App.route");
    // A star import binds no name that starts with `_`.
    expect(target(call(rows, "star/test_s.py:test_hidden", "route"))).toBe("unresolved");
    expect(target(call(rows, "star/test_s.py:test_other", "other"))).toBe("shop/app.py:Other.other");
    // The def's `name=` names the fixture a star import brings in too.
    expect(target(call(rows, "star/test_s.py:test_client", "get"))).toBe("shop/app.py:Client.get");
    expect(target(call(rows, "listed/test_l.py:test_other", "other"))).toBe("shop/app.py:Other.other");
    expect(target(call(rows, "listed/test_l.py:test_app", "route"))).toBe("unresolved");
    for (const dir of ["built/test_b.py", "extended/test_e.py"]) {
      expect(target(call(rows, `${dir}:test_app`, "route"))).toBe("unresolved");
      expect(target(call(rows, `${dir}:test_other`, "other"))).toBe("unresolved");
    }
    db.close();
  });

  test("an import not at a module's top, one pyright cannot resolve, `import m`, one of no fixture def, or a name bound again later registers nothing", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "shop/fixtures.py": FIXTURES,
      "tests/conftest.py": lines(
        "import shop.fixtures as fixtures",
        "from missing_package import client",
        "from shop.fixtures import plain",
        "from shop.app import App",
        "from shop.fixtures import other",
        "other = None",
        "try:",
        "    from shop.fixtures import _hidden",
        "except ImportError:",
        "    pass",
        "",
        "",
        "def helper():",
        "    from shop.fixtures import app",
        "    return app",
        "",
        "",
        "class Holder:",
        "    from shop.fixtures import app",
      ),
      "tests/test_x.py": lines(
        "def test_app(app):",
        "    app.route()",
        "",
        "",
        "def test_client(client):",
        "    client.get()",
        "",
        "",
        "def test_plain(plain):",
        "    plain.route()",
        "",
        "",
        "def test_fixtures(fixtures):",
        "    fixtures.app()",
        "",
        "",
        "def test_other(other):",
        "    other.other()",
        "",
        "",
        "def test_hidden(_hidden):",
        "    _hidden.route()",
      ),
    });
    expect(target(call(rows, "tests/test_x.py:test_app", "route"))).toBe("unresolved");
    expect(target(call(rows, "tests/test_x.py:test_client", "get"))).toBe("unresolved");
    expect(target(call(rows, "tests/test_x.py:test_plain", "route"))).toBe("unresolved");
    expect(call(rows, "tests/test_x.py:test_fixtures", "app").dst).toBeNull();
    expect(target(call(rows, "tests/test_x.py:test_other", "other"))).toBe("unresolved");
    expect(target(call(rows, "tests/test_x.py:test_hidden", "route"))).toBe("unresolved");
    db.close();
  });

  test("an imported fixture and a def of another name that gives the same fixture name in one module leave the name unregistered", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "shop/fixtures.py": FIXTURES,
      "tests/conftest.py": lines(
        "import pytest",
        "from shop.app import Other",
        "from shop.fixtures import app",
        "",
        "",
        '@pytest.fixture(name="app")',
        "def other_app():",
        "    return Other()",
      ),
      "tests/test_x.py": lines("def test_x(app):", "    app.route()", "    app.other()"),
    });
    expect(target(call(rows, "tests/test_x.py:test_x", "route"))).toBe("unresolved");
    expect(target(call(rows, "tests/test_x.py:test_x", "other"))).toBe("unresolved");
    db.close();
  });

  test("a fixture that depends on an imported fixture is typed in a later round, and an imported fixture's own parameters are looked up from the importing module", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "shop/fixtures.py": FIXTURES,
      // `served` takes `app`, which its own module does not define: pytest looks it up from the module that imports `served`.
      "shop/serving.py": lines("import pytest", "", "", "@pytest.fixture", "def served(app):", "    return app"),
      "tests/conftest.py": lines(
        "import pytest",
        "from shop.fixtures import app",
        "from shop.serving import served",
        "",
        "",
        "@pytest.fixture",
        "def web(app):",
        "    return app.test_client()",
      ),
      "tests/test_x.py": lines("def test_web(web):", "    web.get()", "", "", "def test_served(served):", "    served.route()"),
    });
    expect(target(call(rows, "tests/test_x.py:test_web", "get"))).toBe("shop/app.py:Client.get");
    expect(target(call(rows, "tests/test_x.py:test_served", "route"))).toBe("shop/app.py:App.route");
    db.close();
  });

  test("a def two conftest.py files import is typed for both when its parameters agree, and gives no wrong class when they do not", async () => {
    const served = lines("import pytest", "", "", "@pytest.fixture", "def served(app):", "    return app");
    const conftest = (cls: string) => lines("import pytest", `from shop.app import ${cls}`, "from shop.serving import served", "", "", "@pytest.fixture", "def app():", `    return ${cls}()`);
    const test_x = lines("def test_x(served):", "    served.route()", "    served.other()");
    const agree = await typeBased({
      ...SHOP,
      "shop/serving.py": served,
      "a/conftest.py": conftest("App"),
      "a/test_a.py": test_x,
      "b/conftest.py": conftest("App"),
      "b/test_b.py": test_x,
    });
    expect(target(call(agree.rows, "a/test_a.py:test_x", "route"))).toBe("shop/app.py:App.route");
    expect(target(call(agree.rows, "b/test_b.py:test_x", "route"))).toBe("shop/app.py:App.route");
    agree.db.close();
    rmSync(path.join(project, ".code-graph"), { recursive: true, force: true });
    const differ = await typeBased({ "b/conftest.py": conftest("Other") });
    expect(call(differ.rows, "a/test_a.py:test_x", "route").dst).not.toBe("shop/app.py:Other.route");
    expect(call(differ.rows, "b/test_b.py:test_x", "route").dst).toBeNull();
    expect(call(differ.rows, "a/test_a.py:test_x", "other").dst).toBeNull();
    differ.db.close();
  });
});

describe("fixtures bound by import: the parts", () => {
  test("pyright's tree gives a `from` import its module's name parts and whether it is a star import", () => {
    const { exporting } = loadPyright(toolFolder(machinePlaces().stateDir, "pyright"));
    const { Parser, ParseOptions } = exporting("Parser");
    const { DiagnosticSink } = exporting("DiagnosticSink");
    const tree = new Parser().parseSourceFile(lines("from a.b import c as d", "from m import *"), new ParseOptions(), new DiagnosticSink()).parserOutput.parseTree;
    const [named, star] = (tree.d.statements as { d: { statements: { nodeType: number; d: Record<string, any> }[] } }[]).map((s) => s.d.statements[0]!);
    expect([named!.nodeType, star!.nodeType]).toEqual([FIXTURE_NODE.ImportFrom, FIXTURE_NODE.ImportFrom]);
    expect(named!.d.module.d.nameParts.map((p: { d: { value: string } }) => p.d.value)).toEqual(["a", "b"]);
    expect(named!.d.imports.map((i: { nodeType: number; d: Record<string, any> }) => [i.nodeType, i.d.name.d.value, i.d.alias.d.value])).toEqual([[FIXTURE_NODE.ImportFromAs, "c", "d"]]);
    expect([named!.d.isWildcardImport, star!.d.isWildcardImport]).toEqual([false, true]);
  });
});
