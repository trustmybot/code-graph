// ty as Python's tool when `CODE_GRAPH_PYTHON_TOOL=ty` chooses it (rust/tools/src/ty.rs;
// docs/RUST_MIGRATION.md, "Python on ty"): the build indexes a Python repo through one `ty server`
// 1.5.0, and Pyrefly stays the tool when nothing chooses ty. The cases: the two mapping rules of
// ty's adapter, each held to what Python itself runs (a bare decorator `@obj` runs the first
// `__call__` of obj's class order; a call of a decorated name whose value ty does not know reaches
// the def the name declares, through its decorator's wrapper); the build on ty and on the default;
// ty's settings files, each held to what ty itself says of the repo; the environment ty reads;
// a ty that ends midway; and code-graph's install of its pinned ty from PyPI. The ty is a real one: the user's own ty
// 1.5.0 or later on the PATH, in a user install's or Homebrew's folder or in code-graph's tools
// folder, else code-graph's pinned copy installed into the test's state folder. These tests fail,
// never skip, without one. Each test asserts its case is present.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

/** Builds the repo in a process of its own, `env` over the test's, a variable undefined there left out, with ty's folder on the PATH; returns the graph's file and the build's stats. */
function build(dir: string, commit: string, env: Record<string, string | undefined>, searchPath: string): { graph: string; stats: BuildStats } {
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

/** The layer's note. */
function noteOf(graph: string): string {
  const db = openSqlite(graph, { readonly: true });
  try {
    return (db.query("SELECT strategy_note AS note FROM layers").get() as { note: string | null }).note ?? "";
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

describe("ty's settings files", () => {
  const LIBS = '[environment]\nextra-paths = ["libs"]\n';
  const TABLE = '[tool.ty.environment]\nextra-paths = ["libs"]\n';
  const BROKEN = "[environment\n";
  const NOT_TAKEN = "ty could not take all its settings: ";
  /** Calls `reqs.go`, of a module only `libs` holds. */
  const CODE = { "app/__init__.py": "", "app/main.py": lines("import reqs", "", "", "def main():", "    reqs.go()"), "libs/reqs.py": lines("def go():", "    return 1") };

  /** The files of an environment ty can read; ty reads one by its folders. */
  const environment = (dir: string) => ({ [`${dir}/pyvenv.cfg`]: "home = /usr/bin\n", [`${dir}/lib/python3.12/site-packages/x.py`]: "", [`${dir}/bin/python`]: "" });

  /** Whether the call resolves in the graph of a repo with these files, whether `ty check` finds no error in the repo's own folder, and the layer's note. */
  function indexed(name: string, files: Record<string, string>, untracked: Record<string, string> = {}): { resolves: boolean; inRepo: boolean; note: string } {
    const dir = path.join(scratch, name);
    const commit = gitRepo(dir, { ...CODE, ...files });
    for (const [file, text] of Object.entries(untracked)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    }
    const { graph } = build(dir, commit, { CODE_GRAPH_PYTHON_TOOL: "ty" }, [path.dirname(ty), "/usr/bin", "/bin"].join(path.delimiter));
    const checked = spawnSync(ty, ["check", "app"], { cwd: dir, encoding: "utf8", env: { ...process.env, TY_UV: "off" } });
    return { resolves: typedCalls(graph).some((c) => c.startsWith("main -> go:")), inRepo: checked.status === 0, note: noteOf(graph) };
  }

  test.each([
    ["ty.toml", { "ty.toml": LIBS }, true],
    ["the table of pyproject.toml", { "pyproject.toml": TABLE }, true],
    ["ty.toml before the table of pyproject.toml beside it", { "ty.toml": LIBS, "pyproject.toml": TABLE.replace("libs", "app") }, true],
    ["ty.toml in place of that table, whole", { "ty.toml": "", "pyproject.toml": TABLE }, false],
    ["ty.toml below the repo's root, which ty does not read for the repo", { "app/ty.toml": LIBS.replace("libs", "../libs") }, false],
  ] as [string, Record<string, string>, boolean][])("%s: a call resolves as ty resolves it in the repo itself", (name, files, resolves) => {
    const found = indexed(`settings-${name.replace(/\W+/g, "-")}`, files);
    expect(found).toMatchObject({ resolves, inRepo: resolves });
    expect(found.note).not.toContain(NOT_TAKEN);
  });

  test.each([
    ["ty.toml", { "ty.toml": BROKEN }, "ty.toml is not a valid `ty.toml`"],
    ["pyproject.toml", { "ty.toml": LIBS, "pyproject.toml": "[tool.ty\n" }, "pyproject.toml is not a valid `pyproject.toml`"],
  ] as [string, Record<string, string>, string][])("a broken %s is named in the note, and its settings are left out as in the repo itself", (name, files, said) => {
    const found = indexed(`broken-${name}`, files);
    expect(found).toMatchObject({ resolves: false, inRepo: false });
    expect(found.note).toContain(NOT_TAKEN);
    expect(found.note).toContain(said);
    expect(found.note).not.toContain(scratch);
  });

  test("a folder that only the repo's own folder holds is named with the settings file, and the other settings stand", () => {
    const found = indexed("untracked", { ".gitignore": ".venv/\n", "ty.toml": '[environment]\nextra-paths = ["libs", "made"]\n' }, { "made/other.py": "", ...environment(".venv") });
    expect(found).toMatchObject({ resolves: true, inRepo: true });
    expect(found.note).toContain(`${NOT_TAKEN}ty.toml: made does not point to a directory`);
  });

  test("a reason ty gives for the environment alone still names the settings file", () => {
    const { note } = indexed("environment-unread", { ".gitignore": ".venv/\n", "ty.toml": LIBS.replace("libs", "gone") }, { ".venv/pyvenv.cfg": "home = /usr/bin\n" });
    expect(note).toContain("ty could not read the Python environment it is given: ");
    expect(note).toContain("so not all of ty.toml may be in use");
  });

  test("an environment ty.toml names that is not the one chosen is named in the note", () => {
    const named = (python: string) => ({ ".gitignore": ".venv/\nenvs/\n", "ty.toml": `${LIBS}python = "${python}"\n` });
    const other = indexed("environment-other", named("envs/dev"), { ...environment(".venv"), ...environment("envs/dev") });
    expect(other.note).toContain("the Python environment ty.toml names (envs/dev) is not read");
    expect(other.resolves).toBe(true);
    expect(indexed("environment-same", named(".venv"), environment(".venv")).note).not.toContain("is not read");
  });
});

describe("the environment chosen for the repo is the one ty reads", () => {
  /** A construction runs `Shelf.__init__`, proven only where ty answers Mapping's own bases, which typeshed declares. */
  const SHELF = lines("from collections.abc import Mapping", "", "", "class Shelf(Mapping[str, str]):", "    def __init__(self):", "        self.kept = {}", "", "", "def stock():", "    Shelf()");
  /** `run` resolves only where ty reads the installed `keeps`, whose `keep` gives back what it takes. */
  const CODE = { ".gitignore": ".venv/\n", "app.py": lines("from keeps import keep", "", "", "class App:", "    def run(self):", "        return 1", "", "", "def main():", "    keep(App()).run()"), "shelf.py": SHELF };
  const KEEPS = lines("from typing import TypeVar", "", "T = TypeVar('T')", "", "", "def keep(x: T) -> T:", "    return x");
  const UNREAD = "ty could not read the Python environment it is given: ";

  function program(file: string, text: string): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\n${text}\n`);
    chmodSync(file, 0o755);
  }

  /** A stand-in Python installation that holds `keeps`: its interpreter answers as Python does of its folders. */
  function installation(name: string): { prefix: string; python: string } {
    const prefix = path.join(scratch, name);
    const site = path.join(prefix, "lib", "python3.12", "site-packages");
    mkdirSync(path.join(site, "keeps"), { recursive: true });
    writeFileSync(path.join(site, "keeps", "__init__.py"), KEEPS);
    const python = path.join(prefix, "bin", "python3.12");
    program(python, `echo '${JSON.stringify({ path: [site], prefix })}'`);
    return { prefix, python };
  }

  /** A virtual environment made by the real Python, its interpreter a link to that Python, holding `keeps`. */
  function virtual(dir: string): void {
    const made = spawnSync("python3", ["-m", "venv", "--without-pip", "--symlinks", dir], { encoding: "utf8" });
    if (made.status !== 0) throw new Error(`python3 -m venv failed: ${made.stderr}`);
    const lib = path.join(dir, "lib");
    const site = path.join(lib, readdirSync(lib)[0]!, "site-packages", "keeps");
    mkdirSync(site, { recursive: true });
    writeFileSync(path.join(site, "__init__.py"), KEEPS);
  }

  /** Whether the call the package types resolves, and the layer's note, with `pythons` first on the PATH; `made` adds to the repo's folder what git does not hold. */
  function indexed(name: string, pythons: string, made: (repo: string) => void = () => {}): { graph: string; resolves: boolean; note: string } {
    const dir = path.join(scratch, name);
    const commit = gitRepo(dir, CODE);
    made(dir);
    const { graph } = build(dir, commit, { CODE_GRAPH_PYTHON_TOOL: "ty" }, [pythons, path.dirname(ty), "/usr/bin", "/bin"].join(path.delimiter));
    return { graph, resolves: typedCalls(graph).includes("main -> run:5"), note: noteOf(graph) };
  }

  /** The `__init__` each construction in `stock` runs, as `name:line`. */
  function constructed(graph: string): string[] {
    const db = openSqlite(graph, { readonly: true });
    try {
      const rows = db.query("SELECT d.name AS name, d.start_line AS line FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE s.name = 'stock' AND d.name = '__init__'").all() as { name: string; line: number }[];
      return rows.map((r) => `${r.name}:${r.line}`);
    } finally {
      db.close();
    }
  }

  function expectRead(found: { resolves: boolean; note: string }): void {
    expect(found.note).not.toContain("environment");
    expect(found.resolves).toBe(true);
  }

  test("a Python on the PATH that is a link into its installation: a package installed there is read, with no note", () => {
    const links = path.join(scratch, "links");
    mkdirSync(links);
    symlinkSync(installation("linked").python, path.join(links, "python3"));
    expectRead(indexed("env-link", links));
  });

  test("a starter of another Python: the installation it reports is read, with no note", () => {
    const starters = path.join(scratch, "starters");
    program(path.join(starters, "python3"), `exec '${installation("started").python}' "$@"`);
    expectRead(indexed("env-starter", starters));
  });

  test("a virtual environment whose Python is a link keeps its own packages, at the top of the repo and on the PATH", () => {
    expectRead(indexed("env-top", path.join(scratch, "empty"), (repo) => virtual(path.join(repo, ".venv"))));
    const active = path.join(scratch, "active");
    virtual(active);
    expectRead(indexed("env-active", path.join(active, "bin")));
  });

  test("an environment ty cannot read is named once in the note, with what to do", () => {
    const gone = path.join(scratch, "gone");
    program(path.join(gone, "python3"), `echo '{"path": [], "prefix": "${gone}"}'`);
    const onPath = indexed("env-gone", gone);
    expect(onPath.resolves).toBe(false);
    expect(onPath.note.split("Python environment")).toHaveLength(2);
    expect(onPath.note).toContain(UNREAD);
    expect(onPath.note).toContain("make a virtual environment at the top of the repo (`python3 -m venv .venv`) and install them there");
    const top = indexed("env-broken", gone, (repo) => {
      mkdirSync(path.join(repo, ".venv"));
      writeFileSync(path.join(repo, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
    });
    expect(top.note).toContain(UNREAD);
    expect(top.note).toContain("make that environment again and install them there");
  });

  test("a class with a base of the standard library keeps its construction's `__init__`, as with no environment to read", () => {
    const active = path.join(scratch, "standard");
    virtual(active);
    for (const [name, pythons] of [["standard-read", path.join(active, "bin")], ["standard-unread", path.join(scratch, "empty")]] as const) {
      const { graph } = indexed(name, pythons);
      expect(constructed(graph)).toEqual(["__init__:5"]);
    }
  });

  test("a Python that does not say where its packages are: one note, which names it", () => {
    const mute = path.join(scratch, "mute");
    program(path.join(mute, "python3"), "exit 3");
    const { note } = indexed("env-mute", mute);
    expect(note.split("Python environment")).toHaveLength(2);
    expect(note).toContain(`no Python environment found: the Python on the PATH (${path.join(mute, "python3")}) did not say where its packages are (it exited 3)`);
  });
});

describe("a tool reads no installed package but those of the environment chosen, whatever the shell has set", () => {
  /** `run` resolves only where a tool reads the installed `keeps`; `go` is New's or Old's by the Python version ty takes. */
  const CODE = {
    ".gitignore": "env*/\n",
    "app.py": lines("from keeps import keep", "", "", "class App:", "    def run(self):", "        return 1", "", "", "def main():", "    keep(App()).run()"),
    "version.py": lines("import sys", "", "", "class New:", "    def go(self):", "        return 1", "", "", "class Old:", "    def go(self):", "        return 2", "", "", "def pick():", "    if sys.version_info >= (3, 10):", "        return New()", "    return Old()", "", "", "def by_version():", "    pick().go()"),
  };
  const RUN = "main -> run:5";

  /** A virtual environment of an old Python that holds `keeps`, whose interpreter answers with the package folders its shell gives it too; returns its package folder. */
  function environment(dir: string): string {
    const site = path.join(dir, "lib", "python3.8", "site-packages");
    mkdirSync(path.join(site, "keeps"), { recursive: true });
    mkdirSync(path.join(dir, "bin"));
    writeFileSync(path.join(dir, "pyvenv.cfg"), "home = /usr/bin\nversion = 3.8.0\n");
    writeFileSync(path.join(site, "keeps", "__init__.py"), lines("from typing import TypeVar", "", "T = TypeVar('T')", "", "", "def keep(x: T) -> T:", "    return x"));
    writeFileSync(path.join(dir, "bin", "python3"), `#!/bin/sh\necho "{\\"path\\": [\\"$PYTHONPATH\\"], \\"prefix\\": \\"${dir}\\"}"\n`);
    chmodSync(path.join(dir, "bin", "python3"), 0o755);
    return site;
  }

  /** Each way a shell names packages, by what it sets; none of them for "nothing". */
  function shells(name: string): Record<string, { env?: Record<string, string>; first?: string }> {
    const dir = path.join(scratch, `${name}-shell`);
    const site = environment(dir);
    const settings = path.join(scratch, `${name}-settings`);
    for (const folder of [path.join(settings, "ty"), path.join(settings, ".config", "ty")]) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, "ty.toml"), `[environment]\nextra-paths = [${JSON.stringify(site)}]\n`);
    }
    return {
      nothing: {},
      VIRTUAL_ENV: { env: { VIRTUAL_ENV: dir } },
      CONDA_PREFIX: { env: { CONDA_PREFIX: dir } },
      PATH: { first: path.join(dir, "bin") },
      PYTHONPATH: { env: { PYTHONPATH: site } },
      XDG_CONFIG_HOME: { env: { XDG_CONFIG_HOME: settings } },
      HOME: { env: { HOME: settings } },
    };
  }

  /** The repo's calls and the layer's note as each shell has them, with the environments `tops` at the top of the repo. */
  function inEachShell(name: string, tool: "ty" | "pyrefly", tops: string[], files: Record<string, string> = {}): { shell: string; calls: string[]; note: string }[] {
    const dir = path.join(scratch, name);
    const commit = gitRepo(dir, { ...CODE, ...files });
    for (const top of tops) environment(path.join(dir, top));
    const program = path.dirname(tool === "ty" ? ty : pyrefly());
    return Object.entries(shells(name)).map(([shell, { env = {}, first }]) => {
      const searchPath = [...(first ? [first] : []), program, "/usr/bin", "/bin"].join(path.delimiter);
      const { graph } = build(dir, commit, { VIRTUAL_ENV: undefined, CONDA_PREFIX: undefined, PYTHONPATH: undefined, XDG_CONFIG_HOME: undefined, ...env, CODE_GRAPH_PYTHON_TOOL: tool }, searchPath);
      return { shell, calls: typedCalls(graph), note: noteOf(graph) };
    });
  }

  test.each(["ty", "pyrefly"] as const)("with two environments at the top of the repo, %s reads the packages of none, and its answers are the same in each shell", (tool) => {
    const built = inEachShell(`two-${tool}`, tool, ["env1", "env2"]);
    for (const { shell, calls, note } of built) {
      expect({ shell, reads: calls.includes(RUN), calls }).toEqual({ shell, reads: false, calls: built[0]!.calls });
      expect(note).toContain("calls into installed packages are left unresolved");
    }
    // The standard library is read, and ty takes its own default for the Python version, not an environment's.
    if (tool === "ty") expect(built[0]!.calls.filter((call) => call.startsWith("by_version -> go:"))).toEqual(["by_version -> go:5"]);
  });

  test("with an environment chosen that lacks a package, ty does not take it from the shell", () => {
    const built = inEachShell("one-ty", "ty", ["env1"]);
    for (const { shell, calls } of built) expect({ shell, reads: calls.includes(RUN) }).toEqual({ shell, reads: true });
    const dir = path.join(scratch, "one-ty");
    rmSync(path.join(dir, "env1", "lib", "python3.8", "site-packages", "keeps"), { recursive: true });
    const site = path.join(scratch, "one-ty-shell", "lib", "python3.8", "site-packages");
    const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
    const { graph } = build(dir, commit, { PYTHONPATH: site, CODE_GRAPH_PYTHON_TOOL: "ty" }, [path.dirname(ty), "/usr/bin", "/bin"].join(path.delimiter));
    expect(typedCalls(graph)).not.toContain(RUN);
  });

  test("the folders the Python on the PATH takes from PYTHONPATH are read, as that Python is the one chosen", () => {
    const dir = path.join(scratch, "path-ty");
    const commit = gitRepo(dir, CODE);
    const chosen = path.join(scratch, "path-chosen");
    const site = environment(path.join(scratch, "path-shell"));
    rmSync(path.join(environment(chosen), "keeps"), { recursive: true });
    const { graph } = build(dir, commit, { PYTHONPATH: site, CODE_GRAPH_PYTHON_TOOL: "ty" }, [path.join(chosen, "bin"), path.dirname(ty), "/usr/bin", "/bin"].join(path.delimiter));
    expect(typedCalls(graph)).toContain(RUN);
  });

  test("an environment ty.toml names is not read when none is chosen, and the note says so", () => {
    const named = path.join(scratch, "named");
    environment(named);
    const [built] = inEachShell("named-ty", "ty", ["env1", "env2"], { "ty.toml": `[environment]\npython = ${JSON.stringify(named)}\n` });
    expect(built!.calls).not.toContain(RUN);
    expect(built!.note).toContain(`the Python environment ty.toml names (${named}) is not read, as none is chosen for the repo`);
  });
});

describe("a ty that ends midway", () => {
  const CALLS = 3000;
  const FILES = {
    "app.py": lines("class Base:", "    pass", "", "", "class App(Base):", "    pass", "", "", "def go():", "    return 1"),
    "main.py": lines("from app import go", "", "", "def main():", ...Array.from({ length: CALLS }, () => "    go()")),
  };

  /** A `ty` in a folder of its own whose server answers so many requests of one method, then ends. */
  function endsAfter(answered: number): string {
    const dir = path.join(scratch, `ends-${answered}`);
    mkdirSync(dir, { recursive: true });
    const script = path.join(dir, "ends.ts");
    writeFileSync(
      script,
      `const real = Bun.spawn([${JSON.stringify(ty)}, "server"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
async function* messages(stream) {
  let held = Buffer.alloc(0);
  for await (const chunk of stream) {
    held = Buffer.concat([held, chunk]);
    for (;;) {
      const head = held.indexOf("\\r\\n\\r\\n");
      if (head < 0) break;
      const end = head + 4 + Number(/content-length: *(\\d+)/i.exec(held.subarray(0, head).toString())[1]);
      if (held.length < end) break;
      yield { whole: held.subarray(0, end), body: JSON.parse(held.subarray(head + 4, end).toString()) };
      held = held.subarray(end);
    }
  }
}
const asked = new Set();
(async () => {
  for await (const { whole, body } of messages(Bun.stdin.stream())) {
    if (body.method === "textDocument/definition" && body.params.textDocument.uri.endsWith("/main.py")) {
      if (asked.size === ${answered}) continue;
      asked.add(body.id);
    }
    real.stdin.write(whole);
    real.stdin.flush();
  }
  real.kill();
  process.exit(0);
})();
let left = ${answered};
if (left === 0) setTimeout(end, 5000);
function end() {
  real.kill("SIGKILL");
  process.exit(3);
}
for await (const { whole, body } of messages(real.stdout)) {
  await Bun.write(Bun.stdout, whole);
  if (body.method === undefined && asked.has(body.id) && --left === 0) end();
}
`,
    );
    const program = path.join(dir, "ty");
    writeFileSync(program, `#!/bin/sh\n[ "$1" = server ] || exec '${ty}' "$@"\nexec '${process.execPath}' '${script}'\n`);
    chmodSync(program, 0o755);
    return dir;
  }

  function indexed(answered: number): { resolved: number; failed: number; note: string } {
    const dir = path.join(scratch, `midway-${answered}`);
    const commit = gitRepo(dir, FILES);
    const { graph } = build(dir, commit, { CODE_GRAPH_PYTHON_TOOL: "ty" }, [endsAfter(answered), "/usr/bin", "/bin"].join(path.delimiter));
    const db = openSqlite(graph, { readonly: true });
    try {
      const count = (where: string) => (db.query(`SELECT count(*) AS n FROM edges e JOIN symbols s ON s.id = e.src_id WHERE s.name = 'main' AND ${where}`).get() as { n: number }).n;
      return { resolved: count("e.strategy = 'type-based' AND e.call_state = 'resolved'"), failed: count("e.call_state = 'unresolved'"), note: noteOf(graph) };
    } finally {
      db.close();
    }
  }

  test("keeps the answers it had given, and the note counts the calls left", () => {
    const { resolved, failed, note } = indexed(1000);
    const [, left] = /(\d+) calls in 1 file got no answer and are stored unresolved, such as `go` at main\.py:\d+ \(ty stopped \(3\)\)/.exec(note) ?? [];
    expect(Number(left)).toBe(failed);
    expect(resolved).toBeGreaterThan(0);
    expect(failed).toBeGreaterThan(0);
    expect(resolved + failed).toBe(CALLS);
    expect(note).toContain("so type-based resolution");
  });

  test("with no call answered, name-based resolution makes the edges", () => {
    const { resolved, note } = indexed(0);
    expect(resolved).toBe(0);
    expect(note).toContain("failed (ty stopped (3))");
  });
});

describe("code-graph's own ty", () => {
  test("the find order finds the ty it uses, at 1.5.0 or later", () => {
    const found = JSON.parse(addon().toolsFindCopy(JSON.stringify({ tool: "ty" }), JSON.stringify({ searchPath: path.dirname(ty), stateDir }))) as { path?: string; version?: string };
    expect(found.path).toBe(ty);
    expect(found.version).toMatch(/^ty 1\.(?:[5-9]|\d\d)\./);
  });
});
