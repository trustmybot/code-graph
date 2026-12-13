//! What a layer of the graph holds: the twin of `statsOf` in src/read/stats.ts, with the lookups it
//! calls ported beside it, each with the same SQL.
use crate::language_counts;
use crate::not_read::{self, NotRead};
use crate::notes;
use rusqlite::{Connection, OptionalExtension};

/// How an unresolved call with no reason is counted: `REASON_NOT_STATED` in src/languages/contract.ts.
const REASON_NOT_STATED: &str = "not-stated";

/// The `layers` row of one layer, the columns stats reads: `layerRow` in src/database/db.ts.
#[derive(Debug, PartialEq)]
pub struct LayerRow {
    pub commit_sha: String,
    pub built_at: String,
    pub strategy: String,
    pub files: i64,
    pub symbols: i64,
    pub functions: i64,
    pub edges: i64,
    pub unresolved_imports: i64,
    pub not_parsed: i64,
    pub not_read: String,
    pub strategy_note: Option<String>,
    pub actionable_note: Option<String>,
}

/// A layer's calls by state: `CallCounts` in src/lookups.ts.
#[derive(Debug, Default, PartialEq, serde::Serialize)]
pub struct CallCounts {
    pub resolved: i64,
    pub external: i64,
    pub unresolved: i64,
}

/// The answer of `statsOf`, field for field.
#[derive(Debug, PartialEq)]
pub struct Stats {
    pub layer: LayerRow,
    pub calls: CallCounts,
    pub unresolved_calls: Vec<(String, i64)>,
    pub languages: Vec<(Option<String>, i64)>,
    pub not_read: NotRead,
    pub actionable_notes: Vec<String>,
    pub informational_notes: Vec<String>,
}

/// Why stats has no answer: a refusal the TypeScript read words the same way, or a failed read.
#[derive(Debug)]
pub enum StatsError {
    Refused(String),
    Read(rusqlite::Error),
}

impl From<rusqlite::Error> for StatsError {
    fn from(error: rusqlite::Error) -> Self {
        StatsError::Read(error)
    }
}

/// The stats of `layer` in `read`, the graph at `file` in one read transaction, so they come from
/// one build.
pub fn of_layer(read: &Connection, file: &str, layer: &str) -> Result<Stats, StatsError> {
    let Some(row) = layer_row(read, layer)? else {
        // openRead's words for a layer the named graph lacks; the name is quoted as JSON.stringify does.
        let quoted = serde_json::to_string(layer).unwrap_or_else(|_| format!("\"{layer}\""));
        return Err(StatsError::Refused(format!(
            "no layer {quoted} in the code graph at {file}; name a layer the graph holds"
        )));
    };
    let stats = Stats {
        calls: calls_of(read, layer)?,
        unresolved_calls: unresolved_calls_of(read, layer)?,
        languages: language_counts::of_layer(read, layer)?,
        // layerNotRead reads the column again by itself; the row above already holds it.
        not_read: not_read::parse(Some(&row.not_read)),
        actionable_notes: notes::note_parts(row.actionable_note.as_deref()),
        informational_notes: notes::informational_note_parts(
            row.strategy_note.as_deref(),
            row.actionable_note.as_deref(),
        ),
        layer: row,
    };
    Ok(stats)
}

fn layer_row(db: &Connection, layer: &str) -> rusqlite::Result<Option<LayerRow>> {
    db.query_row("SELECT * FROM layers WHERE layer = ?", [layer], |row| {
        Ok(LayerRow {
            commit_sha: row.get("commit_sha")?,
            built_at: row.get("built_at")?,
            strategy: row.get("strategy")?,
            files: row.get("files")?,
            symbols: row.get("symbols")?,
            functions: row.get("functions")?,
            edges: row.get("edges")?,
            unresolved_imports: row.get("unresolved_imports")?,
            not_parsed: row.get("not_parsed")?,
            not_read: row.get("not_read")?,
            strategy_note: row.get("strategy_note")?,
            actionable_note: row.get("actionable_note")?,
        })
    })
    .optional()
}

/// `callsOf` in src/build.ts: a call is counted once, on its first row, which alone carries its state.
pub fn calls_of(db: &Connection, layer: &str) -> rusqlite::Result<CallCounts> {
    let mut statement = db.prepare("SELECT call_state AS state, count(*) AS n FROM edges WHERE layer = ? AND call_state IS NOT NULL GROUP BY call_state")?;
    let rows = statement
        .query_map([layer], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(counts_of(&rows))
}

/// `countsOf` in src/lookups.ts: call counts from rows of a call state and how many calls are in it,
/// each state's first row counting and a state with no row counting none.
pub fn counts_of(rows: &[(String, i64)]) -> CallCounts {
    let n = |state: &str| {
        rows.iter()
            .find(|(of, _)| of == state)
            .map_or(0, |(_, n)| *n)
    };
    CallCounts {
        resolved: n("resolved"),
        external: n("external"),
        unresolved: n("unresolved"),
    }
}

/// `unresolvedCallsOf` in src/build.ts: unresolved calls by reason, most first, then by name; a call
/// with no reason counts as not stated.
pub(crate) fn unresolved_calls_of(
    db: &Connection,
    layer: &str,
) -> rusqlite::Result<Vec<(String, i64)>> {
    let mut statement = db.prepare("SELECT reason, count(*) AS n FROM edges WHERE layer = ? AND call_state = 'unresolved' GROUP BY reason")?;
    let rows = statement.query_map([layer], |row| {
        Ok((row.get::<_, Option<String>>(0)?, row.get::<_, i64>(1)?))
    })?;
    // A Map in the TypeScript: a later row of the same name replaces the count of an earlier one.
    let mut counts: Vec<(String, i64)> = Vec::new();
    for row in rows {
        let (reason, n) = row?;
        let reason = reason.unwrap_or_else(|| REASON_NOT_STATED.to_string());
        match counts.iter_mut().find(|(name, _)| *name == reason) {
            Some(count) => count.1 = n,
            None => counts.push((reason, n)),
        }
    }
    sort_counts(&mut counts);
    Ok(counts)
}

/// `sortedCounts` in src/build.ts: most first, then by name. The TypeScript breaks ties with
/// `localeCompare`; the names here are the reason slugs of src/languages/contract.ts, lowercase
/// letters and hyphens, on which a byte compare orders as `localeCompare` does.
fn sort_counts(counts: &mut [(String, i64)]) {
    counts.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
}

#[cfg(test)]
mod tests {
    use super::sort_counts;

    #[test]
    fn most_first_then_by_name() {
        let mut counts = vec![
            ("untyped-receiver".to_string(), 2),
            ("not-stated".to_string(), 1),
            ("indirect".to_string(), 2),
            ("no-declaration".to_string(), 1),
        ];
        sort_counts(&mut counts);
        let names: Vec<&str> = counts.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(
            names,
            [
                "indirect",
                "untyped-receiver",
                "no-declaration",
                "not-stated"
            ]
        );
    }
}
