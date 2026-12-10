// A database's entity-relationship diagram (CODE_GRAPH.md, "A database's entity-relationship
// diagram"): the build stores what each statement states about a table's shape, in an .sql file and
// in a string of code alike, apart from nodes and edges, and databaseDiagram answers a layer's tables
// with their columns and the links their foreign keys state. A table the code only uses is there by
// name alone, marked; an ALTER's additions are applied and a reshaping one marks its table; a table
// created twice with different columns is marked. Re-indexing replaces a file's shapes, and no lookup
// of the code graph sees a column or a foreign key.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { extractFile } from "../../src/extract.ts";
import { loadParsers } from "../../src/loader.ts";
import { BASE_LAYER, dropLayer, GRAPH_SCHEMA_VERSION, graphDbPath, layerRow, openGraphDb, taskLayer } from "../../src/database/db.ts";
import { type DatabaseDiagram, databaseDiagram, DIAGRAM_MARKS, type DiagramTable, find, lookupSymbol } from "../../src/index.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(30_000);

const FIRST: Record<string, string> = {
  "db/schema.sql": [
    "CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
    "CREATE TABLE orders (",
    "  id INTEGER PRIMARY KEY,",
    "  customer_id INTEGER REFERENCES customers (id),",
    "  warehouse_id INTEGER,",
    "  FOREIGN KEY (warehouse_id) REFERENCES warehouses",
    ");",
    "ALTER TABLE orders ADD COLUMN note TEXT;",
    "CREATE TABLE shipments (id INTEGER, label TEXT);",
    "ALTER TABLE shipments RENAME COLUMN label TO tag;",
    "CREATE TABLE refunds AS SELECT id FROM orders;",
    // A column named like a key of another table, with no foreign key: no link.
    "CREATE TABLE notes (id INTEGER, customers_id INTEGER);",
    "",
  ].join("\n"),
  // A second creating statement of `customers`, after the first by path, with other columns.
  "db/zz-again.sql": "CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY, name TEXT);\n",
  // The same columns stated twice: no mark.
  "db/zz-same.sql": "CREATE TABLE IF NOT EXISTS notes (id INTEGER, customers_id INTEGER);\n",
  // A table created in a string of code, with a foreign key, and a table the code only reads.
  "src/store.ts": [
    "declare const db: { run(s: string): unknown; query(s: string): unknown };",
    "export function createAudits() {",
    '  return db.run("CREATE TABLE IF NOT EXISTS audits (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders (id))");',
    "}",
    "export function readLedger() {",
    '  return db.query("SELECT * FROM ledger");',
    "}",
    "",
  ].join("\n"),
  // A label that starts like a statement is no table and no shape.
  "src/labels.ts": 'export const caption = "Create table manually";\n',
};

let repo: string;
let firstCommit: string;
let secondCommit: string;
let db: Database;

function commit(files: Record<string, string>, message: string): string {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

const col = (name: string, type: string, notNull = false, primaryKey = false) => ({ name, type, notNull, primaryKey });
const tableOf = (diagram: DatabaseDiagram, name: string): DiagramTable | undefined => diagram.tables.find((t) => t.name === name);

beforeAll(async () => {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-diagram-")));
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, ".gitignore"), ".code-graph/\n");
  firstCommit = commit(FIRST, "first");
  db = openGraphDb(repo);
  await buildLayer(db, repo, firstCommit, BASE_LAYER);
});

afterAll(() => {
  db?.close();
  if (repo) rmSync(repo, { recursive: true, force: true });
});

describe("the diagram after an index", () => {
  test("each table created in an .sql file or a string of code holds its columns in order", () => {
    const diagram = databaseDiagram(db, BASE_LAYER);
    expect(tableOf(diagram, "customers")).toMatchObject({ defined: true, columns: [col("id", "INTEGER", false, true), col("name", "TEXT", true)] });
    expect(tableOf(diagram, "audits")).toEqual({
      name: "audits",
      defined: true,
      columns: [col("id", "INTEGER", false, true), col("order_id", "INTEGER", true)],
      marks: [],
    });
  });

  test("each foreign key is a link, with its columns and the referenced table and columns", () => {
    const diagram = databaseDiagram(db, BASE_LAYER);
    expect(diagram.links).toEqual([
      { from: "audits", columns: ["order_id"], to: "orders", referred: ["id"] },
      { from: "orders", columns: ["customer_id"], to: "customers", referred: ["id"] },
      { from: "orders", columns: ["warehouse_id"], to: "warehouses", referred: [] },
    ]);
  });

  test("no link without a foreign key: a column named like another table's key links nothing", () => {
    const diagram = databaseDiagram(db, BASE_LAYER);
    expect(diagram.links.some((l) => l.from === "notes" || l.from === "shipments" || l.from === "customers")).toBe(false);
  });

  test("tables are listed by name, and two reads of one layer give the same answer", () => {
    const diagram = databaseDiagram(db, BASE_LAYER);
    expect(diagram.tables.map((t) => t.name)).toEqual(["audits", "customers", "ledger", "notes", "orders", "refunds", "shipments", "warehouses"]);
    expect(databaseDiagram(db, BASE_LAYER)).toEqual(diagram);
  });

  test("a created table with no column list is defined with no columns", () => {
    expect(tableOf(databaseDiagram(db, BASE_LAYER), "refunds")).toEqual({ name: "refunds", defined: true, columns: [], marks: [] });
  });

  test("a label shaped like a statement gives no table", () => {
    expect(databaseDiagram(db, BASE_LAYER).tables.some((t) => t.name === "manually")).toBe(false);
  });
});

describe("extraction hands each statement's shape to the build", () => {
  test("an .sql file's shapes come with the line each statement starts on", () => {
    const { shapes } = extractFile(null, "db/schema.sql", "sql", FIRST["db/schema.sql"] as string);
    expect(shapes?.map((s) => `${s.line} ${s.op} ${s.table}`)).toEqual(["1 create customers", "2 create orders", "8 alter orders", "9 create shipments", "10 alter shipments", "12 create notes"]);
  });

  test("a string whose constant names the table gives its shape once, from the filled-in reading", async () => {
    const parsers = await loadParsers(["typescript"]);
    const src = [
      "declare const db: { run(s: string): unknown };",
      'const TABLE = "crates";',
      "export function make() {",
      "  return db.run(`CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY)`);",
      "}",
      "",
    ].join("\n");
    const { shapes } = extractFile(parsers, "src/make.ts", "typescript", src);
    expect(shapes).toEqual([{ line: 4, op: "create", table: "crates", columns: [{ name: "id", type: "INTEGER", notnull: false, primary: true }], foreign: [] }]);
  });

  test("an incomplete statement in a string, which may be a label, gives no shape", async () => {
    const parsers = await loadParsers(["typescript"]);
    const { shapes } = extractFile(parsers, "src/labels.ts", "typescript", FIRST["src/labels.ts"] as string);
    expect(shapes ?? []).toEqual([]);
  });
});

describe("what the repo does not define", () => {
  test("a table the code only reads is there by name alone, marked not defined in this repo", () => {
    expect(tableOf(databaseDiagram(db, BASE_LAYER), "ledger")).toEqual({ name: "ledger", defined: false, columns: [], marks: [DIAGRAM_MARKS.notDefined] });
  });

  test("a foreign key to a table no statement creates links to a table so marked", () => {
    expect(tableOf(databaseDiagram(db, BASE_LAYER), "warehouses")).toEqual({ name: "warehouses", defined: false, columns: [], marks: [DIAGRAM_MARKS.notDefined] });
  });

  test("the marks are the documented names", () => {
    expect(Object.values(DIAGRAM_MARKS)).toEqual(["not_defined_in_repo", "reshaped", "stated_differently"]);
  });
});

describe("statements that change a table", () => {
  test("an ALTER TABLE ADD COLUMN is applied after the created columns", () => {
    expect(tableOf(databaseDiagram(db, BASE_LAYER), "orders")).toEqual({
      name: "orders",
      defined: true,
      columns: [col("id", "INTEGER", false, true), col("customer_id", "INTEGER"), col("warehouse_id", "INTEGER"), col("note", "TEXT")],
      marks: [],
    });
  });

  test("a reshaping ALTER marks its table, which keeps its columns as created", () => {
    expect(tableOf(databaseDiagram(db, BASE_LAYER), "shipments")).toEqual({
      name: "shipments",
      defined: true,
      columns: [col("id", "INTEGER"), col("label", "TEXT")],
      marks: [DIAGRAM_MARKS.reshaped],
    });
  });

  test("a table created twice with different columns is marked, with the columns of the first by path and line", () => {
    expect(tableOf(databaseDiagram(db, BASE_LAYER), "customers")).toEqual({
      name: "customers",
      defined: true,
      columns: [col("id", "INTEGER", false, true), col("name", "TEXT", true)],
      marks: [DIAGRAM_MARKS.statedDifferently],
    });
  });

  test("a table created twice with the same columns is not marked", () => {
    expect(tableOf(databaseDiagram(db, BASE_LAYER), "notes")).toMatchObject({ defined: true, marks: [] });
  });
});

describe("shapes are stored apart and replaced on re-index", () => {
  test("a column is no symbol and a foreign key is no edge", () => {
    expect(find(db, BASE_LAYER, "customer_id").filter((h) => h.kind === "symbol" && h.name === "customer_id")).toEqual([]);
    expect(lookupSymbol(db, BASE_LAYER, "warehouse_id").cards).toEqual([]);
    // No edge starts at a table: a foreign key links tables in the diagram only.
    const fromTables = db
      .query("SELECT count(*) AS n FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = ? AND s.kind = 'data_source'")
      .get(BASE_LAYER) as { n: number };
    expect(fromTables.n).toBe(0);
    // `warehouses` is named only by a foreign key: it is no node of the code graph.
    expect(db.query("SELECT count(*) AS n FROM symbols WHERE layer = ? AND name = 'warehouses'").get(BASE_LAYER)).toEqual({ n: 0 });
  });

  test("re-indexing after a file's statements change replaces that file's shapes, in its own layer", async () => {
    secondCommit = commit(
      {
        "db/schema.sql": [
          "CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
          "CREATE TABLE orders (id INTEGER PRIMARY KEY, total REAL, customer_id INTEGER, FOREIGN KEY (customer_id) REFERENCES customers (id));",
          "",
        ].join("\n"),
      },
      "second",
    );
    const layer = taskLayer("diagram-task");
    await buildLayer(db, repo, secondCommit, layer);
    const task = databaseDiagram(db, layer);
    expect(tableOf(task, "orders")).toEqual({
      name: "orders",
      defined: true,
      columns: [col("id", "INTEGER", false, true), col("total", "REAL"), col("customer_id", "INTEGER")],
      marks: [],
    });
    expect(task.links).toEqual([
      { from: "audits", columns: ["order_id"], to: "orders", referred: ["id"] },
      { from: "orders", columns: ["customer_id"], to: "customers", referred: ["id"] },
    ]);
    // The tables only the old statements created are gone with them.
    expect(task.tables.map((t) => t.name)).toEqual(["audits", "customers", "ledger", "notes", "orders"]);
    // The base layer still answers its own commit.
    expect(tableOf(databaseDiagram(db, BASE_LAYER), "orders")?.columns.map((c) => c.name)).toEqual(["id", "customer_id", "warehouse_id", "note"]);
    // The base brought forward to the new commit answers as the task layer does.
    await buildLayer(db, repo, secondCommit, BASE_LAYER);
    expect(databaseDiagram(db, BASE_LAYER)).toEqual(task);
  });

  test("a dropped layer leaves no shape behind", async () => {
    const layer = taskLayer("dropped");
    await buildLayer(db, repo, secondCommit, layer);
    dropLayer(db, layer);
    for (const table of ["table_shapes", "shape_columns", "shape_foreign_keys"]) {
      expect(db.query(`SELECT count(*) AS n FROM ${table} WHERE layer = ?`).get(layer)).toEqual({ n: 0 });
    }
    expect(databaseDiagram(db, layer)).toEqual({ tables: [], links: [] });
  });
});

describe(`graph schema ${GRAPH_SCHEMA_VERSION}`, () => {
  test("a graph at schema 20 opens with the shape tables, and its layers are rebuilt at the next read", () => {
    db.close();
    const old = new Database(graphDbPath(repo));
    for (const table of ["table_shapes", "shape_columns", "shape_foreign_keys"]) old.run(`DROP TABLE ${table}`);
    old.run("PRAGMA user_version = 20");
    old.close();
    db = openGraphDb(repo);
    for (const table of ["table_shapes", "shape_columns", "shape_foreign_keys"]) {
      expect(db.query("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)).toEqual({ n: 1 });
    }
    expect(layerRow(db, BASE_LAYER)?.extractor).toBe(0);
  });
});
