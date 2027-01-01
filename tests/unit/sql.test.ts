// SQL by parsing (trustmybot/tmb#339, CODE_GRAPH.md "Data sources"): the tables a statement reads
// or writes come from an SQL parser, in a .sql file and in a string in code. A data source is one
// node of the repo, its kind and its name, in no file; whatever a statement names as a table is one
// by its last name part; a name the code does not state resolves to the store alone, with no name; a
// statement of an .sql file the parser cannot read gives no edge and is counted.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CREATING_WRITE } from "../../src/languages/contract.ts";
import { readSql } from "../../src/languages/sql/parser.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";
import { type BuildStats } from "../../src/index.ts";

setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  // An index changes its table: a write to it, and no node of its own.
  "db/schema.sql": [
    "-- The dock's tables.",
    "CREATE TABLE crates (id INTEGER PRIMARY KEY, size INTEGER);",
    "CREATE INDEX crates_by_size ON crates (size);",
    "",
  ].join("\n"),
  // A view is a table node; its query reads.
  "db/views.sql": "CREATE VIEW heavy_crates AS\n  SELECT id FROM crates WHERE size > 9;\n",
  // A foreign key is no edge.
  "db/pallets.sql":
    "CREATE TABLE pallets (\n  id INTEGER PRIMARY KEY,\n  crate_id INTEGER REFERENCES crates (id),\n  FOREIGN KEY (crate_id) REFERENCES crates (id)\n);\n",
  // COPY writes or reads its table; the address is not read.
  "db/load.sql": "COPY crates FROM 's3://dock-intake/2026/crates.csv';\nCOPY pallets TO STDOUT;\n",
  // A trigger is code: its body's reads and writes start at it.
  "db/triggers.sql": [
    "CREATE TRIGGER crate_moved AFTER UPDATE ON crates",
    "BEGIN",
    "  INSERT INTO crate_moves (crate_id) VALUES (new.id);",
    "  UPDATE pallets SET size = 1 WHERE crate_id = new.id;",
    "END;",
    "",
  ].join("\n"),
  // An FTS virtual table is a table node.
  "db/search.sql": "CREATE VIRTUAL TABLE crate_text USING fts5(label);\n",
  // Statements the parser cannot read: no edge, and each is counted.
  "db/legacy.sql": [
    "CREATE TRIGGER IF NOT EXISTS crate_gone AFTER DELETE ON crates",
    "BEGIN",
    "  DELETE FROM ledger_lines WHERE crate_id = old.id;",
    "END;",
    "CREATE VIRTUAL TABLE crate_notes USING fts5(body, content='crates');",
    "",
  ].join("\n"),
  // A system table is a table node.
  "src/catalog.ts": 'declare const db: { prepare(s: string): unknown };\nexport function listTables() {\n  return db.prepare("SELECT name FROM sqlite_schema WHERE type = \'table\'");\n}\n',
  // A table's name is its last part: one node for both.
  "src/archive.py": 'def move_out(cur):\n    cur.execute("INSERT INTO cold.shelves (id) VALUES (?)", (1,))\n',
  "src/shelves.ts": 'declare const db: { query(s: string): unknown };\nexport function countShelves() {\n  return db.query("SELECT count(*) FROM shelves");\n}\n',
  // A name held in a variable resolves to the store alone.
  "src/purge.ts": "declare const db: { run(s: string): unknown };\nexport function purge(table: string) {\n  return db.run(`DELETE FROM ${table} WHERE stale = 1`);\n}\n",
  "src/peek.py": 'def peek(cur, name):\n    cur.execute(f"select * from {name}")\n',
  // Any letter case; a value joined on is a placeholder.
  "src/find.ts": 'declare const db: { query(s: string): unknown };\nexport function findCrate(id: number) {\n  return db.query("select * from crates where id = " + id);\n}\n',
  // Placeholders: %s and %(name)s, $1, and a .format field.
  "src/mark.py": [
    "def mark(cur, crate):",
    '    cur.execute("UPDATE pallets SET size = %s WHERE id = %(id)s", {"id": crate})',
    "",
    "def shelf(cur, x):",
    '    cur.execute("select * from shelves where id = {}".format(x))',
    "",
  ].join("\n"),
  "src/moves.ts": 'declare const pool: { query(s: string, v: unknown[]): unknown };\nexport function forget(id: number) {\n  return pool.query("delete from crate_moves where id = $1", [id]);\n}\n',
  // A label that starts like a statement and does not parse gives nothing.
  "src/labels.ts": 'export const insertLabel = "Insert row";\nexport function caption() {\n  return "Update available";\n}\n',
  // A trigger in a string, which only a few dialects parse, lives in the function that holds it.
  // A call of the trigger's name is no call of the trigger: no code calls a trigger, the store runs it.
  "src/install.ts":
    'declare const db: { run(s: string): unknown };\ndeclare function shelf_added(): void;\nexport function installShelfTrigger() {\n  shelf_added();\n  return db.run("CREATE TRIGGER shelf_added AFTER INSERT ON shelves BEGIN UPDATE crates SET size = 0; END");\n}\n',
  // A trigger in a string held by a method lives in that method.
  "src/ledger.py": [
    "class Ledger:",
    "    def install(self, cur):",
    '        cur.execute("CREATE TRIGGER line_posted AFTER INSERT ON journal_rows BEGIN INSERT INTO journal_sums (n) VALUES (1); END")',
    "",
  ].join("\n"),
  // A placeholder where a query or a table's name would be names no table.
  "src/count.py": 'def count_rows(cur, sql, n):\n    cur.execute(f"select count(*) from (select * from ({sql}) limit {n})")\n',
  // A shell script's strings are read the same way.
  "scripts/seed.sh": '#!/bin/bash\nseed() {\n  sqlite3 dock.db "insert into crate_moves (crate_id) values (1)"\n}\n',
  // Dialects that parse a statement and disagree on its tables give no edge.
  "src/vault.ts": 'declare const db: { query(s: string): unknown };\nexport function vaultBoxes() {\n  return db.query("SELECT * FROM `vault.boxes`");\n}\n',
  // Routines in PostgreSQL: a body in a string (`AS $$ $$`, `AS '...'`) read as SQL, a PL/pgSQL body
  // that is not SQL, a RETURN body, a BEGIN ATOMIC procedure; two overloads of one name.
  "db/routines.sql": [
    "-- The dock's routines.",
    "CREATE OR REPLACE FUNCTION public.crate_count(min_size integer) RETURNS bigint",
    "AS $$ SELECT count(*) FROM crates WHERE size >= min_size $$ LANGUAGE sql;",
    "CREATE FUNCTION crate_count(label text) RETURNS bigint AS 'SELECT count(*) FROM crate_text WHERE label = $1' LANGUAGE sql;",
    "CREATE FUNCTION bump_size() RETURNS trigger AS $$",
    "BEGIN",
    "  UPDATE crates SET size = size + 1;",
    "  RETURN NEW;",
    "END;",
    "$$ LANGUAGE plpgsql;",
    "CREATE FUNCTION heaviest(n integer) RETURNS integer LANGUAGE SQL",
    "RETURN (SELECT max(size) FROM pallets WHERE size > n);",
    "CREATE PROCEDURE restock(s integer) LANGUAGE SQL",
    "BEGIN ATOMIC",
    "  INSERT INTO crates (size) VALUES (s);",
    "  DELETE FROM crate_moves WHERE crate_id = s;",
    "END;",
    "SELECT id FROM shelves;",
    "",
  ].join("\n"),
  // Routines in SQL Server: CREATE OR ALTER PROCEDURE ... AS BEGIN ... END with a nested block, an
  // AS RETURN function, a procedure whose body is one statement; schema-qualified names.
  "db/procedures.sql": [
    "CREATE OR ALTER PROCEDURE dbo.purge_crates (@min INT) AS",
    "BEGIN",
    "  DELETE FROM crates WHERE size < @min;",
    "  BEGIN",
    "    SELECT CASE WHEN size > 1 THEN 1 ELSE 0 END FROM pallets;",
    "  END;",
    "END;",
    "CREATE FUNCTION dbo.big_crates (@n INT) RETURNS TABLE AS RETURN (SELECT id FROM crates WHERE size > @n);",
    "CREATE PROCEDURE dbo.list_shelves AS SELECT * FROM shelves;",
    "INSERT INTO crate_log (crate_id) VALUES (1);",
    "",
  ].join("\n"),
  // BigQuery: IF NOT EXISTS with a query body, and a body in JavaScript, which is a node with no edge.
  "db/udfs.sql": [
    "CREATE FUNCTION IF NOT EXISTS dock.crate_weight(x INT64) RETURNS INT64 AS ((SELECT max(size) FROM crates WHERE size < x));",
    'CREATE TEMP FUNCTION js_add(x FLOAT64) RETURNS FLOAT64 LANGUAGE js AS "return x + 1;";',
    "",
  ].join("\n"),
  // MySQL's `BEGIN ... END` bodies with nested blocks, which sqlparser does not read in any dialect:
  // each one statement not read, a node from its head, and the statement after it still read.
  "db/mysql.sql": [
    "CREATE PROCEDURE move_crate(IN cid INT)",
    "BEGIN",
    "  UPDATE crates SET size = 0 WHERE id = cid;",
    "  IF cid > 0 THEN",
    "    INSERT INTO crate_moves (crate_id) VALUES (cid);",
    "  END IF;",
    "  CASE WHEN cid = 1 THEN SELECT 1; ELSE SELECT 2; END CASE;",
    "END;",
    "CREATE DEFINER=`dock`@`localhost` FUNCTION crate_total(n INT) RETURNS INT DETERMINISTIC",
    "BEGIN",
    "  DECLARE t INT;",
    "  SELECT count(*) INTO t FROM crates WHERE size > n;",
    "  RETURN t;",
    "END;",
    "CREATE DEFINER=CURRENT_USER PROCEDURE `dock`.`weigh`() BEGIN SELECT 1; END;",
    "INSERT INTO pallets (id) VALUES (7);",
    "",
  ].join("\n"),
  // PostgreSQL forms sqlparser reads in no dialect: OR REPLACE PROCEDURE, a procedure whose body is a
  // PL/pgSQL string, and IF NOT EXISTS on a function, with quoted and qualified names.
  "db/heads.sql": [
    "CREATE OR REPLACE PROCEDURE dock.tidy(n integer) LANGUAGE plpgsql AS $$",
    "BEGIN",
    "  DELETE FROM crate_moves WHERE crate_id = n;",
    "END;",
    "$$;",
    'CREATE PROCEDURE "Dock"."Refill"() LANGUAGE plpgsql AS $$ BEGIN INSERT INTO crates (size) VALUES (1); END $$;',
    "CREATE FUNCTION IF NOT EXISTS shelf_total() RETURNS bigint AS $$ SELECT count(*) FROM shelves $$ LANGUAGE sql;",
    "CREATE TEMPORARY PROCEDURE scratch() LANGUAGE plpgsql AS $$ BEGIN NULL; END $$;",
    "UPDATE shelves SET size = 1;",
    "",
  ].join("\n"),
  // Oracle's PL/SQL, ended by `/` lines: a declaration section with `;` before BEGIN, a closing
  // `END name;`, a function with RETURN in its header.
  "db/oracle.sql": [
    "CREATE OR REPLACE EDITIONABLE PROCEDURE dock.purge_old IS",
    "  v_count NUMBER;",
    "  CURSOR c_old IS SELECT id FROM crates;",
    "BEGIN",
    "  SELECT count(*) INTO v_count FROM crates;",
    "  IF v_count > 0 THEN",
    "    DELETE FROM crates;",
    "  END IF;",
    "END purge_old;",
    "/",
    "CREATE OR REPLACE NONEDITIONABLE FUNCTION crate_mass RETURN NUMBER AS",
    "  t NUMBER := 0;",
    "BEGIN",
    "  RETURN t;",
    "END;",
    "/",
    "DELETE FROM pallets;",
    "",
  ].join("\n"),
  // Oracle's PL/SQL with no `/` line: the declaration section's `;` still ends no statement.
  "db/plsql.sql": [
    "CREATE PROCEDURE count_crates (n IN NUMBER) AS",
    "  v NUMBER;",
    "BEGIN",
    "  SELECT count(*) INTO v FROM crates;",
    "END;",
    "CREATE FUNCTION crate_name (n NUMBER) RETURN VARCHAR2 IS BEGIN RETURN 'x'; END;",
    "SELECT id FROM shelves;",
    "",
  ].join("\n"),
  // SQL Server batches ended by GO: parameters without parentheses, a body of several statements, a
  // batch with no `;` at all.
  "db/batches.sql": [
    "CREATE PROCEDURE [dbo].[move_out] @id INT, @to INT AS",
    "SET NOCOUNT ON;",
    "UPDATE crates SET size = @to WHERE id = @id;",
    "GO",
    "CREATE OR ALTER PROCEDURE dbo.list_pallets @min INT AS",
    "SELECT * FROM pallets WHERE size > @min",
    "GO",
    "INSERT INTO crate_log (crate_id) VALUES (2)",
    "GO",
    "",
  ].join("\n"),
  // Tables and columns named Procedure, Function or Trigger in texts with separator lines: no statement
  // is a routine, so each `;` ends one and every statement is read.
  "db/go-names.sql": [
    "CREATE TABLE [dbo].[Procedure] (id INT);",
    "INSERT INTO [dbo].[Procedure] VALUES (1);",
    "GO",
    "CREATE TABLE events (trigger VARCHAR(10), id INT);",
    "INSERT INTO events VALUES ('a', 1);",
    "UPDATE counts SET n = n + 1;",
    "GO",
    "",
  ].join("\n"),
  "db/slash-names.sql": [
    "CREATE TABLE Trigger (id INT);",
    "INSERT INTO Trigger VALUES (1);",
    "/",
    'CREATE TABLE "Function" (id INT);',
    'INSERT INTO "Function" VALUES (2);',
    "DELETE FROM docks;",
    "/",
    "",
  ].join("\n"),
  // BEGIN DISTRIBUTED TRANSACTION in a routine opens no block: the statement after it is read.
  "db/distributed.sql": [
    "CREATE PROCEDURE dbo.ship_all AS",
    "BEGIN",
    "  BEGIN DISTRIBUTED TRANSACTION;",
    "  UPDATE crates SET size = 2;",
    "  COMMIT TRANSACTION;",
    "END;",
    "CREATE PROCEDURE dbo.ship_some AS",
    "BEGIN",
    "  BEGIN DISTRIBUTED TRAN;",
    "  UPDATE pallets SET size = 2;",
    "  COMMIT TRAN;",
    "END;",
    "INSERT INTO ship_log (crate_id) VALUES (5);",
    "",
  ].join("\n"),
  // SQL Server's short form CREATE PROC reads as CREATE PROCEDURE does: the same lines and tables.
  "db/proc.sql": [
    "CREATE PROC dbo.clear_bins (@min INT) AS",
    "BEGIN",
    "  DELETE FROM bins WHERE size < @min;",
    "  UPDATE crates SET size = 0;",
    "END;",
    "CREATE OR ALTER PROC dbo.count_bins AS SELECT count(*) FROM bins;",
    "INSERT INTO bin_log (bin_id) VALUES (1);",
    "",
  ].join("\n"),
  "db/procedure.sql": [
    "CREATE PROCEDURE dbo.clear_trays (@min INT) AS",
    "BEGIN",
    "  DELETE FROM trays WHERE size < @min;",
    "  UPDATE crates SET size = 0;",
    "END;",
    "CREATE OR ALTER PROCEDURE dbo.count_trays AS SELECT count(*) FROM trays;",
    "INSERT INTO tray_log (tray_id) VALUES (1);",
    "",
  ].join("\n"),
  // What is not a routine node: an aggregate, a macro, a type, an operator and an anonymous DO block (both not
  // read), a call and a DROP of a function.
  "db/not-routines.sql": [
    "CREATE AGGREGATE crate_sum (int) (SFUNC = int4pl, STYPE = int);",
    "CREATE MACRO plus_one(a) AS a + 1;",
    "CREATE TYPE crate_size AS ENUM ('s', 'm');",
    "CREATE OPERATOR === (LEFTARG = int, RIGHTARG = int, FUNCTION = int4eq);",
    "DO $$ BEGIN PERFORM 1; END $$;",
    "SELECT crate_count(3) FROM shelves;",
    "DROP FUNCTION crate_count;",
    "ALTER FUNCTION crate_count(int) OWNER TO dock;",
    "CALL restock(3);",
    "",
  ].join("\n"),
  // Routines in strings of code live in the function that holds the string. A call of a routine's
  // name in code is no call of the routine.
  "src/routines.py": [
    "def install_counts(cur):",
    '    cur.execute("CREATE FUNCTION shelf_count() RETURNS bigint AS $$ SELECT count(*) FROM shelves $$ LANGUAGE sql")',
    "",
  ].join("\n"),
  // A routine in a string that no dialect parses gives nothing: no node from its head, nothing counted.
  "src/unparsed.ts":
    'declare const db: { run(s: string): unknown };\nexport function installTidy(name: string) {\n  db.run("CREATE OR REPLACE PROCEDURE tidy_moves() LANGUAGE plpgsql AS $$ BEGIN DELETE FROM crate_moves; END $$");\n  return db.run(`CREATE OR REPLACE PROCEDURE ${name}() LANGUAGE plpgsql AS $$ BEGIN NULL; END $$`);\n}\n',
  "src/routines.ts":
    'declare const db: { run(s: string): unknown };\ndeclare function clear_moves(): void;\nexport function installClear() {\n  clear_moves();\n  return db.run("CREATE PROCEDURE clear_moves() LANGUAGE SQL BEGIN ATOMIC DELETE FROM crate_moves; END");\n}\n',
  // Statements that create the relation they name: a creating write. A CREATE ... AS SELECT reads its source.
  "db/racks.sql": [
    "CREATE TABLE IF NOT EXISTS racks (id INTEGER);",
    "CREATE TEMP TABLE scratch_racks (id INTEGER);",
    "CREATE TABLE rack_copy AS SELECT * FROM rack_source;",
    "CREATE MATERIALIZED VIEW rack_totals AS SELECT id FROM rack_facts;",
    "",
  ].join("\n"),
  // Statements that change a table they do not create: plain writes.
  "db/rack-changes.sql": [
    "INSERT INTO racks (id) VALUES (1);",
    "UPDATE racks SET id = 2;",
    "DELETE FROM racks;",
    "ALTER TABLE racks ADD COLUMN size INTEGER;",
    "CREATE INDEX racks_by_id ON racks (id);",
    "DROP TABLE scratch_racks;",
    "",
  ].join("\n"),
  // The same creating statements in strings of code.
  "src/racks.py": [
    "def make_racks(cur):",
    '    cur.execute("CREATE TABLE rack_log (id INTEGER)")',
    '    cur.execute("CREATE TABLE rack_snap AS SELECT * FROM rack_log")',
    '    cur.execute("CREATE VIEW rack_view AS SELECT id FROM rack_log")',
    '    cur.execute("CREATE MATERIALIZED VIEW rack_mv AS SELECT id FROM rack_log")',
    '    cur.execute("CREATE VIRTUAL TABLE rack_text USING fts5(label)")',
    '    cur.execute("INSERT INTO rack_log (id) VALUES (1)")',
    "",
  ].join("\n"),
};

let project: string;
let store: Store;
let stats: BuildStats;
let links: string[];
/** Every stored edge to a data source: `src kind name hint`, `-` for no hint. */
let dataEdges: string[];
let nodes: string[];
let triggers: string[];
let triggerLangs: Record<string, string>;
/** Every node of code that runs in the store: `signature @path:start-end in parent [lang]`. */
let routines: string[];

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-sql-")));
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
  stats = await indexProject(project, store, { rebuild: false });
  const view = await openView(project, store);
  try {
    // every edge that ends at, or is meant for, something the code reads or writes data in.
    const rows = view.db
      .query(
        `SELECT s.qualified_name AS src, e.kind AS kind, e.dst_name AS name, d.kind AS dkind, d.signature AS dsig, d.qualified_name AS dname
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = ? AND e.kind NOT IN ('calls', 'imports', 'instantiates', 'sources', 'runs', 'bundles', 'reads_config', 'covers')`,
      )
      .all(view.layer) as { src: string; kind: string; name: string; dkind: string | null; dsig: string; dname: string | null }[];
    links = rows.map((r) => `${r.src} ${r.kind} ${r.dkind === null ? `(unlinked ${r.name})` : `${r.dkind}:${r.dsig}:${r.dname}`}`).sort();
    // every edge to a data source as stored, with the detail it carries: `src kind name hint`.
    const dataRows = view.db
      .query(
        `SELECT s.qualified_name AS src, e.kind AS kind, e.dst_name AS name, e.hint AS hint
           FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = ? AND d.kind = 'data_source'`,
      )
      .all(view.layer) as { src: string; kind: string; name: string; hint: string | null }[];
    dataEdges = dataRows.map((r) => `${r.src} ${r.kind} ${r.name} ${r.hint ?? "-"}`).sort();
    const symbols = view.db
      .query(
        `SELECT s.kind, s.signature AS sig, s.qualified_name AS name, s.path, p.qualified_name AS parent
           FROM symbols s LEFT JOIN symbols p ON p.id = s.parent_id
          WHERE s.layer = ? AND s.kind NOT IN ('file', 'function', 'method', 'type', 'global_variable')`,
      )
      .all(view.layer) as { kind: string; sig: string; name: string; path: string; parent: string | null }[];
    nodes = symbols.map((s) => `${s.kind}:${s.kind === "data_source" ? `${s.sig}:` : ""}${s.name} @${s.path} in ${s.parent ?? "-"}`).sort();
    // The nodes the fixtures' triggers make, by their names, whatever their kind.
    const written = view.db
      .query(
        `SELECT s.kind, s.lang, s.qualified_name AS name, s.path, p.qualified_name AS parent
           FROM symbols s LEFT JOIN symbols p ON p.id = s.parent_id
          WHERE s.layer = ? AND s.qualified_name IN ('crate_moved', 'shelf_added', 'line_posted')`,
      )
      .all(view.layer) as { kind: string; lang: string; name: string; path: string; parent: string | null }[];
    triggers = written.map((s) => `${s.kind}:${s.name} @${s.path} in ${s.parent ?? "-"}`).sort();
    triggerLangs = Object.fromEntries(written.map((s) => [s.name, s.lang]));
    const stored = view.db
      .query(
        `SELECT s.kind, s.signature AS sig, s.lang, s.path, s.start_line AS start, s.end_line AS "end", p.qualified_name AS parent
           FROM symbols s LEFT JOIN symbols p ON p.id = s.parent_id
          WHERE s.layer = ? AND (s.path LIKE '%.sql' OR s.lang = 'sql') AND s.kind <> 'file'`,
      )
      .all(view.layer) as { kind: string; sig: string; lang: string; path: string; start: number; end: number; parent: string | null }[];
    routines = stored.map((s) => `${s.kind}:${s.sig} @${s.path}:${s.start}-${s.end} in ${s.parent ?? "-"} [${s.lang}]`).sort();
  } finally {
    view.db.close();
  }
});

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

const linksFrom = (src: string) => links.filter((l) => l.startsWith(`${src} `));
const nodeNames = () => nodes.map((n) => n.slice(0, n.indexOf(" @")));
const TABLE = "data_source:table:";

describe("a statement's tables, from the parser", () => {
  test("CREATE TABLE and CREATE INDEX are writes to the table, and the index is no node", () => {
    expect(linksFrom("db/schema.sql")).toEqual([`db/schema.sql writes_data ${TABLE}crates`, `db/schema.sql writes_data ${TABLE}crates`]);
    expect(nodes.some((n) => n.includes("crates_by_size"))).toBe(false);
  });

  test("a view is a table node: CREATE VIEW writes it, and its query reads", () => {
    expect(nodeNames()).toContain(`${TABLE}heavy_crates`);
    expect(linksFrom("db/views.sql")).toEqual([`db/views.sql reads_data ${TABLE}crates`, `db/views.sql writes_data ${TABLE}heavy_crates`]);
  });

  test("a system table is a table node", () => {
    expect(linksFrom("listTables")).toEqual([`listTables reads_data ${TABLE}sqlite_schema`]);
  });

  test("a table's name is its last part, and one name is one node", () => {
    // The function of src/archive.py writes shelves; db/batches.sql's procedure of the same name writes crates.
    expect(linksFrom("move_out")).toEqual([`move_out writes_data ${TABLE}crates`, `move_out writes_data ${TABLE}shelves`]);
    expect(linksFrom("countShelves")).toEqual([`countShelves reads_data ${TABLE}shelves`]);
    expect(nodeNames().filter((n) => n === `${TABLE}shelves`)).toHaveLength(1);
  });

  test("a data source belongs to no file: one node for the repo, with no parent", () => {
    expect(nodes.filter((n) => n.startsWith(`${TABLE}crates `))).toEqual([`${TABLE}crates @ in -`]);
    expect(nodes.filter((n) => n.startsWith("data_source:") && !n.endsWith(" @ in -"))).toEqual([]);
  });

  test("a table name held in a variable resolves to the store alone, which has no name", () => {
    expect(linksFrom("purge")).toEqual(["purge writes_data data_source:database:"]);
    expect(linksFrom("peek")).toEqual(["peek reads_data data_source:database:"]);
    expect(nodeNames().filter((n) => n.startsWith("data_source:database:"))).toEqual(["data_source:database:"]);
  });

  test("a foreign key is no edge", () => {
    expect(linksFrom("db/pallets.sql")).toEqual([`db/pallets.sql writes_data ${TABLE}pallets`]);
  });

  test("COPY writes or reads its table, and the address is not read", () => {
    expect(linksFrom("db/load.sql")).toEqual([`db/load.sql reads_data ${TABLE}pallets`, `db/load.sql writes_data ${TABLE}crates`]);
    expect(nodes.some((n) => n.includes("dock-intake"))).toBe(false);
  });

  test("a trigger is a function node in its file, on its table, and its body's edges start at it", () => {
    expect(triggers).toContain("function:crate_moved @db/triggers.sql in db/triggers.sql");
    expect(linksFrom("crate_moved")).toEqual([
      `crate_moved triggers_on ${TABLE}crates`,
      `crate_moved writes_data ${TABLE}crate_moves`,
      `crate_moved writes_data ${TABLE}pallets`,
    ]);
  });

  test("a trigger in a string is a function node in the function that holds the string", () => {
    expect(triggers).toContain("function:shelf_added @src/install.ts in installShelfTrigger");
    expect(linksFrom("shelf_added")).toEqual([`shelf_added triggers_on ${TABLE}shelves`, `shelf_added writes_data ${TABLE}crates`]);
  });

  test("a trigger in a string held by a method is a function node in that method", () => {
    expect(triggers).toContain("function:line_posted @src/ledger.py in Ledger.install");
    expect(linksFrom("line_posted")).toEqual([`line_posted triggers_on ${TABLE}journal_rows`, `line_posted writes_data ${TABLE}journal_sums`]);
  });

  test("the triggers are the only nodes of their names, and none is stored under a kind of its own", () => {
    expect(triggers).toEqual([
      "function:crate_moved @db/triggers.sql in db/triggers.sql",
      "function:line_posted @src/ledger.py in Ledger.install",
      "function:shelf_added @src/install.ts in installShelfTrigger",
    ]);
    expect(nodes.filter((n) => !n.startsWith("data_source:"))).toEqual([]);
  });

  test("a trigger in a string names its own language, SQL; one in an .sql file names none", () => {
    expect(triggerLangs).toEqual({ crate_moved: "", shelf_added: "sql", line_posted: "sql" });
  });

  test("a call of a trigger's name in code is no call of the trigger", async () => {
    const view = await openView(project, store);
    try {
      const calls = view.db
        .query(
          `SELECT e.dst_id AS dst, e.call_state AS state FROM edges e JOIN symbols s ON s.id = e.src_id
            WHERE e.layer = ? AND s.qualified_name = 'installShelfTrigger' AND e.kind = 'calls' AND e.dst_name = 'shelf_added'`,
        )
        .all(view.layer) as { dst: number | null; state: string }[];
      expect(calls).toEqual([{ dst: null, state: "unresolved" }]);
    } finally {
      view.db.close();
    }
  });

  test("an FTS virtual table is a table node", () => {
    expect(nodeNames()).toContain(`${TABLE}crate_text`);
    expect(linksFrom("db/search.sql")).toEqual([`db/search.sql writes_data ${TABLE}crate_text`]);
  });
});

describe("SQL in a string", () => {
  test("any letter case, with a value joined on", () => {
    expect(linksFrom("findCrate")).toEqual([`findCrate reads_data ${TABLE}crates`]);
  });

  test("placeholders: %s, %(name)s, $1 and a .format field", () => {
    expect(linksFrom("mark")).toEqual([`mark writes_data ${TABLE}pallets`]);
    expect(linksFrom("shelf")).toEqual([`shelf reads_data ${TABLE}shelves`]);
    expect(linksFrom("forget")).toEqual([`forget writes_data ${TABLE}crate_moves`]);
  });

  test("a shell script's string", () => {
    expect(linksFrom("seed")).toEqual([`seed writes_data ${TABLE}crate_moves`]);
  });

  test("a label that starts like a statement and does not parse gives nothing", () => {
    expect(linksFrom("caption")).toEqual([]);
    expect(linksFrom("src/labels.ts")).toEqual([]);
  });

  test("a placeholder where a query or a table's name would be names no table: the store alone", () => {
    expect(linksFrom("count_rows")).toEqual(["count_rows reads_data data_source:database:"]);
  });

  test("dialects that parse the statement and name different tables give no edge", () => {
    expect(linksFrom("vaultBoxes")).toEqual([]);
    expect(nodeNames().some((n) => n.includes("boxes"))).toBe(false);
  });
});

describe("a creating write: the write of a statement that creates the relation it names", () => {
  const C = CREATING_WRITE;
  const edgesFrom = (src: string) => dataEdges.filter((e) => e.startsWith(`${src} `));

  test("CREATE TABLE, with IF NOT EXISTS, TEMP or AS SELECT, and CREATE MATERIALIZED VIEW mark the write; the query's tables stay reads", () => {
    expect(edgesFrom("db/racks.sql")).toEqual([
      "db/racks.sql reads_data rack_facts -",
      "db/racks.sql reads_data rack_source -",
      `db/racks.sql writes_data rack_copy ${C}`,
      `db/racks.sql writes_data rack_totals ${C}`,
      `db/racks.sql writes_data racks ${C}`,
      `db/racks.sql writes_data scratch_racks ${C}`,
    ]);
  });

  test("CREATE VIEW marks the view, not the table its query reads", () => {
    expect(edgesFrom("db/views.sql")).toEqual(["db/views.sql reads_data crates -", `db/views.sql writes_data heavy_crates ${C}`]);
  });

  test("CREATE VIRTUAL TABLE marks the write", () => {
    expect(edgesFrom("db/search.sql")).toEqual([`db/search.sql writes_data crate_text ${C}`]);
  });

  test("CREATE INDEX is a plain write to its table, beside the CREATE TABLE that creates it", () => {
    expect(edgesFrom("db/schema.sql")).toEqual(["db/schema.sql writes_data crates -", `db/schema.sql writes_data crates ${C}`]);
  });

  test("INSERT, UPDATE, DELETE, ALTER TABLE, CREATE INDEX and DROP are plain writes", () => {
    expect(edgesFrom("db/rack-changes.sql")).toEqual([
      "db/rack-changes.sql writes_data racks -",
      "db/rack-changes.sql writes_data racks -",
      "db/rack-changes.sql writes_data racks -",
      "db/rack-changes.sql writes_data racks -",
      "db/rack-changes.sql writes_data racks -",
      "db/rack-changes.sql writes_data scratch_racks -",
    ]);
  });

  test("a foreign key's referenced table gives no edge, so no mark; the table the statement creates has it", () => {
    expect(edgesFrom("db/pallets.sql")).toEqual([`db/pallets.sql writes_data pallets ${C}`]);
  });

  test("a trigger's ON table and its body's writes carry no mark", () => {
    expect(edgesFrom("crate_moved")).toEqual(["crate_moved triggers_on crates -", "crate_moved writes_data crate_moves -", "crate_moved writes_data pallets -"]);
  });

  test("SQL in a string of code: each creating form marks its write; the tables read and an INSERT carry no mark", () => {
    expect(edgesFrom("make_racks")).toEqual([
      "make_racks reads_data rack_log -",
      "make_racks reads_data rack_log -",
      "make_racks reads_data rack_log -",
      "make_racks writes_data rack_log -",
      `make_racks writes_data rack_log ${C}`,
      `make_racks writes_data rack_mv ${C}`,
      `make_racks writes_data rack_snap ${C}`,
      `make_racks writes_data rack_text ${C}`,
      `make_racks writes_data rack_view ${C}`,
    ]);
  });

  test("the mark is on a write alone, and no edge kind is new", () => {
    expect(dataEdges.filter((e) => e.endsWith(` ${C}`) && !e.includes(" writes_data "))).toEqual([]);
    expect([...new Set(dataEdges.map((e) => e.split(" ")[1]))].sort()).toEqual(["reads_data", "triggers_on", "writes_data"]);
  });
});

describe("what the parser cannot read", () => {
  test("a statement of an .sql file gives no edge and is counted; a string is not", () => {
    expect(linksFrom("db/legacy.sql")).toEqual([]);
    expect(nodeNames().some((n) => /crate_gone|crate_notes|ledger_lines/.test(n))).toBe(false);
    // db/legacy.sql's two, db/not-routines.sql's operator and DO block, and the routines read from
    // their heads alone: db/mysql.sql's three, db/heads.sql's four, db/oracle.sql's and db/plsql.sql's two
    // each, and db/distributed.sql's two.
    expect(stats.notRead.statements).toBe(17);
  });

  test("the answer's freshness says how many statements were not read", async () => {
    const view = await openView(project, store);
    try {
      expect(view.freshness.statementsNotRead).toBe(17);
    } finally {
      view.db.close();
    }
  });
});

describe("routines: CREATE FUNCTION and CREATE PROCEDURE", () => {
  const routinesIn = (file: string) => routines.filter((r) => r.includes(` @${file}:`));

  test("PostgreSQL: each routine is a function node in its file, named by the last part of its name, signed with its kind", () => {
    expect(routinesIn("db/routines.sql")).toEqual([
      "function:function bump_size @db/routines.sql:5-10 in db/routines.sql []",
      "function:function crate_count @db/routines.sql:2-3 in db/routines.sql []",
      "function:function crate_count @db/routines.sql:4-4 in db/routines.sql []",
      "function:function heaviest @db/routines.sql:11-12 in db/routines.sql []",
      "function:procedure restock @db/routines.sql:13-17 in db/routines.sql []",
    ]);
  });

  test("a body in a string is read as SQL; one that is not SQL, as PL/pgSQL, gives no edge and is not counted", () => {
    // Two overloads of one name are two nodes; their edges are the union of both bodies.
    expect(linksFrom("crate_count")).toEqual([`crate_count reads_data ${TABLE}crate_text`, `crate_count reads_data ${TABLE}crates`]);
    expect(linksFrom("bump_size")).toEqual([]);
  });

  test("a RETURN body and a BEGIN ATOMIC body give their tables", () => {
    expect(linksFrom("heaviest")).toEqual([`heaviest reads_data ${TABLE}pallets`]);
    expect(linksFrom("restock")).toEqual([`restock writes_data ${TABLE}crate_moves`, `restock writes_data ${TABLE}crates`]);
  });

  test("the statement after the routines is still read, and a routine's body gives the file no edge", () => {
    expect(linksFrom("db/routines.sql")).toEqual([`db/routines.sql reads_data ${TABLE}shelves`]);
  });

  test("SQL Server: CREATE OR ALTER PROCEDURE ... AS BEGIN ... END, AS RETURN, a one-statement body; a nested block's tables count", () => {
    expect(routinesIn("db/procedures.sql")).toEqual([
      "function:function big_crates @db/procedures.sql:8-8 in db/procedures.sql []",
      "function:procedure list_shelves @db/procedures.sql:9-9 in db/procedures.sql []",
      "function:procedure purge_crates @db/procedures.sql:1-7 in db/procedures.sql []",
    ]);
    expect(linksFrom("purge_crates")).toEqual([`purge_crates reads_data ${TABLE}pallets`, `purge_crates writes_data ${TABLE}crates`]);
    expect(linksFrom("big_crates")).toEqual([`big_crates reads_data ${TABLE}crates`]);
    expect(linksFrom("list_shelves")).toEqual([`list_shelves reads_data ${TABLE}shelves`]);
    expect(linksFrom("db/procedures.sql")).toEqual([`db/procedures.sql writes_data ${TABLE}crate_log`]);
  });

  test("IF NOT EXISTS with a query body; a body in another language is a node with no edge", () => {
    expect(routinesIn("db/udfs.sql")).toEqual([
      "function:function crate_weight @db/udfs.sql:1-1 in db/udfs.sql []",
      "function:function js_add @db/udfs.sql:2-2 in db/udfs.sql []",
    ]);
    expect(linksFrom("crate_weight")).toEqual([`crate_weight reads_data ${TABLE}crates`]);
    expect(linksFrom("js_add")).toEqual([]);
  });

  test("an aggregate, a macro, a type, an operator, a DO block, a call, a DROP and an ALTER of a function are no routine node", () => {
    expect(routinesIn("db/not-routines.sql")).toEqual([]);
    expect(linksFrom("db/not-routines.sql")).toEqual([`db/not-routines.sql reads_data ${TABLE}shelves`]);
  });


  test("a routine in a string of code is a function node in the function that holds the string, naming SQL as its language", () => {
    expect(routinesIn("src/routines.py")).toEqual(["function:function shelf_count @src/routines.py:2-2 in install_counts [sql]"]);
    expect(routinesIn("src/routines.ts")).toEqual(["function:procedure clear_moves @src/routines.ts:5-5 in installClear [sql]"]);
    expect(linksFrom("shelf_count")).toEqual([`shelf_count reads_data ${TABLE}shelves`]);
    expect(linksFrom("clear_moves")).toEqual([`clear_moves writes_data ${TABLE}crate_moves`]);
    expect(linksFrom("install_counts")).toEqual([]);
  });

  test("a call of a routine's name in code is no call of the routine", async () => {
    const view = await openView(project, store);
    try {
      const calls = view.db
        .query(
          `SELECT e.dst_id AS dst, e.call_state AS state FROM edges e JOIN symbols s ON s.id = e.src_id
            WHERE e.layer = ? AND s.qualified_name = 'installClear' AND e.kind = 'calls' AND e.dst_name = 'clear_moves'`,
        )
        .all(view.layer) as { dst: number | null; state: string }[];
      expect(calls).toEqual([{ dst: null, state: "unresolved" }]);
    } finally {
      view.db.close();
    }
  });

  test("triggers and routines share one shape: a trigger's node is signed with its kind like a routine's", () => {
    expect(routinesIn("db/triggers.sql")).toEqual(["function:trigger crate_moved @db/triggers.sql:1-5 in db/triggers.sql []"]);
  });
});

describe("routines no dialect parses: a node from the statement's head", () => {
  const routinesIn = (file: string) => routines.filter((r) => r.includes(` @${file}:`));
  const noEdges = (...names: string[]) => names.flatMap((n) => linksFrom(n));

  test("MySQL: BEGIN ... END bodies, with DEFINER = user and a quoted, qualified name; the statement after them is read", () => {
    expect(routinesIn("db/mysql.sql")).toEqual([
      "function:function crate_total @db/mysql.sql:9-14 in db/mysql.sql []",
      "function:procedure move_crate @db/mysql.sql:1-8 in db/mysql.sql []",
      "function:procedure weigh @db/mysql.sql:15-15 in db/mysql.sql []",
    ]);
    expect(noEdges("move_crate", "crate_total", "weigh")).toEqual([]);
    expect(linksFrom("db/mysql.sql")).toEqual([`db/mysql.sql writes_data ${TABLE}pallets`]);
  });

  test("PostgreSQL: OR REPLACE PROCEDURE, a procedure's PL/pgSQL string body, IF NOT EXISTS, TEMPORARY; named by the last part as written", () => {
    expect(routinesIn("db/heads.sql")).toEqual([
      "function:function shelf_total @db/heads.sql:7-7 in db/heads.sql []",
      "function:procedure Refill @db/heads.sql:6-6 in db/heads.sql []",
      "function:procedure scratch @db/heads.sql:8-8 in db/heads.sql []",
      "function:procedure tidy @db/heads.sql:1-5 in db/heads.sql []",
    ]);
    // The head gives no table: not the body's, though IF NOT EXISTS's body would read shelves.
    expect(noEdges("tidy", "Refill", "shelf_total", "scratch")).toEqual([]);
    expect(linksFrom("db/heads.sql")).toEqual([`db/heads.sql writes_data ${TABLE}shelves`]);
  });

  test("Oracle with `/` lines: OR REPLACE EDITIONABLE, a declaration section, END name, RETURN type; the `/` is no statement", () => {
    expect(routinesIn("db/oracle.sql")).toEqual([
      "function:function crate_mass @db/oracle.sql:11-15 in db/oracle.sql []",
      "function:procedure purge_old @db/oracle.sql:1-9 in db/oracle.sql []",
    ]);
    expect(noEdges("purge_old", "crate_mass")).toEqual([]);
    expect(linksFrom("db/oracle.sql")).toEqual([`db/oracle.sql writes_data ${TABLE}pallets`]);
  });

  test("Oracle with no `/` line: the declaration section's `;` ends no statement, and the statement after is read", () => {
    expect(routinesIn("db/plsql.sql")).toEqual([
      "function:function crate_name @db/plsql.sql:6-6 in db/plsql.sql []",
      "function:procedure count_crates @db/plsql.sql:1-5 in db/plsql.sql []",
    ]);
    expect(linksFrom("db/plsql.sql")).toEqual([`db/plsql.sql reads_data ${TABLE}shelves`]);
  });

  test("SQL Server: parameters without parentheses, a bracketed name, batches ended by GO with and without `;`", () => {
    expect(routinesIn("db/batches.sql")).toEqual([
      "function:procedure list_pallets @db/batches.sql:5-6 in db/batches.sql []",
      "function:procedure move_out @db/batches.sql:1-3 in db/batches.sql []",
    ]);
    // The body's statements are the procedure's, not the file's: only the batch after them is.
    expect(linksFrom("db/batches.sql")).toEqual([`db/batches.sql writes_data ${TABLE}crate_log`]);
  });

  test("a trigger's head gives a node the same way, with no table it fires on", () => {
    expect(routinesIn("db/legacy.sql")).toEqual(["function:trigger crate_gone @db/legacy.sql:1-4 in db/legacy.sql []"]);
    expect(linksFrom("crate_gone")).toEqual([]);
  });

  test("a routine in a string of code that no dialect parses gives nothing, with a name or a placeholder", () => {
    expect(routinesIn("src/unparsed.ts")).toEqual([]);
    expect(linksFrom("installTidy")).toEqual([]);
  });
});

describe("what makes a statement a routine: its head alone", () => {
  const routinesIn = (file: string) => routines.filter((r) => r.includes(` @${file}:`));

  test("with GO lines, a table named Procedure in [ ] and a column named trigger make no routine: every statement is read", () => {
    expect(routinesIn("db/go-names.sql")).toEqual([]);
    expect(linksFrom("db/go-names.sql")).toEqual([
      `db/go-names.sql writes_data ${TABLE}counts`,
      `db/go-names.sql writes_data ${TABLE}events`,
      `db/go-names.sql writes_data ${TABLE}events`,
      `db/go-names.sql writes_data ${TABLE}procedure`,
      `db/go-names.sql writes_data ${TABLE}procedure`,
    ]);
  });

  test("with / lines, tables named Trigger unquoted and Function in quotes make no routine: every statement is read", () => {
    expect(routinesIn("db/slash-names.sql")).toEqual([]);
    expect(linksFrom("db/slash-names.sql")).toEqual([
      `db/slash-names.sql writes_data ${TABLE}docks`,
      `db/slash-names.sql writes_data ${TABLE}function`,
      `db/slash-names.sql writes_data ${TABLE}function`,
      `db/slash-names.sql writes_data ${TABLE}trigger`,
      `db/slash-names.sql writes_data ${TABLE}trigger`,
    ]);
  });

  test("BEGIN DISTRIBUTED TRANSACTION and TRAN in a routine open no block: each routine ends at its END, and the statement after is read", () => {
    expect(routinesIn("db/distributed.sql")).toEqual([
      "function:procedure ship_all @db/distributed.sql:1-6 in db/distributed.sql []",
      "function:procedure ship_some @db/distributed.sql:7-12 in db/distributed.sql []",
    ]);
    expect(linksFrom("db/distributed.sql")).toEqual([`db/distributed.sql writes_data ${TABLE}ship_log`]);
  });

  test("CREATE PROC and CREATE OR ALTER PROC give the procedure nodes, lines and tables CREATE PROCEDURE gives", () => {
    const procs = routinesIn("db/proc.sql");
    const procedures = routinesIn("db/procedure.sql");
    expect(procs).toEqual([
      "function:procedure clear_bins @db/proc.sql:1-5 in db/proc.sql []",
      "function:procedure count_bins @db/proc.sql:6-6 in db/proc.sql []",
    ]);
    expect(procs.map((r) => r.replaceAll("bins", "trays").replaceAll("proc.sql", "procedure.sql"))).toEqual(procedures);
    const spelled = (names: string[], from: string, to: string) =>
      names.flatMap((n) => linksFrom(n)).map((l) => l.replaceAll(from, to)).sort();
    expect(spelled(["clear_bins", "count_bins"], "bins", "trays")).toEqual(spelled(["clear_trays", "count_trays"], "trays", "trays"));
    expect(linksFrom("clear_trays")).toEqual([`clear_trays writes_data ${TABLE}crates`, `clear_trays writes_data ${TABLE}trays`]);
    expect(linksFrom("db/proc.sql")).toEqual([`db/proc.sql writes_data ${TABLE}bin_log`]);
    expect(linksFrom("db/procedure.sql")).toEqual([`db/procedure.sql writes_data ${TABLE}tray_log`]);
  });
});

describe("where each statement is in the text: its start and end offset, in UTF-16 code units, without its separator", () => {
  const spans = (text: string) => readSql(text, "").map((s) => text.slice(s.from, s.to));

  test("several statements on one line", () => {
    expect(spans("SELECT 1 FROM a;  DELETE FROM b ;UPDATE c SET x = 1")).toEqual(["SELECT 1 FROM a", "DELETE FROM b", "UPDATE c SET x = 1"]);
  });

  test("a non-ASCII character, in the basic plane or past it, before a statement", () => {
    expect(spans("SELECT 'é' FROM a; SELECT '😀' FROM b;\nSELECT * FROM c")).toEqual(["SELECT 'é' FROM a", "SELECT '😀' FROM b", "SELECT * FROM c"]);
  });

  test("statements over several lines and a routine whose body holds `;`", () => {
    const text = "CREATE TRIGGER t AFTER UPDATE ON a\nBEGIN\n  DELETE FROM b;\nEND;\nSELECT * FROM c;";
    expect(spans(text)).toEqual(["CREATE TRIGGER t AFTER UPDATE ON a\nBEGIN\n  DELETE FROM b;\nEND", "SELECT * FROM c"]);
  });
});

describe("whether a text is separated by GO or `/` lines: worked out from the text, or as the caller says", () => {
  const body = "CREATE PROCEDURE p AS\n  INSERT INTO bb VALUES(7);\n  DELETE FROM cc;";
  const read = (text: string, separated?: boolean) => readSql(text, "", separated).map((s) => [text.slice(s.from, s.to), s.separated]);

  test("left out, it is worked out from the text: a GO line runs a procedure to it, its `;` end nothing", () => {
    expect(read(`${body}\nGO\nSELECT * FROM dd\nGO\n`)).toEqual([
      [body, true],
      ["SELECT * FROM dd", true],
    ]);
    expect(read(body)).toEqual([
      ["CREATE PROCEDURE p AS\n  INSERT INTO bb VALUES(7)", false],
      ["DELETE FROM cc", false],
    ]);
  });

  test("given, it holds for a statement cut out of a separated text, which has no GO line left", () => {
    const [statement] = readSql(body, "", true);
    expect(statement?.separated).toBe(true);
    expect(statement?.routines).toEqual([
      {
        kind: "procedure",
        name: "p",
        on: null,
        refs: [
          { op: "write", at: { to: "table", name: "bb" } },
          { op: "write", at: { to: "table", name: "cc" } },
        ],
      },
    ]);
    expect(read(`${body}\nGO\n`, false).map(([text]) => text)).toEqual(["CREATE PROCEDURE p AS\n  INSERT INTO bb VALUES(7)", "DELETE FROM cc"]);
  });
});

describe("whose each statement is, by the rules of its dialect", () => {
  /** Each statement's text, what it creates (`kind name`), and the tables that code and the file read and write. */
  const read = (text: string) =>
    readSql(text, "").map((s) => {
      const tables = (refs: readonly { op: string; at: { to: string; name?: string } }[]) => refs.map((r) => `${r.op} ${r.at.name}`);
      const routines = s.routines ?? [];
      const code = s.read ? routines.map((r) => `${r.kind} ${r.name}`) : s.head ? [`${s.head.kind} ${s.head.name}`] : [];
      return { text: text.slice(s.from, s.to), read: s.read, code, of: s.read ? tables(routines.flatMap((r) => r.refs)) : [], file: s.read ? tables(s.refs ?? []) : [] };
    });

  test("a body of one statement ends at its `;`: a trigger's AS opens no declarations, nor do two words that start a statement", () => {
    for (const head of ["CREATE TRIGGER tr ON a INSTEAD OF DELETE AS ROLLBACK TRANSACTION", "CREATE TRIGGER tr ON a AFTER DELETE AS REVERT now", "CREATE PROCEDURE p AS COMMIT TRAN", "CREATE PROCEDURE p AS DROP TABLE b"]) {
      expect(read(`${head};\nDELETE FROM c;\n`).map((s) => [s.text, s.file])).toEqual([[head, []], ["DELETE FROM c", ["write c"]]]);
    }
    // Oracle's declarations still hold their `;`.
    expect(read("CREATE PROCEDURE p IS v NUMBER; BEGIN DELETE FROM b; END;\nDELETE FROM c;").map((s) => s.file)).toEqual([[], ["write c"]]);
  });

  test("a SQL Server procedure gives its body's tables whatever its parameters and options are written as", () => {
    for (const header of [
      "p @a INT",
      "[dbo].[p] @a INT = 5, @b VARCHAR(10) = 'AS' OUTPUT, @c dbo.Ids READONLY",
      "p @a AS INT WITH RECOMPILE, EXECUTE AS OWNER",
      "p (@a DECIMAL(9, 2) = 5, @b INT OUTPUT)",
      "p WITH RECOMPILE",
    ]) {
      const [body, after, ...rest] = read(`CREATE PROC ${header} AS BEGIN UPDATE b SET x = 1; DELETE FROM c; END;\nSELECT * FROM d;`);
      expect(body).toMatchObject({ read: true, code: ["procedure p"], of: ["write b", "write c"], file: [] });
      expect(after).toMatchObject({ file: ["read d"] });
      expect(rest).toEqual([]);
    }
    // The last statement of a body may leave out its `;`.
    for (const header of ["p @a INT", "p"]) expect(read(`CREATE PROC ${header} AS\nSELECT * FROM b\nGO\n`)).toMatchObject([{ read: true, of: ["read b"] }]);
    // A body no dialect parses is still read from its head alone.
    expect(read("CREATE PROC p @a INT AS BEGIN ((( END;")).toMatchObject([{ read: false, code: ["procedure p"] }]);
  });

  test("a SQL Server body with no BEGIN and no GO line ends at its first `;`: whose the rest is, the file does not say", () => {
    expect(read("CREATE PROC p @a INT AS UPDATE b SET x = @a; DELETE FROM c;")).toMatchObject([
      { of: ["write b"], file: [] },
      { of: [], file: ["write c"] },
    ]);
  });

  test("MySQL's DELIMITER: each delimiter ends a statement, the `;` of a body do not, and the command is no statement", () => {
    for (const [name, end] of [["$$", "$$"], ["//", " //"], [";;", ";;"], ["|", "\n|"]] as const) {
      const text = [
        `DELIMITER ${name}`,
        `CREATE TRIGGER tr BEFORE INSERT ON a FOR EACH ROW BEGIN INSERT INTO b (n) VALUES ('é ${name}'); DELETE FROM c; END${end}`,
        `-- a comment with ${name}`,
        `CREATE PROCEDURE p() BEGIN DELETE FROM b; END${end}`,
        "delimiter ;",
        "DELETE FROM d;",
        "",
      ].join("\n");
      expect(read(text)).toMatchObject([
        { text: `CREATE TRIGGER tr BEFORE INSERT ON a FOR EACH ROW BEGIN INSERT INTO b (n) VALUES ('é ${name}'); DELETE FROM c; END`, code: ["trigger tr"], of: ["write b", "write c"] },
        { text: "CREATE PROCEDURE p() BEGIN DELETE FROM b; END", code: ["procedure p"] },
        { text: "DELETE FROM d", file: ["write d"] },
      ]);
    }
  });

  test("a line that starts with the word delimiter inside a statement is no command", () => {
    expect(read("CREATE TABLE a (\n  id INT,\n  delimiter CHAR(1)\n);\nDELETE FROM b;").map((s) => s.file)).toEqual([["write a"], ["write b"]]);
  });

  test("PostgreSQL's CREATE CONSTRAINT TRIGGER is a trigger, from its head when no dialect parses it", () => {
    const head = "CREATE CONSTRAINT TRIGGER tr AFTER INSERT OR UPDATE OF n ON s.a FROM b NOT DEFERRABLE FOR EACH ROW WHEN (NEW.n IS DISTINCT FROM OLD.n) EXECUTE PROCEDURE f('a', 1)";
    expect(read(`${head};\nDELETE FROM c;`)).toMatchObject([
      { text: head, read: false, code: ["trigger tr"] },
      { file: ["write c"] },
    ]);
    expect(read("CREATE TABLE a (id INT, CONSTRAINT trigger_id UNIQUE (id));")).toMatchObject([{ read: true, code: [] }]);
  });

  test("a long line is read in time in line with its length: each statement on it is where it says", () => {
    const n = 4000;
    const statements = Array.from({ length: n }, (_, i) => `INSERT INTO t (a, b) VALUES (${i}, 'é');`);
    const text = statements.join(" ");
    // In the square of the tokens this line took over 40 s; now it takes about one.
    const started = performance.now();
    const spans = readSql(text, "").map((s) => `${text.slice(s.from, s.to)};`);
    expect(spans).toEqual(statements);
    expect(performance.now() - started).toBeLessThan(20_000);
  });
});
