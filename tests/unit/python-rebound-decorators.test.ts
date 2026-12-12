// A class rebound by a decorator call, `C = decorate(C)`, and a def or class decorated by a decorator
// factory, `@factory(args)` (CODE_GRAPH.md, "A class rebound by a decorator call"; README.md, "A
// class rebound by a decorator call" and "A call of a decorated def"). When the repo's decorator is
// proven to give its argument back unchanged, from what its body returns, the name still holds the
// class or def, and calls of it link as they would without the decorator. Every expectation is read
// off Python's semantics, not off the graph's output.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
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

function commit(files: Record<string, string>): string {
  for (const [file, text] of Object.entries({ ".gitignore": ".code-graph/\n", ...files })) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  return git(project, "rev-parse", "HEAD");
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-rebound-decorators-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-rebound-decorators-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-rebound-decorators-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  // A stand-in Python on the PATH that names no package folder: the standard library's stubs are all pyright reads outside the repo.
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

type CallRow = { file: string; dst_name: string; line: number; dst: string | null; call_state: string | null; strategy: string };

async function typeBased(files: Record<string, string>): Promise<{ db: Database; rows: CallRow[] }> {
  const sha = commit(files);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  const rows = db
    .query(
      `SELECT s.path AS file, e.dst_name, e.line, d.path || ':' || d.qualified_name AS dst, e.call_state, e.strategy
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' AND e.kind = 'calls' ORDER BY s.path, e.line, e.dst_name`,
    )
    .all() as CallRow[];
  return { db, rows };
}


type Row = { file: string; src: string; dst_name: string; line: number; pos: number; dst: string | null; call_state: string | null; kind: string };

/** Every row of the layer's edges in a file, calls or not, with the node each starts from. */
function allRows(db: Database, file: string): Row[] {
  return db
    .query(
      `SELECT s.path AS file, s.qualified_name AS src, e.dst_name, e.line, e.pos, d.path || ':' || d.qualified_name AS dst, e.call_state, e.kind
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' AND s.path = ? ORDER BY e.line, e.pos, d.qualified_name`,
    )
    .all(file) as Row[];
}

/**
 * The call of `name` written on `line`: who owns it, its state and every node it reaches, sorted. The
 * state is on the call's first row alone; each further target is a row of its own at the call's place.
 */
function callAt(rows: Row[], name: string, line: number): { src: string; state: string; targets: string[] } {
  const found = rows.filter((r) => r.dst_name === name && r.line === line && (r.kind === "calls" || r.kind === "instantiates"));
  if (found.length === 0) throw new Error(`no call of ${name} on line ${line}: ${JSON.stringify(rows)}`);
  const states = found.map((r) => r.call_state).filter((s) => s !== null);
  expect(states.length).toBe(1);
  expect(new Set(found.map((r) => r.src)).size).toBe(1);
  return { src: found[0]!.src, state: states[0]!, targets: found.map((r) => r.dst).filter((d): d is string => d !== null).sort() };
}

const DECO = lines(
  "from typing import Any", // 1
  "def keep(cls):",
  "    cls.tag = 1",
  "    return cls",
  "def anykeep(cls, *more) -> Any:", // 5
  "    return cls",
  "def other(cls):",
  "    return object()",
  "def maybe(cls, flag=True):",
  "    if flag:", // 10
  "        return cls",
  "    cls.tag = 2",
  "def factory(name):",
  "    def deco(f):",
  "        f.name = name", // 15
  "        return f",
  "    return deco",
  "def afactory(name) -> Any:",
  "    def deco(f):",
  "        return f", // 20
  "    return deco",
  "def wfactory(name):",
  "    def deco(f):",
  "        def wrapper(*a, **k):",
  "            return f(*a, **k)", // 25
  "        return wrapper",
  "    return deco",
  "def ofactory(name):",
  "    def deco(f):",
  "        return object()", // 30
  "    return deco",
);

const REBOUND = lines(
  "import functools", // 1
  "from pkg.deco import keep, anykeep, other, maybe, factory, ofactory",
  "class C:",
  "    def __init__(self):",
  "        pass", // 5
  "    def m(self):",
  "        pass",
  "C = keep(C)",
  "class A:",
  "    def m(self):", // 10
  "        pass",
  "A = anykeep(A, 1)",
  "class D:",
  "    pass",
  "D = other(D)", // 15
  "class S:",
  "    pass",
  "S = maybe(S)",
  "class F:",
  "    pass", // 20
  "F = factory('f')(F)",
  "class O:",
  "    pass",
  "O = ofactory('o')(O)",
  "class T:", // 25
  "    def __eq__(self, other):",
  "        return True",
  "    def __lt__(self, other):",
  "        return True",
  "T = functools.total_ordering(T)", // 30
  "def h():",
  "    pass",
  "h = keep(h)",
  "def here():",
  "    C()", // 35
  "    C.m(None)",
  "    A()",
  "    A.m(None)",
  "    D()",
  "    S()", // 40
  "    F()",
  "    O()",
  "    T()",
  "    h()",
  "class Outer:", // 45
  "    class In:",
  "        def m(self):",
  "            pass",
  "    In = keep(In)",
  "def there():", // 50
  "    Outer.In()",
  "    Outer.In.m(None)",
);

const REBOUND_USE = lines(
  "from pkg.rebound import C, A, D, F, h", // 1
  "def use():",
  "    C()",
  "    C.m(None)",
  "    A()", // 5
  "    D()",
  "    F()",
  "    h()",
  "    c = C()",
  "    c.m()", // 10
);

const FACTORY = lines(
  "from pkg.deco import factory, afactory, wfactory", // 1
  "class Router:",
  "    def route(self, rule):",
  "        def deco(f):",
  "            return f", // 5
  "        return deco",
  "router = Router()",
  "@factory('a')",
  "def a():",
  "    pass", // 10
  "@afactory('b')",
  "def b():",
  "    pass",
  "@wfactory('c')",
  "def c():", // 15
  "    pass",
  "@router.route('/')",
  "def r():",
  "    pass",
  "class K:", // 20
  "    @afactory('m')",
  "    def m(self):",
  "        pass",
  "    @wfactory('w')",
  "    def w(self):", // 25
  "        pass",
  "    def run(self):",
  "        self.m()",
  "        self.w()",
  "@afactory('p')", // 30
  "class P:",
  "    def __init__(self):",
  "        pass",
  "def here():",
  "    a()", // 35
  "    b()",
  "    c()",
  "    r()",
  "    P()",
);

const FACTORY_USE = lines(
  "from pkg.factories import a, b, c, r, K, P", // 1
  "def use():",
  "    a()",
  "    b()",
  "    c()", // 5
  "    r()",
  "    K().m()",
  "    K().w()",
  "    P()",
);

/** The call of `name` on `line`, or an empty target list with its state when the line has no row for it. */
const targetsAt = (rows: Row[], name: string, line: number) => callAt(rows, name, line);

describe("a class rebound by a call of a decorator that gives its argument back", () => {
  test("`C = keep(C)` with a repo `keep` returning its parameter: `C()` reaches C and its `__init__`, `C.m()` reaches C.m, in the module and through an import", async () => {
    const { db } = await typeBased({ "pkg/__init__.py": "", "pkg/deco.py": DECO, "pkg/rebound.py": REBOUND, "pkg/use.py": REBOUND_USE });
    const here = allRows(db, "pkg/rebound.py");
    expect(targetsAt(here, "C", 35)).toEqual({ src: "here", state: "resolved", targets: ["pkg/rebound.py:C", "pkg/rebound.py:C.__init__"] });
    expect(targetsAt(here, "m", 36)).toEqual({ src: "here", state: "resolved", targets: ["pkg/rebound.py:C.m"] });
    const use = allRows(db, "pkg/use.py");
    expect(targetsAt(use, "C", 3)).toEqual({ src: "use", state: "resolved", targets: ["pkg/rebound.py:C", "pkg/rebound.py:C.__init__"] });
    expect(targetsAt(use, "m", 4)).toEqual({ src: "use", state: "resolved", targets: ["pkg/rebound.py:C.m"] });
    // The instance the class builds is C's too.
    expect(targetsAt(use, "C", 9).targets).toEqual(["pkg/rebound.py:C", "pkg/rebound.py:C.__init__"]);
    expect(targetsAt(use, "m", 10)).toEqual({ src: "use", state: "resolved", targets: ["pkg/rebound.py:C.m"] });
    db.close();
  });

  test("a class rebound in a class body, `In = keep(In)`, keeps the class: `Outer.In()` and `Outer.In.m()` link", async () => {
    const { db } = await typeBased({ "pkg/__init__.py": "", "pkg/deco.py": DECO, "pkg/rebound.py": REBOUND, "pkg/use.py": REBOUND_USE });
    const here = allRows(db, "pkg/rebound.py");
    expect(targetsAt(here, "In", 51)).toEqual({ src: "there", state: "resolved", targets: ["pkg/rebound.py:Outer.In"] });
    expect(targetsAt(here, "m", 52)).toEqual({ src: "there", state: "resolved", targets: ["pkg/rebound.py:Outer.In.m"] });
    db.close();
  });

  test("a decorator typed as returning Any, called with more arguments, keeps the class: `A()` and `A.m()` link", async () => {
    const { db } = await typeBased({ "pkg/__init__.py": "", "pkg/deco.py": DECO, "pkg/rebound.py": REBOUND, "pkg/use.py": REBOUND_USE });
    const here = allRows(db, "pkg/rebound.py");
    expect(targetsAt(here, "A", 37)).toEqual({ src: "here", state: "resolved", targets: ["pkg/rebound.py:A"] });
    expect(targetsAt(here, "m", 38)).toEqual({ src: "here", state: "resolved", targets: ["pkg/rebound.py:A.m"] });
    expect(targetsAt(allRows(db, "pkg/use.py"), "A", 5)).toEqual({ src: "use", state: "resolved", targets: ["pkg/rebound.py:A"] });
    db.close();
  });

  test("a factory's decorator that gives its argument back, `F = factory('f')(F)`, keeps the class", async () => {
    const { db } = await typeBased({ "pkg/__init__.py": "", "pkg/deco.py": DECO, "pkg/rebound.py": REBOUND, "pkg/use.py": REBOUND_USE });
    expect(targetsAt(allRows(db, "pkg/rebound.py"), "F", 41)).toEqual({ src: "here", state: "resolved", targets: ["pkg/rebound.py:F"] });
    expect(targetsAt(allRows(db, "pkg/use.py"), "F", 7)).toEqual({ src: "use", state: "resolved", targets: ["pkg/rebound.py:F"] });
    db.close();
  });

  test("nothing changes when the decorator returns anything else, may fall off its end, or is outside the repo", async () => {
    const { db } = await typeBased({ "pkg/__init__.py": "", "pkg/deco.py": DECO, "pkg/rebound.py": REBOUND, "pkg/use.py": REBOUND_USE });
    const here = allRows(db, "pkg/rebound.py");
    // `other` returns a new object; `maybe` returns None when `flag` is false; the factory's decorator returns a new object; functools is not the repo's.
    for (const [name, line] of [["D", 39], ["S", 40], ["O", 42], ["T", 43]] as const) expect(targetsAt(here, name, line)).toEqual({ src: "here", state: "unresolved", targets: [] });
    expect(targetsAt(allRows(db, "pkg/use.py"), "D", 6)).toEqual({ src: "use", state: "unresolved", targets: [] });
    db.close();
  });
});

describe("a def or class decorated by a decorator factory", () => {
  test("a call of a def decorated by `@factory(x)` reaches the def, and the named symbol around the wrapper the factory's decorator returns", async () => {
    const { db } = await typeBased({ "pkg/__init__.py": "", "pkg/deco.py": DECO, "pkg/factories.py": FACTORY, "pkg/use.py": FACTORY_USE });
    const here = allRows(db, "pkg/factories.py");
    expect(targetsAt(here, "a", 35)).toEqual({ src: "here", state: "resolved", targets: ["pkg/factories.py:a"] });
    // Typed as returning Any: the def all the same.
    expect(targetsAt(here, "b", 36)).toEqual({ src: "here", state: "resolved", targets: ["pkg/factories.py:b"] });
    // A wrapper that calls the def: the def, and wfactory, the named symbol around the wrapper Python runs first.
    expect(targetsAt(here, "c", 37)).toEqual({ src: "here", state: "resolved", targets: ["pkg/deco.py:wfactory", "pkg/factories.py:c"] });
    // A factory that is a method of an instance.
    expect(targetsAt(here, "r", 38)).toEqual({ src: "here", state: "resolved", targets: ["pkg/factories.py:r"] });
    expect(targetsAt(here, "m", 28)).toEqual({ src: "K.run", state: "resolved", targets: ["pkg/factories.py:K.m"] });
    expect(targetsAt(here, "w", 29)).toEqual({ src: "K.run", state: "resolved", targets: ["pkg/deco.py:wfactory", "pkg/factories.py:K.w"] });
    expect(targetsAt(here, "P", 39)).toEqual({ src: "here", state: "resolved", targets: ["pkg/factories.py:P"] });
    const use = allRows(db, "pkg/use.py");
    expect(targetsAt(use, "a", 3).targets).toEqual(["pkg/factories.py:a"]);
    expect(targetsAt(use, "b", 4).targets).toEqual(["pkg/factories.py:b"]);
    expect(targetsAt(use, "c", 5).targets).toEqual(["pkg/deco.py:wfactory", "pkg/factories.py:c"]);
    expect(targetsAt(use, "r", 6).targets).toEqual(["pkg/factories.py:r"]);
    expect(targetsAt(use, "m", 7).targets).toEqual(["pkg/factories.py:K.m"]);
    expect(targetsAt(use, "w", 8).targets).toEqual(["pkg/deco.py:wfactory", "pkg/factories.py:K.w"]);
    expect(targetsAt(use, "P", 9).targets).toEqual(["pkg/factories.py:P"]);
    db.close();
  });
});
