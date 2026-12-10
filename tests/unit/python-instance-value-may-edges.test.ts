// A value that is an instance of a class with `__call__`, as the shared value reading reads it for
// the may edge rules, for Python in type-based resolution (CODE_GRAPH.md, "Edges on proof"):
// calling an instance runs its class's `__call__` (Python's Data model, "Emulating callable
// objects"), so a value pyright types as an instance of a class of the repo that defines or
// inherits `__call__` gives that `__call__` as a candidate, to the parameter, attribute and
// parametrize rules alike. The fixtures are small programs of their own; each expectation is read
// off Python's rule, not off the graph's output. Each call is found by the comment on its line.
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
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-instance-value-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-instance-value-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-instance-value-git-")));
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
 * The example of the rule, with the stored value typed as any callable, as a library types a
 * strategy it is given, so no must edge proves what it holds: an instance stored by a default, one
 * passed by the caller, and both.
 */
const RETRY: Record<string, string> = {
  "retry.py": lines(
    "from typing import Callable, Optional",
    "",
    "",
    "class Fixed:",
    "    def __init__(self, n):",
    "        self.n = n",
    "",
    "    def __call__(self, state):",
    "        return self.n",
    "",
    "",
    "class Retrying:",
    "    def __init__(self, wait: Callable[[object], int] = Fixed(0)):",
    "        self.wait = wait",
    "",
    "    def step(self, state):",
    "        return self.wait(state)  # site:example",
    "",
    "",
    "class ByDefault:",
    "    def __init__(self, wait: Callable[[object], int] = Fixed(0)):",
    "        self.wait = wait",
    "",
    "    def step(self, state):",
    "        return self.wait(state)  # site:default",
    "",
    "",
    "class ByCaller:",
    "    def __init__(self, wait: Optional[Callable[[object], int]] = None):",
    "        self.wait = wait",
    "",
    "    def step(self, state):",
    "        return self.wait(state)  # site:caller",
    "",
    "",
    "Retrying(wait=Fixed(1))",
    "ByDefault()",
    "ByCaller(wait=Fixed(1))",
  ),
};

/** Values passed for a plain parameter: instances of each kind, and values the reading already took. */
const VALUES: Record<string, string> = {
  "values.py": lines(
    "import functools",
    "import missing_module",
    "",
    "",
    "def target():",
    "    return 0",
    "",
    "",
    "class Fixed:",
    "    def __init__(self, n):",
    "        self.n = n",
    "",
    "    def __call__(self, state):",
    "        return self.n",
    "",
    "",
    "class Doubled:",
    "    def __call__(self, state):",
    "        return 2",
    "",
    "",
    "class Base:",
    "    def __call__(self, state):",
    "        return 3",
    "",
    "",
    "class Sub(Base):",
    "    pass",
    "",
    "",
    "class Plain:",
    "    pass",
    "",
    "",
    "def pick(flag) -> Fixed | Doubled:",
    "    return Fixed(1) if flag else Doubled()",
    "",
    "",
    "def construction(cb):",
    "    return cb(1)  # site:construction",
    "",
    "",
    "def inherited(cb):",
    "    return cb(1)  # site:inherited",
    "",
    "",
    "def no_call(cb):",
    "    return cb(1)  # site:no_call",
    "",
    "",
    "def unknown(cb):",
    "    return cb(1)  # site:unknown",
    "",
    "",
    "def outside(cb):",
    "    return cb(1)  # site:outside",
    "",
    "",
    "def function(cb):",
    "    return cb(1)  # site:function",
    "",
    "",
    "def klass(cb):",
    "    return cb(1)  # site:class",
    "",
    "",
    "def union(cb):",
    "    return cb(1)  # site:union",
    "",
    "",
    "def named(cb):",
    "    return cb(1)  # site:named",
    "",
    "",
    "construction(Fixed(1))",
    "inherited(Sub())",
    "no_call(Plain())",
    "unknown(missing_module.make())",
    "outside(functools.partial(target))",
    "function(target)",
    "klass(Fixed)",
    "union(pick(True))",
    "held = Fixed(2)",
    "named(held)",
  ),
};

/** A `__call__` that calls its own parameter, run through a stored instance and through a passed one. */
const APPLY: Record<string, string> = {
  "apply.py": lines(
    "from typing import Callable",
    "",
    "",
    "def helper():",
    "    return 0",
    "",
    "",
    "def other():",
    "    return 1",
    "",
    "",
    "class Applier:",
    "    def __call__(self, fn):",
    "        return fn()  # site:inner",
    "",
    "",
    "class Holder:",
    "    def __init__(self, act: Callable[[Callable[[], int]], int] = Applier()):",
    "        self.act = act",
    "",
    "    def go(self):",
    "        return self.act(helper)  # site:stored",
    "",
    "",
    "def run(cb):",
    "    return cb(other)  # site:passed",
    "",
    "",
    "Holder()",
    "run(Applier())",
  ),
};

/** A parametrize mark that writes an instance for a called test parameter. */
const MARKED: Record<string, string> = {
  "targets.py": lines("class Fixed:", "    def __call__(self, state):", "        return 1"),
  "test_marked.py": lines(
    "import pytest",
    "from targets import Fixed",
    "",
    "",
    '@pytest.mark.parametrize("cb", [Fixed()])',
    "def test_cb(cb):",
    "    cb(1)  # site:marked",
  ),
};

describe("a value that is an instance of a class with __call__ gives that __call__, Python, type-based resolution", () => {
  test("a construction stored on an instance runs Fixed.__call__, from the parameter's default and from the caller's argument", async () => {
    const { db, rows } = await typeBased(RETRY);
    expect(at(rows, RETRY, "retry.py", "example", "attribute")).toEqual(["Fixed.__call__ (1)"]);
    expect(at(rows, RETRY, "retry.py", "default", "attribute")).toEqual(["Fixed.__call__ (1)"]);
    expect(at(rows, RETRY, "retry.py", "caller", "attribute")).toEqual(["Fixed.__call__ (1)"]);
    // The call stays unresolved: a may edge is no must edge.
    expect(callAt(db, RETRY, "retry.py", "example")).toEqual([{ dst: null, call_state: "unresolved" }]);
    db.close();
  });

  test("a construction passed for a plain parameter runs its class's __call__; a subclass instance runs the base's", async () => {
    const { db, rows } = await typeBased(VALUES);
    expect(at(rows, VALUES, "values.py", "construction", "parameter")).toEqual(["Fixed.__call__ (1)"]);
    expect(at(rows, VALUES, "values.py", "inherited", "parameter")).toEqual(["Base.__call__ (1)"]);
    db.close();
  });

  test("an instance of a class with no __call__, a value of unknown type and an instance of a class outside the repo give nothing", async () => {
    const { db, rows } = await typeBased(VALUES);
    expect(at(rows, VALUES, "values.py", "no_call", "parameter")).toEqual([]);
    expect(at(rows, VALUES, "values.py", "unknown", "parameter")).toEqual([]);
    expect(at(rows, VALUES, "values.py", "outside", "parameter")).toEqual([]);
    db.close();
  });

  test("a function value still gives the function and a class still gives itself, not its __call__", async () => {
    const { db, rows } = await typeBased(VALUES);
    expect(at(rows, VALUES, "values.py", "function", "parameter")).toEqual(["target (1)"]);
    expect(at(rows, VALUES, "values.py", "class", "parameter")).toEqual(["Fixed (1)"]);
    db.close();
  });

  test("a call typed as a union gives each member's __call__; a name bound to an instance gives its class's", async () => {
    const { db, rows } = await typeBased(VALUES);
    expect(at(rows, VALUES, "values.py", "union", "parameter")).toEqual(["Doubled.__call__ (2)", "Fixed.__call__ (2)"]);
    expect(at(rows, VALUES, "values.py", "named", "parameter")).toEqual(["Fixed.__call__ (1)"]);
    db.close();
  });

  test("__call__ calling its own parameter gets the argument written at the call that runs the instance", async () => {
    const { db, rows } = await typeBased(APPLY);
    expect(at(rows, APPLY, "apply.py", "stored", "attribute")).toEqual(["Applier.__call__ (1)"]);
    expect(at(rows, APPLY, "apply.py", "passed", "parameter")).toEqual(["Applier.__call__ (1)"]);
    expect(at(rows, APPLY, "apply.py", "inner", "parameter")).toEqual(["helper (2)", "other (2)"]);
    db.close();
  });

  test("a parametrize mark that writes an instance gives its class's __call__", async () => {
    const { db, rows } = await typeBased(MARKED);
    expect(at(rows, MARKED, "test_marked.py", "marked", "parametrize")).toEqual(["Fixed.__call__ (1)"]);
    db.close();
  });
});
