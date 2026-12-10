// H3's outcome measure (CODE_GRAPH.md, "Outcome measures"), on small hand-written graphs and texts,
// with no repo and no compiler: how a text hit and a call become answers at the named-symbol level,
// and how precision and recall are counted, pooled and split by how many symbols share X's name.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveCommit } from "../../src/git-source.ts";
import { NODE_LABELS } from "../../src/languages/contract.ts";
import type { RuntimeNode } from "./python.ts";
import type { RuntimeEdge, RuntimeFile } from "./python_runtime.ts";
import { BENCH_REPOS } from "./repos.ts";
import {
  decoratorsAt,
  lineJudge,
  bareDecoratorLines,
  seenCalls,
  throughDecorators,
  measurePythonUses,
  printPythonUses,
  type PythonQuestion,
  pythonQuestions,
  pythonTable,
  type SeenCall,
  scorePython,
  ARMS,
  PYTHON_ARMS,
  pythonArmAnswers,
  callAnswers,
  callLines,
  callLinks,
  graphUses,
  keyUses,
  locator,
  nameSharing,
  nodeOfSpan,
  rollUp,
  scoreUses,
  type SymbolRow,
  TS_CONSTRUCTORS,
  textAnswers,
  type UsesQuestion,
  usesQuestions,
  usesRepos,
  usesTable,
  usesTargets,
  wordLines,
} from "./uses.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const row = (id: number, path: string, kind: string, name: string, parent: number | null, start: number, end: number, unnamed = false, named: number | null = null): SymbolRow => ({
  id,
  path,
  kind,
  name,
  parent,
  named,
  unnamed,
  start,
  end,
});

// cart.ts
//  1  // the total of a cart
//  2  export class Cart {
//  3    total() { return 1; }
//  4    constructor() {}
//  5  }
//  6  export function total() { return 2; }
//
// app.ts
//  1  import { total as sum } from "./cart";
//  2  export function report(cart: Cart) {
//  3    return [1].map(() => cart.total());
//  4  }
//  5  export function checkout() {
//  6    return total() + sum();
//  7  }
//  8  export function build() {
//  9    function inner() { return new Cart(); }
// 10    return inner();
// 11  }
const CART = ["// the total of a cart", "export class Cart {", "  total() { return 1; }", "  constructor() {}", "}", "export function total() { return 2; }"].join("\n");
const APP = [
  'import { total as sum } from "./cart";',
  "export function report(cart: Cart) {",
  "  return [1].map(() => cart.total());",
  "}",
  "export function checkout() {",
  "  return total() + sum();",
  "}",
  "export function build() {",
  "  function inner() { return new Cart(); }",
  "  return inner();",
  "}",
].join("\n");
const TEXTS = new Map([
  ["cart.ts", CART],
  ["app.ts", APP],
]);
const ROWS: SymbolRow[] = [
  row(1, "cart.ts", "file", "cart.ts", null, 1, 6),
  row(2, "cart.ts", "type", "Cart", 1, 2, 5),
  row(3, "cart.ts", "method", "total", 2, 3, 3),
  row(4, "cart.ts", "method", "constructor", 2, 4, 4),
  row(5, "cart.ts", "function", "total", 1, 6, 6),
  row(10, "app.ts", "file", "app.ts", null, 1, 11),
  row(11, "app.ts", "function", "report", 10, 2, 4),
  row(12, "app.ts", "function", "", 11, 3, 3, true),
  row(13, "app.ts", "function", "checkout", 10, 5, 7),
  row(14, "app.ts", "function", "build", 10, 8, 11),
  row(15, "app.ts", "function", "inner", 14, 9, 9),
];
const ROLLED = rollUp(ROWS, TS_CONSTRUCTORS);
const AT = locator(ROWS, ROLLED);
// The compiler's calls: `cart.total()` in the unnamed function reaches the method; `total()` and
// the aliased `sum()` in checkout reach the function; `new Cart()` in inner reaches the class and
// its constructor; `inner()` in build reaches inner.
const KEY = keyUses(
  [
    { file: "app.ts", line: 3, callees: [3] },
    { file: "app.ts", line: 6, callees: [5] },
    { file: "app.ts", line: 6, callees: [5] },
    { file: "app.ts", line: 9, callees: [2, 4] },
    { file: "app.ts", line: 10, callees: [15] },
  ],
  AT,
  ROLLED,
);
// The graph's edges: from the unnamed function to the method, from checkout to the function at
// both calls, from inner to the constructor.
const GRAPH = graphUses(
  [
    { src: 12, dst: 3 },
    { src: 13, dst: 5 },
    { src: 15, dst: 4 },
  ],
  ROLLED,
);
const QUESTIONS = usesQuestions({ rows: ROWS, rolled: ROLLED, key: KEY, graph: GRAPH, texts: TEXTS, at: AT });
const question = (id: number) => QUESTIONS.find((q) => q.symbol === id)!;

describe("a whole-word text search, as grep -w", () => {
  test("matches the name with no word character on either side, case-sensitive", () => {
    const text = ["total", "cart.total()", "subtotal", "totals", "total_x", "Total", "$total", "x=total;"].join("\n");
    expect(wordLines(text, "total")).toEqual([1, 2, 7, 8]);
  });

  test("a name with a regular expression's characters is matched as written", () => {
    expect(wordLines("a.$b(1)\nab", "$b")).toEqual([1]);
    expect(wordLines("anything", "")).toEqual([]);
  });
});

describe("a call-shaped text search", () => {
  test("matches the whole-word name followed by optional spaces or tabs and an opening parenthesis", () => {
    const text = ["total()", "cart.total (1)", "x = total\t(2)", "subtotal()", "totals()", "Total()", "total", "total<T>(x)", "total\n(", "// see total() above"].join("\n");
    expect(callLines(text, "total")).toEqual([1, 2, 3, 11]);
  });

  test("a name with a regular expression's characters is matched as written; an empty name matches nothing", () => {
    expect(callLines("a.$b(1)\nab(1)", "$b")).toEqual([1]);
    expect(callLines("anything()", "")).toEqual([]);
  });

  test("a call line is counted; an import, a type annotation and a longer name sharing the prefix are not", () => {
    const rows = [row(1, "a.ts", "file", "a.ts", null, 1, 1), row(2, "a.ts", "function", "total", 1, 1, 1), row(10, "b.ts", "file", "b.ts", null, 1, 12)];
    rows.push(row(11, "b.ts", "function", "pay", 10, 2, 4), row(12, "b.ts", "function", "show", 10, 5, 7), row(13, "b.ts", "function", "sum", 10, 8, 10));
    const texts = new Map([
      ["a.ts", "export function total() { return 1; }"],
      ["b.ts", ['import { total } from "./a";', "export function pay() {", "  return total();", "}", "export function show(t: typeof total) {", "  return t;", "}", "export function sum() {", "  return totalOf(1);", "}"].join("\n")],
    ]);
    const rolled = rollUp(rows, TS_CONSTRUCTORS);
    const at = locator(rows, rolled);
    expect([...callAnswers("total", texts, at, { file: "a.ts", line: 1 })]).toEqual([11]);
    expect([...textAnswers("total", texts, at, { file: "a.ts", line: 1 })].sort()).toEqual([10, 11, 12].sort());
  });
});

describe("the named-symbol level", () => {
  test("an unnamed function, a function nested in another and a constructor count for the named symbol around them", () => {
    expect(ROLLED.get(12)).toBe(11);
    expect(ROLLED.get(15)).toBe(14);
    expect(ROLLED.get(4)).toBe(2);
    expect(ROLLED.get(3)).toBe(3);
  });

  test("a field counts for its type; a line outside every node, for the file", () => {
    const rows = [row(1, "a.ts", "file", "a.ts", null, 1, 9), row(2, "a.ts", "type", "A", 1, 2, 5), row(3, "a.ts", "field", "x", 2, 3, 3)];
    const rolled = rollUp(rows, TS_CONSTRUCTORS);
    const at = locator(rows, rolled);
    expect(at("a.ts", 3)).toBe(2);
    expect(at("a.ts", 8)).toBe(1);
    expect(at("b.ts", 1)).toBeUndefined();
  });

  test("a call in a global variable's value counts for it; in a statement binding several, for the file", () => {
    const rows = [row(1, "a.ts", "file", "a.ts", null, 1, 9), row(2, "a.ts", "global_variable", "x", 1, 1, 1), row(3, "a.ts", "global_variable", "a", 1, 2, 2), row(4, "a.ts", "global_variable", "b", 1, 2, 2)];
    const at = locator(rows, rollUp(rows, TS_CONSTRUCTORS));
    expect(at("a.ts", 1)).toBe(2);
    expect(at("a.ts", 2)).toBe(1);
  });

  test("a call in an unnamed function or a nested function is in the key, and the graph's answer, for the named symbol around it", () => {
    expect([...question(3).key]).toEqual([11]);
    expect([...question(3).answers.graph]).toEqual([11]);
    expect([...question(2).key]).toEqual([14]);
    expect([...question(2).answers.graph]).toEqual([14]);
  });

  test("a call in an unnamed function in a global variable's value counts for the variable, in the key, the graph's answer and both text arms", () => {
    // b.ts: 1 `const found = xs.find((x) => total(x));` The graph stores the callback under the file
    // and names the variable as its named symbol.
    const rows = [row(1, "a.ts", "file", "a.ts", null, 1, 1), row(2, "a.ts", "function", "total", 1, 1, 1), row(10, "b.ts", "file", "b.ts", null, 1, 1)];
    rows.push(row(11, "b.ts", "global_variable", "found", 10, 1, 1), row(12, "b.ts", "function", "", 10, 1, 1, true, 11));
    const texts = new Map([
      ["a.ts", "export function total(x) { return x; }"],
      ["b.ts", "const found = xs.find((x) => total(x));"],
    ]);
    const rolled = rollUp(rows, TS_CONSTRUCTORS);
    expect(rolled.get(12)).toBe(11);
    const at = locator(rows, rolled);
    const key = keyUses([{ file: "b.ts", line: 1, callees: [2] }], at, rolled);
    const graph = graphUses([{ src: 12, dst: 2 }], rolled);
    const [q] = usesQuestions({ rows, rolled, key, graph, texts, at });
    expect([...q!.key]).toEqual([11]);
    expect([...q!.answers.graph]).toEqual([11]);
    expect([...q!.answers["text-word"]]).toEqual([11]);
    expect([...q!.answers["text-call"]]).toEqual([11]);
  });

  test("an unnamed function's stored named symbol is rolled up further when it is no named symbol itself", () => {
    // A callback whose stored named symbol is a function nested in another counts for the outer one.
    const rows = [row(1, "a.ts", "file", "a.ts", null, 1, 9), row(2, "a.ts", "function", "build", 1, 1, 9), row(3, "a.ts", "function", "inner", 2, 2, 8), row(4, "a.ts", "function", "", 1, 3, 3, true, 3)];
    expect(rollUp(rows, TS_CONSTRUCTORS).get(4)).toBe(2);
  });

  test("X calling a function nested in it is X calling itself: no question", () => {
    expect(QUESTIONS.some((q) => q.symbol === 14 || q.symbol === 15)).toBe(false);
  });

  test("named symbols sharing a simple name are counted, files aside", () => {
    const sharing = nameSharing(ROWS, ROLLED);
    expect(sharing.get("total")).toBe(2);
    expect(sharing.get("Cart")).toBe(1);
    expect(sharing.has("constructor")).toBe(false);
    expect(sharing.has("inner")).toBe(false);
  });

  test("a declaration is the node with its lines, by name first when a type and its method share a line, else a node of its name on its first line", () => {
    const rows = [row(1, "s.ts", "file", "s.ts", null, 1, 30), row(2, "s.ts", "type", "Server", 1, 25, 25), row(3, "s.ts", "method", "stop", 2, 25, 25), row(4, "s.ts", "function", "f", 1, 27, 29)];
    expect(nodeOfSpan(rows, { start: 25, end: 25 }, ["stop"])).toBe(3);
    expect(nodeOfSpan(rows, { start: 25, end: 25 }, ["Server"])).toBe(2);
    expect(nodeOfSpan(rows, { start: 27, end: 28 }, ["f"])).toBe(4);
    expect(nodeOfSpan(rows, { start: 27, end: 28 }, ["g"])).toBeUndefined();
  });
});

describe("the graph arm's edges", () => {
  test("an edge with no call state, a use that is no call, is left out; an edge with any call state is kept", () => {
    const edges = [
      { src: 1, dst: 9, path: "a.ts", callState: null }, // rows.map(toTask): a function passed as a value
      { src: 2, dst: 9, path: "a.ts", callState: null }, // class A extends B: a parent class
      { src: 3, dst: 9, path: "a.ts", callState: "linked" },
      { src: 4, dst: 9, path: "a.ts", callState: "outside" },
    ];
    expect(callLinks(edges, new Set(["a.ts"]))).toEqual([
      { src: 3, dst: 9 },
      { src: 4, dst: 9 },
    ]);
  });

  test("an edge from a file not read is left out", () => {
    expect(callLinks([{ src: 1, dst: 9, path: "b.ts", callState: "linked" }], new Set(["a.ts"]))).toEqual([]);
    expect(callLinks([], new Set(["a.ts"]))).toEqual([]);
  });
});

describe("the text search's answer", () => {
  test("a shared name answers the callers of every symbol of that name", () => {
    // Cart.total is called from report only; the text search for `total` also answers checkout,
    // which calls the function total, and the file, whose comment and import say `total`.
    const q = question(3);
    expect(q.sharing).toBe(2);
    expect([...q.answers["text-word"]].sort()).toEqual([1, 5, 10, 11, 13].sort());
    expect([...q.answers.graph]).toEqual([11]);
  });

  test("an aliased import the text search misses: the caller writes another name", () => {
    const rows = [row(1, "a.ts", "file", "a.ts", null, 1, 2), row(2, "a.ts", "function", "total", 1, 1, 1), row(10, "b.ts", "file", "b.ts", null, 1, 4), row(11, "b.ts", "function", "pay", 10, 2, 4)];
    const texts = new Map([
      ["a.ts", "export function total() { return 1; }"],
      ["b.ts", 'import { total as sum } from "./a";\nexport function pay() {\n  return sum();\n}'],
    ]);
    const rolled = rollUp(rows, TS_CONSTRUCTORS);
    const at = locator(rows, rolled);
    const key = keyUses([{ file: "b.ts", line: 3, callees: [2] }], at, rolled);
    const graph = graphUses([{ src: 11, dst: 2 }], rolled);
    const [q] = usesQuestions({ rows, rolled, key, graph, texts, at });
    expect([...q!.key]).toEqual([11]);
    expect([...q!.answers["text-word"]]).toEqual([10]);
    const scores = scoreUses([q!]);
    expect(scores.pooled.arms["text-word"]).toEqual({ precision: { n: 0, of: 1 }, recall: { n: 0, of: 1 } });
    expect(scores.pooled.arms.graph).toEqual({ precision: { n: 1, of: 1 }, recall: { n: 1, of: 1 } });
  });

  test("the whole-word arm's answer to a question is as before: every line that says the name", () => {
    // The comment (cart.ts 1), the method (cart.ts 3), the import (the file app.ts), report and checkout.
    expect([...question(5).answers["text-word"]].sort()).toEqual([1, 3, 10, 11, 13].sort());
  });

  test("the call-shaped arm drops the comment and the import line of a shared name, and keeps both symbols' calls", () => {
    // Each declaration of the other `total`, written `total() {`, still counts: the function for the
    // method's question, the method for the function's.
    expect([...question(3).answers["text-call"]].sort()).toEqual([5, 11, 13].sort());
    expect([...question(5).answers["text-call"]].sort()).toEqual([3, 11, 13].sort());
  });

  test("X's own declaration is left out", () => {
    // The function total is declared on cart.ts line 6; that line is no answer, so total itself is none.
    expect(textAnswers("total", TEXTS, AT, { file: "cart.ts", line: 6 }).has(5)).toBe(false);
    expect(textAnswers("total", TEXTS, AT, { file: "cart.ts", line: 0 }).has(5)).toBe(true);
    expect(question(5).answers["text-word"].has(5)).toBe(false);
    expect(callAnswers("total", TEXTS, AT, { file: "cart.ts", line: 6 }).has(5)).toBe(false);
    expect(question(5).answers["text-call"].has(5)).toBe(false);
  });
});

describe("the scores", () => {
  const q = (symbol: string, sharing: number, key: string[], text: string[], graph: string[], call: string[] = []): UsesQuestion<string> => ({
    symbol,
    sharing,
    key: new Set(key),
    answers: { "text-word": new Set(text), "text-call": new Set(call), graph: new Set(graph) },
  });

  test("precision and recall per arm, pooled and split by 1, 2 to 4, and 5 or more symbols sharing the name", () => {
    const scores = scoreUses([
      q("a", 1, ["p", "q"], ["p", "q", "r"], ["p"], ["p"]),
      q("b", 2, ["p"], ["p", "s"], ["p"], ["p"]),
      q("c", 4, ["p"], ["p"], ["t"], []),
      q("d", 5, ["p", "q"], ["p", "q", "u", "v"], ["p", "q"], ["p", "u"]),
    ]);
    expect(scores.pooled).toEqual({
      questions: 4,
      arms: { "text-word": { precision: { n: 6, of: 10 }, recall: { n: 6, of: 6 } }, "text-call": { precision: { n: 3, of: 4 }, recall: { n: 3, of: 6 } }, graph: { precision: { n: 4, of: 5 }, recall: { n: 4, of: 6 } } },
    });
    expect(scores.bySharing["1"]).toEqual({ questions: 1, arms: { "text-word": { precision: { n: 2, of: 3 }, recall: { n: 2, of: 2 } }, "text-call": { precision: { n: 1, of: 1 }, recall: { n: 1, of: 2 } }, graph: { precision: { n: 1, of: 1 }, recall: { n: 1, of: 2 } } } });
    expect(scores.bySharing["2 to 4"]).toEqual({ questions: 2, arms: { "text-word": { precision: { n: 2, of: 3 }, recall: { n: 2, of: 2 } }, "text-call": { precision: { n: 1, of: 1 }, recall: { n: 1, of: 2 } }, graph: { precision: { n: 1, of: 2 }, recall: { n: 1, of: 2 } } } });
    expect(scores.bySharing["5 or more"]).toEqual({ questions: 1, arms: { "text-word": { precision: { n: 2, of: 4 }, recall: { n: 2, of: 2 } }, "text-call": { precision: { n: 1, of: 2 }, recall: { n: 1, of: 2 } }, graph: { precision: { n: 2, of: 2 }, recall: { n: 2, of: 2 } } } });
  });

  test("X with itself is left out of the key and every answer; a key left empty is no question", () => {
    const scores = scoreUses([q("a", 1, ["a", "p"], ["a", "p"], ["a"], ["a", "z"]), q("b", 1, ["b"], ["b", "x"], ["b"], ["b"])]);
    expect(scores.pooled).toEqual({ questions: 1, arms: { "text-word": { precision: { n: 1, of: 1 }, recall: { n: 1, of: 1 } }, "text-call": { precision: { n: 0, of: 1 }, recall: { n: 0, of: 1 } }, graph: { precision: { n: 0, of: 0 }, recall: { n: 0, of: 1 } } } });
  });

  test("no question is a share of nothing, read as none", () => {
    const scores = scoreUses([]);
    expect(scores.pooled.questions).toBe(0);
    expect(usesTable("empty", scores)).toContain("none");
  });

  test("the fixture's questions score the graph above the text search on precision", () => {
    const scores = scoreUses(QUESTIONS);
    expect(scores.pooled.arms.graph.precision.n).toBe(scores.pooled.arms.graph.precision.of);
    const table = usesTable("fixture", scores);
    for (const arm of ARMS) for (const head of [`${arm} precision`, `${arm} recall`]) expect(table).toContain(head);
    for (const head of ["text search, whole word", "text search, call-shaped", "code graph", "name shared by 1", "name shared by 2 to 4", "name shared by 5 or more"]) expect(table).toContain(head);
    expect(table.indexOf("text-word precision")).toBeLessThan(table.indexOf("text-call precision"));
    expect(table.indexOf("text-call precision")).toBeLessThan(table.indexOf("graph precision"));
  });
});

describe("the repos", () => {
  test("every TypeScript repo of the set by default, or the TypeScript or Python one named; another name is refused", () => {
    expect(usesRepos(undefined)).toEqual(BENCH_REPOS.filter((r) => r.language === "typescript"));
    const tmb = usesRepos("tmb");
    expect(Array.isArray(tmb) && tmb.map((r) => r.repo)).toEqual(["tmb"]);
    const python = BENCH_REPOS.find((r) => r.language === "python")!;
    expect(usesRepos(python.repo)).toEqual([python]);
    const other = BENCH_REPOS.find((r) => r.language !== "python" && r.language !== "typescript")!;
    expect(usesRepos(other.repo)).toEqual({ error: expect.stringContaining("no TypeScript or Python repo") });
  });

  test("a Python repo with no runtime calls is named with the command that collects them, and is not scored", async () => {
    const python = BENCH_REPOS.find((r) => r.language === "python")!;
    const before = process.env.CODE_GRAPH_RUNTIME_DIR;
    const empty = mkdtempSync(path.join(tmpdir(), "code-graph-no-runtime-"));
    process.env.CODE_GRAPH_RUNTIME_DIR = empty;
    const errors: string[] = [];
    const shown = console.error;
    console.error = (m: string) => errors.push(m);
    try {
      expect(await printPythonUses({ repo: python.repo, folder: path.join(empty, "no-such-repo"), sha: python.pinned.commit })).toBe(false);
    } finally {
      console.error = shown;
      if (before === undefined) delete process.env.CODE_GRAPH_RUNTIME_DIR;
      else process.env.CODE_GRAPH_RUNTIME_DIR = before;
      rmSync(empty, { recursive: true, force: true });
    }
    expect(errors).toEqual([expect.stringContaining(`bun tests/benchmark/python_runtime.ts ${python.repo}`)]);
  });

  test("a missing pinned repo is named with the command that fetches it, and is not fetched", () => {
    const hono = BENCH_REPOS.find((r) => r.repo === "hono")!;
    const folder = path.join(tmpdir(), `code-graph-no-such-hono-${process.pid}`);
    const before = process.env[hono.fetched!.env];
    process.env[hono.fetched!.env] = folder;
    try {
      const { present, missing } = usesTargets([hono]);
      expect(present).toEqual([]);
      expect(missing).toHaveLength(1);
      expect(missing[0]).toStartWith("hono: ");
      expect(missing[0]).toContain("bun tests/lib/pinned-repo.ts hono");
      expect(existsSync(folder)).toBe(false);
    } finally {
      if (before === undefined) delete process.env[hono.fetched!.env];
      else process.env[hono.fetched!.env] = before;
    }
  });
});

// Python (CODE_GRAPH.md, "H3 for Python judges precision too against the calls seen at runtime,
// only on call lines the tests ran"). The rules first, on plain data: one file, `m.py`, whose named
// symbols are X (id 1), Y (id 2, another symbol of X's name) and the callers 10, 11 and 12.
describe("Python: a use judged on its line against the calls the tests ran", () => {
  const ROWS = [
    row(100, "m.py", NODE_LABELS.file, "m.py", null, 1, 40),
    row(1, "m.py", NODE_LABELS.function, "relay", 100, 1, 2),
    row(2, "m.py", NODE_LABELS.function, "relay", 100, 3, 4),
    row(10, "m.py", NODE_LABELS.function, "a", 100, 10, 19),
    row(11, "m.py", NODE_LABELS.function, "b", 100, 20, 29),
    row(12, "m.py", NODE_LABELS.function, "c", 100, 30, 39),
  ];
  const rolled = rollUp(ROWS, new Set(["__init__"]));
  const at = locator(ROWS, rolled);
  const call = (line: number, callees: number[], explicit = true, lines?: [number, number]): SeenCall => ({ file: "m.py", line, callees, explicit, ...(lines === undefined ? {} : { lines }) });

  test("a use on a line no test ran is unjudged; one where a run call reached X is right; one where the run calls reached only others is wrong", () => {
    const judge = lineJudge([call(11, [1]), call(21, [2])], rolled);
    expect(judge({ file: "m.py", line: 11 }, 1)).toBe("right");
    expect(judge({ file: "m.py", line: 21 }, 1)).toBe("wrong");
    expect(judge({ file: "m.py", line: 31 }, 1)).toBe("unjudged");
    expect(judge({ file: "other.py", line: 11 }, 1)).toBe("unjudged");
  });

  test("a use confirmed only by an implicit call on its line, such as a property's getter, is right", () => {
    expect(lineJudge([call(12, [1], false)], rolled)({ file: "m.py", line: 12 }, 1)).toBe("right");
  });

  test("a line with several calls is right when any of them reached X", () => {
    const judge = lineJudge([call(13, [2]), call(13, [1]), call(13, [])], rolled);
    expect(judge({ file: "m.py", line: 13 }, 1)).toBe("right");
  });

  test("a call that spans lines stands on every line of its span", () => {
    const judge = lineJudge([call(16, [1], true, [14, 16])], rolled);
    expect([14, 15, 16, 17].map((line) => judge({ file: "m.py", line }, 1))).toEqual(["right", "right", "right", "unjudged"]);
  });

  test("an unjudged answer is in neither side of precision and is counted on its own; recall is of the runtime's callers", () => {
    // The tests ran a call to X in `a`, and a call to Y in `b`; `c` never ran.
    const seen = [call(11, [1]), call(21, [2])];
    const q: PythonQuestion = {
      symbol: 1,
      name: "relay",
      file: "m.py",
      sharing: 2,
      key: [{ file: "m.py", line: 11 }],
      answers: {
        "text-word": [{ file: "m.py", line: 11 }, { file: "m.py", line: 21 }, { file: "m.py", line: 31 }, { file: "m.py", line: 3 }],
        "text-call": [{ file: "m.py", line: 21 }],
        graph: [{ file: "m.py", line: 11 }, { file: "m.py", line: 31 }],
      },
    };
    const s = scorePython([q], at, lineJudge(seen, rolled), () => false).symbols.pooled;
    expect(s.questions).toBe(1);
    // text-word: a right, b wrong, c and Y unjudged.
    expect(s.arms["text-word"]).toEqual({ precision: { n: 1, of: 2 }, recall: { n: 1, of: 1 }, unjudged: 2 });
    expect(s.arms["text-call"]).toEqual({ precision: { n: 0, of: 1 }, recall: { n: 0, of: 1 }, unjudged: 0 });
    expect(s.arms.graph).toEqual({ precision: { n: 1, of: 1 }, recall: { n: 1, of: 1 }, unjudged: 1 });
  });

  test("an answer with several uses is right when any is right, and X's own uses are left out", () => {
    const seen = [call(11, [1]), call(12, [2]), call(1, [2])];
    const q: PythonQuestion = {
      symbol: 1,
      name: "relay",
      file: "m.py",
      sharing: 2,
      key: [{ file: "m.py", line: 11 }],
      answers: { "text-word": [{ file: "m.py", line: 12 }, { file: "m.py", line: 11 }, { file: "m.py", line: 1 }], "text-call": [], graph: [] },
    };
    expect(scorePython([q], at, lineJudge(seen, rolled), () => false).symbols.pooled.arms["text-word"].precision).toEqual({ n: 1, of: 1 });
  });

  test("of the runtime uses the graph misses, those at an unresolved call site of that caller are reported, the rest silent", () => {
    const q: PythonQuestion = {
      symbol: 1,
      name: "relay",
      file: "m.py",
      sharing: 2,
      key: [{ file: "m.py", line: 11 }, { file: "m.py", line: 21 }, { file: "m.py", line: 33, lines: [29, 33] }],
      answers: { "text-word": [], "text-call": [], graph: [] },
    };
    // Line 11 is unresolved in `a`; line 29 is unresolved but in `b`, not in `c`, whose call spans 29 to 33.
    const unresolved = (file: string, line: number) => file === "m.py" && (line === 11 || line === 29);
    expect(scorePython([q], at, lineJudge([], rolled), unresolved).missed).toEqual({ n: 3, reported: 1, silent: 2 });
  });

  test("a question whose callers are only X itself is no question", () => {
    const q: PythonQuestion = { symbol: 10, name: "a", file: "m.py", sharing: 1, key: [{ file: "m.py", line: 12 }], answers: { "text-word": [], "text-call": [], graph: [] } };
    expect(scorePython([q], at, lineJudge([], rolled), () => false).symbols.pooled.questions).toBe(0);
  });

  test("the sample is drawn per split by a fixed seed, the same each time, and only from symbols an explicit run call reaches from another", () => {
    const rows = [row(100, "m.py", NODE_LABELS.file, "m.py", null, 1, 400)];
    const seen: SeenCall[] = [];
    for (let i = 0; i < 30; i++) {
      // Thirty symbols of one name and thirty of names their own, each called once from the next caller.
      rows.push(row(1 + i, "m.py", NODE_LABELS.function, "shared", 100, 1 + i * 10, 2 + i * 10), row(200 + i, "m.py", NODE_LABELS.function, `own${i}`, 100, 3 + i * 10, 4 + i * 10));
      rows.push(row(500 + i, "m.py", NODE_LABELS.function, `caller${i}`, 100, 5 + i * 10, 9 + i * 10));
      seen.push(call(6 + i * 10, [1 + i]), call(7 + i * 10, [200 + i]));
    }
    seen.push(call(8, [500], false));
    const rolledHere = rollUp(rows, new Set());
    const input = { rows, rolled: rolledHere, at: locator(rows, rolledHere), seen, graph: [], texts: new Map([["m.py", ""]]), sample: { perSplit: 5, seed: 7 } };
    const first = pythonQuestions(input);
    expect(first.candidates).toBe(60);
    expect(first.questions.filter((q) => q.sharing === 1)).toHaveLength(5);
    expect(first.questions.filter((q) => q.sharing === 30)).toHaveLength(5);
    expect(first.questions.some((q) => q.symbol >= 500)).toBe(false);
    expect(pythonQuestions(input).questions.map((q) => q.symbol)).toEqual(first.questions.map((q) => q.symbol));
  });

  test("the table names each arm's precision, recall and unjudged answers at both levels, and the graph's misses", () => {
    const table = pythonTable("fixture", scorePython([], at, lineJudge([], rolled), () => false));
    for (const arm of ARMS) for (const head of [`${arm} precision`, `${arm} recall`, `${arm} unjudged`]) expect(table).toContain(head);
    expect(table).not.toContain("no call");
    for (const head of ["named symbols, all", "named symbols, name shared by 2 to 4", "files, all", "reported as unresolved", "neither returned nor reported"]) expect(table).toContain(head);
  });

  // May edges are scored apart (CODE_GRAPH.md, Benchmark detail, "Must edges and may edges are scored
  // apart"): the code graph arm stays must edges alone, and a further arm answers by must and may edges.
  test("the arm of must and may edges answers the graph's uses and its may edge uses; the code graph arm stays must edges alone", () => {
    // The tests ran a call to X in `a` and a call to Y in `b`; `c` never ran. The graph has a must edge
    // to X in `a`, and may edges to X in `b` (the call reached Y) and in `c` (never ran).
    const seen = [call(11, [1]), call(21, [2])];
    const q: PythonQuestion = {
      symbol: 1,
      name: "relay",
      file: "m.py",
      sharing: 2,
      key: [{ file: "m.py", line: 11 }],
      answers: { "text-word": [], "text-call": [], graph: [{ file: "m.py", line: 11 }] },
      may: [{ file: "m.py", line: 21 }, { file: "m.py", line: 31 }],
    };
    expect(pythonArmAnswers(q, "graph")).toEqual([{ file: "m.py", line: 11 }]);
    expect(pythonArmAnswers(q, "graph-may")).toEqual([{ file: "m.py", line: 11 }, { file: "m.py", line: 21 }, { file: "m.py", line: 31 }]);
    const s = scorePython([q], at, lineJudge(seen, rolled), () => false).symbols.pooled;
    expect(s.arms.graph).toEqual({ precision: { n: 1, of: 1 }, recall: { n: 1, of: 1 }, unjudged: 0 });
    expect(s.arms["graph-may"]).toEqual({ precision: { n: 1, of: 2 }, recall: { n: 1, of: 1 }, unjudged: 1 });
  });

  test("a may edge use the tests ran adds recall to the arm of must and may edges alone; a question with no may edges scores both graph arms alike", () => {
    const seen = [call(11, [1]), call(21, [1])];
    const key = [{ file: "m.py", line: 11 }, { file: "m.py", line: 21 }];
    const withMay: PythonQuestion = { symbol: 1, name: "relay", file: "m.py", sharing: 2, key, answers: { "text-word": [], "text-call": [], graph: [{ file: "m.py", line: 11 }] }, may: [{ file: "m.py", line: 21 }] };
    const s = scorePython([withMay], at, lineJudge(seen, rolled), () => false);
    expect(s.symbols.pooled.arms.graph.recall).toEqual({ n: 1, of: 2 });
    expect(s.symbols.pooled.arms["graph-may"].recall).toEqual({ n: 2, of: 2 });
    // The graph's misses stay those of must edges: `b` is missed though a may edge answers it.
    expect(s.missed).toEqual({ n: 1, reported: 0, silent: 1 });
    const noMay: PythonQuestion = { ...withMay, may: undefined };
    const t = scorePython([noMay], at, lineJudge(seen, rolled), () => false).symbols.pooled;
    expect(t.arms["graph-may"]).toEqual(t.arms.graph);
  });

  test("the questions carry the graph's may edge uses of X, rolled up as its must edge uses are, apart from the code graph arm's answers", () => {
    const seen = [call(11, [1]), call(21, [1])];
    const { questions } = pythonQuestions({
      rows: ROWS,
      rolled,
      at,
      seen,
      graph: [{ file: "m.py", line: 11, dst: 1 }],
      may: [{ file: "m.py", line: 21, dst: 1 }, { file: "m.py", line: 31, dst: 2 }],
      texts: new Map([["m.py", ""]]),
    });
    const q = questions.find((x) => x.symbol === 1)!;
    expect(q.answers.graph).toEqual([{ file: "m.py", line: 11 }]);
    expect(q.may).toEqual([{ file: "m.py", line: 21 }]);
  });

  test("the Python table shows the arm of must and may edges beside the code graph arm; TypeScript's arms do not change", () => {
    expect([...ARMS]).toEqual(["text-word", "text-call", "graph"]);
    expect([...PYTHON_ARMS]).toEqual(["text-word", "text-call", "graph", "graph-may"]);
    const table = pythonTable("fixture", scorePython([], at, lineJudge([], rolled), () => false));
    for (const head of ["graph-may precision", "graph-may recall", "graph-may unjudged"]) expect(table).toContain(head);
    expect(table).toContain("graph: code graph; graph-may: code graph, must and may edges");
    expect(usesTable("fixture", scoreUses([]))).not.toContain("graph-may");
  });
});

// The same on a small Python package, tests/fixtures/benchmark-uses, whose graph code-graph builds by
// name-based resolution, against a hand-written runtime file. `relay` is a function of two modules,
// pkg/a.py and pkg/b.py; pkg/app.py imports a's and reaches b's through its module. Each expectation
// is counted by hand from the fixture's lines.
describe("Python: what uses X on a fixture package", () => {
  const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "benchmark-uses");
  const RULES = path.join(FIXTURE, "rules");
  let repo = "";
  let sha = "";
  const runtime = JSON.parse(readFileSync(path.join(FIXTURE, "runtime.json"), "utf8")) as RuntimeFile;

  beforeAll(() => {
    repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-uses-")));
    cpSync(FIXTURE, repo, { recursive: true, filter: (from) => !from.startsWith(RULES) });
    for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "fixture"]]) {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    }
    sha = resolveCommit(repo, "HEAD")!;
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  test("a name two symbols share: the text searches return the callers of both, the graph those of the one", async () => {
    const m = await measurePythonUses(repo, sha, "nameBased", runtime);
    const relay = m.questions.filter((q) => q.name === "relay");
    expect(relay.map((q) => q.file).sort()).toEqual(["pkg/a.py", "pkg/b.py"]);
    const a = relay.find((q) => q.file === "pkg/a.py")!;
    const linesIn = (uses: readonly { file: string; line: number }[]) => uses.map((u) => `${u.file}:${u.line}`).sort();
    // Both text searches return b.py's own `def relay(` and `caller_b`'s call of b's relay.
    for (const arm of ["text-word", "text-call"] as const) expect(linesIn(a.answers[arm])).toEqual(expect.arrayContaining(["pkg/b.py:1", "pkg/app.py:19"]));
    expect(linesIn(a.answers.graph)).toEqual(["pkg/a.py:6", "pkg/app.py:11", "pkg/app.py:15", "pkg/app.py:40"]);
  });

  test("precision on run lines, recall of the runtime's callers, at named-symbol and file level, and the graph's misses", async () => {
    const m = await measurePythonUses(repo, sha, "nameBased", runtime);
    expect(m.questions.map((q) => q.name).sort()).toEqual(["deco", "go", "relay", "relay"]);
    const s = m.scores;
    expect(s.symbols.pooled.questions).toBe(4);
    // text-word's answer for deco at `@deco` (app.py:9), a bare decorator, is a call of deco, judged right.
    expect(s.symbols.pooled.arms["text-word"]).toEqual({ precision: { n: 8, of: 12 }, recall: { n: 7, of: 9 }, unjudged: 6 });
    expect(s.symbols.pooled.arms["text-call"]).toEqual({ precision: { n: 7, of: 11 }, recall: { n: 7, of: 9 }, unjudged: 4 });
    // The graph records `@deco` (app.py:9) as a call of deco now, judged right.
    expect(s.symbols.pooled.arms.graph).toEqual({ precision: { n: 4, of: 5 }, recall: { n: 3, of: 9 }, unjudged: 1 });
    expect(s.symbols.bySharing["2 to 4"].questions).toBe(2);
    expect(s.files.arms["text-word"]).toEqual({ precision: { n: 2, of: 3 }, recall: { n: 2, of: 3 }, unjudged: 1 });
    expect(s.files.arms.graph).toEqual({ precision: { n: 1, of: 1 }, recall: { n: 1, of: 3 }, unjudged: 0 });
    // b's relay is missed at `greet`, `caller_b` and `shadow`, each unresolved there, and at `patched`,
    // whose `relay` the tests rebound to b's while the graph links a's: silent. Runner.go is missed at
    // two unresolved calls.
    expect(s.missed).toEqual({ n: 6, reported: 5, silent: 1 });
  });
});

// The three rules that read a Python call as Python runs it, on plain data. One file, `d.py`:
// `logged` (id 1) holds the closure `wrapper` (id 2); `tagged` (id 3) holds `apply` (id 4), which
// holds `inner` (id 5). `pay` (id 6) is written under `@logged`, `ship` (id 7) under `@tagged(...)`,
// `refund` (id 8) under no decorator; `Box.pay` (id 9) and `Bag.pay` (id 12) share a name, both under
// `@logged`. The callers are `checkout` (id 20) and `other` (id 21).
describe("Python: a call to a decorated symbol, followed through its decorator's closure", () => {
  const TEXT = [
    "def logged(f):", //  1
    "    def wrapper(*a):", //  2
    "        return f(*a)", //  3
    "    return wrapper", //  4
    "def tagged(label):", //  5
    "    def apply(f):", //  6
    "        def inner(*a):", //  7
    "            return f(*a)", //  8
    "        return inner", //  9
    "    return apply", // 10
    "@logged", // 11
    "def pay(x):", // 12
    "    return x", // 13
    "@tagged(", // 14
    "    'slow',", // 15
    ")", // 16
    "def ship(x):", // 17
    "    return x", // 18
    "def refund(x):", // 19
    "    return x", // 20
    "class Box:", // 21
    "    @logged", // 22
    "    def pay(self):", // 23
    "        return 1", // 24
    "class Bag:", // 25
    "    @logged", // 26
    "    def pay(self):", // 27
    "        return 2", // 28
    "def checkout(box):", // 29
    "    a = pay(1)", // 30
    "    b = ship(2)", // 31
    "    c = logged(refund)(3)", // 32
    "    d = box.pay()", // 33
    "    e = run(pay=4)", // 34
    "def other():", // 35
    "    return 0", // 36
  ].join("\n");
  const ROWS = [
    row(100, "d.py", NODE_LABELS.file, "d.py", null, 1, 36),
    row(1, "d.py", NODE_LABELS.function, "logged", 100, 1, 4),
    row(2, "d.py", NODE_LABELS.function, "wrapper", 1, 2, 3),
    row(3, "d.py", NODE_LABELS.function, "tagged", 100, 5, 10),
    row(4, "d.py", NODE_LABELS.function, "apply", 3, 6, 9),
    row(5, "d.py", NODE_LABELS.function, "inner", 4, 7, 8),
    row(6, "d.py", NODE_LABELS.function, "pay", 100, 11, 13),
    row(7, "d.py", NODE_LABELS.function, "ship", 100, 14, 18),
    row(8, "d.py", NODE_LABELS.function, "refund", 100, 19, 20),
    row(10, "d.py", NODE_LABELS.type, "Box", 100, 21, 24),
    row(9, "d.py", NODE_LABELS.method, "pay", 10, 22, 24),
    row(11, "d.py", NODE_LABELS.type, "Bag", 100, 25, 28),
    row(12, "d.py", NODE_LABELS.method, "pay", 11, 26, 28),
    row(20, "d.py", NODE_LABELS.function, "checkout", 100, 29, 34),
    row(21, "d.py", NODE_LABELS.function, "other", 100, 35, 36),
  ];
  const texts = new Map([["d.py", TEXT]]);
  const rolled = rollUp(ROWS, new Set(["__init__"]));
  const call = (line: number, callees: number[], caller?: number): SeenCall => ({ file: "d.py", line, callees, explicit: true, ...(caller === undefined ? {} : { caller }) });
  // Applying each decorator, as the tests load the file: `@logged` reaches logged, `@tagged(...)` tagged and its `apply`.
  const LOADED = [call(11, [1], 100), call(14, [3], 100), call(14, [4], 100), call(22, [1], 10), call(26, [1], 10)];
  const reached = (seen: readonly SeenCall[], line: number) => seen.filter((c) => c.line === line).flatMap((c) => c.callees);

  test("a decorator's name is the last of its dotted name, over all its lines, up to the def; one that is no name is left out", () => {
    expect(decoratorsAt(TEXT, 11)).toEqual([{ name: "logged", first: 11, last: 11 }]);
    expect(decoratorsAt(TEXT, 14)).toEqual([{ name: "tagged", first: 14, last: 16 }]);
    expect(decoratorsAt(TEXT, 19)).toEqual([]);
    expect(decoratorsAt(["@pkg.cache", "@(lambda f: f)", "@ app.route('/')", "async def f():", "    pass"].join("\n"), 1)).toEqual([
      { name: "cache", first: 1, last: 1 },
      { name: "route", first: 3, last: 3 },
    ]);
  });

  test("a call that ran only the decorator's closure, which calls X, reaches X and not the decorator, in the judge and the key", () => {
    const seen = throughDecorators([...LOADED, call(30, [2], 20), call(3, [6], 2), call(32, [1], 20)], ROWS, rolled, texts);
    expect(reached(seen, 30)).toEqual([6]);
    const judge = lineJudge(seen, rolled);
    expect(judge({ file: "d.py", line: 30 }, 6)).toBe("right");
    expect(judge({ file: "d.py", line: 30 }, 1)).toBe("wrong");
    const at = locator(ROWS, rolled);
    const { questions } = pythonQuestions({ rows: ROWS, rolled, at, seen, graph: [], texts });
    expect(questions.find((q) => q.symbol === 6)?.key).toContainEqual({ file: "d.py", line: 30 });
    expect(questions.find((q) => q.symbol === 1)?.key).not.toContainEqual({ file: "d.py", line: 30 });
  });

  test("a decorator factory's closure, nested twice in it, counts too, and for the factory no more", () => {
    const seen = throughDecorators([...LOADED, call(31, [5], 20), call(8, [7], 5)], ROWS, rolled, texts);
    expect(reached(seen, 31)).toEqual([7]);
  });

  test("a closure of a decorator X is not written under stays as before: the call reaches the decorator alone", () => {
    // `logged(refund)(3)` runs wrapper, which calls refund; refund is written under no decorator.
    const seen = throughDecorators([...LOADED, call(32, [1], 20), call(32, [2], 20), call(3, [8], 2)], ROWS, rolled, texts);
    expect(reached(seen, 32)).toEqual([1, 2]);
    expect(lineJudge(seen, rolled)({ file: "d.py", line: 32 }, 8)).toBe("wrong");
  });

  test("the decorator must resolve to the closure's function: a decorator never seen applied counts for nothing", () => {
    const seen = throughDecorators([call(30, [2], 20), call(3, [6], 2)], ROWS, rolled, texts);
    expect(reached(seen, 30)).toEqual([2]);
  });

  test("X's name must be written as called on the line: a keyword of its name is no call of it", () => {
    const seen = throughDecorators([...LOADED, call(34, [2], 20), call(3, [6], 2)], ROWS, rolled, texts);
    expect(reached(seen, 34)).toEqual([2]);
  });

  test("two symbols of one name the closure forwarded to: the call may have reached either, so neither is a use nor judged, and the decorator gets no use either", () => {
    const seen = throughDecorators([...LOADED, call(33, [2], 20), call(3, [9], 2), call(3, [12], 2)], ROWS, rolled, texts);
    expect(reached(seen, 33)).toEqual([]);
    expect(seen.find((c) => c.line === 33)?.unsure).toEqual([9, 12]);
    const judge = lineJudge(seen, rolled);
    expect(judge({ file: "d.py", line: 33 }, 9)).toBe("unjudged");
    expect(judge({ file: "d.py", line: 33 }, 8)).toBe("wrong");
    expect(judge({ file: "d.py", line: 33 }, 1)).toBe("wrong");
  });

  test("a bare decorator `@obj.x` is a call of x: the closure call on it is followed to x, as for `obj.x(f)`", () => {
    // Line 37 of this text is `@box.pay`, a bare decorator above a definition, which ran wrapper.
    const bare = new Map([["d.py", `${TEXT}\n@box.pay\ndef later():\n    return 0`]]);
    const seen = throughDecorators([...LOADED, call(37, [2], 100), call(3, [6], 2)], ROWS, rolled, bare);
    expect(reached(seen, 37)).toEqual([6]);
    const judge = lineJudge(seen, rolled);
    expect(judge({ file: "d.py", line: 37 }, 6)).toBe("right");
    expect(judge({ file: "d.py", line: 37 }, 1)).toBe("wrong");
  });

  test("a bare decorator whose last name is another, `@box.payment`, is no call of x", () => {
    const bare = new Map([["d.py", `${TEXT}\n@box.payment\ndef later():\n    return 0`]]);
    const seen = throughDecorators([...LOADED, call(37, [2], 100), call(3, [6], 2)], ROWS, rolled, bare);
    expect(reached(seen, 37)).toEqual([2]);
  });
});

// A bare decorator, a name or a dotted name, is a call of it on its line (CODE_GRAPH.md, "What a
// call site is"), read from the tokens of its line.
describe("Python: a bare decorator is a call", () => {
  test("`@d` and `@obj.x` are bare, a comment after them allowed", () => {
    const text = ["@cache", "@ obj.x  # cached", "def f():", "    pass"].join("\n");
    expect([...bareDecoratorLines(text)]).toEqual([1, 2]);
  });

  test("a decorator of any other shape is not bare: `@d(...)`, `@obj.x()`, a call over lines, a subscript, a parenthesized expression, a line ended by a backslash", () => {
    const text = ["@cache()", "@obj.x()", "@tagged(", "    'slow',", ")", "@hooks[pick()]", "@items[0].x", "@(lambda f: f)", "@d \\", "    .x", "def f():", "    pass"].join("\n");
    expect([...bareDecoratorLines(text)]).toEqual([]);
  });

  test("text in a string or a comment is never a bare decorator", () => {
    const text = ["def f():", '    """Use it as:', "", "    @cache", '    """', "    # @cache", "    x = '@cache'", "    y = rb'''", "@cache", "'''", "    return x @ y"].join("\n");
    expect([...bareDecoratorLines(text)]).toEqual([]);
  });

  test("a bare decorator's call is a use in the key, as `@d(...)` is; an answer on the bare line is judged as any call", () => {
    // `deco` (id 1) is applied bare above `a` (id 10) at line 11, and called as a factory above `b` (id 11) at line 21.
    const lines = Array.from({ length: 30 }, () => "    pass");
    lines[0] = "def deco(f=None):";
    lines[10] = "@deco";
    lines[11] = "def a():";
    lines[20] = "@deco()";
    lines[21] = "def b():";
    const texts = new Map([["m.py", lines.join("\n")]]);
    const rows = [row(100, "m.py", NODE_LABELS.file, "m.py", null, 1, 30), row(1, "m.py", NODE_LABELS.function, "deco", 100, 1, 2), row(10, "m.py", NODE_LABELS.function, "a", 100, 11, 19), row(11, "m.py", NODE_LABELS.function, "b", 100, 21, 29)];
    const rolled = rollUp(rows, new Set(["__init__"]));
    const at = locator(rows, rolled);
    const seen: SeenCall[] = [11, 21].map((line) => ({ file: "m.py", line, callees: [1], explicit: true, caller: 100 }));
    const { questions } = pythonQuestions({ rows, rolled, at, seen, graph: [], texts });
    const q = questions.find((x) => x.symbol === 1)!;
    expect(q.key).toEqual([{ file: "m.py", line: 11 }, { file: "m.py", line: 21 }]);
    const judge = lineJudge(seen, rolled);
    expect(judge({ file: "m.py", line: 11 }, 1)).toBe("right");
    expect(judge({ file: "m.py", line: 21 }, 1)).toBe("right");
    const answered: PythonQuestion = { ...q, answers: { "text-word": [{ file: "m.py", line: 11 }, { file: "m.py", line: 21 }], "text-call": [{ file: "m.py", line: 21 }], graph: [] } };
    const s = scorePython([answered], at, judge, () => false).symbols.pooled;
    expect(s.arms["text-word"]).toEqual({ precision: { n: 2, of: 2 }, recall: { n: 2, of: 2 }, unjudged: 0 });
    // text-call finds `deco(` alone, so it misses the bare line's use.
    expect(s.arms["text-call"]).toEqual({ precision: { n: 1, of: 1 }, recall: { n: 1, of: 2 }, unjudged: 0 });
  });
});

// The runtime edges mapped to the graph's nodes, on plain nodes: `shop.py` holds `Account` (id 2),
// its `__init__` (id 3), `Savings(Account)` (id 4), which inherits it, and the callers `run` (id 5)
// and `make` (id 6).
describe("Python: the calls seen, mapped as Python runs them", () => {
  const node = (id: number, kind: string, qualified: string, start: number, end: number, unnamed = false): RuntimeNode => ({ id, path: "shop.py", kind, name: qualified.slice(qualified.lastIndexOf(".") + 1), qualified, start, end, unnamed });
  const NODES = new Map([
    [
      "shop.py",
      [
        node(1, NODE_LABELS.file, "shop", 1, 40),
        node(2, NODE_LABELS.type, "Account", 1, 3),
        node(3, NODE_LABELS.method, "Account.__init__", 2, 3),
        node(4, NODE_LABELS.type, "Savings", 5, 6),
        node(5, NODE_LABELS.function, "run", 10, 20),
        node(6, NODE_LABELS.function, "make", 21, 30),
        node(7, NODE_LABELS.function, "pick", 31, 32, true),
        node(8, NODE_LABELS.function, "pick", 31, 32, true),
      ],
    ],
  ]);
  const init: RuntimeEdge["callee"] = ["shop.py", 2, "Account.__init__"];
  const edge = (line: number, cls?: [string | null, string], caller: RuntimeEdge["caller"] = ["shop.py", 10, "run"]): RuntimeEdge => ({
    caller,
    callee: init,
    line,
    kind: "explicit",
    via: cls === undefined ? "call" : "construct",
    count: 1,
    ...(cls === undefined ? {} : { class: cls }),
  });

  test("constructing a subclass that inherits __init__ reaches the subclass, not the class that defines __init__", () => {
    expect(seenCalls([edge(11, ["shop.py", "Savings"])], NODES)[0]!.callees).toEqual([4]);
  });

  test("constructing the class that defines __init__ reaches that class; a call of __init__ that is no construction stays the method's", () => {
    const [own, plain] = seenCalls([edge(12, ["shop.py", "Account"]), edge(13)], NODES);
    expect(own!.callees).toEqual([2]);
    expect(rollUp([row(1, "shop.py", NODE_LABELS.file, "shop.py", null, 1, 40), row(2, "shop.py", NODE_LABELS.type, "Account", 1, 1, 3), row(3, "shop.py", NODE_LABELS.method, "__init__", 2, 2, 3)], new Set(["__init__"])).get(plain!.callees[0]!)).toBe(2);
  });

  test("a class constructed that maps to no node: its inherited __init__ counts for no class; its own __init__ for its class", () => {
    const [other, same] = seenCalls([edge(14, ["shop.py", "test_open.<locals>.Local"]), edge(15, [null, "Account"])], new Map([["shop.py", NODES.get("shop.py")!.filter((n) => n.id !== 2)]]));
    expect(other!.callees).toEqual([]);
    expect(same!.callees).toEqual([3]);
  });

  test("a class defined in a function, named with `<locals>`, is the class its construction reaches", () => {
    // `test_open` (id 9, lines 41-46) defines `Local(Account)` (id 10, lines 42-43), which the graph names `Local`.
    const nodes = new Map([["shop.py", [...NODES.get("shop.py")!, node(9, NODE_LABELS.function, "test_open", 41, 46), node(10, NODE_LABELS.type, "Local", 42, 43)]]]);
    const [local] = seenCalls([edge(45, ["shop.py", "test_open.<locals>.Local"], ["shop.py", 41, "test_open"])], nodes);
    expect(local).toEqual({ file: "shop.py", line: 45, explicit: true, callees: [10], caller: 9 });
  });

  test("a call whose caller maps to no node still reaches its callee on its line", () => {
    // Two lambdas start on line 31: the caller is one of several, which maps to no node.
    const [c] = seenCalls([{ caller: ["shop.py", 31, "<lambda>"], callee: ["shop.py", 21, "make"], line: 31, kind: "explicit", via: "call", count: 1 }], NODES);
    expect(c).toEqual({ file: "shop.py", line: 31, explicit: true, callees: [6] });
    expect(lineJudge([c!], new Map())({ file: "shop.py", line: 31 }, 6)).toBe("right");
  });
});

// The three rules on a small Python package, tests/fixtures/benchmark-uses/rules, against the
// runtime file python_runtime.py wrote for it. pkg/deco.py holds `logged` and the factory `tagged`;
// pkg/shop.py writes `pay` under `@logged` and `ship` under `@tagged("slow")`, and `Savings`
// inherits `Account.__init__`; pkg/app.py calls them, and `refund` from two lambdas on one line.
describe("Python: the three rules on a fixture package", () => {
  const RULES = path.join(import.meta.dir, "..", "fixtures", "benchmark-uses", "rules");
  let repo = "";
  let sha = "";
  const runtime = JSON.parse(readFileSync(path.join(RULES, "runtime.json"), "utf8")) as RuntimeFile;

  beforeAll(() => {
    repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-uses-rules-")));
    cpSync(RULES, repo, { recursive: true });
    for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "fixture"]]) {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    }
    sha = resolveCommit(repo, "HEAD")!;
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  test("each rule's use is in the key, and its negative is not", async () => {
    const m = await measurePythonUses(repo, sha, "nameBased", runtime);
    const keyOf = (name: string) => m.questions.find((q) => q.name === name)!.key.map((u) => `${u.file}:${u.line}`).sort();
    // `pay(1)` and `ship("box")` ran only the decorators' closures: the uses are of pay and ship, and
    // not of logged or tagged. `logged(refund)(2)` at app.py:14 ran logged's closure, which called
    // refund, written under no decorator: a use of logged, not of refund.
    expect(keyOf("pay")).toEqual(["pkg/app.py:6", "pkg/deco.py:3"]);
    expect(keyOf("ship")).toEqual(["pkg/app.py:10", "pkg/deco.py:11"]);
    expect(keyOf("logged")).not.toContain("pkg/app.py:6");
    expect(keyOf("tagged")).not.toContain("pkg/app.py:10");
    expect(keyOf("refund")).not.toContain("pkg/app.py:14");
    expect(keyOf("logged")).toContain("pkg/app.py:14");
    // The bare `@logged` at shop.py:4 is a call of logged, so a use of it; `@tagged("slow")` at
    // shop.py:9 writes a call of tagged.
    expect(keyOf("logged")).toContain("pkg/shop.py:4");
    expect(keyOf("tagged")).toContain("pkg/shop.py:9");
    // `Savings("ana")` is a use of Savings alone; `Account("bo")` of Account.
    expect(keyOf("Savings")).toEqual(["pkg/app.py:18"]);
    expect(keyOf("Account")).toEqual(["pkg/app.py:22"]);
    // The lambdas on app.py:26 map to no node, and their call of refund still counts.
    expect(keyOf("refund")).toContain("pkg/app.py:26");
  });

  test("the uses each rule confirms are judged right, and the negatives wrong", async () => {
    const m = await measurePythonUses(repo, sha, "nameBased", runtime);
    expect(m.questions.map((q) => q.name).sort()).toEqual(["Account", "Savings", "logged", "pay", "refund", "ship", "tagged"]);
    // Of text-word's ten judged answers, two are wrong: refund at `wrapped_refund` (app.py:14) and
    // Account at `class Savings(Account)` (shop.py:23), whose line ran Savings' class body alone.
    // The eight import lines are unjudged, and logged at the bare `@logged` (shop.py:4) is right.
    // The key is of eleven callers: logged's are wrapped_refund and shop.py, by the bare `@logged`.
    expect(m.scores.symbols.pooled.arms["text-word"]).toEqual({ precision: { n: 8, of: 10 }, recall: { n: 8, of: 11 }, unjudged: 8 });
    expect(m.scores.symbols.pooled.arms["text-call"]).toEqual({ precision: { n: 7, of: 7 }, recall: { n: 7, of: 11 }, unjudged: 0 });
    // The graph's eighth right answer is logged at the bare `@logged` (shop.py:4), now a call.
    expect(m.scores.symbols.pooled.arms.graph.precision).toEqual({ n: 8, of: 8 });
  });
});
