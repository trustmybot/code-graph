// The packages Pyrefly reads (rust/tools/src/pyrefly.rs, python_env.rs; docs/CODE_GRAPH.md, "Which
// environment"): the folders its settings files name, then the environment chosen for the repo. The
// command line indexes a repo with the real Pyrefly; every other program is a stand-in.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { graphDbPath } from "../../src/index.ts";
import { withGraphFile } from "../lib/graph-file.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { gitRepo, RECORD_IGNORE, writeFiles } from "../lib/project.ts";
import { ensureCliBinary } from "./native/cli-binary.ts";
import { pyrefly } from "./native/pyrefly-tool.ts";
import { runCli } from "./rust-cli.ts";

setDefaultTimeout(600_000);

const GIT = Bun.which("git")!;
const NO_ENVIRONMENT = "no Python environment found";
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

/** Indexes a repo whose `app/main.py` calls `go` of each package, and gives each call's state and the layer's note. */
async function index(files: Record<string, string>, packages = ["extpkg", "extra"]): Promise<{ calls: Record<string, string>; note: string }> {
  const main = [...packages.map((name) => `import ${name}`), "", "", ...packages.flatMap((name) => [`def of_${name}() -> None:`, `    ${name}.go()`, "", ""])];
  gitRepo(repo, { ".gitignore": `${RECORD_IGNORE}.venv/\n`, "app/__init__.py": "", "app/main.py": main.join("\n"), ...files });
  const printed: string[] = [];
  const keep = (text: string) => void printed.push(text);
  const code = await runCli(["index"], { cwd: repo, out: keep, err: keep, env: { PATH: bin, PWD: repo, HOME: scratch } });
  expect({ code, printed: code === 0 ? "" : printed.join("\n") }).toEqual({ code: 0, printed: "" });
  return withGraphFile(
    graphDbPath(repo),
    (db) => {
      const edges = db.query("SELECT s.name AS src, e.call_state AS state FROM edges e JOIN symbols s ON s.id = e.src_id WHERE s.name LIKE 'of\\_%' ESCAPE '\\' AND e.kind = 'calls'").all() as { src: string; state: string }[];
      const layer = db.query("SELECT strategy_note AS note FROM layers").get() as { note: string | null };
      return { calls: Object.fromEntries(edges.map((e) => [e.src.slice("of_".length), e.state])), note: layer.note ?? "" };
    },
    { readOnly: true },
  );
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

  test("a folder another settings file names is read too", async () => {
    installed(path.join(scratch, "nested"), "extpkg");
    const { calls } = await index({ "pyrefly.toml": `site-package-path = ["${extra}"]\n`, "app/pyrefly.toml": `site-package-path = ["${scratch}/nested"]\n` });
    expect(calls).toEqual(BOTH);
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

test("Pyrefly's own `extends` in pyproject.toml leaves its settings out", async () => {
  const { note } = await index({ "pyproject.toml": `[tool]\npyrefly.extends = "more.toml"\n`, "more.toml": "" });
  expect(note).toContain("pyproject.toml names a program for Pyrefly to start");
});
