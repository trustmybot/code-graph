// The parity of the Rust build's C and C++ with the TypeScript modules (docs/RUST_MIGRATION.md,
// "Step 2: the build, by name"): for each language, the extraction `extractFileNative` gives a file
// equals the one `extractFile` gives the same file, as parseOne in src/build.ts stores it, in value
// and in JSON text. The cases: every source fixture of the C and C++ unit tests (tests/unit/c*.test.ts
// and cpp*.test.ts, read from their text, each read as both languages, as a header may be), the C and
// C++ benchmark corpora (libuv and leveldb at their pinned commits, tests/lib/pinned-repo.ts), every
// git-tracked C and C++ file of this repo, and cases of their own: macros that define functions,
// classes, namespaces, templates, empty and broken files, CRLF and non-ASCII text. `macroFunctions`,
// the rule that reads the functions a macro's expansion defines, answers the same on both sides, and
// both halves hold the same grammar versions.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { c } from "../../../src/languages/c/index.ts";
import { type DocumentSymbol, macroFunctions, type ParserNode } from "../../../src/languages/c/macro-functions.ts";
import { type Extraction, NODE_LABELS } from "../../../src/languages/contract.ts";
import { cpp } from "../../../src/languages/cpp/index.ts";
import { loadParsers, type Parsers } from "../../../src/loader.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { PINNED_LEVELDB, PINNED_LIBUV, type PinnedRepo, pinnedRepo } from "../../lib/pinned-repo.ts";
import { fixturesOf, lines, ROOT, trackedFiles, typeScriptExtraction, unitTests } from "./extraction.ts";
import { ensureNativeAddon, expectSameAnswer } from "./parity.ts";

setDefaultTimeout(600_000);

let parsers: Parsers;
beforeAll(async () => {
  ensureNativeAddon();
  parsers = await loadParsers(["c", "cpp"]);
});

/** Asserts the Rust extraction of the file equals the TypeScript one, and returns it. */
function expectParity(language: "c" | "cpp", file: string, text: string): Extraction {
  return expectSameAnswer(extractFileNative(language, file, text), typeScriptExtraction(parsers, language, file, text));
}

/** Asserts both languages read the text as their TypeScript modules do. */
function expectParityAsBoth(file: string, text: string): { c: Extraction; cpp: Extraction } {
  return { c: expectParity("c", file, text), cpp: expectParity("cpp", file, text) };
}

/** The qualified names of an extraction's symbols of `kind`. */
const namesOf = (extraction: Extraction, kind: string): string[] => extraction.symbols.filter((s) => s.kind === kind).map((s) => s.qualified_name);

/** Every ending either module reads. */
const ENDINGS: string[] = [...new Set([...c.endings, ...cpp.endings])];

describe("the grammars", () => {
  test("the grammar crates are the grammar versions package.json pins", () => {
    const packageJson = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const pins = { ...packageJson.dependencies, ...packageJson.devDependencies };
    const cargo = readFileSync(path.join(ROOT, "rust", "extract", "Cargo.toml"), "utf8");
    const lock = readFileSync(path.join(ROOT, "rust", "Cargo.lock"), "utf8");
    for (const grammar of ["tree-sitter-c", "tree-sitter-cpp"]) {
      const crate = cargo.match(new RegExp(`^${grammar} = "=([^"]+)"$`, "m"))?.[1];
      expect(crate).toBeDefined();
      expect(crate).toBe(pins[grammar]!);
      expect(lock).toContain(`name = "${grammar}"\nversion = "${pins[grammar]!}"`);
    }
  });
});

describe("the fixtures of the unit tests", () => {
  const tests = [...unitTests("c"), ...unitTests("cpp")];

  test("the C and C++ unit tests are found and give fixtures", () => {
    expect(tests).toEqual(expect.arrayContaining(["tests/unit/c.test.ts", "tests/unit/cpp.test.ts", "tests/unit/c-family-fields.test.ts"]));
    const all = tests.flatMap(fixturesOf);
    expect(all.filter((t) => /\bstruct \w+/.test(t)).length).toBeGreaterThan(5);
    expect(all.filter((t) => /\bclass \w+/.test(t)).length).toBeGreaterThan(5);
  });

  for (const testFile of tests) {
    test(`the fixtures of ${testFile}, read as C and as C++, extract as the TypeScript modules extract them`, () => {
      const fixtures = fixturesOf(testFile);
      expect(fixtures.length).toBeGreaterThan(0);
      for (const [i, text] of fixtures.entries()) expectParityAsBoth(`fixture/${i}.h`, text);
    });
  }
});

// The benchmark's C and C++ corpora: libuv for C and leveldb for C++, at their pinned commits, each
// file read as both languages: a header is either, and the other reading tries more of the rules.
for (const [repo, language] of [
  [PINNED_LIBUV, "c"],
  [PINNED_LEVELDB, "cpp"],
] as [PinnedRepo, "c" | "cpp"][]) {
  const found = pinnedRepo(repo);
  const name = `every C and C++ file of the benchmark's ${repo.name} extracts as the TypeScript modules extract it`;
  if ("skip" in found) console.warn(`skipped: ${name}: ${found.skip}`);
  test.skipIf("skip" in found)(name, () => {
    if (!("folder" in found)) throw new Error("error" in found ? found.error : found.skip);
    const run = spawnSync("git", ["ls-files", "-z", ...ENDINGS.map((e) => `*${e}`)], { cwd: found.folder, encoding: "utf8" });
    const files = run.stdout.split("\0").filter((f) => f !== "");
    expect(files.length).toBeGreaterThan(50);
    let calls = 0;
    for (const file of files) {
      const text = readFileSync(path.join(found.folder, file), "utf8");
      const { c: asC, cpp: asCpp } = expectParityAsBoth(file, text);
      calls += (language === "c" ? asC : asCpp).edges.filter((e) => e.kind === "calls").length;
    }
    expect(calls).toBeGreaterThan(1000);
  });
}

test("every git-tracked C and C++ file of this repo extracts as the TypeScript modules extract it", () => {
  const files = trackedFiles(...ENDINGS);
  // This repo tracks none today; the list is git's own, so a file added later is read here.
  const listed = spawnSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\n");
  expect(files).toEqual(listed.filter((f) => ENDINGS.some((e) => f.endsWith(e))));
  for (const file of files) {
    const { c: asC } = expectParityAsBoth(file, readFileSync(path.join(ROOT, file), "utf8"));
    expect(asC.symbols[0]).toMatchObject({ kind: NODE_LABELS.file, qualified_name: file });
  }
});

// Cases of their own: each rule of the family, written to show it, and files no parser reads whole.
const CASES: { name: string; file: string; text: string; check: (e: { c: Extraction; cpp: Extraction }) => void }[] = [
  {
    name: "C: structures, unions, enumerations, typedefs, globals, a prototype and the calls the rules prove",
    file: "shelf/shelf.c",
    text: lines(
      "/* A shelf of jars. */",
      "#include <stdio.h>",
      "#define LABEL(x) label_of(x)",
      "struct jar { int size; int (*open)(int); struct { int a; }; union { int b; } u; int : 3; };",
      "typedef struct { int count; } row;",
      "enum lid { TIGHT, LOOSE };",
      "static int capacity = 12;",
      "int filled = 0, spare;",
      "extern int shared;",
      "int count_jars(int n);",
      "/* Counts the jars. */",
      "static int count_jars(int n) { return n + helper() + LABEL(n) + printf(\"x\"); }",
      "int helper(void) { int count_jars = 1; return count_jars + jar_open(count_jars(2)); }",
      "#if BIG",
      "int sized(void) { return 1; }",
      "#else",
      "int sized(void) { return 2; }",
      "#endif",
      "int use(void) { return sized(); }",
    ),
    check: ({ c: e }) => {
      expect(e.symbols[0]!.doc).toBe("A shelf of jars.");
      expect(namesOf(e, NODE_LABELS.type)).toEqual(["jar", "row", "lid"]);
      expect(namesOf(e, NODE_LABELS.field)).toEqual(expect.arrayContaining(["jar.size", "jar.open", "jar.a", "jar.u", "row.count"]));
      expect(namesOf(e, NODE_LABELS.globalVariable)).toEqual(["capacity", "filled", "spare"]);
      expect(e.edges.find((x) => x.dst_name === "helper")).toMatchObject({ target: expect.any(Number) });
      expect(e.edges.find((x) => x.dst_name === "printf")?.target).toBeUndefined();
    },
  },
  {
    name: "macros that define functions: around a head in C and C++, an annotation macro, a class-head macro",
    file: "macros/heads.h",
    text: lines(
      "#define WRAP(x) x",
      "WRAP(static int wrapped(int n)) { return n + other(); }",
      "int other(void) { return wrapped(1); }",
      "TEST_F(DBTest, Empty) { Open(); }",
      "RB_GENERATE_STATIC(tree, node, entry, cmp)",
      "int annotated(int a) LOCKS_EXCLUDED(mu) { return a; }",
      "class EXPORT Shelf { public: int size() { return 0; } };",
      "class EXPORT Other : public Shelf {",
      "  int all() { return size(); }",
      "};",
    ),
    check: ({ c: asC, cpp: asCpp }) => {
      expect(namesOf(asC, NODE_LABELS.function)).toEqual(expect.arrayContaining(["wrapped", "other"]));
      expect(namesOf(asCpp, NODE_LABELS.type)).toEqual(expect.arrayContaining(["Shelf", "Other"]));
      expect(namesOf(asCpp, NODE_LABELS.function)).toEqual(expect.arrayContaining(["wrapped", "annotated"]));
    },
  },
  {
    name: "C++: namespaces, classes, members, constructors, out-of-line members, friends, operators and templates",
    file: "shop/cart.hpp",
    text: lines(
      "// The shop.",
      "namespace shop {",
      "namespace detail::inline v1 { int depth = 0; }",
      "/** A cart. */",
      "class Cart : public Base {",
      " public:",
      "  Cart() : count_(0) { reset(); }",
      "  ~Cart();",
      "  int total() const;",
      "  virtual int weigh() = 0;",
      "  operator bool() const { return count_ > 0; }",
      "  Cart& operator+=(int n) { count_ += n; return *this; }",
      "  friend int audit(Cart& c) { return c.total(); }",
      "  using Base::helper;",
      "  struct Line { double price; Line() { new Cart(); } };",
      "  template <typename T> T as() { return static_cast<T>(count_); }",
      " private:",
      "  int count_;",
      "  void reset() { count_ = 0; this->total(); Line(); helper(); }",
      "};",
      "Cart::~Cart() { reset(); }",
      "int Cart::total() const { return count_ + weigh(); }",
      "template <typename T> T twice(T x) { return x + x; }",
      "int run() { return twice(1) + build(); }",
      "int build();",
      "int build() { auto f = [](int x) { return x; }; std::sort(a, b, [&](int l, int r) { return l < r; }); return f(1); }",
      "namespace { int hidden() { return 1; } }",
      "}",
      "auto handler = [](int n) { return n; };",
      "int main() { shop::Cart c; return shop::run() + handler(1) + (new shop::Cart())->total(); }",
    ),
    check: ({ cpp: e }) => {
      expect(e.symbols.find((s) => s.qualified_name === "shop.Cart")).toMatchObject({ kind: NODE_LABELS.type, makesObjects: 1 });
      expect(e.symbols.find((s) => s.qualified_name === "shop.Cart.Cart")).toMatchObject({ constructs: 1 });
      expect(namesOf(e, NODE_LABELS.method)).toEqual(expect.arrayContaining(["shop.Cart.weigh", "shop.Cart.~Cart", "shop.Cart.total", "shop.Cart.operator bool", "shop.Cart.operator+="]));
      expect(namesOf(e, NODE_LABELS.field)).toEqual(expect.arrayContaining(["shop.Cart.count_", "shop.Cart.Line.price", "shop.detail.v1.depth"]));
      expect(e.symbols.some((s) => s.unnamed === 1 && s.qualified_name === "callback of `sort`")).toBe(true);
      expect(e.edges.find((x) => x.dst_name === "reset")).toMatchObject({ target: expect.any(Number) });
      expect(namesOf(e, NODE_LABELS.function)).toEqual(expect.arrayContaining(["handler", "shop.hidden", "audit"]));
    },
  },
  {
    name: "conditionals the grammar cannot place, cutting a constructor's initializers and a call",
    file: "cut/cut.cc",
    text: lines(
      "class A {",
      " public:",
      "  A()",
      "#ifdef X",
      "      : a_(1)",
      "#else",
      "      : a_(2)",
      "#define ALT 1",
      "#endif",
      "  { go(); }",
      "  void go() { int x = f(",
      "#if Y",
      "    1",
      "#endif",
      "  ); ALT(); }",
      "  int a_;",
      "};",
      "#if OPEN",
    ),
    check: ({ cpp: e }) => {
      expect(namesOf(e, NODE_LABELS.type)).toContain("A");
      // ALT is defined only in the group the rules drop: still the file's macro, so no target.
      expect(e.edges.find((x) => x.dst_name === "ALT")).toMatchObject({ call: 1 });
      expect(e.edges.find((x) => x.dst_name === "ALT")?.target).toBeUndefined();
    },
  },
  {
    name: "non-ASCII text, whose positions are UTF-16 code units",
    file: "intl/größe.c",
    text: lines("// Größe 😀 misst.", "static int maß(int n) { char *s = \"😀\"; return n; }", "int größe(void) { return maß(1); }", "struct Ä { int 😀x; };"),
    check: ({ c: e }) => expect(e.edges.find((x) => x.dst_name === "maß")).toMatchObject({ target: expect.any(Number) }),
  },
  { name: "an empty file", file: "empty.h", text: "", check: ({ c: asC, cpp: asCpp }) => expect([asC.symbols.length, asCpp.symbols.length]).toEqual([1, 1]) },
  {
    name: "a file with CRLF ends",
    file: "crlf.h",
    text: "// a\r\n// b\r\nint f(void) { return g(); }\r\nint g(void) { return 1; }\r\n#if A\r\nint h(void) {\r\n#endif\r\n  return 0; }\r\n",
    check: ({ c: e }) => {
      expect(e.symbols[0]!.doc).toBe("");
      expect(namesOf(e, NODE_LABELS.function)).toEqual(expect.arrayContaining(["f", "g"]));
    },
  },
  {
    name: "a broken file, cut off inside a function and a class",
    file: "broken.cpp",
    text: lines("int whole() { return part(); }", "class Cut {", "  void m( {", "    call(", "  int x =", "#if A", "struct"),
    check: ({ c: asC, cpp: asCpp }) => {
      expect(namesOf(asC, NODE_LABELS.function)).toContain("whole");
      expect(namesOf(asCpp, NODE_LABELS.function)).toContain("whole");
    },
  },
];

describe("cases of their own", () => {
  for (const c of CASES) test(c.name, () => c.check(expectParityAsBoth(c.file, c.text)));
});

describe("the functions a macro's expansion defines", () => {
  const range = (from: number, to: number) => ({ start: { line: from, character: 0 }, end: { line: to, character: 1 } });
  const testMacro: DocumentSymbol = {
    name: "TEST_F",
    kind: 15,
    detail: "(DBTest, Empty)",
    range: range(2, 5),
    children: [
      { name: "DBTest_Empty_Test", kind: 5, range: range(2, 2), tags: [18, 19], children: [{ name: "DBTest_Empty_Test", kind: 9, range: range(2, 2), tags: [18, 19] }] },
      { name: "DBTest_Empty_Test::TestBody", kind: 6, detail: "void ()", range: range(2, 5), tags: [2, 18, 19] },
      { name: "DBTest_Empty_Test::Declared", kind: 6, range: range(2, 5), tags: [18] },
    ],
  };
  const generator: DocumentSymbol = {
    name: "RB_GENERATE",
    kind: 15,
    range: range(10, 12),
    children: ["INSERT", "REMOVE", "FIND"].map((op) => ({ name: `tree_RB_${op}`, kind: 12, range: range(10, 12), tags: [19] })),
  };
  const wrap: DocumentSymbol = { name: "WRAP", kind: 15, range: range(20, 24), children: [{ name: "ripen", kind: 12, range: range(20, 24), tags: [19] }] };
  const flat = { name: "flat", kind: 12, location: {} } as unknown as DocumentSymbol;
  const untagged: DocumentSymbol = { name: "M", kind: 15, range: range(1, 1), children: [{ name: "f", kind: 12, range: range(1, 1) }] };
  const cases: { name: string; symbols: DocumentSymbol[] | null; nodes: ParserNode[] }[] = [
    { name: "a test macro's body renames the parser's node over its lines", symbols: [{ name: "ns", kind: 3, range: range(0, 9), tags: [18], children: [testMacro] }], nodes: [{ index: 4, name: "TEST_F", start: 3, end: 6 }] },
    { name: "with no parser node, a test macro's body is a new node", symbols: [testMacro], nodes: [] },
    { name: "a generator macro renames one node and adds the rest", symbols: [generator], nodes: [{ index: 2, name: "RB_GENERATE", start: 11, end: 13 }] },
    { name: "a written function a macro wraps adds nothing", symbols: [wrap, flat], nodes: [{ index: 1, name: "ripen", start: 21, end: 25 }] },
    { name: "an answer with no tags adds nothing and says so", symbols: [untagged], nodes: [] },
    { name: "no answer adds nothing", symbols: null, nodes: [] },
  ];
  const addon = (): { extractMacroFunctions(path: string, symbols: string, nodes: string): string } => createRequire(import.meta.url)(nativeAddonPath());

  for (const c of cases) {
    test(c.name, () => {
      const expected = macroFunctions("db/db_test.cc", c.symbols, c.nodes);
      expectSameAnswer(JSON.parse(addon().extractMacroFunctions("db/db_test.cc", JSON.stringify(c.symbols), JSON.stringify(c.nodes))), expected);
    });
  }

  test("the cases cover renamed, new and no nodes, and an untagged answer", () => {
    const answers = cases.map((c) => macroFunctions("db/db_test.cc", c.symbols, c.nodes));
    const made = answers.flatMap((a) => a.made);
    expect(made.some((m) => "node" in m)).toBe(true);
    expect(made.some((m) => "path" in m)).toBe(true);
    expect(answers.some((a) => a.untagged)).toBe(true);
  });

  test("text of another shape throws saying which", () => {
    expect(() => addon().extractMacroFunctions("x.c", "{}", "[]")).toThrow("the document symbols are no array");
  });
});
