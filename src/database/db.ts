// The code graph's own database file, beside the record. Everything in it but the concepts, the
// areas and the named databases is derived from git and can be rebuilt; those are written by agents and kept.
//
// The graph is held in layers: `base` is the base branch's commit, and `task:<id>` is an
// open task's commit laid on top, so a worker sees its change and its base together.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { newId } from "../id.ts";
import { DATA_DIR_NAME, PROGRAM_NAME } from "../program.ts";
import { type MayEdgeRule, NODE_LABELS, type NodeLabel, UNRESOLVED_REASONS } from "../languages/index.ts";
import { CALL_STATES, type CallState } from "../resolve.ts";
import { NAME_BASED, RESOLUTION_STRATEGIES, type ResolutionStrategy } from "./strategies.ts";

export const GRAPH_FILE_NAME = "graph.db";
export const GRAPH_SCHEMA_VERSION = 28;
const BUSY_TIMEOUT_MS = 30_000;
/**
 * How long a read-only open waits on a lock another process holds: a read that only informs, such as
 * a close's reports, answers without the graph rather than wait out a long write.
 */
export const READ_ONLY_BUSY_TIMEOUT_MS = 1_000;

export const BASE_LAYER = "base";
/** The area every project has: the test files. Its patterns add to and take from the built-in test rule. */
export const TESTS_AREA = "tests";
const TESTS_PURPOSE = "Test code: every file the test rule matches, by the common conventions of each language.";

export const taskLayer = (taskId: string): string => `task:${taskId}`;
/** One layer per feature branch that is neither merged nor closed, at the branch's tip (trustmybot/tmb#182). */
export const featureLayer = (featureId: string): string => `feature:${featureId}`;

/** The resolution strategies, as SQL values: an edge's provenance, stored in its column `strategy`. */
const STRATEGIES_SQL = RESOLUTION_STRATEGIES.map((w) => `'${w}'`).join(", ");

/** The states of a call (CallState in resolve.ts), as SQL values. */
const CALL_STATES_SQL = CALL_STATES.map((s) => `'${s}'`).join(", ");

/** Why an unresolved call has no target (UnresolvedReason in languages/contract.ts), as SQL values. */
const REASONS_SQL = UNRESOLVED_REASONS.map((r) => `'${r}'`).join(", ");

/**
 * The edges table. `resolution` says how an edge of any kind found its target node: 'exact',
 * 'name', or 'unresolved' when it found none. `call_state` is set on a call alone and says where it
 * goes: 'resolved' to a node of the repo, 'external' to code outside the repo, or 'unresolved' when
 * the graph cannot prove either. An external call and an unresolved call both have resolution
 * 'unresolved'; the two columns share that word for "no target node found". A call proven to run
 * code of the named symbol it is written in is 'resolved' with resolution 'exact' and no `dst_id`:
 * its target is that symbol, and no edge goes from a symbol to itself. `reason` is set on an
 * unresolved call alone and says why it has no target, as its language's tool states it
 * (UnresolvedReason); null when the language states none, and on every other row.
 */
const EDGES_TABLE = `
CREATE TABLE IF NOT EXISTS edges (
  layer      TEXT NOT NULL,
  src_id     INTEGER NOT NULL,
  dst_id     INTEGER,
  dst_name   TEXT NOT NULL,
  kind       TEXT NOT NULL,
  resolution TEXT NOT NULL CHECK (resolution IN ('exact', 'name', 'unresolved')),
  line       INTEGER,
  pos        INTEGER,
  hint       TEXT,
  call_state TEXT CHECK (call_state IN (${CALL_STATES_SQL})),
  strategy   TEXT CHECK (strategy IN (${STRATEGIES_SQL})),
  reason     TEXT CHECK (reason IN (${REASONS_SQL}))
);
CREATE INDEX IF NOT EXISTS edges_src ON edges(src_id);
CREATE INDEX IF NOT EXISTS edges_dst ON edges(dst_id);
CREATE INDEX IF NOT EXISTS edges_name ON edges(layer, dst_name);
`;

/**
 * The may edges table (CODE_GRAPH.md, "Edges on proof"): one row per may edge, a target the code
 * allows that no proof picks, from the call at `line` and `pos` to `dst_id`. `candidates` is the
 * number of may edges of that call site; `rule` names the rule that made it (MayEdgeRule). Apart from `edges`, so
 * no lookup, count or score of must edges counts a may edge.
 */
const MAY_EDGES_TABLE = `
CREATE TABLE IF NOT EXISTS may_edges (
  layer      TEXT NOT NULL,
  src_id     INTEGER NOT NULL,
  dst_id     INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  line       INTEGER,
  pos        INTEGER,
  candidates INTEGER NOT NULL CHECK (candidates >= 1),
  rule       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS may_edges_src ON may_edges(src_id);
CREATE INDEX IF NOT EXISTS may_edges_dst ON may_edges(dst_id);
`;

/**
 * The tables of what statements state about a table's shape (CODE_GRAPH.md, "A database's
 * entity-relationship diagram"), apart from nodes and edges, so no lookup of the code graph counts
 * them: a column is no symbol and a foreign key is no edge. `table_shapes` holds one row per statement
 * that states a shape, at its file and line: `op` 'create' for a creating statement with a column
 * list, 'alter' for one that alters a table, `reshapes` 1 on an alteration that also drops, renames or
 * retypes. `shape_columns` holds its columns in order, and `shape_foreign_keys` its foreign keys, each
 * list of columns as a JSON array of names. Each row names its layer, so a layer is dropped whole.
 */
const SHAPE_TABLES = `
CREATE TABLE IF NOT EXISTS table_shapes (
  id         INTEGER PRIMARY KEY,
  layer      TEXT NOT NULL,
  path       TEXT NOT NULL,
  line       INTEGER NOT NULL,
  op         TEXT NOT NULL,
  table_name TEXT NOT NULL,
  reshapes   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS table_shapes_table ON table_shapes(layer, table_name);
CREATE TABLE IF NOT EXISTS shape_columns (
  shape_id    INTEGER NOT NULL,
  layer       TEXT NOT NULL,
  ordinal     INTEGER NOT NULL,
  name        TEXT NOT NULL,
  type        TEXT NOT NULL,
  not_null    INTEGER NOT NULL,
  primary_key INTEGER NOT NULL,
  PRIMARY KEY (shape_id, ordinal)
);
CREATE INDEX IF NOT EXISTS shape_columns_layer ON shape_columns(layer);
CREATE TABLE IF NOT EXISTS shape_foreign_keys (
  shape_id       INTEGER NOT NULL,
  layer          TEXT NOT NULL,
  ordinal        INTEGER NOT NULL,
  columns        TEXT NOT NULL,
  referred_table TEXT NOT NULL,
  referred       TEXT NOT NULL,
  PRIMARY KEY (shape_id, ordinal)
);
CREATE INDEX IF NOT EXISTS shape_foreign_keys_layer ON shape_foreign_keys(layer);
`;

/** The rules that make may edges, as the language tools name them (MayEdgeRule in languages/contract.ts). */
export type { MayEdgeRule };

/**
 * The layers table: one row per layer, with the strategy it was asked to be built by, why a language
 * fell back to name-based resolution (`strategy_note`, every part of the note), and the parts of that
 * note the user can act on (`actionable_note`, NoteKind in build.ts).
 */
const LAYERS_TABLE = `
CREATE TABLE IF NOT EXISTS layers (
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
  strategy   TEXT NOT NULL DEFAULT '${NAME_BASED}',
  strategy_note TEXT,
  built_with TEXT,
  actionable_note TEXT
);
`;

const SCHEMA = `
${LAYERS_TABLE}
CREATE TABLE IF NOT EXISTS dirs (
  layer          TEXT NOT NULL,
  path           TEXT NOT NULL,
  parent         TEXT,
  depth          INTEGER NOT NULL,
  summary        TEXT NOT NULL DEFAULT '',
  summary_source TEXT NOT NULL DEFAULT 'none',
  file_count     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (layer, path)
);
CREATE TABLE IF NOT EXISTS files (
  layer          TEXT NOT NULL,
  path           TEXT NOT NULL,
  dir            TEXT NOT NULL,
  lang           TEXT,
  blob           TEXT NOT NULL,
  size           INTEGER NOT NULL,
  lane           TEXT NOT NULL,
  summary        TEXT NOT NULL DEFAULT '',
  summary_source TEXT NOT NULL DEFAULT 'none',
  parse_error    TEXT,
  language       TEXT,
  language_type  TEXT,
  PRIMARY KEY (layer, path)
);
CREATE INDEX IF NOT EXISTS files_dir ON files(layer, dir);
CREATE TABLE IF NOT EXISTS symbols (
  id             INTEGER PRIMARY KEY,
  layer          TEXT NOT NULL,
  path           TEXT NOT NULL,
  kind           TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  name           TEXT NOT NULL,
  signature      TEXT NOT NULL DEFAULT '',
  doc            TEXT NOT NULL DEFAULT '',
  start_line     INTEGER,
  end_line       INTEGER,
  exported       INTEGER NOT NULL DEFAULT 0,
  parent_id      INTEGER,
  unnamed        INTEGER NOT NULL DEFAULT 0,
  named_id       INTEGER,
  lang           TEXT NOT NULL DEFAULT '',
  makes_objects  INTEGER NOT NULL DEFAULT 0,
  constructs     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS symbols_name ON symbols(layer, name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS symbols_qualified ON symbols(layer, qualified_name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS symbols_path ON symbols(layer, path);
CREATE INDEX IF NOT EXISTS symbols_parent ON symbols(parent_id);
CREATE INDEX IF NOT EXISTS symbols_named ON symbols(named_id);
${EDGES_TABLE}
${MAY_EDGES_TABLE}
${SHAPE_TABLES}
CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(symbol_id UNINDEXED, layer UNINDEXED, terms, doc, signature);
CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(layer UNINDEXED, path UNINDEXED, terms, summary);
CREATE VIRTUAL TABLE IF NOT EXISTS dirs_fts USING fts5(layer UNINDEXED, path UNINDEXED, terms, summary);
CREATE TABLE IF NOT EXISTS parsed (
  blob       TEXT NOT NULL,
  lang       TEXT NOT NULL,
  extractor  INTEGER NOT NULL,
  extraction TEXT,
  error      TEXT,
  PRIMARY KEY (blob, lang, extractor)
);
CREATE TABLE IF NOT EXISTS concepts (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,
  kind          TEXT NOT NULL CHECK (kind IN ('flow', 'rule')),
  body          TEXT NOT NULL,
  design_page   TEXT,
  status        TEXT NOT NULL CHECK (status IN ('verified', 'broken')),
  status_reason TEXT,
  checked_at    TEXT,
  checked_sha   TEXT,
  created_by    TEXT NOT NULL,
  updated_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS concept_anchors (
  concept_id     TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
  ordinal        INTEGER NOT NULL,
  path           TEXT NOT NULL,
  qualified_name TEXT NOT NULL DEFAULT '',
  present        INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (concept_id, ordinal)
);
CREATE TABLE IF NOT EXISTS areas (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,
  purpose       TEXT NOT NULL,
  parent_id     TEXT REFERENCES areas(id) ON DELETE SET NULL,
  include       TEXT NOT NULL,
  exclude       TEXT NOT NULL,
  builtin       INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL CHECK (status IN ('ok', 'broken', 'review')),
  status_reason TEXT,
  file_count    INTEGER NOT NULL DEFAULT 0,
  written_count INTEGER NOT NULL DEFAULT 0,
  checked_sha   TEXT,
  created_by    TEXT NOT NULL,
  updated_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS area_placements (
  area_id        TEXT NOT NULL REFERENCES areas(id) ON DELETE CASCADE,
  ordinal        INTEGER NOT NULL,
  path           TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  present        INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (area_id, ordinal)
);
CREATE TABLE IF NOT EXISTS databases (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  purpose    TEXT NOT NULL,
  include    TEXT NOT NULL,
  exclude    TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS misses (
  id     INTEGER PRIMARY KEY,
  at     TEXT NOT NULL,
  lookup TEXT NOT NULL,
  query  TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  actor  TEXT NOT NULL
);
`;

/**
 * Schema 10 stores the node labels as one set for every language (CODE_GRAPH.md, "Node
 * labels"; trustmybot/tmb#314). The kinds a graph stored before it, each rewritten to the kind of
 * the set it now is: a file's own row, a class, an interface, a global variable and a shell function.
 * Every layer was built by an older extractor, so the next read rebuilds it; until then its rows
 * answer in the new kinds.
 */
const KINDS_BEFORE_SCHEMA_10: Readonly<Record<string, NodeLabel>> = {
  module: NODE_LABELS.file,
  class: NODE_LABELS.type,
  interface: NODE_LABELS.type,
  const: NODE_LABELS.globalVariable,
  sh_function: NODE_LABELS.function,
};
const SCHEMA_9_TO_10 = Object.entries(KINDS_BEFORE_SCHEMA_10).map(([before, now]) => `UPDATE symbols SET kind = '${now}' WHERE kind = '${before}'`);

/**
 * Schema 12 stores an SQL trigger as a function, and records a node's own language when it differs
 * from its file's, '' when it does not (CODE_GRAPH.md, "Data sources"; trustmybot/tmb#397). A trigger
 * stored before it, under a kind of its own, is rewritten: it names SQL when its file is in another
 * language, as one in a string of code is. Every other row is in its file's language. Every layer
 * was built by an older extractor, so the next read rebuilds it; until then its triggers answer as
 * functions.
 */
const TRIGGER_KIND_BEFORE_SCHEMA_12 = "sql_trigger";
const TRIGGER_LANGUAGE = "sql";
const SCHEMA_11_TO_12_COLUMN = "ALTER TABLE symbols ADD COLUMN lang TEXT NOT NULL DEFAULT ''";
const SCHEMA_11_TO_12 = [
  `UPDATE symbols SET lang = '${TRIGGER_LANGUAGE}' WHERE kind = '${TRIGGER_KIND_BEFORE_SCHEMA_12}' AND NOT EXISTS
     (SELECT 1 FROM files f WHERE f.layer = symbols.layer AND f.path = symbols.path AND f.lang = '${TRIGGER_LANGUAGE}')`,
  `UPDATE symbols SET kind = '${NODE_LABELS.function}' WHERE kind = '${TRIGGER_KIND_BEFORE_SCHEMA_12}'`,
];

/**
 * Schema 15 renames the resolution strategy's stored names to the industry's terms: the edges'
 * column `way` becomes `strategy`, the layers' `links` and `links_note` become `strategy` and
 * `strategy_note`, and the values 'built-in' and 'language-tool' become 'name-based' and
 * 'type-based'. SQLite cannot change a CHECK constraint or a default in place, so both tables are
 * made again and their rows copied over, each strategy rewritten.
 */
const STRATEGIES_BEFORE_SCHEMA_15: Readonly<Record<string, ResolutionStrategy>> = { "built-in": "name-based", "language-tool": "type-based" };
const STRATEGIES_SQL_BEFORE_15 = Object.keys(STRATEGIES_BEFORE_SCHEMA_15).map((w) => `'${w}'`).join(", ");
const strategyBefore15 = (column: string): string =>
  `CASE ${column} ${Object.entries(STRATEGIES_BEFORE_SCHEMA_15).map(([before, now]) => `WHEN '${before}' THEN '${now}'`).join(" ")} ELSE ${column} END`;
const SCHEMA_14_TO_15_EDGES = [
  "DROP INDEX IF EXISTS edges_src",
  "DROP INDEX IF EXISTS edges_dst",
  "DROP INDEX IF EXISTS edges_name",
  "ALTER TABLE edges RENAME TO edges_before_15",
  EDGES_TABLE,
  `INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, strategy)
     SELECT layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, ${strategyBefore15("way")} FROM edges_before_15`,
  "DROP TABLE edges_before_15",
];
const SCHEMA_14_TO_15_LAYERS = [
  "ALTER TABLE layers RENAME TO layers_before_15",
  LAYERS_TABLE,
  `INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved, unresolved_imports, functions, not_parsed, not_read, strategy, strategy_note, built_with)
     SELECT layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved, unresolved_imports, functions, not_parsed, not_read, ${strategyBefore15("links")}, links_note, built_with FROM layers_before_15`,
  "DROP TABLE layers_before_15",
];

/**
 * Schema 14 renames stored values to the industry's standard terms: a call's state 'linked', 'outside' and 'not_known' becomes 'resolved', 'external' and
 * 'unresolved', and the node label 'file_level_data' becomes 'global_variable'. SQLite cannot
 * change a CHECK constraint in place, so the edges table is made again under the new constraint and
 * its rows copied over, each state rewritten.
 */
const CALL_STATES_BEFORE_SCHEMA_14: Readonly<Record<string, CallState>> = { linked: "resolved", outside: "external", not_known: "unresolved" };
const GLOBAL_VARIABLE_KIND_BEFORE_SCHEMA_14 = "file_level_data";
const EDGE_COLUMNS_14 = "layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, way";
/** The edges table as schema 14 made it, its provenance column and values as they were then (renamed by schema 15). */
const EDGES_TABLE_14 = `
CREATE TABLE IF NOT EXISTS edges (
  layer      TEXT NOT NULL,
  src_id     INTEGER NOT NULL,
  dst_id     INTEGER,
  dst_name   TEXT NOT NULL,
  kind       TEXT NOT NULL,
  resolution TEXT NOT NULL CHECK (resolution IN ('exact', 'name', 'unresolved')),
  line       INTEGER,
  pos        INTEGER,
  hint       TEXT,
  call_state TEXT CHECK (call_state IN (${CALL_STATES_SQL})),
  way        TEXT CHECK (way IN (${STRATEGIES_SQL_BEFORE_15}))
);
CREATE INDEX IF NOT EXISTS edges_src ON edges(src_id);
CREATE INDEX IF NOT EXISTS edges_dst ON edges(dst_id);
CREATE INDEX IF NOT EXISTS edges_name ON edges(layer, dst_name);
`;
const SCHEMA_13_TO_14_EDGES = [
  "DROP INDEX IF EXISTS edges_src",
  "DROP INDEX IF EXISTS edges_dst",
  "DROP INDEX IF EXISTS edges_name",
  "ALTER TABLE edges RENAME TO edges_before_14",
  EDGES_TABLE_14,
  `INSERT INTO edges (${EDGE_COLUMNS_14}) SELECT layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint,
     CASE call_state ${Object.entries(CALL_STATES_BEFORE_SCHEMA_14).map(([before, now]) => `WHEN '${before}' THEN '${now}'`).join(" ")} ELSE call_state END, way
     FROM edges_before_14`,
  "DROP TABLE edges_before_14",
];
const SCHEMA_13_TO_14_SYMBOLS = [`UPDATE symbols SET kind = '${NODE_LABELS.globalVariable}' WHERE kind = '${GLOBAL_VARIABLE_KIND_BEFORE_SCHEMA_14}'`];

/**
 * Schema 13 records, for a tool code-graph builds a helper for, the helper a type-based layer was built with:
 * its key, its source and the tool that built it (trustmybot/tmb#394). A record made before it
 * names no helper, so it is dropped: the layer is stale and the next read rebuilds it, as for 11.
 */
const SCHEMA_12_TO_13 = ["UPDATE layers SET built_with = NULL"];

/**
 * Schema 11 records, for each tool a type-based layer was built with, whose copy it was and where it is
 * (trustmybot/tmb#392). A record made before it names no copy, so it is dropped: the layer is stale
 * and the next read rebuilds it, as one built before schema 9.
 */
const SCHEMA_10_TO_11 = ["UPDATE layers SET built_with = NULL"];

/**
 * Schema 9 records what each type-based layer was built with: each checker's version and the
 * installed packages it read (trustmybot/tmb#325). A type-based layer built before it records
 * nothing, so it is stale and the next read rebuilds it; a layer built by name-based resolution
 * rests on neither.
 */
const SCHEMA_8_TO_9 = ["ALTER TABLE layers ADD COLUMN built_with TEXT"];

/**
 * Schema 8 records each call's position in its file, so two calls of one name on one line are told
 * apart (trustmybot/tmb#323): the offset where the name it calls is written, else where it starts.
 * Layers built before it are rebuilt by the newer extractor.
 */
const SCHEMA_7_TO_8 = ["ALTER TABLE edges ADD COLUMN pos INTEGER"];

/**
 * Schema 7 records each edge's provenance, the resolution strategy that made it or gave its call a
 * state, and the strategy each layer was asked to be built by, with why a language was resolved by
 * name instead (trustmybot/tmb#311). Layers built before it are rebuilt by the newer extractor. A
 * layer that names no strategy was built by name-based resolution, the only one there was, whatever
 * the default is now.
 */
const SCHEMA_6_TO_7 = [
  `ALTER TABLE edges ADD COLUMN way TEXT CHECK (way IN (${STRATEGIES_SQL_BEFORE_15}))`,
  "ALTER TABLE layers ADD COLUMN links TEXT NOT NULL DEFAULT 'built-in'",
  "ALTER TABLE layers ADD COLUMN links_note TEXT",
];

/**
 * Schema 6 records the state of each call written in a function, in the values of its time
 * (rewritten by schema 14); null on any other reference (trustmybot/tmb#252). Layers built before
 * it are rebuilt by the newer extractor.
 */
const SCHEMA_5_TO_6 = ["ALTER TABLE edges ADD COLUMN call_state TEXT CHECK (call_state IN ('linked', 'outside', 'not_known'))"];

/** Schema 5 counts what the graph does not read: unread languages and files left out by rule (trustmybot/tmb#234). */
const SCHEMA_4_TO_5 = ["ALTER TABLE layers ADD COLUMN not_read TEXT NOT NULL DEFAULT '{}'"];

/** Schema 3 counts the imports of the repo's own code that resolve to no file (trustmybot/tmb#147). */
const SCHEMA_2_TO_3 = ["ALTER TABLE layers ADD COLUMN unresolved_imports INTEGER NOT NULL DEFAULT 0"];

const SCHEMA_1_TO_2 = [
  "ALTER TABLE layers ADD COLUMN functions INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE layers ADD COLUMN not_parsed INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE symbols ADD COLUMN parent_id INTEGER",
  "ALTER TABLE symbols ADD COLUMN unnamed INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE symbols ADD COLUMN named_id INTEGER",
];

/** In a workspace, each repo's graph lives in this folder of the shared record folder, by the repo's name. */
export const REPO_GRAPHS_DIR = "graphs";

/**
 * Schema 16 follows the rename of the code graph's tools to the code_graph_ prefix. A miss names
 * the lookup that missed by its tool's name, so each miss stored before it, under a name of the
 * graph_ family, is rewritten to that name with the prefix.
 */
const SCHEMA_15_TO_16 = [`UPDATE misses SET lookup = 'code_' || lookup WHERE lookup LIKE 'graph\\_%' ESCAPE '\\'`];

/**
 * Schema 17 lets a concept name its design page, a doc of the repo as `path` or `path#heading`
 * (CODE_GRAPH.md, "Concepts"; trustmybot/tmb#471). A concept written before it names none.
 */
const SCHEMA_16_TO_17 = ["ALTER TABLE concepts ADD COLUMN design_page TEXT"];

/**
 * Schema 18 stores each file's language as Linguist names it, and that language's type
 * (CODE_GRAPH.md, "What is not read, and a file's language"; trustmybot/tmb#389). A file stored
 * before it has neither. Every layer is marked as built by an older extractor, so the next read
 * rebuilds it, and fills both, even at a commit it holds already.
 */
const SCHEMA_17_TO_18_COLUMNS = ["ALTER TABLE files ADD COLUMN language TEXT", "ALTER TABLE files ADD COLUMN language_type TEXT"];
const SCHEMA_17_TO_18 = ["UPDATE layers SET extractor = 0"];

/**
 * Schema 19 stores may edges in a table of their own, `may_edges` (CODE_GRAPH.md, "Edges on proof"),
 * which the schema makes. A layer built before it holds none, so every layer is marked as built by
 * an older extractor and the next read rebuilds it.
 */
const SCHEMA_18_TO_19 = ["UPDATE layers SET extractor = 0"];

/**
 * Schema 21 stores what statements state about a table's shape, in tables of their own,
 * `table_shapes`, `shape_columns` and `shape_foreign_keys` (CODE_GRAPH.md, "A database's
 * entity-relationship diagram"), which the schema makes. A layer built before it holds none, so every
 * layer is marked as built by an older extractor and the next read rebuilds it.
 */
const SCHEMA_20_TO_21 = ["UPDATE layers SET extractor = 0"];

/*
 * Schema 22 lets the planner name a project's SQL databases and say by path patterns where each one's
 * creating statements are written, in a table of their own, `databases` (CODE_GRAPH.md, "A database's
 * entity-relationship diagram"), which the schema makes. A graph written before it names none, and no
 * layer needs a rebuild, so no statement runs.
 */

/*
 * Schema 23 writes each file's lane from the "tests" area, its patterns included, not from the test
 * rule alone. A layer built before it holds a stale lane only when "tests" has patterns of its own,
 * so then every layer is marked as built by an older extractor and the next read rebuilds it.
 */
const SCHEMA_22_TO_23 = ["UPDATE layers SET extractor = 0 WHERE EXISTS (SELECT 1 FROM areas WHERE builtin = 1 AND (include <> '[]' OR exclude <> '[]'))"];

/**
 * Schema 24 records why an unresolved call has no target, in the edges' column `reason`
 * (CODE_GRAPH.md, "The three states of a call site"). A layer built before it holds none, which would
 * read as "not stated" for every call: it was built by an extractor older than the one that fills the
 * column (EXTRACTOR_VERSION in build.ts, raised with it), so the next read rebuilds it, and the step
 * only adds the column.
 */
const SCHEMA_23_TO_24_COLUMN = `ALTER TABLE edges ADD COLUMN reason TEXT CHECK (reason IN (${REASONS_SQL}))`;

/**
 * Schema 25 adds the reason `outside-produced` (UNRESOLVED_REASONS in languages/contract.ts). SQLite
 * cannot change a CHECK constraint in place, so an edges table of schema 24 is made again under the
 * new constraint and its rows copied over unchanged, as for schema 15. A graph older than 24 gets the
 * column, or the table, under the new constraint already. Its layers were built by an extractor older
 * than the one that states the reason (EXTRACTOR_VERSION in build.ts, raised with it), so the next
 * read rebuilds them.
 */
const EDGE_COLUMNS_24 = "layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, strategy, reason";
const SCHEMA_24_TO_25_EDGES = [
  "DROP INDEX IF EXISTS edges_src",
  "DROP INDEX IF EXISTS edges_dst",
  "DROP INDEX IF EXISTS edges_name",
  "ALTER TABLE edges RENAME TO edges_before_25",
  EDGES_TABLE,
  `INSERT INTO edges (${EDGE_COLUMNS_24}) SELECT ${EDGE_COLUMNS_24} FROM edges_before_25`,
  "DROP TABLE edges_before_25",
];

/**
 * Schema 26 stores, beside a layer's note, the parts of it the user can act on, in the layers' column
 * `actionable_note` (CODE_GRAPH.md, "Where a language's tool comes from"). A layer built before it
 * holds none, which would read as nothing to act on: every layer is marked as built by an older
 * extractor, so the next read rebuilds it and fills the column, even at a commit it holds already.
 */
const SCHEMA_25_TO_26_COLUMN = "ALTER TABLE layers ADD COLUMN actionable_note TEXT";
const SCHEMA_25_TO_26 = ["UPDATE layers SET extractor = 0"];

/**
 * Schema 27 indexes the words of each symbol's signature, in the column `signature` of symbols_fts
 * (CODE_GRAPH.md, "`find` lists exact matches first"). An FTS5 table cannot gain a column, so the
 * table is dropped before the schema makes it again, empty, and every layer is marked as built by an
 * older extractor, so the next read rebuilds it and fills the table.
 */
const SCHEMA_26_TO_27_DROP = "DROP TABLE IF EXISTS symbols_fts";
const SCHEMA_26_TO_27 = ["UPDATE layers SET extractor = 0"];

/**
 * Schema 28 stores what each language's own declaration says of a symbol, in the symbols' columns
 * `makes_objects`, 1 on a class (ExtractedSymbol.makesObjects), and `constructs`, 1 on a class's
 * constructor (ExtractedSymbol.constructs), which the dead-code listing judges by. A layer built
 * before it holds 0 in both, which would read as no class and no constructor: every layer is marked as
 * built by an older extractor, which the dead-code listing refuses, and a build (`code-graph index`)
 * rebuilds it and fills the columns.
 */
const SCHEMA_27_TO_28_COLUMNS = ["ALTER TABLE symbols ADD COLUMN makes_objects INTEGER NOT NULL DEFAULT 0", "ALTER TABLE symbols ADD COLUMN constructs INTEGER NOT NULL DEFAULT 0"];
const SCHEMA_27_TO_28 = ["UPDATE layers SET extractor = 0"];

/*
 * Schema 20 lets an area place functions and classes by name, in a table of their own,
 * `area_placements` (CODE_GRAPH.md, "Areas"; trustmybot/tmb#308), which the schema makes. An area
 * written before it places none, and no layer needs a rebuild, so no statement runs.
 */

/**
 * Where a program that embeds the package keeps its graph files, and the name it writes and
 * speaks as: the data folder inside the project folder (DATA_DIR_NAME unless given), and the
 * program's name (PROGRAM_NAME unless given).
 */
export type GraphFiles = { dataDir?: string; program?: string };

/** The graph file of the project folder (repo null), or of one repo of a workspace, in the data folder `dataDir`. */
export function graphDbPath(projectDir: string, repo: string | null = null, dataDir: string = DATA_DIR_NAME): string {
  if (repo === null) return path.join(projectDir, dataDir, GRAPH_FILE_NAME);
  return `${path.join(projectDir, dataDir, REPO_GRAPHS_DIR, ...repo.split("/"))}.db`;
}

/** Why the program does not read the graph file `file` of schema `version`, one a newer program made: what to say, whoever finds it. */
export function newerGraphRefusal(file: string, version: number, program: string = PROGRAM_NAME): string {
  return `the code graph at ${file} was made by a newer ${program} (schema ${version}); update ${program}`;
}

/** Opens a graph file, the project's or a repo's, making it and its tables when missing. Refuses one a newer program made. */
export function openGraphDb(projectDir: string, repo: string | null = null, files: GraphFiles = {}): Database {
  const file = graphDbPath(projectDir, repo, files.dataDir);
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file, { create: true, strict: true });
  try {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA foreign_keys = ON");
    const { user_version: version } = db.query("PRAGMA user_version").get() as { user_version: number };
    if (version > GRAPH_SCHEMA_VERSION) {
      throw new Error(newerGraphRefusal(file, version, files.program));
    }
    if (version < GRAPH_SCHEMA_VERSION) {
      db.transaction(() => {
        // Schema 1 lacked each symbol's container and the counts of functions and of files not
        // parsed. Its layers were built by an older extractor, so the next read rebuilds them.
        if (version === 1) for (const statement of SCHEMA_1_TO_2) db.run(statement);
        if (version >= 1 && version <= 2) for (const statement of SCHEMA_2_TO_3) db.run(statement);
        const hasNotRead = (db.query("SELECT 1 FROM pragma_table_info('layers') WHERE name = 'not_read'").get() ?? null) !== null;
        if (version >= 1 && version <= 4 && !hasNotRead) for (const statement of SCHEMA_4_TO_5) db.run(statement);
        const hasCallState = (db.query("SELECT 1 FROM pragma_table_info('edges') WHERE name = 'call_state'").get() ?? null) !== null;
        if (version >= 1 && version <= 5 && !hasCallState) for (const statement of SCHEMA_5_TO_6) db.run(statement);
        const hasWay = (db.query("SELECT 1 FROM pragma_table_info('edges') WHERE name = 'way'").get() ?? null) !== null;
        if (version >= 1 && version <= 6 && !hasWay) for (const statement of SCHEMA_6_TO_7) db.run(statement);
        const hasPos = (db.query("SELECT 1 FROM pragma_table_info('edges') WHERE name = 'pos'").get() ?? null) !== null;
        if (version >= 1 && version <= 7 && !hasPos) for (const statement of SCHEMA_7_TO_8) db.run(statement);
        const hasBuiltWith = (db.query("SELECT 1 FROM pragma_table_info('layers') WHERE name = 'built_with'").get() ?? null) !== null;
        if (version >= 1 && version <= 8 && !hasBuiltWith) for (const statement of SCHEMA_8_TO_9) db.run(statement);
        if (version >= 1 && version <= 26) db.run(SCHEMA_26_TO_27_DROP);
        db.run(SCHEMA);
        // After the tables are made: a graph of schema 1 to 9 may hold no symbols table yet.
        if (version >= 1 && version <= 9) for (const statement of SCHEMA_9_TO_10) db.run(statement);
        if (version >= 1 && version <= 10) for (const statement of SCHEMA_10_TO_11) db.run(statement);
        // After the tables are made, as the step before: the symbols table may be new, and so hold the column.
        const hasLang = (db.query("SELECT 1 FROM pragma_table_info('symbols') WHERE name = 'lang'").get() ?? null) !== null;
        if (version >= 1 && version <= 11 && !hasLang) db.run(SCHEMA_11_TO_12_COLUMN);
        if (version >= 1 && version <= 11) for (const statement of SCHEMA_11_TO_12) db.run(statement);
        if (version >= 1 && version <= 12) for (const statement of SCHEMA_12_TO_13) db.run(statement);
        // The edges and layers tables are made again only when they still hold the old columns: a
        // table the schema above has just made is already in the newest shape.
        const edgesHoldWay = (): boolean => (db.query("SELECT 1 FROM pragma_table_info('edges') WHERE name = 'way'").get() ?? null) !== null;
        if (version >= 1 && version <= 13 && edgesHoldWay()) for (const statement of SCHEMA_13_TO_14_EDGES) db.run(statement);
        if (version >= 1 && version <= 13) for (const statement of SCHEMA_13_TO_14_SYMBOLS) db.run(statement);
        if (version >= 1 && version <= 14 && edgesHoldWay()) for (const statement of SCHEMA_14_TO_15_EDGES) db.run(statement);
        const layersHoldLinks = (db.query("SELECT 1 FROM pragma_table_info('layers') WHERE name = 'links'").get() ?? null) !== null;
        if (version >= 1 && version <= 14 && layersHoldLinks) for (const statement of SCHEMA_14_TO_15_LAYERS) db.run(statement);
        if (version >= 1 && version <= 15) for (const statement of SCHEMA_15_TO_16) db.run(statement);
        // After the tables are made, as for schema 12: a concepts table the schema has just made holds the column.
        const hasDesignPage = (db.query("SELECT 1 FROM pragma_table_info('concepts') WHERE name = 'design_page'").get() ?? null) !== null;
        if (version >= 1 && version <= 16 && !hasDesignPage) for (const statement of SCHEMA_16_TO_17) db.run(statement);
        // After the tables are made, as for schema 12: a files table the schema has just made holds the columns.
        const hasLanguage = (db.query("SELECT 1 FROM pragma_table_info('files') WHERE name = 'language'").get() ?? null) !== null;
        if (version >= 1 && version <= 17 && !hasLanguage) for (const statement of SCHEMA_17_TO_18_COLUMNS) db.run(statement);
        if (version >= 1 && version <= 17) for (const statement of SCHEMA_17_TO_18) db.run(statement);
        if (version >= 1 && version <= 18) for (const statement of SCHEMA_18_TO_19) db.run(statement);
        if (version >= 1 && version <= 20) for (const statement of SCHEMA_20_TO_21) db.run(statement);
        if (version >= 1 && version <= 22) for (const statement of SCHEMA_22_TO_23) db.run(statement);
        // After the tables are made, as for schema 12: an edges table the schema, or a step above, has just made holds the column.
        const hasReason = (db.query("SELECT 1 FROM pragma_table_info('edges') WHERE name = 'reason'").get() ?? null) !== null;
        if (version >= 1 && version <= 23 && !hasReason) db.run(SCHEMA_23_TO_24_COLUMN);
        if (version === 24) for (const statement of SCHEMA_24_TO_25_EDGES) db.run(statement);
        // After the tables are made, as for schema 12: a layers table the schema, or a step above, has just made holds the column.
        const hasActionableNote = (db.query("SELECT 1 FROM pragma_table_info('layers') WHERE name = 'actionable_note'").get() ?? null) !== null;
        if (version >= 1 && version <= 25 && !hasActionableNote) db.run(SCHEMA_25_TO_26_COLUMN);
        if (version >= 1 && version <= 25) for (const statement of SCHEMA_25_TO_26) db.run(statement);
        if (version >= 1 && version <= 26) for (const statement of SCHEMA_26_TO_27) db.run(statement);
        // After the tables are made, as for schema 12: a symbols table the schema has just made holds the columns.
        const hasMakesObjects = (db.query("SELECT 1 FROM pragma_table_info('symbols') WHERE name = 'makes_objects'").get() ?? null) !== null;
        if (version >= 1 && version <= 27 && !hasMakesObjects) for (const statement of SCHEMA_27_TO_28_COLUMNS) db.run(statement);
        if (version >= 1 && version <= 27) for (const statement of SCHEMA_27_TO_28) db.run(statement);
        ensureTestsArea(db, files.program);
        db.run(`PRAGMA user_version = ${GRAPH_SCHEMA_VERSION}`);
      }).immediate();
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Opens an existing graph file, the project's or a repo's, for reading only: it never makes the file,
 * never changes its journal mode and never upgrades its schema, and waits at most
 * READ_ONLY_BUSY_TIMEOUT_MS on a lock. Refuses a missing file, one that is not a readable database,
 * and one of another schema version, older or newer, which the next ordinary open upgrades or refuses.
 *
 * The connection is read-write without create, made query-only, not a SQLite read-only one: a read-only
 * connection cannot open a WAL database whose -wal and -shm files are absent, as SQLite leaves it after
 * the last connection closes unless persistent WAL is on, and these may be created beside the file.
 */
export function openGraphDbReadOnly(projectDir: string, repo: string | null = null, files: GraphFiles = {}): Database {
  return openGraphFileReadOnly(graphDbPath(projectDir, repo, files.dataDir), files.program);
}

/** Opens the graph file at `file`, wherever it lies, for reading only, as openGraphDbReadOnly does. */
export function openGraphFileReadOnly(file: string, program: string = PROGRAM_NAME): Database {
  if (!existsSync(file)) throw new Error(`no code graph at ${file}`);
  const db = new Database(file, { readwrite: true, create: false, strict: true });
  try {
    db.run("PRAGMA query_only = ON");
    db.run(`PRAGMA busy_timeout = ${READ_ONLY_BUSY_TIMEOUT_MS}`);
    const { user_version: version } = db.query("PRAGMA user_version").get() as { user_version: number };
    if (version !== GRAPH_SCHEMA_VERSION) {
      throw new Error(`the code graph at ${file} has schema ${version}, not ${GRAPH_SCHEMA_VERSION}; an ordinary open upgrades an older one, and a newer one needs a newer ${program}`);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Makes the built-in "tests" area when the graph has none yet, written as the program `program`: every graph has it from the start. */
export function ensureTestsArea(db: Database, program: string = PROGRAM_NAME): void {
  if (db.query("SELECT 1 FROM areas WHERE name = ?").get(TESTS_AREA) !== null) return;
  const now = new Date().toISOString();
  db.run(
    "INSERT INTO areas (id, name, purpose, parent_id, include, exclude, builtin, status, file_count, written_count, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, NULL, '[]', '[]', 1, 'ok', 0, 0, ?, ?, ?, ?)",
    [newId(), TESTS_AREA, TESTS_PURPOSE, JSON.stringify(program), JSON.stringify(program), now, now],
  );
}

/** Removes every row of one layer. */
export function dropLayer(db: Database, layer: string): void {
  db.run("DELETE FROM edges WHERE layer = ?", [layer]);
  db.run("DELETE FROM may_edges WHERE layer = ?", [layer]);
  db.run("DELETE FROM table_shapes WHERE layer = ?", [layer]);
  db.run("DELETE FROM shape_columns WHERE layer = ?", [layer]);
  db.run("DELETE FROM shape_foreign_keys WHERE layer = ?", [layer]);
  db.run("DELETE FROM symbols WHERE layer = ?", [layer]);
  db.run("DELETE FROM symbols_fts WHERE layer = ?", [layer]);
  db.run("DELETE FROM files WHERE layer = ?", [layer]);
  db.run("DELETE FROM files_fts WHERE layer = ?", [layer]);
  db.run("DELETE FROM dirs WHERE layer = ?", [layer]);
  db.run("DELETE FROM dirs_fts WHERE layer = ?", [layer]);
  db.run("DELETE FROM layers WHERE layer = ?", [layer]);
}

export type LayerRow = {
  layer: string;
  commit_sha: string;
  extractor: number;
  built_at: string;
  files: number;
  symbols: number;
  edges: number;
  unresolved: number;
  unresolved_imports: number;
  functions: number;
  not_parsed: number;
  not_read: string;
  /** The resolution strategy the layer was asked to be built by. */
  strategy: string;
  /** Why a language of the layer was resolved by name although type-based resolution was asked for, as layerNoteColumn writes it; null when none was. Read it with layerNoteParts or layerNoteText. */
  strategy_note: string | null;
  /** What a type-based layer was built with (BuiltWithRecord in build.ts, as JSON); null for one built by name-based resolution, or before it was recorded. */
  built_with: string | null;
  /** The parts of `strategy_note` the user can act on (NoteKind "actionable" in build.ts), as layerNoteColumn writes them; null when none is. */
  actionable_note: string | null;
};

/**
 * A layer's note column as a build writes it: its parts, in order, as a JSON array of strings, so a
 * reader gets each part back whole whatever it holds, "; " included; null when there is none.
 */
export function layerNoteColumn(parts: readonly string[]): string | null {
  return parts.length === 0 ? null : JSON.stringify(parts);
}

/**
 * The parts of a layer's note column (`strategy_note` or `actionable_note`): the JSON array a build
 * writes, or, for a note an older build wrote as prose, the whole note as one part; it never splits prose.
 */
export function layerNoteParts(column: string | null): string[] {
  if (column === null) return [];
  return jsonNoteParts(column) ?? [column];
}

/** The parts of a note column a build wrote as a JSON array of strings; null when an older build wrote it as prose. */
function jsonNoteParts(column: string): string[] | null {
  if (!column.startsWith("[")) return null;
  try {
    const parsed: unknown = JSON.parse(column);
    if (Array.isArray(parsed) && parsed.every((part) => typeof part === "string")) return parsed;
  } catch {
    // Prose that opens with a bracket.
  }
  return null;
}

const NOTE_SEPARATOR = "; ";

/** `prose` without `part` where `part` is a whole run of its "; "-separated segments; `prose` as it is when it holds no such run. */
function withoutSegments(prose: string, part: string): string {
  if (prose === part) return "";
  if (prose.startsWith(part + NOTE_SEPARATOR)) return prose.slice(part.length + NOTE_SEPARATOR.length);
  if (prose.endsWith(NOTE_SEPARATOR + part)) return prose.slice(0, prose.length - part.length - NOTE_SEPARATOR.length);
  const inner = prose.indexOf(NOTE_SEPARATOR + part + NOTE_SEPARATOR);
  return inner === -1 ? prose : prose.slice(0, inner) + prose.slice(inner + NOTE_SEPARATOR.length + part.length);
}

/**
 * The parts of a layer's note the user cannot act on: `strategy_note` without the parts of
 * `actionable_note`. An older build wrote both columns as prose, the strategy note holding the
 * actionable one among its "; "-separated segments, so each actionable part is taken out of that prose
 * only as a whole run of segments, never by a split inside a sentence; the rest is one part.
 */
export function layerInformationalNoteParts(layer: Pick<LayerRow, "strategy_note" | "actionable_note">): string[] {
  const actionable = layerNoteParts(layer.actionable_note);
  if (layer.strategy_note === null) return [];
  const parts = jsonNoteParts(layer.strategy_note);
  if (parts !== null) return parts.filter((part) => !actionable.includes(part));
  const rest = actionable.reduce(withoutSegments, layer.strategy_note);
  return rest === "" ? [] : [rest];
}

/** A layer's note column as one line of prose, its parts joined by "; "; null when it has none. */
export function layerNoteText(column: string | null): string | null {
  const parts = layerNoteParts(column);
  return parts.length === 0 ? null : parts.join("; ");
}

export function layerRow(db: Database, layer: string): LayerRow | null {
  return db.query("SELECT * FROM layers WHERE layer = ?").get(layer) as LayerRow | null;
}
