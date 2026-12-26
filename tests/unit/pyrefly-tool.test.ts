// The packages Pyrefly reads (rust/tools/src/pyrefly.rs, python_env.rs; docs/CODE_GRAPH.md, "Which
// environment"): for each file, the folders its own settings file names, then the environment chosen
// for the repo; the environment alone once some file is under no settings file; and nothing at all
// when a settings file of its own cannot be given to Pyrefly in full. The command line indexes a repo with the
// real Pyrefly; every other program is a stand-in.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { graphDbPath } from "../../src/index.ts";
import { withGraphFile } from "../lib/graph-file.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { commitFiles, gitRepo, RECORD_IGNORE, writeFiles } from "../lib/project.ts";
import { ensureCliBinary } from "./native/cli-binary.ts";
import { pyrefly } from "./native/pyrefly-tool.ts";
import { runCli } from "./rust-cli.ts";

setDefaultTimeout(600_000);

const GIT = Bun.which("git")!;
const GREP = Bun.which("grep")!;
const NO_ENVIRONMENT = "no Python environment found";
const FOLDERS_NOT_READ = "the folders site-package-path names were not read";
const ONLY_THE_FOLDERS = "only those in the folders site-package-path names are read";

beforeAll(async () => {
  ensureCliBinary();
  await installPinnedTools();
});

let scratch: string;
let bin: string;
let repo: string;
/** The folder every settings file below names; it holds `extra`. */
let extra: string;
/** Written by an interpreter, or conda, that a settings file names, when it starts. */
let started: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-pyrefly-packages-")));
  bin = path.join(scratch, "bin");
  repo = path.join(scratch, "repo");
  extra = path.join(scratch, "extra");
  started = path.join(scratch, "started");
  program("bin/git", `exec '${GIT}' "$@"`);
  program("bin/conda", `echo conda >> '${started}'; exit 1`);
  symlinkSync(realpathSync(pyrefly()), path.join(bin, "pyrefly"));
  installed(extra, "extra");
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A shell program at `rel` in the test's folder. */
function program(rel: string, body: string): string {
  const file = path.join(scratch, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

/** A package in a site-packages folder. */
function installed(site: string, name: string): void {
  writeFiles(site, { [`${name}/__init__.py`]: `def go() -> None: ...\n`, [`${name}-1.0.dist-info/METADATA`]: `Name: ${name}\n` });
}

/** The Python on the PATH, which says its packages are in `site`. */
function pythonOnPath(site: string): void {
  const answer = { path: [site], prefix: scratch, python_platform: "linux", python_version: "3.12.0", site_package_path: [site], distribution_urls: [] };
  program("bin/python3", `echo '${JSON.stringify(answer)}'`);
}

/** An environment's folder, marked by `mark`, that holds `extpkg`; its interpreter records its start. */
function environment(dir: string, mark: string): string {
  writeFiles(dir, { [mark]: "" });
  installed(path.join(dir, "lib", "python3.12", "site-packages"), "extpkg");
  return program(path.relative(scratch, path.join(dir, "bin", "python")), `echo "$0" >> '${started}'; exit 1`);
}

/** Counts the times Pyrefly is told to check from now on. */
function countChecks(): () => number {
  const checks = path.join(scratch, "checks");
  writeFileSync(checks, "");
  rmSync(path.join(bin, "pyrefly"));
  program("bin/pyrefly", `[ "$1" = check ] && echo check >> '${checks}'\nexec '${realpathSync(pyrefly())}' "$@"`);
  return () => readFileSync(checks, "utf8").split("\n").length - 1;
}

/** Runs `code-graph index` in the repo, and gives what it printed. */
async function runIndex(env: Record<string, string | undefined> = {}): Promise<string> {
  const printed: string[] = [];
  const keep = (text: string) => void printed.push(text);
  const code = await runCli(["index"], { cwd: repo, out: keep, err: keep, env: { PATH: bin, PWD: repo, HOME: scratch, ...env } });
  expect({ code, printed: code === 0 ? "" : printed.join("\n") }).toEqual({ code: 0, printed: "" });
  return printed.join("\n");
}

/** Indexes a repo of these files, and gives what its graph has. */
async function indexed(files: Record<string, string>, env: Record<string, string | undefined> = {}): Promise<{ calls: { path: string; src: string; state: string; dst: string | null }[]; note: string }> {
  gitRepo(repo, { ".gitignore": `${RECORD_IGNORE}.venv/\n`, ...files });
  await runIndex(env);
  return read();
}

/** Each call written in a function `of_<name>`, by its file and that name, and the layer's note, as the repo's graph has them. */
function read(): { calls: { path: string; src: string; state: string; dst: string | null }[]; note: string } {
  return withGraphFile(
    graphDbPath(repo),
    (db) => {
      const edges = db.query("SELECT s.path, s.name AS src, e.call_state AS state, d.path AS dst FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id WHERE s.name LIKE 'of\\_%' ESCAPE '\\' AND e.kind = 'calls'").all() as { path: string; src: string; state: string; dst: string | null }[];
      const layer = db.query("SELECT strategy_note AS note FROM layers").get() as { note: string | null };
      return { calls: edges.map((e) => ({ ...e, src: e.src.slice("of_".length) })), note: layer.note ?? "" };
    },
    { readOnly: true },
  );
}

/** A file that calls `go` of each package. */
const callsGo = (packages: string[]): string => [...packages.map((name) => `import ${name}`), "", "", ...packages.flatMap((name) => [`def of_${name}() -> None:`, `    ${name}.go()`, "", ""])].join("\n");

/** Indexes a repo whose `app/main.py` calls `go` of each package, and gives each call's state and the layer's note. */
async function index(files: Record<string, string>, packages = ["extpkg", "extra"]): Promise<{ calls: Record<string, string>; note: string }> {
  const { calls, note } = await indexed({ "app/__init__.py": "", "app/main.py": callsGo(packages), ...files });
  return { calls: Object.fromEntries(calls.map((c) => [c.src, c.state])), note };
}

const BOTH = { extpkg: "external", extra: "external" };

describe("site-package-path beside the environment", () => {
  test.each([
    ["on one line", (python: string) => ({ "pyrefly.toml": `site-package-path = ["${extra}"]\npython-interpreter-path = "${python}"\n` })],
    ["over several lines", (python: string) => ({ "pyrefly.toml": `site-package-path = [\n  "${extra}", # ours\n]\npython-interpreter-path = "${python}"\n` })],
    ["in pyproject.toml, single-quoted, with underscores", (python: string) => ({ "pyproject.toml": `[tool.pyrefly]\npython_interpreter = '${python}'\nsite_package_path = [\n  '${extra}'\n]\n` })],
    ["in an inline table of pyproject.toml", (python: string) => ({ "pyproject.toml": `[tool]\npyrefly = { python-interpreter-path = "${python}", site-package-path = ["${extra}"] }\n` })],
  ])("with an interpreter named, %s, both are read and the interpreter is not started", async (_, settings) => {
    const { calls, note } = await index(settings(environment(path.join(scratch, "env"), "pyvenv.cfg")));
    expect(calls).toEqual(BOTH);
    expect(note).not.toContain(NO_ENVIRONMENT);
    expect(existsSync(started)).toBe(false);
  });

  test("with a conda environment named, both are read and conda is not started", async () => {
    const web = path.join(scratch, "envs", "web");
    environment(web, "conda-meta/history");
    writeFiles(scratch, { ".conda/environments.txt": `${web}\n` });
    expect((await index({ "pyrefly.toml": `conda-environment = "web"\nsite-package-path = ["${extra}"]\n` })).calls).toEqual(BOTH);
    expect(existsSync(started)).toBe(false);
  });

  test("alone, the packages of the Python on the PATH are read too", async () => {
    const site = path.join(scratch, "python", "site-packages");
    installed(site, "extpkg");
    pythonOnPath(site);
    expect((await index({ "pyrefly.toml": `site-package-path = ["${extra}"]\n` })).calls).toEqual(BOTH);
  });

  test("alone, the packages of the one virtual environment at the top of the repo are read too", async () => {
    environment(path.join(repo, ".venv"), "pyvenv.cfg");
    expect((await index({ "pyrefly.toml": `site-package-path = ["${extra}"]\n` })).calls).toEqual(BOTH);
    expect(existsSync(started)).toBe(false);
  });

  test.each([
    ["an interpreter in no virtual environment", () => `python-interpreter-path = "${program("other/python", `echo other >> '${started}'`)}"\n`],
    ["a conda environment conda does not list", () => 'conda-environment = "web"\n'],
  ])("%s is not used: the note says so, and the folders are still read", async (_, named) => {
    const { calls, note } = await index({ "pyrefly.toml": `${named()}site-package-path = ["${extra}"]\n` });
    expect(calls).toEqual({ extpkg: "unresolved", extra: "external" });
    expect(note).toContain(NO_ENVIRONMENT);
    expect(note).toContain(ONLY_THE_FOLDERS);
    expect(existsSync(started)).toBe(false);
  });

  test("a relative folder is one of the commit's, in the settings file's folder, and one that is not there is passed over", async () => {
    const site = path.join(scratch, "python", "site-packages");
    installed(site, "extpkg");
    pythonOnPath(site);
    const { calls } = await index({ "pyrefly.toml": 'site-package-path = ["gone", "shared"]\n', "shared/own/__init__.py": "def go() -> None:\n    return None\n" }, ["extpkg", "own"]);
    expect(calls).toEqual({ extpkg: "external", own: "resolved" });
  });

  test("a file reads the folder its own settings file names, not one a settings file further up names", async () => {
    installed(path.join(scratch, "nested"), "extpkg");
    const { calls } = await index({ "pyrefly.toml": `site-package-path = ["${extra}"]\n`, "app/pyrefly.toml": `site-package-path = ["${scratch}/nested"]\n` });
    expect(calls).toEqual({ extpkg: "external", extra: "unresolved" });
  });

  test("a package in both is read from the settings' folder", async () => {
    // Only the folder's `extpkg` has `go`.
    installed(extra, "extpkg");
    const site = path.join(scratch, "python", "site-packages");
    writeFiles(site, { "extpkg/__init__.py": "" });
    pythonOnPath(site);
    expect((await index({ "pyrefly.toml": `site-package-path = ["${extra}"]\n` })).calls).toEqual(BOTH);
  });
});

test("another tool's `extends` in pyproject.toml leaves Pyrefly its settings", async () => {
  const { calls, note } = await index({ "pyproject.toml": `[tool.ruff]\nextends = "ruff.toml"\n\n[tool.pyrefly]\nsite-package-path = ["${extra}"]\n` }, ["extra"]);
  expect(calls).toEqual({ extra: "external" });
  expect(note).not.toContain("names a program for Pyrefly to start");
});

describe("in a repo of several projects", () => {
  const LIBS = 'site-package-path = ["libs"]\n';
  /** `extpkg` with a function of each name. */
  const copy = (...names: string[]) => names.map((name) => `def ${name}() -> None:\n    return None\n`).join("\n\n");
  const calls = callsGo(["extpkg", "envonly"]);
  const ONE = { "one/app.py": calls, "one/pyrefly.toml": LIBS, "one/libs/extpkg/__init__.py": copy("go") };
  const TWO = { "two/app.py": calls, "two/pyrefly.toml": LIBS, "two/libs/extpkg/__init__.py": copy("go") };

  /** The environment holds `envonly`, and an `extpkg` of its own. */
  beforeEach(() => {
    const site = path.join(scratch, "python", "site-packages");
    installed(site, "extpkg");
    installed(site, "envonly");
    pythonOnPath(site);
  });

  /** Where each file's call of `extpkg` leads, `external` when out of the repo; its call of `envonly` must be external. */
  async function extpkgOf(files: Record<string, string>): Promise<Record<string, string>> {
    const found = (await indexed(files)).calls;
    const ofEnvironment = found.filter((c) => c.src === "envonly");
    expect(ofEnvironment.length).toBeGreaterThan(0);
    expect(ofEnvironment.filter((c) => c.state !== "external")).toEqual([]);
    return Object.fromEntries(found.filter((c) => c.src === "extpkg").map((c) => [c.path, c.dst ?? c.state]));
  }

  test("each project's calls reach the copy its own settings file names", async () => {
    expect(await extpkgOf({ ...ONE, ...TWO })).toEqual({ "one/app.py": "one/libs/extpkg/__init__.py", "two/app.py": "two/libs/extpkg/__init__.py" });
  });

  test("so also when the copies hold different functions, and one is named in pyproject.toml", async () => {
    const { calls: found } = await indexed({
      ...ONE,
      "one/libs/extpkg/__init__.py": copy("first"),
      "one/app.py": "import extpkg\n\n\ndef of_own() -> None:\n    extpkg.first()\n\n\ndef of_other() -> None:\n    extpkg.second()\n",
      "two/pyproject.toml": `[tool.pyrefly]\n${LIBS}`,
      "two/libs/extpkg/__init__.py": copy("second"),
      "two/app.py": "import extpkg\n\n\ndef of_own() -> None:\n    extpkg.second()\n\n\ndef of_other() -> None:\n    extpkg.first()\n",
    });
    const own = found.filter((c) => c.src === "own").map((c) => [c.path, c.dst]);
    expect(Object.fromEntries(own)).toEqual({ "one/app.py": "one/libs/extpkg/__init__.py", "two/app.py": "two/libs/extpkg/__init__.py" });
    expect(found.filter((c) => c.src === "other").map((c) => c.state)).toEqual(["unresolved", "unresolved"]);
  });

  test("so also when the root's settings file names a folder, which holds for the code under no other", async () => {
    const files = { ...ONE, ...TWO, "pyrefly.toml": LIBS, "libs/extpkg/__init__.py": copy("go"), "tool.py": calls, "tools/run.py": calls };
    expect(await extpkgOf(files)).toEqual({
      "one/app.py": "one/libs/extpkg/__init__.py",
      "two/app.py": "two/libs/extpkg/__init__.py",
      "tool.py": "libs/extpkg/__init__.py",
      "tools/run.py": "libs/extpkg/__init__.py",
    });
  });

  test("a project that names no folder reads the environment's package", async () => {
    const files = { ...ONE, "two/app.py": calls, "two/pyproject.toml": "[tool.pyrefly]\n" };
    expect(await extpkgOf(files)).toEqual({ "one/app.py": "one/libs/extpkg/__init__.py", "two/app.py": "external" });
  });

  test("with a file under no settings file, every file reads the environment alone, and the note says so", async () => {
    const files = { ...ONE, ...TWO, "tools/pyproject.toml": '[project]\nname = "tools"\n', "tools/run.py": calls };
    expect(await extpkgOf(files)).toEqual({ "one/app.py": "external", "two/app.py": "external", "tools/run.py": "external" });
    expect((await indexed({ ...files, "one/more.py": calls })).note).toContain(`${FOLDERS_NOT_READ}: tools/run.py is under no settings file of Pyrefly's`);
  });

  test("a project in another's folder has only its own folders; a pyproject.toml without Pyrefly's table is no project", async () => {
    const files = {
      ...ONE,
      "one/in/pyrefly.toml": LIBS,
      "one/in/app.py": calls,
      "one/in/libs/extpkg/__init__.py": copy("go"),
      "one/bare/pyrefly.toml": "",
      "one/bare/app.py": calls,
      "one/part/pyproject.toml": '[project]\nname = "part"\n',
      "one/part/app.py": calls,
    };
    expect(await extpkgOf(files)).toEqual({
      "one/app.py": "one/libs/extpkg/__init__.py",
      "one/in/app.py": "one/in/libs/extpkg/__init__.py",
      "one/bare/app.py": "external",
      "one/part/app.py": "one/libs/extpkg/__init__.py",
    });
  });

  test("a folder outside the project, and one whose name TOML must escape, are read", async () => {
    const files = {
      ...ONE,
      "pyrefly.toml": "",
      "one/pyrefly.toml": 'site-package-path = ["../common"]\n',
      "common/extpkg/__init__.py": copy("go"),
      ...TWO,
      "two/pyrefly.toml": "site-package-path = ['a \"b\" é']\n",
      'two/a "b" é/extpkg/__init__.py': copy("go"),
    };
    expect(await extpkgOf(files)).toEqual({ "one/app.py": "common/extpkg/__init__.py", "two/app.py": 'two/a "b" é/extpkg/__init__.py' });
  });

  test("the other settings of a project stand, and no interpreter it names is started", async () => {
    const python = program("named/python", `echo named >> '${started}'; exit 1`);
    const files = {
      ...ONE,
      "one/pyrefly.toml": `search-path = ["more"]\npython-interpreter-path = "${python}"\n${LIBS}`,
      "one/more/helper.py": copy("go"),
      "one/app.py": callsGo(["extpkg", "helper"]),
      ...TWO,
      "two/pyrefly.toml": `conda-environment = "web"\n${LIBS}`,
    };
    const found = (await indexed(files)).calls;
    expect(found).toContainEqual({ path: "one/app.py", src: "helper", state: "resolved", dst: "one/more/helper.py" });
    expect(found).toContainEqual({ path: "one/app.py", src: "extpkg", state: "resolved", dst: "one/libs/extpkg/__init__.py" });
    expect(existsSync(started)).toBe(false);
  });

  describe("and a folder of the repo named as an installed package", () => {
    const THING = "class Thing:\n    def go(self) -> None:\n        return None\n";
    const USE = "from reqs import Thing\n\n\ndef build():\n    return Thing()\n\n\nclass Holder:\n    def __init__(self):\n        self.t = Thing()\n";
    const usesOf = (module: string) => `from ${module} import build, Holder\n\n\ndef of_built() -> None:\n    build().go()\n\n\ndef of_held() -> None:\n    Holder().t.go()\n`;
    beforeEach(() => writeFiles(path.join(scratch, "python", "site-packages"), { "reqs/__init__.py": THING }));

    /** Where the project's calls of `go`, on the installed package's class, lead. */
    async function goOf(files: Record<string, string>): Promise<string[]> {
      const found = (await indexed({ ...ONE, ...files })).calls.filter((c) => c.src === "built" || c.src === "held");
      const callees = found.map((c) => c.dst ?? c.state).filter((dst) => !dst.endsWith("/use.py"));
      expect(new Set(found.map((c) => c.src)).size).toBe(2);
      return [...new Set(callees)];
    }

    const SEARCH = `search-path = [".", ".."]\n${LIBS}`;
    test.each([
      ["beside the folder above", SEARCH, "tools/reqs", "external"],
      ["beside the folder above, no search-path", LIBS, "tools/reqs", "unresolved"],
      ["beside the file", SEARCH, "tools/x/reqs", "external"],
      ["beside the file, no search-path", LIBS, "tools/x/reqs", "unresolved"],
    ])("%s: a value made under no settings file never leads there", async (_, settings, folder, state) => {
      expect(await goOf({ "one/pyrefly.toml": settings, "one/app.py": usesOf("tools.x.use"), "tools/x/use.py": USE, [`${folder}/__init__.py`]: THING })).toEqual([state]);
    });

    test.each([
      ["with a key of another tool written plain", '[tool.ruff]\nextends = "x.toml"\n'],
      ["with a key of another tool written with an escape", '[tool."r\\u0075ff"]\nextends = "x.toml"\n'],
      ["broken, without a mention of Pyrefly", "[tool.ruff\n"],
    ])("nor one made under a pyproject.toml that is not Pyrefly's, %s: it changes no answer and gives no note", async (_, text) => {
      const files = { ...ONE, "one/app.py": usesOf("inner.use"), "one/inner/use.py": USE, "one/inner/reqs/__init__.py": THING };
      const without = await indexed(files);
      expect(await goOf({ ...files, "one/inner/pyproject.toml": text })).toEqual(["external"]);
      rmSync(repo, { recursive: true });
      expect(await indexed({ ...files, "one/inner/pyproject.toml": text })).toEqual(without);
    });
  });

  test("an environment with no folder of packages leaves each project its own folders", async () => {
    writeFiles(repo, { ".venv/pyvenv.cfg": "" });
    const { calls: found, note } = await indexed({ ...ONE, "tool.py": calls });
    expect(found).toContainEqual({ path: "one/app.py", src: "extpkg", state: "resolved", dst: "one/libs/extpkg/__init__.py" });
    expect(found).toContainEqual({ path: "tool.py", src: "extpkg", state: "unresolved", dst: null });
    expect(note).not.toContain(FOLDERS_NOT_READ);
  });

  test.each([
    ["no settings file names a folder", { "one/app.py": calls, "one/pyrefly.toml": "", "tool.py": calls }],
    ["every file is under a settings file", { ...ONE, ...TWO }],
    ["a file is under none", { ...ONE, ...TWO, "tool.py": calls }],
  ])("Pyrefly checks once when %s, and a second index says current", async (_, files) => {
    const checks = countChecks();
    await indexed(files);
    expect(checks()).toBe(1);
    expect(await runIndex()).toContain("current");
    expect(checks()).toBe(1);
  });
});

describe("a settings file Pyrefly cannot be given in full", () => {
  const THING = "class Thing:\n    def go(self) -> None:\n        return None\n\n\ndef go() -> None:\n    return None\n";
  const USE = "import reqs\nfrom reqs import Thing\n\n\ndef build():\n    return Thing()\n\n\ndef of_direct() -> None:\n    reqs.go()\n\n\ndef of_built() -> None:\n    build().go()\n";
  const LIBS = 'site-package-path = ["libs"]\n';
  /** Read by TOML 1.1 alone. */
  const NOT_TOML_1_0 = "errors = {\n  bad-return = true,\n}\n";
  const NOT_TOML = (file: string) => `${file} is not read as TOML 1.0 and may hold Pyrefly's settings, so Pyrefly was not started`;
  const PROGRAM = (file: string) => `${file} names a program for Pyrefly to start, or a settings file it extends, so Pyrefly was not started`;

  /** The Python on the PATH has these packages; none is no Python. */
  function environmentOf(packages: string[] | null): void {
    if (packages === null) return;
    const site = path.join(scratch, "python", "site-packages");
    for (const name of packages) writeFiles(site, { [`${name}/__init__.py`]: THING });
    pythonOnPath(site);
  }

  /** What each call of `go` leads to. */
  const goOf = (calls: { src: string; state: string; dst: string | null }[]): string[] => calls.map((c) => c.dst ?? c.state).filter((dst) => !dst.endsWith("/use.py"));

  /** A repo whose root settings, of this file and text, name `libs`, where `reqs` is. */
  const rootNames = (file: string, text: string) => ({ [file]: text, "libs/reqs/__init__.py": THING, "tools/reqs/__init__.py": THING, "tools/use.py": USE });
  /** Tables of other tools that Pyrefly takes its import paths from when it has no settings of its own. */
  const MYPY = '[tool.mypy]\nmypy_path = "libs"\n';
  const PYRIGHT = '[tool.pyright]\nextraPaths = ["libs"]\n';
  /** An inline table over several lines, which TOML 1.0 does not read, and the same on one line. */
  const OVER_LINES = "[x]\na = {\n  b = 1,\n}\n";
  const ON_ONE_LINE = "[x]\na = { b = 1 }\n";
  /** A repo whose `pyproject.toml` in `dir` is this text; `libs` and `tools` there both hold `reqs`. */
  const callsThrough = (dir: string, text: string) => ({
    ...(dir === "" ? {} : { "pyproject.toml": "" }),
    [`${dir}pyproject.toml`]: text,
    [`${dir}libs/reqs/__init__.py`]: THING,
    [`${dir}tools/reqs/__init__.py`]: THING,
    [`${dir}tools/x/use.py`]: USE,
    [`${dir}app.py`]: "from tools.x.use import build\n\n\ndef of_cross() -> None:\n    build().go()\n",
  });
  const LAYOUTS: [string, string, Record<string, string>][] = [
    [
      "a pyproject.toml that may be Pyrefly's, below a project",
      NOT_TOML("one/inner/pyproject.toml"),
      { "one/pyrefly.toml": LIBS, "one/libs/reqs/__init__.py": THING, "one/inner/pyproject.toml": '[tool]\nruff = {\n  a = "pyrefly",\n}\n', "one/inner/reqs/__init__.py": THING, "one/inner/use.py": USE },
    ],
    [
      "Pyrefly's own, beside the code that calls",
      NOT_TOML("sub/pyproject.toml"),
      { ...rootNames("pyrefly.toml", LIBS), "sub/pyproject.toml": `[tool.pyrefly]\n${NOT_TOML_1_0}`, "sub/a.py": "x = 1\n" },
    ],
    ["the root's, not TOML 1.0", NOT_TOML("pyrefly.toml"), rootNames("pyrefly.toml", LIBS + NOT_TOML_1_0)],
    ["the root's, with a build system", PROGRAM("pyrefly.toml"), rootNames("pyrefly.toml", `${LIBS}build-system = { type = "buck" }\n`)],
    ["the root's pyproject.toml, with an escaped key", PROGRAM("pyproject.toml"), rootNames("pyproject.toml", `[tool.pyrefly]\n${LIBS}"\\u0065xtends" = "more.toml"\n`)],
    ["the root's .pyrefly.toml, not TOML 1.0", NOT_TOML(".pyrefly.toml"), rootNames(".pyrefly.toml", LIBS + NOT_TOML_1_0)],
    ["the root's .pyrefly.toml, which extends another", PROGRAM(".pyrefly.toml"), rootNames(".pyrefly.toml", `${LIBS}extends = "more.toml"\n`)],
    ["a nested project's .pyrefly.toml, with a script command", PROGRAM("tools/.pyrefly.toml"), { ...rootNames("pyrefly.toml", LIBS), "tools/.pyrefly.toml": 'script-command = ["run"]\n' }],
    ["a nested project's settings for mypy", NOT_TOML("one/pyproject.toml"), callsThrough("one/", OVER_LINES + MYPY)],
    ["the root's settings for mypy", NOT_TOML("pyproject.toml"), callsThrough("", OVER_LINES + MYPY)],
    ["the root's settings for pyright", NOT_TOML("pyproject.toml"), callsThrough("", OVER_LINES + PYRIGHT)],
  ];
  const ENVIRONMENTS: [string, string[] | null][] = [["no environment", null], ["an environment without the package", ["other"]], ["an environment with it", ["reqs"]]];
  test.each(LAYOUTS.flatMap(([layout, why, files]) => ENVIRONMENTS.map(([name, packages]) => [layout, name, why, files, packages] as const)))(
    "%s, and %s: Pyrefly is not started, no call leads to the repo's folder of that name, and the note says why",
    async (_, __, why, files, packages) => {
      environmentOf(packages);
      const checks = countChecks();
      const { calls, note } = await indexed(files);
      expect(checks()).toBe(0);
      expect(note).toContain(why);
      expect(note).toContain("so name-based resolution");
      const reached = goOf(calls);
      expect(reached.length).toBeGreaterThanOrEqual(2);
      expect(reached.filter((dst) => dst !== "unresolved")).toEqual([]);
    },
  );

  test.each([
    ["mypy", MYPY],
    ["pyright", PYRIGHT],
  ])("settings for %s that are read as TOML 1.0 decide where the imports are found", async (_, table) => {
    const { calls, note } = await indexed(callsThrough("", ON_ONE_LINE + table));
    expect(goOf(calls)).toEqual(["libs/reqs/__init__.py", "libs/reqs/__init__.py", "libs/reqs/__init__.py"]);
    expect(note).not.toContain("pyproject.toml");
  });

  test("a broken pyproject.toml of another tool marks its folder as one that is read does", async () => {
    environmentOf(["reqs"]);
    const RUFF = "[tool.ruff]\n";
    const { calls, note } = await indexed({ "pyproject.toml": RUFF, "reqs/__init__.py": THING, "one/pyproject.toml": `${RUFF}line-length = \n`, "one/use.py": USE });
    expect(goOf(calls)).toEqual(["external", "external"]);
    expect(note).not.toContain("one/pyproject.toml");
  });

  test.each([
    ["Pyrefly's own", "tools/pyrefly.toml", "search-path = 3\n"],
    ["Pyrefly's own .pyrefly.toml", "tools/.pyrefly.toml", "search-path = 3\n"],
    ["Pyrefly's own .pyrefly.toml that names a folder", "tools/.pyrefly.toml", `search-path = 3\n${LIBS}`],
    ["another tool's", "tools/pyproject.toml", "[project]\na = 1\na = 1\n"],
  ])("%s that only Pyrefly finds it cannot read: its answers are not used, and the note names the file", async (_, file, text) => {
    environmentOf(["reqs"]);
    const { calls, note } = await indexed({ ...rootNames("pyrefly.toml", LIBS), [file]: text });
    expect(goOf(calls)).toEqual(["unresolved", "unresolved"]);
    expect(note).toContain(`Pyrefly could not read its settings in ${file}: `);
  });

  describe("settings for mypy or pyright that Pyrefly cannot read cost themselves alone", () => {
    const NOTE = "settings for mypy or pyright it could not read are left out, as they are in the repo itself:";
    /** Only types answer `of_typed`. */
    const TYPED = { "app/__init__.py": "", "app/box.py": "class Box:\n    def go(self) -> None:\n        return None\n\n\ndef build():\n    return Box()\n", "app/use.py": "from app.box import build\n\n\ndef of_typed() -> None:\n    build().go()\n" };
    const FLOAT = { mypy: "[tool.mypy]\npython_version = 3.11\n", pyright: "[tool.pyright]\npythonVersion = 3.11\n" };
    const toTyped = { path: "app/use.py", src: "typed", state: "resolved", dst: "app/box.py" };

    test.each([
      ["pyproject.toml", FLOAT.mypy],
      ["pyproject.toml", FLOAT.pyright],
      ["pyproject.toml", FLOAT.pyright.replace("pyright", "basedpyright")],
      ["mypy.ini", "[mypy\npython_version = 3.11\n"],
      ["pyrightconfig.json", '{ "pythonVersion": 3.11 }'],
      ["pyrightconfig.json", '{ "extraPaths": ["libs"]'],
      ["app/mypy.ini", "[mypy\nmypy_path = libs\n"],
    ])("%s of the text %j: the answers are kept, and the note names the file", async (file, text) => {
      const { calls, note } = await indexed({ ...TYPED, [file]: text });
      expect(calls.filter((c) => c.src === "typed" && c.dst !== "app/use.py")).toContainEqual(toTyped);
      expect(note).toContain(`${NOTE} ${file}: `);
      expect(note).not.toContain("name-based");
    });

    test("of several files the note names one and counts the others", async () => {
      const { calls, note } = await indexed({ ...TYPED, "app/mypy.ini": "[mypy\n", "one/pyrightconfig.json": "{", "one/a.py": "x = 1\n" });
      expect(calls).toContainEqual(toTyped);
      expect(note).toContain(`${NOTE} `);
      expect(note).toContain("(and those in 1 other file)");
    });

    test("no import path of the file is followed, as none is in the repo itself", async () => {
      const { calls } = await index({ "pyrightconfig.json": '{ "extraPaths": ["libs"], "pythonVersion": 3.11 }', "libs/reqs.py": THING }, ["reqs"]);
      expect(calls).toEqual({ reqs: "unresolved" });
    });

    test.each([
      ["for all the code", ""],
      ["for a part of the code", "one/"],
    ])("nor is the folder its stubPath names, %s", async (_, dir) => {
      environmentOf(["reqs"]);
      const { calls, note } = await index({ [`${dir}pyrightconfig.json`]: '{ "stubPath": "stubs", "pythonVersion": 3.11 }', [`${dir}stubs/reqs/__init__.py`]: THING, "one/a.py": "x = 1\n" }, ["reqs"]);
      expect(calls).toEqual({ reqs: "external" });
      expect(note).toContain(`${NOTE} ${dir}pyrightconfig.json: `);
    });
  });

  test("one Pyrefly does not take, as its own settings file comes first, stops nothing", async () => {
    const { calls, note } = await indexed({ ...rootNames("pyrefly.toml", LIBS), "mypy.ini": "[mypy\n", "pyrightconfig.json": "{" });
    expect(goOf(calls)).toEqual(["libs/reqs/__init__.py", "libs/reqs/__init__.py"]);
    expect(note).not.toContain("could not read");
  });

  /** The values PYREFLY_CONFIG has below; each file named sets another folder than the repo's settings do. */
  const VALUES: [string, () => string][] = [
    ["the repo's own file, by a relative path", () => "pyrefly.toml"],
    ["the repo's own file, by an absolute path", () => path.join(repo, "pyrefly.toml")],
    ["a file outside the repo", () => path.join(scratch, "named.toml")],
    ["a file in the repo of another name", () => path.join(repo, "other.toml")],
    ["a missing file", () => path.join(scratch, "missing.toml")],
    ["nothing", () => ""],
  ];
  test.each(ENVIRONMENTS)("with %s, the repo's settings decide the edges and the note, whatever PYREFLY_CONFIG names", async (_, packages) => {
    environmentOf(packages);
    writeFiles(scratch, { "named.toml": 'search-path = ["/nowhere"]\n' });
    const files = { ...rootNames("pyrefly.toml", LIBS), "other.toml": 'search-path = ["tools"]\n' };
    const unset = await indexed(files, { PYREFLY_CONFIG: undefined });
    expect(goOf(unset.calls)).toEqual(["libs/reqs/__init__.py", "libs/reqs/__init__.py"]);
    for (const [name, value] of VALUES) {
      rmSync(repo, { recursive: true });
      expect({ name, ...(await indexed(files, { PYREFLY_CONFIG: value() })) }).toEqual({ name, ...unset });
    }
  });

  /** A file code-graph edits a copy of to ask Pyrefly again, and what only the original holds. */
  const EDITED: [string, string, string][] = [
    ["types written in", "def same(value):\n    return value\n", "def same(value):"],
    ["a class bound again", "def keep(cls: type, attrs):\n    cls.__hash__ = None\n    return cls\n\n\nclass Bound:\n    def __init__(self, name):\n        self.name = name\n\n\nBound = keep(Bound, attrs=1)\nx = Bound(\"a\")\n", "Bound = keep(Bound"],
  ];
  test.each(EDITED)("no start of Pyrefly has PYREFLY_CONFIG: its version, the repo's check, and the check of a copy with %s", async (_, text, original) => {
    const starts = path.join(scratch, "starts");
    rmSync(path.join(bin, "pyrefly"));
    program(
      "bin/pyrefly",
      `kind="$1"\n[ "$1" = check ] && ! '${GREP}' -qF '${original}' edited.py && kind="check of an edited copy"\necho "$kind: \${PYREFLY_CONFIG-unset}" >> '${starts}'\nexec '${realpathSync(pyrefly())}' "$@"`,
    );
    await indexed({ "edited.py": text }, { PYREFLY_CONFIG: path.join(repo, "pyrefly.toml") });
    const started = readFileSync(starts, "utf8").trim().split("\n");
    expect([...new Set(started)].sort()).toEqual(["--version: unset", "check of an edited copy: unset", "check: unset"]);
  });

  test("a second index says current, and once the file is fixed the next one runs Pyrefly", async () => {
    const checks = countChecks();
    await indexed(rootNames("pyrefly.toml", LIBS + NOT_TOML_1_0));
    expect(await runIndex()).toContain("current");
    expect(checks()).toBe(0);
    commitFiles(repo, { "pyrefly.toml": LIBS }, "fix the settings");
    expect(await runIndex()).not.toContain("current");
    expect(checks()).toBeGreaterThan(0);
    const { calls } = read();
    expect(goOf(calls)).toEqual(["libs/reqs/__init__.py", "libs/reqs/__init__.py"]);
  });
});

/** The settings files Pyrefly takes import paths from, beside `pyrefly.toml` and `pyproject.toml`. */
describe("settings in .pyrefly.toml, mypy.ini and pyrightconfig.json", () => {
  const GO = "def go() -> None:\n    return None\n";
  /** Each settings file's text that names one folder of import paths. */
  const names: Record<string, (folder: string) => string> = {
    "pyrefly.toml": (folder) => `search-path = ["${folder}"]\n`,
    ".pyrefly.toml": (folder) => `search-path = ["${folder}"]\n`,
    "[tool.pyrefly]": (folder) => `[tool.pyrefly]\nsearch-path = ["${folder}"]\n`,
    "[tool.mypy]": (folder) => `[tool.mypy]\nmypy_path = "${folder}"\n`,
    "[tool.pyright]": (folder) => `[tool.pyright]\nextraPaths = ["${folder}"]\n`,
    "mypy.ini": (folder) => `[mypy]\nmypy_path = ${folder}\n`,
    "pyrightconfig.json": (folder) => `{\n  // import paths\n  "extraPaths": ["${folder}"],\n}\n`,
  };

  /** The folder Pyrefly finds imports in for `shop/app.py`, run in the repo itself. */
  function ownSearchPath(): string {
    const { PYREFLY_CONFIG: _, ...env } = process.env;
    const run = Bun.spawnSync([pyrefly(), "dump-config", "--skip-interpreter-query", "--", "shop/app.py"], { cwd: repo, env });
    const line = run.stdout.toString().split("\n").find((l) => l.includes("Search path (from config file)"));
    const [folder] = JSON.parse(line!.slice(line!.indexOf(": ") + 2)) as string[];
    return path.relative(repo, folder!);
  }

  /** The settings files, by the name above and the folder each is in; the one whose folder of imports Pyrefly takes is first. */
  const ORDERS: [string, [string, string][]][] = [
    [".pyrefly.toml alone", [[".pyrefly.toml", ""]]],
    ["mypy.ini alone", [["mypy.ini", ""]]],
    ["pyrightconfig.json alone", [["pyrightconfig.json", ""]]],
    ["each in the code's own folder: .pyrefly.toml", [[".pyrefly.toml", "shop/"]]],
    ["each in the code's own folder: mypy.ini", [["mypy.ini", "shop/"]]],
    ["each in the code's own folder: pyrightconfig.json", [["pyrightconfig.json", "shop/"]]],
    ["pyrefly.toml before .pyrefly.toml", [["pyrefly.toml", ""], [".pyrefly.toml", ""]]],
    [".pyrefly.toml before pyproject.toml's table for Pyrefly", [[".pyrefly.toml", ""], ["[tool.pyrefly]", ""]]],
    ["pyproject.toml's table for Pyrefly before mypy.ini", [["[tool.pyrefly]", ""], ["mypy.ini", ""]]],
    ["mypy.ini before pyrightconfig.json", [["mypy.ini", ""], ["pyrightconfig.json", ""]]],
    ["mypy.ini before pyproject.toml's table for mypy", [["mypy.ini", ""], ["[tool.mypy]", ""]]],
    ["pyrightconfig.json before pyproject.toml's table for mypy", [["pyrightconfig.json", ""], ["[tool.mypy]", ""]]],
    ["a parent's .pyrefly.toml before the code's own mypy.ini", [[".pyrefly.toml", ""], ["mypy.ini", "shop/"]]],
    ["the code's own .pyrefly.toml before a parent's pyrefly.toml", [[".pyrefly.toml", "shop/"], ["pyrefly.toml", ""]]],
    ["the code's own pyrightconfig.json before a parent's mypy.ini", [["pyrightconfig.json", "shop/"], ["mypy.ini", ""]]],
    ["a parent's pyproject.toml with a table for mypy before the code's own mypy.ini", [["[tool.mypy]", ""], ["mypy.ini", "shop/"]]],
    ["two in the code's folder and one above", [["mypy.ini", "shop/"], ["pyrightconfig.json", "shop/"], ["pyrightconfig.json", ""]]],
  ];
  test.each(ORDERS)("%s: a call goes where Pyrefly finds it when run in the repo itself", async (_, settings) => {
    const files: Record<string, string> = { "shop/app.py": "import reqs\n\n\ndef of_reqs() -> None:\n    reqs.go()\n" };
    const folders = settings.map(([file, dir], i) => {
      const name = file.startsWith("[") ? "pyproject.toml" : file;
      files[`${dir}${name}`] = names[file]!(`libs${i}`);
      files[`${dir}libs${i}/reqs.py`] = GO;
      return `${dir}libs${i}`;
    });
    const { calls, note } = await indexed(files);
    expect(ownSearchPath()).toBe(folders[0]!);
    expect(calls.map((c) => c.dst)).toEqual([`${folders[0]}/reqs.py`]);
    expect(note).not.toContain("Pyrefly was not started");
  });

  test("a folder of the repo with a package's name is not taken for the one mypy.ini names", async () => {
    const files = { "app/main.py": callsGo(["reqs"]), "app/__init__.py": "", "reqs/__init__.py": GO, "mypy.ini": "[mypy]\nmypy_path = libs\n", "libs/reqs/__init__.py": GO };
    const { calls } = await indexed(files);
    expect(calls.filter((c) => c.state === "resolved").map((c) => c.dst)).toEqual(["libs/reqs/__init__.py"]);
  });

  test("setup.cfg and tox.ini name no import paths for Pyrefly", async () => {
    const mypy = "[mypy]\nmypy_path = libs\n";
    expect((await index({ "setup.cfg": mypy, "tox.ini": mypy, "libs/reqs.py": GO }, ["reqs"])).calls).toEqual({ reqs: "unresolved" });
  });

  test("a changed settings file makes the layer stale, and its new import path is followed", async () => {
    const files = { "app/__init__.py": "", "app/main.py": callsGo(["reqs"]), "one/reqs.py": GO, "two/reqs.py": GO };
    for (const file of [".pyrefly.toml", "mypy.ini", "pyrightconfig.json"]) {
      rmSync(repo, { recursive: true, force: true });
      expect((await indexed({ ...files, [file]: names[file]!("one") })).calls.map((c) => c.dst)).toEqual(["one/reqs.py"]);
      expect(await runIndex()).toContain("current");
      commitFiles(repo, { [file]: names[file]!("two") }, "move the import path");
      expect(await runIndex()).not.toContain("current");
      expect(read().calls.map((c) => c.dst)).toEqual(["two/reqs.py"]);
    }
  });

  test.each([
    [".pyrefly.toml", (python: string) => `python-interpreter-path = "${python}"\nsite-package-path = ["${extra}"]\n`, BOTH],
    ["mypy.ini", (python: string) => `[mypy]\npython_executable = ${python}\n`, { extpkg: "external", extra: "unresolved" }],
    ["pyproject.toml", (python: string) => `[tool.mypy]\npython_executable = "${python}"\n`, { extpkg: "external", extra: "unresolved" }],
  ])("the interpreter %s names stands for its environment and is not started", async (file, text, expected) => {
    const env = path.join(scratch, "env");
    const python = environment(env, "pyvenv.cfg");
    // By mypy's settings Pyrefly takes types only from a package that says it has them.
    writeFiles(path.join(env, "lib", "python3.12", "site-packages"), { "extpkg/py.typed": "" });
    const { calls, note } = await index({ [file]: text(python) });
    expect(calls).toEqual(expected);
    expect(note).not.toContain(NO_ENVIRONMENT);
    expect(existsSync(started)).toBe(false);
  });

  describe.each([
    ["pyrightconfig.json", (folder: string) => `{ "stubPath": "${folder}" }\n`],
    ["pyproject.toml", (folder: string) => `[tool.pyright]\nstubPath = "${folder}"\n`],
  ])("the folder %s names in stubPath", (file, names) => {
    const STUBS = names("stubs");
    beforeEach(() => {
      installed(path.join(scratch, "site"), "extpkg");
      pythonOnPath(path.join(scratch, "site"));
    });

    test("is read beside the environment's packages, and before them", async () => {
      const files = { [file]: STUBS, "stubs/own/__init__.py": GO, "stubs/extpkg/__init__.py": GO };
      const { calls } = await indexed({ "app/__init__.py": "", "app/main.py": callsGo(["own", "extpkg"]), ...files });
      expect(calls.map((c) => c.dst)).toEqual(["stubs/own/__init__.py", "stubs/extpkg/__init__.py"]);
    });

    test("for a part of the code keeps Pyrefly from starting, and the note names the file", async () => {
      const checks = countChecks();
      const { note } = await index({ [`one/${file}`]: STUBS, "one/use.py": "import own\n", "one/stubs/own/__init__.py": GO }, ["extpkg"]);
      expect(checks()).toBe(0);
      expect(note).toContain(`one/${file} names a folder of stub files for a part of the code`);
    });

    test("stops nothing when it holds stub files alone, which Pyrefly is not given", async () => {
      const { calls, note } = await index({ [`one/${file}`]: STUBS, "one/use.py": "import own\n", "one/stubs/own/__init__.pyi": "def go() -> None: ...\n" }, ["extpkg"]);
      expect(calls).toEqual({ extpkg: "external" });
      expect(note).not.toContain("stub files");
    });

    test.each([
      ["with", true],
      ["without", false],
    ])("outside the repo, a change of its files makes the layer stale, %s an environment", async (_, environmentFound) => {
      if (!environmentFound) rmSync(path.join(bin, "python3"));
      const stubs = path.join(scratch, "stubs");
      writeFiles(stubs, { "own/__init__.py": GO });
      expect((await index({ [file]: names(stubs) }, ["own"])).calls).toEqual({ own: "external" });
      expect(await runIndex()).toContain("current");
      writeFiles(stubs, { "own/__init__.py": "gone = 1\n" });
      expect(await runIndex()).not.toContain("current");
      expect(read().calls.map((c) => c.state)).toEqual(["unresolved"]);
    });
  });
});
