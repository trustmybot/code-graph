//! Type-based resolution (trustmybot/tmb#311): each
//! language's own tool answers for the calls of its files. A language with no tool, and one whose
//! tool cannot run in this repo, keeps the edges of name-based resolution, and the layer's note says
//! so. The tools are asked before the layer is written, so no write waits on a tool.
//!
//! The tools are the adapters of code-graph-tools: javac, Go's type checker, clangd, rust-analyzer
//! and, for Python, Pyrefly or ty as `python_types::choose_python_tool` chooses for the repo, where the TypeScript build asks pyright (docs/RUST_MIGRATION.md,
//! "Step 3: the build, by type"). TypeScript, TSX and JavaScript go to the TypeScript compiler's
//! JS-process adapter, which runs the process script the build is given; with none given, it
//! cannot run, and their edges stay name-based (where a program ships the script is step 4).
use crate::git_source::commit_reader;
use crate::languages::{LANGUAGES, file_languages, module_of_languages};
use crate::layer::{Extraction, FilePlan, Planned, Symbol};
use crate::{MAX_PARSE_BYTES, left_out_rule};
use code_graph_extract::TOO_DEEP;
use code_graph_extract::contract::TYPE_USE;
use code_graph_extract::holds_no_code;
use code_graph_linguist::{Attributes, linguist};
use code_graph_read::js_text::locale_compare;
use code_graph_resolve::go_packages::is_go_checked;
use code_graph_resolve::{FIELD_EDGES, reads_member};
use code_graph_tools::clangd::CLANGD_TOOL;
use code_graph_tools::go::GO_TYPE_CHECKER;
use code_graph_tools::java::JAVAC_TOOL;
use code_graph_tools::python_types::python_tool_in;
use code_graph_tools::quoted::{ScratchFolders, cut};
use code_graph_tools::rust::RUST_ANALYZER_TOOL;
use code_graph_tools::scratch::ScratchPlace;
use code_graph_tools::typescript::{TYPESCRIPT_COMPILER, TypeScriptCompiler};
use code_graph_tools::{
    AccessAnswer, Answered, BuiltHelper, CopyPlaces, CopySearch, FoundCopy, LanguageTool, MadeNode,
    MayEdgeGroup, Opened, ToolAnswer, ToolCall, ToolField, ToolInput, ToolNode, ToolSink,
    find_copy,
};
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// How a part of the layer's note ends when its languages' edges come from name-based resolution
/// because their tool gave none: `NAME_BASED_FALLBACK`.
pub const NAME_BASED_FALLBACK: &str = ", so name-based resolution";

/// The longest error message of a failed tool kept in the note, in UTF-16 code units, a long path in
/// it counted as a short one.
const MAX_ERROR_CHARS: usize = 200;

/// The node labels no tool is asked to land a call on, as `isToolNode` names them.
const FILE: &str = "file";
const FIELD: &str = "field";

/// The tool that answers for a language's calls whatever the places and the repo: none for Python,
/// whose tool is chosen for them, nor for a settings format or a stylesheet, which hold no code.
fn fixed_tool(language: &str) -> Option<&'static dyn LanguageTool> {
    match language {
        "go" => Some(&*GO_TYPE_CHECKER),
        "java" => Some(&*JAVAC_TOOL),
        "c" | "cpp" => Some(&*CLANGD_TOOL),
        "rust" => Some(&*RUST_ANALYZER_TOOL),
        "typescript" | "tsx" | "javascript" => Some(&*TYPESCRIPT_COMPILER),
        _ => None,
    }
}

/// Whether a tool answers for a language's calls in the build.
fn has_tool(language: &str) -> bool {
    language == "python" || fixed_tool(language).is_some()
}

/// The tool that answers for a language's calls, as the build chooses it for these places and the
/// repo at or above `repo` (the working folder's when None): Python's is the one
/// [`python_tool_in`] chooses for them, so a report or an install names the tool the build runs.
pub fn tool_in(
    language: &str,
    places: &CopyPlaces,
    repo: Option<&Path>,
) -> Option<&'static dyn LanguageTool> {
    match language {
        "python" => Some(python_tool_in(places, repo).tool),
        _ => fixed_tool(language),
    }
}

/// Each tool with the languages it answers for, in the order LANGUAGES lists their first language;
/// the TypeScript compiler is `typescript`, the one that runs the build's process script, and
/// Python's tool is `python`, the one chosen for the repo.
fn language_tools<'a>(
    typescript: &'a TypeScriptCompiler,
    python: &'a dyn LanguageTool,
) -> Vec<(&'a dyn LanguageTool, Vec<&'static str>)> {
    let mut tools: Vec<(&dyn LanguageTool, Vec<&'static str>)> = Vec::new();
    for module in &LANGUAGES {
        let tool = if module.name == "python" {
            python
        } else if let Some(tool) = fixed_tool(module.name) {
            tool
        } else {
            continue;
        };
        let tool: &dyn LanguageTool = if tool.name() == typescript.name() {
            typescript
        } else {
            tool
        };
        match tools.iter_mut().find(|(t, _)| t.name() == tool.name()) {
            Some((_, langs)) => langs.push(module.name),
            None => tools.push((tool, vec![module.name])),
        }
    }
    tools
}

/// `isToolNode`: whether a symbol goes to the tools as a node a call may land on: not a file, a
/// field, an unnamed node or one nothing reaches.
fn is_tool_node(s: &Symbol) -> bool {
    s.kind != FILE && s.kind != FIELD && s.unnamed != Some(1) && s.reach.as_deref() != Some("none")
}

/// A node's own name: the last part of its qualified name.
fn own_name(qualified_name: &str) -> &str {
    qualified_name.rsplit('.').next().unwrap_or(qualified_name)
}

/// A tool's answer for an access of a field, by symbol rows: the fields it reaches and the
/// accessors it runs instead, or the type a use of a type names; the methods a read of it gives; and
/// whether what a read reaches is all outside the repo.
#[derive(Clone, Debug, PartialEq)]
pub struct FieldAccess {
    pub fields: Vec<usize>,
    pub accessors: Vec<usize>,
    pub methods: Vec<usize>,
    pub outside: bool,
}

/// What the tools answered for a commit: each call's answer and each access's, by the edge's row in
/// the layer's list of edges, with every node named by its row in the layer's list of symbols; the
/// layer's notes, all of them and those the user can act on; what the tools were built with; and the
/// languages a tool answered for.
#[derive(Debug, Default)]
pub struct ToolEdges {
    pub answered: HashSet<&'static str>,
    pub answers: HashMap<usize, ToolAnswer>,
    pub accesses: HashMap<usize, FieldAccess>,
    pub note: Option<String>,
    pub actionable_note: Option<String>,
    pub built_with: Option<String>,
}

/// The kind of a part of the note: `NoteKind`.
#[derive(Clone, Copy, PartialEq)]
enum NoteKind {
    Actionable,
    Informational,
}

/// Whose copy an entry of the built-with record names when the find order found none.
const MISSING: &str = "missing";

/// One tool's entry of the built-with record: `BuiltWithRecord[string]`, its keys in the
/// TypeScript's order.
#[derive(serde::Serialize)]
struct BuiltWithEntry {
    whose: String,
    path: Option<String>,
    tool: String,
    packages: String,
    places: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    helper: Option<HelperEntry>,
    /// Whether the tool was opened, so its answers were asked for: false for a missing copy too.
    opened: bool,
    /// Why it was not opened.
    #[serde(skip_serializing_if = "Option::is_none")]
    why: Option<String>,
    /// What opening it rested on, for a tool a check does not open (`open_conditions`).
    #[serde(rename = "openConditions", skip_serializing_if = "Option::is_none")]
    open_conditions: Option<String>,
}

#[derive(serde::Serialize)]
struct HelperEntry {
    key: String,
    source: String,
    #[serde(rename = "builtBy")]
    built_by: String,
}

fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Strings in the order JavaScript's default sort gives them: by UTF-16 code units.
fn js_sort(values: &mut [String]) {
    values.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
}

/// The helper the copy found builds; none, and nothing is started to ask, when the state folder is
/// inside the repo, where no helper is built or run.
fn helper_of(
    tool: &dyn LanguageTool,
    repo_dir: &str,
    copy: &FoundCopy,
    places: &CopyPlaces,
) -> Option<BuiltHelper> {
    match ScratchPlace::inside_repo(places, Path::new(repo_dir)) {
        Some(_) => None,
        None => tool.helper(copy, places),
    }
}

/// `builtWithEntry`: one tool's entry, made now, with the copy the find order found, and why that
/// copy could not be opened, None when it was.
fn built_with_entry(
    tool: &dyn LanguageTool,
    repo_dir: &str,
    places: &[String],
    found: &CopySearch,
    copy_places: &CopyPlaces,
    cannot_open: Option<&str>,
) -> BuiltWithEntry {
    let mut sorted: Vec<String> = Vec::new();
    for place in places {
        if !sorted.contains(place) {
            sorted.push(place.clone());
        }
    }
    js_sort(&mut sorted);
    match found {
        CopySearch::Missing { missing } => BuiltWithEntry {
            whose: MISSING.to_string(),
            path: None,
            tool: format!("missing: {missing}"),
            packages: sha256_hex(""),
            places: sorted,
            helper: None,
            opened: false,
            why: Some(missing.clone()),
            open_conditions: None,
        },
        CopySearch::Found(copy) => {
            let packages = tool
                .built_with(Path::new(repo_dir), &sorted, copy, copy_places)
                .packages;
            let helper = helper_of(tool, repo_dir, copy, copy_places).map(|h| HelperEntry {
                key: h.key,
                source: h.source,
                built_by: h.built_by,
            });
            BuiltWithEntry {
                whose: copy.whose.clone(),
                path: Some(copy.path.clone()),
                tool: copy.version.clone(),
                packages: sha256_hex(&packages),
                places: sorted,
                helper,
                opened: cannot_open.is_none(),
                why: cannot_open.map(str::to_string),
                open_conditions: cannot_open
                    .and_then(|_| tool.open_conditions(Path::new(repo_dir), copy, copy_places)),
            }
        }
    }
}

/// `recordText`: the record as stored, its tools in the order of their names.
fn record_text(record: Vec<(String, BuiltWithEntry)>) -> String {
    let mut record = record;
    record.sort_by(|a, b| locale_compare(&a.0, &b.0));
    // Written by hand, so the names keep this order whatever map serde_json is built with.
    let parts: Vec<String> = record
        .into_iter()
        .map(|(name, entry)| {
            format!(
                "{}:{}",
                serde_json::to_string(&name).expect("a name is a string"),
                serde_json::to_string(&entry).expect("an entry is strings")
            )
        })
        .collect();
    format!("{{{}}}", parts.join(","))
}

/// Whether a tool the build could not open can be opened now, with the copy found now. One whose
/// `open` is slow is not opened: it can be when its helper is built by now, and is tried again when
/// what opening it rests on is not what the build recorded.
fn opens_now(
    tool: &dyn LanguageTool,
    repo_dir: &str,
    copy: &FoundCopy,
    places: &CopyPlaces,
    recorded_conditions: Option<&str>,
) -> bool {
    match tool.open_conditions(Path::new(repo_dir), copy, places) {
        None => matches!(
            tool.open(Path::new(repo_dir), copy, places),
            Opened::Tool(_)
        ),
        Some(now) => {
            recorded_conditions != Some(now.as_str())
                || helper_of(tool, repo_dir, copy, places).is_some_and(|helper| helper.built)
        }
    }
}

/// `stillBuiltWith`: whether a type-based layer whose built-with record is `recorded` would be built
/// with the same tools now: every tool it names is one the build has, and each finds the same copy,
/// at the same version, with the same packages and helper, as the record holds. A tool whose copy was
/// found and could not be opened is compared by that alone: true while it still cannot be, false once
/// it can, with `typescript_script` as the build is given it. A tool that opened and then failed is
/// compared as one that answered, so no check asks for the same failure again. False with no record,
/// with one that is not JSON, and with an earlier build's, which does not say whether a tool opened.
pub fn still_built_with(
    repo_dir: &str,
    recorded: Option<&str>,
    places: &CopyPlaces,
    typescript_script: Option<&str>,
) -> bool {
    let Some(recorded) = recorded else {
        return false;
    };
    let Ok(serde_json::Value::Object(record)) = serde_json::from_str::<serde_json::Value>(recorded)
    else {
        return false;
    };
    let python = python_tool_in(places, Some(Path::new(repo_dir))).tool;
    let with_script = typescript_script.map(TypeScriptCompiler::with_script);
    let typescript = with_script.as_ref().unwrap_or(&*TYPESCRIPT_COMPILER);
    let tools = language_tools(typescript, python);
    let text = |value: Option<&serde_json::Value>| -> Option<String> {
        value.and_then(|v| v.as_str()).map(str::to_string)
    };
    for (name, entry) in &record {
        let Some((tool, _)) = tools.iter().find(|(tool, _)| tool.name() == name) else {
            return false;
        };
        let Some(opened) = entry.get("opened").and_then(|v| v.as_bool()) else {
            return false;
        };
        let found = find_copy(tool.copy(), places);
        if !opened && text(entry.get("whose")).as_deref() != Some(MISSING) {
            let conditions = text(entry.get("openConditions"));
            if let CopySearch::Found(copy) = &found
                && opens_now(*tool, repo_dir, copy, places, conditions.as_deref())
            {
                return false;
            }
            continue;
        }
        let read_places: Vec<String> = entry
            .get("places")
            .and_then(|v| v.as_array())
            .map(|values| {
                values
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let now = built_with_entry(*tool, repo_dir, &read_places, &found, places, None);
        if Some(now.whose) != text(entry.get("whose"))
            || now.path != text(entry.get("path"))
            || Some(now.tool) != text(entry.get("tool"))
            || Some(now.packages) != text(entry.get("packages"))
        {
            return false;
        }
        let helper_now = serde_json::to_string(&now.helper).expect("a helper is strings");
        let helper_then =
            serde_json::to_string(entry.get("helper").unwrap_or(&serde_json::Value::Null))
                .expect("JSON is JSON");
        if helper_now != helper_then {
            return false;
        }
    }
    true
}

/// What a tool tells the build beside its answers.
struct Heard<'a> {
    notes: &'a mut Vec<(NoteKind, String)>,
    prefix: String,
    /// The scratch folders, whose paths no note shows.
    scratch: &'a ScratchFolders,
    places: Vec<String>,
    made: Vec<MadeNode>,
    accesses: Vec<AccessAnswer>,
    unanswered: HashSet<usize>,
}

impl Heard<'_> {
    fn push(&mut self, kind: NoteKind, text: &str) {
        let text = self.scratch.leave_out(text);
        self.notes.push((kind, format!("{}{text}", self.prefix)));
    }
}

impl ToolSink for Heard<'_> {
    fn note(&mut self, text: &str) {
        self.push(NoteKind::Actionable, text);
    }
    fn inform(&mut self, text: &str) {
        self.push(NoteKind::Informational, text);
    }
    fn read_from(&mut self, places: &[String]) {
        self.places.extend_from_slice(places);
    }
    fn made(&mut self, nodes: Vec<MadeNode>) {
        self.made.extend(nodes);
    }
    fn accessed(&mut self, answers: Vec<AccessAnswer>) {
        self.accesses = answers;
    }

    fn unanswered(&mut self, accesses: Vec<usize>) {
        self.unanswered = accesses.into_iter().collect();
    }
}

/// The message of a panic, as a thrown error's.
fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| payload.downcast_ref::<&str>().map(|s| s.to_string()))
        .unwrap_or_else(|| "the tool panicked".to_string())
}

/// A tool's answer with each node it names moved from its index in the tool's input to its row.
fn rowed(answer: ToolAnswer, row: &dyn Fn(usize) -> usize) -> ToolAnswer {
    let may = |may: Vec<MayEdgeGroup>| -> Vec<MayEdgeGroup> {
        may.into_iter()
            .map(|g| MayEdgeGroup {
                rule: g.rule,
                nodes: g.nodes.into_iter().map(row).collect(),
            })
            .collect()
    };
    match answer {
        ToolAnswer::Resolved { nodes, may: m } => ToolAnswer::Resolved {
            nodes: nodes.into_iter().map(row).collect(),
            may: may(m),
        },
        ToolAnswer::External { may: m } => ToolAnswer::External { may: may(m) },
        ToolAnswer::Unresolved { reason, may: m } => ToolAnswer::Unresolved {
            reason,
            may: may(m),
        },
        other => other,
    }
}

/// A node a tool added to a file, beside the parser's: `AddedNode`.
struct AddedNode {
    name: String,
    kind: String,
    start: u32,
    end: u32,
    signature: String,
}

/// `madeExtraction`: a file's extraction with the nodes its tool made: each renamed symbol takes
/// its new name and kind; each added node is a new symbol after the file's own.
fn make_nodes(
    extraction: &mut Extraction,
    renames: &HashMap<usize, (String, String)>,
    added: &[AddedNode],
) {
    for (i, s) in extraction.symbols.iter_mut().enumerate() {
        if let Some((name, kind)) = renames.get(&i) {
            s.qualified_name = name.clone();
            s.kind = kind.clone();
        }
    }
    let file = extraction.symbols.iter().position(|s| s.kind == FILE);
    for node in added {
        extraction.symbols.push(Symbol {
            kind: node.kind.clone(),
            qualified_name: node.name.clone(),
            signature: node.signature.clone(),
            doc: String::new(),
            start_line: i64::from(node.start),
            end_line: i64::from(node.end),
            exported: 0,
            parent: file,
            unnamed: None,
            owner: None,
            reach: None,
            lang: None,
            makes_objects: None,
            constructs: None,
            marked_test: None,
            body_hash: None,
            default_export: None,
            bases: None,
            fields: None,
            data: None,
            getter: None,
            on_type: None,
            sql_params: None,
            java: None,
        });
    }
}

/// Each plan with an extraction, by its index, with its first symbol's and first edge's rows in the
/// layer's lists: `layerRows`.
fn layer_rows(plans: &[FilePlan]) -> Vec<(usize, usize, usize)> {
    let mut out = Vec::new();
    let mut symbols = 0;
    let mut edges = 0;
    for (i, plan) in plans.iter().enumerate() {
        let Some(extraction) = &plan.extraction else {
            continue;
        };
        out.push((i, symbols, edges));
        symbols += extraction.symbols.len();
        edges += extraction.edges.len();
    }
    out
}

/// How many bytes of code the tool with the most to read reads of the commit planned, by the files
/// of its languages.
pub(crate) fn most_bytes_read(planned: &Planned) -> u64 {
    let mut read: HashMap<&str, u64> = HashMap::new();
    for plan in &planned.plans {
        if plan.extraction.is_some()
            && let Some(lang) = plan.lang.filter(|lang| has_tool(lang))
        {
            // Python's tool answers for Python alone, so its language stands for it.
            let tool = fixed_tool(lang).map_or(lang, |tool| tool.name());
            *read.entry(tool).or_default() += plan.entry.size;
        }
    }
    read.into_values().max().unwrap_or(0)
}

/// `toolEdges`: asks each language's tool about the calls of its files in the commit planned, and
/// writes the nodes the tools made into the plans' extractions. `places` are where the tools'
/// copies are found and their helpers kept.
pub(crate) fn tool_edges(
    repo_dir: &str,
    planned: &mut Planned,
    places: &CopyPlaces,
    typescript_script: Option<&str>,
) -> Result<ToolEdges, String> {
    let with_script = typescript_script.map(TypeScriptCompiler::with_script);
    let typescript = with_script.as_ref().unwrap_or(&*TYPESCRIPT_COMPILER);
    let table = linguist()?;
    let plans = &planned.plans;
    let mut present: Vec<&'static str> = Vec::new();
    for plan in plans {
        if let (Some(lang), Some(_)) = (plan.lang, &plan.extraction)
            && !present.contains(&lang)
        {
            present.push(lang);
        }
    }
    let mut notes: Vec<(NoteKind, String)> = Vec::new();
    // A settings format or a stylesheet holds no code: no call of it waits on a tool.
    let mut toolless: Vec<String> = present
        .iter()
        .filter(|lang| !has_tool(lang) && !holds_no_code(lang))
        .map(|lang| lang.to_string())
        .collect();
    js_sort(&mut toolless);
    if !toolless.is_empty() {
        notes.push((
            NoteKind::Informational,
            format!(
                "{}: no language tool{NAME_BASED_FALLBACK}",
                toolless.join(", ")
            ),
        ));
    }
    let mut answers: HashMap<usize, ToolAnswer> = HashMap::new();
    let mut languages: HashSet<&'static str> = HashSet::new();
    let mut accesses: HashMap<usize, FieldAccess> = HashMap::new();
    let mut built_with: Vec<(String, BuiltWithEntry)> = Vec::new();
    // The nodes the tools made: renames by plan and symbol index, and added nodes by file.
    let mut renames: HashMap<usize, HashMap<usize, (String, String)>> = HashMap::new();
    let mut added: HashMap<String, Vec<AddedNode>> = HashMap::new();
    let rows = layer_rows(plans);
    // As a file too large, one nested too deeply is given to no tool: tools walk syntax trees too.
    let too_deep: HashSet<&str> = plans
        .iter()
        .filter(|p| p.error.as_deref() == Some(TOO_DEEP))
        .map(|p| p.entry.path.as_str())
        .collect();
    let no_attributes = Attributes::default();
    let scratch = ScratchFolders::of(places);
    let python = python_tool_in(places, Some(Path::new(repo_dir)));
    for (tool, langs) in language_tools(typescript, python.tool) {
        if !langs.iter().any(|lang| present.contains(lang)) {
            continue;
        }
        let who = langs.join(", ");
        let name = tool.name().to_string();
        // Python has two tools: its notes say why this one was chosen, whether or not it ran.
        let is_python = langs.contains(&"python");
        let chosen = if is_python {
            format!("{name} ({})", python.why)
        } else {
            name.clone()
        };
        // The copy of the tool, in the one find order; the layer records whose it was.
        let found = find_copy(tool.copy(), places);
        let copy: FoundCopy = match &found {
            CopySearch::Missing { missing } => {
                notes.push((
                    NoteKind::Actionable,
                    format!("{who}: {chosen} cannot run ({missing}){NAME_BASED_FALLBACK}"),
                ));
                // A tool that is missing is recorded too: once a copy is found, the layer is stale.
                built_with.push((
                    name.clone(),
                    built_with_entry(tool, repo_dir, &[], &found, places, None),
                ));
                continue;
            }
            CopySearch::Found(copy) => copy.clone(),
        };
        if let Some(note) = &copy.note {
            notes.push((NoteKind::Actionable, format!("{who}: {name}: {note}")));
        }
        let opened = match tool.open(Path::new(repo_dir), &copy, places) {
            Opened::Tool(opened) => opened,
            Opened::Unavailable(why) => {
                let said = scratch.leave_out(&why);
                notes.push((
                    NoteKind::Actionable,
                    format!("{who}: {chosen} cannot run ({said}){NAME_BASED_FALLBACK}"),
                ));
                // Recorded with why: once it can be opened, the layer is stale.
                built_with.push((
                    name.clone(),
                    built_with_entry(tool, repo_dir, &[], &found, places, Some(&why)),
                ));
                continue;
            }
        };
        // Every file of the tool's languages at the commit, so the tool sees what an import names;
        // installed packages are not the repo's and are left to the tool.
        let tree = &planned.tree;
        let reader = RefCell::new(commit_reader(&places.env, repo_dir, tree));
        let read = |path: &str| reader.borrow_mut()(path).ok().flatten();
        let parsed: Vec<_> = tree
            .iter()
            .filter(|e| {
                e.size <= MAX_PARSE_BYTES
                    && left_out_rule(&e.path, &no_attributes) != Some("node_modules/")
            })
            .collect();
        // A file Linguist could put in one of the tool's languages by its name is read, and kept
        // when its text puts it there; so is one the build found by its text alone, for a tool that
        // can be given it.
        let names: HashSet<&str> = langs
            .iter()
            .flat_map(|lang| {
                LANGUAGES
                    .iter()
                    .filter(move |m| m.name == *lang)
                    .flat_map(|m| m.linguist.iter().copied())
            })
            .collect();
        let by_text: HashSet<&str> = plans
            .iter()
            .filter(|p| tool.reads_unnamed() && p.extraction.is_some())
            .filter(|p| p.lang.is_some_and(|lang| langs.contains(&lang)))
            .map(|p| p.entry.path.as_str())
            .collect();
        let entries: Vec<_> = parsed
            .iter()
            .filter(|e| {
                !tool.reads(&e.path)
                    && (by_text.contains(e.path.as_str())
                        || file_languages(table, &e.path, None, &planned.attributes.of(&e.path))
                            .iter()
                            .any(|name| names.contains(name.as_str())))
            })
            .collect();
        // The other files the tool reads, such as its settings files, beside the project's.
        let extra: Vec<_> = parsed
            .iter()
            .filter(|e| tool.reads(&e.path) && !planned.configs.iter().any(|(p, _)| *p == e.path))
            .collect();
        let blobs: Vec<&str> = entries
            .iter()
            .chain(extra.iter())
            .map(|e| e.blob.as_str())
            .collect();
        let texts = crate::git_source::read_blobs(&places.env, repo_dir, &blobs)?;
        let mut files: Vec<(String, String)> = Vec::new();
        for e in &entries {
            let Some(text) = texts.get(&e.blob) else {
                continue;
            };
            let mut ask = || text.clone();
            let languages = file_languages(
                table,
                &e.path,
                Some(&mut ask),
                &planned.attributes.of(&e.path),
            );
            if !too_deep.contains(e.path.as_str())
                && module_of_languages(&e.path, &languages)
                    .is_some_and(|lang| langs.contains(&lang))
                && !files.iter().any(|(p, _)| *p == e.path)
            {
                files.push((e.path.clone(), text.clone()));
            }
        }
        // The files of the tool's languages it is not given, as no parser reads them either.
        let left_out = || -> Result<Vec<(String, String)>, String> {
            let entries: Vec<_> = tree
                .iter()
                .filter(|e| e.size > MAX_PARSE_BYTES || too_deep.contains(e.path.as_str()))
                .filter(|e| left_out_rule(&e.path, &no_attributes) != Some("node_modules/"))
                .filter(|e| {
                    let languages =
                        file_languages(table, &e.path, None, &planned.attributes.of(&e.path));
                    languages.iter().any(|name| names.contains(name.as_str()))
                })
                .collect();
            let blobs: Vec<&str> = entries.iter().map(|e| e.blob.as_str()).collect();
            let texts = crate::git_source::read_blobs(&places.env, repo_dir, &blobs)?;
            Ok(entries
                .iter()
                .filter_map(|e| Some((e.path.clone(), texts.get(&e.blob)?.clone())))
                .collect())
        };
        let mut configs = planned.configs.clone();
        for e in &extra {
            if let Some(text) = texts.get(&e.blob) {
                match configs.iter_mut().find(|(p, _)| *p == e.path) {
                    Some(config) => config.1 = text.clone(),
                    None => configs.push((e.path.clone(), text.clone())),
                }
            }
        }
        let mut nodes: Vec<ToolNode> = Vec::new();
        let mut node_rows: Vec<usize> = Vec::new();
        let mut node_refs: Vec<(usize, usize)> = Vec::new();
        let mut calls: Vec<ToolCall> = Vec::new();
        let mut call_rows: Vec<usize> = Vec::new();
        let mut fields: Vec<ToolField> = Vec::new();
        let mut field_rows: Vec<usize> = Vec::new();
        let mut field_accesses: Vec<ToolCall> = Vec::new();
        let mut access_rows: Vec<(usize, &str)> = Vec::new();
        for &(index, symbol_offset, edge_offset) in &rows {
            let plan = &plans[index];
            let Some(extraction) = &plan.extraction else {
                continue;
            };
            if !plan.lang.is_some_and(|lang| langs.contains(&lang)) {
                continue;
            }
            let file = &plan.entry.path;
            for (i, s) in extraction.symbols.iter().enumerate() {
                if s.kind == FIELD {
                    let holder = s
                        .qualified_name
                        .rfind('.')
                        .map_or("", |at| &s.qualified_name[..at]);
                    fields.push(ToolField {
                        path: file.clone(),
                        holder: holder.to_string(),
                        name: own_name(&s.qualified_name).to_string(),
                        start: s.start_line as u32,
                        end: s.end_line as u32,
                    });
                    field_rows.push(symbol_offset + i);
                }
                if !is_tool_node(s) {
                    continue;
                }
                nodes.push(ToolNode {
                    path: file.clone(),
                    name: own_name(&s.qualified_name).to_string(),
                    start: s.start_line as u32,
                    end: s.end_line as u32,
                });
                node_rows.push(symbol_offset + i);
                node_refs.push((index, i));
            }
            for (i, edge) in extraction.edges.iter().enumerate() {
                let Some(pos) = edge.pos else {
                    continue;
                };
                if FIELD_EDGES.contains(&edge.kind.as_str())
                    || edge.kind == TYPE_USE && edge.target.is_none()
                {
                    field_accesses.push(ToolCall {
                        path: file.clone(),
                        pos: pos as u32,
                        name: edge.dst_name.clone(),
                        in_macro: false,
                        read: edge.kind == FIELD_EDGES[0] && edge.no_value.is_none(),
                    });
                    access_rows.push((edge_offset + i, &edge.kind));
                }
                let read = reads_member(file, edge) || is_go_checked(edge);
                if edge.call != Some(1) && !read {
                    continue;
                }
                calls.push(ToolCall {
                    path: file.clone(),
                    pos: pos as u32,
                    // A call of a loaded name is asked about by the name the code writes.
                    name: edge.local.as_ref().unwrap_or(&edge.dst_name).clone(),
                    in_macro: edge.in_macro == Some(1),
                    read,
                });
                call_rows.push(edge_offset + i);
            }
        }
        let input = ToolInput {
            files,
            configs,
            read: &read,
            nodes,
            calls,
            fields: Some(fields),
            accesses: Some(field_accesses),
        };
        let mut heard = Heard {
            notes: &mut notes,
            prefix: format!("{who}: {name}: "),
            scratch: &scratch,
            places: Vec::new(),
            made: Vec::new(),
            accesses: Vec::new(),
            unanswered: HashSet::new(),
        };
        let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            opened.answer_beside(&input, &left_out, &mut heard)
        }))
        .unwrap_or_else(|payload| Err(panic_message(payload.as_ref())));
        let Heard {
            places: read_places,
            made,
            accesses: access_answers,
            unanswered,
            ..
        } = heard;
        // A tool that learned it cannot run only once asked is recorded as one that did not open.
        let cannot_open = match &run {
            Ok(Answered::Unavailable(why)) => Some(why.as_str()),
            _ => None,
        };
        built_with.push((
            name.clone(),
            built_with_entry(tool, repo_dir, &read_places, &found, places, cannot_open),
        ));
        // The nodes a tool made are kept even when its answer then fails, as the build's callback keeps them.
        for node in made {
            match node {
                MadeNode::Renamed { node, name, kind } => {
                    let (plan, symbol) = node_refs[node];
                    renames
                        .entry(plan)
                        .or_default()
                        .insert(symbol, (name, kind));
                }
                MadeNode::Added {
                    path,
                    name,
                    kind,
                    start,
                    end,
                    signature,
                } => added.entry(path).or_default().push(AddedNode {
                    name,
                    kind,
                    start,
                    end,
                    signature,
                }),
            }
        }
        let answered = match run {
            Err(message) => {
                notes.push((
                    NoteKind::Actionable,
                    format!(
                        "{who}: {chosen} failed ({}){NAME_BASED_FALLBACK}",
                        cut(&scratch.leave_out(&message), MAX_ERROR_CHARS)
                    ),
                ));
                continue;
            }
            Ok(Answered::Unavailable(why)) => {
                let why = scratch.leave_out(&why);
                notes.push((
                    NoteKind::Actionable,
                    format!("{who}: {chosen} cannot run ({why}){NAME_BASED_FALLBACK}"),
                ));
                continue;
            }
            Ok(Answered::Answers(answered)) => answered,
        };
        languages.extend(langs.iter().copied());
        // Once Python's tool has answered, its note says whose copy ran, where, and why it was chosen.
        if is_python {
            notes.push((
                NoteKind::Informational,
                format!(
                    "{who}: {} {name} {} at {} ({}), so type-based resolution",
                    whose_copy(&copy.whose),
                    copy.version
                        .strip_prefix(&format!("{} ", name.to_lowercase()))
                        .unwrap_or(&copy.version),
                    copy.path,
                    python.why
                ),
            ));
        }
        let node_row = |n: usize| node_rows[n];
        for (i, answer) in answered.into_iter().enumerate() {
            // A name in a macro's input its tool has no answer for is left to name-based resolution.
            if answer == ToolAnswer::Unanswered {
                continue;
            }
            if let Some(&row) = call_rows.get(i) {
                answers.insert(row, rowed(answer, &node_row));
            }
        }
        for (i, answer) in access_answers.into_iter().enumerate() {
            if let Some(&(row, kind)) = access_rows.get(i).filter(|_| !unanswered.contains(&i)) {
                // javac is given no library, so what it cannot tell is left to name-based resolution,
                // and so is `Outer.Inner`, written as a field's read is, when it names a type. Python's
                // tools answer for the methods read alone, and leave the rest to it. go/types names no
                // field in a file it does not check, and rust-analyzer none in a file it does not load
                // nor in code it finds an error in. Only Java's tool is asked for a use of a type.
                let named = if kind == TYPE_USE {
                    &answer.accessors
                } else {
                    &answer.fields
                };
                let by_name = kind == TYPE_USE
                    || ["java", "python", "go", "rust"]
                        .iter()
                        .any(|l| langs.contains(l));
                if named.is_empty() && answer.methods.is_empty() && !answer.outside && by_name {
                    continue;
                }
                accesses.insert(
                    row,
                    FieldAccess {
                        fields: answer.fields.iter().map(|f| field_rows[*f]).collect(),
                        accessors: answer.accessors.iter().map(|n| node_rows[*n]).collect(),
                        methods: answer.methods.iter().map(|n| node_rows[*n]).collect(),
                        outside: answer.outside,
                    },
                );
            }
        }
    }
    let texts = |kind: Option<NoteKind>| -> Vec<String> {
        notes
            .iter()
            .filter(|(k, _)| kind.is_none_or(|kind| *k == kind))
            .map(|(_, text)| text.clone())
            .collect()
    };
    let mut edges = ToolEdges {
        answered: languages,
        answers,
        accesses,
        note: crate::database::layer_note_column(&texts(None)),
        actionable_note: crate::database::layer_note_column(&texts(Some(NoteKind::Actionable))),
        built_with: Some(record_text(built_with)),
    };
    if renames.is_empty() && added.is_empty() {
        return Ok(edges);
    }
    // Each added node follows its file's own symbols, so a later file's symbols move down by the
    // nodes added before them.
    let mut moves: Vec<(usize, usize)> = Vec::new();
    let mut by = 0;
    for &(index, symbol_offset, _) in &rows {
        moves.push((symbol_offset, by));
        let plan = &mut planned.plans[index];
        let mine = added.remove(&plan.entry.path).unwrap_or_default();
        let renamed = renames.remove(&index);
        if mine.is_empty() && renamed.is_none() {
            continue;
        }
        if let Some(extraction) = &mut plan.extraction {
            make_nodes(extraction, &renamed.unwrap_or_default(), &mine);
        }
        by += mine.len();
    }
    let row = |old: usize| -> usize {
        old + moves
            .iter()
            .rev()
            .find(|(from, _)| *from <= old)
            .map_or(0, |(_, by)| *by)
    };
    edges.answers = edges
        .answers
        .into_iter()
        .map(|(edge, answer)| (edge, rowed(answer, &row)))
        .collect();
    edges.accesses = edges
        .accesses
        .into_iter()
        .map(|(edge, access)| {
            (
                edge,
                FieldAccess {
                    fields: access.fields.into_iter().map(row).collect(),
                    accessors: access.accessors.into_iter().map(row).collect(),
                    methods: access.methods.into_iter().map(row).collect(),
                    outside: access.outside,
                },
            )
        })
        .collect();
    Ok(edges)
}

/// Whose copy of a tool ran, as a note words it: the one a setting names, the user's own, or the
/// program's own copy.
fn whose_copy(whose: &str) -> String {
    match whose {
        "setting" => "the configured".to_string(),
        "user" => "the user's own".to_string(),
        program => format!("{program}'s"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use code_graph_tools::pyrefly::PYREFLY_TOOL;

    #[test]
    fn each_tool_answers_for_its_languages_in_the_registry_s_order() {
        let tools: Vec<(String, Vec<&str>)> = language_tools(&TYPESCRIPT_COMPILER, &*PYREFLY_TOOL)
            .into_iter()
            .map(|(tool, langs)| (tool.name().to_string(), langs))
            .collect();
        assert_eq!(
            tools,
            [
                (
                    "the TypeScript compiler".to_string(),
                    vec!["typescript", "tsx", "javascript"]
                ),
                ("Pyrefly".to_string(), vec!["python"]),
                ("Go's type checker (go/types)".to_string(), vec!["go"]),
                ("javac".to_string(), vec!["java"]),
                ("clangd".to_string(), vec!["c", "cpp"]),
                ("rust-analyzer".to_string(), vec!["rust"]),
            ]
        );
        assert!(!has_tool("bash"));
    }

    #[test]
    fn the_record_lists_its_tools_by_name_and_a_missing_copy_as_missing() {
        let missing = CopySearch::Missing {
            missing: "no `go`".to_string(),
        };
        let places = CopyPlaces::default();
        let entry = |places_read: &[String]| {
            built_with_entry(&*GO_TYPE_CHECKER, ".", places_read, &missing, &places, None)
        };
        let text = record_text(vec![
            ("javac".to_string(), entry(&[])),
            (
                "clangd".to_string(),
                entry(&["b".to_string(), "a".to_string(), "b".to_string()]),
            ),
        ]);
        let empty = sha256_hex("");
        assert_eq!(
            text,
            format!(
                r#"{{"clangd":{{"whose":"missing","path":null,"tool":"missing: no `go`","packages":"{empty}","places":["a","b"],"opened":false,"why":"no `go`"}},"javac":{{"whose":"missing","path":null,"tool":"missing: no `go`","packages":"{empty}","places":[],"opened":false,"why":"no `go`"}}}}"#
            )
        );
        assert_eq!(record_text(Vec::new()), "{}");
    }

    #[test]
    fn a_layer_is_still_built_with_its_tools_only_when_each_finds_the_same_copy() {
        let places = CopyPlaces::default();
        assert!(!still_built_with(".", None, &places, None));
        assert!(!still_built_with(".", Some("not json"), &places, None));
        assert!(still_built_with(".", Some("{}"), &places, None));
        let unknown = r#"{"a tool no language has":{"whose":"missing","path":null,"tool":"x","packages":"","places":[],"opened":true}}"#;
        assert!(!still_built_with(".", Some(unknown), &places, None));
        let missing = CopySearch::Missing {
            missing: "no `go`".to_string(),
        };
        let then = record_text(vec![(
            GO_TYPE_CHECKER.name().to_string(),
            built_with_entry(&*GO_TYPE_CHECKER, ".", &[], &missing, &places, None),
        )]);
        let now = find_copy(GO_TYPE_CHECKER.copy(), &places);
        assert_eq!(
            still_built_with(".", Some(&then), &places, None),
            matches!(now, CopySearch::Missing { missing: ref m } if m == "no `go`")
        );
    }

    /// A TypeScript repo with one commit, and places whose tools folder holds a compiler and
    /// whose search path is an empty folder, in a new folder of `name`.
    struct Shop {
        top: std::path::PathBuf,
        repo_dir: String,
        places: CopyPlaces,
        commit: String,
    }

    impl Shop {
        fn new(name: &str) -> Shop {
            let top = std::env::temp_dir().join(format!(
                "code-graph-cannot-open-{name}-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&top);
            let repo = top.join("repo");
            let bin = top.join("bin");
            let state_dir = top.join("state").to_string_lossy().into_owned();
            for dir in [&repo, &bin] {
                std::fs::create_dir_all(dir).unwrap();
            }
            let git = |args: &[&str]| {
                let output = std::process::Command::new("git")
                    .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
                    .args(args)
                    .current_dir(&repo)
                    .output()
                    .unwrap();
                assert!(output.status.success(), "git {args:?}: {output:?}");
                String::from_utf8_lossy(&output.stdout).trim().to_string()
            };
            std::fs::write(repo.join("a.ts"), "export function f() {\n  return 1;\n}\n").unwrap();
            git(&["init", "-q", "-b", "main"]);
            git(&["add", "-A"]);
            git(&["commit", "-q", "--no-gpg-sign", "-m", "first"]);
            let copy =
                Path::new(&code_graph_tools::tool_folder(&state_dir, "typescript")).to_path_buf();
            for file in code_graph_tools::typescript::COMPILER_HOLDS {
                std::fs::create_dir_all(copy.join(file).parent().unwrap()).unwrap();
                std::fs::write(copy.join(file), "").unwrap();
            }
            let version = code_graph_tools::typescript::TYPESCRIPT_VERSION;
            std::fs::write(
                copy.join("package.json"),
                format!(r#"{{"version":"{version}"}}"#),
            )
            .unwrap();
            Shop {
                commit: git(&["rev-parse", "HEAD"]),
                repo_dir: repo.to_string_lossy().into_owned(),
                places: CopyPlaces {
                    search_path: bin.to_string_lossy().into_owned(),
                    state_dir,
                    ..CopyPlaces::default()
                },
                top,
            }
        }

        /// The built-with record of a build given this process script.
        fn built_with(&self, script: Option<&str>) -> String {
            let mut db = crate::database::open_graph(&self.top.join("graph.db")).unwrap();
            let options = crate::layer::BuildOptions {
                force: true,
                strategy: Some("type-based".to_string()),
                places: Some(self.places.clone()),
                typescript_script: script.map(str::to_string),
                ..Default::default()
            };
            crate::layer::build_layer(&mut db, &self.repo_dir, &self.commit, "base", &options)
                .unwrap()
                .built_with
                .unwrap()
        }

        fn still(&self, record: &str, script: Option<&str>) -> bool {
            still_built_with(&self.repo_dir, Some(record), &self.places, script)
        }

        /// Where the process script goes; no file is there until `add_script`.
        fn script_path(&self) -> String {
            self.top.join("process.js").to_string_lossy().into_owned()
        }

        /// Writes the process script and answers its path.
        fn add_script(&self) -> String {
            let script = self.script_path();
            std::fs::write(&script, "").unwrap();
            script
        }

        /// Puts a JS runtime on the search path that fails whatever it is asked to run.
        #[cfg(unix)]
        fn add_failing_runtime(&self) {
            use std::os::unix::fs::PermissionsExt;
            let node = self.top.join("bin").join("node");
            std::fs::write(&node, "#!/bin/sh\nexit 1\n").unwrap();
            std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    impl Drop for Shop {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.top);
        }
    }

    fn entry_of(record: &str) -> serde_json::Value {
        let record: serde_json::Value = serde_json::from_str(record).unwrap();
        record[TYPESCRIPT_COMPILER.name()].clone()
    }

    #[cfg(unix)]
    #[test]
    fn a_layer_built_with_no_process_script_is_stale_once_the_compiler_opens_with_one() {
        let shop = Shop::new("script");
        let script = shop.add_script();
        shop.add_failing_runtime();
        let record = shop.built_with(None);
        assert_eq!(entry_of(&record)["opened"], false);
        assert_eq!(
            entry_of(&record)["why"],
            "the TypeScript compiler's process script is not set"
        );
        assert!(shop.still(&record, None));
        assert!(shop.still(&record, None));
        assert!(!shop.still(&record, Some(&script)));
    }

    #[cfg(unix)]
    #[test]
    fn a_tool_that_cannot_open_for_another_reason_now_is_still_what_the_layer_was_built_with() {
        let shop = Shop::new("reason");
        let script = shop.add_script();
        let record = shop.built_with(None);
        // With the script there, what lacks is the runtime.
        assert!(shop.still(&record, Some(&script)));
        shop.add_failing_runtime();
        assert!(!shop.still(&record, Some(&script)));
    }

    #[cfg(unix)]
    #[test]
    fn a_tool_that_opened_and_failed_while_answering_is_not_tried_again() {
        let shop = Shop::new("failed");
        let script = shop.add_script();
        shop.add_failing_runtime();
        let record = shop.built_with(Some(&script));
        assert_eq!(entry_of(&record)["opened"], true);
        assert!(shop.still(&record, Some(&script)));
        assert!(shop.still(&record, Some(&script)));
    }

    #[cfg(unix)]
    #[test]
    fn a_layer_built_with_a_script_path_that_holds_no_file_is_stale_once_the_file_is_there() {
        let shop = Shop::new("no-file");
        shop.add_failing_runtime();
        let script = shop.script_path();
        let record = shop.built_with(Some(&script));
        assert_eq!(entry_of(&record)["opened"], false);
        assert_eq!(
            entry_of(&record)["why"],
            format!("the TypeScript compiler's process script is not a file: {script}")
        );
        assert!(shop.still(&record, Some(&script)));
        assert!(shop.still(&record, Some(&script)));
        shop.add_script();
        assert!(!shop.still(&record, Some(&script)));
    }

    /// A folder of a test's own in which a state folder can hold scratch folders: in the system's
    /// temporary folder when that is the user's alone, else in the user's cache folder.
    #[cfg(unix)]
    fn private_folder(name: &str) -> std::path::PathBuf {
        let named = std::env::var_os("XDG_CACHE_HOME").map(Into::into);
        let cache = std::env::home_dir().map(|home| home.join(".cache"));
        let folder = [Some(std::env::temp_dir()), named, cache]
            .into_iter()
            .flatten()
            .filter_map(|base| std::path::absolute(base).ok())
            .map(|base| base.join(format!("code-graph-{name}-{}", std::process::id())))
            .find(|folder| {
                let _ = std::fs::remove_dir_all(folder);
                let places = CopyPlaces {
                    state_dir: folder.to_string_lossy().into_owned(),
                    ..CopyPlaces::default()
                };
                code_graph_tools::scratch::ScratchPlace::open(&places, None).is_ok()
            })
            .expect("a folder that no other user can write to");
        folder.canonicalize().unwrap()
    }

    /// A Java repo with one commit, and a stand-in `java` on the search path that answers no call
    /// and records what each start of it runs.
    #[cfg(unix)]
    struct JavaShop {
        top: std::path::PathBuf,
        /// Where its state folders go.
        private: std::path::PathBuf,
        repo_dir: String,
        commit: String,
    }

    #[cfg(unix)]
    impl JavaShop {
        fn new(name: &str) -> JavaShop {
            let top =
                std::env::temp_dir().join(format!("code-graph-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&top);
            let repo = top.join("repo");
            let bin = top.join("bin");
            for dir in [&repo, &bin] {
                std::fs::create_dir_all(dir).unwrap();
            }
            let git = |args: &[&str]| {
                let output = std::process::Command::new("git")
                    .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
                    .args(args)
                    .current_dir(&repo)
                    .output()
                    .unwrap();
                assert!(output.status.success(), "git {args:?}: {output:?}");
                String::from_utf8_lossy(&output.stdout).trim().to_string()
            };
            let source = "class A {\n  int f() { return g(); }\n  int g() { return 1; }\n}\n";
            std::fs::write(repo.join("A.java"), source).unwrap();
            git(&["init", "-q", "-b", "main"]);
            git(&["add", "-A"]);
            git(&["commit", "-q", "--no-gpg-sign", "-m", "first"]);
            let java = format!(
                "#!/bin/sh\necho \"$1\" >> '{}'\n[ \"$1\" = -version ] && {{ echo 'openjdk version \"27\"' >&2; exit 0; }}\necho '{{\"java\":\"27\",\"errors\":0,\"firstErrors\":[],\"calls\":[]}}'\n",
                top.join("starts").display()
            );
            std::fs::write(bin.join("java"), java).unwrap();
            set_mode(&bin.join("java"), 0o755);
            JavaShop {
                commit: git(&["rev-parse", "HEAD"]),
                repo_dir: repo.to_string_lossy().into_owned(),
                private: private_folder(&format!("{name}-state")),
                top,
            }
        }

        fn places(&self, state_dir: &Path) -> CopyPlaces {
            CopyPlaces {
                search_path: format!("{}:/usr/bin:/bin", self.top.join("bin").display()),
                state_dir: state_dir.to_string_lossy().into_owned(),
                ..CopyPlaces::default()
            }
        }

        fn build(&self, state_dir: &Path) -> crate::layer::BuildStats {
            let mut db = crate::database::open_graph(&self.top.join("graph.db")).unwrap();
            let options = crate::layer::BuildOptions {
                force: true,
                strategy: Some("type-based".to_string()),
                places: Some(self.places(state_dir)),
                ..Default::default()
            };
            crate::layer::build_layer(&mut db, &self.repo_dir, &self.commit, "base", &options)
                .unwrap()
        }

        /// How often javac's adapter was started, not the version question.
        fn adapter_starts(&self) -> usize {
            let starts = std::fs::read_to_string(self.top.join("starts")).unwrap();
            starts.lines().filter(|line| *line != "-version").count()
        }

        /// Asserts a build with this state folder starts no javac, resolves by name and says why,
        /// and is not current once `mend` has put the folder right.
        fn expect_name_based(&self, state_dir: &Path, why: &str, mend: impl Fn()) {
            let built = self.build(state_dir);
            assert_eq!(self.adapter_starts(), 0, "javac was started");
            let note = built.actionable_note.unwrap();
            assert!(note.contains("javac cannot run ("), "{note}");
            assert!(note.contains(why), "{note}");
            assert!(note.contains(&*state_dir.to_string_lossy()), "{note}");
            assert!(note.contains(NAME_BASED_FALLBACK), "{note}");
            assert!(
                built.calls.resolved > 0,
                "the call was not resolved by name"
            );
            let record = built.built_with.unwrap();
            let entry: serde_json::Value = serde_json::from_str(&record).unwrap();
            assert_eq!(entry["javac"]["opened"], false);
            let still =
                || still_built_with(&self.repo_dir, Some(&record), &self.places(state_dir), None);
            assert!(still());
            mend();
            assert!(!still());
            let entry: serde_json::Value =
                serde_json::from_str(&self.build(state_dir).built_with.unwrap()).unwrap();
            assert_eq!(entry["javac"]["opened"], true);
            assert_eq!(self.adapter_starts(), 1);
        }
    }

    #[cfg(unix)]
    impl Drop for JavaShop {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.private);
            let _ = std::fs::remove_dir_all(&self.top);
        }
    }

    #[cfg(unix)]
    fn set_mode(path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn no_tool_starts_in_a_state_folder_another_user_can_write_to_or_in_one_below() {
        for (name, below) in [("state-shared", ""), ("state-below", "deep/state")] {
            let shop = JavaShop::new(name);
            let shared = shop.private.join("shared");
            std::fs::create_dir(&shared).unwrap();
            set_mode(&shared, 0o1777);
            let state = shared
                .join(below)
                .components()
                .collect::<std::path::PathBuf>();
            let why = format!("{} can be written to by every user", shared.display());
            shop.expect_name_based(&state, &why, || set_mode(&shared, 0o700));
        }
    }

    #[cfg(unix)]
    #[test]
    fn no_tool_starts_in_a_state_folder_that_cannot_be_written() {
        let shop = JavaShop::new("state-read-only");
        let state = shop.private.join("file").join("state");
        std::fs::write(shop.private.join("file"), "").unwrap();
        shop.expect_name_based(&state, "no scratch folder can be made in", || {
            std::fs::remove_file(shop.private.join("file")).unwrap();
        });
    }

    #[cfg(unix)]
    #[test]
    fn no_tool_starts_in_a_state_folder_inside_the_repo() {
        let shop = JavaShop::new("state-in-repo");
        let state = Path::new(&shop.repo_dir).join("state");
        let elsewhere = shop.private.join("elsewhere");
        shop.expect_name_based(&state, "is inside the repo being indexed", || {
            std::fs::create_dir(&elsewhere).unwrap();
            std::os::unix::fs::symlink(&elsewhere, &state).unwrap();
        });
    }

    /// Go or Python code, and the stand-in for its tool, which records what each start runs.
    #[cfg(unix)]
    struct ToolchainCase {
        file: &'static str,
        tool: &'static dyn LanguageTool,
        program: &'static str,
        /// What its version command prints.
        version: &'static str,
        /// The start that finds the tool's copy, in the program's own folder.
        finds: &'static str,
    }

    #[cfg(unix)]
    #[test]
    fn with_the_state_folder_inside_the_repo_nothing_of_a_toolchain_is_asked_after_its_copy_is_found()
     {
        use code_graph_tools::ty::TY_TOOL;
        let cases = [
            ToolchainCase {
                file: "a.go",
                tool: &*GO_TYPE_CHECKER,
                program: "go",
                version: "go version go1.27.5 linux/amd64",
                finds: "go version",
            },
            ToolchainCase {
                file: "a.py",
                tool: &*PYREFLY_TOOL,
                program: "pyrefly",
                version: "pyrefly 1.5.3",
                finds: "pyrefly --version",
            },
            ToolchainCase {
                file: "a.py",
                tool: &*TY_TOOL,
                program: "ty",
                version: "ty 1.5.0",
                finds: "ty --version",
            },
        ];
        for case in cases {
            let name = case.program;
            let private = private_folder(&format!("toolchain-{name}"));
            let repo = private.join("repo");
            let bin = private.join("bin");
            std::fs::create_dir_all(&repo).unwrap();
            std::fs::create_dir(&bin).unwrap();
            std::fs::write(repo.join(case.file), "").unwrap();
            let log = private.join("starts");
            let script = format!(
                "#!/bin/sh\necho \"{name} $*\" >> '{}'\necho '{}'\n",
                log.display(),
                case.version
            );
            std::fs::write(bin.join(name), script).unwrap();
            set_mode(&bin.join(name), 0o755);
            let starts = || {
                let text = std::fs::read_to_string(&log).unwrap_or_default();
                let _ = std::fs::remove_file(&log);
                text.lines().map(str::to_string).collect::<Vec<_>>()
            };
            let repo_dir = repo.to_string_lossy().into_owned();
            let places_in = |state: &Path| CopyPlaces {
                search_path: format!("{}:/usr/bin:/bin", bin.display()),
                state_dir: state.to_string_lossy().into_owned(),
                ..CopyPlaces::default()
            };
            let inside = places_in(&repo.join("state"));
            let found = find_copy(case.tool.copy(), &inside);
            assert_eq!(starts(), [case.finds]);
            let CopySearch::Found(copy) = &found else {
                panic!("{name} was not found");
            };
            let Opened::Unavailable(why) = case.tool.open(&repo, copy, &inside) else {
                panic!("{name} was opened");
            };
            assert!(why.contains("is inside the repo being indexed"), "{why}");
            let refused = built_with_entry(case.tool, &repo_dir, &[], &found, &inside, Some(&why));
            assert_eq!(refused.why.as_deref(), Some(why.as_str()));
            assert!(!opens_now(
                case.tool,
                &repo_dir,
                copy,
                &inside,
                refused.open_conditions.as_deref()
            ));
            // A layer built before the state folder was there is compared with the same refusal.
            let asked = case.tool.built_with(&repo, &[], copy, &inside);
            assert_eq!(asked.packages, why);
            built_with_entry(case.tool, &repo_dir, &[], &found, &inside, None);
            assert_eq!(starts(), Vec::<String>::new(), "{name}");
            // Outside the repo, the toolchain is asked.
            let outside = places_in(&private.join("state"));
            built_with_entry(case.tool, &repo_dir, &[], &found, &outside, None);
            assert!(!starts().is_empty(), "{name}");
            std::fs::remove_dir_all(&private).unwrap();
        }
    }

    #[test]
    fn a_node_s_own_name_is_the_last_part() {
        assert_eq!(own_name("a.B.run"), "run");
        assert_eq!(own_name("run"), "run");
    }
}
