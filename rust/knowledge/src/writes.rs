//! The writes and reads of the areas that the planner's tools run: setting and removing an area,
//! the areas of paths and their flags, and writing an area's placements, without duplicates and
//! with those whose symbol is missing named.
use crate::areas::{ensure_tests_area, symbol_present, test_files_of};
use crate::clock::{new_id, now_iso};
use crate::{PROGRAM_NAME, checked_layer, layer_words};
use code_graph_read::AreaAnswer;
use code_graph_read::area_list::{area_answer, area_answers, unplaced};
use code_graph_read::areas::{Area, TESTS_AREA, glob_matcher, holds, layer_files, list_areas};
use code_graph_read::js_json;
use code_graph_read::js_text::js_trim;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// A function or a class an area holds by name.
#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Placement {
    pub path: String,
    pub qualified_name: String,
}

/// What `upsertArea` is given.
#[derive(Deserialize)]
pub struct AreaInput {
    pub name: String,
    pub purpose: String,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub parent: Option<String>,
    pub symbols: Option<Vec<Placement>>,
}

/// What a write answers: the row written, the name removed, or why it was refused.
#[derive(Serialize)]
#[serde(untagged)]
pub enum Written<T> {
    Area { area: T },
    Database { database: T },
    Removed { removed: String },
    Refused { reason: String },
}

fn refused<T>(reason: String) -> rusqlite::Result<Written<T>> {
    Ok(Written::Refused { reason })
}

/// Why no new `entry`, an area or a concept, is written under `name`: it is blank, or starts or ends
/// with white space, which no reader sees. One the graph holds already is still replaced.
pub(crate) fn name_refusal(entry: &str, name: &str) -> Option<String> {
    let bare = js_trim(name);
    if bare.is_empty() {
        return Some(format!("the name of {entry} must not be blank"));
    }
    (bare != name).then(|| {
        format!(
            "the name of {entry} must not start or end with white space, got {}; write it as {}",
            js_json::stringify(&name.into()),
            js_json::stringify(&bare.into())
        )
    })
}

/// `placementText`: `path#QualifiedName`.
fn placement_text(placement: &Placement) -> String {
    format!("{}#{}", placement.path, placement.qualified_name)
}

/// `distinctPlacements`: each placement once, at the place first given, as a JavaScript `Map` keeps
/// the first key's place and the last value set for it.
pub(crate) fn distinct_placements(placements: &[Placement]) -> Vec<Placement> {
    let mut at: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<Placement> = Vec::new();
    for placement in placements {
        match at.get(&placement_text(placement)) {
            Some(&index) => out[index] = placement.clone(),
            None => {
                at.insert(placement_text(placement), out.len());
                out.push(placement.clone());
            }
        }
    }
    out
}

/// `writeLanes`: the lane of every file of every layer from the "tests" area.
pub(crate) fn write_lanes(db: &Connection) -> rusqlite::Result<()> {
    let paths: Vec<String> = db
        .prepare("SELECT DISTINCT path FROM files")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let tests: std::collections::HashSet<String> = test_files_of(db, &paths)?.into_iter().collect();
    let mut update = db.prepare("UPDATE files SET lane = ? WHERE path = ? AND lane <> ?")?;
    for path in &paths {
        let lane = if tests.contains(path) {
            "test"
        } else {
            "product"
        };
        update.execute(params![lane, path, lane])?;
    }
    Ok(())
}

/// `upsertArea`: writes an area, replacing the one of the same name and its placements, as `actor`
/// (its JSON text) at `commit`; or the refusal of `AreaRefusal`.
pub fn upsert_area(
    db: &Connection,
    actor: &str,
    input: &AreaInput,
    commit: &str,
) -> rusqlite::Result<Written<AreaAnswer>> {
    ensure_tests_area(db, PROGRAM_NAME)?;
    let layer = checked_layer(db)?;
    let files = layer_files(db, &layer)?;
    let existing = area_answer(db, &input.name)?;
    if existing.is_none()
        && let Some(reason) = name_refusal("an area", &input.name)
    {
        return refused(reason);
    }
    let builtin = existing.as_ref().is_some_and(|area| area.builtin);
    let placements = distinct_placements(input.symbols.as_deref().unwrap_or_default());
    let name = &input.name;
    if !builtin && input.include.is_empty() && placements.is_empty() {
        return refused(format!(
            "the area {name} needs at least one pattern to include or one symbol placed by name"
        ));
    }
    let mut missing = Vec::new();
    for placement in &placements {
        if !symbol_present(db, &layer, &placement.path, &placement.qualified_name)? {
            missing.push(placement_text(placement));
        }
    }
    if !missing.is_empty() {
        return refused(format!(
            "these symbols are not in {}: {}",
            layer_words(&layer),
            missing.join(", ")
        ));
    }
    let empty: Vec<&str> = input
        .include
        .iter()
        .filter(|pattern| {
            let matcher = glob_matcher(pattern);
            !files.iter().any(|file| matcher.is_match(file))
        })
        .map(String::as_str)
        .collect();
    if !empty.is_empty() {
        return refused(format!(
            "these patterns match no file of {}: {}",
            layer_words(&layer),
            empty.join(", ")
        ));
    }
    let mut parent_id: Option<String> = None;
    if let Some(parent_name) = &input.parent {
        if builtin {
            return refused(format!(
                "the area {TESTS_AREA} is built in and has no parent"
            ));
        }
        let Some(parent) = area_answer(db, parent_name)? else {
            return refused(format!(
                "no area {parent_name} to nest under; write it first"
            ));
        };
        if &parent.name == name {
            return refused("an area cannot be its own parent".to_string());
        }
        if let Some(grand) = &parent.parent {
            return refused(format!(
                "the area {} is nested in {grand} already; areas nest one level deep",
                parent.name
            ));
        }
        parent_id = Some(parent.id);
    }
    if let (Some(existing), Some(_)) = (&existing, &parent_id) {
        let children: Vec<String> = db
            .prepare("SELECT name FROM areas WHERE parent_id = ?")?
            .query_map(params![existing.id], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        if !children.is_empty() {
            return refused(format!(
                "the area {name} has areas nested in it ({}), so it cannot be nested itself",
                children.join(", ")
            ));
        }
    }
    let rule = Area::rule(input.include.clone(), &input.exclude, builtin);
    let count = files.iter().filter(|file| holds(&rule, file)).count();
    if count == 0 && placements.is_empty() {
        return refused(format!(
            "the area {name} would hold no file: its exclude patterns leave out every file it includes"
        ));
    }
    let count = i64::try_from(count).unwrap_or(i64::MAX);
    let now = now_iso();
    let include = serde_json::to_string(&input.include).unwrap_or_default();
    let exclude = serde_json::to_string(&input.exclude).unwrap_or_default();
    let id = match &existing {
        Some(existing) => {
            db.execute(
                "UPDATE areas SET purpose = ?, parent_id = ?, include = ?, exclude = ?, status = 'ok', status_reason = NULL, file_count = ?, written_count = ?, checked_sha = ?, updated_by = ?, updated_at = ? WHERE id = ?",
                params![input.purpose, parent_id, include, exclude, count, count, commit, actor, now, existing.id],
            )?;
            existing.id.clone()
        }
        None => {
            let id = new_id();
            db.execute(
                "INSERT INTO areas (id, name, purpose, parent_id, include, exclude, builtin, status, file_count, written_count, checked_sha, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 'ok', ?, ?, ?, ?, ?, ?, ?)",
                params![id, name, input.purpose, parent_id, include, exclude, count, count, commit, actor, actor, now, now],
            )?;
            id
        }
    };
    db.execute("DELETE FROM area_placements WHERE area_id = ?", params![id])?;
    for (ordinal, placement) in placements.iter().enumerate() {
        db.execute(
            "INSERT INTO area_placements (area_id, ordinal, path, qualified_name, present) VALUES (?, ?, ?, ?, 1)",
            params![id, i64::try_from(ordinal).unwrap_or(i64::MAX), placement.path, placement.qualified_name],
        )?;
    }
    if builtin {
        write_lanes(db)?;
    }
    match area_answer(db, name)? {
        Some(area) => Ok(Written::Area { area }),
        None => Err(rusqlite::Error::QueryReturnedNoRows),
    }
}

/// `removeArea`: removes an area by id or name; "tests" stays, and an area with nested ones is refused.
pub fn remove_area(db: &Connection, name: &str) -> rusqlite::Result<Written<AreaAnswer>> {
    let Some(area) = area_answer(db, name)? else {
        return refused(format!("no area {name} in the code graph"));
    };
    if area.builtin {
        return refused(format!(
            "the area {TESTS_AREA} is built in and cannot be removed; write its patterns to change what it holds"
        ));
    }
    let children: Vec<String> = db
        .prepare("SELECT name FROM areas WHERE parent_id = ? ORDER BY name")?
        .query_map(params![area.id], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    if !children.is_empty() {
        return refused(format!(
            "the area {} has areas nested in it ({}); remove them or move them first",
            area.name,
            children.join(", ")
        ));
    }
    db.execute("DELETE FROM areas WHERE id = ?", params![area.id])?;
    Ok(Written::Removed { removed: area.name })
}

/// `areasOf`: each path once, in the order given, with its areas, its main area first.
pub fn areas_of(db: &Connection, paths: &[String]) -> rusqlite::Result<Vec<(String, Vec<String>)>> {
    let areas = list_areas(db)?;
    let asked: Vec<&str> = paths.iter().map(String::as_str).collect();
    let mut by_path = code_graph_read::areas::areas_of(db, &areas, &asked)?;
    let mut out = Vec::new();
    for path in paths {
        if let Some(names) = by_path.remove(path.as_str()) {
            out.push((path.clone(), names));
        }
    }
    Ok(out)
}

/// `mainAreasOfPaths`: the main area of each file of the `checked_layer` that is a path given or under a
/// folder given, each area once, in the order of the files' paths.
pub fn main_areas_of_paths(db: &Connection, paths: &[String]) -> rusqlite::Result<Vec<String>> {
    let named: Vec<String> = layer_files(db, &checked_layer(db)?)?
        .into_iter()
        .filter(|file| {
            paths.iter().any(|p| {
                file == p
                    || file
                        .strip_prefix(p.as_str())
                        .is_some_and(|rest| rest.starts_with('/'))
            })
        })
        .collect();
    let mut main: Vec<String> = Vec::new();
    for (_, areas) in areas_of(db, &named)? {
        if let Some(first) = areas.into_iter().next()
            && !main.contains(&first)
        {
            main.push(first);
        }
    }
    Ok(main)
}

/// `AreaFlags`: how many files are in no area, and the areas marked broken or for review.
#[derive(Serialize)]
pub struct AreaFlags {
    pub unplaced: i64,
    pub broken: Vec<String>,
    pub review: Vec<String>,
}

/// `areaFlags`: what the last re-check left for the planner on `layer`.
pub fn area_flags(db: &Connection, layer: &str) -> rusqlite::Result<AreaFlags> {
    let areas = area_answers(db)?;
    let named = |status: &str| -> Vec<String> {
        areas
            .iter()
            .filter(|area| area.status == status)
            .map(|area| area.name.clone())
            .collect()
    };
    Ok(AreaFlags {
        unplaced: unplaced(db, layer, 0.0)?.count,
        broken: named("broken"),
        review: named("review"),
    })
}
