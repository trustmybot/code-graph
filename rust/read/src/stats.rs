//! What a layer of the graph holds, with the lookups it calls.
use crate::language_counts;
use crate::not_read::{self, NotRead};
use crate::notes;
use rusqlite::{Connection, OptionalExtension};

/// How an unresolved call with no reason is counted: `REASON_NOT_STATED` in
/// src/languages/contract.ts.
const REASON_NOT_STATED: &str = "not-stated";
/// The strategies a layer's calls were resolved by: `RESOLUTION_STRATEGIES` in src/types.ts.
const TYPE_BASED: &str = "type-based";
const NAME_BASED: &str = "name-based";
/// What a type-based layer says when some languages reached their type tool and others fell back
/// to name-based resolution; the notes say which.
pub const MIXED: &str = "mixed";

/// The `layers` row of one layer, the columns stats reads.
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

/// A layer's calls by state.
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
    let mut row = row;
    row.strategy = resolved_strategy(read, layer, &row.strategy, row.strategy_note.as_deref())?;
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

/// A layer's calls by state: a call is counted once, on its first row, which alone carries its
/// state.
pub fn calls_of(db: &Connection, layer: &str) -> rusqlite::Result<CallCounts> {
    let mut statement = db.prepare("SELECT call_state AS state, count(*) AS n FROM edges WHERE layer = ? AND call_state IS NOT NULL GROUP BY call_state")?;
    let rows = statement
        .query_map([layer], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(counts_of(&rows))
}

/// Call counts from rows of a call state and how many calls are in it,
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

/// Unresolved calls by reason, most first, then by name; a call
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

/// The strategy the layer's calls were resolved by. A layer asked to be type-based is name-based
/// when none of its calls was resolved by a type tool, mixed when some were and a language with a
/// tool fell back to name-based resolution (its note says so), and type-based otherwise: a
/// language with no tool at all leaves it type-based. A layer asked to be name-based says so.
pub fn resolved_strategy(
    db: &Connection,
    layer: &str,
    asked: &str,
    strategy_note: Option<&str>,
) -> rusqlite::Result<String> {
    let parts = notes::note_parts(strategy_note);
    let fell_back: Vec<&String> = parts
        .iter()
        .filter(|part| part.ends_with(notes::NAME_BASED_FALLBACK))
        .collect();
    if asked != TYPE_BASED || fell_back.is_empty() {
        return Ok(asked.to_string());
    }
    // Every read asks this, so it reads only the code of the languages a tool may have resolved: with
    // none, a look at every edge of the layer would find nothing. An older build's note is prose that
    // may join several languages' parts, so it rules no language out.
    let by_name: Vec<&str> = if strategy_note.is_some_and(|note| note.starts_with('[')) {
        fell_back
            .iter()
            .flat_map(|part| notes::languages_by_name(part))
            .collect()
    } else {
        Vec::new()
    };
    let any_type_based: bool = db.query_row(
        "SELECT EXISTS (SELECT 1 FROM files f
            CROSS JOIN symbols s ON s.layer = f.layer AND s.path = f.path
            CROSS JOIN edges e ON e.src_id = s.id
          WHERE f.layer = ? AND f.lang NOT IN (SELECT value FROM json_each(?))
            AND e.call_state IS NOT NULL AND e.strategy = 'type-based')",
        rusqlite::params![layer, serde_json::json!(by_name).to_string()],
        |row| row.get(0),
    )?;
    let tool_fell_back = fell_back
        .iter()
        .any(|part| !part.ends_with(notes::NO_LANGUAGE_TOOL));
    Ok(match (any_type_based, tool_fell_back) {
        (false, _) => NAME_BASED,
        (true, true) => MIXED,
        (true, false) => TYPE_BASED,
    }
    .to_string())
}

/// Counts most first, then by name. The names are the reason slugs of src/languages/contract.ts,
/// lowercase letters and hyphens, on which a byte compare orders as `localeCompare` does.
fn sort_counts(counts: &mut [(String, i64)]) {
    counts.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
}

#[cfg(test)]
mod tests {
    use super::{resolved_strategy, sort_counts};
    use rusqlite::Connection;

    /// A layer with one file for each language of `calls`, holding a call resolved by its strategy.
    fn layer_with(calls: &[(&str, &str)]) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE files (layer TEXT, path TEXT, lang TEXT);
             CREATE TABLE symbols (id INTEGER PRIMARY KEY, layer TEXT, path TEXT);
             CREATE TABLE edges (layer TEXT, src_id INTEGER, call_state TEXT, strategy TEXT);",
        )
        .unwrap();
        for (id, (lang, strategy)) in (1_i64..).zip(calls) {
            db.execute("INSERT INTO files VALUES ('base', ?1, ?1)", [lang])
                .unwrap();
            db.execute("INSERT INTO symbols VALUES (?1, 'base', ?2)", (id, lang))
                .unwrap();
            // A reference that is no call says nothing of how calls were resolved.
            db.execute(
                "INSERT INTO edges VALUES ('base', ?1, 'unresolved', ?2), ('base', ?1, NULL, 'type-based')",
                (id, strategy),
            )
            .unwrap();
        }
        db
    }

    const TS_FELL_BACK: &str =
        "typescript: the TypeScript compiler cannot run (it is missing), so name-based resolution";
    const PY_FELL_BACK: &str = "python: Pyrefly failed (it crashed), so name-based resolution";
    const BASH: &str = "bash: no language tool, so name-based resolution";

    fn note(parts: &[&str]) -> String {
        serde_json::to_string(parts).unwrap()
    }

    #[test]
    fn a_type_based_layer_whose_every_language_fell_back_says_name_based() {
        let db = layer_with(&[("typescript", "name-based"), ("python", "name-based")]);
        let note = note(&[BASH, TS_FELL_BACK, PY_FELL_BACK]);
        assert_eq!(
            resolved_strategy(&db, "base", "type-based", Some(&note)).unwrap(),
            "name-based"
        );
    }

    #[test]
    fn a_type_based_layer_where_only_some_languages_reached_their_tool_says_mixed() {
        let db = layer_with(&[("python", "type-based"), ("typescript", "name-based")]);
        let note = note(&[
            TS_FELL_BACK,
            "python: the user's own Pyrefly, so type-based resolution",
        ]);
        assert_eq!(
            resolved_strategy(&db, "base", "type-based", Some(&note)).unwrap(),
            "mixed"
        );
    }

    #[test]
    fn a_note_on_some_files_or_in_an_older_builds_prose_rules_no_language_out() {
        let db = layer_with(&[("python", "type-based"), ("typescript", "name-based")]);
        let scripts = "python: 1 script with no .py ending, such as serve, is beside a module of the same name, so name-based resolution";
        for stored in [
            note(&[scripts, TS_FELL_BACK]),
            format!("python: Pyrefly said (x); {TS_FELL_BACK}"),
        ] {
            assert_eq!(
                resolved_strategy(&db, "base", "type-based", Some(&stored)).unwrap(),
                "mixed"
            );
        }
    }

    #[test]
    fn a_layer_whose_tools_all_ran_says_type_based_and_a_name_based_one_says_name_based() {
        let db = layer_with(&[("python", "type-based"), ("typescript", "name-based")]);
        assert_eq!(
            resolved_strategy(&db, "base", "type-based", None).unwrap(),
            "type-based"
        );
        // A language with no tool has none to reach.
        let bash = note(&[BASH]);
        assert_eq!(
            resolved_strategy(&db, "base", "type-based", Some(&bash)).unwrap(),
            "type-based"
        );
        assert_eq!(
            resolved_strategy(
                &layer_with(&[("bash", "name-based")]),
                "base",
                "name-based",
                None
            )
            .unwrap(),
            "name-based"
        );
    }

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
