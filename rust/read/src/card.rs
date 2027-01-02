//! A symbol's card and the lookups that answer with cards: a symbol by name and the calls to it.
//! A key the answer has only when present is absent otherwise.
use crate::areas::{self, Area, SymbolAreas, SymbolAt};
use crate::constructors::{
    self, CONSTRUCTION, MAY_CONSTRUCTION, MAY_COPY, Run, SEVERAL_CONSTRUCTORS, class_named_twice,
};
use crate::find::{
    self, FILE_KIND, NameMatch, NamedRows, SETTING_KIND, SYMBOL_ROW_COLUMNS, SymbolRow, symbol_row,
};
use crate::impact::{self, NotFollowed, RUN_EDGE, TestThrough};
use crate::js_order::{Either, Null};
use crate::js_order::{JsRecord, to_js_in_order};
use crate::js_text::locale_compare;
use crate::near::{self, Nearest};
use crate::{CallCounts, counts_of};
use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use std::collections::{HashMap, HashSet};
use std::hash::Hash;

/// The most rows a card lists in each of its lists: `CARD_LIST_MAX`.
pub(crate) const CARD_LIST_MAX: usize = 50;
/// The most lines one row lists: `ROW_LINES_MAX`.
const ROW_LINES_MAX: usize = 10;
/// The most members one row of a class's member callers names.
const ROW_MEMBERS_MAX: usize = 10;
/// The most cards a lookup answers: `SYMBOL_MATCHES_MAX`.
const SYMBOL_MATCHES_MAX: usize = 10;
/// The edge kinds a symbol's callers come by, a value reference among them: `CALL_EDGES`.
pub(crate) const CALL_EDGES: [&str; 5] = ["calls", "instantiates", "runs", "sources", "references"];
/// The call states in their usual order.
const CALL_STATES: [&str; 3] = ["resolved", "external", "unresolved"];
/// A call edge whose call state is not set: `NO_CALL_STATE`.
const NO_CALL_STATE: &str = "none";
pub(crate) const SETTING_READ_EDGE: &str = "reads_config";
pub(crate) const FIELD_READ_EDGE: &str = "reads_field";
pub(crate) const FIELD_WRITE_EDGE: &str = "writes_field";
/// From the symbol that writes a type to a type it names, or to the value of a `typeof`. It runs
/// nothing, so it is no call.
pub(crate) const TYPE_USE_EDGE: &str = "uses_type";
/// From a file to what it re-exports, a symbol or, of a star, a file. It uses nothing.
const RE_EXPORT_EDGE: &str = "re_exports";
/// From a method to the trait whose implementation block it stands in: `IMPLEMENTS` in
/// rust/extract/src/contract.rs. With no end, the trait is not proven.
pub(crate) const IMPLEMENTS_EDGE: &str = "implements";
/// `NODE_LABELS.type`: a class, or any other type.
pub(crate) const TYPE_KIND: &str = "type";
/// `NODE_LABELS.field`, `NODE_LABELS.dataSource` and `SQL_DATA.table`.
const FIELD_KIND: &str = "field";
const DATA_SOURCE_KIND: &str = "data_source";
const TABLE_SIGNATURE: &str = "table";
const TESTS_LANE: &str = "test";

/// A reference made inside an unnamed function is reported from the nearest named symbol around it: `NAMED_SOURCE`.
pub(crate) const NAMED_SOURCE: &str =
    "JOIN symbols src ON src.id = e.src_id JOIN symbols s ON s.id = COALESCE(src.named_id, src.id)";

/// A card's symbol, as `SymbolCard.symbol`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardSymbol {
    pub kind: String,
    pub qualified_name: String,
    pub path: String,
    pub start_line: Option<i64>,
    pub end_line: Option<i64>,
    pub signature: String,
    pub doc: String,
    pub exported: bool,
}

/// One caller or importer, with its first lines and a count of the rest: `RefRow`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefRow {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub lines: Vec<i64>,
    pub more_lines: i64,
    /// On a caller of a file that runs it in a process of its own: the run, as
    /// "startSync runs src/sync.ts".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub through: Option<String>,
    /// True on an importer whose every import takes a type alone and loads no code.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_only: Option<bool>,
}

/// Where a resolved call goes.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalleeTarget {
    pub qualified_name: String,
    pub path: String,
}

/// One thing a symbol refers to: `CalleeRow`; `own` and `reason` only when they hold, before `lines`.
pub struct CalleeRow {
    pub name: String,
    pub edge: String,
    pub resolution: String,
    pub state: Either<String, Null>,
    pub target: Either<CalleeTarget, Null>,
    pub own: Option<u32>,
    pub reason: Option<String>,
    pub lines: Vec<i64>,
    pub more_lines: i64,
}

to_js_in_order!(CalleeRow {
    name: "name",
    edge: "edge",
    resolution: "resolution",
    state: "state",
    target: "target",
    own: "own" present,
    reason: "reason" present,
    lines: "lines",
    more_lines: "moreLines",
});

/// One symbol at the other end of may edges: `MayEdgeRow`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MayEdgeRow {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub lines: Vec<i64>,
    pub more_lines: i64,
    pub edge: String,
    pub rule: String,
    pub candidates: i64,
    pub label: String,
}

/// One symbol outside a class that calls its members, with the members' names: `MemberCallerRow`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberCallerRow {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub lines: Vec<i64>,
    pub more_lines: i64,
    pub members: Vec<String>,
    pub more_members: i64,
}

/// One reader of a table the symbol writes: `TableReaderRow`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableReaderRow {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub lines: Vec<i64>,
    pub more_lines: i64,
    pub table: String,
}

/// One settings key a symbol reads: `SettingReadRow`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingReadRow {
    pub name: String,
    pub path: String,
    pub line: Option<i64>,
    pub lines: Vec<i64>,
    pub more_lines: i64,
}

/// One reader of a setting or a key below it: `SettingReaderRow`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingReaderRow {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub lines: Vec<i64>,
    pub more_lines: i64,
    pub key: String,
}

/// One field a symbol reads or writes: `FieldRow`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldRow {
    pub qualified_name: String,
    pub path: String,
    pub line: Option<i64>,
    pub lines: Vec<i64>,
    pub more_lines: i64,
}

/// How many rows of each list were left out past the cap: `SymbolCard.more`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardMore {
    pub callers: i64,
    /// Only on a card with `memberCallers`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_callers: Option<i64>,
    /// Only on a card with `typeUsers`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_users: Option<i64>,
    pub importers: i64,
    pub callees: i64,
    pub possible_callers: i64,
    pub possible_callees: i64,
    pub table_readers: i64,
    pub settings_read: i64,
    pub setting_readers: i64,
    pub fields_read: i64,
    pub fields_written: i64,
    pub field_readers: i64,
    pub field_writers: i64,
}

/// A reference that names the symbol but could not be proven to mean it: `SymbolRef`.
#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SymbolRef {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub line: Option<i64>,
}

/// The unresolved references of a card, counted, with a sample.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Unresolved {
    pub count: i64,
    pub sample: Vec<SymbolRef>,
}

/// A concept on a card, by name and status.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardConcept {
    pub name: String,
    pub status: String,
}

/// What the graph knows of one symbol: `SymbolCard`; `memberCallers` only on a class whose members
/// are called from outside it; `typeUsers` only when some code uses it as a type; `callsNote` only when a call is unresolved, right after `calls`;
/// `testsThrough` only when the way to a test runs a script or reads the file as text; `notFollowed`
/// only when it has no test and a test file loads a module by a path the graph cannot know.
pub struct SymbolCard {
    pub symbol: CardSymbol,
    pub callers: Vec<RefRow>,
    pub member_callers: Option<Vec<MemberCallerRow>>,
    pub type_users: Option<Vec<RefRow>>,
    pub importers: Vec<RefRow>,
    pub callees: Vec<CalleeRow>,
    pub possible_callers: Vec<MayEdgeRow>,
    pub possible_callees: Vec<MayEdgeRow>,
    pub table_readers: Vec<TableReaderRow>,
    pub settings_read: Vec<SettingReadRow>,
    pub setting_readers: Vec<SettingReaderRow>,
    pub fields_read: Vec<FieldRow>,
    pub fields_written: Vec<FieldRow>,
    pub field_readers: Vec<RefRow>,
    pub field_writers: Vec<RefRow>,
    pub more: CardMore,
    pub calls: CallCounts,
    pub calls_note: Option<String>,
    pub tests: Vec<String>,
    pub tests_through: Option<Vec<TestThrough>>,
    pub not_followed: Option<NotFollowed>,
    pub unresolved: Unresolved,
    pub concepts: Vec<CardConcept>,
    pub areas: Vec<String>,
    pub code_type: String,
}

to_js_in_order!(SymbolCard {
    symbol: "symbol",
    callers: "callers",
    member_callers: "memberCallers" present,
    type_users: "typeUsers" present,
    importers: "importers",
    callees: "callees",
    possible_callers: "possibleCallers",
    possible_callees: "possibleCallees",
    table_readers: "tableReaders",
    settings_read: "settingsRead",
    setting_readers: "settingReaders",
    fields_read: "fieldsRead",
    fields_written: "fieldsWritten",
    field_readers: "fieldReaders",
    field_writers: "fieldWriters",
    more: "more",
    calls: "calls",
    calls_note: "callsNote" present,
    tests: "tests",
    tests_through: "testsThrough" present,
    not_followed: "notFollowed" present,
    unresolved: "unresolved",
    concepts: "concepts",
    areas: "areas",
    code_type: "codeType",
});

/// The callers of a name in one call state: `CallsToState`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallsToState {
    pub state: String,
    pub count: i64,
    pub callers: Vec<RefRow>,
    pub more: i64,
}

/// The calls to a name no symbol of the project defines: `CallsTo`, `byState` keyed in the order of `states`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallsTo {
    pub name: String,
    pub total: i64,
    pub by_state: JsRecord<i64>,
    pub states: Vec<CallsToState>,
}

/// The full name that reaches a type's constructors, and how many have it.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConstructorsNamed {
    pub qualified_name: String,
    pub count: i64,
}

/// The constructors of the types of `shown`, by full name, in the order found.
fn constructor_names(
    constructors: &[SymbolRow],
    shown: &[SymbolRow],
) -> Option<Vec<ConstructorsNamed>> {
    let mut named: Vec<ConstructorsNamed> = Vec::new();
    for row in constructors {
        let class = class_named_twice(row);
        let of_shown = shown
            .iter()
            .any(|of| class == Some(of.qualified_name.as_str()));
        if !of_shown {
            continue;
        }
        match named
            .iter_mut()
            .find(|n| n.qualified_name == row.qualified_name)
        {
            Some(n) => n.count += 1,
            None => named.push(ConstructorsNamed {
                qualified_name: row.qualified_name.clone(),
                count: 1,
            }),
        }
    }
    (!named.is_empty()).then_some(named)
}

/// What `lookupSymbol` answers; `leftOut`, `constructors`, `callsTo` and `nearest` only when found.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LookupAnswer {
    pub cards: Vec<SymbolCard>,
    pub more: i64,
    /// How many selectors and settings keys of the name the code that has it left out, when any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left_out: Option<i64>,
    /// The constructors that have the name of a type among the cards, which the name means, when any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub constructors: Option<Vec<ConstructorsNamed>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calls_to: Option<CallsTo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nearest: Option<Vec<crate::NearName>>,
}

fn count(n: usize) -> i64 {
    i64::try_from(n).unwrap_or(i64::MAX)
}

/// How many of `n` rows are past `max`.
fn past(n: usize, max: usize) -> i64 {
    count(n.saturating_sub(max))
}

/// The first `max` items.
fn cut<T>(mut items: Vec<T>, max: usize) -> Vec<T> {
    items.truncate(max);
    items
}

/// The ids as one JSON array, for `json_each(?)`.
pub(crate) fn json_ids(ids: &[i64]) -> String {
    let parts: Vec<String> = ids.iter().map(i64::to_string).collect();
    format!("[{}]", parts.join(","))
}

/// `placeholders`: one `?` per value.
pub(crate) fn placeholders(n: usize) -> String {
    vec!["?"; n].join(", ")
}

pub(crate) fn text(value: &str) -> Value {
    Value::Text(value.to_string())
}

/// `grouped`: rows by key, in first-seen order, each group with its distinct lines in order.
fn grouped<T, K: Eq + Hash>(
    rows: impl IntoIterator<Item = T>,
    key: impl Fn(&T) -> K,
    line: impl Fn(&T) -> Option<i64>,
) -> Vec<(T, Vec<i64>)> {
    let mut index: HashMap<K, usize> = HashMap::new();
    let mut groups: Vec<(T, Vec<i64>)> = Vec::new();
    for row in rows {
        let at = line(&row);
        let k = key(&row);
        let group = match index.get(&k) {
            Some(&i) => i,
            None => {
                index.insert(k, groups.len());
                groups.push((row, Vec::new()));
                groups.len() - 1
            }
        };
        if let Some(at) = at {
            groups[group].1.push(at);
        }
    }
    for (_, lines) in &mut groups {
        lines.sort_unstable();
        lines.dedup();
    }
    groups
}

/// `cutLines`: the first lines and how many more.
fn cut_lines(lines: Vec<i64>) -> (Vec<i64>, i64) {
    let more = past(lines.len(), ROW_LINES_MAX);
    (cut(lines, ROW_LINES_MAX), more)
}

/// A reference from the nearest named symbol around it: `SymbolRef & { id }`.
#[derive(Clone)]
struct Ref {
    id: i64,
    qualified_name: String,
    kind: String,
    path: String,
    line: Option<i64>,
    type_only: bool,
}

/// `refsInto`: the `kinds` references into the symbols `ids`, each from the nearest named symbol around it.
fn refs_into(db: &Connection, ids: &[i64], kinds: &[&str]) -> rusqlite::Result<Vec<Ref>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT DISTINCT s.id, s.qualified_name, s.kind, s.path, e.line, e.dst_id AS target, e.type_only FROM edges e {NAMED_SOURCE}
          WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN ({}) ORDER BY s.path, e.line",
        placeholders(kinds.len())
    );
    let values: Vec<Value> = std::iter::once(Value::Text(json_ids(ids)))
        .chain(kinds.iter().map(|kind| text(kind)))
        .collect();
    db.prepare_cached(&sql)?
        .query_map(params_from_iter(values), |row| {
            Ok(Ref {
                id: row.get(0)?,
                qualified_name: row.get(1)?,
                kind: row.get(2)?,
                path: row.get(3)?,
                line: row.get(4)?,
                type_only: row.get(6)?,
            })
        })?
        .collect()
}

/// The constructions that run or may run the one constructor of `runs`: `refsInto`, each with how many
/// constructors that is one of and its edge kind.
fn constructions_of(db: &Connection, runs: &[Run]) -> rusqlite::Result<Vec<(Ref, i64, String)>> {
    if runs.is_empty() {
        return Ok(Vec::new());
    }
    let runs = constructors::by_class(runs);
    let ids: Vec<i64> = runs.keys().copied().collect();
    db.prepare_cached(&format!(
        "SELECT DISTINCT s.id, s.qualified_name, s.kind, s.path, e.line, e.dst_id, e.kind, {MAY_COPY} FROM edges e {NAMED_SOURCE}
          WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND {CONSTRUCTION} ORDER BY s.path, e.line"
    ))?
    .query_map([json_ids(&ids)], |row| {
        let from = Ref {
            id: row.get(0)?,
            qualified_name: row.get(1)?,
            kind: row.get(2)?,
            path: row.get(3)?,
            line: row.get(4)?,
            type_only: false,
        };
        let class: i64 = row.get(5)?;
        Ok((from, runs[&class][0].one_of(row.get(7)?), row.get(6)?))
    })?
    .collect()
}

/// `refRows`: one row per referring symbol (or file), with its lines.
fn ref_rows(refs: &[Ref]) -> Vec<RefRow> {
    let loading: HashSet<i64> = refs.iter().filter(|r| !r.type_only).map(|r| r.id).collect();
    grouped(refs, |r| r.id, |r| r.line)
        .into_iter()
        .map(|(first, lines)| {
            let (lines, more_lines) = cut_lines(lines);
            RefRow {
                qualified_name: first.qualified_name.clone(),
                kind: first.kind.clone(),
                path: first.path.clone(),
                lines,
                more_lines,
                through: None,
                type_only: (!loading.contains(&first.id)).then_some(true),
            }
        })
        .collect()
}

/// The ids of what the type `id` contains at any depth: its methods, constructor, accessors, fields
/// and nested types, and what those contain; the type itself left out.
pub(crate) fn contained_in(db: &Connection, id: i64) -> rusqlite::Result<Vec<i64>> {
    db.prepare_cached(
        "WITH RECURSIVE held(id) AS (SELECT id FROM symbols WHERE parent_id = ?
           UNION SELECT s.id FROM symbols s JOIN held h ON s.parent_id = h.id)
         SELECT id FROM held ORDER BY id",
    )?
    .query_map(params![id], |row| row.get(0))?
    .collect()
}

/// The symbols outside the type `row` that call what it contains, one row per caller, with the
/// members it calls in the order of their first calls; none for a symbol that is no type.
fn member_caller_rows(db: &Connection, row: &SymbolRow) -> rusqlite::Result<Vec<MemberCallerRow>> {
    if row.kind != TYPE_KIND {
        return Ok(Vec::new());
    }
    let members = contained_in(db, row.id)?;
    if members.is_empty() {
        return Ok(Vec::new());
    }
    let inside: HashSet<i64> = members.iter().copied().chain([row.id]).collect();
    let sql = format!(
        "SELECT DISTINCT s.id, s.qualified_name, s.kind, s.path, e.line, d.qualified_name AS member FROM edges e {NAMED_SOURCE} JOIN symbols d ON d.id = e.dst_id
          WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN ({}) ORDER BY s.path, e.line, s.qualified_name, d.qualified_name",
        placeholders(CALL_EDGES.len())
    );
    let values: Vec<Value> = std::iter::once(Value::Text(json_ids(&members)))
        .chain(CALL_EDGES.iter().map(|kind| text(kind)))
        .collect();
    let refs: Vec<(Ref, String)> = db
        .prepare_cached(&sql)?
        .query_map(params_from_iter(values), |row| {
            Ok((
                Ref {
                    id: row.get(0)?,
                    qualified_name: row.get(1)?,
                    kind: row.get(2)?,
                    path: row.get(3)?,
                    line: row.get(4)?,
                    type_only: false,
                },
                row.get(5)?,
            ))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let outside: Vec<(Ref, String)> = refs
        .into_iter()
        .filter(|(r, _)| !inside.contains(&r.id))
        .collect();
    let mut called: HashMap<i64, Vec<String>> = HashMap::new();
    for (r, member) in &outside {
        let names = called.entry(r.id).or_default();
        if !names.contains(member) {
            names.push(member.clone());
        }
    }
    Ok(grouped(outside, |(r, _)| r.id, |(r, _)| r.line)
        .into_iter()
        .map(|((first, _), lines)| {
            let (lines, more_lines) = cut_lines(lines);
            let members = called.remove(&first.id).unwrap_or_default();
            MemberCallerRow {
                qualified_name: first.qualified_name,
                kind: first.kind,
                path: first.path,
                lines,
                more_lines,
                more_members: past(members.len(), ROW_MEMBERS_MAX),
                members: cut(members, ROW_MEMBERS_MAX),
            }
        })
        .collect())
}

/// A may edge's other end: `MayEdgeRef`.
struct MayEdgeRef {
    id: i64,
    qualified_name: String,
    kind: String,
    path: String,
    line: Option<i64>,
    edge: String,
    rule: String,
    candidates: i64,
}

fn may_edge_ref(row: &rusqlite::Row) -> rusqlite::Result<MayEdgeRef> {
    Ok(MayEdgeRef {
        id: row.get(0)?,
        qualified_name: row.get(1)?,
        kind: row.get(2)?,
        path: row.get(3)?,
        line: row.get(4)?,
        edge: row.get(5)?,
        rule: row.get(6)?,
        candidates: row.get(7)?,
    })
}

/// `mayEdgeRows`: one row per symbol, edge kind, rule and candidate count.
fn may_edge_rows(refs: Vec<MayEdgeRef>) -> Vec<MayEdgeRow> {
    grouped(
        refs,
        |r| (r.id, r.edge.clone(), r.rule.clone(), r.candidates),
        |r| r.line,
    )
    .into_iter()
    .map(|(first, lines)| {
        let (lines, more_lines) = cut_lines(lines);
        MayEdgeRow {
            qualified_name: first.qualified_name,
            kind: first.kind,
            path: first.path,
            lines,
            more_lines,
            edge: first.edge,
            rule: first.rule,
            label: format!("possible, 1 of {}", first.candidates),
            candidates: first.candidates,
        }
    })
    .collect()
}

/// `mayEdgesInto`: may edges into the symbols `ids`, each from the nearest named symbol around its call site.
fn may_edges_into(db: &Connection, layer: &str, ids: &[i64]) -> rusqlite::Result<Vec<MayEdgeRef>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT s.id, s.qualified_name, s.kind, s.path, e.line, e.kind AS edge, e.rule, e.candidates, e.dst_id AS target FROM may_edges e {NAMED_SOURCE}
          WHERE e.layer = ? AND e.dst_id IN (SELECT value FROM json_each(?)) ORDER BY s.path, e.line"
    );
    db.prepare_cached(&sql)?
        .query_map(params![layer, json_ids(ids)], may_edge_ref)?
        .collect()
}

/// The possible calls into the constructor `id`: a construction of its class when that has several, and
/// the may edges into its class.
fn may_constructions_into(
    db: &Connection,
    layer: &str,
    id: i64,
) -> rusqlite::Result<Vec<MayEdgeRef>> {
    let runs = constructors::run_by(db, &[id])?;
    let mut refs: Vec<MayEdgeRef> = constructions_of(db, &runs)?
        .into_iter()
        .filter(|(from, of, _)| from.id != id && *of > 1)
        .map(|(from, of, edge)| MayEdgeRef {
            id: from.id,
            qualified_name: from.qualified_name,
            kind: from.kind,
            path: from.path,
            line: from.line,
            edge,
            rule: SEVERAL_CONSTRUCTORS.to_string(),
            candidates: of,
        })
        .collect();
    if runs.is_empty() {
        return Ok(refs);
    }
    let runs = constructors::by_class(&runs);
    let classes: Vec<i64> = runs.keys().copied().collect();
    let sql = format!(
        "SELECT s.id, s.qualified_name, s.kind, s.path, e.line, e.kind AS edge, e.rule, e.candidates, e.dst_id AS target FROM may_edges e {NAMED_SOURCE}
          WHERE e.layer = ? AND e.dst_id IN (SELECT value FROM json_each(?)) AND {MAY_CONSTRUCTION} ORDER BY s.path, e.line"
    );
    let mut into_classes = db.prepare_cached(&sql)?;
    let mut rows = into_classes.query(params![layer, json_ids(&classes)])?;
    while let Some(row) = rows.next()? {
        let mut possible = may_edge_ref(row)?;
        let class: i64 = row.get(8)?;
        possible.candidates *= runs[&class][0].one_of(false);
        refs.push(possible);
    }
    Ok(refs)
}

/// A construction as its edge has it: of `class`, with `candidates` when a may edge holds it.
struct WrittenConstruction {
    class: i64,
    line: Option<i64>,
    edge: String,
    rule: String,
    candidates: Option<i64>,
    may_copy: bool,
}

/// The possible calls into a constructor by the constructions `row` writes, proven or not.
fn may_constructions_out_of(
    db: &Connection,
    layer: &str,
    row: &SymbolRow,
) -> rusqlite::Result<Vec<MayEdgeRef>> {
    let from = "(e.src_id = ?1 OR e.src_id IN (SELECT id FROM symbols WHERE named_id = ?1))";
    // A construction in place of a may edge has no candidates of its own.
    let written: Vec<WrittenConstruction> = db
        .prepare_cached(&format!(
            "SELECT e.dst_id, e.line, e.kind, '{SEVERAL_CONSTRUCTORS}', NULL, {MAY_COPY} FROM edges e WHERE {from} AND e.dst_id IS NOT NULL AND {CONSTRUCTION}
            UNION ALL SELECT e.dst_id, e.line, e.kind, e.rule, e.candidates, 0 FROM may_edges e WHERE {from} AND e.layer = ?2 AND {MAY_CONSTRUCTION} ORDER BY 2, 1"
        ))?
        .query_map(params![row.id, layer], |r| {
            Ok(WrittenConstruction {
                class: r.get(0)?,
                line: r.get(1)?,
                edge: r.get(2)?,
                rule: r.get(3)?,
                candidates: r.get(4)?,
                may_copy: r.get(5)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let classes: Vec<i64> = written
        .iter()
        .map(|construction| construction.class)
        .collect();
    let runs = constructors::by_class(&constructors::run_in(db, &classes)?);
    let named = constructors_named(db, runs.values().flatten())?;
    let mut refs = Vec::new();
    for WrittenConstruction {
        class,
        line,
        edge,
        rule,
        candidates,
        may_copy,
    } in written
    {
        for run in runs.get(&class).into_iter().flatten() {
            // A proven run is a callee, and a constructor's own `this(…)` never runs itself.
            let of = run.one_of(may_copy);
            if candidates.is_none() && (of == 1 || run.constructor == row.id) {
                continue;
            }
            let to = &named[&run.constructor];
            refs.push(MayEdgeRef {
                id: to.id,
                qualified_name: to.qualified_name.clone(),
                kind: to.kind.clone(),
                path: to.path.clone(),
                line,
                edge: edge.clone(),
                rule: rule.clone(),
                candidates: candidates.unwrap_or(1) * of,
            });
        }
    }
    Ok(refs)
}

/// The symbols of the constructors of `runs`, by id.
fn constructors_named<'a>(
    db: &Connection,
    runs: impl Iterator<Item = &'a Run>,
) -> rusqlite::Result<HashMap<i64, SymbolRow>> {
    let ids: Vec<i64> = runs.map(|run| run.constructor).collect();
    db.prepare_cached(&format!(
        "SELECT {SYMBOL_ROW_COLUMNS} FROM symbols s WHERE s.id IN (SELECT value FROM json_each(?))"
    ))?
    .query_map([json_ids(&ids)], symbol_row)?
    .map(|row| row.map(|row| (row.id, row)))
    .collect()
}

/// `mayEdgesOutOf`: may edges out of the symbol `id` and the unnamed functions it owns, each to its target.
fn may_edges_out_of(db: &Connection, layer: &str, id: i64) -> rusqlite::Result<Vec<MayEdgeRef>> {
    db.prepare_cached(
        "SELECT d.id, d.qualified_name, d.kind, d.path, e.line, e.kind AS edge, e.rule, e.candidates, e.dst_id AS target FROM may_edges e JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = ? AND (e.src_id = ? OR e.src_id IN (SELECT id FROM symbols WHERE named_id = ?)) ORDER BY e.line, d.path, d.qualified_name",
    )?
    .query_map(params![layer, id, id], may_edge_ref)?
    .collect()
}

/// `isTableNode`: the SQL test that the symbol `alias` is a table's node.
pub(crate) fn is_table_node(alias: &str) -> String {
    format!("{alias}.kind = '{DATA_SOURCE_KIND}' AND {alias}.signature = '{TABLE_SIGNATURE}'")
}

/// `tableReadsOf` grouped by `tableReaderRows`: other symbols reading a table the symbol `id` and
/// the unnamed functions it owns write, one row per reader and table.
fn table_reader_rows(
    db: &Connection,
    layer: &str,
    id: i64,
) -> rusqlite::Result<Vec<TableReaderRow>> {
    let sql = format!(
        "SELECT s.id, s.qualified_name, s.kind, s.path, e.line, t.id AS table_id, t.qualified_name AS table_name FROM edges e {NAMED_SOURCE} JOIN symbols t ON t.id = e.dst_id
          WHERE e.layer = ? AND e.kind = 'reads_data' AND s.id <> ? AND e.dst_id IN (
            SELECT w.dst_id FROM edges w JOIN symbols wt ON wt.id = w.dst_id
             WHERE w.layer = ? AND w.kind = 'writes_data' AND (w.src_id = ? OR w.src_id IN (SELECT id FROM symbols WHERE named_id = ?))
               AND {})
          ORDER BY t.qualified_name, s.path, s.qualified_name, e.line",
        is_table_node("wt")
    );
    let refs: Vec<(Ref, i64, String)> = db
        .prepare_cached(&sql)?
        .query_map(params![layer, id, layer, id, id], |row| {
            Ok((
                Ref {
                    id: row.get(0)?,
                    qualified_name: row.get(1)?,
                    kind: row.get(2)?,
                    path: row.get(3)?,
                    line: row.get(4)?,
                    type_only: false,
                },
                row.get(5)?,
                row.get(6)?,
            ))
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(grouped(
        refs,
        |(r, table_id, _)| (r.id, *table_id),
        |(r, _, _)| r.line,
    )
    .into_iter()
    .map(|((first, _, table), lines)| {
        let (lines, more_lines) = cut_lines(lines);
        TableReaderRow {
            qualified_name: first.qualified_name,
            kind: first.kind,
            path: first.path,
            lines,
            more_lines,
            table,
        }
    })
    .collect())
}

/// A key or a field reached from a symbol, with its own line and the line of the access.
struct AccessRef {
    id: i64,
    name: String,
    path: String,
    target_line: Option<i64>,
    line: Option<i64>,
}

/// The `kind` accesses of the symbols `ids` and the unnamed functions they own, each with the
/// accessed node's line and the access's line: `settingReadsOf` and `fieldAccessesOf`.
fn accesses_of(
    db: &Connection,
    layer: &str,
    ids: &[i64],
    kind: &str,
) -> rusqlite::Result<Vec<AccessRef>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT d.id, d.qualified_name AS name, d.path, d.start_line, e.line FROM edges e JOIN symbols src ON src.id = e.src_id JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = ? AND e.kind = ? AND COALESCE(src.named_id, src.id) IN ({})
          ORDER BY d.path, d.qualified_name, e.line",
        placeholders(ids.len())
    );
    let values: Vec<Value> = [text(layer), text(kind)]
        .into_iter()
        .chain(ids.iter().map(|id| Value::Integer(*id)))
        .collect();
    db.prepare(&sql)?
        .query_map(params_from_iter(values), |row| {
            Ok(AccessRef {
                id: row.get(0)?,
                name: row.get(1)?,
                path: row.get(2)?,
                target_line: row.get(3)?,
                line: row.get(4)?,
            })
        })?
        .collect()
}

/// `settingReadRows`: one row per key read, with the lines it is read on.
fn setting_read_rows(refs: Vec<AccessRef>) -> Vec<SettingReadRow> {
    grouped(refs, |r| r.id, |r| r.line)
        .into_iter()
        .map(|(first, lines)| {
            let (lines, more_lines) = cut_lines(lines);
            SettingReadRow {
                name: first.name,
                path: first.path,
                line: first.target_line,
                lines,
                more_lines,
            }
        })
        .collect()
}

/// `fieldRows`: one row per field, with the lines it is read or written on.
fn field_rows(refs: Vec<AccessRef>) -> Vec<FieldRow> {
    grouped(refs, |r| r.id, |r| r.line)
        .into_iter()
        .map(|(first, lines)| {
            let (lines, more_lines) = cut_lines(lines);
            FieldRow {
                qualified_name: first.name,
                path: first.path,
                line: first.target_line,
                lines,
                more_lines,
            }
        })
        .collect()
}

/// `settingReadersOf` grouped by `settingReaderRows`: reads of the setting `id` and of every key
/// below it, one row per reader and key.
fn setting_reader_rows(
    db: &Connection,
    layer: &str,
    id: i64,
) -> rusqlite::Result<Vec<SettingReaderRow>> {
    let sql = format!(
        "WITH RECURSIVE held(id) AS (SELECT ? UNION SELECT k.id FROM symbols k JOIN held h ON k.parent_id = h.id WHERE k.layer = ? AND k.kind = '{SETTING_KIND}')
         SELECT s.id, s.qualified_name, s.kind, s.path, e.line, d.id AS key_id, d.qualified_name AS key FROM edges e {NAMED_SOURCE} JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = ? AND e.kind = '{SETTING_READ_EDGE}' AND e.dst_id IN (SELECT id FROM held)
          ORDER BY d.qualified_name, s.path, s.qualified_name, e.line"
    );
    let refs: Vec<(Ref, i64, String)> = db
        .prepare_cached(&sql)?
        .query_map(params![id, layer, layer], |row| {
            Ok((
                Ref {
                    id: row.get(0)?,
                    qualified_name: row.get(1)?,
                    kind: row.get(2)?,
                    path: row.get(3)?,
                    line: row.get(4)?,
                    type_only: false,
                },
                row.get(5)?,
                row.get(6)?,
            ))
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(
        grouped(refs, |(r, key_id, _)| (r.id, *key_id), |(r, _, _)| r.line)
            .into_iter()
            .map(|((first, _, key), lines)| {
                let (lines, more_lines) = cut_lines(lines);
                SettingReaderRow {
                    qualified_name: first.qualified_name,
                    kind: first.kind,
                    path: first.path,
                    lines,
                    more_lines,
                    key,
                }
            })
            .collect(),
    )
}

/// One edge out of a symbol as its callees read it.
#[derive(Clone)]
struct CalleeEdge {
    dst_name: String,
    kind: String,
    line: Option<i64>,
    resolution: String,
    call_state: Option<String>,
    reason: Option<String>,
    dst_id: Option<i64>,
    target_name: Option<String>,
    target_path: Option<String>,
    /// Whether it may copy an object where it constructs a class (`MAY_COPY`).
    may_copy: bool,
    /// Whether it constructs a class by a constructor the graph does not name (`CONSTRUCTION`).
    constructs: bool,
}

/// `edges` with, after each construction, one to each constructor it is proven to run: a further end
/// of the one call, so with no call state.
fn with_constructors(db: &Connection, edges: Vec<CalleeEdge>) -> rusqlite::Result<Vec<CalleeEdge>> {
    let constructed = |e: &CalleeEdge| e.dst_id.filter(|_| e.constructs);
    let classes: Vec<i64> = edges.iter().filter_map(constructed).collect();
    let runs = constructors::run_in(db, &classes)?;
    let named = constructors_named(db, runs.iter())?;
    let runs = constructors::by_class(&runs);
    let mut all = Vec::new();
    for edge in edges {
        let class = constructed(&edge);
        all.push(edge.clone());
        let runs = class.and_then(|id| runs.get(&id)).into_iter().flatten();
        for run in runs.filter(|run| run.one_of(edge.may_copy) == 1) {
            let to = &named[&run.constructor];
            all.push(CalleeEdge {
                dst_name: to.name.clone(),
                call_state: None,
                dst_id: Some(to.id),
                target_name: Some(to.qualified_name.clone()),
                target_path: Some(to.path.clone()),
                ..edge.clone()
            });
        }
    }
    Ok(all)
}

/// The callees of `row`: what it and the unnamed functions it owns reference, one row each, reads
/// of keys and fields, the types it names, what it re-exports and the trait it implements, left out. A
/// construction's class is followed by the constructor it is proven to run.
fn callee_rows(db: &Connection, row: &SymbolRow) -> rusqlite::Result<Vec<CalleeRow>> {
    let sql = format!(
        "SELECT e.dst_name, e.kind, e.line, e.resolution, e.call_state, e.reason, e.dst_id, d.qualified_name AS target_name, d.path AS target_path, {MAY_COPY}, e.call_state IS NOT NULL AND {CONSTRUCTION}
           FROM edges e LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE (e.src_id = ? OR e.src_id IN (SELECT id FROM symbols WHERE named_id = ?)) AND e.kind NOT IN ('{SETTING_READ_EDGE}', '{FIELD_READ_EDGE}', '{FIELD_WRITE_EDGE}', '{TYPE_USE_EDGE}', '{RE_EXPORT_EDGE}', '{IMPLEMENTS_EDGE}') ORDER BY e.line"
    );
    let edges: Vec<CalleeEdge> = db
        .prepare_cached(&sql)?
        .query_map(params![row.id, row.id], |r| {
            Ok(CalleeEdge {
                dst_name: r.get(0)?,
                kind: r.get(1)?,
                line: r.get(2)?,
                resolution: r.get(3)?,
                call_state: r.get(4)?,
                reason: r.get(5)?,
                dst_id: r.get(6)?,
                target_name: r.get(7)?,
                target_path: r.get(8)?,
                may_copy: r.get(9)?,
                constructs: r.get(10)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let edges = with_constructors(db, edges)?;
    let groups = grouped(
        edges,
        |e| {
            (
                e.dst_name.clone(),
                e.kind.clone(),
                e.resolution.clone(),
                e.call_state.clone(),
                e.reason.clone(),
                e.dst_id,
            )
        },
        |e| e.line,
    );
    Ok(groups
        .into_iter()
        .map(|(e, lines)| {
            // A resolved call with no node at its other end runs code of the symbol itself.
            let own = e.call_state.as_deref() == Some("resolved") && e.dst_id.is_none();
            let target = if own {
                Either::A(CalleeTarget {
                    qualified_name: row.qualified_name.clone(),
                    path: row.path.clone(),
                })
            } else {
                match e.target_name {
                    Some(qualified_name) => Either::A(CalleeTarget {
                        qualified_name,
                        path: e.target_path.unwrap_or_default(),
                    }),
                    None => Either::B(Null),
                }
            };
            let (lines, more_lines) = cut_lines(lines);
            CalleeRow {
                name: e.dst_name,
                edge: e.kind,
                resolution: e.resolution,
                state: e.call_state.map_or(Either::B(Null), Either::A),
                target,
                own: own.then_some(1),
                reason: e.reason,
                lines,
                more_lines,
            }
        })
        .collect())
}

/// `callCounts`: the calls written in the symbol and in the unnamed functions it owns, by state.
fn call_counts(db: &Connection, id: i64) -> rusqlite::Result<CallCounts> {
    let rows: Vec<(String, i64)> = db
        .prepare_cached(
            "SELECT call_state AS state, count(*) AS n FROM edges
              WHERE (src_id = ? OR src_id IN (SELECT id FROM symbols WHERE named_id = ?)) AND call_state IS NOT NULL GROUP BY call_state",
        )?
        .query_map(params![id, id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(counts_of(&rows))
}

/// `callsNote`: one line for a symbol with unresolved calls.
fn calls_note(calls: &CallCounts) -> String {
    let total = calls.resolved + calls.external + calls.unresolved;
    format!(
        "Unresolved calls: {} of {total}. The graph could not prove where they go; search its body by text for them.",
        calls.unresolved
    )
}

/// `isTestFile`: whether the file at `path` is a test file by its lane.
pub(crate) fn is_test_file(db: &Connection, layer: &str, path: &str) -> rusqlite::Result<bool> {
    let lane: Option<String> = db
        .prepare_cached("SELECT path, summary, lane FROM files WHERE layer = ? AND path = ?")?
        .query_row(params![layer, path], |row| row.get(2))
        .optional()?;
    Ok(lane.as_deref() == Some(TESTS_LANE))
}

/// Why a reference is test code: `testCodeOf`.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum TestCode {
    File,
    Symbol,
}

/// Whether a symbol of `kind` is test code, and by what a test is named: its file when that is a
/// test file, else itself. A file's own node goes by its file alone.
pub(crate) fn test_code_of(in_test_file: bool, kind: &str, held: &SymbolAreas) -> Option<TestCode> {
    let test = if kind == FILE_KIND {
        in_test_file
    } else {
        held.is_test_code(in_test_file)
    };
    test.then_some(if in_test_file {
        TestCode::File
    } else {
        TestCode::Symbol
    })
}

/// `testCodeJudge`: why symbols are test code; each file's lane and each symbol's verdict are read once.
pub(crate) struct TestJudge {
    areas: Vec<Area>,
    test_files: HashMap<String, bool>,
    verdicts: HashMap<i64, Option<TestCode>>,
}

/// A symbol as the test judge reads it.
#[derive(Clone, Copy)]
pub(crate) struct Judged<'a> {
    pub id: i64,
    pub path: &'a str,
    pub qualified_name: &'a str,
    pub kind: &'a str,
}

impl TestJudge {
    pub(crate) fn new(db: &Connection) -> rusqlite::Result<TestJudge> {
        Ok(TestJudge {
            areas: areas::list_areas(db)?,
            test_files: HashMap::new(),
            verdicts: HashMap::new(),
        })
    }

    /// Whether the file at `path` is a test file.
    pub(crate) fn is_test_file(
        &mut self,
        db: &Connection,
        layer: &str,
        path: &str,
    ) -> rusqlite::Result<bool> {
        if let Some(&known) = self.test_files.get(path) {
            return Ok(known);
        }
        let known = is_test_file(db, layer, path)?;
        self.test_files.insert(path.to_string(), known);
        Ok(known)
    }

    /// For each symbol, in the order given, why it is test code, or none.
    pub(crate) fn verdicts(
        &mut self,
        db: &Connection,
        layer: &str,
        symbols: &[Judged],
    ) -> rusqlite::Result<Vec<Option<TestCode>>> {
        let mut seen = HashSet::new();
        let unseen: Vec<&Judged> = symbols
            .iter()
            .filter(|s| !self.verdicts.contains_key(&s.id) && seen.insert(s.id))
            .collect();
        let asked: Vec<SymbolAt> = unseen
            .iter()
            .map(|s| SymbolAt {
                id: Some(s.id),
                path: s.path,
                qualified_name: s.qualified_name,
            })
            .collect();
        let held = areas::areas_of_symbols(db, &self.areas, layer, &asked)?;
        for (symbol, held) in unseen.iter().zip(&held) {
            let in_test_file = self.is_test_file(db, layer, symbol.path)?;
            self.verdicts
                .insert(symbol.id, test_code_of(in_test_file, symbol.kind, held));
        }
        Ok(symbols.iter().map(|s| self.verdicts[&s.id]).collect())
    }
}

/// `conceptsOn` for the card's file, filtered by the anchor rule: a module's every concept, a
/// symbol's those anchored on its file as a whole or on the symbol itself.
fn card_concepts(
    db: &Connection,
    row: &SymbolRow,
    is_module: bool,
) -> rusqlite::Result<Vec<CardConcept>> {
    let concepts: Vec<(String, String, String)> = db
        .prepare_cached(
            "SELECT DISTINCT c.id, c.name, c.status FROM concepts c JOIN concept_anchors a ON a.concept_id = c.id WHERE a.path IN (?) ORDER BY c.name",
        )?
        .query_map(params![row.path], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut kept = Vec::new();
    for (id, name, status) in concepts {
        let anchored = is_module
            || {
                let anchors: Vec<(String, String)> = db
                .prepare_cached(
                    "SELECT path, qualified_name FROM concept_anchors WHERE concept_id = ? ORDER BY ordinal",
                )?
                .query_map(params![id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?;
                anchors.iter().any(|(path, qualified_name)| {
                    *path == row.path
                        && (qualified_name.is_empty() || *qualified_name == row.qualified_name)
                })
            };
        if anchored {
            kept.push(CardConcept { name, status });
        }
    }
    Ok(kept)
}

/// The ids a card of `row` is about (a file's symbols, or the symbol), and their must callers and
/// importers as the card reads them.
fn callers_and_importers(
    db: &Connection,
    layer: &str,
    row: &SymbolRow,
) -> rusqlite::Result<(Vec<i64>, Vec<Ref>, Vec<Ref>)> {
    let is_module = row.kind == FILE_KIND;
    let target_ids: Vec<i64> = if is_module {
        db.prepare_cached("SELECT id FROM symbols WHERE layer = ? AND path = ?")?
            .query_map(params![layer, row.path], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?
    } else {
        vec![row.id]
    };
    let targets: HashSet<i64> = target_ids.iter().copied().collect();
    let mut callers: Vec<Ref> = refs_into(
        db,
        if is_module {
            std::slice::from_ref(&row.id)
        } else {
            &target_ids
        },
        &CALL_EDGES,
    )?
    .into_iter()
    .filter(|r| !targets.contains(&r.id) || !is_module)
    .collect();
    if !is_module {
        let mut constructing = constructions_of(db, &constructors::run_by(db, &[row.id])?)?;
        constructing.retain(|(_, of, _)| *of == 1);
        if !constructing.is_empty() {
            callers.extend(constructing.into_iter().map(|(from, ..)| from));
            callers.sort_by(|a, b| (&a.path, a.line).cmp(&(&b.path, b.line)));
        }
    }
    let importers: Vec<Ref> = refs_into(db, &target_ids, &["imports"])?
        .into_iter()
        .filter(|r| r.path != row.path)
        .collect();
    Ok((target_ids, callers, importers))
}

/// The callers of `row` as rows; one that runs the file `row` is says so.
fn caller_rows(db: &Connection, row: &SymbolRow, callers: &[Ref]) -> rusqlite::Result<Vec<RefRow>> {
    let mut rows = ref_rows(callers);
    if row.kind != FILE_KIND || rows.is_empty() {
        return Ok(rows);
    }
    let runs: HashSet<(String, String)> = refs_into(db, &[row.id], &[RUN_EDGE])?
        .into_iter()
        .map(|r| (r.path, r.qualified_name))
        .collect();
    for caller in &mut rows {
        if runs.contains(&(caller.path.clone(), caller.qualified_name.clone())) {
            caller.through = Some(format!("{} runs {}", caller.qualified_name, row.path));
        }
    }
    Ok(rows)
}

/// The callers and importers the card of `row` lists, without the rest of the card.
pub(crate) fn listed_callers_and_importers(
    db: &Connection,
    layer: &str,
    row: &SymbolRow,
) -> rusqlite::Result<(Vec<RefRow>, Vec<RefRow>)> {
    let (_, callers, importers) = callers_and_importers(db, layer, row)?;
    Ok((
        cut(caller_rows(db, row, &callers)?, CARD_LIST_MAX),
        cut(ref_rows(&importers), CARD_LIST_MAX),
    ))
}

/// Whether an edge `e` is an unresolved reference to its name, as SQL: an unresolved import is not one,
/// nor is the trait of a method's implementation block that nothing proves (`IMPLEMENTS_EDGE`), and
/// neither is a call whose target is known, one proven external or resolved to code that has no node,
/// or a run whose script cannot be known, which is no reference to a name.
pub(crate) const UNRESOLVED_REFERENCE: &str = "e.resolution = 'unresolved' AND e.kind NOT IN ('imports', 'implements') AND e.hint IS NOT '<unknown path>' AND (e.call_state IS NULL OR e.call_state = 'unresolved')";

/// The unresolved references on `layer` to the short name of `row`, each from the nearest named
/// symbol around it, calls before reads, by path and line (`UNRESOLVED_REFERENCE`). A file has none, and
/// neither has a settings key or a selector (`SymbolRow::is_code`).
pub(crate) fn unresolved_references(
    db: &Connection,
    layer: &str,
    row: &SymbolRow,
) -> rusqlite::Result<Vec<SymbolRef>> {
    if !row.is_code() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT s.qualified_name, s.kind, s.path, e.line FROM edges e {NAMED_SOURCE}
          WHERE e.layer = ? AND e.dst_name = ? AND {UNRESOLVED_REFERENCE} ORDER BY e.kind = 'references', s.path, e.line"
    );
    db.prepare_cached(&sql)?
        .query_map(params![layer, row.name], |r| {
            Ok(SymbolRef {
                qualified_name: r.get(0)?,
                kind: r.get(1)?,
                path: r.get(2)?,
                line: r.get(3)?,
            })
        })?
        .collect()
}

/// `symbolCard(db, layer, row)`.
pub fn symbol_card(
    db: &Connection,
    all_areas: &[Area],
    layer: &str,
    row: &SymbolRow,
) -> rusqlite::Result<SymbolCard> {
    let is_module = row.kind == FILE_KIND;
    let is_setting = row.kind == SETTING_KIND;
    let (target_ids, callers, importers) = callers_and_importers(db, layer, row)?;
    let targets: HashSet<i64> = target_ids.iter().copied().collect();
    let callees = callee_rows(db, row)?;
    let calls = call_counts(db, row.id)?;
    let caller_rows = caller_rows(db, row, &callers)?;
    let importer_rows = ref_rows(&importers);
    let member_caller_rows = member_caller_rows(db, row)?;
    let has_member_callers = !member_caller_rows.is_empty();
    // A file is no type: who names one of its types is on that type's card.
    let type_user_rows = ref_rows(&refs_into(db, &[row.id], &[TYPE_USE_EDGE])?);
    let has_type_users = !type_user_rows.is_empty();
    // May edges are read apart and feed none of the must edge lists, counts or tests.
    let mut may_callers = may_edges_into(db, layer, &target_ids)?;
    may_callers.retain(|r| !is_module || !targets.contains(&r.id));
    if !is_module {
        may_callers.extend(may_constructions_into(db, layer, row.id)?);
    }
    let may_caller_rows = may_edge_rows(may_callers);
    let mut may_callees = may_edges_out_of(db, layer, row.id)?;
    may_callees.extend(may_constructions_out_of(db, layer, row)?);
    let may_callee_rows = may_edge_rows(may_callees);
    let table_readers = table_reader_rows(db, layer, row.id)?;
    let accessors: &[i64] = if is_module {
        &target_ids
    } else {
        std::slice::from_ref(&row.id)
    };
    let settings_read = setting_read_rows(accesses_of(db, layer, accessors, SETTING_READ_EDGE)?);
    // A settings file holds its top keys, so its readers are those of every key in it.
    let setting_readers = if is_setting || is_module {
        setting_reader_rows(db, layer, row.id)?
    } else {
        Vec::new()
    };
    let fields_read = field_rows(accesses_of(db, layer, accessors, FIELD_READ_EDGE)?);
    let fields_written = field_rows(accesses_of(db, layer, accessors, FIELD_WRITE_EDGE)?);
    let is_field = row.kind == FIELD_KIND;
    let field_readers = if is_field {
        ref_rows(&refs_into(db, &[row.id], &[FIELD_READ_EDGE])?)
    } else {
        Vec::new()
    };
    let field_writers = if is_field {
        ref_rows(&refs_into(db, &[row.id], &[FIELD_WRITE_EDGE])?)
    } else {
        Vec::new()
    };

    // The same walk as `tests_for`, at every depth, so the card never lists fewer tests than it.
    let covering = impact::tests_of_row(db, layer, row)?;
    let not_followed = if covering.is_empty() {
        impact::not_followed(db, layer)?
    } else {
        None
    };
    let tests: Vec<String> = covering.iter().map(|t| t.test.clone()).collect();
    let tests_through: Vec<TestThrough> = covering
        .into_iter()
        .filter_map(|t| {
            Some(TestThrough {
                test: t.test,
                through: t.through?,
            })
        })
        .collect();

    let unresolved = unresolved_references(db, layer, row)?;
    let (areas, lane) = if is_module {
        let areas = areas::areas_of(db, all_areas, &[&row.path])?
            .remove(&row.path)
            .unwrap_or_default();
        let lane = if is_test_file(db, layer, &row.path)? {
            areas::TEST_LANE
        } else {
            areas::PRODUCT_LANE
        };
        (areas, lane)
    } else {
        let symbol = SymbolAt {
            id: Some(row.id),
            path: &row.path,
            qualified_name: &row.qualified_name,
        };
        let held = areas::areas_of_symbols(db, all_areas, layer, &[symbol])?.remove(0);
        let lane = held.lane();
        (held.names, lane)
    };
    let concepts = card_concepts(db, row, is_module)?;
    let calls_note = (calls.unresolved > 0).then(|| calls_note(&calls));
    Ok(SymbolCard {
        symbol: CardSymbol {
            kind: row.kind.clone(),
            qualified_name: row.qualified_name.clone(),
            path: row.path.clone(),
            start_line: row.start_line,
            end_line: row.end_line,
            signature: row.signature.clone(),
            doc: row.doc.clone(),
            exported: row.exported == 1,
        },
        more: CardMore {
            callers: past(caller_rows.len(), CARD_LIST_MAX),
            member_callers: has_member_callers
                .then(|| past(member_caller_rows.len(), CARD_LIST_MAX)),
            type_users: has_type_users.then(|| past(type_user_rows.len(), CARD_LIST_MAX)),
            importers: past(importer_rows.len(), CARD_LIST_MAX),
            callees: past(callees.len(), CARD_LIST_MAX),
            possible_callers: past(may_caller_rows.len(), CARD_LIST_MAX),
            possible_callees: past(may_callee_rows.len(), CARD_LIST_MAX),
            table_readers: past(table_readers.len(), CARD_LIST_MAX),
            settings_read: past(settings_read.len(), CARD_LIST_MAX),
            setting_readers: past(setting_readers.len(), CARD_LIST_MAX),
            fields_read: past(fields_read.len(), CARD_LIST_MAX),
            fields_written: past(fields_written.len(), CARD_LIST_MAX),
            field_readers: past(field_readers.len(), CARD_LIST_MAX),
            field_writers: past(field_writers.len(), CARD_LIST_MAX),
        },
        callers: cut(caller_rows, CARD_LIST_MAX),
        member_callers: has_member_callers.then(|| cut(member_caller_rows, CARD_LIST_MAX)),
        type_users: has_type_users.then(|| cut(type_user_rows, CARD_LIST_MAX)),
        importers: cut(importer_rows, CARD_LIST_MAX),
        callees: cut(callees, CARD_LIST_MAX),
        possible_callers: cut(may_caller_rows, CARD_LIST_MAX),
        possible_callees: cut(may_callee_rows, CARD_LIST_MAX),
        table_readers: cut(table_readers, CARD_LIST_MAX),
        settings_read: cut(settings_read, CARD_LIST_MAX),
        setting_readers: cut(setting_readers, CARD_LIST_MAX),
        fields_read: cut(fields_read, CARD_LIST_MAX),
        fields_written: cut(fields_written, CARD_LIST_MAX),
        field_readers: cut(field_readers, CARD_LIST_MAX),
        field_writers: cut(field_writers, CARD_LIST_MAX),
        calls,
        calls_note,
        tests,
        tests_through: (!tests_through.is_empty()).then_some(tests_through),
        not_followed,
        unresolved: Unresolved {
            count: count(unresolved.len()),
            sample: cut(unresolved, CARD_LIST_MAX),
        },
        concepts,
        areas,
        code_type: lane.to_string(),
    })
}

/// Whether an edge `e` is a call that leads to no code of the project, as SQL: a read of a value is no
/// call, and a run whose script cannot be known names nothing.
const CALL_TO_NO_CODE: &str = "e.dst_id IS NULL AND e.kind IN ('calls', 'instantiates', 'runs', 'sources') AND e.hint IS NOT '<unknown path>'";

/// `callsTo`: the calls in the layer to `name` that reach no project symbol, or none when there are
/// none; `obj.method` also matches a call of `method` with the receiver hint `obj`.
fn calls_to(db: &Connection, layer: &str, name: &str) -> rusqlite::Result<Option<CallsTo>> {
    let (condition, written) = find::written_as(name);
    let sql = format!(
        "SELECT s.id, s.qualified_name, s.kind, s.path, e.line, e.call_state FROM edges e {NAMED_SOURCE}
          WHERE e.layer = ? AND {CALL_TO_NO_CODE} AND ({condition})
          ORDER BY s.path, e.line"
    );
    let values = std::iter::once(layer).chain(written.iter().map(String::as_str));
    let rows: Vec<(Ref, Option<String>)> = db
        .prepare(&sql)?
        .query_map(params_from_iter(values), |row| {
            Ok((
                Ref {
                    id: row.get(0)?,
                    qualified_name: row.get(1)?,
                    kind: row.get(2)?,
                    path: row.get(3)?,
                    line: row.get(4)?,
                    type_only: false,
                },
                row.get(5)?,
            ))
        })?
        .collect::<rusqlite::Result<_>>()?;
    if rows.is_empty() {
        return Ok(None);
    }
    let total = count(rows.len());
    let mut by_state: Vec<(String, Vec<Ref>)> = Vec::new();
    for (r, state) in rows {
        let state = state.unwrap_or_else(|| NO_CALL_STATE.to_string());
        match by_state.iter_mut().find(|(s, _)| *s == state) {
            Some((_, list)) => list.push(r),
            None => by_state.push((state, vec![r])),
        }
    }
    // The known states in their usual order, then any other present, by name.
    let rank = |state: &str| {
        CALL_STATES
            .iter()
            .position(|s| *s == state)
            .unwrap_or(CALL_STATES.len())
    };
    by_state.sort_by(|a, b| {
        rank(&a.0)
            .cmp(&rank(&b.0))
            .then_with(|| locale_compare(&a.0, &b.0))
    });
    let states: Vec<CallsToState> = by_state
        .into_iter()
        .map(|(state, sites)| {
            let callers = ref_rows(&sites);
            CallsToState {
                state,
                count: count(sites.len()),
                more: past(callers.len(), CARD_LIST_MAX),
                callers: cut(callers, CARD_LIST_MAX),
            }
        })
        .collect();
    Ok(Some(CallsTo {
        name: name.to_string(),
        total,
        by_state: JsRecord(states.iter().map(|s| (s.state.clone(), s.count)).collect()),
        states,
    }))
}

/// `moduleOf`: the file node of `path`.
pub(crate) fn module_of(
    db: &Connection,
    layer: &str,
    path: &str,
) -> rusqlite::Result<Option<SymbolRow>> {
    let sql = format!(
        "SELECT {SYMBOL_ROW_COLUMNS} FROM symbols s WHERE s.layer = ? AND s.path = ? AND s.kind = '{FILE_KIND}'"
    );
    db.prepare_cached(&sql)?
        .query_row(params![layer, path], symbol_row)
        .optional()
}

/// `lookupSymbol(db, layer, name, path)`: cards for every symbol named `name` (or the file at that
/// path), at most ten, with a count of the selectors and settings keys left out and the full names of the
/// constructors a type stands for. `callsTo` gives the calls of the name that lead to no code when no
/// symbol has it in its letters as its full or short name, beside the cards of code that has it only
/// nested or in another case. With no card, the nearest names, but beside the calls of a name asked for
/// with no file only when code has that name but for letter case.
pub fn lookup_symbol(
    db: &Connection,
    layer: &str,
    name: &str,
    path: Option<&str>,
) -> rusqlite::Result<LookupAnswer> {
    let asked = find::asked(db, layer, name, path)?;
    let NamedRows {
        rows,
        matched,
        left_out,
        constructors,
    } = match module_of(db, layer, asked.name)? {
        Some(module) => NamedRows {
            rows: vec![module],
            matched: Some(NameMatch::Exact),
            left_out: 0,
            constructors: Vec::new(),
        },
        None => find::named_rows(db, layer, asked.name, asked.file)?,
    };
    let all_areas = areas::list_areas(db)?;
    let cards = rows
        .iter()
        .take(SYMBOL_MATCHES_MAX)
        .map(|row| symbol_card(db, &all_areas, layer, row))
        .collect::<rusqlite::Result<_>>()?;
    let mut answer = LookupAnswer {
        cards,
        more: past(rows.len(), SYMBOL_MATCHES_MAX),
        left_out: (left_out > 0).then_some(count(left_out)),
        constructors: constructor_names(&constructors, &rows[..rows.len().min(SYMBOL_MATCHES_MAX)]),
        calls_to: None,
        nearest: None,
    };
    // A settings key or a selector of the name keeps its card alone.
    let may_be_outside = |rows: &[SymbolRow], matched| {
        matched != Some(NameMatch::Exact) && rows.iter().all(SymbolRow::is_code)
    };
    // With a file, a symbol of that name elsewhere still defines it: its calls are not to an undefined name.
    let outside = may_be_outside(&rows, matched)
        && (asked.file.is_none() || {
            let anywhere = find::named_rows(db, layer, asked.name, None)?;
            may_be_outside(&anywhere.rows, anywhere.matched)
        });
    if outside {
        answer.calls_to = calls_to(db, layer, asked.name)?;
    }
    if !rows.is_empty() {
        return Ok(answer);
    }
    let Nearest {
        names,
        same_but_for_case,
    } = near::nearest(db, layer, asked.name, None)?;
    // Beside the calls of a name asked for with no file, names that only resemble it are noise.
    let shown = answer.calls_to.is_none() || asked.file.is_some() || same_but_for_case;
    if shown && !names.is_empty() {
        answer.nearest = Some(names);
    }
    Ok(answer)
}

#[cfg(test)]
mod tests {
    use super::{SymbolAreas, TestCode, counts_of, cut_lines, grouped, json_ids, test_code_of};

    #[test]
    fn grouped_keeps_first_seen_order_with_distinct_sorted_lines() {
        let rows = [
            ("b", Some(9)),
            ("a", Some(3)),
            ("b", Some(2)),
            ("b", Some(9)),
            ("a", None),
        ];
        let groups = grouped(rows, |r| r.0, |r| r.1);
        let seen: Vec<(&str, Vec<i64>)> = groups
            .into_iter()
            .map(|(first, lines)| (first.0, lines))
            .collect();
        assert_eq!(seen, [("b", vec![2, 9]), ("a", vec![3])]);
    }

    #[test]
    fn lines_past_the_row_cap_are_counted() {
        let (lines, more) = cut_lines((1..=13).collect());
        assert_eq!(lines, (1..=10).collect::<Vec<i64>>());
        assert_eq!(more, 3);
        assert_eq!(cut_lines(vec![4]), (vec![4], 0));
    }

    #[test]
    fn missing_states_count_zero() {
        let counts = counts_of(&[("unresolved".into(), 2), ("resolved".into(), 5)]);
        assert_eq!(
            (counts.resolved, counts.external, counts.unresolved),
            (5, 0, 2)
        );
    }

    #[test]
    fn ids_go_in_as_one_json_array() {
        assert_eq!(json_ids(&[3, 1, 2]), "[3,1,2]");
        assert_eq!(json_ids(&[]), "[]");
    }

    #[test]
    fn tests_or_a_test_file_decides_then_a_placement_by_name_then_the_languages_mark() {
        let held = |names: &[&str], placed: bool, marked_test: bool| SymbolAreas {
            names: names.iter().map(|name| (*name).to_string()).collect(),
            placed,
            marked_test,
        };
        let of =
            |in_test_file: bool, held: &SymbolAreas| test_code_of(in_test_file, "function", held);
        // In tests, by name or by path, whatever else holds it.
        assert!(of(false, &held(&["tests"], true, false)) == Some(TestCode::Symbol));
        assert!(of(false, &held(&["core", "tests"], true, false)) == Some(TestCode::Symbol));
        assert!(of(false, &held(&["tests"], false, false)) == Some(TestCode::Symbol));
        // In a test file, a placement by name in another area does not undo it.
        assert!(of(true, &held(&["tests"], false, false)) == Some(TestCode::File));
        assert!(of(true, &held(&["core"], true, false)) == Some(TestCode::File));
        assert!(of(true, &held(&["core"], true, true)) == Some(TestCode::File));
        // In a production file, a placement by name in another area decides over the mark.
        assert!(of(false, &held(&["core"], true, true)).is_none());
        // The mark, which an area given to the path does not undo.
        assert!(of(false, &held(&["core"], false, true)) == Some(TestCode::Symbol));
        assert!(of(false, &held(&["core"], false, false)).is_none());
        // A file's own node goes by its file alone.
        assert!(test_code_of(false, "file", &held(&["tests"], true, true)).is_none());
        assert!(test_code_of(true, "file", &held(&[], false, false)) == Some(TestCode::File));
    }
}
