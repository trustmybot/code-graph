// Every C and C++ field in the code graph (trustmybot/tmb#312): each name a data member declaration
// declares in a struct, a union or a class that has a type node is one `field` node `T.f`, held by
// the type, over the whole declaration; a variable of a named C++ namespace is a field of the
// namespace (CODE_GRAPH.md, "Node labels: cases"; C11 6.7.2.1; C++ [class.mem], [class.union.anon]).
// The expectations are written by hand from those rules; when libclang runs (CODE_GRAPH_LIBCLANG, see
// tests/benchmark/c.ts), the graph's field lines are also matched one to one against clang's own
// (tests/benchmark/c_ground_truth.py).
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { extractFile, loadParsers, type Parsers } from "./helpers/extract-native.ts";
import { type ExtractedSymbol } from "../../src/languages/contract.ts";
import { cGroundTruth } from "../benchmark/c.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, openGraphDb } from "../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

/** Whether libclang and its Python binding run here, as tests/benchmark/c.ts finds them. */
const HAS_LIBCLANG = (() => {
  if (!process.env.CODE_GRAPH_LIBCLANG?.trim()) return false;
  const cindex = process.env.CODE_GRAPH_CINDEX?.trim() ?? "";
  const probe = spawnSync("python3", ["-I", "-c", "import sys\nif sys.argv[1]: sys.path.insert(0, sys.argv[1])\nimport clang.cindex", cindex], { encoding: "utf8" });
  return probe.status === 0;
})();
if (!HAS_LIBCLANG) console.warn("skipped: the tests of c-family-fields.test.ts that need libclang: CODE_GRAPH_LIBCLANG and its Python binding are not set up");

let parsers: Parsers;
beforeAll(async () => {
  parsers = await loadParsers(["c", "cpp"]);
});

const CPP = [
  "namespace shop {", // 1
  "", // 2
  "/** A cart of items. */", // 3
  "class Cart {", // 4
  " public:", // 5
  "  /** How many items. */", // 6
  "  int count, limit;", // 7: two declarators, two fields
  "  static int total;", // 8: a static data member
  "  unsigned paid : 1;", // 9: a named bit-field
  "  int : 4;", // 10: a bit-field with no name, no node
  "  union {", // 11: an anonymous union: its members are Cart's
  "    int id;", // 12
  "    float key;", // 13
  "  };", // 14
  "  struct {", // 15: a struct with no name and a declarator: only `pos`
  "    int x;", // 16
  "  } pos;", // 17
  "  void (*on_change)(int);", // 18: a function pointer stays a field
  "  void (*on_tick)() = [] {};", // 19: with a lambda as its value
  "  int size() const { return count; }", // 20: a method, no field
  "  enum Mode { kOpen, kShut };", // 21: an enumerator is no field
  "  typedef int Id;", // 22: a member type, no field
  "  using Key = float;", // 23: an alias, no field
  "  friend class Clerk;", // 24: a friend, no field
  "  friend int audit(Cart&);", // 25
  " private:", // 26
  "  int secret_ = Seed();", // 27: the call stays the class's
  "  static int Seed() { return 1; }", // 28
  "  struct Line {", // 29: a private member type: its fields are not exported
  "    double price;", // 30
  "  };", // 31
  "};", // 32
  "", // 33
  "int Cart::total = 0;", // 34: a definition outside the class, no second node
  "", // 35
  "int open = 1;", // 36: a variable of a named namespace
  "extern int closed;", // 37: no definition, no node
  "static int hidden = 2;", // 38: internal linkage
  "namespace {", // 39
  "int quiet = 3;", // 40: an unnamed namespace inside a named one
  "}", // 41
  "", // 42
  "}  // namespace shop", // 43
  "", // 44
  "int stock = 4;", // 45: a file-level variable stays a global variable
  "namespace {", // 46
  "int spare = 5;", // 47: and one in an unnamed namespace at file level
  "}", // 48
  "", // 49
  "struct Base { void g(); };", // 50
  "struct Derived : Base { using Base::g; int h; };", // 51: a using-declaration, no field
  "",
].join("\n");

/** Each field of the C++ fixture, by its name in the graph: the lines its node spans, its holder, and whether it is exported. */
const CPP_FIELDS: Record<string, { lines: [number, number]; holder: string; exported: 0 | 1 }> = {
  "shop.Cart.count": { lines: [7, 7], holder: "shop.Cart", exported: 1 },
  "shop.Cart.limit": { lines: [7, 7], holder: "shop.Cart", exported: 1 },
  "shop.Cart.total": { lines: [8, 8], holder: "shop.Cart", exported: 1 },
  "shop.Cart.paid": { lines: [9, 9], holder: "shop.Cart", exported: 1 },
  "shop.Cart.id": { lines: [12, 12], holder: "shop.Cart", exported: 1 },
  "shop.Cart.key": { lines: [13, 13], holder: "shop.Cart", exported: 1 },
  "shop.Cart.pos": { lines: [15, 17], holder: "shop.Cart", exported: 1 },
  "shop.Cart.on_change": { lines: [18, 18], holder: "shop.Cart", exported: 1 },
  "shop.Cart.on_tick": { lines: [19, 19], holder: "shop.Cart", exported: 1 },
  "shop.Cart.secret_": { lines: [27, 27], holder: "shop.Cart", exported: 0 },
  "shop.Cart.Line.price": { lines: [30, 30], holder: "shop.Cart.Line", exported: 0 },
  "shop.open": { lines: [36, 36], holder: "shop", exported: 1 },
  "shop.hidden": { lines: [38, 38], holder: "shop", exported: 0 },
  "shop.quiet": { lines: [40, 40], holder: "shop", exported: 0 },
  "Derived.h": { lines: [51, 51], holder: "Derived", exported: 1 },
};

const C = [
  "/* A jar. */", // 1
  "struct jar {", // 2
  "  int size, lid;", // 3
  "  unsigned sealed : 1;", // 4
  "  int : 3;", // 5: no name, no node
  "  union {", // 6: anonymous (C11 6.7.2.1 p13): its members are jar's
  "    int id;", // 7
  "    float key;", // 8
  "  };", // 9
  "  struct {", // 10: no name, a declarator: only `pos`
  "    int x, y;", // 11
  "  } pos;", // 12
  "  int (*open)(int);", // 13: a function pointer stays a field
  "  struct label {", // 14: a tag is in the file's scope (C11 6.2.1 p4)
  "    char text[8];", // 15
  "  } tag;", // 16
  "};", // 17
  "", // 18
  "typedef struct {", // 19: named by its typedef name
  "  int count;", // 20
  "} row;", // 21
  "", // 22
  "enum lid_kind { TIGHT, LOOSE };", // 23
  "int shelf = 1;", // 24: a global variable
  "extern int other;", // 25
  "",
].join("\n");

const C_FIELDS: Record<string, { lines: [number, number]; holder: string }> = {
  "jar.size": { lines: [3, 3], holder: "jar" },
  "jar.lid": { lines: [3, 3], holder: "jar" },
  "jar.sealed": { lines: [4, 4], holder: "jar" },
  "jar.id": { lines: [7, 7], holder: "jar" },
  "jar.key": { lines: [8, 8], holder: "jar" },
  "jar.pos": { lines: [10, 12], holder: "jar" },
  "jar.open": { lines: [13, 13], holder: "jar" },
  "label.text": { lines: [15, 15], holder: "label" },
  "jar.tag": { lines: [14, 16], holder: "jar" },
  "row.count": { lines: [20, 20], holder: "row" },
};

const extractCpp = () => extractFile(parsers, "shop/cart.cc", "cpp", CPP);
const extractC = () => extractFile(parsers, "pantry/jar.c", "c", C);
const fieldsOf = (symbols: ExtractedSymbol[]): ExtractedSymbol[] => symbols.filter((s) => s.kind === "field");
const lineMap = (fields: ExtractedSymbol[]) => Object.fromEntries(fields.map((s) => [s.qualified_name, [s.start_line, s.end_line]]));
const typeRow = (symbols: ExtractedSymbol[], name: string): number => symbols.findIndex((s) => s.kind === "type" && s.qualified_name === name);

/** The lines in `a` that `b` has no match for, one to one. */
function surplus(a: readonly string[], b: readonly string[]): string[] {
  const left = [...b];
  return a.filter((x) => {
    const i = left.indexOf(x);
    if (i < 0) return true;
    left.splice(i, 1);
    return false;
  });
}

describe("every C++ field is a node", () => {
  test("each declarator of a data member, a static member and a named bit-field included, is one field named through its type; so is a named namespace's variable", () => {
    const fields = fieldsOf(extractCpp().symbols);
    expect(lineMap(fields)).toEqual(Object.fromEntries(Object.entries(CPP_FIELDS).map(([name, f]) => [name, f.lines])));
    expect(fields).toHaveLength(Object.keys(CPP_FIELDS).length);
  });

  test("a field is held by its type or namespace, and exported when its access is public and its holder is exported or, in a namespace, as a global variable is", () => {
    const { symbols } = extractCpp();
    for (const f of fieldsOf(symbols)) {
      const want = CPP_FIELDS[f.qualified_name]!;
      const holder = typeRow(symbols, want.holder);
      expect(holder).toBeGreaterThanOrEqual(0);
      expect([f.qualified_name, f.parent, f.exported, f.reach]).toEqual([f.qualified_name, holder, want.exported, undefined]);
    }
  });

  test("a field's doc and signature are its declaration's; declarators of one declaration share them", () => {
    const field = (name: string) => fieldsOf(extractCpp().symbols).find((s) => s.qualified_name === name)!;
    expect(field("shop.Cart.count").doc).toBe("How many items.");
    expect(field("shop.Cart.count").signature).toContain("int count, limit");
    expect(field("shop.Cart.limit").signature).toBe(field("shop.Cart.count").signature);
    expect(field("shop.Cart.on_change").signature).toContain("void (*on_change)(int)");
  });

  test("no field for an unnamed bit-field, an unnamed struct's member behind a declarator, an enumerator, a member type or alias, a friend, a using-declaration, an extern declaration or an out-of-class definition", () => {
    const { symbols } = extractCpp();
    const names = fieldsOf(symbols).map((s) => s.qualified_name);
    for (const name of ["shop.Cart.x", "shop.Cart.kOpen", "shop.Cart.Mode.kOpen", "shop.Cart.Id", "shop.Cart.Key", "shop.Cart.Clerk", "shop.Cart.audit", "Derived.g", "shop.closed", "shop.Cart.size", "shop.Cart.Seed"]) {
      expect(names).not.toContain(name);
    }
    expect(names.filter((n) => n === "shop.Cart.total")).toHaveLength(1);
    // A file-level variable, one in an unnamed namespace at file level included, stays a global variable.
    const globals = symbols.filter((s) => s.kind === "global_variable").map((s) => s.qualified_name);
    expect(globals.sort()).toEqual(["spare", "stock"]);
  });

  test("fields change no function and no call: a lambda value stays an unnamed function, a call in a member's value stays the class's, and no field owns an edge or is a call's target", () => {
    const { symbols, edges } = extractCpp();
    const fieldRows = new Set(symbols.flatMap((s, i) => (s.kind === "field" ? [i] : [])));
    expect(edges.filter((e) => fieldRows.has(e.src) || (e.target !== undefined && fieldRows.has(e.target)))).toEqual([]);
    const callsOn = (line: number, name: string) => edges.filter((e) => e.kind === "calls" && e.line === line && e.dst_name === name).map((e) => symbols[e.src]!.qualified_name);
    expect(callsOn(27, "Seed")).toEqual(["shop.Cart"]);
    const lambda = symbols.find((s) => s.unnamed === 1 && s.start_line === 19)!;
    expect([lambda.kind, symbols[lambda.parent!]!.qualified_name]).toEqual(["function", "shop.Cart"]);
    const callables = symbols.filter((s) => s.kind === "function" || s.kind === "method").map((s) => s.qualified_name);
    expect(callables.sort()).toEqual(["function at line 19", "shop.Cart.Seed", "shop.Cart.size"].sort());
  });
});

describe("a macro the grammar does not know takes no name away and makes none up", () => {
  test("a function with a macro between its type and its name keeps its node and its calls", () => {
    const text = `static const char *msg(int err) { return err ? "e" : ""; }
const char * ZEXPORT zError(int err) { return msg(err); }
int user(void) { return zError(1) != 0; }
`;
    const { symbols, edges } = extractFile(parsers, "lib/z.c", "c", text);
    const named = (row: number | undefined) => (row === undefined ? undefined : symbols[row]!.qualified_name);
    expect(symbols.filter((s) => s.kind === "function").map((s) => s.qualified_name)).toEqual(["msg", "zError", "user"]);
    expect(edges.filter((e) => e.kind === "calls").map((e) => [named(e.src), named(e.target)])).toEqual([["zError", "msg"], ["user", "zError"]]);
  });

  test("the parameters of a function template on the lines after a macro are no fields of the namespace", () => {
    const text = `namespace lib {
NS_BEGIN
template <typename T>
bool P(const std::string& input, std::vector<T>* out);
int after;
}
`;
    const { symbols } = extractFile(parsers, "lib/p.cc", "cpp", text);
    expect(fieldsOf(symbols).map((s) => s.qualified_name)).toEqual(["lib.after"]);
  });

  // Each form is written on the lines given and on one line: a line break says nothing in C or C++.
  const nodesOf = (file: string, lang: "c" | "cpp", text: string): string[] =>
    extractFile(parsers, file, lang, text).symbols.filter((s) => s.kind !== "file").map((s) => `${s.kind} ${s.qualified_name}`);
  const FORMS: { form: string; lang: "c" | "cpp"; lines: string[]; nodes: string[] }[] = [
    {
      form: "the parameters of a function after a macro with no `;` are no fields",
      lang: "cpp",
      lines: ["namespace lib {", "NS_BEGIN", "template <typename T>", "void fill(const std::vector<T>& x, T* y, T& out);", "int after;", "}"],
      nodes: ["type lib", "field lib.after"],
    },
    {
      form: "a prototype with a parameter after a macro with no `;`, and its template head, make no field",
      lang: "cpp",
      lines: ["namespace lib {", "NS_BEGIN", "template <typename T>", "bool P(const std::string& input,", "std::vector<T>* out);", "int after;", "}"],
      nodes: ["type lib", "field lib.after"],
    },
    {
      form: "a pointer, a macro and the name: the name is the function's",
      lang: "c",
      lines: ["const char *", "ZEXPORT", "zError(int err)", "{ return 0; }"],
      nodes: ["function zError"],
    },
    {
      form: "the type after a macro in a prototype is no variable; in a variable it is the name while nothing proves another",
      lang: "c",
      lines: ["EXPORT", "opts_t*", "opts_create(void);", "EXPORT", "opts_t", "shared;", "int after;"],
      nodes: ["global_variable opts_t", "global_variable after"],
    },
    {
      form: "a macro before the type: the name after the type is the function's",
      lang: "c",
      lines: ["EXPORT", "int", "total(int a)", "{ return a; }"],
      nodes: ["function total"],
    },
    {
      form: "the arguments of a macro that gives the type leave the name",
      lang: "cpp",
      lines: ["const ElfW(Sym) *", "Image::GetSym(int index) const", "{ return 0; }"],
      nodes: ["method Image.GetSym"],
    },
    {
      form: "an attribute whose arguments hold parentheses leaves the field its name",
      lang: "c",
      lines: ["struct msg {", "__declspec(align (8))", "unsigned char", "data[64];", "};"],
      nodes: ["type msg", "field msg.data"],
    },
    {
      form: "a function after an explicit instantiation the parser skips keeps its name",
      lang: "cpp",
      lines: ["namespace lib {", "extern template Tree* Tree::Add<Tree::kBack>(Tree* t);", "inline Tree* Tree::Append(Tree* t)", "{ return t; }", "}"],
      nodes: ["type lib", "method lib.Tree.Append"],
    },
  ];
  // `T m M;` and `M T m;` look alike: only what the file's text proves changes the name the grammar gives.
  const WORDS: { proof: string; directives?: string; fields: string[]; names: string[] }[] = [
    { proof: "a built-in type, the macro first", fields: ["API int a;"], names: ["a"] },
    { proof: "a #define, the macro last", directives: "#define GUARDED\n", fields: ["num a GUARDED;"], names: ["a"] },
    { proof: "a #define, the macro first", directives: "#define API\n", fields: ["API num a;"], names: ["a"] },
    { proof: "a word two fields share, the macro last", fields: ["num a GUARDED;", "num b GUARDED;"], names: ["a", "b"] },
    { proof: "a word two fields share, the macro first", fields: ["API num a;", "API num b;"], names: ["a", "b"] },
    { proof: "a use as a type, the macro first", directives: "int use(num n) { return 1; }\n", fields: ["API num a;"], names: ["a"] },
    { proof: "the type of a variable, the macro first", directives: "num total;\n", fields: ["API num a;"], names: ["a"] },
    { proof: "none, the macro last", fields: ["num a GUARDED;"], names: ["GUARDED"] },
    { proof: "none, the macro after a built-in type", fields: ["int FAR total;"], names: ["total"] },
    { proof: "none, the macro last after a built-in type", fields: ["int a GUARDED;"], names: ["GUARDED"] },
    { proof: "none, as the #define gives the field another name", directives: "#define total lib_total\n", fields: ["API num total;"], names: ["total"] },
    { proof: "none, the macro first", fields: ["API num a;"], names: ["num"] },
  ];
  for (const { proof, directives = "", fields, names } of WORDS) {
    test(`a macro beside a field, the proof ${proof}: the field has the name proven, or else the grammar's`, () => {
      for (const lang of ["c", "cpp"] as const) {
        for (const separator of [" ", "\n"]) {
          const text = ["struct joy {", ...fields.map((field) => field.split(" ").join(separator)), "int last;", "};"].join(separator);
          const { symbols } = extractFile(parsers, lang === "c" ? "lib/w.c" : "lib/w.cc", lang, `${directives}${text}\n`);
          expect(fieldsOf(symbols).map((s) => s.qualified_name)).toEqual([...names, "last"].map((name) => `joy.${name}`));
        }
      }
    });
  }

  test("the name a typedef gives a structure is no variable, a macro alone on the line before it or not", () => {
    for (const lang of ["c", "cpp"] as const) {
      for (const before of ["", "API_BEGIN\n\n"]) {
        const text = `${before}typedef struct tag_list {\n\tchar **items;\n\tint count;\n} tag_list;\n\nAPI_EXTERN(void) tag_list_free(tag_list *list);\n`;
        const { symbols } = extractFile(parsers, lang === "c" ? "lib/w.c" : "lib/w.cc", lang, text);
        expect(symbols.filter((s) => s.kind !== "file").map((s) => `${s.kind} ${s.qualified_name}`)).toEqual(["type tag_list", "field tag_list.items", "field tag_list.count"]);
      }
    }
  });

  test("a field keeps its node whatever follows its name, as an alignment does", () => {
    for (const separator of [" ", "\n"]) {
      const text = ["struct Box {", "union { bool on; void *at; } data alignas(8);", "int count alignas(16);", "num total alignas(8);", "int last;", "};"].join(separator);
      const { symbols } = extractFile(parsers, "lib/w.cc", "cpp", `${text}\n`);
      expect(fieldsOf(symbols).map((s) => s.qualified_name)).toEqual(["Box.data", "Box.count", "Box.total", "Box.last"]);
    }
  });

  test("two macros before a type the file uses elsewhere are blanked, and the type stays", () => {
    for (const separator of [" ", "\n"]) {
      const text = ["struct use { const num *one; };", "local QUAL num first = {1};", "local QUAL num second = {2};"].join(separator);
      const variables = extractFile(parsers, "lib/w.c", "c", `${text}\n`).symbols.filter((s) => s.kind === "global_variable");
      expect(variables.map((s) => s.signature)).toEqual(["num first = {1};", "num second = {2};"]);
    }
  });

  for (const { form, lang, lines, nodes } of FORMS) {
    test(form, () => {
      const file = lang === "c" ? "lib/m.c" : "lib/m.cc";
      expect(nodesOf(file, lang, `${lines.join("\n")}\n`)).toEqual(nodes);
      expect(nodesOf(file, lang, `${lines.join(" ")}\n`)).toEqual(nodes);
    });
  }
});

describe("every C field is a node", () => {
  test("each member of a struct or union with a tag or a typedef name is one field; an anonymous union's members are the struct's", () => {
    const fields = fieldsOf(extractC().symbols);
    expect(lineMap(fields)).toEqual(Object.fromEntries(Object.entries(C_FIELDS).map(([name, f]) => [name, f.lines])));
    expect(fields).toHaveLength(Object.keys(C_FIELDS).length);
  });

  test("a C field is held by its type and exported when its type is: C has no access control", () => {
    const { symbols } = extractC();
    for (const f of fieldsOf(symbols)) {
      const holder = typeRow(symbols, C_FIELDS[f.qualified_name]!.holder);
      expect(holder).toBeGreaterThanOrEqual(0);
      expect([f.qualified_name, f.parent, f.exported]).toEqual([f.qualified_name, holder, 1]);
    }
    const names = fieldsOf(symbols).map((s) => s.qualified_name);
    for (const name of ["jar.x", "jar.y", "TIGHT", "lid_kind.TIGHT", "shelf", "other"]) expect(names).not.toContain(name);
    expect(symbols.filter((s) => s.kind === "global_variable").map((s) => s.qualified_name)).toEqual(["shelf"]);
  });
});

describe("a field follows its holder's reach and export", () => {
  const fieldRows = (symbols: ExtractedSymbol[]) => fieldsOf(symbols).map((s) => [s.qualified_name, s.exported]);

  test("a C type declared inside a function has no field nodes, and the type is still a node", () => {
    const src = ["int f(void) { struct node { int v; } n; return n.v; }", "int g(void) { struct node { int v; } n; return n.v; }", "struct top { int w; };", ""].join("\n");
    const { symbols } = extractFile(parsers, "local/node.c", "c", src);
    expect(fieldRows(symbols)).toEqual([["top.w", 1]]);
    expect(symbols.filter((s) => s.kind === "type" && s.qualified_name === "node").map((s) => s.reach)).toEqual(["nested", "nested"]);
  });

  test("a C++ class declared inside a function, and a class nested in it, have no field nodes; the types are still nodes", () => {
    const src = [
      "int f() {",
      "  struct node { int v; struct inner { int w; }; static int k; union { int a; }; } n;",
      "  return n.v;",
      "}",
      "struct Outer { struct Inner { int x; }; };",
      "",
    ].join("\n");
    const { symbols } = extractFile(parsers, "local/node.cc", "cpp", src);
    expect(fieldRows(symbols)).toEqual([["Outer.Inner.x", 1]]);
    const types = symbols.filter((s) => s.kind === "type").map((s) => [s.qualified_name, s.reach]);
    expect(types).toContainEqual(["node", "nested"]);
    expect(types).toContainEqual(["inner", "nested"]);
  });

  test("a C++ field is exported only when it is public and its holder is exported", () => {
    const src = [
      "namespace {",
      "class Hidden { public: int x; private: int y; };",
      "}",
      "class Shown {",
      " public:",
      "  int a;",
      "  struct Pub { int p; };",
      " private:",
      "  struct Priv { int q; };",
      "};",
      "",
    ].join("\n");
    const { symbols } = extractFile(parsers, "reach/hidden.cc", "cpp", src);
    expect(Object.fromEntries(fieldRows(symbols))).toEqual({ "Hidden.x": 0, "Hidden.y": 0, "Shown.a": 1, "Shown.Pub.p": 1, "Shown.Priv.q": 0 });
  });

  test("`extern \"C\" int ec;` with no initial value in a named namespace makes no node; with one, or in braces, it is a field", () => {
    const src = ['namespace shop {', 'extern "C" int ec;', 'extern "C" int ed = 1;', 'extern "C" { int ee; }', '}', 'extern "C" int eg;', 'extern "C" int eh = 2;', ""].join("\n");
    const { symbols } = extractFile(parsers, "link/c.cc", "cpp", src);
    expect(fieldRows(symbols)).toEqual([["shop.ed", 1], ["shop.ee", 1]]);
    expect(symbols.some((s) => s.qualified_name.endsWith("ec"))).toBe(false);
    // At file level the same form is no global variable either.
    expect(symbols.filter((s) => s.kind === "global_variable").map((s) => s.qualified_name)).toEqual(["eh"]);
  });
});

describe("a field named like a function or a type changes no call's answer", () => {
  let project: string;
  beforeEach(() => {
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-c-fields-")));
    git(project, "init", "-q", "-b", "main");
  });
  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  const C_SAME_NAMES = [
    "int helper(void) { return 0; }", // 1
    "struct box { int helper; int box; };", // 2: fields named like the function and the tag
    "typedef struct { int row; } row;", // 3
    "int use(void) { return helper(); }", // 4: resolves to the function
    "",
  ].join("\n");

  const CPP_SAME_NAMES = [
    "int tally() { return 1; }", // 1
    "struct Dial {};", // 2
    "struct Meter {", // 3
    "  int tally;", // 4: named like the function
    "  int Dial;", // 5: named like the type
    "  int Level();", // 6
    "  int Sum() { return Level(); }", // 7: resolves to Meter.Level
    "  Meter* Copy() { return new Meter(); }", // 8: resolves to the class
    "};", // 9
    "int Meter::Level() { return 2; }", // 10
    "namespace gauge { int run; }", // 11: a namespace field named like the function below
    "int run() { return tally(); }", // 12: resolves to the function
    "int Main() { return run(); }", // 13: resolves to the function
    "",
  ].join("\n");

  type CallRow = { src: string; dst_name: string; line: number; dst: string | null; call_state: string };

  async function built(files: Record<string, string>): Promise<Database> {
    const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files });
    const db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "a", { force: true, strategy: "name-based" });
    return db;
  }

  function calls(db: Database): CallRow[] {
    return db
      .query(
        `SELECT s.qualified_name AS src, e.dst_name, e.line, d.kind || ' ' || d.qualified_name AS dst, e.call_state
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'a' AND e.call_state IS NOT NULL ORDER BY s.path, e.pos`,
      )
      .all() as CallRow[];
  }

  test("each call keeps its owner, state and target in C and C++", async () => {
    const db = await built({ "same/names.c": C_SAME_NAMES, "same/names.cc": CPP_SAME_NAMES });
    try {
      const fields = db.query("SELECT path, qualified_name FROM symbols WHERE layer = 'a' AND kind = 'field' ORDER BY path, qualified_name").all();
      expect(fields).toEqual([
        { path: "same/names.c", qualified_name: "box.box" },
        { path: "same/names.c", qualified_name: "box.helper" },
        { path: "same/names.c", qualified_name: "row.row" },
        { path: "same/names.cc", qualified_name: "Meter.Dial" },
        { path: "same/names.cc", qualified_name: "Meter.tally" },
        { path: "same/names.cc", qualified_name: "gauge.run" },
      ]);
      expect(calls(db).map(({ src, dst_name, line, dst, call_state }) => [src, dst_name, line, call_state, dst])).toEqual([
        ["use", "helper", 4, "resolved", "function helper"],
        ["Meter.Sum", "Level", 7, "resolved", "method Meter.Level"],
        ["Meter.Copy", "Meter", 8, "resolved", "type Meter"],
        ["run", "tally", 12, "resolved", "function tally"],
        ["Main", "run", 13, "resolved", "function run"],
      ]);
    } finally {
      db.close();
    }
  });
});

describe("the field coverage test against libclang", () => {
  test.skipIf(!HAS_LIBCLANG)("the fixtures' field lines match clang's one to one (skipped without CODE_GRAPH_LIBCLANG and its Python binding)", () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-c-fields-clang-")));
    try {
      writeFileSync(path.join(dir, "cart.cc"), CPP);
      writeFileSync(path.join(dir, "jar.c"), C);
      const database = path.join(dir, "compile_commands.json");
      writeFileSync(
        database,
        JSON.stringify([
          { directory: dir, file: "cart.cc", arguments: ["clang++", "-std=c++17", "-c", "cart.cc"] },
          { directory: dir, file: "jar.c", arguments: ["clang", "-std=c11", "-c", "jar.c"] },
        ]),
      );
      const ref = cGroundTruth(dir, database);
      const have = (fields: ExtractedSymbol[]) => fields.map((s) => `${s.start_line}-${s.end_line}`);
      for (const [file, fields] of [
        ["cart.cc", fieldsOf(extractCpp().symbols)],
        ["jar.c", fieldsOf(extractC().symbols)],
      ] as const) {
        const answer = ref.fields[file] ?? [];
        expect({ file, missing: surplus(answer, have(fields)), extra: surplus(have(fields), answer) }).toEqual({ file, missing: [], extra: [] });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
