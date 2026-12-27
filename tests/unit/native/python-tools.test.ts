// Python's Rust adapter on Pyrefly (rust/tools/src/pyrefly.rs; docs/RUST_MIGRATION.md, "Step 3: the
// build, by type"): Pyrefly's batch export, `pyrefly check --report-pysa`, answers each call the
// built-in parser found. There is no TypeScript twin to compare with: each expected answer is
// written by hand from Pyrefly's own output. The cases: functions across modules; methods on self
// and on typed receivers; inheritance with overrides, as may edges; constructions (`__init__`,
// `__new__`, a dataclass); a decorator that keeps the signature; a call into the standard library,
// into an installed package and into a missing one; a type error; an untyped receiver; a called
// pytest fixture, answered by the fixture module (rust/tools/src/pytest_fixtures.rs, whose own
// cases are in python-fixtures.test.ts); a run with no Pyrefly on the PATH; and the recall gate on the 11
// Python runtime keys, which runs when the pinned repos and their runtime keys are present, on the
// Rust build (tests/benchmark/graph.ts), whose Python tool is Pyrefly. The calls Pyrefly is asked
// about are read by the addon's own Python extraction, as the Rust build reads them. Every
// answer is Pyrefly's own, run with a real `pyrefly`: these tests fail, never skip, without one.
// Each test asserts its case is present.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SourceLanguage, ToolAnswer, ToolCall, ToolNode } from "../../../src/languages/contract.ts";
import type { CopyPlaces } from "../../../src/languages/tool-kit.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { pinnedTest } from "../../lib/pinned-needs.ts";
import { type PinnedRepo, PINNED_DATASETTE, PINNED_FLASK, PINNED_HTTPX, PINNED_REQUESTS, PINNED_RICH } from "../../lib/pinned-repo.ts";
import { languageTexts, withGraph } from "../../benchmark/graph.ts";
import { scoreRuntime } from "../../benchmark/python.ts";
import { readRuntime, runtimeKeysNeed } from "../../benchmark/python_runtime.ts";
import { ensureNativeAddon, lines } from "./parity.ts";
import { pyrefly, UNJUDGED_CEILING } from "./pyrefly-tool.ts";
import { privateStateDir } from "../../lib/private-folder.ts";

setDefaultTimeout(300_000);

/** Pyrefly's exports of the addon, and the tool layer's this file reads. */
type PyreflyAddon = {
  toolsFindCopy(copy: string, places: string): string;
  toolsMissing(languages: string[], places: string): string;
  toolsRows(languages: string[], places: string): string;
  toolsLine(row: string): string;
  pyreflySupported(report: string): boolean;
  pyreflyAnswer(input: string, program: string, stateDir: string): string;
  pyreflyBuiltWith(repoDir: string, places: string[], program: string): string;
};

const addon = (): PyreflyAddon => createRequire(import.meta.url)(nativeAddonPath()) as PyreflyAddon;

/** Pyrefly, named as the addon names it. */
const PYREFLY_TOOL = JSON.stringify({ tool: "Pyrefly" });

let scratch: string;
beforeAll(() => {
  ensureNativeAddon();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-pyrefly-")));
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

type PythonInput = { files: [string, string][]; reads: Record<string, string>; nodes: ToolNode[]; calls: ToolCall[] };
type Answer = { answers: ToolAnswer[]; readFrom: string[] };
type Result = { answers: ToolAnswer[]; readFrom: string[]; input: PythonInput };

/** A node a language's tool may answer with (isToolNode of the deleted src/build.ts): no file, field, unnamed or unreachable symbol. */
const isToolNode = (s: { kind: string; unnamed?: number; reach?: string }): boolean => s.kind !== "file" && s.kind !== "field" && s.unnamed !== 1 && s.reach !== "none";

/** What the build hands Pyrefly for the repo: each Python file's text, every file to read, the graph's nodes and calls (tool_edges in rust/build). */
function toolInput(repo: Record<string, string>): PythonInput {
  const nodes: ToolNode[] = [];
  const calls: ToolCall[] = [];
  const files: [string, string][] = [];
  for (const [file, text] of Object.entries(repo)) {
    if (!file.endsWith(".py")) continue;
    files.push([file, text]);
    const { symbols, edges } = extractFileNative("python", file, text);
    for (const s of symbols) if (isToolNode(s)) nodes.push({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line });
    for (const e of edges) if (e.call === 1 && e.pos !== undefined) calls.push({ path: file, pos: e.pos, name: e.dst_name });
  }
  return { files, reads: repo, nodes, calls };
}

/** Pyrefly's answers for the repo's calls, run with the real Pyrefly. */
function answered(repo: Record<string, string>): Result {
  const input = toolInput(repo);
  expect(input.calls.length).toBeGreaterThan(0);
  const out = JSON.parse(addon().pyreflyAnswer(JSON.stringify(input), pyrefly(), process.env.CODE_GRAPH_STATE_DIR!)) as Answer | { unavailable: string };
  if ("unavailable" in out) throw new Error(out.unavailable);
  expect(out.answers).toHaveLength(input.calls.length);
  return { ...out, input };
}

/** Every answer of the calls of `name`, written in `file` when given, in the order they are written. */
const answersFor = (result: Result, name: string, file?: string): ToolAnswer[] =>
  result.input.calls.flatMap((c, i) => (c.name === name && (file === undefined || c.path === file) ? [result.answers[i]!] : []));

/** The answer for the one call of `name`, written in `file` when given. */
function answerFor(result: Result, name: string, file?: string): ToolAnswer {
  const all = answersFor(result, name, file);
  if (all.length !== 1) throw new Error(`${all.length} calls of ${name}`);
  return all[0]!;
}

/** A node by its own name and first line, as `name@line`, for reading an answer. */
const nodeOf = (result: Result, index: number): string => {
  const n = result.input.nodes[index]!;
  return `${n.path}:${n.name}@${n.start}`;
};

/** An answer with each node written as `file:name@line`. */
const read = (result: Result, answer: ToolAnswer): unknown => JSON.parse(JSON.stringify(answer, (key, value) => (key === "nodes" ? (value as number[]).map((n) => nodeOf(result, n)) : value)));

/** The fixture: a package of the repo, an installed package in a site-packages folder the repo's pyrefly.toml names, and a pytest test. */
function shapesRepo(site: string): Record<string, string> {
  return {
    "pyrefly.toml": `site-package-path = [${JSON.stringify(site)}]\n`,
    "app/__init__.py": "",
    "app/util.py": lines("def helper(x: int) -> int:", "    return x"),
    "app/shapes.py": lines(
      "import dataclasses",
      "import os",
      "from typing import Callable, TypeVar",
      "",
      "import extpkg",
      "import missingpkg",
      "",
      "from app.util import helper",
      "",
      'F = TypeVar("F", bound=Callable[..., object])',
      "",
      "",
      "def keep(f: F) -> F:",
      "    return f",
      "",
      "",
      "class Base:",
      "    def run(self) -> int:",
      "        return self.step()",
      "",
      "    def step(self) -> int:",
      "        return 1",
      "",
      "",
      "class Child(Base):",
      "    def step(self) -> int:",
      "        return 2",
      "",
      "",
      "@dataclasses.dataclass",
      "class Point:",
      "    x: int",
      "",
      "",
      "class Made:",
      '    def __new__(cls) -> "Made":',
      "        return object.__new__(cls)",
      "",
      "",
      "class Plain:",
      "    def __init__(self, n: int) -> None:",
      "        self.n = n",
      "",
      "",
      "@keep",
      "def kept(y: int) -> int:",
      "    return y",
      "",
      "",
      "def use(b: Base, c: Child, u) -> None:",
      "    helper(1)",
      "    b.step()",
      "    c.step()",
      "    Point(1)",
      "    Made()",
      "    Plain(2)",
      "    kept(3)",
      '    os.path.join("a", "b")',
      "    extpkg.ext(1)",
      "    missingpkg.go()",
      "    u.anything()",
      "    count: int = 1",
      "    count()",
    ),
    "app/loose.py": lines("from app.util import helper", "", "", "def loose(n):", "    return helper(n)"),
    "tests/test_fixture.py": lines("import pytest", "", "", "@pytest.fixture", "def maker():", "    return lambda: 1", "", "", "def test_it(maker):", "    maker()"),
  };
}

describe("Pyrefly answers each call shape", () => {
  let result: Result;
  let site: string;
  beforeAll(() => {
    site = path.join(scratch, "site");
    mkdirSync(path.join(site, "extpkg"), { recursive: true });
    mkdirSync(path.join(site, "extpkg-1.0.dist-info"), { recursive: true });
    writeFileSync(path.join(site, "extpkg", "__init__.py"), lines("def ext(x: int) -> int:", "    return x"));
    writeFileSync(path.join(site, "extpkg-1.0.dist-info", "METADATA"), lines("Metadata-Version: 2.1", "Name: extpkg", "Version: 1.0"));
    result = answered(shapesRepo(site));
  });

  test("a function across modules is its def in the other module", () => {
    expect(read(result, answerFor(result, "helper", "app/shapes.py"))).toEqual({ nodes: ["app/util.py:helper@1"] });
  });

  test("a method on self and on a typed receiver is the method, with a may edge to each override below the receiver's class", () => {
    const [onSelf, onBase, onChild] = answersFor(result, "step").map((a) => read(result, a));
    expect(onSelf).toEqual({ nodes: ["app/shapes.py:step@21"], may: [{ rule: "override", nodes: ["app/shapes.py:step@26"] }] });
    expect(onBase).toEqual({ nodes: ["app/shapes.py:step@21"], may: [{ rule: "override", nodes: ["app/shapes.py:step@26"] }] });
    // Child has no subclass: its own step, and no may edge.
    expect(onChild).toEqual({ nodes: ["app/shapes.py:step@26"] });
  });

  test("a construction is the class, then the __init__ or __new__ written in the repo it runs; a dataclass, whose __init__ Pyrefly makes, is the class alone", () => {
    expect(read(result, answerFor(result, "Point"))).toEqual({ nodes: [expect.stringMatching(/^app\/shapes\.py:Point@\d+$/)] });
    expect(read(result, answerFor(result, "Made"))).toEqual({ nodes: ["app/shapes.py:Made@35", "app/shapes.py:__new__@36"] });
    expect(read(result, answerFor(result, "Plain"))).toEqual({ nodes: ["app/shapes.py:Plain@40", "app/shapes.py:__init__@41"] });
  });

  test("a decorator that keeps the signature: the call is the decorated def, and the decorator's own call is the decorator", () => {
    expect(read(result, answerFor(result, "kept"))).toEqual({ nodes: ["app/shapes.py:kept@45"] });
    expect(read(result, answerFor(result, "keep"))).toEqual({ nodes: ["app/shapes.py:keep@13"] });
  });

  test("a call into the standard library and into an installed package is external", () => {
    expect(answerFor(result, "join")).toEqual({ state: "external" });
    expect(answerFor(result, "ext")).toEqual({ state: "external" });
    // A class decorator from the standard library is external too.
    expect(answerFor(result, "dataclass")).toEqual({ state: "external" });
  });

  test("a call into a missing package and on an untyped receiver are unresolved, untyped-receiver", () => {
    expect(answerFor(result, "go")).toEqual({ state: "unresolved", reason: "untyped-receiver" });
    expect(answerFor(result, "anything")).toEqual({ state: "unresolved", reason: "untyped-receiver" });
  });

  test("a type error at the call is unresolved, tool-error", () => {
    expect(answerFor(result, "count")).toEqual({ state: "unresolved", reason: "tool-error" });
  });

  test("a call in the body of a def with no annotation is answered: Pyrefly checks unannotated defs", () => {
    expect(read(result, answerFor(result, "helper", "app/loose.py"))).toEqual({ nodes: ["app/util.py:helper@1"] });
  });

  test("a called pytest fixture that returns a lambda resolves to the fixture function", () => {
    const answer = answerFor(result, "maker", "tests/test_fixture.py");
    expect(read(result, answer)).toEqual({ nodes: ["tests/test_fixture.py:maker@4"] });
  });

  test("the answers rest on Pyrefly's version, the settings each check runs with, the settings file read, the environment chosen and the site-packages folders read", () => {
    expect(result.readFrom).toContain(site);
    const repoDir = path.join(scratch, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(path.join(repoDir, "pyrefly.toml"), `site-package-path = [${JSON.stringify(site)}]\n`);
    mkdirSync(path.join(repoDir, ".venv"));
    writeFileSync(path.join(repoDir, ".venv", "pyvenv.cfg"), "");
    const { packages } = JSON.parse(addon().pyreflyBuiltWith(repoDir, [site], pyrefly())) as { packages: string };
    const version = spawnSync(pyrefly(), ["--version"], { encoding: "utf8" }).stdout.trim();
    expect(packages).toBe([`pyrefly: ${version}`, "check: --check-unannotated-defs=true --infer-return-types=checked", "settings files: pyrefly.toml, .pyrefly.toml, pyproject.toml, mypy.ini, pyrightconfig.json", "config: pyrefly.toml", `environment: folder ${path.join(repoDir, ".venv")}`, `site-packages ${site}: extpkg-1.0.dist-info`].join("\n"));
    expect(addon().pyreflySupported(version)).toBe(true);
  });
});

describe("a repo whose own settings ask for nothing", () => {
  const REPO = {
    "app/__init__.py": "",
    "app/made.py": lines(
      "from typing import Any, Callable, Generic, ParamSpec, TypeVar",
      "",
      'P = ParamSpec("P")',
      'T = TypeVar("T", bound="App")',
      "",
      "",
      "class App:",
      "    def __init__(self: T, debug: bool = False) -> None:",
      "        self.debug = debug",
      "",
      "    def run(self):",
      "        return 1",
      "",
      "",
      "class Task:",
      "    def __init__(self, func: Callable[P, Any], *args: P.args, **kwargs: P.kwargs) -> None:",
      "        self.func = func",
      "",
      "",
      "class Named(Task):",
      "    pass",
      "",
      "",
      "class Bare(Exception):",
      "    pass",
    ),
    "app/use.py": lines(
      "from app.made import App, Bare, Named, Task",
      "",
      "",
      "def build():",
      "    app = App()",
      "    return app",
      "",
      "",
      "async def later():",
      "    return App(True)",
      "",
      "",
      "async def main():",
      "    build().run()",
      "    (await later()).run()",
      "    Task(print, 1)",
      "    Named(print, 1)",
      "    Bare()",
    ),
  };
  let result: Result;
  beforeAll(() => {
    result = answered(REPO);
  });

  test("a value an unannotated def returns has the type Pyrefly infers, awaited or not", () => {
    expect(answersFor(result, "run").map((a) => read(result, a))).toEqual([{ nodes: ["app/made.py:run@11"] }, { nodes: ["app/made.py:run@11"] }]);
  });

  test("a construction whose __init__ types its self or takes a ParamSpec is the class and that __init__, its own or inherited", () => {
    const init = "app/made.py:__init__";
    expect(answersFor(result, "App").map((a) => read(result, a))).toEqual([{ nodes: ["app/made.py:App@7", `${init}@8`] }, { nodes: ["app/made.py:App@7", `${init}@8`] }]);
    expect(read(result, answerFor(result, "Task"))).toEqual({ nodes: ["app/made.py:Task@15", `${init}@16`] });
    expect(read(result, answerFor(result, "Named"))).toEqual({ nodes: ["app/made.py:Named@20", `${init}@16`] });
    // Its __init__ is outside the repo: the class alone.
    expect(read(result, answerFor(result, "Bare"))).toEqual({ nodes: [expect.stringMatching(/^app\/made\.py:Bare@\d+$/)] });
  });
});

/** The three ways Pyrefly answers a construction: an ordinary `__init__`, one that takes a ParamSpec and one that types its self; each with a call of it. */
const INITS = {
  Ordinary: { init: "    def __init__(self, n: int) -> None:", args: "1" },
  Spec: { init: "    def __init__(self, func: Callable[P, Any], *args: P.args, **kwargs: P.kwargs) -> None:", args: "print" },
  Typed: { init: "    def __init__(self: T, n: int = 0) -> None:", args: "1" },
} as const;
type InitKind = keyof typeof INITS;
const INIT_KINDS = Object.keys(INITS) as InitKind[];

/** A class of each kind for each way its `__init__` may not be the one a construction runs, named as `<kind><way>`. */
function initClasses(kind: InitKind): string[] {
  const init = [INITS[kind].init, "        self.held = 1", "", ""];
  const cls = (name: string, head = "", above: string[] = []): string[] => [...above, `class ${kind}${name}${head}:`, ...init];
  const below = (name: string, base: string): string[] => [`class ${kind}${name}(${kind}${base}):`, "    pass", "", ""];
  return [
    ...cls("Plain"),
    ...below("PlainSub", "Plain"),
    ...cls("Meta", "(metaclass=Caching)"),
    ...below("MetaSub", "Meta"),
    ...cls("MetaOwn", `(${kind}Meta)`),
    ...cls("Abstract", "(Shape)"),
    ...cls("New"),
    "    def __new__(cls, *args: Any, **kwargs: Any) -> Any:",
    "        return object.__new__(cls)",
    "",
    "",
    ...cls("Decorated", "", ["@swapped"]),
    ...below("DecoratedSub", "Decorated"),
    ...cls("DecoratedOwn", `(${kind}Decorated)`),
    ...["Assigned", "Set", "Patched", "Dotted", "Deleted", "Looped"].flatMap((n) => cls(n)),
    ...below("AssignedSub", "Assigned"),
    ...cls("AssignedOwn", `(${kind}Assigned)`),
    ...cls("Below"),
    "    @classmethod",
    "    def patch(cls) -> None:",
    "        cls.__init__ = fake",
    "",
    "",
    ...cls("BelowOwn", `(${kind}Below)`),
  ];
}

const REBOUND_INIT_CLASSES = lines(
  "import abc",
  "import enum",
  "from typing import Any, Callable, ParamSpec, TypeVar",
  "",
  'P = ParamSpec("P")',
  'T = TypeVar("T")',
  "",
  "",
  "def fake(self: Any, *args: Any, **kwargs: Any) -> None:",
  "    pass",
  "",
  "",
  "def swapped(cls: T) -> T:",
  "    return cls",
  "",
  "",
  "class Caching(type):",
  "    def __call__(cls, *args: Any, **kwargs: Any) -> Any:",
  "        return None",
  "",
  "",
  "class Shape(metaclass=abc.ABCMeta):",
  "    pass",
  "",
  "",
  "class Color(enum.Enum):",
  "    RED = 1",
  "",
  "    def __init__(self, n: int) -> None:",
  "        self.n = n",
  "",
  "",
  ...INIT_KINDS.flatMap(initClasses),
);

/** The calls of every class of a module whose constructions are read, and what rebinds some of them, from a test file. */
const REBINDINGS = lines(
  "from typing import Any",
  "from shop import app",
  "from shop import app as shop_app",
  "",
  "",
  "def fake(self: Any, *args: Any, **kwargs: Any) -> None:",
  "    pass",
  "",
  "",
  ...INIT_KINDS.flatMap((kind) => [
    `app.${kind}Assigned.__init__ = fake`,
    `setattr(app.${kind}Set, "__init__", fake)`,
    `del shop_app.${kind}Deleted.__init__`,
    `for app.${kind}Looped.__init__ in [fake]:`,
    "    pass",
    "",
    "",
    `def test_${kind.toLowerCase()}(monkeypatch: Any) -> None:`,
    `    monkeypatch.setattr(app.${kind}Patched, "__init__", fake)`,
    `    monkeypatch.setattr("shop.app.${kind}Dotted.__init__", fake)`,
    "",
    "",
  ]),
);

describe("a construction whose __init__ may not be the written one keeps its edge to the class alone", () => {
  const WAYS = [...REBOUND_INIT_CLASSES.matchAll(/^class (Ordinary|Spec|Typed)(\w+)/gm)].map((m) => [m[1] as InitKind, m[2]!] as const);
  const calls = [...WAYS.map(([kind, way]) => `${kind}${way}(${INITS[kind].args})`), "Color(1)"];
  /** The answer of the one construction of a class in shop/use.py. */
  const built = (result: Result, name: string): unknown => reached(result, name, `# ${name}`, "shop/use.py");
  const repo = (more: Record<string, string> = {}): Record<string, string> => ({
    "shop/__init__.py": "",
    "shop/app.py": REBOUND_INIT_CLASSES,
    "shop/use.py": lines("from shop.app import *", "", "", "def use() -> None:", ...calls.map((c) => `    ${c}  # ${c.slice(0, c.indexOf("("))}`)),
    ...more,
  });
  const init = "shop/app.py:__init__";
  let result: Result;
  beforeAll(() => {
    result = answered(repo({ "tests/test_app.py": REBINDINGS }));
  });

  /** The ways that leave the written `__init__` the one that runs. */
  const KEPT = ["Plain", "PlainSub", "Abstract", "DecoratedOwn", "AssignedOwn"];
  test.each(WAYS.filter(([, way]) => KEPT.includes(way)))("%s%s keeps its __init__", (kind, way) => {
    // DecoratedOwn's base is decorated, but its own __init__ comes first; so does AssignedOwn's.
    expect(built(result, kind + way)).toEqual([`shop/app.py:${kind}${way}`, init].sort());
  });

  test.each(WAYS.filter(([, way]) => !KEPT.includes(way) && way !== "New"))("%s%s is the class alone", (kind, way) => {
    expect(built(result, kind + way)).toEqual([`shop/app.py:${kind}${way}`]);
  });

  test.each(INIT_KINDS)("%sNew, which defines __new__, has no edge to its __init__", (kind) => {
    const nodes = built(result, `${kind}New`) as string[];
    expect(nodes).toContain(`shop/app.py:${kind}New`);
    expect(nodes).not.toContain(init);
  });

  test("a class whose library base has a metaclass that answers the call, an enum, has no edge to its __init__", () => {
    expect(built(result, "Color")).not.toContain(init);
  });

  test("a metaclass an installed package gives a base is read from its source: the class alone when it is not Python's own; a decorated or metaclass-made class has no edge to its __new__", () => {
    const site = path.join(scratch, "meta-site");
    mkdirSync(path.join(site, "metapkg"), { recursive: true });
    writeFileSync(
      path.join(site, "metapkg", "__init__.py"),
      lines("import abc", "", "", "class Single(type):", "    def __call__(cls, *args, **kwargs):", "        return None", "", "", "class Cached(metaclass=Single):", "    pass", "", "", "class Formal(metaclass=abc.ABCMeta):", "    pass"),
    );
    const r = answered({
      "pyrefly.toml": `site-package-path = [${JSON.stringify(site)}]\n`,
      "shop/__init__.py": "",
      "shop/app.py": lines(
        "from metapkg import Cached, Formal, Single",
        "",
        "",
        "def swapped(cls):",
        "    return cls",
        "",
        "",
        "class OfCached(Cached):",
        "    def __init__(self) -> None:",
        "        self.n = 1",
        "",
        "",
        "class OfFormal(Formal):",
        "    def __init__(self) -> None:",
        "        self.n = 1",
        "",
        "",
        "class OfSingle(metaclass=Single):",
        "    def __init__(self) -> None:",
        "        self.n = 1",
        "",
        "",
        "@swapped",
        "class NewDecorated:",
        "    def __new__(cls) -> 'NewDecorated':",
        "        return object.__new__(cls)",
      ),
      "shop/use.py": lines("from shop.app import NewDecorated, OfCached, OfFormal, OfSingle", "", "", "def use() -> None:", "    OfCached()  # OfCached", "    OfFormal()  # OfFormal", "    OfSingle()  # OfSingle", "    NewDecorated()  # NewDecorated"),
    });
    expect(["OfCached", "OfFormal", "OfSingle", "NewDecorated"].map((name) => built(r, name))).toEqual([["shop/app.py:OfCached"], ["shop/app.py:OfFormal", init], ["shop/app.py:OfSingle"], ["shop/app.py:NewDecorated"]]);
  });

  const everyInit = (more: Record<string, string>): boolean[] => {
    const r = answered(repo(more));
    return INIT_KINDS.map((kind) => (built(r, `${kind}Plain`) as string[]).includes(init));
  };

  test.each([
    ["a parameter", lines("from shop.app import fake", "", "", "def patch(cls):", "    cls.__init__ = fake")],
    ["a loop's variable", lines("from shop.app import OrdinaryNew, TypedNew, fake", "", "for c in (OrdinaryNew, TypedNew):", '    setattr(c, "__init__", fake)')],
    ["a name a failed import binds again", lines("try:", "    from somelib import Thing", "except ImportError:", "    Thing = None", "Thing.__init__ = None")],
    ["what a metaclass's method is given", lines("from shop.app import Caching, fake", "", "", "class Registry(type):", "    def patch(cls):", "        other = cls", "        other.__init__ = fake")],
  ])("a rebinding on %s names no one class: no construction keeps its __init__", (_, text) => {
    expect(everyInit({ "tests/conftest.py": text })).toEqual([false, false, false]);
  });

  test.each([
    ["a class a library's import brings in", lines("from somelib import Thing", "import otherlib", "", "", "def test_x(monkeypatch):", '    monkeypatch.setattr(Thing, "__init__", None)', '    monkeypatch.setattr("otherlib.Thing.__init__", None)', "    otherlib.sub.Thing.__init__ = None")],
    ["another class of the repo", lines("from shop.app import OrdinaryNew", "", "OrdinaryNew.__init__ = None")],
    ["the class a metaclass's method is given, when no metaclass is named", lines("from shop.app import fake", "", "", "class Registry(type):", "    def patch(cls):", "        cls.__init__ = fake")],
    ["a name that is not a literal, or another attribute", lines("from shop.app import OrdinaryPlain", "", 'setattr(OrdinaryPlain, "other", 1)', "held = OrdinaryPlain.__init__", "OrdinaryPlain.__init__(None, 1)")],
  ])("a rebinding on %s changes nothing", (_, text) => {
    expect(everyInit({ "tests/conftest.py": text })).toEqual([true, true, true]);
  });
});

// Ported from tests/unit/python-decorated-wrapper.test.ts (deleted in 4f15c63): the same program, read off Python's semantics.
const DECORATORS = lines(
  "import functools",
  "import typing",
  "",
  "",
  "def wrapping(fn):",
  "    @functools.wraps(fn)",
  "    def wrapper(*a, **k):",
  "        return fn(*a, **k)",
  "",
  "    inside_wrapping()",
  "    return wrapper",
  "",
  "",
  "@wrapping",
  "def inside_wrapping():",
  "    return 0",
  "",
  "",
  "def updating(fn):",
  "    def wrapper(*a):",
  "        return fn(*a)",
  "",
  "    return functools.update_wrapper(wrapper, fn)",
  "",
  "",
  "def passing(fn):",
  "    return typing.cast(typing.Any, fn)",
  "",
  "",
  "def factory(level):",
  "    def decorate(fn):",
  "        def inner(*a):",
  "            return fn(*a)",
  "",
  "        return inner",
  "",
  "    return decorate",
  "",
  "",
  "def passing_factory(level):",
  "    def decorate(fn):",
  "        return fn",
  "",
  "    return decorate",
  "",
  "",
  "def differing(fn=None):",
  "    def decorate(f):",
  "        def inner(*a):",
  "            return f(*a)",
  "",
  "        return inner",
  "",
  "    if fn is None:",
  "        return decorate",
  "    return decorate(fn)",
  "",
  "",
  "def two_wrappers(fn):",
  "    def one(*a):",
  "        return fn(*a)",
  "",
  "    def two(*a):",
  "        return fn(*a)",
  "",
  "    if fn:",
  "        return one",
  "    return two",
  "",
  "",
  "async def awaited(fn):",
  "    def wrapper(*a):",
  "        return fn(*a)",
  "",
  "    return wrapper",
  "",
  "",
  "def generating(fn):",
  "    def wrapper(*a):",
  "        return fn(*a)",
  "",
  "    yield wrapper",
  "",
  "",
  "@passing",
  "def decorated_decorator(fn):",
  "    def wrapper(*a):",
  "        return fn(*a)",
  "",
  "    return wrapper",
  "",
  "",
  "class Holder:",
  "    def __init__(self, fn):",
  "        self.fn = fn",
  "",
  "    def __call__(self, *a):",
  "        return self.fn(*a)",
  "",
  "",
  "@wrapping",
  "def wrapped_decorator(fn):",
  "    return fn",
  "",
  "",
  "@wrapping",
  "def wrapped_factory(level):",
  "    def decorate(fn):",
  "        return fn",
  "",
  "    return decorate",
  "",
  "",
  "@differing",
  "def unproven_decorator(fn):",
  "    return fn",
  "",
  "",
  "def self_wrapping(fn):",
  "    @functools.wraps(fn)",
  "    def wrapper(*a):",
  "        return fn(*a)",
  "",
  "    @wrapped_by_self",
  "    def helper():",
  "        return 0",
  "",
  "    @factory_by_self(1)",
  "    def helper_two():",
  "        return 0",
  "",
  "    return wrapper",
  "",
  "",
  "@self_wrapping",
  "def wrapped_by_self(fn):",
  "    return fn",
  "",
  "",
  "@self_wrapping",
  "def factory_by_self(level):",
  "    def decorate(fn):",
  "        return fn",
  "",
  "    return decorate",
);

const DECORATED = lines(
  "import functools",
  "from pkg.deco import (",
  "    Holder,",
  "    awaited,",
  "    decorated_decorator,",
  "    differing,",
  "    factory,",
  "    generating,",
  "    passing,",
  "    passing_factory,",
  "    two_wrappers,",
  "    unproven_decorator,",
  "    updating,",
  "    wrapped_by_self,",
  "    wrapped_decorator,",
  "    wrapped_factory,",
  "    wrapping,",
  ")",
  "",
  "",
  "@wrapping",
  "def bare_wrapped():",
  "    return 1",
  "",
  "",
  "@updating",
  "def updated():",
  "    return 1",
  "",
  "",
  "@factory(3)",
  "def factory_wrapped():",
  "    return 1",
  "",
  "",
  "@passing",
  "@wrapping",
  "def passing_over_wrapping():",
  "    return 1",
  "",
  "",
  "@functools.wraps(bare_wrapped)",
  "@passing_factory(1)",
  "@factory(2)",
  "def passes_then_factory():",
  "    return 1",
  "",
  "",
  "@wrapping",
  "@factory(1)",
  "def stacked():",
  "    return 1",
  "",
  "",
  "@passing",
  "def only_passing():",
  "    return 1",
  "",
  "",
  "@passing_factory(2)",
  "def factory_passing():",
  "    return 1",
  "",
  "",
  "@differing",
  "def bare_differing():",
  "    return 1",
  "",
  "",
  "@differing()",
  "def called_differing():",
  "    return 1",
  "",
  "",
  "@two_wrappers",
  "def by_two():",
  "    return 1",
  "",
  "",
  "@awaited",
  "def by_async():",
  "    return 1",
  "",
  "",
  "@generating",
  "def by_generator():",
  "    return 1",
  "",
  "",
  "@decorated_decorator",
  "def by_decorated():",
  "    return 1",
  "",
  "",
  "@Holder",
  "def by_class():",
  "    return 1",
  "",
  "",
  "@functools.lru_cache",
  "def by_library():",
  "    return 1",
  "",
  "",
  "@wrapping",
  "@Holder",
  "def wrapping_over_class():",
  "    return 1",
  "",
  "",
  "@Holder",
  "@wrapping",
  "def class_over_wrapping():",
  "    return 1",
  "",
  "",
  "@wrapped_decorator",
  "def by_wrapped_decorator():",
  "    return 1",
  "",
  "",
  "@wrapped_factory(1)",
  "def by_wrapped_factory():",
  "    return 1",
  "",
  "",
  "@unproven_decorator",
  "def by_unproven_decorator():",
  "    return 1",
  "",
  "",
  "@wrapped_by_self",
  "def by_wrapped_by_self():",
  "    return 1",
  "",
  "",
  "class Prop:",
  "    @property",
  "    @wrapping",
  "    def value(self):",
  "        return 1",
  "",
  "    @value.setter",
  "    def value(self, v):",
  "        pass",
  "",
  "    @wrapped_factory(2)",
  "    def in_class(self):",
  "        return 1",
  "",
  "",
  "def undecorated():",
  "    return 1",
  "",
  "",
  "class Box:",
  "    @staticmethod",
  "    @wrapping",
  "    def static():",
  "        return 1",
  "",
  "    @classmethod",
  "    @factory(0)",
  "    def klass(cls):",
  "        return 1",
  "",
  "    @wrapping",
  "    def method(self):",
  "        return 1",
  "",
  "",
  "def run(box: Box):",
  "    bare_wrapped()  # bare",
  "    updated()  # updated",
  "    factory_wrapped()  # factory",
  "    passing_over_wrapping()  # passing over",
  "    passes_then_factory()  # passes then",
  "    stacked()  # stacked",
  "    only_passing()  # only passing",
  "    factory_passing()  # factory passing",
  "    bare_differing()  # bare differing",
  "    called_differing()  # called differing",
  "    by_two()  # two",
  "    by_async()  # async",
  "    by_generator()  # generator",
  "    by_decorated()  # decorated",
  "    by_class()  # class",
  "    by_library()  # library",
  "    wrapping_over_class()  # wrapping over class",
  "    class_over_wrapping()  # class over wrapping",
  "    by_wrapped_decorator()  # wrapped decorator",
  "    by_wrapped_factory()  # wrapped factory",
  "    undecorated()  # undecorated",
  "    Box.static()  # static",
  "    Box.klass()  # klass",
  "    box.method()  # method",
);

/** A call site of `name` on the one line of `file` that ends with `needle`: each node it is answered with, sorted, or its state. */
function reached(result: Result, name: string, needle: string, file = "pkg/app.py"): string[] | string {
  const texts = new Map(result.input.files);
  const text = texts.get(file)!;
  const at = result.input.calls.flatMap((c, i) => {
    const start = text.lastIndexOf("\n", c.pos - 1) + 1;
    const end = text.indexOf("\n", c.pos);
    return c.path === file && c.name === name && text.slice(start, end === -1 ? undefined : end).endsWith(needle) ? [i] : [];
  });
  if (at.length !== 1) throw new Error(`${at.length} calls of ${name} at ${needle}`);
  const answer = result.answers[at[0]!]!;
  return "nodes" in answer ? answer.nodes.map((n) => `${result.input.nodes[n]!.path}:${result.input.nodes[n]!.name}`).sort() : "state" in answer ? answer.state : "no call";
}

describe("a call of a decorated def gains the named symbol around the wrapper its name holds", () => {
  let result: Result;
  beforeAll(() => {
    result = answered({ "pkg/__init__.py": "", "pkg/deco.py": DECORATORS, "pkg/app.py": DECORATED });
  });
  const added = (name: string, needle: string): string[] => {
    const got = reached(result, name, needle);
    return Array.isArray(got) ? got.filter((d) => d.startsWith("pkg/deco.py:")) : [];
  };

  test.each([
    ["bare_wrapped", "# bare", "wrapping"],
    ["updated", "# updated", "updating"],
    ["factory_wrapped", "# factory", "factory"],
    ["passing_over_wrapping", "# passing over", "wrapping"],
    ["passes_then_factory", "# passes then", "factory"],
    ["stacked", "# stacked", "wrapping"],
    ["wrapping_over_class", "# wrapping over class", "wrapping"],
    ["by_decorated", "# decorated", "decorated_decorator"],
    ["static", "# static", "wrapping"],
    ["klass", "# klass", "factory"],
    ["method", "# method", "wrapping"],
  ])("%s keeps its def and gains the decorator's named symbol", (name, needle, decorator) => {
    expect(reached(result, name, needle)).toEqual([`pkg/app.py:${name}`, `pkg/deco.py:${decorator}`]);
  });

  test("a pass-through decorator alone and an undecorated def add nothing", () => {
    for (const [name, needle] of [["only_passing", "# only passing"], ["factory_passing", "# factory passing"], ["undecorated", "# undecorated"]] as const) expect(reached(result, name, needle)).toEqual([`pkg/app.py:${name}`]);
  });

  test.each([
    ["bare_differing", "# bare differing"],
    ["called_differing", "# called differing"],
    ["by_two", "# two"],
    ["by_async", "# async"],
    ["by_generator", "# generator"],
    ["by_class", "# class"],
    ["by_library", "# library"],
    ["class_over_wrapping", "# class over wrapping"],
    ["by_wrapped_decorator", "# wrapped decorator"],
    ["by_wrapped_factory", "# wrapped factory"],
  ])("%s, whose decorator is not proven to return one def, gains nothing", (name, needle) => {
    expect(added(name, needle)).toEqual([]);
  });

  test("a decorator's own line is a call of what its name holds", () => {
    expect(reached(result, "wrapped_decorator", "@wrapped_decorator")).toEqual(["pkg/deco.py:wrapped_decorator", "pkg/deco.py:wrapping"]);
    expect(reached(result, "wrapped_factory", "@wrapped_factory(1)")).toEqual(["pkg/deco.py:wrapped_factory", "pkg/deco.py:wrapping"]);
    expect(reached(result, "factory", "@factory(3)")).toEqual(["pkg/deco.py:factory"]);
    expect(reached(result, "differing", "@differing")).toEqual(["pkg/deco.py:differing"]);
  });

  test("a call written in the decorator's own named symbol gains no edge to it", () => {
    expect(reached(result, "inside_wrapping", "    inside_wrapping()", "pkg/deco.py")).toEqual(["pkg/deco.py:inside_wrapping"]);
    expect(reached(result, "wrapped_by_self", "    @wrapped_by_self", "pkg/deco.py")).toEqual(["pkg/deco.py:wrapped_by_self"]);
  });
});

// Ported from tests/unit/python-returned-calls.test.ts and python-called-values.test.ts (deleted in 4f15c63).
describe("a call of what another call returns, or of a name or an attribute that holds it", () => {
  const REPO = {
    "pkg/__init__.py": "",
    "pkg/routes.py": lines(
      "from typing import Any, Callable, cast, overload",
      "",
      "",
      "class Routes:",
      "    def route(self, path: str) -> Callable[..., Any]:",
      "        def decorator(fn):",
      "            return fn",
      "",
      "        return decorator",
      "",
      "    def get(self, path: str) -> Any:",
      "        return cast(Any, self.route(path))",
      "",
      "",
      "class Over(Routes):",
      "    def route(self, path: str) -> Callable[..., Any]:",
      "        def other(fn):",
      "            return fn",
      "",
      "        return other",
      "",
      "",
      "class Patched(Routes):",
      "    def __init__(self, route):",
      "        self.route = route",
      "",
      "",
      "def lazy(func):",
      "    def outer(*args):",
      "        def inner(fn):",
      "            return fn",
      "",
      "        return inner",
      "",
      "    return outer",
      "",
      "",
      "class Print:",
      "    route = lazy(Routes.route)",
      "",
      "",
      "@overload",
      "def command(name: None) -> int: ...",
      "@overload",
      "def command(name: str) -> str: ...",
      "def command(name=None):",
      "    def decorate(fn):",
      "        return fn",
      "",
      "    return decorate",
      "",
      "",
      "def group(name=None):",
      "    return command(name)",
      "",
      "",
      "def make(n):",
      "    return lambda x: x",
      "",
      "",
      "def same(fn):",
      "    return fn",
    ),
    "pkg/app.py": lines(
      "from pkg.routes import Over, Patched, Print, Routes, group, make, same",
      "",
      "app = Routes()",
      "over = Over()",
      "patched = Patched(print)",
      "blue = Print()",
      "",
      "",
      '@app.get("/")  # get',
      "def one(): ...",
      "",
      "",
      '@over.get("/")  # over',
      "def two(): ...",
      "",
      "",
      '@patched.get("/")  # patched',
      "def three(): ...",
      "",
      "",
      '@blue.route("/")  # lazy',
      "def four(): ...",
      "",
      "",
      '@group("g")  # group',
      "def five(): ...",
      "",
      "",
      "held = make(1)",
      "twice = make(1)",
      "twice = same(one)",
      "",
      "",
      "def main(given):",
      "    held(2)  # held",
      "    twice(2)  # twice",
      "    kept = same(given)",
      "    kept(2)  # given",
    ),
  };
  let result: Result;
  beforeAll(() => {
    result = answered(REPO);
  });

  test("a decorator a method returns through typing.cast and a method of self is found on the receiver's own class", () => {
    expect(reached(result, "get", "# get")).toEqual(["pkg/routes.py:get", "pkg/routes.py:route"]);
    // `Over` defines `route` again, so its own one runs.
    const over = result.input.calls.findIndex((c) => c.path === "pkg/app.py" && c.pos === REPO["pkg/app.py"].indexOf("over.get") + "over.".length);
    expect(read(result, result.answers[over]!)).toEqual({ nodes: ["pkg/routes.py:get@11", "pkg/routes.py:route@16"] });
    // `Patched` assigns `route` on the instance.
    expect(reached(result, "get", "# patched")).toEqual(["pkg/routes.py:get"]);
  });

  test("a def nested two deep, held by a class attribute, counts for the named symbol around both", () => {
    expect(reached(result, "route", "# lazy")).toEqual(["pkg/routes.py:lazy"]);
  });

  test("the def after the @overload stubs is the one the name holds", () => {
    expect(reached(result, "group", "# group")).toEqual(["pkg/routes.py:command", "pkg/routes.py:group"]);
  });

  test("a name bound once to a returned lambda holds it; a name bound twice and an unknown parameter prove nothing", () => {
    // The module's name is a data node, which Pyrefly does not answer with.
    expect(reached(result, "held", "# held")).toEqual(["pkg/routes.py:make"]);
    expect(reached(result, "twice", "# twice")).not.toContain("pkg/routes.py:make");
    expect(reached(result, "kept", "# given")).toBe("unresolved");
  });
});

describe("a def that gives back the argument it is given, with no annotation", () => {
  const REPO = {
    "pkg/__init__.py": "",
    "pkg/app.py": lines(
      "class Db:",
      "    def run(self):",
      "        return 1",
      "",
      "",
      "class App:",
      "    def add(self, db, name=None):",
      "        self.dbs = {name: db}",
      "        return db",
      "",
      "    def add_memory(self, name):",
      "        return self.add(Db(), name)",
      "",
      "    def swap(self, db):",
      "        db = self.dbs[db]",
      "        return db",
      "",
      "    def either(self, db, other):",
      "        if db:",
      "            return db",
      "        return other",
      "",
      "",
      "def main():",
      "    app = App()",
      '    db = app.add_memory("a")',
      "    db.run()  # passed",
      "    swapped = app.swap(Db())",
      "    swapped.run()  # swapped",
      "    picked = app.either(Db(), None)",
      "    picked.run()  # either",
    ),
  };
  test("a call of it is of its argument's type; one that binds the parameter again or returns another is not", () => {
    const result = answered(REPO);
    expect(reached(result, "run", "# passed")).toEqual(["pkg/app.py:run"]);
    expect(reached(result, "run", "# swapped")).toBe("unresolved");
    expect(reached(result, "run", "# either")).toBe("unresolved");
  });
});

describe("with no Pyrefly on the PATH", () => {
  test("the find order, the tools report and the missing tools answer name it, and offer code-graph's pinned copy", () => {
    // No Pyrefly, ty, uv or ruff on the PATH, and no home: Python's tool is code-graph's Pyrefly.
    const empty: CopyPlaces = { searchPath: path.join(scratch, "empty"), stateDir: privateStateDir() };
    const why = "the `pyrefly` command is missing: no `pyrefly` on PATH or in code-graph's tools folder; `code-graph tools install` installs it";
    expect(JSON.parse(addon().toolsFindCopy(PYREFLY_TOOL, JSON.stringify(empty)))).toEqual({ missing: why });
    const languages = ["python", "json"];
    const rows = JSON.parse(addon().toolsRows(languages, JSON.stringify(empty))) as { language: string }[];
    expect(rows.map((r) => r.language)).toEqual(["python"]);
    expect(addon().toolsLine(JSON.stringify(rows[0]))).toBe(`python: Pyrefly is missing (${why}); name-based resolution makes its edges`);
    expect(JSON.parse(addon().toolsMissing(languages, JSON.stringify(empty)))).toEqual({
      offers: [{ tool: "Pyrefly", languages: ["python"], why }],
      notes: [],
    });
    // code-graph installs Pyrefly: the one fix is its install offer, never a language's toolchain.
    expect(why).not.toContain("toolchain");
    expect(why).not.toContain("installs no language");
  });

  test("an older `pyrefly` is offered code-graph's install too", () => {
    const olderBin = path.join(scratch, "older-pyrefly");
    mkdirSync(olderBin, { recursive: true });
    writeFileSync(path.join(olderBin, "pyrefly"), "#!/bin/sh\necho 'pyrefly 0.44.1'\n", { mode: 0o755 });
    const where: CopyPlaces = { searchPath: olderBin, stateDir: privateStateDir() };
    const { missing } = JSON.parse(addon().toolsFindCopy(PYREFLY_TOOL, JSON.stringify(where))) as { missing: string };
    expect(missing).toBe(`the \`pyrefly\` at ${path.join(olderBin, "pyrefly")} is pyrefly 0.44.1, older than Pyrefly 1.5, the lowest code-graph supports, and code-graph's tools folder holds no copy; \`code-graph tools install\` installs it`);
  });

  test("a `pyrefly` that is not there fails the answer with Bun's spawn wording", () => {
    const gone = path.join(scratch, "gone", "pyrefly");
    const input = toolInput({ "a.py": lines("def f() -> None:", "    f()") });
    expect(() => addon().pyreflyAnswer(JSON.stringify(input), gone, process.env.CODE_GRAPH_STATE_DIR!)).toThrow(`Pyrefly failed: ENOENT: no such file or directory, posix_spawn '${gone}'`);
  });
});

/** The 11 Python repos with runtime keys, each pinned to the commit its key was collected at. */
const pinned = (name: string, url: string, commit: string): PinnedRepo => ({ name, url, commit, env: `CODE_GRAPH_PINNED_${name.toUpperCase()}` });
const RUNTIME_REPOS: readonly PinnedRepo[] = [
  PINNED_FLASK,
  PINNED_DATASETTE,
  PINNED_REQUESTS,
  PINNED_RICH,
  PINNED_HTTPX,
  pinned("attrs", "https://github.com/python-attrs/attrs.git", "7bfc49e9b22d5ba25b6e429524c3d49fee27cb36"),
  pinned("click", "https://github.com/pallets/click.git", "cf19179e8e2fd54c601378cec9e0d21bb12b6fb1"),
  pinned("marshmallow", "https://github.com/marshmallow-code/marshmallow.git", "a38b7f6842042e65fd1a485ed152ca99f87880c0"),
  pinned("pluggy", "https://github.com/pytest-dev/pluggy.git", "4c7f6365f2dde09c11e72db67d0f615231d64c19"),
  pinned("sanic", "https://github.com/sanic-org/sanic.git", "ef9240ce844472745fa213de216a37e188431fa6"),
  pinned("starlette", "https://github.com/Kludex/starlette.git", "8aa828ceaff764a2e57932fb42fdf105a47c4c83"),
];

/** The floor of the gate, docs/RUST_MIGRATION.md "Step 5", third part: measured on 2026-12-17 and rounded down to 0.1% (82.69% recall, 98.05% must precision, a call followed through a decorator's wrapper counted right). */
const RECALL_FLOOR = 0.826;
const MUST_PRECISION_FLOOR = 0.98;

const PYTHON_FILES: ReadonlySet<SourceLanguage> = new Set(["python"]);

/** A repo's runtime recall, `n` of `of`, and its must edges: right, contradicted, and left out of the precision as unjudged. */
type RuntimeCounts = { repo: string; n: number; of: number; right: number; contradicted: number; unjudged: number };

/**
 * Each repo's runtime score with Pyrefly's answers, for the pooled one. A must edge to a class the
 * runtime cannot name is not judged, and counted in `unjudged`: a class whose construction runs no
 * `__init__` or `__new__` of the repo, which the runtime sees start nothing of the repo, right or
 * wrong; and a class defined in a function that inherits an `__init__` or `__new__` of the repo,
 * whose construction the runtime sees start that one, with nothing that names the class. `folders`
 * are the repos' checkouts, in order.
 */
async function pyreflyRuntimeScores(folders: string[]): Promise<RuntimeCounts[]> {
  const scores: RuntimeCounts[] = [];
  for (const [i, repo] of RUNTIME_REPOS.entries()) {
    const folder = folders[i]!;
    const runtime = readRuntime(repo.name, repo.commit);
    if ("error" in runtime) throw new Error(runtime.error);
    const score = await withGraph(folder, repo.commit, { strategy: "type-based" }, (db) => scoreRuntime(db, runtime, languageTexts(folder, repo.commit, PYTHON_FILES)));
    const unjudged = score.must.withMay.notJudged.unnamedClass;
    scores.push({ repo: repo.name, n: score.recall.n, of: score.recall.of, right: score.must.asJudged.right, contradicted: score.must.asJudged.contradicted - unjudged, unjudged });
  }
  return scores;
}

describe("the recall gate on the 11 Python runtime keys", () => {
  const name = `pooled runtime recall is at least ${RECALL_FLOOR * 100}% and must precision at least ${MUST_PRECISION_FLOOR * 100}%, with at most ${UNJUDGED_CEILING} must edges unjudged`;
  pinnedTest(name, RUNTIME_REPOS.map((repo) => ({ repo, needs: [runtimeKeysNeed(repo)] })), async (...folders) => {
    const scores = await pyreflyRuntimeScores(folders);
    expect(scores).toHaveLength(RUNTIME_REPOS.length);
    const sum = (key: Exclude<keyof RuntimeCounts, "repo">): number => scores.reduce((a, s) => a + s[key], 0);
    const recall = sum("n") / sum("of");
    const precision = sum("right") / (sum("right") + sum("contradicted"));
    console.log(scores.map((s) => `${s.repo}: recall ${s.n}/${s.of}, must ${s.right} right ${s.contradicted} contradicted ${s.unjudged} unjudged`).join("\n"));
    console.log(`pooled: recall ${(recall * 100).toFixed(1)}%, must precision ${(precision * 100).toFixed(1)}%, ${sum("unjudged")} must edges unjudged`);
    expect(recall).toBeGreaterThanOrEqual(RECALL_FLOOR);
    expect(precision).toBeGreaterThanOrEqual(MUST_PRECISION_FLOOR);
    expect(sum("unjudged")).toBeLessThanOrEqual(UNJUDGED_CEILING);
  }, 3_600_000);
});
