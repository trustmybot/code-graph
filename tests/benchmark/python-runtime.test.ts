// The Python benchmark's runtime ground truth (CODE_GRAPH.md, Benchmark detail: "Recall gets a
// second ground truth: the calls seen when the repo's own tests run"), on a small fixture package
// and its plain test script, with no network: the collector tells an explicit call from an implicit
// one and counts a generator's call once however often it resumes, a decorated function maps to
// its node, and runtime edge recall counts as the page defines it. A second script, run_extras.py,
// covers what the benchmark once counted as misses of its own: a class whose `__module__` a package
// rewrites, a call in a module-level assignment, a with statement's exit, and a method call that
// spans lines. Every expectation is written from the rule, by hand, against the line numbers of
// tests/fixtures/benchmark-runtime.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER } from "../../src/database/db.ts";
import type { SourceLanguage } from "../../src/extract.ts";
import { resolveCommit } from "../../src/git-source.ts";
import { languageTexts, withGraph } from "./graph.ts";
import { graphLinks, graphMayLinks, mayEdgeVerdicts, ranCalls, RUNTIME_UNMAPPED, relationNodes, type RuntimeNode, runtimeCalls, runtimeEndNode, runtimeNodes, scoreRuntime } from "./python.ts";
import { COLLECTOR, RUNTIME_VERSION, readRuntime, type RuntimeEdge, type RuntimeFile } from "./python_runtime.ts";
import { runtimeEdgeRecall, runtimeRelationRecall } from "./score.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

/** The language whose committed files scoreRuntime reads for import aliases and decorators. */
const PYTHON_FILES: ReadonlySet<SourceLanguage> = new Set(["python"]);

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "benchmark-runtime");
const CART = "shop/cart.py";
const SCRIPT = "run_tests.py";
const MONEY = "extras/money.py";
const EXTRAS = "run_extras.py";

/** The collector needs sys.monitoring, Python 3.12 or later: CODE_GRAPH_RUNTIME_PYTHON names it, else python3 on the path. */
const PYTHON = process.env.CODE_GRAPH_RUNTIME_PYTHON?.trim() || "python3";
const version = spawnSync(PYTHON, ["-c", "import sys; print(sys.version_info >= (3, 12))"], { encoding: "utf8" });
const pythonMissing = version.status !== 0 ? `no ${PYTHON} to run the collector` : version.stdout.trim() !== "True" ? `${PYTHON} is older than 3.12, which has no sys.monitoring` : null;

let repo = "";
let sha = "";
let runtime: RuntimeFile;
let extras: RuntimeFile;

/** Runs the collector on one of the fixture's scripts. */
function collect(script: string): RuntimeFile {
  const out = path.join(repo, "..", `${path.basename(repo)}-${path.basename(script, ".py")}.json`);
  const r = spawnSync(PYTHON, ["-B", COLLECTOR, repo, out, script], { cwd: repo, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`the collector failed: ${r.stderr}`);
  const answer = JSON.parse(readFileSync(out, "utf8")) as RuntimeFile;
  rmSync(out, { force: true });
  return answer;
}

beforeAll(() => {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-runtime-")));
  cpSync(FIXTURE, repo, { recursive: true });
  for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "fixture"]]) {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  }
  sha = resolveCommit(repo, "HEAD")!;
  if (pythonMissing !== null) return;
  runtime = collect(SCRIPT);
  extras = collect(EXTRAS);
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

/** The edges from one function to another, by their qualified names. */
const between = (caller: string, callee: string, answer = runtime): RuntimeEdge[] => answer.edges.filter((e) => e.caller[2] === caller && e.callee[2] === callee);

describe("runtime edge recall's arithmetic", () => {
  test("of the explicit calls that map to nodes, the share the graph links from the same node at the same line", () => {
    const calls = [
      { caller: 1, line: 3, callees: [10] },
      { caller: 1, line: 4, callees: [11] },
      { caller: 2, line: 8, callees: [12] },
      { unmapped: "the callee: a generator expression or a comprehension, which is no node" },
    ];
    const graph = [
      { src: 1, line: 3, dst: 10 },
      { src: 2, line: 8, dst: 99 },
    ];
    expect(runtimeEdgeRecall(calls, graph)).toEqual({ n: 1, of: 3, unmapped: { "the callee: a generator expression or a comprehension, which is no node": 1 }, otherLine: 0 });
  });

  test("a call the graph links at another line is a miss, and counted apart", () => {
    expect(runtimeEdgeRecall([{ caller: 1, line: 3, callees: [10] }], [{ src: 1, line: 5, dst: 10 }])).toEqual({ n: 0, of: 1, unmapped: {}, otherLine: 1 });
  });

  test("two runtime edges that map to the same call count once", () => {
    const twice = [
      { caller: 1, line: 3, callees: [10] },
      { caller: 1, line: 3, callees: [10] },
    ];
    expect(runtimeEdgeRecall(twice, [{ src: 1, line: 3, dst: 10 }])).toMatchObject({ n: 1, of: 1 });
  });

  test("a construction is found by an edge to the class or to its `__init__`", () => {
    const construct = [{ caller: 1, line: 3, callees: [20, 21] }];
    expect(runtimeEdgeRecall(construct, [{ src: 1, line: 3, dst: 21 }])).toMatchObject({ n: 1, of: 1 });
    expect(runtimeEdgeRecall(construct, [{ src: 1, line: 3, dst: 20 }])).toMatchObject({ n: 1, of: 1 });
  });

  test("a call that spans lines is found by an edge from the same node to the same callee within its own lines, and no further", () => {
    const call = [{ caller: 1, line: 9, callees: [10], lines: [5, 9] as const }];
    expect(runtimeEdgeRecall(call, [{ src: 1, line: 5, dst: 10 }])).toMatchObject({ n: 1, of: 1 });
    expect(runtimeEdgeRecall(call, [{ src: 1, line: 7, dst: 10 }])).toMatchObject({ n: 1, of: 1 });
    expect(runtimeEdgeRecall(call, [{ src: 1, line: 4, dst: 10 }])).toEqual({ n: 0, of: 1, unmapped: {}, otherLine: 1 });
    expect(runtimeEdgeRecall(call, [{ src: 1, line: 10, dst: 10 }])).toMatchObject({ n: 0, of: 1, otherLine: 1 });
    expect(runtimeEdgeRecall(call, [{ src: 2, line: 5, dst: 10 }])).toMatchObject({ n: 0, of: 1 });
    expect(runtimeEdgeRecall(call, [{ src: 1, line: 5, dst: 11 }])).toMatchObject({ n: 0, of: 1 });
  });

  test("no calls is a share of nothing", () => {
    expect(runtimeEdgeRecall([], [])).toEqual({ n: 0, of: 0, unmapped: {}, otherLine: 0 });
  });

  test("a call into a nested def is found by an edge to its own node or to the named symbol around it, with the calls counted unchanged and the roll-up's gain counted apart", () => {
    // Node 30 is a def nested in the named symbol 3; node 10 is a named symbol of its own.
    const around = new Map([[30, 3]]);
    const calls = [
      { caller: 1, line: 3, callees: [30] }, // found by the edge to 3, the named symbol around 30
      { caller: 1, line: 4, callees: [30] }, // found by the edge to 30 itself
      { caller: 1, line: 5, callees: [10] }, // a named callee: an edge to 3 does not find it
      { caller: 1, line: 6, callees: [30] }, // missed: 3 is linked at another line only
    ];
    const graph = [
      { src: 1, line: 3, dst: 3 },
      { src: 1, line: 4, dst: 30 },
      { src: 1, line: 5, dst: 3 },
      { src: 1, line: 9, dst: 3 },
    ];
    expect(runtimeEdgeRecall(calls, graph, around)).toEqual({ n: 2, of: 4, unmapped: {}, otherLine: 1, rolledUp: 1 });
    // Without the roll-up the same calls are counted, and only the direct match is found.
    expect(runtimeEdgeRecall(calls, graph)).toEqual({ n: 1, of: 4, unmapped: {}, otherLine: 2 });
    // A call found both ways counts once, as a direct match.
    expect(runtimeEdgeRecall([{ caller: 1, line: 3, callees: [30] }], [{ src: 1, line: 3, dst: 3 }, { src: 1, line: 3, dst: 30 }], around)).toEqual({ n: 1, of: 1, unmapped: {}, otherLine: 0, rolledUp: 0 });
  });
});

describe("the collector", () => {
  if (pythonMissing !== null) {
    console.warn(`skipped: the runtime collector: ${pythonMissing}`);
    test.skip(`the runtime collector (skipped: ${pythonMissing})`, () => {});
    return;
  }

  test("the plain test script is one test, passed, and the collector made no fault", () => {
    expect(runtime.tests).toEqual({ passed: 1, failed: 0, errored: 0, skipped: 0 });
    expect(runtime.faults).toBe(0);
    expect(extras.faults).toBe(0);
  });

  test("the collector writes its version, and an answer of an older version is refused, naming the command that collects it again", () => {
    expect(runtime.version).toBe(RUNTIME_VERSION);
    const dir = mkdtempSync(path.join(tmpdir(), "code-graph-runtime-dir-"));
    const before = process.env.CODE_GRAPH_RUNTIME_DIR;
    process.env.CODE_GRAPH_RUNTIME_DIR = dir;
    try {
      writeFileSync(path.join(dir, "shop-0123456.json"), JSON.stringify({ ...runtime, version: RUNTIME_VERSION - 1 }));
      expect(readRuntime("shop", "0123456789")).toEqual({ error: expect.stringContaining(`collector version ${RUNTIME_VERSION - 1}, not ${RUNTIME_VERSION}; run \`bun tests/benchmark/python_runtime.ts shop\``) });
      writeFileSync(path.join(dir, "shop-0123456.json"), JSON.stringify(runtime));
      expect(readRuntime("shop", "0123456789")).toMatchObject({ version: RUNTIME_VERSION });
    } finally {
      if (before === undefined) delete process.env.CODE_GRAPH_RUNTIME_DIR;
      else process.env.CODE_GRAPH_RUNTIME_DIR = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a call written as a call is explicit: a function, a method, and a decorated method", () => {
    expect(between("checkout", "price")).toEqual([{ caller: [CART, 30, "checkout"], callee: [CART, 5, "price"], line: 35, kind: "explicit", via: "call", count: 5 }]);
    // co_firstlineno of a decorated function is its first decorator's line, 17, not the `def`'s, 18.
    expect(between("checkout", "Cart.count")).toEqual([{ caller: [CART, 30, "checkout"], callee: [CART, 17, "Cart.count"], line: 32, kind: "explicit", via: "call", count: 1 }]);
    expect(between("<module>", "test_checkout")).toMatchObject([{ kind: "explicit", line: 9 }]);
  });

  test("a construction is explicit, to `__init__`, naming the class constructed", () => {
    expect(between("Cart.__add__", "Cart.__init__")).toEqual([{ caller: [CART, 21, "Cart.__add__"], callee: [CART, 10, "Cart.__init__"], line: 22, kind: "explicit", via: "construct", count: 1, class: [CART, "Cart"] }]);
  });

  test("a property, an operator and a call from a builtin are implicit", () => {
    expect(between("checkout", "Cart.total")).toMatchObject([{ kind: "implicit", via: "LOAD_ATTR", line: 31 }]);
    expect(between("checkout", "Cart.__add__")).toMatchObject([{ kind: "implicit", via: "BINARY_OP", line: 36 }]);
    // `sum(map(price, ...))`: map calls price, though the caller's instruction is a call, of sum.
    expect(between("Cart.total", "price")).toMatchObject([{ kind: "implicit", via: "a call of another callable", line: 15, count: 2 }]);
  });

  test("a generator resumed five times is called once, where it is made, and never again", () => {
    expect(runtime.edges.filter((e) => e.callee[2] === "numbers")).toEqual([{ caller: [CART, 30, "checkout"], callee: [CART, 25, "numbers"], line: 34, kind: "explicit", via: "call", count: 1 }]);
  });

  test("a with statement's own exit call is implicit, via with, while an `__exit__` call written in the source stays explicit", () => {
    expect(between("guarded", "Guard.__exit__", extras)).toEqual([
      { caller: [MONEY, 53, "guarded"], callee: [MONEY, 22, "Guard.__exit__"], line: 54, kind: "implicit", via: "with", count: 1 },
      { caller: [MONEY, 53, "guarded"], callee: [MONEY, 22, "Guard.__exit__"], line: 56, kind: "explicit", via: "call", count: 1 },
    ]);
    // `__enter__` is implicit too: BEFORE_WITH under Python 3.12, a call after LOAD_SPECIAL under 3.14.
    expect(between("guarded", "Guard.__enter__", extras)).toMatchObject([{ kind: "implicit", line: 54 }]);
  });

  test("a constructed class is named by the file its own functions are in, though its package rewrote its `__module__`", () => {
    expect(between("guarded", "Money.__init__", extras)).toEqual([{ caller: [MONEY, 53, "guarded"], callee: [MONEY, 2, "Money.__init__"], line: 57, kind: "explicit", via: "construct", count: 1, class: [MONEY, "Money"] }]);
  });

  test("a method call that spans lines is at its attribute's line, with the call's own first and last lines", () => {
    expect(between("Rows.top", "Rows.first", extras)).toEqual([{ caller: [MONEY, 33, "Rows.top"], callee: [MONEY, 30, "Rows.first"], line: 36, kind: "explicit", via: "call", count: 1, lines: [35, 36] }]);
    // `(\n query(...)\n).first()`: the call starts at the opening parenthesis.
    expect(between("lookup", "Rows.first", extras)).toMatchObject([{ line: 49, lines: [45, 49] }]);
    expect(between("lookup", "query", extras)).toMatchObject([{ line: 46, lines: [46, 48] }]);
    // A call on one line has no `lines`.
    expect(between("lookup", "Rows.top", extras)).toEqual([{ caller: [MONEY, 44, "lookup"], callee: [MONEY, 33, "Rows.top"], line: 50, kind: "explicit", via: "call", count: 1 }]);
  });

  test("a call outside the repo, such as `len` or `list`, is no edge", () => {
    for (const e of runtime.edges) for (const end of [e.caller, e.callee]) expect([CART, SCRIPT]).toContain(end[0]);
  });
});

describe("runtime edges mapped to the graph", () => {
  if (pythonMissing !== null) {
    test.skip(`runtime edges mapped to the graph (skipped: ${pythonMissing})`, () => {});
    return;
  }

  test("a decorated function maps to its node, which starts at its decorator as co_firstlineno does", async () => {
    const got = await withGraph(repo, sha, {}, (db) => {
      const nodes = runtimeNodes(db);
      return { count: runtimeEndNode([CART, 17, "Cart.count"], "callee", nodes), byDef: runtimeEndNode([CART, 18, "Cart.count"], "callee", nodes), logged: runtimeEndNode([CART, 1, "logged"], "callee", nodes) };
    });
    expect(got.count).toMatchObject({ path: CART, name: "count", start: 17 });
    expect(got.byDef).toEqual({ unmapped: RUNTIME_UNMAPPED.none });
    expect(got.logged).toMatchObject({ name: "logged", start: 1 });
  });

  test("a module's top level and a class body are callers, mapped to the file and the type; a module is no callee", async () => {
    const got = await withGraph(repo, sha, {}, (db) => {
      const nodes = runtimeNodes(db);
      return {
        module: runtimeEndNode([SCRIPT, 1, "<module>"], "caller", nodes),
        body: runtimeEndNode([CART, 9, "Cart"], "caller", nodes),
        calleeModule: runtimeEndNode([SCRIPT, 1, "<module>"], "callee", nodes),
        genexpr: runtimeEndNode([CART, 15, "Cart.total.<locals>.<genexpr>"], "callee", nodes),
        other: runtimeEndNode(["elsewhere.py", 1, "f"], "callee", nodes),
      };
    });
    expect(got.module).toMatchObject({ path: SCRIPT, kind: "file" });
    expect(got.body).toMatchObject({ path: CART, kind: "type", name: "Cart" });
    expect(got.calleeModule).toEqual({ unmapped: RUNTIME_UNMAPPED.module });
    expect(got.genexpr).toEqual({ unmapped: RUNTIME_UNMAPPED.anonymous });
    expect(got.other).toEqual({ unmapped: RUNTIME_UNMAPPED.file });
  });

  test("every explicit edge of the fixture maps, and the graph's recall against them is counted", async () => {
    const got = await withGraph(repo, sha, {}, (db) => ({ calls: runtimeCalls(runtime.edges, runtimeNodes(db)), score: scoreRuntime(db, runtime, languageTexts(repo, sha, PYTHON_FILES)) }));
    const explicit = runtime.edges.filter((e) => e.kind === "explicit");
    expect(got.calls).toHaveLength(explicit.length);
    expect(got.calls.filter((c) => "unmapped" in c)).toEqual([]);
    expect(got.score.recall.of).toBe(explicit.length);
    // Of the 8, name-based resolution misses one: `cart.count()` on a parameter whose type is not
    // written. `@logged` runs as a call and the graph records it as one (CODE_GRAPH.md, "What a call
    // site is"). Both constructions are found by the graph's edge to the class.
    expect(got.score.recall).toEqual({ n: 7, of: 8, unmapped: {}, otherLine: 0, rolledUp: 0 });
    expect(got.score.detail[0]).toContain(`${explicit.length} explicit edges, ${runtime.edges.length - explicit.length} implicit (not scored)`);
  });

  test("a call in a module-level assignment, which the graph owns by the variable, is owned by the file around it", async () => {
    const got = await withGraph(repo, sha, {}, (db) => {
      const nodes = runtimeNodes(db);
      const file = nodes.get(MONEY)!.find((n) => n.kind === "file")!;
      const box = nodes.get(MONEY)!.find((n) => n.kind === "type" && n.qualified === "Box")!;
      return { file: file.id, links: graphLinks(db, nodes).filter((g) => g.dst === box.id) };
    });
    // `BIG: Box = Box(3)` at line 11, and `SMALL: Box = Box(1)` in the class body of Shelf at 15.
    expect(got.links.find((g) => g.line === 11)).toMatchObject({ src: got.file });
    expect(got.links.find((g) => g.line === 15)?.src).not.toBe(got.file);
  });

  test("a construction whose class names a file that holds no type of its name maps to the one type of that name in the repo; several are no match", () => {
    const node = (id: number, path: string, kind: string, qualified: string, start: number): RuntimeNode => ({ id, path, kind, name: qualified.slice(qualified.lastIndexOf(".") + 1), qualified, start, end: start + 2, unnamed: false });
    const nodes = new Map([
      ["pkg/__init__.py", [node(1, "pkg/__init__.py", "file", "pkg/__init__.py", 1)]],
      ["pkg/money.py", [node(2, "pkg/money.py", "file", "pkg/money.py", 1), node(3, "pkg/money.py", "type", "Money", 1), node(4, "pkg/money.py", "method", "Money.__init__", 2), node(5, "pkg/money.py", "function", "pay", 10)]],
    ]);
    const edge: RuntimeEdge = { caller: ["pkg/money.py", 10, "pay"], callee: ["pkg/money.py", 2, "Money.__init__"], line: 11, kind: "explicit", via: "construct", count: 1, class: ["pkg/__init__.py", "Money"] };
    expect(runtimeCalls([edge], nodes)).toEqual([{ caller: 5, line: 11, callees: [4, 3] }]);
    expect(runtimeCalls([{ ...edge, class: [null, "Money"] }], nodes)).toEqual([{ caller: 5, line: 11, callees: [4, 3] }]);
    nodes.set("pkg/other.py", [node(6, "pkg/other.py", "file", "pkg/other.py", 1), node(7, "pkg/other.py", "type", "Money", 1)]);
    expect(runtimeCalls([edge], nodes)).toEqual([{ caller: 5, line: 11, callees: [4] }]);
  });

  test("of the second script's calls, a module-level assignment, a construction of a class whose `__module__` was rewritten and a method call that spans lines are recalled", async () => {
    const got = await withGraph(repo, sha, {}, (db) => scoreRuntime(db, extras, languageTexts(repo, sha, PYTHON_FILES)));
    // Of the 13, name-based resolution misses three, calls on a value whose type is not written:
    // `(query(...)).first()`, `Rows([top]).top()` and `guard.__exit__(...)`.
    expect(got.recall).toEqual({ n: 10, of: 13, unmapped: {}, otherLine: 0, rolledUp: 0 });
    // The exit is implicit, via with, under any Python; `__enter__` is too under 3.14 alone.
    expect(got.detail.filter((line) => line.startsWith("runtime implicit edges, by with: "))).toHaveLength(1);
  });
});

// CODE_GRAPH.md, "Named-symbol level": a call inside an unnamed function, or inside a function
// nested in another, counts for the named symbol that holds it; a call to a nested function counts
// for the symbol that holds that function. The runtime edges are written by hand, as the collector
// writes them, so these need no Python.
describe("runtime recall per relation, rolled up to named symbols", () => {
  const SOURCES: Record<string, string> = {
    "lib.py": ["def helper(x):", "    return x", ""].join("\n"),
    "app.py": [
      "from lib import helper", // 1
      "", // 2
      "def outer(a):", // 3
      "    def inner(b):", // 4
      "        return helper(b)", // 5
      "    f = lambda: helper(2)", // 6
      "    return inner(a) + f()", // 7
      "", // 8
      "def make():", // 9
      "    def made(y):", // 10
      "        return y", // 11
      "    return made", // 12
      "",
    ].join("\n"),
    "run.py": ["from app import outer, make", "", "outer(1)", "make()(2)", ""].join("\n"),
  };
  const edge = (caller: RuntimeEdge["caller"], callee: RuntimeEdge["callee"], line: number): RuntimeEdge => ({ caller, callee, line, kind: "explicit", via: "call", count: 1 });
  const OUTER: RuntimeEdge["caller"] = ["app.py", 3, "outer"];
  const INNER: RuntimeEdge["caller"] = ["app.py", 4, "outer.<locals>.inner"];
  const LAMBDA: RuntimeEdge["caller"] = ["app.py", 6, "outer.<locals>.<lambda>"];
  const MAKE: RuntimeEdge["caller"] = ["app.py", 9, "make"];
  const MADE: RuntimeEdge["caller"] = ["app.py", 10, "make.<locals>.made"];
  const HELPER: RuntimeEdge["caller"] = ["lib.py", 1, "helper"];
  const RUN: RuntimeEdge["caller"] = ["run.py", 1, "<module>"];
  const answer: RuntimeFile = {
    version: RUNTIME_VERSION,
    python: "3.12",
    command: [],
    tests: { passed: 1, failed: 0, errored: 0, skipped: 0 },
    faults: 0,
    errors: [],
    edges: [
      edge(RUN, OUTER, 3),
      edge(RUN, MAKE, 4),
      // The function `make` returns, nested in it, called from the module: a relation to `make`.
      edge(RUN, MADE, 4),
      // Two calls of `helper`, from a nested function and from a lambda: one relation, `outer` to `helper`.
      edge(INNER, HELPER, 5),
      edge(LAMBDA, HELPER, 6),
      // `outer` calling what it holds is `outer` calling itself: left out.
      edge(OUTER, INNER, 7),
      edge(OUTER, LAMBDA, 7),
    ],
  };
  let dir = "";
  let commit = "";
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-relations-")));
    for (const [file, text] of Object.entries(SOURCES)) writeFileSync(path.join(dir, file), text);
    for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "fixture"]]) {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    }
    commit = resolveCommit(dir, "HEAD")!;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("an unnamed function and a function nested in another count for the named symbol around them; a method, a type and a top-level function for themselves", async () => {
    const got = await withGraph(dir, commit, {}, (db) => {
      const nodes = runtimeNodes(db);
      const id = (end: RuntimeEdge["caller"]) => {
        const n = runtimeEndNode(end, "callee", nodes);
        if ("unmapped" in n) throw new Error(`${end.join(":")} maps to no node: ${n.unmapped}`);
        return n.id;
      };
      const held = relationNodes(db);
      const symbolOf = (end: RuntimeEdge["caller"]) => held.get(id(end))!.symbol;
      return { inner: symbolOf(INNER), lambda: symbolOf(LAMBDA), made: symbolOf(MADE), outer: id(OUTER), make: id(MAKE), helper: symbolOf(HELPER), helperId: id(HELPER), file: held.get(id(MADE))!.file };
    });
    expect(got.inner).toBe(got.outer);
    expect(got.lambda).toBe(got.outer);
    expect(got.made).toBe(got.make);
    expect(got.helper).toBe(got.helperId);
    expect(got.file).toBe("app.py");
  });

  test("the calls roll up to three relations between named symbols and two file pairs, each found by any one of its call sites", async () => {
    const got = await withGraph(dir, commit, {}, (db) => scoreRuntime(db, answer, languageTexts(dir, commit, PYTHON_FILES)));
    // Per call site, each of the seven calls is scored on its own.
    expect(got.recall.of).toBe(7);
    // run.py to outer, run.py to make (with the call of `made`), outer to helper; run.py to app.py, app.py to lib.py.
    expect(got.relations).toEqual({ symbols: { n: 3, of: 3 }, filePairs: { n: 2, of: 2 } });
    expect(got.detail).toContain("runtime relation recall: 3 of 3 relations between named symbols, 2 of 2 file pairs");
  });
});

// A construction counts once at relation level: `Cart()` reaches the class and `Cart.__init__`, and
// `Coin()` reaches `Coin.__new__`, yet each is one relation, to the class, on the runtime side and the
// graph side alike. Per call site nothing changes. The runtime edges are written by hand, as the
// collector writes them, so these need no Python.
describe("runtime recall per relation, a construction rolled up to its class", () => {
  const SOURCES: Record<string, string> = {
    "shop.py": [
      "class Cart:", // 1
      "    def __init__(self):", // 2
      "        def seed():", // 3
      "            return []", // 4
      "        self.items = seed()", // 5
      "", // 6
      "    def add(self, x):", // 7
      "        self.items.append(x)", // 8
      "", // 9
      "class Coin:", // 10
      "    def __new__(cls):", // 11
      "        return super().__new__(cls)", // 12
      "",
    ].join("\n"),
    "run.py": ["from shop import Cart, Coin", "", "Cart()", "Coin()", ""].join("\n"),
  };
  const INIT: RuntimeEdge["caller"] = ["shop.py", 2, "Cart.__init__"];
  const SEED: RuntimeEdge["caller"] = ["shop.py", 3, "Cart.__init__.<locals>.seed"];
  const ADD: RuntimeEdge["caller"] = ["shop.py", 7, "Cart.add"];
  const NEW: RuntimeEdge["caller"] = ["shop.py", 11, "Coin.__new__"];
  const RUN: RuntimeEdge["caller"] = ["run.py", 1, "<module>"];
  const construct = (callee: RuntimeEdge["callee"], line: number, cls: string): RuntimeEdge => ({ caller: RUN, callee, line, kind: "explicit", via: "construct", count: 1, class: ["shop.py", cls] });
  const answer: RuntimeFile = {
    version: RUNTIME_VERSION,
    python: "3.12",
    command: [],
    tests: { passed: 1, failed: 0, errored: 0, skipped: 0 },
    faults: 0,
    errors: [],
    edges: [
      // `Cart()`: the class and its `__init__`, one relation, run.py to Cart.
      construct(INIT, 3, "Cart"),
      // `Coin()`: the class and its `__new__`, one relation, run.py to Coin.
      construct(NEW, 4, "Coin"),
      // `__init__` calling what it holds is Cart calling itself: left out.
      { caller: INIT, callee: SEED, line: 5, kind: "explicit", via: "call", count: 1 },
    ],
  };
  let dir = "";
  let commit = "";
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-constructions-")));
    for (const [file, text] of Object.entries(SOURCES)) writeFileSync(path.join(dir, file), text);
    for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "fixture"]]) {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    }
    commit = resolveCommit(dir, "HEAD")!;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** The graph's node of a class, by its name. */
  const classIn = (nodes: Map<string, RuntimeNode[]>, name: string): number => nodes.get("shop.py")!.find((n) => n.kind === "type" && n.qualified === name)!.id;
  /** The node of a runtime end in the graph. */
  const idIn = (nodes: Map<string, RuntimeNode[]>, end: RuntimeEdge["caller"]): number => {
    const n = runtimeEndNode(end, "callee", nodes);
    if ("unmapped" in n) throw new Error(`${end.join(":")} maps to no node: ${n.unmapped}`);
    return n.id;
  };

  test("a class's __init__ and __new__, and a function nested in __init__, count for the class; another method counts for itself", async () => {
    const got = await withGraph(dir, commit, {}, (db) => {
      const nodes = runtimeNodes(db);
      const held = relationNodes(db);
      const symbolOf = (end: RuntimeEdge["caller"]) => held.get(idIn(nodes, end))!.symbol;
      return { init: symbolOf(INIT), seed: symbolOf(SEED), cart: classIn(nodes, "Cart"), add: symbolOf(ADD), addId: idIn(nodes, ADD), coinNew: symbolOf(NEW), coin: classIn(nodes, "Coin") };
    });
    expect(got.init).toBe(got.cart);
    expect(got.seed).toBe(got.cart);
    expect(got.coinNew).toBe(got.coin);
    expect(got.add).toBe(got.addId);
  });

  test("a runtime call to a class and its __init__ from one caller is one relation, found by the graph's link to the class", async () => {
    const got = await withGraph(dir, commit, {}, (db) => scoreRuntime(db, answer, languageTexts(dir, commit, PYTHON_FILES)));
    // Per call site, each of the three calls is scored on its own, as before.
    expect(got.recall.of).toBe(3);
    // run.py to Cart and run.py to Coin; the graph links `Cart()` and `Coin()` to their classes.
    expect(got.relations).toEqual({ symbols: { n: 2, of: 2 }, filePairs: { n: 1, of: 1 } });
  });

  test("the same relation is found by a graph link to __init__ alone, and missed with no link", async () => {
    const got = await withGraph(dir, commit, {}, (db) => {
      const nodes = runtimeNodes(db);
      const calls = runtimeCalls(answer.edges.slice(0, 1), nodes);
      const run = nodes.get("run.py")!.find((n) => n.kind === "file")!.id;
      const toInit = [{ src: run, line: 3, dst: idIn(nodes, INIT) }];
      return { calls, toInit: runtimeRelationRecall(calls, toInit, relationNodes(db)), none: runtimeRelationRecall(calls, [], relationNodes(db)), edges: runtimeEdgeRecall(calls, toInit) };
    });
    // The construction maps to two callees, `Cart.__init__` and `Cart`.
    expect(got.calls).toHaveLength(1);
    expect(got.calls[0]).toMatchObject({ callees: [expect.any(Number), expect.any(Number)] });
    expect(got.toInit).toEqual({ symbols: { n: 1, of: 1 }, filePairs: { n: 1, of: 1 } });
    expect(got.none).toEqual({ symbols: { n: 0, of: 1 }, filePairs: { n: 0, of: 1 } });
    // Per call site, the link to `__init__` finds the call, as it did before the roll-up.
    expect(got.edges.n).toBe(1);
  });
});

// A class defined in a function or a method: the runtime names it with `<locals>`, as
// `outer.<locals>.Foo`, and the graph names it `Foo`, its qualified name restarting at the body of
// the function around it. The runtime edges are written by hand, as the collector writes them, so
// these need no Python.
describe("runtime edges mapped to the graph, a construction of a class defined in a function", () => {
  const SOURCE = [
    "def outer():", // 1
    "    class Foo:", // 2
    "        def __init__(self):", // 3
    "            pass", // 4
    "    return Foo()", // 5
    "", // 6
    "class TestAsDict:", // 7
    "    def test_retain(self):", // 8
    "        class Coordinates:", // 9
    "            def __init__(self):", // 10
    "                pass", // 11
    "        return Coordinates()", // 12
    "", // 13
    "def both(flag):", // 14
    "    if flag:", // 15
    "        class Bar:", // 16
    "            def __init__(self):", // 17
    "                pass", // 18
    "    else:", // 19
    "        class Bar:", // 20
    "            def __init__(self):", // 21
    "                pass", // 22
    "    return Bar()", // 23
    "", // 24
    "def deep():", // 25
    "    def mid():", // 26
    "        class Inner:", // 27
    "            def __init__(self):", // 28
    "                pass", // 29
    "        return Inner()", // 30
    "    return mid()", // 31
    "", // 32
    "class Plain:", // 33
    "    def __init__(self):", // 34
    "        pass", // 35
    "", // 36
    "def make():", // 37
    "    return Plain()", // 38
    "",
  ].join("\n");
  const FILE = "shop.py";
  const construct = (caller: RuntimeEdge["caller"], init: RuntimeEdge["callee"], line: number, cls: string): RuntimeEdge => ({ caller, callee: init, line, kind: "explicit", via: "construct", count: 1, class: [FILE, cls] });
  const FOO = construct([FILE, 1, "outer"], [FILE, 3, "outer.<locals>.Foo.__init__"], 5, "outer.<locals>.Foo");
  const COORDINATES = construct([FILE, 8, "TestAsDict.test_retain"], [FILE, 10, "TestAsDict.test_retain.<locals>.Coordinates.__init__"], 12, "TestAsDict.test_retain.<locals>.Coordinates");
  const BAR = construct([FILE, 14, "both"], [FILE, 17, "both.<locals>.Bar.__init__"], 23, "both.<locals>.Bar");
  const INNER = construct([FILE, 26, "deep.<locals>.mid"], [FILE, 28, "deep.<locals>.mid.<locals>.Inner.__init__"], 30, "deep.<locals>.mid.<locals>.Inner");
  const PLAIN = construct([FILE, 37, "make"], [FILE, 34, "Plain.__init__"], 38, "Plain");
  let dir = "";
  let commit = "";
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-local-classes-")));
    writeFileSync(path.join(dir, FILE), SOURCE);
    for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "fixture"]]) {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    }
    commit = resolveCommit(dir, "HEAD")!;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** The graph's type nodes of a qualified name in the fixture, by their first line. */
  const typesOf = (nodes: Map<string, RuntimeNode[]>, qualified: string): Map<number, number> => new Map(nodes.get(FILE)!.filter((n) => n.kind === "type" && n.qualified === qualified).map((n) => [n.start, n.id]));

  test("`outer.<locals>.Foo` maps to the type `Foo` defined in `outer`, and the graph's must edge to it finds the call", async () => {
    const got = await withGraph(dir, commit, {}, (db) => {
      const nodes = runtimeNodes(db);
      const calls = runtimeCalls([FOO, COORDINATES, INNER], nodes);
      return { calls, foo: typesOf(nodes, "Foo").get(2), coordinates: typesOf(nodes, "Coordinates").get(9), inner: typesOf(nodes, "Inner").get(27), recall: runtimeEdgeRecall(calls, graphLinks(db, nodes)) };
    });
    // The graph names each class by its own name, in the function or method around it.
    expect([got.foo, got.coordinates, got.inner]).toEqual([expect.any(Number), expect.any(Number), expect.any(Number)]);
    expect(got.calls.map((c) => ("callees" in c ? c.callees[1] : c))).toEqual([got.foo, got.coordinates, got.inner]);
    // Each call's must edge goes to the class, not to its `__init__`: all three are found.
    expect(got.recall).toMatchObject({ n: 3, of: 3, unmapped: {} });
  });

  test("two classes of one name defined in one function are no match; the call is still counted", async () => {
    const got = await withGraph(dir, commit, {}, (db) => {
      const nodes = runtimeNodes(db);
      return { bars: typesOf(nodes, "Bar").size, calls: runtimeCalls([BAR], nodes) };
    });
    expect(got.bars).toBe(2);
    expect(got.calls).toHaveLength(1);
    expect(got.calls[0]).toMatchObject({ line: 23, callees: [expect.any(Number)] });
  });

  test("a class name with no `<locals>` maps as before, by its file and its qualified name", async () => {
    const got = await withGraph(dir, commit, {}, (db) => {
      const nodes = runtimeNodes(db);
      return { plain: typesOf(nodes, "Plain").get(33), foo: typesOf(nodes, "Foo").get(2), calls: runtimeCalls([PLAIN, { ...FOO, class: [FILE, "Foo"] }, { ...FOO, class: [FILE, "outer.Foo"] }], nodes) };
    });
    expect(got.calls.map((c) => ("callees" in c ? c.callees[1] : c))).toEqual([got.plain, got.foo, undefined]);
  });

  test("the calls counted stay the same: every construction maps, only the found count rises", async () => {
    const got = await withGraph(dir, commit, {}, (db) => scoreRuntime(db, { version: RUNTIME_VERSION, python: "3.12", command: [], tests: { passed: 1, failed: 0, errored: 0, skipped: 0 }, faults: 0, errors: [], edges: [FOO, COORDINATES, BAR, INNER, PLAIN] }, languageTexts(dir, commit, PYTHON_FILES)));
    // `Bar()` is the one miss: the graph cannot tell which of the two classes it constructs.
    expect(got.recall).toMatchObject({ n: 4, of: 5, unmapped: {} });
  });
});

// May edges are scored apart from must edges (CODE_GRAPH.md, Benchmark detail, "Must edges and may
// edges are scored apart"): runtime edge recall is given by must edges alone and by must and may edges
// together, and each may edge on a line the tests ran is confirmed or unconfirmed, one on a line no
// test ran not judged. The rules first, on plain data.
describe("may edges judged against the calls seen at runtime", () => {
  const may = (line: number, dst: number, file = "m.py") => ({ src: 1, line, dst, file });
  const ran = (line: number, callees: number[], lines?: readonly [number, number]) => ({ file: "m.py", line, callees, ...(lines === undefined ? {} : { lines }) });

  test("on a line the tests ran, a may edge is confirmed when a call there reached its target and unconfirmed when none did; on a line no test ran it is not judged", () => {
    // The doc's example: `s.area()` on line 3 has may edges to Circle.area (10) and Square.area (11); the tests ran it with circles only.
    expect(mayEdgeVerdicts([may(3, 10), may(3, 11), may(7, 10)], [ran(3, [10])])).toEqual({ confirmed: 1, unconfirmed: 1, notJudged: 1 });
  });

  test("a line is run by any call seen there, implicit or to no node, and in the same file only", () => {
    // A call whose callee maps to no node still runs its line: the may edge there is unconfirmed, not unjudged.
    expect(mayEdgeVerdicts([may(3, 10)], [ran(3, [])])).toEqual({ confirmed: 0, unconfirmed: 1, notJudged: 0 });
    expect(mayEdgeVerdicts([may(3, 10, "other.py")], [ran(3, [10])])).toEqual({ confirmed: 0, unconfirmed: 0, notJudged: 1 });
  });

  test("a call that spans lines stands on every line of its span", () => {
    const calls = [ran(9, [10], [5, 9])];
    expect(mayEdgeVerdicts([may(5, 10), may(7, 10), may(9, 11), may(10, 10)], calls)).toEqual({ confirmed: 2, unconfirmed: 1, notJudged: 1 });
  });

  test("a call that reached a nested def or a lambda confirms a may edge to the named symbol around it, by the roll-up runtime edge recall reads", () => {
    // 21 is a lambda written in the function 20 (namedAround's map); 22 is a nested def with no named symbol around it.
    const around = new Map([[21, 20]]);
    expect(mayEdgeVerdicts([may(3, 20), may(5, 20), may(7, 22)], [ran(3, [21]), ran(5, [22]), ran(7, [21])], around)).toEqual({ confirmed: 1, unconfirmed: 2, notJudged: 0 });
    // Without the roll-up the runtime callee must be the candidate itself.
    expect(mayEdgeVerdicts([may(3, 20)], [ran(3, [21])])).toEqual({ confirmed: 0, unconfirmed: 1, notJudged: 0 });
    // A callee that is the candidate itself still confirms it with the roll-up given.
    expect(mayEdgeVerdicts([may(3, 21)], [ran(3, [21])], around)).toEqual({ confirmed: 1, unconfirmed: 0, notJudged: 0 });
  });

  test("no may edges is nothing judged", () => {
    expect(mayEdgeVerdicts([], [ran(3, [10])])).toEqual({ confirmed: 0, unconfirmed: 0, notJudged: 0 });
  });

  test("every runtime call, explicit and implicit, runs its line, its callee mapped on its own", () => {
    const nodes = new Map<string, RuntimeNode[]>([
      [
        "m.py",
        [
          { id: 1, path: "m.py", kind: "file", name: "m.py", start: 1, end: 20, unnamed: false, qualified: "m" },
          { id: 2, path: "m.py", kind: "function", name: "f", start: 1, end: 4, unnamed: false, qualified: "f" },
          { id: 3, path: "m.py", kind: "function", name: "g", start: 6, end: 8, unnamed: false, qualified: "g" },
        ],
      ],
    ]);
    const edges: RuntimeEdge[] = [
      { caller: ["m.py", 1, "f"], callee: ["m.py", 6, "g"], line: 2, kind: "explicit", via: "call", count: 1 },
      { caller: ["m.py", 1, "f"], callee: ["m.py", 6, "g"], line: 3, kind: "implicit", via: "property", count: 1, lines: [3, 4] },
      { caller: ["m.py", 1, "f"], callee: ["m.py", 15, "h"], line: 4, kind: "explicit", via: "call", count: 1 },
    ];
    expect(ranCalls(edges, nodes)).toEqual([
      { file: "m.py", line: 2, callees: [3] },
      { file: "m.py", line: 3, lines: [3, 4], callees: [3] },
      { file: "m.py", line: 4, callees: [] },
    ]);
  });
});

// The same on a built graph: may edges written into `may_edges` by hand, as the build writes them, so
// these need no type checker. The must-only recall is today's whatever the may edges are.
describe("runtime edge recall by must edges alone and by must and may edges together", () => {
  const SOURCES: Record<string, string> = {
    "shapes.py": [
      "class Shape:", // 1
      "    def area(self):", // 2
      "        return 0", // 3
      "", // 4
      "class Circle(Shape):", // 5
      "    def area(self):", // 6
      "        return 1", // 7
      "", // 8
      "class Square(Shape):", // 9
      "    def area(self):", // 10
      "        return 2", // 11
      "", // 12
      "def paint(s: Shape):", // 13
      "    return s.area()", // 14
      "", // 15
      "def unrun(s: Shape):", // 16
      "    return s.area()", // 17
      "",
    ].join("\n"),
  };
  const PAINT: RuntimeEdge["caller"] = ["shapes.py", 13, "paint"];
  const CIRCLE: RuntimeEdge["callee"] = ["shapes.py", 6, "Circle.area"];
  const answer: RuntimeFile = {
    version: RUNTIME_VERSION,
    python: "3.12",
    command: [],
    tests: { passed: 1, failed: 0, errored: 0, skipped: 0 },
    faults: 0,
    errors: [],
    // The tests ran `paint` with a circle only.
    edges: [{ caller: PAINT, callee: CIRCLE, line: 14, kind: "explicit", via: "call", count: 1 }],
  };
  let dir = "";
  let commit = "";
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-may-edges-")));
    for (const [file, text] of Object.entries(SOURCES)) writeFileSync(path.join(dir, file), text);
    for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "fixture"]]) {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    }
    commit = resolveCommit(dir, "HEAD")!;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("may edges raise the recall of must and may edges, leave the must-only recall as it was, and are judged confirmed, unconfirmed or not judged", async () => {
    const got = await withGraph(dir, commit, {}, (db) => {
      const before = scoreRuntime(db, answer, languageTexts(dir, commit, PYTHON_FILES));
      const nodes = runtimeNodes(db);
      const id = (qualified: string) => nodes.get("shapes.py")!.find((n) => n.qualified === qualified)!.id;
      // `s.area()` in paint and in unrun: a may edge to each override, 1 of 2.
      const insert = db.prepare("INSERT INTO may_edges (layer, src_id, dst_id, kind, line, pos, candidates, rule) VALUES (?, ?, ?, 'calls', ?, ?, 2, 'override')");
      for (const [caller, line] of [["paint", 14], ["unrun", 17]] as const) for (const dst of ["Circle.area", "Square.area"]) insert.run(BASE_LAYER, id(caller), id(dst), line, 11);
      return { before, after: scoreRuntime(db, answer, languageTexts(dir, commit, PYTHON_FILES)), mayLinks: graphMayLinks(db, nodes) };
    });
    // With no may edges, both recalls are the must-only one, and nothing is judged.
    expect(got.before.withMay).toEqual(got.before.recall);
    expect(got.before.may).toEqual({ confirmed: 0, unconfirmed: 0, notJudged: 0 });
    // The must-only recall does not move when may edges are added.
    expect(got.after.recall).toEqual(got.before.recall);
    expect(got.after.withMay).toMatchObject({ n: 1, of: 1 });
    expect(got.mayLinks).toHaveLength(4);
    expect(got.mayLinks.every((m) => m.file === "shapes.py")).toBe(true);
    // paint's line ran with a circle: Circle.area confirmed, Square.area unconfirmed; unrun's line never ran.
    expect(got.after.may).toEqual({ confirmed: 1, unconfirmed: 1, notJudged: 2 });
    expect(got.after.detail).toContain("runtime edge recall, must and may edges: 1 of 1 explicit edges that map to nodes, 0 of them by the named symbol around a nested callee (1 without that roll-up)");
    expect(got.after.detail).toContain("may edges: 4; on lines the tests ran, 1 confirmed and 1 unconfirmed, 50.0% (1/2) confirmed; 2 on lines no test ran, not judged");
    // The same verdicts per rule: every may edge of this fixture is an override's.
    expect(got.after.detail).toContain("may edges, rule override: 4; on lines the tests ran, 1 confirmed and 1 unconfirmed, 50.0% (1/2) confirmed; 2 on lines no test ran, not judged");
    expect(got.after.detail.filter((line) => line.startsWith("may edges, rule "))).toHaveLength(1);
  });
});
