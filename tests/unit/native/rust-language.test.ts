// The parity of the Rust build's Rust language with the TypeScript module (docs/RUST_MIGRATION.md,
// "Step 2: the build, by name"): the extraction `extractFileNative` gives a .rs file equals the one
// `extractFile` gives the same file, as parseOne in src/build.ts stores it, in value and in JSON
// text. The cases: every source fixture of the Rust unit tests (tests/unit/rust*.test.ts, read from
// their text), every git-tracked .rs file of this repo, rust/ among them, the benchmark's pinned
// ripgrep corpus when it is fetched, and cases of their own: macros, nested modules, impl and trait
// blocks, empty and broken files, CRLF and non-ASCII text. Both halves also parse with the same
// grammar version and hold the same keywords.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { extractFile } from "../../../src/extract.ts";
import { type Extraction, NODE_LABELS } from "../../../src/languages/contract.ts";
import { RUST_KEYWORDS } from "../../../src/languages/rust/keywords.ts";
import { loadParsers, type Parsers } from "../../../src/loader.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { PINNED_RIPGREP, pinnedRepo } from "../../lib/pinned-repo.ts";
import { ensureNativeAddon, expectSameAnswer, fixturesOf, lines, trackedFiles, unitTests } from "./parity.ts";

setDefaultTimeout(120_000);

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");

let parsers: Parsers;
beforeAll(async () => {
  ensureNativeAddon();
  parsers = await loadParsers(["rust"]);
});

/** The TypeScript extraction of a file, as the build stores it (parseOne in src/build.ts). */
function typeScriptExtraction(file: string, text: string): Extraction {
  const { symbols, edges, exports, statementsNotRead, shapes } = extractFile(parsers, file, "rust", text);
  return {
    symbols,
    edges,
    ...(exports && exports.length > 0 ? { exports } : {}),
    ...(statementsNotRead ? { statementsNotRead } : {}),
    ...(shapes && shapes.length > 0 ? { shapes } : {}),
  };
}

/** Asserts the Rust extraction of the file equals the TypeScript one, and returns it. */
const expectParity = (file: string, text: string): Extraction => expectSameAnswer(extractFileNative("rust", file, text), typeScriptExtraction(file, text));

/** The qualified names of an extraction's symbols of `kind`. */
const namesOf = (e: Extraction, kind: string): string[] => e.symbols.filter((s) => s.kind === kind).map((s) => s.qualified_name);

describe("the grammar and the keywords", () => {
  test("the grammar crate is the grammar version package.json pins", () => {
    const packageJson = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const pin = { ...packageJson.dependencies, ...packageJson.devDependencies }["tree-sitter-rust"];
    expect(pin).toBeDefined();
    const cargo = readFileSync(path.join(ROOT, "rust", "extract", "Cargo.toml"), "utf8");
    expect(cargo.match(/^tree-sitter-rust = "=([^"]+)"$/m)?.[1]).toBe(pin!);
    const lock = readFileSync(path.join(ROOT, "rust", "Cargo.lock"), "utf8");
    expect(lock.match(/name = "tree-sitter-rust"\nversion = "([^"]+)"/)?.[1]).toBe(pin!);
  });

  test("the Rust keywords are the TypeScript keywords", () => {
    const addon = createRequire(import.meta.url)(nativeAddonPath()) as { extractBuiltins(language: string): string };
    const rust = JSON.parse(addon.extractBuiltins("rust")) as { RUST_KEYWORDS: string[] };
    expect(rust.RUST_KEYWORDS).toEqual([...RUST_KEYWORDS]);
    expect(rust.RUST_KEYWORDS).toContain("fn");
    expect(rust.RUST_KEYWORDS).toContain("_");
  });
});

describe("rust through the Rust build", () => {
  test("every git-tracked .rs file of this repo, rust/ among them, extracts as the TypeScript module extracts it", () => {
    const files = trackedFiles(".rs");
    expect(files).toContain("rust/extract/src/lib.rs");
    expect(files.filter((f) => f.startsWith("rust/")).length).toBeGreaterThan(10);
    let calls = 0;
    for (const file of files) {
      const extraction = expectParity(file, readFileSync(path.join(ROOT, file), "utf8"));
      expect(extraction.symbols[0]).toMatchObject({ kind: NODE_LABELS.file, qualified_name: file });
      calls += extraction.edges.filter((e) => e.kind === "calls").length;
    }
    expect(calls).toBeGreaterThan(100);
  });

  const unit = unitTests("rust");
  test("the Rust unit tests are read", () => {
    expect(unit).toContain("tests/unit/rust.test.ts");
    expect(unit).toContain("tests/unit/rust-fields.test.ts");
  });
  for (const testFile of unit) {
    test(`the fixtures of ${testFile} extract as the TypeScript module extracts them`, () => {
      const fixtures = fixturesOf(testFile);
      expect(fixtures.length).toBeGreaterThan(0);
      for (const [i, text] of fixtures.entries()) expectParity(`fixture/${i}.rs`, text);
    });
  }
  test("the unit tests give Rust fixtures", () => {
    const rust = unit.flatMap(fixturesOf).filter((t) => /^\s*(pub )?(fn|struct|impl|mod|trait) /m.test(t));
    expect(rust.length).toBeGreaterThan(10);
  });

  // The benchmark's Rust corpus (tests/benchmark/rust.ts) is the pinned ripgrep checkout, fetched
  // by `bun run fetch`; with no copy the test says so and is skipped.
  const ripgrep = pinnedRepo(PINNED_RIPGREP);
  if ("skip" in ripgrep) console.warn(`skipped: the ripgrep corpus of rust-language.test.ts: ${ripgrep.skip}`);
  test.skipIf("skip" in ripgrep)("every .rs file of the benchmark's ripgrep corpus extracts as the TypeScript module extracts it", () => {
    if ("error" in ripgrep) throw new Error(ripgrep.error);
    if (!("folder" in ripgrep)) return;
    const run = spawnSync("git", ["ls-files", "-z", "*.rs"], { cwd: ripgrep.folder, encoding: "utf8" });
    const files = run.stdout.split("\0").filter((f) => f !== "");
    expect(files.length).toBeGreaterThan(50);
    for (const file of files) expectParity(file, readFileSync(path.join(ripgrep.folder, file), "utf8"));
  });
});

// Cases of their own: each rule of the module, written to show it, and files no parser reads whole.
const CASES: { name: string; file: string; text: string; check: (e: Extraction) => void }[] = [
  {
    name: "macros: names written as calls in a macro's input, nested token trees and a macro in an item's place",
    file: "src/macros.rs",
    text: lines(
      "macro_rules! twice { ($e:expr) => { $e; $e }; }",
      "fn helper(n: u8) -> u8 { n }",
      "fn run() {",
      "    println!(\"{}\", helper(1));",
      "    assert_eq!(vec![helper(2)], [x.len()]);",
      "    twice!(default(3));",
      "    format!(\"{}\", union(4) + r#match(5) + fn_like (6));",
      "    let v = vec![1, 2];",
      "}",
      "make_items!(a, b);",
      "fn uses_glob() { make() }",
    ),
    check: (e) => {
      const inMacro = e.edges.filter((c) => c.inMacro === 1).map((c) => c.dst_name);
      expect(inMacro).toEqual(expect.arrayContaining(["helper", "default", "union", "len"]));
      expect(inMacro).not.toContain("vec");
      expect(e.edges.find((c) => c.dst_name === "make")).toMatchObject({ bound: "value" });
      expect(e.edges.find((c) => c.dst_name === "make")?.target).toBeUndefined();
    },
  },
  {
    name: "nested modules: items named through their modules, module constants as fields, and a module's own scope",
    file: "src/outer.rs",
    text: lines(
      "//! Outer.",
      "pub mod a {",
      "    pub const LIMIT: u8 = 1;",
      "    const _: () = ();",
      "    pub mod b {",
      "        /// Deep.",
      "        pub fn deep() -> u8 { inner() }",
      "        fn inner() -> u8 { super::LIMIT }",
      "        pub struct S { pub x: u8, y: u16 }",
      "    }",
      "    fn top() { b::deep(); deep(); }",
      "}",
      "mod file_module;",
    ),
    check: (e) => {
      expect(e.symbols[0]!.doc).toBe("Outer.");
      expect(namesOf(e, NODE_LABELS.type)).toEqual(["a", "a.b", "a.b.S"]);
      expect(namesOf(e, NODE_LABELS.function)).toEqual(["a.b.deep", "a.b.inner", "a.top"]);
      expect(namesOf(e, NODE_LABELS.field)).toEqual(["a.LIMIT", "a.b.S.x", "a.b.S.y"]);
      expect(e.edges.find((c) => c.dst_name === "inner")).toMatchObject({ target: expect.any(Number) });
    },
  },
  {
    name: "impl and trait blocks: methods, associated constants, Self, tuple structs and enum variants",
    file: "src/shapes.rs",
    text: lines(
      "/// A shape.",
      "pub trait Shape {",
      "    const SIDES: u8;",
      "    fn area(&self) -> f64;",
      "    fn twice(&self) -> f64 { self.area() * 2.0 }",
      "}",
      "#[derive(Debug)]",
      "pub struct Square(f64);",
      "pub enum Kind { Round(u8), Flat { w: u8 }, None }",
      "impl Shape for Square {",
      "    const SIDES: u8 = 4;",
      "    fn area(&self) -> f64 { self.0 * self.0 }",
      "}",
      "impl Square {",
      "    pub fn new(side: f64) -> Self { Self(side) }",
      "    fn kind() -> Kind { Kind::Round(1); Self::new(1.0); Kind::Flat { w: 1 } }",
      "}",
      "impl<T> Wrapper<T> for &mut Vec<T> { fn get(&self) {} }",
      "impl std::fmt::Display for Square { fn fmt(&self) { let f = |x: u8| x; f(1); Square(2.0); } }",
      "fn build() { let s = Square::new(2.0); s.area(); items.iter().map(|i| i + 1); (make)(); }",
    ),
    check: (e) => {
      expect(namesOf(e, NODE_LABELS.method)).toEqual(expect.arrayContaining(["Shape.area", "Shape.twice", "Square.area", "Square.new", "Square.kind", "Vec.get", "Square.fmt"]));
      expect(namesOf(e, NODE_LABELS.field)).toEqual(expect.arrayContaining(["Shape.SIDES", "Square.SIDES"]));
      expect(e.edges.find((c) => c.dst_name === "Round")).toMatchObject({ hint: "Kind", target: expect.any(Number) });
      expect(e.edges.find((c) => c.dst_name === "Self")).toMatchObject({ target: expect.any(Number) });
      expect(e.symbols.some((s) => s.unnamed === 1 && s.qualified_name === "callback of `map`")).toBe(true);
      expect(e.edges.find((c) => c.dst_name === "f")?.target).toBeUndefined();
    },
  },
  {
    name: "items in blocks, generics hiding a type, globals and extern blocks",
    file: "src/blocks.rs",
    text: lines(
      "pub static COUNT: u8 = count();",
      "const fn count() -> u8 { 1 }",
      "extern \"C\" { fn abs(x: i32) -> i32; }",
      "enum E { V(u8) }",
      "fn outer<E>() {",
      "    fn local() {}",
      "    struct L { y: u8 }",
      "    local();",
      "    E::V(1);",
      "    unsafe { abs(1) };",
      "    { use std::*; local(); }",
      "}",
    ),
    check: (e) => {
      expect(namesOf(e, NODE_LABELS.globalVariable)).toEqual(["COUNT"]);
      expect(e.symbols.find((s) => s.qualified_name === "local")).toMatchObject({ reach: "nested" });
      expect(namesOf(e, NODE_LABELS.function)).not.toContain("abs");
      expect(e.edges.find((c) => c.dst_name === "count")).toMatchObject({ target: expect.any(Number) });
      expect(e.edges.find((c) => c.dst_name === "V")?.target).toBeUndefined();
    },
  },
  { name: "an empty file", file: "src/empty.rs", text: "", check: (e) => expect(e.symbols).toHaveLength(1) },
  {
    name: "a broken file, cut off inside a function",
    file: "src/broken.rs",
    text: lines("fn whole() { part() }", "", "impl Cut {", "    fn cut(x: u8 {", "        call(", "struct T { a"),
    check: (e) => expect(namesOf(e, NODE_LABELS.function)).toContain("whole"),
  },
  {
    name: "CRLF line ends, in docs, comments and code",
    file: "src/crlf.rs",
    text: "//! A crate.\r\n\r\n/// Doc one.\r\n/** Doc two. */\r\n// plain\r\n#[inline]\r\npub fn a() { b() }\r\n\r\nfn b() {}\r\n",
    check: (e) => expect(e.symbols.find((s) => s.qualified_name === "a")).toMatchObject({ exported: 1, start_line: 3 }),
  },
  {
    name: "non-ASCII text, whose positions are UTF-16 code units",
    file: "src/größe.rs",
    text: lines("//! Größe 😀 misst.", "/// Maß 😀.", "fn maß() { let s = \"😀\"; größe(s); println!(\"😀 {}\", maß2()); }", "fn größe(_: &str) {}", "fn maß2() {}"),
    check: (e) => {
      expect(e.symbols[0]!.doc).toBe("Größe 😀 misst. Maß 😀.");
      expect(e.edges.find((c) => c.dst_name === "größe")?.pos).toBe(lines("//! Größe 😀 misst.", "/// Maß 😀.", "fn maß() { let s = \"😀\"; ").length - 1);
      expect(e.edges.some((c) => c.dst_name === "maß2" && c.inMacro === 1)).toBe(true);
    },
  },
];

describe("cases of their own", () => {
  for (const c of CASES) test(`Rust: ${c.name}`, () => c.check(expectParity(c.file, c.text)));
});
