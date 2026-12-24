//! Which tool each language of a repo would be built with now, and whose copy it is, as
//! `code-graph tools` lists it. It runs the find order and
//! only that: it downloads and installs nothing.
use serde::{Deserialize, Serialize};

use crate::contract::{CopySearch, LanguageTool};
use crate::copy::find_copy;
use crate::kit::CopyPlaces;

/// The layer of the indexed base branch.
const BASE_LAYER: &str = "base";

/// What a language has for a tool: a settings format or a stylesheet, which holds names and no code
/// and waits on no tool; no tool, so name-based resolution makes its edges; or its tool.
#[derive(Clone, Copy)]
pub enum ToolOf {
    NoCode,
    NoTool,
    Tool(&'static dyn LanguageTool),
}

/// The helper a row names: where it is kept, whether it is built yet, and the tool that builds it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RowHelper {
    pub name: String,
    pub built: bool,
    pub built_by: String,
    pub path: String,
}

/// One language of the repo: its tool and the copy the find order finds, or that it has no tool.
/// `whose` is "missing" when none is found; every field but `language` is null with no tool.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ToolRow {
    pub language: String,
    pub tool: Option<String>,
    pub whose: Option<String>,
    pub version: Option<String>,
    pub path: Option<String>,
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub helper: Option<RowHelper>,
}

/// The languages of the repo's indexed base branch, by name; none when it is not indexed yet.
pub fn base_languages(db: &rusqlite::Connection) -> rusqlite::Result<Vec<String>> {
    layer_languages(db, BASE_LAYER)
}

/// The languages of the files of `layer`, by name; none when the graph does not hold it.
pub fn layer_languages(db: &rusqlite::Connection, layer: &str) -> rusqlite::Result<Vec<String>> {
    let mut query = db.prepare(
        "SELECT DISTINCT lang FROM files WHERE layer = ? AND lang IS NOT NULL ORDER BY lang",
    )?;
    query
        .query_map([layer], |row| row.get::<_, String>(0))?
        .collect()
}

/// Each language's tool and the copy found for it now, in the order of the languages given. A
/// settings format has no row.
pub fn tool_rows(
    languages: &[String],
    tool_of: &dyn Fn(&str) -> ToolOf,
    places: &CopyPlaces,
) -> Vec<ToolRow> {
    let row = |language: &String, tool: Option<String>, whose: Option<String>| ToolRow {
        language: language.clone(),
        tool,
        whose,
        version: None,
        path: None,
        note: None,
        helper: None,
    };
    languages
        .iter()
        .filter_map(|language| match tool_of(language) {
            ToolOf::NoCode => None,
            ToolOf::NoTool => Some(row(language, None, None)),
            ToolOf::Tool(tool) => Some(match find_copy(tool.copy(), places) {
                CopySearch::Missing { missing } => ToolRow {
                    note: Some(missing),
                    ..row(
                        language,
                        Some(tool.name().to_string()),
                        Some("missing".to_string()),
                    )
                },
                CopySearch::Found(found) => ToolRow {
                    language: language.clone(),
                    tool: Some(tool.name().to_string()),
                    whose: Some(found.whose.clone()),
                    version: Some(found.version.clone()),
                    path: Some(found.path.clone()),
                    note: found.note.clone(),
                    helper: tool
                        .helper(&found, &places.state_dir)
                        .map(|helper| RowHelper {
                            name: helper.name,
                            built: helper.built,
                            built_by: helper.built_by,
                            path: helper.path,
                        }),
                },
            }),
        })
        .collect()
}

/// How a whose reads in a line: a program's own copy reads as that program's copy.
fn whose_words(whose: &str) -> String {
    match whose {
        "setting" => "the setting's copy".to_string(),
        "user" => "the user's copy".to_string(),
        other => format!("{other}'s copy"),
    }
}

/// The text JavaScript writes for a value that may be null, in a template.
fn or_null(value: &Option<String>) -> &str {
    value.as_deref().unwrap_or("null")
}

/// One row as a line of `<program> tools`.
pub fn tool_line(row: &ToolRow) -> String {
    let Some(tool) = &row.tool else {
        return format!(
            "{}: no language tool; name-based resolution makes its edges",
            row.language
        );
    };
    let whose = match row.whose.as_deref() {
        None | Some("missing") => {
            return format!(
                "{}: {tool} is missing ({}); name-based resolution makes its edges",
                row.language,
                or_null(&row.note)
            );
        }
        Some(whose) => whose,
    };
    let line = format!(
        "{}: {tool}, {}, {}, at {}{}",
        row.language,
        whose_words(whose),
        or_null(&row.version),
        or_null(&row.path),
        row.note
            .as_ref()
            .map(|note| format!(" ({note})"))
            .unwrap_or_default()
    );
    let Some(helper) = &row.helper else {
        return line;
    };
    if helper.built {
        format!(
            "{line}; its helper {}, built by {}, at {}",
            helper.name, helper.built_by, helper.path
        )
    } else {
        format!(
            "{line}; its helper {} is not built yet: the first index of a {} repo builds it with {}",
            helper.name, row.language, helper.built_by
        )
    }
}
