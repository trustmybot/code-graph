// The instance rule, a may edge rule, for Python in type-based resolution (CODE_GRAPH.md, "Edges on
// proof"): a call no proof resolves whose callee pyright types as an instance of a class of the repo
// with `__call__` may run that `__call__` (Python's Data model, "Emulating callable objects"), and
// is its caller, binding its arguments after the instance. The fixtures are small programs of their
// own; each expectation is read off Python's rule, not off the graph's output. Each call is found by
// the comment on its line.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(30_000);

// Type-based resolution loads pyright from code-graph's tools folder; the setup installs code-graph's pinned copy there.
beforeAll(installPinnedTools);

let project: string;
let bin: string;
let gitOnly: string;

const lines = (...l: string[]) => `${l.join("\n")}\n`;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-instance-may-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-instance-may-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-instance-may-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  // A stand-in Python on the PATH that names no package folder: type-based resolution runs with no packages.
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

type MayRow = { path: string; line: number; dst: string; candidates: number; rule: string };

async function typeBased(files: Record<string, string>) {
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
      `SELECT s.path, m.line, d.qualified_name AS dst, m.candidates, m.rule
       FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id
       WHERE m.layer = 'b' ORDER BY s.path, m.line, d.qualified_name`,
    )
    .all() as MayRow[];
  return { db, rows };
}

const lineOf = (files: Record<string, string>, file: string, marker: string): number => {
  const line = files[file]!.split("\n").findIndex((l) => l.endsWith(`# site:${marker}`)) + 1;
  if (line === 0) throw new Error(`no line marked # site:${marker}`);
  return line;
};

/** The may edges of one rule at the call a marker names, as `target (candidates)`. */
function at(rows: MayRow[], files: Record<string, string>, file: string, marker: string, rule: string): string[] {
  const line = lineOf(files, file, marker);
  return rows.filter((r) => r.path === file && r.line === line && r.rule === rule).map((r) => `${r.dst} (${r.candidates})`);
}

/** The call rows of the edges table at the call a marker names: target and state. */
function callAt(db: Database, files: Record<string, string>, file: string, marker: string): { dst: string | null; call_state: string }[] {
  return db
    .query(
      `SELECT d.qualified_name AS dst, e.call_state FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' AND s.path = ? AND e.line = ? AND e.call_state IS NOT NULL`,
    )
    .all(file, lineOf(files, file, marker)) as { dst: string | null; call_state: string }[];
}

/**
 * Calls whose callee is typed as an instance where no proof over every binding names one class, so
 * no must edge answers them: a loop variable over a list of a union, a local assigned from a call
 * annotated with a union, `self()`, and an attribute a class declares by its annotation alone, read
 * through an instance and through the class.
 */
const SHAPES: Record<string, string> = {
  "shapes.py": lines(
    "def save():",
    "    return 1",
    "",
    "",
    "def alpha():",
    "    return 2",
    "",
    "",
    "def beta():",
    "    return 3",
    "",
    "",
    "class Step:",
    "    def __call__(self, fn):",
    "        return fn()  # site:step_inner",
    "",
    "",
    "class Hook:",
    "    def __call__(self, fn):",
    "        return fn()  # site:hook_inner",
    "",
    "",
    "class Recurse:",
    "    def __call__(self, n):",
    "        return n",
    "",
    "    def again(self):",
    "        return self(1)  # site:self",
    "",
    "",
    "class Holder:",
    "    hook: Step | Hook",
    "",
    "",
    "def loop(steps: list[Step | Hook]):",
    "    for step in steps:",
    "        step(save)  # site:loop",
    "",
    "",
    "def make(flag) -> Step | Hook:",
    "    return Step() if flag else Hook()",
    "",
    "",
    "def local(flag):",
    "    s = make(flag)",
    "    return s(save)  # site:local",
    "",
    "",
    "def attribute(r: Holder):",
    "    return r.hook(alpha)  # site:attribute",
    "",
    "",
    "def on_class():",
    "    return Holder.hook(beta)  # site:on_class",
  ),
};

/** Unions and values whose type names no class of the repo with its own `__call__`. */
const KINDS: Record<string, string> = {
  "kinds.py": lines(
    "import functools",
    "from typing import Any, Callable, Protocol",
    "import missing_module",
    "",
    "",
    "def save():",
    "    return 1",
    "",
    "",
    "class Fixed:",
    "    def __call__(self, x):",
    "        return 1",
    "",
    "",
    "class Doubled:",
    "    def __call__(self, x):",
    "        return 2",
    "",
    "",
    "class Plain:",
    "    pass",
    "",
    "",
    "class Runner(Protocol):",
    "    def __call__(self, x: int) -> int: ...",
    "",
    "",
    "def pick(flag) -> Fixed | Doubled | Plain | None:",
    "    return None",
    "",
    "",
    "def one(flag) -> Fixed | Plain:",
    "    return Plain()",
    "",
    "",
    "def unions(flag):",
    "    a = pick(flag)",
    "    a(1)  # site:union",
    "    b = one(flag)",
    "    b(1)  # site:one_member",
    "",
    "",
    "def negatives(anything: Any, plain: Plain, runner: Runner, fn: Callable[[int], int]):",
    "    unknown = missing_module.make()",
    "    unknown(1)  # site:unknown",
    "    anything(1)  # site:any",
    "    plain()  # site:no_call",
    "    runner(1)  # site:protocol",
    "    fn(1)  # site:function",
    "    partial = functools.partial(save)",
    "    partial()  # site:outside",
  ),
};

/** Calls other rules answer first: a must edge, an override's may edge, and a parameter's candidates. */
const ANSWERED: Record<string, string> = {
  "answered.py": lines(
    "class Base:",
    "    def __call__(self, x):",
    "        return 1",
    "",
    "",
    "class Sub(Base):",
    "    def __call__(self, x):",
    "        return 2",
    "",
    "",
    "def direct():",
    "    s = Base()",
    "    return s(1)  # site:must",
    "",
    "",
    "def dispatch(b: Base):",
    "    return b.__call__(1)  # site:override",
    "",
    "",
    "class Other:",
    "    def __call__(self, x):",
    "        return 3",
    "",
    "",
    "def apply(cb: Base | Other):",
    "    return cb(1)  # site:parameter",
    "",
    "",
    "apply(Sub())",
  ),
};

describe("a call of a value typed as an instance may run its class's __call__, Python, type-based resolution", () => {
  test("a loop variable, a local from an annotated call, self() and an attribute declared by its annotation each get the __call__, and stay unresolved", async () => {
    const { db, rows } = await typeBased(SHAPES);
    expect(at(rows, SHAPES, "shapes.py", "loop", "instance")).toEqual(["Hook.__call__ (2)", "Step.__call__ (2)"]);
    expect(at(rows, SHAPES, "shapes.py", "local", "instance")).toEqual(["Hook.__call__ (2)", "Step.__call__ (2)"]);
    expect(at(rows, SHAPES, "shapes.py", "self", "instance")).toEqual(["Recurse.__call__ (1)"]);
    expect(at(rows, SHAPES, "shapes.py", "attribute", "instance")).toEqual(["Hook.__call__ (2)", "Step.__call__ (2)"]);
    expect(at(rows, SHAPES, "shapes.py", "on_class", "instance")).toEqual(["Hook.__call__ (2)", "Step.__call__ (2)"]);
    for (const marker of ["loop", "local", "self", "attribute", "on_class"]) expect(callAt(db, SHAPES, "shapes.py", marker)).toEqual([{ dst: null, call_state: "unresolved" }]);
    db.close();
  });

  test("the call is a caller of the __call__ it names, binding its arguments after the instance, through a name or an attribute read on an instance or on the class", async () => {
    const { db, rows } = await typeBased(SHAPES);
    expect(at(rows, SHAPES, "shapes.py", "step_inner", "parameter")).toEqual(["alpha (3)", "beta (3)", "save (3)"]);
    expect(at(rows, SHAPES, "shapes.py", "hook_inner", "parameter")).toEqual(["alpha (3)", "beta (3)", "save (3)"]);
    db.close();
  });

  test("a union gives one candidate per member that qualifies and nothing for the others", async () => {
    const { db, rows } = await typeBased(KINDS);
    expect(at(rows, KINDS, "kinds.py", "union", "instance")).toEqual(["Doubled.__call__ (2)", "Fixed.__call__ (2)"]);
    expect(at(rows, KINDS, "kinds.py", "one_member", "instance")).toEqual(["Fixed.__call__ (1)"]);
    db.close();
  });

  test("an unknown or Any value, a class with no __call__, a Protocol's __call__, a function type and a class outside the repo give nothing", async () => {
    const { db, rows } = await typeBased(KINDS);
    for (const marker of ["unknown", "any", "no_call", "protocol", "function", "outside"]) expect(at(rows, KINDS, "kinds.py", marker, "instance")).toEqual([]);
    db.close();
  });

  test("a call a must edge resolves, one with an override's may edge, and one the parameter rule names candidates for get no instance may edge", async () => {
    const { db, rows } = await typeBased(ANSWERED);
    expect(callAt(db, ANSWERED, "answered.py", "must")).toEqual([{ dst: "Base.__call__", call_state: "resolved" }]);
    expect(at(rows, ANSWERED, "answered.py", "must", "instance")).toEqual([]);
    expect(at(rows, ANSWERED, "answered.py", "override", "override")).toEqual(["Sub.__call__ (1)"]);
    expect(at(rows, ANSWERED, "answered.py", "override", "instance")).toEqual([]);
    expect(at(rows, ANSWERED, "answered.py", "parameter", "parameter")).toEqual(["Sub.__call__ (1)"]);
    expect(at(rows, ANSWERED, "answered.py", "parameter", "instance")).toEqual([]);
    db.close();
  });
});
