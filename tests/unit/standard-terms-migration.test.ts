// Schema 14 renames the graph's stored values to the industry's standard terms: a call's state
// 'linked', 'outside' and 'not_known' becomes 'resolved', 'external' and 'unresolved', and the node
// label 'file_level_data' becomes 'global_variable'. A graph a schema-13 code-graph wrote is rewritten when
// it is opened, and the new CHECK constraint holds from then on. Schema 15 renames the strategies
// on the same open, so the rows read in the newest names.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GRAPH_SCHEMA_VERSION, openGraphDb } from "../../src/database/db.ts";
import { NODE_LABELS } from "../../src/languages/contract.ts";

setDefaultTimeout(30_000);

let project: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-terms-")));
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

/** A graph as schema 13 wrote it: its edges table under the old CHECK, holding the old values. */
function schema13Graph(): void {
  const db = openGraphDb(project, null);
  db.run("DROP TABLE edges");
  db.run(`CREATE TABLE edges (
    layer      TEXT NOT NULL,
    src_id     INTEGER NOT NULL,
    dst_id     INTEGER,
    dst_name   TEXT NOT NULL,
    kind       TEXT NOT NULL,
    resolution TEXT NOT NULL CHECK (resolution IN ('exact', 'name', 'unresolved')),
    line       INTEGER,
    pos        INTEGER,
    hint       TEXT,
    call_state TEXT CHECK (call_state IN ('linked', 'outside', 'not_known')),
    way        TEXT CHECK (way IN ('built-in', 'language-tool'))
  )`);
  db.run("CREATE INDEX edges_src ON edges(src_id)");
  db.run("CREATE INDEX edges_dst ON edges(dst_id)");
  db.run("CREATE INDEX edges_name ON edges(layer, dst_name)");
  const edge = db.prepare("INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, way) VALUES ('base', 1, ?, ?, ?, ?, 3, 7, NULL, ?, ?)");
  edge.run(2, "ping", "calls", "exact", "linked", "language-tool");
  edge.run(null, "parseInt", "calls", "unresolved", "outside", "built-in");
  edge.run(null, "mystery", "calls", "unresolved", "not_known", "built-in");
  edge.run(null, "./gone", "imports", "unresolved", null, "built-in");
  const symbol = db.prepare("INSERT INTO symbols (layer, path, kind, qualified_name, name) VALUES ('base', 'src/a.ts', ?, ?, ?)");
  symbol.run("file_level_data", "LIMIT", "LIMIT");
  symbol.run("function", "ping", "ping");
  db.run("PRAGMA user_version = 13");
  db.close();
}

describe("opening a schema-13 graph", () => {
  test("rewrites each call state to resolved, external or unresolved, and keeps every other column", () => {
    schema13Graph();
    const db = openGraphDb(project, null);
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
      const rows = db.query("SELECT dst_id, dst_name, kind, resolution, line, pos, call_state, strategy FROM edges ORDER BY rowid").all();
      expect(rows).toEqual([
        { dst_id: 2, dst_name: "ping", kind: "calls", resolution: "exact", line: 3, pos: 7, call_state: "resolved", strategy: "type-based" },
        { dst_id: null, dst_name: "parseInt", kind: "calls", resolution: "unresolved", line: 3, pos: 7, call_state: "external", strategy: "name-based" },
        { dst_id: null, dst_name: "mystery", kind: "calls", resolution: "unresolved", line: 3, pos: 7, call_state: "unresolved", strategy: "name-based" },
        { dst_id: null, dst_name: "./gone", kind: "imports", resolution: "unresolved", line: 3, pos: 7, call_state: null, strategy: "name-based" },
      ]);
    } finally {
      db.close();
    }
  });

  test("rewrites the node label file_level_data to global_variable", () => {
    schema13Graph();
    const db = openGraphDb(project, null);
    try {
      expect(NODE_LABELS.globalVariable).toBe("global_variable");
      const kinds = db.query("SELECT qualified_name, kind FROM symbols WHERE layer = 'base' ORDER BY id").all();
      expect(kinds).toEqual([
        { qualified_name: "LIMIT", kind: "global_variable" },
        { qualified_name: "ping", kind: "function" },
      ]);
    } finally {
      db.close();
    }
  });

  test("the new CHECK takes the new states and refuses the old ones, and the edges keep their indexes", () => {
    schema13Graph();
    const db = openGraphDb(project, null);
    try {
      const insert = (state: string) => db.run("INSERT INTO edges (layer, src_id, dst_name, kind, resolution, call_state) VALUES ('base', 1, 'f', 'calls', 'unresolved', ?)", [state]);
      for (const state of ["resolved", "external", "unresolved"]) expect(() => insert(state)).not.toThrow();
      for (const state of ["linked", "outside", "not_known"]) expect(() => insert(state)).toThrow(/CHECK constraint failed/);
      const indexes = (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'edges' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
      expect(indexes).toEqual(["edges_dst", "edges_name", "edges_src"]);
      expect(db.query("SELECT name FROM sqlite_master WHERE name = 'edges_before_14'").get()).toBeNull();
      expect(db.query("SELECT name FROM sqlite_master WHERE name = 'edges_before_15'").get()).toBeNull();
    } finally {
      db.close();
    }
  });

  test("a new graph is made at the newest schema with the new CHECK", () => {
    const db = openGraphDb(project, null);
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
      expect(() => db.run("INSERT INTO edges (layer, src_id, dst_name, kind, resolution, call_state) VALUES ('base', 1, 'f', 'calls', 'unresolved', 'linked')")).toThrow(/CHECK constraint failed/);
    } finally {
      db.close();
    }
  });
});
