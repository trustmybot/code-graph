// Table readers on a symbol's card (trustmybot/tmb#148, CODE_GRAPH.md "Data sources"): the card of a
// symbol that writes a table lists each other symbol that reads that table, with the table's name and
// the lines of its reading statements, in an .sql file and in SQL in a string in code. A write to the
// store alone gives no readers, a symbol is never its own reader, and the list changes nothing else.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CARD_LIST_MAX, callCounts } from "../fixtures/d1/lookups.ts";
import { lookupSymbol, type SymbolCard } from "../../src/index.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const LEDGER_READERS = CARD_LIST_MAX + 5;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  // An .sql file writes the table.
  "db/schema.sql": "CREATE TABLE orders (id INTEGER PRIMARY KEY, big INTEGER);\n",
  // An .sql file reads it: the view's query.
  "db/views.sql": "CREATE VIEW big_orders AS\n  SELECT id FROM orders WHERE big = 1;\n",
  // A function writes it in a string, and reads it too: it is not its own reader.
  "src/orders.ts": [
    "declare const db: { run(s: string): unknown; query(s: string): unknown };",
    "export function saveOrder(id: number) {",
    '  db.run("INSERT INTO orders (id) VALUES (" + id + ")");',
    '  return db.query("SELECT id FROM orders");',
    "}",
    "",
  ].join("\n"),
  // A caller and a test of the writer, so its callers and tests are not empty.
  "src/checkout.ts": 'import { saveOrder } from "./orders.ts";\nexport function checkout() {\n  return saveOrder(1);\n}\n',
  "test/orders.test.ts": 'import { saveOrder } from "../src/orders.ts";\nsaveOrder(2);\n',
  // Two reading statements in one reader: one row with both lines.
  "src/report.ts": [
    "declare const db: { query(s: string): unknown };",
    "export function countOrders() {",
    '  db.query("SELECT count(*) FROM orders");',
    '  return db.query("SELECT id FROM orders WHERE big = 1");',
    "}",
    "",
  ].join("\n"),
  // A reader in another language.
  "src/audit.py": 'def audit(cur):\n    cur.execute("select * from orders")\n',
  // A table name held in a variable: the store alone, on both sides.
  "src/purge.ts": "declare const db: { run(s: string): unknown };\nexport function purge(table: string) {\n  return db.run(`DELETE FROM ${table} WHERE stale = 1`);\n}\n",
  "src/peek.py": 'def peek(cur, name):\n    cur.execute(f"select * from {name}")\n',
  // More readers of one table than a card lists.
  "src/ledger.ts": 'declare const db: { run(s: string): unknown };\nexport function postLedger() {\n  return db.run("INSERT INTO ledger (n) VALUES (1)");\n}\n',
  "src/ledger-readers.ts": [
    "declare const db: { query(s: string): unknown };",
    ...Array.from({ length: LEDGER_READERS }, (_, i) => `export function readLedger${String(i).padStart(2, "0")}() { return db.query("SELECT n FROM ledger"); }`),
    "",
  ].join("\n"),
};

let project: string;
let store: Store;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-table-readers-")));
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

async function cardOf(name: string): Promise<SymbolCard> {
  const view = await openView(project, store);
  try {
    const [card] = lookupSymbol(view.db, view.layer, name).cards;
    if (card === undefined) throw new Error(`no card for ${name}`);
    return card;
  } finally {
    view.db.close();
  }
}

/** A row as `reader path:lines table`. */
const rowText = (r: SymbolCard["tableReaders"][number]) => `${r.qualifiedName} ${r.path}:${r.lines.join(",")} ${r.table}`;

describe("a writer's card lists the readers of its tables", () => {
  test("a function writing in a string: every other reader, in an .sql file and in strings of code, with the table and the reading lines", async () => {
    const card = await cardOf("saveOrder");
    expect(card.tableReaders.map(rowText)).toEqual(["db/views.sql db/views.sql:1 orders", "audit src/audit.py:2 orders", "countOrders src/report.ts:3,4 orders"]);
    expect(card.tableReaders[2]).toEqual({ qualifiedName: "countOrders", kind: "function", path: "src/report.ts", lines: [3, 4], moreLines: 0, table: "orders" });
    expect(card.more.tableReaders).toBe(0);
  });

  test("an .sql file writing the table: its readers, the function that writes and reads it among them", async () => {
    const card = await cardOf("db/schema.sql");
    expect(card.tableReaders.map(rowText)).toEqual([
      "db/views.sql db/views.sql:1 orders",
      "audit src/audit.py:2 orders",
      "saveOrder src/orders.ts:4 orders",
      "countOrders src/report.ts:3,4 orders",
    ]);
  });

  test("a symbol that writes and reads a table is not its own reader", async () => {
    const card = await cardOf("saveOrder");
    expect(card.tableReaders.some((r) => r.qualifiedName === "saveOrder")).toBe(false);
  });

  test("a write to the store alone gives no readers, though another symbol reads the store", async () => {
    const card = await cardOf("purge");
    expect(card.tableReaders).toEqual([]);
    expect(card.more.tableReaders).toBe(0);
  });

  test("a reader writes no table, so its own card lists no readers", async () => {
    expect((await cardOf("countOrders")).tableReaders).toEqual([]);
  });

  test(`more readers than ${CARD_LIST_MAX}: the list is cut at the limit, in order, and the card says how many more`, async () => {
    const card = await cardOf("postLedger");
    expect(card.tableReaders).toHaveLength(CARD_LIST_MAX);
    expect(card.tableReaders[0]!.qualifiedName).toBe("readLedger00");
    expect(card.tableReaders.at(-1)!.qualifiedName).toBe(`readLedger${CARD_LIST_MAX - 1}`);
    expect(card.tableReaders.every((r) => r.table === "ledger" && r.lines.length === 1)).toBe(true);
    expect(card.more.tableReaders).toBe(LEDGER_READERS - CARD_LIST_MAX);
  });
});


describe("where the card is shown", () => {
  test("the symbol lookup's answer carries the readers", async () => {
    const card = await cardOf("saveOrder");
    expect(card.tableReaders.map(rowText)).toEqual(["db/views.sql db/views.sql:1 orders", "audit src/audit.py:2 orders", "countOrders src/report.ts:3,4 orders"]);
    expect(card.more.tableReaders).toBe(0);
  });
});

describe("the readers change nothing else on the card", () => {
  // Runs last: it deletes the readers' edges from the view.
  test("callers, may callers, callees, tests and call-state counts are the same with and without table readers", async () => {
    const view = await openView(project, store);
    try {
      const saveOrderId = (view.db.query("SELECT id FROM symbols WHERE layer = ? AND qualified_name = 'saveOrder'").get(view.layer) as { id: number }).id;
      const writer = () => lookupSymbol(view.db, view.layer, "saveOrder").cards[0]!;
      // Every field of the card but the table readers and their count, and the call-state counts.
      const others = ({ tableReaders: _rows, more: { tableReaders: _more, ...more }, ...card }: SymbolCard) => ({ ...card, more });
      const snapshot = () => ({ card: others(writer()), counts: callCounts(view.db, saveOrderId) });
      const withReaders = writer();
      expect(withReaders.tableReaders.length).toBeGreaterThan(0);
      expect(withReaders.callers.map((c) => c.qualifiedName)).toEqual(["checkout", "test/orders.test.ts"]);
      expect(withReaders.tests).toEqual(["test/orders.test.ts"]);
      const before = snapshot();
      view.db.run("DELETE FROM edges WHERE layer = ? AND kind = 'reads_data' AND src_id <> ?", [view.layer, saveOrderId]);
      expect(writer().tableReaders).toEqual([]);
      expect(snapshot()).toEqual(before);
    } finally {
      view.db.close();
    }
  });
});
