//! A knowledge write as a plan for the caller's own connection: the write runs on temporary copies
//! of the tables it changes, which shadow graph.db's own (SQLite reads a table's unqualified name in
//! `temp` first), and the plan is the statements that turn the rows the copies were given into the
//! rows the write left. The write never asks graph.db for its write lock, so a caller holding that
//! lock in its own transaction runs the plan there, and the change commits or rolls back with it.
//! Every other table the write reads, such as `symbols`, is read from graph.db as committed.
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OptionalExtension, params_from_iter};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::HashMap;

/// One statement of a plan, its parameters bound in order to its `?`s.
#[derive(Serialize, Debug, PartialEq)]
pub struct Statement {
    pub sql: String,
    pub params: Vec<Value>,
}

/// Why a plan could not be made: graph.db could not be read, or the rows given do not fit a table.
#[derive(Debug)]
pub enum PlanError {
    Graph(rusqlite::Error),
    Rows(String),
}

impl From<rusqlite::Error> for PlanError {
    fn from(error: rusqlite::Error) -> Self {
        PlanError::Graph(error)
    }
}

impl std::fmt::Display for PlanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PlanError::Graph(error) => write!(f, "{error}"),
            PlanError::Rows(message) => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for PlanError {}

/// A table shadowed by a temporary copy: its columns, the positions of its primary key, and the
/// rows the copy started with.
struct Shadowed {
    name: String,
    columns: Vec<String>,
    key: Vec<usize>,
    before: Vec<Vec<SqlValue>>,
}

/// The tables shadowed on one connection, in the order a parent precedes the tables that refer to it.
#[derive(Default)]
pub struct Shadows {
    tables: Vec<Shadowed>,
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// The table's columns and the positions of its primary key, as graph.db's schema has them.
fn columns_of(db: &Connection, table: &str) -> Result<(Vec<String>, Vec<usize>), PlanError> {
    let mut statement =
        db.prepare("SELECT name, pk FROM pragma_table_info(?, 'main') ORDER BY cid")?;
    let rows: Vec<(String, i64)> = statement
        .query_map([table], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut key: Vec<(i64, usize)> = rows
        .iter()
        .enumerate()
        .filter(|(_, (_, pk))| *pk > 0)
        .map(|(at, (_, pk))| (*pk, at))
        .collect();
    key.sort_unstable();
    if rows.is_empty() {
        return Err(PlanError::Rows(format!(
            "the code graph has no table {table}"
        )));
    }
    if key.is_empty() {
        return Err(PlanError::Rows(format!(
            "the table {table} has no primary key, so a plan cannot name its rows"
        )));
    }
    Ok((
        rows.into_iter().map(|(name, _)| name).collect(),
        key.into_iter().map(|(_, at)| at).collect(),
    ))
}

/// Makes the temporary copy of graph.db's `table`, empty, with its constraints and keys.
fn create_copy(db: &Connection, table: &str) -> Result<(), PlanError> {
    let sql: Option<String> = db
        .query_row(
            "SELECT sql FROM main.sqlite_master WHERE type = 'table' AND name = ?",
            [table],
            |row| row.get(0),
        )
        .optional()?;
    let Some(sql) = sql else {
        return Err(PlanError::Rows(format!(
            "the code graph has no table {table}"
        )));
    };
    let prefix = "CREATE TABLE ";
    if !sql
        .get(..prefix.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(prefix))
    {
        return Err(PlanError::Rows(format!(
            "the table {table} is not made by a plain CREATE TABLE"
        )));
    }
    db.execute_batch(&format!("CREATE TEMP TABLE {}", &sql[prefix.len()..]))?;
    Ok(())
}

fn sql_value(table: &str, column: &str, value: &Value) -> Result<SqlValue, PlanError> {
    Ok(match value {
        Value::Null => SqlValue::Null,
        Value::Bool(b) => SqlValue::Integer(i64::from(*b)),
        Value::Number(n) => match n.as_i64() {
            Some(i) => SqlValue::Integer(i),
            None => SqlValue::Real(n.as_f64().unwrap_or(f64::NAN)),
        },
        Value::String(s) => SqlValue::Text(s.clone()),
        Value::Array(_) | Value::Object(_) => {
            return Err(PlanError::Rows(format!(
                "the column {table}.{column} must hold text, a number or null"
            )));
        }
    })
}

fn json_value(table: &str, value: &SqlValue) -> Result<Value, PlanError> {
    Ok(match value {
        SqlValue::Null => Value::Null,
        SqlValue::Integer(i) => Value::from(*i),
        SqlValue::Real(r) => serde_json::Number::from_f64(*r)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        SqlValue::Text(s) => Value::String(s.clone()),
        SqlValue::Blob(_) => {
            return Err(PlanError::Rows(format!(
                "the table {table} holds a blob, which a plan does not carry"
            )));
        }
    })
}

/// The rows of a temporary copy, in the order they were written.
fn rows_of(
    db: &Connection,
    table: &str,
    columns: &[String],
) -> Result<Vec<Vec<SqlValue>>, PlanError> {
    let list: Vec<String> = columns.iter().map(|c| quoted(c)).collect();
    let mut statement = db.prepare(&format!(
        "SELECT {} FROM temp.{} ORDER BY rowid",
        list.join(", "),
        quoted(table)
    ))?;
    let rows = statement
        .query_map([], |row| {
            (0..columns.len())
                .map(|at| row.get::<_, SqlValue>(at))
                .collect::<rusqlite::Result<Vec<_>>>()
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

impl Shadows {
    /// Shadows graph.db's `table` with a copy holding `rows`, each an object by column name, as the
    /// caller's connection reads them.
    pub fn given(
        &mut self,
        db: &Connection,
        table: &str,
        rows: &[Map<String, Value>],
    ) -> Result<(), PlanError> {
        let (columns, key) = columns_of(db, table)?;
        create_copy(db, table)?;
        let list: Vec<String> = columns.iter().map(|c| quoted(c)).collect();
        let marks = vec!["?"; columns.len()].join(", ");
        let mut insert = db.prepare(&format!(
            "INSERT INTO temp.{} ({}) VALUES ({marks})",
            quoted(table),
            list.join(", ")
        ))?;
        for row in rows {
            let values = columns
                .iter()
                .map(|column| match row.get(column) {
                    Some(value) => sql_value(table, column, value),
                    None => Err(PlanError::Rows(format!(
                        "a row of {table} given to the plan has no column {column}"
                    ))),
                })
                .collect::<Result<Vec<_>, _>>()?;
            insert.execute(params_from_iter(values))?;
        }
        let before = rows_of(db, table, &columns)?;
        self.tables.push(Shadowed {
            name: table.to_string(),
            columns,
            key,
            before,
        });
        Ok(())
    }

    /// Shadows graph.db's `table` with a copy of its committed rows.
    pub fn copied(&mut self, db: &Connection, table: &str) -> Result<(), PlanError> {
        let (columns, key) = columns_of(db, table)?;
        create_copy(db, table)?;
        let list: Vec<String> = columns.iter().map(|c| quoted(c)).collect();
        db.execute(
            &format!(
                "INSERT INTO temp.{t} ({c}) SELECT {c} FROM main.{t}",
                t = quoted(table),
                c = list.join(", ")
            ),
            [],
        )?;
        let before = rows_of(db, table, &columns)?;
        self.tables.push(Shadowed {
            name: table.to_string(),
            columns,
            key,
            before,
        });
        Ok(())
    }

    /// The statements that turn the rows each copy started with into the rows it holds now: rows
    /// written and changed, parents first, then rows removed, the tables that refer to a parent first.
    pub fn plan(&self, db: &Connection) -> Result<Vec<Statement>, PlanError> {
        let mut writes = Vec::new();
        let mut removals = Vec::new();
        for table in &self.tables {
            let after = rows_of(db, &table.name, &table.columns)?;
            let key_of = |row: &[SqlValue]| -> String {
                let key: Vec<String> = table
                    .key
                    .iter()
                    .map(|&at| format!("{:?}", row[at]))
                    .collect();
                key.join("\u{0}")
            };
            let before: HashMap<String, &Vec<SqlValue>> =
                table.before.iter().map(|row| (key_of(row), row)).collect();
            let after_keys: std::collections::HashSet<String> =
                after.iter().map(|row| key_of(row)).collect();
            let name = quoted(&table.name);
            let key_sql: Vec<String> = table
                .key
                .iter()
                .map(|&at| format!("{} = ?", quoted(&table.columns[at])))
                .collect();
            let key_params = |row: &[SqlValue]| -> Result<Vec<Value>, PlanError> {
                table
                    .key
                    .iter()
                    .map(|&at| json_value(&table.name, &row[at]))
                    .collect()
            };
            for row in &after {
                match before.get(&key_of(row)) {
                    None => {
                        let list: Vec<String> = table.columns.iter().map(|c| quoted(c)).collect();
                        writes.push(Statement {
                            sql: format!(
                                "INSERT INTO {name} ({}) VALUES ({})",
                                list.join(", "),
                                vec!["?"; list.len()].join(", ")
                            ),
                            params: row
                                .iter()
                                .map(|value| json_value(&table.name, value))
                                .collect::<Result<_, _>>()?,
                        });
                    }
                    Some(old) => {
                        let changed: Vec<usize> =
                            (0..row.len()).filter(|&at| row[at] != old[at]).collect();
                        if changed.is_empty() {
                            continue;
                        }
                        let set: Vec<String> = changed
                            .iter()
                            .map(|&at| format!("{} = ?", quoted(&table.columns[at])))
                            .collect();
                        let mut params = changed
                            .iter()
                            .map(|&at| json_value(&table.name, &row[at]))
                            .collect::<Result<Vec<_>, _>>()?;
                        params.extend(key_params(row)?);
                        writes.push(Statement {
                            sql: format!(
                                "UPDATE {name} SET {} WHERE {}",
                                set.join(", "),
                                key_sql.join(" AND ")
                            ),
                            params,
                        });
                    }
                }
            }
            let mut removed = Vec::new();
            for row in &table.before {
                if !after_keys.contains(&key_of(row)) {
                    removed.push(Statement {
                        sql: format!("DELETE FROM {name} WHERE {}", key_sql.join(" AND ")),
                        params: key_params(row)?,
                    });
                }
            }
            removals.push(removed);
        }
        writes.extend(removals.into_iter().rev().flatten());
        Ok(writes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn graph(file: &std::path::Path) -> Connection {
        let db = Connection::open(file).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE parents (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, n INTEGER NOT NULL);
             CREATE TABLE children (parent_id TEXT NOT NULL REFERENCES parents(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, PRIMARY KEY (parent_id, ordinal));
             INSERT INTO parents VALUES ('a', 'A', 1), ('b', 'B', 2);
             INSERT INTO children VALUES ('a', 0), ('b', 0);",
        )
        .unwrap();
        db
    }

    fn rows(value: Value) -> Vec<Map<String, Value>> {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn a_plan_writes_changes_and_removes_parents_first_and_their_rows_last() {
        let dir = std::env::temp_dir().join(format!("code-graph-plan-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("graph.db");
        let _ = std::fs::remove_file(&file);
        let owner = graph(&file);
        // The caller holds the write lock: the plan is made without it.
        owner.execute_batch("BEGIN IMMEDIATE").unwrap();
        let db = Connection::open(&file).unwrap();
        db.execute_batch("PRAGMA foreign_keys = ON").unwrap();
        let mut shadows = Shadows::default();
        shadows
            .given(
                &db,
                "parents",
                &rows(
                    json!([{ "id": "a", "name": "A", "n": 1 }, { "id": "b", "name": "B", "n": 2 }]),
                ),
            )
            .unwrap();
        shadows
            .given(
                &db,
                "children",
                &rows(
                    json!([{ "parent_id": "a", "ordinal": 0 }, { "parent_id": "b", "ordinal": 0 }]),
                ),
            )
            .unwrap();
        db.execute_batch(
            "UPDATE parents SET n = 3 WHERE id = 'a';
             INSERT INTO parents VALUES ('c', 'C', 4);
             INSERT INTO children VALUES ('c', 0);
             DELETE FROM parents WHERE id = 'b';",
        )
        .unwrap();
        let plan = shadows.plan(&db).unwrap();
        let sql: Vec<&str> = plan.iter().map(|s| s.sql.as_str()).collect();
        assert_eq!(
            sql,
            [
                "UPDATE \"parents\" SET \"n\" = ? WHERE \"id\" = ?",
                "INSERT INTO \"parents\" (\"id\", \"name\", \"n\") VALUES (?, ?, ?)",
                "INSERT INTO \"children\" (\"parent_id\", \"ordinal\") VALUES (?, ?)",
                "DELETE FROM \"children\" WHERE \"parent_id\" = ? AND \"ordinal\" = ?",
                "DELETE FROM \"parents\" WHERE \"id\" = ?",
            ]
        );
        assert_eq!(plan[0].params, [json!(3), json!("a")]);
        assert_eq!(plan[4].params, [json!("b")]);
        let committed: i64 = db
            .query_row("SELECT count(*) FROM main.parents", [], |row| row.get(0))
            .unwrap();
        assert_eq!(committed, 2);
        owner.execute_batch("ROLLBACK").unwrap();
        drop(db);
        drop(owner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rows_that_do_not_fit_the_table_are_refused() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER)")
            .unwrap();
        let mut shadows = Shadows::default();
        let error = shadows
            .given(&db, "t", &rows(json!([{ "id": "a" }])))
            .unwrap_err();
        assert_eq!(
            error.to_string(),
            "a row of t given to the plan has no column n"
        );
        let error = Shadows::default().given(&db, "none", &[]).unwrap_err();
        assert_eq!(error.to_string(), "the code graph has no table none");
    }
}
