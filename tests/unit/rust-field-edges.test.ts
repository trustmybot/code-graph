// Field edges for Rust (CODE_GRAPH.md, "A read or a write of a field links to the field"): a read or a
// write of a named field links the symbol that owns the access, as it owns a call, to the field's node,
// only when the type of its object is proven. By name that is `self` in the type's own implementations
// and the type a struct expression or pattern names; rust-analyzer tells the type of any other object.
// A struct expression writes each field it names, a pattern reads it. A method's name, a local variable
// and a tuple struct's position are no field's node.
// The fixture is a small crate of its own; each expectation is read off the Rust Reference
// (https://doc.rust-lang.org/reference/), not off the graph's output. Each access is found by the
// comment on its line.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, lookupSymbol, openGraphDb, type SymbolCard } from "../../src/index.ts";

setDefaultTimeout(60_000);

const HAS_RUST_ANALYZER = spawnSync("rust-analyzer", ["--version"]).status === 0;
if (!HAS_RUST_ANALYZER) console.warn("skipped: the tests of rust-field-edges.test.ts that need rust-analyzer: none on PATH");

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const CART = lines(
  "use std::collections::HashMap;",
  "pub struct Point { pub x: u32, pub y: u32 }",
  "pub struct Coin(pub u32);",
  "pub struct Cart {",
  "    pub items: Vec<u32>,",
  "    pub count: u32,",
  "    pub at: Point,",
  "    pub slot: Box<u32>,",
  "    pub by_name: HashMap<u32, u32>,",
  "    pub on_change: fn(u32) -> u32,",
  "}",
  "pub union Bits { pub int: u32, pub float: f32 }",
  "pub enum Shape { Square { count: u32 }, Dot }",
  "pub struct Shelf { pub items: Vec<u32>, pub count: u32 }",
  "impl Cart {",
  "    pub const LIMIT: u32 = 9;",
  "    pub fn add(&mut self, v: u32) {",
  "        self.items.push(v); // site:method-on-field",
  "        self.items[0] = v; // site:index",
  "        self.at.x = v; // site:nested",
  "        self.count = v; // site:assign",
  "        self.count += v; // site:augmented",
  "        (self.count) = self.at.y; // site:parenthesized",
  "        let n = &mut self.count; // site:borrowed",
  "        *n = self.count + self.count; // site:twice",
  "        self.save(); // site:save",
  "    }",
  "    fn save(&self) {}",
  "    pub fn deref(&mut self) { *self.slot = 1; } // site:through-pointer",
  "    pub fn fire(&self) -> u32 { (self.on_change)(1) } // site:function-field",
  "    pub fn apart(&mut self) {",
  "        let mut n = 0;",
  "        (self.count, n) = (1, 2); // site:tuple-target",
  "        [self.count, n] = [n, 3]; // site:array-target",
  "        Coin(self.count) = Coin(n); // site:tuple-struct-target",
  "        Point { x: self.count, y: n } = Point { x: 1, y: 2 }; // site:struct-target",
  "    }",
  "    pub fn closure(&self) -> Vec<u32> { self.items.iter().map(|i| i + self.count).collect() } // site:closure",
  "    pub fn moved(self, count: u32) -> Self {",
  "        Self { count, ..self } // site:shorthand-literal",
  "    }",
  "    pub fn pattern(&self) -> u32 {",
  "        let Self { count: n, .. } = self; // site:self-pattern",
  "        let Cart { at, .. } = self; // site:shorthand-pattern",
  "        n + at.x // site:through-local",
  "    }",
  "    pub fn told(&self) { println!(\"{}\", self.count); } // site:macro",
  "    pub fn limit() -> u32 { Self::LIMIT }",
  "}",
  "pub fn point(x: u32) -> Point { Point { x, y: 1 } } // site:literal",
  "pub fn bits() -> Bits { Bits { int: 1 } } // site:union",
  "pub fn typed(cart: &Cart, boxed: Box<Point>) -> u32 { cart.count + boxed.x } // site:typed",
  "pub fn write(cart: &mut Cart) { cart.count = 1; } // site:typed-write",
  "pub fn each(points: &[Point]) -> u32 { points.iter().map(|p| p.y).sum() } // site:inferred",
  "pub fn shadow(count: u32) -> u32 { let items = count; items + count } // site:shadow",
  "pub fn square(shape: Shape) -> u32 { match shape { Shape::Square { count } => count, Shape::Dot => 0 } } // site:variant",
  "pub fn make() -> Shape { Shape::Square { count: 1 } } // site:variant-literal",
  "pub fn position(coin: Coin) -> u32 { coin.0 } // site:position",
  "pub fn generic<T: Into<u32>>(t: T) -> u32 { missing.count } // site:unproven",
  // rust-analyzer gives both `Twin`s one name, so its answer for the field of either proves none.
  "pub struct Twin { pub n: u32 }",
  "pub fn local() -> u32 { struct Twin { n: u32 } let t = Twin { n: 1 }; t.n } // site:local-type",
  "pub fn twin(t: &Twin) -> u32 { t.n } // site:two-types",
  "pub fn outside(r: std::ops::Range<u32>) -> u32 { r.start } // site:outside",
  "pub trait Counted { fn count(&self) -> u32; }",
  "impl Counted for Shelf { fn count(&self) -> u32 { self.count } } // site:trait-impl",
  "impl<Shelf> Counted for Vec<Shelf> { fn count(&self) -> u32 { 0 } }",
);

const REMOTE = lines(
  "use crate::cart::{Cart, Point as Spot};",
  "impl Cart {",
  "    pub fn far(&mut self) { self.count = 2; } // site:far-impl",
  "}",
  "pub fn spot() -> Spot { Spot { x: 1, y: 2 } } // site:renamed",
  "pub fn origin() -> crate::cart::Point { crate::cart::Point { x: 0, y: 0 } } // site:path",
  "mod inner {",
  "    use super::*;",
  "    impl Cart { fn deep(&self) -> u32 { self.count } } // site:glob-impl",
  "}",
);

const GATED = lines(
  "pub struct Gate {",
  "    #[cfg(feature = \"old\")]",
  "    pub path: u8,",
  "    #[cfg(not(feature = \"old\"))]",
  "    pub path: u16,",
  "}",
  "impl Gate {",
  "    #[cfg(feature = \"old\")]",
  "    pub fn left_out(&self) -> u8 { self.path } // site:cfg-first",
  "    #[cfg(not(feature = \"old\"))]",
  "    pub fn kept(&self) -> u16 { self.path } // site:cfg-second",
  "    pub fn either(&self) { let _ = self.path; } // site:cfg-either",
  "}",
);

const FILES: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "Cargo.toml": lines("[package]", 'name = "shop"', 'version = "0.1.0"', 'edition = "2021"'),
  "Cargo.lock": lines("version = 3", "", "[[package]]", 'name = "shop"', 'version = "0.1.0"'),
  "src/lib.rs": "pub mod cart;\npub mod gated;\npub mod remote;\n",
  "src/cart.rs": CART,
  "src/gated.rs": GATED,
  "src/remote.rs": REMOTE,
};

/** The file and the 1-based line that hold `// site:<name>`. */
function placeOf(name: string): [string, number] {
  for (const [file, text] of Object.entries(FILES)) {
    const at = text.split("\n").findIndex((l) => l.endsWith(`// site:${name}`));
    if (at >= 0) return [file, at + 1];
  }
  throw new Error(`no line is marked site:${name}`);
}

let project: string;

beforeAll(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-rust-field-edges-")));
  git(project, "init", "-q", "-b", "main");
  commitFiles(project, FILES);
});

afterAll(() => {
  if (project) rmSync(project, { recursive: true, force: true });
});

type EdgeRow = { path: string; src: string; kind: string; dst: string | null; start: number; line: number; strategy: string; state: string | null };

for (const strategy of ["name-based", "type-based"] as const) {
  const typed = strategy === "type-based";
  describe.skipIf(typed && !HAS_RUST_ANALYZER)(`${strategy} resolution`, () => {
    let db: Database;
    let edges: EdgeRow[];

    beforeAll(async () => {
      db = openGraphDb(project, null);
      const stats = await buildLayer(db, project, git(project, "rev-parse", "HEAD"), strategy, { force: true, strategy });
      expect(stats.strategyNote).toBeNull();
      edges = db
        .query(
          `SELECT s.path, s.qualified_name AS src, e.kind, d.qualified_name AS dst, d.start_line AS start, e.line, e.strategy, e.call_state AS state
             FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? ORDER BY e.line, e.kind, dst`,
        )
        .all(strategy) as EdgeRow[];
    });

    afterAll(() => db?.close());

    const at = (site: string): EdgeRow[] => {
      const [file, line] = placeOf(site);
      return edges.filter((e) => e.path === file && e.line === line);
    };
    /** The field edges of a marked line, as `owner reads|writes field`. */
    const uses = (site: string): string[] =>
      at(site)
        .filter((e) => e.kind.endsWith("_field"))
        .map((e) => `${e.src} ${e.kind.replace("_field", "")} ${e.dst}`);
    const cardOf = (name: string): SymbolCard => lookupSymbol(db, strategy, name, "src/cart.rs").cards[0]!;

    test("an assignment's target, a compound one's and one in parentheses are writes", () => {
      expect(uses("assign")).toEqual(["Cart.add writes Cart.count"]);
      expect(uses("augmented")).toEqual(["Cart.add writes Cart.count"]);
      expect(uses("parenthesized")).toEqual(["Cart.add reads Cart.at", ...(typed ? ["Cart.add reads Point.y"] : []), "Cart.add writes Cart.count"]);
    });

    test("each part of a target that is taken apart is a write, and the struct there is read", () => {
      for (const site of ["tuple-target", "array-target", "tuple-struct-target"]) expect(uses(site)).toEqual(["Cart.apart writes Cart.count"]);
      expect(uses("struct-target")).toEqual([
        "Cart.apart reads Point.x",
        "Cart.apart reads Point.y",
        "Cart.apart writes Cart.count",
        "Cart.apart writes Point.x",
        "Cart.apart writes Point.y",
      ]);
    });

    test("a method called on a field, a write below it or through it and a `&mut` borrow are reads", () => {
      expect(uses("method-on-field")).toEqual(["Cart.add reads Cart.items"]);
      expect(uses("index")).toEqual(["Cart.add reads Cart.items"]);
      expect(uses("nested")).toEqual(["Cart.add reads Cart.at", ...(typed ? ["Cart.add writes Point.x"] : [])]);
      expect(uses("through-pointer")).toEqual(["Cart.deref reads Cart.slot"]);
      expect(uses("borrowed")).toEqual(["Cart.add reads Cart.count"]);
    });

    test("two reads of one field on one line are one edge, and a closure's read is the closure's", () => {
      expect(uses("twice")).toEqual(["Cart.add reads Cart.count"]);
      expect(uses("closure")).toEqual(["callback of `map` reads Cart.count", "Cart.closure reads Cart.items"]);
    });

    test("a struct expression writes each field it names, and a pattern reads it; `..base` names none", () => {
      expect(uses("literal")).toEqual(["point writes Point.x", "point writes Point.y"]);
      expect(uses("union")).toEqual(["bits writes Bits.int"]);
      expect(uses("shorthand-literal")).toEqual(["Cart.moved writes Cart.count"]);
      expect(uses("self-pattern")).toEqual(["Cart.pattern reads Cart.count"]);
      expect(uses("shorthand-pattern")).toEqual(["Cart.pattern reads Cart.at"]);
    });

    test("a field that holds a function is read where it is called, in one call", () => {
      expect(uses("function-field")).toEqual(["Cart.fire reads Cart.on_change"]);
      expect(at("function-field").filter((e) => e.state !== null).length).toBe(1);
    });

    test("a method's name is no field, and a trait's method of a field's name is not the field", () => {
      expect(uses("save")).toEqual([]);
      expect(at("save").map((e) => e.kind)).toEqual(["calls"]);
      expect(uses("trait-impl")).toEqual(["Shelf.count reads Shelf.count"]);
    });

    test("an implementation in another file, a name a `use` renames, a path and a glob reach the type", () => {
      expect(uses("far-impl")).toEqual(["Cart.far writes Cart.count"]);
      expect(uses("renamed")).toEqual(["spot writes Point.x", "spot writes Point.y"]);
      expect(uses("path")).toEqual(["origin writes Point.x", "origin writes Point.y"]);
      expect(uses("glob-impl")).toEqual(["Cart.deep reads Cart.count"]);
    });

    test("of two fields of a name under `cfg`, an access has the one that is there with it, else the one rust-analyzer loads", () => {
      const starts = (site: string) => at(site).filter((e) => e.kind === "reads_field").map((e) => [e.start, e.strategy]);
      // The build rust-analyzer loads leaves the first out, so the file's own rules prove it.
      expect(starts("cfg-first")).toEqual([[2, "name-based"]]);
      expect(starts("cfg-second")).toEqual([[4, strategy]]);
      expect(starts("cfg-either")).toEqual(typed ? [[4, strategy]] : []);
    });

    test("the type of any other object, a parameter, a local or a closure's parameter, is rust-analyzer's to tell", () => {
      expect(uses("typed")).toEqual(typed ? ["typed reads Cart.count", "typed reads Point.x"] : []);
      expect(uses("typed-write")).toEqual(typed ? ["write writes Cart.count"] : []);
      expect(uses("inferred")).toEqual(typed ? ["callback of `map` reads Point.y"] : []);
      expect(uses("through-local")).toEqual(typed ? ["Cart.pattern reads Point.x"] : []);
    });

    test("in a macro's input rust-analyzer alone says what is a field", () => {
      expect(uses("macro")).toEqual(typed ? ["Cart.told reads Cart.count"] : []);
    });

    test("no edge: a local variable or a parameter of a field's name, a variant's field, a tuple struct's position, a type in a function, one outside the repo, and an object nothing proves", () => {
      for (const site of ["shadow", "variant", "variant-literal", "position", "local-type", "two-types", "outside", "unproven"]) expect([site, uses(site)]).toEqual([site, []]);
    });

    test("a field edge has its target and no call state, and a constant keeps its own", () => {
      const fields = edges.filter((e) => e.kind.endsWith("_field"));
      expect(fields.filter((e) => e.dst === null || e.state !== null)).toEqual([]);
      expect(fields.filter((e) => e.dst === "Cart.LIMIT")).toEqual([]);
    });

    test("a field's card lists its readers and its writers apart; a function's the fields it reads and writes", () => {
      const field = cardOf("Cart.count");
      const line = (site: string) => placeOf(site)[1];
      const of = (rows: SymbolCard["fieldReaders"], name: string) => rows.find((r) => r.qualifiedName === name)?.lines;
      expect(of(field.fieldReaders, "Cart.add")).toEqual([line("borrowed"), line("twice")]);
      expect(of(field.fieldWriters, "Cart.add")).toEqual([line("assign"), line("augmented"), line("parenthesized")]);
      expect(of(field.fieldWriters, "Cart.far")).toEqual([line("far-impl")]);
      expect(of(field.fieldReaders, "Cart.far")).toBeUndefined();
      const fire = cardOf("Cart.fire");
      expect(fire.fieldsRead.map((r) => r.qualifiedName)).toEqual(["Cart.on_change"]);
      expect(fire.fieldsWritten).toEqual([]);
    });
  });
}
