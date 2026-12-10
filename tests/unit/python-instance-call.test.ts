// A Python call of an instance, in type-based resolution (README.md, "Calls"): the called-value
// rule answers a called instance with the `__call__` its class gives. When the class writes
// `__call__` as `@overload` stubs before exactly one implementation, the call runs that
// implementation, wherever the rule answers an instance: a local, a parameter with a declared class,
// an attribute and a module-level variable. A call of a construction, `C(1)(x)`, runs `C.__call__` on
// the new instance. The fixtures are small programs of their own; each expectation is read off the
// rule, not off the graph's output.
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
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-instance-call-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-instance-call-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-instance-call-git-")));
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

type Row = { file: string; src: string; dst_name: string; line: number; pos: number; dst: string | null; call_state: string | null; strategy: string; kind: string };

async function typeBased(files: Record<string, string>): Promise<{ db: Database; rows: Row[] }> {
  const sha = commit(files);
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  const rows = db
    .query(
      `SELECT s.path AS file, s.qualified_name AS src, e.dst_name, e.line, e.pos, d.path || ':' || d.qualified_name AS dst, e.call_state, e.strategy, e.kind
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' ORDER BY s.path, e.line, e.pos, d.qualified_name`,
    )
    .all() as Row[];
  return { db, rows };
}

/**
 * The call of `name` written on `line` of `file`: its state and every node it reaches, the call's
 * own row first. The state is on the call's first row alone; each further target is a row of its own
 * at the call's place, with no state.
 */
function callAt(rows: Row[], file: string, name: string, line: number): { state: string; target: string | null; more: string[] } {
  const found = rows.filter((r) => r.file === file && r.dst_name === name && r.line === line && (r.kind === "calls" || r.kind === "instantiates"));
  const own = found.filter((r) => r.call_state !== null);
  if (own.length !== 1) throw new Error(`${own.length} calls of ${name} on ${file}:${line}: ${JSON.stringify(found)}`);
  // Every row of the call is at the same place.
  expect(new Set(found.map((r) => `${r.src}:${r.pos}`)).size).toBe(1);
  return { state: own[0]!.call_state!, target: own[0]!.dst, more: found.filter((r) => r.call_state === null).map((r) => r.dst!).sort() };
}

/** No row of a call or a use gets a target other than the variable's node at a call of it. */
const variableAlone = (dst: string) => ({ state: "resolved", target: dst, more: [] });


const unresolved = { state: "unresolved", target: null, more: [] };
const resolvedTo = (dst: string) => ({ state: "resolved", target: dst, more: [] });

describe("an instance whose class writes __call__ as overload stubs before one implementation", () => {
  const MODULE = lines(
    "import typing_extensions", // 1
    "from typing import overload",
    "",
    "",
    "class Mark:", // 5
    "    @overload",
    "    def __call__(self, x: int) -> int: ...",
    "    @overload",
    "    def __call__(self, x: str) -> str: ...",
    "    def __call__(self, x):", // 10
    "        return x",
    "",
    "",
    "class Other:",
    "    @typing_extensions.overload", // 15
    "    def __call__(self, x: int) -> int: ...",
    "    @typing_extensions.overload",
    "    def __call__(self, x: str) -> str: ...",
    "    def __call__(self, x):",
    "        return x", // 20
    "",
    "",
    "class Holder:",
    "    def __init__(self):",
    "        self.mark = Mark()", // 25
    "",
    "",
    "mark = Mark()",
    "",
    "", // 30
    "@mark",
    "def f():",
    "    return 0",
    "",
    "", // 35
    "def go(p: Mark, h: Holder):",
    "    m = Mark()",
    "    m(1)",
    "    p(2)",
    "    h.mark(3)", // 40
    "    o = Other()",
    "    o(4)",
    '    return mark("x")',
  );

  test("a local, a parameter, an attribute, and a module-level variable called or used as a bare decorator reach the implementation", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/over.py": MODULE });
    const impl = "pkg/over.py:Mark.__call__";
    // The implementation is the node the stubs and the def are one function of.
    expect(rows.some((r) => r.dst === impl)).toBe(true);
    expect(callAt(rows, "pkg/over.py", "m", 38)).toEqual(resolvedTo(impl));
    expect(callAt(rows, "pkg/over.py", "p", 39)).toEqual(resolvedTo(impl));
    expect(callAt(rows, "pkg/over.py", "mark", 40)).toEqual(resolvedTo(impl));
    expect(callAt(rows, "pkg/over.py", "o", 42)).toEqual(resolvedTo("pkg/over.py:Other.__call__"));
    expect(callAt(rows, "pkg/over.py", "mark", 43)).toEqual({ state: "resolved", target: "pkg/over.py:mark", more: [impl] });
    expect(callAt(rows, "pkg/over.py", "mark", 31)).toEqual({ state: "resolved", target: "pkg/over.py:mark", more: [impl] });
    db.close();
  });

  test("the module-level variable imported into another module reaches the implementation too", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/over.py": MODULE,
      "app/__init__.py": "",
      "app/main.py": lines("from pkg.over import mark", "", "", "@mark", "def g():", "    return 0", "", "", "def go():", "    return mark(1)"),
    });
    expect(callAt(rows, "app/main.py", "mark", 4)).toEqual({ state: "resolved", target: "pkg/over.py:mark", more: ["pkg/over.py:Mark.__call__"] });
    expect(callAt(rows, "app/main.py", "mark", 10)).toEqual({ state: "resolved", target: "pkg/over.py:mark", more: ["pkg/over.py:Mark.__call__"] });
    db.close();
  });
});

describe("nothing is added for overloads the rule does not read as one implementation", () => {
  /** A class `C` whose body is `body`, called through a local and through a module-level variable `v`. */
  const called = (prelude: string[], body: string[]) => {
    const head = [...prelude, "", "", "class C:", ...body, "", "", "v = C()", "", "", "def go():", "    m = C()", "    m(1)", "    return v(2)"];
    return { text: lines(...head), local: head.length - 1, variable: head.length };
  };

  test("stubs with no implementation", async () => {
    const { text, local, variable } = called(
      ["from typing import overload"],
      ["    @overload", "    def __call__(self, x: int) -> int: ...", "    @overload", "    def __call__(self, x: str) -> str: ..."],
    );
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/c.py": text });
    expect(callAt(rows, "pkg/c.py", "m", local)).toEqual(unresolved);
    expect(callAt(rows, "pkg/c.py", "v", variable)).toEqual(resolvedTo("pkg/c.py:v"));
    db.close();
  });

  test("an implementation that is not last", async () => {
    const { text, local, variable } = called(
      ["from typing import overload"],
      ["    @overload", "    def __call__(self, x: int) -> int: ...", "    def __call__(self, x):", "        return x", "    @overload", "    def __call__(self, x: str) -> str: ..."],
    );
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/c.py": text });
    expect(callAt(rows, "pkg/c.py", "m", local)).toEqual(unresolved);
    expect(callAt(rows, "pkg/c.py", "v", variable)).toEqual(resolvedTo("pkg/c.py:v"));
    db.close();
  });

  test("a class body that binds __call__ another way too", async () => {
    const { text, local, variable } = called(
      ["from typing import overload", "", "", "def plain(self, x):", "    return x"],
      ["    @overload", "    def __call__(self, x: int) -> int: ...", "    @overload", "    def __call__(self, x: str) -> str: ...", "    def __call__(self, x):", "        return x", "", "    if x := 0:", "        __call__ = plain"],
    );
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/c.py": text });
    expect(callAt(rows, "pkg/c.py", "m", local)).toEqual(unresolved);
    expect(callAt(rows, "pkg/c.py", "v", variable)).toEqual(resolvedTo("pkg/c.py:v"));
    db.close();
  });

  test("an `overload` the repo defines", async () => {
    const { text, local, variable } = called(
      ["def overload(fn):", "    return fn"],
      ["    @overload", "    def __call__(self, x: int) -> int: ...", "    @overload", "    def __call__(self, x: str) -> str: ...", "    def __call__(self, x):", "        return x"],
    );
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/c.py": text });
    expect(callAt(rows, "pkg/c.py", "m", local)).toEqual(unresolved);
    expect(callAt(rows, "pkg/c.py", "v", variable)).toEqual(resolvedTo("pkg/c.py:v"));
    db.close();
  });
});

describe("a call of a construction", () => {
  const MODULE = lines(
    "from typing import overload", // 1
    "",
    "",
    "class Mark:",
    "    def __init__(self, n):", // 5
    "        self.n = n",
    "",
    "    def __call__(self, x):",
    "        return x",
    "", // 10
    "",
    "class Over:",
    "    def __init__(self, n):",
    "        self.n = n",
    "", // 15
    "    @overload",
    "    def __call__(self, x: int) -> int: ...",
    "    @overload",
    "    def __call__(self, x: str) -> str: ...",
    "    def __call__(self, x):", // 20
    "        return x",
    "",
    "",
    "class Fresh:",
    "    def __new__(cls, n):", // 25
    "        return super().__new__(cls)",
    "",
    "    def __call__(self, x):",
    "        return x",
    "", // 30
    "",
    "def make(n) -> Mark:",
    "    return Mark(n)",
    "",
    "", // 35
    "def cls_of(n) -> type[Mark]:",
    "    return Mark",
    "",
    "",
    "def adder(n):", // 40
    "    def add(x):",
    "        return x + n",
    "    return add",
    "",
    "", // 45
    "def go():",
    "    Mark(1)(2)",
    "    Over(1)(2)",
    "    make(1)(2)",
    "    cls_of(1)(2)", // 50
    "    adder(1)(2)",
    "    Fresh(1)(2)",
    "    return 0",
  );

  test("`C(1)(x)` resolves the outer call to `C.__call__`, the implementation behind overload stubs too", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/built.py": MODULE });
    expect(callAt(rows, "pkg/built.py", "Mark(1)", 47)).toEqual(resolvedTo("pkg/built.py:Mark.__call__"));
    expect(callAt(rows, "pkg/built.py", "Over(1)", 48)).toEqual(resolvedTo("pkg/built.py:Over.__call__"));
    // The inner construction keeps its own answer, the class, and gains the `__init__` it runs.
    expect(callAt(rows, "pkg/built.py", "Mark", 47)).toEqual({ state: "resolved", target: "pkg/built.py:Mark", more: ["pkg/built.py:Mark.__init__"] });
    db.close();
  });

  test("a factory returning an instance, a call returning a class object, and a class with its own __new__ stay unresolved", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/built.py": MODULE });
    expect(callAt(rows, "pkg/built.py", "make(1)", 49)).toEqual(unresolved);
    expect(callAt(rows, "pkg/built.py", "cls_of(1)", 50)).toEqual(unresolved);
    expect(callAt(rows, "pkg/built.py", "Fresh(1)", 52)).toEqual(unresolved);
    db.close();
  });

  test("a called result of a function proven to return its nested def is a must edge to that function", async () => {
    const { db, rows } = await typeBased({ "pkg/__init__.py": "", "pkg/built.py": MODULE });
    expect(callAt(rows, "pkg/built.py", "adder(1)", 51)).toEqual(resolvedTo("pkg/built.py:adder"));
    db.close();
  });

  test("a construction through a module's attribute in another module resolves the same way", async () => {
    const { db, rows } = await typeBased({
      "pkg/__init__.py": "",
      "pkg/built.py": MODULE,
      "app/__init__.py": "",
      "app/main.py": lines("import pkg.built as built", "", "", "def go():", "    return built.Mark(1)(2)"),
    });
    expect(callAt(rows, "app/main.py", "built.Mark(1)", 5)).toEqual(resolvedTo("pkg/built.py:Mark.__call__"));
    db.close();
  });
});
