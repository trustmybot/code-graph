// A task's scope follows table edges (trustmybot/tmb#309, CODE_GRAPH.md "Data sources"): a symbol the
// scope widens that writes a table, or reads one the objective names, brings in each file that holds the
// table's creating write (`CREATE TABLE` and the like), with the reason `defines:<table>`; a table the
// seeds only read brings in nothing (trustmybot/code-graph#57). A file that only reads or changes the
// table is not brought in by it, the store alone brings in nothing, the files one table brings in, and
// all tables together, are bounded and ordered by path, the area filter holds, a defining file's own
// tables are not followed, and a test file's CREATE defines a table only when no product file does.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TABLE_DEFINERS_MAX } from "./helpers/lookups.ts";
import { areaFilter, scope, type ScopeResult, symbolAreaFilter, upsertArea } from "../../src/index.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
const MIGRATIONS = TABLE_DEFINERS_MAX + 3;
/** The most defining files one scope brings in over all its tables: DEFINERS_TOTAL_MAX in rust/read/src/scope.rs. */
const DEFINERS_TOTAL_MAX = 8;
/** More tables, each with its own defining file, than one scope brings definers in for. */
const BULK_TABLES = DEFINERS_TOTAL_MAX + 2;
/** Enough tables in one schema file that a reason counted for each would outweigh a search hit, which weighs 11. */
const LEDGER_TABLES = 12;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  // Defines `orders` in an .sql file; it also writes `customers`, which it does not define.
  "db/schema.sql": "CREATE TABLE orders (id INTEGER PRIMARY KEY, big INTEGER);\nINSERT INTO customers (id) VALUES (1);\n",
  // Defines `customers`: reached only through the defining file above, so never brought in.
  "db/customers.sql": "CREATE TABLE customers (id INTEGER PRIMARY KEY);\n",
  // Reads `orders`.
  "src/report.ts": [
    "declare const db: { query(s: string): unknown };",
    "export function countOrders() {",
    '  return db.query("SELECT count(*) FROM orders");',
    "}",
    "",
  ].join("\n"),
  // Inserts into `orders`.
  "src/save.ts": [
    "declare const db: { run(s: string): unknown };",
    "export function saveOrder(id: number) {",
    '  return db.run("INSERT INTO orders (id) VALUES (" + id + ")");',
    "}",
    "",
  ].join("\n"),
  // Updates `orders`: changes the table, defines nothing.
  "src/mark.ts": [
    "declare const db: { run(s: string): unknown };",
    "export function markBig(id: number) {",
    '  return db.run("UPDATE orders SET big = 1 WHERE id = " + id);',
    "}",
    "",
  ].join("\n"),
  // Defines `audits` in a string of code.
  "src/audit-store.ts": [
    "declare const db: { run(s: string): unknown };",
    "export function createAudits() {",
    '  return db.run("CREATE TABLE IF NOT EXISTS audits (id INTEGER PRIMARY KEY)");',
    "}",
    "",
  ].join("\n"),
  // Inserts into `audits`.
  "src/audit-write.ts": [
    "declare const db: { run(s: string): unknown };",
    "export function writeAudit() {",
    '  return db.run("INSERT INTO audits (id) VALUES (1)");',
    "}",
    "",
  ].join("\n"),
  "src/audit-read.ts": [
    "declare const db: { query(s: string): unknown };",
    "export function readAudits() {",
    '  return db.query("SELECT id FROM audits");',
    "}",
    "",
  ].join("\n"),
  // A table name held in a variable: the store alone.
  "src/purge.ts": "declare const db: { run(s: string): unknown };\nexport function purge(table: string) {\n  return db.run(`DELETE FROM ${table} WHERE stale = 1`);\n}\n",
  // A table created in more migration files than one table may bring in.
  ...Object.fromEntries(Array.from({ length: MIGRATIONS }, (_, i) => [`migrations/${String(i).padStart(3, "0")}.sql`, "CREATE TABLE IF NOT EXISTS events (id INTEGER);\n"])),
  "src/events.ts": [
    "declare const db: { query(s: string): unknown };",
    "export function readEvents() {",
    '  return db.query("SELECT id FROM events");',
    "}",
    "",
  ].join("\n"),
  "src/events-write.ts": [
    "declare const db: { run(s: string): unknown };",
    "export function addEvent() {",
    '  return db.run("INSERT INTO events (id) VALUES (1)");',
    "}",
    "",
  ].join("\n"),
  // Many tables, each created in its own file, all written by one function.
  ...Object.fromEntries(Array.from({ length: BULK_TABLES }, (_, i) => [`db/bulk/t${String(i).padStart(2, "0")}.sql`, `CREATE TABLE bulk${String(i).padStart(2, "0")} (id INTEGER);\n`])),
  "src/bulk.ts": [
    "declare const db: { run(s: string): unknown };",
    "export function fillBulk() {",
    ...Array.from({ length: BULK_TABLES }, (_, i) => `  db.run("INSERT INTO bulk${String(i).padStart(2, "0")} (id) VALUES (1)");`),
    "}",
    "",
  ].join("\n"),
  // Many tables, all created in one file whose path sorts first, all written by one function.
  "db/ledger.sql": Array.from({ length: LEDGER_TABLES }, (_, i) => `CREATE TABLE ledger${String(i).padStart(2, "0")} (id INTEGER);\n`).join(""),
  "src/seed.ts": [
    "declare const db: { run(s: string): unknown };",
    "export function fillAll() {",
    ...Array.from({ length: LEDGER_TABLES }, (_, i) => `  db.run("INSERT INTO ledger${String(i).padStart(2, "0")} (id) VALUES (1)");`),
    "}",
    "",
  ].join("\n"),
  // Touches no table: only a search finds it.
  "src/invoice.ts": 'export function renderInvoice() {\n  return "invoice";\n}\n',
  // A table whose name holds a character no word does, and its reader.
  "db/items.sql": 'CREATE TABLE "order-items" (id INTEGER PRIMARY KEY);\n',
  "src/items.ts": [
    "declare const db: { query(s: string): unknown };",
    "export function listItems() {",
    "  return db.query('SELECT id FROM \"order-items\"');",
    "}",
    "",
  ].join("\n"),
  // A test that creates the product table `orders` for its fixture.
  "tests/orders-fixture.test.ts": [
    "declare const db: { run(s: string): unknown };",
    "export function ordersFixture() {",
    '  return db.run("CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY)");',
    "}",
    "",
  ].join("\n"),
  // A table only a test creates, written by product code.
  "tests/gadgets-fixture.test.ts": [
    "declare const db: { run(s: string): unknown };",
    "export function gadgetsFixture() {",
    '  return db.run("CREATE TABLE IF NOT EXISTS gadgets (id INTEGER PRIMARY KEY)");',
    "}",
    "",
  ].join("\n"),
  "src/gadgets.ts": [
    "declare const db: { run(s: string): unknown };",
    "export function addGadget() {",
    '  return db.run("INSERT INTO gadgets (id) VALUES (1)");',
    "}",
    "",
  ].join("\n"),
};

let project: string;
let store: Store;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-scope-tables-")));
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
});

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

async function scoped(input: { objective?: string; anchors?: string[]; skip?: string[] }): Promise<ScopeResult> {
  const view = await openView(project, store);
  try {
    // An area filter: the code graph filters by its areas alone.
    const { skip } = input;
    const path = skip === undefined ? null : areaFilter(view.db, view.layer, { skip });
    const symbol = skip === undefined ? null : symbolAreaFilter(view.db, view.layer, { skip });
    const filters = path === null || symbol === null ? null : { path, symbol };
    return scope(view.db, view.layer, { objective: input.objective ?? "", anchors: input.anchors ?? [], filter: filters });
  } finally {
    view.db.close();
  }
}

const viaOf = (result: ScopeResult, file: string): string[] | undefined => [...result.files, ...result.tests].find((f) => f.path === file)?.via;
/** Every file brought in through a table, as `path reason`. */
const definers = (result: ScopeResult): string[] =>
  [...result.files, ...result.tests].flatMap((f) => f.via.filter((v) => v.startsWith("defines:")).map((v) => `${f.path} ${v}`)).sort();

describe("a symbol that writes a table, or reads one the objective names, brings in the file that defines it", () => {
  test("a writer that inserts: the .sql file holding CREATE TABLE, with the table named in its reason", async () => {
    const result = await scoped({ anchors: ["saveOrder"] });
    expect(viaOf(result, "db/schema.sql")).toEqual(["defines:orders"]);
    expect(result.draft.files).toContain("db/schema.sql");
  });

  test("a writer that updates: the same defining file", async () => {
    const result = await scoped({ anchors: ["markBig"] });
    expect(viaOf(result, "db/schema.sql")).toEqual(["defines:orders"]);
  });

  test("a reader whose table the objective names, as a word with case ignored", async () => {
    const result = await scoped({ objective: "count the ORDERS", anchors: ["countOrders"] });
    expect(viaOf(result, "db/schema.sql")).toEqual(["defines:orders"]);
  });

  test("a reader whose table the objective names, when the name holds a character no word does", async () => {
    const result = await scoped({ objective: "Fix the Order-Items list", anchors: ["listItems"] });
    expect(viaOf(result, "db/items.sql")).toContain("defines:order-items");
    // The search may widen other symbols, whose tables come in on their own.
    for (const objective of ["Fix the reorder-items list", "Fix the order-items_old list"])
      expect(definers(await scoped({ objective, anchors: ["listItems"] }))).not.toContain("db/items.sql defines:order-items");
  });

  test("a file anchor: the tables the code in that file writes", async () => {
    const result = await scoped({ anchors: ["src/save.ts"] });
    expect(viaOf(result, "src/save.ts")).toEqual(["anchor"]);
    expect(viaOf(result, "db/schema.sql")).toEqual(["defines:orders"]);
  });

  test("a table defined in a string of code: the file of the function holding the string", async () => {
    const result = await scoped({ anchors: ["writeAudit"] });
    expect(definers(result)).toEqual(["src/audit-store.ts defines:audits"]);
  });

  test("a symbol the objective's search widens follows its tables too", async () => {
    const result = await scoped({ objective: "saveOrder" });
    expect(viaOf(result, "db/schema.sql")).toEqual(["defines:orders"]);
  });
});

describe("what a table does not bring in", () => {
  test("a table the seeds only read brings in none of its defining files (#57)", async () => {
    for (const anchor of ["countOrders", "readAudits", "readEvents", "src/report.ts"]) expect(definers(await scoped({ anchors: [anchor] }))).toEqual([]);
  });

  test("files that only read, insert into or update the table", async () => {
    const result = await scoped({ anchors: ["saveOrder"] });
    for (const file of ["src/report.ts", "src/mark.ts"]) expect(viaOf(result, file)).toBeUndefined();
    expect(definers(result)).toEqual(["db/schema.sql defines:orders"]);
  });

  test("a write to the store alone, with no table's name, brings in nothing", async () => {
    const result = await scoped({ anchors: ["purge"] });
    expect(definers(result)).toEqual([]);
    expect(result.draft.files).toEqual(["src/purge.ts"]);
  });

  test("a defining file's own tables are not followed again", async () => {
    const result = await scoped({ anchors: ["saveOrder"] });
    expect(viaOf(result, "db/customers.sql")).toBeUndefined();
  });

  test("the area filter keeps a defining file out, as it does a caller", async () => {
    const view = await openView(project, store);
    const commit = git(project, "rev-parse", "HEAD");
    expect("area" in upsertArea(view.db, HUMAN, { name: "schema", purpose: "The SQL schema.", include: ["db/**"], exclude: [] }, commit)).toBe(true);
    view.db.close();
    const result = await scoped({ anchors: ["saveOrder"], skip: ["schema"] });
    expect(viaOf(result, "db/schema.sql")).toBeUndefined();
    expect(viaOf(result, "src/save.ts")).toEqual(["anchor"]);
  });
});

describe("a test file's CREATE", () => {
  test("is not a table's definer when a product file defines the table", async () => {
    const result = await scoped({ anchors: ["saveOrder"] });
    expect(viaOf(result, "tests/orders-fixture.test.ts")).toBeUndefined();
    expect(definers(result)).toEqual(["db/schema.sql defines:orders"]);
  });

  test("is the table's definer when no product file defines it", async () => {
    const result = await scoped({ anchors: ["addGadget"] });
    expect(definers(result)).toEqual(["tests/gadgets-fixture.test.ts defines:gadgets"]);
    expect(result.draft.tests).toContain("tests/gadgets-fixture.test.ts");
  });
});

describe("the files tables bring in are bounded", () => {
  test(`a table created in ${MIGRATIONS} files brings in the first ${TABLE_DEFINERS_MAX} by path, the same each time`, async () => {
    const first = await scoped({ anchors: ["addEvent"] });
    const expected = Array.from({ length: TABLE_DEFINERS_MAX }, (_, i) => `migrations/${String(i).padStart(3, "0")}.sql defines:events`);
    expect(definers(first)).toEqual(expected);
    expect(first.draft.files).toEqual(["src/events-write.ts", ...expected.map((line) => line.split(" ")[0]!)]);
    expect(await scoped({ anchors: ["addEvent"] })).toEqual(first);
  });

  test(`${BULK_TABLES} written tables bring in at most ${DEFINERS_TOTAL_MAX} defining files in all, after the anchors and search hits`, async () => {
    const result = await scoped({ objective: "bulk", anchors: ["fillBulk"] });
    const defining = Array.from({ length: DEFINERS_TOTAL_MAX }, (_, i) => `db/bulk/t${String(i).padStart(2, "0")}.sql`);
    expect(definers(result)).toEqual(defining.map((file, i) => `${file} defines:bulk${String(i).padStart(2, "0")}`));
    // A file the objective's search hit ranks as a hit; one brought in only by tables ranks after every hit and anchor.
    const named = result.files.map((f) => f.via.some((v) => v === "anchor" || v === "search"));
    const lastNamed = named.lastIndexOf(true);
    const firstDefiningOnly = result.files.findIndex((f, i) => !named[i] && f.via.some((v) => v.startsWith("defines:")));
    expect(lastNamed).toBeGreaterThanOrEqual(0);
    expect(firstDefiningOnly).toBeGreaterThan(lastNamed);
  });

  test(`a file that defines ${LEDGER_TABLES} written tables ranks after every anchor and search hit`, async () => {
    const result = await scoped({ objective: "renderInvoice", anchors: ["fillAll"] });
    expect(viaOf(result, "db/ledger.sql")).toHaveLength(LEDGER_TABLES);
    expect(viaOf(result, "src/invoice.ts")).toEqual(["search"]);
    expect(result.draft.files).toEqual(["src/seed.ts", "src/invoice.ts", "db/ledger.sql"]);
  });
});
