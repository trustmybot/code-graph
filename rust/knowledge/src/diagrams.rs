//! A database's entity-relationship diagram, the twin of src/diagrams.ts: `databaseDiagram`,
//! `databaseOverview` and `diagramMermaid`. The tables of a layer with their columns, and the links
//! their foreign keys state, read from the shapes the build stored apart from nodes and edges; each
//! answer serializes to the TypeScript answer's JSON text, and the Mermaid text is the same text.
use crate::databases::{NamedDatabase, database_of_path, list_databases};
use code_graph_read::js_text::utf16_compare;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// The marks a diagram's table can carry, in `DIAGRAM_MARKS` order.
pub const NOT_DEFINED: &str = "not_defined_in_repo";
pub const RESHAPED: &str = "reshaped";
pub const STATED_DIFFERENTLY: &str = "stated_differently";
const MARK_ORDER: [&str; 3] = [NOT_DEFINED, RESHAPED, STATED_DIFFERENTLY];

/// The node label of a data source, the signature of a table among them, and the hint of a write
/// that creates one: `NODE_LABELS.dataSource`, `SQL_DATA.table` and `CREATING_WRITE`.
const DATA_SOURCE: &str = "data_source";
const SQL_TABLE: &str = "table";
const CREATING_WRITE: &str = "creates";

/// One column of a diagram's table: `DiagramColumn`.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagramColumn {
    pub name: String,
    #[serde(rename = "type")]
    pub column_type: String,
    pub not_null: bool,
    pub primary_key: bool,
}

/// A table of the diagram: `DiagramTable`.
#[derive(Debug, Deserialize, Serialize)]
pub struct DiagramTable {
    pub name: String,
    pub defined: bool,
    pub columns: Vec<DiagramColumn>,
    pub marks: Vec<String>,
}

/// A link from a foreign key: `DiagramLink`.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct DiagramLink {
    pub from: String,
    pub columns: Vec<String>,
    pub to: String,
    pub referred: Vec<String>,
}

/// The diagram of a layer: `DatabaseDiagram`.
#[derive(Debug, Deserialize, Serialize)]
pub struct DatabaseDiagram {
    pub tables: Vec<DiagramTable>,
    pub links: Vec<DiagramLink>,
}

/// A named database as the planner's list shows it: `DatabaseSummary`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseSummary {
    #[serde(flatten)]
    pub database: NamedDatabase,
    pub tables: usize,
    pub no_creating_statement: bool,
}

/// The planner's list of databases at a layer: `DatabaseOverview`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseOverview {
    pub databases: Vec<DatabaseSummary>,
    pub tables_in_no_database: usize,
}

/// Why a diagram could not be drawn: a database the graph does not name, in the words of
/// `UnknownDatabaseError`, or graph.db could not be read.
#[derive(Debug)]
pub enum DiagramError {
    UnknownDatabase(String),
    Read(rusqlite::Error),
}

impl From<rusqlite::Error> for DiagramError {
    fn from(error: rusqlite::Error) -> Self {
        DiagramError::Read(error)
    }
}

impl std::fmt::Display for DiagramError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DiagramError::UnknownDatabase(message) => write!(f, "{message}"),
            DiagramError::Read(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for DiagramError {}

struct Shape {
    id: i64,
    path: String,
    op: String,
    table_name: String,
    reshapes: i64,
}

struct Foreign {
    columns: String,
    referred_table: String,
    referred: String,
}

/// What a layer states, read once: `LayerStatements`.
struct LayerStatements {
    nodes: Vec<String>,
    /// Each creating write: the table and the file of the statement.
    creating: Vec<(String, String)>,
    shapes: Vec<Shape>,
    columns_of: HashMap<i64, Vec<DiagramColumn>>,
    foreign_of: HashMap<i64, Vec<Foreign>>,
}

fn read_layer(db: &Connection, layer: &str) -> rusqlite::Result<LayerStatements> {
    let nodes = db
        .prepare(&format!(
            "SELECT DISTINCT name FROM symbols WHERE layer = ? AND kind = '{DATA_SOURCE}' AND signature = ? AND name <> ''"
        ))?
        .query_map(params![layer, SQL_TABLE], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let creating = db
        .prepare(&format!(
            "SELECT DISTINCT d.name AS table_name, s.path FROM edges e JOIN symbols d ON d.id = e.dst_id JOIN symbols s ON s.id = e.src_id
              WHERE e.layer = ? AND e.kind = 'writes_data' AND e.hint = ? AND d.kind = '{DATA_SOURCE}' AND d.signature = ?"
        ))?
        .query_map(params![layer, CREATING_WRITE, SQL_TABLE], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let shapes = db
        .prepare("SELECT id, path, op, table_name, reshapes FROM table_shapes WHERE layer = ? ORDER BY path, line, id")?
        .query_map(params![layer], |row| {
            Ok(Shape {
                id: row.get(0)?,
                path: row.get(1)?,
                op: row.get(2)?,
                table_name: row.get(3)?,
                reshapes: row.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut columns_of: HashMap<i64, Vec<DiagramColumn>> = HashMap::new();
    let mut statement = db.prepare(
        "SELECT shape_id, name, type, not_null, primary_key FROM shape_columns WHERE layer = ? ORDER BY shape_id, ordinal",
    )?;
    let rows = statement.query_map(params![layer], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            DiagramColumn {
                name: row.get(1)?,
                column_type: row.get(2)?,
                not_null: row.get::<_, i64>(3)? == 1,
                primary_key: row.get::<_, i64>(4)? == 1,
            },
        ))
    })?;
    for row in rows {
        let (shape, column) = row?;
        columns_of.entry(shape).or_default().push(column);
    }
    let mut foreign_of: HashMap<i64, Vec<Foreign>> = HashMap::new();
    let mut statement = db.prepare(
        "SELECT shape_id, columns, referred_table, referred FROM shape_foreign_keys WHERE layer = ? ORDER BY shape_id, ordinal",
    )?;
    let rows = statement.query_map(params![layer], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            Foreign {
                columns: row.get(1)?,
                referred_table: row.get(2)?,
                referred: row.get(3)?,
            },
        ))
    })?;
    for row in rows {
        let (shape, foreign) = row?;
        foreign_of.entry(shape).or_default().push(foreign);
    }
    Ok(LayerStatements {
        nodes,
        creating,
        shapes,
        columns_of,
        foreign_of,
    })
}

/// The refusal of a database name no database has: `UnknownDatabaseError`'s message.
fn unknown_database(database: &str, known: &[&str]) -> String {
    let rest = if known.is_empty() {
        "none is named yet".to_string()
    } else {
        format!("the databases are {}", known.join(", "))
    };
    format!("no database {database} in the code graph; {rest}")
}

/// A string array stored as JSON text.
fn names(json: &str) -> rusqlite::Result<Vec<String>> {
    code_graph_read::areas::patterns(json)
}

/// `databaseDiagram`: the diagram of `layer`'s tables in the named database `database`, or with none
/// named, of the tables in no named database. A name no database has is refused in the words of
/// `UnknownDatabaseError`.
pub fn database_diagram(
    db: &Connection,
    layer: &str,
    database: Option<&str>,
) -> Result<DatabaseDiagram, DiagramError> {
    let databases = list_databases(db)?;
    let scope = match database {
        None => None,
        Some(name) => match databases.iter().find(|d| d.name == name) {
            Some(named) => Some(named.name.clone()),
            None => {
                let known: Vec<&str> = databases.iter().map(|d| d.name.as_str()).collect();
                return Err(DiagramError::UnknownDatabase(unknown_database(
                    name, &known,
                )));
            }
        },
    };
    let statements = read_layer(db, layer)?;
    Ok(diagram_of(
        &statements,
        &mut database_of_path(&databases),
        scope.as_deref(),
    )?)
}

/// `diagramOf`: the diagram of the statements whose file `owner_of` gives to `scope` (none: no
/// named database).
fn diagram_of(
    statements: &LayerStatements,
    owner_of: &mut impl FnMut(&str) -> Option<String>,
    scope: Option<&str>,
) -> rusqlite::Result<DatabaseDiagram> {
    let mut in_scope = |path: &str| owner_of(path).as_deref() == scope;
    let mut defined: Vec<String> = Vec::new();
    for (table, path) in &statements.creating {
        if in_scope(path) && !defined.contains(table) {
            defined.push(table.clone());
        }
    }
    let shapes: Vec<&Shape> = statements
        .shapes
        .iter()
        .filter(|s| in_scope(&s.path))
        .collect();
    let defined_set: HashSet<&str> = defined.iter().map(String::as_str).collect();

    // The tables in the order first named, as the TypeScript Map holds them.
    let mut tables: Vec<DiagramTable> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut table_named = |tables: &mut Vec<DiagramTable>, name: &str| -> usize {
        if let Some(&at) = index.get(name) {
            return at;
        }
        tables.push(DiagramTable {
            name: name.to_string(),
            defined: defined_set.contains(name),
            columns: Vec::new(),
            marks: Vec::new(),
        });
        index.insert(name.to_string(), tables.len() - 1);
        tables.len() - 1
    };
    // The tables no statement creates anywhere are in no named database.
    if scope.is_none() {
        let created_anywhere: HashSet<&str> = statements
            .creating
            .iter()
            .map(|(t, _)| t.as_str())
            .collect();
        for name in &statements.nodes {
            if !created_anywhere.contains(name.as_str()) {
                table_named(&mut tables, name);
            }
        }
    }
    for name in &defined {
        table_named(&mut tables, name);
    }

    let mut marks: HashMap<String, HashSet<&'static str>> = HashMap::new();
    let mut first_create: HashMap<String, Vec<DiagramColumn>> = HashMap::new();
    let mut links: Vec<DiagramLink> = Vec::new();
    let add_links =
        |links: &mut Vec<DiagramLink>, from: &str, shape_id: i64| -> rusqlite::Result<()> {
            for f in statements.foreign_of.get(&shape_id).into_iter().flatten() {
                let link = DiagramLink {
                    from: from.to_string(),
                    columns: names(&f.columns)?,
                    to: f.referred_table.clone(),
                    referred: names(&f.referred)?,
                };
                if !links.contains(&link) {
                    links.push(link);
                }
            }
            Ok(())
        };
    let columns_of = |shape_id: i64| -> Vec<DiagramColumn> {
        statements
            .columns_of
            .get(&shape_id)
            .cloned()
            .unwrap_or_default()
    };

    // The creating statements first, by path and line: the first states the table's columns.
    for shape in shapes.iter().filter(|s| s.op == "create") {
        let at = table_named(&mut tables, &shape.table_name);
        if !tables[at].defined {
            continue;
        }
        let name = tables[at].name.clone();
        let columns = columns_of(shape.id);
        match first_create.get(&name) {
            None => {
                first_create.insert(name.clone(), columns.clone());
                tables[at].columns = columns;
                add_links(&mut links, &name, shape.id)?;
            }
            Some(first) if *first != columns => {
                marks.entry(name).or_default().insert(STATED_DIFFERENTLY);
            }
            Some(_) => {}
        }
    }
    // Then each alteration, by path and line: its added columns and foreign keys, and a mark when it reshapes.
    for shape in shapes.iter().filter(|s| s.op == "alter") {
        let at = table_named(&mut tables, &shape.table_name);
        let name = tables[at].name.clone();
        if shape.reshapes == 1 {
            marks.entry(name.clone()).or_default().insert(RESHAPED);
        }
        if !tables[at].defined {
            continue;
        }
        let mut known: HashSet<String> =
            tables[at].columns.iter().map(|c| c.name.clone()).collect();
        for column in columns_of(shape.id) {
            if known.insert(column.name.clone()) {
                tables[at].columns.push(column);
            }
        }
        add_links(&mut links, &name, shape.id)?;
    }
    // A foreign key to a table the diagram's statements do not create still links, to a table so marked.
    for link in &links {
        table_named(&mut tables, &link.to);
    }

    for table in &mut tables {
        let mut own = marks.remove(&table.name).unwrap_or_default();
        if !table.defined {
            own.insert(NOT_DEFINED);
        }
        table.marks = MARK_ORDER
            .iter()
            .filter(|m| own.contains(*m))
            .map(|m| m.to_string())
            .collect();
    }
    // Both sorts are stable, as JavaScript's.
    tables.sort_by(|a, b| utf16_compare(&a.name, &b.name));
    links.sort_by(|a, b| utf16_compare(&a.from, &b.from));
    Ok(DatabaseDiagram { tables, links })
}

/// `databaseOverview`: each named database with how many tables its statements create, and how many
/// tables are in no named database.
pub fn database_overview(db: &Connection, layer: &str) -> rusqlite::Result<DatabaseOverview> {
    let databases = list_databases(db)?;
    let statements = read_layer(db, layer)?;
    let mut owner_of = database_of_path(&databases);
    let mut counts: Vec<usize> = Vec::new();
    for database in &databases {
        let tables: HashSet<&str> = statements
            .creating
            .iter()
            .filter(|(_, path)| owner_of(path).as_deref() == Some(database.name.as_str()))
            .map(|(table, _)| table.as_str())
            .collect();
        counts.push(tables.len());
    }
    let created_anywhere: HashSet<&str> = statements
        .creating
        .iter()
        .map(|(t, _)| t.as_str())
        .collect();
    let rest = diagram_of(&statements, &mut owner_of, None)?
        .tables
        .iter()
        .filter(|t| t.defined || !created_anywhere.contains(t.name.as_str()))
        .count();
    let summaries = databases
        .into_iter()
        .zip(counts)
        .map(|(database, tables)| DatabaseSummary {
            database,
            tables,
            no_creating_statement: tables == 0,
        })
        .collect();
    Ok(DatabaseOverview {
        databases: summaries,
        tables_in_no_database: rest,
    })
}

/// The type of a column whose statement states none, and the name of one whose name has no letter
/// Mermaid can hold.
const MERMAID_UNTYPED: &str = "untyped";
const MERMAID_UNNAMED: &str = "unnamed";

/// `diagramMermaid`: a diagram as Mermaid `erDiagram` text.
pub fn diagram_mermaid(diagram: &DatabaseDiagram) -> String {
    let mut lines = vec!["erDiagram".to_string()];
    for table in &diagram.tables {
        let entity = mermaid_name(&table.name);
        if !table.marks.is_empty() {
            lines.push(format!(
                "    %% {entity} is marked {}",
                table.marks.join(", ")
            ));
        }
        if table.columns.is_empty() {
            lines.push(format!("    {entity}"));
            continue;
        }
        let foreign: HashSet<&str> = diagram
            .links
            .iter()
            .filter(|l| l.from == table.name)
            .flat_map(|l| l.columns.iter().map(String::as_str))
            .collect();
        lines.push(format!("    {entity} {{"));
        for column in &table.columns {
            let column_type = mermaid_word(&column.column_type, MERMAID_UNTYPED);
            let name = mermaid_word(&column.name, MERMAID_UNNAMED);
            let mut keys: Vec<&str> = Vec::new();
            if column.primary_key {
                keys.push("PK");
            }
            if foreign.contains(column.name.as_str()) {
                keys.push("FK");
            }
            let mut notes: Vec<String> = Vec::new();
            if column.not_null {
                notes.push("NOT NULL".to_string());
            }
            if column_type != column.column_type && !column.column_type.is_empty() {
                notes.push(format!("type {}", column.column_type));
            }
            if name != column.name {
                notes.push(format!("name {}", column.name));
            }
            let comment = if notes.is_empty() {
                String::new()
            } else {
                format!(" \"{}\"", mermaid_text(&notes.join("; ")))
            };
            let keys = if keys.is_empty() {
                String::new()
            } else {
                format!(" {}", keys.join(", "))
            };
            lines.push(format!("        {column_type} {name}{keys}{comment}"));
        }
        lines.push("    }".to_string());
    }
    for link in &diagram.links {
        lines.push(format!(
            "    {} }}o--|| {} : \"{}\"",
            mermaid_name(&link.from),
            mermaid_name(&link.to),
            mermaid_text(&link.columns.join(", "))
        ));
    }
    format!("{}\n", lines.join("\n"))
}

/// Text inside Mermaid's double quotes: each double quote as `'`, each run of control characters as
/// one space.
fn mermaid_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_controls = false;
    for c in text.chars() {
        let control = matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}');
        if control {
            if !in_controls {
                out.push(' ');
            }
            in_controls = true;
            continue;
        }
        in_controls = false;
        out.push(if c == '"' { '\'' } else { c });
    }
    out
}

/// An entity's name, in double quotes.
fn mermaid_name(name: &str) -> String {
    format!("\"{}\"", mermaid_text(name))
}

/// A type or an attribute name as Mermaid's grammar holds it: from its first letter on, each run of
/// other characters as `_`; `fallback` when nothing is left.
fn mermaid_word(text: &str, fallback: &str) -> String {
    let kept =
        |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '(' | ')' | '[' | ']' | '-');
    let mut word = String::with_capacity(text.len());
    let mut in_other = false;
    for c in text.chars() {
        if kept(c) {
            word.push(c);
            in_other = false;
        } else if !in_other {
            word.push('_');
            in_other = true;
        }
    }
    let word = word.trim_start_matches(|c: char| !c.is_ascii_alphabetic());
    if word.is_empty() {
        fallback.to_string()
    } else {
        word.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::{mermaid_text, mermaid_word};

    #[test]
    fn mermaid_words_keep_what_the_grammar_holds() {
        assert_eq!(mermaid_word("varchar(20)", "untyped"), "varchar(20)");
        assert_eq!(
            mermaid_word("double precision", "untyped"),
            "double_precision"
        );
        assert_eq!(mermaid_word("2nd col", "unnamed"), "nd_col");
        assert_eq!(mermaid_word("_x", "unnamed"), "x");
        assert_eq!(mermaid_word("été", "unnamed"), "t_");
        assert_eq!(mermaid_word("123", "unnamed"), "unnamed");
        assert_eq!(mermaid_word("", "untyped"), "untyped");
    }

    #[test]
    fn mermaid_text_drops_quotes_and_control_runs() {
        assert_eq!(mermaid_text("a \"b\"\n\r\tc\u{7f}"), "a 'b' c ");
    }
}
