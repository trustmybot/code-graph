// The read-only opener of a code graph file: it never makes the file, never changes its journal mode,
// never upgrades its schema, and waits at most a short, named time on another's lock.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { graphDbPath, openGraphDb, openGraphDbReadOnly, READ_ONLY_BUSY_TIMEOUT_MS } from "../../src/index.ts";
import { openSqlite } from "../lib/graph-file.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-ro-")));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Makes a current graph file, the project's or a repo's, and returns its schema version. */
function currentGraph(repo: string | null = null): number {
  const db = openGraphDb(dir, repo);
  try {
    return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}

/** Runs `use` on a plain read-write connection to the graph file, outside the graph's openers. */
function raw<T>(repo: string | null, use: (db: Database) => T): T {
  const db = openSqlite(graphDbPath(dir, repo));
  try {
    return use(db);
  } finally {
    db.close();
  }
}

/**
 * Removes the graph file's -wal and -shm files once every connection to it is closed, as SQLite does
 * itself at the last close unless persistent WAL is on (macOS's system SQLite keeps them, others do not).
 * A WAL database whose last connection closed cleanly is whole without them.
 */
function dropWalFiles(repo: string | null = null): void {
  // A closed connection whose statements are not yet finalized stays open until collected.
  Bun.gc(true);
  const file = graphDbPath(dir, repo);
  for (const suffix of ["-wal", "-shm"]) rmSync(file + suffix, { force: true });
  expect(existsSync(`${file}-wal`) || existsSync(`${file}-shm`)).toBe(false);
}

const journalOf = (repo: string | null = null) => raw(repo, (db) => (db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode);

const versionOf = (repo: string | null = null) => raw(repo, (db) => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version);

describe("openGraphDbReadOnly", () => {
  test("reads a current graph, the project's or a named repo's, and refuses to write", () => {
    currentGraph();
    currentGraph("api");
    for (const repo of [null, "api"]) {
      const db = openGraphDbReadOnly(dir, repo);
      try {
        expect(db.query("SELECT name FROM areas WHERE builtin = 1").get()).toEqual({ name: "tests" });
        expect(() => db.run("DELETE FROM areas")).toThrow(/readonly/);
      } finally {
        db.close();
      }
    }
  });

  test("reads a current WAL-mode graph whose -wal and -shm files are absent, refuses to write, and leaves it in WAL mode", () => {
    currentGraph();
    currentGraph("api");
    for (const repo of [null, "api"]) {
      expect(journalOf(repo)).toBe("wal");
      dropWalFiles(repo);
      const db = openGraphDbReadOnly(dir, repo);
      try {
        expect(db.query("SELECT name FROM areas WHERE builtin = 1").get()).toEqual({ name: "tests" });
        expect(() => db.run("DELETE FROM areas")).toThrow(/readonly/);
        expect(() => db.run("PRAGMA user_version = 1")).toThrow(/readonly/);
      } finally {
        db.close();
      }
      expect(journalOf(repo)).toBe("wal");
      expect(raw(repo, (check) => check.query("SELECT count(*) AS n FROM areas WHERE builtin = 1").get())).toEqual({ n: 1 });
    }
  });

  test("refuses a missing file and never makes it, nor its folder", () => {
    expect(() => openGraphDbReadOnly(dir)).toThrow(`no code graph at ${graphDbPath(dir)}`);
    expect(() => openGraphDbReadOnly(dir, "api")).toThrow(`no code graph at ${graphDbPath(dir, "api")}`);
    expect(existsSync(path.dirname(graphDbPath(dir)))).toBe(false);
  });

  test("refuses a graph of an older schema and leaves it as it was, not upgraded", () => {
    const current = currentGraph();
    raw(null, (db) => db.run(`PRAGMA user_version = ${current - 1}`));
    expect(() => openGraphDbReadOnly(dir)).toThrow(`has schema ${current - 1}, not ${current}`);
    expect(versionOf()).toBe(current - 1);
  });

  test("refuses a graph of an older or newer schema whose -wal and -shm files are absent, and leaves its version and journal mode", () => {
    const current = currentGraph();
    for (const version of [current - 1, current + 1]) {
      raw(null, (db) => db.run(`PRAGMA user_version = ${version}`));
      dropWalFiles();
      expect(() => openGraphDbReadOnly(dir)).toThrow(`has schema ${version}, not ${current}`);
      expect(versionOf()).toBe(version);
      expect(journalOf()).toBe("wal");
    }
  });

  test("refuses a graph of a newer schema", () => {
    const current = currentGraph();
    raw(null, (db) => db.run(`PRAGMA user_version = ${current + 1}`));
    expect(() => openGraphDbReadOnly(dir)).toThrow(`has schema ${current + 1}, not ${current}`);
    expect(versionOf()).toBe(current + 1);
  });

  test("leaves the file's journal mode as it found it", () => {
    currentGraph();
    raw(null, (db) => db.run("PRAGMA journal_mode = DELETE"));
    const db = openGraphDbReadOnly(dir);
    db.close();
    expect(raw(null, (check) => check.query("PRAGMA journal_mode").get())).toEqual({ journal_mode: "delete" });
  });

  test("refuses a file that is not a database", () => {
    const file = graphDbPath(dir);
    currentGraph();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
    writeFileSync(file, "not a database, long enough for sqlite to read a header and refuse it\n".repeat(20));
    expect(() => openGraphDbReadOnly(dir)).toThrow();
  });

  test("gives up on a graph another writer holds locked within the short wait, well under the busy timeout", () => {
    currentGraph();
    // As on a system whose SQLite deletes them at the last close: absent before the writer opens.
    dropWalFiles();
    const writer = openSqlite(graphDbPath(dir));
    try {
      // In WAL mode only an exclusive locking mode keeps readers out, as a writer mid-upgrade can.
      writer.run("PRAGMA locking_mode = EXCLUSIVE");
      writer.run("BEGIN EXCLUSIVE");
      writer.run("UPDATE areas SET purpose = 'held' WHERE builtin = 1");
      const started = Date.now();
      expect(() => openGraphDbReadOnly(dir)).toThrow(/locked/);
      const elapsed = Date.now() - started;
      expect(READ_ONLY_BUSY_TIMEOUT_MS).toBeLessThan(5_000);
      expect(elapsed).toBeLessThan(READ_ONLY_BUSY_TIMEOUT_MS + 5_000);
    } finally {
      writer.run("ROLLBACK");
      writer.close();
    }
  });
});
