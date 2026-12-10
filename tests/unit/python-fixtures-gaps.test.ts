// Three recall gaps of the fixture module (src/languages/python/README.md, "The fixture
// module"), closed while every type stays pyright's answer: an override that cannot change a
// fixture's type keeps its consumers' annotation (pytest's "Override a fixture on a test module
// level"); a fixture pyright cannot type by its value is typed by its return annotation, and a
// `yield from` by what pyright says it yields; and pytest's `python_files`, `python_classes` and
// `python_functions` are read from its config in pytest's precedence ("Changing naming conventions").
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { DEFAULT_DISCOVERY, discovers, matchesPrefixOrGlob, pytestDiscovery } from "../../src/languages/python/modules/pytest/fixtures.ts";
import { pyright } from "../../src/languages/python/tool.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(30_000);

beforeAll(installPinnedTools);

let project: string;
// A stand-in `python3` that names no package folder, then git alone: no package is installed,
// pytest included, so the module reads pytest's decorators as written.
let bin: string;
let gitOnly: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-gaps-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-gaps-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-gaps-git-")));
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

type CallRow = { src: string; dst_name: string; dst: string | null; call_state: string };

async function typeBased(files: Record<string, string>): Promise<{ db: Database; rows: CallRow[] }> {
  for (const [file, text] of Object.entries({ ".gitignore": ".code-graph/\n", ...files })) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const sha = git(project, "rev-parse", "HEAD");
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  const rows = db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, d.path || ':' || d.qualified_name AS dst, e.call_state
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' AND e.call_state IS NOT NULL ORDER BY s.path, e.line, e.dst_name`,
    )
    .all() as CallRow[];
  return { db, rows };
}

/** The resolved callee of the one call of `name` that `src` makes, or its state when it has none. */
function target(rows: CallRow[], src: string, name: string): string {
  const found = rows.filter((r) => r.src === src && r.dst_name === name);
  if (found.length !== 1) throw new Error(`${found.length} calls of ${name} in ${src}: ${JSON.stringify(rows.filter((r) => r.src === src))}`);
  return found[0]!.dst ?? found[0]!.call_state;
}

const SHOP = {
  "shop/__init__.py": "",
  "shop/app.py": lines(
    "from typing import Iterator",
    "",
    "",
    "class Settings:",
    "    pass",
    "",
    "",
    "class App:",
    "    def route(self):",
    "        return 1",
    "",
    "",
    "def apps() -> Iterator[App]:",
    "    yield App()",
  ),
  "shop/sub.py": lines("from shop.app import App, Settings", "", "", "class SubApp(App):", "    def route(self):", "        return 2", "", "", "class SubSettings(Settings):", "    pass"),
};

const APP_ROUTE = "shop/app.py:App.route";
const SUB_ROUTE = "shop/sub.py:SubApp.route";

describe("an override the fixture's type does not depend on keeps the annotation", () => {
  test("an untyped or a typed override of `settings` keeps `app(settings)`'s App, a parametrized one too; an override `ready(app)` returns, or `pick(settings)` may return, still drops it", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines(
        "import pytest",
        "from shop.app import App",
        "",
        "",
        "@pytest.fixture",
        "def settings():",
        '    return {"debug": False}',
        "",
        "",
        "@pytest.fixture",
        "def app(settings):",
        "    return App()",
        "",
        "",
        "@pytest.fixture",
        "def ready(app):",
        "    return app",
        "",
        "",
        "@pytest.fixture",
        "def pick(settings):",
        "    return settings or App()",
      ),
      "tests/test_untyped.py": lines("import pytest", "", "", "@pytest.fixture", "def settings():", '    return {"debug": True}', "", "", "def test_a(app):", "    app.route()", "", "", "def test_pa(pick):", "    pick.route()"),
      "tests/test_typed.py": lines("import pytest", "from shop.sub import SubSettings", "", "", "@pytest.fixture", "def settings():", "    return SubSettings()", "", "", "def test_t(app):", "    app.route()", "", "", "def test_pt(pick):", "    pick.route()"),
      "tests/test_param.py": lines(
        "import pytest",
        "",
        "",
        "@pytest.mark.parametrize('settings', [1])",
        "def test_p(app):",
        "    app.route()",
        "",
        "",
        "@pytest.mark.parametrize('app', [1])",
        "def test_q(ready):",
        "    ready.route()",
      ),
      "tests/test_sub.py": lines("import pytest", "from shop.sub import SubApp", "", "", "@pytest.fixture", "def app():", "    return SubApp()", "", "", "def test_r(ready):", "    ready.route()"),
    });
    for (const src of ["tests/test_untyped.py:test_a", "tests/test_typed.py:test_t", "tests/test_param.py:test_p"]) expect(target(rows, src, "route")).toBe(APP_ROUTE);
    // pytest runs SubApp.route through `ready`, and a parametrized `app` is no App at all.
    expect(target(rows, "tests/test_sub.py:test_r", "route")).toBe("unresolved");
    expect(target(rows, "tests/test_param.py:test_q", "route")).toBe("unresolved");
    // `settings or App()` holds the override itself when it is truthy: pyright gives it no one class with `settings: object`.
    expect(target(rows, "tests/test_untyped.py:test_pa", "route")).toBe("unresolved");
    expect(target(rows, "tests/test_typed.py:test_pt", "route")).toBe("unresolved");
    db.close();
  });

  test("an override in a subclass keeps a base's fixture that ignores it, and drops one whose value is the override", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/test_cls.py": lines(
        "import pytest",
        "from shop.app import App",
        "from shop.sub import SubApp",
        "",
        "",
        "class TestBase:",
        "    @pytest.fixture",
        "    def made(self):",
        "        return App()",
        "",
        "    @pytest.fixture",
        "    def fresh(self, made):",
        "        return App()",
        "",
        "    @pytest.fixture",
        "    def passed(self, made):",
        "        return made",
        "",
        "",
        "class TestSub(TestBase):",
        "    @pytest.fixture",
        "    def made(self):",
        "        return SubApp()",
        "",
        "    def test_f(self, fresh):",
        "        fresh.route()",
        "",
        "    def test_p(self, passed):",
        "        passed.route()",
      ),
    });
    expect(target(rows, "tests/test_cls.py:TestSub.test_f", "route")).toBe(APP_ROUTE);
    expect(target(rows, "tests/test_cls.py:TestSub.test_p", "route")).toBe("unresolved");
    db.close();
  });

  test("a fixture with more than one value-bearing return is never independent of an override; a return in a nested def does not count", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines(
        "import pytest",
        "from shop.app import App",
        "from shop.sub import SubApp",
        "",
        "",
        "@pytest.fixture",
        "def config():",
        "    return {}",
        "",
        "",
        "@pytest.fixture",
        "def app(config):",
        "    if config.get('sub'):",
        "        return SubApp()",
        "    return App()",
        "",
        "",
        "@pytest.fixture",
        "def made(config):",
        "    def helper():",
        "        return SubApp()",
        "    return App()",
        "",
        "",
        "@pytest.fixture",
        "def gen(config):",
        "    if config.get('sub'):",
        "        yield SubApp()",
        "        return",
        "    yield App()",
      ),
      "tests/test_mod.py": lines(
        "import pytest",
        "",
        "",
        "@pytest.fixture",
        "def config():",
        "    return {'sub': True}",
        "",
        "",
        "def test_m(app):",
        "    app.route()",
        "",
        "",
        "def test_n(made):",
        "    made.route()",
        "",
        "",
        "def test_g(gen):",
        "    gen.route()",
      ),
      "tests/test_plain.py": lines("def test_p(app):", "    app.route()"),
    });
    // pytest runs SubApp.route: the earlier `return SubApp()` is taken with the override.
    expect(target(rows, "tests/test_mod.py:test_m", "route")).toBe("unresolved");
    expect(target(rows, "tests/test_mod.py:test_g", "route")).toBe("unresolved");
    // `helper`'s return is not `made`'s own, so `made` has one value and keeps App.
    expect(target(rows, "tests/test_mod.py:test_n", "route")).toBe(APP_ROUTE);
    // With no override, `app`'s two paths still give two classes, so it is not typed at all.
    expect(target(rows, "tests/test_plain.py:test_p", "route")).toBe("unresolved");
    db.close();
  });
});

describe("a fixture is typed only when every value it returns or yields is one class", () => {
  test("a fixture returning SubApp() on one path and App() on another gives no annotation; one whose every return is App() keeps App; nested defs, lambdas, classes and bare returns do not count", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines(
        "import factory_kit",
        "import pytest",
        "from shop.app import App",
        "from shop.sub import SubApp",
        "",
        "FLAG = True",
        "",
        "",
        "@pytest.fixture",
        "def mixed():",
        "    if FLAG:",
        "        return SubApp()",
        "    return App()",
        "",
        "",
        "@pytest.fixture",
        "def same():",
        "    if FLAG:",
        "        return App()",
        "    built = App()",
        "    return built",
        "",
        "",
        "@pytest.fixture",
        "def nested():",
        "    def helper():",
        "        return SubApp()",
        "    make = lambda: SubApp()",
        "    class Local:",
        "        def get(self):",
        "            return SubApp()",
        "    return App()",
        "",
        "",
        "@pytest.fixture",
        "def gen():",
        "    if FLAG:",
        "        yield App()",
        "        return",
        "    yield App()",
        "",
        "",
        "@pytest.fixture",
        "def mixedgen():",
        "    if FLAG:",
        "        yield SubApp()",
        "        return",
        "    yield App()",
        "",
        "",
        // One value pyright cannot type leaves the fixture untyped, and its annotation is not read.
        "@pytest.fixture",
        "def partly() -> App:",
        "    if FLAG:",
        "        return factory_kit.make()",
        "    return App()",
        "",
        "",
        "@pytest.fixture",
        "def declared() -> App:",
        "    if FLAG:",
        "        return factory_kit.make()",
        "    return factory_kit.other()",
        "",
        "",
        "@pytest.fixture",
        "def fromboth():",
        "    if FLAG:",
        "        yield from [App()]",
        "        return",
        "    yield App()",
      ),
      "tests/test_all.py": lines(...["mixed", "same", "nested", "gen", "mixedgen", "partly", "declared", "fromboth"].flatMap((name) => [`def test_${name}(${name}):`, `    ${name}.route()`, "", ""])),
    });
    expect(target(rows, "tests/test_all.py:test_mixed", "route")).toBe("unresolved");
    expect(target(rows, "tests/test_all.py:test_same", "route")).toBe(APP_ROUTE);
    expect(target(rows, "tests/test_all.py:test_nested", "route")).toBe(APP_ROUTE);
    expect(target(rows, "tests/test_all.py:test_gen", "route")).toBe(APP_ROUTE);
    expect(target(rows, "tests/test_all.py:test_mixedgen", "route")).toBe("unresolved");
    expect(target(rows, "tests/test_all.py:test_partly", "route")).toBe("unresolved");
    expect(target(rows, "tests/test_all.py:test_declared", "route")).toBe("unresolved");
    expect(target(rows, "tests/test_all.py:test_fromboth", "route")).toBe(APP_ROUTE);
    db.close();
  });
});

describe("a generator fixture's `return X` is no value pytest passes", () => {
  test("`yield App()` then `return SubApp()` types the fixture's consumers as App; a plain fixture's returns still all count", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines(
        "import pytest",
        "from shop.app import App",
        "from shop.sub import SubApp",
        "",
        "",
        "@pytest.fixture",
        "def genreturn():",
        "    yield App()",
        "    return SubApp()",
        "",
        "",
        "@pytest.fixture",
        "def fromreturn():",
        "    yield from [App()]",
        "    return SubApp()",
      ),
      "tests/test_all.py": lines(...["genreturn", "fromreturn"].flatMap((name) => [`def test_${name}(${name}):`, `    ${name}.route()`, "", ""])),
    });
    expect(target(rows, "tests/test_all.py:test_genreturn", "route")).toBe(APP_ROUTE);
    expect(target(rows, "tests/test_all.py:test_fromreturn", "route")).toBe(APP_ROUTE);
    db.close();
  });
});

describe("a fixture's declared type and `yield from`", () => {
  test("a fixture pyright cannot type by its value is typed by `-> App`, `-> Iterator[App]`, `-> Generator[App, ...]` or `-> AsyncIterator[App]`; `-> Optional[App]` is not, and the value's class comes first", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines(
        "from collections.abc import AsyncIterator, Generator, Iterator",
        "from typing import Optional",
        "import factory_kit",
        "import pytest",
        "from shop.app import App",
        "from shop.sub import SubApp",
        "",
        "",
        "@pytest.fixture",
        "def plain() -> App:",
        "    return factory_kit.make()",
        "",
        "",
        "@pytest.fixture",
        "def gen() -> Iterator[App]:",
        "    yield factory_kit.make()",
        "",
        "",
        "@pytest.fixture",
        "def full() -> Generator[App, None, None]:",
        "    built = factory_kit.make()",
        "    yield built",
        "",
        "",
        "@pytest.fixture",
        "async def agen() -> AsyncIterator[App]:",
        "    yield factory_kit.make()",
        "",
        "",
        "@pytest.fixture",
        "def maybe() -> Optional[App]:",
        "    return factory_kit.make()",
        "",
        "",
        "@pytest.fixture",
        "def sub() -> App:",
        "    return SubApp()",
        "",
        "",
        // Typed by its annotation, a fixture's type depends on no parameter.
        "@pytest.fixture",
        "def wrapped(plain) -> App:",
        "    return factory_kit.wrap(plain)",
      ),
      "tests/test_decl.py": lines(...["plain", "gen", "full", "maybe", "sub"].flatMap((name) => [`def test_${name}(${name}):`, `    ${name}.route()`, "", ""]), "async def test_agen(agen):", "    agen.route()"),
      "tests/test_wrap.py": lines("import pytest", "from shop.sub import SubApp", "", "", "@pytest.fixture", "def plain():", "    return SubApp()", "", "", "def test_wrapped(wrapped):", "    wrapped.route()"),
    });
    for (const name of ["plain", "gen", "full", "agen"]) expect(target(rows, `tests/test_decl.py:test_${name}`, "route")).toBe(APP_ROUTE);
    expect(target(rows, "tests/test_decl.py:test_maybe", "route")).toBe("unresolved");
    expect(target(rows, "tests/test_decl.py:test_sub", "route")).toBe(SUB_ROUTE);
    expect(target(rows, "tests/test_wrap.py:test_wrapped", "route")).toBe(APP_ROUTE);
    db.close();
  });

  test("a `yield from` fixture is typed by what pyright says it yields, or not at all, its annotation not read", async () => {
    const { db, rows } = await typeBased({
      ...SHOP,
      "tests/conftest.py": lines(
        "from collections.abc import Iterator",
        "import factory_kit",
        "import pytest",
        "from shop.app import App, apps",
        "",
        "",
        "@pytest.fixture",
        "def delegated():",
        "    yield from apps()",
        "",
        "",
        "@pytest.fixture",
        "def listed():",
        "    items = [App()]",
        "    yield from items",
        "",
        "",
        "@pytest.fixture",
        "def unknown() -> Iterator[App]:",
        "    yield from factory_kit.many()",
      ),
      "tests/test_from.py": lines(...["delegated", "listed", "unknown"].flatMap((name) => [`def test_${name}(${name}):`, `    ${name}.route()`, "", ""])),
    });
    expect(target(rows, "tests/test_from.py:test_delegated", "route")).toBe(APP_ROUTE);
    expect(target(rows, "tests/test_from.py:test_listed", "route")).toBe(APP_ROUTE);
    expect(target(rows, "tests/test_from.py:test_unknown", "route")).toBe("unresolved");
    db.close();
  });
});

describe("pytest's discovery settings", () => {
  const CHECKS = {
    ...SHOP,
    "tests/conftest.py": lines("import pytest", "from shop.app import App", "", "", "@pytest.fixture", "def app():", "    return App()"),
    "tests/check_a.py": lines(
      "def check_one(app):",
      "    app.route()",
      "",
      "",
      "def test_one(app):",
      "    app.route()",
      "",
      "",
      "class Suite:",
      "    def check_two(self, app):",
      "        app.route()",
      "",
      "",
      "class TestOld:",
      "    def check_three(self, app):",
      "        app.route()",
    ),
    "tests/test_b.py": lines("def test_b(app):", "    app.route()"),
  };

  /** Each test's call of `route`, by its source, as the graph resolves it. */
  const routes = (rows: CallRow[]) =>
    Object.fromEntries(["tests/check_a.py:check_one", "tests/check_a.py:test_one", "tests/check_a.py:Suite.check_two", "tests/check_a.py:TestOld.check_three", "tests/test_b.py:test_b"].map((src) => [src, target(rows, src, "route")]));

  const configured = {
    "tests/check_a.py:check_one": APP_ROUTE,
    "tests/check_a.py:test_one": "unresolved",
    "tests/check_a.py:Suite.check_two": APP_ROUTE,
    "tests/check_a.py:TestOld.check_three": "unresolved",
    "tests/test_b.py:test_b": "unresolved",
  };

  test("pytest.ini's settings make check_*.py, Suite and check the tests, over a pyproject.toml that says otherwise", async () => {
    const { db, rows } = await typeBased({
      ...CHECKS,
      "pytest.ini": lines("[pytest]", "python_files = check_*.py", "python_classes = Suite", "python_functions = check"),
      "pyproject.toml": lines("[tool.pytest.ini_options]", 'python_files = ["test_*.py"]'),
    });
    expect(routes(rows)).toEqual(configured);
    db.close();
  });

  test("pyproject.toml's [tool.pytest.ini_options] gives them when no pytest.ini is there; with no config the defaults hold", async () => {
    const withToml = await typeBased({
      ...CHECKS,
      "pyproject.toml": lines("[tool.pytest.ini_options]", 'python_files = ["check_*.py"]', 'python_classes = "Suite"', 'python_functions = ["check"]'),
    });
    expect(routes(withToml.rows)).toEqual(configured);
    withToml.db.close();
    rmSync(path.join(project, ".git"), { recursive: true, force: true });
    rmSync(path.join(project, "pyproject.toml"));
    git(project, "init", "-q", "-b", "main");
    const plain = await typeBased(CHECKS);
    expect(routes(plain.rows)).toEqual({
      // check_a.py is no test file by default, so none of its defs is a test.
      "tests/check_a.py:check_one": "unresolved",
      "tests/check_a.py:test_one": "unresolved",
      "tests/check_a.py:Suite.check_two": "unresolved",
      "tests/check_a.py:TestOld.check_three": "unresolved",
      "tests/test_b.py:test_b": APP_ROUTE,
    });
    plain.db.close();
  });

  test("the config is read in pytest's precedence, its values split as pytest splits them, and matched as pytest matches them", () => {
    const ini = (text: string) => new Map([["pytest.ini", text]]);
    // An empty pytest.ini still wins: pytest takes it as the config, with the defaults.
    expect(pytestDiscovery(new Map([["pytest.ini", ""], ["tox.ini", lines("[pytest]", "python_files = a_*.py")]]))).toEqual(DEFAULT_DISCOVERY);
    // A tox.ini or a pyproject.toml with no pytest section is passed over.
    expect(pytestDiscovery(new Map([["pyproject.toml", lines("[tool.black]", "x = 1")], ["tox.ini", lines("[tox]", "", "[pytest]", "python_files = a_*.py")]])).files).toEqual(["a_*.py"]);
    expect(pytestDiscovery(new Map([["tox.ini", lines("[tox]")], ["setup.cfg", lines("[tool:pytest]", "python_functions: verify")]])).functions).toEqual(["verify"]);
    expect(pytestDiscovery(new Map([["pyproject.toml", "not = [toml"]]))).toEqual(DEFAULT_DISCOVERY);
    // A value continues on indented lines, a comment line is skipped, and quotes keep a space.
    const read = pytestDiscovery(ini(lines("[pytest]", "python_files =", "    check_*.py", "# a note", '    "my tests/*.py"', "python_classes = Suite *Case")));
    expect(read).toEqual({ files: ["check_*.py", "my tests/*.py"], classes: ["Suite", "*Case"], functions: ["test"] });
    // A glob with no `/` matches the file's name; one with a `/` its path, folders above allowed.
    expect(discovers("deep/tests/check_x.py", read)).toBe(true);
    expect(discovers("pkg/my tests/x.py", read)).toBe(true);
    expect(discovers("deep/tests/test_x.py", read)).toBe(false);
    expect(discovers("deep/conftest.py", read)).toBe(true);
    expect(discovers("check_x.pyi", read)).toBe(false);
    expect(discovers("a/b/x_[1].py", { ...read, files: ["x_[0-9].py"] })).toBe(false);
    expect(discovers("a/b/x_1.py", { ...read, files: ["x_[0-9].py"] })).toBe(true);
    expect(discovers("a/b/x_a.py", { ...read, files: ["x_[!0-9].py"] })).toBe(true);
    // A class or function option is a prefix, or a glob when it holds a glob character.
    expect(matchesPrefixOrGlob("SuiteOfThings", ["Suite"])).toBe(true);
    expect(matchesPrefixOrGlob("LoginCase", ["Suite", "*Case"])).toBe(true);
    expect(matchesPrefixOrGlob("LoginCases", ["*Case"])).toBe(false);
    expect(matchesPrefixOrGlob("TestX", [])).toBe(false);
  });

  test("pyright reads pytest's config files at the repo's top alone", () => {
    for (const file of ["pytest.ini", ".pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg"]) expect(pyright.reads!(file)).toBe(true);
    for (const file of ["sub/pytest.ini", "sub/tox.ini", "sub/setup.cfg"]) expect(pyright.reads!(file)).toBe(false);
  });
});
