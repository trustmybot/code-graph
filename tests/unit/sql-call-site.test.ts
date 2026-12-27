// A string of code is SQL by the six rules of "SQL in strings" in src/languages/sql/README.md
// (trustmybot/code-graph#45), not by its letter case: an argument of a database call, a string bound
// to a name passed to one in the same file (an element of a list a loop hands to one too), a
// `language=SQL` marker, a name that says SQL, or a sign in its text, in Python, TypeScript,
// JavaScript and bash, or an argument a function of the repo hands on unchanged to a database call,
// in all of them but bash. A `language=` marker naming another language opts a string out. With no other
// rule, "Delete from cart", "DELETE FROM CART" and "Select one from the list" give no table.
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
    'for (const key in ["Delete from ts_keyed"]) db.run(key);',
    "",
  ].join("\n"),
  // Python: no rule makes these SQL: a parameter pytest gives a name that says SQL, a function so
  // named that returns the string (joined or not), and a comparison with a name so named.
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
    '    return analyze_sql_tables("Select name from py_named_call", conn)',
    "",
    "def second(conn):",
    '    return analyze_sql_tables(conn, "Select name from py_named_second")',
    "",
  ].join("\n"),
  "src/named.ts": [
    'export const peopleSql = "Select name from ts_named_constant";',
    'export const body = { query: "Select name from ts_named_key" };',
    "",
  ].join("\n"),
  // The edge cases of the planner's decision on #45, one function each.
  "src/edge.py": [
    "def not_lower():",
    '    x = "Delete from cart"',
    "",
    "def not_upper():",
    '    x = "DELETE FROM CART"',
    "",
    "def not_sentence():",
    '    x = "Select one from the list"',
    "",
    "def not_wrapped():",
    '    x = """Delete from',
    'cart"""',
    "",
    "def not_second():",
    '    log_sql_event("x", "Delete from cart")',
    "",
    "def not_compared(resp):",
    '    assert resp.title == "Select one from the list"',
    "",
    "def not_marked_text():",
    "    # language=TEXT",
    '    query = "select name from users"',
    "",
    "def call(db):",
    '    db.execute("Select name from users")',
    "",
    "def named():",
    '    query = "Delete from cart"',
    "",
    "def lines():",
    '    x = """',
    "select name",
    "from orders",
    '"""',
    "",
    "def bound(db):",
    '    s = "select name from users"; db.execute(s)',
    "",
    "def looped(db):",
    '    for s in ["delete from a", "delete from b"]: db.execute(s)',
    "",
    "def sql_call():",
    '    run_sql("select name from users")',
    "",
    "def marked():",
    "    # language=SQL",
    '    x = "select name from users"',
    "",
  ].join("\n"),
  "src/edge.ts": [
    "declare const db: { query(s: string): unknown; run(s: string): unknown };",
    "declare function logSqlEvent(a: string, b: string): void;",
    "declare function runSql(s: string): void;",
    "declare function query(s: TemplateStringsArray): unknown;",
    "export function notLower() {",
    '  const x = "Delete from cart";',
    "  return x;",
    "}",
    "export function notUpper() {",
    '  const x = "DELETE FROM CART";',
    "  return x;",
    "}",
    "export function notSentence() {",
    '  const x = "Select one from the list";',
    "  return x;",
    "}",
    "export function notWrapped() {",
    "  const x = `Delete from",
    "cart`;",
    "  return x;",
    "}",
    "export function notSecond() {",
    '  logSqlEvent("x", "Delete from cart");',
    "}",
    "export function notCompared(resp: { title: string }) {",
    '  return resp.title === "Select one from the list";',
    "}",
    "export function notTag() {",
    "  return query`Delete from cart`;",
    "}",
    "export function notMarkedText() {",
    "  // language=TEXT",
    '  const query = "select name from users";',
    "  return query;",
    "}",
    "export function call() {",
    '  return db.query("Select name from users");',
    "}",
    "export function named() {",
    '  const query = "Delete from cart";',
    "  return query;",
    "}",
    "export function lines() {",
    "  const x = `",
    "select name",
    "from orders",
    "`;",
    "  return x;",
    "}",
    "export function bound() {",
    '  const s = "select name from users"; return db.query(s);',
    "}",
    "export function looped() {",
    '  for (const s of ["delete from a", "delete from b"]) db.run(s);',
    "}",
    "export function sqlCall() {",
    '  runSql("select name from users");',
    "}",
    "export function marked() {",
    "  // language=SQL",
    '  const x = "select name from users";',
    "  return x;",
    "}",
    "",
  ].join("\n"),
  // A `language=` marker naming an SQL dialect, in any case, marks SQL; another language does not.
  "src/dialect.py": [
    "def sqlite():",
    "    # language=SQLite",
    '    x = "select name from users"',
    "",
    "def lower_sql():",
    "    # language=sql",
    '    x = "select name from users"',
    "",
    "def text():",
    "    # language=TEXT",
    '    query = "select name from users"',
    "",
  ].join("\n"),
  "src/dialect.ts": [
    "export function postgres() {",
    "  // language=PostgreSQL",
    '  const x = "select name from users";',
    "  return x;",
    "}",
    "",
  ].join("\n"),
  // Prisma's raw tags, alone or after a member, are SQL; other database call names are no tags.
  "src/prisma.ts": [
    "declare const prisma: { $queryRaw(s: TemplateStringsArray): unknown };",
    "declare function $executeRaw(s: TemplateStringsArray): unknown;",
    "declare function query(s: TemplateStringsArray): unknown;",
    "declare function get(s: TemplateStringsArray): unknown;",
    "export function member() {",
    "  return prisma.$queryRaw`SELECT name FROM users`;",
    "}",
    "export function alone() {",
    "  return $executeRaw`DELETE FROM carts`;",
    "}",
    "export function notQuery() {",
    "  return query`Delete from cart`;",
    "}",
    "export function notGet() {",
    "  return get`Select one from the list`;",
    "}",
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
  // A string passed to a function of the repo is SQL when that hands it on unchanged to a database call.
  "src/passed/helpers.ts": [
    "declare const db: { query(s: unknown, p?: unknown): unknown; prepare(s: string): unknown; get(s: string): unknown };",
    "declare const store: Map<string, string>;",
    "declare function each<T>(f: () => T): T;",
    "export function rows(conn: unknown, text: string, ...rest: unknown[]) {",
    "  console.log(text);",
    "  return db.query(text, rest);",
    "}",
    "export const one = (text: string) => each(() => db.prepare(text));",
    "export function keyed(query: string, params: unknown) {",
    "  return db.query({ query, params });",
    "}",
    "export function named(sql: string) {",
    "  return db.get(sql);",
    "}",
    "export class Repo {",
    "  static make() { return new Repo(); }",
    "  fetch(text: string) { return db.query(text as string); }",
    "  note(text: string) { console.log(text); }",
    "}",
    "export function shown(text: string) {",
    "  console.log(text);",
    "}",
    "export function found(text: string) {",
    "  return store.get(text);",
    "}",
    "export function trimmed(text: string) {",
    "  text = text.trim();",
    "  return db.query(text);",
    "}",
    "export function cut(text: string) {",
    "  return db.query(text.trim());",
    "}",
    "export function joined(text: string) {",
    '  return db.query(text + " limit 1");',
    "}",
    "export function chosen(text: string, other: string) {",
    "  return db.query(other ? other : text);",
    "}",
    "export function shadowed(text: string) {",
    '  return each(() => { const text = "x"; return db.query(text); });',
    "}",
    "export function several(...text: string[]) {",
    "  return db.query(text);",
    "}",
    "export function twice(text: string) {",
    "  return rows(null, text);",
    "}",
    "",
  ].join("\n"),
  "src/passed/use.ts": [
    'import { chosen, cut, found, joined, keyed, named, one, Repo, rows, several, shadowed, shown, trimmed, twice } from "./helpers.ts";',
    'import * as helpers from "./helpers.ts";',
    "declare const args: [unknown];",
    "declare function unknown(s: string): void;",
    'export function useRows() { return rows(null, "Select name from tp_rows"); }',
    "export function useStar() { return helpers.rows(null, `Select name from tp_star`); }",
    'export function useOne() { return one("Select name from tp_one"); }',
    'export function useKeyed() { return keyed("Select name from tp_keyed", []); }',
    'export function useNamed() { return named("Select name from tp_named"); }',
    'export function useMethod(repo: Repo) { return repo.fetch("Delete from tp_method"); }',
    'export function useJoin() { return one("Select name " + "from tp_plus"); }',
    'export function useAlter() { return one("Alter table tp_alter add column note text"); }',
    'export function notOtherPlace() { return rows("Select name from tn_place", "x"); }',
    'export function notSpread() { return rows(...args, "Select name from tn_spread"); }',
    'export function notNote(repo: Repo) { return repo.note("Select name from tn_note"); }',
    'export function notShown() { return shown("Select name from tn_shown"); }',
    'export function notFound() { return found("Select name from tn_found"); }',
    'export function notTrimmed() { return trimmed("Select name from tn_trimmed"); }',
    'export function notCut() { return cut("Select name from tn_cut"); }',
    'export function notJoined() { return joined("Select name from tn_joined"); }',
    'export function notChosen() { return chosen("Select name from tn_chosen", ""); }',
    'export function notShadowed() { return shadowed("Select name from tn_shadowed"); }',
    'export function notSeveral() { return several("Select name from tn_several"); }',
    'export function notTwice() { return twice("Select name from tn_twice"); }',
    'export function notKnown() { return unknown("Select name from tn_unknown"); }',
    'export function notBranch(b: boolean) { return one(b ? "Select name from tn_branch" : "x"); }',
    "export function notMarked() {",
    "  // language=TEXT",
    '  return one("Select name from tn_marked");',
    "}",
    "",
  ].join("\n"),
  "src/passed/own.js": [
    'function rows(db, text = "x") { return db.query(text); }',
    "function show(text) { console.log(text); }",
    'export function useRows(db) { return rows(db, "Select name from jp_rows"); }',
    'export function notShow() { return show("Select name from jn_show"); }',
    "",
  ].join("\n"),
  "app/__init__.py": "",
  "app/helpers.py": [
    "import functools",
    "",
    "def rows(conn, text, *params, limit=None):",
    "    print(text)",
    "    return conn.execute(text, params)",
    "",
    'async def later(conn, text: str = "x"):',
    "    return await conn.execute(text)",
    "",
    "def by_name(conn, *, wanted):",
    "    return conn.execute(wanted)",
    "",
    "def by_place(conn, text, /):",
    "    return conn.execute(text)",
    "",
    "class Repo:",
    "    def fetch(self, text):",
    "        return self.conn.execute(text)",
    "",
    "    @staticmethod",
    "    def plain(conn, text):",
    "        return conn.execute(text)",
    "",
    "    def note(self, text):",
    "        print(text)",
    "",
    "def shown(text):",
    "    print(text)",
    "",
    "def html(body):",
    "    return text(body)",
    "",
    "def stripped(conn, text):",
    "    text = text.strip()",
    "    return conn.execute(text)",
    "",
    "def cut(conn, text):",
    "    return conn.execute(text.strip())",
    "",
    "def joined(conn, text):",
    '    return conn.execute(text + " limit 1")',
    "",
    "def chosen(conn, text, other):",
    "    return conn.execute(other or text)",
    "",
    "def several(conn, *text):",
    "    return conn.execute(text)",
    "",
    "def twice(conn, text):",
    "    return rows(conn, text)",
    "",
  ].join("\n"),
  "app/use.py": [
    "from app import helpers",
    "from app.helpers import Repo, by_name, by_place, chosen, cut, html, joined, later, rows, several, shown, stripped, twice",
    "",
    "def use_rows(conn):",
    '    return rows(conn, "Select name from pp_rows", 1)',
    "",
    "def use_module(conn):",
    '    return helpers.rows(conn, "Select name from pp_module")',
    "",
    "async def use_later(conn, t):",
    '    return await later(conn, text="Select name from pp_later")',
    "",
    "def use_name(conn):",
    '    return by_name(conn, wanted="Select name from pp_name")',
    "",
    "def use_place(conn):",
    '    return by_place(conn, "Delete from pp_place")',
    "",
    "def use_static(conn):",
    '    return Repo.plain(conn, "Select name from pp_static")',
    "",
    "def not_place(conn):",
    '    return rows("Select name from pn_place", "x")',
    "",
    "def not_starred(args):",
    '    return rows(*args, "Select name from pn_starred")',
    "",
    "def not_past(conn):",
    '    return by_name(conn, "Select name from pn_past")',
    "",
    "def not_note(conn):",
    '    return Repo().note("Select name from pn_note")',
    "",
    "def not_shown():",
    '    return shown("Select name from pn_shown")',
    "",
    "def not_html():",
    '    return html("Select name from pn_html")',
    "",
    "def not_stripped(conn):",
    '    return stripped(conn, "Select name from pn_stripped")',
    "",
    "def not_cut(conn):",
    '    return cut(conn, "Select name from pn_cut")',
    "",
    "def not_joined(conn):",
    '    return joined(conn, "Select name from pn_joined")',
    "",
    "def not_chosen(conn):",
    '    return chosen(conn, "Select name from pn_chosen", None)',
    "",
    "def not_several(conn):",
    '    return several(conn, "Select name from pn_several")',
    "",
    "def not_twice(conn):",
    '    return twice(conn, "Select name from pn_twice")',
    "",
    "def not_known(conn):",
    '    return unknown(conn, "Select name from pn_unknown")',
    "",
  ].join("\n"),
  "app/own.py": [
    "class Store:",
    "    def fetch(self, text):",
    "        return self.conn.execute(text)",
    "",
    "    def label(self, text):",
    "        return text",
    "",
    "    def use(self):",
    '        return self.fetch("Select name from po_method")',
    "",
    "    def not_label(self):",
    '        return self.label("Select name from po_label")',
    "",
    "def rows(conn, text):",
    "    return conn.execute(text)",
    "",
    "def use(conn):",
    '    return rows(conn, "Select name from po_rows")',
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
  test("Python: a method on any receiver, a bare call, the sql keyword and SQLAlchemy's text, but no branch of a conditional", () => {
    expect(linksOf("src/calls.py")).toEqual([
      "src/calls.py:bare reads_data py_bare",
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
    // `cart` is a table of src/edge.py and src/edge.ts, so the labels' own links show it is none of theirs.
    for (const name of ["CART", "the", "list", "basket"]) expect(tables).not.toContain(name);
  });
});

describe("a string bound to a name passed to a database call, or marked language=SQL, is SQL", () => {
  test("bound to a name the same file passes to a database call, in Python, TypeScript and bash", () => {
    expect(linksOf("src/bound.py")).toEqual(["src/bound.py:run reads_data py_bound"]);
    expect(linksOf("src/bound.ts")).toEqual(["src/bound.ts:run reads_data ts_bound"]);
    expect(linksOf("scripts/bound.sh")).toEqual(["scripts/bound.sh:run reads_data sh_bound"]);
  });

  test("the elements of a list a loop hands to a database call in Python and TypeScript, but no array joined into one or looped over by key", () => {
    expect(linksOf("src/looped.py")).toEqual([
      "src/looped.py:MIGRATIONS writes_data py_looped",
      "src/looped.py:MIGRATIONS writes_data py_looped_old",
    ]);
    expect(linksOf("src/looped.ts")).toEqual([
      "src/looped.ts:MIGRATIONS writes_data ts_looped",
      "src/looped.ts:MIGRATIONS writes_data ts_looped_old",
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

  test("a string given to a name that says SQL: a constant, a key, or the first argument of a call so named", () => {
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

  test("Python: no rule makes SQL of a pytest parameter, the return value of a function or the other side of a comparison, named for SQL", () => {
    expect(linksOf("tests/test_named.py")).toEqual([]);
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

describe("the edge cases of the five rules give exactly their tables", () => {
  test("Python: labels, a wrapped label, a second argument, a comparison and language=TEXT give none; each rule gives its table", () => {
    expect(linksOf("src/edge.py")).toEqual([
      "src/edge.py:bound reads_data users",
      "src/edge.py:call reads_data users",
      "src/edge.py:lines reads_data orders",
      "src/edge.py:looped writes_data a",
      "src/edge.py:looped writes_data b",
      "src/edge.py:marked reads_data users",
      "src/edge.py:named writes_data cart",
      "src/edge.py:sql_call reads_data users",
    ]);
  });

  test("TypeScript: the same, and a template tagged query is no SQL", () => {
    expect(linksOf("src/edge.ts")).toEqual([
      "src/edge.ts:bound reads_data users",
      "src/edge.ts:call reads_data users",
      "src/edge.ts:lines reads_data orders",
      "src/edge.ts:looped writes_data a",
      "src/edge.ts:looped writes_data b",
      "src/edge.ts:marked reads_data users",
      "src/edge.ts:named writes_data cart",
      "src/edge.ts:sqlCall reads_data users",
    ]);
  });
});

describe("a string passed to a function that hands it on unchanged to a database call is SQL", () => {
  const read = (file: string, uses: Record<string, string>) =>
    Object.entries(uses)
      .map(([src, name]) => `${file}:${src} ${name}`)
      .sort();

  test("TypeScript: a function, an arrow function, a method and an object's key, in another file; none that shows, changes, joins or chooses it", () => {
    expect(linksOf("src/passed/use.ts")).toEqual(
      read("src/passed/use.ts", {
        useAlter: "writes_data tp_alter",
        useJoin: "reads_data tp_plus",
        useKeyed: "reads_data tp_keyed",
        useMethod: "writes_data tp_method",
        useNamed: "reads_data tp_named",
        useOne: "reads_data tp_one",
        useRows: "reads_data tp_rows",
        useStar: "reads_data tp_star",
      }),
    );
  });

  test("JavaScript: a function of the same file", () => {
    expect(linksOf("src/passed/own.js")).toEqual(["src/passed/own.js:useRows reads_data jp_rows"]);
  });

  test("Python: a function by place and by name, through a module and a class, in another file; none that shows, changes, joins or chooses it", () => {
    expect(linksOf("app/use.py")).toEqual(
      read("app/use.py", {
        use_later: "reads_data pp_later",
        use_module: "reads_data pp_module",
        use_name: "reads_data pp_name",
        use_place: "writes_data pp_place",
        use_rows: "reads_data pp_rows",
        use_static: "reads_data pp_static",
      }),
    );
  });

  test("Python: a function and a method of the same file", () => {
    expect(linksOf("app/own.py")).toEqual(["app/own.py:Store.use reads_data po_method", "app/own.py:use reads_data po_rows"]);
  });

  test("a string that is no SQL makes no table", () => {
    expect(tables.filter((name) => /^([tjp]n_|po_label)/.test(name))).toEqual([]);
  });
});

describe("a language marker naming an SQL dialect, and Prisma's raw tags, are SQL", () => {
  test("# language=SQLite, // language=PostgreSQL and # language=sql each give users; # language=TEXT gives none", () => {
    expect(linksOf("src/dialect.py")).toEqual(["src/dialect.py:lower_sql reads_data users", "src/dialect.py:sqlite reads_data users"]);
    expect(linksOf("src/dialect.ts")).toEqual(["src/dialect.ts:postgres reads_data users"]);
  });

  test("prisma.$queryRaw and $executeRaw give their tables; a template tagged query or get gives none", () => {
    expect(linksOf("src/prisma.ts")).toEqual(["src/prisma.ts:alone writes_data carts", "src/prisma.ts:member reads_data users"]);
  });
});
