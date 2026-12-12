// Type-based resolution for Go: a call of an interface method may run, by dispatch, the method of
// each repo type that implements the interface, so it gets a may edge, rule `override`, to each
// (CODE_GRAPH.md, "The first may edges are dispatch to an override"; the Go module's README, "May
// edges: dispatch through an interface"). Each expectation is read off the page and the Go spec
// (https://go.dev/ref/spec, "Interface types", "Method sets"), call by call.
// The tests need the real go toolchain: without `go` on PATH they skip, unless
// CODE_GRAPH_REQUIRE_GO is set: then they fail, naming the missing Go.
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

const HAS_GO = spawnSync("go", ["version"]).status === 0;
const GO_REQUIRED = (process.env.CODE_GRAPH_REQUIRE_GO ?? "") !== "";
if (!HAS_GO && !GO_REQUIRED) console.warn("skipped: the tests of go-may-edges.test.ts: no go on PATH");

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const GO_MOD = lines("module example.test/shapes", "", "go 1.22");

const SHAPES = lines(
  "package shapes", //                                                  1
  "", //                                                                2
  'import "fmt"', //                                                    3
  "", //                                                                4
  "type Shape interface{ Area() float64 }", //                          5
  "", //                                                                6
  "type Circle struct{ r float64 }", //                                 7
  "", //                                                                8
  "func (c Circle) Area() float64 { return c.r * c.r * 3 }", //         9
  "", //                                                                10
  "type Square struct{ s float64 }", //                                 11
  "", //                                                                12
  "func (q *Square) Area() float64 { return q.s * q.s }", //            13
  "", //                                                                14
  "func (q *Square) String() string { return \"square\" }", //          15
  "", //                                                                16
  "type Blob struct{}", //                                              17
  "", //                                                                18
  "func (b Blob) Area() int { return 0 }", //                           19
  "", //                                                                20
  "type Dot struct{}", //                                               21
  "", //                                                                22
  "type Box[T any] struct{ v T }", //                                   23
  "", //                                                                24
  "func (b Box[T]) Get() T { return b.v }", //                          25
  "", //                                                                26
  "type Getter interface{ Get() int }", //                              27
  "", //                                                                28
  "func Total(s Shape) float64 {", //                                   29
  "\treturn s.Area()", //                                               30
  "}", //                                                               31
  "", //                                                                32
  "func Name() string {", //                                            33
  "\tvar s fmt.Stringer = &Square{}", //                                34
  "\treturn s.String()", //                                             35
  "}", //                                                               36
  "", //                                                                37
  "func Concrete(c Circle, q *Square) float64 {", //                    38
  "\treturn c.Area() + q.Area()", //                                    39
  "}", //                                                               40
  "", //                                                                41
  "func Pick(g Getter) int {", //                                       42
  "\treturn g.Get()", //                                                43
  "}", //                                                               44
  "", //                                                                45
  "var _ = Dot{}", //                                                   46
  "var _ = Blob{}", //                                                  47
  "var _ = fmt.Sprint(Box[int]{})", //                                  48
);

const FILE = "shapes/shapes.go";

type CallRow = { name: string; line: number; must: string | null; call_state: string };
type MayRow = { line: number; dst: string; must: string | null; rule: string; candidates: number };

let project: string;
let modules: string;
let db: Database;
let calls: CallRow[];
let mays: MayRow[];

/** The one call named `name` on `line`. */
function call(name: string, line: number): CallRow {
  const found = calls.filter((r) => r.name === name && r.line === line);
  if (found.length !== 1) throw new Error(`${found.length} calls of ${name} on line ${line}`);
  return found[0]!;
}

/** The may edges of the calls on a line, as `target (rule, candidates)`. */
const mayAt = (line: number): string[] => mays.filter((m) => m.line === line).map((m) => `${m.dst} (${m.rule}, ${m.candidates})`);

describe.skipIf(!HAS_GO && !GO_REQUIRED)("type-based resolution for Go: may edges from a call of an interface method to each repo method that implements it", () => {
  if (!HAS_GO) {
    beforeEach(() => {
      throw new Error("CODE_GRAPH_REQUIRE_GO is set but `go version` fails: no go on PATH. Install Go, or unset CODE_GRAPH_REQUIRE_GO to skip the Go tests.");
    });
  }

  beforeAll(async () => {
    if (!HAS_GO) return;
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-go-may-")));
    git(project, "init", "-q", "-b", "main");
    // An empty module cache of the test's own: nothing is fetched, and nothing is needed.
    modules = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-gomods-")));
    setEnv("GOMODCACHE", modules);
    const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, "go.mod": GO_MOD, [FILE]: SHAPES });
    db = openGraphDb(project, null);
    const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    expect(stats.strategyNote).toBeNull();
    calls = db
      .query(
        `SELECT e.dst_name AS name, e.line, d.qualified_name AS must, e.call_state
           FROM edges e LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'b' AND e.call_state IS NOT NULL ORDER BY e.pos`,
      )
      .all() as CallRow[];
    mays = db
      .query(
        `SELECT m.line, d.qualified_name AS dst, t.qualified_name AS must, m.rule, m.candidates
           FROM may_edges m JOIN symbols d ON d.id = m.dst_id
           LEFT JOIN edges e ON e.layer = m.layer AND e.src_id = m.src_id AND e.pos = m.pos AND e.call_state IS NOT NULL
           LEFT JOIN symbols t ON t.id = e.dst_id
          WHERE m.layer = 'b' ORDER BY m.line, d.qualified_name`,
      )
      .all() as MayRow[];
  }, 120_000);

  afterAll(() => {
    db?.close();
    restoreEnv();
    if (project !== undefined) rmSync(project, { recursive: true, force: true });
    if (modules !== undefined) rmSync(modules, { recursive: true, force: true });
  });

  test("a call of a repo interface method keeps its must edge and gets an `override` may edge to each implementer, value and pointer receivers alike", () => {
    expect(call("Area", 30)).toMatchObject({ must: "Shape.Area", call_state: "resolved" });
    expect(mayAt(30)).toEqual(["Circle.Area (override, 2)", "Square.Area (override, 2)"]);
  });

  test("a call of a standard-library interface method stays external and gets a may edge to the repo type that implements it", () => {
    expect(call("String", 35)).toMatchObject({ must: null, call_state: "external" });
    expect(mayAt(35)).toEqual(["Square.String (override, 1)"]);
  });

  test("a call on a concrete type gets no may edge", () => {
    expect(calls.filter((r) => r.name === "Area" && r.line === 39).map((r) => r.must)).toEqual(["Circle.Area", "Square.Area"]);
    expect(mayAt(39)).toEqual([]);
  });

  test("a type whose method has another type, or that lacks the method, is no candidate", () => {
    expect(mays.map((m) => m.dst)).not.toContain("Blob.Area");
  });

  test("a generic type that implements an interface only through its type parameter is no candidate", () => {
    expect(call("Get", 43)).toMatchObject({ must: "Getter.Get", call_state: "resolved" });
    expect(mayAt(43)).toEqual([]);
  });

  test("no may edge is also its call's must edge, and every may edge is labelled `override`", () => {
    expect(mays.length).toBeGreaterThan(0);
    expect(mays.filter((m) => m.dst === m.must)).toEqual([]);
    expect(new Set(mays.map((m) => m.rule))).toEqual(new Set(["override"]));
  });
});
