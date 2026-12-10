// C in the code graph (trustmybot/tmb#355), read by its tree-sitter grammar: the nodes the page's
// "Node labels" gives C, the place and owner of each call ("The three states of a call site", "Name-based and type-based resolution"), and the edges name-based resolution's built-in rules prove ("Edges on proof"). Each expectation is
// read off the page and the C standard (ISO/IEC 9899:2011), call by call, not off the graph's output.
// It also holds which language a `.h` file is read as. The fixtures are small programs of their own.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

let project: string;

/** Commits the files with the record ignored, as the first commit, and returns it. */
function commit(files: Record<string, string>): string {
  return commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files });
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-c-")));
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const SHELF = lines(
  "/* A shelf of jars. */", //                                  1
  "#include <stdio.h>", //                                      2
  '#include "shelf.h"', //                                      3
  "", //                                                        4
  "#define LABEL(x) label_of(x)", //                            5
  "", //                                                        6
  "struct jar {", //                                            7
  "  int size;", //                                             8
  "  int (*open)(int);", //                                     9
  "};", //                                                      10
  "", //                                                        11
  "typedef struct {", //                                        12
  "  int count;", //                                            13
  "} row;", //                                                  14
  "", //                                                        15
  "enum lid { TIGHT, LOOSE };", //                              16
  "", //                                                        17
  "static int capacity = 12;", //                               18
  "int filled = 0, spare;", //                                  19
  "extern int shared;", //                                      20
  "int count_jars(int n);", //                                  21
  "", //                                                        22
  "/* Counts the jars on a shelf. */", //                       23
  "static int count_jars(int n) {", //                          24
  "  return n + helper();", //                                  25
  "}", //                                                       26
  "", //                                                        27
  "int helper(void) { return capacity; }", //                   28
  "", //                                                        29
  "int stack(struct jar *j) {", //                              30
  "  int total = count_jars(3);", //                            31
  "  total += j->open(1);", //                                  32
  '  total += printf("x");', //                                 33
  "  total += LABEL(2) + label_of(1);", //                      34
  "  int (*pick)(int) = count_jars;", //                        35
  "  return total + pick(2);", //                               36
  "}", //                                                       37
  "", //                                                        38
  "static int (*chooser(int k))(int) {", //                     39
  "  return k ? count_jars : 0;", //                            40
  "}", //                                                       41
  "", //                                                        42
  "int shadow(int helper) {", //                                43
  "  return helper;", //                                        44
  "}", //                                                       45
  "", //                                                        46
  "int hidden(void) {", //                                      47
  "  int (*helper)(void) = 0;", //                              48
  "  return helper();", //                                      49
  "}", //                                                       50
  "", //                                                        51
  "#ifdef WIDE", //                                             52
  "int width(void) { return 2; }", //                           53
  "#else", //                                                   54
  "int width(void) { return 1; }", //                           55
  "#endif", //                                                  56
  "int measure(void) { return width(); }", //                   57
  "", //                                                        58
  "#ifdef TALL", //                                             59
  "int height(void) { return 3; }", //                          60
  "#endif", //                                                  61
  "int reach(void) { return height(); }", //                    62
  "", //                                                        63
  "SHELF_TEST(lid_fits) {", //                                  64
  "  return count_jars(1);", //                                 65
  "}", //                                                       66
  "", //                                                        67
  "int probe(void) { return lid_fits(); }", //                  68
);

// A header in C: no C++ construct in it.
const SHELF_H = lines(
  "#ifndef SHELF_H", //                                         1
  "#define SHELF_H", //                                         2
  "struct shelf_info { int rows; };", //                        3
  "int count_jars(int n);", //                                  4
  "static inline int twice(int x) { return 2 * x; }", //        5
  "#endif", //                                                  6
);

// A header in C++: it opens a namespace and a class.
const DRAWER_H = lines(
  "#pragma once", //                                            1
  "namespace pantry {", //                                      2
  "class Drawer {", //                                          3
  " public:", //                                                4
  "  int Pull() { return 1; }", //                              5
  "};", //                                                      6
  "}  // namespace pantry", //                                  7
);

const FILES: Record<string, string> = {
  "pantry/shelf.c": SHELF,
  "pantry/shelf.h": SHELF_H,
  "pantry/drawer.h": DRAWER_H,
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

describe("a .h file's language", () => {
  test("a .c file is C; a .h file is C++ when its text has a construct only C++ has, else C", async () => {
    const db = await built({ ...FILES, "pantry/lid.hpp": lines("namespace pantry {", "int Seal();", "}") });
    try {
      const langs = Object.fromEntries((db.query("SELECT path, lang FROM files WHERE layer = 'a'").all() as { path: string; lang: string | null }[]).map((r) => [r.path, r.lang]));
      expect(langs["pantry/shelf.c"]).toBe("c");
      expect(langs["pantry/shelf.h"]).toBe("c");
      expect(langs["pantry/drawer.h"]).toBe("cpp");
      expect(langs["pantry/lid.hpp"]).toBe("cpp");
    } finally {
      db.close();
    }
  });
});

describe("nodes", () => {
  test("each function definition, type with a body, field and global variable is a node; a prototype, an extern declaration and an enumerator are none", async () => {
    const db = await built();
    try {
      const file = "pantry/shelf.c";
      const rows = symbols(db, "a").filter((r) => r.path === file);
      const got = rows.map(({ kind, qualified_name, start_line, end_line, parent }) => ({ kind, qualified_name, start_line, end_line, parent }));
      const want = [
        // A structure, a union or an enumeration with a body is a type (C11 6.7.2.1, 6.7.2.2); one
        // with no tag is named by the typedef name it is given (6.7.8).
        { kind: "type", qualified_name: "jar", start_line: 7, end_line: 10, parent: file },
        { kind: "type", qualified_name: "row", start_line: 12, end_line: 14, parent: file },
        { kind: "type", qualified_name: "lid", start_line: 16, end_line: 16, parent: file },
        // Each member of a structure or union is a field of its type (C11 6.7.2.1), a function pointer included.
        { kind: "field", qualified_name: "jar.size", start_line: 8, end_line: 8, parent: "jar" },
        { kind: "field", qualified_name: "jar.open", start_line: 9, end_line: 9, parent: "jar" },
        { kind: "field", qualified_name: "row.count", start_line: 13, end_line: 13, parent: "row" },
        // A variable declared at file scope is a global variable (6.9.2), one node per name.
        { kind: "global_variable", qualified_name: "capacity", start_line: 18, end_line: 18, parent: file },
        { kind: "global_variable", qualified_name: "filled", start_line: 19, end_line: 19, parent: file },
        { kind: "global_variable", qualified_name: "spare", start_line: 19, end_line: 19, parent: file },
        // A function definition is a function (6.9.1); its prototype on line 21 is no node.
        { kind: "function", qualified_name: "count_jars", start_line: 24, end_line: 26, parent: file },
        { kind: "function", qualified_name: "helper", start_line: 28, end_line: 28, parent: file },
        { kind: "function", qualified_name: "stack", start_line: 30, end_line: 37, parent: file },
        // A function that returns a pointer to a function is named by its innermost declarator (6.7.6).
        { kind: "function", qualified_name: "chooser", start_line: 39, end_line: 41, parent: file },
        { kind: "function", qualified_name: "shadow", start_line: 43, end_line: 45, parent: file },
        { kind: "function", qualified_name: "hidden", start_line: 47, end_line: 50, parent: file },
        // Each conditional group's definition is a node of its own.
        { kind: "function", qualified_name: "width", start_line: 53, end_line: 53, parent: file },
        { kind: "function", qualified_name: "width", start_line: 55, end_line: 55, parent: file },
        { kind: "function", qualified_name: "measure", start_line: 57, end_line: 57, parent: file },
        { kind: "function", qualified_name: "height", start_line: 60, end_line: 60, parent: file },
        { kind: "function", qualified_name: "reach", start_line: 62, end_line: 62, parent: file },
        // A compound statement at file scope is only ever a function's body (6.9.1): a macro that
        // writes a function's head still makes a function, named by the name the parser reads in it.
        { kind: "function", qualified_name: "lid_fits", start_line: 64, end_line: 66, parent: file },
        { kind: "function", qualified_name: "probe", start_line: 68, end_line: 68, parent: file },
      ];
      expect(got).toEqual(expect.arrayContaining(want));
      expect(got).toHaveLength(want.length);
      const header = symbols(db, "a").filter((r) => r.path === "pantry/shelf.h");
      expect(header.map(({ kind, qualified_name, start_line, end_line }) => ({ kind, qualified_name, start_line, end_line }))).toEqual([
        { kind: "type", qualified_name: "shelf_info", start_line: 3, end_line: 3 },
        { kind: "field", qualified_name: "shelf_info.rows", start_line: 3, end_line: 3 },
        { kind: "function", qualified_name: "twice", start_line: 5, end_line: 5 },
      ]);
    } finally {
      db.close();
    }
  });

  test("a doc is the comment above; a static function or variable is not exported, others are", async () => {
    const db = await built();
    try {
      const rows = symbols(db, "a").filter((r) => r.path === "pantry/shelf.c");
      const of = (name: string) => rows.find((r) => r.qualified_name === name)!;
      expect(of("count_jars").doc).toBe("Counts the jars on a shelf.");
      // `static` gives internal linkage (C11 6.2.2 p3).
      expect([of("count_jars").exported, of("capacity").exported, of("chooser").exported]).toEqual([0, 0, 0]);
      expect([of("helper").exported, of("filled").exported, of("stack").exported]).toEqual([1, 1, 1]);
    } finally {
      db.close();
    }
  });
});

describe("calls", () => {
  test("a call is placed at the name it calls and belongs to the function it is written in", async () => {
    const db = await built();
    try {
      const rows = calls(db, "a");
      const file = "pantry/shelf.c";
      expect(callAt(rows, file, at(SHELF, "count_jars(3)")).src).toBe(`${file}:stack`);
      expect(callAt(rows, file, at(SHELF, "open(1)")).src).toBe(`${file}:stack`);
      expect(callAt(rows, file, at(SHELF, "helper()", 0)).src).toBe(`${file}:count_jars`);
      // A macro invocation reads as a call to the parser: name-based resolution leaves it unresolved.
      expect(callAt(rows, file, at(SHELF, "LABEL(2)")).dst_name).toBe("LABEL");
      // A pointer to a function is no call; a sizeof and a cast are none either.
      expect(rows.filter((r) => r.src === `${file}:chooser`)).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("name-based resolution", () => {
  test("a call by a plain name resolves to the file's one definition of that name, compiled wherever the call is (C11 6.2.1, 6.2.3)", async () => {
    const db = await built();
    try {
      const rows = calls(db, "a");
      const file = "pantry/shelf.c";
      const link = (needle: string, nth = 0) => {
        const r = callAt(rows, file, at(SHELF, needle, nth));
        return [r.call_state, r.dst, r.dst_line];
      };
      expect(link("count_jars(3)")).toEqual(["resolved", `${file}:count_jars`, 24]);
      expect(link("helper()", 0)).toEqual(["resolved", `${file}:helper`, 28]);
      expect(link("count_jars(1)")).toEqual(["resolved", `${file}:count_jars`, 24]);
    } finally {
      db.close();
    }
  });

  test("what the rules cannot prove is unresolved, never guessed", async () => {
    const db = await built();
    try {
      const rows = calls(db, "a");
      const file = "pantry/shelf.c";
      const state = (needle: string, nth = 0) => {
        const r = callAt(rows, file, at(SHELF, needle, nth));
        return [r.call_state, r.dst];
      };
      const unresolved = ["unresolved", null];
      // A call through a field: its target is a value.
      expect(state("open(1)")).toEqual(unresolved);
      // A function the file does not define: another file or a library has it, which the file does not say.
      expect(state('printf("x")')).toEqual(unresolved);
      expect(state("label_of(1)")).toEqual(unresolved);
      // A macro (6.10.3) is no function.
      expect(state("LABEL(2)")).toEqual(unresolved);
      // A name a block declares hides the file's (6.2.1 p4).
      expect(state("pick(2)")).toEqual(unresolved);
      expect(state("helper()", 1)).toEqual(unresolved);
      // Two definitions in different conditional groups, and one compiled only under a condition the call is not under.
      expect(state("width()")).toEqual(unresolved);
      expect(state("height()")).toEqual(unresolved);
      // A function a macro writes the head of: its real name is not written.
      expect(state("lid_fits()")).toEqual(unresolved);
    } finally {
      db.close();
    }
  });
});

// A function whose head a macro's parentheses wrap, its body after them, as a macro that adds an
// attribute writes it. The macros are defined in a header the file does not show.
const BED = lines(
  '#include "bed.h"', //                                         1
  "", //                                                         2
  "QUIET(static int rows_of(int n)) {", //                       3
  "  return n * 2;", //                                          4
  "}", //                                                        5
  "", //                                                         6
  "SHARED(struct plot* first_plot(const struct bed* b)) {", //   7
  "  return b->plots;", //                                       8
  "}", //                                                        9
  "", //                                                         10
  "int sow(const struct bed* b) {", //                           11
  "  return rows_of(1) + first_plot(b)->size;", //               12
  "}", //                                                        13
);

describe("a function a macro wraps", () => {
  test("a body at the top level after a macro's parentheses is the body of the function they declare (6.9.1): the function is a node, and its calls are its own", async () => {
    const db = await built({ "garden/bed.c": BED });
    try {
      const file = "garden/bed.c";
      const rows = symbols(db, "a").filter((r) => r.path === file);
      expect(rows.map(({ kind, qualified_name, start_line, end_line, exported }) => ({ kind, qualified_name, start_line, end_line, exported }))).toEqual([
        { kind: "function", qualified_name: "rows_of", start_line: 3, end_line: 5, exported: 0 },
        { kind: "function", qualified_name: "first_plot", start_line: 7, end_line: 9, exported: 1 },
        { kind: "function", qualified_name: "sow", start_line: 11, end_line: 13, exported: 1 },
      ]);
      const all = calls(db, "a");
      // The file defines each once: a call by the plain name resolves to it (C11 6.2.1).
      const rowsOf = callAt(all, file, at(BED, "rows_of(1)"));
      expect([rowsOf.src, rowsOf.call_state, rowsOf.dst]).toEqual([`${file}:sow`, "resolved", `${file}:rows_of`]);
      const firstPlot = callAt(all, file, at(BED, "first_plot(b)"));
      expect([firstPlot.src, firstPlot.call_state, firstPlot.dst]).toEqual([`${file}:sow`, "resolved", `${file}:first_plot`]);
    } finally {
      db.close();
    }
  });
});

// A call written in a macro's arguments: the macro decides what its input becomes (6.10.3).
const SEEDS = lines(
  "#define EACH(kind, act) case kind: act; break", // 1
  "static int weigh(int n) { return n; }", //          2
  "int sort_seed(int kind) {", //                      3
  "  switch (kind) {", //                              4
  "    EACH(1, weigh(kind));", //                      5
  "  }", //                                            6
  "  return weigh(0);", //                             7
  "}", //                                              8
);

describe("a call in a macro's arguments", () => {
  test("a call in the arguments of a macro the file defines is unresolved; the same call outside it resolves", async () => {
    const db = await built({ "garden/seeds.c": SEEDS });
    try {
      const file = "garden/seeds.c";
      const all = calls(db, "a");
      const state = (needle: string) => {
        const r = callAt(all, file, at(SEEDS, needle));
        return [r.src, r.call_state, r.dst];
      };
      expect(state("weigh(kind)")).toEqual([`${file}:sort_seed`, "unresolved", null]);
      expect(state("weigh(0)")).toEqual([`${file}:sort_seed`, "resolved", `${file}:weigh`]);
    } finally {
      db.close();
    }
  });
});

// A conditional directive is processed before the code is parsed (C11 5.1.1.2 phase 4, 6.10.1 p6):
// the compiler reads one group of each conditional, and the directive may stand between any two
// tokens. Where a conditional cuts a construct, as the head of a `for` or an initializer here, name-based resolution
// reads the construct with the conditional's first group, the code compiled when its condition
// holds; the functions after it are read as they are. A definition in that group is compiled only
// when the condition holds, so a call outside it is unresolved.
const KILN = lines(
  "static int heat(int n) { return n; }", //            1
  "", //                                                2
  "int fire(int n) {", //                               3
  "  int total = 0;", //                                4
  "#ifdef SLOW_KILN", //                                5
  "  for (int i = 0; i < n * 2; i++) {", //             6
  "#else", //                                           7
  "  for (int i = 0; i < n; i++) {", //                 8
  "#endif", //                                          9
  "    total += heat(i);", //                           10
  "  }", //                                             11
  "  return total;", //                                 12
  "}", //                                               13
  "", //                                                14
  "#ifdef FAST_KILN", //                                15
  "static int spark(void) { return 1; }", //            16
  "static const int glazes[] = {", //                   17
  "#else", //                                           18
  "static const int glazes[] = {", //                   19
  "#endif", //                                          20
  "  3, 5,", //                                         21
  "};", //                                              22
  "", //                                                23
  "int cool(void) {", //                                24
  "  return heat(glazes[0]) + spark();", //             25
  "}", //                                               26
  "", //                                                27
  "int vent(int n) {", //                               28
  "  static const int flues[][2] = {", //               29
  "#ifdef WIDE_FLUE", //                                30
  "    { 1, 2 },", //                                   31
  "#endif", //                                          32
  "    { 3, 4 },", //                                   33
  "  };", //                                            34
  "  return flues[n][0];", //                           35
  "}", //                                               36
  "", //                                                37
  "int stoke(void) { return heat(2); }", //             38
);

describe("a conditional inside a construct", () => {
  test("a construct a conditional cuts is read with the conditional's first group (C11 6.10.1); the functions after it are nodes, and a definition in that group is resolved only from inside it", async () => {
    const db = await built({ "pottery/kiln.c": KILN });
    try {
      const file = "pottery/kiln.c";
      const rows = symbols(db, "a").filter((r) => r.path === file);
      expect(rows.map(({ kind, qualified_name, start_line, end_line, parent }) => ({ kind, qualified_name, start_line, end_line, parent }))).toEqual(
        expect.arrayContaining([
          { kind: "function", qualified_name: "heat", start_line: 1, end_line: 1, parent: file },
          { kind: "function", qualified_name: "fire", start_line: 3, end_line: 13, parent: file },
          { kind: "function", qualified_name: "spark", start_line: 16, end_line: 16, parent: file },
          { kind: "global_variable", qualified_name: "glazes", start_line: 17, end_line: 22, parent: file },
          { kind: "function", qualified_name: "cool", start_line: 24, end_line: 26, parent: file },
          { kind: "function", qualified_name: "vent", start_line: 28, end_line: 36, parent: file },
          { kind: "function", qualified_name: "stoke", start_line: 38, end_line: 38, parent: file },
        ]),
      );
      expect(rows).toHaveLength(7);
      const all = calls(db, "a");
      const state = (needle: string) => {
        const r = callAt(all, file, at(KILN, needle));
        return [r.src, r.call_state, r.dst];
      };
      expect(state("heat(i)")).toEqual([`${file}:fire`, "resolved", `${file}:heat`]);
      expect(state("heat(glazes")).toEqual([`${file}:cool`, "resolved", `${file}:heat`]);
      expect(state("spark()")).toEqual([`${file}:cool`, "unresolved", null]);
      expect(state("heat(2)")).toEqual([`${file}:stoke`, "resolved", `${file}:heat`]);
    } finally {
      db.close();
    }
  });
});
