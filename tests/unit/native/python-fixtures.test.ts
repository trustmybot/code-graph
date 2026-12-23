// The pytest fixture module on Pyrefly (rust/tools/src/pytest_fixtures.rs; docs/RUST_MIGRATION.md,
// "Step 5: Python's modules on Pyrefly"), the cases of the deleted TypeScript module's tests
// (tests/unit/python-fixtures*.test.ts before the delete) rewritten for the Rust build: a call on a
// parameter pytest fills with a fixture, which Pyrefly alone leaves unresolved, is answered by the
// fixture pytest's lookup finds, at each step of its order (the class, the module, the conftest.py
// of the folder and of each folder above, the plugins), typed by its annotation or by what it
// returns or yields; any other call the first run left unresolved in a body the second run checks
// again takes the second run's answer; a parameter pytest does not fill stays unresolved. Every answer comes from a
// real `pyrefly`: these tests fail, never skip, without one.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createRequire } from "node:module";
import type { ToolAnswer, ToolCall, ToolNode } from "../../../src/languages/contract.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { ensureNativeAddon, lines } from "./parity.ts";
import { pyrefly } from "./pyrefly-tool.ts";

setDefaultTimeout(300_000);

type Input = { files: [string, string][]; reads: Record<string, string>; nodes: ToolNode[]; calls: ToolCall[] };
type PyreflyAddon = { pyreflyAnswer(input: string, program: string, stateDir: string): string };

/** The input the build hands Pyrefly for the repo: each Python file, its nodes and calls. */
function toolInput(repo: Record<string, string>): Input {
  const nodes: ToolNode[] = [];
  const calls: ToolCall[] = [];
  const files: [string, string][] = [];
  for (const [file, text] of Object.entries(repo)) {
    if (!file.endsWith(".py")) continue;
    files.push([file, text]);
    const { symbols, edges } = extractFileNative("python", file, text);
    for (const s of symbols) {
      if (s.kind !== "file" && s.kind !== "field" && s.unnamed !== 1) nodes.push({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line });
    }
    for (const e of edges) if (e.call === 1 && e.pos !== undefined) calls.push({ path: file, pos: e.pos, name: e.dst_name });
  }
  return { files, reads: repo, nodes, calls };
}

const KINDS = ["ClassApp", "ModuleApp", "ConftestApp", "OuterApp", "InnerApp", "PluginApp", "NamedApp"];

/** The repo: shop's classes, and tests that take them from fixtures at each step of pytest's lookup. */
const SHOP: Record<string, string> = {
  "shop/__init__.py": "",
  "shop/app.py": lines(
    "class Client:",
    "    def get(self, path):",
    "        return path",
    "",
    "",
    "class App:",
    "    def route(self, path):",
    "        return path",
    "",
    '    def test_client(self) -> "Client":',
    "        return Client()",
  ),
  // One class per lookup step, each with its own `which`, so the node answered names the step.
  "shop/kinds.py": KINDS.map((k) => lines(`class ${k}:`, "    def which(self):", "        return 1", "", "")).join(""),
  "shop/plugin.py": lines("import pytest", "from shop.kinds import PluginApp", "", "", "@pytest.fixture", "def plugged():", "    return PluginApp()"),
  "conftest.py": lines("import pytest", "from shop.kinds import OuterApp", "", "pytest_plugins = ['shop.plugin']", "", "", "@pytest.fixture", "def outer():", "    return OuterApp()"),
  "tests/conftest.py": lines(
    "import pytest",
    "from shop.app import App",
    "from shop.kinds import ConftestApp, InnerApp",
    "",
    "",
    "@pytest.fixture",
    "def app() -> App:",
    "    return make_app()",
    "",
    "",
    "@pytest.fixture",
    "def client(app):",
    "    return app.test_client()",
    "",
    "",
    "@pytest.fixture",
    "def kind():",
    "    return ConftestApp()",
    "",
    "",
    "@pytest.fixture",
    "def inner():",
    "    return ConftestApp()",
  ),
  "tests/sub/conftest.py": lines("import pytest", "from shop.kinds import InnerApp", "", "", "@pytest.fixture", "def inner():", "    yield InnerApp()"),
  "tests/sub/test_inner.py": lines("def test_inner(inner, outer):", "    inner.which()", "    outer.which()"),
  "tests/test_order.py": lines(
    "import pytest",
    "from shop.kinds import ClassApp, ModuleApp, NamedApp",
    "",
    "",
    "@pytest.fixture",
    "def kind():",
    "    k = ModuleApp()",
    "    return k",
    "",
    "",
    '@pytest.fixture(name="named")',
    "def _named_fixture():",
    "    yield NamedApp()",
    "",
    "",
    "def test_module(kind, named, plugged):",
    "    kind.which()",
    "    named.which()",
    "    plugged.which()",
    "",
    "",
    "class TestInClass:",
    "    @pytest.fixture",
    "    def kind(self):",
    "        return ClassApp()",
    "",
    "    def test_class(self, kind):",
    "        kind.which()",
  ),
  "tests/test_conftest.py": lines(
    "import pytest",
    "",
    "",
    "def build():",
    "    return 1",
    "",
    "",
    "@pytest.fixture",
    "def maker():",
    "    return build",
    "",
    "",
    "def test_conftest(app, client, kind, maker):",
    '    app.route("/")',
    '    client.get("/")',
    "    kind.which()",
    "    maker()",
    "",
    "",
    "def test_not_filled(app=None):",
    '    app.route("/")',
  ),
  // Not a test file: pytest fills no parameter here.
  "tests/check_app.py": lines("def check(app):", '    app.route("/")'),
};

describe("a call on a fixture parameter resolves by the fixture pytest's lookup finds", () => {
  let input: Input;
  let answers: ToolAnswer[];
  beforeAll(() => {
    ensureNativeAddon();
    input = toolInput(SHOP);
    const addon = createRequire(import.meta.url)(nativeAddonPath()) as PyreflyAddon;
    const out = JSON.parse(addon.pyreflyAnswer(JSON.stringify(input), pyrefly(), process.env.CODE_GRAPH_STATE_DIR!)) as { answers: ToolAnswer[] } | { unavailable: string };
    if ("unavailable" in out) throw new Error(out.unavailable);
    answers = out.answers;
    expect(answers).toHaveLength(input.calls.length);
  });

  /** The nodes each call of `name` in `file` resolves to, as `file:name@line`, in the order written; "unresolved" for one that does not. */
  const targets = (file: string, name: string): string[] =>
    input.calls.flatMap((c, i) => {
      if (c.path !== file || c.name !== name) return [];
      const a = answers[i]!;
      if (!("nodes" in a)) return ["state" in a ? a.state : "no call"];
      return [a.nodes.map((n) => `${input.nodes[n]!.path}:${input.nodes[n]!.name}@${input.nodes[n]!.start}`).join(" ")];
    });
  /** The node of the `which` of a class of shop/kinds.py. */
  const which = (kind: string): string => `shop/kinds.py:which@${KINDS.indexOf(kind) * 5 + 2}`;

  test("a conftest.py fixture typed by its return annotation: Pyrefly answers the call on it", () => {
    expect(targets("tests/test_conftest.py", "route")).toEqual(["shop/app.py:route@7", "unresolved"]);
  });

  test("a parameter pytest does not fill stays unresolved: one with a default, one outside a test file", () => {
    expect(targets("tests/test_conftest.py", "route")[1]).toBe("unresolved");
    expect(targets("tests/check_app.py", "route")).toEqual(["unresolved"]);
  });

  test("a fixture that takes a fixture: typed by what it returns, and its own call resolves", () => {
    expect(targets("tests/test_conftest.py", "get")).toEqual(["shop/app.py:get@2"]);
    expect(targets("tests/conftest.py", "test_client")).toEqual(["shop/app.py:test_client@10"]);
  });

  test("the class's fixture shadows the module's, and the module's shadows the conftest.py's", () => {
    expect(targets("tests/test_order.py", "which")[0]).toBe(which("ModuleApp"));
    expect(targets("tests/test_order.py", "which")[3]).toBe(which("ClassApp"));
    expect(targets("tests/test_conftest.py", "which")).toEqual([which("ConftestApp")]);
  });

  test("the nearest conftest.py shadows one above it, and a conftest.py above the folder is read", () => {
    expect(targets("tests/sub/test_inner.py", "which")).toEqual([which("InnerApp"), which("OuterApp")]);
  });

  test("a fixture named by name=, typed by what it yields, and a plugin's fixture, from pytest_plugins", () => {
    expect(targets("tests/test_order.py", "which").slice(1, 3)).toEqual([which("NamedApp"), which("PluginApp")]);
  });

  test("a called fixture parameter resolves to the def the fixture returns", () => {
    expect(targets("tests/test_conftest.py", "maker")).toEqual(["tests/test_conftest.py:build@4"]);
  });
});

describe("the second run's answers in the bodies it checks again", () => {
  // Pyrefly names a module by the search path its settings give: with none, it would name shop/app.py `app`, which the overlay's import cannot find.
  const HELD: Record<string, string> = {
    "pyrefly.toml": 'search-path = ["."]\n',
    "shop/__init__.py": "",
    "shop/app.py": lines("class Client:", "    def get(self, path):", "        return path"),
    "tests/conftest.py": lines("import pytest", "from shop.app import Client", "", "", "@pytest.fixture", "def client() -> Client:", "    return Client()"),
    // A call on a value the typed parameter gives, in the body the second run checks again; and one in a def pytest does not fill.
    "tests/test_held.py": lines("def test_held(client):", '    client.get("/")', "    held = client", '    held.get("/x")', "", "", "def helper(c):", "    held = c", '    held.get("/y")'),
  };

  test("any call the first run left unresolved in a body the second run checks again takes its answer; a body it does not check stays unresolved", () => {
    ensureNativeAddon();
    const input = toolInput(HELD);
    const addon = createRequire(import.meta.url)(nativeAddonPath()) as PyreflyAddon;
    const out = JSON.parse(addon.pyreflyAnswer(JSON.stringify(input), pyrefly(), process.env.CODE_GRAPH_STATE_DIR!)) as { answers: ToolAnswer[] } | { unavailable: string };
    if ("unavailable" in out) throw new Error(out.unavailable);
    const got = input.calls.flatMap((c, i) => {
      if (c.path !== "tests/test_held.py" || c.name !== "get") return [];
      const a = out.answers[i]!;
      return "nodes" in a ? [a.nodes.map((n) => `${input.nodes[n]!.path}:${input.nodes[n]!.name}@${input.nodes[n]!.start}`).join(" ")] : ["state" in a ? a.state : "no call"];
    });
    expect(got).toEqual(["shop/app.py:get@2", "shop/app.py:get@2", "unresolved"]);
  });

  test("a repo with no Pyrefly settings file gets its fixture answers from the second run", () => {
    ensureNativeAddon();
    const { "pyrefly.toml": _settings, ...repo } = HELD;
    // `held.get` is answered only by Pyrefly's second run: the class-method fallback reads the parameter's own calls.
    const input = toolInput(repo);
    const addon = createRequire(import.meta.url)(nativeAddonPath()) as PyreflyAddon;
    const out = JSON.parse(addon.pyreflyAnswer(JSON.stringify(input), pyrefly(), process.env.CODE_GRAPH_STATE_DIR!)) as { answers: ToolAnswer[] } | { unavailable: string };
    if ("unavailable" in out) throw new Error(out.unavailable);
    const got = input.calls.flatMap((c, i) => {
      if (c.path !== "tests/test_held.py" || c.name !== "get") return [];
      const a = out.answers[i]!;
      return "nodes" in a ? [a.nodes.map((n) => `${input.nodes[n]!.path}:${input.nodes[n]!.name}@${input.nodes[n]!.start}`).join(" ")] : ["state" in a ? a.state : "no call"];
    });
    expect(got).toEqual(["shop/app.py:get@2", "shop/app.py:get@2", "unresolved"]);
  });
});

describe("a fixture parameter in the defs nested in a test, and a fixture only Pyrefly types", () => {
  const NESTED: Record<string, string> = {
    "shop/__init__.py": "",
    "shop/app.py": lines("class App:", "    def route(self, path):", "        return path", "", "    def run(self):", "        return 1", "", "", "class Maker:", "    def make(self):", "        apps = [App()]", "        return apps[0]"),
    "tests/conftest.py": lines("import pytest", "from shop.app import Maker", "", "", "@pytest.fixture", "def plain():", "    for made in [Maker().make()]:", "        made.run()", "        return made"),
    "tests/test_nested.py": lines(
      "def test_nested(plain):",
      '    @plain.route("/")',
      "    def index():",
      "        return plain.run()",
      "",
      "    def own(plain):",
      "        return plain.run()",
      "",
      "    return lambda: plain.run()",
    ),
  };

  test("a decorator, a nested def and a lambda see the test's parameter; a nested def's own parameter of that name does not", () => {
    ensureNativeAddon();
    const input = toolInput(NESTED);
    const addon = createRequire(import.meta.url)(nativeAddonPath()) as PyreflyAddon;
    const out = JSON.parse(addon.pyreflyAnswer(JSON.stringify(input), pyrefly(), process.env.CODE_GRAPH_STATE_DIR!)) as { answers: ToolAnswer[] } | { unavailable: string };
    if ("unavailable" in out) throw new Error(out.unavailable);
    const got = input.calls.flatMap((c, i) => {
      if (c.path !== "tests/test_nested.py") return [];
      const a = out.answers[i]!;
      return [`${c.name} ${"nodes" in a ? a.nodes.map((n) => `${input.nodes[n]!.name}@${input.nodes[n]!.start}`).join(" ") : "state" in a ? a.state : "no call"}`];
    });
    expect(got).toEqual(["route route@2", "run run@5", "run unresolved", "run run@5"]);
  });
});

/** Every call of these names in the repo's files, as `file:name` and what `pyrefly`'s answers give it: each node as `file:name@line`, or the answer's state. */
function callsOf(repo: Record<string, string>, ...names: string[]): string[] {
  ensureNativeAddon();
  const input = toolInput(repo);
  const addon = createRequire(import.meta.url)(nativeAddonPath()) as PyreflyAddon;
  const out = JSON.parse(addon.pyreflyAnswer(JSON.stringify(input), pyrefly(), process.env.CODE_GRAPH_STATE_DIR!)) as { answers: ToolAnswer[] } | { unavailable: string };
  if ("unavailable" in out) throw new Error(out.unavailable);
  return input.calls.flatMap((c, i) => {
    if (!names.includes(c.name)) return [];
    const a = out.answers[i]!;
    return [`${c.path}:${c.name} ${"nodes" in a ? a.nodes.map((n) => `${input.nodes[n]!.path}:${input.nodes[n]!.name}@${input.nodes[n]!.start}`).join(" ") : "state" in a ? a.state : "no call"}`];
  });
}

describe("a setup.py with multi-byte text after its pytest11 entry points", () => {
  test("the repo keeps its Pyrefly answers, the plugin's fixture among them", () => {
    // 400 two-byte letters, at each offset one can start at.
    for (const pad of ["", " "]) {
      const repo = {
        "setup.py": `from setuptools import setup\nsetup(entry_points={'pytest11': ['x = shop.plugin']},${pad} author='${"é".repeat(400)}')\n`,
        "shop/__init__.py": "",
        "shop/app.py": lines("class App:", "    def route(self):", "        return 1", "", "", "def run():", "    App().route()"),
        "shop/plugin.py": lines("import pytest", "from shop.app import App", "", "", "@pytest.fixture", "def app():", "    return App()"),
        "tests/test_a.py": lines("def test_x(app):", "    app.route()"),
      };
      expect(callsOf(repo, "route")).toEqual(["shop/app.py:route shop/app.py:route@2", "tests/test_a.py:route shop/app.py:route@2"]);
    }
  });
});

describe("a fixture pytest gives another value in some test gets no must edge to its class there", () => {
  const APP: Record<string, string> = {
    "shop/__init__.py": "",
    "shop/app.py": lines("class App:", "    def route(self):", "        return 1", "", "", "class Other:", "    def route(self):", "        return 2"),
    "tests/conftest.py": lines("import pytest", "from shop.app import App", "", "", "@pytest.fixture", "def app():", "    return App()", "", "", "@pytest.fixture", "def client(app):", "    app.route()", "    return app"),
  };
  const APP_ROUTE = "shop/app.py:route@2";
  const OTHER_ROUTE = "shop/app.py:route@7";

  test("a fixture's own parameter is the requesting test's: a module that overrides it, and one that does not", () => {
    const repo = {
      ...APP,
      "tests/test_a.py": lines("import pytest", "from shop.app import Other", "", "", "@pytest.fixture", "def app():", "    return Other()", "", "", "def test_x(client):", "    client.route()"),
      "tests/test_b.py": lines("def test_y(client):", "    client.route()"),
    };
    // The call in `client` runs App.route for one test and Other.route for the next, so it is no must edge to either.
    expect(callsOf(repo, "route")).toEqual(["tests/conftest.py:route unresolved", `tests/test_a.py:route ${OTHER_ROUTE}`, `tests/test_b.py:route ${APP_ROUTE}`]);
  });

  const MARK = "pytest.mark.parametrize('app', [Other()])";
  const HEAD = ["import pytest", "from shop.app import Other", "", ""];
  // A parametrize whose every value constructs one class of the repo gives that class; a hook's values give none.
  for (const [name, text, edge] of [
    ["a class's parametrize", lines(...HEAD, `@${MARK}`, "class TestX:", "    def test_x(self, app):", "        app.route()"), OTHER_ROUTE],
    ["a module's pytestmark", lines(...HEAD, `pytestmark = ${MARK}`, "", "", "def test_x(app):", "    app.route()"), OTHER_ROUTE],
    ["a module's pytestmark list", lines(...HEAD, `pytestmark = [pytest.mark.slow, ${MARK}]`, "", "", "def test_x(app):", "    app.route()"), OTHER_ROUTE],
    ["a base class's parametrize", lines(...HEAD, `@${MARK}`, "class Base:", "    pass", "", "", "class TestX(Base):", "    def test_x(self, app):", "        app.route()"), OTHER_ROUTE],
    ["a parametrize of two classes", lines(...HEAD, "from shop.app import App", `@pytest.mark.parametrize('app', [Other(), App()])`, "def test_x(app):", "    app.route()"), "unresolved"],
    ["pytest_generate_tests", lines(...HEAD, "def pytest_generate_tests(metafunc):", "    metafunc.parametrize('app', [Other()])", "", "", "def test_x(app):", "    app.route()"), "unresolved"],
  ] as const) {
    test(`${name} gives the parameter its value`, () => {
      expect(callsOf({ ...APP, "tests/test_a.py": text }, "route")).toContain(`tests/test_a.py:route ${edge}`);
    });
  }
});
