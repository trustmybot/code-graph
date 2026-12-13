// One SQLite library per process (docs/RUST_MIGRATION.md, "One SQLite library per process"): no code
// in src/ opens a database with bun:sqlite or node:sqlite, which would put a second SQLite library
// beside the addon's on graph.db, and no test loads one in its own process: a test that needs another
// library writes the code for another process as text (a line that starts with a quote). A type-only
// import of bun:sqlite's types stays allowed: it loads nothing at run time.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");

/** Every TypeScript and JavaScript file under `dir`. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(file);
    return /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) ? [file] : [];
  });
}

/** A line that names a SQLite library of the runtime. */
const NAMES_SQLITE = /["'](bun|node):sqlite["']/;
/** A type-only import, erased before the code runs. */
const TYPE_ONLY = /^\s*import type \{[^}]*\} from ["'](bun|node):sqlite["'];?\s*$/;
/** A line of a comment, or of code written as text for another process to run. */
const NOT_LOADED = /^\s*(\/\/|\*|\/\*|["'`])/;

/** Each line of the files under `dir` that loads bun:sqlite or node:sqlite, as `file:line: text`. */
function sqliteLoads(dir: string): string[] {
  return sources(dir).flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line, index) => (NAMES_SQLITE.test(line) && !TYPE_ONLY.test(line) && !NOT_LOADED.test(line) ? [`${path.relative(dir, file)}:${index + 1}: ${line.trim()}`] : [])),
  );
}

describe("one SQLite library per process", () => {
  test("no code in src/ loads bun:sqlite or node:sqlite", () => {
    expect(sqliteLoads(path.join(ROOT, "src"))).toEqual([]);
  });

  test("no test loads bun:sqlite or node:sqlite in its own process", () => {
    expect(sqliteLoads(path.join(ROOT, "tests"))).toEqual([]);
  });

  test("the check finds a load in each form, and passes a type-only import", () => {
    const lines = [
      'import { Database } from "bun:sqlite";',
      'const { DatabaseSync } = require("node:sqlite");',
      'const sqlite = await import("bun:sqlite");',
      'type Database = import("bun:sqlite").Database;',
      'import type { Database } from "bun:sqlite";',
      `      'import { Database } from "bun:sqlite";',`,
    ];
    expect(lines.map((line) => NAMES_SQLITE.test(line) && !TYPE_ONLY.test(line) && !NOT_LOADED.test(line))).toEqual([true, true, true, true, false, false]);
  });
});
