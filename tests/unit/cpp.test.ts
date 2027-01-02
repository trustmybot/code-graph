// C++ in the code graph (trustmybot/tmb#355), read by its tree-sitter grammar: the nodes the page's
// "Node labels" gives C++, the place and owner of each call ("The three states of a call site", "Name-based and type-based
// resolution"), and the edges name-based resolution's built-in rules prove ("Edges on proof"). Each
// expectation is read off the page and the C++ standard (ISO/IEC 14882:2020, by its stable names),
// call by call, not off the graph's output. The fixtures are small programs of their own.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, openGraphDb } from "../../src/index.ts";

setDefaultTimeout(30_000);

let project: string;

/** Commits the files with the record ignored, as the first commit, and returns it. */
function commit(files: Record<string, string>): string {
  return commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files });
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-cpp-")));
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const STOVE = lines(
  "// The stove.", //                                                    1
  '#include "stove.h"', //                                               2
  "#include <vector>", //                                                3
  "", //                                                                 4
  "#define KITCHEN_API", //                                              5
  "", //                                                                 6
  "namespace kitchen {", //                                              7
  "", //                                                                 8
  "class KITCHEN_API Burner : public Part {", //                         9
  " public:", //                                                         10
  "  Burner();", //                                                      11
  "  explicit Burner(int heat);", //                                     12
  "  virtual ~Burner();", //                                             13
  "  virtual int Level() const = 0;", //                                 14
  "  int Boost() { return Level() + Step(); }", //                       15
  "  int Step();", //                                                    16
  "  Burner(const Burner&) = delete;", //                                17
  "  Burner& operator=(const Burner&) = default;", //                    18
  "  void Twice(int a);", //                                             19
  "  void Twice(double a);", //                                          20
  "  void Mix() { Twice(1); }", //                                       21
  "  using Part::Reset;", //                                             22
  "  void Clean() { Reset(); Wipe(); this->Boost(); }", //               23
  " private:", //                                                        24
  "  struct Flame { int size; };", //                                    25
  "  Flame Light() { return Flame(); }", //                              26
  "  Burner* Copy() { return new Burner(2); }", //                       27
  "  int heat_;", //                                                     28
  "};", //                                                               29
  "", //                                                                 30
  "int Burner::Step() {", //                                             31
  "  return heat_ + Level();", //                                        32
  "}", //                                                                33
  "", //                                                                 34
  "Burner::~Burner() {}", //                                             35
  "", //                                                                 36
  "template <typename T>", //                                            37
  "T Hottest(const std::vector<T>& all) {", //                           38
  "  return all.front();", //                                            39
  "}", //                                                                40
  "", //                                                                 41
  "static int Warm() { return 1; }", //                                  42
  "", //                                                                 43
  "int Cook() {", //                                                     44
  "  int n = Warm();", //                                                45
  "  n += Later();", //                                                  46
  "  n += Simmer(2);", //                                                47
  "  auto stir = [n](int k) { return k + Warm(); };", //                 48
  "  std::sort(nullptr, nullptr, [](int a, int b) { return a < b; });", // 49
  "  n += static_cast<int>(2.0) + int(3);", //                           50
  "  return n + stir(1);", //                                            51
  "}", //                                                                52
  "", //                                                                 53
  "int Later() { return 2; }", //                                        54
  "int Simmer(int x) { return x; }", //                                  55
  "", //                                                                 56
  "namespace {", //                                                      57
  "int Secret() { return 7; }", //                                       58
  "}  // namespace", //                                                  59
  "", //                                                                 60
  "}  // namespace kitchen", //                                          61
  "", //                                                                 62
  "int Pot::Fill() { return Cook(); }", //                               63
  "", //                                                                 64
  "int counter = kitchen::Cook();", //                                   65
  "", //                                                                 66
  "namespace kitchen::tools {", //                                       67
  "int depth = 3;", //                                                   68
  "void Sharpen() {}", //                                                69
  "}  // namespace kitchen::tools", //                                   70
  "", //                                                                 71
  "OVEN_TEST(Stove, Lights) {", //                                       72
  "  kitchen::tools::Sharpen();", //                                     73
  "}", //                                                                74
);

// The header the stove includes: the base class it names, and a prototype.
const STOVE_H = lines(
  "#pragma once", //                                                     1
  "namespace kitchen {", //                                              2
  "class Part {", //                                                     3
  " public:", //                                                         4
  "  void Reset();", //                                                  5
  "  void Wipe() {}", //                                                 6
  "};", //                                                               7
  "int Cook();", //                                                      8
  "}  // namespace kitchen", //                                          9
);

const FILES: Record<string, string> = {
  "kitchen/stove.cc": STOVE,
  "kitchen/stove.h": STOVE_H,
};

type SymbolRow = { path: string; kind: string; qualified_name: string; start_line: number; end_line: number; parent: string | null; unnamed: number; doc: string; exported: number };

function symbols(db: Database, layer: string): SymbolRow[] {
  return db
    .query(
      `SELECT s.path, s.kind, s.qualified_name, s.start_line, s.end_line, p.qualified_name AS parent, s.unnamed, s.doc, s.exported
         FROM symbols s LEFT JOIN symbols p ON p.id = s.parent_id
        WHERE s.layer = ? AND s.kind != 'file'`,
    )
    .all(layer) as SymbolRow[];
}

type CallRow = { src: string; dst_name: string; line: number; pos: number; dst: string | null; dst_line: number | null; call_state: string };

function calls(db: Database, layer: string): CallRow[] {
  return db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, e.line, e.pos, d.path || ':' || d.qualified_name AS dst, d.start_line AS dst_line, e.call_state
         FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.call_state IS NOT NULL ORDER BY e.pos`,
    )
    .all(layer) as CallRow[];
}

/** The offset of the `nth` (0-based) `needle` in `text`: where a call's name is written. */
function at(text: string, needle: string, nth = 0): number {
  let i = -1;
  for (let k = 0; k <= nth; k++) {
    i = text.indexOf(needle, i + 1);
    if (i < 0) throw new Error(`no ${needle} #${nth}`);
  }
  return i;
}

/** The one call of `file` whose name is written at `pos`. */
function callAt(rows: CallRow[], file: string, pos: number): CallRow {
  const found = rows.filter((r) => r.src.startsWith(`${file}:`) && r.pos === pos);
  if (found.length !== 1) throw new Error(`${found.length} calls at ${file}:${pos}`);
  return found[0]!;
}

async function built(files: Record<string, string> = FILES): Promise<Database> {
  const sha = commit(files);
  const db = openGraphDb(project, null);
  await buildLayer(db, project, sha, "a", { force: true, strategy: "name-based" });
  return db;
}

describe("nodes", () => {
  test("namespaces and classes are types; members are named through them; a declaration with no body is no node, a pure virtual, deleted or defaulted one is", async () => {
    const db = await built();
    try {
      const file = "kitchen/stove.cc";
      const rows = symbols(db, "a").filter((r) => r.path === file && r.unnamed === 0);
      const got = rows.map(({ kind, qualified_name, start_line, end_line, parent }) => ({ kind, qualified_name, start_line, end_line, parent }));
      const want = [
        // A namespace is a type-like container (CODE_GRAPH.md, "Node labels").
        { kind: "type", qualified_name: "kitchen", start_line: 7, end_line: 61, parent: file },
        // A class head has one class name ([class.pre]): a macro written before it, as an export
        // macro, leaves the class its own name.
        { kind: "type", qualified_name: "kitchen.Burner", start_line: 9, end_line: 29, parent: "kitchen" },
        // A pure virtual function is a method with only a declaration, and a node ([class.abstract]).
        { kind: "method", qualified_name: "kitchen.Burner.Level", start_line: 14, end_line: 14, parent: "kitchen.Burner" },
        { kind: "method", qualified_name: "kitchen.Burner.Boost", start_line: 15, end_line: 15, parent: "kitchen.Burner" },
        // A deleted and a defaulted function are definitions ([dcl.fct.def.delete], [dcl.fct.def.default]).
        { kind: "method", qualified_name: "kitchen.Burner.Burner", start_line: 17, end_line: 17, parent: "kitchen.Burner" },
        { kind: "method", qualified_name: "kitchen.Burner.operator=", start_line: 18, end_line: 18, parent: "kitchen.Burner" },
        { kind: "method", qualified_name: "kitchen.Burner.Mix", start_line: 21, end_line: 21, parent: "kitchen.Burner" },
        { kind: "method", qualified_name: "kitchen.Burner.Clean", start_line: 23, end_line: 23, parent: "kitchen.Burner" },
        { kind: "type", qualified_name: "kitchen.Burner.Flame", start_line: 25, end_line: 25, parent: "kitchen.Burner" },
        // A data member is a field of its class ([class.mem]).
        { kind: "field", qualified_name: "kitchen.Burner.Flame.size", start_line: 25, end_line: 25, parent: "kitchen.Burner.Flame" },
        { kind: "field", qualified_name: "kitchen.Burner.heat_", start_line: 28, end_line: 28, parent: "kitchen.Burner" },
        { kind: "method", qualified_name: "kitchen.Burner.Light", start_line: 26, end_line: 26, parent: "kitchen.Burner" },
        { kind: "method", qualified_name: "kitchen.Burner.Copy", start_line: 27, end_line: 27, parent: "kitchen.Burner" },
        // A member defined outside its class is named through it and held by it when the file defines the class.
        { kind: "method", qualified_name: "kitchen.Burner.Step", start_line: 31, end_line: 33, parent: "kitchen.Burner" },
        { kind: "method", qualified_name: "kitchen.Burner.~Burner", start_line: 35, end_line: 35, parent: "kitchen.Burner" },
        // A template's lines start at its `template` head ([temp.pre]).
        { kind: "function", qualified_name: "kitchen.Hottest", start_line: 37, end_line: 40, parent: "kitchen" },
        { kind: "function", qualified_name: "kitchen.Warm", start_line: 42, end_line: 42, parent: "kitchen" },
        { kind: "function", qualified_name: "kitchen.Cook", start_line: 44, end_line: 52, parent: "kitchen" },
        { kind: "function", qualified_name: "kitchen.Later", start_line: 54, end_line: 54, parent: "kitchen" },
        { kind: "function", qualified_name: "kitchen.Simmer", start_line: 55, end_line: 55, parent: "kitchen" },
        // An unnamed namespace adds no name ([namespace.unnamed]).
        { kind: "function", qualified_name: "kitchen.Secret", start_line: 58, end_line: 58, parent: "kitchen" },
        // A member of a class the file does not define is held by the file (CODE_GRAPH.md, "Node labels", edge case 3).
        { kind: "method", qualified_name: "Pot.Fill", start_line: 63, end_line: 63, parent: file },
        // A variable of the global namespace is a global variable.
        { kind: "global_variable", qualified_name: "counter", start_line: 65, end_line: 65, parent: file },
        // A nested namespace definition names each namespace it opens ([namespace.def]).
        { kind: "type", qualified_name: "kitchen.tools", start_line: 67, end_line: 70, parent: file },
        // A variable of a named namespace is a field of the namespace (CODE_GRAPH.md, "Node labels: cases").
        { kind: "field", qualified_name: "kitchen.tools.depth", start_line: 68, end_line: 68, parent: "kitchen.tools" },
        { kind: "function", qualified_name: "kitchen.tools.Sharpen", start_line: 69, end_line: 69, parent: "kitchen.tools" },
        // A macro that writes a function's head still makes a function: named by the name the parser reads.
        { kind: "function", qualified_name: "OVEN_TEST", start_line: 72, end_line: 74, parent: file },
      ];
      expect(got).toEqual(expect.arrayContaining(want));
      // No other node: no constructor or member with only a declaration (lines 11, 12, 13, 16, 19,
      // 20), and no using-declaration (line 22).
      expect(got).toHaveLength(want.length);
      const header = symbols(db, "a").filter((r) => r.path === "kitchen/stove.h");
      expect(header.map(({ kind, qualified_name }) => ({ kind, qualified_name }))).toEqual(
        expect.arrayContaining([
          { kind: "type", qualified_name: "kitchen" },
          { kind: "type", qualified_name: "kitchen.Part" },
          { kind: "method", qualified_name: "kitchen.Part.Wipe" },
        ]),
      );
      expect(header).toHaveLength(3);
      // A lambda is an unnamed function, held and owned by the function it is written in.
      const unnamed = symbols(db, "a").filter((r) => r.path === file && r.unnamed === 1);
      expect(unnamed.map(({ kind, qualified_name, start_line, parent }) => ({ kind, qualified_name, start_line, parent }))).toEqual([
        { kind: "function", qualified_name: "function at line 48", start_line: 48, parent: "kitchen.Cook" },
        { kind: "function", qualified_name: "callback of `sort`", start_line: 49, parent: "kitchen.Cook" },
      ]);
    } finally {
      db.close();
    }
  });

  test("a member is exported when it is public; a name of an unnamed namespace, and a static function, are not", async () => {
    const db = await built();
    try {
      const rows = symbols(db, "a").filter((r) => r.path === "kitchen/stove.cc");
      const of = (name: string) => rows.find((r) => r.qualified_name === name)!;
      expect([of("kitchen.Burner").exported, of("kitchen.Burner.Boost").exported, of("kitchen.Cook").exported]).toEqual([1, 1, 1]);
      // `private:` ([class.access.spec]), `static` ([basic.link] p3) and an unnamed namespace ([basic.link] p4).
      expect([of("kitchen.Burner.Light").exported, of("kitchen.Burner.Flame").exported, of("kitchen.Warm").exported, of("kitchen.Secret").exported]).toEqual([0, 0, 0, 0]);
    } finally {
      db.close();
    }
  });
});

describe("calls", () => {
  test("a call is placed at the name it calls, a construction with `new` at its type's; a cast is no call", async () => {
    const db = await built();
    try {
      const rows = calls(db, "a");
      const file = "kitchen/stove.cc";
      expect(callAt(rows, file, at(STOVE, "Burner(2)")).dst_name).toBe("Burner");
      expect(callAt(rows, file, at(STOVE, "Sharpen();")).dst_name).toBe("Sharpen");
      expect(callAt(rows, file, at(STOVE, "Boost();")).dst_name).toBe("Boost");
      // `static_cast<int>(2.0)` and `int(3)` are conversions to a built-in type, not calls ([expr.static.cast], [expr.type.conv]).
      expect(rows.filter((r) => r.line === 50)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a call belongs to the function it is written in; in a lambda, to the lambda; in a variable's value, to the variable", async () => {
    const db = await built();
    try {
      const rows = calls(db, "a");
      const file = "kitchen/stove.cc";
      expect(callAt(rows, file, at(STOVE, "Level() +")).src).toBe(`${file}:kitchen.Burner.Boost`);
      expect(callAt(rows, file, at(STOVE, "Warm();", 1)).src).toBe(`${file}:function at line 48`);
      expect(callAt(rows, file, at(STOVE, "sort(")).src).toBe(`${file}:kitchen.Cook`);
      expect(callAt(rows, file, at(STOVE, "Cook();", 1)).src).toBe(`${file}:counter`);
      expect(callAt(rows, file, at(STOVE, "Sharpen();")).src).toBe(`${file}:OVEN_TEST`);
    } finally {
      db.close();
    }
  });
});

describe("name-based resolution", () => {
  test("in a member function, a name the class declares as one member function resolves to that member's node ([class.member.lookup])", async () => {
    const db = await built();
    try {
      const rows = calls(db, "a");
      const file = "kitchen/stove.cc";
      const link = (needle: string, nth = 0) => {
        const r = callAt(rows, file, at(STOVE, needle, nth));
        return [r.call_state, r.dst, r.dst_line];
      };
      // A pure virtual function is the target of a call through its class.
      expect(link("Level() +")).toEqual(["resolved", `${file}:kitchen.Burner.Level`, 14]);
      // A member declared in the class and defined outside it: the definition.
      expect(link("Step()", 0)).toEqual(["resolved", `${file}:kitchen.Burner.Step`, 31]);
      // `this->m()` is the same lookup.
      expect(link("Boost();")).toEqual(["resolved", `${file}:kitchen.Burner.Boost`, 15]);
      // In a member defined outside its class, the class's scope is searched too ([basic.lookup.unqual] p8).
      expect(link("Level();")).toEqual(["resolved", `${file}:kitchen.Burner.Level`, 14]);
    } finally {
      db.close();
    }
  });

  test("in a member function, the class's own name and a member class's name are the class: a construction resolves to it", async () => {
    const db = await built();
    try {
      const rows = calls(db, "a");
      const file = "kitchen/stove.cc";
      const link = (needle: string) => {
        const r = callAt(rows, file, at(STOVE, needle));
        return [r.call_state, r.dst];
      };
      expect(link("Flame()")).toEqual(["resolved", `${file}:kitchen.Burner.Flame`]);
      expect(link("Burner(2)")).toEqual(["resolved", `${file}:kitchen.Burner`]);
    } finally {
      db.close();
    }
  });

  test("outside a class, `f()` with no arguments resolves when the file declares `f` before it and defines one `f` in the same namespace ([basic.lookup.unqual], [basic.lookup.argdep])", async () => {
    const db = await built();
    try {
      const rows = calls(db, "a");
      const file = "kitchen/stove.cc";
      const link = (needle: string, nth = 0) => {
        const r = callAt(rows, file, at(STOVE, needle, nth));
        return [r.call_state, r.dst];
      };
      expect(link("Warm();", 0)).toEqual(["resolved", `${file}:kitchen.Warm`]);
      // In a lambda of that function, the same lookup.
      expect(link("Warm();", 1)).toEqual(["resolved", `${file}:kitchen.Warm`]);
    } finally {
      db.close();
    }
  });

  test("what the rules cannot prove is unresolved, never guessed", async () => {
    const db = await built();
    try {
      const rows = calls(db, "a");
      const file = "kitchen/stove.cc";
      const state = (needle: string, nth = 0) => {
        const r = callAt(rows, file, at(STOVE, needle, nth));
        return [r.call_state, r.dst];
      };
      const unresolved = ["unresolved", null];
      // Overloads: the arguments' types choose ([over.match]).
      expect(state("Twice(1)")).toEqual(unresolved);
      // A using-declaration brings a base's members in ([namespace.udecl]); a name the class does not declare is a base's, in another file.
      expect(state("Reset()")).toEqual(unresolved);
      expect(state("Wipe()")).toEqual(unresolved);
      // A call through a value.
      expect(state("front()")).toEqual(unresolved);
      // Declared only after the call, so lookup there finds another declaration.
      expect(state("Later()")).toEqual(unresolved);
      // With arguments, argument-dependent lookup searches other namespaces too ([basic.lookup.argdep]).
      expect(state("Simmer(2)")).toEqual(unresolved);
      // A local variable, a qualified name and a library's function.
      expect(state("stir(1)")).toEqual(unresolved);
      expect(state("Cook();", 1)).toEqual(unresolved);
      expect(state("Sharpen();")).toEqual(unresolved);
      expect(state("sort(")).toEqual(unresolved);
      // In a member of a class the file does not define, the class's members are not in the file.
      expect(state("Cook();", 0)).toEqual(unresolved);
    } finally {
      db.close();
    }
  });
});

// A function whose head a macro's parentheses wrap, its body after them. The macros are defined in a
// header the file does not show.
const HEDGE = lines(
  '#include "hedge.h"', //                  1
  "", //                                    2
  "QUIET(static int trim(int n)) {", //     3
  "  return n - 1;", //                     4
  "}", //                                   5
  "", //                                    6
  "namespace garden {", //                  7
  "SHARED(int prune(int n)) {", //          8
  "  return trim(n);", //                   9
  "}", //                                   10
  "}", //                                   11
);

describe("a function a macro wraps", () => {
  test("a body after a macro's parentheses, with no return type before them, is the body of the function they declare ([dcl.fct.def.general]): the function is a node, and its calls are its own", async () => {
    const db = await built({ "garden/hedge.cc": HEDGE });
    try {
      const file = "garden/hedge.cc";
      const rows = symbols(db, "a").filter((r) => r.path === file);
      expect(rows.map(({ kind, qualified_name, start_line, end_line, parent }) => ({ kind, qualified_name, start_line, end_line, parent }))).toEqual(
        expect.arrayContaining([
          { kind: "function", qualified_name: "trim", start_line: 3, end_line: 5, parent: file },
          { kind: "type", qualified_name: "garden", start_line: 7, end_line: 11, parent: file },
          { kind: "function", qualified_name: "garden.prune", start_line: 8, end_line: 10, parent: "garden" },
        ]),
      );
      expect(rows).toHaveLength(3);
      expect(callAt(calls(db, "a"), file, at(HEDGE, "trim(n)")).src).toBe(`${file}:garden.prune`);
    } finally {
      db.close();
    }
  });
});

// A member class with a macro in its head, and functions with a macro after their declarator, as an
// annotation macro writes it. The macros are defined in a header the file does not show.
const SHED = lines(
  "namespace garden {", //                       1
  "class Shed {", //                             2
  " public:", //                                 3
  "  class TOOLS_API Rack {", //                  4
  "   public:", //                               5
  "    virtual ~Rack();", //                     6
  "    virtual void Hang(const char* tool) = 0;", // 7
  "  };", //                                     8
  "  int Count(int n) const", //                 9
  "      GUARDED_BY_LOCK(lock_) {", //           10
  "    return n;", //                            11
  "  }", //                                      12
  "};", //                                       13
  "int Total(int n) HOLDS(lock) {", //           14
  "  return n;", //                              15
  "}", //                                        16
  "}", //                                        17
);

describe("macros around a head", () => {
  test("a member class's head has one class name too; a word after a function's declarator and before its body is no function of its own ([class.pre], [dcl.fct.def.general])", async () => {
    const db = await built({ "garden/shed.cc": SHED });
    try {
      const file = "garden/shed.cc";
      const rows = symbols(db, "a").filter((r) => r.path === file);
      expect(rows.map(({ kind, qualified_name, start_line, end_line, parent }) => ({ kind, qualified_name, start_line, end_line, parent }))).toEqual(
        expect.arrayContaining([
          { kind: "type", qualified_name: "garden", start_line: 1, end_line: 17, parent: file },
          { kind: "type", qualified_name: "garden.Shed", start_line: 2, end_line: 13, parent: "garden" },
          { kind: "type", qualified_name: "garden.Shed.Rack", start_line: 4, end_line: 8, parent: "garden.Shed" },
          { kind: "method", qualified_name: "garden.Shed.Rack.Hang", start_line: 7, end_line: 7, parent: "garden.Shed.Rack" },
          { kind: "method", qualified_name: "garden.Shed.Count", start_line: 9, end_line: 12, parent: "garden.Shed" },
          { kind: "function", qualified_name: "garden.Total", start_line: 14, end_line: 16, parent: "garden" },
        ]),
      );
      expect(rows).toHaveLength(6);
    } finally {
      db.close();
    }
  });
});

// `new T*[n]` and `new T*()` make pointers to T, and a pointer has no constructor ([expr.new]: the
// object made is of the new-type-id's type, here a pointer); `new T[n]` and `new T()` make T's, so
// they are constructions of T.
const PANTRY = lines(
  "namespace pantry {", //                                     1
  "class Jar {", //                                            2
  " public:", //                                               3
  "  Jar() {}", //                                             4
  "  Jar** Shelf(int n) { return new Jar*[n]; }", //           5
  "  Jar** Slot() { return new Jar*(); }", //                  6
  "  Jar* Row(int n) { return new Jar[n]; }", //               7
  "  Jar* One() { return new Jar(); }", //                     8
  "};", //                                                     9
  "}  // namespace pantry", //                                 10
);

describe("a new pointer", () => {
  test("`new T*[n]` and `new T*()` make pointers, which have no constructor: no call; `new T[n]` and `new T()` construct T ([expr.new])", async () => {
    const db = await built({ "pantry/jar.cc": PANTRY });
    try {
      const rows = calls(db, "a").filter((r) => r.src.startsWith("pantry/jar.cc:"));
      expect(rows.filter((r) => r.line === 5 || r.line === 6)).toEqual([]);
      expect(rows.filter((r) => r.line === 7 || r.line === 8).map(({ line, dst_name, dst }) => ({ line, dst_name, dst }))).toEqual([
        { line: 7, dst_name: "Jar", dst: "pantry/jar.cc:pantry.Jar" },
        { line: 8, dst_name: "Jar", dst: "pantry/jar.cc:pantry.Jar" },
      ]);
    } finally {
      db.close();
    }
  });
});

// Constructions no call expression writes. Two headers each have a `Lid`, so a bare `Lid` is unproven.
const LIDS = { "attic/a.hpp": "namespace a { class Lid { public: Lid(); Lid(int n); }; }\n", "attic/b.hpp": "namespace b { class Lid { public: Lid(); }; }\n" };
const TRUNK = lines(
  '#include "a.hpp"', //                                       1
  '#include "b.hpp"', //                                       2
  "enum Wood { OAK };", //                                     3
  "class Box { public: Box(); Box(int n); };", //              4
  "void Made(int n) {", //                                     5
  "  Box one(3);", //                                          6
  "  Box two, three;", //                                      7
  "  Box four(n);", //                                         8
  "  a::Lid five{5};", //                                      9
  "}", //                                                      10
  "void Unproven() {", //                                      11
  "  using namespace a;", //                                   12
  "  using namespace b;", //                                   13
  "  Lid lid;", //                                             14
  "  Box six(somewhere);", //                                  15
  "}", //                                                      16
  "void Nothing(Box& given) {", //                             17
  "  Box seven();", //                                         18
  "  Box eight(Wood);", //                                     19
  "  Box* nine = &given;", //                                  20
  "  Box& ten = given;", //                                    21
  "  Wood eleven = OAK;", //                                   22
  "  int twelve(3);", //                                       23
  "}", //                                                      24
  "template <typename T> void Any() { T a(3); Box b(3); }", // 25
);

describe("a construction no call expression writes", () => {
  test("a definition of an object is a call placed at its type's name, resolved where the name is proven a class ([dcl.init]); a function's declaration, a pointer, a reference, an enumeration, a scalar and a template's code give none", async () => {
    const db = await built({ ...LIDS, "attic/trunk.cc": TRUNK });
    try {
      const rows = calls(db, "a").filter((r) => r.src.startsWith("attic/trunk.cc:"));
      expect(rows.map(({ line, pos, call_state, dst }) => ({ line, pos, call_state, dst }))).toEqual([
        { line: 6, pos: at(TRUNK, "Box one"), call_state: "resolved", dst: "attic/trunk.cc:Box" },
        { line: 7, pos: at(TRUNK, "Box two"), call_state: "resolved", dst: "attic/trunk.cc:Box" },
        { line: 8, pos: at(TRUNK, "Box four"), call_state: "resolved", dst: "attic/trunk.cc:Box" },
        { line: 9, pos: at(TRUNK, "Lid five"), call_state: "resolved", dst: "attic/a.hpp:a.Lid" },
        { line: 14, pos: at(TRUNK, "Lid lid"), call_state: "unresolved", dst: null },
      ]);
    } finally {
      db.close();
    }
  });
});

// A constructor's initializer that names its own class runs another constructor of it
// ([class.base.init] p6): the name is the class's, whatever a template's arguments are.
const VAT = lines(
  "class Vat {", //                                    1
  "  Vat() : Vat(1) {}", //                            2
  "  Vat(int n) : size_(n) {}", //                     3
  "  Vat(const char* s);", //                          4
  "  int size_;", //                                   5
  "  struct Tap {", //                                 6
  "    Tap() : Tap(2) {}", //                          7
  "    Tap(int n) : turns(n) {}", //                   8
  "    int turns;", //                                 9
  "  };", //                                           10
  "};", //                                             11
  "template <typename T> class Keg {", //              12
  "  Keg() : Keg(3) {}", //                            13
  "  Keg(int n) : vat_(n), size_(n) {}", //            14
  "  Vat vat_;", //                                    15
  "  int size_;", //                                   16
  "};", //                                             17
  "Vat::Vat(const char* s) : Vat(4) {}", //            18
);

describe("a constructor that runs another of its class", () => {
  test("its call goes to the class, in a plain, a nested and a template class, though the class declares several constructors ([class.base.init] p6)", async () => {
    const db = await built({ "cellar/vat.cc": VAT });
    try {
      expect(calls(db, "a").map(({ src, line, call_state, dst }) => ({ src, line, call_state, dst }))).toEqual([
        { src: "cellar/vat.cc:Vat.Vat", line: 2, call_state: "resolved", dst: "cellar/vat.cc:Vat" },
        { src: "cellar/vat.cc:Vat.Tap.Tap", line: 7, call_state: "resolved", dst: "cellar/vat.cc:Vat.Tap" },
        { src: "cellar/vat.cc:Keg.Keg", line: 13, call_state: "resolved", dst: "cellar/vat.cc:Keg" },
        { src: "cellar/vat.cc:Vat.Vat", line: 18, call_state: "resolved", dst: "cellar/vat.cc:Vat" },
      ]);
    } finally {
      db.close();
    }
  });
});

const JAR = lines(
  "namespace larder {", //                             1
  "struct Jar { int size; };", //                      2
  "template <typename T> struct Lid { T* of; };", //   3
  "struct Tin { int size; };", //                      4
  "int Tin();", //                                     5
  "enum Salt { FINE };", //                            6
  "Jar Empty() { return Jar(); }", //                  7
  "int Others() {", //                                 8
  "  Lid();", //                                       9
  "  Tin();", //                                       10
  "  Salt();", //                                      11
  "  return Late();", //                               12
  "}", //                                              13
  "struct Late { };", //                               14
  "}", //                                              15
);

test("outside a class, `T()` resolves to the class `T` the namespace has before the call; a template, a name a function has too, an enumeration and a later class do not ([expr.type.conv])", async () => {
  const db = await built({ "larder/jar.cc": JAR });
  try {
    expect(calls(db, "a").map(({ line, call_state, dst }) => ({ line, call_state, dst }))).toEqual([
      { line: 7, call_state: "resolved", dst: "larder/jar.cc:larder.Jar" },
      ...[9, 10, 11, 12].map((line) => ({ line, call_state: "unresolved", dst: null })),
    ]);
  } finally {
    db.close();
  }
});

// A lambda bound to a global variable is the function of that name, as in every language: the
// variable `Steep` holds the closure and nothing else, so its lines are the function's. A lambda
// elsewhere stays an unnamed function.
const KETTLE = lines(
  "int Pour(int n) { return n; }", //                           1
  "auto Steep = [](int n) {", //                               2
  "  return Pour(n);", //                                      3
  "};", //                                                     4
  "static auto Boil = [] { return Pour(1); };", //             5
  "int Brew() {", //                                           6
  "  auto cup = [] { return 2; };", //                         7
  "  return Steep(2) + Boil() + cup();", //                    8
  "}", //                                                      9
);

describe("a lambda bound to a global variable", () => {
  test("`auto f = [] {…}` at the top level is the function `f`, its calls are `f`'s; a lambda in a function stays unnamed", async () => {
    const db = await built({ "tea/kettle.cc": KETTLE });
    try {
      const rows = symbols(db, "a").filter((r) => r.path === "tea/kettle.cc");
      expect(rows.map(({ kind, qualified_name, start_line, end_line, unnamed, exported }) => ({ kind, qualified_name, start_line, end_line, unnamed, exported }))).toEqual(
        expect.arrayContaining([
          { kind: "function", qualified_name: "Steep", start_line: 2, end_line: 4, unnamed: 0, exported: 1 },
          { kind: "function", qualified_name: "Boil", start_line: 5, end_line: 5, unnamed: 0, exported: 0 },
          { kind: "function", qualified_name: "function at line 7", start_line: 7, end_line: 7, unnamed: 1, exported: 0 },
        ]),
      );
      expect(rows).toHaveLength(5);
      const all = calls(db, "a");
      expect(callAt(all, "tea/kettle.cc", at(KETTLE, "Pour(n)")).src).toBe("tea/kettle.cc:Steep");
      expect(callAt(all, "tea/kettle.cc", at(KETTLE, "Pour(1)")).src).toBe("tea/kettle.cc:Boil");
    } finally {
      db.close();
    }
  });
});

// The function is the whole declaration, so it starts at the declaration's first word, not at the
// lambda's `[` (CODE_GRAPH.md, "Node labels: cases", trustmybot/tmb#321).
const SPOON = lines(
  "int Stir(int n) { return n; }", //                          1
  "static auto Whisk =", //                                    2
  "    [] { return Stir(1); };", //                            3
  "auto Fold =", //                                            4
  "    [](int n) {", //                                        5
  "      return Stir(n);", //                                  6
  "    };", //                                                 7
);

describe("a lambda bound to a global variable on another line", () => {
  test("the function `f` of `auto f =` with its lambda on the next line starts at the declaration", async () => {
    const db = await built({ "tea/spoon.cc": SPOON });
    try {
      const rows = symbols(db, "a").filter((r) => r.path === "tea/spoon.cc" && r.kind === "function");
      expect(rows.map(({ qualified_name, start_line, end_line, unnamed }) => ({ qualified_name, start_line, end_line, unnamed }))).toEqual([
        { qualified_name: "Stir", start_line: 1, end_line: 1, unnamed: 0 },
        { qualified_name: "Whisk", start_line: 2, end_line: 3, unnamed: 0 },
        { qualified_name: "Fold", start_line: 4, end_line: 7, unnamed: 0 },
      ]);
    } finally {
      db.close();
    }
  });
});

// A conditional directive is processed before the code is parsed ([cpp.pre], [cpp.cond]): the
// compiler reads one group of each conditional, and the directive may stand between any two tokens,
// here inside a constructor's member initializer list. Name-based resolution reads the constructor with the
// conditional's first group, and the members after it are read as they are.
const LADDER = lines(
  "namespace orchard {", //                             1
  "class Ladder {", //                                  2
  " public:", //                                        3
  "  explicit Ladder(int rungs)", //                    4
  "      :", //                                        5
  "#if defined(SAFETY_CHECKS)", //                      6
  "        checked_(true),", //                         7
  "#else", //                                           8
  "        checked_(false),", //                        9
  "#endif", //                                          10
  "        rungs_(rungs), height_(rungs * 2) {}", //    11
  "  int Rungs() const { return rungs_; }", //          12
  "  int Height() const { return Climb(height_); }", // 13
  "  int Climb(int h) const;", //                       14
  "", //                                                15
  " private:", //                                       16
  "  int rungs_;", //                                   17
  "  bool checked_;", //                                18
  "  int height_;", //                                  19
  "};", //                                              20
  "", //                                                21
  "int Ladder::Climb(int h) const { return h; }", //    22
  "}  // namespace orchard", //                         23
);

describe("a conditional inside a construct", () => {
  test("a member initializer list a conditional cuts is read with the conditional's first group ([cpp.cond]); the members after it are nodes of the class, and their calls resolve", async () => {
    const db = await built({ "orchard/ladder.cc": LADDER });
    try {
      const file = "orchard/ladder.cc";
      const rows = symbols(db, "a").filter((r) => r.path === file);
      expect(rows.map(({ kind, qualified_name, start_line, end_line, parent }) => ({ kind, qualified_name, start_line, end_line, parent }))).toEqual(
        expect.arrayContaining([
          { kind: "type", qualified_name: "orchard", start_line: 1, end_line: 23, parent: file },
          { kind: "type", qualified_name: "orchard.Ladder", start_line: 2, end_line: 20, parent: "orchard" },
          { kind: "method", qualified_name: "orchard.Ladder.Ladder", start_line: 4, end_line: 11, parent: "orchard.Ladder" },
          { kind: "method", qualified_name: "orchard.Ladder.Rungs", start_line: 12, end_line: 12, parent: "orchard.Ladder" },
          { kind: "method", qualified_name: "orchard.Ladder.Height", start_line: 13, end_line: 13, parent: "orchard.Ladder" },
          { kind: "method", qualified_name: "orchard.Ladder.Climb", start_line: 22, end_line: 22, parent: "orchard.Ladder" },
          { kind: "field", qualified_name: "orchard.Ladder.rungs_", start_line: 17, end_line: 17, parent: "orchard.Ladder" },
          { kind: "field", qualified_name: "orchard.Ladder.checked_", start_line: 18, end_line: 18, parent: "orchard.Ladder" },
          { kind: "field", qualified_name: "orchard.Ladder.height_", start_line: 19, end_line: 19, parent: "orchard.Ladder" },
        ]),
      );
      expect(rows).toHaveLength(9);
      const r = callAt(calls(db, "a"), file, at(LADDER, "Climb(height_)"));
      expect([r.src, r.call_state, r.dst]).toEqual([`${file}:orchard.Ladder.Height`, "resolved", `${file}:orchard.Ladder.Climb`]);
    } finally {
      db.close();
    }
  });
});

describe("a macro takes no name and no owner from a declaration", () => {
  // Each form is written on the lines given and on one line: a line break says nothing in C++.
  const FORMS: { form: string; directives?: string; lines: string[]; nodes: [string, string, string][] }[] = [
    {
      form: "a prototype with a macro before a qualified return type makes no member",
      lines: ["namespace lib {", "EXPORT", "ns::Thing", "make();", "int after;", "}"],
      nodes: [["type", "lib", "FILE"], ["field", "lib.after", "lib"]],
    },
    {
      form: "a macro before a qualified return type: the function is the namespace's, not the type's",
      lines: ["namespace lib {", "EXPORT", "ns::Thing", "make() { return {}; }", "}"],
      nodes: [["type", "lib", "FILE"], ["function", "lib.make", "lib"]],
    },
    {
      form: "a macro between the type and the name is no scope",
      lines: ["LRESULT", "WINAPI", "proc(int a)", "{ return a; }"],
      nodes: [["function", "proc", "FILE"]],
    },
    {
      form: "the macro before a name never names the function",
      lines: ["namespace lib {", "static int", "CALLCONV", "run(int a)", "{ return a; }", "}"],
      nodes: [["type", "lib", "FILE"], ["function", "lib.run", "lib"]],
    },
    {
      form: "a class with an export macro and a base keeps its namespace, and so does every class after it",
      lines: [
        "namespace testing {", "class EXPORT Failure : public Base {", "public:", "explicit Failure(int a);", "};",
        "class EXPORT Listeners {", "public:", "Listeners() {}", "};",
        "class EXPORT Unit {", "private:", "Unit() {}", "};", "}",
      ],
      nodes: [
        ["type", "testing", "FILE"], ["type", "testing.Failure", "testing"],
        ["type", "testing.Listeners", "testing"], ["method", "testing.Listeners.Listeners", "testing.Listeners"],
        ["type", "testing.Unit", "testing"], ["method", "testing.Unit.Unit", "testing.Unit"],
      ],
    },
    {
      form: "a macro after a class's name leaves the name to the class its constructor names",
      lines: ["namespace lib {", "class Session FINAL : public Base {", "public:", "Session() {}", "};", "}"],
      nodes: [["type", "lib", "FILE"], ["type", "lib.Session", "lib"], ["method", "lib.Session.Session", "lib.Session"]],
    },
    {
      form: "a macro before `namespace` leaves the namespace its members",
      lines: ["NS_BEGIN", "namespace lib {", "NS_BEGIN", "namespace inner {", "class Box {", "public:", "Box() {}", "};", "}", "}"],
      nodes: [
        ["type", "lib", "FILE"], ["type", "lib.inner", "lib"],
        ["type", "lib.inner.Box", "lib.inner"], ["method", "lib.inner.Box.Box", "lib.inner.Box"],
      ],
    },
    {
      form: "a macro alone before the `}` of a class leaves the scopes around it their end",
      lines: [
        "namespace lib {", "class Box {", "public:", "void Open(int* os) {}", "NO_COPY(Box)", "};",
        "class Lid {", "public:", "void Shut() {}", "WARNINGS_POP", "};", "}",
        "namespace other {", "Names All(const Box& b) { return 1; }", "}",
      ],
      nodes: [
        ["type", "lib", "FILE"], ["type", "lib.Box", "lib"], ["method", "lib.Box.Open", "lib.Box"],
        ["type", "lib.Lid", "lib"], ["method", "lib.Lid.Shut", "lib.Lid"],
        ["type", "other", "FILE"], ["function", "other.All", "other"],
      ],
    },
    {
      form: "macros alone in a class, which the parser reads as a field, leave the functions after it their owner",
      lines: ["struct Tty {", "HANDLE_FIELDS", "STREAM_FIELDS", "};", "EXPORT int mode(Tty* tty);", "extern \"C++\" {", "inline int set() { return 1; }", "}"],
      nodes: [["type", "Tty", "FILE"], ["function", "set", "FILE"]],
    },
    {
      form: "a macro before a class's first field leaves the grammar's name where nothing proves another, and the fields after it theirs",
      lines: ["struct Poll {", "HANDLE_FIELDS", "poll_cb cb;", "int count;", "PRIVATE_FIELDS", "};", "struct Pipe {", "HANDLE_FIELDS", "STREAM_FIELDS", "int ipc;", "PRIVATE_FIELDS", "};"],
      nodes: [["type", "Poll", "FILE"], ["field", "Poll.poll_cb", "Poll"], ["field", "Poll.count", "Poll"], ["type", "Pipe", "FILE"], ["field", "Pipe.ipc", "Pipe"]],
    },
    {
      form: "a macro's call after a field leaves the field its name",
      lines: ["class Store {", "Cond done_ GUARDED_BY(mu_);", "int size_;", "};"],
      nodes: [["type", "Store", "FILE"], ["field", "Store.done_", "Store"], ["field", "Store.size_", "Store"]],
    },
    {
      form: "a macro before a constructor with an initializer list is no type of it",
      lines: [
        "namespace lib {", "class Box {", "public:", "NOINLINE Box(Box&& b) noexcept(is_nothrow<A>::value)",
        ": set_(f() ? b.g() : Common{tag{}}, b.h()) {}", "void Open() {}", "};", "}",
      ],
      nodes: [["type", "lib", "FILE"], ["type", "lib.Box", "lib"], ["method", "lib.Box.Box", "lib.Box"], ["method", "lib.Box.Open", "lib.Box"]],
    },
    {
      form: "calls of macros alone in a namespace, with an operator as argument and no `;`, leave it whole",
      lines: ["namespace lib {", "COMPARE(NE, !=)", "COMPARE(LE, <=)", "EXPORT Result same(int a);", "class Box {", "public:", "Box() {}", "};", "}"],
      nodes: [["type", "lib", "FILE"], ["type", "lib.Box", "lib"], ["method", "lib.Box.Box", "lib.Box"]],
    },
    {
      form: "a macro's call before a constructor with an initializer list leaves the class whole",
      lines: [
        "namespace lib {", "class Box : public Base {", "public:", "DEFAULTS(Box, Base, Check)", "DEPRECATED(\"no\")",
        "Box(Obj *p, bool b)", ": Base(b ? Base(p, A{}) : Base(p, B{})) {}", "void Open() {}", "};", "}",
      ],
      nodes: [["type", "lib", "FILE"], ["type", "lib.Box", "lib"], ["method", "lib.Box.Box", "lib.Box"], ["method", "lib.Box.Open", "lib.Box"]],
    },
    {
      form: "a macro's call between a constructor and its initializer list takes nothing from it",
      lines: [
        "class SCOPED Lock {", "public:", "explicit Lock(Mutex* mu) ACQUIRES(mu)", ": mu_(mu) {}",
        "Lock(Mutex* mu, int n) ACQUIRES(mu)", ": mu_(mu) {}", "~Lock() RELEASES() {}",
        "virtual void Drop(const Mutex* mu) const", "EXCLUDES(mu) = 0;", "};",
      ],
      nodes: [
        ["type", "Lock", "FILE"], ["method", "Lock.Lock", "Lock"], ["method", "Lock.Lock", "Lock"], ["method", "Lock.~Lock", "Lock"],
        ["method", "Lock.Drop", "Lock"],
      ],
    },
    {
      form: "a macro in explicit instantiations leaves the function after them its name",
      lines: [
        "namespace lib {", "extern template EXPORT void to(Buf<char>&, View,", "typename Args<>::type,", "Ref);",
        "extern template EXPORT auto sep<char>(Ref)", "-> Result<char>;",
        "extern template EXPORT auto sep<wchar_t>(Ref)", "-> Result<wchar_t>;",
        "extern template EXPORT auto point(Ref) -> wchar_t;",
        "extern template EXPORT auto point(Ref) -> char;", "END_EXPORT",
        "template <typename T, typename Char, type TYPE>", "template <typename Context>",
        "CONSTEXPR INLINE auto Native<T, Char, TYPE>::format(", "const T& val, Context& ctx) const -> decltype(ctx.out()) { return 1; }", "}",
      ],
      nodes: [["type", "lib", "FILE"], ["method", "lib.Native.format", "FILE"]],
    },
    {
      form: "a template head the parser closes too early leaves the member after it its name",
      lines: [
        "namespace lib {", "class Opt {", "public:", "template <typename U = T, int&...,",
        "typename = typename std::enable_if<all<no<std::is_same<Opt<T>, typename std::decay<U>::type> >,",
        "no<all<std::is_scalar<T>, std::is_same<T, typename std::decay<U>::type> > >,",
        "std::is_constructible<T, U>, std::is_assignable<T&, U> >::value>::type>",
        "Opt& operator=(U&& v) { return *this; }", "};", "}",
      ],
      nodes: [["type", "lib", "FILE"], ["type", "lib.Opt", "lib"], ["method", "lib.Opt.operator=", "lib.Opt"]],
    },
    {
      form: "a macro before `template` in a text the parser skips leaves the class its name",
      lines: [
        "BEGIN_EXPORT", "namespace lib {", "template <typename T> struct Is : bool_constant<true> {};",
        "EXPORT template <typename T> class View {", "public:", "constexpr View(const T* s) noexcept : s_(s) {}",
        "FORCE constexpr NOINLINE View(const T* s, int n) : s_(s) {}", "void Open() {}", "};", "}",
      ],
      nodes: [
        ["type", "lib", "FILE"], ["type", "lib.Is", "lib"], ["type", "lib.View", "lib"], ["method", "lib.View.View", "lib.View"],
        ["method", "lib.View.View", "lib.View"], ["method", "lib.View.Open", "lib.View"],
      ],
    },
    ...["class Session FINAL", "class API Session"].flatMap((head) => {
      const named = (name: string, method = "run"): [string, string, string][] => [["type", name, "FILE"], ["method", `${name}.${method}`, name]];
      // With no proof the class is the last word, as the grammar reads it.
      const last = head.split(" ").at(-1) ?? "";
      const open = `${head} : public Base {`;
      return [
        { form: `${head}: a destructor proves the class`, lines: [open, "public:", "~Session() {}", "};"], nodes: named("Session", "~Session") },
        {
          form: `${head}: a constructor proves the class, with no base`,
          lines: [`${head} {`, "public:", "Session(int a);", "void run() {}", "};"],
          nodes: named("Session"),
        },
        { form: `${head}: a #define proves the macro`, directives: "#define FINAL final\n#define API\n", lines: [open, "void run() {}", "};"], nodes: named("Session") },
        {
          form: `${head}: a word two classes of a namespace share is the name of neither`,
          lines: ["namespace lib {", open, "void run() {}", "};", `${head.replace("Session", "Store")} : public Base {`, "void run() {}", "};", "}"],
          nodes: [
            ["type", "lib", "FILE"], ["type", "lib.Session", "lib"], ["method", "lib.Session.run", "lib.Session"],
            ["type", "lib.Store", "lib"], ["method", "lib.Store.run", "lib.Store"],
          ] as [string, string, string][],
        },
        {
          form: `${head}: a use as a type proves the class`,
          lines: [open, "void run() {}", "};", "int use(const Session& s)", "{ return 1; }"],
          nodes: [...named("Session"), ["function", "use", "FILE"]] as [string, string, string][],
        },
        { form: `${head}: with no proof the class is the word the grammar gives`, lines: [`${head} {`, "void run() {}", "};"], nodes: named(last) },
      ];
    }),
    {
      form: "a macro before a conversion operator leaves it its name, and an allocation function its type",
      lines: ["struct Box {", "INLINE", "operator Id() const", "{ return id; }", "Ptr", "operator new(Size n)", "{ return get(n); }", "};"],
      nodes: [["type", "Box", "FILE"], ["method", "Box.operator Id", "Box"], ["method", "Box.operator new", "Box"]],
    },
    {
      form: "a macro's call with its `;` is no function around what follows it",
      lines: ["FLAG(int64_t, one, 4L);", "struct Udt {", "}", "int run(int a) {", "return a;", "}"],
      nodes: [["type", "Udt", "FILE"]],
    },
    {
      form: "a class whose declaration the parser cannot finish keeps its node",
      lines: ["class EXPORT Session : public Base", "{", "Session( Data *data = NULL );", "private:", "};", "{", "protected:", "};"],
      nodes: [["type", "Session", "FILE"]],
    },
    {
      form: "a macro before a built-in return type leaves a member defined outside its class its owner",
      lines: ["struct Box {", "void open(int a);", "};", "EXPORT", "void", "Box::open(int a)", "{ use(a); }"],
      nodes: [["type", "Box", "FILE"], ["method", "Box.open", "Box"]],
    },
    {
      form: "a macro whose blank would lose a namespace stays, so that each namespace keeps its members",
      lines: [
        "namespace lib {", "COMPARE(NE, !=)", "Cup() {}", "COMPARE(NE, !=)", "enum Mode { A, B };", "}",
        "namespace other {", "int after() { return 1; }", "}",
      ],
      nodes: [["type", "lib", "FILE"], ["type", "lib.Mode", "lib"], ["type", "other", "FILE"], ["function", "other.after", "other"]],
    },
  ];
  // A directive needs its own line, so here only the class's head is on one line and on several.
  for (const [layout, separator] of [["one line", " "], ["several lines", "\n"]] as const) {
    test(`a class with an export macro and a base under a condition leaves the classes after it their namespace, its head on ${layout}`, async () => {
      const file = "testing/unit.h";
      const text = lines(
        "namespace testing {",
        "#if HAS_EXCEPTIONS",
        ["class EXPORT Failure", ": public internal::Base {"].join(separator),
        " public:",
        "  explicit Failure(const Result& result)",
        "      : Base(result) {}",
        "};",
        "#endif",
        "class Listener {",
        " public:",
        "  virtual ~Listener() = default;",
        "  virtual void OnStart(const Unit& unit) = 0;",
        "};",
        "class EXPORT Listeners {",
        " public:",
        "  Listeners() {}",
        "};",
        "class EXPORT Unit {",
        "  Unit() {}",
        "};",
        "}",
      );
      const db = await built({ [file]: text });
      try {
        const owner = (name: string) => symbols(db, "a").find((r) => r.path === file && r.qualified_name === name)?.parent;
        const names = ["testing.Failure", "testing.Listeners", "testing.Listeners.Listeners", "testing.Unit", "testing.Unit.Unit"];
        expect(names.map(owner)).toEqual(["testing", "testing", "testing.Listeners", "testing", "testing.Unit"]);
      } finally {
        db.close();
      }
    });
  }

  for (const { form, directives = "", lines, nodes } of FORMS) {
    test(form, async () => {
      for (const separator of ["\n", " "]) {
        const file = "lib/forms.cc";
        const db = await built({ [file]: `${directives}${lines.join(separator)}\n` });
        try {
          const rows = symbols(db, "a").filter((r) => r.path === file && r.kind !== "file");
          const got = rows.map((r): [string, string, string] => [r.kind, r.qualified_name, r.parent ?? ""]);
          const wanted = nodes.map(([kind, name, parent]) => [kind, name, parent === "FILE" ? file : parent]);
          expect(got.map((row) => row.join(" ")).sort()).toEqual(wanted.map((row) => row.join(" ")).sort());
        } finally {
          db.close();
        }
      }
    });
  }
});

describe("a file's corrected parse answers no worse than its first one", () => {
  // Each text has its own lines: a directive needs one.
  const TEXTS: { form: string; text: string; nodes: string[] }[] = [
    {
      form: "a constructor whose initializer list a conditional splits keeps its name",
      text: lines(
        "class Window : public Base {",
        "public:",
        "  Window(Parent *parent, int style)",
        "#if USE_POPUP",
        "    : Base(parent, style | 1)",
        "#else",
        "    : Base(parent, 0, 2, style)",
        "#endif",
        "    , parent_(parent)",
        "  {",
        "    shown_ = 0;",
        "  }",
        "  void hide() { shown_ = 1; }",
        "};",
      ),
      nodes: ["type Window", "method Window.Window", "method Window.hide"],
    },
    {
      form: "a conversion function defined outside its class keeps its node where the parser finds an error in its body",
      text: lines(
        "Box::operator int() const {",
        "  return b.operator int() + 1;",
        "}",
        "Box::operator const char*() const {",
        "  return s.operator T();",
        "}",
      ),
      nodes: ["method Box.operator int", "method Box.operator char"],
    },
    {
      form: "a class whose corrected parse would stand in the function of a later member keeps its first parse, and each function its node",
      text: lines(
        "template <class T>",
        "class EXPORT Store",
        "  : public Base<Store<T>, T>",
        "{",
        "  int Kind() const { return 1; }",
        "  void Each(Id at, Id end) EXPECTS(0 <= at && at < Size()) EXPECTS(at <= end && end < Size())",
        "  { for (Id i = at; i < end; ++i) { use(i); } }",
        "  bool IsPlain() const { return true; }",
        "  Store(const Store&) = delete;",
        "};",
      ),
      nodes: ["function Kind", "function IsPlain", "function Store"],
    },
    {
      form: "the macros around what the corrected parse would lose stay, and a class elsewhere in the file is corrected",
      text: lines(
        "namespace lib {",
        "COMPARE(NE, !=)",
        "Cup() {}",
        "COMPARE(NE, !=)",
        "int count = 1;",
        "int after() { return 1; }",
        "}",
        "class EXPORT Box : public Base {",
        "public:",
        "  Box() {}",
        "};",
      ),
      nodes: ["type lib", "field lib.count", "function lib.after", "type Box", "method Box.Box"],
    },
  ];
  for (const { form, text, nodes } of TEXTS) {
    test(form, async () => {
      const file = "lib/forms.cc";
      const db = await built({ [file]: text });
      try {
        const rows = symbols(db, "a").filter((r) => r.path === file && r.kind !== "file");
        expect(rows.map((r) => `${r.kind} ${r.qualified_name}`).sort()).toEqual([...nodes].sort());
      } finally {
        db.close();
      }
    });
  }
});
