// Go value reads: a name read as a value, not called, is a `references` edge from the symbol that
// owns the read to the package-level `var`, `const` or function of that name its file declares
// (CODE_GRAPH.md, "Edges on proof"; Go spec, "Declarations and scope"). A name the declaration
// around the read binds itself makes none. A function held in a package-level table is used where
// the table is read, so the dead-code listing does not call it unused.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { extractFile } from "./helpers/extract-native.ts";
import { errorsOf, runCli } from "./rust-cli.ts";
import { deadCode, impact, lookupSymbol, openGraphDb } from "../../src/index.ts";
import { gitRepo } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

const goFound = spawnSync("go", ["version"], { encoding: "utf8" }).status === 0;
if (!goFound) console.warn("skipped: the type-based tests of go-value-reads.test.ts: no go on PATH");

/**
 * Each `references` edge of a Go file's extraction to a name the file declares, as `[reader, name]`, in
 * the order written: one with a `bound` is left to the package's other files (go-package-reads.test.ts).
 */
function reads(text: string): string[][] {
  const { symbols, edges } = extractFile(null, "shop.go", "go", `package shop\n${text}\n`);
  return edges.filter((e) => e.kind === "references" && e.bound === undefined).map((e) => [symbols[e.src]!.qualified_name, e.dst_name]);
}

const DECLARED = 'const Rate = 2\nvar Table = []int{1}\nfunc helper() int { return 1 }\nfunc apply(f func() int) int { return f() }';
/** The reads of `body`, written after the declarations of `Rate`, `Table`, `helper` and `apply`. */
const readsOf = (body: string): string[][] => reads(`${DECLARED}\n${body}`).filter(([reader]) => reader !== "Table");

describe("what a read is", () => {
  test.each([
    ["an operand", "func f() int { return Rate * 3 }", [["f", "Rate"]]],
    ["an argument", "func f() int { return len(Table) }", [["f", "Table"]]],
    ["a function passed as a value", "func f() int { return apply(helper) }", [["f", "helper"]]],
    ["an assigned value", "func f() { g := helper; _ = g }", [["f", "helper"]]],
    ["a returned value", "func f() func() int { return helper }", [["f", "helper"]]],
    ["a range clause's operand", "func f() { for range Table {} }", [["f", "Table"]]],
    ["a condition", "func f() { if Rate > 1 {} }", [["f", "Rate"]]],
    ["the operand of an element access", "func f() int { return Table[0] }", [["f", "Table"]]],
    ["the operand of a selector", "var Box struct{ n int }\nfunc f() int { return Box.n }", [["f", "Box"]]],
    ["the operand of an element that is written", "func f() { Table[0] = 1 }", [["f", "Table"]]],
    ["an element of a list", "func f() []func() int { return []func() int{helper} }", [["f", "helper"]]],
    ["a value of a struct's literal", "type T struct{ run func() int }\nfunc f() T { return T{run: helper} }", [["f", "helper"]]],
    ["a key of a map's literal", "func f() map[int]int { return map[int]int{Rate: 1} }", [["f", "Rate"]]],
    ["an array's length", "func f() [Rate]int { return [Rate]int{} }", [["f", "Rate"]]],
    ["a default of a local", "func f() { var n = Rate; _ = n }", [["f", "Rate"]]],
    ["a sent value", "func f(c chan int) { c <- Rate }", [["f", "Rate"]]],
    ["a deferred call's argument", "func f() { defer apply(helper) }", [["f", "helper"]]],
    ["the callee's elements, a variable's", "var Hooks = map[string]func(){}\nfunc f() { Hooks[\"a\"]() }", [["f", "Hooks"]]],
    ["a method's read", "type T struct{}\nfunc (t T) M() int { return Rate }", [["T.M", "Rate"]]],
    ["a function literal's read, its own", "func f() { go func() { _ = Rate }() }", [["function at line 6", "Rate"]]],
    ["another package-level value's", "var Twice = Rate * 2", [["Twice", "Rate"]]],
    ["a value of several names, the file's", "var a, b = Rate, helper", [["shop.go", "Rate"], ["shop.go", "helper"]]],
  ])("%s", (_what, body, expected) => {
    expect(readsOf(body)).toEqual(expected);
  });

  test("a symbol has one edge to a name, however often it reads it", () => {
    expect(readsOf("func f() int { return Rate + Rate + len(Table) + Rate }")).toEqual([
      ["f", "Rate"],
      ["f", "Table"],
    ]);
  });

  test("a table of functions references each function it holds", () => {
    expect(reads('func hookA() {}\nfunc hookB() {}\nvar HOOKS = map[string]func(){"a": hookA, "b": hookB}')).toEqual([
      ["HOOKS", "hookA"],
      ["HOOKS", "hookB"],
    ]);
  });
});

describe("what is no read", () => {
  test.each([
    ["a callee", "func f() int { return helper() }"],
    ["a callee in parentheses", "func f() int { return (helper)() }"],
    ["an instantiated callee", "func g[T any]() {}\nfunc f() { g[int]() }"],
    ["a target of an assignment", "func f() { Table = nil }"],
    ["an incremented name", "var n int\nfunc f() { n++ }"],
    ["a key that may be a struct's field", "type T struct{ Rate int }\nfunc f() T { return T{Rate: 1} }"],
    ["a key of a literal with no type written", "type T struct{ Rate int }\nfunc f() []T { return []T{{Rate: 1}} }"],
    ["a selector's field", "type T struct{ Rate int }\nfunc f(t T) int { return t.Rate }"],
    ["a name in a type", "type Rate2 int\nfunc f(n Rate2) {}"],
    ["a label", "func f() {\nhelper2:\n\tfor { break helper2 }\n}"],
    ["a name no declaration of the file binds", "func f() int { return other + iota2 }"],
    ["the blank identifier", "var _ = 1\nfunc f() { _ = 2 }"],
    ["a declaration's own name", "var Rate3 = 1\nfunc g() {}"],
  ])("%s", (_what, body) => {
    expect(readsOf(body)).toEqual([]);
  });
});

describe("a name bound nearer hides the file's", () => {
  test.each([
    ["a parameter", "func f(Rate int) int { return Rate }"],
    ["a variadic parameter", "func f(Table ...int) int { return len(Table) }"],
    ["a receiver", "type T struct{}\nfunc (Rate T) M() T { return Rate }"],
    ["a named result", "func f() (Rate int) { return Rate }"],
    ["a short variable declaration", "func f() int { Rate := 1; return Rate }"],
    ["a var declaration", "func f() int { var Rate = 1; return Rate }"],
    ["a const declaration", "func f() int { const Rate = 1; return Rate }"],
    ["a range clause", "func f() int { for Rate := range Table2 { return Rate }; return 0 }\nvar Table2 []int"],
    ["a type switch", "func f(x any) any { switch Rate := x.(type) { default: return Rate } }"],
    ["a received value", "func f(c chan int) int { select { case Rate := <-c: return Rate } }"],
    ["a function literal's parameter", "func f() func(int) int { return func(helper int) int { return helper } }"],
    ["a type parameter", "func f[helper any]() { var x helper; _ = x }"],
  ])("%s", (_what, body) => {
    expect(readsOf(body).filter(([, name]) => name !== "Table2")).toEqual([]);
  });

  test("a local of one function hides nothing in another", () => {
    expect(readsOf("func f() int { Rate := 1; return Rate }\nfunc g() int { return Rate }")).toEqual([["g", "Rate"]]);
  });
});

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "go.mod": "module example.test/shop\n\ngo 1.22\n",
  "shop.go": [
    "package shop",
    "",
    "const Rate = 2",
    "",
    "var limit = 10",
    "",
    "func helper(n int) int { return n + 1 }",
    "",
    "func apply(f func(int) int, n int) int { return f(n) }",
    "",
    "func Price(n int) int { return apply(helper, n) * Rate }",
    "",
    "func Capped(n int) int {",
    "\tif n > limit {",
    "\t\treturn limit",
    "\t}",
    "\treturn n",
    "}",
    "",
    "func Shadowed(limit int) (Rate int) {",
    "\thelper := limit",
    "\treturn helper + Rate",
    "}",
    "",
    "func hookA() {}",
    "",
    "func hookB() {}",
    "",
    "func hookC() {}",
    "",
    'var HOOKS = map[string]func(){"a": hookA, "b": hookB}',
    "",
    "func Fire(name string) { HOOKS[name]() }",
    "",
  ].join("\n"),
  "other.go": ["package shop", "", "func Elsewhere() int { return Price(1) }", ""].join("\n"),
};

describe.each(["name-based", ...(goFound ? ["type-based"] : [])])("the graph, %s", (strategy) => {
  let scratch: string;
  let repo: string;

  beforeAll(async () => {
    scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-go-value-reads-")));
    repo = path.join(scratch, "shop");
    gitRepo(repo, FILES);
    const err: string[] = [];
    const code = await runCli(["index", "--strategy", strategy], { out: () => {}, err: (t) => err.push(t), cwd: repo });
    expect([code, errorsOf(err)]).toEqual([0, ""]);
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  function read<T>(answer: (db: ReturnType<typeof openGraphDb>) => T): T {
    const db = openGraphDb(repo);
    try {
      return answer(db);
    } finally {
      db.close();
    }
  }

  /** Each `references` edge of the graph, as `[reader, target, call state]`, sorted. */
  const references = (): (string | null)[][] =>
    read((db) =>
      (
        db
          .query(
            `SELECT s.qualified_name AS src, d.qualified_name AS dst, e.call_state AS state FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
             WHERE e.layer = ? AND e.kind = 'references' ORDER BY 1, 2`,
          )
          .all(MAIN_LAYER) as { src: string; dst: string | null; state: string | null }[]
      ).map((r) => [r.src, r.dst, r.state]),
    );

  test("each read is one resolved references edge and no call; a shadowed name makes none", () => {
    expect(references()).toEqual([
      ["Capped", "limit", null],
      ["Fire", "HOOKS", null],
      ["HOOKS", "hookA", null],
      ["HOOKS", "hookB", null],
      ["Price", "Rate", null],
      ["Price", "helper", null],
    ]);
  });

  test.each([
    ["Rate", "Price"],
    ["limit", "Capped"],
    ["helper", "Price"],
  ])("the card of %s lists its reader %s", (name, reader) => {
    const { cards } = read((db) => lookupSymbol(db, MAIN_LAYER, name));
    expect(cards.map((c) => c.callers.map((caller) => caller.qualifiedName))).toEqual([[reader]]);
  });

  test("impact reaches the reader of a value, and the caller of that reader", () => {
    const answer = read((db) => impact(db, MAIN_LAYER, "Rate"));
    if (answer.symbol === null) throw new Error("Rate was not found");
    const callers = (answer as Extract<typeof answer, { callers: unknown }>).callers;
    expect(callers.filter((c) => c.qualifiedName === "Price").map((c) => [c.qualifiedName, c.depth])).toEqual([["Price", 1]]);
  });

  test("impact of a function held in a table goes on to the table's reader", () => {
    const answer = read((db) => impact(db, MAIN_LAYER, "hookA"));
    if (answer.symbol === null) throw new Error("hookA was not found");
    const callers = (answer as Extract<typeof answer, { callers: unknown }>).callers;
    // Go's type checker answers `HOOKS[name]()` with the variable, so there `Fire` calls it too.
    const held = strategy === "name-based" ? "held in HOOKS, referenced by Fire" : null;
    expect(callers.map((c) => [c.qualifiedName, c.depth, c.held ?? null])).toEqual([
      ["HOOKS", 1, null],
      ["Fire", 2, held],
    ]);
  });

  test("functions held in a table are not unused; one nothing names is", () => {
    const unused = read((db) => deadCode(db, MAIN_LAYER, { category: "unused", limit: 200 })).rows.map((r) => r.qualifiedName);
    expect(unused).not.toContain("hookA");
    expect(unused).not.toContain("hookB");
    expect(unused).not.toContain("helper");
    expect(unused).toContain("hookC");
  });
});

const MEMBERS: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "go.mod": "module example.test/shop\n\ngo 1.22\n",
  "tools/tools.go": "package tools\n\nfunc Close() {}\n",
  "server.go": [
    "package shop",
    "",
    "type Server struct{ limit int }",
    "",
    "func (s *Server) serve() {}",
    "func (s *Server) Close() {}",
    "func (s *Server) Idle() {}",
    "",
    "type Page struct{}",
    "",
    "func (p Page) Title() string { return \"\" }",
    "",
    "type Book struct {",
    "\tTitle  string",
    "\tPages  int",
    "\thelper int",
    "\tServer int",
    "}",
    "",
    "var Default = &Server{}",
    "",
    "func helper() {}",
    "func handle(f func()) {}",
    "",
  ].join("\n"),
  "reads.go": [
    "package shop",
    "",
    "import (",
    '\t"strings"',
    "",
    '\t"example.test/shop/tools"',
    ")",
    "",
    "func methodValue(s *Server) { handle(s.serve) }",
    "func (s *Server) onReceiver() { handle(s.serve) }",
    "func deeper(all []*Server) func() { return all[0].Close }",
    "func methodExpression() { _ = (*Server).Close }",
    "func ofAnotherFile() { _, _ = Page.Title, Default.Close }",
    "func twice(s *Server) { handle(s.serve); handle(s.serve) }",
    "func field(b Book) string { return b.Title }",
    "func (b Book) ownField() string { return b.Title }",
    "func noMethod(b Book) int { return b.Pages + b.helper + b.Server }",
    "func ofPackage() { _, _ = strings.Title, tools.Close }",
    "func shadowed(tools *Server) { handle(tools.Close) }",
    "func calls(s *Server) { s.serve(); (s.Close)() }",
    'func writes(b *Book) { b.Title = "a"; b.Title += "b"; _ = Book{Title: "c"} }',
    "",
  ].join("\n"),
};

describe.each(["name-based", ...(goFound ? ["type-based"] : [])])("a member read that nothing proves, %s", (strategy) => {
  const byName = strategy === "name-based";
  let scratch: string;
  let db: ReturnType<typeof openGraphDb>;

  beforeAll(async () => {
    scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-go-member-reads-")));
    const repo = path.join(scratch, "shop");
    gitRepo(repo, MEMBERS);
    const err: string[] = [];
    const code = await runCli(["index", "--strategy", strategy], { out: () => {}, err: (t) => err.push(t), cwd: repo });
    expect([code, errorsOf(err)]).toEqual([0, ""]);
    db = openGraphDb(repo);
  });

  afterAll(() => {
    db?.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  /** The names `reader` reads with no target and no call state, and those of what its `references` edges reach. */
  const readsBy = (reader: string): { unproven: string[]; linked: string[] } => {
    const rows = db
      .query(
        `SELECT e.dst_name AS name, d.qualified_name AS target FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = ? AND s.qualified_name = ? AND e.kind = 'references' AND e.call_state IS NULL ORDER BY name, target`,
      )
      .all(MAIN_LAYER, reader) as { name: string; target: string | null }[];
    return {
      unproven: rows.filter((r) => r.target === null).map((r) => r.name),
      linked: rows.flatMap((r) => (r.target === null ? [] : [r.target])),
    };
  };

  test.each([
    ["a method value", "methodValue", ["serve"], ["Server.serve"]],
    ["a method value on the receiver", "Server.onReceiver", ["serve"], ["Server.serve"]],
    ["a method value on an element", "deeper", ["Close"], ["Server.Close"]],
    ["a method expression", "methodExpression", ["Close"], ["Server.Close"]],
    ["a type and a variable another file declares", "ofAnotherFile", ["Close", "Title"], ["Server.Close", "Page.Title"]],
    ["a method value read twice", "twice", ["serve"], ["Server.serve"]],
    ["a value named as a package", "shadowed", ["Close"], ["Server.Close"]],
  ])("%s is one unresolved reference by name, and an edge with the type checker", (_what, reader, names, targets) => {
    const { unproven, linked } = readsBy(reader);
    expect(unproven).toEqual(byName ? names : []);
    expect(linked.filter((target) => target.includes("."))).toEqual(byName ? [] : targets);
  });

  test("a field of a method's name is kept by name; the type checker settles it", () => {
    expect(readsBy("field").unproven).toEqual(byName ? ["Title"] : []);
  });

  test("a field the receiver's type declares is settled", () => {
    expect(readsBy("Book.ownField").unproven).toEqual([]);
  });

  test("a name only a field, a function or a type has is not kept", () => {
    expect(readsBy("noMethod").unproven).toEqual([]);
  });

  test("a name of an imported package is settled, whether the repo holds the package or not", () => {
    expect(readsBy("ofPackage")).toEqual({ unproven: [], linked: ["Close"] });
  });

  test("a call and a write are no reads", () => {
    for (const reader of ["calls", "writes"]) expect(readsBy(reader).unproven).toEqual([]);
  });

  test("a method read so is not among the surest unused rows, and one nothing reads is", () => {
    const rows = deadCode(db, MAIN_LAYER, { category: "unused", limit: 200 }).rows;
    const surest = rows.filter((row) => row.unresolvedSameName === 0).map((row) => row.qualifiedName);
    expect(surest).toContain("Server.Idle");
    for (const read of ["Server.serve", "Server.Close", "Page.Title"]) expect(surest).not.toContain(read);
  });
});
