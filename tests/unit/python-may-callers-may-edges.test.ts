// Callers through may edges, for the parameter rule in Python type-based resolution (CODE_GRAPH.md,
// "Edges on proof"): a call with a may edge to a def F, by the parameter rule or by a module's may
// edge rule, is a caller of F for the parameter rule when it runs F itself with the arguments
// written at it. The receiver those arguments bind after is decided by the value that named F. The
// fixtures are small programs of their own; each expectation is read off Python's call rule, not
// off the graph's output. Each call is found by the comment on its line.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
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
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-may-callers-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-may-callers-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-may-callers-git-")));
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

type MayRow = { path: string; line: number; src: string; dst: string; candidates: number; rule: string };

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
      `SELECT s.path, m.line, s.qualified_name AS src, d.qualified_name AS dst, m.candidates, m.rule
       FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id
       WHERE m.layer = 'b' ORDER BY s.path, m.line, d.qualified_name`,
    )
    .all() as MayRow[];
  return { db, rows };
}

/** The parameter rule's may edges of the call a marker names, as `target (candidates)`. */
function at(rows: MayRow[], files: Record<string, string>, file: string, marker: string): string[] {
  const line = files[file]!.split("\n").findIndex((l) => l.endsWith(`# site:${marker}`)) + 1;
  if (line === 0) throw new Error(`no line marked # site:${marker}`);
  return rows.filter((r) => r.path === file && r.line === line && r.rule === "parameter").map((r) => `${r.dst} (${r.candidates})`);
}

/** The example of the rule, and a chain of two calls each a caller only by a may edge. */
const STEPS: Record<string, string> = {
  "steps.py": lines(
    "def save():",
    "    return 1",
    "",
    "",
    "def run(cb, fn):",
    "    cb(fn)  # site:run_cb",
    "",
    "",
    "def each(fn):",
    "    fn()  # site:each_fn",
    "",
    "",
    "run(each, save)",
    "",
    "",
    "def load():",
    "    return 2",
    "",
    "",
    "def start(cb, inner, fn):",
    "    cb(inner, fn)  # site:start_cb",
    "",
    "",
    "def middle(step, fn):",
    "    step(fn)  # site:middle_step",
    "",
    "",
    "def last(fn):",
    "    fn()  # site:last_fn",
    "",
    "",
    "start(middle, last, load)",
  ),
};

/** A method passed bound and through its class, a class constructed through a parameter, and an instance whose `__call__` is run. */
const RECEIVERS: Record<string, string> = {
  "receivers.py": lines(
    "def save():",
    "    return 1",
    "",
    "",
    "def load():",
    "    return 2",
    "",
    "",
    "def tick():",
    "    return 3",
    "",
    "",
    "class Worker:",
    "    def each(self, fn):",
    "        fn()  # site:Worker.each",
    "",
    "",
    "class Task:",
    "    def __init__(self, fn):",
    "        fn()  # site:Task.__init__",
    "",
    "",
    "class Hook:",
    "    def __call__(self, fn):",
    "        fn()  # site:Hook.__call__",
    "",
    "",
    "def run(cb, fn):",
    "    cb(fn)  # site:run_cb",
    "",
    "",
    "def run_unbound(cb, obj, fn):",
    "    cb(obj, fn)  # site:run_unbound_cb",
    "",
    "",
    "def run_hook(cb, fn):",
    "    cb(fn)  # site:run_hook_cb",
    "",
    "",
    "def build(kind, fn):",
    "    return kind(fn)  # site:build_kind",
    "",
    "",
    "def main():",
    "    worker = Worker()",
    "    run(worker.each, save)",
    "    run_unbound(Worker.each, worker, load)",
    "    build(Task, save)",
    "    hook = Hook()",
    "    run_hook(hook, tick)",
  ),
};

/** A lambda and a nested def passed as values: each gives the named symbol around it as a candidate, and no caller of it. */
const ROLLED_UP: Record<string, string> = {
  "rolled.py": lines(
    "def save():",
    "    return 1",
    "",
    "",
    "def load():",
    "    return 2",
    "",
    "",
    "def apply(cb, fn):",
    "    cb(fn)  # site:apply_cb",
    "",
    "",
    "def with_lambda(fn):",
    "    fn()  # site:with_lambda_fn",
    "    apply(lambda g: g(), save)",
    "",
    "",
    "def with_nested(fn):",
    "    fn()  # site:with_nested_fn",
    "",
    "    def inner(g):",
    "        g()",
    "",
    "    apply(inner, save)",
    "",
    "",
    "with_lambda(load)",
    "with_nested(load)",
  ),
};

/** A def that passes itself on to the call that runs it. */
const RECURSION: Record<string, string> = {
  "recursion.py": lines(
    "def save():",
    "    return 1",
    "",
    "",
    "def run(cb, fn):",
    "    cb(fn)  # site:run_cb",
    "",
    "",
    "def each(fn):",
    "    fn()  # site:each_fn",
    "    run(each, fn)",
    "",
    "",
    "run(each, save)",
  ),
};

/** A parametrized test argument that is a def calling its own parameter, run by the test with a value written there. */
const PARAMETRIZED: Record<string, string> = {
  "targets.py": lines("def save():", "    return 1", "", "", "def apply(fn):", "    fn()  # site:apply_fn"),
  "test_runs.py": lines(
    "import pytest",
    "from targets import apply, save",
    "",
    "",
    '@pytest.mark.parametrize("runner", [apply])',
    "def test_runs(runner):",
    "    runner(save)  # site:runner",
  ),
};

/** The chain of STEPS split over a module of defs and a module of calls, under two names each, so the files are read in either order. */
const ordered = (defs: string, calls: string): Record<string, string> => ({
  [`${defs}.py`]: lines(
    "def load():",
    "    return 2",
    "",
    "",
    "def start(cb, inner, fn):",
    "    cb(inner, fn)",
    "",
    "",
    "def middle(step, fn):",
    "    step(fn)",
    "",
    "",
    "def last(fn):",
    "    fn()",
    "",
    "",
    "class Worker:",
    "    def each(self, fn):",
    "        fn()",
  ),
  [`${calls}.py`]: lines(
    `from ${defs} import Worker, last, load, middle, start`,
    "",
    "",
    "def run(cb, fn):",
    "    cb(fn)",
    "",
    "",
    "def main():",
    "    start(middle, last, load)",
    "    run(Worker().each, load)",
  ),
});

describe("callers through may edges for the parameter rule, Python, type-based resolution", () => {
  test("a call with a parameter may edge to a def runs it with its arguments: the def's own call of its parameter gets what that call passes", async () => {
    const { db, rows } = await typeBased(STEPS);
    expect(at(rows, STEPS, "steps.py", "run_cb")).toEqual(["each (1)"]);
    expect(at(rows, STEPS, "steps.py", "each_fn")).toEqual(["save (1)"]);
    db.close();
  });

  test("a chain of two calls each a caller only by a may edge is followed to its end", async () => {
    const { db, rows } = await typeBased(STEPS);
    expect(at(rows, STEPS, "steps.py", "start_cb")).toEqual(["middle (1)"]);
    expect(at(rows, STEPS, "steps.py", "middle_step")).toEqual(["last (1)"]);
    expect(at(rows, STEPS, "steps.py", "last_fn")).toEqual(["load (1)"]);
    db.close();
  });

  test("the value that named the def decides the receiver: a method read through an instance binds after it, through its class not, a class runs its __init__ on the new instance, an instance its __call__", async () => {
    const { db, rows } = await typeBased(RECEIVERS);
    expect(at(rows, RECEIVERS, "receivers.py", "Worker.each")).toEqual(["load (2)", "save (2)"]);
    expect(at(rows, RECEIVERS, "receivers.py", "build_kind")).toEqual(["Task (1)"]);
    expect(at(rows, RECEIVERS, "receivers.py", "Task.__init__")).toEqual(["save (1)"]);
    expect(at(rows, RECEIVERS, "receivers.py", "run_hook_cb")).toEqual(["Hook.__call__ (1)"]);
    expect(at(rows, RECEIVERS, "receivers.py", "Hook.__call__")).toEqual(["tick (1)"]);
    db.close();
  });

  test("a lambda or a nested def passed gives the named symbol around it as a candidate, and no caller of that symbol", async () => {
    const { db, rows } = await typeBased(ROLLED_UP);
    expect(at(rows, ROLLED_UP, "rolled.py", "apply_cb")).toEqual(["with_lambda (2)", "with_nested (2)"]);
    // Only the must edge callers pass to each: `cb(fn)` runs the lambda or `inner`, never the def around it.
    expect(at(rows, ROLLED_UP, "rolled.py", "with_lambda_fn")).toEqual(["load (1)"]);
    expect(at(rows, ROLLED_UP, "rolled.py", "with_nested_fn")).toEqual(["load (1)"]);
    db.close();
  });

  test("a def that passes itself on to the call that runs it ends, with what its first caller passes", async () => {
    const { db, rows } = await typeBased(RECURSION);
    expect(at(rows, RECURSION, "recursion.py", "run_cb")).toEqual(["each (1)"]);
    expect(at(rows, RECURSION, "recursion.py", "each_fn")).toEqual(["save (1)"]);
    db.close();
  });

  test("a module's may edge rule feeds callers through the contract: a parametrized def run by the test passes the test's argument to it", async () => {
    const { db, rows } = await typeBased(PARAMETRIZED);
    expect(rows.filter((r) => r.path === "test_runs.py" && r.rule === "parametrize").map((r) => r.dst)).toEqual(["apply"]);
    expect(at(rows, PARAMETRIZED, "targets.py", "apply_fn")).toEqual(["save (1)"]);
    db.close();
  });

  test("the edges are the same whichever order the files are read in", async () => {
    const edges = async (files: Record<string, string>) => {
      const { db, rows } = await typeBased(files);
      const must = db
        .query(
          `SELECT s.qualified_name AS src, d.qualified_name AS dst, e.line, e.call_state FROM edges e JOIN symbols s ON s.id = e.src_id
           LEFT JOIN symbols d ON d.id = e.dst_id WHERE e.layer = 'b' AND e.call_state IS NOT NULL`,
        )
        .all() as { src: string; dst: string | null; line: number; call_state: string }[];
      db.close();
      rmSync(project, { recursive: true, force: true });
      mkdirSync(project);
      git(project, "init", "-q", "-b", "main");
      return {
        may: rows.map((r) => `${r.src}:${r.line} -> ${r.dst} (${r.candidates}, ${r.rule})`).sort(),
        must: must.map((r) => `${r.src}:${r.line} -> ${r.dst ?? "-"} ${r.call_state}`).sort(),
      };
    };
    const defsFirst = await edges(ordered("a_defs", "z_calls"));
    const callsFirst = await edges(ordered("z_defs", "a_calls"));
    expect(defsFirst.may).toContain("last:14 -> load (1, parameter)");
    expect(defsFirst.may).toContain("Worker.each:19 -> load (1, parameter)");
    expect(callsFirst).toEqual(defsFirst);
  });
});
