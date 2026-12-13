// The parity of the Rust build's C and C++ with the deleted TypeScript modules (docs/RUST_MIGRATION.md,
// "Step 2: the build, by name"): for each language, the extraction `extractFileNative` gives a file
// equals, in value and in JSON text, the one `extractFile` gave the same file, as parseOne in
// src/build.ts stored it, frozen in tests/fixtures/expected/unit/native/c-cpp.json before the
// TypeScript was deleted (tests/lib/frozen.ts). The cases: every source fixture of the C and C++ unit
// tests at the delete (tests/unit/c*.test.ts and cpp*.test.ts, each read as both languages, as a
// header may be), saved in tests/fixtures/extraction/c-cpp.json; the C and C++ benchmark corpora
// (libuv and leveldb at their pinned commits, tests/lib/pinned-repo.ts), frozen as a digest and counts
// per file; every git-tracked C and C++ file of this repo (none at the delete); and cases of their own:
// macros that define functions, classes, namespaces, templates, empty and broken files, CRLF and
// non-ASCII text. `extractMacroFunctions`, the rule that reads the functions a macro's expansion
// defines, answers as the TypeScript `macroFunctions` did, and the grammar versions are those
// package.json pinned.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { NODE_LABELS } from "../../../src/index.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { PINNED_LEVELDB, PINNED_LIBUV, type PinnedRepo, pinnedRepo } from "../../lib/pinned-repo.ts";
import { corpus, ensureNativeAddon, extractionSummary, lines, ROOT, trackedFiles } from "./parity.ts";

setDefaultTimeout(600_000);

const frozen = frozenAnswers(import.meta.path);

beforeAll(() => {
  ensureNativeAddon();
});

type Extraction = ReturnType<typeof extractFileNative>;

/** Asserts the Rust extraction of the file is the frozen TypeScript one of case `name`, and returns it. */
function expectParity(name: string, language: "c" | "cpp", file: string, text: string): Extraction {
  return frozen.expect(`${name} as ${language}`, extractFileNative(language, file, text));
}

/** Asserts both languages read the text as their TypeScript modules did. */
function expectParityAsBoth(name: string, file: string, text: string): { c: Extraction; cpp: Extraction } {
  return { c: expectParity(name, "c", file, text), cpp: expectParity(name, "cpp", file, text) };
}

/** Asserts the Rust extraction of a big file has the frozen digest and counts of the TypeScript one, and returns it. */
function expectSummary(name: string, language: "c" | "cpp", file: string, text: string): Extraction {
  const extraction = extractFileNative(language, file, text);
  frozen.expect(`${name} as ${language}`, extractionSummary(extraction));
  return extraction;
}

/** The saved fixtures of the C and C++ unit tests, by test file. */
const FIXTURES = corpus<Record<string, string[]>>("c-cpp");

/** The qualified names of an extraction's symbols of `kind`. */
const namesOf = (extraction: Extraction, kind: string): string[] => extraction.symbols.filter((s) => s.kind === kind).map((s) => s.qualified_name);

/** Every ending either module read (the endings of the deleted src/languages/c and cpp modules). */
const ENDINGS: string[] = [".c", ".cats", ".h", ".idc", ".cpp", ".c++", ".cc", ".cp", ".cppm", ".cxx", ".h++", ".hh", ".hpp", ".hxx", ".inl", ".ino", ".ipp", ".ixx", ".re", ".tcc", ".tpp", ".txx"];

describe("the grammars", () => {
  test("the grammar crates are the grammar versions package.json pins", () => {
    // The versions package.json pinned for the deleted TypeScript modules' grammars.
    const pins = frozen.value("the grammar versions package.json pinned") as Record<string, string>;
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
  const tests = Object.keys(FIXTURES);

  test("the C and C++ unit tests are found and give fixtures", () => {
    expect(tests).toEqual(expect.arrayContaining(["tests/unit/c.test.ts", "tests/unit/cpp.test.ts", "tests/unit/c-family-fields.test.ts"]));
    const all = Object.values(FIXTURES).flat();
    expect(all.filter((t) => /\bstruct \w+/.test(t)).length).toBeGreaterThan(5);
    expect(all.filter((t) => /\bclass \w+/.test(t)).length).toBeGreaterThan(5);
  });

  for (const testFile of tests) {
    test(`the fixtures of ${testFile}, read as C and as C++, extract as the TypeScript modules extracted them`, () => {
      const fixtures = FIXTURES[testFile]!;
      expect(fixtures.length).toBeGreaterThan(0);
      for (const [i, text] of fixtures.entries()) expectParityAsBoth(`${testFile} fixture ${i}`, `fixture/${i}.h`, text);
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
      const asC = expectSummary(`${repo.name}: ${file}`, "c", file, text);
      const asCpp = expectSummary(`${repo.name}: ${file}`, "cpp", file, text);
      calls += (language === "c" ? asC : asCpp).edges.filter((e) => e.kind === "calls").length;
    }
    expect(calls).toBeGreaterThan(1000);
  });
}

test("every git-tracked C and C++ file of this repo extracts, as each language", () => {
  const files = trackedFiles(...ENDINGS);
  // This repo tracks none today; the list is git's own, so a file added later is read here.
  const listed = spawnSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\n");
  expect(files).toEqual(listed.filter((f) => ENDINGS.some((e) => f.endsWith(e))));
  for (const file of files) {
    // None was tracked at the delete, so none has a frozen answer: each is only read.
    const text = readFileSync(path.join(ROOT, file), "utf8");
    const asC = extractFileNative("c", file, text);
    extractFileNative("cpp", file, text);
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
  for (const c of CASES) test(c.name, () => c.check(expectParityAsBoth(c.name, c.file, c.text)));
});

// The shapes the deleted src/languages/c/macro-functions.ts read: the LSP's document symbols, and the
// parser's function nodes a macro's body may rename.
type DocumentSymbol = { name: string; kind: number; detail?: string; range: { start: { line: number; character: number }; end: { line: number; character: number } }; tags?: number[]; children?: DocumentSymbol[] };
type ParserNode = { index: number; name: string; start: number; end: number };
type MacroFunctions = { made: ({ node: number } | { path: string })[]; untagged: boolean };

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

  const answerOf = (c: (typeof cases)[number]): MacroFunctions => JSON.parse(addon().extractMacroFunctions("db/db_test.cc", JSON.stringify(c.symbols), JSON.stringify(c.nodes))) as MacroFunctions;

  for (const c of cases) {
    test(c.name, () => {
      frozen.expect(`macro functions: ${c.name}`, answerOf(c));
    });
  }

  test("the cases cover renamed, new and no nodes, and an untagged answer", () => {
    const answers = cases.map(answerOf);
    const made = answers.flatMap((a) => a.made);
    expect(made.some((m) => "node" in m)).toBe(true);
    expect(made.some((m) => "path" in m)).toBe(true);
    expect(answers.some((a) => a.untagged)).toBe(true);
  });

  test("text of another shape throws saying which", () => {
    expect(() => addon().extractMacroFunctions("x.c", "{}", "[]")).toThrow("the document symbols are no array");
  });
});
