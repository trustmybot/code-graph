// The parity of the Rust build's Go and Java with the TypeScript modules (docs/RUST_MIGRATION.md,
// "Step 2: the build, by name"): for each language, the extraction `extractFileNative` gives a file
// equals the one `extractFile` gives the same file, as parseOne in src/build.ts stores it, in value and
// in JSON text. The cases: every source fixture of the Go and Java unit tests (tests/unit/go*.test.ts
// and java*.test.ts, read from their text, each read as both languages), tests/benchmark/go_ground_truth.go
// and java_ground_truth.java, every git-tracked .go and .java file of this repo, and empty and broken
// files. Both halves also hold the same grammar versions and the same lists of built-in names.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { extractFile } from "../../../src/extract.ts";
import { type Extraction, NODE_LABELS } from "../../../src/languages/contract.ts";
import { BUILTINS } from "../../../src/languages/go/builtins.ts";
import { INHERITED, JAVA_LANG_TYPES } from "../../../src/languages/java/builtins.ts";
import { loadParsers, type Parsers } from "../../../src/loader.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { ensureNativeAddon, expectSameAnswer } from "./parity.ts";

setDefaultTimeout(120_000);

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const lines = (...l: string[]): string => `${l.join("\n")}\n`;

let parsers: Parsers;
beforeAll(async () => {
  ensureNativeAddon();
  parsers = await loadParsers(["go", "java"]);
});

/** The TypeScript extraction of a file, as the build stores it (parseOne in src/build.ts). */
function typeScriptExtraction(language: string, file: string, text: string): Extraction {
  const { symbols, edges, exports, statementsNotRead, shapes } = extractFile(parsers, file, language, text);
  return {
    symbols,
    edges,
    ...(exports && exports.length > 0 ? { exports } : {}),
    ...(statementsNotRead ? { statementsNotRead } : {}),
    ...(shapes && shapes.length > 0 ? { shapes } : {}),
  };
}

/** Asserts the Rust extraction of the file equals the TypeScript one, and returns it. */
function expectParity(language: string, file: string, text: string): Extraction {
  return expectSameAnswer(extractFileNative(language, file, text), typeScriptExtraction(language, file, text));
}

/** The qualified names of an extraction's symbols of `kind`. */
const namesOf = (extraction: Extraction, kind: string): string[] => extraction.symbols.filter((s) => s.kind === kind).map((s) => s.qualified_name);

/** The git-tracked files of this repo with one of the endings. */
function trackedFiles(...endings: string[]): string[] {
  const run = spawnSync("git", ["ls-files", "-z", ...endings.map((e) => `*${e}`)], { cwd: ROOT, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git ls-files failed: ${run.stderr}`);
  return run.stdout.split("\0").filter((f) => f !== "");
}

/** The index after the bracket that closes the one at `open`, past strings and comments; -1 when it does not close. */
function closing(text: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const stack: string[] = [];
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) return -1;
      i++;
    } else if (pairs[c]) {
      stack.push(pairs[c]!);
    } else if (c === ")" || c === "]" || c === "}") {
      if (stack.pop() !== c) return -1;
      if (stack.length === 0) return i + 1;
    }
  }
  return -1;
}

// The source texts a test file writes as `lines(…)` or `[…].join("\n")` of string literals alone,
// the two forms the Go and Java unit tests write their fixtures in. A form that names anything but
// `lines`, such as a constant or a template's value, is left out.
function fixturesOf(testFile: string): string[] {
  const text = readFileSync(path.join(ROOT, testFile), "utf8");
  const found = new Set<string>();
  const evaluate = (expression: string): void => {
    try {
      const value: unknown = new Function("lines", `"use strict"; return (${expression});`)(lines);
      if (typeof value === "string") found.add(value);
    } catch {
      // Not a fixture of literals alone.
    }
  };
  for (const m of text.matchAll(/\blines\(/g)) {
    const end = closing(text, m.index + "lines".length);
    if (end > 0) evaluate(text.slice(m.index, end));
  }
  for (let open = text.indexOf("["); open >= 0; open = text.indexOf("[", open + 1)) {
    const end = closing(text, open);
    if (end > 0 && text.startsWith('.join("\\n")', end)) evaluate(text.slice(open, end + '.join("\\n")'.length));
  }
  return [...found];
}

/** The unit tests of a language, by the start of their file names. */
const unitTests = (prefix: string): string[] =>
  readdirSync(path.join(ROOT, "tests", "unit"))
    .filter((f) => (f === `${prefix}.test.ts` || f.startsWith(`${prefix}-`)) && f.endsWith(".test.ts"))
    .map((f) => `tests/unit/${f}`)
    .sort();

describe("the grammars and the built-in names", () => {
  test("the grammar crates are the grammar versions package.json pins", () => {
    const packageJson = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const pins = { ...packageJson.dependencies, ...packageJson.devDependencies };
    const cargo = readFileSync(path.join(ROOT, "rust", "extract", "Cargo.toml"), "utf8");
    for (const grammar of ["tree-sitter-go", "tree-sitter-java"]) {
      const crate = cargo.match(new RegExp(`^${grammar} = "=([^"]+)"$`, "m"))?.[1];
      expect(crate).toBeDefined();
      expect(crate).toBe(pins[grammar]!);
    }
  });

  test("the Rust lists of built-in names are the TypeScript lists", () => {
    const addon = createRequire(import.meta.url)(nativeAddonPath()) as { extractBuiltins(language: string): string };
    const go = JSON.parse(addon.extractBuiltins("go")) as { BUILTINS: string[] };
    expect(go.BUILTINS).toEqual([...BUILTINS]);
    expect(go.BUILTINS).toContain("len");
    const java = JSON.parse(addon.extractBuiltins("java")) as { JAVA_LANG_TYPES: string[]; INHERITED: Record<string, { methods: string[]; types: string[]; fields: string[] }> };
    expect(java.JAVA_LANG_TYPES).toEqual([...JAVA_LANG_TYPES]);
    expect(java.JAVA_LANG_TYPES).toContain("String");
    const inherited = Object.fromEntries(Object.entries(INHERITED).map(([kind, i]) => [kind, { methods: [...i.methods], types: [...i.types], fields: [...i.fields] }]));
    expect(java.INHERITED).toEqual(inherited);
    expect(Object.keys(java.INHERITED).sort()).toEqual(["annotation", "class", "enum", "interface", "record"]);
    expect(() => addon.extractBuiltins("python")).toThrow("no built-in lists for python in rust/extract");
  });
});

for (const [language, prefix, ending] of [
  ["go", "go", ".go"],
  ["java", "java", ".java"],
] as const) {
  describe(`${language} through the Rust build`, () => {
    test(`tests/benchmark/${language}_ground_truth${ending} extracts as the TypeScript module extracts it`, () => {
      const file = `tests/benchmark/${language}_ground_truth${ending}`;
      const extraction = expectParity(language, file, readFileSync(path.join(ROOT, file), "utf8"));
      expect(extraction.symbols.length).toBeGreaterThan(5);
      expect(extraction.edges.some((e) => e.kind === "calls")).toBe(true);
    });

    test(`every git-tracked ${ending} file of this repo extracts as the TypeScript module extracts it`, () => {
      const files = trackedFiles(ending);
      expect(files).toContain(`tests/benchmark/${language}_ground_truth${ending}`);
      for (const file of files) {
        const extraction = expectParity(language, file, readFileSync(path.join(ROOT, file), "utf8"));
        expect(extraction.symbols[0]).toMatchObject({ kind: NODE_LABELS.file, qualified_name: file });
      }
    });

    for (const testFile of unitTests(prefix)) {
      test(`the fixtures of ${testFile}, read as Go and as Java, extract as the TypeScript modules extract them`, () => {
        const fixtures = fixturesOf(testFile);
        expect(fixtures.length).toBeGreaterThan(0);
        for (const [i, text] of fixtures.entries()) {
          expectParity("go", `fixture/${i}.go`, text);
          expectParity("java", `fixture/${i}.java`, text);
        }
      });
    }
  });
}

test("the unit tests of both languages give fixtures", () => {
  const go = unitTests("go").flatMap(fixturesOf);
  const java = unitTests("java").flatMap(fixturesOf);
  expect(go.filter((t) => /^package \w+\n/m.test(t)).length).toBeGreaterThan(20);
  expect(java.filter((t) => /\bclass \w+/.test(t)).length).toBeGreaterThan(10);
});

// Cases of their own: each rule of the modules, written to show it, and files no parser reads whole.
const GO_CASES: { name: string; file: string; text: string; check: (e: Extraction) => void }[] = [
  {
    name: "types, fields, interface methods, methods, literals and the calls of each",
    file: "shop/cart.go",
    text: lines(
      "// Package shop sells.",
      "package shop",
      "",
      "// Cart holds items.",
      "type Cart[K comparable] struct {",
      "\tItems, more []int",
      "\t*Owner",
      "\t_ int",
      "}",
      "",
      "type (",
      "\tLabeler interface{ Label(n int) string }",
      "\tCount = int",
      ")",
      "",
      "var opener = func() int { return weigh(1) }",
      "var top, bottom = level(), level()",
      "const Grams = 1",
      "",
      "func weigh(n int) int { return len(make([]int, n)) + Count(n) }",
      "func level() int { return 1 }",
      "func (c *Cart[K]) Stock(fns []func()) int {",
      "\tfill := func(v int) int { return weigh(v) }",
      "\tfns[0]()",
      "\t[]byte(\"x\")",
      "\tsort.Slice(c.Items, func(i, j int) bool { return true })",
      "\treturn fill(1) + opener() + (weigh)(2)",
      "}",
      "func (Missing) Lost() {}",
      "func init() {}",
      "func init() {}",
    ),
    check: (e) => {
      expect(e.symbols[0]!.doc).toBe("Package shop sells.");
      expect(namesOf(e, NODE_LABELS.field)).toEqual(["Cart.Items", "Cart.more", "Cart.Owner"]);
      expect(namesOf(e, NODE_LABELS.method)).toEqual(["Labeler.Label", "Cart.Stock", "Missing.Lost"]);
      expect(namesOf(e, NODE_LABELS.function).filter((n) => n === "init")).toHaveLength(2);
      expect(e.symbols.some((s) => s.unnamed === 1 && s.qualified_name === "callback of `Slice`")).toBe(true);
      expect(e.edges.find((c) => c.dst_name === "len")).toMatchObject({ external: { kind: "builtin", name: "len" } });
      expect(e.edges.find((c) => c.dst_name === "fill")).toMatchObject({ bound: "value" });
      expect(e.edges.some((c) => c.dst_name === "[]byte")).toBe(true);
    },
  },
  {
    name: "non-ASCII text, whose positions are UTF-16 code units, and an exported name in another script",
    file: "intl/größe.go",
    text: lines("// Größe 😀 misst.", "package intl", "", "func Ärger() { 😀 := 1; größe(😀) }", "func größe(n int) {}", "func Ⅰx() {}"),
    check: (e) => {
      expect(e.symbols.find((s) => s.qualified_name === "Ärger")!.exported).toBe(1);
      expect(e.symbols.find((s) => s.qualified_name === "größe")?.exported).toBe(0);
    },
  },
  { name: "an empty file", file: "empty.go", text: "", check: (e) => expect(e.symbols).toHaveLength(1) },
  { name: "a file of blanks with CRLF ends", file: "crlf.go", text: "// a\r\n// b\r\npackage a\r\n\r\nfunc A() { b() }\r\n", check: (e) => expect(e.symbols[0]!.doc).toBe("") },
  {
    name: "a broken file, cut off inside a function",
    file: "broken.go",
    text: lines("package broken", "", "func Whole() { part() }", "", "func Cut(x int {", "\tcall(", "type T struct { a"),
    check: (e) => expect(namesOf(e, NODE_LABELS.function)).toContain("Whole"),
  },
];

const JAVA_CASES: { name: string; file: string; text: string; check: (e: Extraction) => void }[] = [
  {
    name: "classes, records, enums and interfaces, their members, lambdas and the calls the rules prove",
    file: "shop/Cart.java",
    text: lines(
      "/** The cart. */",
      "package shop;",
      "import static java.lang.Math.max;",
      "import java.util.List;",
      "",
      "/** Holds items. */",
      "public class Cart {",
      "  private int count = size();",
      "  public Cart() { this(1); }",
      "  Cart(int n) { super(); }",
      "  int size() { return helper() + Integer.parseInt(\"1\") + toString().length(); }",
      "  int helper() { Runnable r = () -> size(); new Line(); new Object(); return 0; }",
      "  static class Line { Line() { new Cart(); } }",
      "  interface Shape { int area(); }",
      "}",
      "record Point(int x, int... ys) { Point { check(); } static void check() {} }",
      "enum Color { RED, GREEN { void paint() { values(); } }; void paint() {} }",
      "@interface Tag { String value(); }",
      "class Sub extends Cart { Sub() { super(); } void go() { size(); } }",
    ),
    check: (e) => {
      expect(e.symbols.find((s) => s.qualified_name === "Cart")).toMatchObject({ kind: NODE_LABELS.type, makesObjects: 1, exported: 1 });
      expect(e.symbols.find((s) => s.qualified_name === "Cart.Cart")).toMatchObject({ constructs: 1 });
      expect(namesOf(e, NODE_LABELS.field)).toEqual(expect.arrayContaining(["Cart.count", "Point.x", "Point.ys", "Color.RED", "Color.GREEN"]));
      expect(e.symbols.some((s) => s.unnamed === 1)).toBe(true);
      expect(e.edges.find((c) => c.dst_name === "helper")).toMatchObject({ bound: "value", target: expect.any(Number) });
      expect(e.edges.find((c) => c.dst_name === "parseInt")).toMatchObject({ external: { kind: "builtin", name: "Integer" } });
      expect(e.edges.some((c) => c.dst_name === "Object" && c.external?.kind === "builtin")).toBe(true);
    },
  },
  { name: "an empty file", file: "Empty.java", text: "", check: (e) => expect(e.symbols).toHaveLength(1) },
  {
    name: "non-ASCII text, whose positions are UTF-16 code units",
    file: "intl/Größe.java",
    text: lines("// Größe 😀.", "class Größe { void maß() { String s = \"😀\"; maß(); } }"),
    check: (e) => expect(e.edges.find((c) => c.dst_name === "maß")).toMatchObject({ target: expect.any(Number) }),
  },
  {
    name: "a broken file, cut off inside a class",
    file: "Broken.java",
    text: lines("class Whole { void a() { b(); } }", "class Cut {", "  void m( {", "    call(", "  int x ="),
    check: (e) => expect(namesOf(e, NODE_LABELS.type)).toContain("Whole"),
  },
];

describe("cases of their own", () => {
  for (const c of GO_CASES) test(`Go: ${c.name}`, () => c.check(expectParity("go", c.file, c.text)));
  for (const c of JAVA_CASES) test(`Java: ${c.name}`, () => c.check(expectParity("java", c.file, c.text)));
});

test("a language rust/extract does not port throws naming those it does", () => {
  expect(() => extractFileNative("python", "x.py", "")).toThrow("no language module for python in rust/extract; it reads bash, go, java, perl, sql");
});
