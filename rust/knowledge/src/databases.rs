//! The project's named SQL databases as the planner writes and reads them: `listDatabases`,
//! `getDatabase`, `upsertDatabase`, `removeDatabase` and `databaseOfPath` in src/knowledge/databases.ts, each writing
//! the rows its TypeScript twin writes and answering what it answers, refusals in the same words.
use crate::BASE_LAYER;
use crate::clock::{new_id, now_iso};
use crate::writes::Written;
use code_graph_read::areas::{glob_matcher, layer_files, patterns};
use code_graph_read::js_json;
use code_graph_read::js_text::{js_trim, utf16_compare};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

/// A named database: `NamedDatabase` in src/knowledge/databases.ts.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NamedDatabase {
    pub id: String,
    pub name: String,
    pub purpose: String,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub updated_at: String,
}

/// What `upsertDatabase` is given.
#[derive(Deserialize)]
pub struct DatabaseInput {
    pub name: String,
    pub purpose: String,
    pub include: Vec<String>,
    pub exclude: Option<Vec<String>>,
}

const COLUMNS: &str = "SELECT id, name, purpose, include, exclude, updated_at FROM databases";

fn load(row: &Row) -> rusqlite::Result<NamedDatabase> {
    Ok(NamedDatabase {
        id: row.get(0)?,
        name: row.get(1)?,
        purpose: row.get(2)?,
        include: patterns(&row.get::<_, String>(3)?)?,
        exclude: patterns(&row.get::<_, String>(4)?)?,
        updated_at: row.get(5)?,
    })
}

/// `listDatabases`: the named databases, by name.
pub fn list_databases(db: &Connection) -> rusqlite::Result<Vec<NamedDatabase>> {
    db.prepare(&format!("{COLUMNS} ORDER BY name"))?
        .query_map([], load)?
        .collect()
}

/// `getDatabase`: the database whose id or name is `id_or_name`, or none.
pub fn get_database(db: &Connection, id_or_name: &str) -> rusqlite::Result<Option<NamedDatabase>> {
    db.prepare(&format!("{COLUMNS} WHERE id = ? OR name = ?"))?
        .query_row(params![id_or_name, id_or_name], load)
        .optional()
}

/// `databaseHolds`: one include pattern matches the path and no exclude pattern does.
struct Holds {
    include: Vec<Regex>,
    exclude: Vec<Regex>,
}

impl Holds {
    fn new(include: &[String], exclude: &[String]) -> Holds {
        let matchers = |all: &[String]| all.iter().map(|p| glob_matcher(p)).collect();
        Holds {
            include: matchers(include),
            exclude: matchers(exclude),
        }
    }

    fn path(&self, path: &str) -> bool {
        self.include.iter().any(|m| m.is_match(path))
            && !self.exclude.iter().any(|m| m.is_match(path))
    }
}

/// `databaseOfPath`: the database each path's statements belong to, or none: the first by name
/// (as JavaScript's `<` orders them) whose patterns hold it, each path matched once.
pub fn database_of_path(databases: &[NamedDatabase]) -> impl FnMut(&str) -> Option<String> + use<> {
    let mut by_name: Vec<&NamedDatabase> = databases.iter().collect();
    by_name.sort_by(|a, b| utf16_compare(&a.name, &b.name));
    let holds: Vec<(String, Holds)> = by_name
        .into_iter()
        .map(|d| (d.name.clone(), Holds::new(&d.include, &d.exclude)))
        .collect();
    let mut cache: HashMap<String, Option<String>> = HashMap::new();
    move |path| {
        cache
            .entry(path.to_string())
            .or_insert_with(|| {
                holds
                    .iter()
                    .find(|(_, h)| h.path(path))
                    .map(|(name, _)| name.clone())
            })
            .clone()
    }
}

fn json_text(value: Value) -> String {
    js_json::stringify(&value)
}

/// `upsertDatabase`: writes a database as `actor` (its JSON text), replacing the one of the same
/// name; or the refusal of `DatabaseRefusal`.
pub fn upsert_database(
    db: &Connection,
    actor: &str,
    input: &DatabaseInput,
) -> rusqlite::Result<Written<NamedDatabase>> {
    let refused = |reason: String| Ok(Written::Refused { reason });
    let name = js_trim(&input.name);
    let purpose = js_trim(&input.purpose);
    let given_exclude = input.exclude.clone().unwrap_or_default();
    let include: Vec<String> = input
        .include
        .iter()
        .map(|p| js_trim(p).to_string())
        .collect();
    let exclude: Vec<String> = given_exclude
        .iter()
        .map(|p| js_trim(p).to_string())
        .collect();
    if name.is_empty() {
        return refused(format!("a database needs a name, got \"{}\"", input.name));
    }
    if purpose.is_empty() {
        return refused(format!("the database {name} needs a one-line purpose"));
    }
    if purpose.contains(['\r', '\n']) {
        return refused(format!(
            "the database {name}'s purpose must be one line, got {}",
            json_text(Value::String(input.purpose.clone()))
        ));
    }
    if include.is_empty() {
        return refused(format!(
            "the database {name} needs at least one pattern saying where its creating statements are written"
        ));
    }
    if include.iter().chain(&exclude).any(String::is_empty) {
        let given: Vec<Value> = input
            .include
            .iter()
            .chain(&given_exclude)
            .map(|p| Value::String(p.clone()))
            .collect();
        return refused(format!(
            "the database {name}'s patterns must not be blank, got {}",
            json_text(Value::Array(given))
        ));
    }
    let files = layer_files(db, BASE_LAYER)?;
    let holds = Holds::new(&include, &exclude);
    for other in list_databases(db)? {
        if other.name == name {
            continue;
        }
        let other_holds = Holds::new(&other.include, &other.exclude);
        if let Some(shared) = files
            .iter()
            .find(|file| holds.path(file) && other_holds.path(file))
        {
            return refused(format!(
                "the databases {name} and {} would both hold {shared}; a statement belongs to one database, so leave the file out of one of them with an exclude pattern",
                other.name
            ));
        }
    }
    let now = now_iso();
    let include_text = serde_json::to_string(&include).unwrap_or_default();
    let exclude_text = serde_json::to_string(&exclude).unwrap_or_default();
    match get_database(db, name)? {
        Some(existing) => db.execute(
            "UPDATE databases SET purpose = ?, include = ?, exclude = ?, updated_by = ?, updated_at = ? WHERE id = ?",
            params![purpose, include_text, exclude_text, actor, now, existing.id],
        )?,
        None => db.execute(
            "INSERT INTO databases (id, name, purpose, include, exclude, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![new_id(), name, purpose, include_text, exclude_text, actor, actor, now, now],
        )?,
    };
    match get_database(db, name)? {
        Some(database) => Ok(Written::Database { database }),
        None => Err(rusqlite::Error::QueryReturnedNoRows),
    }
}

/// `removeDatabase`: removes a database by name or id.
pub fn remove_database(db: &Connection, name: &str) -> rusqlite::Result<Written<NamedDatabase>> {
    let Some(database) = get_database(db, js_trim(name))? else {
        return Ok(Written::Refused {
            reason: format!("no database {name} in the code graph"),
        });
    };
    db.execute("DELETE FROM databases WHERE id = ?", params![database.id])?;
    Ok(Written::Removed {
        removed: database.name,
    })
}
