//! The change-sizing reads: the impact of a change, the tests for a symbol and the call paths
//! between two, with the name resolution and every helper they use. The walks follow must edges of
//! the call kinds, and the reads and writes of data into what is asked about alone; may edges are
//! walked only when asked, and their callers are kept apart.
//! Each object is shaped as the TypeScript one, so a key TypeScript adds only when present is
//! absent otherwise, and a key it sets to null is null.
use crate::card::{
    CALL_EDGES, FIELD_READ_EDGE, FIELD_WRITE_EDGE, Judged, NAMED_SOURCE, SETTING_READ_EDGE,
    TYPE_KIND, TYPE_USE_EDGE, TestCode, TestJudge, contained_in, json_ids, module_of, placeholders,
    text,
};
use crate::constructors::{self, CONSTRUCTION, MAY_CONSTRUCTION, MAY_COPY, Run};
use crate::dead_code::DeadCodeError;
use crate::find::{self, FILE_KIND, SETTING_KIND, SymbolRow, symbol_rows_named};
use crate::js_order::{Either, Null};
use crate::js_text::{locale_compare, utf16_compare};
use crate::near;
use crate::unreachable::{Unreachable, UnreachableSymbol, UnreachableTest, unreachable};
use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

/// A name read as a value, not called: an argument, a loop's iterable, an element access's object.
pub(crate) const VALUE_REFERENCE: &str = "references";
/// The edge kinds the walks follow from a symbol to its callers: `IMPACT_EDGES`. A value reference
/// carries the walk from a variable that holds a function on to the code that reads the variable.
const IMPACT_EDGES: [&str; 3] = ["calls", "instantiates", VALUE_REFERENCE];
/// The edge from code to a script it runs in a process of its own.
pub(crate) const RUN_EDGE: &str = "runs";
/// The edge from code to a file it reads as text.
pub(crate) const FILE_READ_EDGE: &str = "reads_file";
/// The edges a walk follows to the code a change may reach: the calls, and the runs of a script.
const WALK_EDGES: [&str; 4] = [IMPACT_EDGES[0], IMPACT_EDGES[1], IMPACT_EDGES[2], RUN_EDGE];
/// The edges from code to the data it reads: a field, a settings key or a table.
const DATA_READ_EDGES: [&str; 3] = [FIELD_READ_EDGE, SETTING_READ_EDGE, "reads_data"];
/// The edges from code to the data it writes: a field or a table.
const DATA_WRITE_EDGES: [&str; 2] = [FIELD_WRITE_EDGE, "writes_data"];
/// The kinds of a symbol that can hold a function as a value: a table or map of functions.
const HOLDER_KINDS: [&str; 2] = ["global_variable", "field"];
/// The callers one impact page lists, and the possible tests `tests_for` does, when no limit is
/// given: `IMPACT_LIMIT`.
const IMPACT_LIMIT: f64 = 50.0;
/// The longest path, in calls, a path search looks for when no max depth is given: `PATH_MAX_DEPTH`.
const PATH_MAX_DEPTH: f64 = 8.0;
/// The most paths a path answer lists: `PATHS_MAX`.
const PATHS_MAX: usize = 10;
/// The most partial paths a path search extends before it stops: `PATH_SEARCH_BUDGET`.
const PATH_SEARCH_BUDGET: usize = 100_000;

/// The most test files whose load could not be followed an answer names.
const NOT_FOLLOWED_MAX: usize = 20;
/// The hint of an `imports` edge whose module's path cannot be known from the file, and of a `runs`
/// edge whose process gets arguments that cannot: `UNKNOWN_PATH` of the extractor's contract.
const UNKNOWN_PATH: &str = "<unknown path>";

fn is_data_use(kind: &str) -> bool {
    DATA_READ_EDGES.contains(&kind) || DATA_WRITE_EDGES.contains(&kind)
}

/// `kinds` and the uses of data, for the edges into what is asked about. No walk follows a use of
/// data further on: that two symbols share a field or a table does not prove that one affects the other.
fn with_data_uses(kinds: &[&'static str]) -> Vec<&'static str> {
    [kinds, &DATA_READ_EDGES, &DATA_WRITE_EDGES].concat()
}

/// The edge kinds by which test code reaches a symbol it covers: `TEST_EDGES`.
pub(crate) fn test_edges() -> Vec<&'static str> {
    CALL_EDGES
        .iter()
        .copied()
        .chain(["imports", "covers"])
        .collect()
}

/// A symbol, or a file's node, as these answers name it: `ImpactNode`.
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ImpactNode {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub line: Option<i64>,
}

/// A name that resolved to no single symbol: `NameMiss`, `candidates` and `nearest` only when found.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NameMiss {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidates: Option<Vec<ImpactNode>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nearest: Option<Vec<crate::NearName>>,
}

/// A caller found by a walk: `ImpactCaller`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactCaller {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub line: Option<i64>,
    pub depth: i64,
    pub calls: String,
    pub call_line: Option<i64>,
    /// On a caller that reads a variable holding the symbol before it, not a call: the hop, as
    /// "held in MACHINE_CHECKS, referenced by runChecks".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub held: Option<String>,
    /// On a caller that runs a script in a process of its own, not a call: the hop, as
    /// "startSync runs src/sync.ts".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub through: Option<String>,
    /// On code that names what is asked about in a type, not a call: the hop, as "open uses Row as a
    /// type".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_use: Option<String>,
    /// On code that reads or writes the field, the settings key or the table asked about, or one in
    /// what is asked about, not a call: the hop, as "addItem reads and writes Cart.items".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_use: Option<String>,
}

/// A caller reached only through a may edge, with its label: `MayImpactCaller`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MayImpactCaller {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub line: Option<i64>,
    pub depth: i64,
    pub calls: String,
    pub call_line: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub through: Option<String>,
    pub label: String,
}

/// The symbol a covering test reaches.
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Reaches {
    pub qualified_name: String,
    pub path: String,
}

/// A test that covers a symbol: `CoveringTest`.
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CoveringTest {
    pub test: String,
    pub reaches: Reaches,
    pub depth: i64,
    /// When the way from the symbol to the test passes a variable that holds a function: that hop.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub held: Option<String>,
    /// When the way from the symbol to the test passes a script something runs in a process of its
    /// own, or the test reads the file asked about as text: that hop, as "seed runs src/seed.ts".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub through: Option<String>,
}

/// A covering test with the symbol asked about: `CoveringTest & { symbol }`.
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SymbolTest {
    pub test: String,
    pub reaches: Reaches,
    pub depth: i64,
    pub symbol: String,
    /// When the way from the symbol to the test passes a variable that holds a function: that hop.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub held: Option<String>,
    /// When the way from the symbol to the test passes a script something runs in a process of its
    /// own, or the test reads the file asked about as text: that hop, as "seed runs src/seed.ts".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub through: Option<String>,
}

/// What `impact` answers for a symbol it found; the possible keys only when asked for possible
/// callers, the unreachable ones only when asked what the symbol's removal leaves without a user.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactFound {
    pub symbol: ImpactNode,
    pub depth: Either<f64, Null>,
    pub callers: Vec<ImpactCaller>,
    pub total: i64,
    pub offset: f64,
    pub limit: f64,
    pub more: f64,
    pub tests: Vec<CoveringTest>,
    pub test_total: i64,
    pub test_more: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub possible_callers: Option<Vec<MayImpactCaller>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub possible_total: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub possible_more: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub possible_tests: Option<Vec<CoveringTest>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub possible_test_total: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub possible_test_more: Option<f64>,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub unreachable: Option<UnreachablePage>,
}

/// A page of what the symbol's removal leaves unreachable, by the answer's `offset` and `limit`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreachablePage {
    pub unreachable: Vec<UnreachableSymbol>,
    pub unreachable_total: i64,
    pub unreachable_more: f64,
    /// The lines of them all, on this page or not.
    pub unreachable_line_count: i64,
    /// How many symbols a possible use alone keeps off the list.
    pub unreachable_left_out: i64,
    pub unreachable_tests: Vec<UnreachableTest>,
    pub unreachable_test_total: i64,
    pub unreachable_test_more: f64,
    /// How many tests a possible use alone keeps off the list.
    pub unreachable_tests_left_out: i64,
}

impl UnreachablePage {
    fn of(found: &Unreachable, offset: f64, limit: f64) -> UnreachablePage {
        let count = |n: usize| i64::try_from(n).unwrap_or(i64::MAX);
        let (symbols, more) = page(&found.symbols, offset, limit);
        let (tests, test_more) = page(&found.tests, offset, limit);
        UnreachablePage {
            unreachable: symbols.to_vec(),
            unreachable_total: count(found.symbols.len()),
            unreachable_more: more,
            unreachable_line_count: found.line_count,
            unreachable_left_out: count(found.possible),
            unreachable_tests: tests.to_vec(),
            unreachable_test_total: count(found.tests.len()),
            unreachable_test_more: test_more,
            unreachable_tests_left_out: count(found.possible_tests),
        }
    }
}

/// What `impact` answers for a name that resolved to no single symbol.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactMiss {
    pub symbol: Null,
    pub miss: NameMiss,
}

/// `ImpactAnswer`.
pub type ImpactAnswer = Either<ImpactFound, ImpactMiss>;

/// What an impact is asked besides the name: `impact`'s options.
#[derive(Clone, Debug, Default)]
pub struct ImpactOptions {
    pub path: Option<String>,
    pub max_depth: Option<f64>,
    pub include_possible: Option<bool>,
    /// Whether to answer what the symbol's removal leaves unreachable too.
    pub unreachable: Option<bool>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
}

/// The way to a test by a script it, or what it calls, runs, or by the file it reads as text.
#[derive(serde::Serialize)]
pub struct TestThrough {
    pub test: String,
    pub through: String,
}

/// A test file that loads a module by an `import()` or a `require()` whose path cannot be known, at
/// its first such load: it may cover any symbol.
#[derive(serde::Serialize)]
pub struct NotFollowedFile {
    pub path: String,
    pub line: Option<i64>,
}

/// The test files whose loads could not be followed, by path, and how many more there are.
#[derive(serde::Serialize)]
pub struct NotFollowed {
    pub files: Vec<NotFollowedFile>,
    pub more: i64,
}

/// `TestsForAnswer`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestsForAnswer {
    pub symbols: Vec<ImpactNode>,
    pub tests: Vec<SymbolTest>,
    /// The tests that reach a symbol only through a may edge, when there are any.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub possible_tests: Vec<SymbolTest>,
    /// How many of them the limit left out, when it did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub possible_test_more: Option<f64>,
    pub misses: Vec<NameMiss>,
    /// When a symbol has no test and test files load a module or start a process the graph could not
    /// follow: those files.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_followed: Option<NotFollowed>,
}

/// A symbol on a call path, with the line of the call into it from the step before: `PathStep`,
/// `callLine` absent on the first step.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathStep {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub line: Either<i64, Null>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call_line: Option<Either<i64, Null>>,
}

/// `CallPath`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallPath {
    pub length: i64,
    pub steps: Vec<PathStep>,
}

/// What `callPaths` answers when both names resolved; `note` only when no path was found.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathFound {
    pub from: ImpactNode,
    pub to: ImpactNode,
    pub max_depth: f64,
    pub paths: Vec<CallPath>,
    pub cut: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// What `callPaths` answers when a name resolved to no single symbol.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathMiss {
    pub from: Either<ImpactNode, Null>,
    pub to: Either<ImpactNode, Null>,
    pub misses: Vec<NameMiss>,
}

/// `PathAnswer`.
pub type PathAnswer = Either<PathFound, PathMiss>;

/// `Node`: a symbol with its id.
#[derive(Clone)]
struct Node {
    id: i64,
    qualified_name: String,
    kind: String,
    path: String,
    line: Option<i64>,
}

impl Node {
    fn of_row(row: &SymbolRow) -> Node {
        Node {
            id: row.id,
            qualified_name: row.qualified_name.clone(),
            kind: row.kind.clone(),
            path: row.path.clone(),
            line: row.start_line,
        }
    }

    /// `shown`.
    fn shown(&self) -> ImpactNode {
        ImpactNode {
            qualified_name: self.qualified_name.clone(),
            kind: self.kind.clone(),
            path: self.path.clone(),
            line: self.line,
        }
    }

    fn judged(&self) -> Judged<'_> {
        Judged {
            id: self.id,
            path: &self.path,
            qualified_name: &self.qualified_name,
            kind: &self.kind,
        }
    }
}

/// An edge into a symbol, from the nearest named symbol around it: `Edge`, with whether it is a may
/// edge; `candidates` is set on may edges only.
#[derive(Clone)]
struct Edge {
    source: Node,
    call_line: Option<i64>,
    target: i64,
    candidates: Option<i64>,
    may: bool,
    kind: String,
    /// Whether it constructs a class and may copy an object (`MAY_COPY`).
    may_copy: bool,
}

/// A caller a walk reached: `Reached`. `hop` labels its own edge when it reads a variable that
/// holds the symbol before it; `held` is the first such hop on the way from the symbol walked from.
#[derive(Clone)]
struct Reached {
    edge: Edge,
    depth: i64,
    via: i64,
    hop: Option<String>,
    held: Option<String>,
    /// Its own edge when that runs a script, and the last such edge on the way.
    run: Option<String>,
    through: Option<String>,
    /// What its own edge does with the data it uses, as "reads"; none for any other edge.
    data: Option<&'static str>,
    /// The symbol asked about that it names in a type, if it calls none.
    type_used: Option<i64>,
}

/// A `Map` keyed by id or name that keeps the order keys were first set, as JavaScript's does.
struct Ordered<K, V> {
    values: Vec<V>,
    index: HashMap<K, usize>,
}

impl<K: std::hash::Hash + Eq, V> Default for Ordered<K, V> {
    fn default() -> Self {
        Ordered {
            values: Vec::new(),
            index: HashMap::new(),
        }
    }
}

impl<K: std::hash::Hash + Eq, V> Ordered<K, V> {
    fn get(&self, key: &K) -> Option<&V> {
        self.index.get(key).map(|&i| &self.values[i])
    }

    fn contains(&self, key: &K) -> bool {
        self.index.contains_key(key)
    }

    /// `Map.set`: a new key goes last, a known key keeps its place.
    fn set(&mut self, key: K, value: V) {
        match self.index.get(&key) {
            Some(&i) => self.values[i] = value,
            None => {
                self.index.insert(key, self.values.len());
                self.values.push(value);
            }
        }
    }
}

type ReachedMap = Ordered<i64, Reached>;
type TestMap = Ordered<String, CoveringTest>;

/// A name resolved to one symbol, or the miss.
enum Resolved {
    Row(SymbolRow),
    Miss(NameMiss),
}

/// `resolveName`: a file by its path, else the symbols of that name, in `path` when given; `path#Name`
/// names the file too. Several matches are a miss with the candidates; none, with the nearest names.
fn resolve_name(
    db: &Connection,
    layer: &str,
    name: &str,
    path: Option<&str>,
) -> rusqlite::Result<Resolved> {
    let find::Asked {
        name: trimmed,
        file,
        ..
    } = find::asked(db, layer, name, path)?;
    if (file.is_none() || file == Some(trimmed))
        && let Some(module) = module_of(db, layer, trimmed)?
    {
        return Ok(Resolved::Row(module));
    }
    let mut rows = symbol_rows_named(db, layer, trimmed, file)?;
    if rows.len() == 1 {
        return Ok(Resolved::Row(rows.remove(0)));
    }
    if rows.len() > 1 {
        return Ok(Resolved::Miss(NameMiss {
            name: name.to_string(),
            candidates: Some(rows.iter().map(|row| Node::of_row(row).shown()).collect()),
            nearest: None,
        }));
    }
    let nearest: Vec<crate::NearName> = near::nearest_names(db, layer, trimmed, None)?
        .into_iter()
        .map(|near| crate::NearName {
            qualified_name: near.qualified_name,
            kind: near.kind,
            path: near.path,
        })
        .collect();
    Ok(Resolved::Miss(NameMiss {
        name: name.to_string(),
        candidates: None,
        nearest: (!nearest.is_empty()).then_some(nearest),
    }))
}

/// The symbols a walk starts from.
struct Seeds {
    ids: Vec<i64>,
    set: HashSet<i64>,
    /// Whether they are a class with what it contains.
    class: bool,
    /// The file's own node, when a file is asked about.
    file: Option<i64>,
}

impl Seeds {
    fn new(ids: Vec<i64>, class: bool) -> Seeds {
        Seeds {
            set: ids.iter().copied().collect(),
            ids,
            class,
            file: None,
        }
    }

    fn contains(&self, id: i64) -> bool {
        self.set.contains(&id)
    }

    /// Whether the reference is made by a seed that may still be a covering test: in a class, a test
    /// method that calls a helper of its own class covers it, as it does when the helper is asked
    /// about alone. A file's own symbols, and a symbol's reference to itself, never are.
    fn may_test(&self, source: i64, target: i64) -> bool {
        self.class && source != target && self.contains(source)
    }
}

/// `seedsOf`: the symbol itself, a class with every symbol it contains, a settings key with every key
/// below it, or every symbol of a file with the file's own node.
fn seeds_of(db: &Connection, layer: &str, row: &SymbolRow) -> rusqlite::Result<Seeds> {
    if [TYPE_KIND, SETTING_KIND].contains(&row.kind.as_str()) {
        let mut ids = vec![row.id];
        ids.extend(contained_in(db, row.id)?);
        return Ok(Seeds::new(ids, row.kind == TYPE_KIND));
    }
    if row.kind != FILE_KIND {
        return Ok(Seeds::new(vec![row.id], false));
    }
    let ids = db
        .prepare_cached("SELECT id FROM symbols WHERE layer = ? AND path = ?")?
        .query_map(params![layer, row.path], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Seeds {
        file: Some(row.id),
        ..Seeds::new(ids, false)
    })
}

const EDGE_COLUMNS: &str = "s.id, s.qualified_name AS qualifiedName, s.kind, s.path, s.start_line AS line, e.line AS callLine, e.dst_id AS target, e.kind AS edgeKind";

fn edge_of(row: &rusqlite::Row, may: bool) -> rusqlite::Result<Edge> {
    Ok(Edge {
        source: Node {
            id: row.get(0)?,
            qualified_name: row.get(1)?,
            kind: row.get(2)?,
            path: row.get(3)?,
            line: row.get(4)?,
        },
        call_line: row.get(5)?,
        target: row.get(6)?,
        candidates: if may { Some(row.get(8)?) } else { None },
        may,
        kind: row.get(7)?,
        may_copy: !may && row.get(8)?,
    })
}

/// The hop `edge` makes when it reads a variable that holds a function, named by the variable and
/// the reader, as "held in MACHINE_CHECKS, referenced by runChecks"; none for any other edge.
fn holder_hop(
    db: &Connection,
    edge: &Edge,
    reached: &ReachedMap,
) -> rusqlite::Result<Option<String>> {
    if edge.kind != VALUE_REFERENCE {
        return Ok(None);
    }
    let held_in: Option<(String, String)> = match reached.get(&edge.target) {
        Some(node) => Some((
            node.edge.source.qualified_name.clone(),
            node.edge.source.kind.clone(),
        )),
        None => db
            .prepare_cached("SELECT qualified_name, kind FROM symbols WHERE id = ?")?
            .query_row(params![edge.target], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?,
    };
    Ok(held_in
        .filter(|(_, kind)| HOLDER_KINDS.contains(&kind.as_str()))
        .map(|(name, _)| {
            format!(
                "held in {name}, referenced by {}",
                edge.source.qualified_name
            )
        }))
}

/// The hop of `edge` itself, else the first hop on the way to the symbol it reaches.
fn held_on_way(
    db: &Connection,
    edge: &Edge,
    reached: &ReachedMap,
) -> rusqlite::Result<Option<String>> {
    Ok(holder_hop(db, edge, reached)?
        .or_else(|| reached.get(&edge.target).and_then(|node| node.held.clone())))
}

/// The hop `edge` makes when it runs a script or reads a file as text, as "seed runs src/seed.ts";
/// none for any other edge.
fn file_hop(
    db: &Connection,
    edge: &Edge,
    reached: &ReachedMap,
) -> rusqlite::Result<Option<String>> {
    let (verb, rest) = match edge.kind.as_str() {
        RUN_EDGE => ("runs", ""),
        FILE_READ_EDGE => ("reads", " as text"),
        _ => return Ok(None),
    };
    let name = &edge.source.qualified_name;
    let file = reaches_of(db, edge.target, reached)?.path;
    Ok(Some(format!("{name} {verb} {file}{rest}")))
}

/// The run or read `edge` itself makes, else the last run on the way to the symbol it reaches.
fn through_on_way(
    db: &Connection,
    edge: &Edge,
    reached: &ReachedMap,
) -> rusqlite::Result<Option<String>> {
    Ok(file_hop(db, edge, reached)?.or_else(|| {
        reached
            .get(&edge.target)
            .and_then(|node| node.through.clone())
    }))
}

/// The scripts of production code that something runs among the files that import the symbols
/// `ids`: running one loads what it imports.
fn run_importers(db: &Connection, ids: &[i64]) -> rusqlite::Result<Vec<i64>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    db.prepare_cached(&format!(
        "SELECT DISTINCT s.id FROM edges e
          JOIN symbols s ON s.id = e.src_id
          JOIN files f ON f.layer = s.layer AND f.path = s.path
          WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind = 'imports'
            AND s.kind = '{FILE_KIND}' AND f.lane <> 'test'
            AND EXISTS (SELECT 1 FROM edges r WHERE r.dst_id = s.id AND r.kind = '{RUN_EDGE}')
          ORDER BY s.path"
    ))?
    .query_map(params![json_ids(ids)], |row| row.get(0))?
    .collect()
}

/// `mustEdgesInto`: the must edges of `kinds` into the symbols `ids`; with the call kinds, a
/// constructor's hold the constructions that are proven to run it (`constructors::run_by`), after the rest.
fn must_edges_into(db: &Connection, ids: &[i64], kinds: &[&str]) -> rusqlite::Result<Vec<Edge>> {
    let mut edges = stored_edges_into(db, ids, kinds, "TRUE")?;
    if kinds.contains(&IMPACT_EDGES[0]) {
        let mut into = constructions(db, &constructors::run_by(db, ids)?)?;
        into.retain(|(_, of)| *of == 1);
        edges.extend(into.into_iter().map(|(edge, _)| edge));
    }
    Ok(edges)
}

fn stored_edges_into(
    db: &Connection,
    ids: &[i64],
    kinds: &[&str],
    only: &str,
) -> rusqlite::Result<Vec<Edge>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT DISTINCT {EDGE_COLUMNS}, {MAY_COPY} FROM edges e {NAMED_SOURCE}
        WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN ({}) AND {only} ORDER BY s.path, e.line, s.qualified_name, e.kind",
        placeholders(kinds.len())
    );
    let values: Vec<Value> = std::iter::once(Value::Text(json_ids(ids)))
        .chain(kinds.iter().map(|kind| text(kind)))
        .collect();
    db.prepare_cached(&sql)?
        .query_map(params_from_iter(values), |row| edge_of(row, false))?
        .collect()
}

/// The constructions of the classes of `runs`, each as an edge into a constructor it runs or may
/// run, with how many constructors it is one of.
fn constructions(db: &Connection, runs: &[Run]) -> rusqlite::Result<Vec<(Edge, i64)>> {
    let runs = constructors::by_class(runs);
    let classes: Vec<i64> = runs.keys().copied().collect();
    let edges = stored_edges_into(db, &classes, &IMPACT_EDGES, CONSTRUCTION)?;
    Ok(into_constructors(&edges, &runs))
}

fn into_constructors(edges: &[Edge], runs: &HashMap<i64, Vec<Run>>) -> Vec<(Edge, i64)> {
    let into = |edge: &Edge, run: &Run| {
        let target = run.constructor;
        let edge = Edge {
            target,
            ..edge.clone()
        };
        let of = run.one_of(edge.may_copy);
        (edge, of)
    };
    edges
        .iter()
        .flat_map(|edge| runs[&edge.target].iter().map(move |run| into(edge, run)))
        .collect()
}

/// `mayEdgesInto`: the may edges of the call kinds into the symbols `ids`, with their candidates; a
/// constructor's hold the constructions that may run it, as one of its class's several or by a may edge.
fn may_edges_into(db: &Connection, layer: &str, ids: &[i64]) -> rusqlite::Result<Vec<Edge>> {
    let mut edges = stored_may_edges_into(db, layer, ids, "TRUE")?;
    let runs = constructors::run_by(db, ids)?;
    if runs.is_empty() {
        return Ok(edges);
    }
    let possible = |(edge, of): (Edge, i64)| Edge {
        may: true,
        candidates: Some(edge.candidates.unwrap_or(1) * of),
        ..edge
    };
    let mut several = constructions(db, &runs)?;
    several.retain(|(_, of)| *of > 1);
    edges.extend(several.into_iter().map(possible));
    let runs = constructors::by_class(&runs);
    let classes: Vec<i64> = runs.keys().copied().collect();
    let into_classes = stored_may_edges_into(db, layer, &classes, MAY_CONSTRUCTION)?;
    edges.extend(
        into_constructors(&into_classes, &runs)
            .into_iter()
            .map(possible),
    );
    Ok(edges)
}

fn stored_may_edges_into(
    db: &Connection,
    layer: &str,
    ids: &[i64],
    only: &str,
) -> rusqlite::Result<Vec<Edge>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT DISTINCT {EDGE_COLUMNS}, e.candidates FROM may_edges e {NAMED_SOURCE}
        WHERE e.layer = ? AND e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN ({}) AND {only} ORDER BY s.path, e.line, s.qualified_name",
        placeholders(IMPACT_EDGES.len())
    );
    let values: Vec<Value> = [text(layer), Value::Text(json_ids(ids))]
        .into_iter()
        .chain(IMPACT_EDGES.iter().map(|kind| text(kind)))
        .collect();
    db.prepare_cached(&sql)?
        .query_map(params_from_iter(values), |row| edge_of(row, true))?
        .collect()
}

/// The name of the test a node of test code is: its file, or `path#Name` for a symbol that is a test in a production file.
pub(crate) fn test_name(verdict: TestCode, path: &str, qualified_name: &str) -> String {
    match verdict {
        TestCode::File => path.to_string(),
        TestCode::Symbol => format!("{path}#{qualified_name}"),
    }
}

/// `reachesOf`: the symbol `id` as a walk reached it, else as the graph names it.
fn reaches_of(db: &Connection, id: i64, reached: &ReachedMap) -> rusqlite::Result<Reaches> {
    if let Some(node) = reached.get(&id) {
        return Ok(Reaches {
            qualified_name: node.edge.source.qualified_name.clone(),
            path: node.edge.source.path.clone(),
        });
    }
    db.prepare_cached("SELECT qualified_name AS qualifiedName, path FROM symbols WHERE id = ?")?
        .query_row(params![id], |row| {
            Ok(Reaches {
                qualified_name: row.get(0)?,
                path: row.get(1)?,
            })
        })
}

/// What each source of `edges` does with each target it uses as data, as "reads and writes".
fn data_verbs(edges: &[Edge]) -> HashMap<(i64, i64), &'static str> {
    let mut verbs = HashMap::new();
    for edge in edges.iter().filter(|edge| is_data_use(&edge.kind)) {
        let verb = if DATA_WRITE_EDGES.contains(&edge.kind.as_str()) {
            "writes"
        } else {
            "reads"
        };
        verbs
            .entry((edge.source.id, edge.target))
            .and_modify(|known| {
                if *known != verb {
                    *known = "reads and writes";
                }
            })
            .or_insert(verb);
    }
    verbs
}

struct Walk {
    reached: ReachedMap,
    tests: TestMap,
    /// The scripts something runs that import a symbol of the walk, each at its least depth. One is
    /// a caller only when it is in `reached` too.
    loaders: Ordered<i64, i64>,
}

/// `walkCallers`: from `seeds` to their callers a level at a time, each symbol once at its least
/// depth; with `may`, over may edges too; test code is a covering test, not walked through. What
/// runs a script is reached from what the script calls, and from what it only imports. The first
/// level holds the code that reads or writes a seed too, by that use only when it calls no seed.
fn walk_callers(
    db: &Connection,
    layer: &str,
    seeds: &Seeds,
    max_depth: Option<f64>,
    may: bool,
    judge: &mut TestJudge,
) -> rusqlite::Result<Walk> {
    let mut reached = ReachedMap::default();
    let mut tests = TestMap::default();
    let mut loaders: Ordered<i64, i64> = Ordered::default();
    let mut seen: HashSet<i64> = seeds.set.clone();
    let mut frontier = seeds.ids.clone();
    let mut loading: Vec<i64> = Vec::new();
    let mut depth: i64 = 0;
    while !(frontier.is_empty() && loading.is_empty())
        && max_depth.is_none_or(|max| (depth as f64) < max)
    {
        depth += 1;
        let mut edges = if depth == 1 {
            must_edges_into(db, &frontier, &with_data_uses(&WALK_EDGES))?
        } else {
            must_edges_into(db, &frontier, &WALK_EDGES)?
        };
        edges.sort_by_key(|edge| is_data_use(&edge.kind));
        let verbs = data_verbs(&edges);
        edges.extend(must_edges_into(db, &loading, &[RUN_EDGE])?);
        loading = run_importers(db, &frontier)?;
        loading.retain(|id| !seen.contains(id) && !loaders.contains(id));
        for id in &loading {
            loaders.set(*id, depth);
        }
        if may {
            edges.extend(may_edges_into(db, layer, &frontier)?);
        }
        let fresh: Vec<Edge> = edges
            .into_iter()
            .filter(|edge| {
                seen.insert(edge.source.id) || seeds.may_test(edge.source.id, edge.target)
            })
            .collect();
        let sources: Vec<Judged> = fresh.iter().map(|edge| edge.source.judged()).collect();
        let verdicts = judge.verdicts(db, layer, &sources)?;
        frontier = Vec::new();
        for (edge, verdict) in fresh.into_iter().zip(verdicts) {
            match verdict {
                // Production code inside what is asked about is no caller of it.
                None if seeds.contains(edge.source.id) => {}
                None => {
                    frontier.push(edge.source.id);
                    let via = edge.target;
                    let hop = holder_hop(db, &edge, &reached)?;
                    let held = held_on_way(db, &edge, &reached)?;
                    let run = file_hop(db, &edge, &reached)?;
                    let through = through_on_way(db, &edge, &reached)?;
                    let data = is_data_use(&edge.kind).then(|| verbs[&(edge.source.id, via)]);
                    reached.set(
                        edge.source.id,
                        Reached {
                            edge,
                            depth,
                            via,
                            hop,
                            held,
                            run,
                            through,
                            data,
                            type_used: None,
                        },
                    );
                }
                Some(verdict) => {
                    let test = test_name(verdict, &edge.source.path, &edge.source.qualified_name);
                    if !tests.contains(&test) {
                        let reaches = reaches_of(db, edge.target, &reached)?;
                        let held = held_on_way(db, &edge, &reached)?;
                        let through = through_on_way(db, &edge, &reached)?;
                        tests.set(
                            test.clone(),
                            CoveringTest {
                                test,
                                reaches,
                                depth,
                                held,
                                through,
                            },
                        );
                    }
                }
            }
        }
    }
    Ok(Walk {
        reached,
        tests,
        loaders,
    })
}

/// `addCoveringTests`: adds to `walk` the tests that reach `ids` by a reference of `kinds`, each one level past the symbol it reaches; a test already found keeps its least depth.
fn add_covering_tests(
    db: &Connection,
    layer: &str,
    seeds: &Seeds,
    (ids, kinds): (&[i64], &[&str]),
    depth_of: impl Fn(i64) -> i64,
    walk: &mut Walk,
    judge: &mut TestJudge,
) -> rusqlite::Result<()> {
    let own: HashSet<i64> = ids.iter().copied().collect();
    let refs: Vec<Edge> = must_edges_into(db, ids, kinds)?
        .into_iter()
        .filter(|r| !own.contains(&r.source.id) || seeds.may_test(r.source.id, r.target))
        .collect();
    let sources: Vec<Judged> = refs.iter().map(|r| r.source.judged()).collect();
    let verdicts = judge.verdicts(db, layer, &sources)?;
    for (r, verdict) in refs.iter().zip(verdicts) {
        let Some(verdict) = verdict else { continue };
        let test = test_name(verdict, &r.source.path, &r.source.qualified_name);
        let depth = depth_of(r.target) + 1;
        if walk
            .tests
            .get(&test)
            .is_none_or(|known| depth < known.depth)
        {
            let reaches = reaches_of(db, r.target, &walk.reached)?;
            let held = held_on_way(db, r, &walk.reached)?;
            let through = through_on_way(db, r, &walk.reached)?;
            walk.tests.set(
                test.clone(),
                CoveringTest {
                    test,
                    reaches,
                    depth,
                    held,
                    through,
                },
            );
        }
    }
    Ok(())
}

/// Adds to `walk` the tests of `ids`, the callers it reached at `depths` with what is asked about;
/// the tests that run a script it found loading them; the readers of the file asked about; and the
/// tests that run a test script found so far.
fn add_tests(
    db: &Connection,
    layer: &str,
    seeds: &Seeds,
    ids: &[i64],
    max_depth: Option<f64>,
    walk: &mut Walk,
    judge: &mut TestJudge,
) -> rusqlite::Result<()> {
    let depths: HashMap<i64, i64> = walk
        .reached
        .values
        .iter()
        .map(|r| (r.edge.source.id, r.depth))
        .collect();
    let depth_of = |id: i64| depths.get(&id).copied().unwrap_or(0);
    add_covering_tests(
        db,
        layer,
        seeds,
        (ids, &test_edges()),
        depth_of,
        walk,
        judge,
    )?;
    let loaded: HashMap<i64, i64> = walk
        .loaders
        .index
        .iter()
        .map(|(id, at)| (*id, walk.loaders.values[*at]))
        .collect();
    let mut loaders: Vec<i64> = loaded.keys().copied().collect();
    loaders.sort_unstable();
    let runs = (loaders.as_slice(), &[RUN_EDGE][..]);
    add_covering_tests(db, layer, seeds, runs, |id| loaded[&id], walk, judge)?;
    if let Some(file) = seeds.file {
        let reads = (&[file][..], &[FILE_READ_EDGE][..]);
        add_covering_tests(db, layer, seeds, reads, |_| 0, walk, judge)?;
    }
    let mut asked: Vec<String> = walk.tests.values.iter().map(|t| t.test.clone()).collect();
    while !asked.is_empty() {
        let mut next = Vec::new();
        for run in test_script_runs(db, layer, &asked, judge)? {
            let depth = match walk.tests.get(&run.script) {
                Some(script) if max_depth.is_none_or(|max| script.depth as f64 <= max) => {
                    script.depth + 1
                }
                _ => continue,
            };
            if walk
                .tests
                .get(&run.test)
                .is_some_and(|known| known.depth <= depth)
            {
                continue;
            }
            let test = CoveringTest {
                test: run.test.clone(),
                reaches: reaches_of(db, run.edge.target, &walk.reached)?,
                depth,
                held: None,
                through: file_hop(db, &run.edge, &walk.reached)?,
            };
            walk.tests.set(run.test.clone(), test);
            next.push(run.test);
        }
        asked = next;
    }
    Ok(())
}

/// A run of a test file as a script by other test code.
struct TestScriptRun {
    script: String,
    test: String,
    edge: Edge,
}

/// The runs of the test files among `tests`, each a file's path or `path#Name`, by other test code.
fn test_script_runs(
    db: &Connection,
    layer: &str,
    tests: &[String],
    judge: &mut TestJudge,
) -> rusqlite::Result<Vec<TestScriptRun>> {
    let paths = serde_json::to_string(tests)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    let files: HashMap<i64, String> = db
        .prepare_cached(&format!(
            "SELECT id, path FROM symbols WHERE layer = ? AND path IN (SELECT value FROM json_each(?)) AND kind = '{FILE_KIND}'"
        ))?
        .query_map(params![layer, paths], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut ids: Vec<i64> = files.keys().copied().collect();
    ids.sort_unstable();
    let edges = must_edges_into(db, &ids, &[RUN_EDGE])?;
    let sources: Vec<Judged> = edges.iter().map(|edge| edge.source.judged()).collect();
    let verdicts = judge.verdicts(db, layer, &sources)?;
    Ok(edges
        .into_iter()
        .zip(verdicts)
        .filter_map(|(edge, verdict)| {
            Some(TestScriptRun {
                script: files[&edge.target].clone(),
                test: test_name(verdict?, &edge.source.path, &edge.source.qualified_name),
                edge,
            })
        })
        .collect())
}

/// `byDepth` on reached callers: by depth, then path and qualified name as `localeCompare` orders them.
fn by_depth(a: &Reached, b: &Reached) -> Ordering {
    a.depth
        .cmp(&b.depth)
        .then_with(|| locale_compare(&a.edge.source.path, &b.edge.source.path))
        .then_with(|| locale_compare(&a.edge.source.qualified_name, &b.edge.source.qualified_name))
}

/// `sortedTests`: by depth, then by test as `localeCompare` orders them.
fn sorted_tests(tests: &TestMap) -> Vec<CoveringTest> {
    let mut sorted = tests.values.clone();
    sorted.sort_by(|a, b| {
        a.depth
            .cmp(&b.depth)
            .then_with(|| locale_compare(&a.test, &b.test))
    });
    sorted
}

/// `callerRow`.
fn caller_row(
    db: &Connection,
    node: &Reached,
    reached: &ReachedMap,
) -> rusqlite::Result<ImpactCaller> {
    let source = &node.edge.source;
    let calls = reaches_of(db, node.via, reached)?.qualified_name;
    let type_use = match node.type_used {
        Some(id) => {
            let used = reaches_of(db, id, reached)?.qualified_name;
            Some(format!("{} uses {used} as a type", source.qualified_name))
        }
        None => None,
    };
    let data_use = node
        .data
        .map(|verb| format!("{} {verb} {calls}", source.qualified_name));
    Ok(ImpactCaller {
        qualified_name: source.qualified_name.clone(),
        kind: source.kind.clone(),
        path: source.path.clone(),
        line: source.line,
        depth: node.depth,
        calls,
        call_line: node.edge.call_line,
        held: node.hop.clone(),
        through: node.run.clone(),
        type_use,
        data_use,
    })
}

/// Adds to `callers` the production code that names a seed in a type, one step from it, unless it
/// calls a seed as well; a caller that is one by its use of data gets the type it names. The walk does
/// not go on from there and no test comes by it: a use of a type runs nothing.
fn add_type_users(
    db: &Connection,
    layer: &str,
    seeds: &Seeds,
    callers: &mut Vec<Reached>,
) -> rusqlite::Result<()> {
    let mut seen: HashSet<i64> = seeds.set.clone();
    seen.extend(
        callers
            .iter()
            .filter(|c| c.depth == 1)
            .map(|c| c.edge.source.id),
    );
    let uses = must_edges_into(db, &seeds.ids, &[TYPE_USE_EDGE])?;
    let mut named: HashMap<i64, i64> = HashMap::new();
    for edge in &uses {
        named.entry(edge.source.id).or_insert(edge.target);
    }
    for caller in callers.iter_mut().filter(|c| c.data.is_some()) {
        caller.type_used = named.get(&caller.edge.source.id).copied();
    }
    let users: Vec<Edge> = uses
        .into_iter()
        .filter(|edge| seen.insert(edge.source.id))
        .collect();
    let sources: Vec<Judged> = users.iter().map(|edge| edge.source.judged()).collect();
    let verdicts = TestJudge::new(db)?.verdicts(db, layer, &sources)?;
    let users: Vec<Reached> = users
        .into_iter()
        .zip(verdicts)
        .filter(|(_, test)| test.is_none())
        .map(|(edge, _)| Reached {
            depth: 1,
            via: edge.target,
            type_used: Some(edge.target),
            edge,
            hop: None,
            held: None,
            run: None,
            through: None,
            data: None,
        })
        .collect();
    let ids: HashSet<i64> = users.iter().map(|user| user.edge.source.id).collect();
    callers.retain(|c| !ids.contains(&c.edge.source.id));
    callers.extend(users);
    callers.sort_by(by_depth);
    Ok(())
}

/// The may half of `impactOf`: the walk over must and may edges, the callers it reached only
/// through may edges, sorted, and their tests not among the must ones.
struct MayImpact {
    mixed: Walk,
    may_only: Vec<Reached>,
    may_tests: TestMap,
}

/// `impactOf`.
struct ImpactOf {
    must: Walk,
    callers: Vec<Reached>,
    may: Option<MayImpact>,
}

/// `impactOf`: the must callers of `seeds` (a symbol, or a class's or a file's as `seeds_of` gives
/// them) and the tests covering it or any of them; with `may`, the possible callers and their tests apart.
fn impact_of(
    db: &Connection,
    layer: &str,
    seeds: &Seeds,
    max_depth: Option<f64>,
    may: bool,
) -> rusqlite::Result<ImpactOf> {
    let mut judge = TestJudge::new(db)?;
    let mut must = walk_callers(db, layer, seeds, max_depth, false, &mut judge)?;
    let must_ids: Vec<i64> = seeds
        .ids
        .iter()
        .copied()
        .chain(must.reached.values.iter().map(|r| r.edge.source.id))
        .collect();
    add_tests(
        db, layer, seeds, &must_ids, max_depth, &mut must, &mut judge,
    )?;
    let mut callers = must.reached.values.clone();
    callers.sort_by(by_depth);
    if !may {
        return Ok(ImpactOf {
            must,
            callers,
            may: None,
        });
    }
    let mut mixed = walk_callers(db, layer, seeds, max_depth, true, &mut judge)?;
    let mut may_only: Vec<Reached> = mixed
        .reached
        .values
        .iter()
        .filter(|node| !must.reached.contains(&node.edge.source.id))
        .cloned()
        .collect();
    may_only.sort_by(by_depth);
    let may_ids: Vec<i64> = may_only.iter().map(|n| n.edge.source.id).collect();
    add_tests(
        db, layer, seeds, &may_ids, max_depth, &mut mixed, &mut judge,
    )?;
    let mut may_tests = TestMap::default();
    for test in &mixed.tests.values {
        if !must.tests.contains(&test.test) {
            may_tests.set(test.test.clone(), test.clone());
        }
    }
    Ok(ImpactOf {
        must,
        callers,
        may: Some(MayImpact {
            mixed,
            may_only,
            may_tests,
        }),
    })
}

/// `relativeStart` of `Array.prototype.slice`: an index as JavaScript clamps it into `0..=len`.
fn js_slice_index(value: f64, len: usize) -> usize {
    let len = len as f64;
    let relative = if value.is_nan() { 0.0 } else { value.trunc() };
    let index = if relative < 0.0 {
        (len + relative).max(0.0)
    } else {
        relative.min(len)
    };
    index as usize
}

/// `Math.max(0, value)`.
fn js_max_zero(value: f64) -> f64 {
    if value.is_nan() {
        f64::NAN
    } else if value > 0.0 {
        value
    } else {
        0.0
    }
}

/// `page`: `rows.slice(offset, offset + limit)` and how many rows are past the page.
pub(crate) fn page<T>(rows: &[T], offset: f64, limit: f64) -> (&[T], f64) {
    let start = js_slice_index(offset, rows.len());
    let end = js_slice_index(offset + limit, rows.len());
    let shown = if end > start { &rows[start..end] } else { &[] };
    (shown, js_max_zero(rows.len() as f64 - offset - limit))
}

/// `impact(db, layer, name, options)`: the callers of a symbol (of each symbol of a file, of a class
/// and each symbol it contains, of a settings key and each key below it) at every depth over must
/// edges, with the code that reads or writes it as data and the code that names it in a type,
/// a page of them, and the same page of the tests that cover the symbol or a caller; with `include_possible`, the callers reached only through may edges apart,
/// labelled, with their own tests; with `unreachable`, what the symbol's removal leaves without a user.
pub fn impact(
    db: &Connection,
    layer: &str,
    name: &str,
    options: &ImpactOptions,
) -> Result<ImpactAnswer, DeadCodeError> {
    let row = match resolve_name(db, layer, name, options.path.as_deref())? {
        Resolved::Row(row) => row,
        Resolved::Miss(miss) => return Ok(Either::B(ImpactMiss { symbol: Null, miss })),
    };
    let limit = options.limit.unwrap_or(IMPACT_LIMIT);
    let offset = options.offset.unwrap_or(0.0);
    let seeds = seeds_of(db, layer, &row)?;
    let may = options.include_possible.unwrap_or(false);
    let mut found = impact_of(db, layer, &seeds, options.max_depth, may)?;
    if options.max_depth.is_none_or(|max| max >= 1.0) {
        add_type_users(db, layer, &seeds, &mut found.callers)?;
    }
    if let Some(may) = &mut found.may {
        let proven: HashSet<i64> = found.callers.iter().map(|c| c.edge.source.id).collect();
        may.may_only.retain(|c| !proven.contains(&c.edge.source.id));
    }
    let (callers, more) = page(&found.callers, offset, limit);
    let tests = sorted_tests(&found.must.tests);
    let (shown_tests, test_more) = page(&tests, offset, limit);
    let mut answer = ImpactFound {
        symbol: Node::of_row(&row).shown(),
        depth: options.max_depth.map_or(Either::B(Null), Either::A),
        callers: callers
            .iter()
            .map(|node| caller_row(db, node, &found.must.reached))
            .collect::<rusqlite::Result<_>>()?,
        total: i64::try_from(found.callers.len()).unwrap_or(i64::MAX),
        offset,
        limit,
        more,
        tests: shown_tests.to_vec(),
        test_total: i64::try_from(tests.len()).unwrap_or(i64::MAX),
        test_more,
        possible_callers: None,
        possible_total: None,
        possible_more: None,
        possible_tests: None,
        possible_test_total: None,
        possible_test_more: None,
        unreachable: None,
    };
    if options.unreachable.unwrap_or(false) {
        let found = unreachable(db, layer, &row)?;
        answer.unreachable = Some(UnreachablePage::of(&found, offset, limit));
    }
    let Some(may) = found.may else {
        return Ok(Either::A(answer));
    };
    let (may_callers, may_more) = page(&may.may_only, offset, limit);
    answer.possible_callers = Some(
        may_callers
            .iter()
            .map(|node| {
                let row = caller_row(db, node, &may.mixed.reached)?;
                let label = match (node.edge.may, node.edge.candidates) {
                    (true, Some(candidates)) => format!("possible, 1 of {candidates}"),
                    _ => "possible".to_string(),
                };
                Ok(MayImpactCaller {
                    qualified_name: row.qualified_name,
                    kind: row.kind,
                    path: row.path,
                    line: row.line,
                    depth: row.depth,
                    calls: row.calls,
                    call_line: row.call_line,
                    through: row.through,
                    label,
                })
            })
            .collect::<rusqlite::Result<_>>()?,
    );
    answer.possible_total = Some(i64::try_from(may.may_only.len()).unwrap_or(i64::MAX));
    answer.possible_more = Some(may_more);
    let may_tests = sorted_tests(&may.may_tests);
    let (shown_tests, may_test_more) = page(&may_tests, offset, limit);
    answer.possible_tests = Some(shown_tests.to_vec());
    answer.possible_test_total = Some(i64::try_from(may_tests.len()).unwrap_or(i64::MAX));
    answer.possible_test_more = Some(may_test_more);
    Ok(Either::A(answer))
}

/// The test files that hold a load whose path cannot be known, or start a process whose arguments
/// cannot; None when there are none.
pub(crate) fn not_followed(db: &Connection, layer: &str) -> rusqlite::Result<Option<NotFollowed>> {
    let mut files = db
        .prepare_cached(
            // From the test files on, so that a card reads their imports alone.
            "SELECT s.path, min(e.line) FROM files f
              CROSS JOIN symbols s ON s.layer = f.layer AND s.path = f.path AND s.kind = 'file'
              CROSS JOIN edges e ON e.src_id = s.id
              WHERE f.layer = ? AND f.lane = 'test' AND e.kind IN ('imports', 'runs') AND e.hint = ?
              GROUP BY s.path ORDER BY s.path",
        )?
        .query_map([layer, UNKNOWN_PATH], |row| {
            Ok(NotFollowedFile {
                path: row.get(0)?,
                line: row.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let more = files.len().saturating_sub(NOT_FOLLOWED_MAX);
    files.truncate(NOT_FOLLOWED_MAX);
    Ok((!files.is_empty()).then(|| NotFollowed {
        files,
        more: i64::try_from(more).unwrap_or(i64::MAX),
    }))
}

/// Adds each test of `found` to `tests`, for the symbol `node`, unless it is there at no more depth.
fn add_symbol_tests(tests: &mut Ordered<String, SymbolTest>, found: &TestMap, node: &ImpactNode) {
    for test in sorted_tests(found) {
        if tests
            .get(&test.test)
            .is_none_or(|known| test.depth < known.depth)
        {
            tests.set(
                test.test.clone(),
                SymbolTest {
                    test: test.test,
                    reaches: test.reaches,
                    depth: test.depth,
                    symbol: node.qualified_name.clone(),
                    held: test.held,
                    through: test.through,
                },
            );
        }
    }
}

/// `testsFor(db, layer, names)`: the tests covering each named symbol directly or through its
/// callers, once each at its least depth, with the symbol asked about; the names that resolved to
/// no single symbol as misses; apart, the tests only a possible use leads to, the first `limit` of
/// them (`IMPACT_LIMIT` when absent); each in the file `path` when given; and, when a symbol has no
/// test, the test files whose loads could not be followed.
pub fn tests_for(
    db: &Connection,
    layer: &str,
    names: &[String],
    path: Option<&str>,
    limit: Option<f64>,
) -> rusqlite::Result<TestsForAnswer> {
    let mut symbols = Vec::new();
    let mut misses = Vec::new();
    let mut tests: Ordered<String, SymbolTest> = Ordered::default();
    let mut possible: Ordered<String, SymbolTest> = Ordered::default();
    let mut untested = false;
    for name in names {
        let row = match resolve_name(db, layer, name, path)? {
            Resolved::Row(row) => row,
            Resolved::Miss(miss) => {
                misses.push(miss);
                continue;
            }
        };
        let node = Node::of_row(&row).shown();
        let found = impact_of(db, layer, &seeds_of(db, layer, &row)?, None, true)?;
        untested |= found.must.tests.values.is_empty();
        add_symbol_tests(&mut tests, &found.must.tests, &node);
        if let Some(may) = &found.may {
            add_symbol_tests(&mut possible, &may.may_tests, &node);
        }
        symbols.push(node);
    }
    // A test that surely reaches one symbol asked about is to be run, whatever else it may reach.
    possible.values.retain(|test| !tests.contains(&test.test));
    let by_depth = |found: Ordered<String, SymbolTest>| {
        let mut tests = found.values;
        tests.sort_by(|a, b| {
            a.depth
                .cmp(&b.depth)
                .then_with(|| locale_compare(&a.test, &b.test))
        });
        tests
    };
    let not_followed = if untested {
        not_followed(db, layer)?
    } else {
        None
    };
    let possible = by_depth(possible);
    let (shown, more) = page(&possible, 0.0, limit.unwrap_or(IMPACT_LIMIT));
    Ok(TestsForAnswer {
        symbols,
        tests: by_depth(tests),
        possible_tests: shown.to_vec(),
        possible_test_more: (more > 0.0).then_some(more),
        misses,
        not_followed,
    })
}

/// The tests `tests_for` gives for `row`, in its order, each with the way to it.
pub(crate) fn tests_of_row(
    db: &Connection,
    layer: &str,
    row: &SymbolRow,
) -> rusqlite::Result<Vec<CoveringTest>> {
    let found = impact_of(db, layer, &seeds_of(db, layer, row)?, None, false)?;
    Ok(sorted_tests(&found.must.tests))
}

/// The tests `tests_for` gives for each of `rows`, a symbol, a class or a file, in its order:
/// by depth, then by name. One walk serves every row.
pub(crate) fn test_names_of_rows(
    db: &Connection,
    layer: &str,
    rows: &[&SymbolRow],
) -> rusqlite::Result<Vec<Vec<String>>> {
    let groups: Vec<Seeds> = rows
        .iter()
        .map(|row| seeds_of(db, layer, row))
        .collect::<rusqlite::Result<_>>()?;
    test_names_of_groups(db, layer, &groups)
}

/// What an edge into a node comes from, in the read `test_names_of_groups` makes.
struct Source {
    id: i64,
    walked: bool,
    data: bool,
    run: bool,
    import: bool,
    read: bool,
}

/// The test code that runs each test file as a script, by the script's path, for the test files among
/// `tests` and those found on the way.
fn script_runs_of<'a>(
    db: &Connection,
    layer: &str,
    tests: impl Iterator<Item = &'a String>,
    judge: &mut TestJudge,
) -> rusqlite::Result<HashMap<String, Vec<String>>> {
    let mut runs: HashMap<String, Vec<String>> = HashMap::new();
    let mut asked: HashSet<String> = tests.cloned().collect();
    let mut frontier: Vec<String> = asked.iter().cloned().collect();
    while !frontier.is_empty() {
        let found = test_script_runs(db, layer, &frontier, judge)?;
        frontier = Vec::new();
        for run in found {
            if asked.insert(run.test.clone()) {
                frontier.push(run.test.clone());
            }
            runs.entry(run.script).or_default().push(run.test);
        }
    }
    Ok(runs)
}

/// For each group of seeds, the tests `impact_of` finds for that group alone, ordered as
/// `sorted_tests` orders them, from one read of the graph around all the groups. A group's tests are
/// the test code with a walked or a test edge into the seeds or a production caller reached from
/// them, or with a use of data into the seeds, each at one more than the least depth of what it reaches; what runs a script is reached from
/// what the script imports too; a reader of a file's text counts for the file alone; and test code
/// that runs a test script is one more past it.
fn test_names_of_groups(
    db: &Connection,
    layer: &str,
    groups: &[Seeds],
) -> rusqlite::Result<Vec<Vec<String>>> {
    let mut judge = TestJudge::new(db)?;
    let mut kinds: Vec<&str> = WALK_EDGES.to_vec();
    kinds.push(FILE_READ_EDGE);
    for kind in test_edges() {
        if !kinds.contains(&kind) {
            kinds.push(kind);
        }
    }
    // Each read node's sources, and each source's test name, if test code.
    let mut sources_of: HashMap<i64, Vec<Source>> = HashMap::new();
    // The scripts of production code that something runs and that import each read node.
    let mut loaders: HashSet<i64> = HashSet::new();
    let mut test_of: HashMap<i64, Option<String>> = HashMap::new();
    let mut read: HashSet<i64> = HashSet::new();
    let mut frontier: Vec<i64> = Vec::new();
    for id in groups.iter().flat_map(|seeds| &seeds.ids) {
        if read.insert(*id) {
            frontier.push(*id);
        }
    }
    // A use of data counts into a seed alone, and the first read holds every group's seeds.
    let mut first = Some(with_data_uses(&kinds));
    while !frontier.is_empty() {
        let edges = must_edges_into(db, &frontier, first.take().as_deref().unwrap_or(&kinds))?;
        let mut fresh: Vec<&Node> = Vec::new();
        let mut fresh_ids: HashSet<i64> = HashSet::new();
        for edge in &edges {
            if !test_of.contains_key(&edge.source.id) && fresh_ids.insert(edge.source.id) {
                fresh.push(&edge.source);
            }
        }
        let sources: Vec<Judged> = fresh.iter().map(|node| node.judged()).collect();
        let verdicts = judge.verdicts(db, layer, &sources)?;
        for (node, verdict) in fresh.iter().zip(verdicts) {
            test_of.insert(
                node.id,
                verdict.map(|verdict| test_name(verdict, &node.path, &node.qualified_name)),
            );
        }
        let loading = run_importers(db, &frontier)?;
        frontier = Vec::new();
        for edge in &edges {
            let walked = WALK_EDGES.contains(&edge.kind.as_str());
            let data = is_data_use(&edge.kind);
            sources_of.entry(edge.target).or_default().push(Source {
                id: edge.source.id,
                walked,
                data,
                run: edge.kind == RUN_EDGE,
                import: edge.kind == "imports",
                read: edge.kind == FILE_READ_EDGE,
            });
            if (walked || data) && test_of[&edge.source.id].is_none() && read.insert(edge.source.id)
            {
                frontier.push(edge.source.id);
            }
        }
        for id in loading {
            loaders.insert(id);
            if read.insert(id) {
                frontier.push(id);
            }
        }
    }
    let script_runs = script_runs_of(db, layer, test_of.values().flatten(), &mut judge)?;
    let no_sources: Vec<Source> = Vec::new();
    let mut answers = Vec::with_capacity(groups.len());
    for seeds in groups {
        // The production callers reached from the group, at their least depth, seeds at 0.
        let mut depth_of: HashMap<i64, i64> = seeds.ids.iter().map(|id| (*id, 0)).collect();
        let mut reached: Vec<i64> = seeds.ids.clone();
        let mut loaded: HashMap<i64, i64> = HashMap::new();
        let mut level = seeds.ids.clone();
        let mut loading: Vec<i64> = Vec::new();
        let mut depth = 0;
        while !(level.is_empty() && loading.is_empty()) {
            depth += 1;
            let mut next = Vec::new();
            let mut next_loading = Vec::new();
            let runs = loading.iter().map(|id| (id, true));
            for (id, only_runs) in level.iter().map(|id| (id, false)).chain(runs) {
                for source in sources_of.get(id).unwrap_or(&no_sources) {
                    if only_runs && !source.run || test_of[&source.id].is_some() {
                        continue;
                    }
                    let walked = source.walked || source.data && seeds.contains(*id);
                    if walked && !depth_of.contains_key(&source.id) {
                        depth_of.insert(source.id, depth);
                        next.push(source.id);
                    } else if source.import
                        && loaders.contains(&source.id)
                        && !depth_of.contains_key(&source.id)
                        && !loaded.contains_key(&source.id)
                    {
                        loaded.insert(source.id, depth);
                        next_loading.push(source.id);
                    }
                }
            }
            reached.extend(&next);
            level = next;
            loading = next_loading;
        }
        let mut tests: HashMap<String, i64> = HashMap::new();
        let called = reached.iter().map(|id| (id, depth_of[id], false));
        let imported = loaded.iter().map(|(id, depth)| (id, *depth, true));
        for (id, depth, only_runs) in called.chain(imported) {
            for source in sources_of.get(id).unwrap_or(&no_sources) {
                let Some(Some(test)) = test_of.get(&source.id) else {
                    continue;
                };
                if only_runs && !source.run
                    || source.read && seeds.file != Some(*id)
                    || source.data && !seeds.contains(*id)
                    || seeds.contains(source.id) && !seeds.may_test(source.id, *id)
                {
                    continue;
                }
                let known = tests.entry(test.clone()).or_insert(depth + 1);
                *known = (*known).min(depth + 1);
            }
        }
        let mut asked: Vec<String> = tests.keys().cloned().collect();
        while let Some(script) = asked.pop() {
            let depth = tests[&script] + 1;
            for test in script_runs.get(&script).into_iter().flatten() {
                if tests.get(test).is_none_or(|known| depth < *known) {
                    tests.insert(test.clone(), depth);
                    asked.push(test.clone());
                }
            }
        }
        let mut tests: Vec<(String, i64)> = tests.into_iter().collect();
        tests.sort_by(|a, b| {
            a.1.cmp(&b.1)
                .then_with(|| locale_compare(&a.0, &b.0))
                .then_with(|| utf16_compare(&a.0, &b.0))
        });
        answers.push(tests.into_iter().map(|(test, _)| test).collect());
    }
    Ok(answers)
}

/// A number as JavaScript writes it in a template string, for the whole and simple numbers a max
/// depth is.
fn js_number_text(value: f64) -> String {
    if value.is_nan() {
        "NaN".to_string()
    } else if value.is_infinite() {
        if value > 0.0 { "Infinity" } else { "-Infinity" }.to_string()
    } else if value == 0.0 {
        "0".to_string()
    } else {
        format!("{value}")
    }
}

fn path_step(node: &Node, call_line: Option<Option<i64>>) -> PathStep {
    let nullable = |line: Option<i64>| line.map_or(Either::B(Null), Either::A);
    PathStep {
        qualified_name: node.qualified_name.clone(),
        kind: node.kind.clone(),
        path: node.path.clone(),
        line: nullable(node.line),
        call_line: call_line.map(nullable),
    }
}

/// `callPaths(db, layer, from, to, maxDepth)`: the call paths over must edges from one symbol to
/// another, both in the file `path` when given, shortest first, at most `max_depth` calls long, at most PATHS_MAX of them; with none, a
/// note says so and gives the cap.
pub fn call_paths(
    db: &Connection,
    layer: &str,
    from_name: &str,
    to_name: &str,
    max_depth: Option<f64>,
    path: Option<&str>,
) -> rusqlite::Result<PathAnswer> {
    let max_depth = max_depth.unwrap_or(PATH_MAX_DEPTH);
    let from = resolve_name(db, layer, from_name, path)?;
    let to = resolve_name(db, layer, to_name, path)?;
    let (from, to) = match (from, to) {
        (Resolved::Row(from), Resolved::Row(to)) => (from, to),
        (from, to) => {
            let mut misses = Vec::new();
            let mut shown = |resolved: Resolved| match resolved {
                Resolved::Row(row) => Either::A(Node::of_row(&row).shown()),
                Resolved::Miss(miss) => {
                    misses.push(miss);
                    Either::B(Null)
                }
            };
            let from = shown(from);
            let to = shown(to);
            return Ok(Either::B(PathMiss { from, to, misses }));
        }
    };
    let start = Node::of_row(&from);
    let goal = Node::of_row(&to);
    // Backward from the goal: how many calls each symbol is from it, and every call edge among those symbols.
    let mut distance: HashMap<i64, i64> = HashMap::from([(goal.id, 0)]);
    let mut nodes: HashMap<i64, Node> =
        HashMap::from([(start.id, start.clone()), (goal.id, goal.clone())]);
    let mut calls: HashMap<i64, HashMap<i64, Option<i64>>> = HashMap::new();
    let mut frontier = vec![goal.id];
    let mut depth: i64 = 1;
    while (depth as f64) <= max_depth && !frontier.is_empty() {
        let mut next = Vec::new();
        for edge in must_edges_into(db, &frontier, &IMPACT_EDGES)? {
            let out = calls.entry(edge.source.id).or_default();
            let replace = match out.get(&edge.target) {
                None => true,
                Some(line) => edge
                    .call_line
                    .is_some_and(|call| line.is_none_or(|line| call < line)),
            };
            if replace {
                out.insert(edge.target, edge.call_line);
            }
            if let std::collections::hash_map::Entry::Vacant(slot) = distance.entry(edge.source.id)
            {
                slot.insert(depth);
                next.push(edge.source.id);
                nodes.insert(edge.source.id, edge.source);
            }
        }
        frontier = next;
        depth += 1;
    }
    let (from_shown, to_shown) = (start.shown(), goal.shown());
    if !distance.contains_key(&start.id) {
        let note = format!(
            "No call path from {} to {} within {} calls; pass a larger max depth to look further.",
            start.qualified_name,
            goal.qualified_name,
            js_number_text(max_depth)
        );
        return Ok(Either::A(PathFound {
            from: from_shown,
            to: to_shown,
            max_depth,
            paths: Vec::new(),
            cut: false,
            note: Some(note),
        }));
    }
    // Forward from the start, a breadth-first search over paths, so the shortest come first; a symbol is used once per path.
    let mut paths: Vec<CallPath> = Vec::new();
    let mut queue: Vec<(Vec<i64>, Vec<Option<i64>>)> = vec![(vec![start.id], Vec::new())];
    let mut cut = false;
    let mut expanded = 0usize;
    let mut at = 0;
    while at < queue.len() {
        let (ids, lines) = &queue[at];
        at += 1;
        let last = ids[ids.len() - 1];
        if last == goal.id {
            if paths.len() == PATHS_MAX {
                cut = true;
                break;
            }
            let steps = ids
                .iter()
                .enumerate()
                .map(|(i, id)| path_step(&nodes[id], (i > 0).then(|| lines[i - 1])))
                .collect();
            paths.push(CallPath {
                length: i64::try_from(lines.len()).unwrap_or(i64::MAX),
                steps,
            });
            continue;
        }
        expanded += 1;
        if expanded > PATH_SEARCH_BUDGET {
            cut = true;
            break;
        }
        let mut outs: Vec<(i64, Option<i64>)> = calls
            .get(&last)
            .map(|out| out.iter().map(|(&t, &l)| (t, l)).collect())
            .unwrap_or_default();
        outs.sort_by(|(a, _), (b, _)| distance[a].cmp(&distance[b]).then(a.cmp(b)));
        let mut pushed = Vec::new();
        for (target, line) in outs {
            if ids.contains(&target)
                || (lines.len() as f64) + 1.0 + (distance[&target] as f64) > max_depth
            {
                continue;
            }
            let mut next_ids = ids.clone();
            next_ids.push(target);
            let mut next_lines = lines.clone();
            next_lines.push(line);
            pushed.push((next_ids, next_lines));
        }
        queue.extend(pushed);
    }
    Ok(Either::A(PathFound {
        from: from_shown,
        to: to_shown,
        max_depth,
        paths,
        cut,
        note: None,
    }))
}

#[cfg(test)]
mod tests {
    use super::{js_max_zero, js_number_text, js_slice_index, page};

    #[test]
    fn slice_indexes_clamp_as_javascript_clamps_them() {
        assert_eq!(js_slice_index(2.0, 5), 2);
        assert_eq!(js_slice_index(9.0, 5), 5);
        assert_eq!(js_slice_index(-2.0, 5), 3);
        assert_eq!(js_slice_index(-9.0, 5), 0);
        assert_eq!(js_slice_index(1.7, 5), 1);
        assert_eq!(js_slice_index(f64::NAN, 5), 0);
        assert_eq!(js_slice_index(f64::INFINITY, 5), 5);
    }

    #[test]
    fn a_page_counts_the_rows_past_it() {
        let rows = [1, 2, 3, 4, 5];
        assert_eq!(page(&rows, 1.0, 2.0), (&rows[1..3], 2.0));
        assert_eq!(page(&rows, 4.0, 50.0), (&rows[4..], 0.0));
        assert_eq!(page(&rows, 9.0, 2.0), (&rows[..0], 0.0));
    }

    #[test]
    fn max_zero_keeps_nan_and_never_gives_negative_zero() {
        assert!(js_max_zero(f64::NAN).is_nan());
        assert!(js_max_zero(-0.0).is_sign_positive());
        assert_eq!(js_max_zero(3.0), 3.0);
    }

    #[test]
    fn numbers_read_as_javascript_writes_them() {
        assert_eq!(js_number_text(8.0), "8");
        assert_eq!(js_number_text(2.5), "2.5");
        assert_eq!(js_number_text(f64::INFINITY), "Infinity");
    }
}
