// Type-based resolution for Python (trustmybot/tmb#347): pyright, code-graph's pinned copy in its tools folder, makes the edges of a
// repo's Python calls. It is asked and never imitated (CODE_GRAPH.md, "Name-based and type-based resolution"):
// - resolved, when the callee's declaration is exactly one node of the graph;
// - external, when every declaration is outside the repo: the standard library, or a package the
//   repo's own virtual environment installs;
// - unresolved, otherwise: no answer, a declaration that is no node, or an answer for another call.
// The page's rules for Python, each with its fixture: overload stubs are one function; a function or
// a class inside another is a node; the environment is the developer's own, with the project
// config, and only the Python on the PATH is started, to ask where its packages are; a construction resolves to the class; a
// call in unreachable code or under `if TYPE_CHECKING:` is a call like any other; an answer for
// another call is no answer; the tool's answer stands. The fixtures are small programs of their
// own; each expectation is read off the rule, not off the graph's output.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { layerNoteText, openGraphDb } from "../../src/database/db.ts";
import { loadPyright } from "../../src/languages/python/load.ts";
import { askPackagePaths, chooseEnvironment, type EnvironmentFacts, NO_ENVIRONMENT, pythonOn, gitTracks, runInterpreter } from "../../src/languages/python/tool.ts";
import { NODE } from "../../src/languages/python/syntax.ts";
import { machinePlaces, toolFolder } from "../../src/tooling/tool-copy.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, savedEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(30_000);

// Type-based resolution loads pyright from code-graph's tools folder; the setup installs code-graph's pinned copy there.
beforeAll(installPinnedTools);

let project: string;
// The test's own PATH: a folder of programs it writes, then one that holds git alone. Each test
// starts with a stand-in `python3` there that names no package folder, so type-based resolution runs with no
// Python on the machine; a test that needs no Python on the PATH removes it.
let bin: string;
let gitOnly: string;

/** The Python on the PATH the tests were started with, if any: a test that needs a real one skips without it. */
const REAL_PYTHON = pythonOn(process.env.PATH ?? "");
if (REAL_PYTHON === null) console.warn("skipped: the tests of python-tool.test.ts that need Python: none on PATH");

/** A program in the test's bin folder (or another), as a shell script. */
function program(name: string, script: string, dir = bin): string {
  const file = path.join(dir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
  return file;
}

/** A stand-in Python that writes its arguments to `asked` beside it and names these folders as its import path. */
function fakePython(paths: readonly string[], dir = bin): string {
  return program("python3", `printf '%s\\n' "$@" > '${path.join(dir, "asked")}'\necho '${JSON.stringify({ path: paths, prefix: "/fake/prefix" })}'`, dir);
}

function write(files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
}

/** Commits the files, and writes the untracked ones (a virtual environment) beside them. */
function commit(files: Record<string, string>, untracked: Record<string, string> = {}): string {
  write({ ".gitignore": ".code-graph/\n.venv/\nvenv/\nenv/\n", ...files });
  write(untracked);
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  return git(project, "rev-parse", "HEAD");
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-tool-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  setEnv("PATH", `${bin}${path.delimiter}${gitOnly}`);
  fakePython([]);
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  restoreEnv();
  rmSync(project, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
  rmSync(gitOnly, { recursive: true, force: true });
});

type CallRow = { src: string; dst_name: string; line: number; dst: string | null; dst_start: number | null; call_state: string; strategy: string };

/** Every call of the layer, with where it resolves. */
function calls(db: Database, layer: string): CallRow[] {
  return db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, e.line, d.path || ':' || d.qualified_name AS dst, d.start_line AS dst_start, e.call_state, e.strategy
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = ? AND e.call_state IS NOT NULL ORDER BY s.path, e.line, e.dst_name`,
    )
    .all(layer) as CallRow[];
}

/** The one call of `name` that `src` makes on `line`, or anywhere in it when no line is given. */
function call(rows: CallRow[], src: string, name: string, line?: number): CallRow {
  const found = rows.filter((r) => r.src === src && r.dst_name === name && (line === undefined || r.line === line));
  if (found.length !== 1) throw new Error(`${found.length} calls of ${name} in ${src}${line === undefined ? "" : ` on line ${line}`}: ${JSON.stringify(rows.filter((r) => r.src === src))}`);
  return found[0]!;
}

/** The repo's graph built by type-based resolution, and its stats. */
async function typeBased(files: Record<string, string>, untracked: Record<string, string> = {}) {
  const sha = commit(files, untracked);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  return { db, rows: calls(db, "b"), stats };
}

const lines = (...l: string[]) => `${l.join("\n")}\n`;

/** A virtual environment at `dir` that installs one package, as a tool that makes one leaves it. */
function environment(dir: string, pkg: Record<string, string>): Record<string, string> {
  const files: Record<string, string> = { [`${dir}/pyvenv.cfg`]: "home = /usr/bin\ninclude-system-site-packages = false\nversion = 3.12.0\n" };
  for (const [file, text] of Object.entries(pkg)) files[`${dir}/lib/python3.12/site-packages/${file}`] = text;
  return files;
}

const INKWELL = { "inkwell/__init__.py": lines("def blot(n):", "    return n") };

describe("type-based resolution for Python, pyright", () => {
  test("resolves a call across files, a method on a value whose class only a return type says, and records the strategy", async () => {
    const { db, rows, stats } = await typeBased({
      "shop/basket.py": lines("class Basket:", "    def weigh(self):", "        return 2", "", "", "def fill() -> Basket:", "    return Basket()"),
      "shop/till.py": lines("from shop.basket import fill", "", "", "def ring():", "    return fill().weigh()"),
    });
    expect(stats.strategyNote).toBeNull();
    expect(call(rows, "shop/till.py:ring", "fill")).toMatchObject({ dst: "shop/basket.py:fill", call_state: "resolved", strategy: "type-based" });
    expect(call(rows, "shop/till.py:ring", "weigh")).toMatchObject({ dst: "shop/basket.py:Basket.weigh", call_state: "resolved", strategy: "type-based" });
    db.close();
  });

  test("a call of the standard library is external, from the stubs code-graph carries", async () => {
    const { db, rows } = await typeBased({ "util/paths.py": lines("import os.path", "", "", "def joined(a, b):", "    return os.path.join(a, b)", "", "", "def size(xs):", "    return len(xs)") });
    expect(call(rows, "util/paths.py:joined", "join")).toMatchObject({ dst: null, call_state: "external", strategy: "type-based" });
    expect(call(rows, "util/paths.py:size", "len")).toMatchObject({ dst: null, call_state: "external", strategy: "type-based" });
    db.close();
  });

  test("a call of a parameter is unresolved: the declaration is no node", async () => {
    const { db, rows } = await typeBased({ "util/apply.py": lines("def apply(fn):", "    return fn()") });
    expect(call(rows, "util/apply.py:apply", "fn")).toMatchObject({ dst: null, call_state: "unresolved", strategy: "type-based" });
    db.close();
  });

  test("an import under a new name resolves the function it names", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/stamp.py": lines("def press(x):", "    return x"),
      "pkg/use.py": lines("from pkg.stamp import press as squash", "", "", "def go():", "    return squash(1)"),
    });
    expect(call(rows, "pkg/use.py:go", "press")).toMatchObject({ dst: "pkg/stamp.py:press", call_state: "resolved" });
    db.close();
  });
});

describe("every edge of type-based resolution is placed where its name is written", () => {
  test("a call, a method call and a parent class each keep the position of the name they call", async () => {
    const text = lines("class Crate:", "    def lid(self):", "        return 1", "", "", "class Box(Crate):", "    pass", "", "", "def pack():", "    return Box().lid()");
    const { db } = await typeBased({ "store/box.py": text });
    const rows = db
      .query(`SELECT e.dst_name AS name, e.pos AS pos, e.call_state AS state FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = 'b' AND s.path = 'store/box.py' AND e.kind IN ('calls', 'instantiates') ORDER BY e.pos`)
      .all() as { name: string; pos: number | null; state: string | null }[];
    expect(rows).toEqual([
      { name: "Crate", pos: text.indexOf("Crate)"), state: null },
      { name: "Box", pos: text.indexOf("Box()"), state: "resolved" },
      { name: "lid", pos: text.indexOf("lid()"), state: "resolved" },
    ]);
    db.close();
  });
});

describe("overload stubs are one function", () => {
  test("a call pyright resolves to a function's @overload stubs resolves to the function itself, the one definition that runs", async () => {
    const { db, rows } = await typeBased({
      "geo/scale.py": lines(
        "from typing import overload",
        "",
        "",
        "@overload",
        "def stretch(x: int) -> int: ...",
        "@overload",
        "def stretch(x: str) -> str: ...",
        "def stretch(x):",
        "    return x",
        "",
        "",
        "class Ruler:",
        "    @overload",
        "    def mark(self, x: int) -> int: ...",
        "    @overload",
        "    def mark(self, x: str) -> str: ...",
        "    def mark(self, x):",
        "        return x",
      ),
      "geo/use.py": lines("from geo.scale import Ruler, stretch", "", "", "def go():", "    stretch(2)", '    stretch("a")', "    return Ruler().mark(3)"),
    });
    expect(call(rows, "geo/use.py:go", "stretch", 5)).toMatchObject({ dst: "geo/scale.py:stretch", dst_start: 8, call_state: "resolved" });
    expect(call(rows, "geo/use.py:go", "stretch", 6)).toMatchObject({ dst: "geo/scale.py:stretch", dst_start: 8, call_state: "resolved" });
    expect(call(rows, "geo/use.py:go", "mark")).toMatchObject({ dst: "geo/scale.py:Ruler.mark", dst_start: 17, call_state: "resolved" });
    db.close();
  });
});

describe("a function or a class inside another is a node, and pyright resolves its calls", () => {
  test("a call of a nested function, of a nested class and of its method resolves to that node, each same-named one to its own", async () => {
    const { db, rows } = await typeBased({
      "deep/nest.py": lines(
        "def outer():",
        "    def helper():",
        "        return 1",
        "    return helper()",
        "",
        "",
        "def tally():",
        "    def tally():",
        "        return 2",
        "    return tally()",
        "",
        "",
        "def build():",
        "    class Box:",
        "        def open(self):",
        "            return 3",
        "    return Box().open()",
        "",
        "",
        "class Shelf:",
        "    class Slot:",
        "        def fit(self):",
        "            return 4",
        "",
        "",
        "def use():",
        "    return Shelf.Slot().fit()",
      ),
    });
    expect(call(rows, "deep/nest.py:outer", "helper")).toMatchObject({ dst: "deep/nest.py:helper", dst_start: 2, call_state: "resolved", strategy: "type-based" });
    expect(call(rows, "deep/nest.py:tally", "tally")).toMatchObject({ dst: "deep/nest.py:tally", dst_start: 8, call_state: "resolved", strategy: "type-based" });
    expect(call(rows, "deep/nest.py:build", "Box")).toMatchObject({ dst: "deep/nest.py:Box", dst_start: 14, call_state: "resolved", strategy: "type-based" });
    expect(call(rows, "deep/nest.py:build", "open")).toMatchObject({ dst: "deep/nest.py:Box.open", dst_start: 15, call_state: "resolved", strategy: "type-based" });
    expect(call(rows, "deep/nest.py:use", "Slot")).toMatchObject({ dst: "deep/nest.py:Shelf.Slot", dst_start: 21, call_state: "resolved", strategy: "type-based" });
    expect(call(rows, "deep/nest.py:use", "fit")).toMatchObject({ dst: "deep/nest.py:Shelf.Slot.fit", dst_start: 22, call_state: "resolved", strategy: "type-based" });
    db.close();
  });
});

describe("the environment is the repo's own, in its working tree", () => {
  const USES_INK = { "app/main.py": lines("from inkwell import blot", "", "", "def draw():", "    return blot(1)") };

  test("a call into a package the repo's virtual environment installs is external", async () => {
    const { db, rows } = await typeBased(USES_INK, environment(".venv", INKWELL));
    expect(call(rows, "app/main.py:draw", "blot")).toMatchObject({ dst: null, call_state: "external", strategy: "type-based" });
    db.close();
  });

  test("whatever the environment's folder is named", async () => {
    const { db, rows } = await typeBased(USES_INK, environment("env", INKWELL));
    expect(call(rows, "app/main.py:draw", "blot")).toMatchObject({ call_state: "external" });
    db.close();
  });

  test("with the Python on the PATH naming no package folder, a call into a package is unresolved, never guessed to be external", async () => {
    const { db, rows } = await typeBased(USES_INK);
    expect(call(rows, "app/main.py:draw", "blot")).toMatchObject({ dst: null, call_state: "unresolved", strategy: "type-based" });
    db.close();
  });

  test("with no package folder, a package whose stubs pyright ships is unresolved either", async () => {
    const { db, rows } = await typeBased({ "app/conf.py": lines("import yaml", "", "", "def load(text):", "    return yaml.safe_load(text)") });
    expect(call(rows, "app/conf.py:load", "safe_load")).toMatchObject({ dst: null, call_state: "unresolved" });
    db.close();
  });

  test("two environments are no one environment: type-based resolution for Python does not run, and the name-based edges stand", async () => {
    const { db, rows, stats } = await typeBased(USES_INK, { ...environment(".venv", INKWELL), ...environment("venv", INKWELL) });
    expect(call(rows, "app/main.py:draw", "blot").strategy).toBe("name-based");
    expect(stats.strategyNote).toContain(NO_ENVIRONMENT);
    db.close();
  });

  test("the language's stubs in the repo are read: a function a stub declares resolves to the function that runs", async () => {
    const { db, rows } = await typeBased({
      "fmt/money.py": lines("def cents(x):", "    return x * 100"),
      "fmt/money.pyi": lines("def cents(x: int) -> int: ..."),
      "fmt/use.py": lines("from fmt.money import cents", "", "", "def price():", "    return cents(2)"),
    });
    expect(call(rows, "fmt/use.py:price", "cents")).toMatchObject({ dst: "fmt/money.py:cents", call_state: "resolved" });
    db.close();
  });

  test("with no package folder, the calls inside the repo are still resolved", async () => {
    const { db, rows } = await typeBased({ ...USES_INK, "app/local.py": lines("from app.main import draw", "", "", "def run():", "    return draw()") });
    expect(call(rows, "app/local.py:run", "draw")).toMatchObject({ dst: "app/main.py:draw", call_state: "resolved" });
    db.close();
  });

  test("the src layout the project config names is where its package's imports are found", async () => {
    const { db, rows } = await typeBased({
      "pyproject.toml": lines("[project]", 'name = "ledger"', "", "[tool.setuptools.packages.find]", 'where = ["src"]'),
      "src/ledger/__init__.py": "",
      "src/ledger/books.py": lines("def post(entry):", "    return entry"),
      "tests/test_books.py": lines("from ledger.books import post", "", "", "def test_post():", "    assert post(1) == 1"),
    });
    expect(call(rows, "tests/test_books.py:test_post", "post")).toMatchObject({ dst: "src/ledger/books.py:post", call_state: "resolved" });
    db.close();
  });

  test("a virtual environment's packages are read from its folder: neither its interpreter nor the PATH's is started", async () => {
    const marker = path.join(project, "python-ran");
    const python = `#!/bin/sh\n: > '${marker}'\nexit 1\n`;
    const env = { ...environment(".venv", INKWELL), ".venv/bin/python": python, ".venv/bin/python3": python };
    const sha = commit(USES_INK, env);
    chmodSync(path.join(project, ".venv/bin/python"), 0o755);
    chmodSync(path.join(project, ".venv/bin/python3"), 0o755);
    const db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    expect(call(calls(db, "b"), "app/main.py:draw", "blot")).toMatchObject({ call_state: "external" });
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path.join(bin, "asked"))).toBe(false);
    db.close();
  });

  test("the repo's files are read from the commit, not from the working tree", async () => {
    const sha = commit({
      "calc/ops.py": lines("def add(a, b):", "    return a + b"),
      "calc/use.py": lines("from calc.ops import add", "", "", "def total():", "    return add(1, 2)"),
    });
    // The working tree loses the function the commit holds.
    write({ "calc/ops.py": lines("def subtract(a, b):", "    return a - b") });
    const db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    expect(call(calls(db, "b"), "calc/use.py:total", "add")).toMatchObject({ dst: "calc/ops.py:add", call_state: "resolved" });
    db.close();
  });
});

// CODE_GRAPH.md, "Type-based resolution for Python uses the developer's own Python", "Which environment": the one
// the project's config names, else the one folder at the top of the repo that holds `pyvenv.cfg`;
// two or more with no config naming one count as none, and the answer's freshness says so. The config is pyright's own: `venvPath` and `venv`, in `pyrightconfig.json` or
// in `pyproject.toml` under `[tool.pyright]`.
describe("which environment", () => {
  const USES_QUILL = { "desk/write.py": lines("from quill import scratch", "", "", "def letter():", "    return scratch(2)") };
  const QUILL = { "quill/__init__.py": lines("def scratch(n):", "    return n") };
  const NOTHING = { "other/__init__.py": "" };
  // The environments are the working tree's, never the commit's.
  const IGNORED = { ".gitignore": lines(".code-graph/", ".venv/", "py/", "envs/", "alpha/", "beta/", "tools-env/") };

  /** The freshness line the layer records. */
  const note = (db: Database): string | null => layerNoteText((db.query("SELECT strategy_note AS note FROM layers WHERE layer = 'b'").get() as { note: string | null }).note);

  test("the config names one of two environments in pyproject.toml: that one is read, from disk", async () => {
    const { db, rows, stats } = await typeBased(
      { ...IGNORED, ...USES_QUILL, "pyproject.toml": lines("[project]", 'name = "desk"', "", "[tool.pyright]", 'venvPath = "."', 'venv = "py"') },
      { ...environment(".venv", NOTHING), ...environment("py", QUILL) },
    );
    expect(call(rows, "desk/write.py:letter", "scratch")).toMatchObject({ dst: null, call_state: "external", strategy: "type-based" });
    expect(stats.strategyNote).toBeNull();
    expect(note(db)).toBeNull();
    db.close();
  });

  test("the config's choice wins over the one folder at the top: pyrightconfig.json names one in a folder below", async () => {
    const { db, rows, stats } = await typeBased(
      { ...IGNORED, ...USES_QUILL, "pyrightconfig.json": JSON.stringify({ venvPath: "envs", venv: "work" }) },
      { ...environment(".venv", NOTHING), ...environment("envs/work", QUILL) },
    );
    expect(call(rows, "desk/write.py:letter", "scratch")).toMatchObject({ dst: null, call_state: "external", strategy: "type-based" });
    expect(stats.strategyNote).toBeNull();
    db.close();
  });

  test("two environments and no config naming one: none, the PATH is not tried, and the freshness names them", async () => {
    const { db, rows, stats } = await typeBased({ ...IGNORED, ...USES_QUILL }, { ...environment("alpha", QUILL), ...environment("beta", QUILL) });
    expect(call(rows, "desk/write.py:letter", "scratch").strategy).toBe("name-based");
    expect(existsSync(path.join(bin, "asked"))).toBe(false);
    expect(stats.strategyNote).toContain(NO_ENVIRONMENT);
    expect(stats.strategyNote).toContain("alpha");
    expect(stats.strategyNote).toContain("beta");
    expect(note(db)).toBe(stats.strategyNote);
    db.close();
  });

  test("two environments and a config that names none: none is read, and the freshness says so", async () => {
    const { db, rows, stats } = await typeBased(
      { ...IGNORED, ...USES_QUILL, "pyproject.toml": lines("[tool.pyright]", 'include = ["desk"]') },
      { ...environment("alpha", QUILL), ...environment("beta", QUILL) },
    );
    expect(call(rows, "desk/write.py:letter", "scratch").strategy).toBe("name-based");
    expect(stats.strategyNote).toContain(NO_ENVIRONMENT);
    expect(stats.strategyNote).toContain("alpha");
    expect(stats.strategyNote).toContain("beta");
    db.close();
  });

  test("the config names an environment folder that is not there: none, the PATH is not tried, and the freshness names the folder", async () => {
    const { db, rows, stats } = await typeBased(
      { ...IGNORED, ...USES_QUILL, "pyrightconfig.json": JSON.stringify({ venvPath: "envs", venv: "gone" }) },
      environment("tools-env", QUILL),
    );
    expect(call(rows, "desk/write.py:letter", "scratch").strategy).toBe("name-based");
    expect(existsSync(path.join(bin, "asked"))).toBe(false);
    expect(stats.strategyNote).toContain(NO_ENVIRONMENT);
    expect(stats.strategyNote).toContain("envs/gone");
    expect(stats.strategyNote).toContain("not there");
    expect(note(db)).toBe(stats.strategyNote);
    db.close();
  });

  test("one environment and no config: that one is read, and the freshness says nothing", async () => {
    const { db, rows, stats } = await typeBased({ ...IGNORED, ...USES_QUILL }, environment("tools-env", QUILL));
    expect(call(rows, "desk/write.py:letter", "scratch")).toMatchObject({ dst: null, call_state: "external", strategy: "type-based" });
    expect(stats.strategyNote).toBeNull();
    db.close();
  });

  test("one environment and a config that names none: that one is read", async () => {
    const { db, rows, stats } = await typeBased({ ...IGNORED, ...USES_QUILL, "pyproject.toml": lines("[tool.pyright]", 'include = ["desk"]') }, environment("tools-env", QUILL));
    expect(call(rows, "desk/write.py:letter", "scratch")).toMatchObject({ dst: null, call_state: "external" });
    expect(stats.strategyNote).toBeNull();
    db.close();
  });
});

// CODE_GRAPH.md, "Type-based resolution for Python uses the developer's own Python": the config's choice, else the
// one folder at the top of the repo, else `python` on the PATH; with none, type-based resolution for Python does
// not run and the freshness says "no Python environment found". The interpreter is started only to
// ask where its packages are, and never one in a folder git tracks.
describe("the developer's own Python", () => {
  const USES_INK = { "app/main.py": lines("from inkwell import blot", "", "", "def draw():", "    return blot(1)") };
  const asked = () => path.join(bin, "asked");

  test("no environment anywhere: type-based resolution for Python does not run, the name-based edges stand, and the freshness says no Python environment found", async () => {
    rmSync(path.join(bin, "python3"));
    const { db, rows, stats } = await typeBased({ ...USES_INK, "app/local.py": lines("from app.main import draw", "", "", "def run():", "    return draw()") });
    expect(call(rows, "app/local.py:run", "draw")).toMatchObject({ dst: "app/main.py:draw", call_state: "resolved", strategy: "name-based" });
    expect(call(rows, "app/main.py:draw", "blot").strategy).toBe("name-based");
    expect(stats.strategyNote).toContain(`pyright cannot run (${NO_ENVIRONMENT}`);
    expect(stats.strategyNote).toContain("so name-based resolution");
    db.close();
  });

  test("with no folder deciding, the Python on the PATH is the environment: asked only where its packages are, which are read", async () => {
    const site = path.join(bin, "site");
    mkdirSync(path.join(site, "inkwell"), { recursive: true });
    writeFileSync(path.join(site, "inkwell/__init__.py"), lines("def blot(n):", "    return n"));
    fakePython([site]);
    const { db, rows, stats } = await typeBased(USES_INK);
    expect(call(rows, "app/main.py:draw", "blot")).toMatchObject({ dst: null, call_state: "external", strategy: "type-based" });
    expect(stats.strategyNote).toBeNull();
    // One question: `-c` and the script that prints its import path, and nothing else.
    const args = readFileSync(asked(), "utf8");
    expect(args.startsWith("-c\n")).toBe(true);
    expect(args).toContain("sys.path");
    db.close();
  });

  test("python3 first, else python, on the PATH", async () => {
    rmSync(path.join(bin, "python3"));
    program("python", `: > '${path.join(bin, "python-ran")}'\necho '{"path": [], "prefix": "/p"}'`);
    const { db, stats } = await typeBased(USES_INK);
    expect(existsSync(path.join(bin, "python-ran"))).toBe(true);
    expect(stats.strategyNote).toBeNull();
    db.close();
  });

  test("a Python on the PATH that does not answer is no environment, and the freshness says so", async () => {
    program("python3", "echo broken >&2\nexit 3");
    const { db, rows, stats } = await typeBased(USES_INK);
    expect(call(rows, "app/main.py:draw", "blot").strategy).toBe("name-based");
    expect(stats.strategyNote).toContain(NO_ENVIRONMENT);
    expect(stats.strategyNote).toContain("did not say where its packages are");
    db.close();
  });

  test("a Python on the PATH whose file git tracks is never started", async () => {
    const tracked = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-tracked-")));
    try {
      git(tracked, "init", "-q", "-b", "main");
      fakePython([], tracked);
      git(tracked, "add", "-A");
      git(tracked, "commit", "-q", "-m", "python");
      rmSync(path.join(bin, "python3"));
      setEnv("PATH", `${tracked}${path.delimiter}${gitOnly}`);
      const { db, rows, stats } = await typeBased(USES_INK);
      expect(existsSync(path.join(tracked, "asked"))).toBe(false);
      expect(call(rows, "app/main.py:draw", "blot").strategy).toBe("name-based");
      expect(stats.strategyNote).toContain(NO_ENVIRONMENT);
      expect(stats.strategyNote).toContain("git tracks");
      db.close();
    } finally {
      rmSync(tracked, { recursive: true, force: true });
    }
  });

  test("a Python on the PATH in a folder of a repo that tracks other files, not it, is used (Homebrew's /opt/homebrew/bin)", async () => {
    const brew = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-brew-")));
    try {
      git(brew, "init", "-q", "-b", "main");
      program("brew", "exit 0", path.join(brew, "bin"));
      writeFileSync(path.join(brew, ".gitignore"), "/bin/*\n!/bin/brew\n/Cellar/\n");
      git(brew, "add", "-A");
      git(brew, "commit", "-q", "-m", "brew");
      // python3 in bin is a link into Cellar, as Homebrew lays it out: neither is tracked.
      const real = fakePython([], path.join(brew, "Cellar/python/bin"));
      symlinkSync(real, path.join(brew, "bin/python3"));
      rmSync(path.join(bin, "python3"));
      setEnv("PATH", `${path.join(brew, "bin")}${path.delimiter}${gitOnly}`);
      const { db, stats } = await typeBased(USES_INK);
      expect(existsSync(path.join(brew, "Cellar/python/bin/asked"))).toBe(true);
      expect(stats.strategyNote).toBeNull();
      db.close();
    } finally {
      rmSync(brew, { recursive: true, force: true });
    }
  });

  test("a virtual environment git tracks is not used, and the PATH is not tried", async () => {
    // The environment is committed: no .gitignore line leaves it out.
    const { db, rows, stats } = await typeBased({ ".gitignore": ".code-graph/\n", ...USES_INK, ...environment("pyenv", INKWELL) });
    expect(call(rows, "app/main.py:draw", "blot").strategy).toBe("name-based");
    expect(existsSync(asked())).toBe(false);
    expect(stats.strategyNote).toContain(NO_ENVIRONMENT);
    expect(stats.strategyNote).toContain("pyenv is in a folder git tracks");
    db.close();
  });

  test.skipIf(REAL_PYTHON === null)("the real Python on the PATH: type-based resolution runs with it (skipped when the machine has no Python on its PATH)", async () => {
    rmSync(path.join(bin, "python3"));
    symlinkSync(REAL_PYTHON!, path.join(bin, "python3"));
    const { db, rows, stats } = await typeBased({ "util/paths.py": lines("import os.path", "", "", "def joined(a, b):", "    return os.path.join(a, b)") });
    expect(stats.strategyNote).toBeNull();
    expect(call(rows, "util/paths.py:joined", "join")).toMatchObject({ call_state: "external", strategy: "type-based" });
    db.close();
  });
});

// The choice itself, with stand-in folders and a stand-in PATH: no pyright and no Python.
describe("choosing the environment", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-choice-")));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const facts = (over: Partial<EnvironmentFacts>): EnvironmentFacts => ({ root, configured: null, tops: [], pythonOnPath: () => "/usr/bin/python3", tracked: () => false, ...over });
  const folder = (rel: string): string => {
    mkdirSync(path.join(root, rel), { recursive: true });
    return path.join(root, rel);
  };

  test("the config's choice comes first, over one folder at the top and the PATH", () => {
    const named = folder("envs/work");
    expect(chooseEnvironment(facts({ configured: named, tops: [".venv"] }))).toEqual({ folder: named });
  });

  test("the config's choice may be outside the repo", () => {
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-outside-")));
    try {
      expect(chooseEnvironment(facts({ configured: outside }))).toEqual({ folder: outside });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("with no config choice, the one folder at the top", () => {
    folder(".venv");
    expect(chooseEnvironment(facts({ tops: [".venv"] }))).toEqual({ folder: path.join(root, ".venv") });
  });

  test("with neither, the Python on the PATH", () => {
    expect(chooseEnvironment(facts({}))).toEqual({ interpreter: "/usr/bin/python3" });
  });

  test("a configured folder that is not there is none, and the PATH is not looked at", () => {
    let looked = false;
    const chosen = chooseEnvironment(facts({ configured: path.join(root, "envs/gone"), pythonOnPath: () => ((looked = true), "/usr/bin/python3") }));
    expect(chosen).toEqual({ none: "the environment the project's config names (envs/gone) is not there" });
    expect(looked).toBe(false);
  });

  test("two folders at the top and no config is none, and the PATH is not looked at", () => {
    let looked = false;
    const chosen = chooseEnvironment(facts({ tops: ["alpha", "beta"], pythonOnPath: () => ((looked = true), "/usr/bin/python3") }));
    expect("none" in chosen && chosen.none).toContain("2 virtual environments at the top of the repo (alpha, beta)");
    expect(looked).toBe(false);
  });

  test("no folder and no Python on the PATH is none", () => {
    expect("none" in chooseEnvironment(facts({ pythonOnPath: () => null }))).toBe(true);
  });

  test("a folder environment is none only when git tracks its pyvenv.cfg", () => {
    const named = folder("envs/work");
    folder(".venv");
    const asked: string[] = [];
    const cfgOf = (dir: string) => (file: string) => (asked.push(file), file === path.join(dir, "pyvenv.cfg"));
    expect("none" in chooseEnvironment(facts({ configured: named, tracked: cfgOf(named) }))).toBe(true);
    expect(asked).toEqual([path.join(named, "pyvenv.cfg")]);
    // A tracked file beside pyvenv.cfg, not it: the environment is used.
    expect(chooseEnvironment(facts({ configured: named, tracked: (file) => file === path.join(named, "bin/python") }))).toEqual({ folder: named });
    expect("none" in chooseEnvironment(facts({ tops: [".venv"], tracked: cfgOf(path.join(root, ".venv")) }))).toBe(true);
    expect(chooseEnvironment(facts({ tops: [".venv"], tracked: () => false }))).toEqual({ folder: path.join(root, ".venv") });
  });

  test("a Python on the PATH is none only when git tracks its file as found or the file it resolves to", () => {
    folder("bin");
    folder("cellar");
    const real = program("python3.12", "exit 0", path.join(root, "cellar"));
    const found = path.join(root, "bin/python3");
    symlinkSync(real, found);
    const onPath = () => found;
    const asked: string[] = [];
    expect(chooseEnvironment(facts({ pythonOnPath: onPath, tracked: (file) => (asked.push(file), false) }))).toEqual({ interpreter: found });
    expect(asked).toEqual([found, real]);
    // A tracked sibling in its folder is not it.
    expect(chooseEnvironment(facts({ pythonOnPath: onPath, tracked: (file) => file === path.join(root, "bin/brew") }))).toEqual({ interpreter: found });
    for (const tracked of [found, real]) {
      const chosen = chooseEnvironment(facts({ pythonOnPath: onPath, tracked: (file) => file === tracked }));
      expect("none" in chosen && chosen.none).toContain(`the Python on the PATH (${found}) is a file git tracks`);
    }
  });

  test("git tracks a file only when that file itself is committed", () => {
    git(root, "init", "-q", "-b", "main");
    folder("kept");
    writeFileSync(path.join(root, "kept/file"), "x");
    writeFileSync(path.join(root, "kept/beside"), "x");
    writeFileSync(path.join(root, "kept/[ab]"), "x");
    git(root, "add", "kept/file", "kept/[[]ab]");
    git(root, "commit", "-q", "-m", "kept");
    expect(gitTracks(path.join(root, "kept/file"))).toBe(true);
    expect(gitTracks(path.join(root, "kept/[ab]"))).toBe(true);
    // In a folder git tracks files of, but not committed itself.
    expect(gitTracks(path.join(root, "kept/beside"))).toBe(false);
    expect(gitTracks(path.join(root, "kept/nowhere"))).toBe(false);
    expect(gitTracks(path.join(tmpdir(), "code-graph-no-such-folder/python3"))).toBe(false);
  });

  test("python3 is found on the PATH before python, and none on an empty one", () => {
    program("python", "exit 0", root);
    expect(pythonOn(root)).toBe(path.join(root, "python"));
    program("python3", "exit 0", root);
    expect(pythonOn(root)).toBe(path.join(root, "python3"));
    expect(pythonOn("")).toBeNull();
  });
});

describe("asking an interpreter where its packages are", () => {
  test("its import path's folders that are there, and its prefix", () => {
    const here = realpathSync(tmpdir());
    const answer = askPackagePaths("py", (_program, args) => {
      expect(args[0]).toBe("-c");
      return { stdout: JSON.stringify({ path: [here, "/not/there/at/all", "relative", ""], prefix: "/pre" }) };
    });
    expect(answer).toEqual({ paths: [here], prefix: "/pre" });
  });

  test("the interpreter runs in a fresh empty folder of its own, removed after, not in the temp folder", () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-where-")));
    try {
      const where = path.join(dir, "where");
      const py = program("python3", `pwd -P > '${where}'\nls -A >> '${where}'\necho '{"path": [], "prefix": "/p"}'`, dir);
      expect(askPackagePaths(py)).toEqual({ paths: [], prefix: "/p" });
      const [ranIn, ...held] = readFileSync(where, "utf8").trim().split("\n");
      expect(ranIn).not.toBe(realpathSync(tmpdir()));
      expect(path.dirname(ranIn!)).toBe(realpathSync(tmpdir()));
      expect(held).toEqual([]);
      expect(existsSync(ranIn!)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(REAL_PYTHON === null)("a json.py in the interpreter's working folder is never imported (skipped when the machine has no Python on its PATH)", () => {
    const planted = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-planted-")));
    try {
      const ran = path.join(planted, "ran");
      writeFileSync(path.join(planted, "json.py"), `open(${JSON.stringify(ran)}, "w").close()\nraise SystemExit(7)\n`);
      // The question as askPackagePaths asks it, run in the planted folder itself.
      const inPlanted = askPackagePaths(REAL_PYTHON!, (program, args) => {
        const out = spawnSync(program, args, { cwd: planted, encoding: "utf8" });
        return out.status === 0 ? { stdout: out.stdout } : { failed: `it exited ${out.status}: ${out.stderr}` };
      });
      expect("paths" in inPlanted && inPlanted.paths).not.toContain(planted);
      expect(existsSync(ran)).toBe(false);
      // The default runner, with the temp folder the planted one, as /tmp is on Linux.
      setEnv("TMPDIR", planted);
      expect("paths" in askPackagePaths(REAL_PYTHON!, runInterpreter)).toBe(true);
      expect(existsSync(ran)).toBe(false);
    } finally {
      rmSync(planted, { recursive: true, force: true });
    }
  });

  test("an interpreter that fails, or answers what is not its path, did not say", () => {
    expect(askPackagePaths("py", () => ({ failed: "it exited 1" }))).toEqual({ failed: "it exited 1" });
    expect("failed" in askPackagePaths("py", () => ({ stdout: "nope" }))).toBe(true);
    expect("failed" in askPackagePaths("py", () => ({ stdout: JSON.stringify({ path: "x" }) }))).toBe(true);
  });
});

describe("a construction resolves to the class", () => {
  test("a class called resolves to the class, not its __init__ or __new__", async () => {
    const { db, rows } = await typeBased({
      "bank/ledger.py": lines("class Ledger:", "    def __init__(self):", "        self.rows = []", "", "", "class Vault:", "    def __new__(cls):", "        return super().__new__(cls)"),
      "bank/use.py": lines("from bank.ledger import Ledger, Vault", "", "", "def open_books():", "    Vault()", "    return Ledger()"),
    });
    expect(call(rows, "bank/use.py:open_books", "Ledger")).toMatchObject({ dst: "bank/ledger.py:Ledger", call_state: "resolved" });
    expect(call(rows, "bank/use.py:open_books", "Vault")).toMatchObject({ dst: "bank/ledger.py:Vault", call_state: "resolved" });
    db.close();
  });
});

describe("a call in unreachable code or under `if TYPE_CHECKING:` is a call like any other", () => {
  test("pyright's answer there makes the edge, as anywhere", async () => {
    const { db, rows } = await typeBased({
      "gate/check.py": lines(
        "from typing import TYPE_CHECKING",
        "",
        "",
        "def ping():",
        "    return 1",
        "",
        "",
        "def guarded():",
        "    if TYPE_CHECKING:",
        "        ping()",
        "    return 0",
        "",
        "",
        "def after():",
        "    return 0",
        "    ping()",
      ),
    });
    // pyright reads `TYPE_CHECKING` as true, so the block is code it checks.
    expect(call(rows, "gate/check.py:guarded", "ping")).toMatchObject({ dst: "gate/check.py:ping", call_state: "resolved", strategy: "type-based" });
    // After a return: the tool's answer, or unresolved when it gives none; never another edge.
    const unreachable = call(rows, "gate/check.py:after", "ping");
    expect(unreachable.strategy).toBe("type-based");
    expect(["resolved gate/check.py:ping", "unresolved null"]).toContain(`${unreachable.call_state} ${unreachable.dst}`);
    db.close();
  });
});

describe("an answer for another call than the one asked is no answer", () => {
  test("a call whose callee is a call's result or a subscript is unresolved; the inner call is answered", async () => {
    const { db, rows } = await typeBased({
      "relay/hops.py": lines(
        "def ping():",
        "    return 1",
        "",
        "",
        "def maker():",
        "    return ping",
        "",
        "",
        "TABLE = {'a': ping}",
        "",
        "",
        "def hop():",
        "    maker()()",
        "    return TABLE['a']()",
      ),
    });
    expect(call(rows, "relay/hops.py:hop", "maker")).toMatchObject({ dst: "relay/hops.py:maker", call_state: "resolved" });
    expect(call(rows, "relay/hops.py:hop", "maker()")).toMatchObject({ dst: null, call_state: "unresolved", strategy: "type-based" });
    expect(call(rows, "relay/hops.py:hop", "TABLE['a']")).toMatchObject({ dst: null, call_state: "unresolved", strategy: "type-based" });
    db.close();
  });
});

describe("the tool's answer stands", () => {
  test("the declared type, a base class's method, a stub that is a node and an inferred value each resolve where pyright says", async () => {
    const { db, rows } = await typeBased({
      "zoo/animals.py": lines(
        "class Animal:",
        "    def speak(self):",
        "        return 'hm'",
        "",
        "",
        "class Dog(Animal):",
        "    def speak(self):",
        "        return 'woof'",
        "",
        "",
        "class Cat(Animal):",
        "    pass",
        "",
        "",
        "def adopt() -> Animal:",
        "    return Dog()",
        "",
        "",
        "def later(): ...",
      ),
      "zoo/use.py": lines(
        "from zoo.animals import Cat, Dog, adopt, later",
        "",
        "",
        "def visit():",
        "    adopt().speak()",
        "    Cat().speak()",
        "    rex = Dog()",
        "    rex.speak()",
        "    return later()",
      ),
    });
    expect(call(rows, "zoo/use.py:visit", "speak", 5)).toMatchObject({ dst: "zoo/animals.py:Animal.speak", call_state: "resolved" });
    expect(call(rows, "zoo/use.py:visit", "speak", 6)).toMatchObject({ dst: "zoo/animals.py:Animal.speak", call_state: "resolved" });
    expect(call(rows, "zoo/use.py:visit", "speak", 8)).toMatchObject({ dst: "zoo/animals.py:Dog.speak", call_state: "resolved" });
    expect(call(rows, "zoo/use.py:visit", "later")).toMatchObject({ dst: "zoo/animals.py:later", call_state: "resolved" });
    db.close();
  });
});

describe("code-graph's pinned pyright", () => {
  test("the kinds of its syntax tree tool.ts reads are the ones it numbers", () => {
    const { exporting } = loadPyright(toolFolder(machinePlaces().stateDir, "pyright"));
    const { Parser, ParseOptions } = exporting("Parser");
    const { DiagnosticSink } = exporting("DiagnosticSink");
    const text = lines("from m import f as g", "class C:", "    def m(self):", "        return lambda: [x for x in o.p()]");
    const tree = new Parser().parseSourceFile(text, new ParseOptions(), new DiagnosticSink()).parserOutput.parseTree;
    // Each kind is found where it is written: the shape of the node with that number says what it is.
    const at = (kind: keyof typeof NODE) => {
      const found: { nodeType: number; d: Record<string, any> }[] = [];
      const walk = (n: { nodeType: number; d?: Record<string, any> }): void => {
        if (n.nodeType === NODE[kind]) found.push(n as { nodeType: number; d: Record<string, any> });
        for (const v of Object.values(n.d ?? {})) for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c === "object" && (c as { parent?: unknown }).parent === n) walk(c as typeof n);
      };
      walk(tree);
      return found;
    };
    expect(tree.nodeType).toBe(NODE.Module);
    expect(at("ImportFromAs").map((n) => [n.d.name.d.value, n.d.alias.d.value])).toEqual([["f", "g"]]);
    expect(at("Class").map((n) => n.d.name.d.value)).toEqual(["C"]);
    expect(at("Function").map((n) => n.d.name.d.value)).toEqual(["m"]);
    expect(at("Lambda")).toHaveLength(1);
    expect(at("Comprehension")).toHaveLength(1);
    expect(at("Call").map((n) => n.d.leftExpr.nodeType)).toEqual([NODE.MemberAccess]);
    expect(at("MemberAccess").map((n) => n.d.member.d.value)).toEqual(["p"]);
    expect(at("Name").map((n) => n.d.value)).toContain("o");
  });
});
