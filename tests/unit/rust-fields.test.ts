// Every Rust field in the code graph (trustmybot/tmb#312): a named field of a struct or a union
// declared at file level or in a `mod` body is one `field` node `S.f`, held by S (The Rust
// Reference, items/structs.html, items/unions.html); a constant or a static of a `mod` body, an
// implementation or a trait is a field named and held as that container's functions are
// (items/associated-items.html#associated-constants). A tuple struct's fields, an enum's variants
// and their fields, a type inside a function, and a field only a macro writes give no field
// (CODE_GRAPH.md "Node labels: cases"). The expectations are written by hand from the Reference;
// when rust-analyzer runs, the graph's field lines are also matched one to one against its own
// parser (tests/benchmark/rust.ts).
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { extractFile, loadParsers, type Parsers } from "./helpers/extract-native.ts";
import { type ExtractedSymbol } from "../../src/languages/contract.ts";
import { fileAnswer, rustAnalyzerVersion, rustGroundTruth } from "../benchmark/rust.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const raFound = rustAnalyzerVersion() !== null;
if (!raFound) console.warn("skipped: the tests of rust-fields.test.ts that need rust-analyzer: none on PATH");

let parsers: Parsers;
beforeAll(async () => {
  parsers = await loadParsers(["rust"]);
});

const RUST = [
  "//! A shop.", // 1
  "", // 2
  "/// A cart.", // 3
  "pub struct Cart {", // 4
  "    /// The picked items.", // 5
  "    pub items: Vec<Item>,", // 6: with a doc
  "    #[serde(skip)]", // 7
  "    pub(crate) count: usize,", // 8: starts at its attribute, a restricted pub
  "    on_change: fn(u8) -> bool,", // 9: a field of function type, no callable
  "    owner: Box<", // 10: a field over lines
  "        Owner,", // 11
  "    >,", // 12
  "    #[cfg(unix)]", // 13
  "    path: u8,", // 14: two declarations of one name under cfg, two nodes
  "    #[cfg(not(unix))]", // 15
  "    path: u16,", // 16
  "}", // 17
  "", // 18
  "pub struct Item(pub u8, String);", // 19: a tuple struct, no field
  "", // 20
  "pub struct Owner;", // 21: a unit struct, no field
  "", // 22
  "pub union Bits {", // 23
  "    pub int: u32,", // 24
  "    float: f32,", // 25
  "}", // 26
  "", // 27
  "pub enum Shape {", // 28
  "    Square { side: u8 },", // 29: a variant and its fields, no node
  "    Dot(u8),", // 30
  "}", // 31
  "", // 32
  "pub const LIMIT: usize = 9;", // 33: a file-level constant, a global variable
  "static NAME: &str = \"shop\";", // 34
  "", // 35
  "pub mod store {", // 36
  "    pub const OPEN: bool = true;", // 37: a module's constant
  "    static mut HITS: u32 = 0;", // 38: a module's static
  "    const _: () = ();", // 39: an unnamed constant, no name
  "    pub struct Shelf {", // 40
  "        pub slots: u8,", // 41: a field of a module's struct
  "    }", // 42
  "    impl Shelf {", // 43
  "        pub const MAX: u8 = 4;", // 44: held by the module's type
  "        pub fn new() -> Self { Shelf { slots: 0 } }", // 45
  "    }", // 46
  "}", // 47
  "", // 48
  "pub trait Priced {", // 49
  "    /// The currency.", // 50
  "    const CURRENCY: &'static str;", // 51: no value
  "    const RATE: u32 = 1;", // 52: a value
  "    fn price(&self) -> u32;", // 53
  "}", // 54
  "", // 55
  "impl Cart {", // 56
  "    pub const EMPTY: usize = len();", // 57: an associated constant, a call in its value
  "    const CAP: usize = 8;", // 58
  "    pub fn fire(&self) -> bool { (self.on_change)(1) }", // 59
  "}", // 60
  "", // 61
  "impl Priced for Cart {", // 62
  "    const CURRENCY: &'static str = \"EUR\";", // 63: the type's, in an implementation of a trait
  "    fn price(&self) -> u32 { 0 }", // 64
  "}", // 65
  "", // 66
  "impl other::Remote {", // 67
  "    const KIND: u8 = 1;", // 68: a type the scope does not declare, held by the file
  "}", // 69
  "", // 70
  "const fn len() -> usize { 0 }", // 71
  "", // 72
  "pub fn local() {", // 73
  "    struct Local { inner: u8 }", // 74: a type in a function, no field
  "    const IN_FN: u8 = 0;", // 75: a local
  "    mod inner { pub const DEEP: u8 = 0; }", // 76: in a block, no field
  "    impl Local { const L: u8 = 0; }", // 77: in a block, no field
  "}", // 78
  "", // 79
  "macro_rules! make { ($n:ident) => { struct $n { made: u8 } }; }", // 80
  "make!(Made);", // 81: a field only a macro writes, no node
  "",
].join("\n");

/** Each field the fixture holds, by its name in the graph, with the lines its node spans and its holder's name ("" for the file). */
const FIELDS: [string, [number, number], string][] = [
  ["Cart.items", [5, 6], "Cart"],
  ["Cart.count", [7, 8], "Cart"],
  ["Cart.on_change", [9, 9], "Cart"],
  ["Cart.owner", [10, 12], "Cart"],
  ["Cart.path", [13, 14], "Cart"],
  ["Cart.path", [15, 16], "Cart"],
  ["Bits.int", [24, 24], "Bits"],
  ["Bits.float", [25, 25], "Bits"],
  ["store.OPEN", [37, 37], "store"],
  ["store.HITS", [38, 38], "store"],
  ["store.Shelf.slots", [41, 41], "store.Shelf"],
  ["store.Shelf.MAX", [44, 44], "store.Shelf"],
  ["Priced.CURRENCY", [50, 51], "Priced"],
  ["Priced.RATE", [52, 52], "Priced"],
  ["Cart.EMPTY", [57, 57], "Cart"],
  ["Cart.CAP", [58, 58], "Cart"],
  ["Cart.CURRENCY", [63, 63], "Cart"],
  ["Remote.KIND", [68, 68], ""],
];

const extract = (text: string) => extractFile(parsers, "src/lib.rs", "rust", text);
const fieldsOf = (symbols: ExtractedSymbol[]): ExtractedSymbol[] => symbols.filter((s) => s.kind === "field");
const spanOf = (s: ExtractedSymbol): [number, number] => [s.start_line, s.end_line];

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

describe("every Rust field is a node", () => {
  test("each named field of a file-level or module-level struct or union is one field node `S.f` over its lines, an associated or module constant one too", () => {
    const fields = fieldsOf(extract(RUST).symbols);
    expect(fields.map((s) => [s.qualified_name, spanOf(s)])).toEqual(FIELDS.map(([name, lines]) => [name, lines]));
  });

  test("a field is held by its type, its module or its trait, as that container's functions are; an implementation's for a type the scope does not declare, by the file", () => {
    const { symbols } = extract(RUST);
    const holderOf = (s: ExtractedSymbol): string => {
      const p = symbols[s.parent ?? -1];
      return p === undefined || p.kind === "file" ? "" : p.qualified_name;
    };
    expect(fieldsOf(symbols).map((s) => [s.qualified_name, holderOf(s)])).toEqual(FIELDS.map(([name, , holder]) => [name, holder]));
    for (const s of fieldsOf(symbols)) {
      const p = symbols[s.parent ?? -1];
      expect(p?.kind === "type" || p?.kind === "file").toBe(true);
    }
    // A method of the same implementation is held the same way.
    const method = symbols.find((s) => s.qualified_name === "store.Shelf.new")!;
    expect(method.parent).toBe(fieldsOf(symbols).find((s) => s.qualified_name === "store.Shelf.MAX")!.parent);
  });

  test("a tuple struct's fields, an enum's variants and a variant's fields give no node", () => {
    const names = fieldsOf(extract(RUST).symbols).map((s) => s.qualified_name);
    expect(names.filter((n) => n.startsWith("Item.") || n.startsWith("Owner.") || n.startsWith("Shape."))).toEqual([]);
    for (const name of ["Item.0", "Shape.Square", "Shape.Dot", "Square.side", "side"]) expect(names).not.toContain(name);
    expect(extract(RUST).symbols.filter((s) => s.qualified_name.includes("Square") || s.qualified_name.includes("Dot"))).toEqual([]);
  });

  test("a file-level constant or static stays a global variable; an unnamed constant gives no field", () => {
    const { symbols } = extract(RUST);
    const kinds = (name: string) => symbols.filter((s) => s.qualified_name === name).map((s) => s.kind);
    expect(kinds("LIMIT")).toEqual(["global_variable"]);
    expect(kinds("NAME")).toEqual(["global_variable"]);
    expect(fieldsOf(symbols).filter((s) => s.qualified_name.endsWith("._"))).toEqual([]);
  });

  test("a type, a constant or an implementation inside a function gives no field; a field only a macro writes gives none", () => {
    const { symbols } = extract(RUST);
    const names = symbols.map((s) => s.qualified_name);
    expect(names).toContain("Local");
    for (const name of ["Local.inner", "inner", "IN_FN", "local.IN_FN", "inner.DEEP", "DEEP", "Local.L", "L", "Made.made", "made"]) {
      expect(fieldsOf(symbols).map((s) => s.qualified_name)).not.toContain(name);
    }
    expect(names).not.toContain("IN_FN");
  });

  test("a field's doc, signature and export come from its declaration: exported when plain `pub`; a trait's constant follows its trait", () => {
    const field = (name: string) => fieldsOf(extract(RUST).symbols).find((s) => s.qualified_name === name)!;
    expect(field("Cart.items").doc).toBe("The picked items.");
    expect(field("Cart.count").doc).toBe("");
    expect(field("Priced.CURRENCY").doc).toBe("The currency.");
    expect(field("Cart.items").signature).toBe("pub items: Vec<Item>");
    expect(field("Cart.owner").signature).toBe("owner: Box< Owner, >");
    expect(field("Cart.items").exported).toBe(1);
    expect(field("Cart.count").exported).toBe(0);
    expect(field("Cart.on_change").exported).toBe(0);
    expect(field("Bits.int").exported).toBe(1);
    expect(field("Bits.float").exported).toBe(0);
    expect(field("store.OPEN").exported).toBe(1);
    expect(field("store.HITS").exported).toBe(0);
    expect(field("Cart.EMPTY").exported).toBe(1);
    expect(field("Cart.CAP").exported).toBe(0);
    expect(field("Priced.RATE").exported).toBe(1);
    expect(field("Cart.CURRENCY").exported).toBe(0);
  });

  test("a field is exported only for plain `pub`: each restricted form and no visibility are not exported", () => {
    const text = [
      "pub struct Gate {",
      "    pub open: u8,",
      "    pub(crate) krate: u8,",
      "    pub(super) sup: u8,",
      "    pub(self) own: u8,",
      "    pub(in crate::shop) path: u8,",
      "    none: u8,",
      "}",
      "pub mod shop {",
      "    pub const OPEN: u8 = 0;",
      "    pub(crate) const KRATE: u8 = 0;",
      "    pub(in crate::shop) static PATH: u8 = 0;",
      "}",
      "impl Gate {",
      "    pub const MAX: u8 = 0;",
      "    pub(super) const SUP: u8 = 0;",
      "}",
      "trait Hidden {",
      "    const H: u8 = 0;",
      "}",
      "pub trait Shown {",
      "    const S: u8 = 0;",
      "}",
      "",
    ].join("\n");
    const exported = Object.fromEntries(fieldsOf(extract(text).symbols).map((s) => [s.qualified_name, s.exported]));
    expect(exported).toEqual({
      "Gate.open": 1,
      "Gate.krate": 0,
      "Gate.sup": 0,
      "Gate.own": 0,
      "Gate.path": 0,
      "Gate.none": 0,
      "shop.OPEN": 1,
      "shop.KRATE": 0,
      "shop.PATH": 0,
      "Gate.MAX": 1,
      "Gate.SUP": 0,
      "Hidden.H": 0,
      "Shown.S": 1,
    });
  });

  test("a comment after code on its line is no doc of the field below it", () => {
    const text = ["pub struct Row { // the row", "    a: u8, // after a", "    /// The b.", "    b: u8,", "}", ""].join("\n");
    const fields = fieldsOf(extract(text).symbols);
    expect(fields.map((s) => [s.qualified_name, s.doc, spanOf(s)])).toEqual([
      ["Row.a", "", [2, 2]],
      ["Row.b", "The b.", [3, 4]],
    ]);
  });

  test("a long field's signature is clipped", () => {
    const long = `pub struct Wide {\n    pub w: (${Array.from({ length: 60 }, () => "u8").join(", ")}),\n}\n`;
    const sig = fieldsOf(extract(long).symbols)[0]!.signature;
    expect(sig.length).toBeLessThanOrEqual(200);
    expect(sig.startsWith("pub w: (u8, u8")).toBe(true);
  });

  test("a field of function type is a field and no callable; a field has no edge but its reads and writes", () => {
    const { symbols, edges } = extract(RUST);
    const callables = symbols.filter((s) => (s.kind === "function" || s.kind === "method") && !s.unnamed).map((s) => s.qualified_name);
    expect(callables.sort()).toEqual(["Cart.fire", "Cart.price", "Priced.price", "len", "local", "store.Shelf.new"].sort());
    const fieldRows = new Set(symbols.flatMap((s, i) => (s.kind === "field" ? [i] : [])));
    expect(edges.filter((e) => fieldRows.has(e.src))).toEqual([]);
    expect(edges.filter((e) => e.target !== undefined && fieldRows.has(e.target)).map((e) => `${e.line} ${e.kind} ${symbols[e.target!]!.qualified_name}`)).toEqual(["45 writes_field store.Shelf.slots", "59 reads_field Cart.on_change"]);
    // A call in an associated constant's value still belongs to the type.
    const callsOn = (line: number, name: string) => edges.filter((e) => e.kind === "calls" && e.line === line && e.dst_name === name).map((e) => symbols[e.src]!.qualified_name);
    expect(callsOn(57, "len")).toEqual(["Cart"]);
  });
});

// rust-analyzer's parser's tree for a small file, in the shape `rust-analyzer parse` prints it, to
// test how the coverage test reads fields without the tool.
const SMALL = ["struct S {", "    /// d", "    a: u8,", "}", "enum E { V { x: u8 } }", "struct T(u8);", "mod m { const C: u8 = 0; }", "fn f() { struct L { y: u8 } }", ""].join("\n");
const SMALL_TREE = (() => {
  // Byte offsets of each piece of SMALL.
  const at = (needle: string, from = 0): number => SMALL.indexOf(needle, from);
  const span = (start: number, end: number) => `@${start}..${end}`;
  const sEnd = at("}") + 1;
  const eStart = at("enum");
  const eEnd = at("}", at("}", eStart) + 1) + 1;
  const tStart = at("struct T");
  const mStart = at("mod m");
  const cStart = at("const C");
  const fStart = at("fn f");
  const lStart = at("struct L");
  return [
    `SOURCE_FILE${span(0, SMALL.length)}`,
    `  STRUCT${span(0, sEnd)}`,
    `    RECORD_FIELD_LIST${span(at("{"), sEnd)}`,
    `      RECORD_FIELD${span(at("/// d"), at("u8") + 2)}`,
    `        COMMENT${span(at("/// d"), at("/// d") + 5)} "/// d"`,
    `        NAME${span(at("a:"), at("a:") + 1)}`,
    `  ENUM${span(eStart, eEnd)}`,
    `    VARIANT_LIST${span(at("{", eStart), eEnd)}`,
    `      VARIANT${span(at("V {"), eEnd - 2)}`,
    `        RECORD_FIELD_LIST${span(at("{", at("V {")), eEnd - 2)}`,
    `          RECORD_FIELD${span(at("x:"), at("x:") + 5)}`,
    `  STRUCT${span(tStart, tStart + 13)}`,
    `    TUPLE_FIELD_LIST${span(at("(", tStart), tStart + 12)}`,
    `      TUPLE_FIELD${span(at("u8", tStart), at("u8", tStart) + 2)}`,
    `  MODULE${span(mStart, at("}", mStart) + 1)}`,
    `    ITEM_LIST${span(at("{", mStart), at("}", mStart) + 1)}`,
    `      CONST${span(cStart, at(";", cStart) + 1)}`,
    `        NAME${span(at("C:"), at("C:") + 1)}`,
    `  FN${span(fStart, SMALL.length - 1)}`,
    `    BLOCK_EXPR${span(at("{", fStart), SMALL.length - 1)}`,
    `      STMT_LIST${span(at("{", fStart), SMALL.length - 1)}`,
    `        STRUCT${span(lStart, SMALL.length - 3)}`,
    `          RECORD_FIELD_LIST${span(at("{", lStart), SMALL.length - 3)}`,
    `            RECORD_FIELD${span(at("y:"), at("y:") + 5)}`,
  ].join("\n");
})();

describe("the field coverage test against rust-analyzer's parser", () => {
  test("it reads a struct's named field from its doc comment, and a module's constant; a variant's, a tuple struct's and a function's struct's fields are none", () => {
    const answer = fileAnswer(SMALL, SMALL_TREE);
    if ("error" in answer) throw new Error(answer.error);
    expect(answer.fields).toEqual(["2-3", "7-7"]);
    const have = fieldsOf(extract(SMALL).symbols).map((s) => `${s.start_line}-${s.end_line}`);
    expect(have).toEqual(answer.fields);
  });

  test.skipIf(!raFound)("the fixture's field lines match rust-analyzer's parser one to one (skipped without rust-analyzer on PATH)", () => {
    const ref = rustGroundTruth(new Map([["src/lib.rs", RUST]]));
    const answer = ref.files["src/lib.rs"];
    if (answer === undefined || "error" in answer) throw new Error(`rust-analyzer's parser cannot read the fixture: ${answer === undefined ? "no answer" : answer.error}`);
    const have = fieldsOf(extract(RUST).symbols).map((s) => `${s.start_line}-${s.end_line}`);
    expect({ missing: surplus(answer.fields, have), extra: surplus(have, answer.fields) }).toEqual({ missing: [], extra: [] });
    expect(answer.fields.length).toBe(FIELDS.length);
  });
});
