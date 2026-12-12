// The fixture module of Python's way B (src/languages/python/README.md, "The fixture
// module"): pytest fills a test's parameter with the fixture of its name, and the module tells
// pyright that parameter's type, in memory, so pyright answers the calls on it. Each expectation is
// read off pytest's documented rules ("How to use fixtures", "conftest.py: sharing fixtures"): the
// fixture lookup's order, the parameters that are no fixtures, a fixture that takes a fixture; and
// pyright's answer stands for every file the module does not touch. A control in each repo, a file
// pytest does not read, shows what pyright answers alone.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { ADD_EQUAL, isTestFile, moduleOf, Overlay } from "../../src/languages/python/modules/pytest/fixtures.ts";
import { c3Merge, classBindings, FIXTURE_NODE, NODE } from "../../src/languages/python/syntax.ts";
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
// pyright runs with no package installed, pytest included: the module reads pytest's decorators as
// written, never pytest's code.
let bin: string;
let gitOnly: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-fixtures-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-fixtures-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-fixtures-git-")));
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

/** The repo's graph built by type-based resolution, and its stats. */
async function typeBased(files: Record<string, string>) {
  const sha = commit(files);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  return { db, rows: calls(db, "b") };
}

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
  ),
  "shop/kinds.py": lines(...["ClassApp", "ModuleApp", "ConftestApp", "OuterApp", "InnerApp"].flatMap((name) => [`class ${name}:`, `    def which_${name}(self):`, "        return 1", "", ""])),
};

/** The resolved callee of a call, or its state when it has none. */
const target = (row: CallRow): string => row.dst ?? row.call_state;

describe("the fixture module, with code-graph's pinned pyright", () => {
  test("a test's parameter filled by a conftest.py fixture gets the fixture's class, and pyright answers the call on it", async () => {
    const test_x = lines("def test_x(app):", "    app.route()");
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines("import pytest", "from shop.app import App", "", "", "@pytest.fixture", "def app():", "    return App()"),
      "tests/test_x.py": test_x,
      // The same test in a file pytest does not read: pyright alone does not know the parameter.
      "tests/check_x.py": test_x,
    });
    expect(call(rows, "tests/test_x.py:test_x", "route")).toMatchObject({ dst: "shop/app.py:App.route", call_state: "resolved" });
    expect(call(rows, "tests/check_x.py:test_x", "route")).toMatchObject({ dst: null, call_state: "unresolved" });
    db.close();
  });

  test("fixtures named by `name=`, by `pytest_asyncio.fixture`, a yielded value and a plain name are typed; a type outside the repo is not", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines(
        "import pytest",
        "import pytest_asyncio",
        "from shop.app import App",
        "",
        "",
        '@pytest.fixture(name="web")',
        "def _web_fixture():",
        "    return App()",
        "",
        "",
        "@pytest_asyncio.fixture",
        "async def served():",
        "    built = App()",
        "    yield built",
        "",
        "",
        "@pytest.fixture",
        "def text():",
        '    return "a"',
      ),
      "tests/test_named.py": lines("def test_web(web):", "    web.route()", "", "", "async def test_served(served):", "    served.route()", "", "", "def test_text(text):", "    text.upper()"),
    });
    expect(target(call(rows, "tests/test_named.py:test_web", "route"))).toBe("shop/app.py:App.route");
    expect(target(call(rows, "tests/test_named.py:test_served", "route"))).toBe("shop/app.py:App.route");
    // `str` is no class of the repo: the parameter stays as it was, and so does pyright's answer.
    expect(target(call(rows, "tests/test_named.py:test_text", "upper"))).toBe("unresolved");
    db.close();
  });

  test("a fixture of a test's class shadows the module's, and the module's shadows conftest.py's", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines("import pytest", "from shop.kinds import ConftestApp", "", "", "@pytest.fixture", "def app():", "    return ConftestApp()"),
      "tests/test_order.py": lines(
        "import pytest",
        "from shop.kinds import ClassApp, ModuleApp",
        "",
        "",
        "@pytest.fixture",
        "def app():",
        "    return ModuleApp()",
        "",
        "",
        "def test_module(app):",
        "    app.which_ModuleApp()",
        "",
        "",
        "class TestInClass:",
        "    @pytest.fixture",
        "    def app(self):",
        "        return ClassApp()",
        "",
        "    def test_class(self, app):",
        "        app.which_ClassApp()",
      ),
      "tests/test_plain.py": lines("def test_conftest(app):", "    app.which_ConftestApp()"),
    });
    expect(target(call(rows, "tests/test_order.py:TestInClass.test_class", "which_ClassApp"))).toBe("shop/kinds.py:ClassApp.which_ClassApp");
    expect(target(call(rows, "tests/test_order.py:test_module", "which_ModuleApp"))).toBe("shop/kinds.py:ModuleApp.which_ModuleApp");
    expect(target(call(rows, "tests/test_plain.py:test_conftest", "which_ConftestApp"))).toBe("shop/kinds.py:ConftestApp.which_ConftestApp");
    db.close();
  });

  test("the nearest conftest.py shadows one in a folder above, which a test in no nearer folder gets", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines("import pytest", "from shop.kinds import OuterApp", "", "", "@pytest.fixture", "def app():", "    return OuterApp()"),
      "tests/inner/conftest.py": lines("import pytest", "from shop.kinds import InnerApp", "", "", "@pytest.fixture", "def app():", "    return InnerApp()"),
      "tests/inner/test_inner.py": lines("def test_inner(app):", "    app.which_InnerApp()"),
      "tests/inner/deeper/test_deeper.py": lines("def test_deeper(app):", "    app.which_InnerApp()"),
      "tests/test_outer.py": lines("def test_outer(app):", "    app.which_OuterApp()"),
    });
    expect(target(call(rows, "tests/inner/test_inner.py:test_inner", "which_InnerApp"))).toBe("shop/kinds.py:InnerApp.which_InnerApp");
    expect(target(call(rows, "tests/inner/deeper/test_deeper.py:test_deeper", "which_InnerApp"))).toBe("shop/kinds.py:InnerApp.which_InnerApp");
    expect(target(call(rows, "tests/test_outer.py:test_outer", "which_OuterApp"))).toBe("shop/kinds.py:OuterApp.which_OuterApp");
    db.close();
  });

  test("a fixture that takes a fixture is typed in a later round, once the fixture it takes is", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines(
        "import pytest",
        "from shop.app import App",
        "",
        "",
        "@pytest.fixture",
        "def app():",
        "    return App()",
        "",
        "",
        "@pytest.fixture",
        "def client(app):",
        "    return app.test_client()",
      ),
      "tests/test_client.py": lines("def test_get(client):", "    client.get()"),
    });
    // `client`'s own call on `app` is answered from the copy too.
    expect(target(call(rows, "tests/conftest.py:client", "test_client"))).toBe("shop/app.py:App.test_client");
    expect(target(call(rows, "tests/test_client.py:test_get", "get"))).toBe("shop/app.py:Client.get");
    db.close();
  });

  test("a fixture that asks for its own name gets the one a level out, as pytest overrides a fixture", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines("import pytest", "from shop.app import App", "", "", "@pytest.fixture", "def app():", "    return App()"),
      "tests/test_over.py": lines("import pytest", "", "", "@pytest.fixture", "def app(app):", "    app.route()", "    return app", "", "", "def test_over(app):", "    app.route()"),
    });
    expect(target(call(rows, "tests/test_over.py:app", "route"))).toBe("shop/app.py:App.route");
    expect(target(call(rows, "tests/test_over.py:test_over", "route"))).toBe("shop/app.py:App.route");
    db.close();
  });

  test("a parameter with a default, self and cls, an annotated one and a parametrize name are never annotated", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines(
        "import pytest",
        "from shop.app import App",
        "",
        "",
        "@pytest.fixture",
        "def app():",
        "    return App()",
        "",
        "",
        "@pytest.fixture",
        "def self():",
        "    return App()",
        "",
        "",
        "@pytest.fixture",
        "def cls():",
        "    return App()",
        "",
        "",
        "@pytest.fixture",
        "def other():",
        "    return App()",
      ),
      "tests/test_not.py": lines(
        "import pytest",
        "",
        "",
        "def test_default(app=None):",
        "    app.route()",
        "",
        "",
        "def test_annotated(app: int):",
        "    app.route()",
        "",
        "",
        '@pytest.mark.parametrize("app, other", [(1, 2)])',
        "def test_given(app, other):",
        "    app.route()",
        "    other.test_client()",
        "",
        "",
        '@pytest.mark.parametrize(["app"], [(1,)])',
        "class TestGiven:",
        "    def test_in_class(self, app):",
        "        app.route()",
        "",
        "",
        "class TestSelf:",
        "    def route(self):",
        "        return 1",
        "",
        "    def test_self(self):",
        "        self.route()",
        "",
        "    @classmethod",
        "    def test_cls(cls):",
        "        cls.route(cls)",
      ),
    });
    for (const src of ["test_default", "test_annotated", "test_given", "TestGiven.test_in_class"]) expect(target(call(rows, `tests/test_not.py:${src}`, "route"))).not.toBe("shop/app.py:App.route");
    expect(target(call(rows, "tests/test_not.py:test_given", "route"))).toBe("unresolved");
    expect(target(call(rows, "tests/test_not.py:test_given", "test_client"))).toBe("unresolved");
    expect(target(call(rows, "tests/test_not.py:TestSelf.test_self", "route"))).toBe("tests/test_not.py:TestSelf.route");
    expect(target(call(rows, "tests/test_not.py:TestSelf.test_cls", "route"))).toBe("tests/test_not.py:TestSelf.route");
    db.close();
  });

  test("a `test*` method is a test only in a `Test*` class with no `__init__` or `__new__` in it or a base, as pytest's default python_classes; a fixture method counts only in a class pytest collects", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines("import pytest", "from shop.app import App", "", "", "@pytest.fixture", "def app():", "    return App()"),
      "tests/test_classes.py": lines(
        "import pytest",
        "from shop.app import App",
        "",
        "",
        "class NotATest:",
        "    def test_m(self, app):",
        "        app.route()",
        "",
        "",
        "class TestWithInit:",
        "    def __init__(self):",
        "        pass",
        "",
        "    def test_m(self, app):",
        "        app.route()",
        "",
        "    class TestInner:",
        "        def test_m(self, app):",
        "            app.route()",
        "",
        "",
        "class TestPlain:",
        "    def test_m(self, app):",
        "        app.route()",
        "",
        "    class TestInner:",
        "        def test_m(self, app):",
        "            app.route()",
        "",
        "",
        "class Helper:",
        "    @pytest.fixture",
        "    def made(self, app):",
        "        app.route()",
        "        return App()",
        "",
        "",
        "class TestWithNew:",
        "    def __new__(cls):",
        "        return super().__new__(cls)",
        "",
        "    def test_m(self, app):",
        "        app.route()",
        "",
        "",
        "class TestInitBase(TestWithInit):",
        "    def test_m(self, app):",
        "        app.route()",
      ),
      // A base in another file defines `__init__`: its subclass is not collected either.
      "tests/test_sub.py": lines(
        "from tests.test_classes import TestWithNew, TestPlain",
        "",
        "",
        "class TestNewBase(TestWithNew):",
        "    def test_m(self, app):",
        "        app.route()",
        "",
        "",
        "class TestPlainBase(TestPlain):",
        "    def test_n(self, app):",
        "        app.route()",
      ),
    });
    // Helper is no class pytest collects, so its fixture method is no fixture, and its parameters are not filled.
    for (const src of ["NotATest.test_m", "TestWithInit.test_m", "TestWithInit.TestInner.test_m", "Helper.made", "TestWithNew.test_m", "TestInitBase.test_m"]) {
      expect(target(call(rows, `tests/test_classes.py:${src}`, "route"))).toBe("unresolved");
    }
    expect(target(call(rows, "tests/test_sub.py:TestNewBase.test_m", "route"))).toBe("unresolved");
    expect(target(call(rows, "tests/test_sub.py:TestPlainBase.test_n", "route"))).toBe("shop/app.py:App.route");
    for (const src of ["TestPlain.test_m", "TestPlain.TestInner.test_m"]) expect(target(call(rows, `tests/test_classes.py:${src}`, "route"))).toBe("shop/app.py:App.route");
    db.close();
  });

  test("a test class gets its base classes' fixture methods, in Python's method resolution order, over conftest.py's: in the same file and across files", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines("import pytest", "from shop.app import App", "", "", "@pytest.fixture", "def app():", "    return App()"),
      // The review's probe: pytest gives TestMore the fixture method TestBase defines.
      "tests/test_inh.py": lines(
        "import pytest",
        "from shop.kinds import ClassApp",
        "",
        "",
        "class TestBase:",
        "    @pytest.fixture",
        "    def app(self):",
        "        return ClassApp()",
        "",
        "",
        "class TestMore(TestBase):",
        "    def test_y(self, app):",
        "        app.route()",
        "        app.which_ClassApp()",
      ),
      "tests/test_cross.py": lines(
        "from tests.test_inh import TestBase",
        "",
        "",
        "class TestOther(TestBase):",
        "    def test_z(self, app):",
        "        app.route()",
        "        app.which_ClassApp()",
        "",
        "",
        // A base outside the repo contributes nothing: conftest.py's fixture stands.
        "class TestExternal(object):",
        "    def test_e(self, app):",
        "        app.route()",
      ),
      // A base pytest does not collect still gives its fixture methods; the MRO is C3's, not depth-first.
      "tests/test_mro.py": lines(
        "import pytest",
        "from shop.kinds import ClassApp, ModuleApp, OuterApp, InnerApp",
        "",
        "",
        "class Mixin:",
        "    @pytest.fixture",
        "    def app(self):",
        "        return ClassApp()",
        "",
        "",
        "class Other:",
        "    @pytest.fixture",
        "    def app(self):",
        "        return ModuleApp()",
        "",
        "",
        "class TestMixOther(Mixin, Other):",
        "    def test_m(self, app):",
        "        app.which_ClassApp()",
        "",
        "",
        "class TestOtherMix(Other, Mixin):",
        "    def test_m(self, app):",
        "        app.which_ModuleApp()",
        "",
        "",
        "class Root:",
        "    @pytest.fixture",
        "    def app(self):",
        "        return OuterApp()",
        "",
        "",
        "class Left(Root):",
        "    pass",
        "",
        "",
        "class Right(Root):",
        "    @pytest.fixture",
        "    def app(self):",
        "        return InnerApp()",
        "",
        "",
        "class TestDiamond(Left, Right):",
        "    def test_d(self, app):",
        "        app.which_InnerApp()",
      ),
    });
    for (const src of ["tests/test_inh.py:TestMore.test_y", "tests/test_cross.py:TestOther.test_z"]) {
      expect(target(call(rows, src, "which_ClassApp"))).toBe("shop/kinds.py:ClassApp.which_ClassApp");
      expect(target(call(rows, src, "route"))).not.toBe("shop/app.py:App.route");
    }
    expect(target(call(rows, "tests/test_cross.py:TestExternal.test_e", "route"))).toBe("shop/app.py:App.route");
    expect(target(call(rows, "tests/test_mro.py:TestMixOther.test_m", "which_ClassApp"))).toBe("shop/kinds.py:ClassApp.which_ClassApp");
    expect(target(call(rows, "tests/test_mro.py:TestOtherMix.test_m", "which_ModuleApp"))).toBe("shop/kinds.py:ModuleApp.which_ModuleApp");
    expect(target(call(rows, "tests/test_mro.py:TestDiamond.test_d", "which_InnerApp"))).toBe("shop/kinds.py:InnerApp.which_InnerApp");
    db.close();
  });

  test("a class step takes the name from the first class of its order whose body binds it, as Python's attribute lookup: a subclass's def shadows a base's fixture", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "shop/sub.py": lines("from shop.app import App", "", "", "class SubApp(App):", "    def route(self):", "        return 2"),
      "tests/conftest.py": lines("import pytest", "from shop.app import App", "", "", "@pytest.fixture", "def app():", "    return App()"),
      "tests/test_ov.py": lines(
        "import pytest",
        "from shop.sub import SubApp",
        "",
        "",
        "class TestBase:",
        "    @pytest.fixture",
        "    def app(self):",
        "        return SubApp()",
        "",
        "",
        // (a) A fixture asking for its own name goes a level out, past the whole class: conftest.py's App.
        "class TestMore(TestBase):",
        "    @pytest.fixture",
        "    def app(self, app):",
        "        return app",
        "",
        "    def test_y(self, app):",
        "        app.route()",
        "",
        "",
        // (b) A plain method binds the name first, so TestBase's fixture is not registered for TestShadow.
        "class TestShadow(TestBase):",
        "    def app(self):",
        "        return 1",
        "",
        "    def test_s(self, app):",
        "        app.route()",
        "",
        "",
        // Any other binding in the class body shadows the same way, and so does one in a base between.
        "class TestAssigned(TestBase):",
        "    app = None",
        "",
        "    def test_a(self, app):",
        "        app.route()",
        "",
        "",
        "class TestDeeper(TestShadow):",
        "    def test_d(self, app):",
        "        app.route()",
        "",
        "",
        // A subclass that binds nothing of the name still gets the base's fixture.
        "class TestPlainMore(TestBase):",
        "    def test_p(self, app):",
        "        app.route()",
        "",
        "",
        // The name is bound by the decorator's `name=`, and the def's own name binds nothing pytest asks.
        "class TestRenamed(TestShadow):",
        "    @pytest.fixture(name='app')",
        "    def make_app(self):",
        "        return SubApp()",
        "",
        "    def test_r(self, app):",
        "        app.route()",
      ),
    });
    for (const src of ["TestMore.test_y", "TestShadow.test_s", "TestAssigned.test_a", "TestDeeper.test_d"]) {
      expect(target(call(rows, `tests/test_ov.py:${src}`, "route"))).toBe("shop/app.py:App.route");
    }
    for (const src of ["TestPlainMore.test_p", "TestRenamed.test_r"]) expect(target(call(rows, `tests/test_ov.py:${src}`, "route"))).toBe("shop/sub.py:SubApp.route");
    db.close();
  });

  test("a name a module-level `pytestmark` parametrizes, alone or in a list, is no fixture for that module's tests", async () => {
    const conftest = lines("import pytest", "from shop.app import App", "", "", "@pytest.fixture", "def app():", "    return App()", "", "", "@pytest.fixture", "def other():", "    return App()");
    const body = ["", "", "def test_top(app, other):", "    app.route()", "    other.test_client()", "", "", "class TestIn:", "    def test_in(self, app):", "        app.route()"];
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": conftest,
      "tests/test_alone.py": lines("import pytest", "", 'pytestmark = pytest.mark.parametrize("app", [1])', ...body),
      "tests/test_list.py": lines("import pytest", "", 'pytestmark = [pytest.mark.slow, pytest.mark.parametrize(argnames=["app"], argvalues=[(1,)])]', ...body),
      // The same tests with no pytestmark: `app` is the fixture.
      "tests/test_none.py": lines("import pytest", ...body),
    });
    for (const file of ["test_alone", "test_list"]) {
      for (const src of ["test_top", "TestIn.test_in"]) expect(target(call(rows, `tests/${file}.py:${src}`, "route"))).toBe("unresolved");
      // A name the mark does not give is still a fixture.
      expect(target(call(rows, `tests/${file}.py:test_top`, "test_client"))).toBe("shop/app.py:App.test_client");
    }
    for (const src of ["test_top", "TestIn.test_in"]) expect(target(call(rows, `tests/test_none.py:${src}`, "route"))).toBe("shop/app.py:App.route");
    db.close();
  });

  test("a name a base class's decorator or class-level `pytestmark` parametrizes is no fixture in a subclass; a class whose base pyright cannot resolve gets no overlay", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines("import pytest", "from shop.app import App", "", "", "@pytest.fixture", "def app():", "    return App()"),
      "tests/test_marks.py": lines(
        "import pytest",
        "",
        "",
        '@pytest.mark.parametrize("app", [1])',
        "class TestDecorated:",
        "    def test_d(self, app):",
        "        app.route()",
        "",
        "",
        "class TestDecoratedSub(TestDecorated):",
        "    def test_s(self, app):",
        "        app.route()",
        "",
        "",
        "class TestMarked:",
        '    pytestmark = [pytest.mark.parametrize("app", [1])]',
        "",
        "    def test_m(self, app):",
        "        app.route()",
        "",
        "",
        "class TestMarkedSub(TestMarked):",
        "    def test_s(self, app):",
        "        app.route()",
        "",
        "",
        "class TestUnknown(Missing):",
        "    def test_u(self, app):",
        "        app.route()",
        "",
        "",
        "class TestUnknownSub(TestUnknown):",
        "    def test_u(self, app):",
        "        app.route()",
        "",
        "",
        "class TestPlain:",
        "    def test_p(self, app):",
        "        app.route()",
      ),
    });
    for (const src of ["TestDecorated.test_d", "TestDecoratedSub.test_s", "TestMarked.test_m", "TestMarkedSub.test_s", "TestUnknown.test_u", "TestUnknownSub.test_u"]) {
      expect(target(call(rows, `tests/test_marks.py:${src}`, "route"))).toBe("unresolved");
    }
    expect(target(call(rows, "tests/test_marks.py:TestPlain.test_p", "route"))).toBe("shop/app.py:App.route");
    db.close();
  });

  test("`pytestmark: list = [...]` and `pytestmark += [...]` are read at a module's and a class's top; a tuple is not", async () => {
    const conftest = lines("import pytest", "from shop.app import App", "", "", "@pytest.fixture", "def app():", "    return App()", "", "", "@pytest.fixture", "def other():", "    return App()");
    const body = ["", "", "def test_top(app, other):", "    app.route()", "    other.test_client()"];
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": conftest,
      "tests/test_annotated.py": lines("import pytest", "", 'pytestmark: list = [pytest.mark.parametrize("app", [1])]', ...body),
      "tests/test_extended.py": lines("import pytest", "", "pytestmark = [pytest.mark.slow]", 'pytestmark += [pytest.mark.parametrize("app", [1])]', ...body),
      // pytest raises on a tuple: it gives no names, so `app` stays the fixture.
      "tests/test_tuple.py": lines("import pytest", "", 'pytestmark = (pytest.mark.parametrize("app", [1]),)', ...body),
      "tests/test_in_class.py": lines(
        "import pytest",
        "",
        "",
        "class TestAnnotated:",
        '    pytestmark: list = [pytest.mark.parametrize("app", [1])]',
        "",
        "    def test_a(self, app, other):",
        "        app.route()",
        "        other.test_client()",
        "",
        "",
        "class TestExtended:",
        "    pytestmark = []",
        '    pytestmark += [pytest.mark.parametrize("app", [1])]',
        "",
        "    def test_e(self, app):",
        "        app.route()",
      ),
    });
    for (const src of ["test_annotated.py:test_top", "test_extended.py:test_top", "test_in_class.py:TestAnnotated.test_a", "test_in_class.py:TestExtended.test_e"]) {
      expect(target(call(rows, `tests/${src}`, "route"))).toBe("unresolved");
    }
    for (const src of ["test_annotated.py:test_top", "test_extended.py:test_top", "test_tuple.py:test_top", "test_in_class.py:TestAnnotated.test_a"]) {
      expect(target(call(rows, `tests/${src}`, "test_client"))).toBe("shop/app.py:App.test_client");
    }
    expect(target(call(rows, "tests/test_tuple.py:test_top", "route"))).toBe("shop/app.py:App.route");
    db.close();
  });

  // pytest resolves a fixture's own parameters from the requesting test's scope ("Override a fixture
  // on a test module level"), so an override reaches the fixtures that depend on it.
  const SUB_APP = { "shop/sub.py": lines("from shop.app import App", "", "", "class SubApp(App):", "    def route(self):", "        return 2") };

  test("a test whose module overrides a dependency of its fixture with another class gets no annotation for it; no override, the same class or a cycle keeps it", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      ...SUB_APP,
      "tests/conftest.py": lines(
        "import pytest",
        "from shop.app import App",
        "",
        "",
        "@pytest.fixture",
        "def app():",
        "    return App()",
        "",
        "",
        "@pytest.fixture",
        "def ready(app):",
        "    return app",
        "",
        "",
        "@pytest.fixture",
        "def wrapped(ready):",
        "    return ready",
        "",
        "",
        // A cycle pytest itself refuses to run: the walk must still end.
        "@pytest.fixture",
        "def loop_a(loop_b):",
        "    return App()",
        "",
        "",
        "@pytest.fixture",
        "def loop_b(loop_a):",
        "    return App()",
      ),
      // The review's probe: pytest runs SubApp.route, so App.route would be a wrong edge.
      "tests/test_mod.py": lines(
        "import pytest",
        "from shop.sub import SubApp",
        "",
        "",
        "@pytest.fixture",
        "def app():",
        "    return SubApp()",
        "",
        "",
        "def test_m(ready):",
        "    ready.route()",
        "",
        "",
        "def test_w(wrapped):",
        "    wrapped.route()",
      ),
      "tests/test_same.py": lines("import pytest", "from shop.app import App", "", "", "@pytest.fixture", "def app():", "    return App()", "", "", "def test_s(ready):", "    ready.route()"),
      "tests/test_plain.py": lines("def test_p(ready):", "    ready.route()", "", "", "def test_c(loop_a):", "    loop_a.route()"),
      // A name the test parametrizes overrides the fixture of that name for every fixture it takes.
      "tests/test_param.py": lines("import pytest", "", "", "@pytest.mark.parametrize('app', [1])", "def test_q(ready):", "    ready.route()"),
    });
    for (const src of ["tests/test_mod.py:test_m", "tests/test_mod.py:test_w", "tests/test_param.py:test_q"]) {
      expect(call(rows, src, "route")).toMatchObject({ dst: null, call_state: "unresolved" });
    }
    for (const src of ["tests/test_same.py:test_s", "tests/test_plain.py:test_p", "tests/test_plain.py:test_c"]) {
      expect(target(call(rows, src, "route"))).toBe("shop/app.py:App.route");
    }
    db.close();
  });

  test("a test whose class overrides a dependency of a base class's fixture with another class gets no annotation for it; the base's own test keeps it", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      ...SUB_APP,
      "tests/test_cls.py": lines(
        "import pytest",
        "from shop.app import App",
        "from shop.sub import SubApp",
        "",
        "",
        "class TestBase:",
        "    @pytest.fixture",
        "    def app(self):",
        "        return App()",
        "",
        "    @pytest.fixture",
        "    def ready(self, app):",
        "        return app",
        "",
        "    def test_b(self, ready):",
        "        ready.route()",
        "",
        "",
        "class TestSub(TestBase):",
        "    @pytest.fixture",
        "    def app(self):",
        "        return SubApp()",
        "",
        "    def test_c(self, ready):",
        "        ready.route()",
        "",
        "",
        "class TestSame(TestBase):",
        "    @pytest.fixture",
        "    def app(self):",
        "        return App()",
        "",
        "    def test_s(self, ready):",
        "        ready.route()",
      ),
    });
    expect(call(rows, "tests/test_cls.py:TestSub.test_c", "route")).toMatchObject({ dst: null, call_state: "unresolved" });
    for (const src of ["TestBase.test_b", "TestSame.test_s"]) expect(target(call(rows, `tests/test_cls.py:${src}`, "route"))).toBe("shop/app.py:App.route");
    db.close();
  });

  test("an import pyright does not resolve to the fixture's class types nothing: the parameter is left as it was", async () => {
    // `kit` holds no `__init__.py`, so the class's import name is `app`: the conftest.py beside
    // `kit` reaches it as `kit.app`, but the import appended to the test's copy names the repo's
    // top `app.py`, another class. That import does not resolve to the fixture's class, so the
    // parameter is not annotated, and the call is not given to the other class.
    const { db, rows } = await typeBased({
      "app.py": lines("class App:", "    def route(self):", "        return 1"),
      "lib/kit/app.py": lines("class App:", "    def route(self):", "        return 1"),
      "lib/conftest.py": lines("import pytest", "from kit.app import App", "", "", "@pytest.fixture", "def app():", "    return App()"),
      "lib/test_x.py": lines("def test_x(app):", "    app.route()"),
    });
    expect(call(rows, "lib/test_x.py:test_x", "route")).toMatchObject({ dst: null, call_state: "unresolved" });
    db.close();
  });

  test("no file on disk changes; a file whose inference depends on no overlaid file gets pyright's own answer, and a subclass in another file gets the overlay's types", async () => {
    const shared = {
      ...SHOP,
      "shop/use.py": lines("from shop.app import App", "", "", "def build():", "    return App().route()"),
      "tests/test_plain.py": lines("from shop.app import App", "from shop.use import build", "", "", "def test_plain():", "    build()", "    App().route()", "    App().test_client().get()", "    missing()"),
    };
    const fixtures = {
      "tests/conftest.py": lines("import pytest", "from shop.app import App", "", "", "@pytest.fixture", "def app():", "    return App()"),
      "tests/test_x.py": lines("def test_x(app):", "    app.route()"),
      // An autouse fixture method keeps the fixture on `self`; a subclass in another file reads it there.
      "tests/test_base.py": lines("import pytest", "", "", "class TestBase:", "    @pytest.fixture(autouse=True)", "    def setup(self, app):", "        self.app = app"),
      "tests/test_more.py": lines("from tests.test_base import TestBase", "", "", "class TestMore(TestBase):", "    def test_two(self):", "        self.app.route()"),
    };
    const { db, rows } = await typeBased({ ...shared, ...fixtures });
    const onDisk = snapshot(project);
    const plainWith = rows.filter((r) => r.src.startsWith("tests/test_plain.py") || r.src.startsWith("shop/"));
    expect(target(call(rows, "tests/test_x.py:test_x", "route"))).toBe("shop/app.py:App.route");
    // test_more.py has no fixture parameter, but it subclasses an overlaid file's class: pyright infers `self.app` from the copy.
    expect(target(call(rows, "tests/test_more.py:TestMore.test_two", "route"))).toBe("shop/app.py:App.route");
    db.close();
    // The commit's files are as they were, and the working tree is clean.
    for (const [file, text] of Object.entries({ ...shared, ...fixtures })) expect(onDisk.get(file)).toBe(text);
    expect(git(project, "status", "--porcelain")).toBe("");

    // The same repo with no fixture: the module overlays nothing, so these are pyright's own answers.
    rmSync(project, { recursive: true, force: true });
    mkdirSync(project);
    git(project, "init", "-q", "-b", "main");
    const alone = await typeBased(shared);
    expect(plainWith).toEqual(alone.rows.filter((r) => r.src.startsWith("tests/test_plain.py") || r.src.startsWith("shop/")));
    alone.db.close();
  });
});

/** Every file of a folder, its own `.git` and `.code-graph` left out, by its path, with its text. */
function snapshot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (rel: string): void => {
    for (const name of readdirSync(path.join(root, rel))) {
      if (rel === "" && (name === ".git" || name === ".code-graph")) continue;
      const child = rel === "" ? name : `${rel}/${name}`;
      if (statSync(path.join(root, child)).isDirectory()) walk(child);
      else out.set(child, readFileSync(path.join(root, child), "utf8"));
    }
  };
  walk("");
  return out;
}

describe("the fixture module's parts", () => {
  test("pytest's default discovery: test_*.py, *_test.py and conftest.py", () => {
    expect(["tests/test_a.py", "a_test.py", "deep/conftest.py"].every(isTestFile)).toBe(true);
    expect(["tests/check_a.py", "test_a.pyi", "tests/testing.py", "tests/conftest.pyi"].some(isTestFile)).toBe(false);
  });

  test("a file's import name runs up the folders that hold __init__.py", () => {
    const files = new Map([
      ["src/shop/__init__.py", ""],
      ["src/shop/app.py", ""],
      ["src/shop/web/__init__.py", ""],
      ["tests/conftest.py", ""],
    ]);
    expect(moduleOf("src/shop/app.py", files)).toBe("shop.app");
    expect(moduleOf("src/shop/web/__init__.py", files)).toBe("shop.web");
    expect(moduleOf("tests/conftest.py", files)).toBe("conftest");
  });

  test("a copy moves no line: inserted text comes before its offset, appended lines after the end", () => {
    const overlay = new Overlay("def t(app):\n    app.route()");
    overlay.insert(9, ': "_cg_t0"');
    overlay.append("from shop.app import App as _cg_t0  # code-graph fixture overlay");
    const text = overlay.render();
    expect(text).toBe('def t(app: "_cg_t0"):\n    app.route()\nfrom shop.app import App as _cg_t0  # code-graph fixture overlay\n');
    expect(text.split("\n").slice(0, 2).map((l) => l.replace(': "_cg_t0"', ""))).toEqual(["def t(app):", "    app.route()"]);
    // `route` on line 2 sits where the copy moved it, and the tail's line starts after the file's end.
    const route = "def t(app):\n    app.".length;
    expect(text.slice(overlay.toOverlay(route), overlay.toOverlay(route) + 5)).toBe("route");
    expect(text.slice(overlay.tailStart(0)).startsWith("from shop.app")).toBe(true);
  });

  test("a method resolution order is Python's C3 linearization, and none when Python raises", () => {
    // class Left(Root), class Right(Root), class D(Left, Right): D, Left, Right, Root, never Root before Right.
    expect(c3Merge([["Left", "Root"], ["Right", "Root"], ["Left", "Right"]])).toEqual(["Left", "Right", "Root"]);
    // class X(A, B) and class Y(B, A): no order for class Z(X, Y).
    expect(c3Merge([["X", "A", "B"], ["Y", "B", "A"], ["X", "Y"]])).toBeNull();
    expect(c3Merge([[]])).toEqual([]);
  });

  test("a class body's bindings are Python's binding operations, the last by place, with nested scopes left out", () => {
    const { exporting } = loadPyright(toolFolder(machinePlaces().stateDir, "pyright"));
    const { Parser, ParseOptions } = exporting("Parser");
    const { DiagnosticSink } = exporting("DiagnosticSink");
    const text = lines(
      "class C:",
      "    import os, a.b, c.d as q",
      "    from x import y, z as w",
      "    v = vv = 1",
      "    t, (u, *s) = r",
      "    an: int = 3",
      "    bare: int",
      "    k += 1",
      "    for i in r: pass",
      "    with o as m: pass",
      "    if 1:",
      "        def g(self):",
      "            inner = 1",
      "    try: pass",
      "    except E as e: pass",
      "    (h := 2)",
      "    gone = 1",
      "    del gone",
      "    [cc for cc in r]",
      "    f = lambda lam: lam",
      "    class N: pass",
      "    def g(self): pass",
    );
    const cls = new Parser().parseSourceFile(text, new ParseOptions(), new DiagnosticSink()).parserOutput.parseTree.d.statements[0];
    const bound = classBindings(cls);
    expect([...bound.keys()].sort()).toEqual(["N", "a", "an", "e", "f", "g", "h", "i", "k", "m", "os", "q", "s", "t", "u", "v", "vv", "w", "y"].sort());
    // The later def of `g` is its binding, as Python binds a name in a class body.
    expect(bound.get("g")!.start).toBe(text.lastIndexOf("def g"));
    expect(bound.get("N")!.nodeType).toBe(FIXTURE_NODE.Class);
    expect(bound.get("h")!.nodeType).toBe(FIXTURE_NODE.AssignmentExpression);
  });

  test("a class body's match captures and type alias each bind their name", () => {
    const { exporting } = loadPyright(toolFolder(machinePlaces().stateDir, "pyright"));
    const { Parser, ParseOptions } = exporting("Parser");
    const { DiagnosticSink } = exporting("DiagnosticSink");
    const text = lines(
      "class C:",
      "    type alias = int",
      "    match x:",
      "        case object() as app:",
      "            pass",
      "        case [cap, _]:",
      "            pass",
      "        case {**rest}:",
      "            pass",
      "        case _:",
      "            pass",
    );
    const cls = new Parser().parseSourceFile(text, new ParseOptions(), new DiagnosticSink()).parserOutput.parseTree.d.statements[0];
    const bound = classBindings(cls);
    // `case _:` and the `_` in `[cap, _]` bind nothing.
    expect([...bound.keys()].sort()).toEqual(["alias", "app", "cap", "rest"]);
    expect(bound.get("alias")!.nodeType).toBe(FIXTURE_NODE.TypeAlias);
    expect(bound.get("app")!.nodeType).toBe(FIXTURE_NODE.PatternAs);
    expect(bound.get("cap")!.nodeType).toBe(FIXTURE_NODE.PatternCapture);
    expect(bound.get("rest")!.nodeType).toBe(FIXTURE_NODE.PatternMappingExpandEntry);
  });

  test("the kinds of pyright's syntax tree the module reads are the ones it numbers", () => {
    const { exporting } = loadPyright(toolFolder(machinePlaces().stateDir, "pyright"));
    const { Parser, ParseOptions } = exporting("Parser");
    const { DiagnosticSink } = exporting("DiagnosticSink");
    const text = lines(
      "pytestmark = [m]",
      "@pytest.mark.parametrize(['a'], ('b', 'c'))",
      "class C:",
      "    def f(self, a=1):",
      "        lambda: 0",
      "        yield a",
      "        return f'x'",
    );
    const found = new Map<number, { d: Record<string, any> }[]>();
    const seen = new Set<number>();
    const walk = (n: { nodeType: number; d?: Record<string, any> }): void => {
      seen.add(n.nodeType);
      found.set(n.nodeType, [...(found.get(n.nodeType) ?? []), n as { d: Record<string, any> }]);
      for (const v of Object.values(n.d ?? {})) for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c === "object" && (c as { parent?: unknown }).parent === n) walk(c as typeof n);
    };
    const parse = (source: string) => new Parser().parseSourceFile(source, new ParseOptions(), new DiagnosticSink()).parserOutput.parseTree;
    const of = (kind: keyof typeof FIXTURE_NODE) => found.get(FIXTURE_NODE[kind]) ?? [];
    // The forms of `pytestmark` beyond a plain assignment, and a base written with a subscript.
    walk(parse(lines("pytestmark: list = []", "pytestmark += []", "class B(G[T]): pass")));
    expect(of("TypeAnnotation").map((n) => n.d.valueExpr.d.value)).toEqual(["pytestmark"]);
    expect(of("AugmentedAssignment").map((n) => [n.d.leftExpr.d.value, n.d.operator === ADD_EQUAL])).toEqual([["pytestmark", true]]);
    expect(of("Index").map((n) => n.d.leftExpr.d.value)).toEqual(["G"]);
    found.clear();
    walk(parse(text));
    expect(of("Decorator")).toHaveLength(1);
    expect(of("Call").map((n) => n.d.leftExpr.d.member.d.value)).toEqual(["parametrize"]);
    expect(of("MemberAccess")).toHaveLength(2);
    expect(of("Argument")).toHaveLength(2);
    expect(of("List")).toHaveLength(2);
    // The assignment, the lambda, the yield and the return each sit in one.
    expect(of("StatementList")).toHaveLength(4);
    expect(of("Assignment").map((n) => [n.d.leftExpr.d.value, n.d.rightExpr.nodeType])).toEqual([["pytestmark", FIXTURE_NODE.List]]);
    expect(of("Tuple")).toHaveLength(1);
    expect(of("StringList")).toHaveLength(4);
    expect(of("String").map((n) => n.d.value)).toEqual(["a", "b", "c"]);
    expect(of("Class").map((n) => n.d.name.d.value)).toEqual(["C"]);
    expect(of("Function").map((n) => n.d.name.d.value)).toEqual(["f"]);
    expect(of("Parameter").map((n) => [n.d.name.d.value, n.d.defaultValue !== undefined])).toEqual([
      ["self", false],
      ["a", true],
    ]);
    expect(of("Lambda")).toHaveLength(1);
    expect(of("Yield").map((n) => n.d.expr.d.value)).toEqual(["a"]);
    expect(of("Return")).toHaveLength(1);
    expect(of("Name").map((n) => n.d.value)).toEqual(expect.arrayContaining(["pytest", "pytestmark", "m"]));
    // The binding kinds the class-body walk reads.
    found.clear();
    walk(
      parse(
        lines(
          "def h(x):",
          "    import os, a.b",
          "    from m import n",
          "    for i in x: pass",
          "    with o as wi: pass",
          "    try: pass",
          "    except E as e: pass",
          "    del i",
          "    a, *b = x",
          "    yield from x",
          "    type t = int",
          "    [w := g for g in x]",
          "    match x:",
          "        case object() as p:",
          "            pass",
          "        case {**rest}:",
          "            pass",
          "        case _:",
          "            pass",
        ),
      ),
    );
    expect(of("ImportAs").map((n) => n.d.module.d.nameParts.map((p: { d: { value: string } }) => p.d.value))).toEqual([["os"], ["a", "b"]]);
    expect(of("ImportFromAs").map((n) => n.d.name.d.value)).toEqual(["n"]);
    expect(of("For").map((n) => n.d.targetExpr.d.value)).toEqual(["i"]);
    expect(of("WithItem").map((n) => n.d.target.d.value)).toEqual(["wi"]);
    expect(of("Except").map((n) => n.d.name.d.value)).toEqual(["e"]);
    expect(of("Del").map((n) => n.d.targets.map((t: { d: { value: string } }) => t.d.value))).toEqual([["i"]]);
    expect(of("Unpack").map((n) => n.d.expr.d.value)).toEqual(["b"]);
    expect(of("YieldFrom").map((n) => n.d.expr.d.value)).toEqual(["x"]);
    expect(of("TypeAlias").map((n) => n.d.name.d.value)).toEqual(["t"]);
    expect(of("Comprehension")).toHaveLength(1);
    expect(of("AssignmentExpression").map((n) => n.d.name.d.value)).toEqual(["w"]);
    expect(of("PatternAs").filter((n) => n.d.target !== undefined).map((n) => n.d.target.d.value)).toEqual(["p"]);
    expect(of("PatternMappingExpandEntry").map((n) => n.d.target.d.value)).toEqual(["rest"]);
    expect(of("PatternCapture").map((n) => n.d.isWildcard)).toEqual([true]);
    // The loops and the bracketed comprehensions the parameter rule reads around a call.
    found.clear();
    walk(parse(lines("while c: pass", "{s for s in x}", "{k: 1 for k in x}")));
    expect(of("While").map((n) => n.d.testExpr.d.value)).toEqual(["c"]);
    expect(of("Set").map((n) => n.d.items[0].nodeType)).toEqual([NODE.Comprehension]);
    expect(of("Dictionary").map((n) => n.d.items[0].nodeType)).toEqual([NODE.Comprehension]);
    // The branches the decorator reading follows to prove a body ends in a return or a raise.
    found.clear();
    walk(parse(lines("if c:", "    raise E", "elif d:", "    pass", "else:", "    pass", "try:", "    pass", "except E:", "    pass", "else:", "    pass", "finally:", "    pass")));
    type Node = { d: Record<string, any> };
    const [ifNode, elifNode] = of("If") as [Node, Node];
    expect([ifNode.d.ifSuite.d.statements.length, ifNode.d.elseSuite.nodeType, elifNode.d.elseSuite.d.statements.length]).toEqual([1, FIXTURE_NODE.If, 1]);
    expect(ifNode.d.ifSuite.d.statements[0].d.statements[0].nodeType).toBe(FIXTURE_NODE.Raise);
    const [tryNode] = of("Try") as [Node];
    expect([tryNode.d.trySuite.d.statements.length, tryNode.d.exceptClauses[0].d.exceptSuite.d.statements.length, tryNode.d.elseSuite.d.statements.length, tryNode.d.finallySuite.d.statements.length]).toEqual([1, 1, 1, 1]);
    // Every number the module holds names a kind one of these trees has.
    expect((Object.keys(FIXTURE_NODE) as (keyof typeof FIXTURE_NODE)[]).filter((kind) => !seen.has(FIXTURE_NODE[kind]))).toEqual([]);
  });
});
