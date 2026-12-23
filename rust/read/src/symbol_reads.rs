//! The symbol, call and layer reads tmb calls one by one: a layer's unresolved calls, a symbol's
//! card, the symbols in a file, the files that call a symbol, and what a layer does not read with
//! its note. Each reads one layer of an open graph.
use crate::card::{
    self, CALL_EDGES, Judged, NAMED_SOURCE, SETTING_READ_EDGE, SymbolCard, TestCode, TestJudge,
    placeholders,
};
use crate::error::LookupError;
use crate::find::{SYMBOL_ROW_COLUMNS, SymbolRow, symbol_row};
use crate::graph::Graph;
use crate::impact::test_name;
use crate::js_text::locale_compare;
use crate::{LeftOut, NotRead, UnreadLanguage, UnresolvedCallCount, areas, not_read, stats};
use rusqlite::{Connection, params_from_iter, types::Value as Sql};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};

/// The node label of a file: `NODE_LABELS.file`.
const FILE_KIND: &str = "file";

/// The edge kind of an import.
const IMPORTS: &str = "imports";

/// `unresolvedCallsOf(db, layer)`: the layer's unresolved calls by reason, most first, then by
/// name; a call with no reason counts as not stated.
pub fn unresolved_calls_of(
    graph: &Graph,
    layer: &str,
) -> Result<Vec<UnresolvedCallCount>, LookupError> {
    graph.read(|db| {
        let counts = stats::unresolved_calls_of(db, layer)
            .map_err(|error| LookupError::read(graph.file(), error))?;
        Ok(counts
            .into_iter()
            .map(|(reason, calls)| UnresolvedCallCount { reason, calls })
            .collect())
    })
}

/// `layerNotRead(db, layer)`: the counts the layer's build stored of what it does not read.
pub fn layer_not_read(graph: &Graph, layer: &str) -> Result<NotRead, LookupError> {
    graph.read(|db| {
        let stored: Option<String> = db
            .query_row(
                "SELECT not_read FROM layers WHERE layer = ?",
                [layer],
                |row| row.get(0),
            )
            .map_or_else(
                |error| match error {
                    rusqlite::Error::QueryReturnedNoRows => Ok(None),
                    error => Err(error),
                },
                Ok,
            )
            .map_err(|error| LookupError::read(graph.file(), error))?;
        let parsed = not_read::parse(stored.as_deref());
        Ok(NotRead {
            languages: parsed
                .languages
                .into_iter()
                .map(|(name, files)| UnreadLanguage { name, files })
                .collect(),
            left_out: parsed
                .left_out
                .into_iter()
                .map(|(rule, files)| LeftOut { rule, files })
                .collect(),
            statements: parsed.statements,
        })
    })
}

/// `notReadNote(db, layer, asked)`: the languages the layer does not read, and the file asked for
/// when the graph has it and does not read its language; an empty object when neither holds.
pub fn not_read_note(
    graph: &Graph,
    layer: &str,
    asked: Option<&str>,
) -> Result<Map<String, Value>, LookupError> {
    graph.not_read_note(layer, asked)
}

/// A named symbol of one file, with its span.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpanSymbol {
    pub id: i64,
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub start_line: Option<i64>,
    pub end_line: Option<i64>,
}

/// `symbolsInFile(db, layer, path)`: the named symbols defined in `path`, in line order; the file
/// itself and unnamed functions left out.
pub fn symbols_in_file(
    graph: &Graph,
    layer: &str,
    path: &str,
) -> Result<Vec<SpanSymbol>, LookupError> {
    graph.read(|db| {
        let sql = format!(
            "SELECT {SYMBOL_ROW_COLUMNS} FROM symbols s WHERE s.layer = ? AND s.path = ? AND s.kind <> '{FILE_KIND}' AND s.unnamed = 0 ORDER BY s.start_line, s.qualified_name"
        );
        let rows: Vec<SymbolRow> = db
            .prepare_cached(&sql)
            .and_then(|mut statement| {
                statement
                    .query_map([layer, path], symbol_row)?
                    .collect::<rusqlite::Result<_>>()
            })
            .map_err(|error| LookupError::read(graph.file(), error))?;
        Ok(rows
            .into_iter()
            .map(|row| SpanSymbol {
                id: row.id,
                qualified_name: row.qualified_name,
                kind: row.kind,
                path: row.path,
                start_line: row.start_line,
                end_line: row.end_line,
            })
            .collect())
    })
}

/// A symbol's row as a caller hands it to `symbol_card`, its columns by name. A row that lacks a
/// column or holds one of another type is refused, naming it.
pub fn symbol_row_of(value: &Value) -> Result<SymbolRow, LookupError> {
    let Value::Object(row) = value else {
        return Err(LookupError::invalid(format!(
            "a symbol row must be an object with the columns of symbols, got {value}"
        )));
    };
    let text = |key: &str| -> Result<String, LookupError> {
        row.get(key)
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| column_error(key, "text"))
    };
    let whole = |key: &str| -> Result<i64, LookupError> {
        row.get(key)
            .and_then(Value::as_i64)
            .ok_or_else(|| column_error(key, "a whole number"))
    };
    let line = |key: &str| -> Result<Option<i64>, LookupError> {
        match row.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(value) => value
                .as_i64()
                .map(Some)
                .ok_or_else(|| column_error(key, "a whole number or null")),
        }
    };
    Ok(SymbolRow {
        id: whole("id")?,
        path: text("path")?,
        kind: text("kind")?,
        qualified_name: text("qualified_name")?,
        name: text("name")?,
        signature: text("signature")?,
        doc: text("doc")?,
        start_line: line("start_line")?,
        end_line: line("end_line")?,
        exported: whole("exported")?,
    })
}

fn column_error(key: &str, kind: &str) -> LookupError {
    LookupError::invalid(format!("a symbol row's {key} must be {kind}"))
}

/// `symbolCard(db, layer, row)`: what the graph knows of the symbol of `row`.
pub fn symbol_card(graph: &Graph, layer: &str, row: &SymbolRow) -> Result<SymbolCard, LookupError> {
    graph.read(|db| {
        let all_areas =
            areas::list_areas(db).map_err(|error| LookupError::read(graph.file(), error))?;
        card::symbol_card(db, &all_areas, layer, row)
            .map_err(|error| LookupError::read(graph.file(), error))
    })
}

/// A file that calls, imports or reads a symbol, and the tests of that code: a test file by its
/// path, and a test inside a production file as `path#QualifiedName`.
#[derive(Serialize, Debug, PartialEq)]
pub struct CallerFile {
    pub path: String,
    pub tests: Vec<String>,
}

/// One edge into a target, from the nearest named symbol around its source.
struct EdgeInto {
    target: i64,
    id: i64,
    path: String,
    qualified_name: String,
    kind: String,
}

impl EdgeInto {
    fn judged(&self) -> Judged<'_> {
        Judged {
            id: self.id,
            path: &self.path,
            qualified_name: &self.qualified_name,
            kind: &self.kind,
        }
    }
}

/// `edgesInto(db, layer, ids, kinds)`: the rows of `kinds` edges into the symbols `ids`, the ids
/// going in as one JSON array.
fn edges_into(
    db: &Connection,
    layer: &str,
    ids: &[i64],
    kinds: &[&str],
) -> rusqlite::Result<Vec<EdgeInto>> {
    let sql = format!(
        "SELECT DISTINCT e.dst_id AS target, s.id, s.path, s.qualified_name, s.kind FROM edges e {NAMED_SOURCE}
        WHERE e.layer = ? AND e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN ({})",
        placeholders(kinds.len())
    );
    let ids_json = format!(
        "[{}]",
        ids.iter().map(i64::to_string).collect::<Vec<_>>().join(",")
    );
    let values: Vec<Sql> = [Sql::Text(layer.to_string()), Sql::Text(ids_json)]
        .into_iter()
        .chain(kinds.iter().map(|kind| Sql::Text((*kind).to_string())))
        .collect();
    db.prepare_cached(&sql)?
        .query_map(params_from_iter(values), |row| {
            Ok(EdgeInto {
                target: row.get(0)?,
                id: row.get(1)?,
                path: row.get(2)?,
                qualified_name: row.get(3)?,
                kind: row.get(4)?,
            })
        })?
        .collect()
}

/// A map in the order its keys were first set, as a JavaScript `Map` iterates.
struct Ordered<K, V> {
    keys: Vec<K>,
    values: HashMap<K, V>,
}

impl<K, V> Default for Ordered<K, V> {
    fn default() -> Self {
        Ordered {
            keys: Vec::new(),
            values: HashMap::new(),
        }
    }
}

impl<K: std::hash::Hash + Eq + Clone, V: Default> Ordered<K, V> {
    fn entry(&mut self, key: K) -> &mut V {
        if !self.values.contains_key(&key) {
            self.keys.push(key.clone());
        }
        self.values.entry(key).or_default()
    }
}

/// The tests reaching one caller file: those reaching each of its calling symbols, and its own node.
struct Reached {
    by_symbol: HashMap<i64, BTreeSet<String>>,
    module: Option<i64>,
}

/// `callerFilesOf(db, layer, ids, excluded)`: for each of the symbols `ids`, the files outside
/// `excluded` whose code calls, imports or reads it, by path, each with the tests that call or
/// import that file's code that reaches it, and the tests inside that file that reach the symbol
/// themselves. A symbol with no caller has no entry; the entries
/// come in the order the TypeScript `Map` holds them.
pub fn caller_files_of(
    graph: &Graph,
    layer: &str,
    ids: &[i64],
    excluded: &HashSet<String>,
) -> Result<Vec<(i64, Vec<CallerFile>)>, LookupError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    graph.read(|db| {
        caller_files(db, layer, ids, excluded)
            .map_err(|error| LookupError::read(graph.file(), error))
    })
}

fn caller_files(
    db: &Connection,
    layer: &str,
    ids: &[i64],
    excluded: &HashSet<String>,
) -> rusqlite::Result<Vec<(i64, Vec<CallerFile>)>> {
    let mut by_target: Ordered<i64, Ordered<String, Vec<i64>>> = Ordered::default();
    let mut callers_by_path: Ordered<String, Vec<i64>> = Ordered::default();
    let reach: Vec<&str> = CALL_EDGES
        .iter()
        .copied()
        .chain([IMPORTS, SETTING_READ_EDGE])
        .collect();
    let add = |set: &mut Vec<i64>, id: i64| {
        if !set.contains(&id) {
            set.push(id);
        }
    };
    let mut judge = TestJudge::new(db)?;
    let rows: Vec<EdgeInto> = edges_into(db, layer, ids, &reach)?
        .into_iter()
        .filter(|row| !excluded.contains(&row.path))
        .collect();
    let sources: Vec<Judged> = rows.iter().map(EdgeInto::judged).collect();
    let verdicts = judge.verdicts(db, layer, &sources)?;
    // The callers that are tests inside a production file, by id: each is its own test.
    let mut test_callers: HashMap<i64, String> = HashMap::new();
    for (row, verdict) in rows.iter().zip(verdicts) {
        if let Some(verdict @ TestCode::Symbol) = verdict {
            let name = test_name(verdict, &row.path, &row.qualified_name);
            test_callers.insert(row.id, name);
        }
    }
    for row in rows {
        add(by_target.entry(row.target).entry(row.path.clone()), row.id);
        add(callers_by_path.entry(row.path), row.id);
    }
    // Per caller file: the tests reaching each of its calling symbols, and those reaching the file's own node.
    let mut tests_of: HashMap<String, Reached> = HashMap::new();
    let call_or_import: Vec<&str> = CALL_EDGES.iter().copied().chain([IMPORTS]).collect();
    for path in &callers_by_path.keys {
        if judge.is_test_file(db, layer, path)? {
            continue;
        }
        let callers = &callers_by_path.values[path];
        let module = card::module_of(db, layer, path)?.map(|row| row.id);
        let reached: Vec<i64> = callers
            .iter()
            .copied()
            .filter(|id| !test_callers.contains_key(id))
            .chain(module)
            .collect();
        let mut by_symbol: HashMap<i64, BTreeSet<String>> = HashMap::new();
        for id in callers {
            if let Some(test) = test_callers.get(id) {
                by_symbol.entry(*id).or_default().insert(test.clone());
            }
        }
        let edges = edges_into(db, layer, &reached, &call_or_import)?;
        let sources: Vec<Judged> = edges.iter().map(EdgeInto::judged).collect();
        let verdicts = judge.verdicts(db, layer, &sources)?;
        for (edge, verdict) in edges.iter().zip(verdicts) {
            if let Some(verdict) = verdict {
                let test = test_name(verdict, &edge.path, &edge.qualified_name);
                by_symbol.entry(edge.target).or_default().insert(test);
            }
        }
        tests_of.insert(path.clone(), Reached { by_symbol, module });
    }
    let mut result = Vec::new();
    for target in &by_target.keys {
        let by_path = &by_target.values[target];
        let mut paths: Vec<&String> = by_path.keys.iter().collect();
        paths.sort_by(|a, b| locale_compare(a, b));
        let files = paths
            .into_iter()
            .map(|path| {
                let Some(Reached { by_symbol, module }) = tests_of.get(path) else {
                    return CallerFile {
                        path: path.clone(),
                        tests: Vec::new(),
                    };
                };
                let mut tests: Vec<String> = Vec::new();
                for id in by_path.values[path].iter().copied().chain(*module) {
                    for test in by_symbol.get(&id).into_iter().flatten() {
                        if !tests.contains(test) {
                            tests.push(test.clone());
                        }
                    }
                }
                // `[...tests].sort()`: by UTF-16 code units.
                tests.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
                CallerFile {
                    path: path.clone(),
                    tests,
                }
            })
            .collect();
        result.push((*target, files));
    }
    Ok(result)
}
