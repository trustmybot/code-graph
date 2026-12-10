// Named databases (CODE_GRAPH.md, "A database's entity-relationship diagram"): the planner names each
// SQL database and says by path patterns where its creating statements are written. Each database's
// diagram holds only the tables its files create, two databases creating one table name give two
// entities, a foreign key to a table the database does not create is marked not defined there, and
// the tables in no database, those the code only uses among them, are their own diagram. With none
// written, one diagram holds every table. A write that would let two databases hold one file is
// refused; the planner's list counts each database's tables and the tables in none, and marks a
// database whose patterns hold no creating statement.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { BASE_LAYER, openGraphDb } from "../../src/database/db.ts";
import {
  type DatabaseDiagram,
  databaseDiagram,
  databaseOverview,
  DIAGRAM_MARKS,
  type DiagramTable,
  getDatabase,
  listDatabases,
  removeDatabase,
  UnknownDatabaseError,
  upsertDatabase,
} from "../../src/index.ts";
import type { Actor } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(30_000);

const PLANNER: Actor = { kind: "agent", role: "planner", host: "claude-code" } as Actor;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "db/shop/001.sql": [
    "CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers (id), warehouse_id INTEGER REFERENCES warehouses (id));",
    "",
  ].join("\n"),
  // A second database that also creates `orders`, with other columns, and links to a table the first creates.
  "db/audit/001.sql": [
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, event TEXT);",
    "CREATE TABLE events (id INTEGER PRIMARY KEY, order_id INTEGER REFERENCES orders (id), customer_id INTEGER REFERENCES customers (id));",
    "",
  ].join("\n"),
  // Created in a file no database holds.
  "scripts/seed.sql": "CREATE TABLE seeds (id INTEGER);\n",
  // A table the code only uses: no creating statement anywhere.
  "src/app.ts": ['declare const db: { query(s: string): unknown };', "export function readLedger() {", '  return db.query("SELECT * FROM ledger");', "}", ""].join("\n"),
  "docs/readme.md": "# shop\n",
};

let repo: string;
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

const names = (diagram: DatabaseDiagram): string[] => diagram.tables.map((t) => t.name);
const tableOf = (diagram: DatabaseDiagram, name: string): DiagramTable | undefined => diagram.tables.find((t) => t.name === name);
const write = (name: string, include: string[], exclude: string[] = []) => upsertDatabase(db, PLANNER, { name, purpose: `The ${name} database.`, include, exclude });

beforeAll(async () => {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-databases-")));
  git(repo, "init", "-q", "-b", "main");
  const sha = commit(FILES, "first");
  db = openGraphDb(repo);
  await buildLayer(db, repo, sha, BASE_LAYER);
});

afterAll(() => {
  db?.close();
  if (repo) rmSync(repo, { recursive: true, force: true });
});

describe("with no database written", () => {
  test("the diagram holds every table, as before", () => {
    expect(listDatabases(db)).toEqual([]);
    const all = databaseDiagram(db, BASE_LAYER);
    // Both creating statements of `orders` shape one entity, marked, with the columns and links of the
    // first by path: audit's, which names no `warehouses`.
    expect(names(all)).toEqual(["customers", "events", "ledger", "orders", "seeds"]);
    expect(tableOf(all, "orders")?.marks).toEqual([DIAGRAM_MARKS.statedDifferently]);
  });

  test("the list names none and counts every table as in no database", () => {
    expect(databaseOverview(db, BASE_LAYER)).toEqual({ databases: [], tablesInNoDatabase: 5 });
  });
});

describe("with databases written by path patterns", () => {
  beforeAll(() => {
    expect("database" in write("shop", ["db/shop"])).toBe(true);
    expect("database" in write("audit", ["db/audit/**"])).toBe(true);
  });

  test("each database's diagram holds only the tables its files create, and the tables they link to", () => {
    const shop = databaseDiagram(db, BASE_LAYER, "shop");
    expect(names(shop)).toEqual(["customers", "orders", "warehouses"]);
    expect(tableOf(shop, "customers")).toMatchObject({ defined: true, marks: [] });
    const audit = databaseDiagram(db, BASE_LAYER, "audit");
    expect(names(audit)).toEqual(["customers", "events", "orders"]);
  });

  test("two databases that each create a table give two entities, each shaped by its own statements alone", () => {
    expect(tableOf(databaseDiagram(db, BASE_LAYER, "shop"), "orders")).toEqual({
      name: "orders",
      defined: true,
      columns: [
        { name: "id", type: "INTEGER", notNull: false, primaryKey: true },
        { name: "customer_id", type: "INTEGER", notNull: false, primaryKey: false },
        { name: "warehouse_id", type: "INTEGER", notNull: false, primaryKey: false },
      ],
      marks: [],
    });
    expect(tableOf(databaseDiagram(db, BASE_LAYER, "audit"), "orders")).toEqual({
      name: "orders",
      defined: true,
      columns: [
        { name: "id", type: "INTEGER", notNull: false, primaryKey: true },
        { name: "event", type: "TEXT", notNull: false, primaryKey: false },
      ],
      marks: [],
    });
  });

  test("a foreign key to a table the database does not create is marked not defined there, even when another database creates it", () => {
    const audit = databaseDiagram(db, BASE_LAYER, "audit");
    expect(tableOf(audit, "customers")).toEqual({ name: "customers", defined: false, columns: [], marks: [DIAGRAM_MARKS.notDefined] });
    expect(audit.links).toEqual([
      { from: "events", columns: ["order_id"], to: "orders", referred: ["id"] },
      { from: "events", columns: ["customer_id"], to: "customers", referred: ["id"] },
    ]);
    expect(tableOf(databaseDiagram(db, BASE_LAYER, "shop"), "warehouses")).toMatchObject({ defined: false, marks: [DIAGRAM_MARKS.notDefined] });
  });

  test("the tables in no database are their own diagram, a table the code only uses among them", () => {
    const rest = databaseDiagram(db, BASE_LAYER);
    expect(names(rest)).toEqual(["ledger", "seeds"]);
    expect(tableOf(rest, "seeds")).toMatchObject({ defined: true, marks: [] });
    expect(tableOf(rest, "ledger")).toEqual({ name: "ledger", defined: false, columns: [], marks: [DIAGRAM_MARKS.notDefined] });
  });

  test("a name no database has is refused, naming the databases there are", () => {
    expect(() => databaseDiagram(db, BASE_LAYER, "warehouse")).toThrow(UnknownDatabaseError);
    expect(() => databaseDiagram(db, BASE_LAYER, "warehouse")).toThrow("no database warehouse in the code graph; the databases are audit, shop");
  });

  test("the list counts each database's tables and the tables in none, and marks a database whose patterns hold no creating statement", () => {
    expect("database" in write("archive", ["docs"])).toBe(true);
    const overview = databaseOverview(db, BASE_LAYER);
    expect(overview.databases.map((d) => ({ name: d.name, purpose: d.purpose, include: d.include, tables: d.tables, noCreatingStatement: d.noCreatingStatement }))).toEqual([
      { name: "archive", purpose: "The archive database.", include: ["docs"], tables: 0, noCreatingStatement: true },
      { name: "audit", purpose: "The audit database.", include: ["db/audit/**"], tables: 2, noCreatingStatement: false },
      { name: "shop", purpose: "The shop database.", include: ["db/shop"], tables: 2, noCreatingStatement: false },
    ]);
    expect(overview.tablesInNoDatabase).toBe(2);
    expect(removeDatabase(db, "archive")).toEqual({ removed: "archive" });
  });
});

describe("writing and removing a database", () => {
  test("a write whose patterns hold a file another database holds is refused, naming both and the file", () => {
    expect(write("everything", ["db/**"])).toEqual({
      reason: "the databases everything and audit would both hold db/audit/001.sql; a statement belongs to one database, so leave the file out of one of them with an exclude pattern",
    });
    expect(getDatabase(db, "everything")).toBeNull();
  });

  test("an exclude pattern that leaves the other database's files out lets the write through", () => {
    const written = write("everything", ["db/**"], ["db/audit", "db/shop"]);
    expect(written).toMatchObject({ database: { name: "everything", include: ["db/**"], exclude: ["db/audit", "db/shop"] } });
    expect(removeDatabase(db, "everything")).toEqual({ removed: "everything" });
  });

  test("writing a database again replaces it and does not refuse its own files", () => {
    const again = upsertDatabase(db, PLANNER, { name: " shop ", purpose: "Orders and customers.", include: ["db/shop/**"] });
    expect(again).toMatchObject({ database: { name: "shop", purpose: "Orders and customers.", include: ["db/shop/**"], exclude: [] } });
    expect(listDatabases(db).map((d) => d.name)).toEqual(["audit", "shop"]);
  });

  test("a blank name, a purpose of several lines or no pattern is refused with the value given", () => {
    expect(upsertDatabase(db, PLANNER, { name: "  ", purpose: "x", include: ["db"] })).toEqual({ reason: 'a database needs a name, got "  "' });
    expect(upsertDatabase(db, PLANNER, { name: "x", purpose: "one\ntwo", include: ["db"] })).toEqual({ reason: `the database x's purpose must be one line, got "one\\ntwo"` });
    expect(upsertDatabase(db, PLANNER, { name: "x", purpose: "One line.", include: [] })).toMatchObject({ reason: expect.stringContaining("needs at least one pattern") });
    expect(upsertDatabase(db, PLANNER, { name: "x", purpose: "One line.", include: [" "] })).toMatchObject({ reason: expect.stringContaining("must not be blank") });
  });

  test("databases are kept across a re-index", async () => {
    const sha = commit({ "scripts/seed.sql": "CREATE TABLE seeds (id INTEGER, label TEXT);\n" }, "second");
    await buildLayer(db, repo, sha, BASE_LAYER);
    expect(listDatabases(db).map((d) => d.name)).toEqual(["audit", "shop"]);
    expect(names(databaseDiagram(db, BASE_LAYER, "shop"))).toEqual(["customers", "orders", "warehouses"]);
  });

  test("removing a database gives its tables back to the diagram of the tables in no database", () => {
    expect(removeDatabase(db, "nope")).toEqual({ reason: "no database nope in the code graph" });
    expect(removeDatabase(db, "shop")).toEqual({ removed: "shop" });
    expect(names(databaseDiagram(db, BASE_LAYER))).toEqual(["customers", "ledger", "orders", "seeds", "warehouses"]);
    expect(removeDatabase(db, "audit")).toEqual({ removed: "audit" });
    expect(names(databaseDiagram(db, BASE_LAYER))).toEqual(["customers", "events", "ledger", "orders", "seeds"]);
  });
});
