//! The areas as code_graph_area_list lists them, read as graph.db stores them and never written:
//! `listAreas` and `unplacedFiles` in src/knowledge/areas.ts, with `placementsOf` and the
//! `filesPlacedIn` of every area in src/knowledge/area-placements.ts.
use crate::areas::{holds, layer_files, list_areas};
use crate::{lookup_error, open_graph};
use napi::bindgen_prelude::Result;
use napi_derive::napi;
use rusqlite::{Connection, params};
use std::collections::HashSet;

/// How many unplaced files `unplacedFiles` lists when no limit is given.
const DEFAULT_UNPLACED_LIMIT: f64 = 50.0;

/// A function or a class an area holds by name, with whether the last re-check found it.
#[napi(object)]
pub struct AreaPlacement {
    pub path: String,
    pub qualified_name: String,
    pub present: bool,
}

/// An area as `listAreas` gives it: `Area` in src/knowledge/areas.ts.
#[napi(object, use_nullable = true)]
pub struct AreaAnswer {
    pub id: String,
    pub name: String,
    pub purpose: String,
    pub parent: Option<String>,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub placements: Vec<AreaPlacement>,
    pub builtin: bool,
    pub status: String,
    pub status_reason: Option<String>,
    pub files: i64,
    pub files_when_written: i64,
    pub checked_sha: Option<String>,
    pub updated_at: String,
}

/// The files of a layer in no area, and how many there are.
#[napi(object)]
pub struct UnplacedFiles {
    pub count: i64,
    pub files: Vec<String>,
}

/// An area's patterns, stored as a JSON array of strings.
fn patterns(json: &str) -> rusqlite::Result<Vec<String>> {
    serde_json::from_str(json).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })
}

/// `placementsOf`: the area's placements in the order written.
fn placements_of(db: &Connection, area_id: &str) -> rusqlite::Result<Vec<AreaPlacement>> {
    db.prepare_cached(
        "SELECT path, qualified_name, present FROM area_placements WHERE area_id = ? ORDER BY ordinal",
    )?
    .query_map(params![area_id], |row| {
        Ok(AreaPlacement {
            path: row.get(0)?,
            qualified_name: row.get(1)?,
            present: row.get::<_, i64>(2)? == 1,
        })
    })?
    .collect()
}

/// `listAreas`: every area, the built-in one first, then by name.
fn areas(db: &Connection) -> rusqlite::Result<Vec<AreaAnswer>> {
    let mut statement = db.prepare(
        "SELECT a.id, a.name, a.purpose, (SELECT p.name FROM areas p WHERE p.id = a.parent_id),
           a.include, a.exclude, a.builtin, a.status, a.status_reason, a.file_count,
           a.written_count, a.checked_sha, a.updated_at
         FROM areas a ORDER BY a.builtin DESC, a.name",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(AreaAnswer {
            id: row.get(0)?,
            name: row.get(1)?,
            purpose: row.get(2)?,
            // A parent_id whose area is gone has no name, as `load` gives null.
            parent: row.get(3)?,
            include: patterns(&row.get::<_, String>(4)?)?,
            exclude: patterns(&row.get::<_, String>(5)?)?,
            placements: Vec::new(),
            builtin: row.get::<_, i64>(6)? == 1,
            status: row.get(7)?,
            status_reason: row.get(8)?,
            files: row.get(9)?,
            files_when_written: row.get(10)?,
            checked_sha: row.get(11)?,
            updated_at: row.get(12)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        let mut area = row?;
        area.placements = placements_of(db, &area.id)?;
        out.push(area);
    }
    Ok(out)
}

/// `files.slice(0, limit)` as JavaScript cuts: the limit truncated toward zero, a negative one
/// counted from the end, NaN as zero.
fn js_slice_end(len: usize, limit: f64) -> usize {
    if limit.is_nan() {
        return 0;
    }
    let limit = limit.trunc();
    let len_f = len as f64;
    let end = if limit < 0.0 {
        (len_f + limit).max(0.0)
    } else {
        limit.min(len_f)
    };
    // `end` is a whole number from 0 to `len`.
    end as usize
}

/// `unplacedFiles`: the files of the layer no area's rule holds and no area places a symbol in.
fn unplaced(db: &Connection, layer: &str, limit: f64) -> rusqlite::Result<UnplacedFiles> {
    let areas = list_areas(db)?;
    let files = layer_files(db, layer)?;
    let placed: HashSet<String> = db
        .prepare_cached(
            "SELECT DISTINCT p.path FROM area_placements p JOIN symbols s ON s.layer = ? AND s.path = p.path AND s.qualified_name = p.qualified_name",
        )?
        .query_map(params![layer], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let unplaced: Vec<String> = files
        .into_iter()
        .filter(|file| !placed.contains(file) && !areas.iter().any(|area| holds(area, file)))
        .collect();
    let count = i64::try_from(unplaced.len()).unwrap_or(i64::MAX);
    let end = js_slice_end(unplaced.len(), limit);
    Ok(UnplacedFiles {
        count,
        files: unplaced.into_iter().take(end).collect(),
    })
}

/// Every area of the graph at `db_file`, as `listAreas(db)` answers.
#[napi(js_name = "listAreas")]
pub fn list_areas_of(db_file: String) -> Result<Vec<AreaAnswer>> {
    let db = open_graph(&db_file)?;
    let read = db
        .unchecked_transaction()
        .map_err(|error| lookup_error(&db_file, error))?;
    areas(&read).map_err(|error| lookup_error(&db_file, error))
}

/// The files of `layer` in no area and how many there are, at most `limit` listed (50 when
/// absent), as `unplacedFiles(db, layer, limit)` answers.
#[napi(js_name = "unplacedFiles")]
pub fn unplaced_files(db_file: String, layer: String, limit: Option<f64>) -> Result<UnplacedFiles> {
    let db = open_graph(&db_file)?;
    let read = db
        .unchecked_transaction()
        .map_err(|error| lookup_error(&db_file, error))?;
    unplaced(&read, &layer, limit.unwrap_or(DEFAULT_UNPLACED_LIMIT))
        .map_err(|error| lookup_error(&db_file, error))
}

#[cfg(test)]
mod tests {
    use super::js_slice_end;

    #[test]
    fn the_limit_cuts_as_slice_cuts() {
        assert_eq!(js_slice_end(5, 50.0), 5);
        assert_eq!(js_slice_end(5, 2.0), 2);
        assert_eq!(js_slice_end(5, 0.0), 0);
        assert_eq!(js_slice_end(5, 2.9), 2);
        assert_eq!(js_slice_end(5, -2.0), 3);
        assert_eq!(js_slice_end(5, -9.0), 0);
        assert_eq!(js_slice_end(5, f64::NAN), 0);
        assert_eq!(js_slice_end(5, f64::INFINITY), 5);
        assert_eq!(js_slice_end(5, f64::NEG_INFINITY), 0);
    }
}
