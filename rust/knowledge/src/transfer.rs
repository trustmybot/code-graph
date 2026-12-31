//! What people and agents declared in a graph, as one text: the areas with their placements, the
//! concepts with their anchors and design page, and the named databases. graph.db is the only other
//! place they are, and no rebuild can make them again. An export holds what was declared and nothing
//! the graph worked out (ids, authors, times, statuses, commits), so one content always gives the
//! same bytes. An import checks the whole text first (`parse_knowledge`), then writes it, replacing
//! by name, and keeps an entry whose code or page is gone, marked as a rebuild's re-check marks it.
use crate::areas::{TESTS_PURPOSE, ensure_tests_area, recheck_areas};
use crate::clock::{new_id, now_iso};
use crate::concepts::{design_page_text, recheck_concepts};
use crate::databases::{Holds, list_databases};
use crate::writes::{Placement, distinct_placements, write_lanes};
use crate::{PROGRAM_NAME, RecheckError, checked_layer, short_commit};
use code_graph_read::areas::{TESTS_AREA, layer_files, patterns};
use code_graph_read::js_text::js_trim;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde::de::{DeserializeSeed, Deserializer, Error, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fmt;

/// The version of the text's format. A change that this version's import would refuse or misread
/// takes the next number.
pub const FORMAT_VERSION: u64 = 1;

/// Everything declared in a graph, as an export writes it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Knowledge {
    format_version: u64,
    areas: Vec<DeclaredArea>,
    concepts: Vec<DeclaredConcept>,
    databases: Vec<DeclaredDatabase>,
}

#[derive(Serialize)]
struct DeclaredArea {
    name: String,
    purpose: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent: Option<String>,
    include: Vec<String>,
    exclude: Vec<String>,
    placements: Vec<Placement>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeclaredConcept {
    name: String,
    kind: String,
    body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    design_page: Option<String>,
    anchors: Vec<DeclaredAnchor>,
}

/// A symbol of a file, or the file itself when it names none.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeclaredAnchor {
    path: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    qualified_name: String,
}

#[derive(Serialize)]
struct DeclaredDatabase {
    name: String,
    purpose: String,
    include: Vec<String>,
    exclude: Vec<String>,
}

// ---- export

/// What the graph declares, as indented JSON ending in a newline: each group sorted by name, each
/// list in its stored order. The built-in "tests" area is among the areas, since `upsert_area` lets
/// its patterns be changed.
///
/// A graph of an older schema is read as it is, without the tables and the column its schema has not yet.
///
/// It reads the declared tables themselves and none of their indexes, so damage anywhere else in the
/// file does not stop it, and it fails whole on damage in them (`refuse_damaged_tables`).
pub fn export_knowledge(db: &Connection) -> rusqlite::Result<String> {
    let read = || -> rusqlite::Result<Knowledge> {
        Ok(Knowledge {
            format_version: FORMAT_VERSION,
            areas: declared_areas(db)?,
            concepts: declared_concepts(db)?,
            databases: declared_databases(db)?,
        })
    };
    let read = read();
    // Asked of a read that failed too: text cut by damage fails as text, not as damage.
    refuse_damaged_tables(db)?;
    let text = serde_json::to_string_pretty(&read?)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    Ok(text + "\n")
}

/// The tables that hold what people and agents declared, which an export reads, each with the first
/// schema that has it.
pub const DECLARED_TABLES: [(&str, i64); 5] = [
    ("areas", 1),
    ("concepts", 1),
    (CONCEPT_ANCHORS.name, 1),
    (AREA_PLACEMENTS.name, 20),
    ("databases", 22),
];

/// The first schema whose concepts have a design page.
const DESIGN_PAGE_SINCE: i64 = 17;

fn schema_version(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row("PRAGMA user_version", [], |row| row.get(0))
}

/// Whether the graph's schema is older than the first that has the declared table `table`. One its
/// schema has and the file lacks is damage, which the read of it then fails on.
fn predates(db: &Connection, table: &str) -> rusqlite::Result<bool> {
    let version = schema_version(db)?;
    Ok(DECLARED_TABLES
        .iter()
        .any(|(name, since)| *name == table && version < *since))
}

/// Fails with SQLite's own code for a damaged file when a declared table is damaged in a way that a
/// read of its rows need not meet: rows its index still holds and it lacks, or a page of it that
/// SQLite's integrity check refuses. Damage in an index alone is none, as an export reads no index.
fn refuse_damaged_tables(db: &Connection) -> rusqlite::Result<()> {
    for (table, _) in DECLARED_TABLES {
        if predates(db, table)? {
            continue;
        }
        let damaged = |what: String| {
            Err(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CORRUPT),
                Some(format!("the table {table} is damaged: {what}")),
            ))
        };
        let count = |from: &str| -> rusqlite::Result<i64> {
            db.query_row(&format!("SELECT count(*) FROM {table} {from}"), [], |row| {
                row.get(0)
            })
        };
        let rows = count("NOT INDEXED")?;
        let indexes: Vec<String> = db
            .prepare(&format!("PRAGMA index_list({table})"))?
            .query_map([], |row| row.get(1))?
            .collect::<rusqlite::Result<_>>()?;
        for index in indexes {
            // An index that cannot be read says nothing about the table.
            if let Ok(indexed) = count(&format!("INDEXED BY {}", quoted(&index)))
                && indexed > rows
            {
                return damaged(format!("it holds {rows} of {indexed} rows"));
            }
        }
        let root: i64 = db.query_row(
            "SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = ?",
            [table],
            |row| row.get(0),
        )?;
        // The check reads the indexes too and fails on one it cannot open, which says nothing about
        // the table: its rows were read whole above.
        let Ok(found) = integrity_problems(db, table) else {
            continue;
        };
        // A problem in a tree of pages names the tree by its root page: the table's or an index's.
        let of_table = format!("Tree {root} ");
        if let Some(problem) = found.lines().find(|line| line.starts_with(&of_table)) {
            return damaged(problem.to_string());
        }
    }
    Ok(())
}

/// What SQLite's integrity check of `table` and its indexes finds, a line for each problem.
fn integrity_problems(db: &Connection, table: &str) -> rusqlite::Result<String> {
    let problems: Vec<String> = db
        .prepare(&format!("PRAGMA integrity_check({table})"))?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(problems.join("\n"))
}

/// Whether nobody declared anything in the graph: it has no concept, no named database and no area
/// but the built-in "tests" one as `ensure_tests_area` writes it.
pub fn declares_nothing(db: &Connection) -> rusqlite::Result<bool> {
    let is_as_built = |area: &DeclaredArea| {
        area.name == TESTS_AREA
            && area.purpose == TESTS_PURPOSE
            && area.include.is_empty()
            && area.exclude.is_empty()
            && area.placements.is_empty()
    };
    Ok(declared_areas(db)?.iter().all(is_as_built)
        && declared_concepts(db)?.is_empty()
        && declared_databases(db)?.is_empty())
}

/// The rows of `table` by owner, each owner's in their stored order, as path and qualified name.
fn places_by_owner(
    db: &Connection,
    table: PlaceTable,
) -> rusqlite::Result<HashMap<String, Vec<(String, String)>>> {
    let PlaceTable { name, owner } = table;
    let mut places: HashMap<String, Vec<(String, String)>> = HashMap::new();
    if predates(db, name)? {
        return Ok(places);
    }
    let mut all = db.prepare(&format!(
        "SELECT {owner}, path, qualified_name FROM {name} NOT INDEXED ORDER BY {owner}, ordinal"
    ))?;
    let mut rows = all.query([])?;
    while let Some(row) = rows.next()? {
        let place = (row.get(1)?, row.get(2)?);
        places.entry(row.get(0)?).or_default().push(place);
    }
    Ok(places)
}

fn declared_areas(db: &Connection) -> rusqlite::Result<Vec<DeclaredArea>> {
    let mut placements = places_by_owner(db, AREA_PLACEMENTS)?;
    let names: HashMap<String, String> = db
        .prepare("SELECT id, name FROM areas NOT INDEXED")?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    db.prepare(
        "SELECT id, name, purpose, parent_id, include, exclude FROM areas NOT INDEXED ORDER BY name",
    )?
    .query_map([], |row| {
        let id: String = row.get(0)?;
        let parent: Option<String> = row.get(3)?;
        Ok(DeclaredArea {
            name: row.get(1)?,
            purpose: row.get(2)?,
            parent: parent.and_then(|parent| names.get(&parent).cloned()),
            include: patterns(&row.get::<_, String>(4)?)?,
            exclude: patterns(&row.get::<_, String>(5)?)?,
            placements: placements
                .remove(&id)
                .unwrap_or_default()
                .into_iter()
                .map(|(path, qualified_name)| Placement {
                    path,
                    qualified_name,
                })
                .collect(),
        })
    })?
    .collect()
}

fn declared_concepts(db: &Connection) -> rusqlite::Result<Vec<DeclaredConcept>> {
    let mut anchors = places_by_owner(db, CONCEPT_ANCHORS)?;
    let design_page = if schema_version(db)? < DESIGN_PAGE_SINCE {
        "NULL"
    } else {
        "design_page"
    };
    db.prepare(&format!(
        "SELECT id, name, kind, body, {design_page} FROM concepts NOT INDEXED ORDER BY name"
    ))?
    .query_map([], |row| {
        let id: String = row.get(0)?;
        Ok(DeclaredConcept {
            name: row.get(1)?,
            kind: row.get(2)?,
            body: row.get(3)?,
            design_page: row.get(4)?,
            anchors: anchors
                .remove(&id)
                .unwrap_or_default()
                .into_iter()
                .map(|(path, qualified_name)| DeclaredAnchor {
                    path,
                    qualified_name,
                })
                .collect(),
        })
    })?
    .collect()
}

fn declared_databases(db: &Connection) -> rusqlite::Result<Vec<DeclaredDatabase>> {
    if predates(db, "databases")? {
        return Ok(Vec::new());
    }
    Ok(list_databases(db)?
        .into_iter()
        .map(|database| DeclaredDatabase {
            name: database.name,
            purpose: database.purpose,
            include: database.include,
            exclude: database.exclude,
        })
        .collect())
}

// ---- the check of a text, with no graph

/// One entry of the text as its reader sees it: its fields, and how a refusal names it.
struct Entry<'a> {
    label: String,
    fields: &'a Map<String, Value>,
}

/// What a JSON value is, as a refusal names what it got.
fn kind_of(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "true or false",
        Value::Number(_) => "a number",
        Value::String(_) => "text",
        Value::Array(_) => "a list",
        Value::Object(_) => "an object",
    }
}

/// The first field `fields` holds that `known` does not name: a misspelt field would else be lost.
fn unknown_field<'a>(fields: &'a Map<String, Value>, known: &[&str]) -> Option<&'a str> {
    fields
        .keys()
        .map(String::as_str)
        .find(|field| !known.contains(field))
}

impl<'a> Entry<'a> {
    /// The entry at `index` of the group `group`, named as `noun "name"` once its name is read.
    fn read(
        group: &str,
        noun: &str,
        index: usize,
        value: &'a Value,
        known: &[&str],
    ) -> Result<Self, String> {
        let place = format!("{group}[{index}]");
        let Value::Object(fields) = value else {
            return Err(format!("{place} must be an object, got {}", kind_of(value)));
        };
        let label = match fields.get("name").and_then(Value::as_str) {
            Some(name) if !js_trim(name).is_empty() => format!("{noun} {}", quoted(name)),
            _ => place,
        };
        let entry = Entry { label, fields };
        if let Some(field) = unknown_field(fields, known) {
            return Err(entry.wrong(
                field,
                &format!("is no field of it; its fields are {}", known.join(", ")),
            ));
        }
        Ok(entry)
    }

    fn wrong(&self, field: &str, problem: &str) -> String {
        format!("{}: {field} {problem}", self.label)
    }

    fn optional_text(&self, field: &str) -> Result<Option<String>, String> {
        match self.fields.get(field) {
            None => Ok(None),
            Some(Value::String(text)) => Ok(Some(text.clone())),
            Some(other) => Err(self.wrong(field, &format!("must be text, got {}", kind_of(other)))),
        }
    }

    fn text(&self, field: &str) -> Result<String, String> {
        self.optional_text(field)?
            .ok_or_else(|| self.wrong(field, "is missing"))
    }

    fn filled_text(&self, field: &str) -> Result<String, String> {
        let text = self.text(field)?;
        if js_trim(&text).is_empty() {
            return Err(self.wrong(field, "must not be blank"));
        }
        Ok(text)
    }

    fn optional_list(&self, field: &str) -> Result<&'a [Value], String> {
        match self.fields.get(field) {
            None => Ok(&[]),
            Some(Value::Array(items)) => Ok(items),
            Some(other) => {
                Err(self.wrong(field, &format!("must be a list, got {}", kind_of(other))))
            }
        }
    }

    fn list(&self, field: &str) -> Result<&'a [Value], String> {
        if !self.fields.contains_key(field) {
            return Err(self.wrong(field, "is missing"));
        }
        self.optional_list(field)
    }

    fn texts(&self, field: &str, items: &[Value]) -> Result<Vec<String>, String> {
        items
            .iter()
            .enumerate()
            .map(|(i, item)| match item {
                Value::String(text) => Ok(text.clone()),
                other => Err(self.wrong(
                    &format!("{field}[{i}]"),
                    &format!("must be text, got {}", kind_of(other)),
                )),
            })
            .collect()
    }

    /// The patterns of a list, none blank.
    fn patterns(&self, field: &str, items: &[Value]) -> Result<Vec<String>, String> {
        let patterns = self.texts(field, items)?;
        match patterns.iter().position(|text| js_trim(text).is_empty()) {
            Some(i) => Err(self.wrong(&format!("{field}[{i}]"), "must not be blank")),
            None => Ok(patterns),
        }
    }

    /// A path from the repo's top, without a leading `./`.
    fn repo_path(&self, field: &str, path: &str) -> Result<String, String> {
        let path = path.strip_prefix("./").unwrap_or(path);
        if js_trim(path).is_empty() {
            return Err(self.wrong(field, "must not be blank"));
        }
        let bytes = path.as_bytes();
        let has_drive = bytes.len() > 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\');
        if path.starts_with(['/', '\\']) || has_drive {
            return Err(self.wrong(
                field,
                &format!("must be a path from the repo's top, got {}", quoted(path)),
            ));
        }
        Ok(path.to_string())
    }

    /// The symbols or files a list names, each as its path and qualified name, the name blank for a
    /// file where `files` lets one be named.
    fn places(
        &self,
        field: &str,
        items: &[Value],
        files: bool,
    ) -> Result<Vec<(String, String)>, String> {
        let mut places = Vec::new();
        for (i, item) in items.iter().enumerate() {
            let at = format!("{field}[{i}]");
            let Value::Object(fields) = item else {
                return Err(self.wrong(&at, &format!("must be an object, got {}", kind_of(item))));
            };
            let known = ["path", "qualifiedName"];
            if let Some(unknown) = unknown_field(fields, &known) {
                return Err(self.wrong(
                    &format!("{at}.{unknown}"),
                    &format!("is no field of it; its fields are {}", known.join(", ")),
                ));
            }
            let text = |name: &str| match fields.get(name) {
                None => Ok(None),
                Some(Value::String(text)) => Ok(Some(text.as_str())),
                Some(other) => Err(self.wrong(
                    &format!("{at}.{name}"),
                    &format!("must be text, got {}", kind_of(other)),
                )),
            };
            let path_field = format!("{at}.path");
            let path = text("path")?.ok_or_else(|| self.wrong(&path_field, "is missing"))?;
            let qualified_name = text("qualifiedName")?.unwrap_or_default();
            if js_trim(qualified_name).is_empty() && !(files && qualified_name.is_empty()) {
                return Err(self.wrong(&format!("{at}.qualifiedName"), "must name a symbol"));
            }
            places.push((
                self.repo_path(&path_field, path)?,
                qualified_name.to_string(),
            ));
        }
        Ok(places)
    }
}

/// A name as a refusal shows it, in double quotes.
fn quoted(text: &str) -> String {
    Value::String(text.to_string()).to_string()
}

/// The entries of the group `group`, each read by `read`, no two with one name.
fn entries<T>(
    top: &Map<String, Value>,
    group: &str,
    noun: &str,
    known: &[&str],
    read: impl Fn(&Entry) -> Result<(String, T), String>,
) -> Result<Vec<T>, String> {
    let items = match top.get(group) {
        None => return Ok(Vec::new()),
        Some(Value::Array(items)) => items,
        Some(other) => return Err(format!("{group} must be a list, got {}", kind_of(other))),
    };
    let mut names = HashSet::new();
    let mut out = Vec::new();
    for (i, item) in items.iter().enumerate() {
        let entry = Entry::read(group, noun, i, item, known)?;
        let (name, value) = read(&entry)?;
        if !names.insert(name) {
            return Err(entry.wrong("name", &format!("is given twice in {group}")));
        }
        out.push(value);
    }
    Ok(out)
}

fn read_area(entry: &Entry) -> Result<(String, DeclaredArea), String> {
    let name = entry.filled_text("name")?;
    let placements: Vec<Placement> = entry
        .places("placements", entry.optional_list("placements")?, false)?
        .into_iter()
        .map(|(path, qualified_name)| Placement {
            path,
            qualified_name,
        })
        .collect();
    let area = DeclaredArea {
        purpose: entry.text("purpose")?,
        parent: entry.optional_text("parent")?,
        include: entry.patterns("include", entry.list("include")?)?,
        // `upsert_area` stores a blank one, which leaves nothing out, so an export may hold it.
        exclude: entry.texts("exclude", entry.optional_list("exclude")?)?,
        placements: distinct_placements(&placements),
        name: name.clone(),
    };
    if name == TESTS_AREA && area.parent.is_some() {
        return Err(entry.wrong("parent", "must be left out: the area is built in"));
    }
    if name != TESTS_AREA && area.include.is_empty() && area.placements.is_empty() {
        return Err(entry.wrong(
            "include",
            "needs at least one pattern when no symbol is placed by name",
        ));
    }
    Ok((name, area))
}

fn read_concept(entry: &Entry) -> Result<(String, DeclaredConcept), String> {
    let name = entry.filled_text("name")?;
    let kind = entry.text("kind")?;
    if !["flow", "rule"].contains(&kind.as_str()) {
        return Err(entry.wrong(
            "kind",
            &format!("must be flow or rule, got {}", quoted(&kind)),
        ));
    }
    // A page's path and its heading, stored as `upsert_concept` stores them.
    let design_page = match entry.optional_text("designPage")? {
        Some(page) if js_trim(&page).starts_with('#') => {
            return Err(entry.wrong("designPage", "must name a file before its #heading"));
        }
        Some(page) => Some(entry.repo_path("designPage", &design_page_text(&page))?),
        None => None,
    };
    let concept = DeclaredConcept {
        kind,
        body: entry.text("body")?,
        design_page,
        anchors: entry
            .places("anchors", entry.list("anchors")?, true)?
            .into_iter()
            .map(|(path, qualified_name)| DeclaredAnchor {
                path,
                qualified_name,
            })
            .collect(),
        name: name.clone(),
    };
    Ok((name, concept))
}

fn read_database(entry: &Entry) -> Result<(String, DeclaredDatabase), String> {
    // Trimmed as `upsert_database` stores them.
    let trimmed = |all: Vec<String>| -> Vec<String> {
        all.iter().map(|text| js_trim(text).to_string()).collect()
    };
    let name = js_trim(&entry.filled_text("name")?).to_string();
    let purpose = js_trim(&entry.filled_text("purpose")?).to_string();
    if purpose.contains(['\r', '\n']) {
        return Err(entry.wrong("purpose", "must be one line"));
    }
    let include = trimmed(entry.patterns("include", entry.list("include")?)?);
    if include.is_empty() {
        return Err(entry.wrong("include", "needs at least one pattern"));
    }
    let database = DeclaredDatabase {
        name: name.clone(),
        purpose,
        include,
        exclude: trimmed(entry.patterns("exclude", entry.optional_list("exclude")?)?),
    };
    Ok((name, database))
}

/// Reads one JSON value, refusing an object that gives a key twice: `serde_json` alone keeps the last
/// and drops the others without a word.
struct NoRepeatedKey;

impl<'de> DeserializeSeed<'de> for NoRepeatedKey {
    type Value = Value;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for NoRepeatedKey {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_bool<E>(self, value: bool) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_u64<E>(self, value: u64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_i64<E>(self, value: i64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_f64<E>(self, value: f64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_str<E>(self, value: &str) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut items: A) -> Result<Value, A::Error> {
        let mut out = Vec::new();
        while let Some(item) = items.next_element_seed(NoRepeatedKey)? {
            out.push(item);
        }
        Ok(Value::Array(out))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut fields: A) -> Result<Value, A::Error> {
        let mut out = Map::new();
        while let Some(key) = fields.next_key::<String>()? {
            if out.contains_key(&key) {
                return Err(A::Error::custom(format!(
                    "the key {} is given twice in one object",
                    quoted(&key)
                )));
            }
            let value = fields.next_value_seed(NoRepeatedKey)?;
            out.insert(key, value);
        }
        Ok(Value::Object(out))
    }
}

/// The JSON value `text` holds, or why it holds none that can be read as written.
fn json_value(text: &str) -> Result<Value, String> {
    let mut deserializer = serde_json::Deserializer::from_str(text);
    NoRepeatedKey
        .deserialize(&mut deserializer)
        .and_then(|value| deserializer.end().map(|()| value))
        .map_err(|error| {
            if error.is_data() {
                error.to_string()
            } else {
                format!("the file is not JSON: {error}")
            }
        })
}

/// Reads an export's text and checks all of it that needs no graph, or says what is wrong with it,
/// naming the entry and the field. A group left out is an empty one.
pub fn parse_knowledge(text: &str) -> Result<Knowledge, String> {
    let value = json_value(text)?;
    let Value::Object(top) = &value else {
        return Err(format!(
            "the file must hold one JSON object, got {}",
            kind_of(&value)
        ));
    };
    match top.get("formatVersion") {
        None => {
            return Err(format!(
                "the file has no formatVersion, so it is not one `{PROGRAM_NAME} knowledge export` wrote"
            ));
        }
        Some(version) if version.as_u64() != Some(FORMAT_VERSION) => {
            return Err(format!(
                "the file has formatVersion {version}, and this {PROGRAM_NAME} reads {FORMAT_VERSION}; a later version needs a newer {PROGRAM_NAME}"
            ));
        }
        Some(_) => {}
    }
    let groups = ["formatVersion", "areas", "concepts", "databases"];
    if let Some(field) = unknown_field(top, &groups) {
        return Err(format!(
            "{field} is no field of the file; its fields are {}",
            groups.join(", ")
        ));
    }
    Ok(Knowledge {
        format_version: FORMAT_VERSION,
        areas: entries(
            top,
            "areas",
            "area",
            &[
                "name",
                "purpose",
                "parent",
                "include",
                "exclude",
                "placements",
            ],
            read_area,
        )?,
        concepts: entries(
            top,
            "concepts",
            "concept",
            &["name", "kind", "body", "designPage", "anchors"],
            read_concept,
        )?,
        databases: entries(
            top,
            "databases",
            "database",
            &["name", "purpose", "include", "exclude"],
            read_database,
        )?,
    })
}

// ---- import

/// An entry kept although something it names is not in the layer it was checked against.
#[derive(Serialize)]
pub struct Problem {
    /// `area`, `concept` or `database`.
    pub kind: &'static str,
    pub name: String,
    pub reason: String,
}

/// The layer the entries were checked against, and its commit.
#[derive(Serialize)]
pub struct Checked {
    pub layer: String,
    pub commit: String,
}

/// What an import wrote: how many entries of each group, what they were checked against, none when
/// no layer is built yet, and the entries kept with something they name gone.
#[derive(Serialize)]
pub struct Imported {
    pub areas: usize,
    pub concepts: usize,
    pub databases: usize,
    pub checked: Option<Checked>,
    pub problems: Vec<Problem>,
}

/// What an import answers.
#[derive(Serialize)]
#[serde(untagged)]
pub enum ImportAnswer {
    Imported(Imported),
    Refused { reason: String },
}

/// The table of an area's placements or a concept's anchors, and its column naming the owner.
#[derive(Clone, Copy)]
struct PlaceTable {
    name: &'static str,
    owner: &'static str,
}

const AREA_PLACEMENTS: PlaceTable = PlaceTable {
    name: "area_placements",
    owner: "area_id",
};
const CONCEPT_ANCHORS: PlaceTable = PlaceTable {
    name: "concept_anchors",
    owner: "concept_id",
};

/// Writes the places of one owner in the order given, in place of those it had.
fn write_places<'a>(
    db: &Connection,
    table: PlaceTable,
    owner: &str,
    places: impl Iterator<Item = (&'a str, &'a str)>,
) -> rusqlite::Result<()> {
    let PlaceTable { name, owner: key } = table;
    db.prepare_cached(&format!("DELETE FROM {name} WHERE {key} = ?"))?
        .execute([owner])?;
    let mut insert = db.prepare_cached(&format!(
        "INSERT INTO {name} ({key}, ordinal, path, qualified_name, present) VALUES (?, ?, ?, ?, 1)"
    ))?;
    for (ordinal, (path, qualified_name)) in places.enumerate() {
        let ordinal = i64::try_from(ordinal).unwrap_or(i64::MAX);
        insert.execute(params![owner, ordinal, path, qualified_name])?;
    }
    Ok(())
}

/// Why a graph with nothing declared would refuse `knowledge`; none when it would take it. For a
/// caller that has no graph yet, so a refused import need not make one.
pub fn refusal_in_new_graph(knowledge: &Knowledge) -> Option<String> {
    nesting_refusal(HashMap::new(), &knowledge.areas)
}

/// Each area of the graph with the name of the one it is nested in.
fn parents_in(db: &Connection) -> rusqlite::Result<HashMap<String, Option<String>>> {
    db.prepare(
        "SELECT a.name, p.name FROM areas a LEFT JOIN areas p ON p.id = a.parent_id ORDER BY a.name",
    )?
    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

/// Why the areas could not nest as asked once written beside those the graph keeps, given as
/// `parents`; none when they can: a parent is an area of the text or the graph, and is nested in none
/// itself.
fn nesting_refusal(
    mut parents: HashMap<String, Option<String>>,
    areas: &[DeclaredArea],
) -> Option<String> {
    // Made by the import when the graph lacks it.
    parents.entry(TESTS_AREA.to_string()).or_default();
    for area in areas {
        parents.insert(area.name.clone(), area.parent.clone());
    }
    for area in areas {
        let Some(parent) = &area.parent else {
            continue;
        };
        let wrong =
            |problem: String| Some(format!("area {}: parent {problem}", quoted(&area.name)));
        if parent == &area.name {
            return wrong("must not be the area itself".to_string());
        }
        match parents.get(parent) {
            None => {
                return wrong(format!(
                    "names {}, an area neither the file nor the graph holds",
                    quoted(parent)
                ));
            }
            Some(Some(grand)) => {
                return wrong(format!(
                    "names {}, which is nested in {} itself; areas nest one level deep",
                    quoted(parent),
                    quoted(grand)
                ));
            }
            Some(None) => {}
        }
        // A child the graph keeps, which the text does not name.
        let mut children: Vec<&String> = parents
            .iter()
            .filter(|(_, its)| its.as_ref() == Some(&area.name))
            .map(|(child, _)| child)
            .collect();
        children.sort();
        if let Some(child) = children.first() {
            return wrong(format!(
                "cannot be set: the area {} is nested in this one, and areas nest one level deep",
                quoted(child)
            ));
        }
    }
    None
}

fn write_areas(
    db: &Connection,
    actor: &str,
    now: &str,
    areas: &[DeclaredArea],
) -> rusqlite::Result<()> {
    ensure_tests_area(db, PROGRAM_NAME)?;
    for area in areas {
        // No size and no commit checked, which the next `recheck_areas` gives it.
        let id: String = db.query_row(
            "INSERT INTO areas (id, name, purpose, parent_id, include, exclude, builtin, status, status_reason, file_count, written_count, checked_sha, created_by, updated_by, created_at, updated_at)
             VALUES (?1, ?2, ?3, NULL, ?4, ?5, 0, 'ok', NULL, 0, 0, NULL, ?6, ?6, ?7, ?7)
             ON CONFLICT (name) DO UPDATE SET purpose = excluded.purpose, parent_id = NULL, include = excluded.include, exclude = excluded.exclude, status = 'ok', status_reason = NULL, file_count = 0, written_count = 0, checked_sha = NULL, updated_by = excluded.updated_by, updated_at = excluded.updated_at
             RETURNING id",
            params![
                new_id(),
                area.name,
                area.purpose,
                serde_json::to_string(&area.include).unwrap_or_default(),
                serde_json::to_string(&area.exclude).unwrap_or_default(),
                actor,
                now
            ],
            |row| row.get(0),
        )?;
        let places = area
            .placements
            .iter()
            .map(|p| (p.path.as_str(), p.qualified_name.as_str()));
        write_places(db, AREA_PLACEMENTS, &id, places)?;
    }
    // Once every area is there, so a parent may follow its children in the text.
    for area in areas {
        if let Some(parent) = &area.parent {
            db.execute(
                "UPDATE areas SET parent_id = (SELECT id FROM areas WHERE name = ?) WHERE name = ?",
                [parent, &area.name],
            )?;
        }
    }
    if areas.iter().any(|area| area.name == TESTS_AREA) {
        write_lanes(db)?;
    }
    Ok(())
}

fn write_concepts(
    db: &Connection,
    actor: &str,
    now: &str,
    concepts: &[DeclaredConcept],
) -> rusqlite::Result<()> {
    for concept in concepts {
        let id: String = db.query_row(
            "INSERT INTO concepts (id, name, kind, body, design_page, status, status_reason, checked_at, checked_sha, created_by, updated_by, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'verified', NULL, NULL, NULL, ?6, ?6, ?7, ?7)
             ON CONFLICT (name) DO UPDATE SET kind = excluded.kind, body = excluded.body, design_page = excluded.design_page, status = 'verified', status_reason = NULL, checked_at = NULL, checked_sha = NULL, updated_by = excluded.updated_by, updated_at = excluded.updated_at
             RETURNING id",
            params![
                new_id(),
                concept.name,
                concept.kind,
                concept.body,
                concept.design_page,
                actor,
                now
            ],
            |row| row.get(0),
        )?;
        let anchors = concept
            .anchors
            .iter()
            .map(|a| (a.path.as_str(), a.qualified_name.as_str()));
        write_places(db, CONCEPT_ANCHORS, &id, anchors)?;
    }
    Ok(())
}

fn write_databases(
    db: &Connection,
    actor: &str,
    now: &str,
    databases: &[DeclaredDatabase],
) -> rusqlite::Result<()> {
    for database in databases {
        db.execute(
            "INSERT INTO databases (id, name, purpose, include, exclude, created_by, updated_by, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?7)
             ON CONFLICT (name) DO UPDATE SET purpose = excluded.purpose, include = excluded.include, exclude = excluded.exclude, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
            params![
                new_id(),
                database.name,
                database.purpose,
                serde_json::to_string(&database.include).unwrap_or_default(),
                serde_json::to_string(&database.exclude).unwrap_or_default(),
                actor,
                now
            ],
        )?;
    }
    Ok(())
}

/// Why the re-check marked the row of `table` named `name` broken; none when it did not.
fn broken_reason(db: &Connection, table: &str, name: &str) -> rusqlite::Result<Option<String>> {
    db.prepare_cached(&format!(
        "SELECT COALESCE(status_reason, '') FROM {table} WHERE name = ? AND status = 'broken'"
    ))?
    .query_row([name], |row| row.get(0))
    .optional()
}

/// What of each database is not as `upsert_database` would take it. A database has no status, so
/// this is only reported: its patterns match no file, or hold a file another database holds too.
fn database_problems(
    db: &Connection,
    databases: &[DeclaredDatabase],
    checked: &Checked,
) -> rusqlite::Result<Vec<Problem>> {
    if databases.is_empty() {
        return Ok(Vec::new());
    }
    let files = layer_files(db, &checked.layer)?;
    let at = short_commit(&checked.commit);
    let held: Vec<(String, Vec<&String>)> = list_databases(db)?
        .into_iter()
        .map(|database| {
            let holds = Holds::new(&database.include, &database.exclude);
            let its = files.iter().filter(|file| holds.path(file)).collect();
            (database.name, its)
        })
        .collect();
    let mut problems = Vec::new();
    for database in databases {
        let Some((name, its)) = held.iter().find(|(name, _)| *name == database.name) else {
            continue;
        };
        let mut reasons = Vec::new();
        if its.is_empty() {
            reasons.push(format!("matches no file at {at}"));
        }
        for (other, others) in held.iter().filter(|(other, _)| other != name) {
            if let Some(shared) = its.iter().find(|file| others.contains(file)) {
                reasons.push(format!(
                    "holds {shared} at {at}, as the database {other} does; leave it out of one of them"
                ));
            }
        }
        if !reasons.is_empty() {
            problems.push(Problem {
                kind: "database",
                name: name.clone(),
                reason: reasons.join("; "),
            });
        }
    }
    Ok(problems)
}

/// Writes what `knowledge` declares as `actor` (its JSON text), each entry replacing the one of its
/// name and every other left as it is, then checks the graph's declared rows against the
/// `checked_layer` as a rebuild does. `reader_at` answers the reader of a commit's files, for the
/// design pages. With no layer built the entries are stored unchecked, and the next build checks
/// them. Run it in a transaction, so a failure leaves nothing written; a refusal wrote nothing.
pub fn import_knowledge<R>(
    db: &Connection,
    actor: &str,
    knowledge: &Knowledge,
    reader_at: impl FnOnce(&str) -> R,
) -> Result<ImportAnswer, RecheckError>
where
    R: FnMut(&str) -> Result<Option<String>, String>,
{
    if let Some(reason) = nesting_refusal(parents_in(db)?, &knowledge.areas) {
        return Ok(ImportAnswer::Refused { reason });
    }
    let now = now_iso();
    write_areas(db, actor, &now, &knowledge.areas)?;
    write_concepts(db, actor, &now, &knowledge.concepts)?;
    write_databases(db, actor, &now, &knowledge.databases)?;

    let layer = checked_layer(db)?;
    let commit: Option<String> = db
        .query_row(
            "SELECT commit_sha FROM layers WHERE layer = ?",
            [&layer],
            |row| row.get(0),
        )
        .optional()?;
    let checked = commit.map(|commit| Checked { layer, commit });
    let mut problems = Vec::new();
    if let Some(checked) = &checked {
        recheck_areas(db, &checked.layer, &checked.commit, None)?;
        let mut read = reader_at(&checked.commit);
        recheck_concepts(db, &checked.layer, &checked.commit, &mut read)?;
        let areas = knowledge.areas.iter().map(|a| ("area", "areas", &a.name));
        let concepts = knowledge
            .concepts
            .iter()
            .map(|c| ("concept", "concepts", &c.name));
        for (kind, table, name) in areas.chain(concepts) {
            if let Some(reason) = broken_reason(db, table, name)? {
                problems.push(Problem {
                    kind,
                    name: name.clone(),
                    reason,
                });
            }
        }
        problems.extend(database_problems(db, &knowledge.databases, checked)?);
    }
    Ok(ImportAnswer::Imported(Imported {
        areas: knowledge.areas.len(),
        concepts: knowledge.concepts.len(),
        databases: knowledge.databases.len(),
        checked,
        problems,
    }))
}

#[cfg(test)]
mod tests {
    use super::{Knowledge, parse_knowledge};
    use serde_json::{Value, json};

    fn refusal(value: Value) -> String {
        match parse_knowledge(&value.to_string()) {
            Ok(_) => panic!("{value} was taken"),
            Err(reason) => reason,
        }
    }

    fn with(group: &str, entries: Value) -> Value {
        let mut file = json!({ "formatVersion": 1 });
        file[group] = entries;
        file
    }

    #[test]
    fn a_text_that_is_no_export_is_refused() {
        let cases = [
            ("{", "the file is not JSON"),
            ("[]", "must hold one JSON object, got a list"),
            ("{}", "no formatVersion"),
            (
                r#"{"formatVersion":2}"#,
                "formatVersion 2, and this code-graph reads 1",
            ),
            (r#"{"formatVersion":"1"}"#, r#"formatVersion "1""#),
            (
                r#"{"formatVersion":1,"area":[]}"#,
                "area is no field of the file",
            ),
            (
                r#"{"formatVersion":1,"areas":{}}"#,
                "areas must be a list, got an object",
            ),
            ("{} {}", "the file is not JSON"),
        ];
        for (text, says) in cases {
            let reason = parse_knowledge(text).err().unwrap_or_default();
            assert!(reason.contains(says), "{text}: {reason}");
        }
    }

    #[test]
    fn a_key_given_twice_is_refused_at_any_depth() {
        let cases = [
            (r#"{"formatVersion":1,"areas":[],"areas":[]}"#, "areas"),
            (r#"{"formatVersion":1,"formatVersion":1}"#, "formatVersion"),
            // The same key, one of them escaped.
            (r#"{"formatVersion":1,"areas":[],"\u0061reas":[]}"#, "areas"),
            (
                r#"{"formatVersion":1,"databases":[{"name":"a","purpose":"p","include":["a"],"include":["b"]}]}"#,
                "include",
            ),
            (
                r#"{"formatVersion":1,"concepts":[{"name":"c","kind":"rule","body":"","anchors":[{"path":"a","path":"b"}]}]}"#,
                "path",
            ),
        ];
        for (text, key) in cases {
            let reason = parse_knowledge(text).err().unwrap_or_default();
            let says = format!(r#"the key "{key}" is given twice in one object at line 1"#);
            assert!(reason.starts_with(&says), "{text}: {reason}");
        }
    }

    #[test]
    fn an_invalid_entry_is_named_with_its_field() {
        let area = |field: &str, value: Value| {
            let mut area = json!({ "name": "billing", "purpose": "Bills.", "include": ["src/**"] });
            area[field] = value;
            with("areas", json!([area]))
        };
        let concept = |field: &str, value: Value| {
            let mut concept = json!({ "name": "pay", "kind": "flow", "body": "b", "anchors": [] });
            concept[field] = value;
            with("concepts", json!([concept]))
        };
        let database = |field: &str, value: Value| {
            let mut database = json!({ "name": "shop", "purpose": "Orders.", "include": ["db"] });
            database[field] = value;
            with("databases", json!([database]))
        };
        let absolute = json!([{ "path": "/src/a.ts", "qualifiedName": "f" }]);
        let cases = [
            (
                with("areas", json!([1])),
                "areas[0] must be an object, got a number",
            ),
            (with("areas", json!([{}])), "areas[0]: name is missing"),
            (area("name", json!(" ")), "areas[0]: name must not be blank"),
            (
                area("purpose", json!(5)),
                r#"area "billing": purpose must be text, got a number"#,
            ),
            (
                area("exlude", json!([])),
                r#"area "billing": exlude is no field of it"#,
            ),
            (
                area("include", json!([])),
                r#"area "billing": include needs at least one pattern"#,
            ),
            (
                area("include", json!(["a", ""])),
                r#"area "billing": include[1] must not be blank"#,
            ),
            (
                area("placements", json!([{ "path": "a.ts" }])),
                r#"area "billing": placements[0].qualifiedName must name a symbol"#,
            ),
            (
                area("placements", absolute.clone()),
                r#"area "billing": placements[0].path must be a path from the repo's top, got "/src/a.ts""#,
            ),
            (
                concept("kind", json!("idea")),
                r#"concept "pay": kind must be flow or rule, got "idea""#,
            ),
            (
                concept("anchors", absolute),
                r#"concept "pay": anchors[0].path must be a path from the repo's top"#,
            ),
            (
                concept("anchors", json!([{ "qualifiedName": "f" }])),
                r#"concept "pay": anchors[0].path is missing"#,
            ),
            (
                concept("designPage", json!("C:\\docs\\a.md")),
                r#"concept "pay": designPage must be a path from the repo's top"#,
            ),
            (
                concept("designPage", json!("#order")),
                r#"concept "pay": designPage must name a file"#,
            ),
            (
                database("purpose", json!("a\nb")),
                r#"database "shop": purpose must be one line"#,
            ),
            (
                database("include", json!([])),
                r#"database "shop": include needs at least one pattern"#,
            ),
        ];
        for (file, says) in cases {
            let reason = refusal(file);
            assert!(reason.starts_with(says), "{says}: {reason}");
        }
        let twice = json!({ "name": "shop", "purpose": "Orders.", "include": ["db"] });
        assert_eq!(
            refusal(with("databases", json!([twice, twice]))),
            r#"database "shop": name is given twice in databases"#
        );
    }

    #[test]
    fn a_group_and_an_optional_field_may_be_left_out() {
        let Knowledge {
            areas,
            concepts,
            databases,
            ..
        } = parse_knowledge(
            &with(
                "areas",
                json!([{ "name": "a", "purpose": "", "include": ["src/a.ts"] }]),
            )
            .to_string(),
        )
        .unwrap_or_else(|reason| panic!("{reason}"));
        assert_eq!((areas.len(), concepts.len(), databases.len()), (1, 0, 0));
        assert!(areas[0].exclude.is_empty() && areas[0].placements.is_empty());
    }
}
