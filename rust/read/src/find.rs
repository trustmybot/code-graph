//! Where X lives: the search by words over symbols and files, with its helpers.
use crate::areas::{self, Area, AreaFilter, SymbolAt, TEST_LANE, TestCode};
use crate::js_text::js_trim;
use crate::word_endings::other_endings;
use crate::words::query_words;
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::{HashMap, HashSet, VecDeque};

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

/// Whether nodes of `kind` are selectors or settings keys, which are no code.
fn is_key_kind(kind: &str) -> bool {
    [SETTING_KIND, SELECTOR_KIND].contains(&kind)
}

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

impl SymbolHit {
    fn at(&self) -> SymbolAt<'_> {
        SymbolAt {
            id: Some(self.id),
            path: &self.path,
            qualified_name: &self.qualified_name,
        }
    }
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

    /// Whether it is a selector or a settings key, which are no code.
    fn is_key(&self) -> bool {
        matches!(self, Hit::Symbol(symbol) if is_key_kind(&symbol.kind))
    }

    /// Where a step of word matches lists a symbol: code, then the selectors, then the settings keys.
    fn order(&self) -> u8 {
        match self {
            Hit::Symbol(symbol) if symbol.kind == SETTING_KIND => 2,
            Hit::Symbol(symbol) if symbol.kind == SELECTOR_KIND => 1,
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
        self.kind != FILE_KIND && !is_key_kind(&self.kind)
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

/// Whether `name` is the node's name in full: a selector's with its mark, a key's below another with
/// its path. Each holds a `.` or a `#`; a key with nothing above it has a bare name.
fn in_full(qualified_name: &str, name: &str) -> bool {
    qualified_name == name && name.contains(['.', '#'])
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
    let exact_code = rows.iter().any(|row| row.is_code() && exact(row));
    let mut left_out = 0;
    if exact_code
        || (rows.iter().any(SymbolRow::is_code)
            && !rows.iter().any(|row| in_full(&row.qualified_name, name)))
    {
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

/// Which paths `rowsEndingWith` compares.
#[derive(Clone, Copy)]
enum PathTable {
    Files,
    /// The files' paths without their extension.
    FileStems,
    Dirs,
}

/// A file's path without its extension, what follows the last dot of its name; `None` when the name
/// has none, as `Makefile` and `.gitignore`.
fn without_extension(path: &str) -> Option<&str> {
    let name = path.rfind('/').map_or(0, |at| at + 1);
    let dot = path[name..].rfind('.').filter(|dot| *dot > 0)?;
    Some(&path[..name + dot])
}

/// Whether a row stays in a search narrowed to areas.
type KeptRow<'a> = &'a dyn Fn(&Hit) -> rusqlite::Result<bool>;

/// `rowsEndingWith`: the first `max` rows, product code first unless the whole path is given, then by path, whose path equals `end` or ends with it after a
/// folder boundary, case ignored. With `kept`, the first `max` such rows it keeps.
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
    // LIKE ignores case for ASCII only and knows no extension, so all of it is checked here too.
    let ends_at_boundary = |path: &str| {
        let compared = match table {
            PathTable::FileStems => without_extension(path),
            PathTable::Files | PathTable::Dirs => Some(path),
        };
        let Some(lower) = compared.map(str::to_lowercase) else {
            return false;
        };
        lower == wanted || lower.ends_with(&boundary_end)
    };
    let (columns, name, is_test) = match table {
        PathTable::Files | PathTable::FileStems => (
            "path, summary, lane",
            "files",
            format!("lane = '{TEST_LANE}'"),
        ),
        PathTable::Dirs => ("path, summary", "dirs", test_folder_sql()),
    };
    let sql = format!(
        "SELECT {columns} FROM {name} WHERE layer = ? AND (path LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\') ORDER BY {is_test} AND path <> ? COLLATE NOCASE, path"
    );
    let extension = if matches!(table, PathTable::FileStems) {
        ".%"
    } else {
        ""
    };
    let whole = format!("{}{extension}", like_escaped(end));
    let below = format!("%/{whole}");
    let mut statement = db.prepare(&sql)?;
    // The checks below may drop any number of rows, so the rows are read in order until `max` pass them.
    let rows = statement.query_map(params![layer, whole, below, end], |row| {
        let path: String = row.get(0)?;
        let summary: String = row.get(1)?;
        Ok(match table {
            PathTable::Files | PathTable::FileStems => Hit::File {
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
        if let Some(kept) = kept
            && !kept(&hit)?
        {
            continue;
        }
        hits.push(hit);
        if i64::try_from(hits.len()).unwrap_or(i64::MAX) >= max {
            break;
        }
    }
    Ok(hits)
}

/// A word of a query as the search tables are asked for it.
struct SearchWord {
    /// What starts with the word as typed.
    typed: String,
    /// The word's other endings, each a whole word.
    endings: Vec<String>,
}

impl SearchWord {
    fn new(word: &str) -> SearchWord {
        SearchWord {
            typed: format!("\"{word}\"*"),
            endings: other_endings(word)
                .into_iter()
                .map(|form| format!("\"{form}\""))
                .collect(),
        }
    }
}

/// `ftsQuery`: the words of a query as typed, joined by `joiner`.
fn typed_query(words: &[SearchWord], joiner: &str) -> String {
    let typed: Vec<&str> = words.iter().map(|word| word.typed.as_str()).collect();
    typed.join(&format!(" {joiner} "))
}

/// The words of a query, each as typed or with another ending, joined by `joiner`.
fn fts_query(words: &[SearchWord], joiner: &str) -> String {
    let words: Vec<String> = words
        .iter()
        .map(|word| {
            let forms: Vec<&str> = std::iter::once(&word.typed)
                .chain(&word.endings)
                .map(String::as_str)
                .collect();
            format!("({})", forms.join(" OR "))
        })
        .collect();
    words.join(&format!(" {joiner} "))
}

/// A table of the full-text search: its name and how a row of it scores, the lower the better, the
/// second score for the rows the first leaves equal.
struct SearchTable {
    name: &'static str,
    scores: &'static str,
}

/// A symbol matched only through its signature ranks after every one matched by its name or doc.
const SYMBOLS_TABLE: SearchTable = SearchTable {
    name: "symbols_fts",
    scores: "bm25(symbols_fts, 0, 0, 1, 1, 0), bm25(symbols_fts)",
};
const FILES_TABLE: SearchTable = SearchTable {
    name: "files_fts",
    scores: "bm25(files_fts), 0.0",
};
const DIRS_TABLE: SearchTable = SearchTable {
    name: "dirs_fts",
    scores: "bm25(dirs_fts), 0.0",
};

/// The most another ending of a word counts beside the word as typed, so that of two rows alike in all
/// else the one with the word as typed comes first.
const ENDING_SHARE: f64 = 0.99;

/// How rare FTS5's bm25 takes a phrase to be that `matches` of the table's `rows` hold.
fn rarity(rows: i64, matches: i64) -> f64 {
    let (rows, matches) = (rows as f64, matches as f64);
    ((rows - matches + 0.5) / (matches + 0.5)).ln().max(1e-6)
}

impl SearchTable {
    fn count(&self, db: &Connection, matching: &str) -> rusqlite::Result<i64> {
        let name = self.name;
        db.prepare_cached(&format!("SELECT count(*) FROM {name} WHERE {name} MATCH ?"))?
            .query_row([matching], |row| row.get(0))
    }

    /// What to take off the scores of the rows that hold another ending of a word, by row. bm25 scores
    /// a phrase by how rare it is, so an ending rarer than the word as typed would rank above it; with
    /// this off, it scores just below.
    fn rarer_endings(
        &self,
        db: &Connection,
        words: &[SearchWord],
    ) -> rusqlite::Result<HashMap<i64, (f64, f64)>> {
        let SearchTable { name, scores } = self;
        let mut off = HashMap::new();
        if words.iter().all(|word| word.endings.is_empty()) {
            return Ok(off);
        }
        let rows: i64 =
            db.query_row(&format!("SELECT count(*) FROM {name}_docsize"), [], |row| {
                row.get(0)
            })?;
        let mut matched = db.prepare_cached(&format!(
            "SELECT rowid, {scores} FROM {name} WHERE {name} MATCH ?"
        ))?;
        for word in words {
            let typed = self.count(db, &word.typed)?;
            for ending in &word.endings {
                let held = self.count(db, ending)?;
                let most = ENDING_SHARE * rarity(rows, typed) / rarity(rows, held);
                if held == 0 || typed == 0 || most > 1.0 {
                    continue;
                }
                let share = 1.0 - most;
                let mut found = matched.query([ending])?;
                while let Some(row) = found.next()? {
                    let less = off.entry(row.get(0)?).or_insert((0.0, 0.0));
                    less.0 += share * row.get::<_, f64>(1)?;
                    less.1 += share * row.get::<_, f64>(2)?;
                }
            }
        }
        Ok(off)
    }

    /// The rows of `layer` that match the words joined by `joiner`, best first.
    fn ranked(
        &self,
        db: &Connection,
        layer: &str,
        words: &[SearchWord],
        joiner: &str,
    ) -> rusqlite::Result<Vec<i64>> {
        let SearchTable { name, scores } = self;
        let off = self.rarer_endings(db, words)?;
        let mut rows: Vec<(f64, f64, i64)> = db
            .prepare(&format!(
                "SELECT rowid, {scores} FROM {name} WHERE {name} MATCH ? AND layer = ?"
            ))?
            .query_map(params![fts_query(words, joiner), layer], |row| {
                let id = row.get(0)?;
                let (first, second) = off.get(&id).copied().unwrap_or_default();
                Ok((
                    row.get::<_, f64>(1)? - first,
                    row.get::<_, f64>(2)? - second,
                    id,
                ))
            })?
            .collect::<rusqlite::Result<_>>()?;
        rows.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1)));
        Ok(rows.into_iter().map(|(_, _, id)| id).collect())
    }
}

/// Whether fewer than `MIN_AND_HITS` symbols, files and folders hold every word as typed.
fn few_hold_every_word(
    db: &Connection,
    layer: &str,
    words: &[SearchWord],
) -> rusqlite::Result<bool> {
    let held: i64 = db.query_row(
        &format!(
            "SELECT count(*) FROM (
               SELECT 1 FROM symbols_fts JOIN symbols s ON s.id = symbol_id
                 WHERE symbols_fts MATCH ?1 AND symbols_fts.layer = ?2 AND s.kind <> '{FILE_KIND}'
               UNION ALL SELECT 1 FROM files_fts WHERE files_fts MATCH ?1 AND layer = ?2
               UNION ALL SELECT 1 FROM dirs_fts WHERE dirs_fts MATCH ?1 AND layer = ?2
               LIMIT {MIN_AND_HITS})"
        ),
        params![typed_query(words, "AND"), layer],
        |row| row.get(0),
    )?;
    Ok(usize::try_from(held).unwrap_or(0) < MIN_AND_HITS)
}

/// One list's hits, each with its rank among the hits of its lane read unfiltered.
type RankedHits = Vec<(usize, Hit)>;

/// Hits apart by lane: product code, then test code.
#[derive(Default)]
struct Lanes<T> {
    product: T,
    test: T,
}

/// The best hits of a list in rank order, apart by lane, a `None` row read but never a hit. Each lane
/// takes the first `pool` hits that are code, files or folders, and the first `pool` that are a
/// selector or a settings key, which are listed after code: neither the tests nor the keys that rank
/// above product code push it out. The rows are read until the product code is `pool` hits, which
/// leaves the rest too far down to be listed, or the list ends. With `kept`, only the hits that pass
/// it count, so a filter that drops the best rows still fills the list; each hit keeps its rank
/// among the hits of its lane read unfiltered, so the fused order of the hits kept is the order they
/// had before.
fn take_ranked(
    rows: impl Iterator<Item = rusqlite::Result<Option<Hit>>>,
    pool: i64,
    kept: Option<KeptRow>,
    is_test: impl Fn(&Hit) -> rusqlite::Result<bool>,
) -> rusqlite::Result<Lanes<RankedHits>> {
    let pool = usize::try_from(pool).unwrap_or(usize::MAX);
    let mut lanes = Lanes::<RankedHits>::default();
    // Of each lane: the hits read, and how many were taken that are not keys and that are.
    let mut counts = Lanes::<(usize, [usize; 2])>::default();
    for row in rows {
        let Some(hit) = row? else { continue };
        let (hits, (rank, taken)) = if is_test(&hit)? {
            (&mut lanes.test, &mut counts.test)
        } else {
            (&mut lanes.product, &mut counts.product)
        };
        let at = *rank;
        *rank += 1;
        let taken = &mut taken[usize::from(hit.is_key())];
        if *taken >= pool {
            continue;
        }
        if let Some(kept) = kept
            && !kept(&hit)?
        {
            continue;
        }
        *taken += 1;
        hits.push((at, hit));
        if counts.product.1[0] >= pool {
            break;
        }
    }
    Ok(lanes)
}

/// Whether every file of a folder is test code. A folder has no lane of its own; one with product
/// code in it, or with no file, goes with product code.
fn is_test_folder(db: &Connection, layer: &str, path: &str) -> rusqlite::Result<bool> {
    db.prepare_cached(&format!(
        "SELECT {} FROM dirs WHERE layer = ? AND path = ?",
        test_folder_sql()
    ))?
    .query_row(params![layer, path], |row| row.get(0))
}

/// `is_test_folder` as an expression over a row of `dirs`.
fn test_folder_sql() -> String {
    let files = "SELECT 1 FROM files f WHERE f.layer = dirs.layer AND f.path > dirs.path || '/' AND f.path < dirs.path || '0'";
    format!("(EXISTS ({files}) AND NOT EXISTS ({files} AND f.lane <> '{TEST_LANE}'))")
}

/// `ftsHits`: the full-text hits of symbols, files and directories, each ranked by its own bm25, the
/// three lists merged by reciprocal rank fusion, product code and test code apart. With `kept`, each
/// list is read on until `pool` of its hits pass it.
fn fts_hits(
    db: &Connection,
    layer: &str,
    words: &[SearchWord],
    joiner: &str,
    pool: i64,
    kept: Option<KeptRow>,
    tests: &TestCode,
) -> rusqlite::Result<Lanes<Vec<Hit>>> {
    let is_test = |hit: &Hit| match hit {
        Hit::Symbol(symbol) => tests.holds(symbol.at()),
        Hit::File { lane, .. } => Ok(lane == TEST_LANE),
        Hit::Dir { path, .. } => is_test_folder(db, layer, path),
    };
    // A list is ranked by its rows' ids alone, and a hit's columns are read as the list is walked.
    let listed = |table: &SearchTable, sql: &str, hit_of: fn(&rusqlite::Row) -> _| {
        let mut row = db.prepare_cached(sql)?;
        let ranked = table.ranked(db, layer, words, joiner)?;
        let hits = ranked
            .into_iter()
            .map(|id| row.query_row([id], hit_of).optional());
        take_ranked(hits, pool, kept, is_test)
    };
    let symbols = listed(
        &SYMBOLS_TABLE,
        &format!(
            "SELECT {SYMBOL_COLUMNS} FROM symbols_fts t JOIN symbols s ON s.id = t.symbol_id
             WHERE t.rowid = ? AND s.kind <> '{FILE_KIND}'"
        ),
        |row| Ok(Hit::Symbol(symbol_hit(row)?)),
    )?;
    let files = listed(
        &FILES_TABLE,
        "SELECT f.path, f.summary, f.lane FROM files_fts t JOIN files f ON f.layer = t.layer AND f.path = t.path
         WHERE t.rowid = ?",
        |row| {
            Ok(Hit::File {
                path: row.get(0)?,
                summary: row.get(1)?,
                lane: row.get(2)?,
            })
        },
    )?;
    let dirs = listed(
        &DIRS_TABLE,
        "SELECT d.path, d.summary FROM dirs_fts t JOIN dirs d ON d.layer = t.layer AND d.path = t.path
         WHERE t.rowid = ?",
        |row| {
            Ok(Hit::Dir {
                path: row.get(0)?,
                summary: row.get(1)?,
            })
        },
    )?;
    Ok(Lanes {
        product: fuse_ranks(vec![symbols.product, files.product, dirs.product]),
        test: fuse_ranks(vec![symbols.test, files.test, dirs.test]),
    })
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

/// The word matches of one step as one list: its product code's part, then its test code's. In each
/// part the code symbols move up into the places of the selectors and settings keys, files and
/// directories kept in place; those two follow the last code symbol of both parts, in the order
/// `Hit::order` gives them.
fn code_first(step: Lanes<Vec<Hit>>) -> Vec<Hit> {
    let parts = [step.product, step.test];
    let is_symbol = |hit: &Hit| matches!(hit, Hit::Symbol(_));
    let is_code = |hit: &Hit| is_symbol(hit) && hit.order() == 0;
    let last_code_part = parts.iter().rposition(|part| part.iter().any(is_code));
    let mut others: Vec<Hit> = parts
        .iter()
        .flatten()
        .filter(|hit| is_symbol(hit) && !is_code(hit))
        .cloned()
        .collect();
    others.sort_by_key(|hit| hit.order());
    let mut ordered: Vec<Hit> = Vec::new();
    // The places after the last code symbol, which the selectors and settings keys keep.
    let mut free: Vec<usize> = Vec::new();
    let mut after_code = 0;
    for (at, part) in parts.into_iter().enumerate() {
        let mut code: VecDeque<Hit> = part.iter().filter(|hit| is_code(hit)).cloned().collect();
        for hit in part {
            if !is_symbol(&hit) {
                ordered.push(hit);
            } else if let Some(hit) = code.pop_front() {
                ordered.push(hit);
                after_code = ordered.len();
            } else if last_code_part.is_none_or(|last| at >= last) {
                free.push(ordered.len());
                ordered.push(hit);
            }
        }
    }
    let displaced = others.len() - free.len();
    let mut others = others.into_iter();
    let moved: Vec<Hit> = others.by_ref().take(displaced).collect();
    for (at, hit) in free.into_iter().zip(others) {
        ordered[at] = hit;
    }
    ordered.splice(after_code..after_code, moved);
    ordered
}

/// How a query names a symbol, the first listed first. Code comes before a settings key or a selector
/// of the same name; one of those written in full comes before code whose name differs by case, as a
/// lookup by name takes them (`named_rows`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum NamedBy {
    Code,
    KeyInFull,
    CodeInOtherCase,
    Key,
    KeyInOtherCase,
}

impl NamedBy {
    fn of(symbol: &SymbolHit, name: &str) -> NamedBy {
        let exact = symbol.name == name || symbol.qualified_name == name;
        match (is_key_kind(&symbol.kind), exact) {
            (false, true) => NamedBy::Code,
            (false, false) => NamedBy::CodeInOtherCase,
            (true, true) if in_full(&symbol.qualified_name, name) => NamedBy::KeyInFull,
            (true, true) => NamedBy::Key,
            (true, false) => NamedBy::KeyInOtherCase,
        }
    }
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

/// `find(db, layer, query, k, filter)`: what the query names exactly, then the matches of every word,
/// then those of any word, product code before test code in each (CODE_GRAPH.md, "Answers and the Code page").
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
    let tests = TestCode::new(db, layer)?;
    let trimmed = js_trim(query);
    let mut named: Vec<(NamedBy, bool, Hit)> = Vec::new();
    for symbol in symbols_named(db, layer, trimmed)? {
        let by = NamedBy::of(&symbol, trimmed);
        let test = tests.holds(symbol.at())?;
        let hit = Hit::Symbol(symbol);
        if kept(&hit)? {
            named.push((by, test, hit));
        }
    }
    // Product code before test code among those the query names alike.
    named.sort_by_key(|(by, test, _)| (*by, *test));
    let mut hits: Vec<Hit> = named.into_iter().map(|(_, _, hit)| hit).collect();
    let path_end = trimmed.strip_prefix("./").unwrap_or(trimmed);
    // The filter applies before the cap, so an area's files that sort after other areas' still fill the list.
    let row_kept: Option<KeptRow> = filter.is_some().then_some(&kept);
    let dir_end = path_end.trim_end_matches('/');
    for (table, end) in [
        (PathTable::Files, path_end),
        (PathTable::Dirs, dir_end),
        (PathTable::FileStems, path_end),
    ] {
        hits.extend(rows_ending_with(db, layer, table, end, ranked, row_kept)?);
    }
    // The first step holds whatever the query names, a settings key or a selector too, so no word
    // match comes before it.
    let mut seen = HashSet::new();
    hits.retain(|hit| seen.insert(hit.key()));
    let mut add_matches = |mut step: Lanes<Vec<Hit>>| {
        step.product.retain(|hit| seen.insert(hit.key()));
        step.test.retain(|hit| seen.insert(hit.key()));
        hits.extend(code_first(step));
    };
    let words: Vec<SearchWord> = query_words(trimmed)
        .iter()
        .map(|word| SearchWord::new(word))
        .collect();
    if !words.is_empty() {
        // Each list is drawn from the areas, so an area's hits that rank below the others' still fill it.
        add_matches(fts_hits(
            db, layer, &words, "AND", ranked, row_kept, &tests,
        )?);
        // Counted as typed, so a search never loses a match of one word to another word's endings.
        if words.len() > 1 && few_hold_every_word(db, layer, &words)? {
            add_matches(fts_hits(db, layer, &words, "OR", ranked, row_kept, &tests)?);
        }
    }
    hits.truncate(usize::try_from(limit).unwrap_or(usize::MAX));
    with_areas(db, layer, tests.areas(), hits)
}

/// The hits with the areas a search shows: a file's by `areasOf`, a symbol's by `areasOfSymbols` with its lane.
fn with_areas(
    db: &Connection,
    layer: &str,
    all: &[Area],
    hits: Vec<Hit>,
) -> rusqlite::Result<Vec<Found>> {
    let mut file_paths: Vec<&str> = Vec::new();
    let mut symbols: Vec<SymbolAt> = Vec::new();
    for hit in &hits {
        match hit {
            Hit::File { path, .. } if !file_paths.contains(&path.as_str()) => file_paths.push(path),
            Hit::Symbol(symbol) => symbols.push(symbol.at()),
            _ => {}
        }
    }
    let file_areas = areas::areas_of(db, all, &file_paths)?;
    let mut symbol_areas = areas::areas_of_symbols(db, all, layer, &symbols)?.into_iter();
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
        Asked, Found, Hit, Lanes, SymbolHit, asked, clamped_limit, code_first, find, fuse_ranks,
        like_escaped, symbol_rows_named,
    };
    use crate::areas::{AreaFilter, is_test_path};
    use rusqlite::Connection;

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
        for i in 0..outside {
            add_described(
                &db,
                &format!("src/w{i}.ts"),
                &format!("makeWidget{i}"),
                "widget widget",
            );
        }
        add_described(
            &db,
            "tests/widget.test.ts",
            "checksWidget",
            "widget checks the many parts it is given one by one",
        );
        db
    }

    /// Adds a function in a file of its own, found by the words of `terms`.
    fn add_described(db: &Connection, path: &str, name: &str, terms: &str) {
        let lane = if is_test_path(path) {
            "test"
        } else {
            "product"
        };
        db.execute(
            "INSERT INTO files (layer, path, lane) VALUES ('base', ?1, ?2)",
            [path, lane],
        )
        .unwrap();
        db.execute(
            "INSERT INTO symbols (layer, path, kind, qualified_name, name) VALUES ('base', ?1, 'function', ?2, ?2)",
            [path, name],
        )
        .unwrap();
        db.execute(
            "INSERT INTO symbols_fts (symbol_id, layer, terms, doc, signature) VALUES (last_insert_rowid(), 'base', ?1, '', '')",
            [terms],
        )
        .unwrap();
    }

    fn found(db: &Connection, query: &str, k: i64) -> Vec<String> {
        names(&find(db, "base", query, k, None).unwrap())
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

    #[test]
    fn a_word_finds_its_other_endings_in_names_paths_docs_and_summaries() {
        let db = graph_of(&[]);
        add_described(&db, "src/a.ts", "closeStore", "close store function a");
        db.execute_batch(
            "INSERT INTO files (layer, path, lane, summary) VALUES ('base', 'src/b.ts', 'product', 'Closes it.');
             INSERT INTO files_fts VALUES ('base', 'src/b.ts', 'src b', 'Closes it.');
             INSERT INTO dirs VALUES ('base', 'src/closed', '');
             INSERT INTO dirs_fts VALUES ('base', 'src/closed', 'src closed', '');",
        )
        .unwrap();
        for query in ["closing", "closed", "closes", "close"] {
            assert_eq!(
                find(&db, "base", query, 5, None).unwrap().len(),
                3,
                "{query}"
            );
        }
        assert_eq!(found(&db, "stor", 5), ["closeStore"]);
    }

    #[test]
    fn an_ending_rarer_than_the_word_as_typed_does_not_rank_above_it() {
        let db = graph_of(&[]);
        // "close" is in one symbol and "closing" in five, so bm25 alone puts the one first.
        add_described(&db, "src/z.ts", "stem", "close door");
        for i in 0..5 {
            add_described(
                &db,
                &format!("src/a{i}.ts"),
                &format!("typed{i}"),
                "closing door",
            );
        }
        for i in 0..40 {
            add_described(
                &db,
                &format!("src/o{i}.ts"),
                &format!("other{i}"),
                "window pane",
            );
        }
        for query in ["closing", "closing door", "closing gate"] {
            let hits = found(&db, query, 6);
            assert_eq!(hits.len(), 6, "{query}: {hits:?}");
            assert_ne!(hits[0], "stem", "{query}: {hits:?}");
        }
    }

    #[test]
    fn product_code_comes_before_more_tests_than_the_pool_holds() {
        let db = graph_of(&[]);
        for i in 0..40 {
            add_described(
                &db,
                &format!("tests/t{i}.test.ts"),
                &format!("test{i}"),
                "gadget",
            );
        }
        add_described(
            &db,
            "src/one.ts",
            "make",
            "gadget among many other words here",
        );
        // A test in a product file, as its language marks it.
        add_described(&db, "src/inline.rs", "inline", "gadget");
        db.execute(
            "UPDATE symbols SET marked_test = 1 WHERE name = 'inline'",
            [],
        )
        .unwrap();
        let hits = found(&db, "gadget", 3);
        assert_eq!(hits[0], "make");
        assert_eq!(hits.len(), 3, "the tests follow: {hits:?}");
        assert!(found(&db, "gadget", 50).contains(&"inline".to_string()));
        // The matches of every word, tests included, come before those of any word.
        add_described(&db, "tests/both.test.ts", "both", "gadget lamp");
        add_described(&db, "src/lamp.ts", "lampOnly", "lamp");
        assert_eq!(found(&db, "gadget lamp", 3)[0], "both");
        assert!(["make", "lampOnly"].contains(&found(&db, "gadget lamp", 3)[1].as_str()));
    }

    #[test]
    fn a_name_is_listed_first_its_product_code_before_its_tests() {
        let db = graph_of(&[("tests/a.test.ts", "total"), ("src/b.ts", "Cart.total")]);
        add_described(&db, "src/c.ts", "sum", "total");
        let paths = |query: &str| -> Vec<String> {
            find(&db, "base", query, 5, None)
                .unwrap()
                .into_iter()
                .map(|hit| match hit {
                    Found::Symbol { hit, .. } => hit.path,
                    Found::File { path, .. } | Found::Dir { path, .. } => path,
                })
                .collect()
        };
        assert_eq!(paths("total"), ["src/b.ts", "tests/a.test.ts", "src/c.ts"]);
        // A test alone of the name typed, its letter case included, is still first of all.
        db.execute(
            "UPDATE symbols SET name = 'Total' WHERE path = 'src/b.ts'",
            [],
        )
        .unwrap();
        assert_eq!(paths("total")[0], "tests/a.test.ts");
    }

    #[test]
    fn a_file_or_folder_of_tests_alone_follows_those_with_product_code_of_its_name() {
        let db = graph_of(&[]);
        for path in ["a/tests/box/one.ts", "b/box/two.ts", "b/box/tests/one.ts"] {
            add_described(&db, path, path, "x");
        }
        for path in ["a/tests/box", "b/box", "c/box"] {
            db.execute("INSERT INTO dirs (layer, path) VALUES ('base', ?)", [path])
                .unwrap();
        }
        let paths = |query: &str| -> Vec<String> {
            find(&db, "base", query, 3, None)
                .unwrap()
                .into_iter()
                .map(|hit| match hit {
                    Found::File { path, .. } | Found::Dir { path, .. } => path,
                    Found::Symbol { hit, .. } => hit.path,
                })
                .collect()
        };
        assert_eq!(paths("box"), ["b/box", "c/box", "a/tests/box"]);
        add_described(&db, "z/one.ts", "z", "x");
        assert_eq!(
            paths("one.ts"),
            ["z/one.ts", "a/tests/box/one.ts", "b/box/tests/one.ts"]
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
        let step = Lanes {
            product: vec![
                symbol("key", "setting"),
                dir("d"),
                symbol("card", "selector"),
                symbol("code", "function"),
            ],
            test: vec![],
        };
        assert_eq!(
            code_first(step),
            [
                symbol("code", "function"),
                dir("d"),
                symbol("card", "selector"),
                symbol("key", "setting")
            ]
        );
    }

    #[test]
    fn a_settings_key_follows_the_code_of_its_step_and_lifts_no_test_over_a_file() {
        let step = Lanes {
            product: vec![symbol("key", "setting"), dir("d")],
            test: vec![symbol("test", "function"), symbol("key2", "setting")],
        };
        assert_eq!(
            code_first(step),
            [
                dir("d"),
                symbol("test", "function"),
                symbol("key", "setting"),
                symbol("key2", "setting")
            ]
        );
        // With no code at all, the keys keep their places.
        let keys = Lanes {
            product: vec![symbol("key", "setting"), dir("d")],
            test: vec![],
        };
        assert_eq!(code_first(keys), [symbol("key", "setting"), dir("d")]);
    }

    /// Adds a node of `kind` in a file of its own, found by the words of `terms`.
    fn add_found_node(db: &Connection, path: &str, kind: &str, qualified_name: &str, terms: &str) {
        let name = qualified_name.trim_start_matches(['.', '#']);
        add_node(db, path, kind, qualified_name, name);
        db.execute(
            "INSERT INTO symbols_fts (symbol_id, layer, terms, doc, signature) VALUES (last_insert_rowid(), 'base', ?1, '', '')",
            [terms],
        )
        .unwrap();
    }

    #[test]
    fn what_the_query_names_comes_before_more_code_matches_than_the_pool_holds() {
        let db = graph_of(&[]);
        for i in 0..150 {
            let name = format!("code{i}");
            add_described(&db, &format!("src/c{i}.ts"), &name, "build steps card jobs");
        }
        add_found_node(&db, "ci.yml", "setting", "build.steps", "build steps");
        add_found_node(&db, "ci.yml", "setting", "jobs", "jobs");
        add_found_node(&db, "a.css", "selector", ".card", "card");
        for (query, key) in [
            ("build.steps", "build.steps"),
            ("BUILD.STEPS", "build.steps"),
            ("jobs", "jobs"),
            (".card", "card"),
            ("card", "card"),
        ] {
            for k in [1, 8, 10, 50] {
                assert_eq!(found(&db, query, k)[0], key, "{query}, k {k}");
            }
        }
        // By its words alone, the key follows the code.
        assert!(found(&db, "build steps", 10)[0].starts_with("code"));
    }

    #[test]
    fn code_of_the_same_name_comes_before_the_key_and_both_before_the_word_matches() {
        let db = graph_of(&[
            ("a.ts", "server.port"),
            ("a.ts", "Client.Port"),
            ("tests/a.test.ts", "retry"),
            ("a.ts", "Theme"),
        ]);
        for i in 0..150 {
            let name = format!("code{i}");
            add_described(
                &db,
                &format!("src/c{i}.ts"),
                &name,
                "server client port retry theme",
            );
        }
        for key in ["server.port", "client.port", "retry", "theme"] {
            add_found_node(&db, "a.json", "setting", key, key);
        }
        let kinds = |query: &str| -> Vec<String> {
            find(&db, "base", query, 10, None)
                .unwrap()
                .into_iter()
                .take(2)
                .map(|hit| match hit {
                    Found::Symbol { hit, .. } => format!("{} {}", hit.kind, hit.qualified_name),
                    other => format!("{other:?}"),
                })
                .collect()
        };
        assert_eq!(
            kinds("server.port"),
            ["function server.port", "setting server.port"]
        );
        assert_eq!(kinds("retry"), ["function retry", "setting retry"]);
        // In another letter case, code comes before a bare key and after one written in full.
        assert_eq!(kinds("theme"), ["function Theme", "setting theme"]);
        assert_eq!(
            kinds("client.port"),
            ["setting client.port", "function Client.Port"]
        );
    }

    #[test]
    fn a_key_only_its_words_match_follows_the_code_of_its_own_step() {
        let db = graph_of(&[]);
        add_found_node(&db, "a.json", "setting", "lamp.shade.wide", "lamp shade");
        add_described(&db, "tests/both.test.ts", "both", "lamp shade");
        add_described(&db, "src/lamp.ts", "lampOnly", "lamp");
        assert_eq!(
            found(&db, "lamp shade", 5),
            ["both", "lamp.shade.wide", "lampOnly"]
        );
    }

    #[test]
    fn a_file_named_without_its_extension_comes_after_the_full_names() {
        let db = graph_of(&[("src/z.ts", "test_box")]);
        for i in 0..60 {
            let name = format!("code{i}");
            add_described(&db, &format!("src/c{i}.ts"), &name, "test box ignore");
        }
        for path in [
            "tests/test_box.py",
            "src/test_box.rs",
            "a/test_box",
            "a/test_box.d/one.ts",
            "a/xtest_box.py",
            "a/test_box.fixture.ts",
            "a/.ignore",
        ] {
            add_described(&db, path, path, "x");
        }
        db.execute_batch("INSERT INTO dirs (layer, path) VALUES ('base', 'b/test_box')")
            .unwrap();
        let places = |query: &str, k: i64| -> Vec<String> {
            find(&db, "base", query, k, None)
                .unwrap()
                .into_iter()
                .map(|hit| match hit {
                    Found::File { path, .. } | Found::Dir { path, .. } => path,
                    Found::Symbol { hit, .. } => hit.name,
                })
                .collect()
        };
        let named = [
            "test_box",
            "a/test_box",
            "b/test_box",
            "src/test_box.rs",
            "tests/test_box.py",
        ];
        assert_eq!(places("test_box", 5), named);
        assert_eq!(places("Test_Box", 5), named);
        assert!(places("test_box", 6)[5].starts_with("code"));
        assert_eq!(places("tests/test_box", 1), ["tests/test_box.py"]);
        assert_eq!(places("test_box.fixture", 1), ["a/test_box.fixture.ts"]);
        // A name that is a dot and no more has no extension to leave out.
        assert!(!places("a/", 5).contains(&"a/.ignore".to_string()));
    }
}
