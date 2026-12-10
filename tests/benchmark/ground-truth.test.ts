// The benchmark's ground truths on small fixtures (trustmybot/tmb#244): Python's own parser's
// functions and the function each call belongs to, by Python's rules; and, for TypeScript, which
// calls the compiler declares as a node of the graph, and the kind of code each call is, for the
// false negatives by cause. Every expectation is written from the rule, by hand.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveCommit } from "../../src/git-source.ts";
import { compilerProgram } from "./typescript_edges.ts";
import { missedTypes as missedPythonTypes, pythonGroundTruth, groundTruthCounts, TYPE_CAUSES, typeFalseNegativesByCause } from "./python.ts";
import { CAUSES, causeOf, compilerTypes, declaresANode, missedTypes, TYPE_CONSTRUCTS, type TypeConstruct, typeMissesByConstruct } from "./typescript.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const PYTHON = [
  "import functools", // 1
  "", // 2
  "def deco(f):", // 3
  "    return functools.wraps(f)(f)", // 4
  "", // 5
  "@deco", // 6
  "@functools.lru_cache()", // 7
  "def total(items=list()):", // 8
  "    key = lambda x: x.price", // 9
  "    return sum(map(key, items))", // 10
  "", // 11
  "class Cart:", // 12
  "    tax = round(0.08, 2)", // 13
  "    async def add(self, x):", // 14
  "        def inner():", // 15
  "            return len(x)", // 16
  "        return inner()", // 17
  "",
].join("\n");

const METHOD = [
  "def deco():", // 1
  "    return lambda f: f", // 2
  "", // 3
  "def make():", // 4
  "    return 1", // 5
  "", // 6
  "class Box:", // 7
  "    @deco()", // 8: runs where `build` is defined, in the class body
  "    def build(self, x=make()):", // 9: the default too
  "        return make()", // 10: the method's own
  "",
].join("\n");

// Overload stubs are one function (trustmybot/tmb#368): `typing.overload` and
// `typing_extensions.overload`, however the file names them; a decorator that only shares the name
// is not it.
const STUBS = [
  "import typing as t", // 1
  "from typing_extensions import overload as alt", // 2
  "from glaze import overload", // 3
  "", // 4
  "@t.overload", // 5
  "def roll(n: int) -> int: ...", // 6
  "@t.overload", // 7
  "def roll(n: str) -> str:", // 8
  "    return check(n)", // 9: a stub's call belongs to the code around it
  "def roll(n):", // 10
  "    return n", // 11
  "", // 12
  "class Wheel:", // 13
  "    @alt", // 14
  "    def spin(self, x: int) -> int: ...", // 15
  "    def spin(self, x):", // 16
  "        return x", // 17
  "", // 18
  "@overload", // 19: glaze's, not typing's
  "def coil(x): ...", // 20
  "class Gear:", // 21
  "    @alt", // 22: stubs no definition follows are one function together
  "    def mesh(self, x: int) -> int: ...", // 23
  "    @alt", // 24
  "    def mesh(self, x: str) -> str:", // 25
  "        return grind(x)", // 26: that function's call
  "",
].join("\n");

const hasPython = spawnSync("python3", ["-I", "-c", "pass"]).status === 0;

describe("Python's own parser as the ground truth", () => {
  if (!hasPython) {
    console.warn("skipped: Python's ground truth: no python3 on PATH");
    test.skip("Python's ground truth (skipped: no python3 on PATH)", () => {});
    return;
  }

  test("every def, async def and lambda is a function, its lines starting at its first decorator", () => {
    const { functions } = groundTruthCounts(pythonGroundTruth(new Map([["cart.py", PYTHON]])));
    expect(functions.get("cart.py")).toEqual(["14-17", "15-16", "3-4", "6-10", "9-9"]);
  });

  test("a call belongs to the function whose body runs it; decorators, defaults and a class body's calls to the code around them", () => {
    const { calls } = groundTruthCounts(pythonGroundTruth(new Map([["cart.py", PYTHON]])));
    expect(Object.fromEntries(calls)).toEqual({
      // `wraps(f)` and the call of its result.
      "cart.py:3-4": 2,
      // The bare `@deco`, `lru_cache()` and `list()` run where `total` is defined; `round` in the class body.
      "cart.py:": 4,
      "cart.py:6-10": 2,
      "cart.py:15-16": 1,
      "cart.py:14-17": 1,
    });
  });

  // Python has no decorator on a parameter; what runs where a method is defined is its decorators
  // and its parameters' defaults, and they belong to the class body around it (trustmybot/tmb#317).
  test("a method's decorator and its parameter's default belong to the class around it, its body's calls to the method", () => {
    const { functions, calls } = groundTruthCounts(pythonGroundTruth(new Map([["box.py", METHOD]])));
    expect(functions.get("box.py")).toEqual(["1-2", "2-2", "4-5", "8-10"]);
    // The ground truth counts a class body's calls for the file.
    expect(Object.fromEntries(calls)).toEqual({ "box.py:": 2, "box.py:8-10": 1 });
  });

  test("an @overload stub is no function, and its body's calls belong to the code around it; stubs no definition follows are one function", () => {
    const { functions, calls } = groundTruthCounts(pythonGroundTruth(new Map([["wheel.py", STUBS]])));
    expect(functions.get("wheel.py")).toEqual(["10-11", "16-17", "19-20", "22-26"]);
    // `check(n)` and the six bare decorators, each a call of the code around its `def`, a class body's counted for the file.
    expect(Object.fromEntries(calls)).toEqual({ "wheel.py:": 7, "wheel.py:22-26": 1 });
  });

  test("a bare decorator, a name or a dotted name, is a call and a site of the code around; one of another shape is neither", () => {
    const text = ["@cache", "@app.hooks.before", "@handlers[0]", "def run():", "    return 1", "", "class Job:", "    @property", "    def size(self):", "        return 0", ""].join("\n");
    const ref = pythonGroundTruth(new Map([["deco.py", text]]));
    expect(Object.fromEntries(groundTruthCounts(ref).calls)).toEqual({ "deco.py:": 3 });
    const file = ref.files["deco.py"] as { sites: [number, number, number, string[], string][] };
    expect(file.sites.map(([, line, character, names, shape]) => [line, character, names, shape])).toEqual([
      [1, 1, ["cache"], "name"],
      [2, 11, ["before"], "chain"],
      [8, 5, ["property"], "name"],
    ]);
  });

  test("a file Python cannot parse is named, not scored", () => {
    const { functions, errors } = groundTruthCounts(pythonGroundTruth(new Map([["bad.py", "def (:\n"]])));
    expect(functions.has("bad.py")).toBe(false);
    expect(errors).toEqual([expect.stringContaining("bad.py: SyntaxError")]);
  });

  test("files are the files Python parses; types are every class, its lines from its first decorator, with where it is written", () => {
    const { types, errors } = groundTruthCounts(pythonGroundTruth(new Map([["shapes.py", CLASSES], ["bad.py", "class (:\n"]])));
    expect([...types.keys()]).toEqual(["shapes.py"]);
    expect(errors).toEqual([expect.stringContaining("bad.py: SyntaxError")]);
    expect(types.get("shapes.py")).toEqual([
      { lines: "1-2", cause: TYPE_CAUSES.file },
      { lines: "11-12", cause: TYPE_CAUSES.function },
      { lines: "14-15", cause: TYPE_CAUSES.block },
      { lines: "17-18", cause: TYPE_CAUSES.function },
      { lines: "3-9", cause: TYPE_CAUSES.file },
      { lines: "5-6", cause: TYPE_CAUSES.class },
      { lines: "8-8", cause: TYPE_CAUSES.function },
    ]);
  });

  test("the types the graph misses are paired back to their cause one to one and counted by it", () => {
    const { types } = groundTruthCounts(pythonGroundTruth(new Map([["shapes.py", CLASSES]])));
    const missed = missedPythonTypes(types, new Map([["shapes.py", ["5-6", "11-12", "17-18", "99-99"]]]));
    expect(missed).toEqual([
      { file: "shapes.py", lines: "5-6", cause: TYPE_CAUSES.class },
      { file: "shapes.py", lines: "11-12", cause: TYPE_CAUSES.function },
      { file: "shapes.py", lines: "17-18", cause: TYPE_CAUSES.function },
    ]);
    expect(typeFalseNegativesByCause(missed)).toEqual({ [TYPE_CAUSES.function]: 2, [TYPE_CAUSES.class]: 1 });
  });
});

// Every `class` statement is a type for the ground truth, wherever it is written; the cause says where.
const CLASSES = [
  "class Plain:", // 1: at file level
  "    pass", // 2
  "@dataclass", // 3: starts at its decorator
  "class Outer:", // 4
  "    class Inner:", // 5: inside a class
  "        pass", // 6
  "    def method(self):", // 7
  "        class InMethod: ...", // 8: inside a function, though the function is in a class
  "        return InMethod", // 9
  "def make():", // 10
  "    class Local:", // 11: inside a function
  "        pass", // 12
  "if TYPE_CHECKING:", // 13
  "    class Guarded:", // 14: in a block at file level
  "        pass", // 15
  "async def build():", // 16
  "    class Built:", // 17
  "        pass", // 18
  "",
].join("\n");

const CART = [
  "export class Cart {",
  "  total() { return 1; }",
  "  static make() { return new Cart(); }",
  "}",
  "export function helper() { return 1; }",
  "export const arrow = () => 2;",
  "function makeData() { return () => 3; }",
  "export const data = makeData();",
  "export interface Shape { area(): number }",
  "",
].join("\n");

// Each call's line, its callee, and the cause the rule gives, or null when the compiler declares
// the callee as no node of the graph.
const USE: [string, string, string | null][] = [
  ['import * as ns from "./cart";', "", null],
  ['import { Cart, helper, arrow, data, type Shape } from "./cart";', "", null],
  ["const { picked } = { picked: () => 4 };", "", null],
  ["export function use(s: Shape, typed: Cart, cb: () => void) {", "", null],
  ["  helper();", "helper", CAUSES.direct],
  ["  arrow();", "arrow", CAUSES.direct],
  ["  data();", "data", CAUSES.data],
  ["  picked();", "picked", CAUSES.destructured],
  ["  ns.helper();", "helper", CAUSES.moduleOrClass],
  ["  Cart.make();", "make", CAUSES.moduleOrClass],
  ["  const c = new Cart();", "Cart", CAUSES.construct],
  ["  c.total();", "total", CAUSES.made],
  ["  typed.total();", "total", CAUSES.written],
  ["  new Cart().total();", "total", CAUSES.chain],
  // A signature with no body, a parameter and a local holding no function written there: no node.
  ["  s.area();", "area", CAUSES.written],
  ["  cb();", "cb", null],
  ["  const local = helper;", "", null],
  ["  local();", "local", null],
  // A local holding a function written there: the function is a node.
  ["  const inner = () => 5;", "", null],
  ["  inner();", "inner", CAUSES.direct],
  ["}", "", null],
];

// "Node labels": only a name the whole file can see is a global variable. A name a `let` or
// `const` of a loop or a block, or a catch, binds at the top of a file is a local, which is no
// node; a `var` there is seen by the whole file, so it is a global variable (trustmybot/tmb#341); a
// function written as a value is a node wherever it is bound. Each callee, and whether the compiler's declaration
// of it is a node of the graph.
const TOP = [
  "function pick() { return () => 1; }",
  "const pairs = [[1, pick()]] as const;",
  "const table = { a: pick() };",
  "const data = pick();",
  "export const { spread } = { spread: pick() };",
  "data(); spread();",
  "for (const [, fn] of pairs) fn();",
  "for (let i = 0, step = pick(); i < 1; i++) step();",
  "for (const key in table) key();",
  "for (var hoisted of [pick()]) hoisted();",
  "{ const inBlock = pick(); inBlock(); }",
  "{ const arrowInBlock = () => 2; arrowInBlock(); }",
  "try { pick(); } catch (failed) { failed(); }",
  "try { pick(); } catch ({ handle }) { handle(); }",
  "",
];
/** The callee each call of top.ts names, and whether the compiler declares it as a node. */
const TOP_WANT: Record<string, boolean> = {
  data: true,
  spread: true,
  fn: false,
  step: false,
  key: false,
  hoisted: true,
  inBlock: false,
  failed: false,
  handle: false,
  arrowInBlock: true,
};

let repo: string;
beforeAll(() => {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-ref-")));
  writeFileSync(path.join(repo, "cart.ts"), CART);
  writeFileSync(path.join(repo, "use.ts"), `${USE.map(([line]) => line).join("\n")}\n`);
  writeFileSync(path.join(repo, "top.ts"), TOP.join("\n"));
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  }
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("the TypeScript compiler as the ground truth for edge recall", () => {
  test("a call counts when the compiler declares its callee as a node, and each is the kind of code its syntax says", () => {
    const program = compilerProgram(repo, resolveCommit(repo, "HEAD")!);
    // The calls made in use(), with the line and the callee's name as the compiler sees them.
    const got = program
      .calls("use.ts")
      .filter((c) => c.line >= 5)
      .map((c) => [c.line, c.callee?.text ?? "", declaresANode(c, program.checkerOf("use.ts")) ? causeOf(c, program.checkerOf("use.ts")) : null]);
    const want = USE.flatMap(([, callee, cause], i) => (callee === "" ? [] : [[i + 1, callee, cause]]));
    // `new Cart().total()` holds two calls on one line: the construction too, inside the outer call.
    want.splice(want.findIndex(([, , cause]) => cause === CAUSES.chain) + 1, 0, [14, "Cart", CAUSES.construct]);
    expect(got).toEqual(want);
  });
});

describe("the ground truth's nodes follow the Local row of Node labels", () => {
  test("a name bound by a loop, a block or a catch at the top of a file is a local, and no node", () => {
    const program = compilerProgram(repo, resolveCommit(repo, "HEAD")!);
    const got: Record<string, boolean> = {};
    for (const c of program.calls("top.ts")) {
      const name = c.callee?.text;
      if (name !== undefined && name in TOP_WANT) got[name] = declaresANode(c, program.checkerOf("top.ts"));
    }
    expect(got).toEqual(TOP_WANT);
  });
});

// "Node labels": a type is a named shape that holds members; its cases name a class and an
// interface, and a namespace as a type (Edge case 2). Each line is numbered; the want is written by
// hand from those rules.
const TYPES = [
  "export class Cart {", // 1
  "  static Line = class {};", // 2: a class expression, a field's value
  "}", // 3
  "@sealed", // 4
  "abstract class Base {}", // 5: starts at its decorator
  "export default class {}", // 6: no name, no type
  "const Made = class {", // 7: a file-level name's value, from the declaration
  "};", // 8
  "const Own = (class Named {});", // 9
  "make(class {});", // 10: bound to no name
  "interface Item { price: number }", // 11
  "interface Item { name: string }", // 12: a merged interface is two declarations
  "enum Color { Red }", // 13
  "type Shape = { area(): number };", // 14
  "type Wrapped = ({ x: 1 });", // 15
  "type Id = string | number;", // 16: no members
  "type Both = Item & { y: 2 };", // 17
  "type Keys = { [K in 'a']: K };", // 18: a mapped type
  "namespace Outer.Inner {", // 19: two namespaces
  "  export interface Deep {}", // 20
  "}", // 21
  "declare module 'pkg' { }", // 22: named by a string
  "declare global { }", // 23
  "function f() { class Local {} }", // 24
  "",
].join("\n");

describe("the TypeScript compiler as the ground truth for type recall", () => {
  test("each type of Node labels and its cases, by its lines and construct; a shape with no name or no members is none", () => {
    const rows: [string, TypeConstruct][] = [
      ["1-3", TYPE_CONSTRUCTS.classDeclaration],
      ["2-2", TYPE_CONSTRUCTS.classExpression],
      ["4-5", TYPE_CONSTRUCTS.classDeclaration],
      ["7-8", TYPE_CONSTRUCTS.classExpression],
      ["9-9", TYPE_CONSTRUCTS.classExpression],
      ["11-11", TYPE_CONSTRUCTS.interface],
      ["12-12", TYPE_CONSTRUCTS.interface],
      ["13-13", TYPE_CONSTRUCTS.enum],
      ["14-14", TYPE_CONSTRUCTS.objectAlias],
      ["15-15", TYPE_CONSTRUCTS.objectAlias],
      ["19-21", TYPE_CONSTRUCTS.namespace],
      ["19-21", TYPE_CONSTRUCTS.namespace],
      ["20-20", TYPE_CONSTRUCTS.interface],
      ["24-24", TYPE_CONSTRUCTS.classDeclaration],
    ];
    expect(compilerTypes("types.ts", TYPES)).toEqual(rows.map(([lines, construct]) => ({ lines, construct })));
  });

  test("a JavaScript file's classes are types too", () => {
    expect(compilerTypes("a.js", "class A {}\nconst B = class {};\n")).toEqual([
      { lines: "1-1", construct: TYPE_CONSTRUCTS.classDeclaration },
      { lines: "2-2", construct: TYPE_CONSTRUCTS.classExpression },
    ]);
  });

  test("the types the graph misses are paired back to their construct one to one and counted by it", () => {
    const groundTruth = new Map([["types.ts", compilerTypes("types.ts", TYPES)]]);
    const missed = missedTypes(groundTruth, new Map([["types.ts", ["19-21", "9-9", "1-1"]]]));
    expect(missed).toEqual([
      { file: "types.ts", lines: "19-21", construct: TYPE_CONSTRUCTS.namespace },
      { file: "types.ts", lines: "9-9", construct: TYPE_CONSTRUCTS.classExpression },
    ]);
    expect(typeMissesByConstruct([...missed, missed[1]!])).toEqual({ [TYPE_CONSTRUCTS.classExpression]: 2, [TYPE_CONSTRUCTS.namespace]: 1 });
  });
});
