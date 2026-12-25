//! graph.db's schema and the steps that bring an older graph to it: `SCHEMA` and the `SCHEMA_*`
//! steps. SQLite keeps each table's creating statement as written, so the text
//! of every `CREATE` here is the TypeScript's, character for character: a graph made by either half
//! has the same `sqlite_master` rows.
use rusqlite::{Connection, OptionalExtension};

/// The states of a call, as SQL values.
macro_rules! call_states_sql {
    () => {
        "'resolved', 'external', 'unresolved'"
    };
}

/// The resolution strategies, as SQL values.
macro_rules! strategies_sql {
    () => {
        "'name-based', 'type-based'"
    };
}

/// Why an unresolved call has no target (`UNRESOLVED_REASONS` in src/languages/contract.ts), as SQL values.
macro_rules! reasons_sql {
    () => {
        "'indirect', 'untyped-receiver', 'no-declaration', 'tool-error', 'ambiguous', 'outside-type-only', 'outside-produced'"
    };
}

/// The strategies' names before schema 15, as SQL values.
macro_rules! strategies_sql_before_15 {
    () => {
        "'built-in', 'language-tool'"
    };
}

/// `EDGES_TABLE`: the edges and their indexes.
macro_rules! edges_table {
    () => {
        concat!(
            "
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
  call_state TEXT CHECK (call_state IN (",
            call_states_sql!(),
            ")),
  strategy   TEXT CHECK (strategy IN (",
            strategies_sql!(),
            ")),
  reason     TEXT CHECK (reason IN (",
            reasons_sql!(),
            ")),
  type_only  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS edges_src ON edges(src_id);
CREATE INDEX IF NOT EXISTS edges_dst ON edges(dst_id);
CREATE INDEX IF NOT EXISTS edges_name ON edges(layer, dst_name);
"
        )
    };
}

/// `MAY_EDGES_TABLE`: the may edges, apart from the edges.
macro_rules! may_edges_table {
    () => {
        "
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
"
    };
}

/// `SHAPE_TABLES`: what statements state about a table's shape.
macro_rules! shape_tables {
    () => {
        "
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
"
    };
}

/// `LAYERS_TABLE`: one row per layer.
macro_rules! layers_table {
    () => {
        "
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
  strategy   TEXT NOT NULL DEFAULT 'name-based',
  strategy_note TEXT,
  built_with TEXT,
  actionable_note TEXT
);
"
    };
}

/// `SCHEMA`: every table of the graph, made when missing.
pub const SCHEMA: &str = concat!(
    "\n",
    layers_table!(),
    "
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
  constructs     INTEGER NOT NULL DEFAULT 0,
  marked_test    INTEGER NOT NULL DEFAULT 0,
  body_hash      TEXT,
  default_export INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS symbols_name ON symbols(layer, name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS symbols_qualified ON symbols(layer, qualified_name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS symbols_path ON symbols(layer, path);
CREATE INDEX IF NOT EXISTS symbols_parent ON symbols(parent_id);
CREATE INDEX IF NOT EXISTS symbols_named ON symbols(named_id);
",
    edges_table!(),
    "\n",
    may_edges_table!(),
    "\n",
    shape_tables!(),
    "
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
"
);

/// Schema 10: the node kinds stored before one set served every language, each rewritten.
const SCHEMA_9_TO_10: &[&str] = &[
    "UPDATE symbols SET kind = 'file' WHERE kind = 'module'",
    "UPDATE symbols SET kind = 'type' WHERE kind = 'class'",
    "UPDATE symbols SET kind = 'type' WHERE kind = 'interface'",
    "UPDATE symbols SET kind = 'global_variable' WHERE kind = 'const'",
    "UPDATE symbols SET kind = 'function' WHERE kind = 'sh_function'",
];

/// Schema 12: a node's own language, and an SQL trigger stored as a function.
const SCHEMA_11_TO_12_COLUMN: &str = "ALTER TABLE symbols ADD COLUMN lang TEXT NOT NULL DEFAULT ''";
const SCHEMA_11_TO_12: &[&str] = &[
    "UPDATE symbols SET lang = 'sql' WHERE kind = 'sql_trigger' AND NOT EXISTS
     (SELECT 1 FROM files f WHERE f.layer = symbols.layer AND f.path = symbols.path AND f.lang = 'sql')",
    "UPDATE symbols SET kind = 'function' WHERE kind = 'sql_trigger'",
];

/// Schema 15: the strategies' stored names in the industry's terms; edges and layers made again.
const SCHEMA_14_TO_15_EDGES: &[&str] = &[
    "DROP INDEX IF EXISTS edges_src",
    "DROP INDEX IF EXISTS edges_dst",
    "DROP INDEX IF EXISTS edges_name",
    "ALTER TABLE edges RENAME TO edges_before_15",
    edges_table!(),
    "INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, strategy)
     SELECT layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, CASE way WHEN 'built-in' THEN 'name-based' WHEN 'language-tool' THEN 'type-based' ELSE way END FROM edges_before_15",
    "DROP TABLE edges_before_15",
];
const SCHEMA_14_TO_15_LAYERS: &[&str] = &[
    "ALTER TABLE layers RENAME TO layers_before_15",
    layers_table!(),
    "INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved, unresolved_imports, functions, not_parsed, not_read, strategy, strategy_note, built_with)
     SELECT layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved, unresolved_imports, functions, not_parsed, not_read, CASE links WHEN 'built-in' THEN 'name-based' WHEN 'language-tool' THEN 'type-based' ELSE links END, links_note, built_with FROM layers_before_15",
    "DROP TABLE layers_before_15",
];

/// Schema 14: a call's states and the global variable's label in the industry's terms.
const SCHEMA_13_TO_14_EDGES: &[&str] = &[
    "DROP INDEX IF EXISTS edges_src",
    "DROP INDEX IF EXISTS edges_dst",
    "DROP INDEX IF EXISTS edges_name",
    "ALTER TABLE edges RENAME TO edges_before_14",
    // EDGES_TABLE_14: the edges table as schema 14 made it, its provenance column as it was then.
    concat!(
        "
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
  call_state TEXT CHECK (call_state IN (",
        call_states_sql!(),
        ")),
  way        TEXT CHECK (way IN (",
        strategies_sql_before_15!(),
        "))
);
CREATE INDEX IF NOT EXISTS edges_src ON edges(src_id);
CREATE INDEX IF NOT EXISTS edges_dst ON edges(dst_id);
CREATE INDEX IF NOT EXISTS edges_name ON edges(layer, dst_name);
"
    ),
    "INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, way) SELECT layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint,
     CASE call_state WHEN 'linked' THEN 'resolved' WHEN 'outside' THEN 'external' WHEN 'not_known' THEN 'unresolved' ELSE call_state END, way
     FROM edges_before_14",
    "DROP TABLE edges_before_14",
];
const SCHEMA_13_TO_14_SYMBOLS: &[&str] =
    &["UPDATE symbols SET kind = 'global_variable' WHERE kind = 'file_level_data'"];

/// Schemas 11 and 13: a type-based layer's record of what it was built with, dropped.
const SCHEMA_12_TO_13: &[&str] = &["UPDATE layers SET built_with = NULL"];
const SCHEMA_10_TO_11: &[&str] = &["UPDATE layers SET built_with = NULL"];

/// Schema 9: what each type-based layer was built with.
const SCHEMA_8_TO_9: &[&str] = &["ALTER TABLE layers ADD COLUMN built_with TEXT"];

/// Schema 8: each call's position in its file.
const SCHEMA_7_TO_8: &[&str] = &["ALTER TABLE edges ADD COLUMN pos INTEGER"];

/// Schema 7: each edge's provenance and each layer's strategy, in the names of their time.
const SCHEMA_6_TO_7: &[&str] = &[
    concat!(
        "ALTER TABLE edges ADD COLUMN way TEXT CHECK (way IN (",
        strategies_sql_before_15!(),
        "))"
    ),
    "ALTER TABLE layers ADD COLUMN links TEXT NOT NULL DEFAULT 'built-in'",
    "ALTER TABLE layers ADD COLUMN links_note TEXT",
];

/// Schema 6: the state of each call, in the values of its time.
const SCHEMA_5_TO_6: &[&str] = &[
    "ALTER TABLE edges ADD COLUMN call_state TEXT CHECK (call_state IN ('linked', 'outside', 'not_known'))",
];

/// Schema 5: what the graph does not read.
const SCHEMA_4_TO_5: &[&str] =
    &["ALTER TABLE layers ADD COLUMN not_read TEXT NOT NULL DEFAULT '{}'"];

/// Schema 3: the imports of the repo's own code that resolve to no file.
const SCHEMA_2_TO_3: &[(&str, &str, &str)] = &[(
    "layers",
    "unresolved_imports",
    "ALTER TABLE layers ADD COLUMN unresolved_imports INTEGER NOT NULL DEFAULT 0",
)];

/// Schema 2: each symbol's container, and the counts of functions and of files not parsed.
const SCHEMA_1_TO_2: &[(&str, &str, &str)] = &[
    (
        "layers",
        "functions",
        "ALTER TABLE layers ADD COLUMN functions INTEGER NOT NULL DEFAULT 0",
    ),
    (
        "layers",
        "not_parsed",
        "ALTER TABLE layers ADD COLUMN not_parsed INTEGER NOT NULL DEFAULT 0",
    ),
    (
        "symbols",
        "parent_id",
        "ALTER TABLE symbols ADD COLUMN parent_id INTEGER",
    ),
    (
        "symbols",
        "unnamed",
        "ALTER TABLE symbols ADD COLUMN unnamed INTEGER NOT NULL DEFAULT 0",
    ),
    (
        "symbols",
        "named_id",
        "ALTER TABLE symbols ADD COLUMN named_id INTEGER",
    ),
];

/// Schema 16: a miss names its lookup by the tool's code_graph_ name.
const SCHEMA_15_TO_16: &[&str] =
    &["UPDATE misses SET lookup = 'code_' || lookup WHERE lookup LIKE 'graph\\_%' ESCAPE '\\'"];

/// Schema 17: a concept's design page.
const SCHEMA_16_TO_17: &[&str] = &["ALTER TABLE concepts ADD COLUMN design_page TEXT"];

/// Schema 18: each file's Linguist language and its type.
const SCHEMA_17_TO_18_COLUMNS: &[&str] = &[
    "ALTER TABLE files ADD COLUMN language TEXT",
    "ALTER TABLE files ADD COLUMN language_type TEXT",
];

/// Every layer marked as built by an older extractor, so the next read rebuilds it: schemas 18, 19,
/// 21, 26, 27, 28, 29, 30 and 31.
const OLDER_EXTRACTOR: &[&str] = &["UPDATE layers SET extractor = 0"];

/// Schema 23: each file's lane from the "tests" area, its patterns included.
const SCHEMA_22_TO_23: &[&str] = &[
    "UPDATE layers SET extractor = 0 WHERE EXISTS (SELECT 1 FROM areas WHERE builtin = 1 AND (include <> '[]' OR exclude <> '[]'))",
];

/// Schema 24: why an unresolved call has no target.
const SCHEMA_23_TO_24_COLUMN: &str = concat!(
    "ALTER TABLE edges ADD COLUMN reason TEXT CHECK (reason IN (",
    reasons_sql!(),
    "))"
);

/// Schema 25: the reason `outside-produced`; an edges table of schema 24 made again.
const SCHEMA_24_TO_25_EDGES: &[&str] = &[
    "DROP INDEX IF EXISTS edges_src",
    "DROP INDEX IF EXISTS edges_dst",
    "DROP INDEX IF EXISTS edges_name",
    "ALTER TABLE edges RENAME TO edges_before_25",
    edges_table!(),
    "INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, strategy, reason) SELECT layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, strategy, reason FROM edges_before_25",
    "DROP TABLE edges_before_25",
];

/// Schema 26: the parts of a layer's note the user can act on.
const SCHEMA_25_TO_26_COLUMN: &str = "ALTER TABLE layers ADD COLUMN actionable_note TEXT";

/// Schema 27: the words of each symbol's signature; the FTS5 table dropped, as it cannot gain a column.
const SCHEMA_26_TO_27_DROP: &str = "DROP TABLE IF EXISTS symbols_fts";

/// Schema 28: what each language's own declaration says of a symbol.
const SCHEMA_27_TO_28_COLUMNS: &[&str] = &[
    "ALTER TABLE symbols ADD COLUMN makes_objects INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE symbols ADD COLUMN constructs INTEGER NOT NULL DEFAULT 0",
];

/// Schema 29: the symbols their own language marks as test code.
const SCHEMA_28_TO_29_COLUMN: &str =
    "ALTER TABLE symbols ADD COLUMN marked_test INTEGER NOT NULL DEFAULT 0";

/// Schema 30: the hash of each symbol's code, which equal copies share, and whether its declaration
/// is its file's default export.
const SCHEMA_29_TO_30_COLUMNS: &[&str] = &[
    "ALTER TABLE symbols ADD COLUMN body_hash TEXT",
    "ALTER TABLE symbols ADD COLUMN default_export INTEGER NOT NULL DEFAULT 0",
];

/// Schema 31: whether an import takes a type alone and loads no code.
const SCHEMA_30_TO_31_COLUMN: &str =
    "ALTER TABLE edges ADD COLUMN type_only INTEGER NOT NULL DEFAULT 0";

fn run(db: &Connection, statements: &[&str]) -> rusqlite::Result<()> {
    statements
        .iter()
        .try_for_each(|statement| db.execute_batch(statement))
}

/// Runs each `(table, column, ALTER)` whose column the table does not hold yet.
fn add_missing_columns(db: &Connection, columns: &[(&str, &str, &str)]) -> rusqlite::Result<()> {
    for (table, column, statement) in columns {
        if !has_column(db, table, column)? {
            db.execute_batch(statement)?;
        }
    }
    Ok(())
}

fn has_column(db: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2",
        [table, column],
        |_| Ok(()),
    )
    .optional()
    .map(|found| found.is_some())
}

/// Brings the graph of schema `version`, older than this build's, to it: the body of the upgrade in
/// `openGraphDb`, step for step and in the same order, from 0 (a new file) up. The caller runs it in
/// one transaction and then sets `user_version`.
pub fn upgrade(db: &Connection, version: i64) -> rusqlite::Result<()> {
    let from = |first: i64, last: i64| version >= first && version <= last;
    if version == 1 {
        add_missing_columns(db, SCHEMA_1_TO_2)?;
    }
    if from(1, 2) {
        add_missing_columns(db, SCHEMA_2_TO_3)?;
    }
    if from(1, 4) && !has_column(db, "layers", "not_read")? {
        run(db, SCHEMA_4_TO_5)?;
    }
    if from(1, 5) && !has_column(db, "edges", "call_state")? {
        run(db, SCHEMA_5_TO_6)?;
    }
    if from(1, 6) && !has_column(db, "edges", "way")? {
        run(db, SCHEMA_6_TO_7)?;
    }
    if from(1, 7) && !has_column(db, "edges", "pos")? {
        run(db, SCHEMA_7_TO_8)?;
    }
    if from(1, 8) && !has_column(db, "layers", "built_with")? {
        run(db, SCHEMA_8_TO_9)?;
    }
    if from(1, 26) {
        db.execute_batch(SCHEMA_26_TO_27_DROP)?;
    }
    db.execute_batch(SCHEMA)?;
    // After the tables are made: a graph of schema 1 to 9 may hold no symbols table yet.
    if from(1, 9) {
        run(db, SCHEMA_9_TO_10)?;
    }
    if from(1, 10) {
        run(db, SCHEMA_10_TO_11)?;
    }
    if from(1, 11) && !has_column(db, "symbols", "lang")? {
        db.execute_batch(SCHEMA_11_TO_12_COLUMN)?;
    }
    if from(1, 11) {
        run(db, SCHEMA_11_TO_12)?;
    }
    if from(1, 12) {
        run(db, SCHEMA_12_TO_13)?;
    }
    // The edges and layers tables are made again only while they hold the old columns.
    if from(1, 13) && has_column(db, "edges", "way")? {
        run(db, SCHEMA_13_TO_14_EDGES)?;
    }
    if from(1, 13) {
        run(db, SCHEMA_13_TO_14_SYMBOLS)?;
    }
    if from(1, 14) && has_column(db, "edges", "way")? {
        run(db, SCHEMA_14_TO_15_EDGES)?;
    }
    if from(1, 14) && has_column(db, "layers", "links")? {
        run(db, SCHEMA_14_TO_15_LAYERS)?;
    }
    if from(1, 15) {
        run(db, SCHEMA_15_TO_16)?;
    }
    if from(1, 16) && !has_column(db, "concepts", "design_page")? {
        run(db, SCHEMA_16_TO_17)?;
    }
    if from(1, 17) && !has_column(db, "files", "language")? {
        run(db, SCHEMA_17_TO_18_COLUMNS)?;
    }
    if from(1, 17) {
        run(db, OLDER_EXTRACTOR)?;
    }
    if from(1, 18) {
        run(db, OLDER_EXTRACTOR)?;
    }
    if from(1, 20) {
        run(db, OLDER_EXTRACTOR)?;
    }
    if from(1, 22) {
        run(db, SCHEMA_22_TO_23)?;
    }
    if from(1, 23) && !has_column(db, "edges", "reason")? {
        db.execute_batch(SCHEMA_23_TO_24_COLUMN)?;
    }
    if version == 24 {
        run(db, SCHEMA_24_TO_25_EDGES)?;
    }
    if from(1, 25) && !has_column(db, "layers", "actionable_note")? {
        db.execute_batch(SCHEMA_25_TO_26_COLUMN)?;
    }
    if from(1, 25) {
        run(db, OLDER_EXTRACTOR)?;
    }
    if from(1, 26) {
        run(db, OLDER_EXTRACTOR)?;
    }
    if from(1, 27) && !has_column(db, "symbols", "makes_objects")? {
        run(db, SCHEMA_27_TO_28_COLUMNS)?;
    }
    if from(1, 27) {
        run(db, OLDER_EXTRACTOR)?;
    }
    if from(1, 28) && !has_column(db, "symbols", "marked_test")? {
        db.execute_batch(SCHEMA_28_TO_29_COLUMN)?;
    }
    if from(1, 28) {
        run(db, OLDER_EXTRACTOR)?;
    }
    if from(1, 29) && !has_column(db, "symbols", "body_hash")? {
        run(db, SCHEMA_29_TO_30_COLUMNS)?;
    }
    if from(1, 29) {
        run(db, OLDER_EXTRACTOR)?;
    }
    if from(1, 30) && !has_column(db, "edges", "type_only")? {
        db.execute_batch(SCHEMA_30_TO_31_COLUMN)?;
    }
    if from(1, 30) {
        run(db, OLDER_EXTRACTOR)?;
    }
    Ok(())
}
