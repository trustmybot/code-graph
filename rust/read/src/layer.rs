//! A layer as a read answers from it: its row of `layers`, which says what the graph was built
//! from, and the note an empty lookup adds when the graph holds code it does not read.
use crate::error::LookupError;
use crate::graph::Graph;
use crate::js_json;
use crate::{find, linguist, not_read, notes};
use rusqlite::OptionalExtension;
use serde_json::{Map, Value};
use std::collections::HashSet;

/// The version of code-graph's reader of the code. A layer built by another is built again by an
/// index.
pub const EXTRACTOR_VERSION: i64 = 156;

/// The parts of a layer's row a read's freshness says.
#[derive(Debug, Clone, PartialEq)]
pub struct LayerInfo {
    /// The layer's name, such as `checkout:main`.
    pub name: String,
    pub commit_sha: String,
    pub built_at: String,
    pub strategy: String,
    /// Every part of the layer's note, joined by "; " (`layerNoteText`); `None` when it has none.
    pub note: Option<String>,
    /// Statements a parser could not read (`layerNotRead(...).statements ?? 0`).
    pub statements_not_read: f64,
    pub extractor: i64,
}

impl Graph {
    /// The layer's row, or `None` when the graph has no such layer. A graph of another schema is
    /// refused, as every read refuses it.
    pub fn layer_info(&self, layer: &str) -> Result<Option<LayerInfo>, LookupError> {
        self.read(|db| {
            db.query_row(
                "SELECT commit_sha, built_at, strategy, strategy_note, not_read, extractor FROM layers WHERE layer = ?",
                [layer],
                |row| {
                    let note: Option<String> = row.get(3)?;
                    let stored: Option<String> = row.get(4)?;
                    let parts = notes::note_parts(note.as_deref());
                    let info = LayerInfo {
                        name: layer.to_string(),
                        commit_sha: row.get(0)?,
                        built_at: row.get(1)?,
                        strategy: row.get(2)?,
                        note: (!parts.is_empty()).then(|| parts.join("; ")),
                        statements_not_read: not_read::parse(stored.as_deref())
                            .statements
                            .unwrap_or(0.0),
                        extractor: row.get(5)?,
                    };
                    Ok((info, note))
                },
            )
            .optional()
            .and_then(|read| {
                read.map(|(mut info, note)| {
                    info.strategy = crate::stats::resolved_strategy(
                        db,
                        layer,
                        &info.strategy,
                        note.as_deref(),
                    )?;
                    Ok(info)
                })
                .transpose()
            })
            .map_err(|error| LookupError::read(self.file(), error))
        })
    }

    /// `notReadNote(db, layer, asked)`: `unreadLanguages`, the languages the layer does not read as
    /// its build stored them, when there are any; and `unreadFile`, the file asked for, as a
    /// path or as `path#name`, when the graph has it and does not read its language. An empty object
    /// when neither holds.
    pub fn not_read_note(
        &self,
        layer: &str,
        asked: Option<&str>,
    ) -> Result<Map<String, Value>, LookupError> {
        self.read(|db| {
            let stored: Option<String> = db
                .query_row(
                    "SELECT not_read FROM layers WHERE layer = ?",
                    [layer],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| LookupError::read(self.file(), error))?
                .flatten();
            let languages = stored_languages(stored.as_deref());
            let mut note = Map::new();
            let counted: HashSet<String> = languages
                .iter()
                .filter_map(|item| item.get("name").and_then(Value::as_str))
                .map(str::to_string)
                .collect();
            let asked = asked
                .map(|text| find::asked(db, layer, text, None))
                .transpose()
                .map_err(|error| LookupError::read(self.file(), error))?
                .map(|asked| asked.file.unwrap_or(asked.name));
            let file = match asked {
                None => None,
                Some(path) => match linguist::unread_language_of(path, &counted)
                    .map_err(LookupError::failure)?
                {
                    None => None,
                    Some(language) => db
                        .query_row(
                            "SELECT 1 FROM files WHERE layer = ? AND path = ? AND lang IS NULL",
                            [layer, path],
                            |_| Ok(()),
                        )
                        .optional()
                        .map_err(|error| LookupError::read(self.file(), error))?
                        .map(|()| {
                            let mut file = Map::new();
                            file.insert("path".into(), Value::String(path.to_string()));
                            file.insert("language".into(), Value::String(language));
                            Value::Object(file)
                        }),
                },
            };
            if !languages.is_empty() {
                note.insert("unreadLanguages".into(), Value::Array(languages));
            }
            if let Some(file) = file {
                note.insert("unreadFile".into(), file);
            }
            Ok(note)
        })
    }
}

/// `parseNotRead(text).languages` as the TypeScript passes it through: the stored list as it is,
/// empty when the text is not JSON or holds no list.
fn stored_languages(text: Option<&str>) -> Vec<Value> {
    let Some(Value::Object(value)) = text.and_then(js_json::parse) else {
        return Vec::new();
    };
    match value.get("languages") {
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::stored_languages;

    #[test]
    fn the_stored_languages_pass_through() {
        let items = stored_languages(Some(
            r#"{"languages":[{"name":"Go","files":2}],"leftOut":[]}"#,
        ));
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["name"], "Go");
        assert!(stored_languages(Some("not json")).is_empty());
        assert!(stored_languages(None).is_empty());
    }
}
