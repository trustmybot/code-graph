// The attribute rule, a may edge rule, for Python in type-based resolution (CODE_GRAPH.md, "Edges on
// proof"): a call `r.x(...)` that no proof resolves, whose receiver's class K is known, may run each
// def or class a store to `x` in K's class tree (K, its bases, its subclasses in the repo) can hold.
// A stored parameter is followed to its def's callers as the parameter rule follows one. The
// fixtures are small programs of their own; each expectation is read off Python's attribute rule,
// not off the graph's output. Each call is found by the comment on its line.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { loadPyright } from "../../src/languages/python/load.ts";
import { BINARY_OPERATION_NODE, OR_OPERATOR, TERNARY_NODE } from "../../src/languages/python/rules/shared.ts";
import { machinePlaces, toolFolder } from "../../src/tooling/tool-copy.ts";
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
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-attribute-may-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-attribute-may-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-attribute-may-git-")));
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

const lineOf = (files: Record<string, string>, file: string, marker: string): number => {
  const line = files[file]!.split("\n").findIndex((l) => l.endsWith(`# site:${marker}`)) + 1;
  if (line === 0) throw new Error(`no line marked # site:${marker}`);
  return line;
};

/** The may edges of one rule at the call a marker names, as `target (candidates)`. */
function at(rows: MayRow[], files: Record<string, string>, file: string, marker: string, rule = "attribute"): string[] {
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

/** The example of the rule: a stored parameter with a default, constructed with another value; and a receiver typed by its annotation, and one of no known type. */
const CLIENT: Record<string, string> = {
  "client.py": lines(
    "def default_handler(x):",
    "    return x",
    "",
    "",
    "def log_and_send(x):",
    "    return x",
    "",
    "",
    "class Client:",
    "    def __init__(self, handler=default_handler):",
    "        self.handler = handler",
    "",
    "    def send(self, x):",
    "        return self.handler(x)  # site:send",
    "",
    "",
    "def run(c: Client):",
    "    c.handler(1)  # site:typed",
    "",
    "",
    "def blind(c):",
    "    c.handler(1)  # site:unknown",
    "",
    "",
    "Client(handler=log_and_send)",
  ),
};

/** Stores of a def by name, of `a or b`, and of a literal; and a declared method. */
const STORES: Record<string, string> = {
  "stores.py": lines(
    "def first():",
    "    return 1",
    "",
    "",
    "def second():",
    "    return 2",
    "",
    "",
    "def fallback():",
    "    return 3",
    "",
    "",
    "def custom():",
    "    return 4",
    "",
    "",
    "class Switch:",
    "    def __init__(self):",
    "        self.step = first",
    "",
    "    def flip(self):",
    "        self.step = second",
    "",
    "    def go(self):",
    "        self.step()  # site:by_name",
    "",
    "",
    "class Either:",
    "    def __init__(self, cb=None):",
    "        self.cb = cb or fallback",
    "",
    "    def go(self):",
    "        self.cb()  # site:or",
    "",
    "",
    "class Literal:",
    "    def __init__(self):",
    "        self.value = 1",
    "",
    "    def go(self):",
    "        self.value()  # site:literal",
    "",
    "",
    "class Declared:",
    "    def act(self):",
    "        return 5",
    "",
    "    def go(self):",
    "        self.act()  # site:method",
    "",
    "",
    "Either(custom)",
  ),
};

/** A store in a base read from a subclass's call, a store in a subclass read from a base's call, and two unrelated classes with the same attribute. */
const TREE: Record<string, string> = {
  "tree.py": lines(
    "def save():",
    "    return 1",
    "",
    "",
    "def load():",
    "    return 2",
    "",
    "",
    "def on_hook():",
    "    return 3",
    "",
    "",
    "class Base:",
    "    def __init__(self, cb):",
    "        self.cb = cb",
    "",
    "",
    "class Child(Base):",
    "    def fire(self):",
    "        self.cb()  # site:from_child",
    "",
    "",
    "class Plugin:",
    "    def run(self):",
    "        return self.hook()  # site:from_base",
    "",
    "",
    "class Custom(Plugin):",
    "    def __init__(self):",
    "        self.hook = on_hook",
    "",
    "",
    "class Left:",
    "    def __init__(self, fn):",
    "        self.fn = fn",
    "",
    "    def go(self):",
    "        self.fn()  # site:left",
    "",
    "",
    "class Right:",
    "    def __init__(self, fn):",
    "        self.fn = fn",
    "",
    "    def go(self):",
    "        self.fn()  # site:right",
    "",
    "",
    "Child(save)",
    "Left(save)",
    "Right(load)",
  ),
};

/** Class body stores of a function, called through `self`: one a proof resolves, one a subclass stores again; a `classmethod`'s store on `cls`; a conditional expression. */
const BODY: Record<string, string> = {
  "body.py": lines(
    "def some_function(self):",
    "    return 1",
    "",
    "",
    "def other_function(self):",
    "    return 2",
    "",
    "",
    "def on_yes():",
    "    return 3",
    "",
    "",
    "def on_no():",
    "    return 4",
    "",
    "",
    "class Holder:",
    "    x = some_function",
    "",
    "    def go(self):",
    "        self.x()  # site:body",
    "",
    "",
    "class Open:",
    "    y = some_function",
    "",
    "    def go(self):",
    "        self.y()  # site:body_rebound",
    "",
    "",
    "class Again(Open):",
    "    y = other_function",
    "",
    "",
    "class Configured:",
    "    @classmethod",
    "    def configure(cls, flag):",
    "        cls.z = on_yes if flag else on_no",
    "",
    "    def go(self):",
    "        self.z()  # site:on_class",
  ),
};

/** The stored callable calls its own parameter: it gets what the attribute call passes, followed to that call's own def's callers. */
const CHAIN: Record<string, string> = {
  "chain.py": lines(
    "def save():",
    "    return 1",
    "",
    "",
    "def each(fn):",
    "    fn()  # site:each_fn",
    "",
    "",
    "class Loop:",
    "    def __init__(self, step):",
    "        self.step = step",
    "",
    "    def go(self, fn):",
    "        self.step(fn)  # site:go_step",
    "",
    "",
    "Loop(each).go(save)",
  ),
};

/**
 * A plain function stored on a class and called through an instance is bound to it (Python's
 * descriptor rule): the instance takes its first parameter and the written arguments bind after it.
 * Read on the class itself it is not bound, and neither is a staticmethod.
 */
const BOUND: Record<string, string> = {
  "bound.py": lines(
    "def save():",
    "    return 1",
    "",
    "",
    "def load():",
    "    return 2",
    "",
    "",
    "def g(a, b):",
    "    a()  # site:g_a",
    "    return b()  # site:g_b",
    "",
    "",
    "class K:",
    "    h = g",
    "",
    "",
    "K().h(save)",
    "",
    "",
    "def f(x, cb):",
    "    x()  # site:f_x",
    "    return cb()  # site:f_cb",
    "",
    "",
    "class Configured:",
    "    @classmethod",
    "    def configure(cls):",
    "        cls.handler = f",
    "",
    "    def go(self):",
    "        return self.handler(save)",
    "",
    "",
    "def u(a, b=None):",
    "    a()  # site:u_a",
    "",
    "",
    "class OnClass:",
    "    h = u",
    "",
    "",
    "OnClass.h(save)",
    "",
    "",
    "class Static:",
    "    @staticmethod",
    "    def m(a, b):",
    "        a()  # site:m_a",
    "        return b()  # site:m_b",
    "",
    "",
    "Static().m(save, load)",
    "",
    "",
    "def w(a, b):",
    "    a()  # site:w_a",
    "    return b()  # site:w_b",
    "",
    "",
    "class Mixed:",
    "    h = w",
    "",
    "    def __init__(self):",
    "        self.h = w",
    "",
    "",
    "Mixed().h(save, b=load)  # site:mixed",
  ),
};

/**
 * Call shapes of a plain function each def gets one of, read off Python's descriptor rule: a positional
 * argument binds to the def's first parameter only when the callee is proven to give the function
 * unbound, to its second only when proven bound; any other callee binds keyword arguments alone.
 */
const SHAPES: Record<string, string> = {
  "helpers.py": lines(
    "def ig(a, b=None):",
    "    a()  # site:ig_a",
  ),
  "shapes.py": lines(
    "from helpers import ig",
    "",
    "",
    "def save():",
    "    return 1",
    "",
    "",
    "def load():",
    "    return 2",
    "",
    "",
    "def sg(a, b=None):",
    "    a()  # site:sg_a",
    "    return b()  # site:sg_b",
    "",
    "",
    "class SB:",
    "    h = sg",
    "",
    "",
    "class SC(SB):",
    "    def run(self):",
    "        return super().h(save)",
    "",
    "",
    "def tg(a, b=None):",
    "    a()  # site:tg_a",
    "    return b()  # site:tg_b",
    "",
    "",
    "class TB:",
    "    h = tg",
    "",
    "",
    "class TC(TB):",
    "    def run(self):",
    "        return super(TC, self).h(save)",
    "",
    "",
    "def mg(a, b=None):",
    "    a()  # site:mg_a",
    "    return b()  # site:mg_b",
    "",
    "",
    "class MK:",
    "    h = mg",
    "",
    "",
    "m = MK().h",
    "m(save)",
    "m(b=load)",
    "",
    "",
    "def fg(a, b=None):",
    "    a()  # site:fg_a",
    "    return b()  # site:fg_b",
    "",
    "",
    "class FK:",
    "    h = fg",
    "",
    "    def go(self):",
    "        f = self.h",
    "        f(save)",
    "        return f(b=load)",
    "",
    "",
    "def pg(a, b=None):",
    "    a()  # site:pg_a",
    "",
    "",
    "pg(save)",
    "ig(save)",
    "",
    "",
    "def cg(a, b=None):",
    "    a()  # site:cg_a",
    "",
    "",
    "class CK:",
    "    h = cg",
    "",
    "    @classmethod",
    "    def make(cls):",
    "        return cls.h(save)",
    "",
    "",
    "def rg(a, b=None):",
    "    a()  # site:rg_a",
    "",
    "",
    "class RK:",
    "    h = rg",
    "",
    "",
    "def made():",
    "    return RK().h",
    "",
    "",
    "made()(save)",
    "[RK().h][0](save)",
    "(RK().h if m else RK().h)(save)",
    "",
    "",
    "def lg(a, b=None):",
    "    a()  # site:lg_a",
    "",
    "",
    "class LK:",
    "    h = lg",
    "",
    "",
    "for _ in range(2):",
    "    lg(save)",
    "    lg = LK().h",
  ),
};

/**
 * A plain function reached through a module variable, a class attribute, an instance attribute or
 * a metaclass, read off Python's descriptor rule by the value each holds, not the path it is read
 * through: a value that is the def itself, or the def in `staticmethod(...)`, is called unbound; a
 * bound method `K().h` stored anywhere, or a function found on a class's metaclass, gets its
 * instance or class first, so no written argument binds to the def's first parameter there.
 */
const HELD: Record<string, string> = {
  "mod.py": lines(
    "def save():",
    "    return 1",
    "",
    "",
    "def load():",
    "    return 2",
    "",
    "",
    "def g1(a, b=None):",
    "    a()  # site:g1_a",
    "",
    "",
    "class K1:",
    "    h = g1",
    "",
    "",
    "bm = K1().h",
    "",
    "",
    "def g2(a, b=None):",
    "    a()  # site:g2_a",
    "",
    "",
    "class K2:",
    "    h = g2",
    "",
    "",
    "class Holder2:",
    "    h = K2().h",
    "",
    "",
    "def g3(a, b=None):",
    "    a()  # site:g3_a",
    "",
    "",
    "class K3:",
    "    h = g3",
    "",
    "",
    "class Keeper:",
    "    def __init__(self):",
    "        self.cb = K3().h",
    "",
    "    def go(self):",
    "        return self.cb(save)",
    "",
    "",
    "def g6(a, b=None):",
    "    a()  # site:g6_a",
    "",
    "",
    "class M6(type):",
    "    h = g6",
    "",
    "",
    "class K6(metaclass=M6):",
    "    pass",
    "",
    "",
    "K6.h(save)",
    "",
    "",
    "def p1(a, b=None):",
    "    a()  # site:p1_a",
    "",
    "",
    "def p2(a, b=None):",
    "    a()  # site:p2_a",
    "",
    "",
    "class PK:",
    "    h = p2",
    "",
    "",
    "def p4(a, b=None):",
    "    a()  # site:p4_a",
    "",
    "",
    "class PI:",
    "    def __init__(self):",
    "        self.cb = p4",
    "",
    "    def go(self):",
    "        return self.cb(save)",
    "",
    "",
    "def p5(a, b=None):",
    "    a()  # site:p5_a",
    "    return b()  # site:p5_b",
    "",
    "",
    "class PB:",
    "    h = p5",
    "",
    "",
    "PB().h(save)",
    "",
    "",
    "def p6(a, b=None):",
    "    a()  # site:p6_a",
    "",
    "",
    "p6alias = p6",
  ),
  "user.py": lines(
    "import mod",
    "from mod import save, bm, Holder2",
    "",
    "mod.bm(save)",
    "bm(save)",
    "mod.Holder2.h(save)",
    "Holder2.h(save)",
    "mod.Keeper().go()",
    "mod.p1(save)",
    "mod.PK.h(save)",
    "mod.PI().go()",
    "mod.p6alias(save)",
  ),
};

/** Branches of `or` and of a conditional expression passed as arguments: the shared value reading gives the parameter rule both. */
const BRANCHES: Record<string, string> = {
  "branches.py": lines(
    "def save():",
    "    return 1",
    "",
    "",
    "def load():",
    "    return 2",
    "",
    "",
    "def apply(fn):",
    "    fn()  # site:apply_fn",
    "",
    "",
    "def main(flag, cb=None):",
    "    apply(cb or save)",
    "    apply(save if flag else load)",
  ),
};

describe("may edges of a call of an attribute that holds a callable, Python, type-based resolution", () => {
  test("a stored parameter is followed to its def's callers, its default included", async () => {
    const { db, rows } = await typeBased(CLIENT);
    expect(at(rows, CLIENT, "client.py", "send")).toEqual(["default_handler (2)", "log_and_send (2)"]);
    expect(callAt(db, CLIENT, "client.py", "send")).toEqual([{ dst: null, call_state: "unresolved" }]);
    db.close();
  });

  test("a receiver typed by its annotation reads its class's stores; a receiver of no known type gives nothing", async () => {
    const { db, rows } = await typeBased(CLIENT);
    expect(at(rows, CLIENT, "client.py", "typed")).toEqual(["default_handler (2)", "log_and_send (2)"]);
    expect(at(rows, CLIENT, "client.py", "unknown")).toEqual([]);
    db.close();
  });

  test("a store of a def by name gives it, `a or b` gives both branches, a literal gives nothing", async () => {
    const { db, rows } = await typeBased(STORES);
    expect(at(rows, STORES, "stores.py", "by_name")).toEqual(["first (2)", "second (2)"]);
    expect(at(rows, STORES, "stores.py", "or")).toEqual(["custom (2)", "fallback (2)"]);
    expect(at(rows, STORES, "stores.py", "literal")).toEqual([]);
    db.close();
  });

  test("an attribute that is a declared method keeps its must edge and gets no may edge", async () => {
    const { db, rows } = await typeBased(STORES);
    expect(callAt(db, STORES, "stores.py", "method")).toEqual([{ dst: "Declared.act", call_state: "resolved" }]);
    expect(rows.filter((r) => r.line === lineOf(STORES, "stores.py", "method"))).toEqual([]);
    db.close();
  });

  test("a store in a base is read from a subclass's call, a store in a subclass from a base's call; unrelated classes are not mixed", async () => {
    const { db, rows } = await typeBased(TREE);
    expect(at(rows, TREE, "tree.py", "from_child")).toEqual(["save (1)"]);
    expect(at(rows, TREE, "tree.py", "from_base")).toEqual(["on_hook (1)"]);
    expect(at(rows, TREE, "tree.py", "left")).toEqual(["save (1)"]);
    expect(at(rows, TREE, "tree.py", "right")).toEqual(["load (1)"]);
    db.close();
  });

  test("a class body store of a function called through `self` gets a may edge only when no proof resolves the call", async () => {
    const { db, rows } = await typeBased(BODY);
    expect(callAt(db, BODY, "body.py", "body")).toEqual([{ dst: "some_function", call_state: "resolved" }]);
    expect(at(rows, BODY, "body.py", "body")).toEqual([]);
    // A subclass's own store makes the base's call unproven: both stores of the tree are candidates.
    expect(callAt(db, BODY, "body.py", "body_rebound")).toEqual([{ dst: null, call_state: "unresolved" }]);
    expect(at(rows, BODY, "body.py", "body_rebound")).toEqual(["other_function (2)", "some_function (2)"]);
    db.close();
  });

  test("a store on `cls` in a classmethod is read, and `a if c else b` gives both branches", async () => {
    const { db, rows } = await typeBased(BODY);
    expect(at(rows, BODY, "body.py", "on_class")).toEqual(["on_no (2)", "on_yes (2)"]);
    db.close();
  });

  test("the stored callable's own call of its parameter gets what the attribute call passes, through callers by may edges", async () => {
    const { db, rows } = await typeBased(CHAIN);
    expect(at(rows, CHAIN, "chain.py", "go_step")).toEqual(["each (1)"]);
    expect(at(rows, CHAIN, "chain.py", "each_fn", "parameter")).toEqual(["save (1)"]);
    db.close();
  });

  test("a plain function stored on the class and called through an instance binds the written arguments after the instance", async () => {
    const { db, rows } = await typeBased(BOUND);
    expect(at(rows, BOUND, "bound.py", "g_b", "parameter")).toEqual(["save (1)"]);
    expect(at(rows, BOUND, "bound.py", "g_a", "parameter")).toEqual([]);
    expect(at(rows, BOUND, "bound.py", "f_cb", "parameter")).toEqual(["save (1)"]);
    expect(at(rows, BOUND, "bound.py", "f_x", "parameter")).toEqual([]);
    db.close();
  });

  test("an attribute stored both on the class and on the instance binds no positional argument, and a keyword argument by its name", async () => {
    const { db, rows } = await typeBased(BOUND);
    expect(callAt(db, BOUND, "bound.py", "mixed")).toContainEqual({ dst: "w", call_state: "resolved" });
    expect(at(rows, BOUND, "bound.py", "w_a", "parameter")).toEqual([]);
    expect(at(rows, BOUND, "bound.py", "w_b", "parameter")).toEqual(["load (1)"]);
    db.close();
  });

  test("a function read on the class itself, or a staticmethod read through an instance, binds the written arguments from the first parameter", async () => {
    const { db, rows } = await typeBased(BOUND);
    expect(at(rows, BOUND, "bound.py", "u_a", "parameter")).toEqual(["save (1)"]);
    expect(at(rows, BOUND, "bound.py", "m_a", "parameter")).toEqual(["save (1)"]);
    expect(at(rows, BOUND, "bound.py", "m_b", "parameter")).toEqual(["load (1)"]);
    db.close();
  });

  test("`super().h(x)` of a plain function stored on a base class binds the written arguments after the instance", async () => {
    const { db, rows } = await typeBased(SHAPES);
    expect(at(rows, SHAPES, "shapes.py", "sg_a", "parameter")).toEqual([]);
    expect(at(rows, SHAPES, "shapes.py", "sg_b", "parameter")).toEqual(["save (1)"]);
    expect(at(rows, SHAPES, "shapes.py", "tg_a", "parameter")).toEqual([]);
    expect(at(rows, SHAPES, "shapes.py", "tg_b", "parameter")).toEqual(["save (1)"]);
    db.close();
  });

  test("a bare name that holds a bound method binds no positional argument, and a keyword argument by its name", async () => {
    const { db, rows } = await typeBased(SHAPES);
    expect(at(rows, SHAPES, "shapes.py", "mg_a", "parameter")).toEqual([]);
    expect(at(rows, SHAPES, "shapes.py", "mg_b", "parameter")).toEqual(["load (1)"]);
    expect(at(rows, SHAPES, "shapes.py", "fg_a", "parameter")).toEqual([]);
    expect(at(rows, SHAPES, "shapes.py", "fg_b", "parameter")).toEqual(["load (1)"]);
    db.close();
  });

  test("the def's own name, an imported def and `cls.h(x)` in a classmethod bind the written arguments from the first parameter", async () => {
    const { db, rows } = await typeBased(SHAPES);
    expect(at(rows, SHAPES, "shapes.py", "pg_a", "parameter")).toEqual(["save (1)"]);
    expect(at(rows, SHAPES, "helpers.py", "ig_a", "parameter")).toEqual(["save (1)"]);
    expect(at(rows, SHAPES, "shapes.py", "cg_a", "parameter")).toEqual(["save (1)"]);
    db.close();
  });

  test("a call result, a subscript and a conditional expression bind no positional argument to the first parameter; a def's name rebound to a bound method in a loop gets no may edge, its first, unbound pass missed by choice", async () => {
    const { db, rows } = await typeBased(SHAPES);
    expect(at(rows, SHAPES, "shapes.py", "rg_a", "parameter")).toEqual([]);
    expect(at(rows, SHAPES, "shapes.py", "lg_a", "parameter")).toEqual([]);
    db.close();
  });

  test("a bound method held by a module variable, its import or a class attribute binds no positional argument to the first parameter", async () => {
    const { db, rows } = await typeBased(HELD);
    expect(at(rows, HELD, "mod.py", "g1_a", "parameter")).toEqual([]);
    expect(at(rows, HELD, "mod.py", "g2_a", "parameter")).toEqual([]);
    db.close();
  });

  test("a bound method stored on the instance, and a function found on the class's metaclass, bind no positional argument to the first parameter", async () => {
    const { db, rows } = await typeBased(HELD);
    expect(at(rows, HELD, "mod.py", "g3_a", "parameter")).toEqual([]);
    expect(at(rows, HELD, "mod.py", "g6_a", "parameter")).toEqual([]);
    db.close();
  });

  test("the def read through a module, a class, an instance store of the def or a module alias of it binds from the first parameter; through an instance of its class, from the second", async () => {
    const { db, rows } = await typeBased(HELD);
    for (const site of ["p1_a", "p2_a", "p4_a", "p6_a"]) expect([site, at(rows, HELD, "mod.py", site, "parameter")]).toEqual([site, ["save (1)"]]);
    expect(at(rows, HELD, "mod.py", "p5_a", "parameter")).toEqual([]);
    expect(at(rows, HELD, "mod.py", "p5_b", "parameter")).toEqual(["save (1)"]);
    db.close();
  });
});

describe("the value reading the rules share", () => {
  test("`a or b` and `a if c else b` passed as arguments give the parameter rule both branches", async () => {
    const { db, rows } = await typeBased(BRANCHES);
    expect(at(rows, BRANCHES, "branches.py", "apply_fn", "parameter")).toEqual(["load (2)", "save (2)"]);
    db.close();
  });

  test("pyright's tree numbers `or` and a conditional expression as the value reading reads them", () => {
    const { exporting } = loadPyright(toolFolder(machinePlaces().stateDir, "pyright"));
    const { Parser, ParseOptions } = exporting("Parser");
    const { DiagnosticSink } = exporting("DiagnosticSink");
    const tree = new Parser().parseSourceFile(lines("a or b", "a if c else b", "a and b"), new ParseOptions(), new DiagnosticSink()).parserOutput.parseTree;
    const [or, ternary, and] = (tree.d.statements as { d: { statements: { nodeType: number; d: Record<string, any> }[] } }[]).map((s) => s.d.statements[0]!);
    expect([or!.nodeType, or!.d.operator, or!.d.leftExpr.d.value, or!.d.rightExpr.d.value]).toEqual([BINARY_OPERATION_NODE, OR_OPERATOR, "a", "b"]);
    expect([ternary!.nodeType, ternary!.d.ifExpr.d.value, ternary!.d.elseExpr.d.value]).toEqual([TERNARY_NODE, "a", "b"]);
    expect([and!.nodeType, and!.d.operator === OR_OPERATOR]).toEqual([BINARY_OPERATION_NODE, false]);
  });
});
