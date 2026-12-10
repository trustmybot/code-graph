// The functions a macro's expansion defines are nodes of type-based resolution, from clangd's
// document symbols (trustmybot/tmb#431). The answers are shapes clangd 23.1.0 gave on real files,
// written here as literals: a test macro (a class on the call's head line, holding constructors,
// operators and a declared `TestBody`, and beside it `X_Test::TestBody` defined over the call and its
// body) and a generator macro (nine functions, each defined over the whole call). No test runs a
// real clangd: the end-to-end tests put a stand-in on PATH that answers these shapes.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, madeExtraction } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { UNTAGGED_NOTE } from "../../src/languages/c/clangd.ts";
import { type DocumentSymbol, macroFunctions, type ParserNode } from "../../src/languages/c/macro-functions.ts";
import type { Extraction } from "../../src/languages/contract.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(30_000);

/** A range over lines `from` to `to`, from 0 as clangd counts them, to column `endColumn` of the last. */
const span = (from: number, to: number, endColumn = 1) => ({ start: { line: from, character: 0 }, end: { line: to, character: endColumn } });

/** A test macro's call over lines `from` to `to` (from 0), as clangd lists it: the class and its members on the head line, the body's definition beside it. */
function testMacro(name: string, cls: string, from: number, to: number): DocumentSymbol {
  const head = span(from, from, 21);
  return {
    name,
    kind: 15,
    detail: "(DBTest, Empty)",
    range: span(from, to),
    children: [
      {
        name: cls,
        kind: 5,
        detail: "class",
        range: head,
        tags: [18, 19],
        children: [
          { name: cls, kind: 9, detail: "()", range: head, tags: [5, 18, 19] },
          { name: `~${cls}`, kind: 9, range: head, tags: [5, 15, 18, 19] },
          { name: "operator=", kind: 6, detail: `${cls} &(const ${cls} &)`, range: head, tags: [5, 18, 19] },
          { name: "TestBody", kind: 6, detail: "void ()", range: head, tags: [2, 15, 18] },
          { name: "test_info_", kind: 7, detail: "::testing::TestInfo *const", range: head, tags: [2, 8, 18, 20] },
        ],
      },
      { name: `${cls}::test_info_`, kind: 7, detail: "::testing::TestInfo *const", range: head, tags: [2, 8, 18, 19, 20] },
      { name: `${cls}::TestBody`, kind: 6, detail: "void ()", range: span(from, to), tags: [2, 15, 18, 19] },
    ],
  };
}

const GENERATED = ["INSERT_COLOR", "REMOVE_COLOR", "REMOVE", "INSERT", "FIND", "NFIND", "NEXT", "PREV", "MINMAX"].map((op) => `uv__signal_tree_s_RB_${op}`);

/** A generator macro's call over lines `from` to `to` (from 0): nine functions, each defined over the whole call. */
function generatorMacro(name: string, from: number, to: number): DocumentSymbol {
  return {
    name,
    kind: 15,
    detail: "(uv__signal_tree_s, uv_signal_s, tree_entry, uv__signal_compare)",
    range: span(from, to, 38),
    children: GENERATED.map((fn) => ({ name: fn, kind: 12, detail: "void (struct uv__signal_tree_s *)", range: span(from, to, 38), tags: [8, 18, 19] })),
  };
}

/** The tags taken off every symbol, as a clangd that sends none answers. */
const untagged = (symbols: readonly DocumentSymbol[]): DocumentSymbol[] =>
  symbols.map(({ tags: _tags, children, ...s }) => ({ ...s, ...(children ? { children: untagged(children) } : {}) }));

const NAMESPACE = (children: DocumentSymbol[]): DocumentSymbol => ({ name: "leveldb", kind: 3, range: span(0, 9), tags: [18], children });

describe("macroFunctions", () => {
  test("a test macro's body, defined directly under the call, renames the parser's node over the same lines, named after the macro; no member of its class is a node", () => {
    const nodes: ParserNode[] = [{ index: 4, name: "TEST_F", start: 3, end: 6 }];
    const { made, untagged: none } = macroFunctions("db/db_test.cc", [NAMESPACE([testMacro("TEST_F", "DBTest_Empty_Test", 2, 5)])], nodes);
    expect(none).toBe(false);
    expect(made).toEqual([{ node: 4, name: "DBTest_Empty_Test.TestBody", kind: "method" }]);
  });

  test("with no parser node over its lines, a test macro's body is a new node with clangd's name and lines", () => {
    const { made } = macroFunctions("db/db_test.cc", [testMacro("TEST_F", "DBTest_Empty_Test", 2, 5)], []);
    expect(made).toEqual([{ path: "db/db_test.cc", name: "DBTest_Empty_Test.TestBody", kind: "method", start: 3, end: 6, signature: "DBTest_Empty_Test::TestBody void ()" }]);
  });

  test("a generator macro's nine functions are nine nodes, each over the whole call", () => {
    const { made } = macroFunctions("src/unix/signal.c", [generatorMacro("RB_GENERATE_STATIC", 57, 59)], [{ index: 0, name: "uv__signal_handler", start: 62, end: 80 }]);
    expect(made.map((m) => ("path" in m ? [m.name, m.kind, m.start, m.end] : m))).toEqual(GENERATED.map((fn) => [fn, "function", 58, 60]));
  });

  test("when the parser read the call as one function over the same lines, it is renamed once and the other functions are added: none doubled", () => {
    const { made } = macroFunctions("src/unix/signal.c", [generatorMacro("RB_GENERATE_STATIC", 57, 59)], [{ index: 2, name: "RB_GENERATE_STATIC", start: 58, end: 60 }]);
    expect(made[0]).toEqual({ node: 2, name: GENERATED[0]!, kind: "function" });
    expect(made.slice(1).map((m) => ("path" in m ? m.name : null))).toEqual(GENERATED.slice(1));
  });

  test("a symbol under a macro call tagged only a declaration is no node", () => {
    const prototypes: DocumentSymbol = {
      name: "RB_PROTOTYPE_STATIC",
      kind: 15,
      range: span(10, 10, 40),
      children: GENERATED.map((fn) => ({ name: fn, kind: 12, range: span(10, 10, 40), tags: [8, 18] })),
    };
    expect(macroFunctions("src/unix/signal.c", [prototypes], []).made).toEqual([]);
  });

  test("a function defined under a symbol that is no macro call is no node: the parser reads it", () => {
    const written: DocumentSymbol = { name: "BuildTable", kind: 12, range: span(16, 79), tags: [18, 19] };
    expect(macroFunctions("db/builder.cc", [NAMESPACE([written])], []).made).toEqual([]);
  });

  test("a parser node of the same name that starts on the function's first line is kept alone: nothing is added", () => {
    const wrap: DocumentSymbol = { name: "WRAP", kind: 15, range: span(4, 8), children: [{ name: "ripen", kind: 12, range: span(4, 8), tags: [18, 19] }] };
    expect(macroFunctions("orchard/tree.c", [wrap], [{ index: 1, name: "ripen", start: 5, end: 8 }]).made).toEqual([]);
  });

  test("an answer with no tags, as from a clangd that sends none, adds nothing and says so", () => {
    const answer = untagged([NAMESPACE([testMacro("TEST_F", "DBTest_Empty_Test", 2, 5)]), generatorMacro("RB_GENERATE_STATIC", 20, 22)]);
    expect(macroFunctions("db/db_test.cc", answer, [{ index: 0, name: "TEST_F", start: 3, end: 6 }])).toEqual({ made: [], untagged: true });
  });

  test("an empty answer, and none, add nothing and are not untagged", () => {
    expect(macroFunctions("a.c", [], [])).toEqual({ made: [], untagged: false });
    expect(macroFunctions("a.c", null, [])).toEqual({ made: [], untagged: false });
  });

  test("the rule names no macro: it reads only kinds, tags, nesting and ranges", () => {
    const source = readFileSync(path.join(import.meta.dir, "../../src/languages/c/macro-functions.ts"), "utf8");
    const code = source.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(code).not.toMatch(/TEST|GENERATE|RB_|MATCHER|gtest/i);
  });
});

describe("madeExtraction", () => {
  const extraction: Extraction = {
    symbols: [
      { kind: "file", qualified_name: "db/db_test.cc", signature: "", doc: "", start_line: 1, end_line: 9, body_hash: "", exported: 0 },
      { kind: "type", qualified_name: "leveldb", signature: "", doc: "", start_line: 1, end_line: 8, body_hash: "", exported: 1, parent: 0 },
      { kind: "function", qualified_name: "leveldb.TEST_F", signature: "TEST_F(DBTest, Empty)", doc: "", start_line: 3, end_line: 6, body_hash: "h", exported: 1, parent: 1 },
    ],
    edges: [],
  } as unknown as Extraction;

  test("a renamed symbol takes the new name and kind on its own lines; an added one follows the file's symbols, held by the file", () => {
    const made = madeExtraction(extraction, new Map([[2, { name: "DBTest_Empty_Test.TestBody", kind: "method" as const }]]), [
      { path: "db/db_test.cc", name: "uv_f", kind: "function", start: 8, end: 8, signature: "uv_f void ()" },
    ]);
    expect(made.symbols[2]).toMatchObject({ kind: "method", qualified_name: "DBTest_Empty_Test.TestBody", start_line: 3, end_line: 6, parent: 1 });
    expect(made.symbols[3]).toMatchObject({ kind: "function", qualified_name: "uv_f", start_line: 8, end_line: 8, parent: 0, signature: "uv_f void ()" });
    expect(extraction.symbols[2]!.qualified_name).toBe("leveldb.TEST_F");
  });
});

// A stand-in for clangd: it reports a supported version and answers each request as clangd 23.1.0
// did, with the document symbols given by file.
function standIn(dir: string, symbols: Record<string, DocumentSymbol[]>): void {
  const script = `#!${process.execPath}
if (process.argv.includes("--version")) { console.log("clangd version 23.1.0"); process.exit(0); }
const SYMBOLS = ${JSON.stringify(symbols)};
let buffer = Buffer.alloc(0);
const send = (m) => { const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...m })); process.stdout.write(Buffer.concat([Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n"), body])); };
process.stdin.on("data", (data) => {
  buffer = Buffer.concat([buffer, data]);
  for (;;) {
    const head = buffer.indexOf("\\r\\n\\r\\n");
    if (head < 0) return;
    const length = Number(/Content-Length: *(\\d+)/i.exec(buffer.subarray(0, head).toString())[1]);
    if (buffer.length < head + 4 + length) return;
    const m = JSON.parse(buffer.subarray(head + 4, head + 4 + length).toString());
    buffer = buffer.subarray(head + 4 + length);
    if (m.method === "exit") process.exit(0);
    if (m.method === "textDocument/didOpen") send({ method: "textDocument/publishDiagnostics", params: { uri: m.params.textDocument.uri, diagnostics: [] } });
    if (m.id === undefined) continue;
    if (m.method === "initialize") send({ id: m.id, result: { capabilities: {} } });
    else if (m.method === "textDocument/documentLink") send({ id: m.id, result: [] });
    else if (m.method === "textDocument/documentSymbol") {
      const file = Object.keys(SYMBOLS).find((f) => m.params.textDocument.uri.endsWith("/" + f));
      send({ id: m.id, result: file === undefined ? [] : SYMBOLS[file] });
    } else send({ id: m.id, result: null });
  }
});
`;
  writeFileSync(path.join(dir, "clangd"), script);
  chmodSync(path.join(dir, "clangd"), 0o755);
}

const DB_TEST_CC = ["namespace leveldb {", "", "TEST_F(DBTest, Empty) {", "  ASSERT_TRUE(db_ != nullptr);", "  Open();", "}", "", "}  // namespace leveldb", ""].join("\n");
const SIGNAL_C = ['#include "tree.h"', "", "RB_GENERATE_STATIC(uv__signal_tree_s,", "                   uv_signal_s, tree_entry,", "                   uv__signal_compare)", "", "static int ready(void) { return 1; }", ""].join("\n");

const ANSWERS: Record<string, DocumentSymbol[]> = {
  "db/db_test.cc": [NAMESPACE([testMacro("TEST_F", "DBTest_Empty_Test", 2, 5)])],
  "src/signal.c": [generatorMacro("RB_GENERATE_STATIC", 2, 4), { name: "ready", kind: 12, range: span(6, 6, 36), tags: [8, 18, 19] }],
};

describe("in a build", () => {
  let project: string;
  let bin: string;

  beforeEach(() => {
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-macro-")));
    bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-macro-bin-")));
    symlinkSync(spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim(), path.join(bin, "git"));
    setEnv("PATH", bin);
    git(project, "init", "-q", "-b", "main");
    git(project, "config", "user.email", "t@example.com");
    git(project, "config", "user.name", "t");
    const files: Record<string, string> = { "db/db_test.cc": DB_TEST_CC, "src/signal.c": SIGNAL_C, "src/tree.h": "#define RB_GENERATE_STATIC(a, b, c, d)\n" };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
      writeFileSync(path.join(project, file), text);
    }
    const entry = (file: string, driver: string) => ({ directory: project, command: `${driver} -c ${path.join(project, file)}`, file: path.join(project, file) });
    writeFileSync(path.join(project, "compile_commands.json"), JSON.stringify([entry("db/db_test.cc", "c++"), entry("src/signal.c", "cc")]));
    git(project, "add", "-A");
    git(project, "commit", "-q", "-m", "first");
  });

  afterEach(() => {
    restoreEnv();
    rmSync(project, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  });

  type Row = { path: string; kind: string; qualified_name: string; start_line: number; end_line: number };
  async function symbolsOf(strategy: "type-based" | "name-based"): Promise<{ rows: Row[]; note: string | null }> {
    const db: Database = openGraphDb(project, null);
    try {
      const stats = await buildLayer(db, project, git(project, "rev-parse", "HEAD"), "b", { force: true, strategy });
      const rows = db
        .query("SELECT path, kind, qualified_name, start_line, end_line FROM symbols WHERE layer = 'b' AND kind IN ('function', 'method') ORDER BY path, start_line, qualified_name")
        .all() as Row[];
      return { rows, note: stats.strategyNote };
    } finally {
      db.close();
    }
  }

  test("type-based resolution makes each macro-made function a node with clangd's name and lines; the call read as a function is renamed, not doubled", async () => {
    standIn(bin, ANSWERS);
    const { rows } = await symbolsOf("type-based");
    const cc = rows.filter((r) => r.path === "db/db_test.cc");
    expect(cc).toEqual([{ path: "db/db_test.cc", kind: "method", qualified_name: "DBTest_Empty_Test.TestBody", start_line: 3, end_line: 6 }]);
    const c = rows.filter((r) => r.path === "src/signal.c");
    expect(c.filter((r) => r.qualified_name === "ready")).toEqual([{ path: "src/signal.c", kind: "function", qualified_name: "ready", start_line: 7, end_line: 7 }]);
    expect(c.filter((r) => r.qualified_name !== "ready").map((r) => [r.qualified_name, r.start_line, r.end_line]).sort()).toEqual(GENERATED.map((fn) => [fn, 3, 5]).sort());
  });

  test("name-based resolution is unchanged: no function a macro defines is a node", async () => {
    standIn(bin, ANSWERS);
    const { rows } = await symbolsOf("name-based");
    expect(rows.map((r) => `${r.path}:${r.qualified_name}`)).toEqual(["db/db_test.cc:leveldb.TEST_F", "src/signal.c:ready"]);
  });

  test("a clangd that sends no tags adds no node, and the layer's note says why", async () => {
    standIn(bin, Object.fromEntries(Object.entries(ANSWERS).map(([file, symbols]) => [file, untagged(symbols)])));
    const { rows, note } = await symbolsOf("type-based");
    expect(rows.map((r) => `${r.path}:${r.qualified_name}`)).toEqual(["db/db_test.cc:leveldb.TEST_F", "src/signal.c:ready"]);
    expect(note).toContain(`c, cpp: clangd: ${UNTAGGED_NOTE}`);
  });
});
