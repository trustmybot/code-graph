//! `recheckConcepts` in src/knowledge/concepts.ts: each concept's anchors checked against the base
//! layer and its design page against the commit's files; a concept whose code or page is gone is
//! marked broken, never dropped.
use crate::clock::now_iso;
use crate::markdown::anchors_of;
use crate::{BASE_LAYER, RecheckError, short_commit};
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

/// `anchorPresent` on the base layer: the file, or the symbol in it when the anchor names one.
fn anchor_present(db: &Connection, path: &str, qualified_name: &str) -> rusqlite::Result<bool> {
    let found = if qualified_name.is_empty() {
        db.prepare_cached("SELECT 1 FROM files WHERE layer = ? AND path = ?")?
            .query_row(params![BASE_LAYER, path], |_| Ok(()))
            .optional()?
    } else {
        db.prepare_cached(
            "SELECT 1 FROM symbols WHERE layer = ? AND path = ? AND qualified_name = ?",
        )?
        .query_row(params![BASE_LAYER, path, qualified_name], |_| Ok(()))
        .optional()?
    };
    Ok(found.is_some())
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

/// `recheckConcepts`: marks whether each anchor is in the base layer, then each concept verified or
/// broken at `commit`, naming its anchors gone and what of its design page is gone. `read` answers a
/// file of the commit by path, none when the commit lacks it, as `commitReader` does.
pub fn recheck_concepts(
    db: &Connection,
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
        let present = anchor_present(db, &path, &qualified_name)?;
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
