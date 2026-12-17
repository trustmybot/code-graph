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
import { nativeAddonPath } from "../../../src/native/index.ts";
import { gitRepo } from "../../lib/project.ts";
import { openSqlite } from "../../lib/graph-file.ts";
import type { BuildRun } from "./build-types-run.ts";
import { ensureNativeAddon } from "./parity.ts";
import { pyrefly } from "./pyrefly-tool.ts";

setDefaultTimeout(300_000);

const RUNNER = path.join(import.meta.dir, "build-types-run.ts");
const TYPESCRIPT_SCRIPT = path.join(import.meta.dir, "..", "..", "..", "src", "languages", "typescript", "process.ts");

type Addon = {
  toolsFindCopy(copy: string, places: string): string;
  toolsInstallNamed(tool: string, places: string, platform: string | null): string;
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

beforeAll(() => {
  ensureNativeAddon();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-ty-")));
  stateDir = path.join(scratch, "state");
  mkdirSync(path.join(stateDir, "tools"), { recursive: true });
  ty = ownTy();
  if (ty === "") {
    // No ty of the user's: code-graph's pinned 1.5.0, downloaded from PyPI and checked against the pin.
    const installed = JSON.parse(addon().toolsInstallNamed("ty", JSON.stringify({ searchPath: path.join(scratch, "empty"), stateDir }), null)) as { installed?: string; failed?: string };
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

describe("code-graph's own ty", () => {
  test("the find order finds the ty it uses, at 1.5.0 or later", () => {
    const found = JSON.parse(addon().toolsFindCopy(JSON.stringify({ tool: "ty" }), JSON.stringify({ searchPath: path.dirname(ty), stateDir }))) as { path?: string; version?: string };
    expect(found.path).toBe(ty);
    expect(found.version).toMatch(/^ty 1\.(?:[5-9]|\d\d)\./);
  });
});
