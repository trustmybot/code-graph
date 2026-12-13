// A task's scope follows table edges (trustmybot/tmb#309, CODE_GRAPH.md "Data sources"): a symbol the
// scope widens that reads or writes a table brings in each file that holds the table's creating write
// (`CREATE TABLE` and the like), with the reason `defines:<table>`. A file that only reads or changes the
// table is not brought in by it, the store alone brings in nothing, the files one table brings in are
// bounded and ordered by path, the area filter holds, and a defining file's own tables are not followed.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TABLE_DEFINERS_MAX } from "../fixtures/d1/lookups.ts";
import { areaFilter, scope, type ScopeResult, symbolAreaFilter, upsertArea } from "../../src/index.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
const MIGRATIONS = TABLE_DEFINERS_MAX + 3;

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

describe("a symbol that reads or writes a table brings in the file that defines it", () => {
  test("a reader: the .sql file holding CREATE TABLE, with the table named in its reason", async () => {
    const result = await scoped({ anchors: ["countOrders"] });
    expect(viaOf(result, "db/schema.sql")).toEqual(["defines:orders"]);
    expect(result.draft.files).toContain("db/schema.sql");
  });

  test("a writer that inserts: the same defining file", async () => {
    const result = await scoped({ anchors: ["saveOrder"] });
    expect(viaOf(result, "db/schema.sql")).toEqual(["defines:orders"]);
  });

  test("a file anchor: the tables of the code in that file", async () => {
    const result = await scoped({ anchors: ["src/report.ts"] });
    expect(viaOf(result, "src/report.ts")).toEqual(["anchor"]);
    expect(viaOf(result, "db/schema.sql")).toEqual(["defines:orders"]);
  });

  test("a table defined in a string of code: the file of the function holding the string", async () => {
    const result = await scoped({ anchors: ["readAudits"] });
    expect(definers(result)).toEqual(["src/audit-store.ts defines:audits"]);
  });

  test("a symbol the objective's search widens follows its tables too", async () => {
    const result = await scoped({ objective: "countOrders" });
    expect(viaOf(result, "db/schema.sql")).toEqual(["defines:orders"]);
  });
});

describe("what a table does not bring in", () => {
  test("files that only read, insert into or update the table", async () => {
    const result = await scoped({ anchors: ["countOrders"] });
    for (const file of ["src/save.ts", "src/mark.ts"]) expect(viaOf(result, file)).toBeUndefined();
    expect(definers(result)).toEqual(["db/schema.sql defines:orders"]);
  });

  test("a write to the store alone, with no table's name, brings in nothing", async () => {
    const result = await scoped({ anchors: ["purge"] });
    expect(definers(result)).toEqual([]);
    expect(result.draft.files).toEqual(["src/purge.ts"]);
  });

  test("a defining file's own tables are not followed again", async () => {
    const result = await scoped({ anchors: ["countOrders"] });
    expect(viaOf(result, "db/customers.sql")).toBeUndefined();
  });

  test("the area filter keeps a defining file out, as it does a caller", async () => {
    const view = await openView(project, store);
    const commit = git(project, "rev-parse", "HEAD");
    expect("area" in upsertArea(view.db, HUMAN, { name: "schema", purpose: "The SQL schema.", include: ["db/**"], exclude: [] }, commit)).toBe(true);
    view.db.close();
    const result = await scoped({ anchors: ["countOrders"], skip: ["schema"] });
    expect(viaOf(result, "db/schema.sql")).toBeUndefined();
    expect(viaOf(result, "src/report.ts")).toEqual(["anchor"]);
  });
});

describe("the files one table brings in are bounded", () => {
  test(`a table created in ${MIGRATIONS} files brings in the first ${TABLE_DEFINERS_MAX} by path, the same each time`, async () => {
    const first = await scoped({ anchors: ["readEvents"] });
    const expected = Array.from({ length: TABLE_DEFINERS_MAX }, (_, i) => `migrations/${String(i).padStart(3, "0")}.sql defines:events`);
    expect(definers(first)).toEqual(expected);
    expect(first.draft.files).toEqual(["src/events.ts", ...expected.map((line) => line.split(" ")[0]!)]);
    expect(await scoped({ anchors: ["readEvents"] })).toEqual(first);
  });
});
