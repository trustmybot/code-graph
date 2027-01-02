// Uses of a type in C and C++ (trustmybot/code-graph#158): a structure, class, enumeration or typedef
// named in a parameter, a return, a field, a variable, a template's argument, a cast or a typedef has
// a `uses_type` edge from the symbol that writes it, the same by name and by type. The type is the
// file's own or that of a header it includes; a name a template's parameter or a nearer type hides,
// one two headers may give and one under a condition the use is not under have none.
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { deadCode } from "../../src/index.ts";
import { writeFiles } from "../lib/project.ts";
import { describeTypeUses } from "../lib/type-uses.ts";

setDefaultTimeout(120_000);

const HAS_CLANGD = spawnSync("clangd", ["--version"]).status === 0;

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const FILES: Record<string, string> = {
  "include/farm/crop.h": lines(
    "#ifndef FARM_CROP_H", //                       1
    "#define FARM_CROP_H", //                       2
    "struct crop { int size; };", //                3
    "typedef struct crop crop_t;", //               4
    "typedef struct crop *crop_p;", //              5
    "typedef struct { int days; } season_t;", //    6
    "enum color { RED, BLUE };", //                 7
    "struct barn;", //                              8
    "typedef struct barn barn_t;", //               9
    "typedef struct crop best_t;", //               10
    "#ifdef FARM_WIDE", //                          11
    "struct wide { int w; };", //                   12
    "#endif", //                                    13
    "#endif", //                                    14
  ),
  // As a library's header: a guard and `extern "C"` in groups the grammar cannot place, and a macro at each function.
  "include/farm/api.h": lines(
    "#ifndef FARM_API_H", //                        1
    "#define FARM_API_H", //                        2
    "#ifdef __cplusplus", //                        3
    'extern "C" {', //                              4
    "#endif", //                                    5
    "typedef struct gate_s gate_t;", //             6
    "FARM_EXTERN int gate_open(gate_t* g);", //     7
    "struct gate_s { int open; };", //              8
    "#ifdef __cplusplus", //                        9
    "}", //                                         10
    "#endif", //                                    11
    "#endif", //                                    12
  ),
  "src/gate.c": lines('#include "farm/api.h"', "int gate_is_open(gate_t* g) { return g->open; }"),
  "src/one.h": "struct both { int a; };\nstruct once { int a; };\n",
  "src/two.h": "struct both { int b; };\n",
  "src/barn.c": lines('#include "farm/crop.h"', "struct barn { crop_t *crops; struct barn *next; };", "int barn_size(barn_t *b) { return b != 0; }"),
  "src/uses.c": lines(
    '#include "farm/crop.h"',
    "#include <stdlib.h>",
    "int parameter(struct crop *c) { return c != 0; }",
    "int by_typedef(const crop_t *c) { return c != 0; }",
    "season_t *returned(void) { return 0; }",
    "int local(void) { season_t s; (void)s; return 0; }",
    "int casted(void *p) { return ((crop_t *)p)->size; }",
    "int sized(void) { return sizeof(season_t) + sizeof(struct crop); }",
    "int literal(void) { return ((struct crop){ 1 }).size; }",
    "int colored(enum color c) { return c; }",
    "int opaque(struct barn *b) { return b != 0; }",
    "struct field { crop_t crop; struct field *next; };",
    "static struct crop variable;",
    "typedef struct field field_t;",
    "typedef int (*pick)(struct field *f);",
  ),
  "src/none.c": lines(
    '#include "farm/crop.h"',
    '#include "one.h"',
    '#include "two.h"',
    "#define season_t int",
    "#define KEEP(x) #x",
    "int two_headers(struct both *b) { return b != 0; }",
    "int pointer(crop_p p) { return p != 0; }",
    "int a_macro(season_t *s) { return s != 0; }",
    "int narrow(struct wide *w) { return w != 0; }",
    "int unknown(struct nowhere *n, size_t s) { return n != 0; }",
    "int shadowed(void) { typedef int crop_t; crop_t c = 1; return c; }",
    "int input(void) { return KEEP(sizeof(struct crop))[0]; }",
    "#ifdef FARM_WIDE",
    "int wide(struct wide *w) { return w != 0; }",
    "#endif",
  ),
  // It includes no header, so `struct once` is no type it can prove.
  "src/alone.c": "int alone(struct once *o) { return o != 0; }\n",
  "src/block.c": lines('#include "farm/crop.h"', "int block(void) {", "  struct crop { int near; };", "  struct crop c;", "  return c.near;", "}"),
  "yard/plot.h": lines(
    "#pragma once", //                              1
    "#include <vector>", //                         2
    "namespace yard {", //                          3
    "class Shed;", //                               4
    "class Plot {", //                              5
    " public:", //                                  6
    "  class Row { };", //                          7
    "  virtual ~Plot();", //                        8
    "  Row first(const Row& r);", //                9
    "};", //                                        10
    "class Field : public Plot { Row row; };", //   11
    "enum class Kind { A };", //                    12
    "using Ground = Plot;", //                      13
    "class Lonely { Lonely* next; };", //           14
    "class Named { };", //                          15
    "}  // namespace yard", //                      16
    "class Plot { };", //                           17
  ),
  // A scope with `::`, `>` and parentheses in its arguments, and templates with specialisations.
  "bin/bin.h": lines(
    "#pragma once", //                                                     1
    "#include <functional>", //                                            2
    "namespace bin {", //                                                  3
    "struct Less { };", //                                                 4
    "struct Tag { };", //                                                  5
    "template <class K, class C> struct Adapter;", //                      6
    "template <> struct Adapter<std::less<std::string>, Less> {", //       7
    "  struct Inner { Less* first; };", //                                 8
    "  Less* less(Inner* i);", //                                          9
    "};", //                                                               10
    "template <bool B> struct Flag { };", //                               11
    "template <> struct Flag<(sizeof(std::less<int>) > 1)> { Tag* t; };", // 12
    "template <class T> struct Bin { Tag* tag; };", //                     13
    "template <class T> struct Bin<T*> { Less* less; Bin* same; Bin<T>* plain; };", // 14
    "template <> struct Bin<std::less<int>> : Bin<int> { };", //           15
    "namespace deep { template <class T> struct Box { Tag* tag; }; }", //  16
    "template <> struct deep::Box<std::less<int>> { Less* less; };", //    17
    "#ifdef BIN_WIDE", //                                                  18
    "struct Any { int a; };", //                                           19
    "#else", //                                                            20
    "struct Any { char a; };", //                                          21
    "#endif", //                                                           22
    "class Node : public unknown::Base { Node* next; Less* less; };", //   23
    "}", //                                                                24
  ),
  "bin/uses.cc": lines(
    '#include "bin.h"',
    "namespace bin {",
    "int generic(Bin<int>* b) { return b != nullptr; }",
    "int boxed(deep::Box<int>* b) { return b != nullptr; }",
    "int either(Any* a) { return a != nullptr; }",
    "}",
  ),
  "yard/shed.h": lines("#pragma once", "namespace yard {", "class Shed { };", "}"),
  "yard/uses.cc": lines(
    '#include "plot.h"',
    "namespace yard {",
    "Plot::Row Plot::first(const Row& r) { return r; }",
    "int nearest(Plot* p) { return p != nullptr; }",
    "int outermost(::Plot* p) { return p != nullptr; }",
    "int argument(std::vector<Named> v) { return 0; }",
    "int kind(Kind k) { return static_cast<Kind>(1) == k; }",
    "int alias(Ground* g) { return g != nullptr; }",
    "int forward(Shed* s) { return s != nullptr; }",
    "int called() { return argument(std::vector<Named>()); }",
    "template <typename Plot> int hidden(Plot* p) { return p != nullptr; }",
    "auto trailing(int n) -> Named*;",
    "int makes() { delete new Named(); return 0; }",
    "}  // namespace yard",
    "int outside(Plot* p) { return p != nullptr; }",
    "int qualified(yard::Plot::Row* r) { return r != nullptr; }",
    "using namespace yard;",
    "int nominated(Kind* k) { return k != nullptr; }",
    "CASE(Named, Opens) { }",
  ),
};

/** The compile database clangd reads, each source compiled by its own language. */
function writeDatabase(repo: string): void {
  const sources = Object.keys(FILES).filter((file) => /\.cc?$/.test(file));
  const database = sources.map((file) => ({ directory: repo, file: path.join(repo, file), arguments: [file.endsWith(".cc") ? "c++" : "cc", "-Iinclude", "-c", file] }));
  writeFiles(repo, { "build/compile_commands.json": JSON.stringify(database) });
}

describeTypeUses("C and C++", FILES, { runs: HAS_CLANGD, required: false, name: "clangd" }, ({ repo, db, layer, from }) => {
  const CROP = "include/farm/crop.h#crop";
  const SEASON = "include/farm/crop.h#season_t";

  test("in C each kind of use gives one edge, a typedef's to the structure it names", () => {
    expect(from("src/uses.c")).toEqual(
      [
        `by_typedef -> ${CROP}`,
        `casted -> ${CROP}`,
        "colored -> include/farm/crop.h#color",
        `field -> ${CROP}`,
        "field -> src/uses.c#field",
        `literal -> ${CROP}`,
        `local -> ${SEASON}`,
        "opaque -> src/barn.c#barn",
        `parameter -> ${CROP}`,
        `returned -> ${SEASON}`,
        `sized -> ${CROP}`,
        `sized -> ${SEASON}`,
        "src/uses.c -> src/uses.c#field",
        `variable -> ${CROP}`,
      ].sort(),
    );
    expect(db().query("SELECT count(*) AS n FROM edges WHERE layer = ? AND kind = 'uses_type' AND dst_id IS NULL").get(layer)).toEqual({ n: 0 });
  });

  test("in C a name of two headers, a pointer's typedef, a macro, a type under a condition and an unknown one give none", () => {
    expect(from("src/none.c")).toEqual(["wide -> include/farm/crop.h#wide"]);
    expect(from("src/alone.c")).toEqual([]);
    expect(from("src/gate.c")).toEqual(["gate_is_open -> include/farm/api.h#gate_s"]);
    expect(from("src/block.c")).toEqual(["block -> src/block.c#crop"]);
  });

  // The repo's folder has a `+` and spaces in its name, which clangd writes in a URI otherwise than code-graph does.
  test("clangd answers for every file, whatever the repo's folder is called", () => {
    expect(repo()).toContain("c++");
    const { note } = db().query("SELECT strategy_note AS note FROM layers WHERE layer = ?").get(layer) as { note: string | null };
    expect(note ?? "").not.toContain("name-based resolution");
  });

  test("in C++ a name is the one its nearest scope declares", () => {
    const named = "yard/plot.h#yard.Named";
    expect(from("yard/uses.cc")).toEqual(
      [
        "yard.Plot.first -> yard/plot.h#yard.Plot.Row",
        "yard.nearest -> yard/plot.h#yard.Plot",
        "yard.outermost -> yard/plot.h#Plot",
        `yard.argument -> ${named}`,
        "yard.kind -> yard/plot.h#yard.Kind",
        "yard.alias -> yard/plot.h#yard.Plot",
        "yard.forward -> yard/shed.h#yard.Shed",
        `yard.called -> ${named}`,
        `yard -> ${named}`,
        "outside -> yard/plot.h#Plot",
        "qualified -> yard/plot.h#yard.Plot.Row",
        "nominated -> yard/plot.h#yard.Kind",
      ].sort(),
    );
  });

  /** The `uses_type` edges of a file, each end with its line. */
  const placed = (file: string): string[] => {
    const query = "SELECT s.qualified_name || '@' || s.start_line || ' -> ' || d.qualified_name || '@' || d.start_line AS edge FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND e.kind = 'uses_type' AND s.path = ? ORDER BY edge";
    return (db().query(query).all(layer, file) as { edge: string }[]).map((row) => row.edge);
  };

  test("in C++ a type in a scope with `::` in its template arguments is found in the scopes around it", () => {
    const edges = placed("bin/bin.h");
    expect(edges).toContain("bin.Adapter.Inner@8 -> bin.Less@4");
    expect(edges).toContain("bin.Adapter@7 -> bin.Adapter.Inner@8");
    expect(edges).toContain("bin.Adapter@7 -> bin.Less@4");
    expect(edges).toContain("bin.Flag@12 -> bin.Tag@5");
  });

  test("in C++ a class template's name is the template, and in a specialisation alone the specialisation", () => {
    expect(placed("bin/uses.cc")).toEqual(["bin.boxed@4 -> bin.deep.Box@16", "bin.generic@3 -> bin.Bin@13"]);
    const edges = placed("bin/bin.h");
    expect(edges.filter((edge) => edge.startsWith("bin.Bin@14"))).toEqual(["bin.Bin@14 -> bin.Bin@13", "bin.Bin@14 -> bin.Bin@14", "bin.Bin@14 -> bin.Less@4"]);
    expect(edges.filter((edge) => edge.startsWith("bin.Bin@15"))).toEqual(["bin.Bin@15 -> bin.Bin@13"]);
    expect(edges).toContain("bin.deep.Box@17 -> bin.Less@4");
  });

  test("in C++ a class with a base not known has its own name, and no other of the scopes around it", () => {
    expect(placed("bin/bin.h").filter((edge) => edge.startsWith("bin.Node"))).toEqual(["bin.Node@23 -> bin.Node@23"]);
  });

  test("in C++ a class's base is a use its clause marks, and a base's member class is seen in the class", () => {
    const heritage = "SELECT s.qualified_name || ' -> ' || d.path || '#' || d.qualified_name AS edge FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND e.hint = '<heritage>' ORDER BY edge";
    expect((db().query(heritage).all(layer) as { edge: string }[]).map((row) => row.edge)).toEqual(["bin.Bin -> bin/bin.h#bin.Bin", "yard.Field -> yard/plot.h#yard.Plot"]);
    expect(from("yard/plot.h")).toContain("yard.Field -> yard/plot.h#yard.Plot.Row");
  });

  test("a class a signature, a field or a base alone names is not unused; one only itself names is", () => {
    const unused = deadCode(db(), layer, { category: "unused", kind: "type", limit: 200 }).rows.map((r) => r.qualifiedName);
    expect(unused).toContain("yard.Lonely");
    for (const used of ["yard.Named", "yard.Plot", "yard.Plot.Row", "yard.Shed", "crop", "barn", "season_t"]) expect(unused).not.toContain(used);
  });
}, writeDatabase);
