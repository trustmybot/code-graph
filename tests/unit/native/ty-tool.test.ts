// ty as Python's tool when `CODE_GRAPH_PYTHON_TOOL=ty` chooses it (rust/tools/src/ty.rs;
// docs/RUST_MIGRATION.md, "Python on ty"): the build indexes a Python repo through one `ty server`
// 1.5.0, and Pyrefly stays the tool when nothing chooses ty. The cases: the two mapping rules of
// ty's adapter, each held to what Python itself runs (a bare decorator `@obj` runs the first
// `__call__` of obj's class order; a call of a decorated name whose value ty does not know reaches
// the def the name declares, through its decorator's wrapper); the build on ty and on the default;
// and code-graph's install of its pinned ty from PyPI. The ty is a real one: the user's own ty
// 1.5.0 or later on the PATH, in a user install's or Homebrew's folder or in code-graph's tools
// folder, else code-graph's pinned copy installed into the test's state folder. These tests fail,
// never skip, without one. Each test asserts its case is present.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, type BuildStats, type CopyPlaces } from "../../../src/index.ts";
import type { ToolAnswer, ToolCall, ToolNode } from "../../../src/languages/contract.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { gitRepo } from "../../lib/project.ts";
import { openSqlite } from "../../lib/graph-file.ts";
import type { BuildRun } from "./build-types-run.ts";
import { ensureNativeAddon, lines } from "./parity.ts";
import { pyrefly } from "./pyrefly-tool.ts";
import { privateStateDir } from "../../lib/private-folder.ts";

setDefaultTimeout(300_000);

const RUNNER = path.join(import.meta.dir, "build-types-run.ts");
const TYPESCRIPT_SCRIPT = path.join(import.meta.dir, "..", "..", "..", "src", "languages", "typescript", "process.ts");

type Addon = {
  toolsFindCopy(copy: string, places: string): string;
  toolsInstallNamed(tool: string, places: string, platform: string | null): Promise<string>;
  tyAnswer(input: string, program: string, stateDir: string): string;
  pyreflyAnswer(input: string, program: string, stateDir: string): string;
};
const addon = (): Addon => createRequire(import.meta.url)(nativeAddonPath()) as Addon;

/** A bare decorator: `@hook` applies `type(hook).__call__`, written on Hook's base. */
const BARE_DECORATOR = [
  "class Base:",
  "    def __call__(self, fn):",
  "        return fn",
  "",
  "",
  "class Hook(Base):",
  "    pass",
  "",
  "",
  "hook = Hook()",
  "",
  "",
  "@hook",
  "def handler():",
  "    return 1",
  "",
].join("\n");

/** A decorated name: `other` is plain's `inner`, which runs `other` itself. */
const DECORATED_NAME = [
  "def plain(fn):",
  "    def inner(*args):",
  "        return fn(*args)",
  "    return inner",
  "",
  "",
  "@plain",
  "def other():",
  "    return 2",
  "",
  "",
  "def main():",
  "    other()",
  "",
].join("\n");

/** What Python runs: each Python function called while `main` of the module runs, as `file:qualname`. */
const RUNTIME = [
  "import importlib.util, sys",
  "spec = importlib.util.spec_from_file_location('m', sys.argv[1])",
  "m = importlib.util.module_from_spec(spec)",
  "seen = []",
  "def profile(frame, event, arg):",
  "    if event == 'call' and frame.f_code.co_filename == sys.argv[1]:",
  "        seen.append(frame.f_code.co_qualname)",
  "sys.setprofile(profile)",
  "spec.loader.exec_module(m)",
  "if hasattr(m, 'main'):",
  "    m.main()",
  "sys.setprofile(None)",
  "print('\\n'.join(seen))",
].join("\n");

let scratch: string;
let stateDir: string;
let ty: string;

/** The user's own ty at 1.5.0 or later in one of its usual places; "" when none is. */
function ownTy(): string {
  const candidates = [
    Bun.which("ty") ?? "",
    path.join(homedir(), ".local", "bin", "ty"),
    "/opt/homebrew/bin/ty",
    "/usr/local/bin/ty",
    process.env.CODE_GRAPH_STATE_DIR ? path.join(process.env.CODE_GRAPH_STATE_DIR, "tools", "ty", "bin", "ty") : "",
    path.join(homedir(), ".local", "state", "code-graph", "tools", "ty", "bin", "ty"),
  ];
  for (const candidate of candidates) {
    if (candidate === "" || !existsSync(candidate)) continue;
    const version = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    const numbers = /^ty (\d+)\.(\d+)\.(\d+)/.exec(version.stdout ?? "");
    if (version.status === 0 && numbers && Number(numbers[1]) * 1e6 + Number(numbers[2]) * 1e3 + Number(numbers[3]) >= 1_005_000) return candidate;
  }
  return "";
}

beforeAll(async () => {
  ensureNativeAddon();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-ty-")));
  stateDir = privateStateDir();
  mkdirSync(path.join(stateDir, "tools"), { recursive: true });
  ty = ownTy();
  if (ty === "") {
    // No ty of the user's: code-graph's pinned 1.5.0, downloaded from PyPI and checked against the pin.
    const installed = JSON.parse(await addon().toolsInstallNamed("ty", JSON.stringify({ searchPath: path.join(scratch, "empty"), stateDir }), null)) as { installed?: string; failed?: string };
    if (installed.installed === undefined) throw new Error(`no ty 1.5.0 or later found, and code-graph's install of its pinned ty failed: ${installed.failed}`);
    ty = installed.installed;
  }
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** The functions of the module Python runs, in the order it starts them. */
function runs(text: string): string[] {
  const file = path.join(scratch, `runtime-${Math.random().toString(36).slice(2)}.py`);
  writeFileSync(file, text);
  const child = spawnSync("python3", ["-I", "-c", RUNTIME, file], { encoding: "utf8" });
  if (child.status !== 0) throw new Error(`python3 failed: ${child.stderr}`);
  return child.stdout.trim().split("\n");
}

/** Builds the repo in a process of its own, `env` over the test's, with ty's folder on the PATH; returns the graph's file and the build's stats. */
function build(dir: string, commit: string, env: Record<string, string>, searchPath: string): { graph: string; stats: BuildStats } {
  const graph = path.join(dir, "..", `${path.basename(dir)}-${Object.keys(env).join("-") || "default"}.db`);
  const run: BuildRun = { repoDir: dir, commit, layer: BASE_LAYER, force: true, strategy: "type-based", places: { searchPath, stateDir } satisfies CopyPlaces, native: graph, typescriptScript: TYPESCRIPT_SCRIPT };
  const child = spawnSync(process.execPath, [RUNNER, JSON.stringify(run)], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PATH: `${searchPath}${path.delimiter}${process.env.PATH ?? ""}`, CODE_GRAPH_PYTHON_TOOL: "", ...env },
  });
  if (child.status !== 0) throw new Error(`the build failed (${child.status}): ${child.stderr}`);
  return { graph, stats: (JSON.parse(child.stdout.trim().split("\n").at(-1)!) as { native: BuildStats }).native };
}

/** The graph's resolved type-based call edges, as `caller -> callee:line`. */
function typedCalls(graph: string): string[] {
  const db = openSqlite(graph, { readonly: true });
  try {
    return (
      db
        .query(
          "SELECT s.name AS caller, d.name AS callee, d.start_line AS line FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.strategy = 'type-based' AND e.call_state = 'resolved' ORDER BY s.name, d.name",
        )
        .all() as { caller: string; callee: string; line: number }[]
    ).map((e) => `${e.caller} -> ${e.callee}:${e.line}`);
  } finally {
    db.close();
  }
}

/** The layer's built_with record. */
function builtWith(graph: string): Record<string, { whose?: string; path?: string; tool?: string; packages?: string }> {
  const db = openSqlite(graph, { readonly: true });
  try {
    return JSON.parse((db.query("SELECT built_with FROM layers").get() as { built_with: string }).built_with);
  } finally {
    db.close();
  }
}

describe("the mapping rules of ty's adapter follow what Python runs", () => {
  test("a bare decorator `@hook` runs the first `__call__` of Hook's order, Base's", () => {
    expect(runs(BARE_DECORATOR)).toContain("Base.__call__");
  });

  test("a call of a decorated name runs its decorator's wrapper, which runs the def the name declares", () => {
    const seen = runs(DECORATED_NAME);
    expect(seen.slice(seen.indexOf("main"))).toEqual(["main", "plain.<locals>.inner", "other"]);
  });
});

describe("the build on ty", () => {
  test("CODE_GRAPH_PYTHON_TOOL=ty indexes the repo through `ty server` 1.5.0 or later, each rule's edge as Python runs it; with nothing chosen, Pyrefly answers", () => {
    const dir = path.join(scratch, "repo");
    const commit = gitRepo(dir, { "app.py": BARE_DECORATOR, "deco.py": DECORATED_NAME, "pyproject.toml": "" });
    const searchPath = [path.dirname(ty), path.dirname(pyrefly()), path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter);

    const onTy = build(dir, commit, { CODE_GRAPH_PYTHON_TOOL: "ty" }, searchPath);
    const tyRecord = builtWith(onTy.graph);
    expect(Object.keys(tyRecord)).toContain("ty");
    expect(tyRecord.Pyrefly).toBeUndefined();
    expect(tyRecord.ty!.path).toBe(ty);
    expect(tyRecord.ty!.tool).toMatch(/^ty 1\.(?:[5-9]|\d\d)\./);
    const calls = typedCalls(onTy.graph);
    // `@hook`, applied by app.py itself: Base.__call__ (line 2); `other()` in main: other itself,
    // whose node starts at its decorator (line 7), not plain's inner.
    expect(calls).toContain("app.py -> __call__:2");
    expect(calls).toContain("main -> other:7");
    expect(calls).not.toContain("main -> inner:2");

    const onDefault = build(dir, commit, {}, searchPath);
    const defaultRecord = builtWith(onDefault.graph);
    expect(Object.keys(defaultRecord)).toContain("Pyrefly");
    expect(defaultRecord.ty).toBeUndefined();
  });
});

/** A repo whose calls need the modules: a fixture typed by what the def it returns returns, a value a call returns, and constructions, one through a class ty knows the whole order of. */
const MODULES: Record<string, string> = {
  "pkg/__init__.py": "",
  "pkg/app.py": lines(
    "import enum",
    "",
    "",
    "class Client:",
    "    def get(self, path):",
    "        return path",
    "",
    "",
    "class App:",
    "    def __init__(self):",
    "        self.client = Client()",
    "",
    "    def run(self):",
    "        return self.client.get('/')",
    "",
    "",
    "def make():",
    "    return App()",
    "",
    "",
    "class Color(enum.Enum):",
    "    RED = 1",
    "",
    "    def __init__(self, v):",
    "        self.v = v",
    "",
    "",
    "class Lost(missing.Base):",
    "    def __init__(self):",
    "        pass",
    "",
    "",
    "def make_handler():",
    "    def handler():",
    "        return 1",
    "    return handler",
    "",
    "",
    "h = make_handler()",
    "",
    "",
    "def main():",
    "    a = make()",
    "    a.run()",
    "    App()",
    "    Color(1)",
    "    Lost()",
    "    h()",
    "    unknown_thing.run()",
  ),
  "tests/conftest.py": lines("import pytest", "from pkg.app import make", "", "", "@pytest.fixture", "def app():", "    return make()"),
  "tests/test_app.py": lines("def test_run(app):", "    app.run()", "    app.client.get('/')"),
};

/** Each call of the repo as `file:name` and what the tool's answers give it: each node as `name@line`, or the answer's state. */
function answersOf(repo: Record<string, string>, tool: "ty" | "pyrefly"): string[] {
  const nodes: ToolNode[] = [];
  const calls: ToolCall[] = [];
  const files: [string, string][] = [];
  for (const [file, text] of Object.entries(repo)) {
    files.push([file, text]);
    const { symbols, edges } = extractFileNative("python", file, text);
    for (const s of symbols) {
      if (s.kind !== "file" && s.kind !== "field" && s.unnamed !== 1) nodes.push({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line });
    }
    for (const e of edges) if (e.call === 1 && e.pos !== undefined) calls.push({ path: file, pos: e.pos, name: e.dst_name });
  }
  const input = JSON.stringify({ files, reads: repo, nodes, calls });
  const out = JSON.parse(tool === "ty" ? addon().tyAnswer(input, ty, process.env.CODE_GRAPH_STATE_DIR!) : addon().pyreflyAnswer(input, pyrefly(), process.env.CODE_GRAPH_STATE_DIR!)) as { answers: ToolAnswer[] } | { unavailable: string };
  if ("unavailable" in out) throw new Error(out.unavailable);
  return calls.map((c, i) => {
    const a = out.answers[i]!;
    return `${c.path}:${c.name} ${"nodes" in a ? a.nodes.map((n) => `${nodes[n]!.name}@${nodes[n]!.start}`).join(" ") : "state" in a ? a.state : "no call"}`;
  });
}

describe("the modules on ty's answers", () => {
  test("the fixture module, value following and the constructions answer on ty as on Pyrefly; a question ty does not answer gives no edge", () => {
    const onTy = answersOf(MODULES, "ty");
    // The fixture `app` returns make(), which returns App(): its calls in the test resolve, through
    // the second run's overlay given to the same server.
    expect(onTy).toContain("tests/test_app.py:run run@13");
    expect(onTy).toContain("tests/test_app.py:get get@5");
    // A value a call returns: h holds make_handler's handler.
    expect(onTy).toContain("pkg/app.py:h handler@34 make_handler@33");
    // A construction runs App's __init__; an enum's runs its metaclass, and Lost's order holds a
    // base ty does not answer: the class alone.
    expect(onTy).toContain("pkg/app.py:App App@9 __init__@10");
    expect(onTy).toContain("pkg/app.py:Color Color@21");
    expect(onTy).toContain("pkg/app.py:Lost Lost@28");
    expect(onTy).toContain("pkg/app.py:run unresolved");
    // Every other call as on Pyrefly; Pyrefly, which types Lost's unknown base as Any, gives
    // Lost's __init__ too.
    const other = (answers: string[]) => answers.filter((a) => !a.startsWith("pkg/app.py:Lost "));
    expect(other(onTy)).toEqual(other(answersOf(MODULES, "pyrefly")));
  });
});

describe("code-graph's own ty", () => {
  test("the find order finds the ty it uses, at 1.5.0 or later", () => {
    const found = JSON.parse(addon().toolsFindCopy(JSON.stringify({ tool: "ty" }), JSON.stringify({ searchPath: path.dirname(ty), stateDir }))) as { path?: string; version?: string };
    expect(found.path).toBe(ty);
    expect(found.version).toMatch(/^ty 1\.(?:[5-9]|\d\d)\./);
  });
});
