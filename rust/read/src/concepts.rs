//! The concepts as code_graph_concept_list reads them, as graph.db stores them and never written:
//! `listConcepts`, `getConcept` and `conceptsOn` in src/knowledge/concepts.ts.
use crate::js_text::is_js_space;
use rusqlite::{Connection, OptionalExtension, Row, params};

/// A file, or a symbol in it, a concept is anchored to, with whether the last re-check found it.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptAnchor {
    pub path: String,
    pub qualified_name: String,
    pub present: bool,
}

/// A concept as `getConcept` gives it: `Concept` in src/knowledge/concepts.ts.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptAnswer {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub body: String,
    pub design_page: Option<String>,
    pub status: String,
    pub status_reason: Option<String>,
    pub checked_sha: Option<String>,
    pub anchors: Vec<ConceptAnchor>,
    pub updated_at: String,
}

/// The columns `load` reads, in the order of `concept_row`.
const CONCEPT_COLUMNS: &str =
    "id, name, kind, body, design_page, status, status_reason, checked_sha, updated_at";

fn concept_row(row: &Row) -> rusqlite::Result<ConceptAnswer> {
    Ok(ConceptAnswer {
        id: row.get(0)?,
        name: row.get(1)?,
        kind: row.get(2)?,
        body: row.get(3)?,
        design_page: row.get(4)?,
        status: row.get(5)?,
        status_reason: row.get(6)?,
        checked_sha: row.get(7)?,
        anchors: Vec::new(),
        updated_at: row.get(8)?,
    })
}

/// `load`: the concept with its anchors in the order written.
fn with_anchors(db: &Connection, mut concept: ConceptAnswer) -> rusqlite::Result<ConceptAnswer> {
    concept.anchors = db
        .prepare_cached(
            "SELECT path, qualified_name, present FROM concept_anchors WHERE concept_id = ? ORDER BY ordinal",
        )?
        .query_map(params![concept.id], |row| {
            Ok(ConceptAnchor {
                path: row.get(0)?,
                qualified_name: row.get(1)?,
                present: row.get::<_, i64>(2)? == 1,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(concept)
}

/// `getConcept`: the concept of this id or name, or none.
pub fn concept(db: &Connection, id_or_name: &str) -> rusqlite::Result<Option<ConceptAnswer>> {
    let found = db
        .prepare(&format!(
            "SELECT {CONCEPT_COLUMNS} FROM concepts WHERE id = ? OR name = ?"
        ))?
        .query_row(params![id_or_name, id_or_name], concept_row)
        .optional()?;
    found.map(|concept| with_anchors(db, concept)).transpose()
}

/// `conceptsOn`: the concepts anchored to any of `paths`, by name; none for no path.
pub fn concepts_on(db: &Connection, paths: &[String]) -> rusqlite::Result<Vec<ConceptAnswer>> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let columns = CONCEPT_COLUMNS
        .split(", ")
        .map(|column| format!("c.{column}"))
        .collect::<Vec<_>>()
        .join(", ");
    let marks = vec!["?"; paths.len()].join(", ");
    let mut statement = db.prepare(&format!(
        "SELECT DISTINCT {columns} FROM concepts c JOIN concept_anchors a ON a.concept_id = c.id WHERE a.path IN ({marks}) ORDER BY c.name"
    ))?;
    let found: Vec<ConceptAnswer> = statement
        .query_map(rusqlite::params_from_iter(paths), concept_row)?
        .collect::<rusqlite::Result<_>>()?;
    found
        .into_iter()
        .map(|concept| with_anchors(db, concept))
        .collect()
}

/// `query.toLowerCase().split(/\s+/).filter(Boolean)`: the words a concept must hold.
fn query_words(query: &str) -> Vec<String> {
    query
        .to_lowercase()
        .split(is_js_space)
        .filter(|word| !word.is_empty())
        .map(str::to_string)
        .collect()
}

/// `listConcepts`: every concept, or those whose name or body holds each word of `query`; broken ones first.
fn concepts(db: &Connection, query: Option<&str>) -> rusqlite::Result<Vec<ConceptAnswer>> {
    let words = query_words(query.unwrap_or(""));
    let mut statement = db.prepare(&format!(
        "SELECT {CONCEPT_COLUMNS} FROM concepts ORDER BY status = 'verified', name"
    ))?;
    let mut out = Vec::new();
    for row in statement.query_map([], concept_row)? {
        let concept = row?;
        let text = format!("{} {}", concept.name, concept.body).to_lowercase();
        if words.iter().all(|word| text.contains(word.as_str())) {
            out.push(with_anchors(db, concept)?);
        }
    }
    Ok(out)
}

/// Every concept of the graph, or those whose name or body holds each word of `query`, as
/// `listConcepts(db, query)` answers.
pub fn list_concepts(
    graph: &crate::Graph,
    query: Option<&str>,
) -> Result<Vec<ConceptAnswer>, crate::LookupError> {
    graph.read(|db| {
        concepts(db, query).map_err(|error| crate::LookupError::read(graph.file(), error))
    })
}

/// The concept of the graph whose id or name is `id_or_name`, or none, as `getConcept(db,
/// idOrName)` answers.
pub fn get_concept(
    graph: &crate::Graph,
    id_or_name: &str,
) -> Result<Option<ConceptAnswer>, crate::LookupError> {
    graph.read(|db| {
        concept(db, id_or_name).map_err(|error| crate::LookupError::read(graph.file(), error))
    })
}

#[cfg(test)]
mod tests {
    use super::query_words;

    #[test]
    fn query_words_split_on_javascript_space() {
        assert_eq!(query_words(" Price\u{3000}ROUND\t"), ["price", "round"]);
        assert!(query_words("").is_empty());
        // U+0085 is no space to JavaScript, so it stays inside the word.
        assert_eq!(query_words("a\u{85}b"), ["a\u{85}b"]);
    }
}
