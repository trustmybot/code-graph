//! A task's scope: the files a task's objective and anchors reach, with their seeds, widening, the
//! files that define a table, the area filter, order and split into files and tests.
use crate::areas::{self, Area, AreaFilter, SymbolAt, TEST_LANE};
use crate::card::{
    Judged, NAMED_SOURCE, TestJudge, is_table_node, listed_callers_and_importers, module_of,
};
use crate::find::{
    self, FILE_KIND, Found, NameMatch, NamedRows, SYMBOL_ROW_COLUMNS, SymbolRow, named_rows,
    symbol_row, symbol_rows_named,
};
use crate::impact;
use crate::js_text::{js_trim, locale_compare, utf16_compare};
use crate::near::{self, NearName};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::{HashMap, HashSet};

/// The most symbols one anchor names that the scope widens: `SYMBOL_MATCHES_MAX`.
const SYMBOL_MATCHES_MAX: usize = 10;
/// The most files under anchored folders one scope widens, over all its folders, the first by path;
/// the rest are listed and counted. At 30, a folder of 316 files answers in under a tenth of a second
/// (docs/CODE_GRAPH.md, "Consumers", has the times).
const FOLDER_FILES_WIDENED_MAX: usize = 30;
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
/// What starts the reason of a test file that covers a widened row.
const TEST_REASON: &str = "test:";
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
    pub code_type: String,
    pub summary: String,
    pub via: Vec<String>,
    pub areas: Vec<String>,
}

/// A test written inside a product file, such as a Rust `#[test]`, that covers a widened row.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductFileTest {
    /// Its name as `tests_for` gives it: `path#qualifiedName`.
    pub test: String,
    pub path: String,
    pub qualified_name: String,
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
    /// The covering tests in product files, which `tests`, a list of files, cannot name; left out
    /// when there is none.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub product_file_tests: Vec<ProductFileTest>,
    pub unresolved_anchors: Vec<String>,
    /// For each unresolved anchor with any, the nearest files or symbols; left out when none has any.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub anchor_suggestions: Vec<AnchorSuggestion>,
    /// How many files of the anchored folders are listed but not widened, past
    /// `FOLDER_FILES_WIDENED_MAX`; left out when none is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_files_not_widened: Option<usize>,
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

/// The rows the file at `path` widens through: the file itself, then its own symbols, each as an
/// anchor naming it would. None for a file the layer holds no symbol of, such as one of a language
/// it does not read.
fn file_seeds(db: &Connection, layer: &str, path: &str) -> rusqlite::Result<Vec<SymbolRow>> {
    let mut rows: Vec<SymbolRow> = module_of(db, layer, path)?.into_iter().collect();
    rows.extend(named_symbols_in(db, layer, path)?);
    Ok(rows)
}

/// The layer's files below the folder `text` names, at any depth, by path. The folder's path is
/// matched exactly, with any trailing slash dropped; the repo's root, `.` or an empty path, is no
/// folder here, since it would name every file.
fn files_under(db: &Connection, layer: &str, text: &str) -> rusqlite::Result<Vec<String>> {
    let folder = text.trim_end_matches('/');
    if folder.is_empty() || folder == "." {
        return Ok(Vec::new());
    }
    // `0` is the character after `/`, so the range holds the paths that start with `<folder>/`.
    db.prepare_cached(
        "SELECT path FROM files WHERE layer = ? AND path > ? AND path < ? ORDER BY path",
    )?
    .query_map(
        params![layer, format!("{folder}/"), format!("{folder}0")],
        |row| row.get(0),
    )?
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

    /// Whether `path` is a test file that covers a widened row.
    fn covers(&self, path: &str) -> bool {
        self.by_path
            .get(path)
            .is_some_and(|reasons| reasons.iter().any(|r| r.starts_with(TEST_REASON)))
    }
}

/// The files or symbols nearest an anchor that resolved to nothing: for a file path (no `#`), the
/// files of its name nearest its folder; else, or when no file has its name, the names nearest `name`, the
/// anchor's without its file.
fn anchor_suggestions(
    db: &Connection,
    layer: &str,
    text: &str,
    name: &str,
) -> rusqlite::Result<Vec<NearName>> {
    if !text.contains('#') && near::is_file_path(db, layer, text)? {
        let files = near::nearest_files(db, layer, text)?;
        if !files.is_empty() {
            return Ok(files);
        }
    }
    near::nearest_names(db, layer, name, None)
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
    // The paths are one parameter, since an anchored folder may hold more files than SQLite takes.
    let mut statement = db.prepare(
        "SELECT DISTINCT c.* FROM concepts c JOIN concept_anchors a ON a.concept_id = c.id WHERE a.path IN (SELECT value FROM json_each(?)) ORDER BY c.name",
    )?;
    let column = |name: &str| statement.column_index(name);
    let (name, kind, status, status_reason) = (
        column("name")?,
        column("kind")?,
        column("status")?,
        column("status_reason")?,
    );
    statement
        .query_map([serde_json::json!(paths).to_string()], |row| {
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
    /// The file of the symbols among the anchors.
    pub path: Option<&'a str>,
    pub k: i64,
    pub filter: Option<&'a AreaFilter>,
}

/// Whether a file with these reasons stays in a scope kept to `filter`. An anchor is named on purpose
/// and stays. The area to keep chooses the product files, not the tests, which usually sit in an area
/// of their own: a test file that covers a widened row stays unless it is in an area to skip.
fn stays(filter: Option<&AreaFilter>, reasons: &Reasons, path: &str) -> bool {
    filter.is_none_or(|filter| {
        reasons.has(path, ANCHOR)
            || filter.keeps_path(path)
            || (!filter.skips_path(path) && reasons.covers(path))
    })
}

/// The tests in product files that `reasons` holds by name, less those in an area to skip, the ones
/// with the most reasons first. An area to keep chooses the product files alone, so it leaves none out.
fn product_file_tests(
    db: &Connection,
    layer: &str,
    all_areas: &[Area],
    filter: Option<&AreaFilter>,
    mut reasons: Reasons,
) -> rusqlite::Result<Vec<ProductFileTest>> {
    let mut tests = Vec::new();
    for test in reasons.order {
        let asked = find::asked(db, layer, &test, None)?;
        let Some(path) = asked.file else { continue };
        let symbol = SymbolAt {
            id: None,
            path,
            qualified_name: asked.name,
        };
        let areas = areas::areas_of_symbols(db, all_areas, layer, &[symbol])?
            .pop()
            .unwrap_or_default()
            .names;
        if filter.is_some_and(|filter| filter.skips_test(&areas)) {
            continue;
        }
        let mut via = reasons.by_path.remove(&test).unwrap_or_default();
        via.sort_by(|a, b| utf16_compare(a, b));
        tests.push(ProductFileTest {
            path: path.to_string(),
            qualified_name: asked.name.to_string(),
            test,
            via,
            areas,
        });
    }
    tests.sort_by(|a, b| {
        b.via
            .len()
            .cmp(&a.via.len())
            .then_with(|| locale_compare(&a.test, &b.test))
    });
    Ok(tests)
}

/// `scope(db, layer, { objective, anchors, k, filter })`.
pub fn scope(db: &Connection, layer: &str, input: ScopeInput) -> rusqlite::Result<ScopeResult> {
    let filter = input.filter;
    let all_areas: Vec<Area> = areas::list_areas(db)?;
    let mut reasons = Reasons::default();
    // The rows to widen, in order: each brings in its callers, importers and tests, read together below.
    let mut seeds: Vec<SymbolRow> = Vec::new();
    // The files widened whole, so a folder holding one neither widens nor counts it again.
    let mut widened_files: HashSet<String> = HashSet::new();
    let mut folder_files: Vec<String> = Vec::new();

    let mut unresolved_anchors = Vec::new();
    let mut anchor_suggestions_found = Vec::new();
    for anchor in input.anchors {
        let trimmed = js_trim(anchor);
        let text = trimmed.strip_prefix("./").unwrap_or(trimmed);
        if module_of(db, layer, text)?.is_some() || file_row(db, layer, text)?.is_some() {
            reasons.add(text, ANCHOR.to_string());
            if widened_files.insert(text.to_string()) {
                seeds.extend(file_seeds(db, layer, text)?);
            }
            continue;
        }
        let asked = find::asked(db, layer, text, input.path)?;
        let NamedRows {
            mut rows,
            matched,
            constructors,
            ..
        } = named_rows(db, layer, asked.name, asked.file)?;
        // A folder's path gives way only to a name in exactly its letters, not to a name's ending or to
        // one in another case.
        if matched != Some(NameMatch::Exact) {
            let below = files_under(db, layer, text)?;
            if !below.is_empty() {
                for path in &below {
                    reasons.add(path, ANCHOR.to_string());
                }
                folder_files.extend(below);
                continue;
            }
        }
        // A class's constructors stay in scope with it: C++ may define them in another file.
        rows.extend(constructors);
        if rows.is_empty() {
            unresolved_anchors.push(anchor.clone());
            let nearest = anchor_suggestions(db, layer, text, asked.name)?;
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

    // The folders' files widen after every anchor is read, so the bound never counts a file that is
    // an anchor itself.
    let mut folder_files_widened = 0;
    let mut folder_files_not_widened = 0;
    for path in folder_files {
        if !widened_files.insert(path.clone()) {
            continue;
        }
        let rows = file_seeds(db, layer, &path)?;
        if rows.is_empty() {
            continue;
        }
        if folder_files_widened < FOLDER_FILES_WIDENED_MAX {
            folder_files_widened += 1;
            seeds.extend(rows);
        } else {
            folder_files_not_widened += 1;
        }
    }

    if !js_trim(input.objective).is_empty() {
        let hits = find::find(db, layer, input.objective, input.k, filter)?.hits;
        let mut widened = 0;
        for hit in hits {
            match hit {
                Found::Dir { .. } => {}
                Found::File { path, .. } => reasons.add(&path, SEARCH.to_string()),
                Found::Symbol { hit, .. } => {
                    reasons.add(&hit.path, SEARCH.to_string());
                    if widened < SEARCH_WIDENED_MAX {
                        let row =
                            symbol_rows_named(db, layer, &hit.qualified_name, Some(&hit.path))?
                                .into_iter()
                                .next();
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
    let mut in_product_files = Reasons::default();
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
            let named = match file_row(db, layer, test)? {
                Some(_) => &mut reasons,
                None => &mut in_product_files,
            };
            named.add(test, format!("{TEST_REASON}{label}"));
        }
    }

    // A table brings in its defining files after the area filter, so the bounds count only files kept.
    let mut definers_per_table: HashMap<String, usize> = HashMap::new();
    let mut definer_files: HashSet<String> = HashSet::new();
    for (table, path) in table_definers_of(db, layer, &seeds, input.objective)? {
        if !stays(filter, &reasons, &path) {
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

    let kept: Vec<&String> = reasons
        .order
        .iter()
        .filter(|path| stays(filter, &reasons, path))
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
            code_type: lane,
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
    let (tests, files): (Vec<ScopeFile>, Vec<ScopeFile>) = entries
        .into_iter()
        .partition(|file| file.code_type == TEST_LANE);
    let file_paths: Vec<&str> = files.iter().map(|file| file.path.as_str()).collect();
    let concepts = concepts_on(db, &file_paths)?;
    let product_file_tests = product_file_tests(db, layer, &all_areas, filter, in_product_files)?;
    let draft = ScopeDraft {
        files: files.iter().map(|file| file.path.clone()).collect(),
        tests: tests.iter().map(|file| file.path.clone()).collect(),
    };
    Ok(ScopeResult {
        files,
        tests,
        product_file_tests,
        unresolved_anchors,
        anchor_suggestions: anchor_suggestions_found,
        folder_files_not_widened: (folder_files_not_widened > 0)
            .then_some(folder_files_not_widened),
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
        reasons.add("a.ts", "test:x".into());
        assert!(reasons.covers("a.ts"));
        assert!(!reasons.covers("b.ts"));
    }
}
