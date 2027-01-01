// Field edges for C and C++ (CODE_GRAPH.md, "Edges on proof"): a read or a write of a field links the
// symbol that owns the access, as it owns a call, to the field node, only when the type of the object
// is proven. What an assignment, an increment or an initializer that names the field changes is
// written; any other access is a read, `p->items[0] = v` and `&p->x` among them. The fixtures are small
// programs of their own, and each expectation is read off the C and C++ standards (C11 6.2.1, 6.5.2.3,
// 6.7.9; [class.member.lookup], [basic.lookup.unqual], [class.base.init]), not off the graph's output.
// Each access is found by the comment on its line. Every case runs by name, and with the real clangd:
// with none on PATH those skip, unless CODE_GRAPH_REQUIRE_CLANGD is set, when they fail.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, lookupSymbol, openGraphDb } from "../../src/index.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(60_000);

const HAS_CLANGD = spawnSync("clangd", ["--version"]).status === 0;
const CLANGD_REQUIRED = (process.env.CODE_GRAPH_REQUIRE_CLANGD ?? "") !== "";
if (!HAS_CLANGD && !CLANGD_REQUIRED) console.warn("skipped: the tests of c-family-field-edges.test.ts that need clangd: none on PATH");

const C_HEADER = `#ifndef JAR_H
#define JAR_H
struct at { int x, y; };
typedef struct jar {
  int count;
  int items[4];
  struct at at;
  struct jar *next;
  int (*open)(int);
  union { int id; float key; };
  struct { int z; } pos;
} jar_t;
typedef struct { int width; } lid;
struct other { int count; };
typedef struct jar *jar_p;
#endif
`;

const C_SOURCE = `#include <stddef.h>
#include "jar.h"
#define COUNT(p) ((p)->count)
#define DROP(x)
static struct jar shelf;
int forms(struct jar *p, jar_t v, lid *l, void *raw, struct jar **pp) {
  p->count = 1; /* site:assign */
  v.count += 2; /* site:augmented */
  p->count++; /* site:increment */
  --(p->count); /* site:parenthesized */
  p->items[0] = 3; /* site:element */
  p->at.x = 4; /* site:member */
  int *q = &p->count; /* site:address */
  p->open(5); /* site:callee */
  l->width = 6; /* site:unnamed-struct */
  v.id = 7; /* site:anonymous-union */
  ((struct jar *)raw)->count = 8; /* site:cast */
  (*pp)->count = 9; /* site:dereferenced */
  p->next->next->count = 10; /* site:chain */
  shelf.count = 11; /* site:variable */
  *q = p->count + p->count; /* site:twice */
  return p->count == 1; /* site:compared */
}
void made(void) {
  struct jar a = {.count = 1, .at = {.x = 2}}; /* site:designated */
  struct jar b = {.items[1] = 3}; /* site:designated-element */
  a = (struct jar){.id = 4}; /* site:compound */
  struct at many[] = {{.y = 5}}; /* site:designated-in-array */
  struct jar c = {1, {2}}; /* site:positional */
}
int silent(struct jar *p, jar_p alias, struct jar **pp) {
  int count = 1; /* site:local */
  count++; /* site:local-used */
  COUNT(p); /* site:macro-made */
  DROP(p->count); /* site:macro-dropped */
  p->pos.z = 1; /* site:unnamed-inner */
  return offsetof(struct jar, count); /* site:offsetof */
}
int hidden(struct jar *p) {
  struct other { int count; } o = {0};
  { struct other *p = &o; p->count = 1; } /* site:local-type */
  p->count = 2; /* site:after-block */
  return 0;
}
int typed(jar_p alias) {
  return alias->count; /* site:pointer-typedef */
}
`;

const CPP_HEADER = `#pragma once
namespace shop {
struct Mark { int line; int column; int* owner; };
class Base {
 public:
  int inherited = 0;
  int covered = 0;
};
class Cart : public Base {
 public:
  Cart(int count, int other);
  void add(int v);
  void run();
  static int total;
  static const int kMax = 3;
  int count_ = 0;
  Mark mark;
  int (*hook)(int);
  int twice_ = count_; // site:initial-value
  int slots[kMax]; // site:in-declaration
  int covered() const;
 private:
  int (*hook_)(int);
  int sum_;
};
template <typename T>
struct Keg : T {
  T value;
  int level;
  void fill() {
    level = 1; // site:template-bare
    this->level = 2; // site:template-this
    this->unknown = 3; // site:template-dependent
  }
};
}  // namespace shop
`;

const CPP_SOURCE = `#include "cart.hpp"
namespace shop {
int Cart::total = 0;
int level = 0;
Cart::Cart(int count, int other) : count_(count), mark{.line = 1}, sum_{other} {} // site:initializer
void Cart::add(int v) {
  this->count_ = v; // site:this
  count_ += v; // site:bare
  (*this).count_--; // site:star-this
  Cart::total = v; // site:class-name
  total++; // site:bare-static
  inherited = v; // site:inherited
  Base::inherited = v; // site:qualified-base
  mark.line = v; // site:bare-member
  auto later = [this] { return sum_; }; // site:lambda
  hook_(v); // site:cpp-callee
}
void Cart::run() {
  int count_ = 1; // site:shadow
  count_ = 2; // site:shadowed
  this->count_ = 3; // site:past-shadow
  for (int sum_ : slots) { sum_ = 4; } // site:loop-variable
  sum_ = 5; // site:after-loop
  level = 6; // site:namespace-variable
  auto by = [](int sum_) { return sum_; }; // site:lambda-parameter
  struct Inner { int count_; void go() { count_ = 7; } }; // site:local-class
  delete this; // site:delete
}
void outside(Cart& r, Cart* p, const Mark m, int count_) {
  r.count_ = 1; // site:reference
  p->mark.column = m.line; // site:both
  count_ = 2; // site:parameter
  Mark n{.line = 3}; // site:designated
  p->Base::inherited = 4; // site:qualified-member
  delete p->mark.owner; // site:delete-member
  (p->hook)(5); // site:callee-in-parentheses
  auto [line, column] = m; line = 6; // site:structured-binding
}
int kegs(Keg<Base>* k) {
  return k->level; // site:template-object
}
}  // namespace shop
`;

const UNPROVEN_C = `struct lone { int only; };
int guess(void *p) {
  return ((struct nowhere *)p)->only + make()->only; /* site:unproven */
}
int macros(struct MAKE(lone) *p) {
  return p->only; /* site:macro-type */
}
`;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\nbuild/\n",
  "jar.h": C_HEADER,
  "jar.c": C_SOURCE,
  "cart.hpp": CPP_HEADER,
  "cart.cc": CPP_SOURCE,
  "unproven.c": UNPROVEN_C,
};

let project: string;

beforeAll(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-c-field-edges-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FILES)) writeFileSync(path.join(project, file), text);
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  // The unproven file is left out of the database: it does not compile, and no rule proves it either.
  mkdirSync(path.join(project, "build"));
  const entry = (file: string, command: string) => ({ directory: project, file, command: `${command} -c ${file}` });
  writeFileSync(path.join(project, "build/compile_commands.json"), JSON.stringify([entry("jar.c", "cc -std=c11"), entry("cart.cc", "c++ -std=c++20")]));
});

afterAll(() => {
  if (project) rmSync(project, { recursive: true, force: true });
});

/** The line of a file that ends with the comment `site:<marker>`. */
function lineOf(file: string, marker: string): number {
  const line = FILES[file]!.split("\n").findIndex((l) => new RegExp(`site:${marker}( \\*/)?$`).test(l)) + 1;
  if (line === 0) throw new Error(`no line marked site:${marker} in ${file}`);
  return line;
}

/** The field edges of each marked line, by its file and marker: in C, in C++, and those no rule proves. */
const C_EDGES: Record<string, string[]> = {
  assign: ["forms writes jar.count"],
  augmented: ["forms writes jar.count"],
  increment: ["forms writes jar.count"],
  parenthesized: ["forms writes jar.count"],
  element: ["forms reads jar.items"],
  member: ["forms reads jar.at", "forms writes at.x"],
  address: ["forms reads jar.count"],
  callee: ["forms reads jar.open"],
  "unnamed-struct": ["forms writes lid.width"],
  "anonymous-union": ["forms writes jar.id"],
  cast: ["forms writes jar.count"],
  dereferenced: ["forms writes jar.count"],
  chain: ["forms reads jar.next", "forms writes jar.count"],
  variable: ["forms writes jar.count"],
  twice: ["forms reads jar.count"],
  compared: ["forms reads jar.count"],
  designated: ["made writes at.x", "made writes jar.at", "made writes jar.count"],
  "designated-element": ["made reads jar.items"],
  compound: ["made writes jar.id"],
  "designated-in-array": ["made writes at.y"],
  positional: [],
  local: [],
  "local-used": [],
  "macro-made": [],
  "macro-dropped": [],
  "unnamed-inner": ["silent reads jar.pos"],
  offsetof: [],
  "local-type": [],
  "after-block": ["hidden writes jar.count"],
};

const CPP_EDGES: Record<string, string[]> = {
  initializer: ["shop.Cart.Cart writes shop.Cart.count_", "shop.Cart.Cart writes shop.Cart.mark", "shop.Cart.Cart writes shop.Cart.sum_", "shop.Cart.Cart writes shop.Mark.line"],
  this: ["shop.Cart.add writes shop.Cart.count_"],
  bare: ["shop.Cart.add writes shop.Cart.count_"],
  "star-this": ["shop.Cart.add writes shop.Cart.count_"],
  "class-name": ["shop.Cart.add writes shop.Cart.total"],
  "bare-static": ["shop.Cart.add writes shop.Cart.total"],
  inherited: ["shop.Cart.add writes shop.Base.inherited"],
  "qualified-base": ["shop.Cart.add writes shop.Base.inherited"],
  "bare-member": ["shop.Cart.add reads shop.Cart.mark", "shop.Cart.add writes shop.Mark.line"],
  "cpp-callee": [],
  shadow: [],
  shadowed: [],
  "past-shadow": ["shop.Cart.run writes shop.Cart.count_"],
  "loop-variable": ["shop.Cart.run reads shop.Cart.slots"],
  "after-loop": ["shop.Cart.run writes shop.Cart.sum_"],
  "namespace-variable": [],
  "lambda-parameter": [],
  "local-class": [],
  delete: [],
  reference: ["shop.outside writes shop.Cart.count_"],
  both: ["shop.outside reads shop.Cart.mark", "shop.outside reads shop.Mark.line", "shop.outside writes shop.Mark.column"],
  parameter: [],
  designated: ["shop.outside writes shop.Mark.line"],
  "qualified-member": ["shop.outside writes shop.Base.inherited"],
  "delete-member": ["shop.outside reads shop.Cart.mark", "shop.outside reads shop.Mark.owner"],
  "callee-in-parentheses": ["shop.outside reads shop.Cart.hook"],
  "structured-binding": [],
};

const CPP_HEADER_EDGES: Record<string, string[]> = {
  "initial-value": ["shop.Cart reads shop.Cart.count_"],
  "in-declaration": ["shop.Cart reads shop.Cart.kMax"],
  "template-bare": ["shop.Keg.fill writes shop.Keg.level"],
  "template-this": ["shop.Keg.fill writes shop.Keg.level"],
  "template-dependent": [],
};

for (const strategy of ["name-based", "type-based"] as const) {
  describe.skipIf(strategy === "type-based" && !HAS_CLANGD && !CLANGD_REQUIRED)(`${strategy} resolution`, () => {
    let db: Database;
    let rows: { file: string; line: number; text: string; strategy: string }[];

    beforeAll(async () => {
      db = openGraphDb(project, null);
      await buildLayer(db, project, git(project, "rev-parse", "HEAD"), strategy, { force: true, strategy });
      rows = db
        .query(
          `SELECT s.path AS file, e.line, s.qualified_name || CASE e.kind WHEN 'reads_field' THEN ' reads ' ELSE ' writes ' END || d.qualified_name AS text, e.strategy
             FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
            WHERE e.layer = ? AND e.kind IN ('reads_field', 'writes_field') ORDER BY text`,
        )
        .all(strategy) as typeof rows;
    });
    afterAll(() => db.close());

    const at = (file: string, marker: string) => rows.filter((r) => r.file === file && r.line === lineOf(file, marker)).map((r) => r.text);

    for (const [file, edges] of [
      ["jar.c", C_EDGES],
      ["cart.cc", CPP_EDGES],
      ["cart.hpp", CPP_HEADER_EDGES],
    ] as const) {
      test(`each access in ${file} links its field, and no other does`, () => {
        for (const [marker, expected] of Object.entries(edges)) expect({ marker, edges: at(file, marker) }).toEqual({ marker, edges: expected });
      });
    }

    test("an access in a lambda is the lambda's, as a call there is", () => {
      expect(at("cart.cc", "lambda")).toEqual(["function at line 15 reads shop.Cart.sum_"]);
    });

    test("a type nothing proves makes no edge, though one field of the repo has the name", () => {
      expect(rows.filter((r) => r.file === "unproven.c")).toEqual([]);
    });

    test("a field behind a typedef of a pointer is clangd's to say", () => {
      expect(at("jar.c", "pointer-typedef")).toEqual(strategy === "type-based" ? ["typed reads jar.count"] : []);
    });

    test("a member of an object whose type has template arguments is clangd's to say", () => {
      expect(at("cart.cc", "template-object")).toEqual(strategy === "type-based" ? ["shop.kegs reads shop.Keg.level"] : []);
    });

    test("an edge says which strategy proved it", () => {
      expect([...new Set(rows.map((r) => r.strategy))]).toEqual([strategy]);
    });

    test("a field's card lists its readers and its writers apart", () => {
      const names = (list: readonly { qualifiedName: string }[]) => list.map((r) => r.qualifiedName).sort();
      const [jar] = lookupSymbol(db, strategy, "jar.count", "jar.h").cards;
      expect(names(jar!.fieldReaders)).toEqual(strategy === "type-based" ? ["forms", "typed"] : ["forms"]);
      expect(names(jar!.fieldWriters)).toEqual(["forms", "hidden", "made"]);
      const [cart] = lookupSymbol(db, strategy, "shop.Cart.mark", "cart.hpp").cards;
      expect(names(cart!.fieldReaders)).toEqual(["shop.Cart.add", "shop.outside"]);
      expect(names(cart!.fieldWriters)).toEqual(["shop.Cart.Cart"]);
    });
  });
}
