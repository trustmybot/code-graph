//! The re-check of the concepts: each concept's anchors checked against a
//! layer and its design page against the commit's files; a concept whose code or page is gone is
//! marked broken, never dropped.
use crate::clock::{new_id, now_iso};
use crate::markdown::anchors_of;
use crate::writes::{Written, name_refusal};
use crate::{RecheckError, checked_layer, short_commit};
use code_graph_read::js_text::js_trim;
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashMap;

/// `parseAnchor`: `path` or `path#QualifiedName`, both trimmed, the path without a leading `./`;
/// the qualified name is empty when the text has no `#`.
pub fn parse_anchor(text: &str) -> (String, String) {
    let (path, qualified_name) = match text.find('#') {
        Some(hash) => (&text[..hash], js_trim(&text[hash + 1..])),
        None => (text, ""),
    };
    let path = js_trim(path);
    let path = path.strip_prefix("./").unwrap_or(path);
    (path.to_string(), qualified_name.to_string())
}

/// `anchorText`: `path#QualifiedName`, or the path alone for a file.
fn anchor_text(path: &str, qualified_name: &str) -> String {
    if qualified_name.is_empty() {
        path.to_string()
    } else {
        format!("{path}#{qualified_name}")
    }
}

/// `anchorPresent` on `layer`: the file, or the symbol in it when the anchor names one.
fn anchor_present(
    db: &Connection,
    layer: &str,
    path: &str,
    qualified_name: &str,
) -> rusqlite::Result<bool> {
    let found = if qualified_name.is_empty() {
        db.prepare_cached("SELECT 1 FROM files WHERE layer = ? AND path = ?")?
            .query_row(params![layer, path], |_| Ok(()))
            .optional()?
    } else {
        db.prepare_cached(
            "SELECT 1 FROM symbols WHERE layer = ? AND path = ? AND qualified_name = ?",
        )?
        .query_row(params![layer, path, qualified_name], |_| Ok(()))
        .optional()?
    };
    Ok(found.is_some())
}

/// `designPageText` of the parsed page, as a concept stores it: the heading lowercased.
pub(crate) fn design_page_text(text: &str) -> String {
    let (path, heading) = parse_anchor(text);
    anchor_text(&path, &heading.to_lowercase())
}

/// `designPageGone`: what of the design page `text` (`path` or `path#heading`) the commit lacks,
/// said for the reader; none when its file and heading are there.
fn design_page_gone(
    read: &mut dyn FnMut(&str) -> Result<Option<String>, String>,
    text: &str,
) -> Result<Option<String>, RecheckError> {
    let (path, heading) = parse_anchor(text);
    let heading = heading.to_lowercase();
    let Some(markdown) = read(&path).map_err(RecheckError::Git)? else {
        return Ok(Some(format!("no file {path}")));
    };
    if !heading.is_empty() && !anchors_of(&markdown).contains(&heading) {
        return Ok(Some(format!("no heading #{heading} in {path}")));
    }
    Ok(None)
}

/// `recheckConcepts`: marks whether each anchor is in `layer`, then each concept verified or
/// broken at `commit`, naming its anchors gone and what of its design page is gone. `read` answers a
/// file of the commit by path, none when the commit lacks it, as `commitReader` does.
pub fn recheck_concepts(
    db: &Connection,
    layer: &str,
    commit: &str,
    read: &mut dyn FnMut(&str) -> Result<Option<String>, String>,
) -> Result<(), RecheckError> {
    let now = now_iso();
    let anchors: Vec<(String, i64, String, String)> = db
        .prepare("SELECT concept_id, ordinal, path, qualified_name FROM concept_anchors")?
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut gone: HashMap<String, Vec<String>> = HashMap::new();
    for (concept_id, ordinal, path, qualified_name) in anchors {
        let present = anchor_present(db, layer, &path, &qualified_name)?;
        db.prepare_cached(
            "UPDATE concept_anchors SET present = ? WHERE concept_id = ? AND ordinal = ?",
        )?
        .execute(params![i64::from(present), concept_id, ordinal])?;
        if !present {
            gone.entry(concept_id)
                .or_default()
                .push(anchor_text(&path, &qualified_name));
        }
    }
    let at = short_commit(commit);
    let concepts: Vec<(String, Option<String>)> = db
        .prepare("SELECT id, design_page FROM concepts")?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (id, design_page) in concepts {
        let mut reasons = Vec::new();
        if let Some(missing) = gone.get(&id) {
            reasons.push(format!("gone at {at}: {}", missing.join(", ")));
        }
        if let Some(page) = design_page
            && let Some(page_gone) = design_page_gone(read, &page)?
        {
            reasons.push(format!("design page gone at {at}: {page_gone}"));
        }
        let (status, reason) = if reasons.is_empty() {
            ("verified", None)
        } else {
            ("broken", Some(reasons.join("; ")))
        };
        db.prepare_cached(
            "UPDATE concepts SET status = ?, status_reason = ?, checked_at = ?, checked_sha = ? WHERE id = ?",
        )?
        .execute(params![status, reason, now, commit, id])?;
    }
    Ok(())
}

/// A file, or a symbol in it, as `upsertConcept` is given an anchor.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorInput {
    pub path: String,
    pub qualified_name: String,
}

/// What `upsertConcept` is given.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptInput {
    pub name: String,
    pub kind: String,
    pub body: String,
    pub anchors: Vec<AnchorInput>,
    pub design_page: Option<String>,
}

/// What `upsertConcept` answers: the concept written, or none with the anchors not found, what
/// of the design page is gone and why its name is refused.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptWritten {
    pub concept: Option<code_graph_read::ConceptAnswer>,
    pub missing: Vec<String>,
    pub page_gone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// `upsertConcept`: writes a concept as `actor` (its JSON text) at `commit`, replacing the one of the
/// same name, when every anchor is in the `checked_layer` and its design page in the commit; `read`
/// answers a file of the commit, as `readerAt` does, and is called only for a design page.
pub fn upsert_concept(
    db: &Connection,
    actor: &str,
    input: &ConceptInput,
    commit: &str,
    read: &mut dyn FnMut(&str) -> Result<Option<String>, String>,
) -> Result<ConceptWritten, RecheckError> {
    let layer = checked_layer(db)?;
    let mut missing = Vec::new();
    for anchor in &input.anchors {
        if !anchor_present(db, &layer, &anchor.path, &anchor.qualified_name)? {
            missing.push(anchor_text(&anchor.path, &anchor.qualified_name));
        }
    }
    let page_gone = match &input.design_page {
        Some(page) => design_page_gone(read, page)?,
        None => None,
    };
    let existing: Option<String> = db
        .query_row(
            "SELECT id FROM concepts WHERE name = ?",
            params![input.name],
            |row| row.get(0),
        )
        .optional()?;
    let reason = match existing {
        Some(_) => None,
        None => name_refusal("a concept", &input.name),
    };
    if !missing.is_empty() || page_gone.is_some() || reason.is_some() {
        return Ok(ConceptWritten {
            concept: None,
            missing,
            page_gone,
            reason,
        });
    }
    let page = input.design_page.as_deref().map(design_page_text);
    let now = now_iso();
    let id = match existing {
        Some(id) => {
            db.execute(
                "UPDATE concepts SET kind = ?, body = ?, design_page = ?, status = 'verified', status_reason = NULL, checked_at = ?, checked_sha = ?, updated_by = ?, updated_at = ? WHERE id = ?",
                params![input.kind, input.body, page, now, commit, actor, now, id],
            )?;
            db.execute(
                "DELETE FROM concept_anchors WHERE concept_id = ?",
                params![id],
            )?;
            id
        }
        None => {
            let id = new_id();
            db.execute(
                "INSERT INTO concepts (id, name, kind, body, design_page, status, checked_at, checked_sha, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'verified', ?, ?, ?, ?, ?, ?)",
                params![id, input.name, input.kind, input.body, page, now, commit, actor, actor, now, now],
            )?;
            id
        }
    };
    for (ordinal, anchor) in input.anchors.iter().enumerate() {
        db.execute(
            "INSERT INTO concept_anchors (concept_id, ordinal, path, qualified_name, present) VALUES (?, ?, ?, ?, 1)",
            params![id, i64::try_from(ordinal).unwrap_or(i64::MAX), anchor.path, anchor.qualified_name],
        )?;
    }
    Ok(ConceptWritten {
        concept: code_graph_read::concepts::concept(db, &id)?,
        missing: Vec::new(),
        page_gone: None,
        reason: None,
    })
}

/// `removeConcept`: removes a concept by name or id, with its anchors.
pub fn remove_concept(
    db: &Connection,
    name: &str,
) -> rusqlite::Result<Written<code_graph_read::ConceptAnswer>> {
    let Some(concept) = code_graph_read::concepts::concept(db, name)? else {
        return Ok(Written::Refused {
            reason: format!("no concept {name} in the code graph"),
        });
    };
    // Deleted here too, as a caller's connection may not have foreign keys on.
    db.execute(
        "DELETE FROM concept_anchors WHERE concept_id = ?",
        params![concept.id],
    )?;
    db.execute("DELETE FROM concepts WHERE id = ?", params![concept.id])?;
    Ok(Written::Removed {
        removed: concept.name,
    })
}

#[cfg(test)]
mod tests {
    use super::parse_anchor;

    #[test]
    fn an_anchor_is_a_path_and_an_optional_qualified_name() {
        assert_eq!(
            parse_anchor(" ./src/a.ts # A.b "),
            ("src/a.ts".to_string(), "A.b".to_string())
        );
        assert_eq!(
            parse_anchor("docs/x.md"),
            ("docs/x.md".to_string(), String::new())
        );
        assert_eq!(parse_anchor("a#b#c"), ("a".to_string(), "b#c".to_string()));
    }
}
