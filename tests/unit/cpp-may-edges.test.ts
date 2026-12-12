// The first may edges, dispatch to an override, for C++ in type-based resolution (CODE_GRAPH.md,
// "The first may edges are dispatch to an override"): a call of a virtual member function through
// an object, a pointer or a reference keeps its must edge to the declaration it binds and gets a may
// edge, rule "override", to each method of the repo that overrides it below the receiver's static
// class. Each expectation is read off that rule and the C++ standard ([class.virtual], [class.cdtor]),
// not off the graph's output. The fixture is a small program of its own, run through the real
// clangd: with none on PATH the tests skip, unless CODE_GRAPH_REQUIRE_CLANGD is set, when they fail.
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { memberFunctionUsr, receiverOf } from "../../src/languages/c/clangd.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(60_000);

const HAS_CLANGD = spawnSync("clangd", ["--version"]).status === 0;
const CLANGD_REQUIRED = (process.env.CODE_GRAPH_REQUIRE_CLANGD ?? "") !== "";
const MISSING = "CODE_GRAPH_REQUIRE_CLANGD is set but `clangd --version` fails: no clangd on PATH. Install clangd, or unset CODE_GRAPH_REQUIRE_CLANGD to skip these tests.";
if (!HAS_CLANGD && !CLANGD_REQUIRED) console.warn("skipped: the tests of cpp-may-edges.test.ts that need clangd: none on PATH");

describe("the receiver a call names, read off the text before its name", () => {
  const at = (text: string, name: string) => receiverOf(text, text.lastIndexOf(name));

  test("a call through a pointer, a reference or a call's result has a value receiver, ending at its last character", () => {
    expect(at("s->area()", "area")).toEqual({ kind: "value", at: 0 });
    expect(at("shape . area()", "area")).toEqual({ kind: "value", at: 4 });
    expect(at("get()->area()", "area")).toEqual({ kind: "value", at: 4 });
    expect(at("p->template area<int>()", "area")).toEqual({ kind: "value", at: 0 });
  });

  test("`this->m()` is on its own object, and so is a bare `m()`", () => {
    expect(at("this->area()", "area")).toEqual({ kind: "this", at: 3 });
    expect(at("return area();", "area")).toEqual({ kind: "implicit" });
    expect(at("area()", "area")).toEqual({ kind: "implicit" });
    expect(at("mythis->area()", "area")).toEqual({ kind: "value", at: 5 });
  });

  test("a call qualified by a class binds by the name written", () => {
    expect(at("s->Shape::area()", "area")).toEqual({ kind: "qualified" });
    expect(at("this->Shape::area()", "area")).toEqual({ kind: "qualified" });
    expect(at("Shape::area()", "area")).toEqual({ kind: "qualified" });
  });
});

describe("which USR names a member function", () => {
  test("a function of a class, a structure, a class template or a union is a member function; a free function is none", () => {
    expect(memberFunctionUsr("c:@S@Shape@F@area#1")).toBe(true);
    expect(memberFunctionUsr("c:@N@yard@S@Plot@F@acres#1")).toBe(true);
    expect(memberFunctionUsr("c:@ST>1#T@Box@F@get#")).toBe(true);
    expect(memberFunctionUsr("c:@U@Cell@F@get#")).toBe(true);
    expect(memberFunctionUsr("c:@F@ripen")).toBe(false);
    expect(memberFunctionUsr("c:@N@yard@F@measure#&1$@N@yard@S@Plot#")).toBe(false);
    expect(memberFunctionUsr("c:@S@crate@FI@sort")).toBe(false);
    expect(memberFunctionUsr(undefined)).toBe(false);
  });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const SHAPE_HPP = lines(
  "#pragma once", //                                                    1
  "class Shape {", //                                                   2
  " public:", //                                                        3
  "  virtual ~Shape() = default;", //                                   4
  "  virtual double area() const = 0;", //                              5
  "  double twice() const { return area() * 2; }", //                   6
  "  double unit() const { return 1; }", //                             7
  "};", //                                                              8
);

const CIRCLE_HPP = lines(
  "#pragma once", //                                                    1
  '#include "shape.hpp"', //                                            2
  "class Circle : public Shape {", //                                   3
  " public:", //                                                        4
  "  Circle();", //                                                     5
  "  ~Circle() override;", //                                           6
  "  double area() const override;", //                                 7
  "};", //                                                              8
  "class Disc : public Circle {", //                                    9
  " public:", //                                                        10
  "  double area() const override { return 2; }", //                    11
  "};", //                                                              12
);

const CIRCLE_CC = lines(
  '#include "circle.hpp"', //                                           1
  "Circle::Circle() { area(); }", //                                    2
  "Circle::~Circle() { this->area(); }", //                             3
  "double Circle::area() const { return 3; }", //                       4
);

const SQUARE_HPP = lines(
  "#pragma once", //                                                    1
  '#include "shape.hpp"', //                                            2
  "class Square : public Shape {", //                                   3
  " public:", //                                                        4
  "  double area() const override { return 4; }", //                    5
  "};", //                                                              6
  "class Plain : public Shape {};", //                                  7
  "class Tile : public Plain {", //                                     8
  " public:", //                                                        9
  "  double area() const override { return 5; }", //                    10
  "};", //                                                              11
  "class Other {", //                                                   12
  " public:", //                                                        13
  "  virtual double area() const { return 6; }", //                     14
  "};", //                                                              15
);

const USE_CC = lines(
  "#include <exception>", //                                            1
  '#include "circle.hpp"', //                                           2
  '#include "square.hpp"', //                                           3
  "class Fault : public std::exception {", //                           4
  " public:", //                                                        5
  '  const char* what() const noexcept override { return "fault"; }', // 6
  "};", //                                                              7
  "double viaPointer(Shape* s) { return s->area(); }", //               8
  "double viaReference(const Shape& r) { return r.area(); }", //        9
  "double qualified(Shape* s) { return s->Shape::area(); }", //         10
  "double nonVirtual(Shape* s) { return s->unit(); }", //               11
  "double viaPlain(Plain* p) { return p->area(); }", //                 12
  "double viaOther(Other* o) { return o->area(); }", //                 13
  "const char* why(const std::exception& e) { return e.what(); }", //   14
);

// D declares m; F derives from D without overriding it, and its sibling G overrides it; H derives
// from D and its subclass K overrides m. Calls on their own object are written in members of F and H.
const FAMILY_HPP = lines(
  "#pragma once", //                                                    1
  "class D {", //                                                       2
  " public:", //                                                        3
  "  virtual ~D() = default;", //                                       4
  "  virtual void m() {}", //                                           5
  "};", //                                                              6
  "class F : public D {", //                                            7
  " public:", //                                                        8
  "  void run() { m(); }", //                                           9
  "  void viaThis() { this->m(); }", //                                 10
  "  void viaStar() { (*this).m(); }", //                               11
  "  void outOfLine();", //                                             12
  "};", //                                                              13
  "class G : public D {", //                                            14
  " public:", //                                                        15
  "  void m() override {}", //                                          16
  "};", //                                                              17
  "class H : public D {", //                                            18
  " public:", //                                                        19
  "  void go() { m(); }", //                                            20
  "};", //                                                              21
  "class K : public H {", //                                            22
  " public:", //                                                        23
  "  void m() override {}", //                                          24
  "};", //                                                              25
);

const FAMILY_CC = lines(
  '#include "family.hpp"', //                                           1
  "void F::outOfLine() { m(); }", //                                    2
);

// Calls on their own object in members of class templates: TK derives from the instance TF<int> and
// CI from CB<CI> (the CRTP pattern), each overriding D's m; TK2 overrides it again below TK.
const TEMPLATES_HPP = lines(
  "#pragma once", //                                                    1
  '#include "family.hpp"', //                                           2
  "template <class T> class TF : public D {", //                        3
  " public:", //                                                        4
  "  void run() { m(); }", //                                           5
  "  void viaThis() { this->m(); }", //                                 6
  "};", //                                                              7
  "class TK : public TF<int> {", //                                     8
  " public:", //                                                        9
  "  void m() override {}", //                                          10
  "};", //                                                              11
  "class TK2 : public TK {", //                                         12
  " public:", //                                                        13
  "  void m() override {}", //                                          14
  "};", //                                                              15
  "template <class Derived> class CB : public D {", //                  16
  " public:", //                                                        17
  "  void go() { m(); }", //                                            18
  "  void viaThis() { this->m(); }", //                                 19
  "};", //                                                              20
  "class CI : public CB<CI> {", //                                      21
  " public:", //                                                        22
  "  void m() override {}", //                                          23
  "};", //                                                              24
);

const TEMPLATES_CC = lines('#include "templates.hpp"');

const FILES = { "shape.hpp": SHAPE_HPP, "circle.hpp": CIRCLE_HPP, "circle.cc": CIRCLE_CC, "square.hpp": SQUARE_HPP, "use.cc": USE_CC, "family.hpp": FAMILY_HPP, "family.cc": FAMILY_CC, "templates.hpp": TEMPLATES_HPP, "templates.cc": TEMPLATES_CC };

type CallRow = { src: string; line: number; dst: string | null; call_state: string };
type MayRow = { src: string; line: number; dst: string; rule: string; candidates: number };

describe.skipIf(!HAS_CLANGD && !CLANGD_REQUIRED)("C++ may edges by virtual dispatch, through clangd", () => {
  let project: string;
  let db: Database;
  let calls: CallRow[];
  let mays: MayRow[];

  beforeEach(() => {
    if (!HAS_CLANGD) throw new Error(MISSING);
  });

  beforeAll(async () => {
    if (!HAS_CLANGD) return;
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-cpp-may-")));
    git(project, "init", "-q", "-b", "main");
    const entry = (file: string) => ({ directory: path.join(project, "build"), command: `c++ -std=c++17 -c ${path.join(project, file)} -o ${file}.o`, file: path.join(project, file) });
    const all: Record<string, string> = { ".gitignore": ".code-graph/\nbuild/\n", ...FILES, "build/compile_commands.json": JSON.stringify([entry("circle.cc"), entry("use.cc"), entry("family.cc"), entry("templates.cc")]) };
    for (const [file, text] of Object.entries(all)) {
      mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
      writeFileSync(path.join(project, file), text);
    }
    git(project, "add", "-A");
    git(project, "commit", "-q", "-m", "first");
    const sha = git(project, "rev-parse", "HEAD");
    db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    calls = db
      .query(
        `SELECT s.qualified_name AS src, e.line, d.path || ':' || d.qualified_name AS dst, e.call_state
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'b' AND e.call_state IS NOT NULL ORDER BY e.pos`,
      )
      .all() as CallRow[];
    mays = db
      .query(
        `SELECT s.qualified_name AS src, m.line, d.path || ':' || d.qualified_name AS dst, m.rule, m.candidates
           FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id
          WHERE m.layer = 'b' ORDER BY m.pos, dst`,
      )
      .all() as MayRow[];
  });

  afterAll(() => {
    db?.close();
    if (project !== undefined) rmSync(project, { recursive: true, force: true });
  });

  const callIn = (src: string): CallRow => {
    const found = calls.filter((c) => c.src === src);
    if (found.length !== 1) throw new Error(`${found.length} calls in ${src}: ${JSON.stringify(calls)}`);
    return found[0]!;
  };
  const mayIn = (src: string): string[] => mays.filter((m) => m.src === src).map((m) => m.dst).sort();

  const ALL_AREAS = ["circle.cc:Circle.area", "circle.hpp:Disc.area", "square.hpp:Square.area", "square.hpp:Tile.area"];

  test("`s->area()` on `Shape* s` and `r.area()` on `const Shape& r` keep their must edge to `Shape::area` and get may edges, rule override, to every override below Shape, at any depth", () => {
    for (const src of ["viaPointer", "viaReference"]) {
      expect(callIn(src)).toMatchObject({ dst: "shape.hpp:Shape.area", call_state: "resolved" });
      expect(mayIn(src)).toEqual(ALL_AREAS);
      expect(mays.filter((m) => m.src === src).every((m) => m.rule === "override" && m.candidates === 4)).toBe(true);
    }
    expect(mayIn("viaPointer")).toContain("circle.cc:Circle.area");
    expect(mayIn("viaPointer")).toContain("square.hpp:Square.area");
  });

  test("a receiver's static class below the declaring class keeps only the overrides below it: `p->area()` on `Plain* p` may run Tile's, not Circle's or Square's", () => {
    expect(callIn("viaPlain")).toMatchObject({ dst: "shape.hpp:Shape.area", call_state: "resolved" });
    expect(mayIn("viaPlain")).toEqual(["square.hpp:Tile.area"]);
  });

  test("a bare call in a member function is on its own object: each override below the declaring class", () => {
    expect(callIn("Shape.twice")).toMatchObject({ dst: "shape.hpp:Shape.area", call_state: "resolved" });
    expect(mayIn("Shape.twice")).toEqual(ALL_AREAS);
  });

  test("a call on its own object in a member of F, which derives from D without overriding m, gets no may edge to G::m, an override in F's sibling", () => {
    for (const src of ["F.run", "F.viaThis", "F.viaStar", "F.outOfLine"]) {
      expect(callIn(src)).toMatchObject({ dst: "family.hpp:D.m", call_state: "resolved" });
      expect(mayIn(src)).toEqual([]);
    }
  });

  test("a bare call in a member of H keeps the override in H's subclass K, and not G's", () => {
    expect(callIn("H.go")).toMatchObject({ dst: "family.hpp:D.m", call_state: "resolved" });
    expect(mayIn("H.go")).toEqual(["family.hpp:K.m"]);
  });

  test("a bare call in a member of a class template keeps the overrides in classes derived from an instance of it, at any depth, and not G's", () => {
    expect(callIn("TF.run")).toMatchObject({ dst: "family.hpp:D.m", call_state: "resolved" });
    expect(mayIn("TF.run")).toEqual(["templates.hpp:TK.m", "templates.hpp:TK2.m"]);
  });

  test("in the CRTP pattern, a bare call in a member of CB<Derived> keeps the override in CI, derived from CB<CI>", () => {
    expect(callIn("CB.go")).toMatchObject({ dst: "family.hpp:D.m", call_state: "resolved" });
    expect(mayIn("CB.go")).toEqual(["templates.hpp:CI.m"]);
  });

  test("`this->m()` in a member of a class template gets the same may edges as a bare `m()` there", () => {
    expect(callIn("TF.viaThis")).toMatchObject({ dst: "family.hpp:D.m", call_state: "resolved" });
    expect(mayIn("TF.viaThis")).toEqual(mayIn("TF.run"));
    expect(callIn("CB.viaThis")).toMatchObject({ dst: "family.hpp:D.m", call_state: "resolved" });
    expect(mayIn("CB.viaThis")).toEqual(mayIn("CB.go"));
  });

  test("a qualified call, a non-virtual call and a call of a virtual function nothing overrides get no may edge; nor does a class not derived from the receiver's", () => {
    expect(callIn("qualified")).toMatchObject({ dst: "shape.hpp:Shape.area", call_state: "resolved" });
    expect(mayIn("qualified")).toEqual([]);
    expect(callIn("nonVirtual")).toMatchObject({ dst: "shape.hpp:Shape.unit", call_state: "resolved" });
    expect(mayIn("nonVirtual")).toEqual([]);
    expect(callIn("viaOther")).toMatchObject({ dst: "square.hpp:Other.area", call_state: "resolved" });
    expect(mayIn("viaOther")).toEqual([]);
    expect(mays.some((m) => m.dst === "square.hpp:Other.area")).toBe(false);
  });

  test("a call on its own object inside the class's constructor or destructor binds statically: no may edge", () => {
    expect(callIn("Circle.Circle")).toMatchObject({ dst: "circle.cc:Circle.area", call_state: "resolved" });
    expect(mayIn("Circle.Circle")).toEqual([]);
    expect(callIn("Circle.~Circle")).toMatchObject({ dst: "circle.cc:Circle.area", call_state: "resolved" });
    expect(mayIn("Circle.~Circle")).toEqual([]);
  });

  test("a virtual function declared outside the repo stays external, with a may edge to the repo's override", () => {
    expect(callIn("why")).toMatchObject({ dst: null, call_state: "external" });
    expect(mayIn("why")).toEqual(["use.cc:Fault.what"]);
  });
});
