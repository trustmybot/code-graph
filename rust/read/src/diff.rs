//! The difference between two layers of one graph, as `code-graph diff` answers it: the symbols the
//! candidate layer added, removed and changed against the base layer, each changed or removed one
//! with its callers, test callers, readers, writers, unresolved references to its name and tests on
//! the base layer (a changed one's tests with those the candidate adds), and
//! each changed one with the references it gained and lost, and the changed files that hold no
//! symbol. Symbols are matched by (path, kind, qualified name), a nested symbol's name led by the
//! named symbols that hold it (`oldBuildChecks › fix.apply`), as the diff also reports it; symbols
//! still sharing a key pair by identical text first, then by order. A renamed symbol is one removed
//! and one added. Whether a matched symbol changed is read from the text of
//! its lines in each commit's blob of its file, so a symbol that only moved is not changed.
pub use crate::card::SymbolRef;
use crate::card::{
    CALL_EDGES, FIELD_READ_EDGE, FIELD_WRITE_EDGE, Judged, NAMED_SOURCE, SETTING_READ_EDGE,
    TYPE_USE_EDGE, TestJudge, json_ids, unresolved_references,
};
use crate::constructors::{self, CONSTRUCTION, MAY_CONSTRUCTION, MAY_COPY, SEVERAL_CONSTRUCTORS};
use crate::find::{FILE_KIND, SYMBOL_ROW_COLUMNS, SymbolRow, symbol_row};
use crate::impact;
use rusqlite::{Connection, params};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// The most symbols each of the added, removed and changed lists shows.
pub const SYMBOLS_MAX: usize = 200;
/// The most rows each list of one symbol shows: its callers, possible callers, test callers, readers,
/// writers, unresolved references, tests, gained and lost.
pub const ROWS_MAX: usize = 50;

/// A list that may be cut: the rows shown and how many there are in all.
#[derive(Serialize, Debug)]
pub struct Cut<T> {
    pub total: usize,
    pub items: Vec<T>,
}

impl<T> Cut<T> {
    fn of(mut items: Vec<T>, max: usize) -> Self {
        let total = items.len();
        items.truncate(max);
        Cut { total, items }
    }
}

/// A symbol of one layer.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DiffSymbol {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub start_line: Option<i64>,
    pub end_line: Option<i64>,
    pub signature: String,
}

/// A reference into a symbol, from the nearest named symbol around its site.
#[derive(Serialize, Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct Caller {
    pub path: String,
    pub line: Option<i64>,
    pub qualified_name: String,
    pub kind: String,
    pub edge: String,
}

/// A may edge into a symbol: a possible but unproven reference, with its label.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MayCaller {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub line: Option<i64>,
    pub edge: String,
    pub rule: String,
    pub label: String,
}

/// A reference out of a symbol, by its kind and the symbol it reaches.
#[derive(Serialize, Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct EdgeTarget {
    pub edge: String,
    pub path: String,
    pub kind: String,
    pub qualified_name: String,
}

/// A removed symbol, with its callers, test callers, readers, writers and tests on the base layer.
/// `callers` holds the code that uses it as a type too, its edge `uses_type`.
/// `callers`, `possibleCallers`, `readers` and `writers` are production code; every must reference from
/// test code is in `testCallers`. `unresolved` is the references on the base layer to the symbol's
/// short name that the graph could not prove to mean it or any other symbol, from production and test
/// code alike: the ones the symbol's card counts. With some, no callers means not known.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Removed {
    pub symbol: DiffSymbol,
    pub callers: Cut<Caller>,
    pub possible_callers: Cut<MayCaller>,
    pub test_callers: Cut<Caller>,
    pub readers: Cut<Caller>,
    pub writers: Cut<Caller>,
    pub unresolved: Cut<SymbolRef>,
    pub tests: Cut<String>,
}

/// A changed symbol as each layer has it, why it counts as changed (`text`, `signature`), its
/// callers, test callers, readers and writers on the base layer, split as `Removed` splits them, its
/// tests on the base layer with those the candidate layer adds, and the references it gained and lost.
/// `unresolved` is read on the base layer, as `Removed` has it. A symbol's tests are those `tests_for`
/// gives: test code that reaches it, any of its callers or, for a class, anything it contains.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Changed {
    pub base: DiffSymbol,
    pub candidate: DiffSymbol,
    pub why: Vec<&'static str>,
    pub callers: Cut<Caller>,
    pub possible_callers: Cut<MayCaller>,
    pub test_callers: Cut<Caller>,
    pub readers: Cut<Caller>,
    pub writers: Cut<Caller>,
    pub unresolved: Cut<SymbolRef>,
    pub tests: Cut<String>,
    pub gained: Cut<EdgeTarget>,
    pub lost: Cut<EdgeTarget>,
}

/// What changed between the base layer and the candidate layer; `files_without_symbols` lists the
/// files added, removed or changed that hold no named symbol on either layer.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GraphDiff {
    pub added: Cut<DiffSymbol>,
    pub removed: Cut<Removed>,
    pub changed: Cut<Changed>,
    pub files_without_symbols: Cut<String>,
}

/// Why a diff could not be read: the graph, the blob text the reader was handed, or a layer the
/// graph does not hold, as when another diff run dropped it after this one built it.
#[derive(Debug)]
pub enum DiffError {
    Read(rusqlite::Error),
    Blobs(String),
    MissingLayer(String),
}

impl From<rusqlite::Error> for DiffError {
    fn from(error: rusqlite::Error) -> Self {
        DiffError::Read(error)
    }
}

/// What hands the text of each blob asked for, in one call, by blob id.
pub type BlobReader<'a> = dyn FnMut(&[String]) -> Result<HashMap<String, String>, String> + 'a;

/// A symbol row with what matching and comparing it needs. `symbol` is the row as the diff reports
/// it, its name led by its holders.
struct Row {
    row: SymbolRow,
    symbol: DiffSymbol,
    blob: String,
}

type Key = (String, String, String);

/// What separates a nested symbol's holders from it in the name the diff reports.
const HOLDER_SEPARATOR: &str = " › ";

fn key_of(row: &Row) -> Key {
    (
        row.symbol.path.clone(),
        row.symbol.kind.clone(),
        row.symbol.qualified_name.clone(),
    )
}

/// Whether `name` already names `holder` as what holds it, as `Shop.buy` names `Shop`.
fn names_holder(name: &str, holder: &str) -> bool {
    name.strip_prefix(holder)
        .is_some_and(|rest| rest.starts_with(['.', ':', '#', '/', '\\']))
}

/// `qualified_name` with the named symbols that hold it before it, outermost first, as
/// `oldBuildChecks › fix.apply`; a holder the name already shows, as `Shop` in `Shop.buy`, is left
/// out, and so are unnamed symbols and the file. `holders` maps a symbol's id to its qualified
/// name, whether it is named, and its holder's id.
fn holder_qualified_name(
    qualified_name: &str,
    mut parent: Option<i64>,
    holders: &HashMap<i64, (String, bool, Option<i64>)>,
) -> String {
    let mut chain: Vec<&str> = Vec::new();
    let mut seen = BTreeSet::new();
    while let Some(id) = parent {
        if !seen.insert(id) {
            break;
        }
        let Some((name, named, next)) = holders.get(&id) else {
            break;
        };
        if *named {
            chain.push(name);
        }
        parent = *next;
    }
    chain.reverse();
    chain.push(qualified_name);
    let kept: Vec<&str> = chain
        .iter()
        .enumerate()
        .filter(|(at, name)| {
            chain
                .get(at + 1)
                .is_none_or(|inner| !names_holder(inner, name))
        })
        .map(|(_, name)| *name)
        .collect();
    kept.join(HOLDER_SEPARATOR)
}

/// The layer's named symbols, but its files' own nodes, by key; symbols sharing a key in line order.
/// A nested symbol's key and reported name carry its holders, as `holder_qualified_name` writes them.
fn symbols_of(db: &Connection, layer: &str) -> rusqlite::Result<BTreeMap<Key, Vec<Row>>> {
    let holders: HashMap<i64, (String, bool, Option<i64>)> = db
        .prepare(
            "SELECT id, qualified_name, unnamed = 0 AND kind <> ?2, parent_id FROM symbols WHERE layer = ?1",
        )?
        .query_map(params![layer, FILE_KIND], |r| {
            Ok((r.get(0)?, (r.get(1)?, r.get(2)?, r.get(3)?)))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut statement = db.prepare(&format!(
        "SELECT {SYMBOL_ROW_COLUMNS}, f.blob, s.parent_id
           FROM symbols s JOIN files f ON f.layer = s.layer AND f.path = s.path
          WHERE s.layer = ?1 AND s.unnamed = 0 AND s.kind <> ?2
          ORDER BY s.path, s.start_line, s.id"
    ))?;
    let rows = statement.query_map(params![layer, FILE_KIND], |r| {
        let row = symbol_row(r)?;
        Ok(Row {
            symbol: DiffSymbol {
                qualified_name: holder_qualified_name(
                    &row.qualified_name,
                    r.get("parent_id")?,
                    &holders,
                ),
                kind: row.kind.clone(),
                path: row.path.clone(),
                start_line: row.start_line,
                end_line: row.end_line,
                signature: row.signature.clone(),
            },
            blob: r.get("blob")?,
            row,
        })
    })?;
    let mut by_key: BTreeMap<Key, Vec<Row>> = BTreeMap::new();
    for row in rows {
        let row = row?;
        by_key.entry(key_of(&row)).or_default().push(row);
    }
    Ok(by_key)
}

/// The paths of `layer`'s files, each with its blob.
fn files_of(db: &Connection, layer: &str) -> rusqlite::Result<BTreeMap<String, Option<String>>> {
    db.prepare("SELECT path, blob FROM files WHERE layer = ?1")?
        .query_map(params![layer], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect()
}

/// Whether the symbols sharing one key must be paired by their text: several on a side, and the
/// file changed between the layers. In an unchanged file the same symbols come in the same order.
fn pairs_by_text(old: &[Row], new: &[Row]) -> bool {
    !old.is_empty()
        && !new.is_empty()
        && (old.len() > 1 || new.len() > 1)
        && old[0].blob != new[0].blob
}

/// The symbols of one key paired across the layers, and those of each side left over.
struct Pairing<'a> {
    pairs: Vec<(&'a Row, &'a Row)>,
    removed: Vec<&'a Row>,
    added: Vec<&'a Row>,
}

/// Pairs the symbols sharing one key: those with the same signature and the same text first, each
/// with the first such one left on the other side, then the rest by their order.
fn pair_by_text<'a>(
    old: &'a [Row],
    new: &'a [Row],
    text_of: &dyn Fn(&str) -> Result<&'a str, DiffError>,
) -> Result<Pairing<'a>, DiffError> {
    let lines = |row: &'a Row| -> Result<Vec<&'a str>, DiffError> {
        Ok(lines_of(
            text_of(&row.blob)?,
            row.symbol.start_line,
            row.symbol.end_line,
        ))
    };
    let old_lines = old.iter().map(lines).collect::<Result<Vec<_>, _>>()?;
    let new_lines = new.iter().map(lines).collect::<Result<Vec<_>, _>>()?;
    let mut partner: Vec<Option<usize>> = vec![None; old.len()];
    let mut taken = vec![false; new.len()];
    for (at, o) in old.iter().enumerate() {
        partner[at] = (0..new.len()).find(|&j| {
            !taken[j]
                && old_lines[at] == new_lines[j]
                && o.symbol.signature == new[j].symbol.signature
        });
        if let Some(j) = partner[at] {
            taken[j] = true;
        }
    }
    let mut rest_new = (0..new.len()).filter(|&j| !taken[j]);
    let mut pairs = Vec::new();
    let mut left_old = Vec::new();
    for (at, o) in old.iter().enumerate() {
        match partner[at].or_else(|| rest_new.next()) {
            Some(j) => pairs.push((o, &new[j])),
            None => left_old.push(o),
        }
    }
    Ok(Pairing {
        pairs,
        removed: left_old,
        added: rest_new.map(|j| &new[j]).collect(),
    })
}

/// The text of lines `start` through `end` (from 1) of `text`; empty when the symbol has no lines.
fn lines_of(text: &str, start: Option<i64>, end: Option<i64>) -> Vec<&str> {
    let (Some(start), Some(end)) = (start, end) else {
        return Vec::new();
    };
    let skip = usize::try_from(start.max(1) - 1).unwrap_or(0);
    let take = usize::try_from(end - start.max(1) + 1).unwrap_or(0);
    text.lines().skip(skip).take(take).collect()
}

/// The must references into a symbol, split by who makes them: production code's calls, reads and
/// writes, and every reference from test code.
struct References {
    callers: Vec<Caller>,
    test_callers: Vec<Caller>,
    readers: Vec<Caller>,
    writers: Vec<Caller>,
}

/// The must calls, uses as a type, field reads, settings reads and field writes into `id` on `layer`, each from the
/// nearest named symbol around its site, itself left out, split by `References`. A constructor's callers
/// include what constructs its class (`constructors::run_by`). A use as a type comes after every call.
fn references_of(
    db: &Connection,
    judge: &mut TestJudge,
    layer: &str,
    id: i64,
) -> rusqlite::Result<References> {
    let kinds: Vec<String> = CALL_EDGES
        .iter()
        .chain(&[
            FIELD_READ_EDGE,
            SETTING_READ_EDGE,
            FIELD_WRITE_EDGE,
            TYPE_USE_EDGE,
        ])
        .map(|k| format!("'{k}'"))
        .collect();
    let runs = constructors::by_class(&constructors::run_by(db, &[id])?);
    let classes: Vec<i64> = runs.keys().copied().collect();
    let sql = format!(
        "SELECT DISTINCT s.path, e.line, s.qualified_name, s.kind, e.kind, s.id, iif(e.dst_id = ?1, NULL, e.dst_id), {MAY_COPY} FROM edges e {NAMED_SOURCE}
          WHERE e.dst_id IN (SELECT ?1 UNION SELECT value FROM json_each(?2)) AND s.id <> ?1 AND iif(e.dst_id = ?1, e.kind IN ({}), {CONSTRUCTION})",
        kinds.join(", ")
    );
    let mut rows: Vec<(Caller, i64)> = db
        .prepare_cached(&sql)?
        .query_map(params![id, json_ids(&classes)], |r| {
            let may_copy = r.get(7)?;
            // A construction with several constructors to run is a possible caller.
            if let Some(class) = r.get::<_, Option<i64>>(6)?
                && runs[&class][0].one_of(may_copy) > 1
            {
                return Ok(None);
            }
            let caller = Caller {
                path: r.get(0)?,
                line: r.get(1)?,
                qualified_name: r.get(2)?,
                kind: r.get(3)?,
                edge: r.get(4)?,
            };
            Ok(Some((caller, r.get(5)?)))
        })?
        .filter_map(rusqlite::Result::transpose)
        .collect::<rusqlite::Result<_>>()?;
    rows.sort();
    rows.sort_by_key(|(row, _)| row.edge == TYPE_USE_EDGE);
    let sources: Vec<Judged> = rows
        .iter()
        .map(|(c, id)| Judged {
            id: *id,
            path: &c.path,
            qualified_name: &c.qualified_name,
            kind: &c.kind,
        })
        .collect();
    let in_tests = judge.verdicts(db, layer, &sources)?;
    let mut references = References {
        callers: Vec::new(),
        test_callers: Vec::new(),
        readers: Vec::new(),
        writers: Vec::new(),
    };
    for ((row, _), in_test) in rows.into_iter().zip(in_tests) {
        let list = if in_test.is_some() {
            &mut references.test_callers
        } else if row.edge == FIELD_WRITE_EDGE {
            &mut references.writers
        } else if row.edge == FIELD_READ_EDGE || row.edge == SETTING_READ_EDGE {
            &mut references.readers
        } else {
            &mut references.callers
        };
        list.push(row);
    }
    Ok(references)
}

/// The may edges into `id` on `layer` from production code, each labelled with how many candidates
/// it is one of. A may edge from test code is left out: the test is in the symbol's tests.
fn may_callers_of(
    db: &Connection,
    judge: &mut TestJudge,
    layer: &str,
    id: i64,
) -> rusqlite::Result<Vec<MayCaller>> {
    let runs = constructors::by_class(&constructors::run_by(db, &[id])?);
    let classes: Vec<i64> = runs.keys().copied().collect();
    let sql = format!(
        "SELECT s.qualified_name, s.kind, s.path, e.line, e.kind, e.rule, e.candidates, s.id, e.dst_id, 0 FROM may_edges e {NAMED_SOURCE}
          WHERE e.layer = ?1 AND e.dst_id = ?2 AND s.id <> ?2
        UNION SELECT s.qualified_name, s.kind, s.path, e.line, e.kind, e.rule, e.candidates, s.id, e.dst_id, 0 FROM may_edges e {NAMED_SOURCE}
          WHERE e.layer = ?1 AND e.dst_id IN (SELECT value FROM json_each(?3)) AND s.id <> ?2 AND {MAY_CONSTRUCTION}
        UNION SELECT s.qualified_name, s.kind, s.path, e.line, e.kind, '{SEVERAL_CONSTRUCTORS}', NULL, s.id, e.dst_id, {MAY_COPY} FROM edges e {NAMED_SOURCE}
          WHERE e.dst_id IN (SELECT value FROM json_each(?3)) AND s.id <> ?2 AND {CONSTRUCTION}
        ORDER BY 3, 4, 1"
    );
    // A proven construction is possible only as one of the constructors of its class.
    let all: Vec<(MayCaller, i64)> = db
        .prepare_cached(&sql)?
        .query_map(params![layer, id, json_ids(&classes)], |r| {
            let may_copy = r.get(9)?;
            let class: i64 = r.get(8)?;
            let of = runs.get(&class).map_or(1, |runs| runs[0].one_of(may_copy));
            let candidates = match r.get::<_, Option<i64>>(6)? {
                None if of == 1 => return Ok(None),
                stored => stored.unwrap_or(1) * of,
            };
            let caller = MayCaller {
                qualified_name: r.get(0)?,
                kind: r.get(1)?,
                path: r.get(2)?,
                line: r.get(3)?,
                edge: r.get(4)?,
                rule: r.get(5)?,
                label: format!("possible, 1 of {candidates}"),
            };
            Ok(Some((caller, r.get(7)?)))
        })?
        .filter_map(rusqlite::Result::transpose)
        .collect::<rusqlite::Result<_>>()?;
    let sources: Vec<Judged> = all
        .iter()
        .map(|(c, id)| Judged {
            id: *id,
            path: &c.path,
            qualified_name: &c.qualified_name,
            kind: &c.kind,
        })
        .collect();
    let in_tests = judge.verdicts(db, layer, &sources)?;
    Ok(all
        .into_iter()
        .zip(in_tests)
        .filter(|(_, in_test)| in_test.is_none())
        .map(|((caller, _), _)| caller)
        .collect())
}

/// The tests of a symbol on each layer it is on, united and sorted.
fn united(sides: impl IntoIterator<Item = Vec<String>>) -> Vec<String> {
    let tests: BTreeSet<String> = sides.into_iter().flatten().collect();
    tests.into_iter().collect()
}

/// The resolved references out of `id` and the unnamed functions it owns, by kind and target.
fn edges_out_of(db: &Connection, id: i64) -> rusqlite::Result<BTreeSet<EdgeTarget>> {
    db.prepare_cached(
        "SELECT DISTINCT e.kind, d.path, d.kind, d.qualified_name FROM edges e JOIN symbols d ON d.id = e.dst_id
          WHERE (e.src_id = ?1 OR e.src_id IN (SELECT id FROM symbols WHERE named_id = ?1)) AND d.id <> ?1",
    )?
    .query_map(params![id], |r| {
        Ok(EdgeTarget {
            edge: r.get(0)?,
            path: r.get(1)?,
            kind: r.get(2)?,
            qualified_name: r.get(3)?,
        })
    })?
    .collect()
}

/// Refuses a layer with no row in `layers`: its symbols are gone or half gone, so diffing it would
/// list every symbol of the other side as added or removed.
fn require_layer(db: &Connection, layer: &str) -> Result<(), DiffError> {
    let held = db
        .prepare_cached("SELECT 1 FROM layers WHERE layer = ?1")?
        .exists(params![layer])?;
    if held {
        Ok(())
    } else {
        Err(DiffError::MissingLayer(format!(
            "the graph has no layer {layer}: another code-graph diff run may have replaced it; run the diff again"
        )))
    }
}

/// The difference between `base` and `candidate`, two layers of the graph `db`. `blobs` hands the
/// text of each blob asked for, in one call; a blob it leaves out fails the diff, and so does a
/// layer the graph does not hold. With `paths`, only the symbols of those files are listed, as
/// git's pathspec limits the files `git diff` lists; their callers and tests are read from the
/// whole graph. Run it in one read transaction, as `graph_diff` does, so both layers are read from
/// one state of the graph.
pub fn diff(
    db: &Connection,
    base: &str,
    candidate: &str,
    paths: Option<&BTreeSet<String>>,
    blobs: &mut BlobReader,
) -> Result<GraphDiff, DiffError> {
    require_layer(db, base)?;
    require_layer(db, candidate)?;
    let before = symbols_of(db, base)?;
    let after = symbols_of(db, candidate)?;
    let keys: Vec<(&[Row], &[Row])> = before
        .keys()
        .chain(after.keys())
        .filter(|key| paths.is_none_or(|paths| paths.contains(&key.0)))
        .collect::<BTreeSet<&Key>>()
        .into_iter()
        .map(|key| {
            (
                before.get(key).map(Vec::as_slice).unwrap_or_default(),
                after.get(key).map(Vec::as_slice).unwrap_or_default(),
            )
        })
        .collect();
    // Two blobs that are one cannot differ, so only the blobs of files that changed are read: those
    // of a key whose symbols pair by text, and those of each other pair.
    let wanted: BTreeSet<String> = keys
        .iter()
        .flat_map(|(old, new)| {
            if pairs_by_text(old, new) {
                vec![(&old[0], &new[0])]
            } else {
                old.iter().zip(new.iter()).collect()
            }
        })
        .filter(|(o, n)| o.blob != n.blob)
        .flat_map(|(o, n)| [o.blob.clone(), n.blob.clone()])
        .collect();
    let wanted: Vec<String> = wanted.into_iter().collect();
    let texts = if wanted.is_empty() {
        HashMap::new()
    } else {
        blobs(&wanted).map_err(DiffError::Blobs)?
    };
    let text_of = |blob: &str| {
        texts
            .get(blob)
            .map(String::as_str)
            .ok_or_else(|| DiffError::Blobs(format!("no text was read for blob {blob}")))
    };
    let mut added: Vec<&Row> = Vec::new();
    let mut removed: Vec<&Row> = Vec::new();
    let mut matched: Vec<(&Row, &Row)> = Vec::new();
    for (old, new) in keys {
        if pairs_by_text(old, new) {
            let pairing = pair_by_text(old, new, &text_of)?;
            matched.extend(pairing.pairs);
            removed.extend(pairing.removed);
            added.extend(pairing.added);
        } else {
            matched.extend(old.iter().zip(new.iter()));
            removed.extend(old.iter().skip(new.len()));
            added.extend(new.iter().skip(old.len()));
        }
    }
    let symbol_paths: BTreeSet<&String> = before
        .keys()
        .chain(after.keys())
        .map(|key| &key.0)
        .collect();
    let base_files = files_of(db, base)?;
    let candidate_files = files_of(db, candidate)?;
    let files_without_symbols: Vec<String> = base_files
        .keys()
        .chain(candidate_files.keys())
        .collect::<BTreeSet<&String>>()
        .into_iter()
        .filter(|path| paths.is_none_or(|paths| paths.contains(*path)))
        .filter(|path| !symbol_paths.contains(path))
        .filter(|path| base_files.get(*path) != candidate_files.get(*path))
        .cloned()
        .collect();
    let mut judge = TestJudge::new(db)?;
    let mut edited: Vec<(&Row, &Row, Vec<&'static str>)> = Vec::new();
    for (old, new) in matched {
        let mut why = Vec::new();
        if old.blob != new.blob {
            let old_lines = lines_of(
                text_of(&old.blob)?,
                old.symbol.start_line,
                old.symbol.end_line,
            );
            let new_lines = lines_of(
                text_of(&new.blob)?,
                new.symbol.start_line,
                new.symbol.end_line,
            );
            if old_lines != new_lines {
                why.push("text");
            }
        }
        if old.symbol.signature != new.symbol.signature {
            why.push("signature");
        }
        if !why.is_empty() {
            edited.push((old, new, why));
        }
    }
    // One walk of each layer finds the tests of every changed and removed symbol on it.
    let on_base: Vec<&SymbolRow> = edited
        .iter()
        .map(|(old, _, _)| &old.row)
        .chain(removed.iter().map(|row| &row.row))
        .collect();
    let on_candidate: Vec<&SymbolRow> = edited.iter().map(|(_, new, _)| &new.row).collect();
    let mut base_tests = impact::test_names_of_rows(db, base, &on_base)?;
    let removed_tests = base_tests.split_off(edited.len());
    let candidate_tests = impact::test_names_of_rows(db, candidate, &on_candidate)?;
    let mut changed: Vec<Changed> = Vec::new();
    for (((old, new, why), new_tests), old_tests) in
        edited.into_iter().zip(candidate_tests).zip(base_tests)
    {
        let was = edges_out_of(db, old.row.id)?;
        let is = edges_out_of(db, new.row.id)?;
        let references = references_of(db, &mut judge, base, old.row.id)?;
        changed.push(Changed {
            callers: Cut::of(references.callers, ROWS_MAX),
            possible_callers: Cut::of(may_callers_of(db, &mut judge, base, old.row.id)?, ROWS_MAX),
            test_callers: Cut::of(references.test_callers, ROWS_MAX),
            readers: Cut::of(references.readers, ROWS_MAX),
            writers: Cut::of(references.writers, ROWS_MAX),
            unresolved: Cut::of(unresolved_references(db, base, &old.row)?, ROWS_MAX),
            tests: Cut::of(united([old_tests, new_tests]), ROWS_MAX),
            gained: Cut::of(is.difference(&was).cloned().collect(), ROWS_MAX),
            lost: Cut::of(was.difference(&is).cloned().collect(), ROWS_MAX),
            base: old.symbol.clone(),
            candidate: new.symbol.clone(),
            why,
        });
    }
    let removed = removed
        .into_iter()
        .zip(removed_tests)
        .map(|(row, tests)| {
            let references = references_of(db, &mut judge, base, row.row.id)?;
            Ok(Removed {
                callers: Cut::of(references.callers, ROWS_MAX),
                possible_callers: Cut::of(
                    may_callers_of(db, &mut judge, base, row.row.id)?,
                    ROWS_MAX,
                ),
                test_callers: Cut::of(references.test_callers, ROWS_MAX),
                readers: Cut::of(references.readers, ROWS_MAX),
                writers: Cut::of(references.writers, ROWS_MAX),
                unresolved: Cut::of(unresolved_references(db, base, &row.row)?, ROWS_MAX),
                tests: Cut::of(united([tests]), ROWS_MAX),
                symbol: row.symbol.clone(),
            })
        })
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(GraphDiff {
        added: Cut::of(
            added.into_iter().map(|row| row.symbol.clone()).collect(),
            SYMBOLS_MAX,
        ),
        removed: Cut::of(removed, SYMBOLS_MAX),
        changed: Cut::of(changed, SYMBOLS_MAX),
        files_without_symbols: Cut::of(files_without_symbols, SYMBOLS_MAX),
    })
}

#[cfg(test)]
mod tests {
    use super::{DiffError, GraphDiff, diff, lines_of};
    use rusqlite::{Connection, params};
    use std::collections::{BTreeSet, HashMap};

    const TABLES: &str = "
CREATE TABLE files (layer TEXT, path TEXT, lang TEXT, blob TEXT, lane TEXT, summary TEXT DEFAULT '');
CREATE TABLE symbols (id INTEGER PRIMARY KEY, layer TEXT, path TEXT, kind TEXT, qualified_name TEXT, name TEXT,
  signature TEXT DEFAULT '', doc TEXT DEFAULT '', exported INTEGER DEFAULT 0, start_line INTEGER, end_line INTEGER, parent_id INTEGER, unnamed INTEGER DEFAULT 0, named_id INTEGER, marked_test INTEGER DEFAULT 0, makes_objects INTEGER DEFAULT 0, constructs INTEGER DEFAULT 0);
CREATE TABLE edges (layer TEXT, src_id INTEGER, dst_id INTEGER, dst_name TEXT, kind TEXT, hint TEXT, line INTEGER, resolution TEXT DEFAULT 'exact', call_state TEXT, pos INTEGER);
CREATE TABLE may_edges (layer TEXT, src_id INTEGER, dst_id INTEGER, kind TEXT, line INTEGER, candidates INTEGER, rule TEXT);
CREATE TABLE areas (id TEXT, name TEXT, parent_id TEXT, include TEXT, exclude TEXT, builtin INTEGER);
CREATE TABLE area_placements (area_id TEXT, path TEXT, qualified_name TEXT);
CREATE TABLE layers (layer TEXT PRIMARY KEY);
INSERT INTO layers (layer) VALUES ('old'), ('new');
";

    /// A graph of two layers, `old` and `new`, and the text of each blob.
    struct Fixture {
        db: Connection,
        blobs: HashMap<String, String>,
    }

    impl Fixture {
        fn new() -> Self {
            let db = Connection::open_in_memory().unwrap();
            db.execute_batch(TABLES).unwrap();
            Fixture {
                db,
                blobs: HashMap::new(),
            }
        }

        fn file(&mut self, layer: &str, path: &str, text: &str, lane: &str) {
            let blob = format!("{:x}", self.blobs.len() + 1);
            self.blobs.insert(blob.clone(), text.to_string());
            self.db
                .execute(
                    "INSERT INTO files (layer, path, blob, lane) VALUES (?1, ?2, ?3, ?4)",
                    params![layer, path, blob, lane],
                )
                .unwrap();
            self.symbol(layer, path, "file", path, (1, 1), "");
        }

        fn symbol(
            &self,
            layer: &str,
            path: &str,
            kind: &str,
            name: &str,
            lines: (i64, i64),
            signature: &str,
        ) -> i64 {
            self.db
                .execute(
                    "INSERT INTO symbols (layer, path, kind, qualified_name, name, signature, start_line, end_line)
                     VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7)",
                    params![layer, path, kind, name, signature, lines.0, lines.1],
                )
                .unwrap();
            self.db.last_insert_rowid()
        }

        /// A function named `name` held by the symbol `parent`.
        fn nested(
            &self,
            layer: &str,
            path: &str,
            name: &str,
            lines: (i64, i64),
            parent: i64,
        ) -> i64 {
            let id = self.symbol(layer, path, "function", name, lines, "");
            self.db
                .execute(
                    "UPDATE symbols SET parent_id = ?1 WHERE id = ?2",
                    params![parent, id],
                )
                .unwrap();
            id
        }

        fn edge(&self, layer: &str, from: i64, to: i64, kind: &str, line: i64) {
            self.db
                .execute(
                    "INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, line) VALUES (?1, ?2, ?3, '', ?4, ?5)",
                    params![layer, from, to, kind, line],
                )
                .unwrap();
        }

        /// A reference to `name` that no symbol is proven to be the target of.
        fn unresolved(&self, layer: &str, from: i64, name: &str, kind: &str, line: i64) {
            self.db
                .execute(
                    "INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, line, resolution) VALUES (?1, ?2, NULL, ?3, ?4, ?5, 'unresolved')",
                    params![layer, from, name, kind, line],
                )
                .unwrap();
        }

        fn may_edge(&self, layer: &str, from: i64, to: i64, line: i64, candidates: i64) {
            self.db
                .execute(
                    "INSERT INTO may_edges (layer, src_id, dst_id, kind, line, candidates, rule) VALUES (?1, ?2, ?3, 'calls', ?4, ?5, 'override')",
                    params![layer, from, to, line, candidates],
                )
                .unwrap();
        }

        fn diff(&self) -> GraphDiff {
            self.diff_in(None)
        }

        /// The diff listing only the symbols of `paths`, when given.
        fn diff_in(&self, paths: Option<&[&str]>) -> GraphDiff {
            let blobs = self.blobs.clone();
            let paths: Option<BTreeSet<String>> =
                paths.map(|paths| paths.iter().map(|p| p.to_string()).collect());
            diff(
                &self.db,
                "old",
                "new",
                paths.as_ref(),
                &mut |wanted: &[String]| {
                    Ok(wanted
                        .iter()
                        .filter_map(|b| blobs.get(b).map(|t| (b.clone(), t.clone())))
                        .collect())
                },
            )
            .unwrap()
        }
    }

    fn names<'a>(items: impl Iterator<Item = &'a String>) -> Vec<&'a str> {
        items.map(String::as_str).collect()
    }

    const OLD: &str =
        "def gone():\n    return 1\n\ndef edited():\n    return 2\n\ndef moved():\n    return 3\n";
    const NEW: &str = "# a comment\n\n\ndef edited():\n    return 20\n\ndef moved():\n    return 3\n\ndef fresh():\n    return 4\n";

    /// The four cases of #24: one added, one removed, one edited, one that only moved down.
    fn four_cases() -> (Fixture, i64, i64) {
        let mut f = Fixture::new();
        f.file("old", "shop.py", OLD, "product");
        let gone = f.symbol("old", "shop.py", "function", "gone", (1, 2), "def gone()");
        let edited = f.symbol(
            "old",
            "shop.py",
            "function",
            "edited",
            (4, 5),
            "def edited()",
        );
        f.symbol("old", "shop.py", "function", "moved", (7, 8), "def moved()");
        f.file("new", "shop.py", NEW, "product");
        f.symbol(
            "new",
            "shop.py",
            "function",
            "edited",
            (4, 5),
            "def edited()",
        );
        f.symbol("new", "shop.py", "function", "moved", (7, 8), "def moved()");
        f.symbol(
            "new",
            "shop.py",
            "function",
            "fresh",
            (10, 11),
            "def fresh()",
        );
        (f, gone, edited)
    }

    /// The names of the added, removed and changed lists.
    fn lists(answer: &GraphDiff) -> (Vec<&str>, Vec<&str>, Vec<&str>) {
        (
            names(answer.added.items.iter().map(|s| &s.qualified_name)),
            names(
                answer
                    .removed
                    .items
                    .iter()
                    .map(|r| &r.symbol.qualified_name),
            ),
            names(answer.changed.items.iter().map(|c| &c.base.qualified_name)),
        )
    }

    const CHECKS_OLD: &str = "function oldBuildChecks() {\n  const fix = { apply() { return 1; } };\n}\nfunction sessionEntryChecks() {\n  const fix = { apply() { return 2; } };\n}\n";
    const CHECKS_NEW: &str = "function freshChecks() {\n  const fix = { apply() { return 3; } };\n}\nfunction oldBuildChecks() {\n  const fix = { apply() { return 1; } };\n}\nfunction sessionEntryChecks() {\n  const fix = { apply() { return 2; } };\n}\n";

    #[test]
    fn a_new_nested_function_before_others_of_its_name_is_the_only_one_added() {
        let mut f = Fixture::new();
        f.file("old", "checks.ts", CHECKS_OLD, "product");
        let a = f.symbol("old", "checks.ts", "function", "oldBuildChecks", (1, 3), "");
        f.nested("old", "checks.ts", "fix.apply", (2, 2), a);
        let b = f.symbol(
            "old",
            "checks.ts",
            "function",
            "sessionEntryChecks",
            (4, 6),
            "",
        );
        f.nested("old", "checks.ts", "fix.apply", (5, 5), b);
        f.file("new", "checks.ts", CHECKS_NEW, "product");
        let c = f.symbol("new", "checks.ts", "function", "freshChecks", (1, 3), "");
        f.nested("new", "checks.ts", "fix.apply", (2, 2), c);
        let a = f.symbol("new", "checks.ts", "function", "oldBuildChecks", (4, 6), "");
        f.nested("new", "checks.ts", "fix.apply", (5, 5), a);
        let b = f.symbol(
            "new",
            "checks.ts",
            "function",
            "sessionEntryChecks",
            (7, 9),
            "",
        );
        f.nested("new", "checks.ts", "fix.apply", (8, 8), b);
        let answer = f.diff();
        let (added, removed, changed) = lists(&answer);
        assert_eq!(added, ["freshChecks", "freshChecks › fix.apply"]);
        assert!(removed.is_empty(), "{removed:?}");
        assert!(changed.is_empty(), "{changed:?}");
    }

    #[test]
    fn same_named_nested_functions_pair_by_their_holder_and_are_named_with_it() {
        let mut f = Fixture::new();
        f.file("old", "checks.ts", CHECKS_OLD, "product");
        let a = f.symbol("old", "checks.ts", "function", "oldBuildChecks", (1, 3), "");
        f.nested("old", "checks.ts", "fix.apply", (2, 2), a);
        let b = f.symbol(
            "old",
            "checks.ts",
            "function",
            "sessionEntryChecks",
            (4, 6),
            "",
        );
        f.nested("old", "checks.ts", "fix.apply", (5, 5), b);
        // The second `apply` returns 20 now; the file loses a line above it.
        let new = "function oldBuildChecks() {\n  const fix = { apply() { return 1; } };\n}\nfunction sessionEntryChecks() {\n  const fix = { apply() { return 20; } };\n}\n";
        f.file("new", "checks.ts", new, "product");
        let a = f.symbol("new", "checks.ts", "function", "oldBuildChecks", (1, 3), "");
        f.nested("new", "checks.ts", "fix.apply", (2, 2), a);
        let b = f.symbol(
            "new",
            "checks.ts",
            "function",
            "sessionEntryChecks",
            (4, 6),
            "",
        );
        f.nested("new", "checks.ts", "fix.apply", (5, 5), b);
        let answer = f.diff();
        let (added, removed, changed) = lists(&answer);
        assert!(added.is_empty(), "{added:?}");
        assert!(removed.is_empty(), "{removed:?}");
        assert_eq!(
            changed,
            ["sessionEntryChecks", "sessionEntryChecks › fix.apply"]
        );
        assert_eq!(
            answer.changed.items[1].candidate.qualified_name,
            "sessionEntryChecks › fix.apply"
        );
    }

    #[test]
    fn symbols_sharing_a_holder_and_a_name_pair_by_identical_body_then_by_order() {
        let mut f = Fixture::new();
        let old = "const checks = [\n  { apply() { return 1; } },\n  { apply() { return 2; } },\n  { apply() { return 3; } },\n];\n";
        f.file("old", "list.ts", old, "product");
        let h = f.symbol("old", "list.ts", "variable", "checks", (1, 5), "");
        f.nested("old", "list.ts", "apply", (2, 2), h);
        f.nested("old", "list.ts", "apply", (3, 3), h);
        f.nested("old", "list.ts", "apply", (4, 4), h);
        // A new `apply` comes first, and the last one is edited.
        let new = "const checks = [\n  { apply() { return 0; } },\n  { apply() { return 1; } },\n  { apply() { return 2; } },\n  { apply() { return 30; } },\n];\n";
        f.file("new", "list.ts", new, "product");
        let h = f.symbol("new", "list.ts", "variable", "checks", (1, 6), "");
        f.nested("new", "list.ts", "apply", (2, 2), h);
        f.nested("new", "list.ts", "apply", (3, 3), h);
        f.nested("new", "list.ts", "apply", (4, 4), h);
        f.nested("new", "list.ts", "apply", (5, 5), h);
        let answer = f.diff();
        let (added, removed, changed) = lists(&answer);
        assert!(removed.is_empty(), "{removed:?}");
        // Symbols are listed by kind first: the functions come before the variable.
        assert_eq!(changed, ["checks › apply", "checks"]);
        // `return 1` and `return 2` pair by their bodies; the one left of each side pairs by order.
        assert_eq!(answer.changed.items[0].base.start_line, Some(4));
        assert_eq!(answer.changed.items[0].candidate.start_line, Some(2));
        assert_eq!(added, ["checks › apply"]);
        assert_eq!(answer.added.items[0].start_line, Some(5));
    }

    #[test]
    fn a_holder_already_in_the_qualified_name_is_not_repeated() {
        let mut f = Fixture::new();
        f.file(
            "old",
            "shop.py",
            "class Shop:\n    def buy(self): pass\n",
            "product",
        );
        let shop = f.symbol("old", "shop.py", "class", "Shop", (1, 2), "");
        f.nested("old", "shop.py", "Shop.buy", (2, 2), shop);
        f.file(
            "new",
            "shop.py",
            "class Shop:\n    def buy(self): return 1\n",
            "product",
        );
        let shop = f.symbol("new", "shop.py", "class", "Shop", (1, 2), "");
        f.nested("new", "shop.py", "Shop.buy", (2, 2), shop);
        let answer = f.diff();
        let (_, _, changed) = lists(&answer);
        assert_eq!(changed, ["Shop", "Shop.buy"]);
    }

    #[test]
    fn a_changed_file_with_no_symbols_is_listed_apart() {
        let (mut f, _, _) = four_cases();
        f.file("old", "README.md", "old\n", "docs");
        f.file("new", "README.md", "new\n", "docs");
        f.file("old", "same.md", "same\n", "docs");
        f.db
            .execute(
                "INSERT INTO files (layer, path, blob, lane) SELECT 'new', path, blob, lane FROM files WHERE layer = 'old' AND path = 'same.md'",
                [],
            )
            .unwrap();
        f.file("new", "added.md", "x\n", "docs");
        let answer = f.diff();
        assert_eq!(
            names(answer.files_without_symbols.items.iter()),
            ["README.md", "added.md"]
        );
        let only = f.diff_in(Some(&["shop.py"]));
        assert_eq!(only.files_without_symbols.total, 0);
    }

    #[test]
    fn a_symbol_is_added_removed_or_changed_by_its_text_never_by_its_place() {
        let (mut f, _, _) = four_cases();
        // `shifted` moves down three lines with the same text.
        f.file(
            "old",
            "other.py",
            "x\ndef shifted():\n    pass\n",
            "product",
        );
        f.symbol(
            "old",
            "other.py",
            "function",
            "shifted",
            (2, 3),
            "def shifted()",
        );
        f.file(
            "new",
            "other.py",
            "x\n\n\n\ndef shifted():\n    pass\n",
            "product",
        );
        f.symbol(
            "new",
            "other.py",
            "function",
            "shifted",
            (5, 6),
            "def shifted()",
        );
        let answer = f.diff();
        let added: Vec<&str> = answer
            .added
            .items
            .iter()
            .map(|s| s.qualified_name.as_str())
            .collect();
        let removed: Vec<&str> = answer
            .removed
            .items
            .iter()
            .map(|r| r.symbol.qualified_name.as_str())
            .collect();
        let changed: Vec<&str> = answer
            .changed
            .items
            .iter()
            .map(|c| c.base.qualified_name.as_str())
            .collect();
        assert_eq!(added, ["fresh"]);
        assert_eq!(removed, ["gone"]);
        assert_eq!(changed, ["edited"]);
        assert_eq!(answer.changed.items[0].why, ["text"]);
        assert_eq!(answer.changed.items[0].candidate.start_line, Some(4));
    }

    #[test]
    fn paths_list_only_their_symbols_while_callers_outside_them_still_show() {
        let (mut f, gone, _) = four_cases();
        f.file("old", "app.py", "def main(): gone()\n", "product");
        let main = f.symbol("old", "app.py", "function", "main", (1, 1), "def main()");
        f.edge("old", main, gone, "calls", 1);
        f.file("new", "app.py", "def main(): pass\n", "product");
        f.symbol("new", "app.py", "function", "main", (1, 1), "def main()");
        let whole = f.diff_in(None);
        assert_eq!(whole.changed.total, 2);
        let shop = f.diff_in(Some(&["shop.py"]));
        assert_eq!(shop.added.total, 1);
        assert_eq!(shop.changed.total, 1);
        assert_eq!(shop.changed.items[0].base.path, "shop.py");
        assert_eq!(shop.removed.items[0].symbol.qualified_name, "gone");
        let callers: Vec<&str> = shop.removed.items[0]
            .callers
            .items
            .iter()
            .map(|c| c.path.as_str())
            .collect();
        assert_eq!(callers, ["app.py"]);
        let app = f.diff_in(Some(&["app.py"]));
        assert_eq!(
            (app.added.total, app.removed.total, app.changed.total),
            (0, 0, 1)
        );
        let none = f.diff_in(Some(&[]));
        assert_eq!(
            (none.added.total, none.removed.total, none.changed.total),
            (0, 0, 0)
        );
    }

    #[test]
    fn a_new_signature_is_a_change_even_with_the_same_text() {
        let mut f = Fixture::new();
        f.file("old", "a.py", "def f(): pass\n", "product");
        f.symbol("old", "a.py", "function", "f", (1, 1), "def f()");
        f.file("new", "a.py", "def f(): pass\n", "product");
        f.symbol("new", "a.py", "function", "f", (1, 1), "def f(x)");
        let answer = f.diff();
        assert_eq!(answer.changed.items[0].why, ["signature"]);
    }

    #[test]
    fn a_changed_or_removed_symbol_lists_its_base_callers_may_callers_apart_and_its_tests() {
        let (mut f, gone, edited) = four_cases();
        f.file("old", "app.py", "", "product");
        let main = f.symbol("old", "app.py", "function", "main", (1, 3), "");
        f.edge("old", main, gone, "calls", 2);
        f.edge("old", main, edited, "calls", 3);
        f.may_edge("old", main, edited, 4, 3);
        f.file("old", "tests/test_shop.py", "", "test");
        let old_test = f.symbol(
            "old",
            "tests/test_shop.py",
            "function",
            "test_gone",
            (1, 2),
            "",
        );
        f.edge("old", old_test, gone, "calls", 2);
        // A may edge from test code is no possible caller.
        f.may_edge("old", old_test, edited, 3, 2);
        f.file("new", "tests/test_shop.py", "", "test");
        let new_test = f.symbol(
            "new",
            "tests/test_shop.py",
            "function",
            "test_edited",
            (1, 2),
            "",
        );
        let new_edited: i64 =
            f.db.query_row(
                "SELECT id FROM symbols WHERE layer = 'new' AND name = 'edited'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        f.edge("new", new_test, new_edited, "covers", 2);
        let answer = f.diff();
        let removed = answer
            .removed
            .items
            .iter()
            .find(|r| r.symbol.qualified_name == "gone")
            .unwrap();
        assert_eq!(removed.callers.total, 1);
        assert_eq!(removed.callers.items[0].qualified_name, "main");
        assert_eq!(removed.callers.items[0].line, Some(2));
        assert_eq!(removed.test_callers.total, 1);
        assert_eq!(removed.test_callers.items[0].qualified_name, "test_gone");
        assert_eq!(removed.test_callers.items[0].path, "tests/test_shop.py");
        assert_eq!(removed.test_callers.items[0].line, Some(2));
        assert_eq!(names(removed.tests.items.iter()), ["tests/test_shop.py"]);
        let changed = &answer.changed.items[0];
        assert_eq!(changed.callers.total, 1);
        assert_eq!(changed.callers.items[0].edge, "calls");
        assert_eq!(changed.possible_callers.total, 1);
        assert_eq!(changed.possible_callers.items[0].qualified_name, "main");
        assert_eq!(changed.possible_callers.items[0].label, "possible, 1 of 3");
        assert_eq!(changed.possible_callers.items[0].rule, "override");
        assert_eq!(names(changed.tests.items.iter()), ["tests/test_shop.py"]);
    }

    #[test]
    fn a_changed_or_removed_symbol_lists_the_tests_that_reach_it_through_its_callers() {
        let (mut f, gone, edited) = four_cases();
        // On both layers a test reaches `edited` and `gone` only through `main`.
        f.file("old", "app.py", "", "product");
        let main = f.symbol("old", "app.py", "function", "main", (1, 3), "");
        f.edge("old", main, gone, "calls", 2);
        f.edge("old", main, edited, "calls", 3);
        f.file("old", "tests/test_app.py", "", "test");
        let old_test = f.symbol(
            "old",
            "tests/test_app.py",
            "function",
            "test_main",
            (1, 2),
            "",
        );
        f.edge("old", old_test, main, "calls", 2);
        let new_edited: i64 =
            f.db.query_row(
                "SELECT id FROM symbols WHERE layer = 'new' AND name = 'edited'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        f.file("new", "app.py", "", "product");
        let new_main = f.symbol("new", "app.py", "function", "main", (1, 3), "");
        f.edge("new", new_main, new_edited, "calls", 3);
        // The candidate adds a test that reaches `edited` through `main`, and drops the old one.
        f.file("new", "tests/test_new.py", "", "test");
        let new_test = f.symbol(
            "new",
            "tests/test_new.py",
            "function",
            "test_new",
            (1, 2),
            "",
        );
        f.edge("new", new_test, new_main, "calls", 2);
        let answer = f.diff();
        let removed = answer
            .removed
            .items
            .iter()
            .find(|r| r.symbol.qualified_name == "gone")
            .unwrap();
        assert_eq!(names(removed.tests.items.iter()), ["tests/test_app.py"]);
        let changed = answer
            .changed
            .items
            .iter()
            .find(|c| c.base.qualified_name == "edited")
            .unwrap();
        assert_eq!(
            names(changed.tests.items.iter()),
            ["tests/test_app.py", "tests/test_new.py"]
        );
        assert_eq!(changed.tests.total, 2);
    }

    #[test]
    fn a_changed_or_removed_value_lists_its_production_readers_and_writers_apart_and_test_code_as_test_callers()
     {
        let mut f = Fixture::new();
        f.file("old", "conf.py", "class Config:\n    RATE = 2\n", "product");
        let rate = f.symbol("old", "conf.py", "field", "Config.RATE", (2, 2), "");
        f.file("old", "settings.toml", "port = 1\n", "product");
        let port = f.symbol("old", "settings.toml", "setting", "port", (1, 1), "");
        f.file("old", "app.py", "", "product");
        let price = f.symbol("old", "app.py", "function", "price", (1, 2), "");
        let serve = f.symbol("old", "app.py", "function", "serve", (3, 4), "");
        let tune = f.symbol("old", "app.py", "function", "tune", (5, 6), "");
        f.edge("old", price, rate, "reads_field", 2);
        f.edge("old", serve, port, "reads_config", 4);
        f.edge("old", tune, rate, "writes_field", 6);
        f.file("old", "tests/test_conf.py", "", "test");
        let test_rate = f.symbol(
            "old",
            "tests/test_conf.py",
            "function",
            "test_rate",
            (1, 2),
            "",
        );
        f.edge("old", test_rate, rate, "reads_field", 2);
        f.file("new", "conf.py", "class Config:\n    RATE = 3\n", "product");
        f.symbol("new", "conf.py", "field", "Config.RATE", (2, 2), "");
        let answer = f.diff();
        let changed = answer
            .changed
            .items
            .iter()
            .find(|c| c.base.qualified_name == "Config.RATE")
            .unwrap();
        let rows = |list: &super::Cut<super::Caller>| -> Vec<String> {
            list.items
                .iter()
                .map(|c| {
                    format!(
                        "{}#{}:{} {}",
                        c.path,
                        c.qualified_name,
                        c.line.unwrap(),
                        c.edge
                    )
                })
                .collect()
        };
        assert_eq!(rows(&changed.readers), ["app.py#price:2 reads_field"]);
        assert_eq!(rows(&changed.writers), ["app.py#tune:6 writes_field"]);
        assert_eq!(
            rows(&changed.test_callers),
            ["tests/test_conf.py#test_rate:2 reads_field"]
        );
        assert_eq!(changed.callers.total, 0);
        let removed = answer
            .removed
            .items
            .iter()
            .find(|r| r.symbol.qualified_name == "port")
            .unwrap();
        assert_eq!(rows(&removed.readers), ["app.py#serve:4 reads_config"]);
        assert_eq!(removed.writers.total, 0);
        assert_eq!(removed.test_callers.total, 0);
    }

    #[test]
    fn a_changed_or_removed_symbol_counts_the_unresolved_references_to_its_name_on_the_base() {
        let (mut f, _, edited) = four_cases();
        f.file("old", "app.py", "", "product");
        let main = f.symbol("old", "app.py", "function", "main", (1, 90), "");
        for line in 1..=51 {
            f.unresolved("old", main, "gone", "calls", line);
        }
        // An import of the name, a proven call and a reference on the candidate layer do not count.
        f.unresolved("old", main, "gone", "imports", 60);
        f.edge("old", main, edited, "calls", 61);
        f.file("new", "app.py", "", "product");
        let new_main = f.symbol("new", "app.py", "function", "main", (1, 90), "");
        f.unresolved("new", new_main, "edited", "calls", 62);
        let answer = f.diff();
        let gone = &answer.removed.items[0];
        assert_eq!(gone.symbol.qualified_name, "gone");
        assert_eq!(gone.callers.total, 0);
        assert_eq!(gone.unresolved.total, 51);
        assert_eq!(gone.unresolved.items.len(), super::ROWS_MAX);
        let first = &gone.unresolved.items[0];
        assert_eq!(
            (first.path.as_str(), first.qualified_name.as_str()),
            ("app.py", "main")
        );
        assert_eq!(first.line, Some(1));
        let changed = &answer.changed.items[0];
        assert_eq!(changed.base.qualified_name, "edited");
        assert_eq!(changed.unresolved.total, 0);
    }

    #[test]
    fn a_call_whose_target_is_known_is_no_unresolved_reference() {
        let (mut f, _, _) = four_cases();
        f.file("old", "app.py", "", "product");
        let main = f.symbol("old", "app.py", "function", "main", (1, 9), "");
        // A reference that is no call has no state.
        let states = [None, Some("unresolved"), Some("external"), Some("resolved")];
        for (line, state) in (1..).zip(states) {
            f.unresolved("old", main, "gone", "calls", line);
            f.db.execute(
                "UPDATE edges SET call_state = ?1 WHERE line = ?2",
                params![state, line],
            )
            .unwrap();
        }
        let answer = f.diff();
        let gone = answer
            .removed
            .items
            .iter()
            .find(|r| r.symbol.qualified_name == "gone")
            .unwrap();
        let lines: Vec<Option<i64>> = gone.unresolved.items.iter().map(|r| r.line).collect();
        assert_eq!(lines, [Some(1), Some(2)]);
    }

    #[test]
    fn a_nested_method_counts_the_unresolved_references_to_its_short_name_and_a_setting_none() {
        let mut f = Fixture::new();
        f.file(
            "old",
            "shop.py",
            "class Shop:\n    def buy(self): pass\n",
            "product",
        );
        let shop = f.symbol("old", "shop.py", "class", "Shop", (1, 2), "");
        let buy = f.nested("old", "shop.py", "Shop.buy", (2, 2), shop);
        f.db.execute("UPDATE symbols SET name = 'buy' WHERE id = ?1", [buy])
            .unwrap();
        f.file("old", "conf.toml", "port = 1\n", "product");
        f.symbol("old", "conf.toml", "setting", "port", (1, 1), "");
        f.unresolved("old", shop, "buy", "calls", 1);
        f.unresolved("old", shop, "port", "calls", 1);
        let answer = f.diff();
        let totals: Vec<(&str, usize)> = answer
            .removed
            .items
            .iter()
            .map(|r| (r.symbol.qualified_name.as_str(), r.unresolved.total))
            .collect();
        assert_eq!(totals, [("port", 0), ("Shop", 0), ("Shop.buy", 1)]);
    }

    #[test]
    fn a_class_lists_the_tests_of_its_methods_on_each_layer() {
        let mut f = Fixture::new();
        for (layer, factor) in [("old", 1), ("new", 2)] {
            let text = format!("class Shop:\n    def buy(self): return {factor}\n");
            f.file(layer, "shop.py", &text, "product");
            let shop = f.symbol(layer, "shop.py", "type", "Shop", (1, 2), "");
            let buy = f.nested(layer, "shop.py", "Shop.buy", (2, 2), shop);
            let path = format!("tests/test_{layer}.py");
            f.file(layer, &path, "", "test");
            let test = f.symbol(layer, &path, "function", "test_buy", (1, 2), "");
            f.edge(layer, test, buy, "calls", 2);
        }
        let answer = f.diff();
        let changed = answer
            .changed
            .items
            .iter()
            .find(|c| c.base.kind == "type")
            .unwrap();
        assert_eq!(
            names(changed.tests.items.iter()),
            ["tests/test_new.py", "tests/test_old.py"]
        );
    }

    #[test]
    fn a_changed_symbol_lists_the_references_it_gained_and_lost() {
        let mut f = Fixture::new();
        f.file(
            "old",
            "a.py",
            "def run():\n    old()\ndef old(): pass\n",
            "product",
        );
        let run = f.symbol("old", "a.py", "function", "run", (1, 2), "");
        let old = f.symbol("old", "a.py", "function", "old", (3, 3), "");
        f.edge("old", run, old, "calls", 2);
        f.file(
            "new",
            "a.py",
            "def run():\n    fresh()\ndef old(): pass\ndef fresh(): pass\n",
            "product",
        );
        let new_run = f.symbol("new", "a.py", "function", "run", (1, 2), "");
        f.symbol("new", "a.py", "function", "old", (3, 3), "");
        let fresh = f.symbol("new", "a.py", "function", "fresh", (4, 4), "");
        f.edge("new", new_run, fresh, "calls", 2);
        let answer = f.diff();
        let changed = &answer.changed.items[0];
        assert_eq!(changed.base.qualified_name, "run");
        assert_eq!(changed.gained.items.len(), 1);
        assert_eq!(changed.gained.items[0].qualified_name, "fresh");
        assert_eq!(changed.gained.items[0].edge, "calls");
        assert_eq!(changed.lost.items.len(), 1);
        assert_eq!(changed.lost.items[0].qualified_name, "old");
    }

    #[test]
    fn a_deleted_file_removes_each_of_its_symbols_with_its_callers() {
        let mut f = Fixture::new();
        f.file(
            "old",
            "gone.py",
            "def a(): pass\ndef b(): pass\n",
            "product",
        );
        let a = f.symbol("old", "gone.py", "function", "a", (1, 1), "");
        let b = f.symbol("old", "gone.py", "function", "b", (2, 2), "");
        f.file("old", "app.py", "", "product");
        let main = f.symbol("old", "app.py", "function", "main", (1, 3), "");
        f.edge("old", main, a, "calls", 1);
        f.edge("old", main, b, "calls", 2);
        f.file("new", "app.py", "", "product");
        f.symbol("new", "app.py", "function", "main", (1, 3), "");
        let answer = f.diff();
        let removed: Vec<(&str, usize)> = answer
            .removed
            .items
            .iter()
            .map(|r| (r.symbol.qualified_name.as_str(), r.callers.total))
            .collect();
        assert_eq!(removed, [("a", 1), ("b", 1)]);
        assert_eq!(answer.added.total, 0);
        assert_eq!(answer.changed.total, 0);
    }

    #[test]
    fn a_cut_list_keeps_its_full_count() {
        let mut f = Fixture::new();
        f.file("new", "many.py", "", "product");
        for at in 0..(super::SYMBOLS_MAX + 5) {
            f.symbol(
                "new",
                "many.py",
                "function",
                &format!("f{at:03}"),
                (at as i64 + 1, at as i64 + 1),
                "",
            );
        }
        let answer = f.diff();
        assert_eq!(answer.added.total, super::SYMBOLS_MAX + 5);
        assert_eq!(answer.added.items.len(), super::SYMBOLS_MAX);
    }

    #[test]
    fn a_blob_the_reader_leaves_out_fails_the_diff() {
        let (f, _, _) = four_cases();
        let failed = diff(&f.db, "old", "new", None, &mut |_: &[String]| {
            Ok(HashMap::new())
        });
        assert!(
            matches!(failed, Err(DiffError::Blobs(message)) if message.starts_with("no text was read for blob"))
        );
    }

    #[test]
    fn a_layer_with_no_row_fails_the_diff_naming_it_never_answers() {
        let (f, _, _) = four_cases();
        f.db.execute("DELETE FROM layers WHERE layer = 'new'", [])
            .unwrap();
        let blobs = f.blobs.clone();
        let failed = diff(&f.db, "old", "new", None, &mut |wanted: &[String]| {
            Ok(wanted
                .iter()
                .filter_map(|b| blobs.get(b).map(|t| (b.clone(), t.clone())))
                .collect())
        });
        let Err(DiffError::MissingLayer(message)) = failed else {
            panic!("expected a missing layer error, got {failed:?}");
        };
        assert_eq!(
            message,
            "the graph has no layer new: another code-graph diff run may have replaced it; run the diff again"
        );
        // A side whose layer was never built, symbols and all, is refused the same way.
        let missing = diff(&f.db, "never", "old", None, &mut |_: &[String]| {
            Ok(HashMap::new())
        });
        assert!(
            matches!(missing, Err(DiffError::MissingLayer(message)) if message.starts_with("the graph has no layer never:"))
        );
    }

    #[test]
    fn lines_are_counted_from_one_and_a_symbol_with_none_has_no_text() {
        assert_eq!(lines_of("a\nb\nc\n", Some(2), Some(3)), ["b", "c"]);
        assert!(lines_of("a\n", None, None).is_empty());
    }
}
