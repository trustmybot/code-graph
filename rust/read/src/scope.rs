//! A task's scope: the files a task's objective and anchors reach, with their seeds, widening, the
//! files that define a table, the area filter, order and split into files and tests.
use crate::areas::{self, Area, AreaFilter, TEST_LANE};
use crate::card::{
    Judged, NAMED_SOURCE, TestJudge, is_table_node, listed_callers_and_importers, module_of,
};
use crate::find::{
    self, FILE_KIND, Found, SYMBOL_ROW_COLUMNS, SymbolRow, symbol_row, symbol_rows_named,
};
use crate::impact;
use crate::js_text::{js_trim, locale_compare, utf16_compare};
use crate::near::{self, NearName};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::{HashMap, HashSet};

/// The most symbols one anchor names that the scope widens: `SYMBOL_MATCHES_MAX`.
const SYMBOL_MATCHES_MAX: usize = 10;
/// The most symbol hits of the objective's search the scope widens.
const SEARCH_WIDENED_MAX: usize = 3;
/// The most files one table brings into a scope: `TABLE_DEFINERS_MAX`.
const TABLE_DEFINERS_MAX: usize = 5;
/// The most files all tables together bring into a scope as definers: eight, so a seed writing many
/// tables does not flood the draft (trustmybot/code-graph#57). It bounds files, not a file's reasons:
/// `DEFINES_WEIGHT_MAX` keeps those files after the search hits.
const DEFINERS_TOTAL_MAX: usize = 8;
/// The hint of a table's creating write: `CREATING_WRITE` in src/languages/contract.ts.
const CREATING_WRITE: &str = "creates";
/// The reason a scope gives a file that holds a table's creating write: `DEFINES_REASON`.
const DEFINES_REASON: &str = "defines";
const ANCHOR: &str = "anchor";
const SEARCH: &str = "search";
/// What being an anchor, or a search hit, adds to a file's weight, besides 1 for each reason.
const ANCHOR_WEIGHT: usize = 100;
const SEARCH_WEIGHT: usize = 10;
/// The most a file's `defines:` reasons add to its weight together. A search hit weighs at least
/// `SEARCH_WEIGHT` + 1, so a file brought in only by tables ranks after every anchor and search hit,
/// however many tables it defines (trustmybot/code-graph#57).
const DEFINES_WEIGHT_MAX: usize = SEARCH_WEIGHT;

/// A file in scope.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeFile {
    pub path: String,
    pub lane: String,
    pub summary: String,
    pub via: Vec<String>,
    pub areas: Vec<String>,
}

/// A concept on a file in scope.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeConcept {
    pub name: String,
    pub kind: String,
    pub status: String,
    pub status_reason: Option<String>,
}

/// The scope's first draft of a task's files.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeDraft {
    pub files: Vec<String>,
    pub tests: Vec<String>,
}

/// An anchor the scope could not resolve, with the files or symbols nearest it, to retry with.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorSuggestion {
    pub anchor: String,
    pub nearest: Vec<NearName>,
}

/// `ScopeResult`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeResult {
    pub files: Vec<ScopeFile>,
    pub tests: Vec<ScopeFile>,
    pub unresolved_anchors: Vec<String>,
    /// For each unresolved anchor with any, the nearest files or symbols; left out when none has any.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub anchor_suggestions: Vec<AnchorSuggestion>,
    pub concepts: Vec<ScopeConcept>,
    pub draft: ScopeDraft,
}

/// `fileRow`: a file's summary and lane.
fn file_row(
    db: &Connection,
    layer: &str,
    path: &str,
) -> rusqlite::Result<Option<(String, String)>> {
    db.prepare_cached("SELECT path, summary, lane FROM files WHERE layer = ? AND path = ?")?
        .query_row(params![layer, path], |row| Ok((row.get(1)?, row.get(2)?)))
        .optional()
}

/// The named symbols defined in `path`, in line order; the file itself and unnamed functions left out.
fn named_symbols_in(db: &Connection, layer: &str, path: &str) -> rusqlite::Result<Vec<SymbolRow>> {
    let sql = format!(
        "SELECT {SYMBOL_ROW_COLUMNS} FROM symbols s WHERE s.layer = ? AND s.path = ? AND s.kind <> '{FILE_KIND}' AND s.unnamed = 0 ORDER BY s.start_line, s.qualified_name"
    );
    db.prepare_cached(&sql)?
        .query_map(params![layer, path], symbol_row)?
        .collect()
}

/// The reasons of each path, paths in the order first added and each reason once, in the order first
/// given: the `Map<string, Set<string>>` of `scope`.
#[derive(Default)]
struct Reasons {
    order: Vec<String>,
    by_path: HashMap<String, Vec<String>>,
}

impl Reasons {
    fn add(&mut self, path: &str, via: String) {
        let reasons = self.by_path.entry(path.to_string()).or_insert_with(|| {
            self.order.push(path.to_string());
            Vec::new()
        });
        if !reasons.contains(&via) {
            reasons.push(via);
        }
    }

    fn has(&self, path: &str, via: &str) -> bool {
        self.by_path
            .get(path)
            .is_some_and(|reasons| reasons.iter().any(|r| r == via))
    }
}

/// The files or symbols nearest an anchor that resolved to nothing: for a file path (no `#`), the
/// files of its name nearest its folder; else, or when no file has its name, the nearest names.
fn anchor_suggestions(db: &Connection, layer: &str, text: &str) -> rusqlite::Result<Vec<NearName>> {
    if !text.contains('#') && near::is_file_path(db, layer, text)? {
        let files = near::nearest_files(db, layer, text)?;
        if !files.is_empty() {
            return Ok(files);
        }
    }
    near::nearest_names(db, layer, text, None)
}

/// Whether `c` is a character of a word: a letter, a digit or `_`.
fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Whether `objective` names `table`: the table's last name part stands in it as a whole word, case
/// ignored, with no word character on either side. The part itself may hold any character, as the
/// quoted name `"order-items"` does, so the objective is searched and not split into words.
fn objective_names_table(objective: &str, table: &str) -> bool {
    let objective = objective.to_lowercase();
    let name = table.rsplit('.').next().unwrap_or(table).to_lowercase();
    if name.is_empty() {
        return false;
    }
    let mut before: Option<char> = None;
    for (at, c) in objective.char_indices() {
        if !before.is_some_and(is_word_char)
            && let Some(rest) = objective[at..].strip_prefix(name.as_str())
            && !rest.starts_with(is_word_char)
        {
            return true;
        }
        before = Some(c);
    }
    false
}

/// `tableDefinersOf`: for the tables the seeds write, and those they read that the objective names,
/// the files that hold each table's creating write, by table then path. Test code's creating write
/// counts only for a table no product code creates, so a fixture's CREATE is no product table's definer.
fn table_definers_of(
    db: &Connection,
    layer: &str,
    seeds: &[SymbolRow],
    objective: &str,
) -> rusqlite::Result<Vec<(String, String)>> {
    if seeds.is_empty() {
        return Ok(Vec::new());
    }
    let named: Vec<i64> = seeds
        .iter()
        .filter(|row| row.kind != FILE_KIND)
        .map(|row| row.id)
        .collect();
    let files: Vec<&str> = seeds
        .iter()
        .filter(|row| row.kind == FILE_KIND)
        .map(|row| row.path.as_str())
        .collect();
    let tables_sql = format!(
        "SELECT t.id, t.qualified_name, MAX(e.kind = 'writes_data') FROM edges e JOIN symbols src ON src.id = e.src_id JOIN symbols t ON t.id = e.dst_id
          WHERE e.layer = ? AND e.kind IN ('reads_data', 'writes_data') AND {}
            AND (COALESCE(src.named_id, src.id) IN (SELECT value FROM json_each(?)) OR src.path IN (SELECT value FROM json_each(?)))
          GROUP BY t.id",
        is_table_node("t")
    );
    let tables: Vec<i64> = db
        .prepare_cached(&tables_sql)?
        .query_map(
            params![
                layer,
                serde_json::json!(named).to_string(),
                serde_json::json!(files).to_string()
            ],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            },
        )?
        .filter_map(|row| match row {
            Ok((id, table, written)) => {
                (written || objective_names_table(objective, &table)).then_some(Ok(id))
            }
            Err(error) => Some(Err(error)),
        })
        .collect::<rusqlite::Result<_>>()?;
    if tables.is_empty() {
        return Ok(Vec::new());
    }
    let writers: Vec<(String, i64, String, String, String)> = db
        .prepare_cached(&format!(
            "SELECT DISTINCT t.qualified_name AS \"table\", s.id, s.path, s.qualified_name, s.kind FROM edges e {NAMED_SOURCE} JOIN symbols t ON t.id = e.dst_id
              WHERE e.layer = ? AND e.kind = 'writes_data' AND e.hint = ? AND e.dst_id IN (SELECT value FROM json_each(?))
              ORDER BY t.qualified_name, s.path, s.id"
        ))?
        .query_map(
            params![
                layer,
                CREATING_WRITE,
                serde_json::json!(tables).to_string()
            ],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )?
        .collect::<rusqlite::Result<_>>()?;
    let judged: Vec<Judged> = writers
        .iter()
        .map(|(_, id, path, qualified_name, kind)| Judged {
            id: *id,
            path,
            qualified_name,
            kind,
        })
        .collect();
    let verdicts = TestJudge::new(db)?.verdicts(db, layer, &judged)?;
    let definers: Vec<(&str, &str, bool)> = writers
        .iter()
        .zip(verdicts)
        .map(|((table, _, path, _, _), test)| (table.as_str(), path.as_str(), test.is_some()))
        .collect();
    let product_defined: HashSet<&str> = definers
        .iter()
        .filter(|(_, _, test)| !test)
        .map(|(table, _, _)| *table)
        .collect();
    let mut kept: Vec<(String, String)> = definers
        .iter()
        .filter(|(table, _, test)| !test || !product_defined.contains(table))
        .map(|(table, path, _)| (table.to_string(), path.to_string()))
        .collect();
    kept.dedup();
    Ok(kept)
}

/// `conceptsOn` for `paths`, with the columns a scope shows.
fn concepts_on(db: &Connection, paths: &[&str]) -> rusqlite::Result<Vec<ScopeConcept>> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT DISTINCT c.* FROM concepts c JOIN concept_anchors a ON a.concept_id = c.id WHERE a.path IN ({}) ORDER BY c.name",
        vec!["?"; paths.len()].join(", ")
    );
    let mut statement = db.prepare(&sql)?;
    let column = |name: &str| statement.column_index(name);
    let (name, kind, status, status_reason) = (
        column("name")?,
        column("kind")?,
        column("status")?,
        column("status_reason")?,
    );
    statement
        .query_map(rusqlite::params_from_iter(paths), |row| {
            Ok(ScopeConcept {
                name: row.get(name)?,
                kind: row.get(kind)?,
                status: row.get(status)?,
                status_reason: row.get(status_reason)?,
            })
        })?
        .collect()
}

/// What a scope is asked: the objective's words, the anchors, the search's `k` and its filter.
pub struct ScopeInput<'a> {
    pub objective: &'a str,
    pub anchors: &'a [String],
    pub k: i64,
    pub filter: Option<&'a AreaFilter>,
}

/// `scope(db, layer, { objective, anchors, k, filter })`.
pub fn scope(db: &Connection, layer: &str, input: ScopeInput) -> rusqlite::Result<ScopeResult> {
    let filter = input.filter;
    let all_areas: Vec<Area> = areas::list_areas(db)?;
    let mut reasons = Reasons::default();
    // The rows to widen, in order: each brings in its callers, importers and tests, read together below.
    let mut seeds: Vec<SymbolRow> = Vec::new();

    let mut unresolved_anchors = Vec::new();
    let mut anchor_suggestions_found = Vec::new();
    for anchor in input.anchors {
        let trimmed = js_trim(anchor);
        let text = trimmed.strip_prefix("./").unwrap_or(trimmed);
        let module = module_of(db, layer, text)?;
        if module.is_some() || file_row(db, layer, text)?.is_some() {
            reasons.add(text, ANCHOR.to_string());
            if let Some(module) = module {
                seeds.push(module);
            }
            // A file widens through its own symbols too, each as an anchor naming it would.
            for row in named_symbols_in(db, layer, text)? {
                seeds.push(row);
            }
            continue;
        }
        let rows: Vec<SymbolRow> = match text.find('#') {
            Some(hash) if hash > 0 => {
                let path = &text[..hash];
                symbol_rows_named(db, layer, &text[hash + 1..])?
                    .into_iter()
                    .filter(|row| row.path == path)
                    .collect()
            }
            _ => symbol_rows_named(db, layer, text)?,
        };
        if rows.is_empty() {
            unresolved_anchors.push(anchor.clone());
            let nearest = anchor_suggestions(db, layer, text)?;
            if !nearest.is_empty() {
                anchor_suggestions_found.push(AnchorSuggestion {
                    anchor: anchor.clone(),
                    nearest,
                });
            }
            continue;
        }
        for row in rows.into_iter().take(SYMBOL_MATCHES_MAX) {
            reasons.add(&row.path, ANCHOR.to_string());
            seeds.push(row);
        }
    }

    if !js_trim(input.objective).is_empty() {
        let hits = find::find(db, layer, input.objective, input.k, filter)?;
        let mut widened = 0;
        for hit in hits {
            match hit {
                Found::Dir { .. } => {}
                Found::File { path, .. } => reasons.add(&path, SEARCH.to_string()),
                Found::Symbol { hit, .. } => {
                    reasons.add(&hit.path, SEARCH.to_string());
                    if widened < SEARCH_WIDENED_MAX {
                        let row = symbol_rows_named(db, layer, &hit.qualified_name)?
                            .into_iter()
                            .find(|row| row.path == hit.path);
                        if let Some(row) = row {
                            seeds.push(row);
                            widened += 1;
                        }
                    }
                }
            }
        }
    }

    // One walk finds the tests of every widened row, as each row's card lists them.
    let tests_of = impact::test_names_of_rows(db, layer, &seeds.iter().collect::<Vec<_>>())?;
    for (row, tests) in seeds.iter().zip(tests_of) {
        let (callers, importers) = listed_callers_and_importers(db, layer, row)?;
        let label = if row.kind == FILE_KIND {
            &row.path
        } else {
            &row.qualified_name
        };
        for caller in &callers {
            reasons.add(&caller.path, format!("caller:{label}"));
        }
        for importer in &importers {
            reasons.add(&importer.path, format!("import:{label}"));
        }
        for test in &tests {
            reasons.add(test, format!("test:{label}"));
        }
    }

    // A table brings in its defining files after the area filter, so the bounds count only files kept.
    let mut definers_per_table: HashMap<String, usize> = HashMap::new();
    let mut definer_files: HashSet<String> = HashSet::new();
    for (table, path) in table_definers_of(db, layer, &seeds, input.objective)? {
        if filter.is_some_and(|filter| !filter.keeps_path(&path)) && !reasons.has(&path, ANCHOR) {
            continue;
        }
        let count = definers_per_table.entry(table.clone()).or_insert(0);
        if *count >= TABLE_DEFINERS_MAX {
            continue;
        }
        if !definer_files.contains(&path) {
            if definer_files.len() >= DEFINERS_TOTAL_MAX {
                continue;
            }
            definer_files.insert(path.clone());
        }
        *count += 1;
        reasons.add(&path, format!("{DEFINES_REASON}:{table}"));
    }

    // Anchors are named on purpose and stay; the files they bring in are kept to the asked areas.
    let kept: Vec<&String> = reasons
        .order
        .iter()
        .filter(|path| {
            filter.is_none_or(|filter| reasons.has(path, ANCHOR) || filter.keeps_path(path))
        })
        .collect();
    let kept_paths: Vec<&str> = kept.iter().map(|path| path.as_str()).collect();
    let mut areas_by_path = areas::areas_of(db, &all_areas, &kept_paths)?;
    let mut entries: Vec<ScopeFile> = Vec::new();
    for path in kept {
        let Some((summary, lane)) = file_row(db, layer, path)? else {
            continue;
        };
        let mut via = reasons.by_path[path].clone();
        via.sort_by(|a, b| utf16_compare(a, b));
        entries.push(ScopeFile {
            path: path.clone(),
            lane,
            summary,
            via,
            areas: areas_by_path.remove(path.as_str()).unwrap_or_default(),
        });
    }
    let defines_prefix = format!("{DEFINES_REASON}:");
    let weight = |file: &ScopeFile| {
        let has = |reason: &str| file.via.iter().any(|v| v == reason);
        let defines = file
            .via
            .iter()
            .filter(|v| v.starts_with(&defines_prefix))
            .count();
        (if has(ANCHOR) { ANCHOR_WEIGHT } else { 0 })
            + (if has(SEARCH) { SEARCH_WEIGHT } else { 0 })
            + (file.via.len() - defines)
            + defines.min(DEFINES_WEIGHT_MAX)
    };
    entries.sort_by(|a, b| {
        weight(b)
            .cmp(&weight(a))
            .then_with(|| locale_compare(&a.path, &b.path))
    });
    let (tests, files): (Vec<ScopeFile>, Vec<ScopeFile>) =
        entries.into_iter().partition(|file| file.lane == TEST_LANE);
    let file_paths: Vec<&str> = files.iter().map(|file| file.path.as_str()).collect();
    let concepts = concepts_on(db, &file_paths)?;
    let draft = ScopeDraft {
        files: files.iter().map(|file| file.path.clone()).collect(),
        tests: tests.iter().map(|file| file.path.clone()).collect(),
    };
    Ok(ScopeResult {
        files,
        tests,
        unresolved_anchors,
        anchor_suggestions: anchor_suggestions_found,
        concepts,
        draft,
    })
}

#[cfg(test)]
mod tests {
    use super::{Reasons, objective_names_table};

    #[test]
    fn an_objective_names_a_table_by_its_last_name_part_as_a_whole_word() {
        let objective = "Count the ORDERS, and audit_log rows; countOrders";
        assert!(objective_names_table(objective, "orders"));
        assert!(objective_names_table(objective, "main.orders"));
        assert!(objective_names_table(objective, "audit_log"));
        assert!(!objective_names_table(objective, "order"));
        assert!(!objective_names_table(objective, "audit"));
        assert!(!objective_names_table("", "orders"));
        assert!(!objective_names_table("orders", ""));
    }

    #[test]
    fn an_objective_names_a_table_whose_name_holds_other_characters() {
        for objective in [
            "order-items",
            "fix `Order-Items`.",
            "reorder-items, then order-items",
        ] {
            assert!(objective_names_table(objective, "order-items"));
        }
        for objective in [
            "reorder-items",
            "order-items2",
            "order-items_old",
            "order items",
        ] {
            assert!(!objective_names_table(objective, "order-items"));
        }
        // A match that is part of a longer word may overlap the whole word after it.
        assert!(objective_names_table("xa-a-a", "a-a"));
        assert!(objective_names_table("the größe-maß table", "Größe-Maß"));
        assert!(!objective_names_table("übergröße", "größe"));
    }

    #[test]
    fn reasons_keep_paths_in_the_order_first_added_and_each_reason_once() {
        let mut reasons = Reasons::default();
        reasons.add("b.ts", "anchor".into());
        reasons.add("a.ts", "search".into());
        reasons.add("b.ts", "anchor".into());
        reasons.add("b.ts", "caller:x".into());
        assert_eq!(reasons.order, ["b.ts", "a.ts"]);
        assert_eq!(reasons.by_path["b.ts"], ["anchor", "caller:x"]);
        assert!(reasons.has("b.ts", "anchor"));
        assert!(!reasons.has("a.ts", "anchor"));
    }
}
