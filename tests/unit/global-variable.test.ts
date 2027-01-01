// The language's scope rule decides what is a global variable (CODE_GRAPH.md, "Node labels:
// cases"; trustmybot/tmb#341): a name the whole file can see is a node, wherever it is written.
// In TypeScript and JavaScript a `var` is scoped to the function around it, or to the file when no
// function holds it, so a `var` written in a top-level block or loop head is seen by the whole
// file: it is a node. A `let` or `const` there is scoped to its block or loop, so it is a local.
// A `var` inside a function, or inside a `namespace`, is scoped to that function or namespace.
//
// Calls to such a name resolve only on proof ("Name-based and type-based resolution"): both strategies resolve a call whose
// declaration is the top-level `var`, from anywhere in the file, and leave a call of a local
// unresolved. The fixtures use names of their own; each expectation is read off the page, not off the
// graph's output.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkLayer, commitTexts, compilerProgram } from "../benchmark/typescript_edges.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, openGraphDb } from "../../src/index.ts";

setDefaultTimeout(30_000);

// Type-based resolution loads the TypeScript compiler from code-graph's tools folder; the setup installs code-graph's pinned copy.
beforeAll(installPinnedTools);

let project: string;

/** Commits the files with the record ignored, as the first commit, and returns it. */
function commit(files: Record<string, string>): string {
  return commitFiles(project, { ".gitignore": `${RECORD_IGNORE}node_modules/\n`, ...files });
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-file-var-")));
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const FILES = {
  "src/lamp.ts": lines(
    "if (Math.random() > 2) {", //                     1
    "  var glow = () => 1;", //                        2
    "  let dim = [Math.random()];", //                3
    "  const fade = dim.length;", //                  4
    "  glow() + fade;", //                            5
    "}", //                                            6
    "for (var wick of [() => 4]) {", //                7
    "  wick();", //                                    8
    "}", //                                            9
    "for (const ember of [() => 5]) {", //             10
    "  ember();", //                                   11
    "}", //                                            12
    "for (var flick = () => 6; ; ) {", //              13
    "  break;", //                                     14
    "}", //                                            15
    "{", //                                            16
    "  var { spark } = kit();", //                     17
    "}", //                                            18
    "export function shine(): number {", //            19
    "  return glow() + wick() + flick() + spark();", // 20
    "}", //                                            21
    "function own(): number {", //                     22
    "  if (Math.random() > 2) {", //                   23
    "    var inner = Math.random;", //                 24
    "  }", //                                          25
    "  return inner();", //                            26
    "}", //                                            27
    "namespace Shade {", //                            28
    "  if (Math.random() > 2) {", //                   29
    "    var tint = 9;", //                            30
    "  }", //                                          31
    "}", //                                            32
    "function kit() {", //                             33
    "  return { spark: () => 7 };", //                 34
    "}", //                                            35
  ),
};

type Node = { kind: string; qualified_name: string; start_line: number; end_line: number };
type Row = { src: string; name: string; dst: string | null; state: string | null };

function nodesOf(db: Database, layer: string): Node[] {
  return db
    .query("SELECT kind, qualified_name, start_line, end_line FROM symbols WHERE layer = ? AND path = 'src/lamp.ts' AND kind != 'file' ORDER BY start_line, qualified_name")
    .all(layer) as Node[];
}

function rows(db: Database, layer: string): Row[] {
  return db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name AS name, d.path || ':' || d.qualified_name AS dst, e.call_state AS state
         FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.kind = 'calls' AND e.call_state IS NOT NULL`,
    )
    .all(layer) as Row[];
}

/** The one call of `name` that `src` makes: where it resolves and its state. */
function callOf(all: Row[], src: string, name: string): { dst: string | null; state: string | null } {
  const found = all.filter((r) => r.src === src && r.name === name);
  if (found.length !== 1) throw new Error(`${found.length} calls of ${name} in ${src}`);
  return { dst: found[0]!.dst, state: found[0]!.state };
}

async function built() {
  const sha = commit(FILES);
  const db = openGraphDb(project, null);
  await buildLayer(db, project, sha, "a", { force: true, strategy: "name-based" });
  await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  return { db, sha };
}

const FILE = "src/lamp.ts:src/lamp.ts";
const LINKED = (name: string) => ({ dst: `src/lamp.ts:${name}`, state: "resolved" });
const UNRESOLVED = { dst: null, state: "unresolved" };

describe("a `var` in a top-level block or loop is seen by the whole file", () => {
  test("it is a node: a function when its value is one written there, else global variables", async () => {
    const { db } = await built();
    const names = nodesOf(db, "a").map((n) => [n.kind, n.qualified_name]);
    expect(names).toContainEqual(["function", "glow"]);
    expect(names).toContainEqual(["function", "flick"]);
    const data = nodesOf(db, "a").filter((n) => n.kind === "global_variable");
    // A loop's `var` and a destructured `var` span the declaration that binds them.
    expect(data).toEqual([
      { kind: "global_variable", qualified_name: "wick", start_line: 7, end_line: 7 },
      { kind: "global_variable", qualified_name: "spark", start_line: 17, end_line: 17 },
    ]);
    db.close();
  });

  test("a `let` or `const` in a block or loop, and a `var` in a function, is no node, and a namespace's `var` is its field", async () => {
    const { db } = await built();
    const nodes = nodesOf(db, "a");
    const names = nodes.map((n) => n.qualified_name);
    for (const none of ["dim", "fade", "ember", "inner", "tint"]) expect(names).not.toContain(none);
    expect(nodes.filter((n) => n.qualified_name.startsWith("Shade"))).toEqual([
      { kind: "type", qualified_name: "Shade", start_line: 28, end_line: 32 },
      { kind: "field", qualified_name: "Shade.tint", start_line: 30, end_line: 30 },
    ]);
    db.close();
  });

  test("both strategies make the same nodes", async () => {
    const { db } = await built();
    expect(nodesOf(db, "b")).toEqual(nodesOf(db, "a"));
    db.close();
  });

  for (const [layer, strategy] of [["a", "name-based resolution"], ["b", "type-based resolution"]] as const) {
    test(`${strategy} resolves a call of it from anywhere in the file, and leaves a call of a local unresolved`, async () => {
      const { db } = await built();
      const all = rows(db, layer);
      for (const name of ["glow", "wick", "flick", "spark"]) expect(callOf(all, "src/lamp.ts:shine", name)).toEqual(LINKED(name));
      expect(callOf(all, FILE, "glow")).toEqual(LINKED("glow"));
      expect(callOf(all, FILE, "wick")).toEqual(LINKED("wick"));
      expect(callOf(all, FILE, "ember")).toEqual(UNRESOLVED);
      expect(callOf(all, "src/lamp.ts:own", "inner")).toEqual(UNRESOLVED);
      db.close();
    });
  }

  test("the compiler judges every edge right", async () => {
    const { db, sha } = await built();
    const texts = commitTexts(project, sha);
    const { edges, calls } = checkLayer(db, compilerProgram(project, sha, texts), texts, "a");
    expect(edges.wrong).toEqual([]);
    // The compiler has no reference to the function `kit` writes in the object it returns, which `kit` uses there.
    expect(edges.notJudged).toEqual({ unknown: 0, noGroundTruth: 1 });
    expect(edges.right).toBe(edges.edges - 1);
    expect(calls.differ).toEqual([]);
    db.close();
  });
});

// In Python a module-level `for`, `async for`, `with … as` or `async with … as` binds a module
// name, seen by the whole file: each name its target binds is a global variable, by the same
// target-list walk an assignment uses. The same statements in a function or a class bind a local.
// The node's lines are the statement's header, up to the `:` before its body.
const PY_FILES = {
  "kiln/__init__.py": "",
  "kiln/wick.py": lines(
    "def light():", //                                    1
    "    return [lambda: 1]", //                          2
    "", //                                                3
    "", //                                                4
    "for name in light():", //                            5
    "    name()", //                                      6
    "for a, (b, c) in [(len, (len, len))]:", //           7
    "    pass", //                                        8
    'with open("x") as fh:', //                           9
    "    pass", //                                        10
    "async for flare in light():", //                     11
    "    pass", //                                        12
    'async with open("y") as glow, open("v") as (dim, faint):', // 13
    "    pass", //                                        14
    "for (", //                                           15
    "    dusk", //                                        16
    ") in light():", //                                   17
    "    pass", //                                        18
    "if light():", //                                     19
    "    for deep in light():", //                        20
    "        pass", //                                    21
    "", //                                                22
    "", //                                                23
    "def shine():", //                                    24
    "    for own in light():", //                         25
    "        pass", //                                    26
    '    with open("z") as own_fh:', //                   27
    "        pass", //                                    28
    "    return name() + a() + b() + c() + fh() + flare() + glow() + dim() + dusk() + deep() + own() + own_fh()", // 29
    "", //                                                30
    "", //                                                31
    "class Lamp:", //                                     32
    "    for slot in light():", //                        33
    "        pass", //                                    34
    '    with open("w") as cap:', //                      35
    "        pass", //                                    36
  ),
};

describe("a name a module-level Python `for` or `with` binds is seen by the whole module", () => {
  async function builtPy() {
    const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...PY_FILES });
    const db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "a", { force: true, strategy: "name-based" });
    return db;
  }
  const pyNodes = (db: Database): Node[] =>
    db
      .query("SELECT kind, qualified_name, start_line, end_line FROM symbols WHERE layer = 'a' AND path = 'kiln/wick.py' AND kind != 'file' ORDER BY start_line, qualified_name")
      .all() as Node[];
  const data = (qualified_name: string, start_line: number, end_line: number): Node => ({ kind: "global_variable", qualified_name, start_line, end_line });

  test("each name its target binds is a global variable spanning the statement's header", async () => {
    const db = await builtPy();
    expect(pyNodes(db).filter((n) => n.kind === "global_variable")).toEqual([
      data("name", 5, 5),
      data("a", 7, 7),
      data("b", 7, 7),
      data("c", 7, 7),
      data("fh", 9, 9),
      data("flare", 11, 11),
      data("dim", 13, 13),
      data("faint", 13, 13),
      data("glow", 13, 13),
      data("dusk", 15, 17),
      data("deep", 20, 20),
    ]);
    db.close();
  });

  test("the same statements in a function or a class make no node", async () => {
    const db = await builtPy();
    const names = pyNodes(db).map((n) => n.qualified_name);
    for (const none of ["own", "own_fh", "slot", "cap"]) expect(names).not.toContain(none);
    db.close();
  });

  test("a call of such a name resolves to its node from anywhere in the module; a call of a local stays unresolved", async () => {
    const db = await builtPy();
    const all = rows(db, "a");
    const linked = (name: string) => ({ dst: `kiln/wick.py:${name}`, state: "resolved" });
    for (const name of ["name", "a", "b", "c", "fh", "flare", "glow", "dim", "dusk", "deep"]) expect(callOf(all, "kiln/wick.py:shine", name)).toEqual(linked(name));
    expect(callOf(all, "kiln/wick.py:kiln/wick.py", "name")).toEqual(linked("name"));
    expect(callOf(all, "kiln/wick.py:shine", "own")).toEqual(UNRESOLVED);
    expect(callOf(all, "kiln/wick.py:shine", "own_fh")).toEqual(UNRESOLVED);
    db.close();
  });

  test("the module owns the calls in a loop's or a `with`'s header", async () => {
    const db = await builtPy();
    const all = rows(db, "a");
    const fromModule = all.filter((r) => r.src === "kiln/wick.py:kiln/wick.py" && r.name === "light");
    // Lines 5, 11, 17, 19 and 20 call `light` at module level, in a header or an `if`; no name the
    // header binds owns one.
    expect(fromModule.length).toBe(5);
    const bound = ["name", "a", "b", "c", "fh", "flare", "glow", "dim", "faint", "dusk", "deep"].map((n) => `kiln/wick.py:${n}`);
    expect(all.filter((r) => bound.includes(r.src))).toEqual([]);
    db.close();
  });
});

// trustmybot/code-graph#12: an assignment in a module-level block (`if`, `elif`, `else`, `try`,
// `except`, `finally`, `while`, `with`, `for`) binds a module name, at any depth of such blocks, so
// it is a global variable, as a top-level assignment is. A name assigned twice is one node, at its
// first assignment. The same assignment in a function, a class or a lambda binds a local, and the
// name `except … as e` binds is deleted at the handler's end: neither is a node.
const PY_BLOCK_FILES = {
  "kiln/__init__.py": "",
  "kiln/vent.py": lines(
    "TOP = 0", //                                         1
    "if TOP:", //                                         2
    "    LEVEL = 1", //                                   3
    "elif TOP > 1:", //                                   4
    "    ELIF_V = 2", //                                  5
    "else:", //                                           6
    "    ELSE_V, (P, Q) = 3, (4, 5)", //                  7
    "try:", //                                            8
    "    T = 1", //                                       9
    "except ValueError as err:", //                       10
    "    T = 2", //                                       11
    "finally:", //                                        12
    "    FIN = 3", //                                     13
    "while TOP:", //                                      14
    "    W = 1", //                                       15
    'with open("p") as fh:', //                           16
    "    H = 1", //                                       17
    "for i in range(3):", //                              18
    "    F = 1", //                                       19
    "    if i:", //                                       20
    "        DEEP = len", //                              21
    "", //                                                22
    "", //                                                23
    "def stoke():", //                                    24
    "    if TOP:", //                                     25
    "        own = 1", //                                 26
    "    return DEEP() + own", //                         27
    "", //                                                28
    "", //                                                29
    "class Grate:", //                                    30
    "    if TOP:", //                                     31
    "        slot = 1", //                                32
    "", //                                                33
    "", //                                                34
    "fan = lambda: [inner := 1]", //                      35
  ),
};

describe("an assignment in a module-level Python block is seen by the whole module", () => {
  async function builtPy() {
    const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...PY_BLOCK_FILES });
    const db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "a", { force: true, strategy: "name-based" });
    return db;
  }
  const pyNodes = (db: Database): Node[] =>
    db
      .query("SELECT kind, qualified_name, start_line, end_line FROM symbols WHERE layer = 'a' AND path = 'kiln/vent.py' AND kind != 'file' ORDER BY start_line, qualified_name")
      .all() as Node[];
  const data = (qualified_name: string, start_line: number, end_line: number): Node => ({ kind: "global_variable", qualified_name, start_line, end_line });

  test("each name an assignment in an if, elif, else, try, except, finally, while, with or for body binds is a global variable", async () => {
    const db = await builtPy();
    expect(pyNodes(db).filter((n) => n.kind === "global_variable")).toEqual([
      data("TOP", 1, 1),
      data("LEVEL", 3, 3),
      data("ELIF_V", 5, 5),
      data("ELSE_V", 7, 7),
      data("P", 7, 7),
      data("Q", 7, 7),
      data("T", 9, 9),
      data("FIN", 13, 13),
      data("W", 15, 15),
      data("fh", 16, 16),
      data("H", 17, 17),
      data("i", 18, 18),
      data("F", 19, 19),
      data("DEEP", 21, 21),
      data("fan", 35, 35),
    ]);
    db.close();
  });

  test("an assignment in a function, a class or a lambda, and an except's name, make no node", async () => {
    const db = await builtPy();
    const names = pyNodes(db).filter((n) => n.kind === "global_variable").map((n) => n.qualified_name);
    for (const none of ["own", "slot", "inner", "err"]) expect(names).not.toContain(none);
    db.close();
  });

  test("a call of such a name resolves to its node from a function", async () => {
    const db = await builtPy();
    expect(callOf(rows(db, "a"), "kiln/vent.py:stoke", "DEEP")).toEqual({ dst: "kiln/vent.py:DEEP", state: "resolved" });
    db.close();
  });
});
