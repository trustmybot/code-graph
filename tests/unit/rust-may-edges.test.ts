// The first may edges for Rust: dispatch to a trait's implementations (CODE_GRAPH.md, "The first may
// edges are dispatch to an override"). A call whose symbol rust-analyzer gives as a trait's method may
// run the method each `impl Trait for X` block of the repo defines, matched by the trait's own symbol;
// each gets a may edge labelled `override`. The fixture is a made-up crate of its own; each expectation
// is read off the rule, call by call. The tests run against the real rust-analyzer, and fail when
// CODE_GRAPH_REQUIRE_RUST_ANALYZER is set and none is on PATH.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { traitImplMethodDescriptor } from "../../src/languages/rust/scip.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

const HAS_RUST_ANALYZER = spawnSync("rust-analyzer", ["--version"]).status === 0;
const REQUIRED = (process.env.CODE_GRAPH_REQUIRE_RUST_ANALYZER ?? "") !== "";
if (!HAS_RUST_ANALYZER && !REQUIRED) console.warn("skipped: the tests of rust-may-edges.test.ts that need rust-analyzer: none on PATH");

describe("the method descriptor of a trait implementation's method", () => {
  const PKG = "rust-analyzer cargo shapes 0.1.0 ";

  test("an implementation's method gives its descriptor, whatever type it is for", () => {
    expect(traitImplMethodDescriptor(`${PKG}impl#[Circle][Shape]area().`)).toBe("area().");
    expect(traitImplMethodDescriptor(`${PKG}geo/impl#[T][Blank]area().`)).toBe("area().");
    expect(traitImplMethodDescriptor(`${PKG}impl#[\`&Circle\`][\`Add<Self>\`]add().`)).toBe("add().");
  });

  test("any other symbol gives none: a trait's own method, a type, an inherent implementation's method, a local", () => {
    expect(traitImplMethodDescriptor(`${PKG}Shape#area().`)).toBeNull();
    expect(traitImplMethodDescriptor(`${PKG}impl#[Counter][Iterator]Item#`)).toBeNull();
    expect(traitImplMethodDescriptor(`${PKG}impl#[Circle]new().`)).toBeNull();
    expect(traitImplMethodDescriptor("local 3")).toBeNull();
  });
});

test("rust-analyzer is on PATH when CODE_GRAPH_REQUIRE_RUST_ANALYZER is set", () => {
  expect(HAS_RUST_ANALYZER || !REQUIRED).toBe(true);
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const CARGO_TOML = lines("[package]", 'name = "shapes"', 'version = "0.1.0"', 'edition = "2021"');

const LIB = lines("pub mod geo;", "pub mod other;");

const GEO = lines(
  "pub trait Shape {", //                                                         1
  "    fn area(&self) -> f64;", //                                                2
  "    fn name(&self) -> u8 {", //                                                3
  "        0", //                                                                 4
  "    }", //                                                                     5
  "}", //                                                                         6
  "pub struct Circle;", //                                                        7
  "pub struct Square;", //                                                        8
  "impl Shape for Circle {", //                                                   9
  "    fn area(&self) -> f64 {", //                                               10
  "        1.0", //                                                               11
  "    }", //                                                                     12
  "}", //                                                                         13
  "impl Shape for Square {", //                                                   14
  "    fn area(&self) -> f64 {", //                                               15
  "        2.0", //                                                               16
  "    }", //                                                                     17
  "    fn name(&self) -> u8 {", //                                                18
  "        2", //                                                                 19
  "    }", //                                                                     20
  "}", //                                                                         21
  "pub trait Other {", //                                                         22
  "    fn area(&self) -> f64;", //                                                23
  "}", //                                                                         24
  "impl Other for Circle {", //                                                   25
  "    fn area(&self) -> f64 {", //                                               26
  "        3.0", //                                                               27
  "    }", //                                                                     28
  "}", //                                                                         29
  "pub struct Counter;", //                                                       30
  "impl Iterator for Counter {", //                                               31
  "    type Item = u8;", //                                                       32
  "    fn next(&mut self) -> Option<u8> {", //                                    33
  "        None", //                                                              34
  "    }", //                                                                     35
  "}", //                                                                         36
  "pub fn by_dyn(s: &dyn Shape) -> f64 {", //                                     37
  "    s.area()", //                                                              38
  "}", //                                                                         39
  "pub fn by_generic<T: Shape>(s: &T) -> f64 {", //                               40
  "    s.area()", //                                                              41
  "}", //                                                                         42
  "pub fn by_std(it: &mut dyn Iterator<Item = u8>) -> Option<u8> {", //           43
  "    it.next()", //                                                             44
  "}", //                                                                         45
  "pub fn by_default(s: &dyn Shape) -> u8 {", //                                  46
  "    s.name()", //                                                              47
  "}", //                                                                         48
  "pub fn by_concrete(c: &Square, o: &dyn Other) -> f64 {", //                    49
  "    c.area() + o.area()", //                                                   50
  "}", //                                                                         51
);

// A second trait named `Shape`, in another module: its implementation is no candidate of `geo::Shape`.
const OTHER = lines(
  "pub trait Shape {", //                                                         1
  "    fn area(&self) -> f64;", //                                                2
  "}", //                                                                         3
  "pub struct Tri;", //                                                           4
  "impl Shape for Tri {", //                                                      5
  "    fn area(&self) -> f64 {", //                                               6
  "        5.0", //                                                               7
  "    }", //                                                                     8
  "}", //                                                                         9
);

const GEO_FILE = "src/geo.rs";

type CallRow = { src: string; dst_name: string; line: number; pos: number; dst: string | null; call_state: string; src_id: number };
type MayRow = { src_id: number; line: number; pos: number; dst: string; rule: string; candidates: number };

let project: string;
let cargoHome: string;
let db: Database;
let calls: CallRow[];
let mays: MayRow[];

/** The one call named `name` that `src` makes on `line`, nth on that line from 0. */
function call(src: string, name: string, line: number, nth = 0): CallRow {
  const found = calls.filter((r) => r.src === `${GEO_FILE}:${src}` && r.dst_name === name && r.line === line);
  if (found.length <= nth) throw new Error(`${found.length} calls of ${name} in ${src} on line ${line}`);
  return found[nth]!;
}

/** The may edges of a call, as `path:qualified_name@start_line` with the rule, sorted. */
const mayOf = (c: CallRow): string[] =>
  mays
    .filter((m) => m.src_id === c.src_id && m.line === c.line && m.pos === c.pos)
    .map((m) => `${m.dst} ${m.rule}`)
    .sort();

describe.skipIf(!HAS_RUST_ANALYZER && !REQUIRED)("type-based resolution for Rust: may edges to a trait's implementations", () => {
  beforeAll(async () => {
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-rust-may-")));
    git(project, "init", "-q", "-b", "main");
    // An empty Cargo home of the test's own: nothing is fetched, and nothing is needed.
    cargoHome = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-cargo-")));
    setEnv("CARGO_HOME", cargoHome);
    const sha = commitFiles(project, {
      ".gitignore": RECORD_IGNORE,
      "Cargo.toml": CARGO_TOML,
      "src/lib.rs": LIB,
      "src/geo.rs": GEO,
      "src/other.rs": OTHER,
    });
    db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    calls = db
      .query(
        `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, e.line, e.pos, d.path || ':' || d.qualified_name AS dst, e.call_state, e.src_id
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'b' AND e.call_state IS NOT NULL ORDER BY e.pos`,
      )
      .all() as CallRow[];
    mays = db
      .query(
        `SELECT m.src_id, m.line, m.pos, d.path || ':' || d.qualified_name || '@' || d.start_line AS dst, m.rule, m.candidates
           FROM may_edges m JOIN symbols d ON d.id = m.dst_id WHERE m.layer = 'b'`,
      )
      .all() as MayRow[];
  }, 120_000);

  afterAll(() => {
    db?.close();
    restoreEnv();
    if (project !== undefined) rmSync(project, { recursive: true, force: true });
    if (cargoHome !== undefined) rmSync(cargoHome, { recursive: true, force: true });
  });

  const IMPLS = [`${GEO_FILE}:Circle.area@10 override`, `${GEO_FILE}:Square.area@15 override`];

  test("a call on `&dyn Shape` keeps its must edge to `Shape::area` and gets a may edge to each implementation's `area`", () => {
    const c = call("by_dyn", "area", 38);
    expect(c).toMatchObject({ dst: `${GEO_FILE}:Shape.area`, call_state: "resolved" });
    expect(mayOf(c)).toEqual(IMPLS);
  });

  test("a call on `&T` with `T: Shape` does the same", () => {
    const c = call("by_generic", "area", 41);
    expect(c).toMatchObject({ dst: `${GEO_FILE}:Shape.area`, call_state: "resolved" });
    expect(mayOf(c)).toEqual(IMPLS);
  });

  test("each may edge counts the call's candidates", () => {
    const c = call("by_dyn", "area", 38);
    expect(mays.filter((m) => m.src_id === c.src_id && m.pos === c.pos).map((m) => m.candidates)).toEqual([2, 2]);
  });

  test("a call of a std trait's method stays external and gets a may edge to the repo's implementation", () => {
    const c = call("by_std", "next", 44);
    expect(c).toMatchObject({ dst: null, call_state: "external" });
    expect(mayOf(c)).toEqual([`${GEO_FILE}:Counter.next@33 override`]);
  });

  test("an implementation that keeps the trait's default method gives no candidate; one that defines it does", () => {
    const c = call("by_default", "name", 47);
    expect(c).toMatchObject({ dst: `${GEO_FILE}:Shape.name`, call_state: "resolved" });
    expect(mayOf(c)).toEqual([`${GEO_FILE}:Square.name@18 override`]);
  });

  test("an implementation of another trait, with a method of the same name, gives no candidate, a trait of the same name included", () => {
    for (const c of [call("by_dyn", "area", 38), call("by_generic", "area", 41)]) {
      expect(mayOf(c).join(" ")).not.toContain("@26");
      expect(mayOf(c).join(" ")).not.toContain("other.rs");
    }
    const o = call("by_concrete", "area", 50, 1);
    expect(o).toMatchObject({ dst: `${GEO_FILE}:Other.area`, call_state: "resolved" });
    expect(mayOf(o)).toEqual([`${GEO_FILE}:Circle.area@26 override`]);
  });

  test("a call on a concrete type resolves to the implementation's method, with no may edge", () => {
    const c = call("by_concrete", "area", 50, 0);
    expect(c).toMatchObject({ dst: `${GEO_FILE}:Square.area`, call_state: "resolved" });
    expect(mayOf(c)).toEqual([]);
  });

  test("every may edge is labelled `override`, and none goes to its call's must-edge node", () => {
    expect(mays.length).toBeGreaterThan(0);
    for (const m of mays) expect(m.rule).toBe("override");
    for (const m of mays) {
      const c = calls.find((r) => r.src_id === m.src_id && r.pos === m.pos);
      expect(c).toBeDefined();
      expect(m.dst.startsWith(`${c!.dst}@`)).toBe(false);
    }
  });
});
