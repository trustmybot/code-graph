// Every Python class field in the code graph (trustmybot/tmb#312): each name a class body assigns,
// and each attribute a method assigns on its first parameter, is one `field` node held by its class
// and named through it, matched one to one by lines against Python's own parser
// (tests/benchmark/python_ground_truth.py) on a fixture and on tmb's own Python files.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { extractFile, filesReadAs, loadParsers, type Parsers } from "./helpers/extract-native.ts";
import { type ExtractedSymbol } from "../../src/languages/contract.ts";
import { pythonGroundTruth } from "../benchmark/python.ts";
import { pinnedTmbSource } from "../lib/pinned-repo.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

let parsers: Parsers;
beforeAll(async () => {
  parsers = await loadParsers(["python"]);
});

const PY = [
  "import functools", // 1
  "", // 2
  "def make():", // 3
  "    return 1", // 4
  "", // 5
  "class Cart:", // 6
  "    tax_rate = 0.08", // 7: plain
  "    count: int = 0", // 8: annotated
  "    owner_name: str", // 9: an annotation alone
  "    low, high = 1, 2", // 10: a tuple
  "    count += 1", // 11: augmented; count's first is line 8
  "    total = make()", // 12: its call stays the class's
  "    a = b = 3", // 13: a chain binds both
  "    on_change = lambda self: None", // 14: a callable, no field
  "    if True:", // 15
  "        flag = 1", // 16: under `if` in the class body
  "", // 17
  "    def __init__(self, owner):", // 18
  "        self.owner = owner", // 19
  "        self.tax_rate = 0.1", // 20: tax_rate's first is line 7
  "        self._items = []", // 21: the data behind the accessor
  "        if owner:", // 22
  "            self.first, (self.second, *self.rest) = 1, (2, 3)", // 23: tuple elements, any depth
  "        self.hits: int = 0", // 24: annotated
  "        self.hits += 1", // 25
  "        self.items = []", // 26: `items` is an accessor, no field
  "        other = owner", // 27
  "        other.x = 1", // 28: not on the first parameter
  "", // 29
  "        def inner(this):", // 30
  "            this.deep = 1", // 31: a nested def, no field
  "            self.nested = 1", // 32: a nested def, no field
  "", // 33
  "        class Local:", // 34
  "            y = 1", // 35: a class nested in a method, no field
  "", // 36
  "    @property", // 37
  "    def items(self):", // 38
  "        return self._items", // 39
  "", // 40
  "    @items.setter", // 41
  "    def items(self, value):", // 42
  "        self._items = value", // 43
  "", // 44
  "    @classmethod", // 45
  "    def build(cls):", // 46
  "        cls.made = (", // 47: on `cls`, over two lines
  "            1)", // 48
  "", // 49
  "    @staticmethod", // 50
  "    def helper(self):", // 51
  "        self.not_a_field = 1", // 52: a @staticmethod's first parameter is no object
  "", // 53
  "    @functools.lru_cache()", // 54
  "    def cached(me):", // 55
  "        me.cache = 1", // 56: any name of the first parameter
  "", // 57
  "    def tax_rate_of(self):", // 58
  "        self.tax_rate_of = 1", // 59: a method's own name, no field
  "", // 60
  "    class Nested:", // 61
  "        inner_attr = 1", // 62: a nested class is no symbol, so no fields
  "        def go(self):", // 63
  "            self.z = 1", // 64
  "", // 65
  "self.module_level = 1", // 66: no class
  "", // 67
  "def outside(self):", // 68
  "    self.loose = 1", // 69: a function, no class
  "", // 70
  "class Empty:", // 71
  "    pass", // 72
  "",
].join("\n");

// Both spellings of a static method, and a class-body lambda whose name a method also assigns
// (trustmybot/code-graph#18).
const STATIC = [
  "import builtins", // 1
  "", // 2
  "class Shop:", // 3
  "    handler = lambda self: None", // 4: a callable, no field
  "", // 5
  "    def reset(self):", // 6
  "        self.handler = 1", // 7: the lambda's name, no field
  "        self.kept = 1", // 8: the one field
  "", // 9
  "    @staticmethod", // 10
  "    def plain(x):", // 11
  "        x.plain_attr = 1", // 12: a static method's first parameter is no object
  "", // 13
  "    @builtins.staticmethod", // 14
  "    def qualified(x):", // 15
  "        x.qualified_attr = 1", // 16: the same, by its qualified name
  "",
].join("\n");

/** Each Cart field the fixture holds, with the lines its node spans. */
const CART_FIELDS: Record<string, [number, number]> = {
  tax_rate: [7, 7],
  count: [8, 8],
  owner_name: [9, 9],
  low: [10, 10],
  high: [10, 10],
  total: [12, 12],
  a: [13, 13],
  b: [13, 13],
  flag: [16, 16],
  owner: [19, 19],
  _items: [21, 21],
  first: [23, 23],
  second: [23, 23],
  rest: [23, 23],
  hits: [24, 24],
  made: [47, 48],
  cache: [56, 56],
};

const hasPython = spawnSync("python3", ["-I", "-c", "pass"]).status === 0;

const extract = (file: string, text: string) => extractFile(parsers, file, "python", text);
const fieldsOf = (symbols: ExtractedSymbol[]): ExtractedSymbol[] => symbols.filter((s) => s.kind === "field");
const lines = (symbols: ExtractedSymbol[]): string[] =>
  fieldsOf(symbols)
    .map((s) => `${s.start_line}-${s.end_line}`)
    .sort();

/** The lines in `a` that `b` has no match for, one to one. */
function surplus(a: readonly string[], b: readonly string[]): string[] {
  const left = [...b];
  return a.filter((x) => {
    const i = left.indexOf(x);
    if (i < 0) return true;
    left.splice(i, 1);
    return false;
  });
}

describe("every Python class field is a node", () => {
  test("each kind of field is one field node held by its class, named Class.name, over its first assignment", () => {
    const { symbols } = extract("shop/cart.py", PY);
    const cart = symbols.findIndex((s) => s.qualified_name === "Cart" && s.kind === "type");
    expect(cart).toBeGreaterThanOrEqual(0);
    const fields = fieldsOf(symbols);
    expect(Object.fromEntries(fields.map((s) => [s.qualified_name, [s.start_line, s.end_line]]))).toEqual(
      Object.fromEntries(Object.entries(CART_FIELDS).map(([name, span]) => [`Cart.${name}`, span])),
    );
    for (const f of fields) expect(f.parent).toBe(cart);
  });

  test("a method or accessor's name and a class-body lambda's name get no field node", () => {
    const { symbols } = extract("shop/cart.py", PY);
    for (const name of ["Cart.items", "Cart.on_change", "Cart.tax_rate_of", "Cart.__init__", "Cart.build"]) {
      expect(symbols.some((s) => s.kind === "field" && s.qualified_name === name)).toBe(false);
    }
    expect(symbols.filter((s) => s.qualified_name === "Cart.items").map((s) => s.kind)).toEqual(["method", "method"]);
  });

  test("a static method, a nested def or class, another object, a nested class and code outside a class give no field", () => {
    const { symbols } = extract("shop/cart.py", PY);
    const names = fieldsOf(symbols).map((s) => s.qualified_name.split(".").pop());
    for (const name of ["not_a_field", "deep", "nested", "y", "x", "inner_attr", "z", "module_level", "loose"]) expect(names).not.toContain(name);
    expect(fieldsOf(symbols).every((s) => s.qualified_name.startsWith("Cart."))).toBe(true);
  });

  test("a method decorated @builtins.staticmethod gives no field and no class-bound write, as one decorated @staticmethod", () => {
    const { symbols, edges } = extract("shop/shop.py", STATIC);
    expect(fieldsOf(symbols).map((s) => s.qualified_name)).toEqual(["Shop.kept"]);
    const writesOf = (method: string) => {
      const src = symbols.findIndex((s) => s.qualified_name === method);
      expect(src).toBeGreaterThanOrEqual(0);
      return edges.filter((e) => e.src === src && e.kind === "writes_field").map((e) => ({ hint: e.hint, bound: e.bound }));
    };
    // Each write is on a plain value, never bound to the class as `self` is, so no field edge resolves to Shop.
    expect(writesOf("Shop.qualified")).toEqual([{ hint: "x", bound: "value" }]);
    expect(writesOf("Shop.qualified")).toEqual(writesOf("Shop.plain"));
  });

  test("a class-body name bound to a lambda gets no field node, nor does a method's write of that name", () => {
    const { symbols } = extract("shop/shop.py", STATIC);
    expect(symbols.some((s) => s.kind === "field" && s.qualified_name === "Shop.handler")).toBe(false);
    expect(symbols.filter((s) => s.qualified_name === "function at line 4").map((s) => s.kind)).toEqual(["function"]);
  });

  test("fields change no function and no call: each call keeps its owner and no field owns an edge", () => {
    const withFields = extract("shop/cart.py", PY);
    const fieldRows = new Set(withFields.symbols.flatMap((s, i) => (s.kind === "field" ? [i] : [])));
    expect(withFields.edges.filter((e) => fieldRows.has(e.src))).toEqual([]);
    const call = withFields.edges.find((e) => e.kind === "calls" && e.dst_name === "make");
    expect(call?.src).toBe(withFields.symbols.findIndex((s) => s.qualified_name === "Cart" && s.kind === "type"));
    const callables = withFields.symbols.filter((s) => s.kind === "function" || s.kind === "method").map((s) => s.qualified_name);
    // The nested def, the nested class's method and the lambda are functions of their own (CODE_GRAPH.md, "Every function").
    const nested = ["Cart.Nested.go", "function at line 14", "inner"];
    expect(callables.sort()).toEqual(["Cart.__init__", "Cart.build", "Cart.cached", "Cart.helper", "Cart.items", "Cart.items", "Cart.tax_rate_of", "make", "outside", ...nested].sort());
  });
});

describe("the field coverage test against Python's own parser", () => {
  if (!hasPython) {
    console.warn("skipped: Python's field coverage: no python3 on PATH");
    test.skip("Python's field coverage (skipped: no python3 on PATH)", () => {});
    return;
  }

  // Each file's fields by the graph against the reference's, one to one by lines.
  function misses(texts: Map<string, string>): { misses: string[]; total: number } {
    const ref = pythonGroundTruth(texts);
    const out: string[] = [];
    let total = 0;
    for (const [file, text] of texts) {
      const answer = ref.files[file];
      if (answer === undefined || "error" in answer) {
        out.push(`${file}: ${answer === undefined ? "no answer" : answer.error}`);
        continue;
      }
      const have = lines(extract(file, text).symbols);
      total += answer.fields.length;
      for (const l of surplus(answer.fields, have)) out.push(`missing ${file}:${l}`);
      for (const l of surplus(have, answer.fields)) out.push(`extra ${file}:${l}`);
    }
    return { misses: out, total };
  }

  test("the fixture's fields match the reference one to one", () => {
    const { misses: m, total } = misses(new Map([["shop/cart.py", PY]]));
    expect(m).toEqual([]);
    expect(total).toBe(Object.keys(CART_FIELDS).length);
  });

  test("the static-method and lambda fixture's fields match the reference one to one", () => {
    const { misses: m, total } = misses(new Map([["shop/shop.py", STATIC]]));
    expect(m).toEqual([]);
    expect(total).toBe(1);
  });

  // tmb's own repo at the commit the code graph was copied from, fetched as the pinned repos are; the
  // test is skipped, saying why, when it is not.
  const own = pinnedTmbSource();
  const ownName = "every class field of tmb's own Python files, pinned, is one field node, and no node is more";
  if ("skip" in own) console.warn(`skipped: ${ownName}: ${own.skip}`);
  test.skipIf("skip" in own)(ownName, () => {
    if (!("folder" in own)) throw new Error("error" in own ? own.error : own.skip);
    const REPO_ROOT = own.folder;
    const files = filesReadAs(REPO_ROOT, ["python"]);
    const texts = new Map<string, string>();
    for (const file of files) {
      try {
        texts.set(file, readFileSync(path.join(REPO_ROOT, file), "utf8"));
      } catch {
        // deleted in the working folder, not yet committed
      }
    }
    expect(texts.size).toBeGreaterThan(0);
    const { misses: m, total } = misses(texts);
    expect(m).toEqual([]);
    expect(total).toBeGreaterThan(0);
  });
});
