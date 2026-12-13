// Every Go struct field in the code graph (trustmybot/tmb#312): each name a field declaration of a
// struct type that a type node holds declares is one `field` node `T.f`, held by T, over the
// declaration's lines; an embedded field takes its type's name; `_` declares nothing (Go spec,
// "Struct types"; CODE_GRAPH.md "Node labels: cases"). The expectations are written by hand from
// the spec; when `go` runs, the graph's field lines are also matched one to one against Go's own
// parser (tests/benchmark/go_ground_truth.go).
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { extractFile, loadParsers, type Parsers } from "../fixtures/d1/extract-native.ts";
import { type ExtractedSymbol } from "../../src/languages/contract.ts";
import { goGroundTruth } from "../benchmark/go.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const goFound = spawnSync("go", ["version"], { encoding: "utf8" }).status === 0;
if (!goFound) console.warn("skipped: the tests of go-fields.test.ts that need go: none on PATH");

let parsers: Parsers;
beforeAll(async () => {
  parsers = await loadParsers(["go"]);
});

const GO = [
  "package shop", // 1
  "", // 2
  'import "io"', // 3
  "", // 4
  "// Cart holds what a shopper picks.", // 5
  "type Cart struct {", // 6
  "\t// Items are the picked items.", // 7
  "\tItems []Item", // 8: with a doc
  "\ta, b  int", // 9: two names, one declaration
  "\t_     float32", // 10: the blank identifier, no node
  "\tio.Reader", // 11: embedded, qualified
  "\t*Owner", // 12: embedded, a pointer
  "\tPos   struct{ X, Y int }", // 13: a field; X and Y are no nodes
  "\tOnChange func(n int) bool", // 14: a field of function type, no callable
  '\ttag   string `json:"tag"`', // 15: a tag
  "\tNested struct {", // 16: a field over lines
  "\t\tinner int", // 17: no node
  "\t}", // 18
  "}", // 19
  "", // 20
  "type Item struct{ Name string }", // 21
  "", // 22
  "type Owner struct {", // 23
  "\tBase[int]", // 24: embedded, generic
  "\t*io.SectionReader", // 25: embedded, a pointer to a qualified type
  "}", // 26
  "", // 27
  "type Base[T any] struct{ v T }", // 28
  "", // 29
  "type Pair[K comparable, V any] struct {", // 30: generic
  "\tkey K", // 31
  "\tval V", // 32
  "}", // 33
  "", // 34
  "type (", // 35: grouped
  "\tLeft  struct{ L int }", // 36
  "\tParen (struct{ P int })", // 37: parenthesized
  "\tEmpty struct{}", // 38
  ")", // 39
  "", // 40
  "type Point = struct{ X, Y int }", // 41: an alias, held by its type node
  "", // 42
  "type Items []struct{ Q int }", // 43: no struct type of its own, no field
  "", // 44
  "type Shape interface {", // 45: an interface has no fields
  "\tio.Reader", // 46
  "\tArea() float64", // 47
  "}", // 48
  "", // 49
  "var loose struct{ V int }", // 50: no type node, no field
  "", // 51
  "func (c *Cart) Total() int { return c.a + len(c.Items) }", // 52
  "", // 53
  "func (c *Cart) Fire() bool { return c.OnChange(1) }", // 54
  "", // 55
  "func local(p struct{ S int }) {", // 56: a struct in a signature, no field
  "\ttype Local struct{ In int }", // 57: a type inside a function, no type node, no field
  "\t_ = Local{}", // 58
  "}", // 59
  "",
].join("\n");

/** Each field the fixture holds, by its name in the graph, with the lines its node spans and its holder's name. */
const FIELDS: Record<string, { lines: [number, number]; holder: string }> = {
  "Cart.Items": { lines: [8, 8], holder: "Cart" },
  "Cart.a": { lines: [9, 9], holder: "Cart" },
  "Cart.b": { lines: [9, 9], holder: "Cart" },
  "Cart.Reader": { lines: [11, 11], holder: "Cart" },
  "Cart.Owner": { lines: [12, 12], holder: "Cart" },
  "Cart.Pos": { lines: [13, 13], holder: "Cart" },
  "Cart.OnChange": { lines: [14, 14], holder: "Cart" },
  "Cart.tag": { lines: [15, 15], holder: "Cart" },
  "Cart.Nested": { lines: [16, 18], holder: "Cart" },
  "Item.Name": { lines: [21, 21], holder: "Item" },
  "Owner.Base": { lines: [24, 24], holder: "Owner" },
  "Owner.SectionReader": { lines: [25, 25], holder: "Owner" },
  "Base.v": { lines: [28, 28], holder: "Base" },
  "Pair.key": { lines: [31, 31], holder: "Pair" },
  "Pair.val": { lines: [32, 32], holder: "Pair" },
  "Left.L": { lines: [36, 36], holder: "Left" },
  "Paren.P": { lines: [37, 37], holder: "Paren" },
  "Point.X": { lines: [41, 41], holder: "Point" },
  "Point.Y": { lines: [41, 41], holder: "Point" },
};

const extract = (text: string) => extractFile(parsers, "shop/cart.go", "go", text);
const fieldsOf = (symbols: ExtractedSymbol[]): ExtractedSymbol[] => symbols.filter((s) => s.kind === "field");
const typeRow = (symbols: ExtractedSymbol[], name: string): number => symbols.findIndex((s) => s.kind === "type" && s.qualified_name === name);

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

describe("every Go struct field is a node", () => {
  test("each name of a named struct type's field declaration is one field node `T.f`, over the declaration's lines", () => {
    const fields = fieldsOf(extract(GO).symbols);
    expect(Object.fromEntries(fields.map((s) => [s.qualified_name, [s.start_line, s.end_line]]))).toEqual(
      Object.fromEntries(Object.entries(FIELDS).map(([name, f]) => [name, f.lines])),
    );
    expect(fields.length).toBe(Object.keys(FIELDS).length);
  });

  test("a field is held by its type", () => {
    const { symbols } = extract(GO);
    for (const f of fieldsOf(symbols)) {
      const holder = typeRow(symbols, FIELDS[f.qualified_name]!.holder);
      expect(holder).toBeGreaterThanOrEqual(0);
      expect(f.parent).toBe(holder);
    }
  });

  test("`_`, a struct type with no name, a type declared in a function and an interface give no field", () => {
    const names = fieldsOf(extract(GO).symbols).map((s) => s.qualified_name);
    for (const name of ["Cart._", "_", "Cart.X", "Pos.X", "X", "Cart.inner", "Nested.inner", "inner", "Items.Q", "Q", "loose.V", "V", "S", "Local.In", "In", "Shape.Reader", "Shape.Area"]) {
      expect(names).not.toContain(name);
    }
    expect(names.filter((n) => n.startsWith("Shape.") || n.startsWith("Empty.") || n.startsWith("Items."))).toEqual([]);
  });

  test("a field's doc, signature and export come from its declaration", () => {
    const field = (name: string) => fieldsOf(extract(GO).symbols).find((s) => s.qualified_name === name)!;
    expect(field("Cart.Items").doc).toBe("Items are the picked items.");
    expect(field("Cart.a").doc).toBe("");
    expect(field("Cart.a").signature).toBe(field("Cart.b").signature);
    expect(field("Cart.tag").signature).toBe('tag string `json:"tag"`');
    expect(field("Cart.Items").exported).toBe(1);
    expect(field("Cart.Reader").exported).toBe(1);
    expect(field("Cart.Owner").exported).toBe(1);
    expect(field("Cart.a").exported).toBe(0);
    expect(field("Cart.tag").exported).toBe(0);
    expect(field("Pair.key").exported).toBe(0);
  });

  test("a field of function type is a field and no callable; fields change no function and no call", () => {
    const { symbols, edges } = extract(GO);
    const callables = symbols.filter((s) => s.kind === "function" || s.kind === "method").map((s) => s.qualified_name);
    expect(callables.sort()).toEqual(["Cart.Fire", "Cart.Total", "Shape.Area", "local"].sort());
    const fieldRows = new Set(symbols.flatMap((s, i) => (s.kind === "field" ? [i] : [])));
    expect(edges.filter((e) => fieldRows.has(e.src) || (e.target !== undefined && fieldRows.has(e.target)))).toEqual([]);
    const callsOn = (line: number, name: string) => edges.filter((e) => e.kind === "calls" && e.line === line && e.dst_name === name).map((e) => symbols[e.src]!.qualified_name);
    expect(callsOn(52, "len")).toEqual(["Cart.Total"]);
    expect(callsOn(54, "OnChange")).toEqual(["Cart.Fire"]);
  });
});

describe("the field coverage test against Go's parser", () => {
  test.skipIf(!goFound)("the fixture's field lines match go/parser one to one (skipped without go on PATH)", () => {
    const ref = goGroundTruth(new Map([["shop/cart.go", GO]]));
    const answer = ref.files["shop/cart.go"];
    if (answer === undefined || "error" in answer) throw new Error(`go/parser cannot read the fixture: ${answer === undefined ? "no answer" : answer.error}`);
    const have = fieldsOf(extract(GO).symbols).map((s) => `${s.start_line}-${s.end_line}`);
    expect({ missing: surplus(answer.fields, have), extra: surplus(have, answer.fields) }).toEqual({ missing: [], extra: [] });
    expect(answer.fields.length).toBe(Object.keys(FIELDS).length);
  });
});
