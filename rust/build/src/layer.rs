//! The build of one layer by name-based resolution: the commit's files read from git and each
//! parsed once per blob through the `parsed` cache (`planCommit`), their references resolved by
//! name, and the whole layer written in one transaction (`applyLayer`), then, for the base layer,
//! the knowledge re-check. Every row is written in the TypeScript's order, so both builds give the
//! same graph.db, row ids included.
use crate::database::write::{
    self, DirRow, EdgeRow, FileRow, MayEdgeRow, ShapeColumn, ShapeForeignKey, ShapeRow, SymbolRow,
    dir_of,
};
use crate::database::{
    BASE_LAYER, LayerRow, NAME_BASED, TYPE_BASED, clear_layer, host_mark, iso_time,
    layer_note_column, layer_note_parts, layer_note_text, layer_row, now_millis,
};
use crate::git_source::{TreeEntry, commit_reader, list_tree, read_blobs};
use crate::languages::{file_languages, module_of_languages, unread_language};
use crate::selector_links::{feeds_selector_links, selector_links};
use crate::summary::{file_summary, is_readme, readme_summary};
use crate::tool_edges::{ToolEdges, most_bytes_read, still_built_with, tool_edges};
use crate::{MAX_PARSE_BYTES, TOO_LARGE, commit_attributes, left_out_rule};
use code_graph_extract::c::family::MAY_COPY;
use code_graph_extract::contract::{
    ArgumentPlace, CNameIs, Declares, ExtractedEdge, ExtractedExport, HERITAGE, IMPLEMENTS,
    JavaFacts, ModuleItem, PassedString, PathConstant, RE_EXPORT, RUNS, TYPE_USE, TypeItem,
    UNKNOWN_PATH, UnfinishedPath, WHOLE_READ, labels,
};
use code_graph_extract::java::{CONSTRUCTOR_REFERENCE, IMPLICIT_RUN};
use code_graph_extract::{STYLED_MARKUP, STYLESHEETS, TOO_DEEP, on_deep_stack};
use code_graph_linguist::{GitAttributes, HEURISTICS_CONSIDER, linguist, utf16_prefix};
use code_graph_read::js_text::locale_compare;
use code_graph_read::{CallCounts, EXTRACTOR_VERSION, GraphError, calls_of};
use code_graph_resolve::go_packages::is_go;
use code_graph_resolve::{
    CallState, Candidate, FIELD_EDGES, How, ImportConfig, NAME_ONLY_EDGES, Paths, Pending,
    RE_EXPORTED_IMPORT, ResolvedTarget, Resolver, VALUE_REFERENCE, call_state, has_paths_to_settle,
    is_import_config_path, proof_only, reads_field_once, reads_member, short_name,
    unresolved_reason, without_load,
};
use code_graph_tools::running::{self, ToolRun};
use code_graph_tools::{
    CopyPlaces, MayEdgeGroup, ProcessEnv, ToolAnswer, machine_places, may_candidates,
};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::panic::AssertUnwindSafe;
use std::sync::{Arc, LazyLock};

/// Why a minified bundle has no symbols.
pub const MINIFIED: &str = "minified; not parsed";
/// The longest parse error kept, in UTF-16 code units: `MAX_ERROR_CHARS`.
const MAX_ERROR_CHARS: usize = 200;
/// The may edge rule of a name written as a call in a macro's input that no tool answers: the
/// file's scopes give the candidate, and nothing proves the macro makes a call of it.
const MACRO_INPUT_RULE: &str = "macro-input";
/// The rule of a may edge to an export of a module the code reads as a whole, as `m[key]` does.
const WHOLE_MODULE_RULE: &str = "whole-module";
/// The rule of a may edge to a definition a Python name may mean, where the module binds the name to
/// more than one thing and no one of them is proven to hold.
const SEVERAL_BINDINGS_RULE: &str = "several-bindings";
/// The rule of a may edge to an override of the property or the method a read on `self` gives.
const OVERRIDE_RULE: &str = "override";
/// How an unresolved call with no reason is counted: `REASON_NOT_STATED`.
const REASON_NOT_STATED: &str = "not-stated";

static MARKDOWN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\.(md|markdown)$").expect("a pattern"));

/// One symbol of a stored extraction, with the fields the build reads.
#[derive(Debug, Deserialize)]
pub(crate) struct Symbol {
    pub(crate) kind: String,
    pub(crate) qualified_name: String,
    pub(crate) signature: String,
    pub(crate) doc: String,
    pub(crate) start_line: i64,
    pub(crate) end_line: i64,
    pub(crate) exported: i64,
    pub(crate) parent: Option<usize>,
    pub(crate) unnamed: Option<i64>,
    pub(crate) owner: Option<usize>,
    pub(crate) reach: Option<String>,
    pub(crate) lang: Option<String>,
    #[serde(rename = "makesObjects")]
    pub(crate) makes_objects: Option<i64>,
    pub(crate) constructs: Option<i64>,
    #[serde(rename = "markedTest")]
    pub(crate) marked_test: Option<i64>,
    pub(crate) body_hash: Option<String>,
    #[serde(rename = "defaultExport")]
    pub(crate) default_export: Option<i64>,
    pub(crate) bases: Option<Vec<String>>,
    pub(crate) fields: Option<Vec<String>>,
    pub(crate) data: Option<Vec<String>>,
    pub(crate) getter: Option<u32>,
    #[serde(rename = "onType")]
    pub(crate) on_type: Option<u32>,
    #[serde(rename = "sqlParams")]
    pub(crate) sql_params: Option<Vec<ArgumentPlace>>,
    pub(crate) java: Option<Box<JavaFacts>>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct Column {
    name: String,
    #[serde(rename = "type")]
    data_type: String,
    notnull: bool,
    primary: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct Foreign {
    columns: Vec<String>,
    table: String,
    referred: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct Shape {
    line: i64,
    op: String,
    table: String,
    columns: Vec<Column>,
    foreign: Vec<Foreign>,
    reshapes: Option<bool>,
    passed: Option<Box<PassedString>>,
}

/// A file's `Extraction` as the `parsed` cache stores it, read back: the build works from the
/// stored form alone, so a cached parse and a new one give the same rows.
#[derive(Debug, Deserialize)]
pub(crate) struct Extraction {
    pub(crate) symbols: Vec<Symbol>,
    pub(crate) edges: Vec<ExtractedEdge>,
    #[serde(default)]
    pub(crate) exports: Vec<ExtractedExport>,
    #[serde(default, rename = "statementsNotRead")]
    pub(crate) statements_not_read: i64,
    #[serde(default)]
    pub(crate) shapes: Vec<Shape>,
    #[serde(default)]
    pub(crate) constants: Vec<PathConstant>,
    #[serde(default)]
    pub(crate) unfinished: Vec<UnfinishedPath>,
}

/// One file of the commit as the build plans it: `FilePlan`.
pub(crate) struct FilePlan {
    pub(crate) entry: TreeEntry,
    pub(crate) languages: Vec<String>,
    pub(crate) lang: Option<&'static str>,
    pub(crate) extraction: Option<Extraction>,
    pub(crate) error: Option<String>,
    pub(crate) summary: String,
}

/// A parse the `parsed` cache holds: its extraction or why there is none.
type Cached = (Option<Extraction>, Option<String>);

/// `cachedParse`: the stored parse of a blob as a language by this extractor, or `None`, read for
/// the file at `path`. The cache is keyed by blob, so a renamed file reuses its parse; the file
/// symbol, which names the path the blob was parsed at, is renamed to `path`.
fn cached_parse(
    db: &Connection,
    blob: &str,
    lang: &str,
    path: &str,
) -> Result<Option<Cached>, GraphError> {
    let row: Option<(Option<String>, Option<String>)> = db
        .query_row(
            "SELECT extraction, error FROM parsed WHERE blob = ? AND lang = ? AND extractor = ?",
            params![blob, lang, EXTRACTOR_VERSION],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((extraction, error)) = row else {
        return Ok(None);
    };
    let mut extraction = extraction.map(|text| parse_extraction(&text)).transpose()?;
    if let Some(extraction) = &mut extraction {
        for file in extraction
            .symbols
            .iter_mut()
            .filter(|s| s.kind == code_graph_extract::contract::labels::FILE)
        {
            file.qualified_name = path.to_string();
            file.signature = path.to_string();
        }
    }
    Ok(Some((extraction, error)))
}

fn parse_extraction(text: &str) -> Result<Extraction, GraphError> {
    serde_json::from_str(text)
        .map_err(|e| GraphError::damage(format!("a stored extraction is not readable: {e}")))
}

fn store_parse(
    db: &Connection,
    blob: &str,
    lang: &str,
    extraction: Option<&str>,
    error: Option<&str>,
) -> rusqlite::Result<()> {
    db.prepare_cached(
        "INSERT OR REPLACE INTO parsed (blob, lang, extractor, extraction, error) VALUES (?, ?, ?, ?, ?)",
    )
    .and_then(|mut s| s.execute(params![blob, lang, EXTRACTOR_VERSION, extraction, error]))
    .map(|_| ())
}

/// Linguist's test for a minified JavaScript file or stylesheet, lines averaging more than
/// 110 characters, counted in UTF-16 code units as JavaScript counts them.
fn is_minified(text: &str) -> bool {
    let lines = text.matches('\n').count() + 1;
    let units = text.encode_utf16().count();
    (units - (lines - 1)) as f64 / lines as f64 > 110.0
}

/// `parseOne`: a file's extraction as JSON text, or why it could not be parsed.
fn parse_one(lang: &str, path: &str, text: &str) -> Result<String, String> {
    let run = std::panic::catch_unwind(|| code_graph_extract::extract_file(lang, path, text));
    match run {
        Ok(Ok(extraction)) => Ok(extraction.to_json()),
        Ok(Err(message)) => Err(utf16_prefix(&message, MAX_ERROR_CHARS).into_owned()),
        Err(_) => Err(format!("the {lang} extractor failed on {path}")),
    }
}

/// A map that keeps the order its keys were first set in, as JavaScript's `Map` does.
#[derive(Default)]
pub(crate) struct Counts {
    order: Vec<(String, i64)>,
    at: HashMap<String, usize>,
}

impl Counts {
    fn add(&mut self, key: &str) {
        match self.at.get(key) {
            Some(&i) => self.order[i].1 += 1,
            None => {
                self.at.insert(key.to_string(), self.order.len());
                self.order.push((key.to_string(), 1));
            }
        }
    }

    /// `sortedCounts`: most first, then by name as `localeCompare` orders them.
    fn sorted(&self) -> Vec<(String, i64)> {
        let mut out = self.order.clone();
        out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| locale_compare(&a.0, &b.0)));
        out
    }
}

fn as_refs(blobs: &[String]) -> Vec<&str> {
    blobs.iter().map(String::as_str).collect()
}

/// The part of the layer's note that says how many files were nested too deeply to read, with the
/// first of them; `None` when there is none.
fn too_deep_note(plans: &[FilePlan]) -> Option<String> {
    let mut deep = plans
        .iter()
        .filter(|p| p.error.as_deref() == Some(TOO_DEEP))
        .map(|p| p.entry.path.as_str());
    let first = deep.next()?;
    Some(match deep.count() {
        0 => format!("1 file is {TOO_DEEP}: {first}"),
        more => format!("{} files are {TOO_DEEP}, such as {first}", more + 1),
    })
}

/// What `planCommit` gives.
pub(crate) struct Planned {
    pub(crate) plans: Vec<FilePlan>,
    pub(crate) readmes: HashMap<String, String>,
    pub(crate) configs: Vec<(String, String)>,
    pub(crate) parsed: i64,
    pub(crate) reused: i64,
    pub(crate) left_out: Counts,
    pub(crate) tree: Vec<TreeEntry>,
    pub(crate) attributes: GitAttributes,
}

/// The exports of a file whose first symbol is the `offset`th of the layer: a candidate's id is its
/// place among the symbols of every file.
fn exports_from(extraction: &Extraction, offset: usize) -> Vec<ExtractedExport> {
    let mut own = extraction.exports.clone();
    for export in &mut own {
        if let ExtractedExport::Header(facts) = export {
            for declared in &mut facts.names {
                if let CNameIs::Type { row, .. } = &mut declared.is {
                    *row += offset;
                }
            }
            for member in &mut facts.members {
                member.of += offset;
                if let Some(row) = &mut member.field {
                    *row += offset;
                }
            }
        }
        if let ExtractedExport::Name {
            target: Some(row), ..
        }
        | ExtractedExport::Item {
            is:
                ModuleItem::Value(row)
                | ModuleItem::Type {
                    is: TypeItem::Declared(row),
                    ..
                },
            ..
        } = export
        {
            *row += offset;
        }
    }
    own
}

/// The candidate the symbol `s` of a file is, when a reference may end at it: `id` is its place among
/// the symbols of every file, and `offset` that of the file's first.
fn candidate_of(
    file: &str,
    extraction: &Extraction,
    s: &Symbol,
    offset: usize,
    id: usize,
) -> Option<Candidate> {
    // An unnamed function is no reference's target, nor is a function no call names.
    if s.unnamed == Some(1) || s.reach.as_deref() == Some("none") {
        return None;
    }
    let parent = if s.reach.as_deref() == Some("nested") {
        s.parent.and_then(|p| extraction.symbols.get(p))
    } else {
        None
    };
    Some(Candidate {
        id: id as u64,
        path: file.to_string(),
        kind: s.kind.clone(),
        qualified_name: s.qualified_name.clone(),
        reach: s.reach.clone().filter(|r| !r.is_empty()),
        within: parent.map(|p| [p.start_line as u32, p.end_line as u32]),
        parent: s.parent.map(|p| (offset + p) as u64),
        line: Some(s.start_line as u32),
        makes_objects: (s.makes_objects == Some(1)).then_some(1),
        bases: s.bases.clone(),
        fields: s.fields.clone(),
        data: s.data.clone(),
        getter: s.getter,
        on_type: s.on_type,
        java: s.java.clone(),
    })
}

/// The hash a symbol's equal copies share, of its own code with comments and spacing set aside. None
/// for a member of a class written with no body, which has no code, and where the extractor hashes
/// something else: a file's whole text, a setting's or a selector's name, and what the statement of an
/// SQL routine names.
fn code_hash(s: &Symbol) -> Option<&str> {
    let hashed_otherwise = matches!(
        s.kind.as_str(),
        labels::FILE | labels::SETTING | labels::SELECTOR
    ) || s.reach.as_deref() == Some("none");
    s.body_hash
        .as_deref()
        .filter(|hash| !hashed_otherwise && !hash.is_empty())
}

/// Puts together each path of the commit that constants of other files give a part of, before
/// anything reads the edges that need it. A stored parse keeps only what the path is made of, so a
/// change of the file that gives a part changes the path of every file that uses it.
fn settle_paths(planned: &mut Planned) {
    let extractions = || {
        planned
            .plans
            .iter()
            .filter_map(|p| Some((p.entry.path.as_str(), p.extraction.as_ref()?)))
    };
    if !extractions().any(|(_, e)| has_paths_to_settle(&e.edges, &e.unfinished, &e.exports)) {
        return;
    }
    let mut candidates = Vec::new();
    let mut exports = HashMap::new();
    let mut offset = 0;
    for (file, extraction) in extractions() {
        for (i, s) in extraction.symbols.iter().enumerate() {
            candidates.extend(candidate_of(file, extraction, s, offset, offset + i));
        }
        if !extraction.exports.is_empty() {
            exports.insert(file.to_string(), exports_from(extraction, offset));
        }
        offset += extraction.symbols.len();
    }
    let resolver = Resolver::new(
        candidates,
        &[],
        import_config(planned),
        exports,
        &HashSet::new(),
    );
    let constants: Vec<(String, Vec<PathConstant>)> = extractions()
        .filter(|(_, e)| !e.constants.is_empty())
        .map(|(file, e)| (file.to_string(), e.constants.clone()))
        .collect();
    let paths = Paths::new(
        &resolver,
        constants
            .iter()
            .map(|(f, list)| (f.as_str(), list.as_slice())),
    );
    for plan in &mut planned.plans {
        if let Some(extraction) = &mut plan.extraction
            && has_paths_to_settle(
                &extraction.edges,
                &extraction.unfinished,
                &extraction.exports,
            )
        {
            let edges = std::mem::take(&mut extraction.edges);
            let unfinished = std::mem::take(&mut extraction.unfinished);
            let exports = &mut extraction.exports;
            extraction.edges = paths.settle(&plan.entry.path, edges, unfinished, exports);
        }
    }
}

/// `planCommit`: reads and parses every file of `commit`, reusing the parse of each blob seen
/// before and storing each new one.
fn plan_commit(
    db: &Connection,
    env: &ProcessEnv,
    repo_dir: &str,
    commit: &str,
) -> Result<Planned, GraphError> {
    let table = linguist()?;
    let mut left_out = Counts::default();
    let tree = list_tree(env, repo_dir, commit)?;
    let attributes = commit_attributes(env, repo_dir, &tree)?;
    let mut waiting: HashSet<String> = HashSet::new();
    let mut need_text: Vec<String> = Vec::new();
    let mut need_start: Vec<String> = Vec::new();
    let mut plans: Vec<FilePlan> = Vec::new();
    let mut reused = 0;
    for entry in &tree {
        let attrs = attributes.of(&entry.path);
        if let Some(rule) = left_out_rule(&entry.path, &attrs) {
            left_out.add(rule);
            continue;
        }
        // A file whose language its text decides waits for its text.
        let mut headless = false;
        let mut ask = || {
            headless = true;
            String::new()
        };
        let languages = file_languages(table, &entry.path, Some(&mut ask), &attrs);
        let lang = if headless {
            None
        } else {
            module_of_languages(&entry.path, &languages)
        };
        if headless {
            waiting.insert(entry.path.clone());
        }
        let cached = match lang {
            Some(lang) => cached_parse(db, &entry.blob, lang, &entry.path)?,
            None => None,
        };
        let is_cached = cached.is_some();
        if is_cached {
            reused += 1;
        }
        let (extraction, error) = cached.unwrap_or((None, None));
        plans.push(FilePlan {
            entry: entry.clone(),
            languages: if headless { Vec::new() } else { languages },
            lang,
            extraction,
            error,
            summary: String::new(),
        });
        let parseable = entry.size <= MAX_PARSE_BYTES;
        let wants_text = parseable
            && ((lang.is_some() && !is_cached)
                || headless
                || is_readme(&entry.path)
                || MARKDOWN.is_match(&entry.path)
                || is_import_config_path(&entry.path));
        if wants_text {
            need_text.push(entry.blob.clone());
        } else if headless {
            // A file too large to parse still has its language: Linguist reads its start.
            need_start.push(entry.blob.clone());
        }
    }
    let texts = read_blobs(env, repo_dir, &as_refs(&need_text))?;
    let starts = read_blobs(env, repo_dir, &as_refs(&need_start))?;
    let mut configs: Vec<(String, String)> = Vec::new();
    for plan in &plans {
        if is_import_config_path(&plan.entry.path)
            && let Some(text) = texts.get(&plan.entry.blob)
        {
            configs.push((plan.entry.path.clone(), text.clone()));
        }
    }
    for plan in &mut plans {
        if !waiting.contains(&plan.entry.path) {
            continue;
        }
        let text: Option<String> = texts.get(&plan.entry.blob).cloned().or_else(|| {
            starts
                .get(&plan.entry.blob)
                .map(|t| utf16_prefix(t, HEURISTICS_CONSIDER).into_owned())
        });
        let attrs = attributes.of(&plan.entry.path);
        plan.languages = match text {
            Some(text) => {
                let mut ask = || text.clone();
                file_languages(table, &plan.entry.path, Some(&mut ask), &attrs)
            }
            None => file_languages(table, &plan.entry.path, None, &attrs),
        };
        plan.lang = module_of_languages(&plan.entry.path, &plan.languages);
        if let Some(lang) = plan.lang
            && let Some((extraction, error)) =
                cached_parse(db, &plan.entry.blob, lang, &plan.entry.path)?
        {
            reused += 1;
            plan.extraction = extraction;
            plan.error = error;
        }
    }
    let mut parsed = 0;
    let mut readmes: HashMap<String, String> = HashMap::new();
    for plan in &mut plans {
        refuse_when_stopped()?;
        let text = texts.get(&plan.entry.blob);
        if let Some(lang) = plan.lang
            && plan.extraction.is_none()
            && plan.error.is_none()
        {
            if plan.entry.size > MAX_PARSE_BYTES {
                plan.error = Some(TOO_LARGE.to_string());
            } else if let Some(text) = text {
                if (lang == "javascript" || STYLESHEETS.contains(&lang)) && is_minified(text) {
                    // A minified bundle stays a file of the graph, but adds no symbol.
                    plan.error = Some(MINIFIED.to_string());
                    store_parse(db, &plan.entry.blob, lang, None, Some(MINIFIED))?;
                } else {
                    parsed += 1;
                    match parse_one(lang, &plan.entry.path, text) {
                        Ok(json) => {
                            store_parse(db, &plan.entry.blob, lang, Some(&json), None)?;
                            plan.extraction = Some(parse_extraction(&json)?);
                        }
                        Err(error) => {
                            store_parse(db, &plan.entry.blob, lang, None, Some(&error))?;
                            plan.error = Some(error);
                        }
                    }
                }
            }
        }
        let module_doc = plan
            .extraction
            .as_ref()
            .and_then(|e| {
                e.symbols
                    .iter()
                    .find(|s| s.kind == code_graph_extract::contract::labels::FILE)
            })
            .map(|s| s.doc.as_str());
        plan.summary = file_summary(&plan.entry.path, module_doc, text.map(String::as_str));
        if is_readme(&plan.entry.path)
            && let Some(text) = text
        {
            readmes.insert(dir_of(&plan.entry.path).to_string(), readme_summary(text));
        }
    }
    Ok(Planned {
        plans,
        readmes,
        configs,
        parsed,
        reused,
        left_out,
        tree,
        attributes,
    })
}

/// A layer's unresolved calls with one reason, or with none stated: `UnresolvedCallCount`.
#[derive(Debug, Serialize, PartialEq)]
pub struct UnresolvedCallCount {
    pub reason: String,
    pub calls: i64,
}

/// One language no module reads, and its files.
#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct LanguageFiles {
    pub name: String,
    pub files: i64,
}

/// One rule that leaves files out, and its files.
#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct RuleFiles {
    pub rule: String,
    pub files: i64,
}

/// What the graph does not read: `NotRead`.
#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct NotRead {
    #[serde(default)]
    pub languages: Vec<LanguageFiles>,
    #[serde(default, rename = "leftOut")]
    pub left_out: Vec<RuleFiles>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statements: Option<i64>,
}

/// `parseNotRead`: a layer's stored counts of what it does not read; none when unreadable.
fn parse_not_read(text: &str) -> NotRead {
    let mut value: NotRead = serde_json::from_str(text).unwrap_or_default();
    value.statements = value.statements.filter(|n| *n != 0);
    value
}

/// What a build answers: `BuildStats`, its keys in the TypeScript's order.
#[derive(Debug, Serialize, PartialEq)]
pub struct BuildStats {
    pub layer: String,
    pub commit: String,
    pub files: i64,
    pub symbols: i64,
    pub edges: i64,
    pub unresolved: i64,
    #[serde(rename = "unresolvedCalls")]
    pub unresolved_calls: Vec<UnresolvedCallCount>,
    pub calls: CallCounts,
    #[serde(rename = "unresolvedImports")]
    pub unresolved_imports: i64,
    pub functions: i64,
    #[serde(rename = "notParsed")]
    pub not_parsed: i64,
    #[serde(rename = "notRead")]
    pub not_read: NotRead,
    pub strategy: String,
    #[serde(rename = "strategyNote")]
    pub strategy_note: Option<String>,
    #[serde(rename = "actionableNote")]
    pub actionable_note: Option<String>,
    #[serde(rename = "builtWith")]
    pub built_with: Option<String>,
    pub parsed: i64,
    pub reused: i64,
}

/// `unresolvedCallsOf`: a layer's unresolved calls by reason, most first, then by name.
fn unresolved_calls_of(db: &Connection, layer: &str) -> rusqlite::Result<Vec<UnresolvedCallCount>> {
    let mut statement = db.prepare("SELECT reason, count(*) AS n FROM edges WHERE layer = ? AND call_state = 'unresolved' GROUP BY reason")?;
    let rows = statement
        .query_map([layer], |row| {
            Ok((row.get::<_, Option<String>>(0)?, row.get::<_, i64>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut counts: Vec<(String, i64)> = Vec::new();
    for (reason, n) in rows {
        let reason = reason.unwrap_or_else(|| REASON_NOT_STATED.to_string());
        match counts.iter_mut().find(|(name, _)| *name == reason) {
            Some(count) => count.1 = n,
            None => counts.push((reason, n)),
        }
    }
    counts.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| locale_compare(&a.0, &b.0)));
    Ok(counts
        .into_iter()
        .map(|(reason, calls)| UnresolvedCallCount { reason, calls })
        .collect())
}

/// `ancestorsOf`: a folder and each folder above it, "." last.
fn ancestors_of(dir: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut d = dir;
    while d != "." {
        out.push(d);
        d = dir_of(d);
    }
    out.push(".");
    out
}

fn how_text(how: How) -> &'static str {
    match how {
        How::Exact => "exact",
        How::Name => "name",
    }
}

fn state_text(state: CallState) -> &'static str {
    match state {
        CallState::Resolved => "resolved",
        CallState::External => "external",
        CallState::Unresolved => "unresolved",
    }
}

/// The layer's counts as `applyLayer` gives them, before `parsed` and `reused`.
struct Applied {
    files: i64,
    symbols: i64,
    edges: i64,
    unresolved: i64,
    unresolved_imports: i64,
    functions: i64,
    not_parsed: i64,
    not_read: NotRead,
}

/// The repo's import settings, with its Python files whose names do not say so.
fn import_config(planned: &Planned) -> ImportConfig {
    let mut config = ImportConfig::new(&planned.configs);
    config.python_files = planned
        .plans
        .iter()
        .filter(|plan| plan.lang == Some("python") && !plan.entry.path.ends_with(".py"))
        .map(|plan| plan.entry.path.clone())
        .collect();
    config
}

/// `applyLayer`: writes one whole layer, replacing what it held, built by `strategy`; a call or an
/// access a tool answered (`by_tool`) takes the tool's answer.
fn apply_layer(
    db: &Connection,
    layer: &str,
    commit: &str,
    planned: &Planned,
    strategy: &str,
    by_tool: &ToolEdges,
) -> Result<Applied, GraphError> {
    let plans = &planned.plans;
    // The layer's new parses are stored but no file holds them yet: keep the cache as it is here.
    clear_layer(db, layer)?;
    let mut dir_order: Vec<(&str, i64)> = Vec::new();
    let mut dir_at: HashMap<&str, usize> = HashMap::new();
    for plan in plans {
        for dir in ancestors_of(dir_of(&plan.entry.path)) {
            match dir_at.get(dir) {
                Some(&i) => dir_order[i].1 += 1,
                None => {
                    dir_at.insert(dir, dir_order.len());
                    dir_order.push((dir, 1));
                }
            }
        }
    }
    for (dir, count) in &dir_order {
        let summary = planned.readmes.get(*dir).cloned().unwrap_or_default();
        write::write_dir(
            db,
            layer,
            &DirRow {
                path: dir.to_string(),
                file_count: *count,
                summary,
            },
        )?;
    }

    let table = linguist()?;
    let mut candidates: Vec<Candidate> = Vec::new();
    // Each reference: its file, the index of the symbol it starts from, and its edge.
    let mut pending: Vec<(&str, usize, &ExtractedEdge)> = Vec::new();
    let mut symbol_rows: Vec<(&str, &Symbol, usize)> = Vec::new();
    let mut exports: HashMap<String, Vec<ExtractedExport>> = HashMap::new();
    // The names of C++'s classes, each without what it is declared in.
    let mut cpp_classes: HashSet<&str> = HashSet::new();
    // The files in a programming language, which something can run.
    let mut programs: HashSet<&str> = HashSet::new();
    let mut statements_not_read = 0;
    let paths: Vec<String> = plans.iter().map(|p| p.entry.path.clone()).collect();
    // A file's lane is the "tests" area's answer, so every layer agrees with the area.
    let test_files: HashSet<String> = code_graph_knowledge::test_files_of(db, &paths)?
        .into_iter()
        .collect();
    for plan in plans {
        let file = plan.entry.path.as_str();
        let source = if plan.summary.is_empty() {
            "none"
        } else if plan.extraction.is_some() {
            "header"
        } else {
            "heading"
        };
        // A file Linguist's rules leave as one of several languages has none: it is never guessed.
        let language = match plan.languages.as_slice() {
            [only] => Some(only.clone()),
            _ => None,
        };
        let language_type = language
            .as_deref()
            .and_then(|name| table.language(name))
            .map(|l| l.kind.clone());
        if language_type.as_deref() == Some("programming") {
            programs.insert(file);
        }
        write::write_file(
            db,
            layer,
            &FileRow {
                path: file.to_string(),
                lang: plan.lang.map(str::to_string),
                blob: plan.entry.blob.clone(),
                size: plan.entry.size as i64,
                lane: if test_files.contains(file) {
                    "test"
                } else {
                    "product"
                }
                .to_string(),
                summary: plan.summary.clone(),
                summary_source: source.to_string(),
                parse_error: plan.error.clone(),
                language,
                language_type,
            },
        )?;
        let Some(extraction) = &plan.extraction else {
            continue;
        };
        statements_not_read += extraction.statements_not_read;
        let offset = symbol_rows.len();
        if !extraction.exports.is_empty() {
            exports.insert(file.to_string(), exports_from(extraction, offset));
        }
        for s in &extraction.symbols {
            candidates.extend(candidate_of(file, extraction, s, offset, symbol_rows.len()));
            symbol_rows.push((file, s, offset));
            if s.makes_objects == Some(1) && plan.lang == Some("cpp") {
                cpp_classes.insert(s.qualified_name.rsplit('.').next().unwrap_or_default());
            }
        }
        for edge in &extraction.edges {
            pending.push((file, offset + edge.src, edge));
        }
    }

    // A name in a macro's input is resolved by no name rule.
    let resolvable: Vec<Pending> = pending
        .iter()
        .filter(|(_, _, edge)| edge.in_macro != Some(1))
        .map(|(file, _, edge)| Pending {
            from: file.to_string(),
            edge: (*edge).clone(),
        })
        .collect();
    let tree_files: HashSet<String> = planned.tree.iter().map(|e| e.path.clone()).collect();
    let resolver = Resolver::new(
        candidates,
        &resolvable,
        import_config(planned),
        exports,
        &tree_files,
    );
    // A file only a test build has is test code, whatever its own text marks. Its node is none, as
    // that of a file with `#![cfg(test)]`: its lane is the "tests" area's answer.
    let only_in_tests = resolver.only_in_tests();

    // A symbol's container and owner come before it in its file's list, so their ids are known.
    let mut ids: Vec<i64> = Vec::with_capacity(symbol_rows.len());
    let mut functions = 0;
    for (file, s, offset) in &symbol_rows {
        let parent_id = s.parent.map(|p| ids[offset + p]);
        let named_id = if s.unnamed == Some(1) {
            s.owner.map(|o| ids[offset + o])
        } else {
            None
        };
        let id = write::write_symbol(
            db,
            layer,
            &SymbolRow {
                path: file.to_string(),
                kind: s.kind.clone(),
                qualified_name: s.qualified_name.clone(),
                name: short_name(&s.kind, &s.qualified_name),
                signature: s.signature.clone(),
                doc: s.doc.clone(),
                start_line: Some(s.start_line),
                end_line: Some(s.end_line),
                exported: s.exported,
                parent_id,
                unnamed: s.unnamed == Some(1),
                named_id,
                lang: s.lang.clone().unwrap_or_default(),
                makes_objects: s.makes_objects == Some(1),
                constructs: s.constructs == Some(1),
                marked_test: s.marked_test == Some(1)
                    || (s.kind != labels::FILE && only_in_tests.contains(*file)),
                body_hash: code_hash(s).map(str::to_string),
                default_export: s.default_export == Some(1),
            },
        )?;
        if s.kind == "function" || s.kind == "method" {
            functions += 1;
        }
        ids.push(id);
    }

    // The symbol of its own file a language's rules prove an edge goes to: its row among the layer's.
    let own_proof = |src: usize, edge: &ExtractedEdge| {
        let target = edge
            .target
            .filter(|_| resolver.holds_every_name(symbol_rows[src].0, edge));
        target.map(|t| ResolvedTarget {
            dst: (src - edge.src + t) as u64,
            how: How::Exact,
        })
    };
    // A reference as the build reads it, when that is not as its file wrote it, and its tool's answer.
    let answered = |index: usize| {
        let (file, _, edge) = pending[index];
        // A name taken from a loaded module is that module's definition, or what it is without it when
        // the module is known to give none.
        let module_gives_none = resolver.loaded_definition(file, edge) == Ok(None);
        let plain = without_load(edge).filter(|_| module_gives_none);
        // A tool that stops in the file itself, at the variable that holds a loaded name or at a type
        // the file gives the module, or that finds nothing, says less than the module does.
        let answer = by_tool.answers.get(&index).filter(|answer| {
            module_gives_none
                || match answer {
                    ToolAnswer::Unresolved { .. } => false,
                    ToolAnswer::Resolved { nodes, .. } => {
                        nodes.iter().any(|node| symbol_rows[*node].0 != file)
                    }
                    _ => true,
                }
        });
        (plain, answer)
    };
    // The calls a string of code is passed to, by file and position.
    let passed_to: HashSet<(&str, usize)> = pending
        .iter()
        .filter_map(|(file, _, edge)| Some((*file, edge.passed.as_ref()?.call)))
        .collect();
    let calls_passed: HashMap<(&str, usize), usize> = pending
        .iter()
        .enumerate()
        .filter(|(_, (_, _, edge))| edge.kind == "calls" && edge.in_macro != Some(1))
        .filter_map(|(index, (file, _, edge))| Some(((*file, edge.pos?), index)))
        .filter(|(call, _)| passed_to.contains(call))
        .collect();
    // Whether a string is SQL by the call it is passed to: every function the call is proven to reach
    // hands that parameter to a database call.
    let is_sql = |file: &str, passed: Option<&PassedString>| {
        let Some(passed) = passed else {
            return true;
        };
        let Some(&index) = calls_passed.get(&(file, passed.call)) else {
            return false;
        };
        let (_, src, edge) = pending[index];
        let (plain, answer) = answered(index);
        let edge = plain.as_ref().unwrap_or(edge);
        let reached: Vec<usize> = match answer {
            Some(ToolAnswer::Resolved { nodes, .. }) => nodes.clone(),
            Some(_) => Vec::new(),
            None => own_proof(src, edge)
                .or_else(|| resolver.resolve(file, edge))
                .map(|target| target.dst as usize)
                .into_iter()
                .collect(),
        };
        let hands = |node: &usize| {
            let given = symbol_rows[*node].1.sql_params.as_deref();
            given.is_some_and(|all| all.iter().any(|p| passed.place.is_given_to(p)))
        };
        !reached.is_empty() && reached.iter().all(hands)
    };

    // `writeDataSources`: one node of each kind and name the layer's edges reach.
    let mut sources: HashMap<(&str, &str), i64> = HashMap::new();
    for (file, _, edge) in &pending {
        let Some(data) = edge.data.as_deref() else {
            continue;
        };
        if !is_sql(file, edge.passed.as_deref()) {
            continue;
        }
        let key = (data, edge.dst_name.as_str());
        if sources.contains_key(&key) {
            continue;
        }
        let id = write::write_data_source(db, layer, data, &edge.dst_name)?;
        sources.insert(key, id);
    }
    // `writeShapes`.
    for plan in plans {
        let Some(extraction) = &plan.extraction else {
            continue;
        };
        let path = plan.entry.path.as_str();
        for shape in &extraction.shapes {
            if !is_sql(path, shape.passed.as_deref()) {
                continue;
            }
            write::write_shape(
                db,
                layer,
                &ShapeRow {
                    path: plan.entry.path.clone(),
                    line: shape.line,
                    op: shape.op.clone(),
                    table_name: shape.table.clone(),
                    reshapes: shape.reshapes == Some(true),
                    columns: shape
                        .columns
                        .iter()
                        .map(|c| ShapeColumn {
                            name: c.name.clone(),
                            column_type: c.data_type.clone(),
                            not_null: c.notnull,
                            primary_key: c.primary,
                        })
                        .collect(),
                    foreign_keys: shape
                        .foreign
                        .iter()
                        .map(|f| ShapeForeignKey {
                            columns: f.columns.clone(),
                            referred_table: f.table.clone(),
                            referred: f.referred.clone(),
                        })
                        .collect(),
                },
            )?;
        }
    }
    let not_parsed = plans
        .iter()
        .filter(|p| p.lang.is_some() && p.extraction.is_none())
        .count() as i64;

    let mut unresolved = 0;
    let mut written = 0;
    let edge_row = |src: usize, edge: &ExtractedEdge| EdgeRow {
        src_id: ids[src],
        dst_id: None,
        dst_name: edge.dst_name.clone(),
        kind: edge.kind.clone(),
        resolution: "unresolved".to_string(),
        line: Some(i64::from(edge.line)),
        pos: edge.pos.map(|p| p as i64),
        hint: edge.hint.clone(),
        call_state: None,
        strategy: Some(NAME_BASED.to_string()),
        reason: None,
        type_only: edge.type_only == Some(1),
    };
    // The tool's answer for an access or a use of a type, but for one that may mean what a file it was
    // not given declares.
    let accessed = |index: usize, edge: &ExtractedEdge| {
        let answer = by_tool.accesses.get(&index);
        answer.filter(|_| !resolver.may_mean_unread(edge))
    };
    // Each field edge stored, by its source, kind, target and line: repeated accesses on one line are
    // one edge, and of a field each symbol reads once, so are those on every line.
    let mut field_edges: HashSet<(usize, &str, usize, u32)> = HashSet::new();
    let mut field_edge = |src: usize,
                          kind: &'static str,
                          dst: usize,
                          edge: &ExtractedEdge,
                          provenance: &str|
     -> Result<bool, GraphError> {
        let line = if reads_field_once(kind, symbol_rows[dst].1.java.as_deref()) {
            0
        } else {
            edge.line
        };
        if !field_edges.insert((src, kind, dst, line)) {
            return Ok(false);
        }
        write::write_edge(
            db,
            layer,
            &EdgeRow {
                dst_id: Some(ids[dst]),
                kind: kind.to_string(),
                resolution: "exact".to_string(),
                call_state: (kind == "calls").then(|| "resolved".to_string()),
                strategy: Some(provenance.to_string()),
                ..edge_row(src, edge)
            },
        )?;
        Ok(true)
    };
    // Each value read stored, by its source and target: a symbol has one edge to what it reads,
    // whether by `RATE` or by `conf.RATE`.
    let mut value_reads: HashSet<(usize, u64)> = HashSet::new();
    // Each constructor's run with no call written stored, by its source and target. It is kept beside a
    // read of the constructor, which does not say that the source runs it.
    let mut implicit_runs: HashSet<(usize, u64)> = HashSet::new();
    // Each value read in a macro's input stored as a may edge, by its source and candidate.
    let mut macro_reads: HashSet<(usize, u64)> = HashSet::new();
    // Each value read of a name with several bindings stored as a may edge, by its source and candidate.
    let mut several_reads: HashSet<(usize, u64)> = HashSet::new();
    // Each override a read of a property or a method on `self` may give, stored as a may edge, by its
    // source and the override.
    let mut override_reads: HashSet<(usize, u64)> = HashSet::new();
    // Each export a read of its module as a whole may use, stored as a may edge, by its source and
    // the export.
    let mut whole_reads: HashSet<(usize, u64)> = HashSet::new();
    // Each use of a type stored, by its source and target: a symbol has one edge to a type it names.
    let mut type_uses: HashSet<(usize, u64)> = HashSet::new();
    // Each member read as a value on no proof, by its source and name.
    let mut unproven_reads: HashSet<(usize, &str)> = HashSet::new();
    // Where Go's type checker ran, its links are the whole answer: a read it leaves is mostly of a
    // field, and it does not say which are not.
    let go_checked = by_tool.answered.contains("go");
    let may_read_method = |file: &str, edge: &ExtractedEdge| {
        !(go_checked && is_go(file)) && resolver.may_read_method(file, edge)
    };
    for (index, (file, symbol_index, edge)) in pending.iter().enumerate() {
        if feeds_selector_links(edge) || !is_sql(file, edge.passed.as_deref()) {
            continue;
        }
        let (plain, answer) = answered(index);
        let edge = plain.as_ref().unwrap_or(edge);
        // A C++ construction with no call expression is a call where its target is a class. Where it
        // names another type, or a tool does not find the class, the name is a use of what it means.
        let use_of_type: ExtractedEdge;
        let (edge, answer) = match edge.declares {
            None => (edge, answer),
            Some(declares) => {
                let is_class = |dst: usize| symbol_rows[dst].1.makes_objects == Some(1);
                let proof =
                    || own_proof(*symbol_index, edge).or_else(|| resolver.resolve(file, edge));
                let is_call = match (answer, declares) {
                    (Some(ToolAnswer::Resolved { nodes, .. }), _) => {
                        nodes.first().is_some_and(|dst| is_class(*dst))
                    }
                    (None, Declares::Object | Declares::Initializer) => {
                        proof().is_some_and(|t| is_class(t.dst as usize))
                    }
                    _ => false,
                };
                if is_call {
                    (edge, answer)
                } else if declares == Declares::Initializer {
                    continue;
                } else if proof().is_some() {
                    use_of_type = ExtractedEdge {
                        kind: TYPE_USE.to_string(),
                        call: None,
                        pos: None,
                        hint: None,
                        bound: None,
                        ..edge.clone()
                    };
                    (&use_of_type, None)
                } else if declares == Declares::Object
                    && !matches!(
                        answer,
                        Some(ToolAnswer::External { .. } | ToolAnswer::Resolved { .. })
                    )
                    && cpp_classes.contains(edge.dst_name.as_str())
                {
                    // It may be of the class of that name, and nothing proves it.
                    (edge, answer)
                } else {
                    continue;
                }
            }
        };
        let kind = edge.kind.as_str();
        // A name written as a call in a macro's input that its tool answers is no call is dropped.
        if edge.in_macro == Some(1) && answer == Some(&ToolAnswer::NotACall) {
            continue;
        }
        if let Some(field_kind) = FIELD_EDGES.iter().copied().find(|k| *k == kind) {
            let access = accessed(index, edge);
            if let Some(access) = access.filter(|a| a.methods.is_empty() && !a.outside) {
                // The tool's answer decides an access it answered: each field it reaches, and each
                // accessor it runs instead, as a call.
                for dst in &access.fields {
                    if field_edge(*symbol_index, field_kind, *dst, edge, TYPE_BASED)? {
                        written += 1;
                    }
                }
                for dst in &access.accessors {
                    if field_edge(*symbol_index, "calls", *dst, edge, TYPE_BASED)? {
                        written += 1;
                    }
                }
            } else if let Some(proof) =
                own_proof(*symbol_index, edge).or_else(|| resolver.resolve(file, edge))
            {
                let dst = proof.dst as usize;
                if field_edge(*symbol_index, field_kind, dst, edge, NAME_BASED)? {
                    written += 1;
                }
            } else if field_kind == FIELD_EDGES[0] {
                // A read that names no field may give a method as a value, which is a use of it.
                // No tool's answer links an accessor: the class order alone does, on `self`.
                let typed: Vec<u64> = access
                    .iter()
                    .flat_map(|a| a.methods.iter().map(|dst| *dst as u64))
                    .filter(|dst| resolver.is_plain_method(*dst))
                    .collect();
                let (methods, provenance): (Vec<u64>, _) = if typed.is_empty() {
                    let named = resolver.method_read(file, edge);
                    (named.into_iter().collect(), NAME_BASED)
                } else {
                    (typed, TYPE_BASED)
                };
                // Like a member read elsewhere, one that may mean a method of the repo is told with its
                // name alone.
                if methods.is_empty()
                    && !access.is_some_and(|a| a.outside)
                    && may_read_method(file, edge)
                    && unproven_reads.insert((*symbol_index, &pending[index].2.dst_name))
                {
                    written += 1;
                    write::write_edge(
                        db,
                        layer,
                        &EdgeRow {
                            kind: VALUE_REFERENCE.to_string(),
                            ..edge_row(*symbol_index, edge)
                        },
                    )?;
                }
                for dst in methods {
                    let overrides = resolver.read_overrides(file, edge, dst);
                    for may in overrides.iter().copied() {
                        if !override_reads.insert((*symbol_index, may)) {
                            continue;
                        }
                        write::write_may_edge(
                            db,
                            layer,
                            &MayEdgeRow {
                                src_id: ids[*symbol_index],
                                dst_id: ids[may as usize],
                                kind: VALUE_REFERENCE.to_string(),
                                line: Some(i64::from(edge.line)),
                                pos: edge.pos.map(|p| p as i64),
                                candidates: overrides.len() as i64,
                                rule: OVERRIDE_RULE.to_string(),
                            },
                        )?;
                    }
                    if !value_reads.insert((*symbol_index, dst)) {
                        continue;
                    }
                    written += 1;
                    write::write_edge(
                        db,
                        layer,
                        &EdgeRow {
                            dst_id: Some(ids[dst as usize]),
                            kind: VALUE_REFERENCE.to_string(),
                            resolution: "exact".to_string(),
                            strategy: Some(provenance.to_string()),
                            ..edge_row(*symbol_index, edge)
                        },
                    )?;
                }
            }
            continue;
        }
        if kind == WHOLE_READ {
            let given = resolver.whole_read(file, edge);
            for dst in given.iter().copied() {
                if !whole_reads.insert((*symbol_index, dst)) {
                    continue;
                }
                write::write_may_edge(
                    db,
                    layer,
                    &MayEdgeRow {
                        src_id: ids[*symbol_index],
                        dst_id: ids[dst as usize],
                        kind: VALUE_REFERENCE.to_string(),
                        line: Some(i64::from(edge.line)),
                        pos: edge.pos.map(|p| p as i64),
                        candidates: given.len() as i64,
                        rule: WHOLE_MODULE_RULE.to_string(),
                    },
                )?;
            }
            continue;
        }
        if reads_member(file, edge) {
            // What the file's own rules prove stands where the tool finds nothing.
            let own = own_proof(*symbol_index, edge);
            let answer =
                answer.filter(|a| own.is_none() || !matches!(a, ToolAnswer::Unresolved { .. }));
            let targets: Vec<ResolvedTarget> = match answer {
                Some(ToolAnswer::Resolved { nodes, .. }) => nodes
                    .iter()
                    .map(|dst| ResolvedTarget {
                        dst: *dst as u64,
                        how: How::Exact,
                    })
                    .collect(),
                Some(_) => Vec::new(),
                None => own
                    .or_else(|| resolver.resolve(file, edge))
                    .into_iter()
                    .collect(),
            };
            let unproven = match answer {
                Some(answer) => matches!(answer, ToolAnswer::Unresolved { .. }),
                // By name nothing says which constructor runs.
                None if matches!(
                    edge.hint.as_deref(),
                    Some(IMPLICIT_RUN | CONSTRUCTOR_REFERENCE)
                ) =>
                {
                    false
                }
                None => {
                    let called = ExtractedEdge {
                        kind: "calls".to_string(),
                        ..edge.clone()
                    };
                    call_state(&resolver, file, &called, targets.first().copied())
                        == CallState::Unresolved
                        && !resolver.reads_data(file, edge)
                }
            };
            let row = EdgeRow {
                strategy: Some(
                    if answer.is_none() {
                        NAME_BASED
                    } else {
                        TYPE_BASED
                    }
                    .to_string(),
                ),
                ..edge_row(*symbol_index, edge)
            };
            let stored = if edge.hint.as_deref() == Some(IMPLICIT_RUN) {
                &mut implicit_runs
            } else {
                &mut value_reads
            };
            for target in targets {
                if !stored.insert((*symbol_index, target.dst)) {
                    continue;
                }
                written += 1;
                write::write_edge(
                    db,
                    layer,
                    &EdgeRow {
                        dst_id: Some(ids[target.dst as usize]),
                        resolution: how_text(target.how).to_string(),
                        ..row.clone()
                    },
                )?;
            }
            // Like an unresolved call, one that may mean a function of the repo is told with its name
            // alone; it counts among no calls.
            if unproven
                && resolver.names_callable(&edge.dst_name)
                && unproven_reads.insert((*symbol_index, &pending[index].2.dst_name))
            {
                written += 1;
                write::write_edge(db, layer, &row)?;
            }
            continue;
        }
        if proof_only(edge) {
            // Made by the file's own rules or the resolver alone, and only on proof.
            let own = own_proof(*symbol_index, edge);
            // A name read as a value in a macro's input is a read by its shape alone, as a call
            // there is: what the file's scopes give for the name is its may edge, and no proof.
            if kind == VALUE_REFERENCE && edge.in_macro == Some(1) {
                if let Some(candidate) = own.or_else(|| resolver.resolve(file, edge))
                    && !value_reads.contains(&(*symbol_index, candidate.dst))
                    && macro_reads.insert((*symbol_index, candidate.dst))
                {
                    write::write_may_edge(
                        db,
                        layer,
                        &MayEdgeRow {
                            src_id: ids[*symbol_index],
                            dst_id: ids[candidate.dst as usize],
                            kind: edge.kind.clone(),
                            line: Some(i64::from(edge.line)),
                            pos: edge.pos.map(|p| p as i64),
                            candidates: 1,
                            rule: MACRO_INPUT_RULE.to_string(),
                        },
                    )?;
                }
                continue;
            }
            // What the language's tool says a use of a type names stands, and that it names none.
            let named = accessed(index, edge).filter(|_| own.is_none());
            // What it answers of a read or a use of a type stands before the rules.
            let checked = match answer {
                Some(ToolAnswer::Resolved { nodes, .. }) => nodes
                    .first()
                    .filter(|dst| (symbol_rows[**dst].1.kind == labels::TYPE) == (kind == TYPE_USE))
                    .map(|dst| ResolvedTarget {
                        dst: *dst as u64,
                        how: How::Exact,
                    }),
                _ => None,
            };
            let provenance = if named.is_some() || checked.is_some() {
                TYPE_BASED
            } else {
                NAME_BASED
            };
            let proof = match named {
                Some(named) => named.accessors.first().map(|dst| ResolvedTarget {
                    dst: *dst as u64,
                    how: How::Exact,
                }),
                None => checked.or(own).or_else(|| resolver.resolve(file, edge)),
            };
            if let Some(proof) = proof
                // A file of data given to a program, such as its settings, is not run.
                && (kind != RUNS || programs.contains(symbol_rows[proof.dst as usize].0))
                && (kind != VALUE_REFERENCE || value_reads.insert((*symbol_index, proof.dst)))
                // `Row::new` has the edge of the constructor's reference to `Row` where a tool gives it.
                && !(kind == TYPE_USE
                    && edge.hint.as_deref() == Some(CONSTRUCTOR_REFERENCE)
                    && value_reads.contains(&(*symbol_index, proof.dst)))
                && (kind != TYPE_USE || type_uses.insert((*symbol_index, proof.dst)))
            {
                // These two use nothing, so they are no references of the layer's count.
                written += i64::from(![RE_EXPORT, IMPLEMENTS].contains(&kind));
                write::write_edge(
                    db,
                    layer,
                    &EdgeRow {
                        dst_id: Some(ids[proof.dst as usize]),
                        resolution: how_text(proof.how).to_string(),
                        hint: if edge.heritage == Some(1) {
                            Some(HERITAGE.to_string())
                        } else {
                            edge.hint.clone()
                        },
                        strategy: Some(provenance.to_string()),
                        ..edge_row(*symbol_index, edge)
                    },
                )?;
            } else if kind == IMPLEMENTS
                || kind == RUNS && edge.hint.as_deref() == Some(UNKNOWN_PATH)
            {
                // That the method is some trait's is known, so it is told apart from one of none; and a
                // process whose arguments are not known may run a script, which `tests_for` tells.
                write::write_edge(db, layer, &edge_row(*symbol_index, edge))?;
            } else if is_go(file) && may_read_method(file, edge) {
                // Go's `x.M` where another file declares `x`, which reads as a package's name until then.
                if unproven_reads.insert((*symbol_index, &pending[index].2.dst_name)) {
                    written += 1;
                    write::write_edge(db, layer, &edge_row(*symbol_index, edge))?;
                }
            } else {
                let may = resolver.possible(file, edge);
                for dst in may.iter().copied() {
                    if kind == VALUE_REFERENCE
                        && (value_reads.contains(&(*symbol_index, dst))
                            || !several_reads.insert((*symbol_index, dst)))
                    {
                        continue;
                    }
                    write::write_may_edge(
                        db,
                        layer,
                        &MayEdgeRow {
                            src_id: ids[*symbol_index],
                            dst_id: ids[dst as usize],
                            kind: edge.kind.clone(),
                            line: Some(i64::from(edge.line)),
                            pos: edge.pos.map(|p| p as i64),
                            candidates: may.len() as i64,
                            rule: SEVERAL_BINDINGS_RULE.to_string(),
                        },
                    )?;
                }
            }
            continue;
        }
        written += 1;
        if let Some(data) = edge.data.as_deref() {
            // An edge to a data source ends at the layer's one node of its kind and name.
            write::write_edge(
                db,
                layer,
                &EdgeRow {
                    dst_id: Some(sources[&(data, edge.dst_name.as_str())]),
                    resolution: "exact".to_string(),
                    pos: None,
                    ..edge_row(*symbol_index, edge)
                },
            )?;
            continue;
        }
        // A call its language's tool answered takes the tool's answer, and nothing else.
        let targets: Option<&[usize]> = match answer {
            Some(ToolAnswer::Resolved { nodes, .. }) => Some(nodes),
            _ => None,
        };
        // A call proven to run code of its own named symbol is resolved with no edge.
        let own = answer == Some(&ToolAnswer::Own);
        // A call the language's own rules prove goes to a symbol of its file has an edge to it.
        let proven = own_proof(*symbol_index, edge);
        // A name in a macro's input with no answer from a tool is a call by its shape alone: no
        // rule proves the macro makes a call of it, so it is unresolved, and what the same call
        // written as code names is its may edge.
        let unasked = edge.in_macro == Some(1) && answer.is_none();
        let target = if unasked {
            None
        } else if answer.is_none() {
            proven.or_else(|| resolver.resolve(file, edge))
        } else {
            targets.and_then(|t| t.first()).map(|dst| ResolvedTarget {
                dst: *dst as u64,
                how: How::Exact,
            })
        };
        if target.is_none() && !own && !NAME_ONLY_EDGES.contains(&kind) {
            unresolved += 1;
        }
        // A call written in a function records its state, and so does an object a class's body
        // makes with no call expression; any other reference has none.
        let state = if unasked {
            Some(CallState::Unresolved)
        } else if let Some(answer) = answer {
            Some(match answer {
                ToolAnswer::External { .. } => CallState::External,
                ToolAnswer::Unresolved { .. } => CallState::Unresolved,
                _ => CallState::Resolved,
            })
        } else if edge.call == Some(1) || edge.made == Some(1) {
            Some(call_state(&resolver, file, edge, target))
        } else {
            None
        };
        // The edge's provenance: the resolver that made it.
        let provenance = if answer.is_none() {
            NAME_BASED
        } else {
            TYPE_BASED
        };
        // Why an unresolved call has no target: as its tool states it, else as name-based
        // resolution can tell.
        let reason = match answer {
            Some(ToolAnswer::Unresolved {
                reason: Some(reason),
                ..
            }) => serde_json::to_value(reason)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string)),
            None if !unasked && state == Some(CallState::Unresolved) => {
                unresolved_reason(&resolver, file, edge).map(str::to_string)
            }
            _ => None,
        };
        write::write_edge(
            db,
            layer,
            &EdgeRow {
                kind: if answer.is_none() && target.is_some_and(|t| resolver.constructs(edge, t)) {
                    "instantiates".to_string()
                } else {
                    edge.kind.clone()
                },
                dst_id: target.map(|t| ids[t.dst as usize]),
                resolution: match target {
                    Some(t) => how_text(t.how),
                    None if own => "exact",
                    None => "unresolved",
                }
                .to_string(),
                call_state: state.map(|s| state_text(s).to_string()),
                strategy: Some(provenance.to_string()),
                reason,
                hint: edge.hint.clone().filter(|hint| {
                    hint != MAY_COPY
                        || target
                            .is_some_and(|t| symbol_rows[t.dst as usize].1.kind == labels::TYPE)
                }),
                ..edge_row(*symbol_index, edge)
            },
        )?;
        // An import through a re-exporting file has an edge to the definition as well.
        if let Some(definition) = resolver.re_exported_definition(file, edge) {
            written += 1;
            write::write_edge(
                db,
                layer,
                &EdgeRow {
                    dst_id: Some(ids[definition as usize]),
                    resolution: "exact".to_string(),
                    hint: Some(RE_EXPORTED_IMPORT.to_string()),
                    ..edge_row(*symbol_index, edge)
                },
            )?;
        }
        // A call that can go to more than one node has an edge to each, its state on its first row alone.
        for dst in targets.map_or(&[][..], |t| &t[1..]) {
            write::write_edge(
                db,
                layer,
                &EdgeRow {
                    dst_id: Some(ids[*dst]),
                    resolution: "exact".to_string(),
                    strategy: Some(provenance.to_string()),
                    ..edge_row(*symbol_index, edge)
                },
            )?;
        }
        // The call's may edges, in their own table: one row per candidate of each rule. With no tool's
        // answer, the default of the holder it calls is its one candidate, or else each definition a
        // name with several bindings may mean; an import of one ends at the module's file as well.
        let held: Option<MayEdgeGroup>;
        let may = match answer {
            Some(
                ToolAnswer::Resolved { may, .. }
                | ToolAnswer::External { may }
                | ToolAnswer::Unresolved { may, .. },
            ) => may.as_slice(),
            None if unasked => {
                let named = || edge.key.as_ref().and_then(|_| resolver.resolve(file, edge));
                held = proven.or_else(named).map(|candidate| MayEdgeGroup {
                    rule: MACRO_INPUT_RULE.to_string(),
                    nodes: vec![candidate.dst as usize],
                });
                held.as_slice()
            }
            None => {
                let default = resolver
                    .held_default(file, edge)
                    .filter(|_| state == Some(CallState::Unresolved))
                    .zip(edge.held.as_ref())
                    .map(|(node, default)| MayEdgeGroup {
                        rule: default.rule.clone(),
                        nodes: vec![node as usize],
                    });
                held = default.or_else(|| {
                    let asked = target.is_none() || kind == "imports";
                    let may = asked.then(|| resolver.possible(file, edge))?;
                    (!may.is_empty()).then(|| MayEdgeGroup {
                        rule: SEVERAL_BINDINGS_RULE.to_string(),
                        nodes: may.into_iter().map(|dst| dst as usize).collect(),
                    })
                });
                held.as_slice()
            }
            _ => &[],
        };
        let candidates = may_candidates(may) as i64;
        for group in may {
            for dst in &group.nodes {
                write::write_may_edge(
                    db,
                    layer,
                    &MayEdgeRow {
                        src_id: ids[*symbol_index],
                        dst_id: ids[*dst],
                        kind: edge.kind.clone(),
                        line: Some(i64::from(edge.line)),
                        pos: edge.pos.map(|p| p as i64),
                        candidates,
                        rule: group.rule.clone(),
                    },
                )?;
            }
        }
    }
    // Markup's links to the selectors it names, after every other edge: a must edge is a value
    // read of the selector, a may edge one row per stylesheet that may be the one meant.
    let named_rows: Vec<(&str, &str, &str)> = symbol_rows
        .iter()
        .map(|(file, s, _)| (*file, s.kind.as_str(), s.qualified_name.as_str()))
        .collect();
    let styled_markup: HashSet<&str> = plans
        .iter()
        .filter(|plan| plan.lang.is_some_and(|lang| STYLED_MARKUP.contains(&lang)))
        .map(|plan| plan.entry.path.as_str())
        .collect();
    for link in selector_links(&pending, &named_rows, &styled_markup, &resolver) {
        let line = Some(i64::from(link.line));
        match link.possible {
            None => {
                written += 1;
                write::write_edge(
                    db,
                    layer,
                    &EdgeRow {
                        src_id: ids[link.src],
                        dst_id: Some(ids[link.dst]),
                        dst_name: named_rows[link.dst].2.to_string(),
                        kind: VALUE_REFERENCE.to_string(),
                        resolution: "exact".to_string(),
                        line,
                        pos: None,
                        hint: None,
                        call_state: None,
                        strategy: Some(NAME_BASED.to_string()),
                        reason: None,
                        type_only: false,
                    },
                )?;
            }
            Some((rule, candidates)) => write::write_may_edge(
                db,
                layer,
                &MayEdgeRow {
                    src_id: ids[link.src],
                    dst_id: ids[link.dst],
                    kind: VALUE_REFERENCE.to_string(),
                    line,
                    pos: None,
                    candidates: candidates as i64,
                    rule: rule.to_string(),
                },
            )?,
        }
    }
    let unresolved_imports = resolver.unresolved_imports as i64;
    let mut unread = Counts::default();
    for plan in plans {
        if let Some(language) = unread_language(table, &plan.languages, &plan.entry.path) {
            unread.add(&language);
        }
    }
    let not_read = NotRead {
        languages: unread
            .sorted()
            .into_iter()
            .map(|(name, files)| LanguageFiles { name, files })
            .collect(),
        left_out: planned
            .left_out
            .sorted()
            .into_iter()
            .map(|(rule, files)| RuleFiles { rule, files })
            .collect(),
        statements: (statements_not_read > 0).then_some(statements_not_read),
    };
    let applied = Applied {
        files: plans.len() as i64,
        symbols: (ids.len() + sources.len()) as i64,
        edges: written,
        unresolved,
        unresolved_imports,
        functions,
        not_parsed,
        not_read,
    };
    write::write_layer(
        db,
        &LayerRow {
            layer: layer.to_string(),
            commit_sha: commit.to_string(),
            extractor: EXTRACTOR_VERSION,
            built_at: iso_time(now_millis()),
            files: applied.files,
            symbols: applied.symbols,
            edges: applied.edges,
            unresolved: applied.unresolved,
            unresolved_imports: applied.unresolved_imports,
            functions: applied.functions,
            not_parsed: applied.not_parsed,
            not_read: serde_json::to_string(&applied.not_read).map_err(|e| e.to_string())?,
            strategy: strategy.to_string(),
            strategy_note: by_tool.note.clone(),
            built_with: by_tool.built_with.clone(),
            actionable_note: by_tool.actionable_note.clone(),
        },
    )?;
    Ok(applied)
}

/// How a build is asked for: `force` rebuilds a layer already at the commit; `program` names the
/// program that builds, as the tests area the re-check writes names it.
#[derive(Debug, Clone, Default)]
pub struct BuildOptions {
    pub force: bool,
    pub program: Option<String>,
    /// The layer's resolution strategy: name-based when not given.
    pub strategy: Option<String>,
    /// Where the tools' copies are found and their helpers kept, for a type-based layer: this
    /// machine's places, for `program`, when not given. git and the tools run with their
    /// environment, so a build off the thread its call began on is given them.
    pub places: Option<CopyPlaces>,
    /// The TypeScript compiler's process script (src/languages/typescript/process.ts), for a
    /// type-based layer of TypeScript, TSX and JavaScript: without it, the compiler cannot run.
    pub typescript_script: Option<String>,
}

/// Whether the layer whose row is `held` holds `commit` as a build by `strategy` would make it: the
/// same commit, this extractor, the same strategy, and a built-with record `same_tools` accepts.
/// `build_layer` keeps a layer it holds, and `code-graph diff` checks each layer it reads by it; the
/// other callers decide reuse with `layer_is_current`.
pub fn layer_holds(
    held: &LayerRow,
    commit: &str,
    strategy: &str,
    same_tools: impl FnOnce(Option<&str>) -> bool,
) -> bool {
    held.commit_sha == commit
        && held.extractor == EXTRACTOR_VERSION
        && held.strategy == strategy
        && same_tools(held.built_with.as_deref())
}

/// Whether the layer whose row is `held` holds `commit` as `build_layer` would build it now with
/// `strategy` in `repo_dir`, so a caller can read it as it is: as `build_layer`'s own check, with
/// the tools a type-based build would use now, found through `places` and given
/// `typescript_script`, in place of those it runs.
pub fn layer_is_current(
    held: &LayerRow,
    commit: &str,
    strategy: &str,
    repo_dir: &str,
    places: &CopyPlaces,
    typescript_script: Option<&str>,
) -> bool {
    layer_holds(held, commit, strategy, |built_with| {
        if strategy == TYPE_BASED {
            still_built_with(repo_dir, built_with, places, typescript_script)
        } else {
            // A name-based build runs no tool and records none.
            built_with.is_none()
        }
    })
}

/// `buildLayer` with name-based resolution: indexes the repo at `commit` into `layer`, replacing it
/// in one transaction, unless the layer is already at `commit`, built by this extractor by name,
/// and `force` is not set. A build of a layer the declared rows are checked against (`rechecks_after`)
/// then re-checks every concept, then every area; so does a build of `base` that keeps the layer,
/// when the re-check a host's first mark asks for is still due (`host_mark`). The whole build runs on
/// one thread with the stack an extraction needs, since its caller's may be of any size.
pub fn build_layer(
    db: &mut Connection,
    repo_dir: &str,
    commit: &str,
    layer: &str,
    options: &BuildOptions,
) -> Result<BuildStats, GraphError> {
    on_deep_stack(running::carried(|| {
        build_on_this_stack(db, repo_dir, commit, layer, options)
    }))?
}

fn build_on_this_stack(
    db: &mut Connection,
    repo_dir: &str,
    commit: &str,
    layer: &str,
    options: &BuildOptions,
) -> Result<BuildStats, GraphError> {
    let recipe = Recipe::of(options);
    let prepared = ask_tools(
        repo_dir,
        plan(db, &recipe.places.env, repo_dir, commit)?,
        &recipe,
    )?;
    write_prepared(db, repo_dir, commit, layer, prepared, &recipe)
}

/// Builds two layers of the repo, each a commit and its layer, as `build_layer` builds one after the
/// other: the same rows, in the same order, and the same failure. The files of both are read and
/// parsed first, in turn, so the second reuses what the first parsed; then the language tools of
/// both run at the same time, when `room`, given the most bytes of code one tool reads of each side,
/// says the machine has room for that; then the layers are written in turn. No write waits on a
/// tool.
///
/// - When one side fails, the other's tools are stopped, and its layer is not written unless it was
///   ready before.
/// - A side one of whose tools ran short of memory or time beside the other's is built again by
///   itself, so that what did not suffice for both changes no layer.
pub fn build_two_layers(
    db: &mut Connection,
    repo_dir: &str,
    sides: [(&str, &str); 2],
    options: &BuildOptions,
    room: fn([u64; 2]) -> bool,
) -> Result<(), GraphError> {
    on_deep_stack(running::carried(|| {
        build_two_on_this_stack(db, repo_dir, sides, options, room)
    }))?
}

fn build_two_on_this_stack(
    db: &mut Connection,
    repo_dir: &str,
    sides: [(&str, &str); 2],
    options: &BuildOptions,
    room: fn([u64; 2]) -> bool,
) -> Result<(), GraphError> {
    let recipe = Recipe::of(options);
    let [(first_commit, first_layer), (second_commit, second_layer)] = sides;
    let first = plan(db, &recipe.places.env, repo_dir, first_commit)?;
    let second = match plan(db, &recipe.places.env, repo_dir, second_commit) {
        Ok(second) if room([most_bytes_read(&first), most_bytes_read(&second)]) => second,
        second => {
            let prepared = ask_tools(repo_dir, first, &recipe)?;
            write_prepared(db, repo_dir, first_commit, first_layer, prepared, &recipe)?;
            let prepared = ask_tools(repo_dir, second?, &recipe)?;
            write_prepared(db, repo_dir, second_commit, second_layer, prepared, &recipe)?;
            return Ok(());
        }
    };
    let (first, second) = ask_tools_at_once(repo_dir, [first, second], &recipe);
    // A side stopped because the other failed has nothing to tell: the other's failure stands.
    let first = match (first, &second) {
        (Err(Unready::Stopped), Err(Unready::Failed(error))) => return Err(error.clone()),
        (first, _) => first,
    };
    for ((commit, layer), prepared) in sides.into_iter().zip([first, second]) {
        match prepared {
            Ok(prepared) => {
                write_prepared(db, repo_dir, commit, layer, prepared, &recipe)?;
            }
            Err(Unready::RanShort) => {
                build_on_this_stack(db, repo_dir, commit, layer, options)?;
            }
            Err(Unready::Failed(error)) => return Err(error),
            Err(Unready::Stopped) => return Err(running::STOPPED.to_string().into()),
        }
    }
    Ok(())
}

/// Why a side whose tools ran beside another's is not ready to be written.
enum Unready {
    Failed(GraphError),
    /// One of its tools ran short of memory or time.
    RanShort,
    /// Its tools were stopped, as the other side failed.
    Stopped,
}

/// `ask_tools` for two sides at the same time; one that fails stops the other's tools.
fn ask_tools_at_once(
    repo_dir: &str,
    planned: [Planned; 2],
    recipe: &Recipe,
) -> (Result<Prepared, Unready>, Result<Prepared, Unready>) {
    let runs = [ToolRun::part(), ToolRun::part()];
    let side = |planned: Planned, own: &Arc<ToolRun>, other: &Arc<ToolRun>| {
        let asked = on_deep_stack(|| {
            own.within(|| {
                let asked = std::panic::catch_unwind(AssertUnwindSafe(|| {
                    ask_tools(repo_dir, planned, recipe)
                }));
                (asked, running::stopped())
            })
        });
        let (asked, stopped) = match asked {
            Ok((Ok(asked), stopped)) => (asked, stopped),
            Ok((Err(panic), _)) => {
                other.stop();
                std::panic::resume_unwind(panic);
            }
            Err(error) => (Err(error.into()), false),
        };
        match asked {
            Ok(_) if own.ran_short() => Err(Unready::RanShort),
            Ok(prepared) => Ok(prepared),
            Err(_) if stopped => Err(Unready::Stopped),
            Err(error) => {
                other.stop();
                Err(Unready::Failed(error))
            }
        }
    };
    let [first, second] = planned;
    std::thread::scope(|scope| {
        let beside = scope.spawn(|| side(second, &runs[1], &runs[0]));
        let first = side(first, &runs[0], &runs[1]);
        let second = beside
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic));
        (first, second)
    })
}

/// What a build takes from its options.
struct Recipe<'a> {
    force: bool,
    strategy: &'a str,
    places: CopyPlaces,
    typescript_script: Option<&'a str>,
}

impl<'a> Recipe<'a> {
    fn of(options: &'a BuildOptions) -> Self {
        let program = options
            .program
            .as_deref()
            .unwrap_or(code_graph_read::PROGRAM_NAME);
        Recipe {
            force: options.force,
            // Name-based when not named: the callers that read settings apply graph_resolution.
            strategy: options.strategy.as_deref().unwrap_or(NAME_BASED),
            places: options
                .places
                .clone()
                .unwrap_or_else(|| machine_places(&ProcessEnv::now(), program)),
            typescript_script: options.typescript_script.as_deref(),
        }
    }
}

/// A commit ready to be written as a layer: its files' extractions and what the tools answered.
struct Prepared {
    planned: Planned,
    by_tool: ToolEdges,
}

/// The first part of a build: every file of `commit` read and parsed, each new parse stored.
fn plan(
    db: &Connection,
    env: &ProcessEnv,
    repo_dir: &str,
    commit: &str,
) -> Result<Planned, GraphError> {
    let mut planned = plan_commit(db, env, repo_dir, commit)?;
    settle_paths(&mut planned);
    Ok(planned)
}

/// Fails when this thread's run was stopped.
fn refuse_when_stopped() -> Result<(), GraphError> {
    if running::stopped() {
        return Err(running::STOPPED.to_string().into());
    }
    Ok(())
}

/// The second part of a build, which reads and writes no graph: asks the language tools, when the
/// strategy is type-based. Refused when the tools were stopped: what they answered is not whole.
fn ask_tools(
    repo_dir: &str,
    mut planned: Planned,
    recipe: &Recipe,
) -> Result<Prepared, GraphError> {
    let mut by_tool = if recipe.strategy == TYPE_BASED {
        tool_edges(
            repo_dir,
            &mut planned,
            &recipe.places,
            recipe.typescript_script,
        )?
    } else {
        ToolEdges::default()
    };
    refuse_when_stopped()?;
    if let Some(part) = too_deep_note(&planned.plans) {
        let mut parts = layer_note_parts(by_tool.note.as_deref());
        parts.push(part);
        by_tool.note = layer_note_column(&parts);
    }
    Ok(Prepared { planned, by_tool })
}

/// The last part of a build: writes the layer in one transaction, unless it is there already.
fn write_prepared(
    db: &mut Connection,
    repo_dir: &str,
    commit: &str,
    layer: &str,
    prepared: Prepared,
    recipe: &Recipe,
) -> Result<BuildStats, GraphError> {
    let Prepared { planned, by_tool } = prepared;
    let Recipe {
        strategy, places, ..
    } = recipe;
    let strategy = *strategy;
    let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let calls_and_reasons = |db: &Connection| -> Result<_, GraphError> {
        Ok((unresolved_calls_of(db, layer)?, calls_of(db, layer)?))
    };
    let recheck = |db: &Connection| -> Result<(), GraphError> {
        let mut read = commit_reader(&places.env, repo_dir, &planned.tree);
        code_graph_knowledge::recheck_concepts(db, layer, commit, &mut read)?;
        code_graph_knowledge::recheck_areas(db, layer, commit, places.program.as_deref())?;
        if layer == BASE_LAYER {
            host_mark::recheck_done(db)?;
        }
        Ok(())
    };
    // Another process may have applied this very commit while this one parsed: keep its layer.
    let current = layer_row(&transaction, layer)?;
    if let Some(current) = current.filter(|c| {
        !recipe.force
            && layer_holds(c, commit, strategy, |built_with| {
                built_with == by_tool.built_with.as_deref()
            })
    }) {
        if layer == BASE_LAYER && host_mark::recheck_is_due(&transaction)? {
            recheck(&transaction)?;
        }
        let (unresolved_calls, calls) = calls_and_reasons(&transaction)?;
        refuse_when_stopped()?;
        transaction.commit()?;
        return Ok(BuildStats {
            layer: layer.to_string(),
            commit: commit.to_string(),
            files: current.files,
            symbols: current.symbols,
            edges: current.edges,
            unresolved: current.unresolved,
            unresolved_calls,
            calls,
            unresolved_imports: current.unresolved_imports,
            functions: current.functions,
            not_parsed: current.not_parsed,
            not_read: parse_not_read(&current.not_read),
            strategy: strategy.to_string(),
            strategy_note: layer_note_text(current.strategy_note.as_deref()),
            actionable_note: layer_note_text(current.actionable_note.as_deref()),
            built_with: current.built_with,
            parsed: planned.parsed,
            reused: planned.reused,
        });
    }
    let applied = apply_layer(&transaction, layer, commit, &planned, strategy, &by_tool)?;
    if code_graph_knowledge::rechecks_after(&transaction, layer)? {
        recheck(&transaction)?;
    }
    let (unresolved_calls, calls) = calls_and_reasons(&transaction)?;
    // git tells a stopped run nothing, so a re-check may have found every file missing.
    refuse_when_stopped()?;
    transaction.commit()?;
    Ok(BuildStats {
        layer: layer.to_string(),
        commit: commit.to_string(),
        files: applied.files,
        symbols: applied.symbols,
        edges: applied.edges,
        unresolved: applied.unresolved,
        unresolved_calls,
        calls,
        unresolved_imports: applied.unresolved_imports,
        functions: applied.functions,
        not_parsed: applied.not_parsed,
        not_read: applied.not_read,
        strategy: strategy.to_string(),
        strategy_note: layer_note_text(by_tool.note.as_deref()),
        actionable_note: layer_note_text(by_tool.actionable_note.as_deref()),
        built_with: by_tool.built_with,
        parsed: planned.parsed,
        reused: planned.reused,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_script_is_minified_when_its_lines_average_over_110_characters() {
        assert!(!is_minified("a\nb\n"));
        assert!(is_minified(&"x".repeat(222)));
        assert!(!is_minified(&format!(
            "{}\n{}",
            "x".repeat(110),
            "x".repeat(110)
        )));
        assert!(is_minified(&format!(
            "{}\n{}",
            "x".repeat(111),
            "x".repeat(111)
        )));
    }

    fn git(repo: &std::path::Path, args: &[&str]) -> String {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(repo)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .unwrap();
        assert!(output.status.success(), "git {args:?}: {output:?}");
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    /// The file symbol of `path` in `layer`: its name, qualified name and signature.
    fn file_symbol(db: &Connection, layer: &str, path: &str) -> (String, String, String) {
        db.query_row(
            "SELECT name, qualified_name, signature FROM symbols WHERE layer = ?1 AND path = ?2 AND kind = 'file'",
            params![layer, path],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap()
    }

    #[test]
    fn a_renamed_file_reusing_its_cached_parse_names_its_new_path() {
        let top = std::env::temp_dir().join(format!(
            "code-graph-build-rename-{}-{}",
            std::process::id(),
            crate::database::now_millis()
        ));
        let repo = top.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(
            repo.join("before.ts"),
            "export function f() {\n  return 1;\n}\n",
        )
        .unwrap();
        git(&repo, &["add", "before.ts"]);
        git(&repo, &["commit", "-q", "--no-gpg-sign", "-m", "first"]);
        let first = git(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["mv", "before.ts", "after.ts"]);
        git(&repo, &["commit", "-q", "--no-gpg-sign", "-m", "rename"]);
        let renamed = git(&repo, &["rev-parse", "HEAD"]);
        let repo_dir = repo.to_str().unwrap();
        let options = BuildOptions::default();

        let mut db = crate::database::open_graph(&top.join("incremental.db")).unwrap();
        build_layer(&mut db, repo_dir, &first, BASE_LAYER, &options).unwrap();
        let stats = build_layer(&mut db, repo_dir, &renamed, BASE_LAYER, &options).unwrap();
        assert_eq!((stats.parsed, stats.reused), (0, 1), "the parse is reused");
        let incremental = file_symbol(&db, BASE_LAYER, "after.ts");

        let mut fresh = crate::database::open_graph(&top.join("full.db")).unwrap();
        build_layer(&mut fresh, repo_dir, &renamed, BASE_LAYER, &options).unwrap();
        let full = file_symbol(&fresh, BASE_LAYER, "after.ts");

        assert_eq!(incremental, full);
        assert_eq!(incremental.1, "after.ts");
        assert_eq!(incremental.2, "after.ts");
        let _ = std::fs::remove_dir_all(&top);
    }

    #[test]
    fn counts_sort_most_first_then_by_name() {
        let mut counts = Counts::default();
        for key in ["b", "a", "c", "c", "B"] {
            counts.add(key);
        }
        let names: Vec<String> = counts.sorted().into_iter().map(|(n, _)| n).collect();
        assert_eq!(names, ["c", "a", "b", "B"]);
    }

    #[test]
    fn a_folder_s_ancestors_end_at_the_top() {
        assert_eq!(ancestors_of("a/b"), ["a/b", "a", "."]);
        assert_eq!(ancestors_of("."), ["."]);
    }

    #[test]
    fn stored_counts_read_back_or_read_as_none() {
        let read = parse_not_read(r#"{"languages":[{"name":"Ruby","files":2}],"statements":0}"#);
        assert_eq!(read.languages.len(), 1);
        assert_eq!(read.statements, None);
        assert_eq!(parse_not_read("not json"), NotRead::default());
    }
}
