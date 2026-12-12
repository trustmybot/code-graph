// A call of a class object that may be a subclass, for Python in type-based resolution (CODE_GRAPH.md,
// "A call of a class object that may be a subclass"): `cls(...)` in a classmethod of C,
// `self.__class__(...)` and `type(self)(...)` in an instance method of C, and a value declared
// `type[C]` or `type[Self]` reach C and the `__init__` its construction runs as must edges, and each
// class below C's own `__init__` as a may edge. The fixtures are small programs of their own; each
// expectation is read off the rule.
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

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-cls-construction-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-cls-construction-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-cls-construction-git-")));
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

/** A call as the graph holds it: its state, its target, its further must targets and its may targets, each sorted. */
type Call = { state: string; target: string | null; more: string[]; may: string[] };

async function typeBased(files: Record<string, string>): Promise<Database> {
  for (const [file, text] of Object.entries({ ".gitignore": ".code-graph/\n", "pkg/__init__.py": "", ...files })) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const sha = git(project, "rev-parse", "HEAD");
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  return db;
}

/** The call recorded as `name` on `line` of `file`: the call's own row carries its state, each further target is a row of its own at the same place. */
function callAt(db: Database, file: string, name: string, line: number): Call {
  const rows = db
    .query(
      `SELECT e.src_id, e.pos, e.call_state, d.qualified_name AS dst FROM edges e JOIN symbols s ON s.id = e.src_id
       LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' AND s.path = ? AND e.dst_name = ? AND e.line = ? AND e.kind IN ('calls', 'instantiates')`,
    )
    .all(file, name, line) as { src_id: number; pos: number; call_state: string | null; dst: string | null }[];
  const own = rows.filter((r) => r.call_state !== null);
  if (own.length !== 1) throw new Error(`${own.length} calls of ${name} on ${file}:${line}: ${JSON.stringify(rows)}`);
  const { src_id, pos } = own[0]!;
  const may = db
    .query(`SELECT d.qualified_name AS dst FROM may_edges m JOIN symbols d ON d.id = m.dst_id WHERE m.layer = 'b' AND m.src_id = ? AND m.pos = ?`)
    .all(src_id, pos) as { dst: string }[];
  return {
    state: own[0]!.call_state!,
    target: own[0]!.dst,
    more: rows.filter((r) => r.call_state === null && r.pos === pos).map((r) => r.dst!).sort(),
    may: may.map((m) => m.dst).sort(),
  };
}

/**
 * Base defines `__init__`; Sub overrides it; Mid inherits it and Low, below Mid, overrides it again;
 * Bare has none of its own anywhere. Each receiver shape is written in Base, and once in Mid, whose
 * construction runs the inherited `Base.__init__`.
 */
const SHAPES = lines(
  "from typing import Self", // 1
  "",
  "",
  "class Base:",
  "    def __init__(self, n=0):", // 5
  "        self.n = n",
  "",
  "    @classmethod",
  "    def make(cls):",
  "        return cls()", // 10
  "",
  "    def copy(self):",
  "        return self.__class__(self.n)",
  "",
  "    def again(self):", // 15
  "        return type(self)(self.n)",
  "",
  "    def typed(self, k: type[Self]):",
  "        return k()",
  "", // 20
  "    @classmethod",
  "    def nested(cls):",
  "        def inner():",
  "            return cls()",
  "        return inner()", // 25
  "",
  "",
  "class Sub(Base):",
  "    def __init__(self):",
  "        super().__init__(1)", // 30
  "",
  "",
  "class Mid(Base):",
  "    @classmethod",
  "    def build(cls):", // 35
  "        return cls()",
  "",
  "",
  "class Low(Mid):",
  "    def __init__(self):", // 40
  "        super().__init__(2)",
  "",
  "",
  "class Bare:",
  "    @classmethod", // 45
  "    def make(cls):",
  "        return cls()",
  "",
  "",
  "def build(k: type[Base]):", // 50
  "    return k()",
  "",
  "",
  "def build_mid(k: type[Mid]):",
  "    return k()", // 55
  "",
  "",
  "class Holder:",
  "    kind: type[Base]",
  "", // 60
  "    def make(self):",
  "        return self.kind()",
);

const base = "Base";
const init = "Base.__init__";
const allBelow = ["Low.__init__", "Sub.__init__"];

describe("a method's own class object: cls, self.__class__ and type(self)", () => {
  test("`cls()` in a classmethod of C reaches C and its __init__, with a may edge to each class below's own __init__", async () => {
    const db = await typeBased({ "pkg/shapes.py": SHAPES });
    expect(callAt(db, "pkg/shapes.py", "cls", 10)).toEqual({ state: "resolved", target: base, more: [init], may: allBelow });
    // A def nested in the classmethod reads the same `cls`.
    expect(callAt(db, "pkg/shapes.py", "cls", 24)).toEqual({ state: "resolved", target: base, more: [init], may: allBelow });
    db.close();
  });

  test("a class with no __init__ of its own reaches the inherited one, and only classes below it are may edges", async () => {
    const db = await typeBased({ "pkg/shapes.py": SHAPES });
    expect(callAt(db, "pkg/shapes.py", "cls", 36)).toEqual({ state: "resolved", target: "Mid", more: [init], may: ["Low.__init__"] });
    db.close();
  });

  test("a class whose construction runs no __init__ of the repo reaches the class alone, with no may edge when nothing below defines one", async () => {
    const db = await typeBased({ "pkg/shapes.py": SHAPES });
    expect(callAt(db, "pkg/shapes.py", "cls", 47)).toEqual({ state: "resolved", target: "Bare", more: [], may: [] });
    db.close();
  });

  test("`self.__class__(...)` and `type(self)(...)` in an instance method of C reach C and its __init__, with may edges below", async () => {
    const db = await typeBased({ "pkg/shapes.py": SHAPES });
    expect(callAt(db, "pkg/shapes.py", "__class__", 13)).toEqual({ state: "resolved", target: base, more: [init], may: allBelow });
    expect(callAt(db, "pkg/shapes.py", "type(self)", 16)).toEqual({ state: "resolved", target: base, more: [init], may: allBelow });
    db.close();
  });

  test("a receiver that may hold another value stays as it was: rebound, in a static method, under another decorator, of a metaclass, or `cls.__class__`", async () => {
    const db = await typeBased({
      "pkg/shapes.py": SHAPES,
      "pkg/edges.py": lines(
        "from pkg.shapes import Base", // 1
        "",
        "",
        "def keep(f):",
        "    return f", // 5
        "",
        "",
        "class Edge(Base):",
        "    @classmethod",
        "    def rebound(cls, other):", // 10
        "        cls = other",
        "        return cls()",
        "",
        "    @staticmethod",
        "    def static(cls):", // 15
        "        return cls()",
        "",
        "    @keep",
        "    def kept(self):",
        "        return self.__class__()", // 20
        "",
        "    @classmethod",
        "    def meta(cls):",
        "        return cls.__class__()",
        "", // 25
        "",
        "class Meta(type):",
        "    def spawn(cls):",
        "        return cls()",
      ),
    });
    for (const line of [12, 16]) expect(callAt(db, "pkg/edges.py", "cls", line).state).toBe("unresolved");
    expect(callAt(db, "pkg/edges.py", "__class__", 20)).toMatchObject({ target: null, more: [], may: [] });
    expect(callAt(db, "pkg/edges.py", "__class__", 24)).toMatchObject({ target: null, more: [], may: [] });
    expect(callAt(db, "pkg/edges.py", "cls", 29)).toMatchObject({ target: null, more: [], may: [] });
    db.close();
  });

  test("a class in the tree that binds `__class__` leaves `self.__class__(...)` and `type(self)(...)` as they were", async () => {
    const db = await typeBased({
      "pkg/masked.py": lines(
        "class Masked:", // 1
        "    def __init__(self):",
        "        self.m = 0",
        "",
        "    def copy(self):", // 5
        "        return self.__class__()",
        "",
        "    def again(self):",
        "        return type(self)()",
        "", // 10
        "",
        "class Proxy(Masked):",
        "    @property",
        "    def __class__(self):",
        "        return Masked", // 15
      ),
    });
    // `object.__class__` keeps its answer: external, with the override rule's may edge to `Proxy.__class__` and none to an `__init__`.
    expect(callAt(db, "pkg/masked.py", "__class__", 6)).toEqual({ state: "external", target: null, more: [], may: ["Proxy.__class__"] });
    expect(callAt(db, "pkg/masked.py", "type(self)", 9)).toMatchObject({ target: null, more: [], may: [] });
    db.close();
  });

  test("`cls.m()` in a classmethod keeps the answer a method call gets", async () => {
    const db = await typeBased({
      "pkg/views.py": lines(
        "class View:", // 1
        "    @classmethod",
        "    def default(cls):",
        "        return 0",
        "", // 5
        "    @classmethod",
        "    def create(cls):",
        "        return cls.default()",
      ),
    });
    expect(callAt(db, "pkg/views.py", "default", 8)).toEqual({ state: "resolved", target: "View.default", more: [], may: [] });
    db.close();
  });
});

describe("a value declared type[C] or type[Self]", () => {
  test("a parameter typed `type[C]` reaches C and its __init__, with a may edge to each class below's own __init__", async () => {
    const db = await typeBased({ "pkg/shapes.py": SHAPES });
    expect(callAt(db, "pkg/shapes.py", "k", 51)).toEqual({ state: "resolved", target: base, more: [init], may: allBelow });
    expect(callAt(db, "pkg/shapes.py", "k", 55)).toEqual({ state: "resolved", target: "Mid", more: [init], may: ["Low.__init__"] });
    db.close();
  });

  test("a parameter typed `type[Self]` reaches the enclosing class", async () => {
    const db = await typeBased({ "pkg/shapes.py": SHAPES });
    expect(callAt(db, "pkg/shapes.py", "k", 19)).toEqual({ state: "resolved", target: base, more: [init], may: allBelow });
    db.close();
  });

  test("an attribute declared `type[C]` with no value bound reaches C the same way", async () => {
    const db = await typeBased({ "pkg/shapes.py": SHAPES });
    expect(callAt(db, "pkg/shapes.py", "kind", 62)).toEqual({ state: "resolved", target: base, more: [init], may: allBelow });
    db.close();
  });

  test("a type pyright infers with no annotation, a union, and a class outside the repo stay unresolved", async () => {
    const db = await typeBased({
      "pkg/shapes.py": SHAPES,
      "pkg/loose.py": lines(
        "from pkg.shapes import Base, Sub", // 1
        "",
        "",
        "def by_default(k=Base):",
        "    return k()", // 5
        "",
        "",
        "def either(k: type[Base] | type[int]):",
        "    return k()",
        "", // 10
        "",
        "def library(k: type[int]):",
        "    return k()",
        "",
        "", // 15
        "def pick() -> type[Sub]:",
        "    return Sub",
        "",
        "",
        "def from_call():", // 20
        "    k = pick()",
        "    return k()",
      ),
    });
    expect(callAt(db, "pkg/loose.py", "k", 5).state).toBe("unresolved");
    expect(callAt(db, "pkg/loose.py", "k", 9).state).toBe("unresolved");
    expect(callAt(db, "pkg/loose.py", "k", 13)).toMatchObject({ target: null, more: [], may: [] });
    expect(callAt(db, "pkg/loose.py", "k", 22).state).toBe("unresolved");
    db.close();
  });
});
