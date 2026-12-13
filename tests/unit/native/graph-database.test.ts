// The graph database handle openGraphDb answers (src/native/graph-database.ts): bun:sqlite's API over
// the addon's own connection, and the locks it holds against another process (docs/RUST_MIGRATION.md,
// "One SQLite library per process"). The other process opens graph.db with bun:sqlite, a SQLite
// library of its own, as another program on the machine would; this process never does.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectionOf } from "../../../src/native/graph-database.ts";
import { areasOfNative, listAreasNative, nativeAddon } from "../../../src/native/index.ts";
import { type Actor, buildLayer, dropLayer, graphDbPath, listAreas, openGraphDb, openGraphFileReadOnly, recordMiss, upsertArea } from "../../../src/index.ts";
import { gitRepo } from "../../lib/project.ts";

const ACTOR: Actor = { kind: "agent", role: "planner", host: "test" } as Actor;

let scratch: string;
let project: string;
let commit: string;
let file: string;
let other: string;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "graph-database-"));
  project = path.join(scratch, "project");
  commit = gitRepo(project, { "src/a.ts": "export function a() { return 1; }\n", ".gitignore": ".code-graph/\n" });
  const db = openGraphDb(project);
  try {
    await buildLayer(db, project, commit, "base");
    db.exec("CREATE TABLE probe_x (v TEXT)");
  } finally {
    db.close();
  }
  file = graphDbPath(project);
  // Another process's reader and writer: bun:sqlite, a SQLite library of its own, waiting `wait` ms on a lock.
  other = path.join(scratch, "other.ts");
  writeFileSync(
    other,
    [
      'import { Database } from "bun:sqlite";',
      "const [file, tag, wait] = process.argv.slice(2);",
      "// Read-only first, before a connection of this process could make the -shm file.",
      'if (tag === "read-only") { try { const r = new Database(file!, { readonly: true }); console.log(`schema ${(r.query("PRAGMA user_version").get() as { user_version: number }).user_version}`); r.close(); } catch (e) { console.log(`refused: ${(e as Error).message}`); } process.exit(0); }',
      "const d = new Database(file!);",
      "d.exec(`PRAGMA busy_timeout = ${Number(wait)}`);",
      "try {",
      '  if (tag === "read") console.log((d.query("SELECT group_concat(v) AS v FROM probe_x").get() as { v: string | null }).v ?? "");',
      '  else { d.exec("BEGIN IMMEDIATE"); d.query("INSERT INTO probe_x VALUES (?)").run(tag!); d.exec("COMMIT"); console.log("wrote"); }',
      "} catch (e) { console.log(`refused: ${(e as Error).message}`); }",
      "d.close();",
      "",
    ].join("\n"),
  );
}, 120_000);

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** What another process answers: `wrote` or `refused: …` for a write of `tag`, the rows of probe_x for `read`. */
function otherProcess(tag: string, wait = 0): string {
  const run = Bun.spawnSync(["bun", other, file, tag, String(wait)]);
  return (run.stdout.toString() + run.stderr.toString()).trim();
}

describe("the handle's SQL", () => {
  test("binds by position and by name, and answers bun:sqlite's value types", () => {
    const db = openGraphDb(project);
    try {
      db.exec("CREATE TEMP TABLE v (a, b)");
      db.query("INSERT INTO v VALUES (?, ?)").run(1, "one");
      db.query("INSERT INTO v VALUES ($a, :b)").run({ a: 2.5, b: new Uint8Array([1, 2]) });
      db.query("INSERT INTO v VALUES (@a, @b)").run({ a: 3n, "@b": null });
      db.prepare("INSERT INTO v VALUES (?, ?)").run(...[true, new Float32Array(1)]);
      expect(db.query("SELECT a, b FROM v ORDER BY rowid").all()).toEqual([
        { a: 1, b: "one" },
        { a: 2.5, b: new Uint8Array([1, 2]) },
        { a: 3, b: null },
        { a: 1, b: new Uint8Array(4) },
      ]);
      expect(db.query("SELECT a FROM v WHERE a > ? ORDER BY a").values(2)).toEqual([[2.5], [3]]);
      expect(db.query("SELECT a FROM v WHERE a = ?").get(9)).toBeNull();
      expect(db.query("SELECT a, b FROM v").columnNames).toEqual(["a", "b"]);
      const changed = db.query("UPDATE v SET b = 'x' WHERE a < ?").run(3);
      expect(changed.changes).toBe(3);
      expect(db.run("INSERT INTO v VALUES (7, 7)").lastInsertRowid).toBe(5);
      expect(() => db.query("SELECT ?, ?").get(1)).toThrow("the statement takes 2 values, but 1 were given");
      expect(() => db.query("SELECT $a").get({ b: 1 })).toThrow("no value is bound to the parameter $a");
    } finally {
      db.close();
    }
  });

  test("runs transactions, nested ones as savepoints, and rolls back a throw", () => {
    const db = openGraphDb(project);
    try {
      db.exec("CREATE TEMP TABLE t (v)");
      const insert = db.transaction((v: number) => {
        db.query("INSERT INTO t VALUES (?)").run(v);
        return db.inTransaction;
      });
      expect(insert(1)).toBe(true);
      expect(insert.immediate(2)).toBe(true);
      expect(insert.deferred(3)).toBe(true);
      expect(insert.exclusive(4)).toBe(true);
      expect(db.inTransaction).toBe(false);
      const failing = db.transaction(() => {
        insert(5);
        throw new Error("undone");
      });
      expect(() => failing()).toThrow("undone");
      db.transaction(() => {
        expect(() => failing()).toThrow("undone");
        insert(6);
      })();
      expect(db.query("SELECT v FROM t ORDER BY v").values()).toEqual([[1], [2], [3], [4], [6]]);
    } finally {
      db.close();
    }
  });

  test("a closed handle refuses SQL and the functions given it", () => {
    const db = openGraphDb(project);
    db.close();
    expect(() => db.query("SELECT 1").get()).toThrow("is closed");
    expect(() => listAreas(db)).toThrow("is closed");
    db.close();
  });

  test("a read-only handle refuses a write, and records a miss", () => {
    const db = openGraphFileReadOnly(file);
    try {
      expect(() => db.run("INSERT INTO probe_x VALUES ('no')")).toThrow("readonly");
      recordMiss(db, ACTOR, "find", "nothing");
      expect(db.query("SELECT count(*) AS n FROM misses WHERE query = 'nothing'").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  test("the functions refuse a database another SQLite library opened", () => {
    const another = { filename: file, query() {}, close() {} } as never;
    expect(() => listAreas(another)).toThrow("not one another SQLite library opened");
  });

  test("the addon takes back only a handle of the kind it gave, never a look-alike object", () => {
    const addon = nativeAddon() as unknown as {
      areaFilter(db: unknown, layer: string, area?: string, skip?: string[]): unknown;
      databaseOfPath(databases: string): unknown;
      openGraphSession(repo: string): unknown;
      connectionIsOpen(handle: unknown): boolean;
      getArea(db: unknown, idOrName: string): string;
      areaFilterKeepsPath(filter: unknown, path: string): boolean;
    };
    const db = openGraphDb(project);
    try {
      const handle = connectionOf(db).handle;
      expect(addon.connectionIsOpen(handle)).toBe(true);
      expect(JSON.parse(addon.getArea(handle, "nope"))).toBeNull();
      const owner = addon.databaseOfPath("[]");
      const session = addon.openGraphSession(project);
      for (const other of [owner, session]) {
        expect(() => addon.getArea(other, "nope")).toThrow("is not the type of wrapped object");
        expect(() => addon.connectionIsOpen(other)).toThrow("is not the type of wrapped object");
      }
      expect(() => addon.areaFilterKeepsPath(handle, "src/a.ts")).toThrow("is not the type of wrapped object");
      expect(() => addon.getArea({ filename: file }, "nope")).toThrow("the graph must be a path or a graph database opened by openGraphDb");
      expect(() => addon.connectionIsOpen({ handle })).toThrow();
    } finally {
      db.close();
    }
  });
});

describe("the locks of one SQLite library", () => {
  test("another process's write is refused while the handle holds BEGIN IMMEDIATE and writes an area", () => {
    const db = openGraphDb(project);
    try {
      db.exec("BEGIN IMMEDIATE");
      expect(otherProcess("p1")).toBe("refused: database is locked");
      const answer = upsertArea(db, ACTOR, { name: "core", purpose: "The core.", include: ["src/**"], exclude: [] }, commit);
      expect(answer).not.toHaveProperty("reason");
      expect(db.inTransaction).toBe(true);
      expect(otherProcess("p2")).toBe("refused: database is locked");
      // A function given the path opens and closes a connection of its own: the library keeps the
      // file's descriptor open while the handle holds its locks, so the close drops none of them.
      expect(areasOfNative(file, ["src/a.ts"]).get("src/a.ts")).toEqual([]);
      expect(listAreasNative(file).map((area) => area.name)).not.toContain("core");
      expect(otherProcess("p3")).toBe("refused: database is locked");
      db.exec("COMMIT");
      expect(otherProcess("p4")).toBe("wrote");
      expect(listAreas(db).map((area) => area.name)).toContain("core");
    } finally {
      db.close();
    }
    expect(otherProcess("read")).toBe("p4");
  });

  test("a write committed on the handle after dropLayer stays, beside another process's", () => {
    const db = openGraphDb(project);
    try {
      db.exec("DELETE FROM probe_x");
      db.query("SELECT count(*) FROM probe_x").get();
      dropLayer(db, "task:none");
      db.query("INSERT INTO probe_x VALUES ('handle')").run();
      expect(otherProcess("elsewhere", 2000)).toBe("wrote");
      expect(db.query("SELECT group_concat(v) AS v FROM probe_x").get()).toEqual({ v: "handle,elsewhere" });
    } finally {
      db.close();
    }
    expect(otherProcess("read")).toBe("handle,elsewhere");
  });

  test("graph.db's -wal and -shm files stay once the handle closes, so another program opens it read-only", () => {
    openGraphDb(project).close();
    expect(existsSync(`${file}-wal`) && existsSync(`${file}-shm`)).toBe(true);
    expect(otherProcess("read-only")).toMatch(/^schema \d+$/);
  });
});
