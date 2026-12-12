// A stub of the repo followed to the `.py` beside it (CODE_GRAPH.md, "Type-based resolution", "A stub
// of the repo leads to its source"): when pyright's definition of a call stays at a declaration in a
// repo `.pyi`, as when the `.py` beside it only re-exports the name from a package whose own stub
// does not declare it, the call links to the def or class of the same qualified name the `.py`
// binds, following its `from m import name` imports. A name the `.py` does not bind that way, and a
// stub outside the repo, leave the call as pyright's answer makes it. The fixtures are small programs
// of their own; each expectation is read off the rule, not off the graph's output. They skip when
// pyright is not installed.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { dependencyFolder, installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(30_000);

const NO_PYRIGHT = !existsSync(path.join(dependencyFolder("pyright"), "package.json"));

// Type-based resolution loads pyright from code-graph's tools folder; the setup installs code-graph's pinned copy there.
beforeAll(async () => {
  if (!NO_PYRIGHT) await installPinnedTools();
});

let project: string;
let bin: string;
let gitOnly: string;

const lines = (...l: string[]) => `${l.join("\n")}\n`;

function write(files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
}

/** Commits the files, and writes the untracked ones (a virtual environment) beside them. */
function commit(files: Record<string, string>, untracked: Record<string, string> = {}): string {
  write({ ".gitignore": ".code-graph/\n.venv/\n", ...files });
  write(untracked);
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  return git(project, "rev-parse", "HEAD");
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-stub-source-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-stub-source-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-stub-source-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  // A stand-in Python on the PATH that names no package folder: type-based resolution runs with no packages but the repo's own environment.
  const python = path.join(bin, "python3");
  writeFileSync(python, `#!/bin/sh\necho '${JSON.stringify({ path: [], prefix: "/fake/prefix" })}'\n`);
  chmodSync(python, 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${gitOnly}`);
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  restoreEnv();
  rmSync(project, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
  rmSync(gitOnly, { recursive: true, force: true });
});

type CallRow = { src: string; dst_name: string; dst: string | null; call_state: string; strategy: string };

function calls(db: Database): CallRow[] {
  return db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, d.path || ':' || d.qualified_name AS dst, e.call_state, e.strategy
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' AND e.call_state IS NOT NULL ORDER BY s.path, e.line, e.dst_name`,
    )
    .all() as CallRow[];
}

function call(rows: CallRow[], src: string, name: string): CallRow {
  const found = rows.filter((r) => r.src === src && r.dst_name === name);
  if (found.length !== 1) throw new Error(`${found.length} calls of ${name} in ${src}: ${JSON.stringify(rows.filter((r) => r.src === src))}`);
  return found[0]!;
}

async function typeBased(files: Record<string, string>, untracked: Record<string, string> = {}) {
  const sha = commit(files, untracked);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  return { db, rows: calls(db) };
}

/** A virtual environment at `dir` that installs one package, as a tool that makes one leaves it. */
function environment(dir: string, pkg: Record<string, string>): Record<string, string> {
  const files: Record<string, string> = { [`${dir}/pyvenv.cfg`]: "home = /usr/bin\ninclude-system-site-packages = false\nversion = 3.12.0\n" };
  for (const [file, text] of Object.entries(pkg)) files[`${dir}/lib/python3.12/site-packages/${file}`] = text;
  return files;
}

// `front` re-exports from `back`, whose stub does not declare the names; `back` re-exports from its
// own module, which has no stub. pyright's definition of `front.define` stays at `front/__init__.pyi`.
const REEXPORT: Record<string, string> = {
  "front/__init__.py": lines("from back import Maker, define"),
  "front/__init__.pyi": lines(
    "from typing import overload",
    "",
    "@overload",
    "def define(x: int) -> int: ...",
    "@overload",
    "def define(x: str) -> str: ...",
    "",
    "class Maker:",
    "    def make(self) -> int: ...",
  ),
  "back/__init__.py": lines("from ._impl import Maker, define"),
  "back/__init__.pyi": lines("def other() -> int: ..."),
  "back/_impl.py": lines(
    "from typing import overload",
    "",
    "",
    "@overload",
    "def define(x: int) -> int: ...",
    "@overload",
    "def define(x: str) -> str: ...",
    "def define(x):",
    "    return x",
    "",
    "",
    "class Maker:",
    "    def make(self):",
    "        return 0",
  ),
};

describe.skipIf(NO_PYRIGHT)("a stub of the repo leads to the .py beside it", () => {
  test("a call whose declaration stays in a repo stub links as a must edge to the def the .py beside it re-exports, through each import", async () => {
    const { db, rows } = await typeBased({
      ...REEXPORT,
      "app/__init__.py": "",
      "app/use.py": lines("import front", "", "", "def run():", "    return front.define(1)"),
    });
    // The stub's two overloads are one function, the one implementation after the .py's own overloads.
    expect(call(rows, "app/use.py:run", "define")).toMatchObject({ dst: "back/_impl.py:define", call_state: "resolved", strategy: "type-based" });
    db.close();
  });

  test("a class and its method declared in a repo stub link to the class and the method the .py beside it re-exports", async () => {
    const { db, rows } = await typeBased({
      ...REEXPORT,
      "app/__init__.py": "",
      "app/use.py": lines("from front import Maker", "", "", "def run():", "    return Maker().make()"),
    });
    expect(call(rows, "app/use.py:run", "Maker")).toMatchObject({ dst: "back/_impl.py:Maker", call_state: "resolved", strategy: "type-based" });
    expect(call(rows, "app/use.py:run", "make")).toMatchObject({ dst: "back/_impl.py:Maker.make", call_state: "resolved", strategy: "type-based" });
    db.close();
  });

  test("a module's stub beside its module, not a package's, leads to the def its module re-exports", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/api.py": lines("from back import define"),
      "pkg/api.pyi": lines("def define(x: int) -> int: ..."),
      "back/__init__.py": lines("from ._impl import define"),
      "back/__init__.pyi": "",
      "back/_impl.py": lines("def define(x):", "    return x"),
      "app/__init__.py": "",
      "app/use.py": lines("from pkg.api import define", "", "", "def run():", "    return define(1)"),
    });
    expect(call(rows, "app/use.py:run", "define")).toMatchObject({ dst: "back/_impl.py:define", call_state: "resolved", strategy: "type-based" });
    db.close();
  });
});

describe.skipIf(NO_PYRIGHT)("what the stub rule leaves as it was", () => {
  test("a stub declaration the .py re-exports from a name built at run time, with no def or class, stays unresolved", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": lines("from back import built"),
      "pkg/__init__.pyi": lines("def built() -> int: ..."),
      "back/__init__.py": lines("def _make():", "    return lambda: 0", "", "", "built = _make()"),
      "back/__init__.pyi": "",
      "app/__init__.py": "",
      "app/use.py": lines("import pkg", "", "", "def run():", "    return pkg.built()"),
    });
    expect(call(rows, "app/use.py:run", "built")).toMatchObject({ dst: null, call_state: "unresolved", strategy: "type-based" });
    db.close();
  });

  test("a stub declaration whose .py re-exports a name its module never binds stays unresolved", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": lines("from back import gone"),
      "pkg/__init__.pyi": lines("def gone() -> int: ..."),
      "back/__init__.py": lines("def other():", "    return 0"),
      "back/__init__.pyi": lines("def other() -> int: ..."),
      "app/__init__.py": "",
      "app/use.py": lines("import pkg", "", "", "def run():", "    return pkg.gone()"),
    });
    expect(call(rows, "app/use.py:run", "gone")).toMatchObject({ dst: null, call_state: "unresolved", strategy: "type-based" });
    db.close();
  });

  test("a repo stub whose .py takes the name from a package outside the repo is not followed there", async () => {
    const { db, rows } = await typeBased(
      {
        "pkg/__init__.py": lines("from ext import blot"),
        "pkg/__init__.pyi": lines("def blot(n: int) -> int: ..."),
        "app/__init__.py": "",
        "app/use.py": lines("import pkg", "", "", "def run():", "    return pkg.blot(1)"),
      },
      environment(".venv", { "ext/__init__.py": lines("from ._impl import blot"), "ext/__init__.pyi": "", "ext/_impl.py": lines("def blot(n):", "    return n") }),
    );
    expect(call(rows, "app/use.py:run", "blot")).toMatchObject({ dst: null, call_state: "unresolved", strategy: "type-based" });
    db.close();
  });

  test("a stub outside the repo, with a .py beside it that re-exports the name, is never followed: the call stays external", async () => {
    const { db, rows } = await typeBased(
      {
        "app/__init__.py": "",
        "app/use.py": lines("import ext", "", "", "def run():", "    return ext.blot(1)"),
      },
      environment(".venv", {
        "ext/__init__.py": lines("from ._impl import blot"),
        "ext/__init__.pyi": lines("def blot(n: int) -> int: ..."),
        "ext/_impl.py": lines("def blot(n):", "    return n"),
      }),
    );
    expect(call(rows, "app/use.py:run", "blot")).toMatchObject({ dst: null, call_state: "external", strategy: "type-based" });
    db.close();
  });
});
