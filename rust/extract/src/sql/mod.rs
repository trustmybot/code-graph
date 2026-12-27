//! SQL in an .sql file and in a string of code (CODE_GRAPH.md, "Data sources"), the Rust twin of
//! src/languages/sql/index.ts: the tables each statement reads and writes, from the SQL parser crate
//! the TypeScript side runs as WebAssembly (src/languages/sql/parser), called here natively. A
//! statement's tables are edges, the code that runs in the store it creates (a trigger, a function,
//! a procedure) is a function node, and the table shape it states is kept for a database's diagram.
//! A statement of an .sql file the parser cannot read gives no edge and is counted; when its head
//! creates such code, the node is made from the head alone. A string of code (`sql_in_code`) is read
//! only when it starts like a statement and either goes to a database call, as its language judges,
//! or holds a token only SQL writes; it gives only its read, complete statements.
mod chain;

use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};

use serde::{Deserialize, Serialize};

use crate::collector::Collector;
use crate::contract::{
    ExtractedShape, ExtractedSymbol, Extraction, ShapeColumn, ShapeForeignKey, labels,
};
use crate::js::is_word;
use crate::md5_hex::md5_hex;
use crate::module_doc::hash_module_doc;

/// The word a language puts in a string where code interpolates a value, so the statement still
/// parses (`SQL_HOLE`).
pub const SQL_HOLE: &str = "code_graph_hole_";

/// The first words of the statements that read or write a table (`STATEMENT_STARTS`).
const STATEMENT_STARTS: [&str; 13] = [
    "SELECT", "WITH", "VALUES", "INSERT", "REPLACE", "UPDATE", "DELETE", "MERGE", "CREATE",
    "ALTER", "DROP", "TRUNCATE", "COPY",
];

/// SQL's name as a language, which a node names as its own when SQL is written inside another
/// language's string (`SQL_LANGUAGE`).
const SQL_LANGUAGE: &str = "sql";

/// The edge's hint on a write whose statement creates its table (`CREATING_WRITE`).
const CREATING_WRITE: &str = "creates";

/// The kinds of data source SQL reaches (`SQL_DATA`): a table by its name, and the store alone.
const DATA_TABLE: &str = "table";
const DATA_STORE: &str = "database";

/// `startsLikeStatement`: whether a string starts like a statement that reads or writes a table,
/// `/^\s*([A-Za-z]+)\b/` naming one of STATEMENT_STARTS in any letter case.
pub fn starts_like_statement(text: &str) -> bool {
    let rest = text.trim_start_matches(crate::js::is_space);
    let letters = rest.chars().take_while(char::is_ascii_alphabetic).count();
    letters > 0
        && !rest[letters..].starts_with(is_word)
        && STATEMENT_STARTS.contains(&rest[..letters].to_ascii_uppercase().as_str())
}

/// Where a statement reads or writes (`SqlPlace`): a table by name, or the store alone.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "to", rename_all = "lowercase")]
enum Place {
    Table { name: String },
    Store,
}

/// One table a statement reads or writes (`SqlRef`), its keys in the parser's order.
#[derive(Debug, Clone, Deserialize, Serialize)]
struct Ref {
    op: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    creates: bool,
    at: Place,
}

/// Code that runs in the store (`SqlRoutine`), its keys in the parser's order: its JSON text is
/// what `JSON.stringify` writes of the TypeScript one, whose MD5 is the node's body hash.
#[derive(Debug, Clone, Deserialize, Serialize)]
struct Routine {
    kind: String,
    name: String,
    on: Option<Place>,
    refs: Vec<Ref>,
}

#[derive(Debug, Clone, Deserialize)]
struct Column {
    name: String,
    #[serde(rename = "type")]
    data_type: String,
    notnull: bool,
    primary: bool,
}

#[derive(Debug, Clone, Deserialize)]
struct ForeignKey {
    columns: Vec<String>,
    table: String,
    referred: Vec<String>,
}

/// What a statement states about a table's shape (`SqlShape`).
#[derive(Debug, Clone, Deserialize)]
struct Shape {
    op: String,
    table: String,
    columns: Vec<Column>,
    foreign: Vec<ForeignKey>,
    reshapes: Option<bool>,
}

/// One statement of the text (`SqlStatement`), with the fields an extraction reads.
#[derive(Debug, Clone, Deserialize)]
struct Statement {
    line: u32,
    end: u32,
    /// Where it starts and ends in the text, in UTF-16 code units, without its closing `;`.
    #[serde(default)]
    from: usize,
    #[serde(default)]
    to: usize,
    /// Whether its text is separated by GO or `/` lines.
    #[serde(default)]
    separated: bool,
    read: bool,
    complete: Option<bool>,
    #[serde(default)]
    refs: Vec<Ref>,
    #[serde(default)]
    routines: Vec<Routine>,
    shape: Option<Shape>,
    head: Option<Routine>,
}

/// The statements of `text`, `hole` the word put where code interpolates a value (`readSql`). A
/// text the parser stops on is one statement not read, as a trap of the WebAssembly parser is on
/// the TypeScript side.
fn read_sql(text: &str, hole: &str) -> Vec<Statement> {
    read_sql_separated(text, hole, None)
}

/// `readSql` with `separated`: whether the text is separated by GO or `/` lines, for a statement
/// cut out of a text that is; `None` works it out from the text. A statement whose operands make too
/// long a chain (`chain::bounded`) is one not read.
fn read_sql_separated(text: &str, hole: &str, separated: Option<bool>) -> Vec<Statement> {
    let bounded = chain::bounded(text);
    let answer = catch_unwind(AssertUnwindSafe(|| {
        sql_tables::analyze(&bounded, hole, separated)
    }));
    let parsed = answer
        .ok()
        .and_then(|json| serde_json::from_str::<Vec<Statement>>(&json).ok());
    parsed.unwrap_or_else(|| {
        vec![Statement {
            line: 1,
            end: line_count(text),
            from: 0,
            to: text.encode_utf16().count(),
            separated: separated.unwrap_or(false),
            read: false,
            complete: None,
            refs: Vec::new(),
            routines: Vec::new(),
            shape: None,
            head: None,
        }]
    })
}

/// `text.split('\n').length`.
fn line_count(text: &str) -> u32 {
    u32::try_from(text.matches('\n').count() + 1).unwrap_or(u32::MAX)
}

/// A ref's edge; a creating write has CREATING_WRITE as its hint (`addEdge`).
fn add_edge(out: &mut Collector, src: usize, r: &Ref, line: u32) {
    let kind = if r.op == "read" {
        "reads_data"
    } else {
        "writes_data"
    };
    let hint = (r.op == "write" && r.creates).then_some(CREATING_WRITE);
    match &r.at {
        Place::Table { name } => out.data_link(src, kind, DATA_TABLE, name, line, hint),
        Place::Store => out.data_link(src, kind, DATA_STORE, "", line, hint),
    }
}

/// Code that runs in the store, written in the statement at `line` to `end`: a function node in
/// `owner`, keyed by its kind, name and line, with its trigger's table and its body's edges;
/// `lang` is the language it names as its own (`addRoutine`).
fn add_routine(
    out: &mut Collector,
    owner: usize,
    routine: &Routine,
    (line, end): (u32, u32),
    lang: Option<&str>,
) {
    let json = serde_json::to_string(routine).expect("a routine holds only strings");
    let id = out.symbol(
        ExtractedSymbol {
            kind: labels::FUNCTION.to_string(),
            qualified_name: routine.name.clone(),
            signature: format!("{} {}", routine.kind, routine.name),
            doc: String::new(),
            start_line: line,
            end_line: end,
            body_hash: md5_hex(&json),
            exported: 0,
            parent: Some(owner),
            reach: Some("none".to_string()),
            lang: lang.map(str::to_string),
            ..Default::default()
        },
        Some(format!(
            "{}\u{0}{}\u{0}{}",
            routine.kind, routine.name, line
        )),
    );
    if let Some(Place::Table { name }) = &routine.on {
        out.data_link(id, "triggers_on", DATA_TABLE, name, line, None);
    }
    for r in &routine.refs {
        add_edge(out, id, r, line);
    }
}

/// One read statement's edges, routines and shape, from `owner`; `line_of` turns its lines into
/// the file's (`addStatement`).
fn add_statement(
    out: &mut Collector,
    owner: usize,
    statement: Statement,
    line_of: impl Fn(u32) -> u32,
    lang: Option<&str>,
) {
    let (line, end) = (line_of(statement.line), line_of(statement.end));
    for r in &statement.refs {
        add_edge(out, owner, r, line);
    }
    for routine in &statement.routines {
        add_routine(out, owner, routine, (line, end), lang);
    }
    if let Some(shape) = statement.shape {
        out.shape(ExtractedShape {
            line,
            op: shape.op,
            table: shape.table,
            columns: shape
                .columns
                .into_iter()
                .map(|c| ShapeColumn {
                    name: c.name,
                    data_type: c.data_type,
                    notnull: c.notnull,
                    primary: c.primary,
                })
                .collect(),
            foreign: shape
                .foreign
                .into_iter()
                .map(|k| ShapeForeignKey {
                    columns: k.columns,
                    table: k.table,
                    referred: k.referred,
                })
                .collect(),
            reshapes: shape.reshapes,
            passed: None,
        });
    }
}

/// The keyword arguments, or in TypeScript and JavaScript the keys of an object argument, that
/// hand a database call its SQL (`SQL_ARGUMENT_NAMES`), besides its first positional argument.
pub const SQL_ARGUMENT_NAMES: [&str; 3] = ["sql", "query", "statement"];

/// Whether a name says it holds SQL (`namesSql`): it is one of SQL_ARGUMENT_NAMES, in any letter
/// case, or `sql` is one of its words, split at `_`, `-`, `.` and a lowercase letter before an
/// uppercase one, as in `CREATE_TABLE_SQL`, `analyze_sql_tables` or `runSql`. A string given to
/// such a name, a key, a variable, or an argument of a call so named, goes where SQL goes.
pub fn names_sql(name: &str) -> bool {
    if SQL_ARGUMENT_NAMES
        .iter()
        .any(|n| n.eq_ignore_ascii_case(name))
    {
        return true;
    }
    let mut word = String::new();
    let mut words = Vec::new();
    let mut previous_lower = false;
    for c in name.chars() {
        if matches!(c, '_' | '-' | '.') || (c.is_uppercase() && previous_lower) {
            words.push(std::mem::take(&mut word));
        }
        if !matches!(c, '_' | '-' | '.') {
            word.extend(c.to_lowercase());
        }
        previous_lower = c.is_lowercase() || c.is_ascii_digit();
    }
    words.push(word);
    words.iter().any(|w| w == "sql")
}

/// The key a comment names a string's language by, in any letter case (`LANGUAGE_MARKER`), as
/// JetBrains' language injection writes it: `# language=SQL` or `// language=SQL`.
const LANGUAGE_MARKER: &str = "language=";

/// The language ids a marker names SQL by, in lower case and matched in any letter case
/// (`SQL_LANGUAGE_IDS`): `sql` itself and the SQL dialects JetBrains' language injection names,
/// as `# language=SQLite` or `// language=PostgreSQL`. Any other id, as `TEXT`, marks a string
/// not SQL.
const SQL_LANGUAGE_IDS: [&str; 21] = [
    "sql",
    "sqlite",
    "postgresql",
    "mysql",
    "mariadb",
    "tsql",
    "oracle",
    "db2",
    "h2",
    "hsqldb",
    "redshift",
    "snowflake",
    "bigquery",
    "clickhouse",
    "sybase",
    "derby",
    "exasol",
    "greenplum",
    "vertica",
    "cockroachdb",
    "genericsql",
];

/// The tokens that open a comment the marker may sit in, in the languages that call `sql_in_code`.
const COMMENT_OPENERS: [&str; 3] = ["#", "//", "/*"];

/// The lines of `src`, counted from 1, that a language marker marks, each with whether it marks
/// SQL (`languageMarkedLines`): a line holding a comment `language=<id>`, and the line after one
/// whose comment ends with it. A string whose first line is marked `language=SQL`, or with a
/// dialect of SQL_LANGUAGE_IDS, is SQL whatever call it goes to; one marked with any other id, as
/// `# language=TEXT`, is not SQL whatever rule would make it so. A line marked both ways is not
/// SQL.
pub fn language_marked_lines(src: &str) -> HashMap<u32, bool> {
    let mut marked: HashMap<u32, bool> = HashMap::new();
    let mut mark = |line: u32, sql: bool| {
        let entry = marked.entry(line).or_insert(sql);
        *entry = *entry && sql;
    };
    for (row, line) in src.lines().enumerate() {
        let lower = line.to_ascii_lowercase();
        let Some(at) = lower.find(LANGUAGE_MARKER) else {
            continue;
        };
        let before = lower[..at].trim_end();
        let after = &lower[at + LANGUAGE_MARKER.len()..];
        let id: String = after.chars().take_while(|c| is_word(*c)).collect();
        if !COMMENT_OPENERS.iter().any(|o| before.ends_with(o)) || id.is_empty() {
            continue;
        }
        let sql = SQL_LANGUAGE_IDS.contains(&id.as_str());
        let line = u32::try_from(row).unwrap_or(u32::MAX).saturating_add(1);
        mark(line, sql);
        let rest = after[id.len()..].trim();
        if rest.is_empty() || rest == "*/" {
            mark(line.saturating_add(1), sql);
        }
    }
    marked
}

/// The clause keywords a line of SQL starts with (`SQL_CLAUSE_KEYWORDS`), each a run of words
/// matched in any case. A line break counts as an SQL-only token only before one of them, so a
/// statement written over several lines, as `SELECT name\nFROM orders`, holds one, and a label
/// wrapped over two lines, as `Delete from\ncart`, does not.
const SQL_CLAUSE_KEYWORDS: [&str; 30] = [
    "select",
    "from",
    "where",
    "join",
    "left join",
    "left outer join",
    "right join",
    "right outer join",
    "inner join",
    "outer join",
    "cross join",
    "full join",
    "full outer join",
    "on",
    "set",
    "values",
    "order by",
    "group by",
    "having",
    "limit",
    "offset",
    "union",
    "returning",
    "and",
    "or",
    "insert",
    "update",
    "delete",
    "with",
    "into",
];

/// Whether `rest`, the text after a line break, starts with a clause keyword of
/// SQL_CLAUSE_KEYWORDS, after its leading whitespace.
fn starts_with_clause_keyword(rest: &[char]) -> bool {
    let line: String = rest.iter().collect();
    let line = line.trim_start();
    if !line.starts_with(char::is_alphabetic) {
        return false;
    }
    let words: Vec<String> = line
        .split(|c: char| !is_word(c))
        .filter(|w| !w.is_empty())
        .take(3)
        .map(str::to_lowercase)
        .collect();
    SQL_CLAUSE_KEYWORDS.iter().any(|keyword| {
        let keyword: Vec<&str> = keyword.split(' ').collect();
        keyword.len() <= words.len() && keyword.iter().zip(&words).all(|(k, w)| k == w)
    })
}

/// Whether the text of a string of code holds a token only SQL writes, outside its quoted
/// literals (`hasSqlOnlyToken`): `*`, `=`, `<>`, `!=`, `?`, `$` then a digit, `:` then a name,
/// `;`, `(`, or a line break before a clause keyword of SQL_CLAUSE_KEYWORDS: rule 5 of "SQL in
/// strings" in src/languages/sql/README.md. A string no other rule makes SQL is SQL only with one,
/// so a UI label such as `Delete from cart` or `Select one from the list` gives nothing, even
/// wrapped over two lines.
pub fn has_sql_only_token(text: &str) -> bool {
    let chars: Vec<char> = text.trim().chars().collect();
    let mut quote: Option<char> = None;
    for (i, &c) in chars.iter().enumerate() {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
            continue;
        }
        let next = chars.get(i + 1).copied();
        let token = match c {
            '\'' | '"' => {
                quote = Some(c);
                false
            }
            '*' | '=' | '?' | ';' | '(' => true,
            '\n' => starts_with_clause_keyword(&chars[i + 1..]),
            '<' => next == Some('>'),
            '!' => next == Some('='),
            '$' => next.is_some_and(|n| n.is_ascii_digit()),
            ':' => next.is_some_and(|n| n.is_alphabetic() || n == '_'),
            _ => false,
        };
        if token {
            return true;
        }
    }
    false
}

/// The tables of the SQL in a string of code, with edges from `owner` (`sqlInCode`). `text` is
/// the string's value, each interpolated value SQL_HOLE; `first` and `last` are the lines the
/// string spans in the file. `called` says the language found the string SQL by rules 1 to 4 of
/// "SQL in strings" in src/languages/sql/README.md (a database call, a name bound to one, a
/// `language=SQL` marker, a name that says SQL); a string that is not counts only when it holds an
/// SQL-only token (`has_sql_only_token`), and otherwise gives nothing and is not counted. A string
/// marked with another language never reaches here. Every dialect is tried, and a statement counts when it is
/// read and complete.
pub fn sql_in_code(
    text: &str,
    owner: usize,
    first: u32,
    last: u32,
    called: bool,
    out: &mut Collector,
) {
    if !starts_like_statement(text) || !(called || has_sql_only_token(text)) {
        return;
    }
    let line_of = |line: u32| last.min((first + line).saturating_sub(1));
    for statement in read_sql(text, SQL_HOLE) {
        if read_in_code(&statement) {
            add_statement(out, owner, statement, line_of, Some(SQL_LANGUAGE));
        }
    }
}

/// A piece of a string of code (`StringPiece`): its text as written, SQL_HOLE for an
/// interpolation, the text a language fills in for it, and the line of the file, counted from 0,
/// its first character is on. A literal piece is at most one line of the string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StringPiece {
    pub written: String,
    pub filled: String,
    pub row: u32,
}

/// One side of a string's pieces (`'written' | 'filled'`).
#[derive(Clone, Copy)]
enum Side {
    Written,
    Filled,
}

impl StringPiece {
    fn side(&self, side: Side) -> &str {
        match side {
            Side::Written => &self.written,
            Side::Filled => &self.filled,
        }
    }
}

/// A string's text from one side of its pieces, and the row of the file each of its lines starts
/// on (`codeString`).
fn code_string(pieces: &[StringPiece], side: Side) -> (String, Vec<u32>) {
    let mut starts = Vec::new();
    let mut line_starts = true;
    for piece in pieces {
        let text = piece.side(side);
        if text.is_empty() {
            continue;
        }
        if line_starts {
            starts.push(piece.row);
        }
        line_starts = text.ends_with('\n');
        let inside = text.matches('\n').count() - usize::from(line_starts);
        starts.extend(std::iter::repeat_n(piece.row, inside));
    }
    let text = pieces.iter().map(|p| p.side(side)).collect();
    (text, starts)
}

/// The file's line of line `line` of a string whose lines start on the rows `starts` (`lineOf`).
fn string_line(starts: &[u32], line: u32) -> u32 {
    let at = usize::try_from(line)
        .unwrap_or(usize::MAX)
        .min(starts.len());
    at.checked_sub(1).map_or(0, |i| starts[i]) + 1
}

/// The UTF-16 code units `from` to `to` of `text`, clamped to it.
fn slice16(text: &str, from: usize, to: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    let to = to.min(units.len());
    String::from_utf16_lossy(&units[from.min(to)..to])
}

/// The pieces of one statement of the written text, `from` to `to` in UTF-16 code units: a piece
/// wholly inside it as it is, and the part inside it of a piece it cuts (`statementPieces`).
fn statement_pieces(pieces: &[StringPiece], from: usize, to: usize) -> Vec<StringPiece> {
    let mut own = Vec::new();
    let mut end = 0;
    for piece in pieces {
        let start = end;
        end += piece.written.encode_utf16().count();
        if end <= from || start >= to {
            continue;
        }
        if start >= from && end <= to {
            own.push(piece.clone());
        } else {
            let part = slice16(&piece.written, from.saturating_sub(start), to - start);
            own.push(StringPiece {
                written: part.clone(),
                filled: part,
                row: piece.row,
            });
        }
    }
    own
}

/// Whether a statement of a string of code counts: read, and complete (`readInCode`).
fn read_in_code(statement: &Statement) -> bool {
    statement.read && statement.complete != Some(false)
}

/// Whether a statement of a string of code counts and gives an edge or a node (`gives`).
fn gives(statement: &Statement) -> bool {
    read_in_code(statement) && statement.refs.len() + statement.routines.len() > 0
}

/// A ref's kind and target (`refKey`).
fn ref_key(r: &Ref) -> (&str, &str) {
    let table = match &r.at {
        Place::Table { name } => name.as_str(),
        Place::Store => "",
    };
    (r.op.as_str(), table)
}

/// The refs of `holed` that name their table, not the store alone, and that `refs` lacks (`lacking`).
fn lacking(refs: &[Ref], holed: &[Ref]) -> Vec<Ref> {
    let keys: std::collections::HashSet<_> = refs.iter().map(ref_key).collect();
    holed
        .iter()
        .filter(|r| matches!(r.at, Place::Table { .. }) && !keys.contains(&ref_key(r)))
        .cloned()
        .collect()
}

/// Whether a string of code holds an SQL-only token, as written or with its constants filled in: a
/// constant is the string's own text, so its tokens count too.
pub fn pieces_hold_token(pieces: &[StringPiece]) -> bool {
    [Side::Written, Side::Filled]
        .into_iter()
        .any(|side| has_sql_only_token(&code_string(pieces, side).0))
}

/// The tables of a string of code whose constants a language filled in, with edges from `owner`
/// (`sqlInFilledCode`). The string as written is cut into its statements, each filled in with its
/// constants and read on its own; to the statements its filled-in text gives it adds every edge and
/// node its reading with holes names that they lack, on the lines of that reading. An edge to the
/// store alone is kept only when the filled-in text gives nothing. Each side is read only when its
/// whole text starts like a statement. `called` is as `sql_in_code` takes it; a string not
/// called is read only when its text as written, or with its constants filled in, holds an
/// SQL-only token.
pub fn sql_in_filled_code(pieces: &[StringPiece], owner: usize, called: bool, out: &mut Collector) {
    if !(called || pieces_hold_token(pieces)) {
        return;
    }
    let (written, written_starts) = code_string(pieces, Side::Written);
    let filled_all = code_string(pieces, Side::Filled).0;
    let written_readable = starts_like_statement(&written);
    let filled_readable = starts_like_statement(&filled_all);
    let lang = Some(SQL_LANGUAGE);
    for statement in read_sql(&written, SQL_HOLE) {
        let own = statement_pieces(pieces, statement.from, statement.to);
        let (filled, filled_starts) = code_string(&own, Side::Filled);
        let unchanged = filled == code_string(&own, Side::Written).0;
        let read = if !filled_readable {
            Vec::new()
        } else if unchanged {
            vec![statement.clone()]
        } else {
            read_sql_separated(&filled, SQL_HOLE, Some(statement.separated))
        };
        let given: Vec<Statement> = read.into_iter().filter(gives).collect();
        let holed = (written_readable && read_in_code(&statement)).then_some(statement);
        if given.is_empty() {
            if let Some(holed) = holed {
                add_statement(out, owner, holed, |l| string_line(&written_starts, l), lang);
            }
            continue;
        }
        let mut unmatched: Vec<Routine> = holed
            .as_ref()
            .map(|h| h.routines.clone())
            .unwrap_or_default();
        let mut given_refs: Vec<Ref> = Vec::new();
        let starts = if unchanged {
            &written_starts
        } else {
            &filled_starts
        };
        for s in given {
            let routines = s
                .routines
                .iter()
                .map(|routine| {
                    let at = unmatched
                        .iter()
                        .position(|h| h.kind == routine.kind && h.name == routine.name);
                    let Some(h) = at.map(|at| unmatched.remove(at)) else {
                        return routine.clone();
                    };
                    let on = match &routine.on {
                        Some(Place::Table { .. }) => routine.on.clone(),
                        _ => h.on,
                    };
                    let mut refs = routine.refs.clone();
                    refs.extend(lacking(&routine.refs, &h.refs));
                    Routine {
                        kind: routine.kind.clone(),
                        name: routine.name.clone(),
                        on,
                        refs,
                    }
                })
                .collect();
            given_refs.extend(s.refs.iter().cloned());
            add_statement(
                out,
                owner,
                Statement { routines, ..s },
                |l| string_line(starts, l),
                lang,
            );
        }
        let Some(holed) = holed else { continue };
        let refs = lacking(&given_refs, &holed.refs);
        // A routine whose name holds a hole names none: the filled-in reading gives it by its name.
        let routines = unmatched
            .into_iter()
            .filter(|h| !h.name.to_lowercase().contains(SQL_HOLE))
            .map(|h| Routine {
                refs: lacking(&[], &h.refs),
                ..h
            })
            .collect();
        // Only the edges and nodes it lacks: the filled-in reading has given the statement's shape.
        let unshaped = Statement {
            refs,
            routines,
            shape: None,
            ..holed
        };
        add_statement(
            out,
            owner,
            unshaped,
            |l| string_line(&written_starts, l),
            lang,
        );
    }
}

/// The extraction of the .sql file at `rel_path` with text `src`: its file node, the triggers,
/// functions and procedures it creates, and the tables each statement reads and writes.
pub fn extract_sql(rel_path: &str, src: &str) -> Extraction {
    let mut out = Collector::with_file(ExtractedSymbol {
        kind: labels::FILE.to_string(),
        qualified_name: rel_path.to_string(),
        signature: rel_path.to_string(),
        doc: hash_module_doc(src),
        start_line: 1,
        end_line: line_count(src),
        body_hash: md5_hex(src),
        exported: 0,
        ..ExtractedSymbol::default()
    });
    for statement in read_sql(src, "") {
        if statement.read {
            add_statement(&mut out, 0, statement, |line| line, None);
        } else {
            out.statement_not_read();
            // Only in an .sql file: a string of code that merely starts with CREATE may be a label.
            if let Some(head) = &statement.head {
                add_routine(&mut out, 0, head, (statement.line, statement.end), None);
            }
        }
    }
    out.finish()
}

#[cfg(test)]
mod tests {
    use super::{extract_sql, has_sql_only_token, language_marked_lines, names_sql};

    #[test]
    fn a_name_says_sql_by_its_word_sql_or_as_an_argument_name() {
        for name in [
            "sql",
            "Query",
            "statement",
            "CREATE_TABLE_TEMPLATE_SQL",
            "analyze_sql_tables",
            "runSql",
            "db.sql",
            "SQL",
        ] {
            assert!(names_sql(name), "{name}");
        }
        for name in ["sqlite3", "mysql", "label", "queries", "Sqlx", ""] {
            assert!(!names_sql(name), "{name}");
        }
    }

    #[test]
    fn a_label_holds_no_sql_only_token_and_sql_holds_one_outside_its_literals() {
        for label in [
            "Select one from the list",
            "Delete from cart",
            "DELETE FROM CART",
            "Update: new version",
            "Select 'a = b' from the list",
            "Pay $ now",
            "\nDelete from cart\n",
            "Delete from\ncart",
            "Select one from the list\nbelow",
            "Delete from\n  cart items",
            "Choose a seat\nleft of the aisle",
            "Delete from cart\n\n  selected items",
            "",
        ] {
            assert!(!has_sql_only_token(label), "{label}");
        }
        for sql in [
            "Select * from users",
            "select id from t where a = 1",
            "select id from t where a <> 1",
            "select id from t where a != 1",
            "select id from t where a = ?",
            "select id from t where a > $1",
            "select id from t where a > :id",
            "delete from t;",
            "create table t (id integer)",
            "select id\nfrom t",
            "SELECT name\n  FROM orders",
            "select name\nfrom orders",
            "select a\nfrom t\nleft join u\non t.id\n  ORDER BY a",
            "insert\ninto t values\n  (1)",
            "select a from t\n  LEFT OUTER JOIN u",
            "delete from t\n\n  where id is null",
        ] {
            assert!(has_sql_only_token(sql), "{sql}");
        }
    }

    #[test]
    fn a_language_comment_marks_its_own_line_and_the_line_after_when_it_ends_one() {
        let src = "# language=SQL\nq = 'select 1'\nx = 'select 2'  // Language=sql\n/* language=SQL */\ny = 1\n# language=TEXT\nz\nlanguage=SQL\nw = 1 # language=SQLite\n";
        let mut lines: Vec<(u32, bool)> = language_marked_lines(src).into_iter().collect();
        lines.sort_unstable();
        assert_eq!(
            lines,
            vec![
                (1, true),
                (2, true),
                (3, true),
                (4, true),
                (5, true),
                (6, false),
                (7, false),
                (9, true),
                (10, true),
            ]
        );
    }

    #[test]
    fn a_marker_naming_an_sql_dialect_in_any_case_marks_sql() {
        for id in [
            "SQLite",
            "PostgreSQL",
            "sql",
            "MySQL",
            "MariaDB",
            "TSQL",
            "Oracle",
            "DB2",
            "H2",
            "HSQLDB",
            "Redshift",
            "Snowflake",
            "BigQuery",
            "ClickHouse",
            "Sybase",
            "Derby",
            "Exasol",
            "Greenplum",
            "Vertica",
            "CockroachDB",
            "GenericSQL",
            "postgresql",
        ] {
            let marked = language_marked_lines(&format!("# language={id}\nx = 'select 1'\n"));
            assert_eq!(marked.get(&2), Some(&true), "{id}");
        }
        for id in ["TEXT", "JSON", "Python", "sqlx", "HTML"] {
            let marked = language_marked_lines(&format!("# language={id}\nx = 'select 1'\n"));
            assert_eq!(marked.get(&2), Some(&false), "{id}");
        }
    }

    #[test]
    fn a_line_marked_both_sql_and_another_language_is_not_sql() {
        let marked = language_marked_lines("# language=SQL\nq = 'select 1'  # language=TEXT\n");
        assert_eq!(marked.get(&2), Some(&false));
    }

    fn edges(src: &str) -> Vec<String> {
        extract_sql("db/x.sql", src)
            .edges
            .iter()
            .map(|e| {
                let hint = e.hint.as_deref().unwrap_or("-");
                format!("{} {} {} {} {hint}", e.src, e.kind, e.dst_name, e.line)
            })
            .collect()
    }

    #[test]
    fn a_creating_write_and_a_read_are_edges_from_the_file() {
        assert_eq!(
            edges("CREATE TABLE t (a INT);\nSELECT a FROM t;\n"),
            vec!["0 writes_data t 1 creates", "0 reads_data t 2 -"]
        );
    }

    #[test]
    fn a_trigger_is_a_function_node_with_its_table_and_body() {
        let src = "CREATE TRIGGER moved AFTER UPDATE ON crates\nBEGIN\n  INSERT INTO log (id) VALUES (1);\nEND;\n";
        let out = extract_sql("db/x.sql", src);
        let trigger = &out.symbols[1];
        assert_eq!(
            (
                trigger.kind.as_str(),
                trigger.signature.as_str(),
                trigger.reach.as_deref()
            ),
            ("function", "trigger moved", Some("none"))
        );
        assert_eq!(
            edges(src),
            vec!["1 triggers_on crates 1 -", "1 writes_data log 1 -"]
        );
    }

    #[test]
    fn a_statement_not_read_is_counted_and_its_head_is_a_node() {
        let out = extract_sql(
            "db/x.sql",
            "this is not sql;\nCREATE PROCEDURE p() AS BEGIN ((( END;\n",
        );
        assert_eq!(out.statements_not_read, 2);
        let names: Vec<_> = out
            .symbols
            .iter()
            .map(|s| s.qualified_name.as_str())
            .collect();
        assert_eq!(names, vec!["db/x.sql", "p"]);
    }

    #[test]
    fn a_create_table_states_its_shape_and_the_file_row_its_doc() {
        let out = extract_sql(
            "db/x.sql",
            "-- The tables.\nCREATE TABLE t (a INT NOT NULL);\n",
        );
        assert_eq!(out.symbols[0].doc, "The tables.");
        assert_eq!(out.symbols[0].end_line, 3);
        let json = out.to_json();
        assert!(json.ends_with(r#""shapes":[{"line":2,"op":"create","table":"t","columns":[{"name":"a","type":"INT","notnull":true,"primary":false}],"foreign":[]}]}"#), "{json}");
    }

    #[test]
    fn an_empty_file_is_its_row_alone() {
        let out = extract_sql("db/x.sql", "");
        assert_eq!(out.symbols.len(), 1);
        assert!(out.edges.is_empty() && out.shapes.is_empty());
        assert_eq!(out.statements_not_read, 0);
    }
}
