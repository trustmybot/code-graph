// A bare decorator is a call (CODE_GRAPH.md, "What a call site is"): `@expr` above a def or class
// makes Python evaluate `expr` and call it with the def or class, on the decorator's line, in the
// code around the decorated def or class. The graph records it as a written call of `expr` on that
// line would be, reaching the decorator itself and never a function nested in another (CODE_GRAPH.md,
// "A decorator's calls"). And `@typing.overload` stubs written before one definition are no other
// bindings of its name. Every expectation is read off Python's semantics, not off the graph's output.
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
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-bare-decorators-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-bare-decorators-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-bare-decorators-git-")));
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

const LIB = lines(
  "import functools", // 1
  "",
  "",
  "def documented(f):",
  "    return f", // 5
  "",
  "",
  "class Registry:",
  "    def __init__(self, f):",
  "        self.f = f", // 10
  "",
  "",
  "def wrap(f):",
  "    def w(*a, **k):",
  "        return f(*a, **k)", // 15
  "    return functools.update_wrapper(w, f)",
);

describe("a bare decorator is a call of its expression on its line", () => {
  const APP = lines(
    "import functools", // 1
    "from pkg.lib import documented, Registry",
    "",
    "",
    "@documented", // 5: on a def
    "def a():",
    "    pass",
    "",
    "",
    "@documented", // 10: on an async def
    "async def b():",
    "    pass",
    "",
    "",
    "@documented", // 15: on a class
    "class C:",
    "    @staticmethod", // 17: a standard decorator in a class body
    "    def s():",
    "        pass",
    "", // 20
    "    @documented", // 21: in a class body
    "    def m(self):",
    "        pass",
    "",
    "", // 25
    "@documented", // 26: a stack, each on its own line
    "@functools.cache", // 27
    "def d():",
    "    pass",
    "", // 30
    "",
    "@Registry", // 32: a class constructed by its decorator
    "def e():",
    "    pass",
    "", // 35
    "",
    "def outer(app):",
    "    @app.before_request", // 38: an untyped receiver, inside a function
    "    def h():",
    "        pass", // 40
    "",
    "    @documented", // 42: inside a function
    "    def i():",
    "        pass",
    "    app.before_request(h)", // 45
    "    documented(i)",
    "",
    "",
    "documented(a)", // 49: written calls of the same expressions, for comparison
    "functools.cache(d)", // 50
    "Registry(e)",
    "",
    "",
    "class D:",
    "    documented(m)", // 55
    "    staticmethod(m)",
  );

  test("each one gets a row on its line, owned by the code around the decorated def or class, answered as a written call of it is", async () => {
    const { db } = await typeBased({ "pkg/__init__.py": "", "pkg/lib.py": LIB, "pkg/app.py": APP });
    const rows = allRows(db, "pkg/app.py");
    const documented = { state: "resolved", targets: ["pkg/lib.py:documented"] };
    // At the module's top: on a def, an async def and a class, and the written call.
    expect(callAt(rows, "documented", 5)).toEqual({ src: "pkg/app.py", ...documented });
    expect(callAt(rows, "documented", 10)).toEqual({ src: "pkg/app.py", ...documented });
    expect(callAt(rows, "documented", 15)).toEqual({ src: "pkg/app.py", ...documented });
    expect(callAt(rows, "documented", 49)).toEqual({ src: "pkg/app.py", ...documented });
    // In a class body: the class owns it, as it owns a written call in its body.
    expect(callAt(rows, "documented", 21)).toEqual({ src: "C", ...documented });
    expect(callAt(rows, "documented", 55)).toEqual({ src: "D", ...documented });
    // A standard decorator is an external call, as `staticmethod(m)` is.
    expect(callAt(rows, "staticmethod", 17)).toEqual({ src: "C", state: "external", targets: [] });
    expect(callAt(rows, "staticmethod", 56)).toEqual({ src: "D", state: "external", targets: [] });
    // A stack: each decorator its own row on its own line.
    expect(callAt(rows, "documented", 26)).toEqual({ src: "pkg/app.py", ...documented });
    expect(callAt(rows, "cache", 27)).toEqual({ src: "pkg/app.py", state: "external", targets: [] });
    expect(callAt(rows, "cache", 50)).toEqual({ src: "pkg/app.py", state: "external", targets: [] });
    // A class as the decorator constructs it.
    expect(callAt(rows, "Registry", 32)).toEqual(callAt(rows, "Registry", 51));
    expect(callAt(rows, "Registry", 32).state).toBe("resolved");
    // Inside a function: the function owns it; an untyped receiver leaves it unresolved, as the written call.
    expect(callAt(rows, "before_request", 38)).toEqual({ src: "outer", state: "unresolved", targets: [] });
    expect(callAt(rows, "before_request", 45)).toEqual({ src: "outer", state: "unresolved", targets: [] });
    expect(callAt(rows, "documented", 42)).toEqual({ src: "outer", ...documented });
    expect(callAt(rows, "documented", 46)).toEqual({ src: "outer", ...documented });
    db.close();
  });

  test("one row answers a bare decorator's position: no use row beside its call row", async () => {
    const { db } = await typeBased({ "pkg/__init__.py": "", "pkg/lib.py": LIB, "pkg/app.py": APP });
    const rows = allRows(db, "pkg/app.py");
    for (const line of [5, 10, 15, 17, 21, 26, 27, 32, 38, 42]) {
      const here = rows.filter((r) => r.line === line);
      const call = here.filter((r) => r.call_state !== null);
      expect(call.length).toBe(1);
      // Beside the call row, only the __init__ a construction runs, a further target of the same call: `@Registry` constructs Registry.
      const more = here.filter((r) => r.call_state === null);
      expect(more.map((r) => ({ pos: r.pos, kind: r.kind, dst: r.dst }))).toEqual(line === 32 ? [{ pos: call[0]!.pos, kind: call[0]!.kind, dst: "pkg/lib.py:Registry.__init__" }] : []);
    }
    db.close();
  });

  test("by name-based resolution too, a bare decorator is a call row on its line", async () => {
    const sha = commit({ "pkg/__init__.py": "", "pkg/lib.py": LIB, "pkg/app.py": APP });
    const db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "b", { force: true, strategy: "name-based" });
    const rows = allRows(db, "pkg/app.py");
    expect(callAt(rows, "documented", 5)).toEqual({ src: "pkg/app.py", state: "resolved", targets: ["pkg/lib.py:documented"] });
    expect(callAt(rows, "documented", 21).src).toBe("C");
    db.close();
  });

  test("a decorator that is neither a name nor a dotted chain records no call; `@d(...)` is its call alone", async () => {
    const { db } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/lib.py": LIB,
      "pkg/app.py": lines(
        "from pkg.lib import documented", // 1
        "HANDLERS = [documented]",
        "",
        "",
        "@HANDLERS[0]", // 5: a subscript
        "def a():",
        "    pass",
        "",
        "",
        "@documented(1)", // 10: a written call
        "def b():",
        "    pass",
      ),
    });
    const rows = allRows(db, "pkg/app.py");
    expect(rows.filter((r) => r.line === 5)).toEqual([]);
    expect(rows.filter((r) => r.line === 10).length).toBe(1);
    expect(callAt(rows, "documented", 10)).toEqual({ src: "pkg/app.py", state: "resolved", targets: ["pkg/lib.py:documented"] });
    db.close();
  });
});

describe("a decorator line naming a wrapped def reaches that def and the named symbol around its wrapper, never a nested def", () => {
  const APP = lines(
    "from pkg.lib import wrap", // 1
    "",
    "",
    "class App:",
    "    @wrap", // 5
    "    def route(self, rule=None):",
    "        def decorator(f):",
    "            return f",
    "        return decorator",
    "", // 10
    "",
    "app = App()",
    "",
    "",
    "@app.route", // 15: bare: route and wrap, around the wrapper w Python runs, not w itself
    "def index():",
    "    pass",
    "",
    "",
    '@app.route("/")', // 20: a call: route and wrap, not w nor the nested decorator
    "def home():",
    "    pass",
  );

  test("`@app.route` and `@app.route(\"/\")` reach `route` and the named symbol around the wrapper its name holds", async () => {
    const { db } = await typeBased({ "pkg/__init__.py": "", "pkg/lib.py": LIB, "pkg/app.py": APP });
    const rows = allRows(db, "pkg/app.py");
    // A call on a decorator line is a call like any other (CODE_GRAPH.md, "A decorator's calls").
    expect(callAt(rows, "route", 15)).toEqual({ src: "pkg/app.py", state: "resolved", targets: ["pkg/app.py:App.route", "pkg/lib.py:wrap"] });
    expect(callAt(rows, "route", 20)).toEqual({ src: "pkg/app.py", state: "resolved", targets: ["pkg/app.py:App.route", "pkg/lib.py:wrap"] });
    // Nothing else on either line: no row into the wrapper w nor the factory's nested decorator.
    for (const line of [15, 20]) expect(rows.filter((r) => r.line === line).map((r) => r.dst).sort()).toEqual(["pkg/app.py:App.route", "pkg/lib.py:wrap"]);
    expect(rows.filter((r) => r.line === 15 && r.call_state !== null).length).toBe(1);
    db.close();
  });
});

describe("`@typing.overload` stubs before the definition are no other bindings", () => {
  const app = (route: string[]) =>
    lines(
      "import typing", // 1
      "from typing import overload",
      "from pkg.lib import wrap",
      "",
      "", // 5
      "class App:",
      ...route, // 7 to 7 + route.length - 1
      "",
      "",
      "app = App()",
      'app.route("/x")',
      "",
      "",
      '@app.route("/")',
      "def home():",
      "    pass",
    );
  const IMPLEMENTATION = ["    @wrap", "    def route(self, rule=None):", "        def decorator(f):", "            return f", "        return decorator"];
  const STUBS = ["    @typing.overload", "    def route(self) -> typing.Any: ...", "    @overload", "    def route(self, rule: str) -> typing.Any: ..."];
  /** The lines of the plain call and of the factory line, after a class body of `n` lines. */
  const at = (n: number) => ({ call: 7 + n + 3, factory: 7 + n + 6 });

  test("two stubs, then the definition under a proven wrapping decorator: a call and a factory line reach the definition alone", async () => {
    const body = [...STUBS, ...IMPLEMENTATION];
    const { db } = await typeBased({ "pkg/__init__.py": "", "pkg/lib.py": LIB, "pkg/app.py": app(body) });
    const rows = allRows(db, "pkg/app.py");
    const { call, factory } = at(body.length);
    expect(callAt(rows, "route", call)).toEqual({ src: "pkg/app.py", state: "resolved", targets: ["pkg/app.py:App.route"] });
    expect(callAt(rows, "route", factory)).toEqual({ src: "pkg/app.py", state: "resolved", targets: ["pkg/app.py:App.route"] });
    db.close();
  });

  test("a stub after the definition, another binding of the name, or an `overload` the repo defines: the definition alone, as before", async () => {
    const after = [...STUBS.slice(0, 2), ...IMPLEMENTATION, ...STUBS.slice(2)];
    const other = ["    route = None", ...STUBS, ...IMPLEMENTATION];
    const own = lines("def overload(f):", "    return f");
    const { db } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/lib.py": LIB,
      "pkg/own.py": own,
      "pkg/after.py": app(after),
      "pkg/other.py": app(other),
      "pkg/mine.py": app([...STUBS, ...IMPLEMENTATION]).replace("from typing import overload", "from pkg.own import overload").replace("@typing.overload", "@overload"),
    });
    for (const [file, n] of [["pkg/after.py", after.length], ["pkg/other.py", other.length], ["pkg/mine.py", STUBS.length + IMPLEMENTATION.length]] as const) {
      const rows = allRows(db, file);
      const { call, factory } = at(n);
      for (const line of [call, factory]) {
        const got = callAt(rows, "route", line);
        expect(got.targets.filter((t) => t !== `${file}:App.route`)).toEqual([]);
      }
    }
    db.close();
  });
});
