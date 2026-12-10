// Type-based resolution for Go: a call of a local variable that Go's type checker proves holds one
// function literal of the same function declaration runs code of its own named symbol, so it is
// resolved with no edge (CODE_GRAPH.md, "A call proven to run code of its own named symbol is
// resolved, with no edge"; the Go module's README, "Type-based resolution: Go's type checker").
// Each expectation is read off the page and the Go spec (https://go.dev/ref/spec), call by call.
// The fixture is a made-up module of its own; the tests skip without `go` on PATH.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { layerRow, openGraphDb } from "../../src/database/db.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

const HAS_GO = spawnSync("go", ["version"]).status === 0;
if (!HAS_GO) console.warn("skipped: the tests of go-own-calls.test.ts that need go: none on PATH");

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const GO_MOD = lines("module example.test/lantern", "", "go 1.22");

const LAMP = lines(
  "package lamp", //                                                    1
  "", //                                                                2
  "type Wick struct{ light func() int }", //                            3
  "", //                                                                4
  "type Hook func() int", //                                            5
  "", //                                                                6
  "func (h *Hook) Fire() int { return 0 }", //                          7
  "", //                                                                8
  "var picked = choose()", //                                           9
  "", //                                                                10
  "func choose() func() int { return Walk0 }", //                       11
  "", //                                                                12
  "func Walk0() int { return 0 }", //                                   13
  "", //                                                                14
  "func Span(xs []int) int {", //                                       15
  "\tspan := func(n int) int { return n * 2 }", //                      16
  "\ttotal := 0", //                                                    17
  "\tfor _, x := range xs {", //                                        18
  "\t\ttotal += span(x)", //                                            19
  "\t}", //                                                             20
  "\treturn total", //                                                  21
  "}", //                                                               22
  "", //                                                                23
  "func Visit(n int) int {", //                                         24
  "\tvar visit func(d int) int", //                                     25
  "\tvisit = func(d int) int {", //                                     26
  "\t\tif d == 0 {", //                                                 27
  "\t\t\treturn 0", //                                                  28
  "\t\t}", //                                                           29
  "\t\treturn visit(d - 1)", //                                         30
  "\t}", //                                                             31
  "\treturn visit(n)", //                                               32
  "}", //                                                               33
  "", //                                                                34
  "func Plain() int {", //                                              35
  "\tvar lit = func() int { return 1 }", //                             36
  "\tdeep := func() int { return lit() }", //                           37
  "\treturn (lit)() + deep()", //                                       38
  "}", //                                                               39
  "", //                                                                40
  "func Walk(n int) int {", //                                          41
  "\tif n == 0 {", //                                                   42
  "\t\treturn 0", //                                                    43
  "\t}", //                                                             44
  "\treturn Walk(n - 1)", //                                            45
  "}", //                                                               46
  "", //                                                                47
  "func Others(cb func() int, w Wick, fast bool) int {", //             48
  "\ttwice := func() int { return 1 }", //                              49
  "\ttwice = func() int { return 2 }", //                               50
  "\tvar branch func() int", //                                         51
  "\tif fast {", //                                                     52
  "\t\tbranch = func() int { return 1 }", //                            53
  "\t} else {", //                                                      54
  "\t\tbranch = func() int { return 2 }", //                            55
  "\t}", //                                                             56
  "\tmade := choose()", //                                              57
  "\tother := Walk0", //                                                58
  "\tvar h Hook = func() int { return 3 }", //                          59
  "\tbound := h.Fire", //                                               60
  "\taddr := func() int { return 4 }", //                               61
  "\tp := &addr", //                                                    62
  "\tpair, k := func() int { return 5 }, 0", //                         63
  "\tvar unset func() int", //                                          64
  "\tvar each func() int", //                                           65
  "\tfor _, each = range []func() int{Walk0} {", //                     66
  "\t}", //                                                             67
  "\tshade := func() int { return 6 }", //                              68
  "\t{", //                                                             69
  "\t\tshade := choose()", //                                           70
  "\t\tk += shade()", //                                                71
  "\t}", //                                                             72
  "\treturn twice() + branch() + made() + other() + bound() + h() + (*p)() + addr() + pair() + k + unset() + each() + shade() + cb() + w.light() + picked()", // 73
  "}", //                                                               74
  "", //                                                                75
  "var Init = func() int {", //                                         76
  "\tlate := func() int { return 7 }", //                               77
  "\treturn late()", //                                                 78
  "}", //                                                               79
  "", //                                                                80
  "func Wrong() int {", //                                              81
  "\tf := func(n int) int { return n }", //                             82
  "\treturn f(1, 2)", //                                                83
  "}", //                                                               84
  "", //                                                                85
  "func Elsewhere() int {", //                                          86
  "\tg := func() int { return 1 }", //                                  87
  '\tvar s int = "no"', //                                              88
  "\treturn g() + s", //                                                89
  "}", //                                                               90
);

type CallRow = { dst_name: string; line: number; dst: string | null; call_state: string; resolution: string; src_id: number; dst_id: number | null };

const FILE = "lamp/lamp.go";
const OWN = { dst: null, dst_id: null, call_state: "resolved", resolution: "exact" };
const UNRESOLVED = { dst: null, call_state: "unresolved" };
// Every unresolved call of the fixture, in the order written: each case the rule does not prove,
// and `(*p)()`, whose callee is no name.
const UNRESOLVED_CALLS = [
  "shade:71",
  ...["twice", "branch", "made", "other", "bound", "h", "(*p)", "addr", "pair", "unset", "each", "cb", "light"].map((name) => `${name}:73`),
  "late:78",
  "f:83",
  "g:89",
];

let project: string;
let modules: string;
let db: Database;
let rows: CallRow[];

/** The calls named `name` on `line`, in the order they are written. */
const callsOf = (name: string, line: number): CallRow[] => rows.filter((r) => r.dst_name === name && r.line === line);

/** The one call named `name` on `line`. */
function call(name: string, line: number): CallRow {
  const found = callsOf(name, line);
  if (found.length !== 1) throw new Error(`${found.length} calls of ${name} on line ${line}`);
  return found[0]!;
}

describe.skipIf(!HAS_GO)("type-based resolution for Go: a call of a local variable bound once to a function literal", () => {
  beforeAll(async () => {
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-go-own-")));
    git(project, "init", "-q", "-b", "main");
    // An empty module cache of the test's own: nothing is fetched, and nothing is needed.
    modules = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-gomods-")));
    setEnv("GOMODCACHE", modules);
    const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, "go.mod": GO_MOD, [FILE]: LAMP });
    db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    rows = db
      .query(
        `SELECT e.dst_name, e.line, d.path || ':' || d.qualified_name AS dst, e.call_state, e.resolution, e.src_id, e.dst_id
           FROM edges e LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'b' AND e.call_state IS NOT NULL ORDER BY e.pos`,
      )
      .all() as CallRow[];
  }, 120_000);

  afterAll(() => {
    db?.close();
    restoreEnv();
    rmSync(project, { recursive: true, force: true });
    rmSync(modules, { recursive: true, force: true });
  });

  test("a local given a function literal by its declaration, `:=` or `var x =`, is resolved with no edge", () => {
    expect(call("span", 19)).toMatchObject(OWN);
    expect(call("lit", 38)).toMatchObject(OWN);
    expect(call("deep", 38)).toMatchObject(OWN);
  });

  test("a local declared with no value and assigned one function literal once is resolved with no edge, the recursive call inside the literal included", () => {
    expect(call("visit", 30)).toMatchObject(OWN);
    expect(call("visit", 32)).toMatchObject(OWN);
  });

  test("a call inside another literal of the same function declaration is resolved with no edge", () => {
    expect(call("lit", 37)).toMatchObject(OWN);
  });

  test("no edge goes from a symbol to itself but a real recursive function's, which keeps its self edge", () => {
    expect(call("Walk", 45)).toMatchObject({ dst: `${FILE}:Walk`, call_state: "resolved" });
    expect(rows.filter((r) => r.dst_id !== null && r.dst_id === r.src_id).map((r) => `${r.dst_name}:${r.line}`)).toEqual(["Walk:45"]);
    expect(rows.filter((r) => r.call_state === "resolved" && r.dst_id === null).map((r) => `${r.dst_name}:${r.line}`)).toEqual([
      "span:19",
      "visit:30",
      "visit:32",
      "lit:37",
      "lit:38",
      "deep:38",
      "shade:73",
    ]);
  });

  test("a local assigned twice, or in branches as one of several values, stays unresolved", () => {
    expect(call("twice", 73)).toMatchObject(UNRESOLVED);
    expect(call("branch", 73)).toMatchObject(UNRESOLVED);
  });

  test("a local holding a call's result, another function, or a method value stays unresolved", () => {
    for (const name of ["made", "other", "bound"]) expect(call(name, 73)).toMatchObject(UNRESOLVED);
  });

  test("a local whose address is taken, the operand of a selector, of a multi-value assignment or of a range clause stays unresolved", () => {
    for (const name of ["addr", "h", "pair", "each"]) expect(call(name, 73)).toMatchObject(UNRESOLVED);
  });

  test("a local declared with no value and never assigned, and a shadowing local holding a call's result, stay unresolved; the shadowed one is not called", () => {
    expect(call("unset", 73)).toMatchObject(UNRESOLVED);
    expect(call("shade", 71)).toMatchObject(UNRESOLVED);
    expect(call("shade", 73)).toMatchObject(OWN);
  });

  test("a parameter and a field of function type stay unresolved", () => {
    expect(call("cb", 73)).toMatchObject(UNRESOLVED);
    expect(call("light", 73)).toMatchObject(UNRESOLVED);
  });

  test("a package-level variable keeps its answer, the node of the variable", () => {
    expect(call("picked", 73)).toMatchObject({ dst: `${FILE}:picked`, call_state: "resolved" });
  });

  test("a local of a function literal held by a package-level variable is in no function declaration, and stays unresolved", () => {
    expect(call("late", 78)).toMatchObject(UNRESOLVED);
  });

  test("a call the type checker reports an error in, and a call in a function declaration it reports an error in, stay unresolved", () => {
    expect(call("f", 83)).toMatchObject(UNRESOLVED);
    expect(call("g", 89)).toMatchObject(UNRESOLVED);
  });

  test("the layer's unresolved count counts no call resolved with no edge", () => {
    const unresolved = rows.filter((r) => r.call_state === "unresolved").length;
    expect(layerRow(db, "b")?.unresolved).toBe(unresolved);
    expect(rows.filter((r) => r.call_state === "unresolved").map((r) => `${r.dst_name}:${r.line}`)).toEqual(UNRESOLVED_CALLS);
    expect(unresolved).toBe(UNRESOLVED_CALLS.length);
  });
});
