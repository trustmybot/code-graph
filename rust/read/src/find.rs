//! Where X lives: the search by words over symbols and files, with its helpers.
use crate::areas::{self, Area, AreaFilter, SymbolAt};
use crate::js_text::js_trim;
use crate::words::query_words;
use rusqlite::{Connection, params};
use std::collections::HashSet;

/// The most hits a search returns.
pub const FIND_MAX: i64 = 50;
/// Below this many hits for all the words, a search takes any of them: `MIN_AND_HITS`.
const MIN_AND_HITS: usize = 3;
/// The constant of reciprocal rank fusion: `RRF_K`.
const RRF_K: f64 = 60.0;

/// `NODE_LABELS.file`, `NODE_LABELS.setting` and `NODE_LABELS.selector` in src/languages/contract.ts.
pub const FILE_KIND: &str = "file";
pub const SETTING_KIND: &str = "setting";
pub const SELECTOR_KIND: &str = "selector";

/// A symbol's columns as a search reads them.
#[derive(Debug, Clone, PartialEq)]
pub struct SymbolHit {
    pub id: i64,
    pub name: String,
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub line: Option<i64>,
    pub signature: String,
    pub doc: String,
}

/// A hit of `find`, before its areas.
#[derive(Debug, Clone, PartialEq)]
pub enum Hit {
    Symbol(SymbolHit),
    File {
        path: String,
        summary: String,
        lane: String,
    },
    Dir {
        path: String,
        summary: String,
    },
}

/// A hit as `find` answers it: a symbol with its areas and lane, a file with its areas, a directory bare.
#[derive(Debug, PartialEq)]
pub enum Found {
    Symbol {
        hit: SymbolHit,
        areas: Vec<String>,
        lane: &'static str,
    },
    File {
        path: String,
        summary: String,
        lane: String,
        areas: Vec<String>,
    },
    Dir {
        path: String,
        summary: String,
    },
}

impl Hit {
    /// `hitKey`: a symbol by its file and qualified name, a file or a directory by its path.
    fn key(&self) -> String {
        match self {
            Hit::Symbol(symbol) => format!("s:{}#{}", symbol.path, symbol.qualified_name),
            Hit::File { path, .. } => format!("file:{path}"),
            Hit::Dir { path, .. } => format!("dir:{path}"),
        }
    }

    /// Where a search for `query` lists a symbol: code and a selector `query` names first, then the
    /// selectors only its words match, then the settings keys.
    fn order(&self, query: &str) -> u8 {
        match self {
            Hit::Symbol(symbol) if symbol.kind == SETTING_KIND => 2,
            Hit::Symbol(symbol) if symbol.kind == SELECTOR_KIND => {
                let named = symbol.name.eq_ignore_ascii_case(query)
                    || symbol.qualified_name.eq_ignore_ascii_case(query);
                u8::from(!named)
            }
            _ => 0,
        }
    }
}

const SYMBOL_COLUMNS: &str =
    "s.name, s.qualified_name, s.kind, s.path, s.start_line, s.signature, s.doc, s.id";

fn symbol_hit(row: &rusqlite::Row) -> rusqlite::Result<SymbolHit> {
    Ok(SymbolHit {
        name: row.get(0)?,
        qualified_name: row.get(1)?,
        kind: row.get(2)?,
        path: row.get(3)?,
        line: row.get(4)?,
        signature: row.get(5)?,
        doc: row.get(6)?,
        id: row.get(7)?,
    })
}

/// A symbol's row as the lookups read it.
#[derive(Debug, Clone, PartialEq)]
pub struct SymbolRow {
    pub id: i64,
    pub path: String,
    pub kind: String,
    pub qualified_name: String,
    pub name: String,
    pub signature: String,
    pub doc: String,
    pub start_line: Option<i64>,
    pub end_line: Option<i64>,
    pub exported: i64,
}

/// The columns of a `SymbolRow`, of the symbol aliased `s`.
pub const SYMBOL_ROW_COLUMNS: &str = "s.id, s.path, s.kind, s.qualified_name, s.name, s.signature, s.doc, s.start_line, s.end_line, s.exported";

/// A `SymbolRow` from a row read with `SYMBOL_ROW_COLUMNS` first.
pub fn symbol_row(row: &rusqlite::Row) -> rusqlite::Result<SymbolRow> {
    Ok(SymbolRow {
        id: row.get(0)?,
        path: row.get(1)?,
        kind: row.get(2)?,
        qualified_name: row.get(3)?,
        name: row.get(4)?,
        signature: row.get(5)?,
        doc: row.get(6)?,
        start_line: row.get(7)?,
        end_line: row.get(8)?,
        exported: row.get(9)?,
    })
}

impl SymbolRow {
    /// Whether the row is code, which references name: not a file, nor a node of a file that holds
    /// names and no code, a settings key or a selector.
    pub fn is_code(&self) -> bool {
        ![FILE_KIND, SETTING_KIND, SELECTOR_KIND].contains(&self.kind.as_str())
    }
}

/// What a lookup is asked for: a name, and its file when given.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Asked<'a> {
    pub name: &'a str,
    pub file: Option<&'a str>,
    /// The file `path#name` gives when the file given apart is another: the lookup refuses the two.
    pub other_file: Option<&'a str>,
}

/// The text without the spaces around it and a leading `./`.
fn bare(text: &str) -> &str {
    let trimmed = js_trim(text);
    trimmed.strip_prefix("./").unwrap_or(trimmed)
}

/// Reads the name every lookup takes, as `path#name` or with its file apart in `path`. A `#` also
/// starts a private method (`Box.#side`) or an id selector (`#side`), and may be in a path: the file is
/// what precedes the first `#` that ends a file the graph holds; with none, and when no symbol has
/// the whole text as its name, what precedes the first `#` that is neither first, last nor after a dot.
pub fn asked<'a>(
    db: &Connection,
    layer: &str,
    text: &'a str,
    path: Option<&'a str>,
) -> rusqlite::Result<Asked<'a>> {
    let text = bare(text);
    let path = path.map(bare);
    let whole = Asked {
        name: text,
        file: path,
        other_file: None,
    };
    let hashes: Vec<usize> = text
        .match_indices('#')
        .map(|(at, _)| at)
        .filter(|at| *at > 0 && at + 1 < text.len())
        .collect();
    if hashes.is_empty() || holds_file(db, layer, text)? {
        return Ok(whole);
    }
    let mut split = None;
    for at in &hashes {
        if holds_file(db, layer, &text[..*at])? {
            split = Some(*at);
            break;
        }
    }
    if split.is_none() && symbol_rows_in_any_case(db, layer, text)?.is_empty() {
        split = hashes.into_iter().find(|at| !text[..*at].ends_with('.'));
    }
    let Some(at) = split else { return Ok(whole) };
    let file = &text[..at];
    Ok(Asked {
        name: &text[at + 1..],
        file: Some(file),
        other_file: path.filter(|path| *path != file),
    })
}

fn holds_file(db: &Connection, layer: &str, path: &str) -> rusqlite::Result<bool> {
    db.prepare_cached("SELECT 1 FROM files WHERE layer = ? AND path = ?")?
        .exists(params![layer, path])
}

/// The symbols a name given to a lookup stands for, in the file `path` when given: the code whose
/// qualified or short name it is exactly, since the languages the graph reads tell names apart by
/// case; else the code whose name differs from it by case. A settings key or a selector answers only
/// for a name no code has in any case, the exact names first, or when written in full, a selector
/// with its mark or a key below another with its path, unless code has exactly that name: such code
/// answers first, alone.
pub fn symbol_rows_named(
    db: &Connection,
    layer: &str,
    name: &str,
    path: Option<&str>,
) -> rusqlite::Result<Vec<SymbolRow>> {
    Ok(named_rows(db, layer, name, path)?.rows)
}

/// The symbols a name stands for, and how many selectors and settings keys of that name the code
/// among them left out.
pub struct NamedRows {
    pub rows: Vec<SymbolRow>,
    pub left_out: usize,
}

/// `symbol_rows_named` with the count of what it left out.
pub fn named_rows(
    db: &Connection,
    layer: &str,
    name: &str,
    path: Option<&str>,
) -> rusqlite::Result<NamedRows> {
    let mut rows = symbol_rows_in_any_case(db, layer, name)?;
    if let Some(path) = path {
        rows.retain(|row| row.path == path);
    }
    let exact = |row: &SymbolRow| row.qualified_name == name || row.name == name;
    // A selector's mark or a key's path holds one of these; a key with nothing above it has a bare name.
    let in_full = |row: &SymbolRow| row.qualified_name == name && name.contains(['.', '#']);
    let exact_code = rows.iter().any(|row| row.is_code() && exact(row));
    let mut left_out = 0;
    if exact_code || (rows.iter().any(SymbolRow::is_code) && !rows.iter().any(in_full)) {
        let any_exact = rows.iter().any(exact);
        left_out = rows
            .iter()
            .filter(|row| !row.is_code() && (!any_exact || exact(row)))
            .count();
        rows.retain(SymbolRow::is_code);
    }
    if rows.iter().any(exact) {
        rows.retain(exact);
    }
    Ok(NamedRows { rows, left_out })
}

/// Symbols by qualified or short name, case ignored, files and unnamed functions left out; code
/// first, then selectors, then settings, in each exact names first.
fn symbol_rows_in_any_case(
    db: &Connection,
    layer: &str,
    name: &str,
) -> rusqlite::Result<Vec<SymbolRow>> {
    let sql = format!(
        "SELECT {SYMBOL_ROW_COLUMNS} FROM symbols s WHERE s.layer = ? AND s.kind <> '{FILE_KIND}' AND s.unnamed = 0
           AND (s.qualified_name = ? COLLATE NOCASE OR s.name = ? COLLATE NOCASE)
         ORDER BY CASE s.kind WHEN '{SETTING_KIND}' THEN 2 WHEN '{SELECTOR_KIND}' THEN 1 ELSE 0 END, s.qualified_name = ? DESC, s.name = ? DESC, s.exported DESC, s.path"
    );
    db.prepare(&sql)?
        .query_map(params![layer, name, name, name, name], symbol_row)?
        .collect()
}

/// `symbolsNamed` as a search's hits: a search ignores case, so every such symbol is one.
fn symbols_named(db: &Connection, layer: &str, name: &str) -> rusqlite::Result<Vec<SymbolHit>> {
    Ok(symbol_rows_in_any_case(db, layer, name)?
        .into_iter()
        .map(|row| SymbolHit {
            name: row.name,
            qualified_name: row.qualified_name,
            kind: row.kind,
            path: row.path,
            line: row.start_line,
            signature: row.signature,
            doc: row.doc,
            id: row.id,
        })
        .collect())
}

/// `likeEscaped`: `\`, `%` and `_` escaped for a LIKE pattern with ESCAPE '\'.
fn like_escaped(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// Which table `rowsEndingWith` reads.
#[derive(Clone, Copy)]
enum PathTable {
    Files,
    Dirs,
}

/// Whether a row stays in a search narrowed to areas.
type KeptRow<'a> = &'a dyn Fn(&Hit) -> rusqlite::Result<bool>;

/// `rowsEndingWith`: the first `max` rows by path whose path equals `end` or ends with it after a
/// folder boundary, case ignored. With `kept`, the first `max` such rows it keeps, read unlimited.
fn rows_ending_with(
    db: &Connection,
    layer: &str,
    table: PathTable,
    end: &str,
    max: i64,
    kept: Option<KeptRow>,
) -> rusqlite::Result<Vec<Hit>> {
    if end.is_empty() || end == "." {
        return Ok(Vec::new());
    }
    let wanted = end.to_lowercase();
    let boundary_end = format!("/{wanted}");
    // LIKE ignores case for ASCII only, so the boundary and the case are checked here too.
    let ends_at_boundary = |path: &str| {
        let lower = path.to_lowercase();
        lower == wanted || lower.ends_with(&boundary_end)
    };
    let (columns, name) = match table {
        PathTable::Files => ("path, summary, lane", "files"),
        PathTable::Dirs => ("path, summary", "dirs"),
    };
    let sql = format!(
        "SELECT {columns} FROM {name} WHERE layer = ? AND (path = ? COLLATE NOCASE OR path LIKE ? ESCAPE '\\') ORDER BY path LIMIT ?"
    );
    let pattern = format!("%/{}", like_escaped(end));
    let mut statement = db.prepare(&sql)?;
    // A filter may drop any number of rows, so the rows are read in order, unlimited (-1), until `max` pass it.
    let read_max = if kept.is_some() { -1 } else { max };
    let rows = statement.query_map(params![layer, end, pattern, read_max], |row| {
        let path: String = row.get(0)?;
        let summary: String = row.get(1)?;
        Ok(match table {
            PathTable::Files => Hit::File {
                path,
                summary,
                lane: row.get(2)?,
            },
            PathTable::Dirs => Hit::Dir { path, summary },
        })
    })?;
    let mut hits = Vec::new();
    for hit in rows {
        let hit = hit?;
        let (Hit::File { path, .. } | Hit::Dir { path, .. }) = &hit else {
            unreachable!("a path row is a file or a directory");
        };
        if !ends_at_boundary(path) {
            continue;
        }
        let Some(kept) = kept else {
            hits.push(hit);
            continue;
        };
        if !kept(&hit)? {
            continue;
        }
        hits.push(hit);
        if i64::try_from(hits.len()).unwrap_or(i64::MAX) >= max {
            break;
        }
    }
    Ok(hits)
}

/// `ftsQuery`: each word as a prefix, joined by `joiner`.
fn fts_query(words: &[String], joiner: &str) -> String {
    words
        .iter()
        .map(|word| format!("\"{word}\"*"))
        .collect::<Vec<_>>()
        .join(&format!(" {joiner} "))
}

/// One list's hits, each with its rank in the list read unfiltered.
type RankedHits = Vec<(usize, Hit)>;

/// The first `pool` rows of a list in rank order, a `None` row read but never a hit; with `kept`, the
/// rows are read on past the pool until `pool` of them pass it or the list ends, so a filter that
/// drops the best rows still fills the list. Each hit keeps its rank among the hits read unfiltered,
/// so the fused order of the hits kept is the order they had before. Also answers how many hits
/// the first `pool` rows held.
fn take_ranked(
    rows: impl Iterator<Item = rusqlite::Result<Option<Hit>>>,
    pool: i64,
    kept: Option<KeptRow>,
) -> rusqlite::Result<(RankedHits, usize)> {
    let pool = usize::try_from(pool).unwrap_or(usize::MAX);
    let mut hits = Vec::new();
    let mut rank = 0;
    let mut pooled = 0;
    for (read, row) in rows.enumerate() {
        let in_pool = read < pool;
        if kept.is_none() && !in_pool {
            break;
        }
        let Some(hit) = row? else { continue };
        let at = rank;
        rank += 1;
        if in_pool {
            pooled += 1;
        }
        if let Some(kept) = kept
            && !kept(&hit)?
        {
            continue;
        }
        hits.push((at, hit));
        if hits.len() >= pool {
            break;
        }
    }
    Ok((hits, pooled))
}

/// `ftsHits`: the full-text hits of symbols, files and directories, each ranked by its own bm25, the
/// three lists merged by reciprocal rank fusion. With `kept`, each list is read on until `pool` of
/// its hits pass it. Also answers how many hits the lists' first `pool` rows held.
fn fts_hits(
    db: &Connection,
    layer: &str,
    words: &[String],
    joiner: &str,
    pool: i64,
    kept: Option<KeptRow>,
) -> rusqlite::Result<(Vec<Hit>, usize)> {
    let matching = fts_query(words, joiner);
    // A filter may drop any number of hits, so each list is read unlimited (-1) until `pool` pass it.
    let read_max = if kept.is_some() { -1 } else { pool };
    let symbol_sql = format!(
        "SELECT {SYMBOL_COLUMNS}, bm25(symbols_fts, 0, 0, 1, 1, 0) AS rank FROM symbols_fts JOIN symbols s ON s.id = symbols_fts.symbol_id
         WHERE symbols_fts MATCH ? AND symbols_fts.layer = ? ORDER BY rank, bm25(symbols_fts) LIMIT ?"
    );
    let mut statement = db.prepare(&symbol_sql)?;
    let rows = statement.query_map(params![matching, layer, read_max], symbol_hit)?;
    let (symbols, symbols_pooled) = take_ranked(
        rows.map(|row| row.map(|symbol| (symbol.kind != FILE_KIND).then_some(Hit::Symbol(symbol)))),
        pool,
        kept,
    )?;
    let mut statement = db.prepare(
        "SELECT f.path, f.summary, f.lane, bm25(files_fts) AS rank FROM files_fts JOIN files f ON f.layer = files_fts.layer AND f.path = files_fts.path
         WHERE files_fts MATCH ? AND files_fts.layer = ? ORDER BY rank LIMIT ?",
    )?;
    let rows = statement.query_map(params![matching, layer, read_max], |row| {
        Ok(Some(Hit::File {
            path: row.get(0)?,
            summary: row.get(1)?,
            lane: row.get(2)?,
        }))
    })?;
    let (files, files_pooled) = take_ranked(rows, pool, kept)?;
    let mut statement = db.prepare(
        "SELECT d.path, d.summary, bm25(dirs_fts) AS rank FROM dirs_fts JOIN dirs d ON d.layer = dirs_fts.layer AND d.path = dirs_fts.path
         WHERE dirs_fts MATCH ? AND dirs_fts.layer = ? ORDER BY rank LIMIT ?",
    )?;
    let rows = statement.query_map(params![matching, layer, read_max], |row| {
        Ok(Some(Hit::Dir {
            path: row.get(0)?,
            summary: row.get(1)?,
        }))
    })?;
    let (dirs, dirs_pooled) = take_ranked(rows, pool, kept)?;
    Ok((
        fuse_ranks(vec![symbols, files, dirs]),
        symbols_pooled + files_pooled + dirs_pooled,
    ))
}

/// `fuseRanks`: each list ranked best first, merged by reciprocal rank fusion; the sort is stable,
/// so a tie keeps the lists' order. Only each hit's rank in its list counts, never its bm25 score.
fn fuse_ranks(lists: Vec<RankedHits>) -> Vec<Hit> {
    let mut scored: Vec<(f64, Hit)> = lists
        .into_iter()
        .flat_map(|list| {
            list.into_iter()
                .map(|(i, hit)| (1.0 / (RRF_K + i as f64 + 1.0), hit))
        })
        .collect();
    scored.sort_by(|a, b| b.0.total_cmp(&a.0));
    scored.into_iter().map(|(_, hit)| hit).collect()
}

/// The symbol hits put in the order `Hit::order` gives them for `query`, files and directories kept
/// in place, each group in its order.
fn code_first(hits: Vec<Hit>, query: &str) -> Vec<Hit> {
    let mut symbols: Vec<&Hit> = hits
        .iter()
        .filter(|hit| matches!(hit, Hit::Symbol(_)))
        .collect();
    symbols.sort_by_key(|hit| hit.order(query));
    let mut reordered = symbols.into_iter().cloned();
    hits.iter()
        .map(|hit| match hit {
            Hit::Symbol(_) => reordered
                .next()
                .expect("as many symbols reordered as there are"),
            other => other.clone(),
        })
        .collect()
}

/// The number of hits a search returns for `k`: `Math.min(Math.max(k, 1), FIND_MAX)`.
pub fn clamped_limit(k: i64) -> i64 {
    k.clamp(1, FIND_MAX)
}

/// `keptByAreas`: whether a hit stays in a search narrowed to areas; a directory is in no area, so it never does.
fn kept_by_areas(
    db: &Connection,
    layer: &str,
    filter: &AreaFilter,
    hit: &Hit,
) -> rusqlite::Result<bool> {
    match hit {
        Hit::Dir { .. } => Ok(false),
        Hit::File { path, .. } => Ok(filter.keeps_path(path)),
        Hit::Symbol(symbol) => filter.keeps_symbol(db, layer, &symbol.path, &symbol.qualified_name),
    }
}

/// `find(db, layer, query, k, filter)`.
pub fn find(
    db: &Connection,
    layer: &str,
    query: &str,
    k: i64,
    filter: Option<&AreaFilter>,
) -> rusqlite::Result<Vec<Found>> {
    let limit = clamped_limit(k);
    // A filter drops hits after ranking, so it ranks more of them to fill the list.
    let ranked = if filter.is_some() {
        limit * 8
    } else {
        limit * 2
    };
    let kept = |hit: &Hit| match filter {
        Some(filter) => kept_by_areas(db, layer, filter, hit),
        None => Ok(true),
    };
    let mut seen = HashSet::new();
    let mut candidates: Vec<Hit> = Vec::new();
    let mut add = |hit: Hit| -> rusqlite::Result<()> {
        let key = hit.key();
        if !seen.contains(&key) && kept(&hit)? {
            seen.insert(key);
            candidates.push(hit);
        }
        Ok(())
    };
    let trimmed = js_trim(query);
    for symbol in symbols_named(db, layer, trimmed)? {
        add(Hit::Symbol(symbol))?;
    }
    let path_end = trimmed.strip_prefix("./").unwrap_or(trimmed);
    // The filter applies before the cap, so an area's files that sort after other areas' still fill the list.
    let row_kept: Option<KeptRow> = filter.is_some().then_some(&kept);
    for hit in rows_ending_with(db, layer, PathTable::Files, path_end, ranked, row_kept)? {
        add(hit)?;
    }
    let dir_end = path_end.trim_end_matches('/');
    for hit in rows_ending_with(db, layer, PathTable::Dirs, dir_end, ranked, row_kept)? {
        add(hit)?;
    }
    let words = query_words(trimmed);
    if !words.is_empty() {
        // Each list is drawn from the areas, so an area's hits that rank below the others' still fill it.
        let (mut found, pooled) = fts_hits(db, layer, &words, "AND", ranked, row_kept)?;
        if pooled < MIN_AND_HITS && words.len() > 1 {
            found.extend(fts_hits(db, layer, &words, "OR", ranked, row_kept)?.0);
        }
        for hit in found {
            add(hit)?;
        }
    }
    let mut hits = code_first(candidates, trimmed);
    hits.truncate(usize::try_from(limit).unwrap_or(usize::MAX));
    with_areas(db, layer, hits)
}

/// The hits with the areas a search shows: a file's by `areasOf`, a symbol's by `areasOfSymbols` with its lane.
fn with_areas(db: &Connection, layer: &str, hits: Vec<Hit>) -> rusqlite::Result<Vec<Found>> {
    let all: Vec<Area> = areas::list_areas(db)?;
    let mut file_paths: Vec<&str> = Vec::new();
    let mut symbols: Vec<SymbolAt> = Vec::new();
    for hit in &hits {
        match hit {
            Hit::File { path, .. } if !file_paths.contains(&path.as_str()) => file_paths.push(path),
            Hit::Symbol(symbol) => symbols.push(SymbolAt {
                id: Some(symbol.id),
                path: &symbol.path,
                qualified_name: &symbol.qualified_name,
            }),
            _ => {}
        }
    }
    let file_areas = areas::areas_of(db, &all, &file_paths)?;
    let mut symbol_areas = areas::areas_of_symbols(db, &all, layer, &symbols)?.into_iter();
    Ok(hits
        .into_iter()
        .map(|hit| match hit {
            Hit::Dir { path, summary } => Found::Dir { path, summary },
            Hit::File {
                path,
                summary,
                lane,
            } => {
                let areas = file_areas.get(&path).cloned().unwrap_or_default();
                Found::File {
                    path,
                    summary,
                    lane,
                    areas,
                }
            }
            Hit::Symbol(hit) => {
                let held = symbol_areas.next().unwrap_or_default();
                let lane = held.lane();
                Found::Symbol {
                    hit,
                    areas: held.names,
                    lane,
                }
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::{
        Asked, Found, Hit, SymbolHit, asked, clamped_limit, code_first, find, fuse_ranks,
        like_escaped, symbol_rows_named,
    };
    use crate::areas::AreaFilter;
    use rusqlite::{Connection, params};

    /// A graph of `outside` symbols in src/ whose words match "widget" better than the one symbol
    /// in the tests area does.
    fn graph_with_one_test_widget_below(outside: usize) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE files (layer TEXT, path TEXT, lane TEXT, summary TEXT DEFAULT '');
             CREATE TABLE dirs (layer TEXT, path TEXT, summary TEXT DEFAULT '');
             CREATE TABLE symbols (id INTEGER PRIMARY KEY, layer TEXT, path TEXT, kind TEXT, qualified_name TEXT,
               name TEXT, signature TEXT DEFAULT '', doc TEXT DEFAULT '', start_line INTEGER, end_line INTEGER, exported INTEGER DEFAULT 0, unnamed INTEGER DEFAULT 0,
               parent_id INTEGER, marked_test INTEGER DEFAULT 0);
             CREATE VIRTUAL TABLE symbols_fts USING fts5(symbol_id UNINDEXED, layer UNINDEXED, terms, doc, signature);
             CREATE VIRTUAL TABLE files_fts USING fts5(layer UNINDEXED, path UNINDEXED, terms, summary);
             CREATE VIRTUAL TABLE dirs_fts USING fts5(layer UNINDEXED, path UNINDEXED, terms, summary);
             CREATE TABLE areas (id TEXT, name TEXT, parent_id TEXT, include TEXT, exclude TEXT, builtin INTEGER);
             CREATE TABLE area_placements (area_id TEXT, path TEXT, qualified_name TEXT);
             INSERT INTO areas VALUES ('t', 'tests', NULL, '[\"tests/**\"]', '[]', 1);",
        )
        .unwrap();
        let add = |path: &str, name: &str, terms: &str| {
            db.execute(
                "INSERT INTO files (layer, path, lane) VALUES ('base', ?1, 'code')",
                [path],
            )
            .unwrap();
            db.execute(
                "INSERT INTO symbols (layer, path, kind, qualified_name, name) VALUES ('base', ?1, 'function', ?2, ?2)",
                [path, name],
            )
            .unwrap();
            db.execute(
                "INSERT INTO symbols_fts (symbol_id, layer, terms, doc, signature) VALUES (last_insert_rowid(), 'base', ?1, '', '')",
                params![terms],
            )
            .unwrap();
        };
        for i in 0..outside {
            add(
                &format!("src/w{i}.ts"),
                &format!("makeWidget{i}"),
                "widget widget",
            );
        }
        add(
            "tests/widget.test.ts",
            "checksWidget",
            "widget checks the many parts it is given one by one",
        );
        db
    }

    fn names(found: &[Found]) -> Vec<String> {
        found
            .iter()
            .map(|hit| match hit {
                Found::Symbol { hit, .. } => hit.name.clone(),
                other => format!("{other:?}"),
            })
            .collect()
    }

    /// A graph of one function at each path, of the qualified name beside it.
    fn graph_of(symbols: &[(&str, &str)]) -> Connection {
        let db = graph_with_one_test_widget_below(0);
        for (path, qualified_name) in symbols {
            let name = qualified_name.rsplit('.').next().unwrap();
            db.execute(
                "INSERT INTO symbols (layer, path, kind, qualified_name, name) VALUES ('base', ?1, 'function', ?2, ?3)",
                [path, qualified_name, name],
            )
            .unwrap();
        }
        db
    }

    fn named(db: &Connection, name: &str, path: Option<&str>) -> Vec<(String, String)> {
        symbol_rows_named(db, "base", name, path)
            .unwrap()
            .into_iter()
            .map(|row| (row.path, row.qualified_name))
            .collect()
    }

    fn rows(expected: &[(&str, &str)]) -> Vec<(String, String)> {
        expected
            .iter()
            .map(|(path, name)| ((*path).to_string(), (*name).to_string()))
            .collect()
    }

    #[test]
    fn a_name_stands_for_the_symbols_of_exactly_that_name() {
        let db = graph_of(&[
            ("a.ts", "total"),
            ("b.ts", "Total"),
            ("a.ts", "Cart.open"),
            ("b.ts", "cart.Open"),
            ("c.ts", "same"),
            ("d.ts", "same"),
            ("e.ts", "Same"),
        ]);
        assert_eq!(named(&db, "total", None), rows(&[("a.ts", "total")]));
        assert_eq!(named(&db, "Total", None), rows(&[("b.ts", "Total")]));
        assert_eq!(
            named(&db, "Cart.open", None),
            rows(&[("a.ts", "Cart.open")])
        );
        assert_eq!(named(&db, "Open", None), rows(&[("b.ts", "cart.Open")]));
        // Several of exactly that name are all of them, and no other.
        assert_eq!(
            named(&db, "same", None),
            rows(&[("c.ts", "same"), ("d.ts", "same")])
        );
    }

    #[test]
    fn a_name_no_symbol_has_exactly_stands_for_those_that_differ_by_case() {
        let db = graph_of(&[("a.ts", "total"), ("b.ts", "Total")]);
        assert_eq!(
            named(&db, "TOTAL", None),
            rows(&[("a.ts", "total"), ("b.ts", "Total")])
        );
        // The file narrows first: the exact name in another file leaves this file's symbol found.
        assert_eq!(
            named(&db, "total", Some("b.ts")),
            rows(&[("b.ts", "Total")])
        );
        assert_eq!(named(&db, "total", Some("c.ts")), rows(&[]));
        assert_eq!(named(&db, "tota", None), rows(&[]));
    }

    /// Adds a node of `kind`: a selector's short name leaves out its mark, a key's is its whole path.
    fn add_node(db: &Connection, path: &str, kind: &str, qualified_name: &str, name: &str) {
        db.execute(
            "INSERT INTO symbols (layer, path, kind, qualified_name, name) VALUES ('base', ?1, ?2, ?3, ?4)",
            [path, kind, qualified_name, name],
        )
        .unwrap();
    }

    #[test]
    fn a_selector_or_a_settings_key_never_takes_the_name_of_code() {
        let db = graph_of(&[
            ("a.ts", "badge"),
            ("a.ts", "Panel"),
            ("a.ts", "Server.Port"),
        ]);
        add_node(&db, "a.css", "selector", ".badge", "badge");
        add_node(&db, "a.css", "selector", ".panel", "panel");
        add_node(&db, "a.json", "setting", "badge", "badge");
        add_node(&db, "a.json", "setting", "panel", "panel");
        add_node(&db, "a.json", "setting", "server.port", "server.port");
        assert_eq!(named(&db, "badge", None), rows(&[("a.ts", "badge")]));
        assert_eq!(named(&db, "BADGE", None), rows(&[("a.ts", "badge")]));
        assert_eq!(named(&db, "panel", None), rows(&[("a.ts", "Panel")]));
        assert_eq!(named(&db, "port", None), rows(&[("a.ts", "Server.Port")]));
        // Written with its mark or its whole path, or in its file, the node itself is meant.
        assert_eq!(named(&db, ".panel", None), rows(&[("a.css", ".panel")]));
        assert_eq!(
            named(&db, "server.port", None),
            rows(&[("a.json", "server.port")])
        );
        assert_eq!(
            named(&db, "panel", Some("a.css")),
            rows(&[("a.css", ".panel")])
        );
    }

    #[test]
    fn a_name_no_code_has_stands_for_the_selectors_and_keys_the_exact_case_first() {
        let db = graph_of(&[]);
        add_node(&db, "a.css", "selector", ".card", "card");
        add_node(&db, "a.css", "selector", ".Card", "Card");
        add_node(&db, "a.json", "setting", "card", "card");
        assert_eq!(
            named(&db, "card", None),
            rows(&[("a.css", ".card"), ("a.json", "card")])
        );
        assert_eq!(named(&db, "Card", None), rows(&[("a.css", ".Card")]));
        assert_eq!(named(&db, "CARD", None).len(), 3);
    }

    #[test]
    fn a_name_gives_its_file_before_the_hash_that_ends_one() {
        let db = graph_of(&[("a.ts", "Box.#side")]);
        for path in ["a.ts", "odd#dir/b.ts"] {
            db.execute(
                "INSERT INTO files (layer, path, lane) VALUES ('base', ?1, 'code')",
                [path],
            )
            .unwrap();
        }
        let split = |text, path| {
            let Asked {
                name,
                file,
                other_file,
            } = asked(&db, "base", text, path).unwrap();
            (name, file, other_file)
        };
        assert_eq!(split(" ./a.ts#total ", None), ("total", Some("a.ts"), None));
        assert_eq!(split("a.ts##side", None), ("#side", Some("a.ts"), None));
        assert_eq!(
            split("a.ts#Box.#side", None),
            ("Box.#side", Some("a.ts"), None)
        );
        assert_eq!(
            split("odd#dir/b.ts#total", None),
            ("total", Some("odd#dir/b.ts"), None)
        );
        assert_eq!(split("odd#dir/b.ts", None), ("odd#dir/b.ts", None, None));
        // No file the graph holds: the hash of a private method or a selector ends none.
        assert_eq!(
            split("gone.ts#total", None),
            ("total", Some("gone.ts"), None)
        );
        for whole in ["#side", "Box.#side", "Box.#other", "total#", "total"] {
            assert_eq!(split(whole, None), (whole, None, None));
            assert_eq!(split(whole, Some("./a.ts")), (whole, Some("a.ts"), None));
        }
        // Both forms: one file, or two that the lookup refuses.
        assert_eq!(
            split("a.ts#total", Some("./a.ts")),
            ("total", Some("a.ts"), None)
        );
        assert_eq!(
            split("a.ts#total", Some("b.ts")),
            ("total", Some("a.ts"), Some("b.ts"))
        );
    }

    #[test]
    fn a_search_lists_the_symbols_that_differ_by_case_too() {
        let db = graph_of(&[("a.ts", "total"), ("b.ts", "Total")]);
        assert_eq!(
            names(&find(&db, "base", "Total", 5, None).unwrap()),
            ["Total", "total"]
        );
    }

    #[test]
    fn an_area_gets_its_matches_at_small_k_below_more_than_k_times_8_others() {
        let db = graph_with_one_test_widget_below(40);
        let tests = AreaFilter::new(&db, "base", Some("tests"), &[])
            .unwrap()
            .unwrap();
        // At k=2 the pool was 16 per list, all from src/, so the area's one match was never ranked.
        let found = find(&db, "base", "widget", 2, Some(&tests)).unwrap();
        assert_eq!(names(&found), ["checksWidget"]);
        // Unfiltered, the 40 better matches still come first.
        let all = find(&db, "base", "widget", 2, None).unwrap();
        assert!(
            names(&all)
                .iter()
                .all(|name| name.starts_with("makeWidget"))
        );
    }

    fn symbol(name: &str, kind: &str) -> Hit {
        Hit::Symbol(SymbolHit {
            name: name.into(),
            qualified_name: name.into(),
            kind: kind.into(),
            path: "a.ts".into(),
            line: None,
            signature: String::new(),
            doc: String::new(),
            id: 0,
        })
    }

    fn dir(path: &str) -> Hit {
        Hit::Dir {
            path: path.into(),
            summary: String::new(),
        }
    }

    #[test]
    fn k_is_clamped_to_one_through_find_max() {
        assert_eq!(clamped_limit(0), 1);
        assert_eq!(clamped_limit(-3), 1);
        assert_eq!(clamped_limit(7), 7);
        assert_eq!(clamped_limit(500), 50);
    }

    #[test]
    fn like_metacharacters_are_escaped() {
        assert_eq!(like_escaped(r"a_b%c\d"), r"a\_b\%c\\d");
    }

    #[test]
    fn fused_ties_keep_the_lists_order() {
        let fused = fuse_ranks(vec![
            vec![(0, symbol("s1", "function")), (1, symbol("s2", "function"))],
            vec![],
            vec![(0, dir("d1"))],
        ]);
        assert_eq!(
            fused,
            [
                symbol("s1", "function"),
                dir("d1"),
                symbol("s2", "function")
            ]
        );
    }

    #[test]
    fn settings_move_after_code_symbols_and_paths_stay_put() {
        let hits = vec![
            symbol("key", "setting"),
            dir("d"),
            symbol("code", "function"),
        ];
        assert_eq!(
            code_first(hits, "key"),
            [
                symbol("code", "function"),
                dir("d"),
                symbol("key", "setting")
            ]
        );
    }

    #[test]
    fn a_selector_comes_after_code_unless_the_query_names_it() {
        let hits = vec![
            symbol("key", "setting"),
            symbol("card", "selector"),
            symbol("code", "function"),
        ];
        let order = |query: &str| -> Vec<String> {
            code_first(hits.clone(), query)
                .iter()
                .map(Hit::key)
                .collect()
        };
        assert_eq!(
            order("card"),
            ["s:a.ts#card", "s:a.ts#code", "s:a.ts#key"].map(String::from)
        );
        assert_eq!(
            order("card code"),
            ["s:a.ts#code", "s:a.ts#card", "s:a.ts#key"].map(String::from)
        );
    }
}
