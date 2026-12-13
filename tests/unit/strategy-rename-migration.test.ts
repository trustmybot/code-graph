// Schema 15 renames the resolution strategy's stored names to the industry's terms: the edges'
// column `way` becomes `strategy`, the layers' `links` and `links_note` become `strategy` and
// `strategy_note`, and the values 'built-in' and 'language-tool' become 'name-based' and
// 'type-based'. A graph a schema-14 code-graph wrote is rewritten when it is opened.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GRAPH_SCHEMA_VERSION, graphDbPath, layerRow, openGraphDb } from "../../src/index.ts";
import { openSqlite } from "../lib/graph-file.ts";

setDefaultTimeout(30_000);

let project: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-strategy-")));
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

/** A graph as schema 14 wrote it: its edges and layers tables under the old names and values. */
function schema14Graph(): void {
  const db = openGraphDb(project, null);
  db.run("DROP TABLE edges");
  db.run("DROP TABLE layers");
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
    call_state TEXT CHECK (call_state IN ('resolved', 'external', 'unresolved')),
    way        TEXT CHECK (way IN ('built-in', 'language-tool'))
  )`);
  db.run("CREATE INDEX edges_src ON edges(src_id)");
  db.run("CREATE INDEX edges_dst ON edges(dst_id)");
  db.run("CREATE INDEX edges_name ON edges(layer, dst_name)");
  db.run(`CREATE TABLE layers (
    layer      TEXT PRIMARY KEY,
    commit_sha TEXT NOT NULL,
    extractor  INTEGER NOT NULL,
    built_at   TEXT NOT NULL,
    files      INTEGER NOT NULL,
    symbols    INTEGER NOT NULL,
    edges      INTEGER NOT NULL,
    unresolved INTEGER NOT NULL,
    unresolved_imports INTEGER NOT NULL DEFAULT 0,
    functions  INTEGER NOT NULL DEFAULT 0,
    not_parsed INTEGER NOT NULL DEFAULT 0,
    not_read   TEXT NOT NULL DEFAULT '{}',
    links      TEXT NOT NULL DEFAULT 'built-in',
    links_note TEXT,
    built_with TEXT
  )`);
  const edge = db.prepare("INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, way) VALUES ('base', 1, ?, ?, ?, ?, 3, 7, 'h', ?, ?)");
  edge.run(2, "ping", "calls", "exact", "resolved", "language-tool");
  edge.run(null, "parseInt", "calls", "unresolved", "external", "built-in");
  edge.run(null, "./gone", "imports", "unresolved", null, null);
  const layer = db.prepare(
    "INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved, unresolved_imports, functions, not_parsed, not_read, links, links_note, built_with) VALUES (?, 'abc', 40, 'then', 2, 3, 4, 5, 6, 7, 8, '{\"x\":1}', ?, ?, ?)",
  );
  layer.run("base", "language-tool", "bash: no language tool", '{"tool":"tsc"}');
  layer.run("task:1", "built-in", null, null);
  db.run("PRAGMA user_version = 14");
  db.close();
}

describe("opening a schema-14 graph", () => {
  test("rewrites each edge's strategy into the column strategy, and keeps every other column", () => {
    schema14Graph();
    const db = openGraphDb(project, null);
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
      expect(GRAPH_SCHEMA_VERSION).toBeGreaterThanOrEqual(15);
      expect(db.query("SELECT layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, strategy FROM edges ORDER BY rowid").all()).toEqual([
        { layer: "base", src_id: 1, dst_id: 2, dst_name: "ping", kind: "calls", resolution: "exact", line: 3, pos: 7, hint: "h", call_state: "resolved", strategy: "type-based" },
        { layer: "base", src_id: 1, dst_id: null, dst_name: "parseInt", kind: "calls", resolution: "unresolved", line: 3, pos: 7, hint: "h", call_state: "external", strategy: "name-based" },
        { layer: "base", src_id: 1, dst_id: null, dst_name: "./gone", kind: "imports", resolution: "unresolved", line: 3, pos: 7, hint: "h", call_state: null, strategy: null },
      ]);
      expect(db.query("SELECT 1 FROM pragma_table_info('edges') WHERE name = 'way'").get()).toBeNull();
    } finally {
      db.close();
    }
  });

  test("rewrites each layer's strategy and note into strategy and strategy_note, and keeps every other column", () => {
    schema14Graph();
    const db = openGraphDb(project, null);
    try {
      expect(layerRow(db, "base")).toEqual({
        layer: "base",
        commit_sha: "abc",
        // Schema 18 marks every layer as built by an older extractor, so the next read rebuilds it.
        extractor: 0,
        built_at: "then",
        files: 2,
        symbols: 3,
        edges: 4,
        unresolved: 5,
        unresolved_imports: 6,
        functions: 7,
        not_parsed: 8,
        not_read: '{"x":1}',
        strategy: "type-based",
        strategy_note: "bash: no language tool",
        built_with: '{"tool":"tsc"}',
        // Schema 26 adds the parts of the note the user can act on; a layer built before it holds none until it is rebuilt.
        actionable_note: null,
      });
      expect(layerRow(db, "task:1")).toMatchObject({ strategy: "name-based", strategy_note: null, built_with: null });
      const columns = (db.query("SELECT name FROM pragma_table_info('layers')").all() as { name: string }[]).map((c) => c.name);
      expect(columns).toContain("strategy");
      expect(columns).not.toContain("links");
      expect(columns).not.toContain("links_note");
    } finally {
      db.close();
    }
  });

  test("the new CHECK and default take the new values and refuse the old ones, the edges keep their indexes, and no old table is left", () => {
    schema14Graph();
    const db = openGraphDb(project, null);
    try {
      const insert = (strategy: string) => db.run("INSERT INTO edges (layer, src_id, dst_name, kind, resolution, strategy) VALUES ('base', 1, 'f', 'calls', 'unresolved', ?)", [strategy]);
      for (const strategy of ["name-based", "type-based"]) expect(() => insert(strategy)).not.toThrow();
      for (const strategy of ["built-in", "language-tool"]) expect(() => insert(strategy)).toThrow(/CHECK constraint failed/);
      db.run("INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved) VALUES ('fresh', 'def', 1, 'now', 0, 0, 0, 0)");
      expect(layerRow(db, "fresh")?.strategy).toBe("name-based");
      const indexes = (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'edges' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
      expect(indexes).toEqual(["edges_dst", "edges_name", "edges_src"]);
      expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('edges_before_15', 'layers_before_15')").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a schema-6 graph, before any strategy was stored, opens with the new columns", () => {
    const file = graphDbPath(project, null);
    mkdirSync(path.dirname(file), { recursive: true });
    const old = openSqlite(file, { create: true });
    old.run(
      "CREATE TABLE layers (layer TEXT PRIMARY KEY, commit_sha TEXT NOT NULL, extractor INTEGER NOT NULL, built_at TEXT NOT NULL, files INTEGER NOT NULL DEFAULT 0, symbols INTEGER NOT NULL DEFAULT 0, edges INTEGER NOT NULL DEFAULT 0, unresolved INTEGER NOT NULL DEFAULT 0, unresolved_imports INTEGER NOT NULL DEFAULT 0, functions INTEGER NOT NULL DEFAULT 0, not_parsed INTEGER NOT NULL DEFAULT 0, not_read TEXT NOT NULL DEFAULT '{}')",
    );
    old.run("CREATE TABLE edges (layer TEXT NOT NULL, src_id INTEGER NOT NULL, dst_id INTEGER, dst_name TEXT NOT NULL, kind TEXT NOT NULL, resolution TEXT NOT NULL, line INTEGER, hint TEXT, call_state TEXT)");
    old.run("INSERT INTO layers (layer, commit_sha, extractor, built_at) VALUES ('base', 'abc', 12, 'then')");
    old.run("PRAGMA user_version = 6");
    old.close();
    const db = openGraphDb(project, null);
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
      expect(layerRow(db, "base")).toMatchObject({ strategy: "name-based", strategy_note: null });
    } finally {
      db.close();
    }
  });
});
