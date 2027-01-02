//! The dead-code listing, with the queries it shares with a symbol's card (the references and may
//! edges into a symbol, the named symbols of some kinds, the tables and their references) and its
//! rule for test code, so the listing and the card agree.
use crate::areas::{self, AreaFilter};
use crate::card::{
    CALL_EDGES, IMPLEMENTS_EDGE, Judged, NAMED_SOURCE, TYPE_USE_EDGE, TestJudge, is_table_node,
    json_ids, placeholders, text,
};
use crate::constructors::{classes_of_constructors, used_alone};
use crate::find::{SYMBOL_ROW_COLUMNS, SymbolRow, symbol_row};
use crate::impact::page;
use crate::js_number::{js_clamp, js_max};
use crate::js_order::to_js_in_order;
use crate::js_text::locale_compare;
use crate::layer::EXTRACTOR_VERSION;
use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use std::cmp::Ordering;
use std::collections::{BTreeSet, HashMap, HashSet};

/// The four lists, in the order the answer gives them: `DEAD_CODE_CATEGORIES`.
const UNUSED: &str = "unused";
const TEST_ONLY: &str = "test-only";
const FILE_LOCAL: &str = "file-local";
const UNWRITTEN_TABLE: &str = "unwritten-table";
const DEAD_CODE_CATEGORIES: [&str; 4] = [UNUSED, TEST_ONLY, FILE_LOCAL, UNWRITTEN_TABLE];

/// Where the uses of a listed row come from: `DeadCodeReachability`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Reachability {
    /// Nothing uses it.
    Unused,
    /// Nothing uses it, and some file re-exports it.
    ReExportOnly,
    /// Only test code uses it.
    TestOnly,
    /// Production code uses it, and tests alone reach every such user, at any depth.
    TestOnlyChain,
    /// A production user is not known to be reached from tests alone.
    Production,
}

impl Reachability {
    fn name(self) -> &'static str {
        match self {
            Reachability::Unused => "unused",
            Reachability::ReExportOnly => "re-export-only",
            Reachability::TestOnly => "test-only",
            Reachability::TestOnlyChain => "test-only-chain",
            Reachability::Production => "production",
        }
    }
}

impl serde::Serialize for Reachability {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.name())
    }
}

/// `NODE_LABELS.function`, `.method`, `.type` and `.dataSource`.
const FUNCTION_KIND: &str = "function";
const METHOD_KIND: &str = "method";
const TYPE_KIND: &str = "type";
const DATA_SOURCE_KIND: &str = "data_source";
/// `DEAD_CODE_LIMIT` and `DEAD_CODE_LIMIT_MAX`.
const DEAD_CODE_LIMIT: f64 = 50.0;
const DEAD_CODE_LIMIT_MAX: f64 = 200.0;
/// The hint of a write that creates its table: `CREATING_WRITE` in src/languages/contract.ts.
const CREATING_WRITE: &str = "creates";
/// The hint of a use of a type a heritage clause writes: `HERITAGE` in rust/extract/src/contract.rs.
const HERITAGE: &str = "<heritage>";
/// The kind of an edge from a file to what it re-exports: `RE_EXPORT` in rust/extract/src/contract.rs.
const RE_EXPORT: &str = "re_exports";
/// Whether the symbol `s` is written in TypeScript or JavaScript.
pub(crate) const IN_SCRIPT: &str = "EXISTS (SELECT 1 FROM files f WHERE f.layer = s.layer AND f.path = s.path AND f.lang IN ('typescript', 'tsx', 'javascript'))";
/// The SQL test that the data source `t` is the store alone, which a statement whose table name is
/// made at run time reaches.
const STORE_NODE: &str = "t.kind = 'data_source' AND t.signature = 'database'";
/// The prefixes of SQLite's own catalog: `CATALOG_PREFIXES`.
const CATALOG_PREFIXES: [&str; 2] = ["sqlite_", "pragma_"];

/// What the listing is asked: `DeadCodeOptions`, with the areas its filter is built from.
#[derive(Clone, Debug, Default)]
pub struct DeadCodeOptions {
    pub category: Option<String>,
    pub kind: Option<String>,
    pub area: Option<String>,
    pub skip: Option<Vec<String>>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
}

/// One listed symbol or table: `DeadCodeRow`.
#[derive(Clone)]
pub struct DeadCodeRow {
    pub(crate) category: &'static str,
    kind: String,
    qualified_name: String,
    path: String,
    line: Option<i64>,
    unresolved_same_name: i64,
    reachability: Reachability,
    /// The lines its declaration takes; none for a table.
    line_count: Option<i64>,
}

to_js_in_order!(DeadCodeRow {
    category: "category",
    kind: "kind",
    qualified_name: "qualifiedName",
    path: "path",
    line: "line",
    unresolved_same_name: "unresolvedSameName",
    reachability: "reachability",
    line_count: "lineCount",
});

/// The rows of each list: `Record<DeadCodeCategory, number>`, in the order of the categories.
pub struct Totals {
    unused: i64,
    test_only: i64,
    file_local: i64,
    unwritten_table: i64,
}

to_js_in_order!(Totals {
    unused: "unused",
    test_only: "test-only",
    file_local: "file-local",
    unwritten_table: "unwritten-table",
});

/// What the listing answers: `DeadCodeAnswer`.
pub struct DeadCodeAnswer {
    totals: Totals,
    /// The symbols `test-only` would list if unresolved same-name uses were ignored, and no list has.
    test_only_left_out: i64,
    /// The same for `unused`.
    unused_left_out: i64,
    /// The methods left out of `unused` and `test-only` since a base class outside the repo may call them.
    outside_base_left_out: i64,
    unwritten_tables_held_back: i64,
    total_line_count: i64,
    rows: Vec<DeadCodeRow>,
    offset: f64,
    limit: f64,
    more: f64,
}

to_js_in_order!(DeadCodeAnswer {
    totals: "totals",
    test_only_left_out: "testOnlyLeftOut",
    unused_left_out: "unusedLeftOut",
    outside_base_left_out: "outsideBaseLeftOut",
    unwritten_tables_held_back: "unwrittenTablesHeldBack",
    total_line_count: "totalLineCount",
    rows: "rows",
    offset: "offset",
    limit: "limit",
    more: "more",
});

/// Why the listing was refused.
pub enum DeadCodeError {
    /// An area the graph lacks, in the words of `UnknownAreaError`.
    UnknownArea(String),
    /// A layer built by an older extractor, in the words of `OlderExtractorError`.
    OlderExtractor(String),
    Read(rusqlite::Error),
}

impl DeadCodeError {
    /// The error a read of the graph in `file` answers with.
    pub(crate) fn into_lookup_error(self, file: &str) -> crate::LookupError {
        match self {
            DeadCodeError::UnknownArea(message) | DeadCodeError::OlderExtractor(message) => {
                crate::LookupError::invalid(message)
            }
            DeadCodeError::Read(error) => crate::LookupError::read(file, error),
        }
    }
}

impl From<rusqlite::Error> for DeadCodeError {
    fn from(error: rusqlite::Error) -> Self {
        DeadCodeError::Read(error)
    }
}

/// A reference into a symbol from the nearest named symbol around it: `RefInto`, and the may edges'
/// `MayEdgeRef` as far as the listing reads it.
pub(crate) struct RefInto {
    pub(crate) id: i64,
    pub(crate) qualified_name: String,
    pub(crate) kind: String,
    pub(crate) path: String,
    pub(crate) target: i64,
}

impl RefInto {
    /// The same reference, into `target`.
    pub(crate) fn to(&self, target: i64) -> RefInto {
        RefInto {
            id: self.id,
            qualified_name: self.qualified_name.clone(),
            kind: self.kind.clone(),
            path: self.path.clone(),
            target,
        }
    }
}

/// `refsInto`: the `kinds` references into the symbols `ids`.
fn refs_into(db: &Connection, ids: &[i64], kinds: &[&str]) -> rusqlite::Result<Vec<RefInto>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT DISTINCT s.id, s.qualified_name, s.kind, s.path, e.line, e.dst_id AS target FROM edges e {NAMED_SOURCE}
        WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN ({}) ORDER BY s.path, e.line",
        placeholders(kinds.len())
    );
    let values: Vec<Value> = std::iter::once(Value::Text(json_ids(ids)))
        .chain(kinds.iter().map(|kind| text(kind)))
        .collect();
    db.prepare_cached(&sql)?
        .query_map(params_from_iter(values), |row| {
            Ok(RefInto {
                id: row.get(0)?,
                qualified_name: row.get(1)?,
                kind: row.get(2)?,
                path: row.get(3)?,
                target: row.get(5)?,
            })
        })?
        .collect()
}

/// The code that names a class of `ids` in a type, the class itself and what is written in it left out.
fn type_users(db: &Connection, ids: &[i64]) -> rusqlite::Result<Vec<RefInto>> {
    let sql = format!(
        "SELECT DISTINCT s.id, s.qualified_name, s.kind, s.path, e.dst_id AS target FROM edges e {NAMED_SOURCE} JOIN symbols d ON d.id = e.dst_id
        WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind = '{TYPE_USE_EDGE}' AND d.kind = '{TYPE_KIND}' AND s.id <> d.id AND s.parent_id IS NOT d.id
          AND NOT EXISTS (WITH RECURSIVE around(id) AS (SELECT s.parent_id UNION SELECT p.parent_id FROM symbols p JOIN around a ON p.id = a.id) SELECT 1 FROM around WHERE id = d.id)
        ORDER BY s.path, s.id"
    );
    db.prepare_cached(&sql)?
        .query_map([json_ids(ids)], |row| {
            Ok(RefInto {
                id: row.get(0)?,
                qualified_name: row.get(1)?,
                kind: row.get(2)?,
                path: row.get(3)?,
                target: row.get(4)?,
            })
        })?
        .collect()
}

/// A use of each member under a computed name of a class expression, which has no symbol of its own:
/// the class is a value, used where it is written, so the symbol that writes it uses the member. One
/// a variable of the file holds is left to `holders_of`, as a function in a literal there is.
fn class_expression_writers(db: &Connection, layer: &str) -> rusqlite::Result<Vec<RefInto>> {
    let members: Vec<(RefInto, String, String)> = db
        .prepare_cached(&format!(
            "SELECT p.id, p.qualified_name, p.kind, p.path, s.id, s.qualified_name, s.signature FROM symbols s JOIN symbols p ON p.id = s.parent_id
            WHERE s.layer = ? AND s.kind = '{METHOD_KIND}' AND p.kind <> '{TYPE_KIND}' AND {IN_SCRIPT}
            ORDER BY s.id"
        ))?
        .query_map(params![layer], |row| {
            let writer = RefInto {
                id: row.get(0)?,
                qualified_name: row.get(1)?,
                kind: row.get(2)?,
                path: row.get(3)?,
                target: row.get(4)?,
            };
            Ok((writer, row.get(5)?, row.get(6)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(members
        .into_iter()
        .filter(|(_, name, signature)| has_computed_name(name, signature))
        .map(|(writer, ..)| writer)
        .collect())
}

/// `mayEdgesInto`: the may edges into the symbols `ids`.
fn may_edges_into(db: &Connection, layer: &str, ids: &[i64]) -> rusqlite::Result<Vec<RefInto>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT s.id, s.qualified_name, s.kind, s.path, e.line, e.kind AS edge, e.rule, e.candidates, e.dst_id AS target FROM may_edges e {NAMED_SOURCE}
        WHERE e.layer = ? AND e.dst_id IN (SELECT value FROM json_each(?)) ORDER BY s.path, e.line"
    );
    db.prepare_cached(&sql)?
        .query_map(params![layer, json_ids(ids)], |row| {
            Ok(RefInto {
                id: row.get(0)?,
                qualified_name: row.get(1)?,
                kind: row.get(2)?,
                path: row.get(3)?,
                target: row.get(8)?,
            })
        })?
        .collect()
}

/// `DeclaredSymbolRow`: a symbol with what its language's declaration says of it.
pub(crate) struct DeclaredSymbol {
    pub(crate) row: SymbolRow,
    makes_objects: i64,
    constructs: i64,
    parent_id: Option<i64>,
    /// The class whose uses are its own, of a constructor: in C++ it may be defined apart from it. None
    /// for an overload the graph has the uses of (`used_alone`).
    constructed: Option<i64>,
    default_export: i64,
    /// Whether it is a member of a class under a computed name (`has_computed_name`).
    computed_member: bool,
    /// Whether it is a named method of a TypeScript or JavaScript class expression, which has no
    /// symbol: not its constructor, nor a member under a computed name.
    of_class_expression: bool,
}

/// `namedSymbolsOfKinds`: the named symbols of the layer of one of `kinds`, by path and line.
fn named_symbols_of_kinds(
    db: &Connection,
    layer: &str,
    kinds: &[&str],
) -> rusqlite::Result<Vec<DeclaredSymbol>> {
    let kinds = serde_json::to_string(kinds)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    let mut symbols: Vec<DeclaredSymbol> = db.prepare_cached(&format!(
        "SELECT {SYMBOL_ROW_COLUMNS}, s.makes_objects, s.constructs, s.parent_id, s.default_export,
            s.kind = '{METHOD_KIND}' AND {IN_SCRIPT}, EXISTS (SELECT 1 FROM symbols p WHERE p.id = s.parent_id AND p.kind = '{TYPE_KIND}')
        FROM symbols s WHERE s.layer = ? AND s.unnamed = 0 AND s.kind IN (SELECT value FROM json_each(?)) ORDER BY s.path, s.start_line, s.qualified_name"
    ))?
    .query_map(params![layer, kinds], |row| {
        let symbol = symbol_row(row)?;
        let script_member: bool = row.get(14)?;
        let of_type: bool = row.get(15)?;
        let computed = script_member && has_computed_name(&symbol.qualified_name, &symbol.signature);
        Ok(DeclaredSymbol {
            computed_member: of_type && computed,
            of_class_expression: script_member
                && !of_type
                && !computed
                && symbol.name != "constructor",
            row: symbol,
            makes_objects: row.get(10)?,
            constructs: row.get(11)?,
            parent_id: row.get(12)?,
            constructed: None,
            default_export: row.get(13)?,
        })
    })?
    .collect::<rusqlite::Result<_>>()?;
    let constructors: Vec<i64> = symbols
        .iter()
        .filter(|s| s.constructs == 1)
        .map(|s| s.row.id)
        .collect();
    let mut classes = classes_of_constructors(db, &constructors)?;
    for alone in used_alone(db, layer, &classes)? {
        classes.remove(&alone);
    }
    for symbol in &mut symbols {
        symbol.constructed = classes.get(&symbol.row.id).copied();
    }
    Ok(symbols)
}

/// `tablesOf`: the table nodes of the layer, by name.
fn tables_of(db: &Connection, layer: &str) -> rusqlite::Result<Vec<SymbolRow>> {
    db.prepare_cached(&format!(
        "SELECT {SYMBOL_ROW_COLUMNS} FROM symbols s WHERE s.layer = ? AND {} ORDER BY s.qualified_name",
        is_table_node("s")
    ))?
    .query_map(params![layer], symbol_row)?
    .collect()
}

/// `TableRef`, as far as the listing reads it.
struct TableRef {
    id: i64,
    qualified_name: String,
    kind: String,
    path: String,
    line: Option<i64>,
    table_id: i64,
    creating: bool,
}

/// `tableRefs`: every `edge` (a read or a write) in the layer of a data source `t` that `target`, an
/// SQL test, holds for: a table (`is_table_node`) or the store alone (`STORE_NODE`).
fn table_refs(
    db: &Connection,
    layer: &str,
    edge: &str,
    target: &str,
) -> rusqlite::Result<Vec<TableRef>> {
    db.prepare_cached(&format!(
        "SELECT s.id, s.qualified_name, s.kind, s.path, e.line, t.id AS table_id, t.qualified_name AS table_name, e.hint FROM edges e {NAMED_SOURCE} JOIN symbols t ON t.id = e.dst_id
        WHERE e.layer = ? AND e.kind = ? AND {target} ORDER BY t.qualified_name, s.path, e.line"
    ))?
    .query_map(params![layer, edge], |row| {
        let hint: Option<String> = row.get(7)?;
        Ok(TableRef {
            id: row.get(0)?,
            qualified_name: row.get(1)?,
            kind: row.get(2)?,
            path: row.get(3)?,
            line: row.get(4)?,
            table_id: row.get(5)?,
            creating: hint.as_deref() == Some(CREATING_WRITE),
        })
    })?
    .collect()
}

/// A row and what the area filter judges it by: `Listed`.
struct Listed {
    row: DeadCodeRow,
    kept_by: Vec<(String, String)>,
    /// Why the row is only counted, when it is.
    left_out: Option<LeftOut>,
}

/// What may use a symbol that nothing is proven to use, or nothing but tests, or write a table.
#[derive(Clone, Copy, PartialEq, Eq)]
enum LeftOut {
    /// `test-only` would list it if unresolved same-name uses were ignored.
    UnresolvedTestOnly,
    /// `unused` would list it if they were.
    UnresolvedUnused,
    /// A base class outside the repo may call the method.
    OutsideBase,
    /// A production write to a name made at run time may fill the table.
    UnnamedWrite,
}

/// The methods declared with no body, so with no code to remove: those of an interface, an object type
/// or a trait, and of a class the abstract ones, those of a TypeScript `declare class` and the optional
/// ones written so. A TypeScript class's method with no body has no hash of its code, though its class
/// has one: a layer built before the graph kept hashes has neither.
fn declared_only(db: &Connection, layer: &str) -> rusqlite::Result<HashSet<i64>> {
    db.prepare_cached(&format!(
        "SELECT s.id, p.makes_objects = 0, s.signature, f.lang, s.body_hash IS NULL AND p.body_hash IS NOT NULL
        FROM symbols s JOIN symbols p ON p.id = s.parent_id JOIN files f ON f.layer = s.layer AND f.path = s.path
        WHERE s.layer = ? AND s.kind = '{METHOD_KIND}' AND p.kind = '{TYPE_KIND}'"
    ))?
    .query_map(params![layer], |row| {
        let signature: String = row.get(2)?;
        let lang: Option<String> = row.get(3)?;
        let lang = lang.as_deref().unwrap_or("");
        let declared = has_no_body(lang, row.get(1)?, row.get(4)?, &signature);
        Ok(declared.then_some(row.get(0)?))
    })?
    .filter_map(Result::transpose)
    .collect()
}

/// Whether a method is declared with no body, as its language's signature shows it: `of_interface`
/// when no object is made from its type, `unhashed` when its type alone has a hash of its code.
fn has_no_body(lang: &str, of_interface: bool, unhashed: bool, signature: &str) -> bool {
    match lang {
        "typescript" | "tsx" | "javascript" => of_interface || unhashed || is_abstract(signature),
        // The code of a `native` method is in another language.
        "java" => signature.ends_with(';') && !top_level_tokens(signature).contains(&"native"),
        "rust" => signature.ends_with(';'),
        // An interface's method is written with no `func`.
        "go" => of_interface && !signature.starts_with("func "),
        "python" => signature.ends_with(": ..."),
        _ => false,
    }
}

/// `judgedSymbols`: the functions, methods and classes the graph can judge, none of `declared`.
fn judged_symbols(
    db: &Connection,
    layer: &str,
    declared: &HashSet<i64>,
) -> rusqlite::Result<Vec<DeclaredSymbol>> {
    let kinds = [FUNCTION_KIND, METHOD_KIND, TYPE_KIND];
    Ok(named_symbols_of_kinds(db, layer, &kinds)?
        .into_iter()
        .filter(|s| s.row.kind != TYPE_KIND || s.makes_objects == 1)
        .filter(|s| !declared.contains(&s.row.id))
        .collect())
}

/// The kinds of a symbol that hold the functions written as its value, as a table or map of them.
const HOLDER_KINDS: [&str; 2] = ["global_variable", "field"];
/// The edges that read a holder: a call kind, a value reference among them, or a field read.
pub(crate) const HOLDER_READ_EDGES: [&str; 6] = [
    CALL_EDGES[0],
    CALL_EDGES[1],
    CALL_EDGES[2],
    CALL_EDGES[3],
    CALL_EDGES[4],
    "reads_field",
];

/// `holdersOf`: for each of `symbols` written in the value of a variable or a field, as a table or
/// a map of functions is, the innermost such holder whose lines hold it. A function nested in
/// another function is that function's, never a holder's.
fn holders_of(
    db: &Connection,
    layer: &str,
    symbols: &[&DeclaredSymbol],
) -> rusqlite::Result<HashMap<i64, i64>> {
    let kinds = serde_json::to_string(&HOLDER_KINDS)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    let mut by_path: HashMap<String, Vec<(i64, i64, i64)>> = HashMap::new();
    for holder in db
        .prepare_cached("SELECT id, path, start_line, end_line FROM symbols WHERE layer = ? AND kind IN (SELECT value FROM json_each(?)) AND start_line IS NOT NULL AND end_line IS NOT NULL")?
        .query_map(params![layer, kinds], |row| {
            Ok((row.get::<_, String>(1)?, (row.get(0)?, row.get(2)?, row.get(3)?)))
        })?
    {
        let (path, span) = holder?;
        by_path.entry(path).or_default().push(span);
    }
    if by_path.is_empty() {
        return Ok(HashMap::new());
    }
    let parents: Vec<i64> = symbols.iter().filter_map(|s| s.parent_id).collect();
    let nested: HashSet<i64> = db
        .prepare_cached("SELECT id FROM symbols WHERE id IN (SELECT value FROM json_each(?)) AND kind IN ('function', 'method')")?
        .query_map(params![json_ids(&parents)], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut holders = HashMap::new();
    for symbol in symbols {
        if symbol.parent_id.is_some_and(|p| nested.contains(&p)) {
            continue;
        }
        let (Some(start), Some(end)) = (symbol.row.start_line, symbol.row.end_line) else {
            continue;
        };
        let innermost = by_path
            .get(&symbol.row.path)
            .into_iter()
            .flatten()
            .filter(|(_, from, to)| *from <= start && end <= *to)
            .max_by_key(|(_, from, _)| *from);
        if let Some((holder, _, _)) = innermost {
            holders.insert(symbol.row.id, *holder);
        }
    }
    Ok(holders)
}

/// Whether a variable's or a field's signature gives it a class expression alone, with no base, no
/// `implements` and no type of its own: `const Anon = class { … }`. Nothing but the class itself then
/// says how its methods are called.
fn holds_plain_class(signature: &str) -> bool {
    let tokens = top_level_tokens(signature);
    let Some(at) = tokens.iter().position(|t| *t == "=") else {
        return false;
    };
    let (declared, value) = tokens.split_at(at);
    if declared.contains(&":") {
        return false;
    }
    match value {
        ["=", "class", "{", end @ ..] => matches!(end, [] | [";"]),
        ["=", "class", name, "{", end @ ..] => {
            name.starts_with(is_word) && matches!(end, [] | [";"])
        }
        _ => false,
    }
}

/// Those of `symbols` that are methods of a class expression a holder has as its whole value: as with
/// a class declaration, code that reads the class calls none of its methods, which are reached
/// through its objects. A class with a base, an `implements` or a typed holder is left out: what
/// declares the method may call it, and no symbol of the class links the two. So is a method whose
/// name an unresolved use has, which may be a call on such an object.
fn reached_through_objects(
    db: &Connection,
    layer: &str,
    symbols: &[&DeclaredSymbol],
    holders: &HashMap<i64, i64>,
) -> rusqlite::Result<HashSet<i64>> {
    let mut signature = db.prepare_cached("SELECT signature FROM symbols WHERE id = ?")?;
    let mut found = HashSet::new();
    for symbol in symbols.iter().filter(|s| s.of_class_expression) {
        let Some(holder) = holders.get(&symbol.row.id) else {
            continue;
        };
        let text: String = signature.query_row([holder], |row| row.get(0))?;
        if holds_plain_class(&text) {
            found.insert(symbol.row.id);
        }
    }
    if !found.is_empty() {
        let unresolved = unresolved_by_name(db, layer)?;
        for symbol in symbols {
            if unresolved.contains_key(&symbol.row.name) {
                found.remove(&symbol.row.id);
            }
        }
    }
    Ok(found)
}

/// The other parts of each accessor of `symbols` that has one getter and more: the functions of one
/// name that one class or one function's object literal holds, all `static` or none, each a part by
/// its signature (`accessor_half`) or, in Python, by its decorator (`property_parts`). A read reaches
/// the getter alone, and any part's use is the accessor's.
fn accessor_parts(
    db: &Connection,
    layer: &str,
    symbols: &[&DeclaredSymbol],
) -> rusqlite::Result<HashMap<i64, Vec<i64>>> {
    let decorated = property_parts(db, layer)?;
    // The getters and the other parts of each.
    let mut accessors: HashMap<(i64, &str, &str, bool), [Vec<i64>; 2]> = HashMap::new();
    for symbol in symbols {
        let row = &symbol.row;
        // A member of a class is a method, one of an object literal a function.
        if row.kind != METHOD_KIND && row.kind != FUNCTION_KIND {
            continue;
        }
        let by_decorator = decorated.get(&row.id).map(|getter| (!getter, false));
        let part = by_decorator.or_else(|| accessor_half(&row.signature));
        if let (Some(parent), Some((other, on_class))) = (symbol.parent_id, part) {
            let key = (parent, &*row.kind, &*row.qualified_name, on_class);
            accessors.entry(key).or_default()[usize::from(other)].push(row.id);
        }
    }
    let mut others = HashMap::new();
    for [getters, rest] in accessors.into_values() {
        if getters.len() != 1 || rest.is_empty() {
            continue;
        }
        let parts = [getters, rest].concat();
        for part in &parts {
            let beside = parts.iter().copied().filter(|id| id != part).collect();
            others.insert(*part, beside);
        }
    }
    Ok(others)
}

/// The Python methods that are parts of a property, each with whether it is the getter: one under a
/// decorator whose name ends in `property`, or under `@total.setter`, `.getter` or `.deleter` with the
/// method's own name before the dot. The graph stores no mark of a part, so this reads the calls its
/// class makes on the lines of the method, where a decorator's is.
fn property_parts(db: &Connection, layer: &str) -> rusqlite::Result<HashMap<i64, bool>> {
    db.prepare_cached(&format!(
        "SELECT s.id, max(substr(e.dst_name, -8) = 'property') FROM symbols s
          JOIN files f ON f.layer = s.layer AND f.path = s.path AND f.lang = 'python'
          JOIN edges e ON e.src_id = s.parent_id AND e.line BETWEEN s.start_line AND s.end_line
        WHERE s.layer = ? AND s.kind = '{METHOD_KIND}' AND e.call_state IS NOT NULL
          AND (substr(e.dst_name, -8) = 'property' OR e.dst_name IN ('setter', 'getter', 'deleter') AND e.hint = s.name)
        GROUP BY s.id"
    ))?
    .query_map([layer], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

/// Whether a signature is a setter's and not a getter's, and whether it is `static`: its parameters
/// follow a name that `get` or `set` stands before. None for any other signature, as that of a
/// method named `get`. The graph stores no mark of an accessor, so this reads the signature's
/// tokens: a decorator, with its arguments, may come first, and a name may be quoted or computed.
fn accessor_half(signature: &str) -> Option<(bool, bool)> {
    let tokens = top_level_tokens(signature);
    // A word after `@` or `.` is a decorator's.
    let word = |at: usize, text: &str| {
        tokens[at] == text && (at == 0 || !matches!(tokens[at - 1], "@" | "."))
    };
    let keyword = (0..tokens.len().saturating_sub(2)).find(|&at| {
        (word(at, "get") || word(at, "set"))
            && !matches!(tokens[at + 1], "@" | "." | "(")
            && tokens[at + 2] == "("
    })?;
    let on_class = (0..keyword).any(|at| word(at, "static"));
    Some((tokens[keyword] == "set", on_class))
}

/// Whether a method's signature has the modifier `abstract`: the word before its name, so before its
/// parameters. A method named `abstract` and an `abstract new () => T` in a return type have none.
fn is_abstract(signature: &str) -> bool {
    let tokens = top_level_tokens(signature);
    let name_end = tokens.iter().position(|t| *t == "(").unwrap_or(0);
    (0..name_end).any(|at| {
        tokens[at] == "abstract"
            && (at == 0 || !matches!(tokens[at - 1], "@" | "."))
            && !matches!(tokens[at + 1], "(" | "<" | "?")
    })
}

/// Whether a member's name is an expression in brackets, as `[Symbol.iterator]` is: no name links a
/// use to it. The graph names a member with `["load"]` by its string, `load`.
fn has_computed_name(qualified_name: &str, signature: &str) -> bool {
    qualified_name.ends_with(']') && top_level_tokens(signature).contains(&"[")
}

/// Whether a member is `#private`, which only its own class can name. A member written `"#load"` has
/// the same name in the graph and is an ordinary one.
fn is_hash_private(name: &str, signature: &str) -> bool {
    name.starts_with('#') && top_level_tokens(signature).contains(&name)
}

/// The tokens of a signature outside its brackets: each word, string and other character, and an
/// opening bracket for a whole bracketed part. Comments are left out.
fn top_level_tokens(signature: &str) -> Vec<&str> {
    let mut depth = 0usize;
    let mut top = tokens_of(signature);
    top.retain(|token| {
        if matches!(*token, ")" | "]" | "}") {
            depth = depth.saturating_sub(1);
            return false;
        }
        let kept = depth == 0;
        depth += usize::from(matches!(*token, "(" | "[" | "{"));
        kept
    });
    top
}

/// Every token of a signature: each word, string and other character. Comments are left out.
fn tokens_of(signature: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut rest = signature;
    while let Some(first) = rest.chars().next() {
        // A line comment's end is not kept: it stays as its two slashes, and no `/*` starts in them.
        if rest.starts_with("//") {
            tokens.extend([&rest[..1], &rest[1..2]]);
            rest = &rest[2..];
            continue;
        }
        let mut length = first.len_utf8();
        let mut kept = !first.is_whitespace();
        if let Some(comment) = rest.strip_prefix("/*") {
            length = comment.find("*/").map_or(rest.len(), |end| end + 4);
            kept = false;
        } else if matches!(first, '"' | '\'' | '`') {
            length = string_length(rest, first).unwrap_or(length);
        } else if is_word(first) {
            length = rest.find(|c| !is_word(c)).unwrap_or(rest.len());
        }
        let (token, after) = rest.split_at(length);
        rest = after;
        if kept {
            tokens.push(token);
        }
    }
    tokens
}

/// Whether a character is one of a word: a name or a keyword.
fn is_word(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '$' | '#')
}

/// What the signature of a Java method says of the member it may implement.
#[derive(Debug, Default)]
struct JavaMethod {
    /// The type parameters its own type and it declare, and those around them.
    scope: HashSet<String>,
    /// The type of each parameter: its simple name and its dimensions, less its type arguments.
    types: Vec<String>,
    /// Whether a parameter's type is, or contains, a type parameter in scope.
    generic: bool,
    public: bool,
    /// Whether it is `private` or `static`, so that it implements nothing.
    apart: bool,
}

/// Reads the signature of the Java method `name`, `outer` being the type parameters its type is
/// written among. None when the signature is cut before its parameters end, or a line comment, whose
/// end the signature does not keep, stands in it.
fn java_method(name: &str, signature: &str, outer: &HashSet<String>) -> Option<JavaMethod> {
    let tokens = tokens_of(signature);
    if tokens.windows(2).any(|pair| pair == ["/", "/"]) {
        return None;
    }
    let mut method = JavaMethod {
        scope: outer.clone(),
        ..JavaMethod::default()
    };
    let mut at = 0;
    // An annotation may come first, with its arguments, then the type parameters and the result.
    while !(tokens.get(at + 1)? == &"(" && tokens[at] == name) {
        at = match tokens[at] {
            "@" => after_annotation(&tokens, at)?,
            "<" => {
                let end = closing(&tokens, at)?;
                // The type arguments of the result stand before the method's name, a `.` or a `[`; a
                // constructor's type parameters, before its name, follow a modifier.
                let of_result = matches!(tokens.get(end + 1), Some(&("." | "[")))
                    || tokens.get(end + 2) == Some(&"(");
                let after_modifier =
                    at == 0 || tokens[at - 1].starts_with(|c: char| c.is_lowercase());
                if after_modifier || !of_result {
                    method.scope.extend(type_parameters(&tokens[at..=end]));
                }
                end + 1
            }
            _ => at + 1,
        };
    }
    let modifiers = &tokens[..at];
    let end = closing(&tokens, at + 1)?;
    method.public = modifiers.contains(&"public");
    method.apart = modifiers.contains(&"private") || modifiers.contains(&"static");
    at += 2;
    let mut words: Vec<&str> = Vec::new();
    let mut dimensions = 0;
    while at <= end {
        match tokens[at] {
            "@" => {
                at = after_annotation(&tokens, at)?;
                continue;
            }
            "<" => {
                let close = closing(&tokens, at)?;
                method.generic |= tokens[at..close].iter().any(|t| method.scope.contains(*t));
                at = close;
            }
            "[" => dimensions += 1,
            "." if tokens[at + 1] == "." => {
                dimensions += 1;
                at += 2;
            }
            // The receiver, `C this`, is no parameter (JLS 8.4).
            "," | ")" if words.last() == Some(&"this") => words.clear(),
            "," | ")" => {
                if let [.., of, _] = words[..] {
                    method.generic |= words.iter().any(|word| method.scope.contains(*word));
                    method.types.push(of.to_string() + &"[]".repeat(dimensions));
                }
                words.clear();
                dimensions = 0;
            }
            word if word != "final" && word.starts_with(is_word) => words.push(word),
            _ => {}
        }
        at += 1;
    }
    Some(method)
}

/// The type parameters the signature of the Java type `name` declares; None when it is cut before
/// they end.
fn java_type_parameters(name: &str, signature: &str) -> Option<HashSet<String>> {
    let tokens = tokens_of(signature);
    let at = tokens.windows(2).position(|pair| {
        matches!(pair[0], "class" | "interface" | "enum" | "record") && pair[1] == name
    })? + 2;
    if tokens.get(at) != Some(&"<") {
        return Some(HashSet::new());
    }
    Some(type_parameters(&tokens[at..=closing(&tokens, at)?]))
}

/// The names a list of type parameters, `<` to `>`, declares: in each, the word before its bound or
/// its end.
fn type_parameters(list: &[&str]) -> HashSet<String> {
    let mut names = HashSet::new();
    let mut depth = 0usize;
    let mut named = false;
    for pair in list.windows(2) {
        depth += usize::from(pair[0] == "<");
        depth -= usize::from(pair[0] == ">");
        named &= !(pair[0] == "," && depth == 1);
        if depth == 1 && !named && matches!(pair[1], "extends" | "," | ">") {
            names.insert(pair[0].to_string());
            named = true;
        }
    }
    names
}

/// The index past the annotation whose `@` is at `at`, with its arguments.
fn after_annotation(tokens: &[&str], at: usize) -> Option<usize> {
    let mut end = at + 2;
    while tokens.get(end) == Some(&".") && tokens.get(end + 1) != Some(&".") {
        end += 2;
    }
    if tokens.get(end) == Some(&"(") {
        end = closing(tokens, end)? + 1;
    }
    Some(end)
}

/// The index of the bracket that closes the `(` or `<` at `open`; None when the text is cut before it.
fn closing(tokens: &[&str], open: usize) -> Option<usize> {
    let close = if tokens[open] == "(" { ")" } else { ">" };
    let mut depth = 0usize;
    (open..tokens.len()).find(|&at| {
        depth += usize::from(tokens[at] == tokens[open]);
        depth -= usize::from(tokens[at] == close);
        depth == 0
    })
}

/// The length of the string that starts `text` with `quote`; None when nothing closes it.
fn string_length(text: &str, quote: char) -> Option<usize> {
    let mut escaped = false;
    for (at, c) in text.char_indices().skip(1) {
        if !escaped && c == quote {
            return Some(at + quote.len_utf8());
        }
        escaped = !escaped && c == '\\';
    }
    None
}

/// `classOf`: the class whose uses are the symbol's too: that of a constructor, or of a member under a
/// computed name.
pub(crate) fn class_of(symbol: &DeclaredSymbol) -> Option<i64> {
    if symbol.computed_member {
        symbol.parent_id
    } else {
        symbol.constructed
    }
}

/// Which edges `e` are unresolved uses of a name: a call, or a read of a member nothing proves.
const UNRESOLVED_USE: &str =
    "(e.call_state = 'unresolved' OR (e.kind = 'references' AND e.dst_id IS NULL))";

/// `unresolvedByName`: how many unresolved calls, and unproven reads of a member, name each short name.
fn unresolved_by_name(db: &Connection, layer: &str) -> rusqlite::Result<HashMap<String, i64>> {
    db.prepare_cached(&format!("SELECT e.dst_name AS name, count(*) AS n FROM edges e WHERE e.layer = ? AND {UNRESOLVED_USE} GROUP BY e.dst_name"))?
        .query_map(params![layer], |row| {
            Ok((row.get::<_, Option<String>>(0)?, row.get::<_, i64>(1)?))
        })?
        // A symbol's name is never null, so a count of calls with no name is looked up by none.
        .filter_map(|counted| counted.map(|(name, n)| name.map(|name| (name, n))).transpose())
        .collect()
}

/// Those of `symbols` whose short name an unresolved use in production code has, so production code
/// may use them. A use of a class is one of the members `class_of` gives it for, so these have its name too.
fn maybe_used_in_production(
    db: &Connection,
    layer: &str,
    symbols: &[&DeclaredSymbol],
    judge: &mut TestJudge,
) -> rusqlite::Result<HashSet<i64>> {
    let owners: Vec<(i64, i64)> = symbols
        .iter()
        .flat_map(|s| {
            std::iter::once(s.row.id)
                .chain(class_of(s))
                .map(|named| (named, s.row.id))
        })
        .collect();
    let named: Vec<i64> = owners.iter().map(|(named, _)| *named).collect();
    let names: HashMap<i64, String> = db
        .prepare_cached(
            "SELECT id, name FROM symbols WHERE id IN (SELECT value FROM json_each(?))",
        )?
        .query_map([json_ids(&named)], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let asked = serde_json::to_string(&names.values().collect::<HashSet<_>>())
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    let uses: Vec<(String, i64, String, String, String)> = db
        .prepare_cached(&format!(
            "SELECT DISTINCT e.dst_name, s.id, s.qualified_name, s.kind, s.path FROM edges e {NAMED_SOURCE}
            WHERE e.layer = ? AND {UNRESOLVED_USE} AND e.dst_name IN (SELECT value FROM json_each(?))"
        ))?
        .query_map(params![layer, asked], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let sources: Vec<Judged> = uses
        .iter()
        .map(|(_, id, qualified_name, kind, path)| Judged {
            id: *id,
            path,
            qualified_name,
            kind,
        })
        .collect();
    let verdicts = judge.verdicts(db, layer, &sources)?;
    let in_production: HashSet<&str> = uses
        .iter()
        .zip(verdicts)
        .filter(|(_, test)| test.is_none())
        .map(|((name, ..), _)| name.as_str())
        .collect();
    Ok(owners
        .into_iter()
        .filter(|(named, _)| {
            names
                .get(named)
                .is_some_and(|name| in_production.contains(name.as_str()))
        })
        .map(|(_, id)| id)
        .collect())
}

fn by_target(refs: Vec<RefInto>) -> HashMap<i64, Vec<RefInto>> {
    let mut map: HashMap<i64, Vec<RefInto>> = HashMap::new();
    for r in refs {
        map.entry(r.target).or_default().push(r);
    }
    map
}

/// The references into the symbol `id` and into the class `cls` it is used with (`class_of`), but none
/// from the symbol itself.
fn refs_of(refs: &HashMap<i64, Vec<RefInto>>, id: i64, cls: Option<i64>) -> Vec<&RefInto> {
    let own = refs.get(&id).into_iter().flatten();
    let of_class = cls
        .and_then(|c| refs.get(&c))
        .into_iter()
        .flatten()
        .filter(|r| r.id != id);
    own.chain(of_class).collect()
}

/// The references into the holder of the symbol `id`, none from the symbol itself.
fn refs_of_holder(
    refs: &HashMap<i64, Vec<RefInto>>,
    holder: Option<i64>,
    id: i64,
) -> Vec<&RefInto> {
    holder
        .and_then(|h| refs.get(&h))
        .into_iter()
        .flatten()
        .filter(|r| r.id != id)
        .collect()
}

pub(crate) fn judged(r: &RefInto) -> Judged<'_> {
    Judged {
        id: r.id,
        path: &r.path,
        qualified_name: &r.qualified_name,
        kind: &r.kind,
    }
}

/// `categoryOf`: the list a production function or class is in, or none when production code
/// reaches it from another file. The judge is asked only where the TypeScript asks it, so its
/// verdicts are first read in the same order.
fn category_of(
    db: &Connection,
    layer: &str,
    symbol: &SymbolRow,
    callers: &[&RefInto],
    importers: &[&RefInto],
    may_callers: &[(&str, bool)],
    judge: &mut TestJudge,
) -> rusqlite::Result<Option<&'static str>> {
    if callers.is_empty() && importers.is_empty() && may_callers.is_empty() {
        return Ok(Some(UNUSED));
    }
    if !callers.is_empty() {
        let refs: Vec<Judged> = callers.iter().map(|r| judged(r)).collect();
        if judge
            .verdicts(db, layer, &refs)?
            .iter()
            .all(Option::is_some)
            && may_callers.iter().all(|(_, test)| *test)
        {
            return Ok(Some(TEST_ONLY));
        }
    }
    let paths = callers
        .iter()
        .chain(importers)
        .map(|r| r.path.as_str())
        .chain(may_callers.iter().map(|(path, _)| *path));
    if symbol.exported == 1 && paths.into_iter().all(|path| path == symbol.path) {
        return Ok(Some(FILE_LOCAL));
    }
    Ok(None)
}

/// A use of a symbol: the named symbol it is in, and whether that is test code.
#[derive(Clone, Copy)]
struct User {
    id: i64,
    test: bool,
}

/// The symbols of `users`, the uses of each judged symbol, that tests alone reach: each user of one
/// is test code or such a symbol itself, and a test is at the start of some chain into it. None of
/// `maybe_used`, which production code may use, is one, nor is anything such a symbol uses.
fn reached_from_tests_alone(
    users: &HashMap<i64, Vec<User>>,
    maybe_used: &HashSet<i64>,
) -> HashSet<i64> {
    let mut used_by: HashMap<i64, Vec<i64>> = HashMap::new();
    for (&id, users) in users {
        for user in users.iter().filter(|user| !user.test) {
            used_by.entry(user.id).or_default().push(id);
        }
    }
    let uses_of = |id: &i64| used_by.get(id).into_iter().flatten().copied();
    // Every used symbol, less those a production user outside the set reaches: a cycle stays whole.
    let mut kept: HashSet<i64> = users
        .iter()
        .filter(|(id, users)| !users.is_empty() && !maybe_used.contains(id))
        .map(|(&id, _)| id)
        .collect();
    let mut outside: Vec<i64> = used_by
        .keys()
        .copied()
        .filter(|id| !kept.contains(id))
        .collect();
    while let Some(id) = outside.pop() {
        outside.extend(uses_of(&id).filter(|used| kept.remove(used)));
    }
    // A cycle that no test reaches is no chain of a test.
    let mut frontier: Vec<i64> = kept
        .iter()
        .copied()
        .filter(|id| users[id].iter().any(|user| user.test))
        .collect();
    let mut reached: HashSet<i64> = frontier.iter().copied().collect();
    while let Some(id) = frontier.pop() {
        frontier.extend(uses_of(&id).filter(|used| kept.contains(used) && reached.insert(*used)));
    }
    reached
}

/// Those of `symbols` some file re-exports: by name, or by a star that names the symbol's file, which
/// gives what the file exports but its default export. A member goes with its class (`class_of`).
fn re_exported(
    db: &Connection,
    layer: &str,
    symbols: &[&DeclaredSymbol],
) -> rusqlite::Result<HashSet<i64>> {
    let mut targets = db.prepare_cached(&format!(
        "SELECT DISTINCT d.id, d.kind = 'file', d.path FROM edges e JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND e.kind = '{RE_EXPORT}'"
    ))?;
    let mut by_name: HashSet<i64> = HashSet::new();
    let mut by_star: HashSet<String> = HashSet::new();
    let mut rows = targets.query(params![layer])?;
    while let Some(row) = rows.next()? {
        if row.get(1)? {
            by_star.insert(row.get(2)?);
        } else {
            by_name.insert(row.get(0)?);
        }
    }
    let mut given: HashSet<i64> = symbols
        .iter()
        .filter(|s| {
            by_name.contains(&s.row.id)
                || s.row.exported == 1 && s.default_export == 0 && by_star.contains(&s.row.path)
        })
        .map(|s| s.row.id)
        .collect();
    let members: Vec<i64> = symbols
        .iter()
        .filter(|s| class_of(s).is_some_and(|class| given.contains(&class)))
        .map(|s| s.row.id)
        .collect();
    given.extend(members);
    Ok(given)
}

/// Each of the symbols `ids` with the files that re-export it by name and use it in no other way, as
/// `import { x } from "./m"; export { x };` does.
fn only_re_exporters(db: &Connection, ids: &[i64]) -> rusqlite::Result<HashSet<(i64, String)>> {
    db.prepare_cached(&format!(
        "SELECT e.dst_id, s.path FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.dst_id IN (SELECT value FROM json_each(?))
        GROUP BY e.dst_id, s.path HAVING sum(e.kind = '{RE_EXPORT}') > 0 AND sum(e.kind NOT IN ('{RE_EXPORT}', 'imports')) = 0"
    ))?
    .query_map([json_ids(ids)], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

/// What the graph has of the uses of one judged symbol, with those of what it is used with.
pub(crate) struct Uses<'a> {
    pub(crate) symbol: &'a DeclaredSymbol,
    pub(crate) calling: Vec<&'a RefInto>,
    /// The imports from other files, each with whether its file only exports the symbol again.
    pub(crate) importing: Vec<(&'a RefInto, bool)>,
    /// The may edges, and the calls and may edges of a method above its class.
    pub(crate) mays: Vec<&'a RefInto>,
    /// The unresolved uses of the name of a method it implements.
    pub(crate) by_name: Vec<&'a RefInto>,
}

/// The unresolved uses that have a symbol's name: read, or ignored as if the code had none.
#[derive(Clone, Copy, PartialEq, Eq)]
enum SameNameUses {
    Read,
    Ignored,
}

/// The list a symbol is in, by its name, and who reaches the symbol.
type Placed = (&'static str, Reachability);

/// The list each symbol of `uses` is in, in their order, with who reaches it, and the symbols that
/// tests alone reach. A symbol of `from_outside` ends a test's chain, but is not taken out of its
/// own list here.
fn classify(
    db: &Connection,
    layer: &str,
    uses: &[Uses],
    from_outside: &HashSet<i64>,
    re_exported: &HashSet<i64>,
    same_name: SameNameUses,
    judge: &mut TestJudge,
) -> rusqlite::Result<(Vec<Option<Placed>>, HashSet<i64>)> {
    let mut direct = Vec::new();
    let mut users: HashMap<i64, Vec<User>> = HashMap::new();
    for of in uses {
        let by_name = match same_name {
            SameNameUses::Read => of.by_name.as_slice(),
            SameNameUses::Ignored => &[],
        };
        let proven: Vec<Judged> = of
            .calling
            .iter()
            .chain(&of.mays)
            .map(|r| judged(r))
            .collect();
        let proven_test = judge.verdicts(db, layer, &proven)?;
        let named: Vec<Judged> = by_name.iter().map(|r| judged(r)).collect();
        let named_test = judge.verdicts(db, layer, &named)?;
        // A use by name alone does not decide `test-only` here: `maybe_used` below holds such a symbol
        // back from the list.
        let may_callers: Vec<(&str, bool)> = of
            .mays
            .iter()
            .zip(&proven_test[of.calling.len()..])
            .map(|(r, test)| (r.path.as_str(), test.is_some()))
            .chain(by_name.iter().map(|r| (r.path.as_str(), true)))
            .collect();
        // An import a file only exports again is no use when nothing else uses the symbol.
        let otherwise_used = !of.calling.is_empty() || !may_callers.is_empty();
        let importing: Vec<&RefInto> = of
            .importing
            .iter()
            .filter(|(_, only_re_exports)| otherwise_used || !only_re_exports)
            .map(|(r, _)| *r)
            .collect();
        direct.push(category_of(
            db,
            layer,
            &of.symbol.row,
            &of.calling,
            &importing,
            &may_callers,
            judge,
        )?);
        let user = |(user, test): (&Judged, &Option<_>)| User {
            id: user.id,
            test: test.is_some(),
        };
        let proven_users = proven.iter().zip(&proven_test).map(user);
        let named_users = named.iter().zip(&named_test).map(user);
        users.insert(
            of.symbol.row.id,
            proven_users
                .chain(named_users.filter(|user| user.test))
                .collect(),
        );
    }
    // Tests are not known to be the only users of a symbol that production code may use.
    let maybe_used = match same_name {
        SameNameUses::Read => {
            let tested = reached_from_tests_alone(&users, &HashSet::new());
            let candidates: Vec<&DeclaredSymbol> = uses
                .iter()
                .map(|of| of.symbol)
                .filter(|s| tested.contains(&s.row.id) && !from_outside.contains(&s.row.id))
                .collect();
            maybe_used_in_production(db, layer, &candidates, judge)?
        }
        SameNameUses::Ignored => HashSet::new(),
    };
    // Nor is a base class outside the repo known not to call a method.
    let not_proven: HashSet<i64> = maybe_used.union(from_outside).copied().collect();
    let tested = reached_from_tests_alone(&users, &not_proven);
    let lists = uses
        .iter()
        .zip(direct)
        .map(|(of, category)| {
            let id = of.symbol.row.id;
            let reachability = if category == Some(UNUSED) {
                if re_exported.contains(&id) {
                    Reachability::ReExportOnly
                } else {
                    Reachability::Unused
                }
            } else if !tested.contains(&id) {
                Reachability::Production
            } else if users[&id].iter().all(|user| user.test) {
                Reachability::TestOnly
            } else {
                Reachability::TestOnlyChain
            };
            let category = match reachability {
                Reachability::TestOnlyChain => TEST_ONLY,
                _ => category.filter(|c| *c != TEST_ONLY || !maybe_used.contains(&id))?,
            };
            Some((category, reachability))
        })
        .collect();
    Ok((lists, tested))
}

/// What `symbol_rows` reads: the rows of the functions, methods and classes, each with its symbol.
struct SymbolRows {
    listed: Vec<(i64, Listed)>,
    /// Every symbol it judged: production code of a kind the listing has.
    judged: HashSet<i64>,
    /// The symbols that tests alone reach.
    tested: HashSet<i64>,
}

/// Every use the graph has of the symbols the listing judges, by the symbol used.
pub(crate) struct UseRead {
    /// The production functions, methods and classes the graph can judge.
    symbols: Vec<DeclaredSymbol>,
    callers: HashMap<i64, Vec<RefInto>>,
    importers: HashMap<i64, Vec<RefInto>>,
    /// The variable or field each symbol written in the value of one is held by (`holders_of`).
    pub(crate) holders: HashMap<i64, i64>,
    /// The held symbols a use of the holder is no use of (`reached_through_objects`).
    through_objects: HashSet<i64>,
    holder_readers: HashMap<i64, Vec<RefInto>>,
    holder_importers: HashMap<i64, Vec<RefInto>>,
    mays: HashMap<i64, Vec<RefInto>>,
    inherited: Inherited,
    /// The other parts of each accessor (`accessor_parts`).
    parts: HashMap<i64, Vec<i64>>,
    only_re_exporters: HashSet<(i64, String)>,
    pub(crate) re_exported: HashSet<i64>,
    pub(crate) from_outside: HashSet<i64>,
}

/// Reads the uses of the functions, methods and classes of `layer`.
pub(crate) fn read_uses(
    db: &Connection,
    layer: &str,
    judge: &mut TestJudge,
) -> rusqlite::Result<UseRead> {
    let declared = declared_only(db, layer)?;
    let all = judged_symbols(db, layer, &declared)?;
    // Symbols in test code are never listed: the graph cannot judge what a test needs.
    let refs: Vec<Judged> = all
        .iter()
        .map(|s| Judged {
            id: s.row.id,
            path: &s.row.path,
            qualified_name: &s.row.qualified_name,
            kind: &s.row.kind,
        })
        .collect();
    let lanes = judge.verdicts(db, layer, &refs)?;
    let production: Vec<DeclaredSymbol> = all
        .into_iter()
        .zip(lanes)
        .filter(|(_, test)| test.is_none())
        .map(|(s, _)| s)
        .collect();
    let symbols: Vec<&DeclaredSymbol> = production.iter().collect();
    // The class of a constructor or of a member under a computed name is read too (`class_of`).
    let mut seen = HashSet::new();
    let ids: Vec<i64> = symbols
        .iter()
        .map(|s| s.row.id)
        .chain(symbols.iter().filter_map(|s| class_of(s)))
        .filter(|id| seen.insert(*id))
        .collect();
    // A call or a may edge from the symbol itself, as in a recursion, is no use of it.
    let not_self = |refs: Vec<RefInto>| refs.into_iter().filter(|r| r.id != r.target).collect();
    let mut using: Vec<RefInto> = not_self(refs_into(db, &ids, &CALL_EDGES)?);
    using.extend(type_users(db, &ids)?);
    let holders = holders_of(db, layer, &symbols)?;
    let writers = class_expression_writers(db, layer)?;
    using.extend(
        writers
            .into_iter()
            .filter(|r| !holders.contains_key(&r.target)),
    );
    let callers = by_target(using);
    let importers = by_target(refs_into(db, &ids, &["imports"])?);
    let re_exported = re_exported(db, layer, &symbols)?;
    let only_re_exporters = only_re_exporters(db, &ids)?;
    // A function written in the value of a variable or a field is used where that holder is read
    // (trustmybot/code-graph#58): the holder's readers and importers count as its own.
    let holder_ids: Vec<i64> = holders
        .values()
        .copied()
        .collect::<HashSet<i64>>()
        .into_iter()
        .collect();
    let holder_readers = by_target(refs_into(db, &holder_ids, &HOLDER_READ_EDGES)?);
    let holder_importers = by_target(refs_into(db, &holder_ids, &["imports"])?);
    let mays = by_target(not_self(may_edges_into(db, layer, &ids)?));
    let inherited = inherited_callers(db, layer, &symbols, &declared)?;
    let from_outside = called_from_outside(db, &symbols)?;
    let parts = accessor_parts(db, layer, &symbols)?;
    // Every user is judged in one read; the loops ask for the same verdicts.
    let every_user: Vec<Judged> = [
        &callers,
        &holder_readers,
        &mays,
        &inherited.proven,
        &inherited.by_name,
    ]
    .into_iter()
    .flat_map(HashMap::values)
    .flatten()
    .map(judged)
    .collect();
    judge.verdicts(db, layer, &every_user)?;
    Ok(UseRead {
        callers,
        importers,
        through_objects: reached_through_objects(db, layer, &symbols, &holders)?,
        holders,
        holder_readers,
        holder_importers,
        mays,
        inherited,
        parts,
        only_re_exporters,
        re_exported,
        from_outside,
        symbols: production,
    })
}

impl UseRead {
    /// The uses of each symbol.
    pub(crate) fn uses(&self) -> Vec<Uses<'_>> {
        self.symbols.iter().map(|s| self.uses_of(s)).collect()
    }

    fn uses_of<'a>(&'a self, symbol: &'a DeclaredSymbol) -> Uses<'a> {
        let cls = class_of(symbol);
        // Its own references and those of the class it is used with, but none from the symbol
        // itself; for an accessor's part, the other parts' too, but none from any of them.
        let id = symbol.row.id;
        let others = self.parts.get(&id).map_or(&[][..], Vec::as_slice);
        let into = |refs| {
            let mut found = refs_of(refs, id, cls);
            for other in others {
                found.extend(refs_of(refs, *other, None));
            }
            if !others.is_empty() {
                found.retain(|r| r.id != id && !others.contains(&r.id));
            }
            found
        };
        let holder = self
            .holders
            .get(&id)
            .copied()
            .filter(|_| !self.through_objects.contains(&id));
        let of_holder = |refs| refs_of_holder(refs, holder, id);
        let mut calling = into(&self.callers);
        calling.extend(of_holder(&self.holder_readers));
        let importing = into(&self.importers)
            .into_iter()
            .chain(of_holder(&self.holder_importers))
            .filter(|r| r.path != symbol.row.path)
            .map(|r| {
                let key = (r.target, r.path.clone());
                (r, self.only_re_exporters.contains(&key))
            })
            .collect();
        let mut mays = into(&self.mays);
        mays.extend(into(&self.inherited.proven));
        Uses {
            symbol,
            calling,
            importing,
            mays,
            by_name: self
                .inherited
                .by_name
                .get(&id)
                .into_iter()
                .flatten()
                .collect(),
        }
    }
}

/// The rows of the functions, methods and classes, and the symbols that tests alone reach.
fn symbol_rows(
    db: &Connection,
    layer: &str,
    unresolved: &HashMap<String, i64>,
    judge: &mut TestJudge,
) -> rusqlite::Result<SymbolRows> {
    let read = read_uses(db, layer, judge)?;
    let uses = read.uses();
    let mut classified = |same_name| {
        classify(
            db,
            layer,
            &uses,
            &read.from_outside,
            &read.re_exported,
            same_name,
            judge,
        )
    };
    let (lists, tested) = classified(SameNameUses::Read)?;
    let (lists_without, _) = classified(SameNameUses::Ignored)?;
    let mut listed = Vec::new();
    for ((of, list), list_without) in uses.iter().zip(lists).zip(lists_without) {
        let symbol = of.symbol;
        let held_back =
            |category| category != FILE_LOCAL && read.from_outside.contains(&symbol.row.id);
        // A list has it; or none does, and one would if unresolved same-name uses were ignored.
        let ((category, reachability), left_out) = match (list, list_without) {
            (Some(list), _) if !held_back(list.0) => (list, None),
            (_, Some(list)) if held_back(list.0) => (list, Some(LeftOut::OutsideBase)),
            (_, Some(list)) if list.0 == UNUSED => (list, Some(LeftOut::UnresolvedUnused)),
            (_, Some(list)) if list.0 == TEST_ONLY => (list, Some(LeftOut::UnresolvedTestOnly)),
            _ => continue,
        };
        let of_symbol = Listed {
            row: DeadCodeRow {
                category,
                kind: symbol.row.kind.clone(),
                qualified_name: symbol.row.qualified_name.clone(),
                path: symbol.row.path.clone(),
                line: symbol.row.start_line,
                unresolved_same_name: unresolved.get(&symbol.row.name).copied().unwrap_or(0),
                reachability,
                line_count: symbol
                    .row
                    .start_line
                    .zip(symbol.row.end_line)
                    .map(|(start, end)| end - start + 1),
            },
            kept_by: vec![(symbol.row.path.clone(), symbol.row.qualified_name.clone())],
            left_out,
        };
        listed.push((symbol.row.id, of_symbol));
    }
    Ok(SymbolRows {
        listed,
        judged: uses.iter().map(|of| of.symbol.row.id).collect(),
        tested,
    })
}

/// What the listing says of a symbol's product callers.
pub(crate) enum ProductCallers {
    /// None: `unused` or `test-only` lists it, in this row.
    None(DeadCodeRow),
    /// The listing only counts it: a use the graph cannot prove may reach it.
    Unproven,
    /// Product code uses it.
    Some,
}

/// What the listing of `layer` says of each symbol it judges, by id: production functions, methods
/// and classes. A symbol of another kind, or of test code, is not among them.
pub(crate) fn product_callers(
    db: &Connection,
    layer: &str,
) -> std::result::Result<HashMap<i64, ProductCallers>, DeadCodeError> {
    refuse_older_extractor(db, layer)?;
    let unresolved = unresolved_by_name(db, layer)?;
    let rows = symbol_rows(db, layer, &unresolved, &mut TestJudge::new(db)?)?;
    let mut found: HashMap<i64, ProductCallers> = rows
        .judged
        .into_iter()
        .map(|id| (id, ProductCallers::Some))
        .collect();
    for (id, listed) in rows.listed {
        if listed.left_out.is_some() {
            found.insert(id, ProductCallers::Unproven);
        } else if [UNUSED, TEST_ONLY].contains(&listed.row.category) {
            found.insert(id, ProductCallers::None(listed.row));
        }
    }
    Ok(found)
}

/// An `extends` clause of a class, as an edge `e`: an `instantiates` edge with no state. A class that
/// a class's body makes outside a method is an `instantiates` edge from the class too: a `new` in a
/// field initializer (`helper = new Helper()`) is a call, and a JSX element there is marked as made
/// (`ExtractedEdge::made`), so each has a `call_state`.
const EXTENDS: &str = "e.kind = 'instantiates' AND e.call_state IS NULL";

/// `EXTENDS`, or the use of its base class a Java class's `extends` is, `s` and `d` both classes.
pub(crate) fn extends_class() -> String {
    format!(
        "({EXTENDS} OR e.kind = '{TYPE_USE_EDGE}' AND e.hint = '{HERITAGE}' AND s.makes_objects = 1 AND d.makes_objects = 1)"
    )
}

/// Any clause that puts a type above another, as an edge `e`: `EXTENDS`, or a class's `implements`, an
/// interface's `extends`, a Java class's `extends` or the trait of a Rust `impl`, which the graph
/// stores as a use of a type with the hint `HERITAGE`.
fn any_heritage() -> String {
    format!("({EXTENDS} OR e.kind = '{TYPE_USE_EDGE}' AND e.hint = '{HERITAGE}')")
}

/// The types above each type in `types`, at every depth up the edges `clause` takes from a type to a
/// type, nearest first; a cycle is walked once.
fn ancestors_of(
    db: &Connection,
    types: &[i64],
    clause: &str,
) -> rusqlite::Result<HashMap<i64, Vec<i64>>> {
    let mut parents: HashMap<i64, Vec<i64>> = HashMap::new();
    let mut asked: HashSet<i64> = HashSet::new();
    let mut frontier: Vec<i64> = types.to_vec();
    while !frontier.is_empty() {
        frontier.retain(|id| asked.insert(*id));
        if frontier.is_empty() {
            break;
        }
        let edges: Vec<(i64, i64)> = db
            .prepare_cached(&format!(
                "SELECT DISTINCT e.src_id, e.dst_id FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
                WHERE e.src_id IN (SELECT value FROM json_each(?)) AND {clause} AND s.kind = '{TYPE_KIND}' AND d.kind = '{TYPE_KIND}' AND e.src_id <> e.dst_id ORDER BY e.src_id, e.dst_id"
            ))?
            .query_map(params![json_ids(&frontier)], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        frontier = Vec::new();
        for (below, above) in edges {
            parents.entry(below).or_default().push(above);
            frontier.push(above);
        }
    }
    let mut ancestors = HashMap::new();
    for &below in types {
        let mut seen = HashSet::from([below]);
        let mut order = Vec::new();
        let mut level = vec![below];
        while !level.is_empty() {
            let mut next = Vec::new();
            for id in level {
                for &above in parents.get(&id).into_iter().flatten() {
                    if seen.insert(above) {
                        order.push(above);
                        next.push(above);
                    }
                }
            }
            level = next;
        }
        ancestors.insert(below, order);
    }
    Ok(ancestors)
}

/// The classes that hold a method of `symbols`, each once.
fn classes_of(symbols: &[&DeclaredSymbol]) -> Vec<i64> {
    let mut seen = HashSet::new();
    symbols
        .iter()
        .filter(|s| s.row.kind == METHOD_KIND)
        .filter_map(|s| s.parent_id)
        .filter(|id| seen.insert(*id))
        .collect()
}

/// Those of `symbols` a base class outside the repo may call: the methods of a TypeScript or
/// JavaScript class that extends, itself or through its base classes, what the graph links to no class
/// of the repo. No base class calls the constructor of a class below it, nor can it name its `#private`
/// methods.
fn called_from_outside(
    db: &Connection,
    symbols: &[&DeclaredSymbol],
) -> rusqlite::Result<HashSet<i64>> {
    let bases = ancestors_of(db, &classes_of(symbols), EXTENDS)?;
    let chain: HashSet<i64> = bases
        .iter()
        .flat_map(|(class, above)| std::iter::once(class).chain(above))
        .copied()
        .collect();
    let chain: Vec<i64> = chain.into_iter().collect();
    let outside: HashSet<i64> = db
        .prepare_cached(&format!(
            "SELECT DISTINCT s.id FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
            WHERE e.src_id IN (SELECT value FROM json_each(?)) AND {EXTENDS} AND s.kind = '{TYPE_KIND}' AND d.kind IS NOT '{TYPE_KIND}' AND {IN_SCRIPT}"
        ))?
        .query_map([json_ids(&chain)], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(symbols
        .iter()
        .filter(|s| s.row.kind == METHOD_KIND && s.constructs == 0)
        .filter(|s| !is_hash_private(&s.row.name, &s.row.signature))
        .filter(|s| {
            s.parent_id.is_some_and(|class| {
                outside.contains(&class)
                    || bases
                        .get(&class)
                        .is_some_and(|above| above.iter().any(|base| outside.contains(base)))
            })
        })
        .map(|s| s.row.id)
        .collect())
}

/// The unresolved uses of each name of `named`, a method of an interface or a trait, or one an
/// abstract class declares with no body: such a use may be one of that method, since name-based
/// resolution proves no call on a value typed by the interface or the class.
pub(crate) fn unresolved_uses_of(
    db: &Connection,
    layer: &str,
    named: &[(i64, String)],
) -> rusqlite::Result<Vec<RefInto>> {
    let mut by_name: HashMap<&str, Vec<i64>> = HashMap::new();
    for (id, name) in named {
        by_name.entry(name).or_default().push(*id);
    }
    if by_name.is_empty() {
        return Ok(Vec::new());
    }
    let asked = serde_json::to_string(&by_name.keys().collect::<Vec<_>>())
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    let uses: Vec<(String, RefInto)> = db
        .prepare_cached(&format!(
            "SELECT DISTINCT e.dst_name, s.id, s.qualified_name, s.kind, s.path FROM edges e {NAMED_SOURCE}
            WHERE e.layer = ? AND {UNRESOLVED_USE} AND e.dst_name IN (SELECT value FROM json_each(?)) ORDER BY s.path, s.id"
        ))?
        .query_map(params![layer, asked], |row| {
            Ok((
                row.get(0)?,
                RefInto {
                    id: row.get(1)?,
                    qualified_name: row.get(2)?,
                    kind: row.get(3)?,
                    path: row.get(4)?,
                    target: 0,
                },
            ))
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(uses
        .iter()
        .flat_map(|(name, r)| {
            by_name
                .get(name.as_str())
                .into_iter()
                .flatten()
                .map(|target| r.to(*target))
        })
        .collect())
}

/// The classes of the layer whose own heritage clause names a type.
fn implementers(db: &Connection, layer: &str) -> rusqlite::Result<Vec<i64>> {
    db.prepare_cached(&format!(
        "SELECT DISTINCT s.id FROM edges e JOIN symbols s ON s.id = e.src_id
        WHERE e.layer = ? AND e.kind = '{TYPE_USE_EDGE}' AND e.hint = '{HERITAGE}' AND s.makes_objects = 1 ORDER BY s.id"
    ))?
    .query_map(params![layer], |row| row.get(0))?
    .collect()
}

/// The callers of each of `ids` that call it through `super` alone, each as its id and the method's:
/// such a call runs the method it names and no override.
fn super_calls(db: &Connection, ids: &[i64]) -> rusqlite::Result<HashSet<(i64, i64)>> {
    db.prepare_cached(
        "SELECT e.src_id, e.dst_id FROM edges e WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind <> 'uses_type'
        GROUP BY e.src_id, e.dst_id HAVING min(e.hint IS 'super' OR e.hint IS 'super()') = 1",
    )?
    .query_map([json_ids(ids)], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

/// The methods of the types of a layer that a type above them, or below, may share.
#[derive(Default)]
struct Members {
    /// The methods of each type, by name.
    by_name: HashMap<i64, HashMap<String, Vec<i64>>>,
    /// The superclasses of each class, nearest first.
    superclasses: HashMap<i64, Vec<i64>>,
    /// The methods of a language with overloads, each with what its signature says; None for one
    /// whose signature does not say it, which may take anything.
    overloads: HashMap<i64, Option<JavaMethod>>,
    /// The methods declared with no body.
    bodiless: HashSet<i64>,
    /// The methods of a language whose method implements a trait's only in the trait's own
    /// implementation block, each with the traits of its block: None for one nothing proves, and no
    /// entry for a method outside such a block.
    blocks: HashMap<i64, Vec<Option<i64>>>,
}

impl Members {
    /// Whether a method may implement the members of the type `above`, by where it is written.
    fn stands_for(&self, method: i64, above: i64) -> bool {
        self.blocks
            .get(&method)
            .is_none_or(|traits| traits.iter().any(|t| t.is_none_or(|id| id == above)))
    }

    /// The methods that carry the uses of `member`, a method `name` of the type `above`, on an object
    /// of `class`: of its own methods of that name and those it inherits from below `above`, the
    /// nearest, or with overloads the sure matches, else each that takes as many parameters.
    fn carriers(&self, class: i64, name: &str, above: i64, member: i64) -> Vec<i64> {
        let superclasses = |of| self.superclasses.get(&of).map_or(&[][..], Vec::as_slice);
        let over = superclasses(above);
        let mut held = std::iter::once(&class)
            .chain(superclasses(class))
            .filter(|holder| **holder != above && !over.contains(holder))
            .filter_map(|holder| self.by_name.get(holder)?.get(name))
            .map(|methods| {
                methods
                    .iter()
                    .copied()
                    .filter(|id| self.stands_for(*id, above))
            })
            .map(Iterator::collect::<Vec<i64>>);
        let Some(asked) = self.overloads.get(&member) else {
            return held.find(|methods| !methods.is_empty()).unwrap_or_default();
        };
        let known = |id: i64| self.overloads.get(&id)?.as_ref();
        // Java lets no method implement one more accessible than itself (JLS 8.4.8.3).
        let sure = |id: i64| {
            known(id).zip(asked.as_ref()).is_some_and(|(own, asked)| {
                own.types == asked.types
                    && !(own.generic || asked.generic || own.apart)
                    && (own.public || !asked.public)
                    && !self.bodiless.contains(&id)
            })
        };
        let mut methods: Vec<i64> = held.flatten().collect();
        let inherits_member = superclasses(class).contains(&above) && sure(member);
        let any_sure = inherits_member || methods.iter().any(|id| sure(*id));
        methods.retain(|id| match (known(*id), asked) {
            (Some(_), _) if any_sure => sure(*id),
            (Some(own), Some(asked)) => own.types.len() == asked.types.len(),
            _ => true,
        });
        methods
    }
}

/// The callers `inherited_callers` gives each method, by its id.
#[derive(Default)]
struct Inherited {
    /// Those by an edge.
    proven: HashMap<i64, Vec<RefInto>>,
    /// The unresolved uses of its name (`unresolved_uses_of`).
    by_name: HashMap<i64, Vec<RefInto>>,
}

/// A method of a type, as `inherited_callers` reads it.
struct MemberRow {
    id: i64,
    holder: i64,
    name: String,
    /// Whether an interface or a trait holds it.
    interface: bool,
    /// Its signature, in a language with overloads.
    signature: Option<String>,
    /// Whether its language says by the block it is written in which trait it implements.
    in_block: bool,
}

/// The trait each of `methods` implements, by the implementation block it stands in; None for one
/// nothing proves.
fn implemented_traits(
    db: &Connection,
    methods: &[i64],
) -> rusqlite::Result<Vec<(i64, Option<i64>)>> {
    if methods.is_empty() {
        return Ok(Vec::new());
    }
    db.prepare_cached(&format!(
        "SELECT e.src_id, e.dst_id FROM edges e WHERE e.src_id IN (SELECT value FROM json_each(?)) AND e.kind = '{IMPLEMENTS_EDGE}'"
    ))?
    .query_map([json_ids(methods)], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

/// The type parameters in scope in each Java type of `types`: its own and those of the types and
/// methods around it. No entry for a type when a signature is cut before they end.
fn type_parameters_in(
    db: &Connection,
    types: &[i64],
) -> rusqlite::Result<HashMap<i64, HashSet<String>>> {
    let around: Vec<(i64, String, String, String)> = db
        .prepare_cached(&format!(
            "WITH RECURSIVE around(type, id) AS (SELECT value, value FROM json_each(?)
              UNION SELECT a.type, s.parent_id FROM around a JOIN symbols s ON s.id = a.id WHERE s.parent_id IS NOT NULL)
            SELECT a.type, s.kind, s.name, s.signature FROM around a JOIN symbols s ON s.id = a.id
            WHERE s.path LIKE '%.java' AND s.kind IN ('{TYPE_KIND}', '{METHOD_KIND}', '{FUNCTION_KIND}')"
        ))?
        .query_map([json_ids(types)], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut scopes: HashMap<i64, Option<HashSet<String>>> = HashMap::new();
    for (of, kind, name, signature) in around {
        let name = name.rsplit('.').next().unwrap_or(&name);
        let declared = if kind == TYPE_KIND {
            java_type_parameters(name, &signature)
        } else {
            java_method(name, &signature, &HashSet::new()).map(|method| method.scope)
        };
        let scope = scopes.entry(of).or_insert_with(|| Some(HashSet::new()));
        match (scope.as_mut(), declared) {
            (Some(names), Some(declared)) => names.extend(declared),
            _ => *scope = None,
        }
    }
    Ok(scopes
        .into_iter()
        .filter_map(|(of, scope)| Some((of, scope?)))
        .collect())
}

/// The callers each method of `symbols` has through a type above its class
/// (trustmybot/code-graph#58): the calls and may edges into a method of the same name of a base class
/// or of an interface (`ancestors_of`), as a may edge to an override would be, where the language's
/// resolution makes none. An abstract method, one of `declared_only`, counts as an interface's does. A
/// method a class inherits implements the interfaces the class names too. A
/// call from the override itself, and one through `super`, is no use of it, nor is a use of a member it
/// does not implement (`Members::carriers`): another overload, in Java, or another trait's method, in
/// Rust.
fn inherited_callers(
    db: &Connection,
    layer: &str,
    symbols: &[&DeclaredSymbol],
    declared_only: &HashSet<i64>,
) -> rusqlite::Result<Inherited> {
    let methods: Vec<&DeclaredSymbol> = symbols
        .iter()
        .copied()
        .filter(|s| s.row.kind == METHOD_KIND && s.parent_id.is_some())
        .collect();
    let implementers = implementers(db, layer)?;
    let mut classes = classes_of(symbols);
    classes.extend(&implementers);
    let ancestors = ancestors_of(db, &classes, &any_heritage())?;
    let held: Vec<i64> = ancestors
        .iter()
        .filter(|(_, above)| !above.is_empty())
        .flat_map(|(class, above)| std::iter::once(class).chain(above))
        .copied()
        .collect::<HashSet<i64>>()
        .into_iter()
        .collect();
    if held.is_empty() {
        return Ok(Inherited::default());
    }
    let mut members = Members {
        superclasses: ancestors_of(db, &implementers, &extends_class())?,
        bodiless: declared_only.clone(),
        ..Members::default()
    };
    // The methods of the interfaces and those declared with no body, each with its name.
    let mut bodiless: Vec<(i64, String)> = Vec::new();
    let mut interfaces: HashSet<i64> = HashSet::new();
    let rows: Vec<MemberRow> = db
        .prepare_cached(&format!(
            "SELECT m.id, m.parent_id, m.name, p.makes_objects = 0, iif(m.path LIKE '%.java', m.signature, NULL), m.path LIKE '%.rs'
            FROM symbols m JOIN symbols p ON p.id = m.parent_id WHERE m.parent_id IN (SELECT value FROM json_each(?)) AND m.kind = '{METHOD_KIND}' ORDER BY m.id"
        ))?
        .query_map(params![json_ids(&held)], |row| {
            Ok(MemberRow {
                id: row.get(0)?,
                holder: row.get(1)?,
                name: row.get(2)?,
                interface: row.get(3)?,
                signature: row.get(4)?,
                in_block: row.get(5)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let in_blocks: Vec<i64> = rows.iter().filter(|m| m.in_block).map(|m| m.id).collect();
    members.blocks = in_blocks.iter().map(|id| (*id, Vec::new())).collect();
    for (method, of) in implemented_traits(db, &in_blocks)? {
        members.blocks.entry(method).or_default().push(of);
    }
    let scopes = type_parameters_in(db, &held)?;
    for MemberRow {
        id,
        holder,
        name,
        interface,
        signature,
        ..
    } in rows
    {
        if let Some(signature) = signature {
            let scope = scopes.get(&holder);
            let mut method = scope.and_then(|scope| java_method(&name, &signature, scope));
            if let Some(method) = &mut method {
                method.public |= interface;
            }
            members.overloads.insert(id, method);
        }
        if interface {
            interfaces.insert(holder);
        }
        if interface || declared_only.contains(&id) {
            bodiless.push((id, name.clone()));
        }
        let named = members.by_name.entry(holder).or_default();
        named.entry(name).or_default().push(id);
    }
    let above_methods: Vec<i64> = members
        .by_name
        .values()
        .flat_map(HashMap::values)
        .flatten()
        .copied()
        .collect();
    let mut calling = refs_into(db, &above_methods, &CALL_EDGES)?;
    let through_super = super_calls(db, &above_methods)?;
    calling.retain(|r| !through_super.contains(&(r.id, r.target)));
    let mut into_above = by_target(calling);
    for r in may_edges_into(db, layer, &above_methods)? {
        into_above.entry(r.target).or_default().push(r);
    }
    let named_above = by_target(unresolved_uses_of(db, layer, &bodiless)?);
    // The interfaces and traits another type is below. A use by name may be one of a method they give
    // a body to, as it may of one they only declare.
    let above: HashSet<i64> = ancestors.values().flatten().copied().collect();
    interfaces.retain(|id| above.contains(id));
    // The methods of the types above each method that it may override or implement.
    let mut overridden: HashMap<i64, BTreeSet<i64>> = HashMap::new();
    let types: BTreeSet<i64> = classes.iter().copied().collect();
    for class in types {
        for &above in &ancestors[&class] {
            for (name, same_name) in members.by_name.get(&above).into_iter().flatten() {
                for &member in same_name {
                    for method in members.carriers(class, name, above, member) {
                        overridden.entry(method).or_default().insert(member);
                    }
                }
            }
        }
    }
    let mut inherited = Inherited::default();
    for method in methods {
        let Some(class) = method.parent_id else {
            continue;
        };
        let above = overridden.get(&method.row.id);
        for (refs, callers, by_name) in [
            (&into_above, &mut inherited.proven, false),
            (&named_above, &mut inherited.by_name, true),
        ] {
            let itself = by_name && interfaces.contains(&class);
            let of_method: Vec<RefInto> = above
                .into_iter()
                .flatten()
                .chain(itself.then_some(&method.row.id))
                .flat_map(|above| refs.get(above).into_iter().flatten())
                .filter(|r| r.id != method.row.id && r.id != r.target)
                .map(|r| r.to(r.target))
                .collect();
            if !of_method.is_empty() {
                callers.insert(method.row.id, of_method);
            }
        }
    }
    Ok(inherited)
}

/// `isCatalog`: SQLite's own catalog, whatever the case of its name.
fn is_catalog(name: &str) -> bool {
    let lower = name.to_lowercase();
    CATALOG_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
}

/// `tableRows`: the tables the repo creates and production code reads, and only test code writes, or
/// nothing writes, each at the production statement that creates it or, when only test code creates
/// it, at its first production reader. All are left out, to be counted, when production code writes a
/// table whose name it makes at run time: that write may be to any of them. `tested` are the symbols
/// that tests alone reach.
fn table_rows(
    db: &Connection,
    layer: &str,
    unresolved: &HashMap<String, i64>,
    tested: &HashSet<i64>,
    judge: &mut TestJudge,
) -> rusqlite::Result<Vec<Listed>> {
    let mut production = |refs: Vec<TableRef>| -> rusqlite::Result<Vec<TableRef>> {
        let judged: Vec<Judged> = refs
            .iter()
            .map(|r| Judged {
                id: r.id,
                path: &r.path,
                qualified_name: &r.qualified_name,
                kind: &r.kind,
            })
            .collect();
        let test = judge.verdicts(db, layer, &judged)?;
        Ok(refs
            .into_iter()
            .zip(test)
            .filter(|(_, test)| test.is_none())
            .map(|(r, _)| r)
            .collect())
    };
    let mut readers: HashMap<i64, Vec<TableRef>> = HashMap::new();
    let tables = is_table_node("t");
    for r in production(table_refs(db, layer, "reads_data", &tables)?)? {
        readers.entry(r.table_id).or_default().push(r);
    }
    let (creates, writes): (Vec<TableRef>, Vec<TableRef>) =
        table_refs(db, layer, "writes_data", &tables)?
            .into_iter()
            .partition(|r| r.creating);
    let created: HashSet<i64> = creates.iter().map(|r| r.table_id).collect();
    let mut creators: HashMap<i64, TableRef> = HashMap::new();
    for r in production(creates)? {
        creators.entry(r.table_id).or_insert(r);
    }
    let mut unnamed_writes = table_refs(db, layer, "writes_data", STORE_NODE)?;
    unnamed_writes.retain(|r| !r.creating);
    let held_back = !production(unnamed_writes)?.is_empty();
    let writers: HashSet<i64> = production(writes)?.iter().map(|r| r.table_id).collect();
    let mut listed = Vec::new();
    for table in tables_of(db, layer)? {
        let Some(reading) = readers.get(&table.id) else {
            continue;
        };
        if writers.contains(&table.id)
            || !created.contains(&table.id)
            || is_catalog(&table.qualified_name)
        {
            continue;
        }
        let place = creators.get(&table.id).unwrap_or(&reading[0]);
        listed.push(Listed {
            row: DeadCodeRow {
                category: UNWRITTEN_TABLE,
                kind: table.kind,
                qualified_name: table.qualified_name,
                path: place.path.clone(),
                line: place.line,
                unresolved_same_name: unresolved.get(&table.name).copied().unwrap_or(0),
                reachability: if reading.iter().all(|r| tested.contains(&r.id)) {
                    Reachability::TestOnlyChain
                } else {
                    Reachability::Production
                },
                line_count: None,
            },
            kept_by: reading
                .iter()
                .map(|r| (r.path.clone(), r.qualified_name.clone()))
                .collect(),
            left_out: held_back.then_some(LeftOut::UnnamedWrite),
        });
    }
    Ok(listed)
}

/// How many source lines `rows` take, a line two of them share, as a function's and one nested in it,
/// counted once.
fn distinct_lines_of(rows: &[DeadCodeRow]) -> i64 {
    distinct_lines(
        rows.iter()
            .filter_map(|r| Some((r.path.as_str(), r.line?, r.line? + r.line_count?)))
            .collect(),
    )
}

/// How many source lines `spans` take, each a file with its first line and the line past its last,
/// one that two of them share counted once.
pub(crate) fn distinct_lines(mut spans: Vec<(&str, i64, i64)>) -> i64 {
    spans.sort_unstable();
    let mut total = 0;
    let mut counted = ("", 0);
    for (path, start, end) in spans {
        let from = if counted.0 == path {
            start.max(counted.1)
        } else {
            start
        };
        total += (end - from).max(0);
        counted = (path, end.max(from));
    }
    total
}

/// `surestFirst`: the fewest unresolved uses of its name, then by path, line (none last) and name.
pub(crate) fn surest_first(a: &DeadCodeRow, b: &DeadCodeRow) -> Ordering {
    a.unresolved_same_name
        .cmp(&b.unresolved_same_name)
        .then_with(|| locale_compare(&a.path, &b.path))
        .then_with(|| match (a.line, b.line) {
            (Some(x), Some(y)) => x.cmp(&y),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            // Infinity - Infinity is NaN, which the comparator treats as a tie.
            (None, None) => Ordering::Equal,
        })
        .then_with(|| locale_compare(&a.qualified_name, &b.qualified_name))
}

/// Refuses a layer built by an older extractor, whose edges the listing would misread.
pub(crate) fn refuse_older_extractor(
    db: &Connection,
    layer: &str,
) -> std::result::Result<(), DeadCodeError> {
    let extractor: Option<i64> = db
        .prepare_cached("SELECT extractor FROM layers WHERE layer = ?")?
        .query_row(params![layer], |row| row.get(0))
        .optional()?;
    if let Some(extractor) = extractor
        && extractor < EXTRACTOR_VERSION
    {
        return Err(DeadCodeError::OlderExtractor(format!(
            "the code graph's layer {layer} was built by an older extractor ({extractor}, now {EXTRACTOR_VERSION}), so the dead-code listing would be wrong; `code-graph index` rebuilds it"
        )));
    }
    Ok(())
}

/// The dead code of `layer`, filtered by the areas of `options`, whose filter it builds first: an
/// unknown area is refused before a layer built by an older extractor.
pub fn dead_code(
    db: &Connection,
    layer: &str,
    options: &DeadCodeOptions,
) -> std::result::Result<DeadCodeAnswer, DeadCodeError> {
    let skip = options.skip.as_deref().unwrap_or_default();
    let filter =
        AreaFilter::new(db, layer, options.area.as_deref(), skip).map_err(|error| match error {
            areas::AreaFilterError::UnknownArea(message) => DeadCodeError::UnknownArea(message),
            areas::AreaFilterError::Read(error) => DeadCodeError::Read(error),
        })?;
    refuse_older_extractor(db, layer)?;
    let limit = js_clamp(
        options.limit.unwrap_or(DEAD_CODE_LIMIT),
        1.0,
        DEAD_CODE_LIMIT_MAX,
    );
    let offset = js_max(options.offset.unwrap_or(0.0), 0.0);
    let unresolved = unresolved_by_name(db, layer)?;
    let mut judge = TestJudge::new(db)?;
    let kind = options.kind.as_deref();
    // A symbol's row depends on users of every kind, so the kind filters the rows, not the read.
    let SymbolRows { listed, tested, .. } = symbol_rows(db, layer, &unresolved, &mut judge)?;
    let mut listed: Vec<Listed> = listed.into_iter().map(|(_, listed)| listed).collect();
    if kind.is_none() || kind == Some(DATA_SOURCE_KIND) {
        listed.extend(table_rows(db, layer, &unresolved, &tested, &mut judge)?);
    }
    listed.retain(|l| kind.is_none_or(|kind| l.row.kind == kind));
    let mut kept: Vec<DeadCodeRow> = Vec::new();
    let mut test_only_left_out = 0;
    let mut unused_left_out = 0;
    let mut outside_base_left_out = 0;
    let mut unwritten_tables_held_back = 0;
    for l in listed {
        let keep = match &filter {
            None => true,
            Some(filter) => {
                let mut any = false;
                for (path, qualified_name) in &l.kept_by {
                    if filter.keeps_symbol(db, layer, path, qualified_name)? {
                        any = true;
                        break;
                    }
                }
                any
            }
        };
        if !keep {
            continue;
        }
        match l.left_out {
            Some(LeftOut::UnresolvedTestOnly) => test_only_left_out += 1,
            Some(LeftOut::UnresolvedUnused) => unused_left_out += 1,
            Some(LeftOut::OutsideBase) => outside_base_left_out += 1,
            Some(LeftOut::UnnamedWrite) => unwritten_tables_held_back += 1,
            None => kept.push(l.row),
        }
    }
    let total = |category: &str| count(kept.iter().filter(|r| r.category == category).count());
    let totals = Totals {
        unused: total(UNUSED),
        test_only: total(TEST_ONLY),
        file_local: total(FILE_LOCAL),
        unwritten_table: total(UNWRITTEN_TABLE),
    };
    let asked: Vec<&str> = match options.category.as_deref() {
        None => DEAD_CODE_CATEGORIES.to_vec(),
        Some(category) => vec![category],
    };
    let mut rows: Vec<DeadCodeRow> = Vec::new();
    for category in asked {
        let mut of: Vec<DeadCodeRow> = kept
            .iter()
            .filter(|r| r.category == category)
            .cloned()
            .collect();
        of.sort_by(surest_first);
        rows.extend(of);
    }
    let total_line_count = distinct_lines_of(&rows);
    let (shown, more) = page(&rows, offset, limit);
    Ok(DeadCodeAnswer {
        totals,
        test_only_left_out,
        unused_left_out,
        outside_base_left_out,
        unwritten_tables_held_back,
        total_line_count,
        rows: shown.to_vec(),
        offset,
        limit,
        more,
    })
}

fn count(n: usize) -> i64 {
    i64::try_from(n).unwrap_or(i64::MAX)
}

/// The dead code of `layer`, as code_graph_dead answers it from `deadCode(db, layer, { category,
/// kind, filter, limit, offset })` with the filter of `area` and `skip`; an unknown area and a
/// layer built by an older extractor are refused in the TypeScript's words.
pub fn dead_code_of(
    graph: &crate::Graph,
    layer: &str,
    options: &DeadCodeOptions,
) -> Result<DeadCodeAnswer, crate::LookupError> {
    graph.read(|db| {
        dead_code(db, layer, options).map_err(|error| error.into_lookup_error(graph.file()))
    })
}

#[cfg(test)]
mod tests {
    use super::{DeadCodeRow, EXTENDS, ancestors_of, any_heritage, is_catalog, surest_first};
    use rusqlite::Connection;
    use std::cmp::Ordering;
    use std::collections::HashSet;

    fn row(unresolved: i64, path: &str, line: Option<i64>, name: &str) -> DeadCodeRow {
        DeadCodeRow {
            category: "unused",
            kind: "function".into(),
            qualified_name: name.into(),
            path: path.into(),
            line,
            unresolved_same_name: unresolved,
            reachability: super::Reachability::Unused,
            line_count: Some(1),
        }
    }

    #[test]
    fn an_accessor_is_told_by_the_keyword_before_its_name() {
        for (signature, half) in [
            ("get v()", Some((false, false))),
            ("private set v(x: number)", Some((true, false))),
            ("static override get v(): number", Some((false, true))),
            ("get()", None),
            ("static set(x: number)", None),
            ("async load(get v)", None),
            ("total()", None),
            ("", None),
            ("@input() get v()", Some((false, false))),
            ("@input set v(x)", Some((true, false))),
            (
                "@a.b({ c: 'set (x', d: [1] }) @(e) static set v(x)",
                Some((true, true)),
            ),
            ("@static get v()", Some((false, false))),
            (
                "@input() /* a (note */ get /* b */ v()",
                Some((false, false)),
            ),
            ("get 'a b'()", Some((false, false))),
            ("set [key(1)](x)", Some((true, false))),
            ("get #v()", Some((false, false))),
            ("static get get()", Some((false, true))),
            ("set static(x)", Some((true, false))),
            ("@get v()", None),
            ("@a.set v(x)", None),
            ("@set() v()", None),
            ("@input get()", None),
            ("@input() static set(x)", None),
            ("total(x = { get v() { return 1; } })", None),
            ("get v", None),
            ("@input({ cut: 'off", None),
        ] {
            assert_eq!(super::accessor_half(signature), half, "{signature}");
        }
    }

    #[test]
    fn a_java_signature_says_what_a_method_takes_and_whether_a_type_parameter_is_in_it() {
        let outer = HashSet::from(["T".to_string()]);
        for (signature, types, generic) in [
            ("public void put()", vec![], false),
            ("void put(String s, int n);", vec!["String", "int"], false),
            ("List<T> put(final java.util.Date d)", vec!["Date"], false),
            ("List<String>[] put(String s)", vec!["String"], false),
            ("Map<K, T>.Entry put(K k)", vec!["K"], false),
            ("void put(T t)", vec!["T"], true),
            ("void put(Map<String, List<T>> m)", vec!["Map"], true),
            ("void put(T.Part p)", vec!["Part"], true),
            ("<U> void put(U u)", vec!["U"], true),
            (
                "public <A, @N(1) U extends Set<K> & Run> K put(Set<U> s)",
                vec!["Set"],
                true,
            ),
            (
                "public <U extends Set<K> & Run> void put(K k, Run r)",
                vec!["K", "Run"],
                false,
            ),
            (
                "void put(int a[], String... s, int @N [][] b)",
                vec!["int[]", "String[]", "int[][]"],
                false,
            ),
            (
                "@N(v = \"a put(x)\", n = 1 << 3) void put(@a.N(\"(<,\") String /* a, b */ s)",
                vec!["String"],
                false,
            ),
            ("void put(Impl this, String s)", vec!["String"], false),
        ] {
            let method = super::java_method("put", signature, &outer).expect(signature);
            assert_eq!(method.types, types, "{signature}");
            assert_eq!(method.generic, generic, "{signature}");
        }
        for cut in [
            "void put(String s, in…",
            "void put(String s, // a int b)",
            "…",
        ] {
            assert!(super::java_method("put", cut, &outer).is_none(), "{cut}");
        }
    }

    #[test]
    fn the_type_parameters_of_a_java_type_follow_its_name() {
        for (signature, names) in [
            ("public class Box extends Base<String>", Some(vec![])),
            (
                "@A(\"class Box<T>\") class Box<K extends Set<X>, V> extends Base<K>",
                Some(vec!["K", "V"]),
            ),
            ("record Box<T>(T of)", Some(vec!["T"])),
            ("class Box<K extends Set<…", None),
            ("@Long(…", None),
        ] {
            let names =
                names.map(|names| names.into_iter().map(String::from).collect::<HashSet<_>>());
            assert_eq!(
                super::java_type_parameters("Box", signature),
                names,
                "{signature}"
            );
        }
    }

    #[test]
    fn an_abstract_method_is_told_by_the_modifier_before_its_name() {
        for (signature, is) in [
            ("abstract load(): void", true),
            ("protected abstract override load<T>(a: T): void", true),
            ("abstract get size(): number", true),
            ("abstract [KEY](): void", true),
            ("abstract abstract(): void", true),
            ("abstract()", false),
            ("abstract<T>(a: T)", false),
            ("abstract?(): void", false),
            ("get abstract()", false),
            ("@abstract load()", false),
            ("base(): abstract new () => T", false),
            ("load(a: abstract new () => T)", false),
            ("", false),
        ] {
            assert_eq!(super::is_abstract(signature), is, "{signature}");
        }
    }

    #[test]
    fn a_hash_private_member_is_told_from_a_quoted_name() {
        for (name, signature, is) in [
            ("#load", "async #load<T>(a: T)", true),
            ("#size", "get #size(): number", true),
            ("#load", "'#load'()", false),
            ("#load", "['#load']()", false),
            ("load", "private load()", false),
        ] {
            assert_eq!(super::is_hash_private(name, signature), is, "{signature}");
        }
    }

    #[test]
    fn a_computed_name_is_an_expression_in_brackets() {
        for (name, signature, is) in [
            ("Bag.[Symbol.iterator]", "[Symbol.iterator]()", true),
            ("[KEY]", "static async *[KEY](a: string[])", true),
            ("Bag.load", "['load']()", false),
            ("Bag.a[]", "'a[]'()", false),
            ("Bag.load", "load(): [number]", false),
        ] {
            assert_eq!(super::has_computed_name(name, signature), is, "{signature}");
        }
    }

    #[test]
    fn a_plain_class_is_a_holders_whole_value_with_no_base_and_no_type() {
        for (signature, is) in [
            ("const Anon = class { run() { return 1; } };", true),
            ("const Anon = class Inner { a = { b: 1 }; };", true),
            ("static Part = class { run() { return th", true),
            ("const Anon = class extends Base { run() {} };", false),
            ("const Anon = class Inner extends Base { run() {} };", false),
            ("const Anon = class implements Shape { run() {} };", false),
            ("const Anon: new () => Shape = class { run() {} };", false),
            ("const parts = { Inner: class { run() {} } };", false),
            ("const made = new (class { run() {} })();", false),
            ("let later", false),
        ] {
            assert_eq!(super::holds_plain_class(signature), is, "{signature}");
        }
    }

    #[test]
    fn surest_first_orders_by_unresolved_then_path_line_and_name() {
        assert_eq!(
            surest_first(&row(0, "b", Some(9), "z"), &row(1, "a", Some(1), "a")),
            Ordering::Less
        );
        assert_eq!(
            surest_first(&row(0, "a", Some(9), "a"), &row(0, "B", Some(1), "a")),
            Ordering::Less
        );
        assert_eq!(
            surest_first(&row(0, "a", Some(9), "a"), &row(0, "a", None, "a")),
            Ordering::Less
        );
        assert_eq!(
            surest_first(&row(0, "a", None, "b"), &row(0, "a", None, "a")),
            Ordering::Greater
        );
    }

    #[test]
    fn a_line_that_two_rows_share_is_counted_once() {
        let of = |path: &str, line, lines| DeadCodeRow {
            line_count: Some(lines),
            ..row(0, path, Some(line), "f")
        };
        let table = DeadCodeRow {
            line_count: None,
            ..row(0, "a", Some(40), "t")
        };
        // 1-10 holds 2-4 and 6-6, 10-12 starts on its last line, 20-20 stands alone, and b is another file.
        let rows = [
            of("a", 6, 1),
            of("b", 1, 2),
            of("a", 1, 10),
            of("a", 2, 3),
            of("a", 10, 3),
            of("a", 20, 1),
            table,
        ];
        assert_eq!(super::distinct_lines_of(&rows), 12 + 1 + 2);
        assert_eq!(super::distinct_lines_of(&[]), 0);
    }

    #[test]
    fn the_catalog_is_known_by_its_prefix_in_any_case() {
        assert!(is_catalog("sqlite_master"));
        assert!(is_catalog("SQLITE_sequence"));
        assert!(is_catalog("Pragma_table_info"));
        assert!(!is_catalog("orders"));
    }

    #[test]
    fn a_chain_is_followed_from_a_test_through_any_depth_and_cycle() {
        // 1 is called by a test, 2 by 1, 3 and 4 by each other and 3 by 2; 5 and 6 only by each
        // other; 7 by 1 and by 8, which nothing calls; 9 by 7; 10 by 2 and by a file's own code.
        let user = |id| super::User { id, test: id < 0 };
        let users = [
            (1, vec![-1]),
            (2, vec![1]),
            (3, vec![2, 4]),
            (4, vec![3]),
            (5, vec![6]),
            (6, vec![5]),
            (7, vec![1, 8]),
            (8, vec![]),
            (9, vec![7]),
            (10, vec![2, 100]),
        ]
        .into_iter()
        .map(|(id, by)| (id, by.into_iter().map(user).collect()))
        .collect();
        let reached = |maybe_used: &[i64]| {
            let maybe_used = maybe_used.iter().copied().collect();
            let mut ids: Vec<i64> = super::reached_from_tests_alone(&users, &maybe_used)
                .into_iter()
                .collect();
            ids.sort_unstable();
            ids
        };
        assert_eq!(reached(&[]), vec![1, 2, 3, 4]);
        // Production code may use 2, so what 2 uses is no chain either.
        assert_eq!(reached(&[2]), vec![1]);
    }

    #[test]
    fn a_class_a_field_initializer_constructs_is_no_base_class() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE symbols (id INTEGER PRIMARY KEY, kind TEXT);
            CREATE TABLE edges (src_id INTEGER, dst_id INTEGER, kind TEXT, hint TEXT, call_state TEXT);
            INSERT INTO symbols VALUES (1, 'type'), (2, 'type'), (3, 'type'), (4, 'type');
            -- Owner (1) extends Base (2), which extends Root (3); Owner's field initializer and
            -- Base's both construct a Helper (4), as a call.
            INSERT INTO edges VALUES (1, 2, 'instantiates', NULL, NULL), (2, 3, 'instantiates', NULL, NULL),
              (1, 4, 'instantiates', NULL, 'resolved'), (2, 4, 'instantiates', NULL, 'unresolved');",
        )
        .unwrap();
        let ancestors = ancestors_of(&db, &[1, 4], EXTENDS).unwrap();
        assert_eq!(ancestors[&1], vec![2, 3]);
        assert_eq!(ancestors[&4], Vec::<i64>::new());
    }

    #[test]
    fn a_type_a_heritage_clause_names_is_above_the_class_and_one_an_annotation_names_is_not() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE symbols (id INTEGER PRIMARY KEY, kind TEXT);
            CREATE TABLE edges (src_id INTEGER, dst_id INTEGER, kind TEXT, hint TEXT, call_state TEXT);
            INSERT INTO symbols VALUES (1, 'type'), (2, 'type'), (3, 'type'), (4, 'type');
            -- Class 1 implements 2, which extends 3 and 2 again; a field of 1 has the type 4.
            INSERT INTO edges VALUES (1, 2, 'uses_type', '<heritage>', NULL), (2, 3, 'uses_type', '<heritage>', NULL),
              (3, 2, 'uses_type', '<heritage>', NULL), (1, 4, 'uses_type', './four', NULL);",
        )
        .unwrap();
        let above = |clause: &str| ancestors_of(&db, &[1], clause).unwrap()[&1].clone();
        assert_eq!(above(&any_heritage()), vec![2, 3]);
        assert_eq!(above(EXTENDS), Vec::<i64>::new());
    }
}
