// Go value reads and calls across files: a name read as a value is a `references` edge to the
// package-level `var`, `const` or function another file of the package declares, or an exported one
// of a package of the same module the file imports, and a call of it reaches the function (CODE_GRAPH.md, "Edges on proof"; src/languages/go/README.md,
// "What it reads"). The rules file by file are tested in rust/resolve/src/go_packages.rs; here the
// graph is built from a commit, by name and by type, and each lookup counts the edges.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorsOf, runCli } from "./rust-cli.ts";
import { deadCode, impact, lookupSymbol, openGraphDb, testsFor } from "../../src/index.ts";
import { gitRepo } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

const goFound = spawnSync("go", ["version"], { encoding: "utf8" }).status === 0;
if (!goFound) console.warn("skipped: the type-based tests of go-package-reads.test.ts: no go on PATH");

const go = (...lines: string[]): string => `${lines.join("\n")}\n`;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "go.mod": "module example.test/m\n\ngo 1.22\n",
  // The folder's name is not the package's.
  "go-shop/rates.go": go(
    "package shop",
    "",
    "const Rate = 3",
    "",
    "const hidden = 4",
    "",
    "var Hooks = map[string]func(){}",
    "",
    "func helper() {}",
    "",
    "func Open() int { return 1 }",
    "",
    "func Unused() {}",
  ),
  "go-shop/use.go": go(
    "package shop",
    "",
    "func Price() int { return Rate*Rate + 1 }",
    "",
    "func apply(f func()) { f() }",
    "",
    "func Pass() { apply(helper) }",
    "",
    "func Fire(n string) { Hooks[n]() }",
    "",
    "func Shadowed(Rate int) int { helper := Rate; return helper }",
  ),
  "go-shop/size_linux.go": go("package shop", "", "const Size = 1"),
  "go-shop/size_other.go": go("//go:build !linux", "", "package shop", "", "const Size = 2"),
  "go-shop/sized.go": go("package shop", "", "func Sized() int { return Size }"),
  "go-shop/use_test.go": go(
    "package shop",
    "",
    'import "testing"',
    "",
    "const want = 10",
    "",
    "func TestPass(t *testing.T) { apply(helper) }",
  ),
  "go-shop/generic.go": go(
    "package shop",
    "",
    "type Money int",
    "",
    "type Till struct{}",
    "",
    "func (Till) Open() {}",
    "",
    "func Generic[T any](x T) {}",
  ),
  "go-shop/both_linux.go": go("package shop", "", "func Both() {}"),
  "go-shop/both_other.go": go("//go:build !linux", "", "package shop", "", "func Both() {}"),
  "go-shop/calls.go": go(
    "package shop",
    "",
    'import "os"',
    "",
    "func CallsOwn() { helper(); Generic[int](1) }",
    "",
    "func CallsBoth() { Both() }",
    "",
    "func CallsShadowed(helper func()) { helper() }",
    "",
    "func CallsType(n int) Money { return Money(n) }",
    "",
    "func CallsValue(t Till) { t.Open() }",
    "",
    "func CallsOutside() { os.Getpid() }",
  ),
  "use/calls.go": go(
    "package use",
    "",
    "import (",
    '\t"example.test/m/go-shop"',
    '\ts "example.test/m/go-shop"',
    ")",
    "",
    "func CallsImported() { shop.Open(); s.Open() }",
  ),
  // What the type checker alone proves: a method value and a method expression, a name the function binds
  // later, one a dot import gives, and a map's key.
  "use/checked.go": go(
    "package use",
    "",
    'import . "example.test/m/go-shop"',
    "",
    "type table map[int]string",
    "",
    "type pair struct{ Rate int }",
    "",
    "func Methods(t Till) (func(), func(Till)) { return t.Open, Till.Open }",
    "",
    "func Dotted() int { return Rate }",
    "",
    'func Keys() any { return []any{table{Rate: ""}, pair{Rate: 1}} }',
    "",
    "func Later() int { n := limit; limit := 2; return n + limit }",
  ),
  "use/limit.go": go("package use", "", "const limit = 1"),
  "use/dot_calls.go": go("package use", "", 'import . "example.test/m/go-shop"', "", "func CallsDot() { Open() }"),
  "cmd/main.go": go(
    "package main",
    "",
    "import (",
    '\t"example.test/m/go-shop"',
    '\ts "example.test/m/go-shop"',
    ")",
    "",
    "func total() int { return shop.Rate + shop.Open() }",
    "",
    "func pass() func() int { return s.Open }",
    "",
    "func local(shop struct{ Rate int }) int { return shop.Rate }",
    "",
    "func main() { total(); pass() }",
  ),
  // Neither compiles: the name is private to its package, or to its package's tests.
  "bad/private.go": go("package bad", "", 'import "example.test/m/go-shop"', "", "func Private() int { return shop.hidden }"),
  "go-shop/product.go": go("package shop", "", "func Product() int { return want }"),
};

describe.each(["name-based", ...(goFound ? ["type-based"] : [])])("the graph, %s", (strategy) => {
  let scratch: string;
  let repo: string;

  beforeAll(async () => {
    scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-go-package-reads-")));
    repo = path.join(scratch, "m");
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

  test("each read has one edge, and a hidden, private, ambiguous or test-only name none", () => {
    const edges = read((db) =>
      db
        .query(
          `SELECT s.qualified_name AS src, d.path || '#' || d.qualified_name AS dst, e.call_state AS state FROM edges e
           JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
           WHERE e.layer = ? AND e.kind = 'references' ORDER BY 1, 2`,
        )
        .all(MAIN_LAYER),
    ) as { src: string; dst: string | null; state: string | null }[];
    const system = process.platform === "linux" ? "linux" : "other";
    const checked = [
      ["Dotted", "go-shop/rates.go#Rate", null],
      ["Keys", "go-shop/rates.go#Rate", null],
      ["Later", "use/limit.go#limit", null],
      ["Methods", "go-shop/generic.go#Till.Open", null],
      ["Sized", `go-shop/size_${system}.go#Size`, null],
    ];
    expect(edges.map((e) => [e.src, e.dst, e.state])).toEqual([
      ...(strategy === "type-based" ? checked.slice(0, 1) : []),
      ["Fire", "go-shop/rates.go#Hooks", null],
      // By name a method value is a use with no target.
      ...(strategy === "type-based" ? checked.slice(1, 4) : [["Methods", null, null]]),
      ["Pass", "go-shop/rates.go#helper", null],
      ["Price", "go-shop/rates.go#Rate", null],
      ...(strategy === "type-based" ? checked.slice(4) : []),
      ["TestPass", "go-shop/rates.go#helper", null],
      ["pass", "go-shop/rates.go#Open", null],
      ["total", "go-shop/rates.go#Rate", null],
    ]);
  });

  test("a call of a function another file declares reaches it, and one Go's lookup does not prove is unresolved", () => {
    const calls = read((db) =>
      db
        .query(
          `SELECT s.qualified_name AS src, e.dst_name AS name, d.path || '#' || d.qualified_name AS dst, e.call_state AS state
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
           WHERE e.layer = ? AND e.call_state IS NOT NULL AND s.path LIKE '%calls.go' ORDER BY 1, 2`,
        )
        .all(MAIN_LAYER),
    ) as { src: string; name: string; dst: string | null; state: string }[];
    // A name two files declare for different builds, a dot import's, a conversion and a call through a
    // value need the type checker.
    const typed = strategy === "type-based";
    const byType = (dst: string) => (typed ? [dst, "resolved"] : [null, "unresolved"]);
    const system = process.platform === "linux" ? "linux" : "other";
    expect(calls.map((c) => [c.src, c.name, c.dst, c.state])).toEqual([
      ["CallsBoth", "Both", ...byType(`go-shop/both_${system}.go#Both`)],
      ["CallsDot", "Open", ...byType("go-shop/rates.go#Open")],
      ["CallsImported", "Open", "go-shop/rates.go#Open", "resolved"],
      ["CallsImported", "Open", "go-shop/rates.go#Open", "resolved"],
      ["CallsOutside", "Getpid", null, typed ? "external" : "unresolved"],
      ["CallsOwn", "Generic", "go-shop/generic.go#Generic", "resolved"],
      ["CallsOwn", "helper", "go-shop/rates.go#helper", "resolved"],
      ["CallsShadowed", "helper", null, "unresolved"],
      ["CallsType", "Money", ...byType("go-shop/generic.go#Money")],
      ["CallsValue", "Open", ...byType("go-shop/generic.go#Till.Open")],
    ]);
  });

  test("a file's package and its imports are stored as no edge", () => {
    const kinds = read((db) => db.query("SELECT DISTINCT kind FROM edges WHERE layer = ? ORDER BY 1").all(MAIN_LAYER)) as { kind: string }[];
    expect(kinds.map((k) => k.kind)).toEqual(["calls", "references", "uses_type", "writes_field"]);
  });

  test("the card lists the readers of both files", () => {
    const { cards } = read((db) => lookupSymbol(db, MAIN_LAYER, "Rate"));
    expect(cards.map((c) => c.callers.map((caller) => caller.qualifiedName).sort())).toEqual([
      strategy === "type-based" ? ["Dotted", "Keys", "Price", "total"] : ["Price", "total"],
    ]);
  });

  test("impact goes on from a reader to its caller", () => {
    const answer = read((db) => impact(db, MAIN_LAYER, "Rate"));
    if (answer.symbol === null) throw new Error("Rate was not found");
    const { callers } = answer as Extract<typeof answer, { callers: unknown }>;
    expect(callers.map((c) => [c.qualifiedName, c.depth]).sort()).toEqual([
      ...(strategy === "type-based" ? [["Dotted", 1], ["Keys", 1]] : []),
      ["Price", 1],
      ["main", 2],
      ["total", 1],
    ]);
  });

  test("tests-for finds the test file that reads a function", () => {
    const answer = read((db) => testsFor(db, MAIN_LAYER, ["helper"]));
    expect(answer.tests.map((t) => t.test)).toEqual(["go-shop/use_test.go"]);
  });

  test("a function read in another file is not unused; one nothing names is", () => {
    const unused = read((db) => deadCode(db, MAIN_LAYER, { category: "unused", limit: 200 })).rows.map((r) => r.qualifiedName);
    expect(unused).not.toContain("helper");
    expect(unused).not.toContain("Open");
    expect(unused).toContain("Unused");
  });
});
