// SQL in a TypeScript or JavaScript string reads a same-file constant's value (trustmybot/tmb#309): an
// interpolation `${name}`, or an operand of a `+` join, whose name a `const` of the file binds once to
// a string, a template string or a `+` join of those is replaced by that value, read by the same rule,
// so a constant inside a constant resolves too. Every other interpolation stays a hole, as before:
// a `let`, a parameter, a call, an imported name, a name a nearer scope binds again, a const bound to
// no string, a name bound twice. Each statement keeps the line it is written on, is read the way the
// string as written reads (GO or `/` lines or not), and gives its filled-in reading plus every edge
// to a named table its reading with holes gives, so a list of strings loses no such edge to their
// constants; a value past the length cap stays a hole. The edges are read from the stored graph, and on tmb's own repo a
// scope anchored on code that reads a table lists the file whose schema constant creates it.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../../src/build.ts";
import { BASE_LAYER, openGraphDb } from "../../../src/database/db.ts";
import { resolveCommit } from "../../../src/git-source.ts";
import { CREATING_WRITE } from "../../../src/languages/contract.ts";
import { SQL_HOLE } from "../../../src/languages/sql/index.ts";
import { CONSTANT_LENGTH_MAX } from "../../../src/languages/typescript/rules.ts";
import { scope } from "../../../src/lookups.ts";
import { pinnedTmbSource } from "../../lib/pinned-repo.ts";
import { gitRepo } from "../../lib/project.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

// A whole repo's graph: a few seconds for code-graph.
const REPO_TIMEOUT = 180_000;

const C = CREATING_WRITE;

/** A statement reading `table`, padded with a comment of short lines to exactly `length` characters. */
function capped(table: string, length: number): string {
  const head = `SELECT * FROM ${table} /*\n`;
  const tail = "*/";
  const fill = length - head.length - tail.length;
  const line = `${"x".repeat(63)}\n`;
  return `${head}${line.repeat(Math.floor(fill / line.length))}${"x".repeat(fill % line.length)}${tail}`;
}

const FILES: Record<string, string> = {
  // A schema built from a constant of whole statements, then its own statements after it.
  "src/store.ts": [
    "declare const db: { exec(s: string): unknown };",
    "const LEDGER_TABLE = `",
    "CREATE TABLE IF NOT EXISTS ledgers (id INTEGER PRIMARY KEY);",
    "`;",
    "const STATEMENTS = `",
    "${LEDGER_TABLE}",
    "CREATE TABLE IF NOT EXISTS shelves (id INTEGER);",
    "CREATE TABLE IF NOT EXISTS bins (id INTEGER);",
    "`;",
    "export function migrate() {",
    "  db.exec(STATEMENTS);",
    "}",
    "",
  ].join("\n"),
  // A constant inside a constant inside a constant, an exported one among them.
  "src/nested.ts": [
    'export const CORE = "CREATE TABLE IF NOT EXISTS cogs (id INTEGER);";',
    "const MIDDLE = `${CORE}\nCREATE TABLE IF NOT EXISTS gears (id INTEGER);`;",
    "const OUTER = `${MIDDLE}\nCREATE TABLE IF NOT EXISTS wheels (id INTEGER);`;",
    "",
  ].join("\n"),
  // A `+` join with a constant operand, and a constant that is a join itself.
  "src/joined.ts": [
    "declare const db: { query(s: string): unknown };",
    'const PICK = "SELECT id " + "FROM ";',
    "export function pickCrates() {",
    '  return db.query(PICK + "crates WHERE id = 1");',
    "}",
    "",
  ].join("\n"),
  // A constant whose value leaves the statement unreadable beside a hole: the string's edges as before.
  "src/listed.ts": [
    "declare const db: { query(s: string): unknown };",
    'const CRATES_FROM = "crates LEFT JOIN pallets ON pallets.id = crates.pallet_id";',
    "export function listCrates(where: string) {",
    "  return db.query(`SELECT crates.id FROM ${CRATES_FROM} ${where} ORDER BY crates.id`);",
    "}",
    "",
  ].join("\n"),
  // A constant of several lines filled into a string of several statements: each keeps its own line.
  "src/multiline.ts": [
    "declare const db: { exec(s: string): unknown };",
    "const COLS = `id,",
    " name,",
    " age`;",
    "export function shift() {",
    "  return db.exec(`SELECT ${COLS} FROM people;",
    "INSERT INTO logs (id) VALUES (1);",
    "DELETE FROM trash;`);",
    "}",
    "",
  ].join("\n"),
  // A constant that breaks one statement of the string and not the other.
  "src/ordered.ts": [
    "declare const db: { query(s: string): unknown };",
    "const ORDER = 'name DESC LIMIT';",
    "export function ordered() {",
    "  return db.query(`SELECT * FROM aa ORDER BY ${ORDER}; SELECT * FROM bb;`);",
    "}",
    "",
  ].join("\n"),
  // A constant of more statements than the hole it fills, then a statement a constant breaks, on one line.
  "src/spread.ts": [
    "declare const db: { exec(s: string): unknown };",
    "const MULTI = 'DELETE FROM y1; DELETE FROM z1';",
    "const ORDER = 'name DESC LIMIT';",
    "export function spread() {",
    "  return db.exec(`DELETE FROM x1; ${MULTI}; SELECT * FROM bb2 ORDER BY ${ORDER}`);",
    "}",
    "",
  ].join("\n"),
  // A constant that ends one statement and starts another, then a statement a constant breaks.
  "src/crossed.ts": [
    "declare const db: { query(s: string): unknown };",
    "const X = '1; SELECT * FROM cc';",
    "const ORDER = 'name DESC LIMIT';",
    "export function crossed() {",
    "  return db.query(`SELECT * FROM aa WHERE id = ${X}; SELECT * FROM bb ORDER BY ${ORDER};`);",
    "}",
    "",
  ].join("\n"),
  // A procedure with no BEGIN/END body in a string separated by GO lines, a constant in its body.
  "src/separated.ts": [
    "declare const db: { exec(s: string): unknown };",
    "const V = '7';",
    "export function u() {",
    "  return db.exec(`CREATE PROCEDURE p AS",
    "  INSERT INTO bb VALUES(${V});",
    "  DELETE FROM cc;",
    "GO",
    "SELECT * FROM dd",
    "GO",
    "`);",
    "}",
    "",
  ].join("\n"),
  // A constant that ends the statement and starts one it breaks, which still names a table after the hole.
  "src/united.ts": [
    "declare const db: { query(s: string): unknown };",
    "const X = '1; DELETE FROM qq';",
    "const ORDER = 'name DESC LIMIT';",
    "export function united() {",
    "  return db.query(`SELECT * FROM aa WHERE id = ${X} UNION SELECT * FROM cc ORDER BY ${ORDER}`);",
    "}",
    "",
  ].join("\n"),
  // A constant at the length cap is its value; one character more and it stays a hole.
  "src/capped.ts": [
    `const UNDER = \`${capped("under_t", CONSTANT_LENGTH_MAX)}\`;`,
    `const OVER = \`${capped("over_t", CONSTANT_LENGTH_MAX + 1)}\`;`,
    "export const READ_UNDER = `${UNDER}`;",
    "export const READ_OVER = `${OVER}`;",
    "",
  ].join("\n"),
  // Two constants that name each other: the cycle stops, and each stays what it reads alone.
  "src/cycle.ts": ["const LOOP_A = `${LOOP_B}\nCREATE TABLE IF NOT EXISTS loop_a (id INTEGER);`;", "const LOOP_B = `${LOOP_A}`;", ""].join("\n"),
  "src/shared.ts": 'export const SHARED = "CREATE TABLE IF NOT EXISTS shared_t (id INTEGER);";\n',
  // Each interpolation here stays a hole, so a string that starts with it gives nothing, as before.
  "src/holes.ts": [
    'import { SHARED } from "./shared";',
    "declare const db: { exec(s: string): unknown };",
    "declare function make(): string;",
    'let LOOSE = "CREATE TABLE IF NOT EXISTS loose_t (id INTEGER);";',
    "const COUNT = 3;",
    'const SHADOWED = "CREATE TABLE IF NOT EXISTS outer_t (id INTEGER);";',
    "export const FROM_LET = `${LOOSE}\nCREATE TABLE IF NOT EXISTS after_let (id INTEGER);`;",
    "export const FROM_IMPORT = `${SHARED}\nCREATE TABLE IF NOT EXISTS after_import (id INTEGER);`;",
    "export const FROM_CALL = `${make()}\nCREATE TABLE IF NOT EXISTS after_call (id INTEGER);`;",
    "export const FROM_NUMBER = `${COUNT}\nCREATE TABLE IF NOT EXISTS after_number (id INTEGER);`;",
    "export function fromParameter(ddl: string) {",
    "  return db.exec(`${ddl}\nCREATE TABLE IF NOT EXISTS after_parameter (id INTEGER);`);",
    "}",
    "export function fromShadow() {",
    "  const SHADOWED = make();",
    "  return db.exec(`${SHADOWED}\nCREATE TABLE IF NOT EXISTS after_shadow (id INTEGER);`);",
    "}",
    "export function fromShadowParameter(SHADOWED: string) {",
    "  return db.exec(SHADOWED + `\nCREATE TABLE IF NOT EXISTS after_shadow_parameter (id INTEGER);`);",
    "}",
    "export function purge(table: string) {",
    "  return db.exec(`DELETE FROM ${table} WHERE stale = 1`);",
    "}",
    "",
  ].join("\n"),
  // A name the file binds twice is no constant's value.
  "src/twice.js": [
    'const TWICE = "CREATE TABLE IF NOT EXISTS twice_t (id INTEGER);";',
    "function TWICE() {}",
    "export const FROM_TWICE = `${TWICE}\nCREATE TABLE IF NOT EXISTS after_twice (id INTEGER);`;",
    "",
  ].join("\n"),
};

/** More strings for the guarantee over a list: each a case an earlier change lost an edge on. */
const MORE_FILES: Record<string, string> = {
  // A constant of several lines of statements between statements.
  "src/lines-then-statements.ts": [
    "declare const db: { exec(s: string): unknown };",
    "const SETUP = `DELETE FROM m1;",
    "DELETE FROM m2;`;",
    "export function linesThenStatements() {",
    "  return db.exec(`DELETE FROM m0;",
    "${SETUP}",
    "SELECT * FROM m3;",
    "INSERT INTO m4 VALUES (1);`);",
    "}",
    "",
  ].join("\n"),
  // A BEGIN/END procedure in a string separated by GO lines, a constant in its body.
  "src/begin-go.ts": [
    "declare const db: { exec(s: string): unknown };",
    "const W = '8';",
    "export function beginGo() {",
    "  return db.exec(`CREATE PROCEDURE bp AS",
    "BEGIN",
    "  INSERT INTO b1 VALUES(${W});",
    "  DELETE FROM b2;",
    "END",
    "GO",
    "SELECT * FROM b3",
    "GO",
    "`);",
    "}",
    "",
  ].join("\n"),
  // A procedure whose name is a constant.
  "src/named-routine.ts": [
    "declare const db: { exec(s: string): unknown };",
    "const NAME = 'np';",
    "export function namedRoutine() {",
    "  return db.exec(`CREATE PROCEDURE ${NAME} AS",
    "  DELETE FROM n1;",
    "GO",
    "`);",
    "}",
    "",
  ].join("\n"),
  // An Oracle trigger ended by a `/` line, a constant in its body.
  "src/oracle-trigger.ts": [
    "declare const db: { exec(s: string): unknown };",
    "const STATUS = \"'done'\";",
    "export function oracleTrigger() {",
    "  return db.exec(`CREATE OR REPLACE TRIGGER audit_t",
    "AFTER INSERT ON o1",
    "FOR EACH ROW",
    "BEGIN",
    "  INSERT INTO o2 VALUES (${STATUS});",
    "  DELETE FROM o3;",
    "END;",
    "/",
    "SELECT * FROM o4",
    "/",
    "`);",
    "}",
    "",
  ].join("\n"),
};

/** `files` with each `const` turned into a `let`, so no interpolation is a constant's value. */
const withoutConstants = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([file, text]) => [file, text.replace(/\bconst\b/g, "let")]));

/** The edges to a data source of a repo of `files`, as `src kind name hint` and as `src kind name line`, and those to a named table as `path src kind name`. */
async function dataEdgesOf(files: Record<string, string>): Promise<{ edges: string[]; lines: string[]; named: string[] }> {
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-sql-constants-")));
  try {
    gitRepo(repo, files);
    const db = openGraphDb(path.join(repo, "scratch"));
    try {
      await buildLayer(db, repo, resolveCommit(repo, "HEAD")!, BASE_LAYER, { force: true });
      const rows = db
        .query(
          `SELECT s.path AS path, s.qualified_name AS src, e.kind AS kind, d.qualified_name AS name, e.hint AS hint, e.line AS line
             FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
            WHERE e.layer = ? AND d.kind = 'data_source'`,
        )
        .all(BASE_LAYER) as { path: string; src: string; kind: string; name: string; hint: string | null; line: number }[];
      return {
        edges: rows.map((r) => `${r.src} ${r.kind} ${r.name} ${r.hint ?? "-"}`).sort(),
        lines: rows.map((r) => `${r.src} ${r.kind} ${r.name} ${r.line}`).sort(),
        named: [...new Set(rows.filter((r) => r.name !== "").map((r) => `${r.path} ${r.src} ${r.kind} ${r.name}`))].sort(),
      };
    } finally {
      db.close();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

/** Every edge to a data source in FILES, as `src kind name hint`. */
let dataEdges: string[];
/** Every edge to a data source in FILES, as `src kind name line`. */
let dataLines: string[];

beforeAll(async () => {
  ({ edges: dataEdges, lines: dataLines } = await dataEdgesOf(FILES));
});

const edgesFrom = (src: string) => dataEdges.filter((e) => e.startsWith(`${src} `));
const linesFrom = (src: string) => dataLines.filter((e) => e.startsWith(`${src} `));

describe("an interpolated same-file constant of a string is read as its value", () => {
  test("a template string that starts with a constant of whole statements gives the creating writes of the constant and of its own statements", () => {
    expect(edgesFrom("STATEMENTS")).toEqual([`STATEMENTS writes_data bins ${C}`, `STATEMENTS writes_data ledgers ${C}`, `STATEMENTS writes_data shelves ${C}`]);
    expect(edgesFrom("LEDGER_TABLE")).toEqual([`LEDGER_TABLE writes_data ledgers ${C}`]);
  });

  test("each statement keeps the line it is written on, and one from inside a constant the line of its hole", () => {
    expect(linesFrom("STATEMENTS")).toEqual(["STATEMENTS writes_data bins 8", "STATEMENTS writes_data ledgers 6", "STATEMENTS writes_data shelves 7"]);
  });

  test("a constant of several lines shifts no statement written after its hole", () => {
    expect(linesFrom("shift")).toEqual(["shift reads_data people 6", "shift writes_data logs 7", "shift writes_data trash 8"]);
  });

  test("a statement the constant leaves unreadable is read with its hole, and the others keep their constants", () => {
    expect(edgesFrom("ordered")).toEqual(["ordered reads_data aa -", "ordered reads_data bb -"]);
  });

  test("a constant of more statements than its hole costs the statement after the hole none of its edges", () => {
    expect(edgesFrom("spread")).toEqual(["spread reads_data bb2 -", "spread writes_data x1 -", "spread writes_data y1 -", "spread writes_data z1 -"]);
    expect(linesFrom("spread")).toEqual(["spread reads_data bb2 5", "spread writes_data x1 5", "spread writes_data y1 5", "spread writes_data z1 5"]);
  });

  test("a constant that holds the start of another statement belongs to the statement its hole is written in", () => {
    expect(edgesFrom("crossed")).toEqual(["crossed reads_data aa -", "crossed reads_data bb -", "crossed reads_data cc -"]);
  });

  test("a statement filled in is read the way the string as written reads it: GO lines end a procedure's body, its `;` do not", () => {
    expect(edgesFrom("p")).toEqual(["p writes_data bb -", "p writes_data cc -"]);
    expect(edgesFrom("u")).toEqual(["u reads_data dd -"]);
  });

  test("a statement keeps every table its reading with holes named that its filled-in reading lacks", () => {
    expect(edgesFrom("united")).toContain("united reads_data aa -");
    expect(edgesFrom("united")).toContain("united reads_data cc -");
  });

  test("a constant built from another ten times over, seven levels deep, is read in time and stays a hole past the length cap", async () => {
    // Each constant uses the one before it ten times: its value grows tenfold at each level.
    const grown = [
      "declare const db: { query(s: string): unknown };",
      'const A0 = "c";',
      ...Array.from({ length: 7 }, (_, i) => `const A${i + 1} = \`${Array.from({ length: 10 }, () => `\${A${i}}`).join(", ")}\`;`),
      "export function grown() {",
      "  return db.query(`SELECT ${A7} FROM grown_t`);",
      "}",
      "",
    ].join("\n");
    expect((await dataEdgesOf({ "src/grown.ts": grown })).edges).toEqual(["grown reads_data grown_t -"]);
  });

  test("a constant of exactly the length cap is its value, and one character longer stays a hole", () => {
    expect(edgesFrom("READ_UNDER")).toEqual(["READ_UNDER reads_data under_t -"]);
    expect(edgesFrom("READ_OVER")).toEqual([]);
  });

  test("a constant inside a constant resolves too", () => {
    expect(edgesFrom("OUTER")).toEqual([`OUTER writes_data cogs ${C}`, `OUTER writes_data gears ${C}`, `OUTER writes_data wheels ${C}`]);
    expect(edgesFrom("MIDDLE")).toEqual([`MIDDLE writes_data cogs ${C}`, `MIDDLE writes_data gears ${C}`]);
  });

  test("an operand of a `+` join that is a constant, itself a join, is its value", () => {
    expect(edgesFrom("pickCrates")).toEqual(["pickCrates reads_data crates -"]);
  });

  test("a value that leaves the statement unreadable keeps the edges the string gave with the hole", () => {
    expect(edgesFrom("listCrates")).toEqual(["listCrates reads_data  -"]);
  });

  test("two constants that name each other stop at the cycle and give no table", () => {
    expect(edgesFrom("LOOP_A")).toEqual([]);
    expect(edgesFrom("LOOP_B")).toEqual([]);
  });
});

describe("every other interpolation stays a hole, as before", () => {
  test.each([
    ["a `let`", "FROM_LET"],
    ["an imported name", "FROM_IMPORT"],
    ["a call", "FROM_CALL"],
    ["a const bound to no string", "FROM_NUMBER"],
    ["a parameter", "fromParameter"],
    ["a name a nearer `const` binds again", "fromShadow"],
    ["a `+` operand a parameter of the same name shadows", "fromShadowParameter"],
    ["a name the file binds twice", "FROM_TWICE"],
  ])("%s: the string gives no edge", (_, src) => {
    expect(edgesFrom(src)).toEqual([]);
  });

  test("a hole where a table's name would be is the store alone, as before", () => {
    expect(edgesFrom("purge")).toEqual(["purge writes_data  -"]);
  });

  test("the constants the holes name give their own edges only", () => {
    expect(edgesFrom("SHARED")).toEqual([`SHARED writes_data shared_t ${C}`]);
    expect(edgesFrom("SHADOWED")).toEqual([`SHADOWED writes_data outer_t ${C}`]);
    expect(edgesFrom("TWICE")).toEqual([`TWICE writes_data twice_t ${C}`]);
    expect(dataEdges.filter((e) => /after_/.test(e))).toEqual([]);
  });
});

describe("a string with constants loses no edge it gave with holes", () => {
  const LISTED = { ...FILES, ...MORE_FILES };
  /** Per file, the edges to a named table with constants and with each `const` a `let`. */
  let withConstants: string[];
  let withHoles: string[];

  beforeAll(async () => {
    [{ named: withConstants }, { named: withHoles }] = await Promise.all([dataEdgesOf(LISTED), dataEdgesOf(withoutConstants(LISTED))]);
  });

  // A routine named by a hole names no source: its constant gives it its name.
  test.each(Object.keys(LISTED))("%s: every edge from a named source to a named table it gives with holes it gives with its constants, same source, kind and table", (file) => {
    const ofFile = (edges: string[]) => edges.filter((e) => e.startsWith(`${file} `) && !e.split(" ")[1]?.includes(SQL_HOLE));
    expect(ofFile(withHoles).filter((e) => !withConstants.includes(e))).toEqual([]);
  });

  test("a routine named by a constant gives its edges by that name alone, none by its hole", () => {
    expect(withConstants.filter((e) => e.startsWith("src/named-routine.ts "))).toEqual(["src/named-routine.ts np writes_data n1"]);
  });

  test("the list holds at least ten strings that give an edge with holes", () => {
    expect(new Set(withHoles.map((e) => e.split(" ")[0])).size).toBeGreaterThanOrEqual(10);
  });
});

// tmb's own repo at the commit the code graph was copied from, fetched as the pinned repos are; the
// test is skipped, saying why, when it is not.
describe("tmb's own repo, pinned", () => {
  const own = pinnedTmbSource();
  const name = "a scope anchored on the areas code lists the file whose schema constant creates the areas table";
  if ("skip" in own) {
    console.warn(`skipped: ${name}: ${own.skip}`);
    test.skip(`${name} (skipped: ${own.skip})`, () => {});
    return;
  }
  test(
    name,
    async () => {
      if ("error" in own) throw new Error(own.error);
      const REPO_ROOT = own.folder;
      const scratch = mkdtempSync(path.join(tmpdir(), "code-graph-graph-sql-constants-own-"));
      try {
        const db = openGraphDb(scratch);
        try {
          await buildLayer(db, REPO_ROOT, resolveCommit(REPO_ROOT, "HEAD")!, BASE_LAYER, { force: true });
          const result = scope(db, BASE_LAYER, { objective: "", anchors: ["src/engine/graph/knowledge/areas.ts"] });
          const definer = [...result.files, ...result.tests].find((f) => f.path === "src/engine/graph/database/db.ts");
          expect(definer?.via).toContain("defines:areas");
        } finally {
          db.close();
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    REPO_TIMEOUT,
  );
});
