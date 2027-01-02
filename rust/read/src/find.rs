//! Where X lives: the search by words over symbols and files, with its helpers.
use crate::areas::{self, Area, AreaFilter, SymbolAt, TEST_LANE, TestCode};
use crate::constructors::{self, TypesOfName};
use crate::js_text::js_trim;
use crate::word_endings::other_endings;
use crate::words::{is_long, query_words, starts_word};
use rusqlite::types::{FromSql, ToSql};
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::Hash;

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

/// Whether the name is the row's in exactly its letters: its full name, its stored short name, or what its
/// full name ends in after a dot.
pub(crate) fn is_named(row: &SymbolRow, name: &str) -> bool {
    row.name == name
        || row
            .qualified_name
            .strip_suffix(name)
            .is_some_and(|before| before.is_empty() || before.ends_with('.'))
}

/// The symbols a name given to a lookup stands for, in the file `path` when given. The first step that
/// finds code answers:
/// 1. the code whose full or stored short name it is exactly, since the languages the graph reads tell
///    names apart by case, with the types a constructor leads to;
/// 2. the code whose full name ends in `.` and exactly the name, as `n.Status` does for `Status`;
/// 3. the code whose full or stored short name it is by letter case ignored.
///
/// Code whose full name only ends in the name by letter case ignored is no answer: the name may mean code
/// the graph does not hold, so that code is only the first of the nearest names (`near::nearest_names`).
///
/// A settings key or a selector answers only for a name no code has in any of them, the exact names
/// first, or when written in full, a selector with its mark or a key below another with its path, unless
/// code has exactly that name: such code answers first, alone. A name a type shares with its own
/// constructors means the type.
pub fn symbol_rows_named(
    db: &Connection,
    layer: &str,
    name: &str,
    path: Option<&str>,
) -> rusqlite::Result<Vec<SymbolRow>> {
    Ok(named_rows(db, layer, name, path)?.rows)
}

/// How the rows of a lookup have its name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NameMatch {
    /// In exactly its letters, as the full or stored short name, a type a constructor leads to included.
    Exact,
    /// In exactly its letters, as what the full name ends in after a dot.
    Ending,
    /// In another letter case.
    OtherCase,
}

/// The symbols a name stands for and how they have it, none when there are none, and how many
/// selectors and settings keys of that name the code among them left out. `constructors` are those
/// that gave way to their type.
pub struct NamedRows {
    pub rows: Vec<SymbolRow>,
    pub matched: Option<NameMatch>,
    pub left_out: usize,
    pub constructors: Vec<SymbolRow>,
}

/// The references `e` written as `name`, as SQL with its values: those to the whole name, and those of
/// the member it ends in on the receiver written before it.
pub(crate) fn written_as(name: &str) -> (String, Vec<String>) {
    // A dot neither first nor last: `receiver.member`, or the whole name.
    if let Some(dot) = name.rfind('.')
        && dot > 0
        && dot + 1 < name.len()
    {
        let (receiver, member) = (&name[..dot], &name[dot + 1..]);
        // The list of names is what the index `edges_name` serves; an OR of the two alone reads every edge.
        return (
            "e.dst_name IN (?, ?) AND (e.dst_name = ? OR e.hint = ?)".to_string(),
            [name, member, name, receiver].map(str::to_string).to_vec(),
        );
    }
    ("e.dst_name = ?".to_string(), vec![name.to_string()])
}

/// Whether the project writes `name` in exactly these letters in one of `references`, an SQL condition
/// on the edge `e`.
pub(crate) fn is_written(
    db: &Connection,
    layer: &str,
    name: &str,
    references: &str,
) -> rusqlite::Result<bool> {
    let (condition, values) = written_as(name);
    let sql = format!(
        "SELECT EXISTS (SELECT 1 FROM edges e WHERE e.layer = ? AND ({condition}) AND ({references}))"
    );
    let values = std::iter::once(layer).chain(values.iter().map(String::as_str));
    db.prepare_cached(&sql)?
        .query_row(params_from_iter(values), |row| row.get(0))
}

/// `symbol_rows_named` with how the rows have the name and the count of what it left out.
pub fn named_rows(
    db: &Connection,
    layer: &str,
    name: &str,
    path: Option<&str>,
) -> rusqlite::Result<NamedRows> {
    let ByTypes {
        mut rows,
        mut constructors,
    } = types_for_constructors(
        db,
        layer,
        symbol_rows_in_any_case(db, layer, name)?,
        name,
        path,
    )?;
    if let Some(path) = path {
        rows.retain(|row| row.path == path);
    }
    let exact = |row: &SymbolRow| is_named(row, name);
    let mut by_ending = false;
    if !rows
        .iter()
        .any(|row| row.is_code() && exact(row) || in_full(&row.qualified_name, name))
    {
        let (ending, of_types) = without_own_constructors(
            db,
            code_ending_in(db, layer, name)?
                .into_iter()
                .filter(|row| exact(row) && path.is_none_or(|path| row.path == path))
                .collect(),
        )?;
        if !ending.is_empty() {
            by_ending = true;
            constructors.extend(of_types);
            rows.splice(0..0, ending);
        }
    }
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
    let any_exact = rows.iter().any(exact);
    if any_exact {
        rows.retain(exact);
        constructors.retain(exact);
    }
    let matched = (!rows.is_empty()).then_some(match (any_exact, by_ending) {
        (true, false) => NameMatch::Exact,
        (true, true) => NameMatch::Ending,
        (false, _) => NameMatch::OtherCase,
    });
    Ok(NamedRows {
        rows,
        matched,
        left_out,
        constructors,
    })
}

/// What a name stands for once each constructor it reaches by its type's short name gave way to the type.
struct ByTypes {
    rows: Vec<SymbolRow>,
    constructors: Vec<SymbolRow>,
}

/// `rows` with each constructor asked for by its type's short name replaced by the type, and the other
/// types of that short name beside it. One whose type is not in the file `path`, when given, stays.
fn types_for_constructors(
    db: &Connection,
    layer: &str,
    rows: Vec<SymbolRow>,
    name: &str,
    path: Option<&str>,
) -> rusqlite::Result<ByTypes> {
    let TypesOfName {
        mut of_constructor,
        below,
    } = constructors::types_of_name(db, layer, &rows, name)?;
    let mut listed: HashSet<i64> = rows.iter().map(|row| row.id).collect();
    let mut brought_in: Vec<SymbolRow> = Vec::new();
    let mut constructors = Vec::new();
    let mut kept = Vec::with_capacity(rows.len());
    let mut bring_in = |mut types: Vec<SymbolRow>| {
        types.retain(|row| path.is_none_or(|path| row.path == path));
        let any = !types.is_empty();
        brought_in.extend(types.into_iter().filter(|row| listed.insert(row.id)));
        any
    };
    for row in rows {
        if bring_in(of_constructor.remove(&row.id).unwrap_or_default()) {
            constructors.push(row);
        } else {
            kept.push(row);
        }
    }
    bring_in(below);
    // After the code the name finds itself, and before the selectors and the settings keys.
    let after_code = kept.partition_point(SymbolRow::is_code);
    kept.splice(after_code..after_code, brought_in);
    Ok(ByTypes {
        rows: kept,
        constructors,
    })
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

/// The code whose full name ends in `.` and `name`, case ignored, unnamed functions left out. The words of
/// the search index cannot find it: a name typed in other letters splits into other words, and `_` has
/// none. So every full name is compared, in its index alone.
pub(crate) fn code_ending_in(
    db: &Connection,
    layer: &str,
    name: &str,
) -> rusqlite::Result<Vec<SymbolRow>> {
    if name.is_empty() {
        return Ok(Vec::new());
    }
    db.prepare_cached(&format!(
        "WITH ending AS MATERIALIZED (
           SELECT id FROM symbols WHERE layer = ?1 AND substr(qualified_name, -length(?2)) = ?2 COLLATE NOCASE)
         SELECT {SYMBOL_ROW_COLUMNS} FROM ending CROSS JOIN symbols s ON s.id = ending.id
         WHERE s.kind NOT IN ('{FILE_KIND}', '{SETTING_KIND}', '{SELECTOR_KIND}') AND s.unnamed = 0
         ORDER BY s.exported DESC, s.path, s.id"
    ))?
    .query_map(params![layer, format!(".{name}")], symbol_row)?
    .collect()
}

/// `rows` without the constructors of the types among them, and those constructors: the names of a type
/// and of its constructor end alike when the type has the name of what it is written in, as `n.A.A` and
/// `n.A.A.A` do for `A.A`.
pub(crate) fn without_own_constructors(
    db: &Connection,
    rows: Vec<SymbolRow>,
) -> rusqlite::Result<(Vec<SymbolRow>, Vec<SymbolRow>)> {
    let named_twice: Vec<i64> = rows
        .iter()
        .filter(|row| constructors::class_named_twice(row).is_some())
        .map(|row| row.id)
        .collect();
    let classes = constructors::classes_of_constructors(db, &named_twice)?;
    let listed: HashSet<i64> = rows.iter().map(|row| row.id).collect();
    Ok(rows.into_iter().partition(|row| {
        classes
            .get(&row.id)
            .is_none_or(|class| !listed.contains(class))
    }))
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

/// `text` as a phrase of a full-text query.
fn quoted(text: &str) -> String {
    format!("\"{text}\"")
}

/// A word of a query as the search tables are asked for it.
#[derive(Clone)]
struct SearchWord {
    /// The word as typed, which finds every word that starts with it.
    text: String,
    /// The word's other endings, each a whole word.
    endings: Vec<String>,
}

impl SearchWord {
    fn new(word: String) -> SearchWord {
        SearchWord {
            endings: other_endings(&word),
            text: word,
        }
    }

    fn typed(&self) -> String {
        format!("{}*", quoted(&self.text))
    }

    fn any_form(&self) -> String {
        let endings = self.endings.iter().map(|ending| quoted(ending));
        let forms: Vec<String> = std::iter::once(self.typed()).chain(endings).collect();
        format!("({})", forms.join(" OR "))
    }
}

/// `ftsQuery`: the words of a query as typed, joined by `joiner`.
fn typed_query(words: &[SearchWord], joiner: &str) -> String {
    let typed: Vec<String> = words.iter().map(SearchWord::typed).collect();
    typed.join(&format!(" {joiner} "))
}

/// The words of a query, each as typed or with another ending, joined by `joiner`.
fn fts_query<'a>(words: impl IntoIterator<Item = &'a SearchWord>, joiner: &str) -> String {
    let words: Vec<String> = words.into_iter().map(SearchWord::any_form).collect();
    words.join(&format!(" {joiner} "))
}

/// A query as a search by words reads it.
struct Query {
    words: Vec<SearchWord>,
    /// The whole query in lower case when it is one word being typed: it holds no space.
    typed: Option<String>,
    /// The words that tell the graph's rows apart, and the common ones (`COMMON_SHARE`).
    telling: Vec<SearchWord>,
    common: Vec<String>,
}

/// A word is common when more than this share of the graph's symbols, files and folders hold it, and
/// more of them than a search can list: it tells one from the others too little to find code by.
const COMMON_SHARE: f64 = 0.02;

impl Query {
    fn new(db: &Connection, text: &str) -> rusqlite::Result<Query> {
        let words: Vec<SearchWord> = query_words(text).into_iter().map(SearchWord::new).collect();
        let mut rows = 0;
        for table in TABLES {
            rows += table.rows(db)?;
        }
        let most = FIND_MAX.max((COMMON_SHARE * rows as f64) as i64);
        let mut telling = Vec::new();
        let mut common = Vec::new();
        for word in &words {
            let mut held = 0;
            for table in TABLES {
                held += table.count(db, &word.any_form())?;
            }
            if held > most {
                common.push(word.text.clone());
            } else {
                telling.push(word.clone());
            }
        }
        // Letter by letter, as `Name` is: a whole text's last Σ would become ς.
        let typed: String = text.chars().flat_map(char::to_lowercase).collect();
        let is_one = !typed.contains(char::is_whitespace) && typed.contains(char::is_alphanumeric);
        Ok(Query {
            words,
            typed: (is_one && is_long(&typed)).then_some(typed),
            telling,
            common,
        })
    }
}

/// A name as a word being typed is compared with it: in lower case, with where its words start, by
/// the rule the search tables' words are split by.
struct Name {
    folded: String,
    starts: Vec<usize>,
}

impl Name {
    fn new(name: &str) -> Name {
        let mut folded = String::with_capacity(name.len());
        let mut starts = Vec::new();
        let mut previous = None;
        for c in name.chars() {
            if starts_word(previous, c) {
                starts.push(folded.len());
            }
            folded.extend(c.to_lowercase());
            previous = Some(c);
        }
        Name { folded, starts }
    }

    fn holds_typed(&self, typed: &str) -> Option<MatchedBy> {
        if !self.folded.contains(typed) {
            return None;
        }
        let starts = self.folded.starts_with(typed)
            || self
                .starts
                .iter()
                .any(|at| self.folded[*at..].starts_with(typed));
        Some(if starts {
            MatchedBy::NameStart
        } else {
            MatchedBy::NamePart
        })
    }

    /// Whether a word of the name starts with the word, or is another ending of it.
    fn holds_word(&self, word: &SearchWord) -> bool {
        let ends = |at: usize| {
            self.starts.contains(&at)
                || !self.folded[at..]
                    .chars()
                    .next()
                    .is_some_and(char::is_alphanumeric)
        };
        self.starts.iter().any(|at| {
            let rest = &self.folded[*at..];
            rest.starts_with(&word.text)
                || word
                    .endings
                    .iter()
                    .any(|ending| rest.starts_with(ending) && ends(at + ending.len()))
        })
    }
}

/// A table of the full-text search: the columns that name a row, that describe it and that a
/// score reads, and how a row of it scores by bm25, the lower the better, the second score for the
/// rows the first leaves equal.
struct SearchTable {
    name: &'static str,
    /// The column that tells which row of `symbols`, `files` or `dirs` a row is.
    key: &'static str,
    /// The column of the text that describes the row.
    described: &'static str,
    scores: &'static str,
    /// Reads the key and the name in full of every row of a layer: a qualified name, or a path.
    names: &'static str,
    /// What stands between the parts of a name in full; a query without it is of the last part.
    separator: char,
}

/// A symbol matched only through its signature ranks after every one matched by its name or doc.
const SYMBOLS_TABLE: SearchTable = SearchTable {
    name: "symbols_fts",
    key: "symbol_id",
    described: "doc",
    scores: "bm25(symbols_fts, 0, 0, 1, 1, 0), bm25(symbols_fts)",
    names: "SELECT id, qualified_name FROM symbols WHERE layer = ?",
    separator: '.',
};
const FILES_TABLE: SearchTable = SearchTable {
    name: "files_fts",
    key: "path",
    described: "summary",
    scores: "bm25(files_fts), 0.0",
    names: "SELECT path, path FROM files WHERE layer = ?",
    separator: '/',
};
const DIRS_TABLE: SearchTable = SearchTable {
    name: "dirs_fts",
    key: "path",
    described: "summary",
    scores: "bm25(dirs_fts), 0.0",
    names: "SELECT path, path FROM dirs WHERE layer = ?",
    separator: '/',
};
const TABLES: [&SearchTable; 3] = [&SYMBOLS_TABLE, &FILES_TABLE, &DIRS_TABLE];

/// The most another ending of a word counts beside the word as typed, so that of two rows alike in all
/// else the one with the word as typed comes first.
const ENDING_SHARE: f64 = 0.99;

/// How rare FTS5's bm25 takes a phrase to be that `matches` of the table's `rows` hold: its inverse
/// document frequency.
fn rarity(rows: i64, matches: i64) -> f64 {
    let (rows, matches) = (rows as f64, matches as f64);
    ((rows - matches + 0.5) / (matches + 0.5)).ln().max(1e-6)
}

/// How a hit matches a word being typed, the best first (CODE_GRAPH.md, "Answers and the Code page").
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum MatchedBy {
    /// The name, or a word of it, starts with what was typed.
    NameStart,
    /// The name holds what was typed elsewhere.
    NamePart,
    /// The name's words are the words typed, with another ending or in another order.
    NameWords,
    /// The doc or the summary holds the words.
    Description,
    /// Only the path, the container or the kind holds the words.
    Path,
    Signature,
}

/// A row that matches words, with its scores, the lower the better.
struct Match<K> {
    key: K,
    score: (f64, f64),
    /// Whether only its signature holds a word.
    by_signature: bool,
}

/// A row of a list, best first.
struct Ranked<K> {
    key: K,
    /// How it matches the word being typed; `None` for a query of several words.
    by: Option<MatchedBy>,
    /// Whether the match tells little, so the row follows every other row of its step, test code too.
    last: bool,
}

/// A row's key in its table: a symbol's id, or a path.
trait Key: FromSql + ToSql + Hash + Eq + Ord + Clone {}
impl<K: FromSql + ToSql + Hash + Eq + Ord + Clone> Key for K {}

impl SearchTable {
    fn count(&self, db: &Connection, matching: &str) -> rusqlite::Result<i64> {
        let name = self.name;
        db.prepare_cached(&format!("SELECT count(*) FROM {name} WHERE {name} MATCH ?"))?
            .query_row([matching], |row| row.get(0))
    }

    fn rows(&self, db: &Connection) -> rusqlite::Result<i64> {
        db.query_row(
            &format!("SELECT count(*) FROM {}_docsize", self.name),
            [],
            |row| row.get(0),
        )
    }

    /// What to take off the scores of the rows that hold another ending of a word, by row. bm25 scores
    /// a phrase by how rare it is, so an ending rarer than the word as typed would rank above it; with
    /// this off, it scores just below.
    fn rarer_endings(
        &self,
        db: &Connection,
        words: &[SearchWord],
    ) -> rusqlite::Result<HashMap<i64, (f64, f64)>> {
        let SearchTable { name, scores, .. } = self;
        let mut off = HashMap::new();
        if words.iter().all(|word| word.endings.is_empty()) {
            return Ok(off);
        }
        let rows = self.rows(db)?;
        let mut matched = db.prepare_cached(&format!(
            "SELECT rowid, {scores} FROM {name} WHERE {name} MATCH ?"
        ))?;
        for word in words {
            let typed = self.count(db, &word.typed())?;
            for ending in &word.endings {
                let ending = quoted(ending);
                let held = self.count(db, &ending)?;
                let most = ENDING_SHARE * rarity(rows, typed) / rarity(rows, held);
                if held == 0 || typed == 0 || most > 1.0 {
                    continue;
                }
                let share = 1.0 - most;
                let mut found = matched.query([&ending])?;
                while let Some(row) = found.next()? {
                    let less = off.entry(row.get(0)?).or_insert((0.0, 0.0));
                    less.0 += share * row.get::<_, f64>(1)?;
                    less.1 += share * row.get::<_, f64>(2)?;
                }
            }
        }
        Ok(off)
    }

    /// The keys of the layer's rows that match.
    fn keys<K: Key>(
        &self,
        db: &Connection,
        layer: &str,
        matching: &str,
    ) -> rusqlite::Result<HashSet<K>> {
        let SearchTable { name, key, .. } = self;
        db.prepare_cached(&format!(
            "SELECT {key} FROM {name} WHERE {name} MATCH ? AND layer = ?"
        ))?
        .query_map(params![matching, layer], |row| row.get(0))?
        .collect()
    }

    /// The rows of `layer` that match the words joined by `joiner`, best first.
    fn matches<K: Key>(
        &self,
        db: &Connection,
        layer: &str,
        words: &[SearchWord],
        joiner: &str,
    ) -> rusqlite::Result<Vec<Match<K>>> {
        if words.is_empty() {
            return Ok(Vec::new());
        }
        let SearchTable {
            name, key, scores, ..
        } = self;
        let off = self.rarer_endings(db, words)?;
        let mut rows: Vec<Match<K>> = db
            .prepare(&format!(
                "SELECT rowid, {scores}, {key} FROM {name} WHERE {name} MATCH ? AND layer = ?"
            ))?
            .query_map(params![fts_query(words, joiner), layer], |row| {
                let (first, second) = off.get(&row.get(0)?).copied().unwrap_or_default();
                let score: f64 = row.get(1)?;
                Ok(Match {
                    key: row.get(3)?,
                    score: (score - first, row.get::<_, f64>(2)? - second),
                    by_signature: score == 0.0,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        rows.sort_by(|a, b| {
            let (a, b) = (a.score, b.score);
            a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1))
        });
        Ok(rows)
    }

    /// The rows of `layer` that match the query's words joined by `joiner`, best first. Those that hold
    /// only common words are listed last.
    fn ranked<K: Key>(
        &self,
        db: &Connection,
        layer: &str,
        query: &Query,
        joiner: &str,
    ) -> rusqlite::Result<Vec<Ranked<K>>> {
        if let Some(typed) = query.typed.as_deref().filter(|_| joiner == "AND") {
            return self.ranked_as_typed(db, layer, &query.words, typed);
        }
        let telling: HashSet<K> = if query.telling.is_empty() {
            HashSet::new()
        } else {
            self.keys(db, layer, &fts_query(&query.telling, "OR"))?
        };
        let mut rows: Vec<Ranked<K>> = self
            .matches::<K>(db, layer, &query.words, joiner)?
            .into_iter()
            .map(|row| Ranked {
                last: !telling.contains(&row.key),
                key: row.key,
                by: None,
            })
            .collect();
        rows.sort_by_key(|row| row.last);
        Ok(rows)
    }

    /// The rows of `layer` whose name holds `typed` or that match its words, by how they match
    /// (`MatchedBy`), in each the word as typed before its other endings, then the shorter name first. Every row is ranked, so none is cut before its place is
    /// known.
    fn ranked_as_typed<K: Key>(
        &self,
        db: &Connection,
        layer: &str,
        words: &[SearchWord],
        typed: &str,
    ) -> rusqlite::Result<Vec<Ranked<K>>> {
        struct Row {
            by: MatchedBy,
            /// Whether it holds a word with another ending only.
            by_ending: bool,
            /// The letters of the name, and whether what was typed is past its start.
            name: (usize, bool),
            /// The row's place by bm25.
            at: usize,
        }
        let matches = self.matches::<K>(db, layer, words, "AND")?;
        let (described, as_typed): (HashSet<K>, HashSet<K>) = if matches.is_empty() {
            Default::default()
        } else {
            let any = fts_query(words, "AND");
            (
                self.keys(db, layer, &format!("{} : ({any})", self.described))?,
                self.keys(db, layer, &typed_query(words, "AND"))?,
            )
        };
        let unmatched = matches.len();
        let mut rows: HashMap<K, Row> = HashMap::new();
        for (at, row) in matches.into_iter().enumerate() {
            let by = if described.contains(&row.key) {
                MatchedBy::Description
            } else if row.by_signature {
                MatchedBy::Signature
            } else {
                MatchedBy::Path
            };
            let found = Row {
                by,
                by_ending: !as_typed.contains(&row.key),
                name: (0, false),
                at,
            };
            rows.insert(row.key, found);
        }
        let mut statement = db.prepare_cached(self.names)?;
        let mut names = statement.query([layer])?;
        while let Some(row) = names.next()? {
            let text = row.get_ref(1)?.as_str()?;
            let text = if typed.contains(self.separator) {
                text
            } else {
                text.rsplit(self.separator).next().unwrap_or(text)
            };
            let name = Name::new(text);
            let by = name.holds_typed(typed);
            let key = row.get(0)?;
            let place = (name.folded.chars().count(), !name.folded.starts_with(typed));
            if let Some(row) = rows.get_mut(&key) {
                let words = || {
                    let all = words.iter().all(|word| name.holds_word(word));
                    all.then_some(MatchedBy::NameWords)
                };
                row.by = by.or_else(words).unwrap_or(row.by);
                if by.is_some() {
                    row.by_ending = false;
                }
                // A description says more by its words than its name's length does.
                if row.by != MatchedBy::Description {
                    row.name = place;
                }
            } else if let Some(by) = by {
                let found = Row {
                    by,
                    by_ending: false,
                    name: place,
                    at: unmatched,
                };
                rows.insert(key, found);
            }
        }
        let mut rows: Vec<(K, Row)> = rows.into_iter().collect();
        rows.sort_by(|(a_key, a), (b_key, b)| {
            let order = |row: &Row| (row.by, row.by_ending, row.name, row.at);
            order(a).cmp(&order(b)).then_with(|| a_key.cmp(b_key))
        });
        Ok(rows
            .into_iter()
            .map(|(key, row)| Ranked {
                key,
                by: Some(row.by),
                last: row.by >= MatchedBy::Path,
            })
            .collect())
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

/// A row of a list as it is read: how it matches the word being typed, and its hit, `None` for a row
/// that is never a hit.
type ReadHit = rusqlite::Result<Option<(Option<MatchedBy>, Hit)>>;

/// One list's hits, each with its group and its rank among the hits of its lane and group read unfiltered.
type RankedHits = Vec<(Option<MatchedBy>, usize, Hit)>;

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
    rows: impl Iterator<Item = ReadHit>,
    pool: i64,
    kept: Option<KeptRow>,
    is_test: impl Fn(&Hit) -> rusqlite::Result<bool>,
) -> rusqlite::Result<Lanes<RankedHits>> {
    let pool = usize::try_from(pool).unwrap_or(usize::MAX);
    let mut lanes = Lanes::<RankedHits>::default();
    // Of each lane: the group being read, the hits of it read, and how many of the lane's were taken
    // that are not keys and that are.
    let mut counts = Lanes::<(Option<MatchedBy>, usize, [usize; 2])>::default();
    for row in rows {
        let Some((group, hit)) = row? else { continue };
        let (hits, (read, rank, taken)) = if is_test(&hit)? {
            (&mut lanes.test, &mut counts.test)
        } else {
            (&mut lanes.product, &mut counts.product)
        };
        if *read != group {
            (*read, *rank) = (group, 0);
        }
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
        hits.push((group, at, hit));
        if counts.product.2[0] >= pool {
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

/// Takes the best hits of a list's rows, apart by lane (`take_ranked`).
type Take<'a> =
    dyn Fn(&mut dyn Iterator<Item = ReadHit>) -> rusqlite::Result<Lanes<RankedHits>> + 'a;

/// `ftsHits`: the full-text hits of symbols, files and directories, each ranked in its own list, the
/// three lists merged by reciprocal rank fusion, product code and test code apart; first those that
/// tell, then those listed last (`Ranked::last`). With `kept`, each list is read on until `pool` of
/// its hits pass it.
fn fts_hits(
    db: &Connection,
    layer: &str,
    query: &Query,
    joiner: &str,
    pool: i64,
    kept: Option<KeptRow>,
    tests: &TestCode,
) -> rusqlite::Result<[Lanes<Vec<Hit>>; 2]> {
    let is_test = |hit: &Hit| match hit {
        Hit::Symbol(symbol) => tests.holds(symbol.at()),
        Hit::File { lane, .. } => Ok(lane == TEST_LANE),
        Hit::Dir { path, .. } => is_test_folder(db, layer, path),
    };
    // A list is ranked by its rows' keys alone, and a hit's columns are read as the list is walked.
    fn listed<K: Key>(
        (db, layer, query, joiner): (&Connection, &str, &Query, &str),
        table: &SearchTable,
        sql: &str,
        hit_of: fn(&rusqlite::Row) -> rusqlite::Result<Hit>,
        take: &Take,
    ) -> rusqlite::Result<[Lanes<RankedHits>; 2]> {
        let mut row = db.prepare_cached(sql)?;
        let ranked = table.ranked::<K>(db, layer, query, joiner)?;
        let last = ranked.partition_point(|ranked| !ranked.last);
        let mut part = |ranked: &[Ranked<K>]| {
            take(&mut ranked.iter().map(|ranked| {
                let hit = row
                    .query_row(params![ranked.key, layer], hit_of)
                    .optional()?;
                Ok(hit.map(|hit| (ranked.by, hit)))
            }))
        };
        Ok([part(&ranked[..last])?, part(&ranked[last..])?])
    }
    let asked = (db, layer, query, joiner);
    let take = |rows: &mut dyn Iterator<Item = _>| take_ranked(rows, pool, kept, is_test);
    let symbols = listed::<i64>(
        asked,
        &SYMBOLS_TABLE,
        &format!(
            "SELECT {SYMBOL_COLUMNS} FROM symbols s
             WHERE s.id = ? AND s.layer = ? AND s.kind <> '{FILE_KIND}' AND s.unnamed = 0"
        ),
        |row| Ok(Hit::Symbol(symbol_hit(row)?)),
        &take,
    )?;
    let files = listed::<String>(
        asked,
        &FILES_TABLE,
        "SELECT path, summary, lane FROM files WHERE path = ? AND layer = ?",
        |row| {
            Ok(Hit::File {
                path: row.get(0)?,
                summary: row.get(1)?,
                lane: row.get(2)?,
            })
        },
        &take,
    )?;
    let dirs = listed::<String>(
        asked,
        &DIRS_TABLE,
        "SELECT path, summary FROM dirs WHERE path = ? AND layer = ?",
        |row| {
            Ok(Hit::Dir {
                path: row.get(0)?,
                summary: row.get(1)?,
            })
        },
        &take,
    )?;
    let fused = |symbols: Lanes<_>, files: Lanes<_>, dirs: Lanes<_>| Lanes {
        product: fuse_ranks(vec![symbols.product, files.product, dirs.product]),
        test: fuse_ranks(vec![symbols.test, files.test, dirs.test]),
    };
    let ([symbols, last_symbols], [files, last_files], [dirs, last_dirs]) = (symbols, files, dirs);
    Ok([
        fused(symbols, files, dirs),
        fused(last_symbols, last_files, last_dirs),
    ])
}

/// `fuseRanks`: each list ranked best first, merged group by group, in each by reciprocal rank
/// fusion; the sort is stable, so a tie keeps the lists' order. Only each hit's rank in its list
/// counts, never its bm25 score.
fn fuse_ranks(lists: Vec<RankedHits>) -> Vec<Hit> {
    let mut scored: Vec<(Option<MatchedBy>, f64, Hit)> = lists
        .into_iter()
        .flatten()
        .map(|(group, i, hit)| (group, 1.0 / (RRF_K + i as f64 + 1.0), hit))
        .collect();
    scored.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.total_cmp(&a.1)));
    scored.into_iter().map(|(_, _, hit)| hit).collect()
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

/// What a search answers.
#[derive(Debug, Default, PartialEq)]
pub struct Search {
    pub hits: Vec<Found>,
    /// The query's common words, when it has several words, no hit is named by it, and each hit holds
    /// just one of its words, a common one: the hits then say little of what was asked for. Else empty.
    pub only_common_words: Vec<String>,
}

/// `find(db, layer, query, k, filter)`: what the query names exactly, then the matches of every word,
/// then those of any word, product code before test code in each (CODE_GRAPH.md, "Answers and the Code page").
pub fn find(
    db: &Connection,
    layer: &str,
    query: &str,
    k: i64,
    filter: Option<&AreaFilter>,
) -> rusqlite::Result<Search> {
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
    let named = hits.len();
    let mut add_matches = |steps: [Lanes<Vec<Hit>>; 2]| {
        steps.map(|mut step| {
            let before = hits.len();
            step.product.retain(|hit| seen.insert(hit.key()));
            step.test.retain(|hit| seen.insert(hit.key()));
            hits.extend(code_first(step));
            hits.len() - before
        })
    };
    let query = Query::new(db, trimmed)?;
    // Each list is drawn from the areas, so an area's hits that rank below the others' still fill it.
    let every = fts_hits(db, layer, &query, "AND", ranked, row_kept, &tests)?;
    let [mut telling, last] = add_matches(every);
    if query.typed.is_some() {
        telling += last;
    }
    // Counted as typed, so a search never loses a match of one word to another word's endings.
    if query.words.len() > 1
        && (query.typed.is_none() || telling < MIN_AND_HITS)
        && few_hold_every_word(db, layer, &query.words)?
    {
        let any = fts_hits(db, layer, &query, "OR", ranked, row_kept, &tests)?;
        telling += add_matches(any)[0];
    }
    hits.truncate(usize::try_from(limit).unwrap_or(usize::MAX));
    let only_common = named == 0
        && telling == 0
        && !hits.is_empty()
        && !holds_two_words(db, layer, &query.words, &hits)?;
    Ok(Search {
        hits: with_areas(db, layer, tests.areas(), hits)?,
        only_common_words: if only_common {
            query.common
        } else {
            Vec::new()
        },
    })
}

/// Whether one of the hits holds two of the words, in any of their forms, or the only one.
fn holds_two_words(
    db: &Connection,
    layer: &str,
    words: &[SearchWord],
    hits: &[Hit],
) -> rusqlite::Result<bool> {
    let mut held = vec![0; hits.len()];
    for word in words {
        let form = word.any_form();
        let symbols: HashSet<i64> = SYMBOLS_TABLE.keys(db, layer, &form)?;
        let files: HashSet<String> = FILES_TABLE.keys(db, layer, &form)?;
        let dirs: HashSet<String> = DIRS_TABLE.keys(db, layer, &form)?;
        for (hit, held) in hits.iter().zip(&mut held) {
            *held += usize::from(match hit {
                Hit::Symbol(symbol) => symbols.contains(&symbol.id),
                Hit::File { path, .. } => files.contains(path),
                Hit::Dir { path, .. } => dirs.contains(path),
            });
        }
    }
    Ok(held.into_iter().any(|held| held >= words.len().min(2)))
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
        Asked, Found, Hit, Lanes, Search, SymbolHit, SymbolRow, asked, clamped_limit, code_first,
        find, fuse_ranks, like_escaped, named_rows, symbol_rows_named, without_extension,
        written_as,
    };
    use crate::areas::{AreaFilter, is_test_path};
    use crate::near::nearest_names;
    use crate::words::split_words;
    use rusqlite::{Connection, params_from_iter};

    /// A graph of `outside` symbols in src/ whose words match "widget" better than the one symbol
    /// in the tests area does.
    fn graph_with_one_test_widget_below(outside: usize) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE files (layer TEXT, path TEXT, lane TEXT, summary TEXT DEFAULT '');
             CREATE TABLE dirs (layer TEXT, path TEXT, summary TEXT DEFAULT '');
             CREATE TABLE symbols (id INTEGER PRIMARY KEY, layer TEXT, path TEXT, kind TEXT, qualified_name TEXT,
               name TEXT, signature TEXT DEFAULT '', doc TEXT DEFAULT '', start_line INTEGER, end_line INTEGER, exported INTEGER DEFAULT 0, unnamed INTEGER DEFAULT 0,
               parent_id INTEGER, marked_test INTEGER DEFAULT 0, makes_objects INTEGER DEFAULT 0, constructs INTEGER DEFAULT 0);
             CREATE VIRTUAL TABLE symbols_fts USING fts5(symbol_id UNINDEXED, layer UNINDEXED, terms, doc, signature);
             CREATE VIRTUAL TABLE files_fts USING fts5(layer UNINDEXED, path UNINDEXED, terms, summary);
             CREATE VIRTUAL TABLE dirs_fts USING fts5(layer UNINDEXED, path UNINDEXED, terms, summary);
             CREATE TABLE areas (id TEXT, name TEXT, parent_id TEXT, include TEXT, exclude TEXT, builtin INTEGER);
             CREATE TABLE area_placements (area_id TEXT, path TEXT, qualified_name TEXT);
             CREATE TABLE edges (layer TEXT, dst_id INTEGER, dst_name TEXT, kind TEXT, hint TEXT, resolution TEXT, call_state TEXT);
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
        names(&find(db, "base", query, k, None).unwrap().hits)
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

    /// A graph of nested code, each stored under its full name alone, as the build stores all but a method.
    fn nested(symbols: &[(&str, &str, &str)]) -> Connection {
        let db = graph_of(&[]);
        for (path, kind, name) in symbols {
            add_node(&db, path, kind, name, name);
        }
        db
    }

    #[test]
    fn a_name_no_code_has_exactly_stands_for_the_code_whose_full_name_ends_in_it() {
        let db = nested(&[
            ("a.h", "type", "n.Status"),
            ("b.h", "type", "m.Status"),
            ("a.h", "function", "n.Status.ok"),
            ("c.ts", "function", "status"),
            ("c.ts", "function", "open.total"),
            ("d.ts", "function", "total"),
            ("e.ts", "function", "open.subtotal"),
        ]);
        // Several are all of them, before the code that differs by case.
        assert_eq!(
            named(&db, "Status", None),
            rows(&[("a.h", "n.Status"), ("b.h", "m.Status")])
        );
        assert_eq!(
            named(&db, "Status.ok", None),
            rows(&[("a.h", "n.Status.ok")])
        );
        // Code that has the name exactly means itself alone, and the file narrows first.
        assert_eq!(named(&db, "total", None), rows(&[("d.ts", "total")]));
        assert_eq!(
            named(&db, "total", Some("c.ts")),
            rows(&[("c.ts", "open.total")])
        );
        assert_eq!(named(&db, "tatus", None), rows(&[]));
        assert_eq!(named(&db, "", None), rows(&[]));
    }

    #[test]
    fn an_ending_in_other_letter_case_is_no_answer_but_the_first_of_the_nearest_names() {
        let db = nested(&[
            ("a.ts", "function", "open.graphStore"),
            ("b.ts", "function", "shut.GraphStore"),
            ("b.ts", "function", "graphstores"),
            ("c.ts", "type", "Total"),
            ("c.ts", "function", "sum.tOTAL"),
        ]);
        let near = |name| -> Vec<String> {
            nearest_names(&db, "base", name, None)
                .unwrap()
                .into_iter()
                .map(|near| near.qualified_name)
                .collect()
        };
        assert_eq!(named(&db, "graphstore", None), rows(&[]));
        assert_eq!(
            near("graphstore"),
            ["open.graphStore", "shut.GraphStore", "graphstores"]
        );
        assert_eq!(
            named(&db, "GraphStore", None),
            rows(&[("b.ts", "shut.GraphStore")])
        );
        assert_eq!(named(&db, "total", None), rows(&[("c.ts", "Total")]));
        // With a file that has neither, in the order a lookup by name takes them.
        assert_eq!(named(&db, "total", Some("a.ts")), rows(&[]));
        assert_eq!(near("total"), ["Total", "sum.tOTAL"]);
    }

    #[test]
    fn the_references_written_as_a_name_are_read_by_the_index_each_once() {
        let db = graph_of(&[]);
        db.execute_batch(
            "CREATE INDEX edges_name ON edges(layer, dst_name);
             INSERT INTO edges (layer, dst_name, kind, hint, resolution) VALUES
               ('base', 'a.b.run', 'calls', NULL, 'unresolved'),
               ('base', 'run', 'calls', 'a.b', 'unresolved'),
               ('base', 'run', 'calls', 'b', 'unresolved'),
               ('base', 'run', 'calls', NULL, 'unresolved'),
               ('other', 'run', 'calls', 'a.b', 'unresolved');",
        )
        .unwrap();
        for (name, expected) in [
            ("a.b.run", 2),
            ("b.run", 1),
            ("run", 3),
            (".run", 0),
            ("run.", 0),
        ] {
            let (condition, values) = written_as(name);
            let sql = format!("SELECT count(*) FROM edges e WHERE e.layer = ? AND ({condition})");
            let all = || std::iter::once("base").chain(values.iter().map(String::as_str));
            let count: i64 = db
                .query_row(&sql, params_from_iter(all()), |row| row.get(0))
                .unwrap();
            assert_eq!(count, expected, "{name}");
            let plan: String = db
                .query_row(
                    &format!("EXPLAIN QUERY PLAN {sql}"),
                    params_from_iter(all()),
                    |row| row.get(3),
                )
                .unwrap();
            assert!(plan.contains("(layer=? AND dst_name=?)"), "{name}: {plan}");
        }
    }

    #[test]
    fn an_ending_is_compared_letter_by_letter_whatever_it_holds() {
        let names = [
            "a._",
            "a.$",
            "a.x_y",
            "a.xzy",
            "a.100%",
            "a.it's",
            "a.\"q\"",
            "a.HTTPServer2",
            "a.größe",
            "a.订单",
        ];
        let db = nested(&names.map(|name| ("a.ts", "function", name)));
        for name in names {
            assert_eq!(named(&db, &name[2..], None), rows(&[("a.ts", name)]));
        }
        assert_eq!(named(&db, "%", None), rows(&[]));
    }

    #[test]
    fn a_key_gives_way_to_an_ending_unless_it_is_written_in_full() {
        let db = nested(&[
            ("a.ts", "function", "open.retries"),
            ("a.ts", "function", "open.server.port"),
        ]);
        for key in ["retries", "server.port"] {
            add_node(&db, "a.json", "setting", key, key);
        }
        assert_eq!(
            named(&db, "retries", None),
            rows(&[("a.ts", "open.retries")])
        );
        assert_eq!(
            named_rows(&db, "base", "retries", None).unwrap().left_out,
            1
        );
        assert_eq!(
            named(&db, "retries", Some("a.json")),
            rows(&[("a.json", "retries")])
        );
        assert_eq!(
            named(&db, "server.port", None),
            rows(&[("a.json", "server.port")])
        );
        // A key is found by its own name alone, never by its ending.
        assert_eq!(
            named(&db, "port", None),
            rows(&[("a.ts", "open.server.port")])
        );
    }

    #[test]
    fn a_type_an_ending_finds_comes_before_its_own_constructor() {
        let db = nested(&[("a.h", "type", "n.A.A")]);
        db.execute_batch(
            "UPDATE symbols SET makes_objects = 1 WHERE qualified_name = 'n.A.A';
             INSERT INTO symbols (layer, path, kind, qualified_name, name, constructs, parent_id)
               SELECT 'base', 'a.h', 'method', 'n.A.A.A', 'A', 1, id FROM symbols WHERE qualified_name = 'n.A.A';",
        )
        .unwrap();
        let found = named_rows(&db, "base", "A.A", None).unwrap();
        let names = |rows: &[SymbolRow]| -> Vec<String> {
            rows.iter().map(|row| row.qualified_name.clone()).collect()
        };
        assert_eq!(names(&found.rows), ["n.A.A"]);
        assert_eq!(names(&found.constructors), ["n.A.A.A"]);
        assert_eq!(named(&db, "A.A.A", None), rows(&[("a.h", "n.A.A.A")]));
    }

    #[test]
    fn a_constructor_brings_in_no_other_type_whose_ending_differs_by_case() {
        let db = nested(&[
            ("a.h", "type", "n.Status"),
            ("b.h", "type", "m.Status"),
            ("c.h", "type", "k.status"),
        ]);
        db.execute_batch(
            "UPDATE symbols SET makes_objects = 1 WHERE qualified_name = 'n.Status';
             INSERT INTO symbols (layer, path, kind, qualified_name, name, constructs, parent_id)
               SELECT 'base', 'a.h', 'method', 'n.Status.Status', 'Status', 1, id FROM symbols WHERE qualified_name = 'n.Status';",
        )
        .unwrap();
        assert_eq!(
            named(&db, "Status", None),
            rows(&[("a.h", "n.Status"), ("b.h", "m.Status")])
        );
        // The constructor's stored name in another case leads to its class alone.
        assert_eq!(named(&db, "STATUS", None), rows(&[("a.h", "n.Status")]));
        assert_eq!(named(&db, "status", None), rows(&[("c.h", "k.status")]));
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
            names(&find(&db, "base", "Total", 5, None).unwrap().hits),
            ["Total", "total"]
        );
    }

    #[test]
    fn an_area_gets_its_matches_at_small_k_below_more_than_k_times_8_others() {
        let db = graph_with_one_test_widget_below(40);
        let tests = AreaFilter::new(&db, "base", Some("tests"), &[])
            .unwrap()
            .unwrap();
        // At k=2 the pool was 16 per list, all from src/, so the area's one symbol was never ranked.
        let found = find(&db, "base", "widget", 2, Some(&tests)).unwrap();
        assert_eq!(names(&found.hits)[0], "checksWidget");
        // Unfiltered, the 40 better matches still come first.
        let all = find(&db, "base", "widget", 2, None).unwrap();
        assert!(
            names(&all.hits)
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
                find(&db, "base", query, 5, None).unwrap().hits.len(),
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

    /// Adds a function as the build does: found by the words of its name, its kind and its file's name.
    fn add_function(db: &Connection, path: &str, name: &str, doc: &str) {
        let file = path.rsplit('/').next().unwrap();
        let terms = format!("{} function {}", split_words(name), split_words(file));
        add_described(db, path, name, &terms);
        db.execute(
            "UPDATE symbols_fts SET doc = ?1 WHERE rowid = last_insert_rowid()",
            [doc],
        )
        .unwrap();
    }

    #[test]
    fn a_half_typed_word_finds_the_names_that_start_with_it_in_any_script() {
        let db = graph_of(&[]);
        for (i, name) in [
            "über",
            "großeZahl",
            "处理订单",
            "обработатьЗаказ",
            "नमस्ते",
            "ΟΔΟΣΑρχή",
        ]
        .iter()
        .enumerate()
        {
            add_function(&db, &format!("src/f{i}.ts"), name, "");
        }
        for (query, name) in [
            ("üb", "über"),
            ("Übe", "über"),
            ("ub", "über"),
            ("groß", "großeZahl"),
            ("zah", "großeZahl"),
            ("处", "处理订单"),
            ("处理", "处理订单"),
            ("处理订", "处理订单"),
            ("订单", "处理订单"),
            ("обраб", "обработатьЗаказ"),
            ("Зак", "обработатьЗаказ"),
            ("обработатьЗ", "обработатьЗаказ"),
            ("नमस्", "नमस्ते"),
            ("ΟΔΟΣ", "ΟΔΟΣΑρχή"),
            // Inside a word, so only the comparison of names finds it.
            ("ΔΟΣ", "ΟΔΟΣΑρχή"),
        ] {
            assert_eq!(found(&db, query, 10), [name], "{query}");
        }
    }

    #[test]
    fn names_that_start_with_the_word_come_first_the_shorter_before_the_longer() {
        let db = graph_of(&[]);
        for i in 0..300 {
            add_function(
                &db,
                &format!("src/a{i:03}.ts"),
                &format!("handleItem{i}"),
                "hand",
            );
        }
        for name in [
            "handle",
            "handleArrow",
            "HandleKind",
            "onHandle",
            "mishandle",
        ] {
            add_function(&db, "src/z.ts", name, "");
        }
        assert_eq!(found(&db, "hand", 3), ["handle", "onHandle", "HandleKind"]);
        assert_eq!(found(&db, "handleA", 3)[0], "handleArrow");
        assert_eq!(found(&db, "HandleK", 3)[0], "HandleKind");
        assert_eq!(found(&db, "shand", 3), ["mishandle"]);
        let db = graph_of(&[
            ("src/a.ts", "Basket.payment"),
            ("src/b.ts", "Basket.pay"),
            ("src/c.ts", "payBasket"),
        ]);
        assert_eq!(found(&db, "Basket.pa", 2), ["pay", "payment"]);
        assert_eq!(found(&db, "bask", 3), ["payBasket"]);
        // The name that only holds it follows every one of the 304 that start with it.
        assert!(!found(&db, "hand", 50).contains(&"mishandle".to_string()));
    }

    #[test]
    fn a_match_on_the_path_alone_follows_every_name_and_doc() {
        let db = graph_of(&[]);
        for name in ["ended", "iso"] {
            add_function(&db, "src/sync.ts", name, "");
        }
        add_function(&db, "src/a.ts", "resync", "");
        add_function(&db, "src/b.ts", "described", "Runs before each sync.");
        add_function(&db, "src/c.ts", "startSyncer", "");
        add_function(&db, "tests/d.test.ts", "syncsTwice", "");
        let file = "File { path: \"src/sync.ts\", summary: \"\", lane: \"product\", areas: [] }";
        assert_eq!(
            found(&db, "syn", 10),
            [
                "startSyncer",
                file,
                "resync",
                "described",
                "syncsTwice",
                "iso",
                "ended"
            ]
        );
    }

    /// A graph whose word "file" 100 functions hold, "path" 60 and "dashboard" one.
    fn graph_with_common_words() -> Connection {
        let db = graph_of(&[]);
        for i in 0..100 {
            let doc = if i < 60 {
                "The file at a path."
            } else {
                "The file."
            };
            add_function(&db, &format!("src/a{i:03}.ts"), &format!("read{i}"), doc);
        }
        add_function(
            &db,
            "src/view.ts",
            "listed",
            "What the dashboard shows of the repo, as a long line of many other words in which it is told once.",
        );
        db
    }

    #[test]
    fn a_hit_with_a_rare_word_comes_before_hits_with_common_ones() {
        let db = graph_with_common_words();
        for query in [
            "path of a file on the dashboard",
            "file paths dashboard settings",
        ] {
            let answer = find(&db, "base", query, 10, None).unwrap();
            assert_eq!(names(&answer.hits)[0], "listed", "{query}");
            assert_eq!(answer.hits.len(), 10);
            assert!(answer.only_common_words.is_empty());
        }
    }

    #[test]
    fn an_answer_built_from_common_words_alone_names_them() {
        let db = graph_with_common_words();
        let common = |query: &str| {
            let answer = find(&db, "base", query, 10, None).unwrap();
            assert!(!answer.hits.is_empty(), "{query}");
            answer.only_common_words
        };
        assert_eq!(common("every quokka in the file"), ["file"]);
        assert_eq!(common("the quokka file"), ["file"]);
        // A hit that holds every word, or two together, answers the query, however common they are.
        assert!(common("the file").is_empty());
        assert!(common("the file and its paths").is_empty());
        assert!(common("file paths of a quokka").is_empty());
        // A word being typed may be a name's, and a name is what was asked for.
        assert!(common("file").is_empty());
        assert!(common("read7").is_empty());
        assert_eq!(
            find(&db, "base", "quokka", 10, None).unwrap(),
            Search::default()
        );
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
                .hits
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
                .hits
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
            vec![
                (None, 0, symbol("s1", "function")),
                (None, 1, symbol("s2", "function")),
            ],
            vec![],
            vec![(None, 0, dir("d1"))],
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
                .hits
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
                .hits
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
        let more = places("test_box", 50);
        assert!(more[5..].iter().any(|place| place.starts_with("code")));
        assert_eq!(places("tests/test_box", 1), ["tests/test_box.py"]);
        assert_eq!(places("test_box.fixture", 1), ["a/test_box.fixture.ts"]);
        // A name that is a dot and no more has no extension to leave out.
        assert_eq!(without_extension("a/.ignore"), None);
    }
}
