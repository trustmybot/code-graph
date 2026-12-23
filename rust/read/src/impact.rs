//! The change-sizing reads: the impact of a change, the tests for a symbol and the call paths
//! between two, with the name resolution and every helper they use. The walks follow must edges of
//! the call kinds only; may edges are walked only when asked, and their callers are kept apart.
//! Each object is shaped as the TypeScript one, so a key TypeScript adds only when present is
//! absent otherwise, and a key it sets to null is null.
use crate::areas::{self, Area};
use crate::card::{
    CALL_EDGES, NAMED_SOURCE, TYPE_KIND, TestCode, contained_in, is_test_file, json_ids, module_of,
    placeholders, test_code_of, text,
};
use crate::find::{FILE_KIND, SymbolRow, symbol_rows_named};
use crate::js_order::{Either, Null};
use crate::js_text::{js_trim, locale_compare, utf16_compare};
use crate::near;
use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

/// A name read as a value, not called: an argument, a loop's iterable, an element access's object.
const VALUE_REFERENCE: &str = "references";
/// The edge kinds the walks follow from a symbol to its callers: `IMPACT_EDGES`. A value reference
/// carries the walk from a variable that holds a function on to the code that reads the variable.
const IMPACT_EDGES: [&str; 3] = ["calls", "instantiates", VALUE_REFERENCE];
/// The kinds of a symbol that can hold a function as a value: a table or map of functions.
const HOLDER_KINDS: [&str; 2] = ["global_variable", "field"];
/// The callers one impact page lists when no limit is given: `IMPACT_LIMIT`.
const IMPACT_LIMIT: f64 = 50.0;
/// The longest path, in calls, a path search looks for when no max depth is given: `PATH_MAX_DEPTH`.
const PATH_MAX_DEPTH: f64 = 8.0;
/// The most paths a path answer lists: `PATHS_MAX`.
const PATHS_MAX: usize = 10;
/// The most partial paths a path search extends before it stops: `PATH_SEARCH_BUDGET`.
const PATH_SEARCH_BUDGET: usize = 100_000;

/// The most test files whose load could not be followed an answer names.
const NOT_FOLLOWED_MAX: usize = 20;
/// The hint of an `imports` edge whose module's path cannot be known from the file: `UNKNOWN_PATH` of
/// the extractor's contract.
const UNKNOWN_PATH: &str = "<unknown path>";

/// The edge kinds by which test code reaches a symbol it covers: `TEST_EDGES`.
fn test_edges() -> Vec<&'static str> {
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
}

/// A covering test with the symbol asked about: `CoveringTest & { symbol }`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolTest {
    pub test: String,
    pub reaches: Reaches,
    pub depth: i64,
    pub symbol: String,
    /// When the way from the symbol to the test passes a variable that holds a function: that hop.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub held: Option<String>,
}

/// What `impact` answers for a symbol it found; the may keys only when asked for may callers.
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub may_callers: Option<Vec<MayImpactCaller>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub may_total: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub may_more: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub may_tests: Option<Vec<CoveringTest>>,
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
    pub may: Option<bool>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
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
    pub misses: Vec<NameMiss>,
    /// When a symbol has no test and test files load a module the graph could not follow: those files.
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

    /// `placementText`: `path#QualifiedName`.
    fn placement_text(&self) -> String {
        format!("{}#{}", self.path, self.qualified_name)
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
    let trimmed = js_trim(name);
    let mut trimmed = trimmed.strip_prefix("./").unwrap_or(trimmed);
    let mut file = path;
    if file.is_none()
        && let Some(hash) = trimmed.find('#')
        && hash > 0
        && hash + 1 < trimmed.len()
    {
        file = Some(&trimmed[..hash]);
        trimmed = &trimmed[hash + 1..];
    }
    if (file.is_none() || file == Some(trimmed))
        && let Some(module) = module_of(db, layer, trimmed)?
    {
        return Ok(Resolved::Row(module));
    }
    let mut rows: Vec<SymbolRow> = symbol_rows_named(db, layer, trimmed)?
        .into_iter()
        .filter(|row| file.is_none_or(|file| row.path == file))
        .collect();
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
}

impl Seeds {
    fn new(ids: Vec<i64>, class: bool) -> Seeds {
        Seeds {
            set: ids.iter().copied().collect(),
            ids,
            class,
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

/// `seedsOf`: the symbol itself, a class with every symbol it contains, or every symbol of a file
/// with the file's own node.
fn seeds_of(db: &Connection, layer: &str, row: &SymbolRow) -> rusqlite::Result<Seeds> {
    if row.kind == TYPE_KIND {
        let mut ids = vec![row.id];
        ids.extend(contained_in(db, row.id)?);
        return Ok(Seeds::new(ids, true));
    }
    if row.kind != FILE_KIND {
        return Ok(Seeds::new(vec![row.id], false));
    }
    let ids = db
        .prepare_cached("SELECT id FROM symbols WHERE layer = ? AND path = ?")?
        .query_map(params![layer, row.path], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Seeds::new(ids, false))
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

/// `mustEdgesInto`: the must edges of `kinds` into the symbols `ids`.
fn must_edges_into(db: &Connection, ids: &[i64], kinds: &[&str]) -> rusqlite::Result<Vec<Edge>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT DISTINCT {EDGE_COLUMNS} FROM edges e {NAMED_SOURCE}
        WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN ({}) ORDER BY s.path, e.line, s.qualified_name, e.kind",
        placeholders(kinds.len())
    );
    let values: Vec<Value> = std::iter::once(Value::Text(json_ids(ids)))
        .chain(kinds.iter().map(|kind| text(kind)))
        .collect();
    db.prepare_cached(&sql)?
        .query_map(params_from_iter(values), |row| edge_of(row, false))?
        .collect()
}

/// `mayEdgesInto`: the may edges of the call kinds into the symbols `ids`, with their candidates.
fn may_edges_into(db: &Connection, layer: &str, ids: &[i64]) -> rusqlite::Result<Vec<Edge>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT DISTINCT {EDGE_COLUMNS}, e.candidates FROM may_edges e {NAMED_SOURCE}
        WHERE e.layer = ? AND e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN ({}) ORDER BY s.path, e.line, s.qualified_name",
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

/// `testJudge`: tells test code from production code as the card does, by the file's lane or a
/// symbol's own areas.
struct TestJudge {
    areas: Vec<Area>,
    test_files: HashMap<String, bool>,
}

impl TestJudge {
    fn new(db: &Connection) -> rusqlite::Result<TestJudge> {
        Ok(TestJudge {
            areas: areas::list_areas(db)?,
            test_files: HashMap::new(),
        })
    }

    /// For each node, why it is test code, or none.
    fn verdicts<'a>(
        &mut self,
        db: &Connection,
        layer: &str,
        nodes: impl Iterator<Item = &'a Node>,
    ) -> rusqlite::Result<Vec<Option<TestCode>>> {
        let nodes: Vec<&Node> = nodes.collect();
        let pairs: Vec<(&str, &str)> = nodes
            .iter()
            .map(|n| (n.path.as_str(), n.qualified_name.as_str()))
            .collect();
        let symbol_areas = areas::areas_of_symbols(db, &self.areas, layer, &pairs)?;
        let mut verdicts = Vec::with_capacity(nodes.len());
        for (node, node_areas) in nodes.iter().zip(&symbol_areas) {
            let in_test_file = match self.test_files.get(&node.path) {
                Some(&known) => known,
                None => {
                    let known = is_test_file(db, layer, &node.path)?;
                    self.test_files.insert(node.path.clone(), known);
                    known
                }
            };
            verdicts.push(test_code_of(in_test_file, &node.kind, node_areas));
        }
        Ok(verdicts)
    }
}

/// The name of the test a node of test code is: its file, or `path#Name` for a symbol placed as a test.
fn test_name(verdict: &TestCode, node: &Node) -> String {
    match verdict {
        TestCode::File => node.path.clone(),
        TestCode::Symbol => node.placement_text(),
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

struct Walk {
    reached: ReachedMap,
    tests: TestMap,
}

/// `walkCallers`: from `seeds` to their callers a level at a time, each symbol once at its least
/// depth; with `may`, over may edges too; test code is a covering test, not walked through.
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
    let mut seen: HashSet<i64> = seeds.set.clone();
    let mut frontier = seeds.ids.clone();
    let mut depth: i64 = 0;
    while !frontier.is_empty() && max_depth.is_none_or(|max| (depth as f64) < max) {
        depth += 1;
        let mut edges = must_edges_into(db, &frontier, &IMPACT_EDGES)?;
        if may {
            edges.extend(may_edges_into(db, layer, &frontier)?);
        }
        let fresh: Vec<Edge> = edges
            .into_iter()
            .filter(|edge| {
                seen.insert(edge.source.id) || seeds.may_test(edge.source.id, edge.target)
            })
            .collect();
        let verdicts = judge.verdicts(db, layer, fresh.iter().map(|edge| &edge.source))?;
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
                    reached.set(
                        edge.source.id,
                        Reached {
                            edge,
                            depth,
                            via,
                            hop,
                            held,
                        },
                    );
                }
                Some(verdict) => {
                    let test = test_name(&verdict, &edge.source);
                    if !tests.contains(&test) {
                        let reaches = reaches_of(db, edge.target, &reached)?;
                        let held = held_on_way(db, &edge, &reached)?;
                        tests.set(
                            test.clone(),
                            CoveringTest {
                                test,
                                reaches,
                                depth,
                                held,
                            },
                        );
                    }
                }
            }
        }
    }
    Ok(Walk { reached, tests })
}

/// `addCoveringTests`: adds to `walk` the tests that reach `ids` by a reference the walk does not
/// follow, each one level past the symbol it reaches; a test already found keeps its least depth.
fn add_covering_tests(
    db: &Connection,
    layer: &str,
    seeds: &Seeds,
    ids: &[i64],
    depth_of: impl Fn(i64) -> i64,
    walk: &mut Walk,
    judge: &mut TestJudge,
) -> rusqlite::Result<()> {
    let own: HashSet<i64> = ids.iter().copied().collect();
    let refs: Vec<Edge> = must_edges_into(db, ids, &test_edges())?
        .into_iter()
        .filter(|r| !own.contains(&r.source.id) || seeds.may_test(r.source.id, r.target))
        .collect();
    let verdicts = judge.verdicts(db, layer, refs.iter().map(|r| &r.source))?;
    for (r, verdict) in refs.iter().zip(verdicts) {
        let Some(verdict) = verdict else { continue };
        let test = test_name(&verdict, &r.source);
        let depth = depth_of(r.target) + 1;
        if walk
            .tests
            .get(&test)
            .is_none_or(|known| depth < known.depth)
        {
            let reaches = reaches_of(db, r.target, &walk.reached)?;
            let held = held_on_way(db, r, &walk.reached)?;
            walk.tests.set(
                test.clone(),
                CoveringTest {
                    test,
                    reaches,
                    depth,
                    held,
                },
            );
        }
    }
    Ok(())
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
    Ok(ImpactCaller {
        qualified_name: source.qualified_name.clone(),
        kind: source.kind.clone(),
        path: source.path.clone(),
        line: source.line,
        depth: node.depth,
        calls: reaches_of(db, node.via, reached)?.qualified_name,
        call_line: node.edge.call_line,
        held: node.hop.clone(),
    })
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
/// them) and the tests covering it or any of them; with `may`, the may callers and their tests apart.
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
    let must_depths: HashMap<i64, i64> = must
        .reached
        .values
        .iter()
        .map(|r| (r.edge.source.id, r.depth))
        .collect();
    add_covering_tests(
        db,
        layer,
        seeds,
        &must_ids,
        |id| must_depths.get(&id).copied().unwrap_or(0),
        &mut must,
        &mut judge,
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
    let mixed_depths: HashMap<i64, i64> = mixed
        .reached
        .values
        .iter()
        .map(|r| (r.edge.source.id, r.depth))
        .collect();
    add_covering_tests(
        db,
        layer,
        seeds,
        &may_ids,
        |id| mixed_depths[&id],
        &mut mixed,
        &mut judge,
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
/// and each symbol it contains) at every depth over must edges, a page of them, and the tests that
/// cover the symbol or a caller; with `may`, the callers reached only through may edges apart,
/// labelled, with their own tests.
pub fn impact(
    db: &Connection,
    layer: &str,
    name: &str,
    options: &ImpactOptions,
) -> rusqlite::Result<ImpactAnswer> {
    let row = match resolve_name(db, layer, name, options.path.as_deref())? {
        Resolved::Row(row) => row,
        Resolved::Miss(miss) => return Ok(Either::B(ImpactMiss { symbol: Null, miss })),
    };
    let limit = options.limit.unwrap_or(IMPACT_LIMIT);
    let offset = options.offset.unwrap_or(0.0);
    let found = impact_of(
        db,
        layer,
        &seeds_of(db, layer, &row)?,
        options.max_depth,
        options.may.unwrap_or(false),
    )?;
    let (callers, more) = page(&found.callers, offset, limit);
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
        tests: sorted_tests(&found.must.tests),
        may_callers: None,
        may_total: None,
        may_more: None,
        may_tests: None,
    };
    let Some(may) = found.may else {
        return Ok(Either::A(answer));
    };
    let (may_callers, may_more) = page(&may.may_only, offset, limit);
    answer.may_callers = Some(
        may_callers
            .iter()
            .map(|node| {
                let row = caller_row(db, node, &may.mixed.reached)?;
                let label = match (node.edge.may, node.edge.candidates) {
                    (true, Some(candidates)) => format!("may, 1 of {candidates}"),
                    _ => "may".to_string(),
                };
                Ok(MayImpactCaller {
                    qualified_name: row.qualified_name,
                    kind: row.kind,
                    path: row.path,
                    line: row.line,
                    depth: row.depth,
                    calls: row.calls,
                    call_line: row.call_line,
                    label,
                })
            })
            .collect::<rusqlite::Result<_>>()?,
    );
    answer.may_total = Some(i64::try_from(may.may_only.len()).unwrap_or(i64::MAX));
    answer.may_more = Some(may_more);
    answer.may_tests = Some(sorted_tests(&may.may_tests));
    Ok(Either::A(answer))
}

/// The test files that hold a load whose path cannot be known; None when there are none.
fn not_followed(db: &Connection, layer: &str) -> rusqlite::Result<Option<NotFollowed>> {
    let mut files = db
        .prepare_cached(
            "SELECT s.path, min(e.line) FROM edges e
              JOIN symbols s ON s.id = e.src_id
              JOIN files f ON f.layer = e.layer AND f.path = s.path
              WHERE e.layer = ? AND e.kind = 'imports' AND e.hint = ? AND f.lane = 'test'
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

/// `testsFor(db, layer, names)`: the tests covering each named symbol directly or through its
/// callers, once each at its least depth, with the symbol asked about; the names that resolved to
/// no single symbol as misses; and, when a symbol has no test, the test files whose loads could not
/// be followed.
pub fn tests_for(
    db: &Connection,
    layer: &str,
    names: &[String],
) -> rusqlite::Result<TestsForAnswer> {
    let mut symbols = Vec::new();
    let mut misses = Vec::new();
    let mut tests: Ordered<String, SymbolTest> = Ordered::default();
    let mut untested = false;
    for name in names {
        let row = match resolve_name(db, layer, name, None)? {
            Resolved::Row(row) => row,
            Resolved::Miss(miss) => {
                misses.push(miss);
                continue;
            }
        };
        let node = Node::of_row(&row).shown();
        let found = impact_of(db, layer, &seeds_of(db, layer, &row)?, None, false)?;
        untested |= found.must.tests.values.is_empty();
        for test in sorted_tests(&found.must.tests) {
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
                    },
                );
            }
        }
        symbols.push(node);
    }
    let mut tests = tests.values;
    tests.sort_by(|a, b| {
        a.depth
            .cmp(&b.depth)
            .then_with(|| locale_compare(&a.test, &b.test))
    });
    let not_followed = if untested {
        not_followed(db, layer)?
    } else {
        None
    };
    Ok(TestsForAnswer {
        symbols,
        tests,
        misses,
        not_followed,
    })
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

/// For each group of seeds, the tests `impact_of` finds for that group alone, ordered as
/// `sorted_tests` orders them, from one read of the graph around all the groups. A group's tests are
/// the test code with a walked or a test edge into the seeds or a production caller reached from
/// them, each at one more than the least depth of what it reaches.
fn test_names_of_groups(
    db: &Connection,
    layer: &str,
    groups: &[Seeds],
) -> rusqlite::Result<Vec<Vec<String>>> {
    let mut judge = TestJudge::new(db)?;
    let mut kinds: Vec<&str> = IMPACT_EDGES.to_vec();
    for kind in test_edges() {
        if !kinds.contains(&kind) {
            kinds.push(kind);
        }
    }
    // Each read node's sources: (source, by a walked edge), and each source's test name, if test code.
    let mut sources_of: HashMap<i64, Vec<(i64, bool)>> = HashMap::new();
    let mut test_of: HashMap<i64, Option<String>> = HashMap::new();
    let mut read: HashSet<i64> = HashSet::new();
    let mut frontier: Vec<i64> = Vec::new();
    for id in groups.iter().flat_map(|seeds| &seeds.ids) {
        if read.insert(*id) {
            frontier.push(*id);
        }
    }
    while !frontier.is_empty() {
        let edges = must_edges_into(db, &frontier, &kinds)?;
        let mut fresh: Vec<&Node> = Vec::new();
        let mut fresh_ids: HashSet<i64> = HashSet::new();
        for edge in &edges {
            if !test_of.contains_key(&edge.source.id) && fresh_ids.insert(edge.source.id) {
                fresh.push(&edge.source);
            }
        }
        let verdicts = judge.verdicts(db, layer, fresh.iter().copied())?;
        for (node, verdict) in fresh.iter().zip(verdicts) {
            test_of.insert(node.id, verdict.map(|verdict| test_name(&verdict, node)));
        }
        frontier = Vec::new();
        for edge in &edges {
            let walked = IMPACT_EDGES.contains(&edge.kind.as_str());
            sources_of
                .entry(edge.target)
                .or_default()
                .push((edge.source.id, walked));
            if walked && test_of[&edge.source.id].is_none() && read.insert(edge.source.id) {
                frontier.push(edge.source.id);
            }
        }
    }
    let no_sources: Vec<(i64, bool)> = Vec::new();
    let mut answers = Vec::with_capacity(groups.len());
    for seeds in groups {
        // The production callers reached from the group, at their least depth, seeds at 0.
        let mut depth_of: HashMap<i64, i64> = seeds.ids.iter().map(|id| (*id, 0)).collect();
        let mut reached: Vec<i64> = seeds.ids.clone();
        let mut level = seeds.ids.clone();
        let mut depth = 0;
        while !level.is_empty() {
            depth += 1;
            let mut next = Vec::new();
            for id in &level {
                for (source, walked) in sources_of.get(id).unwrap_or(&no_sources) {
                    if *walked && test_of[source].is_none() && !depth_of.contains_key(source) {
                        depth_of.insert(*source, depth);
                        next.push(*source);
                    }
                }
            }
            reached.extend(&next);
            level = next;
        }
        let mut tests: HashMap<String, i64> = HashMap::new();
        for id in &reached {
            for (source, _) in sources_of.get(id).unwrap_or(&no_sources) {
                let Some(Some(test)) = test_of.get(source) else {
                    continue;
                };
                if seeds.contains(*source) && !seeds.may_test(*source, *id) {
                    continue;
                }
                let depth = depth_of[id] + 1;
                let known = tests.entry(test.clone()).or_insert(depth);
                *known = (*known).min(depth);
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
/// another, shortest first, at most `max_depth` calls long, at most PATHS_MAX of them; with none, a
/// note says so and gives the cap.
pub fn call_paths(
    db: &Connection,
    layer: &str,
    from_name: &str,
    to_name: &str,
    max_depth: Option<f64>,
) -> rusqlite::Result<PathAnswer> {
    let max_depth = max_depth.unwrap_or(PATH_MAX_DEPTH);
    let from = resolve_name(db, layer, from_name, None)?;
    let to = resolve_name(db, layer, to_name, None)?;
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
