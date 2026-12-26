//! The edges from one area into another, read as graph.db stores them and never written.
//! The resolved calls and imports whose source symbol's file is in one
//! area and whose target symbol's file is in another; a file in several areas counts for each, except
//! that an edge counts for no pair of areas that both its files are in.
use crate::areas::{self, Area};
use crate::js_order::Either;
use crate::js_order::to_js_in_order;
use crate::js_text::locale_compare;
use rusqlite::{Connection, params_from_iter};
use std::collections::{HashMap, HashSet};

/// The kinds of edge the `kind` option takes: `AREA_EDGE_KINDS`.
pub const AREA_EDGE_KINDS: [&str; 2] = [CALL, IMPORT];
const CALL: &str = "call";
const IMPORT: &str = "import";
/// What the `imports` option takes: the imports that take a type alone, or those that load code.
pub const IMPORT_USES: [&str; 2] = [TYPE_ONLY, LOADING];
const TYPE_ONLY: &str = "type-only";
const LOADING: &str = "loading";
/// The types of code a file holds, which the `from_code_type` and `to_code_type` options take.
pub const CODE_TYPES: [&str; 2] = ["test", "product"];
/// The pairs or rows a page lists when not asked: `AREA_EDGES_LIMIT`.
const AREA_EDGES_LIMIT: f64 = 20.0;
/// The most pairs or rows a page lists: `AREA_EDGES_LIMIT_MAX`.
pub const AREA_EDGES_LIMIT_MAX: f64 = 100.0;
/// How many sample edges a file pair lists before it gives a more count: `AREA_EDGE_SAMPLES`.
const AREA_EDGE_SAMPLES: usize = 5;

/// What the answer adds when no area but the built-in one is declared. It holds for every caller:
/// the command, the MCP server and a host that serves the tools with a write tool of its own.
const NO_AREAS_NOTE: &str = "Areas are what this compares: the modules, packages or layers of a repo, each declared with the files it holds. None are declared in this graph, and the built-in tests area alone leaves no two areas to compare. Declare an area with `code-graph area set <name> --purpose <text> --include <glob>`; a program that hosts the graph can also declare it, with its own tool or with upsertArea of the @trustmybot/code-graph package.";

/// The edges of a call, and a value reference, which uses what it names as a call does.
const CALL_EDGES: [&str; 5] = ["calls", "instantiates", "runs", "sources", "references"];
const IMPORT_EDGE: &str = "imports";
/// The hint of an import's edge to the definition a re-exporting file leads to: `RE_EXPORTED_IMPORT`
/// of rust/resolve. The layering judges an import by the file its statement names, which has its own edge.
pub(crate) const RE_EXPORTED_IMPORT: &str = "<re-exported>";

/// What the listing is asked: `AreaEdgesOptions`.
#[derive(Clone, Debug, Default)]
pub struct AreaEdgesOptions {
    pub from: Option<String>,
    pub to: Option<String>,
    pub kind: Option<String>,
    /// Only imports, and of them those of one of `IMPORT_USES`.
    pub imports: Option<String>,
    /// Only edges whose source's file is in this one of `CODE_TYPES`.
    pub from_code_type: Option<String>,
    /// Only edges whose target's file is in this one of `CODE_TYPES`.
    pub to_code_type: Option<String>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
}

/// One sample edge of a file pair: `AreaEdgeSample`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AreaEdgeSample {
    pub caller: String,
    pub callee: String,
    pub kind: String,
    pub line: Option<i64>,
    /// On an import, whether it takes a type alone and loads no code; absent on a call.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_only: Option<bool>,
}

/// The edges from one file into another: `AreaFilePair`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AreaFilePair {
    pub source: String,
    pub target: String,
    pub count: f64,
    pub samples: Vec<AreaEdgeSample>,
    pub more: f64,
}

/// The edges into or out of an area by the other area, null for the files in no area: `AreaEdgeCount`.
pub struct AreaEdgeCount {
    area: Option<String>,
    count: f64,
}

to_js_in_order!(AreaEdgeCount {
    area: "area",
    count: "count",
});

/// The edges from one area into another, in the matrix: `AreaPairCount`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AreaPairCount {
    pub from: String,
    pub to: String,
    pub count: f64,
}

/// The answer, `AreaEdges`: one of its four views, each with only its own keys, in its order.
pub struct AreaEdges {
    view: &'static str,
    from: Option<String>,
    to: Option<String>,
    kind: Option<String>,
    imports: Option<String>,
    from_code_type: Option<String>,
    to_code_type: Option<String>,
    offset: f64,
    limit: f64,
    total: f64,
    edges: f64,
    pairs: Option<Vec<AreaFilePair>>,
    rows: Option<Either<Vec<AreaEdgeCount>, Vec<AreaPairCount>>>,
    /// `NO_AREAS_NOTE`, only when the graph has no area of its own.
    note: Option<&'static str>,
}

to_js_in_order!(AreaEdges {
    view: "view",
    from: "from" present,
    to: "to" present,
    kind: "kind",
    imports: "imports" present,
    from_code_type: "fromCodeType" present,
    to_code_type: "toCodeType" present,
    offset: "offset",
    limit: "limit",
    total: "total",
    edges: "edges",
    pairs: "pairs" present,
    rows: "rows" present,
    note: "note" present,
});

/// Why the listing could not answer.
#[derive(Debug)]
pub enum AreaEdgesError {
    /// A limit or offset out of range, in the words of the TypeScript `RangeError`, or a filter's
    /// value it does not take.
    Range(String),
    /// An area the graph does not have, in the words of `UnknownAreaError`.
    UnknownArea(String),
    Read(rusqlite::Error),
}

impl From<rusqlite::Error> for AreaEdgesError {
    fn from(error: rusqlite::Error) -> Self {
        AreaEdgesError::Read(error)
    }
}

/// A resolved edge with the files and names at its ends.
struct EdgeRow {
    kind: String,
    line: Option<i64>,
    src_path: String,
    src_name: String,
    dst_path: String,
    dst_name: String,
    imported: String,
    type_only: bool,
}

/// `kindOf`: an import, or else a call.
fn kind_of(edge_kind: &str) -> &'static str {
    if edge_kind == IMPORT_EDGE {
        IMPORT
    } else {
        CALL
    }
}

/// `calleeOf`: for an import, the name it imports when the edge records one; else the target symbol.
fn callee_of(edge: &EdgeRow) -> String {
    if edge.kind == IMPORT_EDGE && !edge.imported.is_empty() {
        edge.imported.clone()
    } else {
        edge.dst_name.clone()
    }
}

/// `edgeKindsOf`: the stored edge kinds of the asked `kind`; any other kind asks for all. With
/// `imports` asked, the imports alone.
fn edge_kinds_of(kind: Option<&str>, imports: Option<&str>) -> Vec<&'static str> {
    match kind {
        _ if imports.is_some() => vec![IMPORT_EDGE],
        Some(CALL) => CALL_EDGES.to_vec(),
        Some(IMPORT) => vec![IMPORT_EDGE],
        _ => CALL_EDGES.iter().copied().chain([IMPORT_EDGE]).collect(),
    }
}

/// A number as JavaScript writes it in text, for the numbers a refusal names.
fn js_number(n: f64) -> String {
    if n.is_infinite() {
        if n > 0.0 { "Infinity" } else { "-Infinity" }.to_string()
    } else if n == 0.0 {
        "0".to_string()
    } else {
        n.to_string()
    }
}

fn is_whole(n: f64) -> bool {
    n.is_finite() && n.fract() == 0.0
}

/// `checkPage`: a limit from 1 to AREA_EDGES_LIMIT_MAX and an offset from 0, both whole.
fn check_page(limit: f64, offset: f64) -> Result<(), AreaEdgesError> {
    if !(is_whole(limit) && (1.0..=AREA_EDGES_LIMIT_MAX).contains(&limit)) {
        return Err(AreaEdgesError::Range(format!(
            "limit must be a whole number from 1 to {AREA_EDGES_LIMIT_MAX}, got {}",
            js_number(limit)
        )));
    }
    if !(is_whole(offset) && offset >= 0.0) {
        return Err(AreaEdgesError::Range(format!(
            "offset must be a whole number from 0, got {}",
            js_number(offset)
        )));
    }
    Ok(())
}

/// Refuses a value a filter does not take, by the package's name for it, and `imports` with only
/// calls asked. The command and the MCP server check their own names first.
fn check_filters(options: &AreaEdgesOptions) -> Result<(), AreaEdgesError> {
    let filters = [
        ("imports", &options.imports, IMPORT_USES),
        ("fromCodeType", &options.from_code_type, CODE_TYPES),
        ("toCodeType", &options.to_code_type, CODE_TYPES),
    ];
    for (name, asked, allowed) in filters {
        if let Some(asked) = asked
            && !allowed.contains(&asked.as_str())
        {
            return Err(AreaEdgesError::Range(format!(
                "{name} must be {}, got {asked}",
                allowed.join(" or ")
            )));
        }
    }
    if options.imports.is_some() && options.kind.as_deref() == Some(CALL) {
        return Err(AreaEdgesError::Range(
            "imports lists imports alone, so it does not go with kind call".to_string(),
        ));
    }
    Ok(())
}

/// `byCount`: most first, then by the keys' text, so pages are stable.
fn by_count<T>(rows: &mut [T], count: impl Fn(&T) -> f64, key: impl Fn(&T) -> String) {
    rows.sort_by(|a, b| {
        count(b)
            .total_cmp(&count(a))
            .then_with(|| locale_compare(&key(a), &key(b)))
    });
}

/// A page of `rows`: `rows.slice(offset, offset + limit)` with a checked page.
fn page_of<T>(mut rows: Vec<T>, offset: f64, limit: f64) -> Vec<T> {
    let start = (offset as usize).min(rows.len());
    let end = (start + limit as usize).min(rows.len());
    rows.drain(start..end).collect()
}

/// The edges `options` asks for, but for its areas, whose files no column names.
fn read_edges(
    db: &Connection,
    layer: &str,
    options: &AreaEdgesOptions,
) -> rusqlite::Result<Vec<EdgeRow>> {
    let kinds = edge_kinds_of(options.kind.as_deref(), options.imports.as_deref());
    let marks = vec!["?"; kinds.len()].join(", ");
    let mut values: Vec<&str> = std::iter::once(layer).chain(kinds).collect();
    let mut filters = String::new();
    if let Some(imports) = &options.imports {
        filters.push_str(if imports == TYPE_ONLY {
            " AND e.type_only = 1"
        } else {
            " AND e.type_only = 0"
        });
    }
    for (end, code_type) in [("s", &options.from_code_type), ("d", &options.to_code_type)] {
        if let Some(code_type) = code_type {
            filters.push_str(&format!(
                " AND EXISTS (SELECT 1 FROM files f WHERE f.layer = e.layer AND f.path = {end}.path AND f.lane = ?)"
            ));
            values.push(code_type);
        }
    }
    let sql = format!(
        "SELECT e.kind, e.line, s.path, s.qualified_name, d.path, d.qualified_name, e.dst_name, e.type_only
           FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = ? AND e.dst_id IS NOT NULL AND e.kind IN ({marks})
            AND NOT (e.kind = '{IMPORT_EDGE}' AND e.hint IS '{RE_EXPORTED_IMPORT}'){filters}
          ORDER BY s.path, d.path, e.line, s.qualified_name, d.qualified_name"
    );
    let mut statement = db.prepare(&sql)?;
    statement
        .query_map(params_from_iter(values), |row| {
            Ok(EdgeRow {
                kind: row.get(0)?,
                line: row.get(1)?,
                src_path: row.get(2)?,
                src_name: row.get(3)?,
                dst_path: row.get(4)?,
                dst_name: row.get(5)?,
                imported: row.get(6)?,
                type_only: row.get(7)?,
            })
        })?
        .collect()
}

/// `areaEdges`: the resolved calls and imports of `layer` from one area into another, as `options`
/// asks. An area the graph does not have, a limit or offset out of range and a filter's value it does
/// not take are refused; a graph with no area of its own has none to name, so it answers any area with no edges and a note instead.
pub fn area_edges(
    db: &Connection,
    layer: &str,
    options: &AreaEdgesOptions,
) -> Result<AreaEdges, AreaEdgesError> {
    let from = options.from.as_deref();
    let to = options.to.as_deref();
    let limit = options.limit.unwrap_or(AREA_EDGES_LIMIT);
    let offset = options.offset.unwrap_or(0.0);
    check_page(limit, offset)?;
    check_filters(options)?;
    let all_areas: Vec<Area> = areas::list_areas(db)?;
    let declared = all_areas.iter().any(|area| !area.builtin());
    if declared {
        for name in [from, to].into_iter().flatten() {
            areas::named_area(&all_areas, name).map_err(AreaEdgesError::UnknownArea)?;
        }
    }

    let edges = read_edges(db, layer, options)?;
    let mut paths: Vec<&str> = Vec::new();
    let mut seen = HashSet::new();
    for edge in &edges {
        for path in [edge.src_path.as_str(), edge.dst_path.as_str()] {
            if seen.insert(path) {
                paths.push(path);
            }
        }
    }
    let area_map: HashMap<String, Vec<String>> = areas::areas_of(db, &all_areas, &paths)?;
    let no_areas: Vec<String> = Vec::new();
    let areas_of_path = |path: &str| -> &Vec<String> { area_map.get(path).unwrap_or(&no_areas) };
    let holds = |path: &str, area: &str| areas_of_path(path).iter().any(|a| a == area);
    // Whether an edge counts from area `a` (none: no area) into area `b`: not both its files in both areas.
    let counts_for = |edge: &EdgeRow, a: Option<&str>, b: Option<&str>| -> bool {
        let in_both = |path: &str| match (a, b) {
            (Some(a), Some(b)) => holds(path, a) && holds(path, b),
            _ => false,
        };
        !(in_both(&edge.src_path) && in_both(&edge.dst_path))
    };
    let answer = |view, from: Option<&str>, to: Option<&str>| AreaEdges {
        view,
        from: from.map(str::to_string),
        to: to.map(str::to_string),
        kind: options.kind.clone(),
        imports: options.imports.clone(),
        from_code_type: options.from_code_type.clone(),
        to_code_type: options.to_code_type.clone(),
        offset,
        limit,
        total: 0.0,
        edges: 0.0,
        pairs: None,
        rows: None,
        note: (!declared).then_some(NO_AREAS_NOTE),
    };

    if let (Some(from), Some(to)) = (from, to) {
        let mut pairs: Vec<AreaFilePair> = Vec::new();
        let mut index: HashMap<(String, String), usize> = HashMap::new();
        let mut count = 0;
        for edge in &edges {
            if !holds(&edge.src_path, from)
                || !holds(&edge.dst_path, to)
                || !counts_for(edge, Some(from), Some(to))
            {
                continue;
            }
            count += 1;
            let key = (edge.src_path.clone(), edge.dst_path.clone());
            let at = *index.entry(key).or_insert_with(|| {
                pairs.push(AreaFilePair {
                    source: edge.src_path.clone(),
                    target: edge.dst_path.clone(),
                    count: 0.0,
                    samples: Vec::new(),
                    more: 0.0,
                });
                pairs.len() - 1
            });
            let pair = &mut pairs[at];
            pair.count += 1.0;
            if pair.samples.len() < AREA_EDGE_SAMPLES {
                pair.samples.push(AreaEdgeSample {
                    caller: edge.src_name.clone(),
                    callee: callee_of(edge),
                    kind: kind_of(&edge.kind).to_string(),
                    line: edge.line,
                    type_only: (edge.kind == IMPORT_EDGE).then_some(edge.type_only),
                });
            } else {
                pair.more += 1.0;
            }
        }
        by_count(
            &mut pairs,
            |p| p.count,
            |p| format!("{}\0{}", p.source, p.target),
        );
        let total = pairs.len() as f64;
        return Ok(AreaEdges {
            total,
            edges: f64::from(count),
            pairs: Some(page_of(pairs, offset, limit)),
            ..answer("pairs", Some(from), Some(to))
        });
    }

    // The area pairs an edge counts for: each source area to each other target area; no area is none.
    let area_pairs = |edge: &EdgeRow| -> Vec<(Option<String>, Option<String>)> {
        let placed = |path: &str| -> Vec<Option<String>> {
            let held = areas_of_path(path);
            if held.is_empty() {
                vec![None]
            } else {
                held.iter().cloned().map(Some).collect()
            }
        };
        let targets = placed(&edge.dst_path);
        let mut out = Vec::new();
        for a in placed(&edge.src_path) {
            for b in &targets {
                if *b != a && counts_for(edge, a.as_deref(), b.as_deref()) {
                    out.push((a.clone(), b.clone()));
                }
            }
        }
        out
    };

    if from.is_some() || to.is_some() {
        // The other area of each pair that leaves `from` or enters `to`, each edge counted once per area.
        let mut rows: Vec<AreaEdgeCount> = Vec::new();
        let mut index: HashMap<Option<String>, usize> = HashMap::new();
        let mut count = 0;
        for edge in &edges {
            let others: Vec<Option<String>> = area_pairs(edge)
                .into_iter()
                .filter_map(|(a, b)| match from {
                    Some(from) => (a.as_deref() == Some(from)).then_some(b),
                    None => (b.as_deref() == to).then_some(a),
                })
                .collect();
            if !others.is_empty() {
                count += 1;
            }
            for area in others {
                let at = *index.entry(area.clone()).or_insert_with(|| {
                    rows.push(AreaEdgeCount { area, count: 0.0 });
                    rows.len() - 1
                });
                rows[at].count += 1.0;
            }
        }
        by_count(
            &mut rows,
            |row| row.count,
            |row| row.area.clone().unwrap_or_default(),
        );
        let total = rows.len() as f64;
        let view = if from.is_some() { "from" } else { "to" };
        return Ok(AreaEdges {
            total,
            edges: f64::from(count),
            rows: Some(Either::A(page_of(rows, offset, limit))),
            ..answer(view, from, to)
        });
    }

    // The matrix is between areas: a file in no area adds no row.
    let mut rows: Vec<AreaPairCount> = Vec::new();
    let mut index: HashMap<(String, String), usize> = HashMap::new();
    let mut count = 0;
    for edge in &edges {
        let between: Vec<(String, String)> = area_pairs(edge)
            .into_iter()
            .filter_map(|(a, b)| Some((a?, b?)))
            .collect();
        if !between.is_empty() {
            count += 1;
        }
        for (a, b) in between {
            let at = *index.entry((a.clone(), b.clone())).or_insert_with(|| {
                rows.push(AreaPairCount {
                    from: a,
                    to: b,
                    count: 0.0,
                });
                rows.len() - 1
            });
            rows[at].count += 1.0;
        }
    }
    by_count(
        &mut rows,
        |row| row.count,
        |row| format!("{}\0{}", row.from, row.to),
    );
    let total = rows.len() as f64;
    Ok(AreaEdges {
        total,
        edges: f64::from(count),
        rows: Some(Either::B(page_of(rows, offset, limit))),
        ..answer("matrix", None, None)
    })
}

/// The resolved calls and imports of `layer` from one area into another, as `areaEdges(db, layer,
/// options)` answers them; an unknown area and a limit or offset out of range are refused in the
/// words of `UnknownAreaError` and the TypeScript `RangeError`.
/// With no area of its own, a graph answers any area with a note instead.
pub fn area_edges_of(
    graph: &crate::Graph,
    layer: &str,
    options: &AreaEdgesOptions,
) -> Result<AreaEdges, crate::LookupError> {
    graph.read(|db| {
        area_edges(db, layer, options).map_err(|error| match error {
            AreaEdgesError::Range(message) | AreaEdgesError::UnknownArea(message) => {
                crate::LookupError::invalid(message)
            }
            AreaEdgesError::Read(error) => crate::LookupError::read(graph.file(), error),
        })
    })
}

#[cfg(test)]
mod tests {
    use super::{AreaEdgesError, check_page, edge_kinds_of};

    fn refusal(limit: f64, offset: f64) -> String {
        match check_page(limit, offset) {
            Err(AreaEdgesError::Range(message)) => message,
            other => panic!("expected a range refusal, got {other:?}"),
        }
    }

    #[test]
    fn a_page_out_of_range_is_refused_in_the_typescript_words() {
        assert!(check_page(1.0, 0.0).is_ok());
        assert!(check_page(100.0, 7.0).is_ok());
        assert_eq!(
            refusal(0.0, 0.0),
            "limit must be a whole number from 1 to 100, got 0"
        );
        assert_eq!(
            refusal(2.5, 0.0),
            "limit must be a whole number from 1 to 100, got 2.5"
        );
        assert_eq!(
            refusal(f64::INFINITY, 0.0),
            "limit must be a whole number from 1 to 100, got Infinity"
        );
        assert_eq!(
            refusal(5.0, -1.0),
            "offset must be a whole number from 0, got -1"
        );
    }

    #[test]
    fn a_kind_asks_for_its_edges() {
        assert_eq!(
            edge_kinds_of(Some("call"), None),
            ["calls", "instantiates", "runs", "sources", "references"]
        );
        assert_eq!(edge_kinds_of(Some("import"), None), ["imports"]);
        assert_eq!(edge_kinds_of(None, None).len(), 6);
        assert_eq!(edge_kinds_of(None, Some("loading")), ["imports"]);
    }
}
