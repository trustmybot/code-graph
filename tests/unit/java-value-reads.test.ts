// Java's reads of a constant and its method references in the code graph (CODE_GRAPH.md, "Edges on
// proof"), by name-based resolution: a constant is a field, so a method that reads one by its simple
// name inside the declaring class, or as `Type.NAME`, has a `reads_field`
// edge to it (JLS 6.5.6.1, 15.11); a method reference, `Type::name` or `this::name`, is a
// `references` edge to the method (15.13). A name a parameter, a local or a lambda's parameter
// shadows makes no edge (6.4.1). The expectations are written by hand from the language's rules.
// No test here runs javac: type-based resolution is not covered.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gitRepo, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, lookupSymbol, openGraphDb, type SymbolCard } from "../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const FILE = "shop/Cart.java";

const SOURCE = [
  "package shop;",
  "",
  "import java.util.function.IntUnaryOperator;",
  "import java.util.function.Supplier;",
  "",
  "public class Cart {",
  "  static final int LIMIT = 10;",
  "  static final int DOUBLE = LIMIT * 2; // site:field-value",
  "",
  "  int room(int used) { return LIMIT - used + LIMIT; } // site:bare",
  "  double taxed(double price) { return price * Rates.TAX; } // site:typed",
  "  boolean red(Object c) { return c == Color.RED; } // site:enum",
  "  int far(int n) { return n + Remote.LIMIT; } // site:other-file",
  "",
  "  int byParameter(int LIMIT) { return LIMIT; } // site:parameter",
  "  int byLocal() { int LIMIT = 1; return LIMIT; } // site:local",
  "  IntUnaryOperator byLambda() { return LIMIT -> LIMIT + 1; } // site:lambda",
  "",
  "  static int helper() { return 1; }",
  "  int run() { return 2; }",
  "  Supplier<Integer> first() { return Cart::helper; } // site:type-reference",
  "  Supplier<Integer> second() { return this::run; } // site:this-reference",
  "  Supplier<Integer> third(Supplier<Integer> other) { return other::get; } // site:value-reference",
  "  Supplier<Cart> fourth() { return Cart::new; } // site:constructor-reference",
  "}",
  "",
  "class Rates {",
  "  static final double TAX = 0.2;",
  "}",
  "",
  "enum Color { RED, GREEN }",
  "",
].join("\n");

const FILES: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  [FILE]: SOURCE,
  "shop/Remote.java": "package shop;\n\nclass Remote {\n  static final int LIMIT = 3;\n}\n",
};

const lineOf = (marker: string): number => {
  const line = SOURCE.split("\n").findIndex((l) => l.endsWith(`// site:${marker}`)) + 1;
  if (line === 0) throw new Error(`no line marked // site:${marker}`);
  return line;
};

type EdgeRow = { src: string; kind: string; dst: string; line: number; resolution: string };

let project: string;
let db: Database;
let edges: EdgeRow[];
let kinds: Record<string, number>;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-java-value-reads-")));
  const sha = gitRepo(project, FILES);
  db = openGraphDb(project, null);
  await buildLayer(db, project, sha, "a", { force: true, strategy: "name-based" });
  edges = db
    .query(
      `SELECT s.qualified_name AS src, e.kind, d.qualified_name AS dst, e.line, e.resolution FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = 'a' AND s.path = ? AND e.kind IN ('reads_field', 'references') ORDER BY e.line, e.kind, d.qualified_name`,
    )
    .all(FILE) as EdgeRow[];
  kinds = Object.fromEntries((db.query("SELECT kind, count(*) AS n FROM edges WHERE layer = 'a' GROUP BY kind").all() as { kind: string; n: number }[]).map((r) => [r.kind, r.n]));
});

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

const at = (marker: string): string[] => edges.filter((e) => e.line === lineOf(marker)).map((e) => `${e.src} ${e.kind} ${e.dst}`);

function cardOf(name: string): SymbolCard {
  const [card] = lookupSymbol(db, "a", name, FILE).cards;
  if (card === undefined) throw new Error(`no card for ${name}`);
  return card;
}

test("a method that reads a constant of its own class by its simple name reads the field, once however often", () => {
  expect(at("bare")).toEqual(["Cart.room reads_field Cart.LIMIT"]);
  expect(edges.every((e) => e.resolution === "exact")).toBe(true);
});

test("a constant of a type of the same file, read as `Type.NAME`, is a field read; an enum constant is one", () => {
  expect(at("typed")).toEqual(["Cart.taxed reads_field Rates.TAX"]);
  expect(at("enum")).toEqual(["Cart.red reads_field Color.RED"]);
});

test("a constant read in a field's value is read by the type, as a call there is the type's", () => {
  expect(at("field-value")).toEqual(["Cart reads_field Cart.LIMIT"]);
});

test("the constant's card lists each reader, and a reader's card the fields it reads", () => {
  expect(cardOf("Cart.LIMIT").fieldReaders.map((r) => [r.qualifiedName, r.lines])).toEqual([
    ["Cart", [lineOf("field-value")]],
    ["Cart.room", [lineOf("bare")]],
  ]);
  expect(cardOf("Rates.TAX").fieldReaders.map((r) => r.qualifiedName)).toEqual(["Cart.taxed"]);
  expect(cardOf("Cart.room").fieldsRead.map((r) => r.qualifiedName)).toEqual(["Cart.LIMIT"]);
});

test("a name shadowed by a parameter, a local or a lambda's parameter makes no edge", () => {
  for (const site of ["parameter", "local", "lambda"]) expect(at(site)).toEqual([]);
});

test("a constant of a type of another file of the package is a field read", () => {
  expect(at("other-file")).toEqual(["Cart.far reads_field Remote.LIMIT"]);
});

test("a method reference on a type of the file or on `this` references the method", () => {
  expect(at("type-reference")).toEqual(["Cart.first references Cart.helper"]);
  expect(at("this-reference")).toEqual(["Cart.second references Cart.run"]);
  expect(cardOf("Cart.helper").callers.map((c) => c.qualifiedName)).toEqual(["Cart.first"]);
});

test("a method reference on a value, and one to a constructor, make no edge", () => {
  expect(at("value-reference")).toEqual([]);
  expect(at("constructor-reference")).toEqual([]);
});

test("no other read or reference is stored", () => {
  expect(kinds["reads_field"]).toBe(5);
  expect(kinds["references"]).toBe(2);
});
