//! The areas of files and symbols as a search shows them, read as graph.db stores them and never
//! written: the areas of a file by pattern and by placement, the areas and lane of a symbol, with
//! the glob and the test rule they use; and the area filters of a search, by file and by symbol.
use crate::js_text::{js_trim, locale_compare, utf16_len};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, params};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// The built-in area of test code.
pub const TESTS_AREA: &str = "tests";

/// A lane of code: test or product.
pub const TEST_LANE: &str = "test";
pub const PRODUCT_LANE: &str = "product";

/// What JavaScript's `.` matches: any character but a line terminator.
const JS_ANY: &str = r"[^\n\r\u{2028}\u{2029}]";

/// An area, with the columns the lookups read.
pub struct Area {
    id: String,
    name: String,
    /// The name of the area it is nested in, as `load` gives `parent`: none when that area is gone.
    parent: Option<String>,
    include: Vec<(String, Regex)>,
    exclude: Vec<Regex>,
    builtin: bool,
}

impl Area {
    /// A rule of files alone, as `membersOf` is handed one: `testFilesOf`'s "tests" area, which
    /// holds the test rule's files when `builtin`, plus its include patterns, less its exclude ones.
    pub fn rule(include: Vec<String>, exclude: &[String], builtin: bool) -> Area {
        Area {
            id: String::new(),
            name: String::new(),
            parent: None,
            include: include
                .into_iter()
                .map(|pattern| {
                    let matcher = glob_matcher(&pattern);
                    (pattern, matcher)
                })
                .collect(),
            exclude: exclude
                .iter()
                .map(|pattern| glob_matcher(pattern))
                .collect(),
            builtin,
        }
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// The name of the area it is nested in, none for a top-level one.
    pub fn parent(&self) -> Option<&str> {
        self.parent.as_deref()
    }

    /// Whether it has a pattern to include files by.
    pub fn includes_any(&self) -> bool {
        !self.include.is_empty()
    }

    /// Whether one of its patterns to include files by matches `path`, whatever it leaves out.
    pub fn includes(&self, path: &str) -> bool {
        self.include
            .iter()
            .any(|(_, matcher)| matcher.is_match(path))
    }

    /// Whether it is the built-in "tests" area.
    pub fn builtin(&self) -> bool {
        self.builtin
    }
}

/// The area of `areas` named `name`, or the refusal of an area the graph lacks, in the words of
/// `UnknownAreaError`, naming the areas it has.
pub fn named_area<'a>(areas: &'a [Area], name: &str) -> Result<&'a Area, String> {
    areas.iter().find(|a| a.name == name).ok_or_else(|| {
        let known: Vec<&str> = areas.iter().map(|a| a.name.as_str()).collect();
        format!(
            "no area {name} in the code graph; the areas are {}",
            known.join(", ")
        )
    })
}

/// Every area, as `listAreas` lists them: the built-in one first, then by name.
pub fn list_areas(db: &Connection) -> rusqlite::Result<Vec<Area>> {
    let mut statement = db.prepare(
        "SELECT a.id, a.name, (SELECT p.name FROM areas p WHERE p.id = a.parent_id),
           a.include, a.exclude, a.builtin FROM areas a ORDER BY a.builtin DESC, a.name",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, i64>(5)?,
        ))
    })?;
    let mut areas = Vec::new();
    for row in rows {
        let (id, name, parent, include, exclude, builtin) = row?;
        let include = patterns(&include)?;
        let exclude = patterns(&exclude)?;
        areas.push(Area {
            id,
            name,
            parent,
            ..Area::rule(include, &exclude, builtin == 1)
        });
    }
    Ok(areas)
}

/// An area's patterns, stored as a JSON array of strings.
pub fn patterns(json: &str) -> rusqlite::Result<Vec<String>> {
    serde_json::from_str(json).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })
}

/// `globMatcher`: `**` crosses folders, `*` and `?` stay within one, and a pattern naming a folder
/// holds everything in it. JavaScript's regex, with no `u` flag, matches `?` against one UTF-16
/// code unit; this one matches one character, which differs only on a path outside the BMP.
pub fn glob_matcher(pattern: &str) -> Regex {
    let trimmed = js_trim(pattern);
    let without_dot = trimmed.strip_prefix("./").unwrap_or(trimmed);
    let clean = without_dot.trim_end_matches('/');
    let chars: Vec<char> = clean.chars().collect();
    let mut re = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '*' && chars.get(i + 1) == Some(&'*') {
            // `**/` matches no folder too; a trailing `**` matches everything below.
            if chars.get(i + 2) == Some(&'/') {
                re.push_str(&format!("(?:{JS_ANY}*/)?"));
                i += 2;
            } else {
                re.push_str(&format!("{JS_ANY}*"));
                i += 1;
            }
        } else if c == '*' {
            re.push_str("[^/]*");
        } else if c == '?' {
            re.push_str("[^/]");
        } else {
            re.push_str(&regex::escape(&c.to_string()));
        }
        i += 1;
    }
    Regex::new(&format!("^{re}(?:/{JS_ANY}*)?$")).expect("an escaped glob is a valid regex")
}

const TEST_SEGMENTS: &[&str] = &["test", "tests", "__tests__", "spec", "e2e", "fixtures"];

static TEST_BASENAMES: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"\.(?:test|spec|suite)\.".to_string(),
        r"_test\.go$".to_string(),
        format!(r"^test_{JS_ANY}*\.py$"),
        r"_test\.py$".to_string(),
        r"_spec\.rb$".to_string(),
        r"^conftest\.py$".to_string(),
    ]
    .iter()
    .map(|pattern| Regex::new(pattern).expect("a valid regex"))
    .collect()
});

/// `isTestPath`: a folder named for tests on the path, or a file named as a test.
pub fn is_test_path(path: &str) -> bool {
    let normal = path.replace('\\', "/");
    let segments: Vec<&str> = normal
        .split('/')
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect();
    let (base, folders) = match segments.split_last() {
        Some((base, folders)) => (*base, folders),
        None => ("", &[][..]),
    };
    folders
        .iter()
        .any(|segment| TEST_SEGMENTS.contains(segment))
        || TEST_BASENAMES.iter().any(|re| re.is_match(base))
}

/// Whether the area's rule holds the file: `membersOf` on one file.
pub fn holds(area: &Area, path: &str) -> bool {
    let included = (area.builtin && is_test_path(path))
        || area
            .include
            .iter()
            .any(|(_, matcher)| matcher.is_match(path));
    included && !area.exclude.iter().any(|matcher| matcher.is_match(path))
}

fn depth(area: &Area) -> u8 {
    u8::from(area.parent.is_some())
}

/// `placingAreas`: the names of the areas of these ids, nested before parent, then by name.
fn placing_areas(areas: &[Area], ids: &[String]) -> Vec<String> {
    let mut placing: Vec<&Area> = areas.iter().filter(|area| ids.contains(&area.id)).collect();
    placing.sort_by(|a, b| {
        depth(b)
            .cmp(&depth(a))
            .then_with(|| locale_compare(&a.name, &b.name))
    });
    placing.into_iter().map(|area| area.name.clone()).collect()
}

/// `areasByPattern` for one path: nested before parent, then the most literal matching pattern
/// (its UTF-16 length before the first wildcard), then by name.
fn areas_by_pattern(areas: &[Area], path: &str) -> Vec<String> {
    let mut held: Vec<(&str, u8, i64)> = Vec::new();
    for area in areas {
        if !holds(area, path) {
            continue;
        }
        let literal = area
            .include
            .iter()
            .filter(|(_, matcher)| matcher.is_match(path))
            .map(|(pattern, _)| {
                let before = pattern.split(['*', '?']).next().unwrap_or("");
                i64::try_from(utf16_len(before)).unwrap_or(i64::MAX)
            })
            .fold(-1, i64::max);
        held.push((&area.name, depth(area), literal));
    }
    held.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| locale_compare(a.0, b.0))
    });
    held.into_iter()
        .map(|(name, _, _)| name.to_string())
        .collect()
}

/// Each name once, in the order first seen.
fn distinct(names: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    names
        .into_iter()
        .filter(|name| seen.insert(name.clone()))
        .collect()
}

fn area_ids(
    db: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> rusqlite::Result<Vec<String>> {
    db.prepare_cached(sql)?
        .query_map(params, |row| row.get(0))?
        .collect()
}

/// `areasOf`: the areas of each path, its main area first, then the areas placing one of its symbols.
pub fn areas_of(
    db: &Connection,
    areas: &[Area],
    paths: &[&str],
) -> rusqlite::Result<HashMap<String, Vec<String>>> {
    let mut out = HashMap::new();
    for path in paths {
        let placing = area_ids(
            db,
            "SELECT DISTINCT area_id FROM area_placements WHERE path = ?",
            params![path],
        )?;
        let names = areas_by_pattern(areas, path)
            .into_iter()
            .chain(placing_areas(areas, &placing));
        out.insert((*path).to_string(), distinct(names));
    }
    Ok(out)
}

fn placing_ids(db: &Connection, path: &str, qualified_name: &str) -> rusqlite::Result<Vec<String>> {
    area_ids(
        db,
        "SELECT DISTINCT area_id FROM area_placements WHERE path = ? AND qualified_name = ?",
        params![path, qualified_name],
    )
}

/// `placedIds`: the areas placing the symbol itself, else the nearest symbol around it that is placed.
fn placed_ids(
    db: &Connection,
    layer: &str,
    path: &str,
    qualified_name: &str,
) -> rusqlite::Result<Vec<String>> {
    let own = placing_ids(db, path, qualified_name)?;
    if !own.is_empty() {
        return Ok(own);
    }
    let parents: Vec<Option<i64>> = db
        .prepare_cached(
            "SELECT parent_id FROM symbols WHERE layer = ? AND path = ? AND qualified_name = ?",
        )?
        .query_map(params![layer, path, qualified_name], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut found: Vec<String> = Vec::new();
    for first in parents {
        let mut seen = HashSet::new();
        let mut next = first;
        while let Some(id) = next {
            if !seen.insert(id) {
                break;
            }
            let around: Option<(String, String, Option<i64>)> = db
                .prepare_cached("SELECT path, qualified_name, parent_id FROM symbols WHERE id = ?")?
                .query_row(params![id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .optional()?;
            let Some((around_path, around_name, around_parent)) = around else {
                break;
            };
            let ids = placing_ids(db, &around_path, &around_name)?;
            if !ids.is_empty() {
                for placed in ids {
                    if !found.contains(&placed) {
                        found.push(placed);
                    }
                }
                break;
            }
            next = around_parent;
        }
    }
    Ok(found)
}

/// A symbol whose areas are asked for: by its row's `id`, else by its file and name alone.
#[derive(Clone, Copy)]
pub struct SymbolAt<'a> {
    pub id: Option<i64>,
    pub path: &'a str,
    pub qualified_name: &'a str,
}

/// What of a symbol decides whether it is test code, with the areas its answers show.
#[derive(Default)]
pub struct SymbolAreas {
    /// Its areas, its main one first.
    pub names: Vec<String>,
    /// Whether it is placed by name, itself or through the nearest placed symbol around it.
    pub(crate) placed: bool,
    /// Whether its own language marks it as test code.
    pub(crate) marked_test: bool,
}

impl SymbolAreas {
    /// The one rule for whether a symbol is test code: it is when "tests" is among its areas, by name
    /// or by path, or its file is a test file; else a placement by name in another area makes it
    /// production code; else its language's own mark decides.
    pub fn is_test_code(&self, in_test_file: bool) -> bool {
        in_test_file
            || self.names.iter().any(|name| name == TESTS_AREA)
            || (self.marked_test && !self.placed)
    }

    /// The symbol's lane, its file judged by the areas given to its path.
    pub fn lane(&self) -> &'static str {
        if self.is_test_code(false) {
            TEST_LANE
        } else {
            PRODUCT_LANE
        }
    }
}

/// Whether the symbol's own language marks it as test code. A name alone may be written twice, as
/// `cfg(test)` and `cfg(not(test))` twins are: it is marked when each symbol of it is.
fn is_marked_test(db: &Connection, layer: &str, symbol: SymbolAt) -> rusqlite::Result<bool> {
    let marked: Option<i64> = match symbol.id {
        Some(id) => db
            .prepare_cached("SELECT marked_test FROM symbols WHERE id = ?")?
            .query_row(params![id], |row| row.get(0))
            .optional()?,
        None => db
            .prepare_cached("SELECT min(marked_test) FROM symbols WHERE layer = ? AND path = ? AND qualified_name = ?")?
            .query_row(params![layer, symbol.path, symbol.qualified_name], |row| {
                row.get(0)
            })?,
    };
    Ok(marked == Some(1))
}

/// `areasOfSymbols`: the areas of each symbol, in the order given, its main area first, with what
/// else decides whether it is test code.
pub fn areas_of_symbols(
    db: &Connection,
    areas: &[Area],
    layer: &str,
    symbols: &[SymbolAt],
) -> rusqlite::Result<Vec<SymbolAreas>> {
    let mut by_path: HashMap<&str, Vec<String>> = HashMap::new();
    for symbol in symbols {
        by_path
            .entry(symbol.path)
            .or_insert_with(|| areas_by_pattern(areas, symbol.path));
    }
    symbols
        .iter()
        .map(|symbol| {
            let ids = placed_ids(db, layer, symbol.path, symbol.qualified_name)?;
            let placed = placing_areas(areas, &ids);
            let by_file = by_path.get(symbol.path).cloned().unwrap_or_default();
            Ok(SymbolAreas {
                placed: !placed.is_empty(),
                marked_test: is_marked_test(db, layer, *symbol)?,
                names: distinct(placed.into_iter().chain(by_file)),
            })
        })
        .collect()
}

/// Whether the symbols of a layer are test code, one asked at a time: the rule of `areas_of_symbols`,
/// with each file's areas kept, since a search asks it of every match it ranks.
pub struct TestCode<'a> {
    db: &'a Connection,
    layer: &'a str,
    areas: Vec<Area>,
    /// Whether any symbol is placed by name: with none, a symbol's file and its own mark decide.
    placements: bool,
    in_tests: RefCell<HashMap<String, bool>>,
}

impl<'a> TestCode<'a> {
    pub fn new(db: &'a Connection, layer: &'a str) -> rusqlite::Result<Self> {
        Ok(TestCode {
            db,
            layer,
            areas: list_areas(db)?,
            placements: db
                .prepare_cached("SELECT 1 FROM area_placements")?
                .exists([])?,
            in_tests: RefCell::default(),
        })
    }

    /// The areas of the graph, as `list_areas` lists them.
    pub fn areas(&self) -> &[Area] {
        &self.areas
    }

    pub fn holds(&self, symbol: SymbolAt) -> rusqlite::Result<bool> {
        let known = self.in_tests.borrow().get(symbol.path).copied();
        let in_tests = known.unwrap_or_else(|| {
            let mut tests = self.areas.iter().filter(|area| area.name == TESTS_AREA);
            let holds = tests.any(|area| holds(area, symbol.path));
            let mut in_tests = self.in_tests.borrow_mut();
            in_tests.insert(symbol.path.to_string(), holds);
            holds
        });
        if in_tests || !self.placements {
            return Ok(in_tests || is_marked_test(self.db, self.layer, symbol)?);
        }
        let held = areas_of_symbols(self.db, &self.areas, self.layer, &[symbol])?;
        Ok(held.iter().any(|areas| areas.is_test_code(false)))
    }
}

/// `layerFiles`: the paths of a layer's files, by path.
pub fn layer_files(db: &Connection, layer: &str) -> rusqlite::Result<Vec<String>> {
    db.prepare_cached("SELECT path FROM files WHERE layer = ? ORDER BY path")?
        .query_map(params![layer], |row| row.get(0))?
        .collect()
}

/// `filesPlacedIn` with area ids: the files of the layer holding a symbol one of these areas places.
fn files_placed_in(
    db: &Connection,
    layer: &str,
    area_ids: &[&str],
) -> rusqlite::Result<HashSet<String>> {
    let mut statement = db.prepare_cached(
        "SELECT DISTINCT p.path FROM area_placements p JOIN symbols s ON s.layer = ? AND s.path = p.path AND s.qualified_name = p.qualified_name WHERE p.area_id = ?",
    )?;
    let mut files = HashSet::new();
    for id in area_ids {
        for path in statement.query_map(params![layer, id], |row| row.get::<_, String>(0))? {
            files.insert(path?);
        }
    }
    Ok(files)
}

/// Why an area filter could not be built.
#[derive(Debug)]
pub enum AreaFilterError {
    /// An area the graph does not have, in the words of `UnknownAreaError`.
    UnknownArea(String),
    Read(rusqlite::Error),
}

impl From<rusqlite::Error> for AreaFilterError {
    fn from(error: rusqlite::Error) -> Self {
        AreaFilterError::Read(error)
    }
}

/// The area filters of a search: `areaFilter` over paths and `symbolAreaFilter` over symbols, built
/// from the same `{ area, skip }`.
pub struct AreaFilter {
    areas: Vec<Area>,
    only_files: Option<HashSet<String>>,
    skip_files: HashSet<String>,
    only_names: Option<HashSet<String>>,
    skip_names: HashSet<String>,
}

impl AreaFilter {
    /// Only the files in `area` with the areas nested directly in it, and none in `skip` or nested in
    /// one; none when neither is asked. An area the graph lacks is refused with the names it has.
    pub fn new(
        db: &Connection,
        layer: &str,
        area: Option<&str>,
        skip: &[String],
    ) -> Result<Option<AreaFilter>, AreaFilterError> {
        if area.is_none() && skip.is_empty() {
            return Ok(None);
        }
        let areas = list_areas(db)?;
        let with_children = |name: &str| -> Result<Vec<&Area>, AreaFilterError> {
            let named = named_area(&areas, name).map_err(AreaFilterError::UnknownArea)?;
            Ok(std::iter::once(named)
                .chain(areas.iter().filter(|a| a.parent.as_deref() == Some(name)))
                .collect())
        };
        // Every name is checked before any file is read, the area first, as the TypeScript throws.
        let only_areas = area.map(&with_children).transpose()?;
        let mut skip_areas: Vec<&Area> = Vec::new();
        for name in skip {
            skip_areas.extend(with_children(name)?);
        }
        let files = layer_files(db, layer)?;
        let files_of = |held: &[&Area]| -> rusqlite::Result<HashSet<String>> {
            let mut out: HashSet<String> = held
                .iter()
                .flat_map(|a| files.iter().filter(|file| holds(a, file)).cloned())
                .collect();
            let ids: Vec<&str> = held.iter().map(|a| a.id.as_str()).collect();
            out.extend(files_placed_in(db, layer, &ids)?);
            Ok(out)
        };
        let names =
            |held: &[&Area]| -> HashSet<String> { held.iter().map(|a| a.name.clone()).collect() };
        let only_files = only_areas.as_deref().map(files_of).transpose()?;
        let skip_files = files_of(&skip_areas)?;
        let only_names = only_areas.as_deref().map(names);
        let skip_names = names(&skip_areas);
        Ok(Some(AreaFilter {
            areas,
            only_files,
            skip_files,
            only_names,
            skip_names,
        }))
    }

    /// `areaFilter`'s answer: whether a file-level row of this path stays.
    pub fn keeps_path(&self, path: &str) -> bool {
        self.only_files
            .as_ref()
            .is_none_or(|only| only.contains(path))
            && !self.skips_path(path)
    }

    /// Whether the file is in an area to leave out, whatever area is kept.
    pub fn skips_path(&self, path: &str) -> bool {
        self.skip_files.contains(path)
    }

    /// Whether a test in a product file, itself in `areas`, is left out: by an area to leave out that
    /// it is in, or with the tests area, which stands for all test code, a language's mark included.
    pub fn skips_test(&self, areas: &[String]) -> bool {
        self.skip_names.contains(TESTS_AREA)
            || areas.iter().any(|name| self.skip_names.contains(name))
    }

    /// `symbolAreaFilter`'s answer: whether a symbol stays by its own areas.
    pub fn keeps_symbol(
        &self,
        db: &Connection,
        layer: &str,
        path: &str,
        qualified_name: &str,
    ) -> rusqlite::Result<bool> {
        let symbol = SymbolAt {
            id: None,
            path,
            qualified_name,
        };
        let held = areas_of_symbols(db, &self.areas, layer, &[symbol])?
            .pop()
            .unwrap_or_default()
            .names;
        Ok(self
            .only_names
            .as_ref()
            .is_none_or(|only| held.iter().any(|name| only.contains(name)))
            && !held.iter().any(|name| self.skip_names.contains(name)))
    }
}

#[cfg(test)]
mod tests {
    use super::{glob_matcher, is_test_path};

    #[test]
    fn globs_match_as_glob_ts_matches() {
        let src = glob_matcher("./src/**/");
        // `src/**` needs something below src, as the TypeScript glob does.
        assert!(!src.is_match("src"));
        assert!(glob_matcher("src").is_match("src"));
        assert!(src.is_match("src/a/b.ts"));
        assert!(!src.is_match("lib/src/a.ts"));
        let star = glob_matcher("src/*.ts");
        assert!(star.is_match("src/a.ts"));
        assert!(!star.is_match("src/a/b.ts"));
        assert!(glob_matcher("**/x?.rs").is_match("a/b/x1.rs"));
        assert!(glob_matcher("a+b(c)").is_match("a+b(c)/d"));
        assert!(!glob_matcher("a.b").is_match("axb"));
    }

    #[test]
    fn test_paths_are_found_by_folder_and_name() {
        assert!(is_test_path("tests/unit/a.ts"));
        assert!(is_test_path("src/a.test.ts"));
        assert!(is_test_path("pkg\\x_test.go"));
        assert!(is_test_path("test_a.py"));
        assert!(!is_test_path("src/tests"));
        assert!(!is_test_path("src/latest.ts"));
    }
}
