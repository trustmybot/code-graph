//! The project's unresolved calls, listed and paged, grouped by the reason the language's tool gave
//! or by the called name. Asked for a name, the listing holds every unresolved reference to it, a read
//! of a value too, as a symbol's card and the diff count them.
use crate::areas::AreaFilter;
use crate::card::{NAMED_SOURCE, UNRESOLVED_REFERENCE};
use crate::find::{NamedRows, SymbolRow, is_named, named_rows};
use crate::impact::{VALUE_REFERENCE, page};
use crate::js_number::{js_clamp, js_max};
use crate::js_order::{Either, to_js_in_order};
use crate::js_text::{js_trim, locale_compare};
use rusqlite::{Connection, params_from_iter};
use std::collections::{BTreeSet, HashMap};

/// The reasons a language's tool gives for an unresolved call: `UNRESOLVED_REASONS` in
/// src/languages/contract.ts.
const UNRESOLVED_REASONS: [&str; 7] = [
    "indirect",
    "untyped-receiver",
    "no-declaration",
    "tool-error",
    "ambiguous",
    "outside-type-only",
    "outside-produced",
];
/// How a call whose language states no reason is listed: `REASON_NOT_STATED`.
const REASON_NOT_STATED: &str = "not-stated";
/// The grouping when none is asked.
const BY_REASON: &str = "reason";
/// Groups per page when no limit is given, and the most a page holds: `UNRESOLVED_LIMIT_DEFAULT` and `UNRESOLVED_LIMIT_MAX`.
const UNRESOLVED_LIMIT_DEFAULT: f64 = 20.0;
const UNRESOLVED_LIMIT_MAX: f64 = 100.0;
/// Call sites per group when no number is given, and the most a group lists: `UNRESOLVED_SITES_DEFAULT`
/// and `UNRESOLVED_SITES_MAX`.
const UNRESOLVED_SITES_DEFAULT: f64 = 5.0;
const UNRESOLVED_SITES_MAX: f64 = 100.0;
/// The called names a reason's group lists: `TOP_NAMES_MAX`.
const TOP_NAMES_MAX: usize = 10;

/// What the listing is asked, as `UnresolvedOptions`.
#[derive(Clone, Debug, Default)]
pub struct UnresolvedOptions {
    pub by: Option<String>,
    pub reason: Option<String>,
    /// Only the references to this name, or to the symbols of this name.
    pub name: Option<String>,
    pub area: Option<String>,
    pub skip_areas: Option<Vec<String>>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
    /// Call sites per group: from 1 to `UNRESOLVED_SITES_MAX`, default `UNRESOLVED_SITES_DEFAULT`.
    pub sites: Option<f64>,
}

/// A call site: `UnresolvedCallSite`.
pub struct CallSite {
    caller: String,
    path: String,
    line: Option<i64>,
    /// `references` when the reference is a read of a value, not a call.
    kind: Option<String>,
}

to_js_in_order!(CallSite {
    caller: "caller",
    path: "path",
    line: "line",
    kind: "kind" present,
});

/// A called name and its count: `UnresolvedNameCount`.
pub struct NameCount {
    name: String,
    calls: i64,
}

to_js_in_order!(NameCount {
    name: "name",
    calls: "calls",
});

/// A reason and its count: `UnresolvedReasonCount`.
pub struct ReasonCount {
    reason: String,
    calls: i64,
}

to_js_in_order!(ReasonCount {
    reason: "reason",
    calls: "calls",
});

/// One reason's calls: `UnresolvedReasonGroup`.
pub struct ReasonGroup {
    reason: String,
    calls: i64,
    names: Vec<NameCount>,
    more_names: i64,
    sites: Vec<CallSite>,
    more: i64,
}

to_js_in_order!(ReasonGroup {
    reason: "reason",
    calls: "calls",
    names: "names",
    more_names: "moreNames",
    sites: "sites",
    more: "more",
});

/// One called name's calls: `UnresolvedNameGroup`.
pub struct NameGroup {
    name: String,
    calls: i64,
    reasons: Vec<ReasonCount>,
    sites: Vec<CallSite>,
    more: i64,
}

to_js_in_order!(NameGroup {
    name: "name",
    calls: "calls",
    reasons: "reasons",
    sites: "sites",
    more: "more",
});

/// What the listing answers: `UnresolvedCalls`, its keys in the order `{ by, groups, ...paging }` gives them.
pub struct UnresolvedCalls {
    by: String,
    groups: Either<Vec<ReasonGroup>, Vec<NameGroup>>,
    total_groups: i64,
    total_calls: i64,
    offset: f64,
    limit: f64,
    next_offset: Option<f64>,
}

to_js_in_order!(UnresolvedCalls {
    by: "by",
    groups: "groups",
    total_groups: "totalGroups",
    total_calls: "totalCalls",
    offset: "offset",
    limit: "limit",
    next_offset: "nextOffset" present,
});

/// Why the listing was refused.
pub enum UnresolvedError {
    /// A reason no unresolved call can have, in the words of `UnknownReasonError`.
    UnknownReason(String),
    /// An area the graph lacks, in the words of `UnknownAreaError`.
    UnknownArea(String),
    Read(rusqlite::Error),
}

impl From<rusqlite::Error> for UnresolvedError {
    fn from(error: rusqlite::Error) -> Self {
        UnresolvedError::Read(error)
    }
}

/// `CallRow`: a call or, for a name filter, another reference, the reason it is listed under and its caller.
struct CallRow {
    reason: String,
    name: String,
    caller: String,
    path: String,
    line: Option<i64>,
    /// As `CallSite` has it.
    kind: Option<String>,
}

fn count(n: usize) -> i64 {
    i64::try_from(n).unwrap_or(i64::MAX)
}

/// The keys in first-seen order, each with its items: a `Map` filled by `get ?? []` and `push`.
fn grouped_by<T>(items: Vec<T>, key: impl Fn(&T) -> String) -> Vec<(String, Vec<T>)> {
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut groups: Vec<(String, Vec<T>)> = Vec::new();
    for item in items {
        let k = key(&item);
        match index.get(&k) {
            Some(&i) => groups[i].1.push(item),
            None => {
                index.insert(k.clone(), groups.len());
                groups.push((k, vec![item]));
            }
        }
    }
    groups
}

/// Most first, then by key as `localeCompare` orders it; the sort is stable, as JavaScript's is.
fn most_first<T>(groups: &mut [(String, T)], size: impl Fn(&T) -> usize) {
    groups.sort_by(|a, b| {
        size(&b.1)
            .cmp(&size(&a.1))
            .then_with(|| locale_compare(&a.0, &b.0))
    });
}

/// `ranked`: counts by key, most first, then by key.
fn ranked<'a>(keys: impl Iterator<Item = &'a str>) -> Vec<(String, i64)> {
    let mut counts: Vec<(String, usize)> = grouped_by(keys.collect(), |k| (*k).to_string())
        .into_iter()
        .map(|(k, items)| (k, items.len()))
        .collect();
    most_first(&mut counts, |n| *n);
    counts.into_iter().map(|(k, n)| (k, count(n))).collect()
}

/// `sitesOf`: the first `cap` call sites and how many more.
fn sites_of(rows: &[CallRow], cap: usize) -> (Vec<CallSite>, i64) {
    let sites = rows
        .iter()
        .take(cap)
        .map(|r| CallSite {
            caller: r.caller.clone(),
            path: r.path.clone(),
            line: r.line,
            kind: r.kind.clone(),
        })
        .collect();
    (sites, count(rows.len().saturating_sub(cap)))
}

/// The call sites each group lists: the number asked, held from 1 to `UNRESOLVED_SITES_MAX`.
fn sites_cap(asked: Option<f64>) -> usize {
    let cap = js_clamp(
        asked.unwrap_or(UNRESOLVED_SITES_DEFAULT).trunc(),
        1.0,
        UNRESOLVED_SITES_MAX,
    );
    // Held from 1 to 100, so the cast keeps the number.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let cap = cap as usize;
    cap
}

/// The SQL condition, with its values, that keeps the references to `name`: those written as the whole
/// name, those of the member `name` ends in on the receiver written before it, and those a symbol
/// of that name may be meant by, which are all to its short name (`unresolved_references`). The
/// symbols are looked up as every lookup by name does; one that differs by case is taken only when
/// no unresolved reference is written as asked.
fn name_condition(
    db: &Connection,
    layer: &str,
    name: &str,
) -> rusqlite::Result<(String, Vec<String>)> {
    let mut condition = "e.dst_name = ?".to_string();
    let mut values = vec![name.to_string()];
    // A dot neither first nor last: `receiver.member`, or the whole name.
    if let Some(dot) = name.rfind('.')
        && dot > 0
        && dot + 1 < name.len()
    {
        condition.push_str(" OR (e.dst_name = ? AND e.hint = ?)");
        values.extend([name[dot + 1..].to_string(), name[..dot].to_string()]);
    }
    // A type in a namespace is stored under its full name, and its constructors under the short one.
    let NamedRows {
        rows: mut symbols,
        constructors,
        ..
    } = named_rows(db, layer, name, None)?;
    symbols.extend(constructors);
    let exact = symbols.iter().any(|row| is_named(row, name));
    let written = || {
        let sql = format!(
            "SELECT EXISTS (SELECT 1 FROM edges e WHERE e.layer = ? AND ({condition}) AND {UNRESOLVED_REFERENCE})"
        );
        let values = std::iter::once(layer).chain(values.iter().map(String::as_str));
        db.query_row(&sql, params_from_iter(values), |r| r.get::<_, bool>(0))
    };
    if exact || !written()? {
        let short: BTreeSet<String> = symbols
            .into_iter()
            .filter(SymbolRow::is_code)
            .map(|row| row.name)
            .collect();
        // One list, as a name that many types hold, such as `Meta`, would pass the depth SQLite allows.
        condition.push_str(" OR e.dst_name IN (SELECT value FROM json_each(?))");
        values.push(serde_json::json!(short).to_string());
    }
    Ok((format!("({condition})"), values))
}

/// `unresolvedCalls(db, layer, options)`: the layer's unresolved calls grouped by reason or called
/// name, the most calls first, then by key, and paged. An unknown reason is refused before an
/// unknown area, as the TypeScript throws.
pub fn unresolved_calls(
    db: &Connection,
    layer: &str,
    options: &UnresolvedOptions,
) -> std::result::Result<UnresolvedCalls, UnresolvedError> {
    let by = options.by.clone().unwrap_or_else(|| BY_REASON.to_string());
    if let Some(reason) = &options.reason
        && reason != REASON_NOT_STATED
        && !UNRESOLVED_REASONS.contains(&reason.as_str())
    {
        let mut reasons = UNRESOLVED_REASONS.to_vec();
        reasons.push(REASON_NOT_STATED);
        return Err(UnresolvedError::UnknownReason(format!(
            "no reason {reason} for an unresolved call; the reasons are {}",
            reasons.join(", ")
        )));
    }
    let skip = options.skip_areas.as_deref().unwrap_or_default();
    let in_area =
        AreaFilter::new(db, layer, options.area.as_deref(), skip).map_err(|error| match error {
            crate::areas::AreaFilterError::UnknownArea(message) => {
                UnresolvedError::UnknownArea(message)
            }
            crate::areas::AreaFilterError::Read(error) => UnresolvedError::Read(error),
        })?;
    let limit = js_clamp(
        options.limit.unwrap_or(UNRESOLVED_LIMIT_DEFAULT).trunc(),
        1.0,
        UNRESOLVED_LIMIT_MAX,
    );
    let offset = js_max(options.offset.unwrap_or(0.0).trunc(), 0.0);
    let sites_cap = sites_cap(options.sites);

    let mut clauses = vec!["e.layer = ?".to_string(), UNRESOLVED_REFERENCE.to_string()];
    let mut values: Vec<String> = vec![layer.to_string()];
    match options.reason.as_deref() {
        Some(REASON_NOT_STATED) => clauses.push("e.reason IS NULL".to_string()),
        Some(reason) => {
            clauses.push("e.reason = ?".to_string());
            values.push(reason.to_string());
        }
        None => {}
    }
    if let Some(name) = options.name.as_deref().map(js_trim)
        && !name.is_empty()
    {
        let (condition, names) = name_condition(db, layer, name)?;
        clauses.push(condition);
        values.extend(names);
    } else {
        // With no name to start from, the listing is of calls alone.
        clauses.push("e.call_state = 'unresolved'".to_string());
    }
    // A call in an unnamed function is listed under the named symbol that owns it.
    let sql = format!(
        "SELECT e.reason, e.dst_name, e.hint, s.qualified_name, s.path, e.line, e.kind FROM edges e {NAMED_SOURCE}
          WHERE {} ORDER BY s.path, e.line, e.pos",
        clauses.join(" AND ")
    );
    let mut rows: Vec<CallRow> = Vec::new();
    let mut statement = db.prepare(&sql)?;
    let mut read = statement.query(params_from_iter(values))?;
    while let Some(row) = read.next()? {
        let path: String = row.get(4)?;
        if in_area
            .as_ref()
            .is_some_and(|filter| !filter.keeps_path(&path))
        {
            continue;
        }
        let reason: Option<String> = row.get(0)?;
        let dst_name: String = row.get(1)?;
        let hint: Option<String> = row.get(2)?;
        rows.push(CallRow {
            reason: reason.unwrap_or_else(|| REASON_NOT_STATED.to_string()),
            // `calledName`: `receiver.member` when its receiver is stored beside it.
            name: match hint.filter(|h| !h.is_empty()) {
                Some(hint) => format!("{hint}.{dst_name}"),
                None => dst_name,
            },
            caller: row.get(3)?,
            path,
            line: row.get(5)?,
            kind: Some(row.get::<_, String>(6)?).filter(|k| k == VALUE_REFERENCE),
        });
    }

    let total_calls = count(rows.len());
    let by_reason = by == BY_REASON;
    let mut order = grouped_by(rows, |row| {
        if by_reason {
            row.reason.clone()
        } else {
            row.name.clone()
        }
    });
    most_first(&mut order, Vec::len);
    let total_groups = count(order.len());
    let (shown, _) = page(&order, offset, limit);
    let next_offset = (offset + limit < order.len() as f64).then_some(offset + limit);
    let groups = if by_reason {
        Either::A(
            shown
                .iter()
                .map(|(reason, calls)| {
                    let names = ranked(calls.iter().map(|c| c.name.as_str()));
                    let (sites, more) = sites_of(calls, sites_cap);
                    ReasonGroup {
                        reason: reason.clone(),
                        calls: count(calls.len()),
                        more_names: count(names.len().saturating_sub(TOP_NAMES_MAX)),
                        names: names
                            .into_iter()
                            .take(TOP_NAMES_MAX)
                            .map(|(name, calls)| NameCount { name, calls })
                            .collect(),
                        sites,
                        more,
                    }
                })
                .collect(),
        )
    } else {
        Either::B(
            shown
                .iter()
                .map(|(name, calls)| {
                    let (sites, more) = sites_of(calls, sites_cap);
                    NameGroup {
                        name: name.clone(),
                        calls: count(calls.len()),
                        reasons: ranked(calls.iter().map(|c| c.reason.as_str()))
                            .into_iter()
                            .map(|(reason, calls)| ReasonCount { reason, calls })
                            .collect(),
                        sites,
                        more,
                    }
                })
                .collect(),
        )
    };
    Ok(UnresolvedCalls {
        by,
        groups,
        total_groups,
        total_calls,
        offset,
        limit,
        next_offset,
    })
}

/// The unresolved calls of `layer`, as `unresolvedCalls(db, layer, options)` answers them; an
/// unknown reason and an unknown area are refused in the TypeScript's words.
pub fn unresolved_calls_of(
    graph: &crate::Graph,
    layer: &str,
    options: &UnresolvedOptions,
) -> Result<UnresolvedCalls, crate::LookupError> {
    graph.read(|db| {
        unresolved_calls(db, layer, options).map_err(|error| match error {
            UnresolvedError::UnknownReason(message) | UnresolvedError::UnknownArea(message) => {
                crate::LookupError::invalid(message)
            }
            UnresolvedError::Read(error) => crate::LookupError::read(graph.file(), error),
        })
    })
}

#[cfg(test)]
mod tests {
    use super::{grouped_by, ranked, sites_cap};

    #[test]
    fn a_group_lists_five_sites_unless_asked_and_at_most_a_hundred() {
        assert_eq!(sites_cap(None), 5);
        assert_eq!(sites_cap(Some(60.0)), 60);
        assert_eq!(sites_cap(Some(0.0)), 1);
        assert_eq!(sites_cap(Some(1000.0)), 100);
    }

    #[test]
    fn groups_keep_first_seen_order() {
        let groups = grouped_by(vec!["b", "a", "b"], |s| (*s).to_string());
        assert_eq!(
            groups,
            vec![("b".into(), vec!["b", "b"]), ("a".into(), vec!["a"])]
        );
    }

    #[test]
    fn ranked_counts_most_first_then_by_locale() {
        let keys = ["b", "B", "a", "b", "_x"];
        assert_eq!(
            ranked(keys.into_iter()),
            vec![
                ("b".to_string(), 2),
                ("_x".to_string(), 1),
                ("a".to_string(), 1),
                ("B".to_string(), 1)
            ]
        );
    }
}
