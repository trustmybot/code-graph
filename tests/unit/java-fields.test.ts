// Every Java field in the code graph (trustmybot/tmb#312): each declarator of a field declaration
// and of an interface constant, each enum constant and each record component is one `field` node
// held by its type and named through it, over its whole declaration (JLS 8.3, 8.9.3, 8.10.3, 9.3).
// The expectations are written by hand from the language's rules; when a JDK runs, the graph's field
// lines are also matched one to one against javac's own parser (tests/benchmark/java_ground_truth.java).
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { extractFile, loadParsers, type Parsers } from "./helpers/extract-native.ts";
import { type ExtractedSymbol } from "../../src/languages/contract.ts";
import { javaGroundTruth } from "../benchmark/java.ts";
import { jdkTest } from "../lib/jdk.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

let parsers: Parsers;
beforeAll(async () => {
  parsers = await loadParsers(["java"]);
});

const JAVA = [
  "package shop;", // 1
  "", // 2
  "import java.util.List;", // 3
  "import java.util.function.Supplier;", // 4
  "", // 5
  "public class Cart {", // 6
  "  /** The items in the cart. */", // 7
  "  private final List<String> items = List.of();", // 8: generic, with a doc
  "  int a = 1, b;", // 9: two declarators
  "  @Deprecated", // 10: annotations over lines
  "  @SuppressWarnings(\"unused\")", // 11
  "  protected static int count =", // 12
  "      size();", // 13: the call stays the type's
  "  int c = 1,", // 14: declarators over lines share them
  "      d = 2;", // 15
  "  Runnable r = () -> size();", // 16: a lambda value stays a field and a function
  "  Supplier<Integer> total = new Supplier<>() {", // 17: an anonymous class
  "    int seen = 0;", // 18: its field, held by Cart, member reach
  "    public Integer get() { return seen; }", // 19
  "  };", // 20
  "  public String label;", // 21
  "", // 22
  "  static int size() { return 0; }", // 23
  "", // 24
  "  static class Line {", // 25: a nested member type
  "    double price;", // 26
  "  }", // 27
  "", // 28
  "  void work() {", // 29
  "    int local = 0;", // 30: a local, no field
  "    class Local {", // 31: a local class
  "      String tag = \"t\";", // 32
  "    }", // 33
  "  }", // 34
  "}", // 35
  "", // 36
  "interface Taxed {", // 37
  "  double RATE = 0.08, MAX = 1;", // 38: interface constants
  "  double tax(double price);", // 39
  "}", // 40
  "", // 41
  "enum Color {", // 42
  "  RED,", // 43
  "  @Deprecated GREEN(2),", // 44
  "  BLUE(3) {", // 45: an enum constant with a body
  "    int shade = 1;", // 46: its anonymous class's field
  "  };", // 47
  "  private final int code;", // 48
  "  Color() { this(1); }", // 49
  "  Color(int code) { this.code = code; }", // 50
  "}", // 51
  "", // 52
  "record Point(@Deprecated int x,", // 53: record components
  "             int y) {", // 54
  "  static final Point ORIGIN = new Point(0, 0);", // 55
  "  Point {", // 56: a compact constructor, its made-up parameters no fields
  "    if (x < 0) throw new IllegalArgumentException();", // 57
  "  }", // 58
  "}", // 59
  "", // 60
  "record Many(int... xs) {}", // 61: a variable arity component
  "",
].join("\n");

/** Each field the fixture holds, by its name in the graph, with the lines its node spans and its holder's name. */
const FIELDS: Record<string, { lines: [number, number]; holder: string; member?: true }> = {
  "Cart.items": { lines: [8, 8], holder: "Cart" },
  "Cart.a": { lines: [9, 9], holder: "Cart" },
  "Cart.b": { lines: [9, 9], holder: "Cart" },
  "Cart.count": { lines: [10, 13], holder: "Cart" },
  "Cart.c": { lines: [14, 15], holder: "Cart" },
  "Cart.d": { lines: [14, 15], holder: "Cart" },
  "Cart.r": { lines: [16, 16], holder: "Cart" },
  "Cart.total": { lines: [17, 20], holder: "Cart" },
  seen: { lines: [18, 18], holder: "Cart", member: true },
  "Cart.label": { lines: [21, 21], holder: "Cart" },
  "Cart.Line.price": { lines: [26, 26], holder: "Cart.Line" },
  "Local.tag": { lines: [32, 32], holder: "Local" },
  "Taxed.RATE": { lines: [38, 38], holder: "Taxed" },
  "Taxed.MAX": { lines: [38, 38], holder: "Taxed" },
  "Color.RED": { lines: [43, 43], holder: "Color" },
  "Color.GREEN": { lines: [44, 44], holder: "Color" },
  "Color.BLUE": { lines: [45, 47], holder: "Color" },
  shade: { lines: [46, 46], holder: "Color", member: true },
  "Color.code": { lines: [48, 48], holder: "Color" },
  "Point.x": { lines: [53, 53], holder: "Point" },
  "Point.y": { lines: [54, 54], holder: "Point" },
  "Point.ORIGIN": { lines: [55, 55], holder: "Point" },
  "Many.xs": { lines: [61, 61], holder: "Many" },
};

const extract = (text: string) => extractFile(parsers, "shop/Cart.java", "java", text);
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

describe("every Java field is a node", () => {
  test("each declarator, interface constant, enum constant and record component is one field node, named through its type, over its whole declaration", () => {
    const { symbols } = extract(JAVA);
    const fields = fieldsOf(symbols);
    expect(Object.fromEntries(fields.map((s) => [s.qualified_name, [s.start_line, s.end_line]]))).toEqual(
      Object.fromEntries(Object.entries(FIELDS).map(([name, f]) => [name, f.lines])),
    );
    expect(fields.length).toBe(Object.keys(FIELDS).length);
  });

  test("a field is held by its type; an anonymous class's field by the node around it, with member reach", () => {
    const { symbols } = extract(JAVA);
    for (const f of fieldsOf(symbols)) {
      const want = FIELDS[f.qualified_name]!;
      const holder = typeRow(symbols, want.holder);
      expect(holder).toBeGreaterThanOrEqual(0);
      expect(f.parent).toBe(holder);
      expect(f.reach).toBe(want.member ? "member" : undefined);
    }
    // The local class is a type node of its own, inside the method it is declared in.
    const local = symbols[typeRow(symbols, "Local")]!;
    expect(symbols[local.parent!]?.qualified_name).toBe("Cart.work");
  });

  test("a field's doc, signature and export come from its declaration", () => {
    const { symbols } = extract(JAVA);
    const field = (name: string) => fieldsOf(symbols).find((s) => s.qualified_name === name)!;
    expect(field("Cart.items").doc).toBe("The items in the cart.");
    expect(field("Cart.items").signature).toContain("private final List<String> items");
    expect(field("Cart.a").signature).toBe(field("Cart.b").signature);
    expect(field("Cart.items").exported).toBe(0);
    expect(field("Cart.label").exported).toBe(1);
    expect(field("Taxed.RATE").exported).toBe(1);
    expect(field("Color.RED").exported).toBe(1);
    expect(field("Point.x").exported).toBe(0);
  });

  test("a local variable, a parameter and a compact constructor's parameters give no field", () => {
    const names = fieldsOf(extract(JAVA).symbols).map((s) => s.qualified_name);
    for (const name of ["local", "Cart.local", "price", "Taxed.price", "Color.code.code", "n"]) expect(names).not.toContain(name);
    expect(names.filter((n) => n === "Point.x")).toHaveLength(1);
  });

  test("fields change no function and no call: each call keeps its owner, and no field owns an edge or is a call's target", () => {
    const { symbols, edges } = extract(JAVA);
    const fieldRows = new Set(symbols.flatMap((s, i) => (s.kind === "field" ? [i] : [])));
    const calls = edges.filter((e) => e.kind !== "reads_field" && e.kind !== "writes_field");
    expect(calls.filter((e) => fieldRows.has(e.src) || (e.target !== undefined && fieldRows.has(e.target)))).toEqual([]);
    const callsOn = (line: number, name: string) => edges.filter((e) => e.kind === "calls" && e.line === line && e.dst_name === name).map((e) => symbols[e.src]!.qualified_name);
    expect(callsOn(13, "size")).toEqual(["Cart"]);
    expect(callsOn(16, "size")).toEqual(["function at line 16"]);
    expect(callsOn(17, "Supplier")).toEqual(["Cart"]);
    expect(callsOn(55, "Point")).toEqual(["Point"]);
    const callables = symbols.filter((s) => s.kind === "function" || s.kind === "method").map((s) => s.qualified_name);
    expect(callables.sort()).toEqual(["Cart.size", "Cart.work", "Color.Color", "Color.Color", "Point.Point", "Taxed.tax", "function at line 16", "get"].sort());
  });
});

describe("the field coverage test against javac's parser", () => {
  jdkTest("the fixture's field lines match javac's parser one to one (needs java on PATH, see CODE_GRAPH_REQUIRE_JDK)", () => {
    const ref = javaGroundTruth(new Map([["shop/Cart.java", JAVA]]));
    const answer = ref.files["shop/Cart.java"];
    if (answer === undefined || "error" in answer) throw new Error(`javac's parser cannot read the fixture: ${answer === undefined ? "no answer" : answer.error}`);
    const have = fieldsOf(extract(JAVA).symbols).map((s) => `${s.start_line}-${s.end_line}`);
    expect({ missing: surplus(answer.fields, have), extra: surplus(have, answer.fields) }).toEqual({ missing: [], extra: [] });
    expect(answer.fields.length).toBe(Object.keys(FIELDS).length);
  });
});
