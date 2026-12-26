//! A page of the concepts, whole or by name alone, all of them or those anchored in a place; and
//! what the concepts leave out there: the files none is anchored in, and the anchors no product
//! code calls, as the dead-code listing judges them.
use crate::areas::{AreaFilter, AreaFilterError, layer_files};
use crate::concepts::{ConceptAnchor, ConceptAnswer, concepts};
use crate::dead_code::{DeadCodeError, DeadCodeRow, ProductCallers, product_callers, surest_first};
use crate::impact::page;
use crate::js_number::{js_clamp, js_max};
use crate::js_text::js_trim;
use rusqlite::{Connection, params};
use serde::Serialize;
use std::cmp::{Ordering, Reverse};
use std::collections::{HashMap, HashSet};

/// How many rows a page holds, at most and when no limit is given.
pub const CONCEPT_LIMIT_MAX: f64 = 200.0;

/// What `gaps` asks for: the files no concept is anchored in, or the anchors no product code calls.
pub const GAPS: [&str; 2] = [GAP_FILES, GAP_ANCHORS];
const GAP_FILES: &str = "files";
const GAP_ANCHORS: &str = "anchors";

/// What a list of anchors without a product caller says of its rows, as the dead-code listing does.
const LEAD: &str = "A row is a lead to check, not proof: the graph links a call only on proof, so an entry point, a handler a framework calls or a function reached through a call it could not prove is listed too. The higher unresolvedSameName, the likelier a false positive.";

/// What an answer says when no concept is declared: an empty list alone reads like a repo with none to find.
pub const NO_CONCEPTS_NOTE: &str = "No concept is declared; add one with `code-graph concept set <name> --kind flow|rule --body <text> --anchor <path[#symbol]>`.";

/// What the list is asked: the concepts holding each word of `query`, those with an anchor in both
/// `path` and `area`, or, with `gaps`, what the concepts leave out there.
#[derive(Clone, Debug, Default)]
pub struct ConceptPageOptions {
    pub query: Option<String>,
    /// A file, or a folder and all under it.
    pub path: Option<String>,
    /// An area and those nested in it.
    pub area: Option<String>,
    pub names_only: bool,
    pub gaps: Option<String>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
}

/// A concept without its body and anchors.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptName {
    pub name: String,
    pub kind: String,
    pub status: String,
    pub anchor_count: usize,
}

/// An anchor no product code calls: its row of the dead-code listing, and the concepts it is in.
#[derive(Serialize)]
pub struct UncalledAnchor {
    #[serde(flatten)]
    pub row: DeadCodeRow,
    pub concepts: Vec<String>,
}

/// The anchors a list of those without a product caller does not judge, by why.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NotJudged {
    /// Anchors on a file, not a symbol.
    pub files: usize,
    /// Symbols the graph no longer holds.
    pub gone: usize,
    /// Symbols the dead-code listing never judges: test code, and any that is no function, method or class.
    pub other_kinds: usize,
    /// Symbols it counts and does not list: a use the graph cannot prove may reach them.
    pub unproven: usize,
}

/// A page of rows: `total` counts every row and `more` those after the page, whose first is at
/// `next_offset`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Paging {
    pub total: usize,
    pub offset: f64,
    pub limit: f64,
    pub more: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_offset: Option<f64>,
}

/// What the list answers, by what was asked.
#[derive(Serialize)]
#[serde(untagged)]
pub enum ConceptPage {
    Whole {
        concepts: Vec<ConceptAnswer>,
        #[serde(flatten)]
        paging: Paging,
        /// `NO_CONCEPTS_NOTE`, only when the graph has no concept.
        #[serde(skip_serializing_if = "Option::is_none")]
        note: Option<&'static str>,
    },
    Names {
        concepts: Vec<ConceptName>,
        #[serde(flatten)]
        paging: Paging,
        #[serde(skip_serializing_if = "Option::is_none")]
        note: Option<&'static str>,
    },
    Files {
        files: Vec<String>,
        #[serde(flatten)]
        paging: Paging,
        #[serde(skip_serializing_if = "Option::is_none")]
        note: Option<&'static str>,
    },
    #[serde(rename_all = "camelCase")]
    Anchors {
        anchors: Vec<UncalledAnchor>,
        #[serde(flatten)]
        paging: Paging,
        not_judged: NotJudged,
        /// `LEAD`, or `NO_CONCEPTS_NOTE` when the graph has no concept.
        note: &'static str,
    },
}

/// The page of `rows` the options ask for.
fn paged<T>(mut rows: Vec<T>, options: &ConceptPageOptions) -> (Vec<T>, Paging) {
    let limit = js_clamp(
        options.limit.unwrap_or(CONCEPT_LIMIT_MAX),
        1.0,
        CONCEPT_LIMIT_MAX,
    );
    let offset = js_max(options.offset.unwrap_or(0.0), 0.0);
    let total = rows.len();
    let (shown, more) = page(&rows, offset, limit);
    let shown = shown.len();
    // The page starts where `page` cut it: `offset` is whole and within the rows when it shows any.
    let start = if shown == 0 { total } else { offset as usize };
    let rows = rows.drain(start..start + shown).collect();
    let paging = Paging {
        total,
        offset,
        limit,
        more,
        next_offset: (more > 0.0).then_some(offset + shown as f64),
    };
    (rows, paging)
}

/// Whether `path` is `place` itself or below it; the empty place is the whole repo.
fn is_in(path: &str, place: &str) -> bool {
    place.is_empty()
        || path
            .strip_prefix(place)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// A path as the graph writes it: no spaces around it, no leading `./`, no trailing slash.
fn bare_path(path: &str) -> &str {
    let path = js_trim(path);
    let path = path
        .strip_prefix("./")
        .unwrap_or(path)
        .trim_end_matches('/');
    if path == "." { "" } else { path }
}

/// Where the asked anchors and files are: in `path`, in the area, or in both when both are given.
struct Place<'a> {
    db: &'a Connection,
    layer: &'a str,
    path: &'a str,
    area: Option<AreaFilter>,
}

impl Place<'_> {
    fn holds_file(&self, path: &str) -> bool {
        is_in(path, self.path) && self.area.as_ref().is_none_or(|area| area.keeps_path(path))
    }

    /// A symbol by its own areas, a file by its file's. One the graph no longer holds is still in the
    /// area whose patterns hold its path.
    fn holds_anchor(&self, anchor: &ConceptAnchor) -> rusqlite::Result<bool> {
        if !is_in(&anchor.path, self.path) {
            return Ok(false);
        }
        let Some(area) = &self.area else {
            return Ok(true);
        };
        if anchor.qualified_name.is_empty() && area.keeps_path(&anchor.path) {
            return Ok(true);
        }
        area.keeps_symbol(self.db, self.layer, &anchor.path, &anchor.qualified_name)
    }
}

/// The files of the place no concept is anchored in, by path. An anchor on a symbol is in its file.
fn files_without_concept(place: &Place, files: Vec<String>, all: &[ConceptAnswer]) -> Vec<String> {
    let anchored: HashSet<&str> = all
        .iter()
        .flat_map(|concept| &concept.anchors)
        .map(|anchor| anchor.path.as_str())
        .collect();
    files
        .into_iter()
        .filter(|file| !anchored.contains(file.as_str()) && place.holds_file(file))
        .collect()
}

/// The dead-code listing's own order: `unused`, then `test-only`, each surest first.
fn listing_order(a: &DeadCodeRow, b: &DeadCodeRow) -> Ordering {
    Reverse(a.category)
        .cmp(&Reverse(b.category))
        .then_with(|| surest_first(a, b))
}

/// The anchors of the place no product code calls, in the order of the dead-code listing, and how
/// many it does not judge. An anchor several concepts have is one anchor.
///
/// One anchor may name several symbols of its file, as a function and the function of its own name
/// that it returns, a pair of accessors or a type and a function do. It is a row when the listing has
/// any of them, the first in its order: a row is a lead to check. Else it is not judged when an
/// unproven use may reach any, and in use when product code uses those the listing judges.
fn anchors_without_caller(
    place: &Place,
    all: &[ConceptAnswer],
) -> Result<(Vec<UncalledAnchor>, NotJudged), DeadCodeError> {
    let mut concepts_of: HashMap<(&str, &str), Vec<String>> = HashMap::new();
    for concept in all {
        for anchor in &concept.anchors {
            if place.holds_anchor(anchor)? {
                let names = concepts_of
                    .entry((&anchor.path, &anchor.qualified_name))
                    .or_default();
                if !names.contains(&concept.name) {
                    names.push(concept.name.clone());
                }
            }
        }
    }
    let callers = product_callers(place.db, place.layer)?;
    let mut symbols = place.db.prepare_cached(
        "SELECT id FROM symbols WHERE layer = ? AND path = ? AND qualified_name = ? ORDER BY start_line, id",
    )?;
    let mut not_judged = NotJudged::default();
    let mut found = Vec::new();
    for ((path, qualified_name), mut concepts) in concepts_of {
        if qualified_name.is_empty() {
            not_judged.files += 1;
            continue;
        }
        let ids: Vec<i64> = symbols
            .query_map(params![place.layer, path, qualified_name], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        if ids.is_empty() {
            not_judged.gone += 1;
            continue;
        }
        let judged: Vec<&ProductCallers> = ids.iter().filter_map(|id| callers.get(id)).collect();
        let listed = judged
            .iter()
            .filter_map(|of| match of {
                ProductCallers::None(row) => Some(row),
                _ => None,
            })
            .min_by(|a, b| listing_order(a, b));
        if let Some(row) = listed {
            concepts.sort();
            found.push(UncalledAnchor {
                row: row.clone(),
                concepts,
            });
        } else if judged
            .iter()
            .any(|of| matches!(of, ProductCallers::Unproven))
        {
            not_judged.unproven += 1;
        } else if judged.is_empty() {
            not_judged.other_kinds += 1;
        }
        // Any other is in use: product code uses each symbol of the name the listing judges.
    }
    found.sort_by(|a, b| listing_order(&a.row, &b.row));
    Ok((found, not_judged))
}

/// The page of `layer`'s concepts the options ask for; a mistyped gap, area or path is refused.
pub fn concept_page(
    graph: &crate::Graph,
    layer: &str,
    options: &ConceptPageOptions,
) -> Result<ConceptPage, crate::LookupError> {
    if let Some(gaps) = options.gaps.as_deref() {
        if !GAPS.contains(&gaps) {
            return Err(crate::LookupError::invalid(format!(
                "gaps must be one of {}, got {gaps}",
                GAPS.join(", ")
            )));
        }
        if options.query.is_some() || options.names_only {
            return Err(crate::LookupError::invalid(
                "gaps lists what no concept covers, so it takes a path or an area, and no query or names-only list".to_string(),
            ));
        }
    }
    graph.read(|db| {
        page_of(db, layer, options).map_err(|error| error.into_lookup_error(graph.file()))
    })
}

fn page_of(
    db: &Connection,
    layer: &str,
    options: &ConceptPageOptions,
) -> Result<ConceptPage, ListError> {
    let area = AreaFilter::new(db, layer, options.area.as_deref(), &[])?;
    let place = Place {
        db,
        layer,
        path: options.path.as_deref().map_or("", bare_path),
        area,
    };
    let declared: bool = db.query_row("SELECT EXISTS (SELECT 1 FROM concepts)", [], |row| {
        row.get(0)
    })?;
    let note = (!declared).then_some(NO_CONCEPTS_NOTE);
    let mut all = concepts(db, options.query.as_deref())?;
    if !place.path.is_empty() || options.gaps.is_some() {
        let files = layer_files(db, layer)?;
        let known = place.path.is_empty()
            || files.iter().any(|file| is_in(file, place.path))
            || db
                .prepare("SELECT DISTINCT path FROM concept_anchors")?
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
                .iter()
                .any(|path| is_in(path, place.path));
        if !known {
            return Err(ListError::Refused(format!(
                "no file or folder {} in the code graph; give its path from the repo's top",
                place.path
            )));
        }
        match options.gaps.as_deref() {
            Some(GAP_FILES) => {
                let (files, paging) = paged(files_without_concept(&place, files, &all), options);
                return Ok(ConceptPage::Files {
                    files,
                    paging,
                    note,
                });
            }
            Some(_) => {
                let (anchors, not_judged) = anchors_without_caller(&place, &all)?;
                let (anchors, paging) = paged(anchors, options);
                return Ok(ConceptPage::Anchors {
                    anchors,
                    paging,
                    not_judged,
                    note: note.unwrap_or(LEAD),
                });
            }
            None => {}
        }
    }
    if !place.path.is_empty() || place.area.is_some() {
        let mut anchored = Vec::new();
        for concept in all {
            for anchor in &concept.anchors {
                if place.holds_anchor(anchor)? {
                    anchored.push(concept);
                    break;
                }
            }
        }
        all = anchored;
    }
    let (concepts, paging) = paged(all, options);
    if !options.names_only {
        return Ok(ConceptPage::Whole {
            concepts,
            paging,
            note,
        });
    }
    let concepts = concepts
        .into_iter()
        .map(|concept| ConceptName {
            name: concept.name,
            kind: concept.kind,
            status: concept.status,
            anchor_count: concept.anchors.len(),
        })
        .collect();
    Ok(ConceptPage::Names {
        concepts,
        paging,
        note,
    })
}

/// Why the list was refused.
enum ListError {
    Refused(String),
    Dead(DeadCodeError),
}

impl ListError {
    fn into_lookup_error(self, file: &str) -> crate::LookupError {
        match self {
            ListError::Refused(message) => crate::LookupError::invalid(message),
            ListError::Dead(error) => error.into_lookup_error(file),
        }
    }
}

impl From<rusqlite::Error> for ListError {
    fn from(error: rusqlite::Error) -> Self {
        ListError::Dead(DeadCodeError::Read(error))
    }
}

impl From<DeadCodeError> for ListError {
    fn from(error: DeadCodeError) -> Self {
        ListError::Dead(error)
    }
}

impl From<AreaFilterError> for ListError {
    fn from(error: AreaFilterError) -> Self {
        match error {
            AreaFilterError::UnknownArea(message) => ListError::Refused(message),
            AreaFilterError::Read(error) => error.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{ConceptPageOptions, bare_path, is_in, paged};

    #[test]
    fn concepts_are_looked_up_in_a_file_or_a_folder_and_not_in_a_namesake() {
        assert!(is_in("src/shop/a.ts", bare_path(" ./src/shop/ ")));
        assert!(is_in("src/shop", "src/shop"));
        assert!(!is_in("src/shopping/a.ts", "src/shop"));
        assert!(is_in("a.ts", bare_path(".")));
        assert!(is_in("a.ts", bare_path("./")));
    }

    #[test]
    fn concepts_page_to_the_end_with_the_next_offset_and_none_after_it() {
        let page = |limit, offset| {
            let options = ConceptPageOptions {
                limit,
                offset,
                ..Default::default()
            };
            let (rows, paging) = paged((0..5).collect(), &options);
            (rows, paging.total, paging.more, paging.next_offset)
        };
        assert_eq!(page(None, None), (vec![0, 1, 2, 3, 4], 5, 0.0, None));
        assert_eq!(page(Some(2.0), None), (vec![0, 1], 5, 3.0, Some(2.0)));
        assert_eq!(page(Some(2.0), Some(4.0)), (vec![4], 5, 0.0, None));
        assert_eq!(page(Some(2.0), Some(9.0)), (vec![], 5, 0.0, None));
        assert_eq!(page(Some(0.0), None).0, vec![0]);
    }
}
