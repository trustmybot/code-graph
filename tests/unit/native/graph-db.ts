// graph.db's writing side (docs/RUST_MIGRATION.md, "Step 2: the build, by name"), for the tests
// whose answers are frozen from the deleted TypeScript: the addon's exports for it, a graph's schema
// and every table's contents as text to set side by side, the rows of a layer as the Rust writers
// take them, and graphs of each older schema the upgrade starts from.
import type { Database } from "bun:sqlite";
import { createRequire } from "node:module";
import { GRAPH_SCHEMA_VERSION, layerRow } from "../../../src/index.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";
import { openSqlite } from "../../lib/graph-file.ts";

/** The addon's exports this step adds. */
export type GraphDbAddon = {
  graphDbConstants(): string;
  graphDbOpen(file: string, program?: string): string;
  graphDbWrite(file: string, rows: string): number[][];
  graphDbDropLayer(file: string, layer: string): void;
  graphDbLayerRow(file: string, layer: string): string;
  layerNoteColumn(parts: string[]): string | null;
  layerNoteText(column: string | null): string | null;
  idsAt(clock: number[], floors: (string | null)[]): string[];
  idTime(id: string): number;
  isId(value: string): boolean;
  newId(): string;
  readmeSummary(raw: string): string;
  fileSummary(path: string, moduleDoc: string | null, text: string | null): string;
  isReadme(path: string): boolean;
};

let addon: GraphDbAddon | null = null;

/** The addon, loaded once; ensureNativeAddon builds it first. */
export function native(): GraphDbAddon {
  addon ??= createRequire(import.meta.url)(nativeAddonPath()) as GraphDbAddon;
  return addon;
}

type SchemaRow = { type: string; name: string; tbl_name: string; sql: string | null };

/** The graph's `sqlite_master` rows: type, name, table and creating statement, by type and name. */
export function schemaOf(file: string): SchemaRow[] {
  const db = openSqlite(file, { create: false });
  try {
    return db.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all() as SchemaRow[];
  } finally {
    db.close();
  }
}

/** The pragmas a connection opened for write sets, and the graph's schema version. */
export type Pragmas = { user_version: number; journal_mode: string; foreign_keys: number; busy_timeout: number };

/** The pragmas of the connection `db`. */
export function pragmasOf(db: Database): Pragmas {
  const one = (name: string): number | string => Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, number | string>)[0]!;
  return {
    user_version: one("user_version") as number,
    journal_mode: one("journal_mode") as string,
    foreign_keys: one("foreign_keys") as number,
    busy_timeout: one("busy_timeout") as number,
  };
}

/** The graph's journal mode as a new connection finds it: the one pragma kept in the file besides user_version. */
export function fileJournalMode(file: string): string {
  const db = openSqlite(file);
  try {
    return (db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
  } finally {
    db.close();
  }
}

/** A table's columns, in order, and its primary key's columns, in key order. */
function columnsOf(db: Database, table: string): { columns: string[]; key: string[] } {
  const info = db.query("SELECT name, pk FROM pragma_table_info(?) ORDER BY cid").all(table) as { name: string; pk: number }[];
  return {
    columns: info.map((c) => c.name),
    key: info
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name),
  };
}

/**
 * Every table's contents as text: `SELECT *` of each, ordered by its primary key (by rowid when it
 * has none), each value as SQLite's `quote` writes it, so a type differs as plainly as a value.
 * A full-text table is read as its rows; its shadow tables, the index SQLite keeps of them, are
 * left out. `leaveOut` names columns, as `table.column`, a test does not compare.
 */
export function contentsOf(file: string, leaveOut: readonly string[] = []): Record<string, string[]> {
  const db = openSqlite(file, { create: false });
  try {
    const tables = db.query("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string; sql: string }[];
    const shadows = new Set(tables.filter((t) => /^CREATE VIRTUAL TABLE/i.test(t.sql)).flatMap((t) => tables.filter((s) => s.name.startsWith(`${t.name}_`)).map((s) => s.name)));
    const out: Record<string, string[]> = {};
    for (const { name } of tables) {
      if (shadows.has(name)) continue;
      const { columns, key } = columnsOf(db, name);
      const shown = columns.filter((c) => !leaveOut.includes(`${name}.${c}`));
      const order = key.length > 0 ? key.map((k) => `"${k}"`).join(", ") : "rowid";
      const rows = db.query(`SELECT ${["rowid", ...shown].map((c) => (c === "rowid" ? "rowid" : `quote("${c}")`)).join(" || '|' || ")} AS row FROM "${name}" ORDER BY ${order}`).all() as { row: string }[];
      out[name] = rows.map((r) => r.row);
    }
    return out;
  } finally {
    db.close();
  }
}

type Row = Record<string, string | number | null>;

/** The rows of `layer` in the graph `db`, as the Rust writers take them, in the order the build wrote them. */
export function layerRowsOf(db: Database, layer: string): unknown {
  const all = (sql: string): Row[] => db.query(sql).all(layer) as Row[];
  const symbols = all("SELECT * FROM symbols WHERE layer = ? ORDER BY id").map((s) =>
    s.path === "" && s.kind === "data_source"
      ? { data_source: s.signature, name: s.qualified_name }
      : {
          path: s.path,
          kind: s.kind,
          qualified_name: s.qualified_name,
          name: s.name,
          signature: s.signature,
          doc: s.doc,
          start_line: s.start_line,
          end_line: s.end_line,
          exported: s.exported,
          parent_id: s.parent_id,
          unnamed: s.unnamed === 1,
          named_id: s.named_id,
          lang: s.lang,
          makes_objects: s.makes_objects === 1,
          constructs: s.constructs === 1,
          marked_test: s.marked_test === 1,
          body_hash: s.body_hash,
          default_export: s.default_export === 1,
        },
  );
  const shapes = all("SELECT * FROM table_shapes WHERE layer = ? ORDER BY id").map((shape) => ({
    path: shape.path,
    line: shape.line,
    op: shape.op,
    table_name: shape.table_name,
    reshapes: shape.reshapes === 1,
    columns: (db.query("SELECT * FROM shape_columns WHERE shape_id = ? ORDER BY ordinal").all(shape.id as number) as Row[]).map((c) => ({
      name: c.name,
      type: c.type,
      not_null: c.not_null === 1,
      primary_key: c.primary_key === 1,
    })),
    foreign_keys: (db.query("SELECT * FROM shape_foreign_keys WHERE shape_id = ? ORDER BY ordinal").all(shape.id as number) as Row[]).map((f) => ({
      columns: JSON.parse(f.columns as string),
      referred_table: f.referred_table,
      referred: JSON.parse(f.referred as string),
    })),
  }));
  return {
    layer: layerRow(db, layer),
    dirs: all("SELECT path, file_count, summary FROM dirs WHERE layer = ? ORDER BY rowid"),
    files: all("SELECT path, lang, blob, size, lane, summary, summary_source, parse_error, language, language_type FROM files WHERE layer = ? ORDER BY rowid"),
    symbols,
    shapes,
    edges: all("SELECT src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, strategy, reason, type_only FROM edges WHERE layer = ? ORDER BY rowid"),
    may_edges: all("SELECT src_id, dst_id, kind, line, pos, candidates, rule FROM may_edges WHERE layer = ? ORDER BY rowid"),
  };
}

/** The edges table at schema `version`: its columns, their constraints, and the values of that schema. */
function edgesTable(version: number): string {
  const columns = [
    "layer TEXT NOT NULL",
    "src_id INTEGER NOT NULL",
    "dst_id INTEGER",
    "dst_name TEXT NOT NULL",
    "kind TEXT NOT NULL",
    "resolution TEXT NOT NULL CHECK (resolution IN ('exact', 'name', 'unresolved'))",
    "line INTEGER",
    "hint TEXT",
  ];
  if (version >= 6) columns.push(version < 14 ? "call_state TEXT CHECK (call_state IN ('linked', 'outside', 'not_known'))" : "call_state TEXT CHECK (call_state IN ('resolved', 'external', 'unresolved'))");
  if (version >= 7 && version < 15) columns.push("way TEXT CHECK (way IN ('built-in', 'language-tool'))");
  if (version >= 8) columns.push("pos INTEGER");
  if (version >= 15) columns.push("strategy TEXT CHECK (strategy IN ('name-based', 'type-based'))");
  if (version >= 24) {
    const reasons = ["indirect", "untyped-receiver", "no-declaration", "tool-error", "ambiguous", "outside-type-only", ...(version >= 25 ? ["outside-produced"] : [])];
    columns.push(`reason TEXT CHECK (reason IN (${reasons.map((r) => `'${r}'`).join(", ")}))`);
  }
  if (version >= 31) columns.push("type_only INTEGER NOT NULL DEFAULT 0");
  return `CREATE TABLE edges (${columns.join(", ")})`;
}

/** The layers table at schema `version`. */
function layersTable(version: number): string {
  const columns = ["layer TEXT PRIMARY KEY", "commit_sha TEXT NOT NULL", "extractor INTEGER NOT NULL", "built_at TEXT NOT NULL", "files INTEGER NOT NULL", "symbols INTEGER NOT NULL", "edges INTEGER NOT NULL", "unresolved INTEGER NOT NULL"];
  if (version >= 2) columns.push("functions INTEGER NOT NULL DEFAULT 0", "not_parsed INTEGER NOT NULL DEFAULT 0");
  if (version >= 3) columns.push("unresolved_imports INTEGER NOT NULL DEFAULT 0");
  if (version >= 5) columns.push("not_read TEXT NOT NULL DEFAULT '{}'");
  if (version >= 7 && version < 15) columns.push("links TEXT NOT NULL DEFAULT 'built-in'", "links_note TEXT");
  if (version >= 9) columns.push("built_with TEXT");
  if (version >= 15) columns.push("strategy TEXT NOT NULL DEFAULT 'name-based'", "strategy_note TEXT");
  if (version >= 26) columns.push("actionable_note TEXT");
  return `CREATE TABLE layers (${columns.join(", ")})`;
}

/** Inserts `row` into `table`, each of its keys the table holds at this schema. */
function insert(db: Database, table: string, row: Row): void {
  const { columns } = columnsOf(db, table);
  const keys = Object.keys(row).filter((k) => columns.includes(k));
  db.run(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, keys.map((k) => row[k]!) as never[]);
}

/**
 * Takes the graph at `file`, made at today's schema and holding no layer, back to schema `version`
 * as a code-graph of that schema made it, and writes rows of every kind each upgrade step rewrites:
 * the node kinds of their time, a call's states and the strategies under their old names, layers
 * built with a tool, misses under the tools' old names, and the tests area with patterns of its own
 * on an odd schema, so the step of schema 23 both marks and leaves its layers.
 */
export function makeOldGraph(file: string, version: number): void {
  const db = openSqlite(file);
  try {
    db.transaction(() => {
      if (version < 30) for (const column of ["body_hash", "default_export"]) db.run(`ALTER TABLE symbols DROP COLUMN ${column}`);
      if (version < 29) db.run("ALTER TABLE symbols DROP COLUMN marked_test");
      if (version < 28) for (const column of ["makes_objects", "constructs"]) db.run(`ALTER TABLE symbols DROP COLUMN ${column}`);
      if (version < 27) {
        db.run("DROP TABLE symbols_fts");
        db.run("CREATE VIRTUAL TABLE symbols_fts USING fts5(symbol_id UNINDEXED, layer UNINDEXED, terms, doc)");
      }
      for (const table of ["edges", "layers"]) db.run(`DROP TABLE ${table}`);
      db.run(edgesTable(version));
      db.run(layersTable(version));
      if (version < 22) db.run("DROP TABLE databases");
      if (version < 21) for (const table of ["table_shapes", "shape_columns", "shape_foreign_keys"]) db.run(`DROP TABLE ${table}`);
      if (version < 20) db.run("DROP TABLE area_placements");
      if (version < 19) db.run("DROP TABLE may_edges");
      if (version < 18) for (const column of ["language", "language_type"]) db.run(`ALTER TABLE files DROP COLUMN ${column}`);
      if (version < 17) db.run("ALTER TABLE concepts DROP COLUMN design_page");
      if (version < 12) db.run("ALTER TABLE symbols DROP COLUMN lang");
      if (version < 2) {
        for (const index of ["symbols_parent", "symbols_named"]) db.run(`DROP INDEX ${index}`);
        for (const column of ["parent_id", "unnamed", "named_id"]) db.run(`ALTER TABLE symbols DROP COLUMN ${column}`);
      }

      insert(db, "files", { layer: "base", path: "db/a.sql", dir: "db", lang: "sql", blob: "b1", size: 10, lane: "product" });
      insert(db, "files", { layer: "base", path: "src/b.py", dir: "src", lang: "python", blob: "b2", size: 20, lane: "test" });
      insert(db, "dirs", { layer: "base", path: "src", parent: ".", depth: 1, summary: "s", summary_source: "readme", file_count: 1 });
      const kinds = ["module", "class", "interface", "const", "sh_function", "file_level_data", "method", "function"];
      kinds.forEach((kind, i) => insert(db, "symbols", { layer: "base", path: "src/b.py", kind, qualified_name: `q${i}`, name: `n${i}`, start_line: i, end_line: i + 1, exported: 1, parent_id: i > 0 ? 1 : null, lang: "" }));
      insert(db, "symbols", { layer: "base", path: "db/a.sql", kind: "sql_trigger", qualified_name: "t1", name: "t1", lang: "" });
      insert(db, "symbols", { layer: "base", path: "src/b.py", kind: "sql_trigger", qualified_name: "t2", name: "t2", lang: "" });
      insert(db, "symbols_fts", { symbol_id: 1, layer: "base", terms: "q0 module", doc: "", signature: "" });
      const states = version < 14 ? ["linked", "outside", "not_known", null] : ["resolved", "external", "unresolved", null];
      const ways = ["language-tool", "built-in", "built-in", null];
      states.forEach((state, i) =>
        insert(db, "edges", {
          layer: "base",
          src_id: 1,
          dst_id: i === 0 ? 2 : null,
          dst_name: `d${i}`,
          kind: i === 3 ? "imports" : "calls",
          resolution: i === 0 ? "exact" : "unresolved",
          line: i + 3,
          pos: i * 7,
          hint: i === 1 ? "h" : null,
          call_state: state,
          way: ways[i]!,
          strategy: i === 0 ? "type-based" : i === 3 ? null : "name-based",
          reason: i === 2 ? "indirect" : null,
        }),
      );
      insert(db, "layers", {
        layer: "base",
        commit_sha: "abc",
        extractor: 40,
        built_at: "then",
        files: 2,
        symbols: 10,
        edges: 4,
        unresolved: 2,
        unresolved_imports: 1,
        functions: 3,
        not_parsed: 0,
        not_read: '{"languages":[]}',
        links: "language-tool",
        links_note: "bash: no language tool",
        strategy: "type-based",
        strategy_note: '["bash: no language tool"]',
        built_with: '{"tool":"tsc"}',
        actionable_note: null,
      });
      insert(db, "layers", { layer: "task:1", commit_sha: "def", extractor: 40, built_at: "now", files: 0, symbols: 0, edges: 0, unresolved: 0, links: "built-in", strategy: "name-based" });
      for (const [i, lookup] of ["graph_find", "graphXfind", "code_graph_find", "find"].entries()) insert(db, "misses", { id: i + 1, at: "t", lookup, query: "q", detail: "", actor: "a" });
      insert(db, "concepts", { id: "C1", name: "flow", kind: "flow", body: "b", design_page: "d.md", status: "verified", created_by: "a", updated_by: "a", created_at: "t", updated_at: "t" });
      if (version % 2 === 1) db.run("UPDATE areas SET include = '[\"qa/**\"]' WHERE builtin = 1");
      db.run(`PRAGMA user_version = ${version}`);
    })();
  } finally {
    db.close();
  }
}

/** The schema versions a graph is upgraded from: every one before today's. */
export const OLDER_SCHEMAS: number[] = Array.from({ length: GRAPH_SCHEMA_VERSION - 1 }, (_, i) => i + 1);
