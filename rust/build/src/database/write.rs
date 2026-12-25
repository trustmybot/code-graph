//! The writers of one layer's rows, each writing for its row the row itself, and its full-text row
//! where it has one, with the same columns derived the same way. The build decides the rows and
//! their order; these write them.
use code_graph_read::split_words;
use rusqlite::{Connection, params};
use serde::Deserialize;

/// The folder of a repo file's path, "." at the top.
pub fn dir_of(path: &str) -> &str {
    match path.rfind('/') {
        Some(0) => "/",
        Some(slash) => &path[..slash],
        None => ".",
    }
}

/// The last part of a path: `basename` of node:path for a repo file's path.
fn base_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// One folder of the layer: its path ("." for the top), how many of the layer's files are in it or
/// below it, and its README's summary, empty when it has none.
#[derive(Clone, Debug, Deserialize)]
pub struct DirRow {
    pub path: String,
    pub file_count: i64,
    pub summary: String,
}

/// Writes a folder and its full-text row; its parent, depth and summary source follow from it.
pub fn write_dir(db: &Connection, layer: &str, dir: &DirRow) -> rusqlite::Result<()> {
    let top = dir.path == ".";
    let parent = if top { None } else { Some(dir_of(&dir.path)) };
    let depth = if top {
        0
    } else {
        dir.path.split('/').count() as i64
    };
    let source = if dir.summary.is_empty() {
        "none"
    } else {
        "readme"
    };
    db.prepare_cached("INSERT INTO dirs (layer, path, parent, depth, summary, summary_source, file_count) VALUES (?, ?, ?, ?, ?, ?, ?)")?
        .execute(params![layer, dir.path, parent, depth, dir.summary, source, dir.file_count])?;
    db.prepare_cached("INSERT INTO dirs_fts (layer, path, terms, summary) VALUES (?, ?, ?, ?)")?
        .execute(params![
            layer,
            dir.path,
            split_words(&dir.path),
            dir.summary
        ])?;
    Ok(())
}

/// One file of the layer, as `applyLayer` writes it: its language module (`lang`), blob and size,
/// its lane ("test" or "product"), its summary and where that came from ("header", "heading" or
/// "none"), why it was not parsed, and its Linguist language and that language's type.
#[derive(Clone, Debug, Deserialize)]
pub struct FileRow {
    pub path: String,
    pub lang: Option<String>,
    pub blob: String,
    pub size: i64,
    pub lane: String,
    pub summary: String,
    pub summary_source: String,
    pub parse_error: Option<String>,
    pub language: Option<String>,
    pub language_type: Option<String>,
}

/// Writes a file and its full-text row; its folder follows from its path.
pub fn write_file(db: &Connection, layer: &str, file: &FileRow) -> rusqlite::Result<()> {
    db.prepare_cached("INSERT INTO files (layer, path, dir, lang, blob, size, lane, summary, summary_source, parse_error, language, language_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")?
        .execute(params![
            layer,
            file.path,
            dir_of(&file.path),
            file.lang,
            file.blob,
            file.size,
            file.lane,
            file.summary,
            file.summary_source,
            file.parse_error,
            file.language,
            file.language_type
        ])?;
    let terms = format!(
        "{} {}",
        split_words(&file.path),
        split_words(base_name(&file.path))
    );
    db.prepare_cached("INSERT INTO files_fts (layer, path, terms, summary) VALUES (?, ?, ?, ?)")?
        .execute(params![layer, file.path, terms, file.summary])?;
    Ok(())
}

/// One symbol of a file, a node: `name` is its name as references use it (`shortName`), and
/// `parent_id` and `named_id` are the ids the writer gave its container and, for an unnamed
/// function, the named symbol it is written in.
#[derive(Clone, Debug, Deserialize)]
pub struct SymbolRow {
    pub path: String,
    pub kind: String,
    pub qualified_name: String,
    pub name: String,
    pub signature: String,
    pub doc: String,
    pub start_line: Option<i64>,
    pub end_line: Option<i64>,
    pub exported: i64,
    pub parent_id: Option<i64>,
    pub unnamed: bool,
    pub named_id: Option<i64>,
    pub lang: String,
    pub makes_objects: bool,
    pub constructs: bool,
    pub marked_test: bool,
    pub body_hash: Option<String>,
    pub default_export: bool,
}

/// Writes a symbol and, unless it is unnamed, its full-text row; returns its id.
pub fn write_symbol(db: &Connection, layer: &str, symbol: &SymbolRow) -> rusqlite::Result<i64> {
    db.prepare_cached("INSERT INTO symbols (layer, path, kind, qualified_name, name, signature, doc, start_line, end_line, exported, parent_id, unnamed, named_id, lang, makes_objects, constructs, marked_test, body_hash, default_export) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")?
        .execute(params![
            layer,
            symbol.path,
            symbol.kind,
            symbol.qualified_name,
            symbol.name,
            symbol.signature,
            symbol.doc,
            symbol.start_line,
            symbol.end_line,
            symbol.exported,
            symbol.parent_id,
            i64::from(symbol.unnamed),
            symbol.named_id,
            symbol.lang,
            i64::from(symbol.makes_objects),
            i64::from(symbol.constructs),
            i64::from(symbol.marked_test),
            symbol.body_hash,
            i64::from(symbol.default_export)
        ])?;
    let id = db.last_insert_rowid();
    // Unnamed functions stay out of search by name and by meaning.
    if !symbol.unnamed {
        // The search terms: the words of its name, its kind and its file's name.
        let terms = format!(
            "{} {} {}",
            split_words(&symbol.qualified_name),
            symbol.kind.replace('_', " "),
            split_words(base_name(&symbol.path))
        );
        db.prepare_cached("INSERT INTO symbols_fts (symbol_id, layer, terms, doc, signature) VALUES (?, ?, ?, ?, ?)")?
            .execute(params![id, layer, terms, symbol.doc, split_words(&symbol.signature)])?;
    }
    Ok(id)
}

/// Writes the layer's node of the data source of kind `kind` and name `name` (CODE_GRAPH.md, "Data
/// sources"), in no file and in nothing, with its full-text row; returns its id: `writeDataSources`.
pub fn write_data_source(
    db: &Connection,
    layer: &str,
    kind: &str,
    name: &str,
) -> rusqlite::Result<i64> {
    db.prepare_cached("INSERT INTO symbols (layer, path, kind, qualified_name, name, signature, doc, exported, unnamed) VALUES (?, '', 'data_source', ?, ?, ?, '', 0, 0)")?
        .execute(params![layer, name, name, kind])?;
    let id = db.last_insert_rowid();
    let terms = format!("{} {}", split_words(name), split_words(kind));
    db.prepare_cached(
        "INSERT INTO symbols_fts (symbol_id, layer, terms, doc) VALUES (?, ?, ?, '')",
    )?
    .execute(params![id, layer, terms])?;
    Ok(id)
}

/// One edge: from node `src_id` to node `dst_id`, or to none, with how it was resolved, a call's
/// state, the strategy that made it and why an unresolved call has no target.
#[derive(Clone, Debug, Deserialize)]
pub struct EdgeRow {
    pub src_id: i64,
    pub dst_id: Option<i64>,
    pub dst_name: String,
    pub kind: String,
    pub resolution: String,
    pub line: Option<i64>,
    pub pos: Option<i64>,
    pub hint: Option<String>,
    pub call_state: Option<String>,
    pub strategy: Option<String>,
    pub reason: Option<String>,
    /// Whether an import takes a type alone and loads no code.
    #[serde(default)]
    pub type_only: bool,
}

/// Writes an edge.
pub fn write_edge(db: &Connection, layer: &str, edge: &EdgeRow) -> rusqlite::Result<()> {
    db.prepare_cached("INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, strategy, reason, type_only) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")?
        .execute(params![
            layer,
            edge.src_id,
            edge.dst_id,
            edge.dst_name,
            edge.kind,
            edge.resolution,
            edge.line,
            edge.pos,
            edge.hint,
            edge.call_state,
            edge.strategy,
            edge.reason,
            i64::from(edge.type_only)
        ])?;
    Ok(())
}

/// One may edge: a target the code allows that no proof picks, from the call at `line` and `pos`,
/// with the call's number of candidates and the rule that made it.
#[derive(Clone, Debug, Deserialize)]
pub struct MayEdgeRow {
    pub src_id: i64,
    pub dst_id: i64,
    pub kind: String,
    pub line: Option<i64>,
    pub pos: Option<i64>,
    pub candidates: i64,
    pub rule: String,
}

/// Writes a may edge.
pub fn write_may_edge(db: &Connection, layer: &str, edge: &MayEdgeRow) -> rusqlite::Result<()> {
    db.prepare_cached("INSERT INTO may_edges (layer, src_id, dst_id, kind, line, pos, candidates, rule) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")?
        .execute(params![
            layer,
            edge.src_id,
            edge.dst_id,
            edge.kind,
            edge.line,
            edge.pos,
            edge.candidates,
            edge.rule
        ])?;
    Ok(())
}

/// One column a statement states of a table.
#[derive(Clone, Debug, Deserialize)]
pub struct ShapeColumn {
    pub name: String,
    #[serde(rename = "type")]
    pub column_type: String,
    pub not_null: bool,
    pub primary_key: bool,
}

/// One foreign key a statement states: its columns, and the table and columns they refer to.
#[derive(Clone, Debug, Deserialize)]
pub struct ShapeForeignKey {
    pub columns: Vec<String>,
    pub referred_table: String,
    pub referred: Vec<String>,
}

/// What one statement at `path` and `line` states of a table's shape: `op` "create" or "alter",
/// whether an alteration also drops, renames or retypes, and its columns and foreign keys in order.
#[derive(Clone, Debug, Deserialize)]
pub struct ShapeRow {
    pub path: String,
    pub line: i64,
    pub op: String,
    pub table_name: String,
    pub reshapes: bool,
    pub columns: Vec<ShapeColumn>,
    pub foreign_keys: Vec<ShapeForeignKey>,
}

/// Writes a table shape, its columns and its foreign keys: `writeShapes`. Only an alteration
/// reshapes.
pub fn write_shape(db: &Connection, layer: &str, shape: &ShapeRow) -> rusqlite::Result<i64> {
    let reshapes = i64::from(shape.op == "alter" && shape.reshapes);
    db.prepare_cached("INSERT INTO table_shapes (layer, path, line, op, table_name, reshapes) VALUES (?, ?, ?, ?, ?, ?)")?
        .execute(params![layer, shape.path, shape.line, shape.op, shape.table_name, reshapes])?;
    let id = db.last_insert_rowid();
    for (ordinal, column) in shape.columns.iter().enumerate() {
        db.prepare_cached("INSERT INTO shape_columns (shape_id, layer, ordinal, name, type, not_null, primary_key) VALUES (?, ?, ?, ?, ?, ?, ?)")?
            .execute(params![
                id,
                layer,
                ordinal as i64,
                column.name,
                column.column_type,
                i64::from(column.not_null),
                i64::from(column.primary_key)
            ])?;
    }
    for (ordinal, foreign) in shape.foreign_keys.iter().enumerate() {
        db.prepare_cached("INSERT INTO shape_foreign_keys (shape_id, layer, ordinal, columns, referred_table, referred) VALUES (?, ?, ?, ?, ?, ?)")?
            .execute(params![
                id,
                layer,
                ordinal as i64,
                serde_json::to_string(&foreign.columns).expect("strings are JSON"),
                foreign.referred_table,
                serde_json::to_string(&foreign.referred).expect("strings are JSON")
            ])?;
    }
    Ok(id)
}

/// Writes the layer's own row, its counts and notes, last of its rows.
pub fn write_layer(db: &Connection, row: &super::LayerRow) -> rusqlite::Result<()> {
    db.prepare_cached("INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved, unresolved_imports, functions, not_parsed, not_read, strategy, strategy_note, actionable_note, built_with) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")?
        .execute(params![
            row.layer,
            row.commit_sha,
            row.extractor,
            row.built_at,
            row.files,
            row.symbols,
            row.edges,
            row.unresolved,
            row.unresolved_imports,
            row.functions,
            row.not_parsed,
            row.not_read,
            row.strategy,
            row.strategy_note,
            row.actionable_note,
            row.built_with
        ])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_s_folder_is_its_parent_or_the_top() {
        assert_eq!(dir_of("a/b/c.ts"), "a/b");
        assert_eq!(dir_of("c.ts"), ".");
        assert_eq!(base_name("a/b/c.ts"), "c.ts");
        assert_eq!(base_name("c.ts"), "c.ts");
    }
}
