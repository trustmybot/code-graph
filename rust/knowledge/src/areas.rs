//! The re-check of the areas and their placements against a layer, the test files of a layer, and
//! the built-in "tests" area, made when missing. An area's rule (its
//! patterns, the glob and the test rule) is code-graph-read's, so a lookup and a re-check hold the
//! same files.
use crate::clock::{new_id, now_iso};
use crate::{PROGRAM_NAME, short_commit};
use code_graph_read::areas::{Area, TESTS_AREA, holds, layer_files, list_areas, patterns};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::{HashMap, HashSet};

/// What the built-in "tests" area is for.
pub(crate) const TESTS_PURPOSE: &str =
    "Test code: every file the test rule matches, by the common conventions of each language.";

/// `ensureTestsArea`: writes the built-in "tests" area, as `program` wrote it, unless the graph has it.
pub fn ensure_tests_area(db: &Connection, program: &str) -> rusqlite::Result<()> {
    let present = db
        .query_row("SELECT 1 FROM areas WHERE name = ?", [TESTS_AREA], |_| {
            Ok(())
        })
        .optional()?;
    if present.is_some() {
        return Ok(());
    }
    let now = now_iso();
    let who = serde_json::Value::String(program.to_string()).to_string();
    db.execute(
        "INSERT INTO areas (id, name, purpose, parent_id, include, exclude, builtin, status, file_count, written_count, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, NULL, '[]', '[]', 1, 'ok', 0, 0, ?, ?, ?, ?)",
        params![new_id(), TESTS_AREA, TESTS_PURPOSE, who, who, now, now],
    )?;
    Ok(())
}

/// `testFilesOf`: the paths that are test files by the "tests" area, in the order given, each once:
/// the test rule plus its include patterns, less its exclude patterns. A graph with no "tests" area
/// answers by the test rule alone.
pub fn test_files_of(db: &Connection, paths: &[String]) -> rusqlite::Result<Vec<String>> {
    let row: Option<(String, String)> = db
        .query_row(
            "SELECT include, exclude FROM areas WHERE builtin = 1 AND name = ?",
            [TESTS_AREA],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (include, exclude) = match row {
        Some((include, exclude)) => (patterns(&include)?, patterns(&exclude)?),
        None => (Vec::new(), Vec::new()),
    };
    let tests = Area::rule(include, &exclude, true);
    let mut seen = HashSet::new();
    Ok(paths
        .iter()
        .filter(|path| holds(&tests, path) && seen.insert(path.as_str()))
        .cloned()
        .collect())
}

/// `symbolPresent`: whether `layer` holds a symbol of the path and exact qualified name.
pub(crate) fn symbol_present(
    db: &Connection,
    layer: &str,
    path: &str,
    qualified_name: &str,
) -> rusqlite::Result<bool> {
    if qualified_name.is_empty() {
        return Ok(false);
    }
    db.prepare_cached("SELECT 1 FROM symbols WHERE layer = ? AND path = ? AND qualified_name = ?")?
        .query_row(params![layer, path, qualified_name], |_| Ok(()))
        .optional()
        .map(|found| found.is_some())
}

/// `recheckPlacements`: marks whether each placement's symbol is in `layer`, and answers the
/// placements gone, as `path#QualifiedName`, by area id.
fn recheck_placements(
    db: &Connection,
    layer: &str,
) -> rusqlite::Result<HashMap<String, Vec<String>>> {
    let rows: Vec<(String, i64, String, String)> = db
        .prepare("SELECT area_id, ordinal, path, qualified_name FROM area_placements ORDER BY area_id, ordinal")?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut gone: HashMap<String, Vec<String>> = HashMap::new();
    for (area_id, ordinal, path, qualified_name) in rows {
        let present = symbol_present(db, layer, &path, &qualified_name)?;
        db.prepare_cached(
            "UPDATE area_placements SET present = ? WHERE area_id = ? AND ordinal = ?",
        )?
        .execute(params![i64::from(present), area_id, ordinal])?;
        if !present {
            gone.entry(area_id)
                .or_default()
                .push(format!("{path}#{qualified_name}"));
        }
    }
    Ok(gone)
}

/// `recheckAreas`: re-checks every area against `layer`, built at `commit`, after writing the
/// "tests" area as `program` (`PROGRAM_NAME` when none) if the graph lacks it. An area that matches
/// no file, or places a symbol gone, is broken; one whose size moved by more than a quarter since it
/// was written is for review.
pub fn recheck_areas(
    db: &Connection,
    layer: &str,
    commit: &str,
    program: Option<&str>,
) -> rusqlite::Result<()> {
    ensure_tests_area(db, program.unwrap_or(PROGRAM_NAME))?;
    let files = layer_files(db, layer)?;
    let gone = recheck_placements(db, layer)?;
    // An imported area (`transfer`) has no size until a check finds files its patterns include: this one
    // gives it, unless they are still absent. A size of 0 a write or a check gave it stays.
    let unsized_yet: HashSet<String> = db
        .prepare("SELECT id FROM areas WHERE checked_sha IS NULL AND written_count = 0")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let written: HashMap<String, i64> = db
        .prepare("SELECT id, written_count FROM areas")?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let at = short_commit(commit);
    for area in list_areas(db)? {
        let count = i64::try_from(files.iter().filter(|file| holds(&area, file)).count())
            .unwrap_or(i64::MAX);
        let is_unsized = unsized_yet.contains(area.id()) && !area.builtin();
        let is_absent = area.includes_any() && !files.iter().any(|file| area.includes(file));
        let when_written = if is_unsized {
            db.prepare_cached("UPDATE areas SET written_count = ? WHERE id = ?")?
                .execute(params![count, area.id()])?;
            count
        } else {
            written.get(area.id()).copied().unwrap_or(0)
        };
        let moved = (count - when_written).abs();
        let mut broken = Vec::new();
        if count == 0 && !area.builtin() && area.includes_any() {
            broken.push("matches no file".to_string());
        }
        if let Some(symbols) = gone.get(area.id()) {
            broken.push(format!("places symbols gone: {}", symbols.join(", ")));
        }
        let (status, reason) = if !broken.is_empty() {
            ("broken", Some(format!("{} at {at}", broken.join("; "))))
        } else if !area.builtin() && moved * 4 > when_written {
            (
                "review",
                Some(format!(
                    "holds {count} files at {at}, {when_written} when it was written; look at its patterns"
                )),
            )
        } else {
            ("ok", None)
        };
        db.prepare_cached(
            "UPDATE areas SET status = ?, status_reason = ?, file_count = ?, checked_sha = ? WHERE id = ?",
        )?
        .execute(params![
            status,
            reason,
            count,
            (!(is_unsized && is_absent)).then_some(commit),
            area.id()
        ])?;
    }
    Ok(())
}
