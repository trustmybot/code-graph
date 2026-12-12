// The parity of the Rust build's SQL with the TypeScript module (docs/RUST_MIGRATION.md, "Step 2: the
// build, by name"): the extraction `extractSqlNative` gives an .sql file equals the one `extractFile`
// gives the same file, in value and in JSON text, on every file of the SQL corpus, the .sql files
// and statements of the SQL unit tests, every .sql file of this repo, and empty and broken files.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { extractFile } from "../../../src/extract.ts";
import type { Extraction } from "../../../src/languages/contract.ts";
import { extractSqlNative } from "../../../src/native/index.ts";
import { ensureNativeAddon, expectSameAnswer } from "./parity.ts";

setDefaultTimeout(120_000);

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const CORPUS = path.join(ROOT, "tests", "benchmark", "sql-corpus");

beforeAll(() => {
  ensureNativeAddon();
});

/** The TypeScript extraction of an .sql file, as the build stores it (parseOne in src/build.ts). */
function typeScriptExtraction(file: string, text: string): Extraction {
  const { symbols, edges, exports, statementsNotRead, shapes } = extractFile(null, file, "sql", text);
  return {
    symbols,
    edges,
    ...(exports && exports.length > 0 ? { exports } : {}),
    ...(statementsNotRead ? { statementsNotRead } : {}),
    ...(shapes && shapes.length > 0 ? { shapes } : {}),
  };
}

/** Asserts the Rust extraction of the file equals the TypeScript one, and returns it. */
function expectParity(file: string, text: string): Extraction {
  return expectSameAnswer(extractSqlNative(file, text), typeScriptExtraction(file, text));
}

/**
 * The .sql files of the `FILES` table of a test file of tests/unit, read from its source: each is
 * a string, or an array of strings joined, so the cases stay those the test itself builds a repo of.
 */
function sqlFilesOf(testFile: string): Record<string, string> {
  const source = readFileSync(path.join(ROOT, "tests", "unit", testFile), "utf8");
  const head = "const FILES: Record<string, string> = {";
  const start = source.indexOf(head);
  const end = source.indexOf("\n};\n", start);
  if (start < 0 || end < 0) throw new Error(`${testFile} has no FILES table`);
  const table = new Function(`return {${source.slice(start + head.length, end)}\n};`)() as Record<string, string>;
  return Object.fromEntries(Object.entries(table).filter(([file]) => file.endsWith(".sql")));
}

describe("the SQL corpus, each dialect", () => {
  const files = readdirSync(CORPUS, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)));

  test("holds files of each dialect", () => {
    const dialects = new Set(files.map((file) => file.split(path.sep)[3]));
    expect([...dialects].sort()).toEqual(["bigquery", "mysql", "oracle", "postgres", "tsql"]);
  });

  for (const file of files) {
    test(file, () => {
      const extraction = expectParity(file, readFileSync(path.join(ROOT, file), "utf8"));
      expect(extraction.edges.length + extraction.symbols.length).toBeGreaterThan(1);
    });
  }
});

describe("the .sql files of the SQL unit tests", () => {
  const cases: [string, Record<string, string>, string[]][] = [
    ["sql.test.ts", sqlFilesOf("sql.test.ts"), ["db/schema.sql", "db/triggers.sql", "db/routines.sql", "db/batches.sql", "db/not-routines.sql"]],
    ["sql-labels.test.ts", sqlFilesOf("sql-labels.test.ts"), ["db/bare.sql"]],
  ];
  for (const [testFile, files, expected] of cases) {
    test(`${testFile}: each one's Rust extraction equals its TypeScript extraction`, () => {
      expect(Object.keys(files)).toEqual(expect.arrayContaining(expected));
      for (const [file, text] of Object.entries(files)) expectParity(file, text);
    });
  }

  test("a routine's node, a trigger's table and a creating write are among them", () => {
    const triggers = expectParity("db/triggers.sql", sqlFilesOf("sql.test.ts")["db/triggers.sql"]!);
    expect(triggers.symbols.some((s) => s.signature.startsWith("trigger ") && s.reach === "none")).toBe(true);
    expect(triggers.edges.some((e) => e.kind === "triggers_on")).toBe(true);
    const schema = expectParity("db/schema.sql", sqlFilesOf("sql.test.ts")["db/schema.sql"]!);
    expect(schema.edges.some((e) => e.hint === "creates")).toBe(true);
    expect(schema.shapes?.length).toBeGreaterThan(0);
  });
});

// The statements sql-shape.test.ts and sql-labels.test.ts give the parser, each read as an .sql file.
const STATEMENTS = [
  "CREATE TABLE Orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), note VARCHAR(20))",
  [
    "CREATE TABLE IF NOT EXISTS shop.lines (",
    "  order_id INTEGER, n INT, sku TEXT,",
    "  PRIMARY KEY (order_id, n),",
    "  FOREIGN KEY (order_id) REFERENCES shop.orders (id),",
    "  CONSTRAINT by_sku FOREIGN KEY (sku) REFERENCES products",
    ")",
  ].join("\n"),
  "CREATE TABLE t (a INT, b INT, FOREIGN KEY (b, a) REFERENCES u (y, x))",
  "CREATE TABLE t (a, b)",
  "CREATE TABLE SQL_HOLE (a INT)",
  "CREATE TABLE t (SQL_HOLE INT)",
  "CREATE TABLE t (a INT REFERENCES SQL_HOLE(id))",
  "CREATE TABLE t (a Nullable(String))",
  "ALTER TABLE orders ADD COLUMN shipped_at TEXT NOT NULL",
  "ALTER TABLE orders ADD COLUMN customer_id INT REFERENCES customers(id)",
  "ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (customer_id) REFERENCES customers (id)",
  "ALTER TABLE orders DROP COLUMN note",
  "ALTER TABLE orders RENAME COLUMN note TO memo",
  "ALTER TABLE orders DROP CONSTRAINT fk",
  "ALTER TABLE orders RENAME TO purchases",
  "ALTER TABLE orders ADD COLUMN z INT, DROP COLUMN note",
  "ALTER TABLE orders ADD PRIMARY KEY (id)",
  "ALTER TABLE orders OWNER TO someone",
  "CREATE TABLE copy AS SELECT * FROM orders",
  "CREATE TABLE copy LIKE orders",
  "CREATE TABLE copy CLONE orders",
  "CREATE VIEW v AS SELECT id FROM orders",
  "SELECT id FROM orders",
  "INSERT INTO orders (id) VALUES (1)",
  "CREATE INDEX i ON orders (id)",
  "this is not sql at all",
  "CREATE TRIGGER t AFTER INSERT ON orders BEGIN INSERT INTO log (id) VALUES (1); END",
  "CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id))",
  "ALTER TABLE orders ADD COLUMN note TEXT",
  "CREATE TABLE a (x INT); SELECT * FROM a; ALTER TABLE a ADD COLUMN y INT;",
  "DELETE t",
  "DELETE FROM t",
  "DELETE t WHERE a = 1",
  "CREATE TABLE t",
  "CREATE TABLE t ()",
  "CREATE TABLE t LIKE u",
  "CREATE TABLE t CLONE u",
  "COPY t TO f",
  'COPY t TO "f"',
  "COPY t TO STDOUT",
  "COPY t FROM PROGRAM 'gunzip f'",
  "Select one from the list",
  "INSERT INTO t VALUES (1)",
];

describe("the statements of the SQL unit tests", () => {
  test("each one alone, and all of them in one file", () => {
    expect(STATEMENTS).toHaveLength(43);
    for (const text of STATEMENTS) expectParity("db/statement.sql", text);
    const all = expectParity("db/all.sql", STATEMENTS.map((s) => `${s.replace(/;$/, "")};`).join("\n"));
    expect(all.shapes?.map((s) => s.op)).toEqual(expect.arrayContaining(["create", "alter"]));
    expect(all.statementsNotRead).toBeGreaterThan(0);
  });
});

describe("every .sql file of this repo", () => {
  const tracked = spawnSync("git", ["ls-files", "-z", "*.sql"], { cwd: ROOT, encoding: "utf8" })
    .stdout.split("\0")
    .filter((f) => f !== "");

  test("holds the corpus", () => {
    expect(tracked).toEqual(expect.arrayContaining(["tests/benchmark/sql-corpus/tsql/go-batches.sql", "tests/benchmark/sql-corpus/postgres/plpgsql.sql"]));
  });

  test("each one's Rust extraction equals its TypeScript extraction", () => {
    for (const file of tracked) expectParity(file, readFileSync(path.join(ROOT, file), "utf8"));
  });
});

describe("empty and broken files", () => {
  const cases: { name: string; text: string; notRead: number | undefined }[] = [
    { name: "an empty file", text: "", notRead: undefined },
    { name: "a file of blank lines", text: "\n\n  \n", notRead: undefined },
    { name: "a file of comments alone", text: "-- one\n/* two */\n", notRead: undefined },
    { name: "a statement no dialect reads", text: "this is not sql;\nSELECT 1 FROM t;\n", notRead: 1 },
    { name: "a routine whose body breaks, made from its head", text: "CREATE PROCEDURE p() AS BEGIN ((( END;\n", notRead: 1 },
    { name: "a string that does not close", text: "SELECT 'open FROM t;\n", notRead: 1 },
    { name: "a statement cut short", text: "INSERT INTO t (a, b) VALUES (1,", notRead: 1 },
    { name: "deep parentheses", text: `SELECT ${"(".repeat(300)}1${")".repeat(300)} FROM t;\n`, notRead: 1 },
    { name: "parentheses far past the parser's depth", text: `SELECT ${"(".repeat(20000)}1${")".repeat(20000)};\n`, notRead: 1 },
    { name: "binary-looking bytes", text: "\u0000\u0001� SELECT;\n", notRead: 1 },
  ];
  for (const c of cases) {
    test(c.name, () => {
      expect(expectParity("db/x.sql", c.text).statementsNotRead).toBe(c.notRead);
    });
  }
});

describe("the file's own row", () => {
  const cases: { name: string; text: string }[] = [
    { name: "a doc from its leading comments, past a shebang and blank lines", text: "#!/usr/bin/env psql\n\n-- The dock's tables.\n#   kept  \n--\nCREATE TABLE t (a INT);\n-- not the doc\n" },
    { name: "CRLF lines", text: "-- one\r\n-- two\r\nSELECT 1;\r\n" },
    { name: "a carriage return as the one space after the marker", text: "--\rkept\n-- next\nSELECT 1;\n" },
    { name: "a doc longer than DOC_MAX", text: `-- ${"word ".repeat(400)}\nSELECT 1;\n` },
    { name: "non-ASCII names and text", text: "-- Café tables, 表\nCREATE TABLE \"café\" (\"prix€\" INT);\nSELECT * FROM 表;\n" },
    { name: "two routines of one kind, name and line, one node", text: "CREATE FUNCTION f() RETURNS INT AS $$ SELECT 1 $$ LANGUAGE sql; CREATE FUNCTION f() RETURNS INT AS $$ SELECT 2 $$ LANGUAGE sql;\n" },
    { name: "a quoted name with a tab", text: 'CREATE TRIGGER "tab\there" AFTER INSERT ON t BEGIN DELETE FROM u; END;\n' },
  ];
  for (const c of cases) {
    test(c.name, () => {
      const extraction = expectParity("db/doc.sql", c.text);
      expect(extraction.symbols[0]!.qualified_name).toBe("db/doc.sql");
    });
  }
});
