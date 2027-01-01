// What runs a class's constructor is what constructs the class (docs/CODE_GRAPH.md, "A constructor's
// callers are its class's constructions"): symbol, impact, path and tests-for go through a
// constructor to the code that constructs its class, or a class below it with no constructor of its
// own. A use as a type and an extends clause are no caller, and one of several constructors is only
// possible, but where javac names the one that runs. Java's super(…) needs javac and C++ constructions across files need clangd: without them
// those tests are skipped.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, callPaths, deadCode, type ImpactAnswer, impact, lookupSymbol, openGraphDb, scope, testsFor, unresolvedCalls } from "../../src/index.ts";
import { git } from "../lib/git.ts";
import { jdkDescribe } from "../lib/jdk.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

const HAS_CLANGD = spawnSync("clangd", ["--version"]).status === 0;
if (!HAS_CLANGD) console.warn("skipped: the tests of constructors.test.ts that need clangd: none on PATH");
const LAYER = "layer";
const lines = (...l: string[]) => [...l, ""].join("\n");

/** Runs `tests` over a graph of the project `files` make. */
function over(name: string, files: (project: string) => Record<string, string>, strategy: "name-based" | "type-based", tests: (db: () => Database) => void, block: (name: string, tests: () => void) => void = describe): void {
  block(name, () => {
    let project: string;
    let db: Database;
    beforeAll(async () => {
      project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-constructors-")));
      git(project, "init", "-q");
      const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files(project) }, "constructors");
      db = openGraphDb(project, null);
      await buildLayer(db, project, sha, LAYER, { force: true, strategy });
    }, 120_000);
    afterAll(() => {
      db.close();
      rmSync(project, { recursive: true, force: true });
    });
    tests(() => db);
  });
}

type Found = Extract<ImpactAnswer, { symbol: object }>;
const impactOf = (db: Database, name: string): Found => {
  const answer = impact(db, LAYER, name, { includePossible: true });
  if (answer.symbol === null) throw new Error(`expected a symbol, got ${JSON.stringify(answer)}`);
  return answer as Found;
};
const callers = (db: Database, name: string) => Object.fromEntries(impactOf(db, name).callers.map((c) => [c.qualifiedName, [c.depth, c.calls]]));
const possible = (db: Database, name: string) => Object.fromEntries((impactOf(db, name).possibleCallers ?? []).map((c) => [c.qualifiedName, c.label]));
const card = (db: Database, name: string) => lookupSymbol(db, LAYER, name).cards[0]!;
const steps = (db: Database, from: string, to: string) => {
  const answer = callPaths(db, LAYER, from, to);
  return "paths" in answer ? answer.paths.map((p) => p.steps.map((s) => s.qualifiedName)) : answer;
};

const SCRIPT = {
  "src/own.ts": lines(
    "export function helper() { return 0; }",
    "export class Own {",
    "  constructor(n: number) { helper(); }",
    "}",
    "export class Kid extends Own {}",
    "export class Grown extends Own {",
    "  constructor() { super(2); }",
    "}",
    "export class Like implements Own {}",
    "export function makeOwn() { return new Own(1); }",
    "export function makeKid() { return new Kid(1); }",
    "export function makeGrown() { return new Grown(); }",
    "export function makeLike() { return new Like(); }",
    "export function typed(own: Own): Own { return own; }",
    "export function passed() { return [Own]; }",
  ),
  "tests/own.test.ts": lines('import { Kid } from "../src/own.ts";', "new Kid(3);"),
};

over("TypeScript", () => SCRIPT, "name-based", (db) => {
  test("impact goes through a constructor, an inherited one included, and takes no type use, value or extends clause for a caller", () => {
    expect(callers(db(), "helper")).toEqual({ "Own.constructor": [1, "helper"], makeOwn: [2, "Own.constructor"], makeKid: [2, "Own.constructor"] });
    expect(possible(db(), "helper")).toEqual({});
  });

  test("the card of a constructor lists what constructs its class, and the constructing code the constructor", () => {
    expect(card(db(), "Own.constructor").callers.map((c) => [c.qualifiedName, c.lines])).toEqual([["makeOwn", [10]], ["makeKid", [11]], ["tests/own.test.ts", [2]]]);
    expect(card(db(), "makeKid").callees.map((c) => c.target?.qualifiedName)).toEqual(["Kid", "Own.constructor"]);
    expect(card(db(), "makeKid").calls).toEqual({ resolved: 1, external: 0, unresolved: 0 });
    expect(card(db(), "makeLike").callees.map((c) => c.target?.qualifiedName)).toEqual(["Like"]);
  });

  test("path and tests-for go through it", () => {
    expect(steps(db(), "makeOwn", "helper")).toEqual([["makeOwn", "Own.constructor", "helper"]]);
    expect(steps(db(), "typed", "helper")).toEqual([]);
    expect(testsFor(db(), LAYER, ["helper"]).tests.map((t) => [t.test, t.reaches.qualifiedName, t.depth])).toEqual([["tests/own.test.ts", "Own.constructor", 2]]);
  });
});

over("JavaScript", () => ({ "own.js": lines("function helper() {}", "class Own { constructor() { helper(); } }", "class Kid extends Own {}", "function makeKid() { return new Kid(); }") }), "name-based", (db) => {
  test("impact goes through a constructor", () => {
    expect(callers(db(), "helper")).toEqual({ "Own.constructor": [1, "helper"], makeKid: [2, "Own.constructor"] });
  });
});

const JAVA = {
  "a/Own.java": lines("package a;", "class Own {", "  Own(int n) { helper(); }", "  static void helper() {}", "}"),
  "a/Many.java": lines("package a;", "class Many {", "  Many() { Own.helper(); }", "  Many(int n) { }", "}"),
  "a/Rest.java": lines(
    "package a;",
    "class Grown extends Own {",
    "  Grown() { super(2); }",
    "}",
    "class Kid extends Grown {",
    "}",
    "class ManyKid extends Many {",
    "}",
    "class Use {",
    "  Own makeOwn() { return new Own(1); }",
    "  Kid makeKid() { return new Kid(); }",
    "  ManyKid makeMany() { return new ManyKid(); }",
    "  Own typed(Own own) { return own; }",
    "  Many makeNone() { return new Many(); }",
    "  Many makeOne() { return new Many(1); }",
    "  Object makeLocal() {",
    "    class Local {",
    "      Local() { Own.helper(); }",
    "    }",
    "    return new Local();",
    "  }",
    "}",
  ),
};

over("Java", () => JAVA, "type-based", (db) => {
  test("impact goes through a constructor, a super(…), one a class leaves out and an inherited one", () => {
    expect(callers(db(), "Own.Own")).toEqual({ "Grown.Grown": [1, "Own.Own"], "Use.makeOwn": [1, "Own.Own"], Kid: [2, "Grown.Grown"], "Use.makeKid": [2, "Grown.Grown"] });
  });

  test("a local class's constructor has the creation in its method as its caller", () => {
    expect(card(db(), "Local.Local").callers.map((c) => c.qualifiedName)).toEqual(["Use.makeLocal"]);
    expect(steps(db(), "Use.makeLocal", "Own.helper")).toEqual([["Use.makeLocal", "Local.Local", "Own.helper"]]);
  });

  test("a construction of a class with several constructors is a caller of the one javac names, and of no other", () => {
    const [none, one] = lookupSymbol(db(), LAYER, "Many.Many").cards.map((c) => [c.callers.map((r) => r.qualifiedName), c.possibleCallers.map((r) => r.qualifiedName)]);
    expect(none).toEqual([["ManyKid", "Use.makeMany", "Use.makeNone"], []]);
    expect(one).toEqual([["Use.makeOne"], []]);
    expect(callers(db(), "Own.helper")).toMatchObject({ "Use.makeMany": [2, "Many.Many"], "Use.makeNone": [2, "Many.Many"] });
    expect(callers(db(), "Own.helper")).not.toHaveProperty(["Use.makeOne"]);
    expect(possible(db(), "Own.helper")).toEqual({});
  });

  test("the class's own count of constructions stays one a call", () => {
    const many = card(db(), "Many");
    expect(many.callers.map((c) => [c.qualifiedName, c.lines.length])).toEqual([["Use.makeNone", 1], ["Use.makeOne", 1]]);
    const makes = card(db(), "Use.makeOne");
    expect(makes.callees.map((c) => c.target?.qualifiedName)).toEqual(["Many", "Many.Many"]);
    expect([makes.possibleCallees, makes.calls]).toEqual([[], { resolved: 1, external: 0, unresolved: 0 }]);
  });
}, jdkDescribe);

over("Java by name", () => JAVA, "name-based", (db) => {
  test("a construction of a class with several constructors is a possible caller of each, never a proven one", () => {
    expect(callers(db(), "Own.helper")).not.toHaveProperty(["Use.makeMany"]);
    expect(possible(db(), "Own.helper")).toMatchObject({ "Use.makeMany": "possible, 1 of 2" });
    expect(steps(db(), "Use.makeMany", "Own.helper")).toEqual([]);
    for (const one of lookupSymbol(db(), LAYER, "Many.Many").cards) {
      expect(one.callers).toEqual([]);
      expect(one.possibleCallers.map((c) => [c.qualifiedName, c.label, c.rule])).toContainEqual(["Use.makeMany", "possible, 1 of 2", "several-constructors"]);
    }
    expect(card(db(), "Use.makeMany").possibleCallees.map((c) => c.qualifiedName)).toEqual(["Many.Many", "Many.Many"]);
  });
});

// Each overload is judged by its own uses where javac names the constructor of every construction.
const OVERLOADS = {
  "a/Over.java": lines("package a;", "class Over {", "  Over() { this(1); }", "  Over(int n) {}", "  Over(String idle) {}", "}"),
  "a/Base.java": lines("package a;", "class Base {", "  Base() {}", "  Base(int idle) {}", "}"),
  "a/Hue.java": lines("package a;", "enum Hue {", "  RED, BLUE(1);", "  Hue() {}", "  Hue(int n) {}", "  Hue(String idle) {}", "}"),
  "a/Ref.java": lines("package a;", "class Ref {", "  Ref() {}", "  Ref(int n) {}", "  Ref(String idle) {}", "}"),
  // One argument's type is missing, so nothing says which constructor runs.
  "a/Unsure.java": lines("package a;", "class Unsure {", "  Unsure(int n) {}", "  Unsure(Object o) {}", "  Unsure(int n, int idle) {}", "}"),
  // `super(gone)` may run either.
  "a/Above.java": lines("package a;", "class Above {", "  Above(int n) {}", "  Above(Object o) {}", "}", "class Under extends Above {", "  Under(Gone gone) { super(gone); }", "  Under() { super(1); }", "}"),
  // A class nothing constructs, used by its static method: its one constructor goes with it.
  "a/Tool.java": lines("package a;", "class Tool {", "  private Tool() {}", "  static void run() {}", "}"),
  // A class nothing uses.
  "a/Idle.java": lines("package a;", "class Idle {", "  Idle() {}", "}"),
  "a/Main.java": lines(
    "package a;",
    "import java.util.function.*;",
    "class Kid extends Base {}",
    "class Main {",
    "  public static void main(String[] args) {",
    "    new Over(); new Kid(); new Ref(); new Unsure(1); new Under(); Tool.run();",
    "    IntFunction<Ref> made = Ref::new;",
    "    Hue hue = Hue.RED;",
    "  }",
    "  static void gone(Gone g) { new Unsure(g); }",
    "}",
  ),
};
const unusedOverloads = (db: Database) =>
  deadCode(db, LAYER, { category: "unused", limit: 200 })
    .rows.filter((r) => /^(\w+)\.\1$/.test(r.qualifiedName))
    .map((r) => `${r.qualifiedName}@${r.line}`)
    .sort();

over("Java overloads", () => OVERLOADS, "type-based", (db) => {
  test("one nobody calls is unused, and one that a this(…), an implicit super(), an enum constant or a reference runs is not, nor one an unproven construction may run or the only one of a used class", () => {
    expect(unusedOverloads(db())).toEqual(["Base.Base@4", "Hue.Hue@6", "Idle.Idle@3", "Over.Over@5", "Ref.Ref@5", "Under.Under@7"]);
  });
}, jdkDescribe);

over("Java overloads by name", () => OVERLOADS, "name-based", (db) => {
  test("a constructor goes with its class: unused when nothing uses the class, used when a call names it before a dot", () => {
    expect(unusedOverloads(db())).toEqual(["Idle.Idle@3"]);
  });
});

const CPP = (project: string) => ({
  "own.h": lines(
    "namespace n {",
    "void helper();",
    "class Own {",
    " public:",
    "  Own(int n);",
    "  Own(const Own&) = delete;",
    "};",
    "class Kid : public Own {",
    " public:",
    "  using Own::Own;",
    "};",
    "class Many {",
    " public:",
    "  Many();",
    "  Many(int n);",
    "};",
    "struct Copied {",
    "  explicit Copied(int n) { helper(); }",
    "};",
    "class Unused {",
    " public:",
    "  Unused();",
    "};",
    "class Wid {",
    " public:",
    "  Wid();",
    "  Wid(int n);",
    "  void grow();",
    "};",
    "class Dec {",
    " public:",
    "  Dec();",
    "  Dec(int n);",
    "  void grow();",
    "};",
    "}",
  ),
  "own.cc": lines('#include "own.h"', "namespace n {", "void helper() {}", "Own::Own(int n) { helper(); }", "Many::Many() { helper(); }", "Many::Many(int n) {}", "Unused::Unused() {}",
    "Wid::Wid(int n) { grow(); }", "void Wid::grow() {}", "Dec::Dec(int n) { grow(); }", "void Dec::grow() {}", "}", "using namespace n;", "Wid::Wid() {}"),
  "use.cc": lines('#include "own.h"', "namespace n {", "Own* makeOwn() { return new Own(1); }", "Kid* makeKid() { return new Kid(1); }", "Many* makeMany() { return new Many(3); }",
    "Own* takeOwn(int n) { return new Own(n); }", "Copied* makeCopied() { return new Copied(1); }", "Copied* copy(const Copied& c) { return new Copied(c); }",
    "Wid* mkWid() { return new Wid(); }", "Dec* mkDec() { return new Dec(); }", "}"),
  "compile_commands.json": JSON.stringify(["own.cc", "use.cc"].map((file) => ({ directory: project, file, command: `clang++ -std=c++17 -c ${file}` }))),
});

over("C++ by name", CPP, "name-based", (db) => {
  test("a constructor defined apart from its class's header is unused only with its class", () => {
    const unused = deadCode(db(), LAYER, { category: "unused" }).rows.map((r) => r.qualifiedName);
    expect(unused.filter((name) => /^n\.(Own|Many|Copied|Unused)/.test(name)).sort()).toEqual(["n.Unused", "n.Unused.Unused"]);
  });
});

if (HAS_CLANGD) {
  over("C++ by type", CPP, "type-based", (db) => {
    test("a construction is a possible caller of a constructor, one defined apart from its class or inherited included, never a proven one", () => {
      expect(callers(db(), "n.helper")).toEqual({ "n.Own.Own": [1, "n.helper"], "n.Many.Many": [1, "n.helper"], "n.Copied.Copied": [1, "n.helper"] });
      const one = "possible, 1 of 2";
      expect(possible(db(), "n.helper")).toEqual({ "n.makeOwn": one, "n.makeKid": one, "n.takeOwn": one, "n.makeMany": one, "n.makeCopied": one, "n.copy": one });
    });

    for (const [make, name, where] of [["n.mkWid", "n.Wid", "defined under using namespace"], ["n.mkDec", "n.Dec", "only declared"]] as const) {
      test(`a construction that runs a constructor ${where} is no proven caller of the class's other one`, () => {
        expect(steps(db(), make, `${name}.grow`)).toEqual([]);
        expect(callers(db(), `${name}.grow`)).toEqual({ [`${name}.${name.slice(2)}`]: [1, `${name}.grow`] });
        const other = card(db(), `${name}.${name.slice(2)}`);
        expect([other.callers, other.possibleCallers].map((rows) => rows.map((r) => r.qualifiedName))).toEqual([[], [make]]);
      });
    }

    test("the cards list the constructions of a class as possible on both sides", () => {
      expect(steps(db(), "n.copy", "n.helper")).toEqual([]);
      const copied = card(db(), "n.Copied.Copied");
      expect([copied.callers, copied.possibleCallers].map((rows) => rows.map((r) => r.qualifiedName))).toEqual([[], ["n.makeCopied", "n.copy"]]);
      const copy = card(db(), "n.copy");
      expect([copy.callees.map((c) => c.target?.qualifiedName), copy.possibleCallees.map((c) => c.qualifiedName)]).toEqual([["n.Copied"], ["n.Copied.Copied"]]);
    });
  });
}

// Every way C++ writes a construction with no `new T` and no `T()`, one function each, and what must give none.
const FORMS = {
  "shape.hpp": lines(
    "struct T {",
    "  T();",
    "  T(int n);",
    "  int v;",
    "};",
    "struct Plain {",
    "  int z;",
    "};",
    "using Alias = T;",
    "typedef T* Pointer;",
    "enum Color { RED };",
    "T made();",
  ),
  "forms.cc": lines(
    '#include "shape.hpp"',
    "T fileLevel(3);",
    "static T fileStatic;",
    "namespace n { T inNamespace{5}; }",
    "void parens() { T x(3); }",
    "void bare() { T x; }",
    "void braces() { T x{5}; }",
    "void equals(const T& a) { T b = a; }",
    "void converts() { T b = 5; }",
    "void variable(int y) { T x(y); }",
    "void localStatic() { static T x; }",
    "void array() { T xs[3]; }",
    "void literal() { T{3}; }",
    "void aliased() { Alias x(3); }",
    "void plain() { Plain x; }",
    "void aggregate() { Plain x{1}; }",
    "struct Initialized {",
    "  T inClass{4};",
    "  int other;",
    "};",
  ),
  "held.hpp": lines('#include "shape.hpp"', "class Held : public T {", " public:", "  Held(int n);", "  Held();", " private:", "  T member_;", "  Plain plain_;", "  T* pointer_;", "  int count_;", "};"),
  "held.cc": lines('#include "held.hpp"', "Held::Held(int n)", "    : T(1),", "      member_(n),", "      plain_{2},", "      pointer_(nullptr),", "      count_(n) {}", "Held::Held()", "    : Held(3) {}"),
  "one.cc": lines('#include "shape.hpp"', "class One : T {", "  T member_;", "  T given_;", "  T& reference_;", "  T* pointer_;", "  int count_;", "  One(T& r)", "      : T(1),", "        member_(2),", "        given_(made()),", "        reference_(r),", "        pointer_(nullptr),", "        count_(3) {}", "};"),
  "none.cc": lines(
    '#include "shape.hpp"',
    "extern T elsewhere;",
    "T prototype();",
    "void functions() { T x(); T y(T); T z(int); }",
    "void pointers() { T* p = nullptr; Pointer q; }",
    "void references(T& a) { T& r = a; }",
    "void deduced(T& a) { auto k = a; }",
    "void scalars() { int i(3); Color c = RED; }",
    "void elided() { T x = made(); T y(made()); T zs[] = {made(), made()}; }",
    "void parameter(T a) {}",
    "template <class X> void dependent() { X a(3); T b(3); }",
    "struct Bare { T member; };",
    "#define API",
    "class API Macro : public std::exception { T member; };",
  ),
  "c.c": lines("struct T { int v; };", "void inC(void) { struct T x; x.v = 1; }"),
};
const FORMS_COMPILED = (project: string) => ({
  ...FORMS,
  "compile_commands.json": JSON.stringify(["forms.cc", "held.cc", "one.cc", "none.cc"].map((file) => ({ directory: project, file, command: `clang++ -std=c++17 -c ${file}` }))),
});
/** Who constructs a class, as `caller lines`. */
const constructing = (db: Database, name: string) =>
  db
    .query("SELECT s.qualified_name || ' ' || group_concat(e.line) AS row FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE d.qualified_name = ? AND d.path <> 'c.c' AND e.kind = 'calls' GROUP BY s.id ORDER BY min(s.path), min(e.line), s.id")
    .all(name)
    .map((r) => (r as { row: string }).row);
const usersOf = (db: Database, name: string) =>
  db
    .query("SELECT DISTINCT s.qualified_name AS name FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE d.qualified_name = ? AND e.kind = 'uses_type' ORDER BY 1")
    .all(name)
    .map((r) => (r as { name: string }).name);
const IN_FORMS = ["fileLevel 2", "fileStatic 3", "n 4", "parens 5", "bare 6", "braces 7", "equals 8", "converts 9", "variable 10", "localStatic 11", "array 12", "literal 13", "aliased 14", "Initialized 18"];

function writtenConstructions(db: () => Database, initializers: { T: string[]; Plain: string[] }): void {
  test("each written form is a construction of its class", () => {
    expect(constructing(db(), "T").filter((row) => !/^(Held|One)/.test(row))).toEqual(IN_FORMS);
    expect(constructing(db(), "Plain").filter((row) => !row.startsWith("Held"))).toEqual(["plain 15", "aggregate 16"]);
  });

  test("a constructor's initializer constructs a base, a member and its own class", () => {
    expect(constructing(db(), "T").filter((row) => /^(Held|One)/.test(row))).toEqual(initializers.T);
    expect(constructing(db(), "Plain").filter((row) => row.startsWith("Held"))).toEqual(initializers.Plain);
    expect(constructing(db(), "Held")).toEqual(["Held.Held 9"]);
  });

  test("a function, a pointer, a reference, auto, a scalar, a call's result, a parameter, a template and a C structure construct nothing", () => {
    const rows = db().query("SELECT s.qualified_name AS name, e.dst_name AS called FROM edges e JOIN symbols s ON s.id = e.src_id WHERE s.path IN ('none.cc', 'c.c') AND e.kind = 'calls'").all();
    expect(rows).toEqual(Array(3).fill({ name: "elided", called: "made" }));
  });

  test("a type's name that is a construction is no use of the type besides, and any other still is", () => {
    const users = usersOf(db(), "T");
    expect(users.filter((name) => ["parens", "bare", "braces", "converts", "variable", "aliased"].includes(name))).toEqual([]);
    expect(users).toEqual(expect.arrayContaining(["elided", "equals", "parameter", "pointers", "references", "Bare", "dependent"]));
    expect(usersOf(db(), "Color")).toEqual(["scalars"]);
  });
}

over("C++ constructions by name", () => FORMS, "name-based", (db) => {
  // held.cc does not say what the class in held.h holds, so only the constructor's own class is proven there.
  writtenConstructions(db, { T: ["One.One 9,10"], Plain: [] });
});
if (HAS_CLANGD) {
  over("C++ constructions by type", FORMS_COMPILED, "type-based", (db) => {
    writtenConstructions(db, { T: ["Held.Held 3,4", "One.One 9,10"], Plain: ["Held.Held 5"] });
  });
}

over("C++ reads", () => ({
  "read.hpp": lines("class Shared {", " public:", "  int n;", "};"),
  "read.cc": lines(
    "class With {",
    " public:",
    "  With() {}",
    "};",
    "class Without {",
    " public:",
    "  int n;",
    "};",
    "class Never {",
    " public:",
    "  Never() {}",
    "};",
    "void makesWith() { With w; }",
    "void makesWithout() { Without w; }",
  ),
  "tests/read.cc": lines('#include "../read.hpp"', "void opens() { Shared shared; }"),
}), "name-based", (db) => {
  test("dead lists no class a declaration constructs, with a constructor or without", () => {
    const unused = deadCode(db(), LAYER, { category: "unused" }).rows.map((r) => r.qualifiedName);
    expect(unused.filter((name) => /^(With|Without|Never)/.test(name)).sort()).toEqual(["Never", "Never.Never"]);
  });

  test("impact lists the construction as a caller of the class, and as a possible one of its constructor", () => {
    expect(callers(db(), "Without")).toEqual({ makesWithout: [1, "Without"] });
    expect(card(db(), "With").callers.map((c) => [c.qualifiedName, c.lines])).toEqual([["makesWith", [13]]]);
    expect(possible(db(), "With.With")).toEqual({ makesWith: "possible, 1 of 2" });
  });

  test("tests-for finds the test that declares an object", () => {
    expect(testsFor(db(), LAYER, ["Shared"]).tests.map((t) => t.test)).toEqual(["tests/read.cc"]);
  });
});

over("Python", () => ({ "own.py": lines("def helper(): pass", "class Own:", "    def __init__(self): helper()", "def make_own(): return Own()") }), "name-based", (db) => {
  test("a construction is a caller of __init__ only where the graph links it", () => {
    expect(callers(db(), "helper")).toEqual({ "Own.__init__": [1, "helper"] });
  });
});

// A name a type shares with its own constructors means the type, as docs/CODE_GRAPH.md says at "A lookup
// by name takes the exact name first".
const NAMED_JAVA = {
  "a/Item.java": lines("package a;", "class Item {", "  Item() {}", "  Item(int n) { help(); }", "  static void help() {}", "}"),
  "a/Box.java": lines("package a;", "class Box {", "  static class Lid {", "    Lid() {}", "  }", "  static class Key { Key() {} }", "}"),
  "a/Door.java": lines("package a;", "class Door {", "  interface Key {}", "}"),
  "a/Twin.java": lines("package a;", "class Twin {", "  Twin() {}", "}"),
  "b/Twin.java": lines("package b;", "class Twin {", "  Twin(int n) {}", "}"),
  "a/Pair.java": lines("package a;", "class Pair {", "  Pair() {}", "}"),
  "a/Use.java": lines("package a;", "class Use {", "  void Pair() {}", "  Item make() { return new Item(1); }", "  Object lid() { return new Box.Lid(); }", "  void gone(Gone gone) { gone.Item(); }", "}"),
  "src/test/ItemTest.java": lines("package a;", "class ItemTest {", "  void makes() { new Item(1); }", "}"),
};
const NAMED_CPP = {
  "item.h": lines("namespace n {", "void help();", "class Item {", " public:", "  Item();", "  Item(int n);", "};", "inline void make() { Item made(1); }", "struct Box {", "  struct Lid {", "    Lid() {}", "  };", "  struct Key { Key() {} };", "};", "struct Door {", "  struct Key { int n; };", "};", "}"),
  "item.cc": lines('#include "item.h"', "namespace n {", "void help() {}", "Item::Item() {}", "Item::Item(int n) { help(); }", "}"),
  "twin.cc": lines("struct Twin {", "  Twin() {}", "};"),
  "twin2.cc": lines("namespace m {", "struct Twin {", "  Twin(int n) {}", "};", "struct Pair {", "  Pair() {}", "};", "}", "void Pair() {}"),
  "use.cc": lines('#include "item.h"', "namespace n {", "void lid() { Box::Lid lid; }", "}", "template <class T> void gone(T t) { t.Item(); }"),
  "tests/item_test.cc": lines('#include "../item.h"', "void makes() { n::Item made(1); }"),
};

for (const [language, files, of] of [
  ["Java", NAMED_JAVA, { item: "Item", lid: "Box.Lid", make: "Use.make", twins: ["Twin", "Twin"], keys: ["Box.Key", "Door.Key"], pair: ["Pair", "Use.Pair"], test: "src/test/ItemTest.java", file: "a/Item.java" }],
  ["C++", NAMED_CPP, { item: "n.Item", lid: "n.Box.Lid", make: "n.make", twins: ["Twin", "m.Twin"], keys: ["n.Box.Key", "n.Door.Key"], pair: ["Pair", "m.Pair"], test: "tests/item_test.cc", file: "item.h" }],
] as const) {
  over(`${language} names of classes`, () => files, "name-based", (db) => {
    const candidates = (name: string) => {
      const answer = impact(db(), LAYER, name, {});
      return answer.symbol === null ? answer.miss.candidates?.map((c) => c.qualifiedName).sort() : answer.symbol.qualifiedName;
    };

    test("a class's short name answers for the class, and its constructors' full name for them", () => {
      expect([impactOf(db(), "Item").symbol, impactOf(db(), "Lid").symbol].map((s) => [s.kind, s.qualifiedName])).toEqual([["type", of.item], ["type", of.lid]]);
      expect(Object.keys(callers(db(), "Item"))).toContain(of.make);
      expect(steps(db(), of.make, "Item")).toEqual([[of.make, of.item]]);
      const covered = testsFor(db(), LAYER, ["Item"]);
      expect([covered.symbols.map((s) => s.qualifiedName), covered.misses, covered.tests.map((t) => t.test)]).toEqual([[of.item], [], [of.test]]);
      expect(candidates(`${of.item}.Item`)).toEqual([`${of.item}.Item`, `${of.item}.Item`]);
      expect(impactOf(db(), `${of.lid}.Lid`).symbol.kind).toBe("method");
      expect(impactOf(db(), `${of.file}#Item`).symbol.qualifiedName).toBe(of.item);
      expect(candidates("ITEM")).toBe(of.item);
    });

    test("a scope's anchor takes the class", () => {
      const files = scope(db(), LAYER, { objective: "", anchors: ["Item"] }).files;
      expect(files.find((f) => f.path === of.file)?.via).toContain("anchor");
      expect(files.flatMap((f) => f.via)).toContain(`caller:${of.item}`);
      if (language === "C++") expect(files.find((f) => f.path === "item.cc")?.via).toContain("anchor");
    });

    test("two types, or a type and a function, of one name are ambiguous, with no constructor among them", () => {
      expect(candidates("Twin")).toEqual([...of.twins]);
      expect(candidates("Key")).toEqual([...of.keys]);
      expect(candidates("Pair")).toEqual([...of.pair]);
    });

    test("the card of the class names its constructors", () => {
      const answer = lookupSymbol(db(), LAYER, "Item");
      expect(answer.cards.map((c) => c.symbol.qualifiedName)).toEqual([of.item]);
      expect(answer.constructors).toEqual([{ qualifiedName: `${of.item}.Item`, count: 2 }]);
      expect(lookupSymbol(db(), LAYER, `${of.item}.Item`)).not.toHaveProperty("constructors");
    });

    test("the unresolved calls of a class's name are counted in any letter case", () => {
      expect(["Item", "ITEM"].map((name) => unresolvedCalls(db(), LAYER, { name }).totalCalls)).toEqual([1, 1]);
    });
  });
}

over("C++ constructor apart from its class", () => NAMED_CPP, "name-based", (db) => {
  test("in a file without the class, the name still reaches the constructors", () => {
    expect(lookupSymbol(db(), LAYER, "item.cc#Item").cards.map((c) => c.symbol.qualifiedName)).toEqual(["n.Item.Item", "n.Item.Item"]);
  });
});
