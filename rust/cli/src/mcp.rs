//! The code graph's MCP server over stdio.
//! One repo's graph, read fresh on each call, served as read-only tools; a fixable failure is an
//! isError answer that names the fix. The one tool that writes is `code_graph_diff`, and only this:
//! in the folder of the repo's graph file (`repo::graph_file`), diff layers in graph.db, which the diff's cleanup rule drops, and parse
//! rows it never drops, so graph.db grows with each new snapshot; the folder, graph.db and its WAL
//! files when missing, an older schema upgraded unless a host uses the file; `.gitignore` when
//! missing. For an index or working-folder side, a temp copy of the index removed after the run, and objects in `.git/objects`
//! that no ref names and `git gc` prunes; with type-based resolution, language tools' scratch folders
//! in code-graph's own state folder, removed after, and on a Go repo the Go helper, rebuilt in code-graph's tools folder when its key
//! changes (Go version, its source, build flags, machine type), other builds of it removed, with
//! `go build` writing the user's GOCACHE. It never writes the index, branches, tags, HEAD, stash or
//! working files (docs/CODE_GRAPH.md, Consumers).
//! The JSON-RPC is written by hand, not with rmcp: rmcp writes a
//! response's keys as `jsonrpc, id, result` and a tool's in its own struct order, and the answers
//! here must be the TypeScript server's text, `{"result":…,"jsonrpc":"2.0","id":…}`, key for key.
use crate::build_setup::strategy_of;
use crate::commands::{self, Fail, value};
use crate::concept_list;
use crate::diff::{DIFF_FORMS, DiffForm, Revision, diff_form, diff_json};
use crate::old_names::with_new_names;
use crate::repo::{self, GraphRead, OnDamage, Source};
use crate::version;
use code_graph_build::git_source::resolve_commit;
use code_graph_read::GraphCache;
use code_graph_read::{
    self as read, AreaEdgesOptions, ConceptPageOptions, DeadCodeOptions, DuplicatesOptions,
    GraphError, ImpactOptions, LookupError, UnresolvedOptions, answer_cap, area_edges, area_list,
    dead_code, duplicates, js_json, text as lines, unresolved,
};
use code_graph_tools::ProcessEnv;
use code_graph_tools::running::{self, ToolRun};
use serde_json::{Map, Value, json};
use std::io::{BufRead, BufReader, Write};
use std::sync::mpsc::channel;
use std::sync::{Arc, LazyLock, Mutex};

/// The server's name: the package's.
pub const SERVER_NAME: &str = "code-graph";

/// The protocol versions the TypeScript SDK speaks, newest first: an `initialize` asking for
/// another is answered with the newest.
const PROTOCOL_VERSIONS: [&str; 5] = [
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];

/// The answer to a diff that ran, or waited, when the client closed the server's input.
const DIFF_STOPPED: &str = "the diff was stopped, as the client closed the server's standard input; keep it open until the answer is read";

/// The tools' groups in the order they are listed.
const TOOL_GROUPS: [&str; 3] = ["planning", "coding", "debugging-review"];

/// Each tool, in the order they are listed: name, group, its
/// description with its group lead's pointer, and its input schema. tests/unit/native compares this
/// file with `TOOLS`, so the two cannot drift.
const TOOLS_JSON: &str = include_str!("tools.json");

/// A tool: its declaration from tools.json.
pub struct Tool {
    pub name: String,
    title: String,
    group: String,
    description: String,
    input_schema: Value,
    /// tools.json's `annotations`, when the tool overrides `READ_ONLY_ANNOTATIONS`.
    annotations: Option<Value>,
}

/// The MCP hints of a tool that only reads: every tool's unless tools.json gives its own.
fn read_only_annotations() -> Value {
    json!({ "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false })
}

impl Tool {
    /// The hints `tools/list` gives the tool: its own from tools.json, or the read-only set.
    fn annotations(&self) -> Value {
        self.annotations
            .clone()
            .unwrap_or_else(read_only_annotations)
    }

    fn fields(&self) -> Vec<String> {
        self.properties().keys().cloned().collect()
    }

    fn properties(&self) -> Map<String, Value> {
        self.input_schema
            .get("properties")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default()
    }
}

pub static TOOLS: LazyLock<Vec<Tool>> = LazyLock::new(|| {
    let Some(Value::Array(items)) = js_json::parse(TOOLS_JSON) else {
        panic!("tools.json is not a JSON list");
    };
    items
        .into_iter()
        .map(|item| Tool {
            name: item["name"].as_str().unwrap_or_default().to_string(),
            title: item["title"].as_str().unwrap_or_default().to_string(),
            group: item["group"].as_str().unwrap_or_default().to_string(),
            description: item["description"].as_str().unwrap_or_default().to_string(),
            input_schema: item["inputSchema"].clone(),
            annotations: item.get("annotations").filter(|v| v.is_object()).cloned(),
        })
        .collect()
});

/// The pattern of text with a character that is not white space.
const NOT_BLANK: &str = "\\S";

fn describe_text(field: &Value) -> String {
    if let Some(choices) = field.get("enum").and_then(Value::as_array) {
        return format!("one of {}", js_json::join(choices, ", "));
    }
    match field.get("pattern").and_then(Value::as_str) {
        Some(NOT_BLANK) => "text that is not blank".into(),
        Some(pattern) => format!("text matching /{pattern}/"),
        None => "text".into(),
    }
}

fn describe_field(name: &str, field: &Value) -> String {
    match field.get("type").and_then(Value::as_str) {
        Some("integer") => format!(
            "{name} must be an integer from {} to {}",
            js_json::display(field.get("minimum")),
            js_json::display(field.get("maximum"))
        ),
        Some("boolean") => format!("{name} must be true or false"),
        Some("array") => format!(
            "{name} must be a list, each item {}",
            describe_text(field.get("items").unwrap_or(&Value::Null))
        ),
        _ => format!("{name} must be {}", describe_text(field)),
    }
}

fn text_matches(field: &Value, value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    if let Some(choices) = field.get("enum").and_then(Value::as_array)
        && !choices.iter().any(|choice| choice.as_str() == Some(text))
    {
        return false;
    }
    match field.get("pattern").and_then(Value::as_str) {
        None => true,
        Some(NOT_BLANK) => text.chars().any(|c| !repo::is_js_space(c)),
        // The tools take no other pattern; one would need a regex engine of JavaScript's kind.
        Some(_) => false,
    }
}

fn field_ok(field: &Value, value: &Value) -> bool {
    match field.get("type").and_then(Value::as_str) {
        Some("integer") => value.as_f64().is_some_and(|n| {
            n.is_finite()
                && n.fract() == 0.0
                && field
                    .get("minimum")
                    .and_then(Value::as_f64)
                    .is_none_or(|min| n >= min)
                && field
                    .get("maximum")
                    .and_then(Value::as_f64)
                    .is_none_or(|max| n <= max)
        }),
        Some("boolean") => value.is_boolean(),
        Some("array") => value.as_array().is_some_and(|items| {
            let each = field.get("items").unwrap_or(&Value::Null);
            items.iter().all(|item| text_matches(each, item))
        }),
        _ => text_matches(field, value),
    }
}

/// `validateInput(tool, schema, input)`: the input when it fits the schema, its old names replaced by the new
/// ones, else what was wrong.
fn validate(tool: &Tool, input: &Value) -> Result<Map<String, Value>, String> {
    let fields = tool.fields();
    let Value::Object(given) = input else {
        return Err(format!(
            "{} takes an object with {}, got {}",
            tool.name,
            fields.join(", "),
            js_json::stringify(input)
        ));
    };
    let properties = tool.properties();
    let given = with_new_names(given, &properties)?;
    let unknown: Vec<&str> = given
        .keys()
        .filter(|key| !properties.contains_key(*key))
        .map(String::as_str)
        .collect();
    if !unknown.is_empty() {
        let allowed = if fields.is_empty() {
            "no fields".to_string()
        } else {
            fields.join(", ")
        };
        return Err(format!(
            "{} does not take {}; allowed: {allowed}",
            tool.name,
            unknown.join(", ")
        ));
    }
    let required: Vec<&str> = tool
        .input_schema
        .get("required")
        .and_then(Value::as_array)
        .map(|names| names.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let missing: Vec<&str> = required
        .into_iter()
        .filter(|key| !given.contains_key(*key))
        .collect();
    if !missing.is_empty() {
        return Err(format!("{} needs {}", tool.name, missing.join(", ")));
    }
    for (name, value) in &given {
        let field = &properties[name];
        if !field_ok(field, value) {
            return Err(format!(
                "{}, got {}",
                describe_field(name, field),
                js_json::stringify(value)
            ));
        }
    }
    Ok(given)
}

/// How a tool answers: JSON, or text as the command line prints it.
enum Answer {
    Json(Value),
    Text(Vec<String>),
}

fn text_of(input: &Map<String, Value>, key: &str) -> Option<String> {
    input.get(key).and_then(Value::as_str).map(str::to_string)
}

fn number_of(input: &Map<String, Value>, key: &str) -> Option<f64> {
    input.get(key).and_then(Value::as_f64)
}

fn texts_of(input: &Map<String, Value>, key: &str) -> Option<Vec<String>> {
    input.get(key).and_then(Value::as_array).map(|items| {
        items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()
    })
}

fn fail_text(fail: Fail) -> String {
    match fail {
        Fail::Usage(message) | Fail::Failure(message) | Fail::Graph(GraphError { message, .. }) => {
            message
        }
    }
}

/// An area's answer: each symbol it holds by name, with its path, marked gone when its
/// symbol was not found, and how many it places.
pub fn area_answer(area: Value) -> Value {
    let Value::Object(mut area) = area else {
        return area;
    };
    let symbols: Vec<Value> = area
        .get("symbols")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|p| {
                    let mut symbol = Map::new();
                    symbol.insert("path".into(), p["path"].clone());
                    symbol.insert("name".into(), p["qualifiedName"].clone());
                    if p["present"] != Value::Bool(true) {
                        symbol.insert("gone".into(), Value::Bool(true));
                    }
                    Value::Object(symbol)
                })
                .collect()
        })
        .unwrap_or_default();
    let placed = symbols.len();
    area.insert("symbols".into(), Value::Array(symbols));
    area.insert("placed".into(), json!(placed));
    Value::Object(area)
}

/// Every area as `area_answer` gives it and the files of the layer in none, at most `unplaced`
/// listed, 50 when absent: what code_graph_area_list and `code-graph area list` answer. With only
/// the built-in areas, a `note` says that none is declared.
pub fn area_list_answer(read: &GraphRead, unplaced: Option<f64>) -> Result<Value, LookupError> {
    let areas = area_list::list_areas_of(&read.graph)?;
    let declared = areas.iter().any(|area| !area.builtin);
    let areas: Vec<Value> = areas
        .into_iter()
        .map(|area| area_answer(json!(area)))
        .collect();
    let files = area_list::unplaced_files(&read.graph, &read.layer, unplaced)?;
    let mut answer = json!({ "areas": areas, "unplaced": files });
    if !declared {
        answer["note"] = json!(area_list::NO_AREAS_NOTE);
    }
    Ok(answer)
}

fn areas_of(input: &Map<String, Value>) -> read::AreaOptions {
    read::AreaOptions {
        area: text_of(input, "area"),
        skip: texts_of(input, "skip_areas"),
    }
}

/// The tool's answer from the graph, for the checked input.
fn answer(name: &str, read: &GraphRead, input: &Map<String, Value>) -> Result<Answer, Fail> {
    let graph = &read.graph;
    let layer = read.layer.as_str();
    let json = match name {
        "code_graph_map" => value(read::project_map(
            graph,
            layer,
            text_of(input, "path").as_deref(),
            number_of(input, "depth"),
        )?)?,
        "code_graph_find" => {
            let query = text_of(input, "query").unwrap_or_default();
            commands::find_answer(read, &query, number_of(input, "k"), Some(&areas_of(input)))?
        }
        "code_graph_symbol" => {
            let name = text_of(input, "name").unwrap_or_default();
            commands::symbol_answer(read, &name, text_of(input, "path").as_deref())?
        }
        "code_graph_scope" => {
            let objective = text_of(input, "objective").unwrap_or_default();
            let anchors = texts_of(input, "anchors").unwrap_or_default();
            if repo::js_trim(&objective).is_empty() && anchors.is_empty() {
                return Err(Fail::Failure(format!(
                    "code_graph_scope needs an objective or at least one anchor, got objective {} and no anchors",
                    js_json::stringify(&Value::String(objective))
                )));
            }
            let options = read::ScopeOptions {
                objective,
                anchors,
                path: text_of(input, "path"),
                k: number_of(input, "k"),
                area: text_of(input, "area"),
                skip: texts_of(input, "skip_areas"),
            };
            commands::scope_answer(read, &options)?
        }
        "code_graph_stats" => {
            let stats = commands::stats_answer(read)?;
            return Ok(Answer::Text(lines::stats_lines(&stats)));
        }
        "code_graph_unresolved" => {
            let options = UnresolvedOptions {
                by: text_of(input, "by"),
                reason: text_of(input, "reason"),
                name: text_of(input, "name"),
                area: text_of(input, "area"),
                skip_areas: texts_of(input, "skip_areas"),
                limit: number_of(input, "limit"),
                offset: number_of(input, "offset"),
                sites: number_of(input, "sites"),
            };
            let result =
                unresolved::unresolved_calls_of(graph, layer, &options).map_err(|mut e| {
                    if e.message.starts_with("no area ") {
                        e.message += "; call code_graph_area_list to see them";
                    }
                    e
                })?;
            value(result)?
        }
        "code_graph_duplicates" => {
            let options = DuplicatesOptions {
                by: text_of(input, "by"),
                kind: text_of(input, "kind"),
                min: number_of(input, "min"),
                area: text_of(input, "area"),
                skip_areas: texts_of(input, "skip_areas"),
                limit: number_of(input, "limit"),
                offset: number_of(input, "offset"),
            };
            value(duplicates::duplicates_of(graph, layer, &options)?)?
        }
        "code_graph_dead" => {
            let options = DeadCodeOptions {
                category: text_of(input, "category"),
                kind: text_of(input, "kind"),
                area: text_of(input, "area"),
                skip: texts_of(input, "skip_areas"),
                limit: number_of(input, "limit"),
                offset: number_of(input, "offset"),
            };
            value(dead_code::dead_code_of(graph, layer, &options)?)?
        }
        "code_graph_impact" => {
            let name = text_of(input, "name").unwrap_or_default();
            let options = ImpactOptions {
                path: text_of(input, "path"),
                max_depth: number_of(input, "depth"),
                include_possible: input.get("include_possible").and_then(Value::as_bool),
                unreachable: input.get("unreachable").and_then(Value::as_bool),
                limit: number_of(input, "limit"),
                offset: number_of(input, "offset"),
            };
            commands::impact_answer(read, &name, &options)?
        }
        "code_graph_tests_for" => {
            let names = texts_of(input, "names").unwrap_or_default();
            if names.is_empty() {
                return Err(Fail::Failure(
                    "code_graph_tests_for needs at least one name in names, got []".into(),
                ));
            }
            value(read::tests_for(
                graph,
                layer,
                &names,
                text_of(input, "path").as_deref(),
                number_of(input, "limit"),
            )?)?
        }
        "code_graph_path" => {
            let from = text_of(input, "from").unwrap_or_default();
            let to = text_of(input, "to").unwrap_or_default();
            value(read::call_paths(
                graph,
                layer,
                &from,
                &to,
                number_of(input, "max_depth"),
                text_of(input, "path").as_deref(),
            )?)?
        }
        "code_graph_area_list" => area_list_answer(read, number_of(input, "unplaced"))?,
        "code_graph_edges" => {
            let options = AreaEdgesOptions {
                from: text_of(input, "from"),
                to: text_of(input, "to"),
                kind: text_of(input, "kind"),
                imports: text_of(input, "imports"),
                from_code_type: text_of(input, "from_code_type"),
                to_code_type: text_of(input, "to_code_type"),
                limit: number_of(input, "limit"),
                offset: number_of(input, "offset"),
            };
            let result = area_edges::area_edges_of(graph, layer, &options).map_err(|mut e| {
                if e.message.starts_with("no area ") {
                    e.message += "; call code_graph_area_list to see each area with its files";
                }
                e
            })?;
            value(result)?
        }
        "code_graph_concept_list" => match text_of(input, "name") {
            None => {
                let options = ConceptPageOptions {
                    query: text_of(input, "query"),
                    path: text_of(input, "path"),
                    area: text_of(input, "area"),
                    names_only: input
                        .get("names_only")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    gaps: text_of(input, "gaps"),
                    limit: number_of(input, "limit"),
                    offset: number_of(input, "offset"),
                };
                concept_list::list_answer(read, &options)?
            }
            Some(name) => {
                // A query beside a name has always been left out; the other fields would be too, unsaid.
                if let Some(field) = input
                    .keys()
                    .find(|field| !["name", "query"].contains(&field.as_str()))
                {
                    return Err(Fail::Failure(format!(
                        "code_graph_concept_list reads one concept by name and takes no {field} with it; leave out name to list concepts"
                    )));
                }
                concept_list::named_answer(
                    read,
                    &name,
                    "call code_graph_concept_list without name to see the concepts it has",
                )?
            }
        },
        other => return Err(Fail::Failure(format!("no answer for {other}"))),
    };
    Ok(Answer::Json(json))
}

/// The diff form `code_graph_diff`'s input names, as `code-graph diff` reads the same arguments:
/// `base` and `candidate` are its commits, `cached` its `--cached` and `paths` those after `--`.
fn diff_input_form(input: &Map<String, Value>) -> Result<DiffForm, String> {
    let base = text_of(input, "base");
    let candidate = text_of(input, "candidate");
    if let (None, Some(candidate)) = (&base, &candidate) {
        return Err(format!(
            "diff takes git diff's forms: {DIFF_FORMS}; candidate {candidate} needs a base"
        ));
    }
    let revisions: Vec<String> = base.into_iter().chain(candidate).collect();
    let cached = input
        .get("cached")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let paths = texts_of(input, "paths").unwrap_or_default();
    diff_form(&revisions, cached, &paths)
}

/// The refs a diff form names, each to be resolved to a commit.
fn named_refs(form: &DiffForm) -> Vec<&str> {
    [&form.base, &form.candidate]
        .into_iter()
        .flat_map(|side| match side {
            Revision::Commit(reference) => vec![reference.as_str()],
            Revision::MergeBase(a, b) => vec![a.as_str(), b.as_str()],
            Revision::Index | Revision::WorkingFolder => Vec::new(),
        })
        .collect()
}

/// One repo's tools. Each call reads the graph afresh, so an
/// index run between calls is seen, but the graph file stays open across calls while it is the
/// same file. `source` names another graph database and layer to answer from.
pub struct Session {
    pub repo: String,
    pub source: Source,
    /// The version `initialize` reports: a host's own, given by `reporting`, or the one
    /// `--version` prints.
    version: Option<String>,
    graphs: Mutex<GraphCache>,
    /// What the session's diffs start, stopped when the client is gone (`serve_on`).
    diffs: Arc<ToolRun>,
}

fn text_result(texts: Vec<String>, is_error: bool) -> Value {
    let content: Vec<Value> = texts
        .into_iter()
        .map(|text| json!({ "type": "text", "text": text }))
        .collect();
    if is_error {
        json!({ "content": content, "isError": true })
    } else {
        json!({ "content": content })
    }
}

impl Session {
    /// The session of `repo`'s tools, answering from its own graph at the layer
    /// `repo::read_layer` chooses on each call unless
    /// `source` names another graph database or layer.
    pub fn new(repo: String, source: Source) -> Self {
        Session {
            repo,
            source,
            version: None,
            graphs: Mutex::new(GraphCache::new(1)),
            diffs: Arc::default(),
        }
    }

    /// The session reporting `version` as the server's. A host that runs the server in its own
    /// process gives it, as the program there is not the binary; with none, the session reports
    /// `version::version()`.
    pub fn reporting(mut self, version: Option<String>) -> Self {
        self.version = version;
        self
    }

    fn graphs(&self) -> std::sync::MutexGuard<'_, GraphCache> {
        // A call that panicked left no state half-written: the cache only holds open graphs.
        self.graphs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Opens the graph for one read, with the file kept open since the last read when unchanged.
    fn open(&self, env: &ProcessEnv) -> Result<GraphRead, GraphError> {
        let mut graphs = self.graphs();
        repo::open_source(
            env,
            &self.repo,
            None,
            true,
            true,
            &self.source,
            &mut |file| Ok(graphs.take(file)?),
        )
    }

    /// Ends the read and hands its graph back to be kept open for the next read; a graph whose
    /// transaction does not end is closed instead, as the next read would see this one's state.
    fn done(&self, read: GraphRead) {
        if read.graph.end_reading().is_ok() {
            self.graphs().put(read.graph);
        }
    }

    /// Runs `answer` on a read of the graph, then keeps the graph open.
    fn with_read<T>(
        &self,
        env: &ProcessEnv,
        answer: impl FnOnce(&GraphRead) -> T,
    ) -> Result<T, GraphError> {
        let read = self.open(env)?;
        let result = answer(&read);
        self.done(read);
        Ok(result)
    }

    /// `listTools()`: every tool, ordered by group, each with its group in `_meta`. What the graph
    /// holds never changes the list: many clients read it once, and a host may serve one list for
    /// several repos. A tool with nothing to answer from says so in its answer.
    pub fn list_tools(&self) -> Value {
        let mut listed: Vec<&Tool> = TOOLS.iter().collect();
        let rank = |tool: &Tool| {
            TOOL_GROUPS
                .iter()
                .position(|g| *g == tool.group)
                .unwrap_or(usize::MAX)
        };
        listed.sort_by_key(|tool| rank(tool));
        let tools: Vec<Value> = listed
            .into_iter()
            .map(|tool| {
                json!({
                    "name": tool.name,
                    "title": tool.title,
                    "description": tool.description,
                    "annotations": tool.annotations(),
                    "_meta": { "trustmybot/group": tool.group },
                    "inputSchema": tool.input_schema,
                })
            })
            .collect();
        json!({ "tools": tools })
    }

    /// `call(name, args, { freshness })`: the tool's answer, or an isError answer saying what was
    /// wrong. With `freshness` false the answer leaves out every line `Freshness::lines` makes; a
    /// JSON answer keeps its `freshness` and `untrusted` fields. git and a diff's tools run with the
    /// environment `env`.
    pub fn call(
        &self,
        env: &ProcessEnv,
        name: &str,
        args: Option<&Value>,
        freshness: bool,
    ) -> Value {
        let Some(tool) = TOOLS.iter().find(|tool| tool.name == name) else {
            let names: Vec<&str> = TOOLS.iter().map(|tool| tool.name.as_str()).collect();
            return text_result(
                vec![format!(
                    "unknown tool {name}; the tools are {}",
                    names.join(", ")
                )],
                true,
            );
        };
        let empty = Value::Object(Map::new());
        let input = args.unwrap_or(&empty);
        match self.answer(env, tool, input, freshness) {
            Ok(texts) => text_result(texts, false),
            Err(fail) => text_result(vec![fail_text(self.with_damage_advice(env, fail))], true),
        }
    }

    /// The failure of a call with what to do when the graph file it read is damaged.
    fn with_damage_advice(&self, env: &ProcessEnv, fail: Fail) -> Fail {
        if !matches!(fail, Fail::Graph(_)) {
            return fail;
        }
        let file = repo::source_file(env, &self.repo, &self.source);
        let start = if file == repo::graph_file(env, &self.repo) {
            OnDamage::Export
        } else {
            OnDamage::Host
        };
        fail.with_damage_advice(start, &file, &self.repo, true)
    }

    fn answer(
        &self,
        env: &ProcessEnv,
        tool: &Tool,
        input: &Value,
        freshness: bool,
    ) -> Result<Vec<String>, Fail> {
        // Bad input is named before the graph is opened, so it is said whatever state the graph is in.
        let checked = validate(tool, input).map_err(Fail::Failure)?;
        if tool.name == "code_graph_diff" {
            // A diff reads no layer the session serves: it builds its own sides' layers.
            return self.diff(env, tool, &checked);
        }
        self.with_read(env, |read| {
            Self::answer_from(tool, read, &checked, freshness)
        })?
    }

    /// `code_graph_diff`: the answer `code-graph diff --json` gives in the session's repo for the
    /// form the input names, a pathspec read from the repo's top, its layers built in the graph
    /// database the session's source names, the one every other tool reads.
    fn diff(
        &self,
        env: &ProcessEnv,
        tool: &Tool,
        input: &Map<String, Value>,
    ) -> Result<Vec<String>, Fail> {
        self.diffs.within(|| {
            let answer = self.diff_answer(env, tool, input);
            // What a stopped diff says, a failure included, comes of the stop.
            if running::stopped() {
                return Err(Fail::Failure(DIFF_STOPPED.to_string()));
            }
            answer
        })
    }

    fn diff_answer(
        &self,
        env: &ProcessEnv,
        tool: &Tool,
        input: &Map<String, Value>,
    ) -> Result<Vec<String>, Fail> {
        let form = diff_input_form(input).map_err(Fail::Failure)?;
        for reference in named_refs(&form) {
            if resolve_commit(env, &self.repo, reference).is_none() {
                return Err(Fail::Failure(format!(
                    "diff takes git diff's forms: {DIFF_FORMS}; {reference} names no commit in {}",
                    self.repo
                )));
            }
        }
        let strategy = strategy_of(text_of(input, "strategy").as_deref())?;
        let file = repo::source_file(env, &self.repo, &self.source);
        let answer = diff_json(env, &self.repo, &file, &self.repo, &form, &strategy)?;
        Ok(vec![answer_cap::cap_answer(
            &js_json::stringify(&answer),
            &tool.fields(),
            answer_cap::TOOL_ANSWER_CAP,
            None,
        )])
    }

    fn answer_from(
        tool: &Tool,
        read: &GraphRead,
        checked: &Map<String, Value>,
        freshness: bool,
    ) -> Result<Vec<String>, Fail> {
        let answer = answer(&tool.name, read, checked)?;
        let lines = if freshness {
            read.freshness.lines(true)
        } else {
            Vec::new()
        };
        let fields = tool.fields();
        let offset = checked.get("offset").and_then(Value::as_f64);
        match answer {
            Answer::Text(text) => {
                let all: Vec<String> = lines.into_iter().chain(text).collect();
                Ok(vec![answer_cap::cap_answer(
                    &all.join("\n"),
                    &fields,
                    answer_cap::TOOL_ANSWER_CAP,
                    offset,
                )])
            }
            Answer::Json(json) => {
                let text = js_json::stringify(&read.answer(json));
                let capped =
                    answer_cap::cap_answer(&text, &fields, answer_cap::TOOL_ANSWER_CAP, offset);
                // A graph behind HEAD, or built by another reader, still answers, with the lines
                // the command line prints and the index that fixes it.
                let stale = lines.get(1..).unwrap_or_default();
                Ok(if stale.is_empty() {
                    vec![capped]
                } else {
                    vec![capped, stale.join("\n")]
                })
            }
        }
    }
}

/// zod's name for the type of a value it refused.
fn received(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

fn issue(expected: &str, path: &[&str], value: Option<&Value>) -> Value {
    json!({
        "expected": expected,
        "code": "invalid_type",
        "path": path,
        "message": format!("Invalid input: expected {expected}, received {}", received(value)),
    })
}

/// The `tools/call` params as the SDK's schema checks them: the zod issues when they do not fit.
fn call_params(params: Option<&Value>) -> Result<(String, Option<Value>), Vec<Value>> {
    let Some(Value::Object(params)) = params else {
        return Err(vec![issue("object", &["params"], params)]);
    };
    let mut issues = Vec::new();
    let name = params.get("name");
    if !matches!(name, Some(Value::String(_))) {
        issues.push(issue("string", &["params", "name"], name));
    }
    let arguments = params.get("arguments");
    if arguments.is_some_and(|args| !args.is_object()) {
        issues.push(issue("record", &["params", "arguments"], arguments));
    }
    if !issues.is_empty() {
        return Err(issues);
    }
    Ok((
        name.and_then(Value::as_str).unwrap_or_default().to_string(),
        arguments.cloned(),
    ))
}

/// The response to one request, as the TypeScript SDK writes it.
fn respond(
    session: &Session,
    env: &ProcessEnv,
    method: &str,
    params: Option<&Value>,
    id: &Value,
) -> String {
    let result = match method {
        "initialize" => {
            let asked = params
                .and_then(|p| p.get("protocolVersion"))
                .and_then(Value::as_str)
                .filter(|v| PROTOCOL_VERSIONS.contains(v))
                .unwrap_or(PROTOCOL_VERSIONS[0]);
            Ok(json!({
                "protocolVersion": asked,
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": SERVER_NAME, "version": session.version.clone().unwrap_or_else(version::version) },
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(session.list_tools()),
        "tools/call" => match call_params(params) {
            Ok((name, args)) => Ok(session.call(env, &name, args.as_ref(), true)),
            Err(issues) => Err((
                -32603,
                js_json::stringify_indented(&Value::Array(issues), "  "),
            )),
        },
        _ => Err((-32601, "Method not found".to_string())),
    };
    let mut message = Map::new();
    match result {
        Ok(result) => {
            message.insert("result".into(), result);
            message.insert("jsonrpc".into(), json!("2.0"));
            message.insert("id".into(), id.clone());
        }
        Err((code, text)) => {
            message.insert("jsonrpc".into(), json!("2.0"));
            message.insert("id".into(), id.clone());
            message.insert("error".into(), json!({ "code": code, "message": text }));
        }
    }
    js_json::stringify(&Value::Object(message))
}

/// The response line to one message line, as the TypeScript server writes it; `None` for a line
/// that is no request, a notification or a response, which are read and left unanswered.
pub fn handle_line(session: &Session, env: &ProcessEnv, text: &str) -> Option<String> {
    let Some(Value::Object(message)) = js_json::parse(text) else {
        return None;
    };
    if message.get("jsonrpc") != Some(&json!("2.0")) {
        return None;
    }
    let (Some(Value::String(method)), Some(id)) = (message.get("method"), message.get("id")) else {
        return None;
    };
    if !(id.is_string() || id.is_number()) {
        return None;
    }
    Some(respond(session, env, method, message.get("params"), id))
}

/// Serves the session's tools on `input` and `output`, one JSON-RPC message a line, until `input`
/// ends. The lines are read on a thread of their own, so the end of `input` is seen during a call:
/// the client is gone, or asks no more, and the diff that runs is stopped with its language tools.
/// The lookups still waiting are answered, as they are short; a diff still waiting is refused.
pub fn serve_on(
    session: &Session,
    env: &ProcessEnv,
    mut input: impl BufRead + Send + 'static,
    mut output: impl Write,
) -> std::io::Result<()> {
    let (sender, lines) = channel();
    let diffs = session.diffs.clone();
    std::thread::spawn(move || {
        loop {
            let mut line = Vec::new();
            let read = input.read_until(b'\n', &mut line);
            let ended = !matches!(read, Ok(1..));
            if ended {
                diffs.stop();
            }
            // Nobody takes the lines once the output is closed.
            if sender.send(read.map(|_| line)).is_err() || ended {
                return;
            }
        }
    });
    loop {
        let line = lines.recv().unwrap_or_else(|_| Ok(Vec::new()))?;
        if line.is_empty() {
            return Ok(());
        }
        let text = String::from_utf8_lossy(&line);
        let text = text.trim_end_matches('\n').trim_end_matches('\r');
        if let Some(response) = handle_line(session, env, text) {
            output.write_all(response.as_bytes())?;
            output.write_all(b"\n")?;
            output.flush()?;
        }
    }
}

/// Serves the repo's tools on stdin and stdout until stdin ends, every call with the environment `env`,
/// reporting `version` (`Session::reporting`).
pub fn serve(repo: String, env: ProcessEnv, version: Option<String>) -> std::io::Result<()> {
    let session = Session::new(repo, Source::default()).reporting(version);
    serve_on(
        &session,
        &env,
        BufReader::new(std::io::stdin()),
        std::io::stdout(),
    )
}

/// Each group's lead tool and the pointer to it the group's other tools end their description
/// with.
const GROUP_LEADS: [(&str, &str, &str); 3] = [
    (
        "planning",
        "code_graph_scope",
        "To plan a change, code_graph_scope drafts its files and tests in one call.",
    ),
    (
        "coding",
        "code_graph_symbol",
        "While coding, code_graph_symbol shows one symbol's callers, calls and tests before you change it.",
    ),
    (
        "debugging-review",
        "code_graph_path",
        "To debug or review, code_graph_path shows how one symbol reaches another.",
    ),
];

/// A tool's own description, without the pointer to its group's lead it is listed with.
fn own_description(tool: &Tool) -> &str {
    GROUP_LEADS
        .iter()
        .find(|(group, lead, _)| *group == tool.group && *lead != tool.name)
        .and_then(|(_, _, pointer)| {
            tool.description
                .strip_suffix(pointer)
                .and_then(|rest| rest.strip_suffix(' '))
        })
        .unwrap_or(&tool.description)
}

/// The tools as JSON text: each tool by name, in order, with its title, group, its own
/// description, its input schema and, when tools.json gives them, its annotations. Its listing rule and answer are code, which no JSON holds.
pub fn tools_json() -> String {
    let tools: Map<String, Value> = TOOLS
        .iter()
        .map(|tool| {
            let mut entry = json!({
                "title": tool.title,
                "group": tool.group,
                "description": own_description(tool),
                "inputSchema": tool.input_schema,
            });
            if let Some(annotations) = &tool.annotations {
                entry["annotations"] = annotations.clone();
            }
            (tool.name.clone(), entry)
        })
        .collect();
    js_json::stringify(&Value::Object(tools))
}

#[cfg(test)]
mod tests {
    use super::{TOOLS, Tool, call_params, validate};
    use code_graph_tools::ProcessEnv;
    use serde_json::json;

    fn tool(name: &str) -> &'static Tool {
        TOOLS.iter().find(|tool| tool.name == name).unwrap()
    }

    #[test]
    fn every_tool_is_read_from_tools_json() {
        assert_eq!(TOOLS.len(), 15);
        assert_eq!(TOOLS[0].name, "code_graph_map");
    }

    #[test]
    fn every_tool_has_a_title_and_says_when_to_use_it() {
        for tool in TOOLS.iter() {
            assert!(!tool.title.trim().is_empty(), "{} has no title", tool.name);
            let sentences = tool.description.matches("Use it").count();
            assert_eq!(
                sentences, 1,
                "{}: one \"Use it\" sentence, got {sentences}",
                tool.name
            );
            assert!(
                tool.description.contains("Use it when "),
                "{}: no \"Use it when\" sentence",
                tool.name
            );
        }
    }

    #[test]
    fn input_is_refused_in_the_typescript_words() {
        let find = tool("code_graph_find");
        assert_eq!(
            validate(find, &json!(3)).unwrap_err(),
            "code_graph_find takes an object with query, k, area, skip_areas, got 3"
        );
        assert_eq!(
            validate(find, &json!({})).unwrap_err(),
            "code_graph_find needs query"
        );
        assert_eq!(
            validate(find, &json!({"query": "x", "z": 1})).unwrap_err(),
            "code_graph_find does not take z; allowed: query, k, area, skip_areas"
        );
        assert_eq!(
            validate(find, &json!({"query": " "})).unwrap_err(),
            "query must be text that is not blank, got \" \""
        );
        assert!(validate(find, &json!({"query": "a", "k": 2})).is_ok());
    }

    #[test]
    fn every_tool_but_diff_is_listed_read_only_and_diff_as_writing() {
        let session = super::Session::new("/nowhere".into(), super::Source::default());
        let listed = session.list_tools();
        let tools = listed["tools"].as_array().unwrap();
        assert_eq!(
            tools.len(),
            TOOLS.len(),
            "every tool is listed, with no graph too"
        );
        for tool in tools {
            let expected = if tool["name"] == "code_graph_diff" {
                json!({ "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false })
            } else {
                json!({ "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false })
            };
            assert_eq!(tool["annotations"], expected, "{}", tool["name"]);
        }
    }

    #[test]
    fn a_tool_s_own_description_has_no_pointer_to_its_lead() {
        let own = super::own_description(tool("code_graph_map"));
        assert!(own.ends_with("whether the list was cut short."), "{own}");
        let lead = tool("code_graph_scope");
        assert_eq!(super::own_description(lead), lead.description);
    }

    #[test]
    fn lines_that_are_no_request_get_no_answer() {
        let session = super::Session::new("/nowhere".into(), super::Source::default());
        assert_eq!(
            super::handle_line(&session, &ProcessEnv::now(), "not json"),
            None
        );
        assert_eq!(
            super::handle_line(
                &session,
                &ProcessEnv::now(),
                r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#
            ),
            None
        );
        assert_eq!(
            super::handle_line(
                &session,
                &ProcessEnv::now(),
                r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#
            )
            .as_deref(),
            Some(r#"{"result":{},"jsonrpc":"2.0","id":1}"#)
        );
    }

    #[test]
    fn call_params_are_checked_as_the_sdk_checks_them() {
        let issues = call_params(Some(&json!({"arguments": 1}))).unwrap_err();
        assert_eq!(issues.len(), 2);
        assert_eq!(
            issues[0]["message"],
            "Invalid input: expected string, received undefined"
        );
        assert_eq!(issues[1]["expected"], "record");
    }

    /// A throwaway git repo removed when it goes out of scope, so a failed assertion does not
    /// leave it: two commits, a change staged on top and a further change left unstaged.
    struct DiffRepo(std::path::PathBuf);

    impl Drop for DiffRepo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    impl DiffRepo {
        fn new(name: &str) -> DiffRepo {
            let dir =
                std::env::temp_dir().join(format!("cg-mcp-diff-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let folder = DiffRepo(std::fs::canonicalize(&dir).unwrap());
            let write = |text: &str| std::fs::write(folder.0.join("shop.py"), text).unwrap();
            folder.git(&["init", "-q"]);
            write("def kept():\n    return 1\n");
            folder.git(&["add", "."]);
            folder.git(&["commit", "-q", "-m", "first"]);
            write("def kept():\n    return 2\n\ndef fresh():\n    return kept()\n");
            folder.git(&["commit", "-q", "-am", "second"]);
            write(
                "def kept():\n    return 2\n\ndef fresh():\n    return kept()\n\ndef staged():\n    return 3\n",
            );
            folder.git(&["add", "."]);
            write(
                "def kept():\n    return 2\n\ndef fresh():\n    return kept()\n\ndef staged():\n    return 3\n\ndef unstaged():\n    return 4\n",
            );
            folder
        }

        fn git(&self, args: &[&str]) {
            let status = std::process::Command::new("git")
                .args(["-c", "user.name=test", "-c", "user.email=test@example.com"])
                .args(args)
                .current_dir(&self.0)
                .status()
                .expect("git runs");
            assert!(status.success(), "git {args:?} failed");
        }

        fn repo(&self) -> String {
            self.0.to_string_lossy().into_owned()
        }

        fn session(&self) -> super::Session {
            super::Session::new(self.repo(), super::Source::default())
        }
    }

    /// The text of a `tools/call` answer and whether it is an isError answer.
    fn call(session: &super::Session, args: serde_json::Value) -> (String, bool) {
        let result = session.call(&ProcessEnv::now(), "code_graph_diff", Some(&args), true);
        let text = result["content"][0]["text"].as_str().unwrap().to_string();
        (text, result["isError"] == json!(true))
    }

    fn names(answer: &serde_json::Value, list: &str) -> Vec<String> {
        answer[list]["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                item["qualifiedName"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string()
            })
            .collect()
    }

    #[test]
    fn code_graph_diff_answers_as_code_graph_diff_json_does_for_each_form() {
        let repo = DiffRepo::new("forms");
        let session = repo.session();
        for (cli, tool, added) in [
            (
                &["HEAD~1", "HEAD"][..],
                json!({"base": "HEAD~1", "candidate": "HEAD"}),
                &["fresh"][..],
            ),
            (
                &["HEAD~1..HEAD", "--", "shop.py"][..],
                json!({"base": "HEAD~1..HEAD", "paths": ["shop.py"]}),
                &["fresh"][..],
            ),
            (
                &["HEAD"][..],
                json!({"base": "HEAD"}),
                &["staged", "unstaged"][..],
            ),
            (&["--cached"][..], json!({"cached": true}), &["staged"][..]),
        ] {
            let mut args: Vec<String> = cli.iter().map(|a| a.to_string()).collect();
            let at = args.iter().position(|a| a == "--").unwrap_or(args.len());
            args.splice(
                at..at,
                ["--strategy", "name-based", "--json"].map(String::from),
            );
            let here = crate::repo::Here {
                cwd: repo.0.clone(),
                env: ProcessEnv::now(),
            };
            let printed = crate::diff::diff(&args, &here).ok().unwrap();
            let expected: serde_json::Value = serde_json::from_str(&printed.join("\n")).unwrap();
            let mut tool = tool;
            tool["strategy"] = json!("name-based");
            let (text, is_error) = call(&session, tool.clone());
            assert!(!is_error, "{tool}: {text}");
            let answer: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!(answer, expected, "{tool}");
            let mut found = names(&answer, "added");
            found.sort();
            assert_eq!(found, added, "{tool}");
        }
    }

    #[test]
    fn code_graph_diff_builds_its_layers_in_the_graph_database_the_session_names() {
        let repo = DiffRepo::new("named-db");
        let elsewhere = DiffRepo(
            std::env::temp_dir().join(format!("cg-mcp-diff-named-db-file-{}", std::process::id())),
        );
        let _ = std::fs::remove_dir_all(&elsewhere.0);
        std::fs::create_dir_all(&elsewhere.0).unwrap();
        let file = elsewhere.0.join("host.db");
        let session = super::Session::new(
            repo.repo(),
            super::Source {
                db: Some(file.to_string_lossy().into_owned()),
                layer: None,
            },
        );
        let (text, is_error) = call(
            &session,
            json!({"base": "HEAD~1", "candidate": "HEAD", "strategy": "name-based"}),
        );
        assert!(!is_error, "{text}");
        let answer: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(names(&answer, "added"), ["fresh"]);
        assert!(
            !repo.0.join(".code-graph").join("graph.db").exists(),
            "code_graph_diff wrote the repo's own graph database"
        );
        let db = rusqlite::Connection::open(&file).unwrap();
        let diff_layers: i64 = db
            .query_row(
                "SELECT count(*) FROM layers WHERE layer LIKE 'diff:%'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(diff_layers, 2);
        let lookup = session.call(
            &ProcessEnv::now(),
            "code_graph_find",
            Some(&json!({"query": "fresh"})),
            true,
        );
        assert_eq!(lookup["isError"], json!(true));
        let refusal = lookup["content"][0]["text"].as_str().unwrap();
        assert!(
            refusal.starts_with(&format!(
                "the code graph at {} holds the diff layers code-graph diff builds, but neither this checkout's layer (checkout:main) nor the layer base;",
                file.display()
            )),
            "{refusal}"
        );
    }

    #[test]
    fn a_lookup_of_a_repo_graph_holding_only_diff_layers_says_so_and_to_run_index() {
        let repo = DiffRepo::new("only-diff-layers");
        let session = repo.session();
        let (text, is_error) = call(
            &session,
            json!({"base": "HEAD~1", "candidate": "HEAD", "strategy": "name-based"}),
        );
        assert!(!is_error, "{text}");
        let lookup = session.call(
            &ProcessEnv::now(),
            "code_graph_find",
            Some(&json!({"query": "fresh"})),
            true,
        );
        assert_eq!(lookup["isError"], json!(true));
        let file = repo.0.join(".code-graph").join("graph.db");
        assert_eq!(
            lookup["content"][0]["text"].as_str().unwrap(),
            format!(
                "the code graph at {} holds the diff layers code-graph diff builds, but neither this checkout's layer (checkout:main) nor the layer base; run `code-graph index --repo {}` to build it",
                file.display(),
                repo.repo()
            )
        );
    }

    /// The text of the answer to a search for `fresh` from the graph `read` reads.
    fn found(read: &super::GraphRead) -> String {
        let input = json!({"query": "fresh"});
        match super::answer("code_graph_find", read, input.as_object().unwrap()).unwrap() {
            super::Answer::Json(answer) => answer.to_string(),
            super::Answer::Text(lines) => lines.join("\n"),
        }
    }

    /// A host's connection to the repo's graph, holding each of `layers` built at HEAD.
    fn host_graph(repo: &DiffRepo, layers: &[&str]) -> rusqlite::Connection {
        graph_of("acme", repo, layers)
    }

    /// As `host_graph`, the graph opened as `program`.
    fn graph_of(program: &str, repo: &DiffRepo, layers: &[&str]) -> rusqlite::Connection {
        use code_graph_build::layer::{BuildOptions, build_layer};
        let file = repo.0.join(".code-graph").join("graph.db");
        let mut host = code_graph_build::database::open_graph_db(&file, program).unwrap();
        let head = super::resolve_commit(&ProcessEnv::now(), &repo.repo(), "HEAD").unwrap();
        for layer in layers {
            build_layer(
                &mut host,
                &repo.repo(),
                &head,
                layer,
                &BuildOptions::default(),
            )
            .unwrap();
        }
        host
    }

    #[test]
    fn a_layer_a_host_drops_during_a_call_is_read_whole_and_the_next_call_names_it() {
        let repo = DiffRepo::new("dropped-in-call");
        let mut host = host_graph(&repo, &["task:x"]);
        let session = super::Session::new(
            repo.repo(),
            super::Source {
                db: None,
                layer: Some("task:x".into()),
            },
        );
        let read = session.open(&ProcessEnv::now()).unwrap();
        let whole = found(&read);
        assert!(whole.contains("shop.py"), "{whole}");
        code_graph_build::database::drop_layers(&mut host, &["task:x".to_string()]).unwrap();
        assert_eq!(found(&read), whole);
        session.done(read);
        let next = session.call(
            &ProcessEnv::now(),
            "code_graph_find",
            Some(&json!({"query": "fresh"})),
            true,
        );
        assert_eq!(next["isError"], json!(true));
        let refusal = next["content"][0]["text"].as_str().unwrap();
        assert!(
            refusal.starts_with("no layer \"task:x\" in the code graph at "),
            "{refusal}"
        );
    }

    #[test]
    fn a_layer_a_host_drops_during_a_command_is_read_whole() {
        let repo = DiffRepo::new("dropped-in-command");
        let mut host = host_graph(&repo, &["base"]);
        let read =
            crate::repo::open_read(&ProcessEnv::now(), &repo.repo(), None, false, false).unwrap();
        assert_eq!(read.layer, "base");
        let whole = found(&read);
        assert!(whole.contains("shop.py"), "{whole}");
        code_graph_build::database::drop_layers(&mut host, &["base".to_string()]).unwrap();
        assert_eq!(found(&read), whole);
        drop(read);
        assert!(
            crate::repo::open_read(&ProcessEnv::now(), &repo.repo(), None, false, false).is_err()
        );
    }

    #[test]
    fn a_main_checkouts_layer_built_again_during_a_linked_worktrees_read_is_read_whole_and_not_read_next()
     {
        use code_graph_build::layer::{BuildOptions, build_layer};
        let repo = DiffRepo::new("moved-in-read");
        let mut graph = graph_of(crate::repo::PROGRAM, &repo, &["checkout:main"]);
        let linked = DiffRepo(repo.0.with_extension("linked"));
        let _ = std::fs::remove_dir_all(&linked.0);
        repo.git(&["worktree", "add", "-q", "--detach", &linked.repo()]);
        let read =
            crate::repo::open_read(&ProcessEnv::now(), &linked.repo(), None, false, false).unwrap();
        assert_eq!(read.layer, "checkout:main");
        let whole = found(&read);
        assert!(whole.contains("shop.py"), "{whole}");
        // The commit before, whose shop.py has no `fresh`.
        let other = super::resolve_commit(&ProcessEnv::now(), &repo.repo(), "HEAD~1").unwrap();
        build_layer(
            &mut graph,
            &repo.repo(),
            &other,
            "checkout:main",
            &BuildOptions::default(),
        )
        .unwrap();
        assert_eq!(found(&read), whole);
        assert_eq!(read.freshness.json()["behind"], json!(false));
        drop(read);
        let next = crate::repo::open_read(&ProcessEnv::now(), &linked.repo(), None, false, false);
        assert!(next.err().unwrap().message.starts_with("no code graph of "));
    }

    #[test]
    fn a_graph_kept_open_between_calls_does_not_stop_a_checkpoint() {
        let repo = DiffRepo::new("checkpoint");
        let mut host = host_graph(&repo, &["base", "task:x"]);
        host.busy_timeout(std::time::Duration::ZERO).unwrap();
        // The first column says whether a reader kept the checkpoint from finishing.
        let blocked = |host: &rusqlite::Connection| -> bool {
            host.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
                .unwrap()
        };
        let session = repo.session();
        session.done(session.open(&ProcessEnv::now()).unwrap());
        let read = session.open(&ProcessEnv::now()).unwrap();
        assert_eq!(session.graphs().opens(), 1, "the graph was not kept open");
        code_graph_build::database::drop_layers(&mut host, &["task:x".to_string()]).unwrap();
        assert!(blocked(&host), "the call reads in no transaction");
        session.done(read);
        assert!(!blocked(&host), "the call's transaction is still open");
    }

    #[test]
    fn code_graph_diff_refuses_a_bad_ref_or_form_naming_it_and_the_forms() {
        let repo = DiffRepo::new("refusals");
        let session = repo.session();
        let forms = format!("diff takes git diff's forms: {};", super::DIFF_FORMS);
        for (args, why) in [
            (
                json!({"base": "no-such-ref"}),
                format!("no-such-ref names no commit in {}", repo.repo()),
            ),
            (
                json!({"base": "HEAD", "candidate": "no-such-ref"}),
                format!("no-such-ref names no commit in {}", repo.repo()),
            ),
            (
                json!({"base": "no-such-ref...HEAD"}),
                format!("no-such-ref names no commit in {}", repo.repo()),
            ),
            (
                json!({"base": "A..B..C"}),
                "A..B..C has more than two sides".to_string(),
            ),
            (
                json!({"base": "HEAD~1", "candidate": "HEAD", "cached": true}),
                "--cached takes at most one commit, got HEAD~1 HEAD".to_string(),
            ),
            (
                json!({"candidate": "HEAD"}),
                "candidate HEAD needs a base".to_string(),
            ),
        ] {
            let (text, is_error) = call(&session, args.clone());
            assert!(is_error, "{args}: {text}");
            assert_eq!(text, format!("{forms} {why}"), "{args}");
        }
        let (text, is_error) = call(&session, json!({"strategy": "fast"}));
        assert!(is_error);
        assert_eq!(
            text,
            "strategy must be one of type-based, name-based, got \"fast\""
        );
    }

    #[test]
    fn code_graph_diff_is_listed_in_debugging_review_with_its_schema() {
        let diff = tool("code_graph_diff");
        assert_eq!(diff.group, "debugging-review");
        assert_eq!(
            diff.fields(),
            ["base", "candidate", "cached", "paths", "strategy"]
        );
        assert_eq!(diff.input_schema["additionalProperties"], json!(false));
        assert_eq!(
            diff.input_schema["properties"]["strategy"]["enum"],
            json!(["type-based", "name-based"])
        );
        let listed = super::Session::new("/nowhere".into(), super::Source::default()).list_tools();
        let entry = listed["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "code_graph_diff")
            .expect("code_graph_diff is listed");
        assert_eq!(entry["_meta"]["trustmybot/group"], "debugging-review");
    }
}
