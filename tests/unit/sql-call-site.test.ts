// A string of code is SQL by the call it goes to, not by its letter case (trustmybot/code-graph#45,
// src/languages/sql/README.md): an argument of a database call, a string bound to a name passed to
// one in the same file (an element of a list a loop hands to one too), a string marked
// `language=SQL`, or one given to a name that says SQL, in
// Python, TypeScript, JavaScript and bash. With no call and no marker, a string counts only when it
// holds a token an English label does not, so "Delete from cart", "DELETE FROM CART" and "Select one
// from the list" give no table.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/calls.py": [
    "def method(db):",
    '    db.execute("Select name from py_method")',
    "",
    "def receiver(self):",
    '    self.conn.execute("SELECT NAME FROM py_receiver")',
    "",
    "def bare():",
    '    execute("Select name from py_bare")',
    "",
    "def keyword(cur):",
    '    cur.execute(sql="Select name from py_keyword")',
    "",
    "def text_call():",
    '    return text("Select name from py_text")',
    "",
    "def branch(db, a):",
    '    db.execute("Select name from py_then" if a else "Select name from py_else")',
    "",
    "def second(db):",
    '    db.execute("x", "Select name from py_second")',
    "",
  ].join("\n"),
  "src/calls.ts": [
    "declare const db: { query(s: string): unknown; prepare(s: string): unknown };",
    "declare const prisma: { $queryRaw(s: TemplateStringsArray): unknown };",
    "declare function sql(s: TemplateStringsArray): unknown;",
    "declare const Prisma: { sql(s: TemplateStringsArray): unknown };",
    "export function method() {",
    '  return db.query("Select name from ts_method");',
    "}",
    "export function prepared() {",
    '  return db.prepare("DELETE FROM ts_prepared");',
    "}",
    "export function tagged() {",
    "  return sql`Select name from ts_tagged`;",
    "}",
    "export function memberTag() {",
    "  return Prisma.sql`Select name from ts_member_tag`;",
    "}",
    "export function raw() {",
    "  return prisma.$queryRaw`Select name from ts_raw`;",
    "}",
    "",
  ].join("\n"),
  "src/calls.js": ["export function method(db) {", '  return db.all("Select name from js_method");', "}", ""].join("\n"),
  "scripts/calls.sh": [
    "#!/bin/bash",
    "argument() {",
    '  psql -c "Select name from sh_argument"',
    "}",
    "heredoc() {",
    "  sqlite3 app.db <<EOF",
    "Select name from sh_heredoc",
    "EOF",
    "}",
    "path() {",
    "  /usr/bin/mysql -e 'Select name from sh_path'",
    "}",
    "",
  ].join("\n"),
  // Labels: no call, no marker and no token only SQL writes.
  "src/labels.py": [
    "def lower():",
    '    return "Delete from cart"',
    "",
    "def upper():",
    '    return "DELETE FROM CART"',
    "",
    "def sentence():",
    '    return "Select one from the list"',
    "",
    "def other_call():",
    '    show("Delete from basket")',
    "",
  ].join("\n"),
  "src/labels.ts": [
    "declare function show(s: string): void;",
    "export function lower() {",
    '  return "Delete from cart";',
    "}",
    "export function upper() {",
    '  return "DELETE FROM CART";',
    "}",
    "export function sentence() {",
    '  return "Select one from the list";',
    "}",
    "export function otherCall() {",
    '  show("Delete from basket");',
    "}",
    "",
  ].join("\n"),
  "scripts/labels.sh": [
    "#!/bin/bash",
    "lower() {",
    '  echo "Delete from cart"',
    "}",
    "upper() {",
    '  echo "DELETE FROM CART"',
    "}",
    "sentence() {",
    '  echo "Select one from the list"',
    "}",
    "",
  ].join("\n"),
  // A string bound to a name that the same file passes to a database call.
  "src/bound.py": ["def run(db):", '    query_text = "Select name from py_bound"', "    db.execute(query_text)", ""].join("\n"),
  "src/bound.ts": [
    "declare const db: { query(s: string): unknown };",
    "export function run() {",
    '  const q = "Select name from ts_bound";',
    "  return db.query(q);",
    "}",
    "",
  ].join("\n"),
  "scripts/bound.sh": ["#!/bin/bash", "run() {", '  Q="Select name from sh_bound"', '  psql -c "$Q"', "}", ""].join("\n"),
  // A list a loop hands, element by element, to a database call.
  "src/looped.py": [
    'MIGRATIONS = ["Alter table py_looped add column note text", "Drop table py_looped_old"]',
    "",
    "def migrate(db):",
    "    for step in MIGRATIONS:",
    "        db.execute(step)",
    "",
  ].join("\n"),
  "src/looped.ts": [
    "declare const db: { run(s: string): unknown };",
    'const MIGRATIONS = ["Alter table ts_looped add column note text", "Drop table ts_looped_old"];',
    "export function migrate() {",
    "  for (const statement of MIGRATIONS) db.run(statement);",
    "}",
    'export const joined = db.run(["Delete from ts_joined", "where note is null"].join(" "));',
    "",
  ].join("\n"),
  // Python: a parameter pytest gives a name that says SQL, a function so named that returns the
  // string (joined or not), and a comparison with a name so named.
  "tests/test_named.py": [
    "import pytest",
    "",
    '@pytest.mark.parametrize("good_sql", ["Select a from py_param_one"])',
    "def test_one(good_sql):",
    "    check(good_sql)",
    "",
    '@pytest.mark.parametrize("label,sql", [("x", ["Drop table py_param_row"]), ("y", "Drop table py_param_other")])',
    "def test_rows(label, sql):",
    "    check(sql)",
    "",
    "def delete_sql(table):",
    '    return "\\n".join((f"Delete from py_returned", "where id = :id"))',
    "",
    "def test_compare(query):",
    '    assert query.sql == "Select id from py_compared"',
    "",
  ].join("\n"),
  // The same name, never passed to a database call, is no SQL.
  "src/unbound.py": ["def run(db):", '    label = "Select name from py_unbound"', "    show(label)", ""].join("\n"),
  // A `language=SQL` comment, on the line before or on the string's own line.
  "src/marked.py": [
    "def before():",
    "    # language=SQL",
    '    q = "Select name from py_marked"',
    "    return q",
    "",
    "def beside():",
    '    return "Select name from py_beside"  # Language=sql',
    "",
  ].join("\n"),
  "src/marked.ts": ["export function before() {", "  // language=SQL", '  return "Select name from ts_marked";', "}", ""].join("\n"),
  "scripts/marked.sh": ["#!/bin/bash", "before() {", "  # language=SQL", '  echo "Select name from sh_marked"', "}", ""].join("\n"),
  // A name that says SQL: a key, a variable, a keyword or a call so named.
  "src/named.py": [
    'PEOPLE_SQL = "Select name from py_named_constant"',
    "",
    "def params():",
    '    return {"sql": "Select name from py_named_key"}',
    "",
    "def analyze(conn):",
    '    return analyze_sql_tables(conn, "Select name from py_named_call")',
    "",
  ].join("\n"),
  "src/named.ts": [
    'export const peopleSql = "Select name from ts_named_constant";',
    'export const body = { query: "Select name from ts_named_key" };',
    "",
  ].join("\n"),
  // No call: a token only SQL writes keeps the string, in any case.
  "src/tokens.py": [
    "def star():",
    '    return "Select * from py_star"',
    "",
    "def where():",
    '    return "SELECT name FROM py_where WHERE id = ?"',
    "",
    "def columns():",
    '    return "create table py_columns (id integer)"',
    "",
    "def lines():",
    '    return """',
    "        Select name",
    "        from py_lines",
    '    """',
    "",
  ].join("\n"),
};

let project: string;
let store: Store;
let links: string[];
let tables: string[];

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-sql-call-site-")));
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

describe("a query in a database call is SQL in any letter case", () => {
  test("Python: a method on any receiver, a bare call, the sql keyword, SQLAlchemy's text and either branch of a conditional", () => {
    expect(linksOf("src/calls.py")).toEqual([
      "src/calls.py:bare reads_data py_bare",
      "src/calls.py:branch reads_data py_else",
      "src/calls.py:branch reads_data py_then",
      "src/calls.py:keyword reads_data py_keyword",
      "src/calls.py:method reads_data py_method",
      "src/calls.py:receiver reads_data py_receiver",
      "src/calls.py:text_call reads_data py_text",
    ]);
  });

  test("Python: only the first positional argument hands a database call its SQL", () => {
    expect(tables).not.toContain("py_second");
  });

  test("TypeScript: a method call, a sql tag, a tag ending in .sql and Prisma's $queryRaw", () => {
    expect(linksOf("src/calls.ts")).toEqual([
      "src/calls.ts:memberTag reads_data ts_member_tag",
      "src/calls.ts:method reads_data ts_method",
      "src/calls.ts:prepared writes_data ts_prepared",
      "src/calls.ts:raw reads_data ts_raw",
      "src/calls.ts:tagged reads_data ts_tagged",
    ]);
  });

  test("JavaScript", () => {
    expect(linksOf("src/calls.js")).toEqual(["src/calls.js:method reads_data js_method"]);
  });

  test("bash: an argument of a database client, a here-document handed to one, and a client named by its path", () => {
    expect(linksOf("scripts/calls.sh")).toEqual([
      "scripts/calls.sh:argument reads_data sh_argument",
      "scripts/calls.sh:heredoc reads_data sh_heredoc",
      "scripts/calls.sh:path reads_data sh_path",
    ]);
  });
});

describe("a label with no database call, no marker and no SQL-only token gives no table in any case", () => {
  test("Delete from cart, DELETE FROM CART, Select one from the list, and a label handed to a call that is no database's", () => {
    expect(linksOf("src/labels.py")).toEqual([]);
    expect(linksOf("src/labels.ts")).toEqual([]);
    expect(linksOf("scripts/labels.sh")).toEqual([]);
  });

  test("no table node is made from a label", () => {
    for (const name of ["cart", "CART", "the", "list", "basket"]) expect(tables).not.toContain(name);
  });
});

describe("a string bound to a name passed to a database call, or marked language=SQL, is SQL", () => {
  test("bound to a name the same file passes to a database call, in Python, TypeScript and bash", () => {
    expect(linksOf("src/bound.py")).toEqual(["src/bound.py:run reads_data py_bound"]);
    expect(linksOf("src/bound.ts")).toEqual(["src/bound.ts:run reads_data ts_bound"]);
    expect(linksOf("scripts/bound.sh")).toEqual(["scripts/bound.sh:run reads_data sh_bound"]);
  });

  test("the elements of a list a loop hands to a database call, and of an array joined into one, in Python and TypeScript", () => {
    expect(linksOf("src/looped.py")).toEqual([
      "src/looped.py:MIGRATIONS writes_data py_looped",
      "src/looped.py:MIGRATIONS writes_data py_looped_old",
    ]);
    expect(linksOf("src/looped.ts")).toEqual([
      "src/looped.ts:MIGRATIONS writes_data ts_looped",
      "src/looped.ts:MIGRATIONS writes_data ts_looped_old",
      "src/looped.ts:joined writes_data ts_joined",
    ]);
  });

  test("a name passed to no database call binds no SQL", () => {
    expect(linksOf("src/unbound.py")).toEqual([]);
  });

  test("a language=SQL comment on the line before or on the string's own line, in any case", () => {
    expect(linksOf("src/marked.py")).toEqual(["src/marked.py:before reads_data py_marked", "src/marked.py:beside reads_data py_beside"]);
    expect(linksOf("src/marked.ts")).toEqual(["src/marked.ts:before reads_data ts_marked"]);
    expect(linksOf("scripts/marked.sh")).toEqual(["scripts/marked.sh:before reads_data sh_marked"]);
  });

  test("a string given to a name that says SQL: a constant, a key, or an argument of a call so named", () => {
    expect(linksOf("src/named.py")).toEqual([
      "src/named.py:PEOPLE_SQL reads_data py_named_constant",
      "src/named.py:analyze reads_data py_named_call",
      "src/named.py:params reads_data py_named_key",
    ]);
    expect(linksOf("src/named.ts")).toEqual([
      "src/named.ts:body reads_data ts_named_key",
      "src/named.ts:peopleSql reads_data ts_named_constant",
    ]);
  });

  test("Python: a pytest parameter, the return value of a function and the other side of a comparison, named for SQL", () => {
    expect(linksOf("tests/test_named.py")).toEqual([
      "tests/test_named.py:delete_sql writes_data py_returned",
      "tests/test_named.py:test_compare reads_data py_compared",
      "tests/test_named.py:tests/test_named.py reads_data py_param_one",
      "tests/test_named.py:tests/test_named.py writes_data py_param_other",
      "tests/test_named.py:tests/test_named.py writes_data py_param_row",
    ]);
  });
});

describe("with no call, a token only SQL writes keeps a string in any case", () => {
  test("*, = and ?, a parenthesis, and a line break inside the string", () => {
    expect(linksOf("src/tokens.py")).toEqual([
      "src/tokens.py:columns writes_data py_columns",
      "src/tokens.py:lines reads_data py_lines",
      "src/tokens.py:star reads_data py_star",
      "src/tokens.py:where reads_data py_where",
    ]);
  });
});
