// A string of code counts as SQL only when its statement is complete (trustmybot/tmb#350,
// CODE_GRAPH.md "Data sources: cases", edge case 8): a DELETE with no FROM and no WHERE, a CREATE
// TABLE with no body and a COPY to or from an unquoted file name may be labels ("Delete row",
// "Create table manually", "Copy name to clipboard") and give nothing in TypeScript, Python and
// bash. An .sql file reads them as before, and complete statements in strings keep their edges.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readSql } from "../../src/languages/sql/parser.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  // Labels in TypeScript, one per function; one through a same-file constant, read filled in.
  "src/labels.ts": [
    'const ROW = "row";',
    "export function deleteLabel() {",
    '  return "Delete row";',
    "}",
    "export function createLabel() {",
    '  return "Create table manually";',
    "}",
    "export function copyLabel() {",
    '  return "Copy name to clipboard";',
    "}",
    "export function filledLabel() {",
    "  return `Delete ${ROW}`;",
    "}",
    "export function selectSentence() {",
    '  return "Select one from the list";',
    "}",
    "export function deleteSentence() {",
    '  return "Delete from cart";',
    "}",
    "export function truncateSentence() {",
    '  return "Truncate text";',
    "}",
    "",
  ].join("\n"),
  "src/labels.py": [
    "def delete_label():",
    '    return "Delete row"',
    "",
    "def create_label():",
    '    return "Create table manually"',
    "",
    "def copy_label():",
    '    return "Copy name to clipboard"',
    "",
    "def select_sentence():",
    '    return "Select one from the list"',
    "",
    "def delete_sentence():",
    '    return "Delete from cart"',
    "",
    "def truncate_sentence():",
    '    return "Truncate text"',
    "",
  ].join("\n"),
  "scripts/labels.sh": [
    "#!/bin/bash",
    "delete_label() {",
    '  echo "Delete row"',
    "}",
    "create_label() {",
    '  echo "Create table manually"',
    "}",
    "copy_label() {",
    '  echo "Copy name to clipboard"',
    "}",
    "select_sentence() {",
    '  echo "Select one from the list"',
    "}",
    "delete_sentence() {",
    '  echo "Delete from cart"',
    "}",
    "truncate_sentence() {",
    '  echo "Truncate text"',
    "}",
    "",
  ].join("\n"),
  // The same three shapes in an .sql file are read as before.
  "db/bare.sql": "DELETE row_bin;\nCREATE TABLE draft_bin;\nCOPY name_bin TO clipboard;\n",
  // Complete statements in strings keep their edges.
  "src/complete.ts": [
    "declare const db: { run(s: string): unknown };",
    "export function deleteFrom() {",
    '  return db.run("DELETE FROM trays");',
    "}",
    "export function deleteWhere() {",
    '  return db.run("DELETE trays WHERE id = 1");',
    "}",
    "export function createColumns() {",
    '  return db.run("CREATE TABLE bins (id INTEGER)");',
    "}",
    "export function createAs() {",
    '  return db.run("CREATE TABLE bin_copy AS SELECT * FROM bins");',
    "}",
    "export function copyFile() {",
    "  return db.run(\"COPY bins FROM '/data/bins.csv'\");",
    "}",
    "export function copyStdin() {",
    '  return db.run("COPY trays FROM STDIN");',
    "}",
    "export function mixed() {",
    '  return db.run("Delete row; DELETE FROM lids");',
    "}",
    "",
  ].join("\n"),
  "src/complete.py": [
    "def delete_from(cur):",
    '    cur.execute("DELETE FROM trays")',
    "",
    "def copy_file(cur):",
    "    cur.execute(\"COPY bins TO '/data/bins.csv'\")",
    "",
  ].join("\n"),
  "scripts/complete.sh": "#!/bin/bash\nload() {\n  psql -c \"COPY trays FROM STDIN\"\n}\n",
  // Statements not written as a sentence keep their edges: lowercase, uppercase, or with a
  // character other than a letter or whitespace.
  "src/kept.ts": [
    "declare const db: { run(s: string): unknown };",
    "export function lowerDelete() {",
    '  return db.run("delete from carts");',
    "}",
    "export function upperDelete() {",
    '  return db.run("DELETE FROM baskets");',
    "}",
    "export function starSelect() {",
    '  return db.run("Select * from users");',
    "}",
    "export function whereSelect() {",
    '  return db.run("Select id from accounts where x = 1");',
    "}",
    "export function upperSelect() {",
    '  return db.run("SELECT name FROM people");',
    "}",
    "",
  ].join("\n"),
  "src/kept.py": [
    "def lower_delete(cur):",
    '    cur.execute("delete from carts")',
    "",
    "def star_select(cur):",
    '    cur.execute("Select * from users")',
    "",
  ].join("\n"),
  "scripts/kept.sh": "#!/bin/bash\nclean() {\n  psql -c \"delete from carts\"\n}\n",
  // The same sentence-case statement in an .sql file is read as before.
  "db/sentence.sql": "Delete from carts_bin\n",
};

let project: string;
let store: Store;
let links: string[];
let tables: string[];

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-sql-labels-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  await indexProject(project, store, { rebuild: false });
  const view = await openView(project, store);
  try {
    const rows = view.db
      .query(
        `SELECT s.qualified_name AS src, s.path AS path, e.kind AS kind, d.qualified_name AS name
           FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = ? AND d.kind = 'data_source'`,
      )
      .all(view.layer) as { src: string; path: string; kind: string; name: string }[];
    links = rows.map((r) => `${r.path}:${r.src} ${r.kind} ${r.name}`).sort();
    const nodes = view.db.query(`SELECT qualified_name AS name FROM symbols WHERE layer = ? AND kind = 'data_source'`).all(view.layer) as {
      name: string;
    }[];
    tables = nodes.map((n) => n.name).sort();
  } finally {
    view.db.close();
  }
});

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

const linksOf = (file: string) => links.filter((l) => l.startsWith(`${file}:`));

describe("an incomplete statement in a string of code gives nothing", () => {
  test("TypeScript: Delete row, Create table manually, Copy name to clipboard, and one filled in from a constant", () => {
    expect(linksOf("src/labels.ts")).toEqual([]);
  });

  test("Python", () => {
    expect(linksOf("src/labels.py")).toEqual([]);
  });

  test("bash", () => {
    expect(linksOf("scripts/labels.sh")).toEqual([]);
  });

  test("no table node is made from a label", () => {
    for (const name of ["row", "manually", "name", "the", "cart", "text"]) expect(tables).not.toContain(name);
  });

  test("a string of several statements drops only its incomplete ones", () => {
    expect(linksOf("src/complete.ts").filter((l) => l.includes(":mixed "))).toEqual(["src/complete.ts:mixed writes_data lids"]);
  });
});

describe("a statement written as a sentence in a string of code gives nothing", () => {
  const sentences = (file: string) => linksOf(file).filter((l) => /[:.](select|delete|truncate)_?[Ss]entence /.test(l));

  test("TypeScript, Python and bash: Select one from the list, Delete from cart, Truncate text", () => {
    expect(sentences("src/labels.ts")).toEqual([]);
    expect(sentences("src/labels.py")).toEqual([]);
    expect(sentences("scripts/labels.sh")).toEqual([]);
  });

  test("lowercase, uppercase or punctuated statements keep their tables", () => {
    expect(linksOf("src/kept.ts")).toEqual([
      "src/kept.ts:lowerDelete writes_data carts",
      "src/kept.ts:starSelect reads_data users",
      "src/kept.ts:upperDelete writes_data baskets",
      "src/kept.ts:upperSelect reads_data people",
      "src/kept.ts:whereSelect reads_data accounts",
    ]);
    expect(linksOf("src/kept.py")).toEqual(["src/kept.py:lower_delete writes_data carts", "src/kept.py:star_select reads_data users"]);
    expect(linksOf("scripts/kept.sh")).toEqual(["scripts/kept.sh:clean writes_data carts"]);
  });

  test("an .sql file reads a sentence-case statement as before", () => {
    expect(linksOf("db/sentence.sql")).toEqual(["db/sentence.sql:db/sentence.sql writes_data carts_bin"]);
  });
});

describe("an .sql file reads the same shapes as before", () => {
  test("DELETE with no FROM, a bare CREATE TABLE and COPY to an unquoted name give their tables", () => {
    expect(linksOf("db/bare.sql")).toEqual([
      "db/bare.sql:db/bare.sql reads_data name_bin",
      "db/bare.sql:db/bare.sql writes_data draft_bin",
      "db/bare.sql:db/bare.sql writes_data row_bin",
    ]);
  });
});

describe("complete statements in strings keep their edges", () => {
  test("TypeScript: DELETE FROM, DELETE ... WHERE, CREATE TABLE (...), CREATE TABLE AS SELECT, COPY FROM 'file', COPY FROM STDIN", () => {
    expect(linksOf("src/complete.ts").filter((l) => !l.includes(":mixed "))).toEqual([
      "src/complete.ts:copyFile writes_data bins",
      "src/complete.ts:copyStdin writes_data trays",
      "src/complete.ts:createAs reads_data bins",
      "src/complete.ts:createAs writes_data bin_copy",
      "src/complete.ts:createColumns writes_data bins",
      "src/complete.ts:deleteFrom writes_data trays",
      "src/complete.ts:deleteWhere writes_data trays",
    ]);
  });

  test("Python and bash", () => {
    expect(linksOf("src/complete.py")).toEqual(["src/complete.py:copy_file reads_data bins", "src/complete.py:delete_from writes_data trays"]);
    expect(linksOf("scripts/complete.sh")).toEqual(["scripts/complete.sh:load writes_data trays"]);
  });
});

describe("the parser reports each statement's completeness from its shape and tokens", () => {
  const completeness = (text: string) => readSql(text, "").map((s) => s.complete);

  test("the three incomplete shapes, and what makes each complete", () => {
    expect(completeness("DELETE t")).toEqual([false]);
    expect(completeness("DELETE FROM t")).toEqual([true]);
    expect(completeness("DELETE t WHERE a = 1")).toEqual([true]);
    expect(completeness("CREATE TABLE t")).toEqual([false]);
    expect(completeness("CREATE TABLE t ()")).toEqual([true]);
    expect(completeness("CREATE TABLE t LIKE u")).toEqual([true]);
    expect(completeness("CREATE TABLE t CLONE u")).toEqual([true]);
    expect(completeness("COPY t TO f")).toEqual([false]);
    expect(completeness('COPY t TO "f"')).toEqual([true]);
    expect(completeness("COPY t TO STDOUT")).toEqual([true]);
    expect(completeness("COPY t FROM PROGRAM 'gunzip f'")).toEqual([true]);
  });

  test("any other statement is complete, a label shaped like a full statement included", () => {
    expect(completeness("Select one from the list")).toEqual([true]);
    expect(completeness("INSERT INTO t VALUES (1)")).toEqual([true]);
  });

  test("the rule holds no list of label words", () => {
    const index = readFileSync(path.join(import.meta.dir, "../../src/languages/sql/index.ts"), "utf8");
    const crate = readFileSync(path.join(import.meta.dir, "../../src/languages/sql/parser/src/lib.rs"), "utf8");
    for (const word of ["clipboard", "manually", "row"]) {
      expect(index).not.toMatch(new RegExp(`['"]${word}['"]`, "i"));
      expect(crate).not.toMatch(new RegExp(`"${word}"`, "i"));
    }
  });
});
