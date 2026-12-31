//! The read commands: find, symbol, scope, map, stats, edges,
//! unresolved, duplicates, dead, impact, tests-for and path, and diff, which builds the two layers it
//! compares; the commands that declare areas, concepts and databases (declare.rs) are listed with them.
//! Each read answers from the layer `repo::read_layer` chooses as it was built,
//! says what it was read from, and says when the graph is behind HEAD (or --ref).
use crate::args::{self, Opt, Parsed, flag, text, texts};
use crate::repo::{self, GraphRead, Here, OnDamage, js_trim};
use crate::usage;
use code_graph_read::{
    self as read, AreaEdgesOptions, DeadCodeOptions, DuplicatesOptions, GraphError, ImpactOptions,
    LookupError, UnresolvedOptions, area_edges, dead_code, duplicates, js_json, text as lines,
    unresolved,
};
use serde::Serialize;
use serde_json::{Map, Value};

/// How a command fails: a usage error exits 2 and prints the command's usage; a failure it
/// explains exits 1.
#[derive(Debug)]
pub enum Fail {
    Usage(String),
    Failure(String),
    /// A failure SQLite gave on the graph file, with its result code.
    Graph(GraphError),
}

impl Fail {
    /// The same failure of `command` on the graph of `repo` at `file`, with what to do when the file
    /// is damaged (`repo::damage_advice`).
    pub fn with_damage_advice(
        self,
        command: OnDamage,
        file: &str,
        repo: &str,
        name_repo: bool,
    ) -> Self {
        match self {
            Fail::Graph(error) if repo::is_damaged(&error, file) => Fail::Failure(format!(
                "{error}\n{}",
                repo::damage_advice(command, file, repo, name_repo)
            )),
            other => other,
        }
    }
}

impl From<GraphError> for Fail {
    fn from(error: GraphError) -> Self {
        if error.is_sqlite() {
            Fail::Graph(error)
        } else {
            Fail::Failure(error.message)
        }
    }
}

impl From<LookupError> for Fail {
    fn from(error: LookupError) -> Self {
        GraphError::from(error).into()
    }
}

/// What a command writes: its stdout lines, each written with a line end.
pub type Out = Vec<String>;

/// A command: its name, usage and how it runs.
pub struct Command {
    pub name: &'static str,
    pub usage: &'static str,
    pub run: fn(&[String], &Here) -> Result<Out, Fail>,
}

/// The read commands, and those that declare areas, concepts and databases, by name.
pub const COMMANDS: [Command; 17] = [
    Command {
        name: "map",
        usage: usage::MAP_USAGE,
        run: map,
    },
    Command {
        name: "find",
        usage: usage::FIND_USAGE,
        run: find,
    },
    Command {
        name: "scope",
        usage: usage::SCOPE_USAGE,
        run: scope,
    },
    Command {
        name: "stats",
        usage: usage::STATS_USAGE,
        run: stats,
    },
    Command {
        name: "impact",
        usage: usage::IMPACT_USAGE,
        run: impact,
    },
    Command {
        name: "tests-for",
        usage: usage::TESTS_FOR_USAGE,
        run: tests_for,
    },
    Command {
        name: "concept",
        usage: usage::CONCEPT_USAGE,
        run: concept,
    },
    Command {
        name: "symbol",
        usage: usage::SYMBOL_USAGE,
        run: symbol,
    },
    Command {
        name: "edges",
        usage: usage::EDGES_USAGE,
        run: edges,
    },
    Command {
        name: "duplicates",
        usage: usage::DUPLICATES_USAGE,
        run: duplicates_command,
    },
    Command {
        name: "path",
        usage: usage::PATH_USAGE,
        run: path,
    },
    Command {
        name: "unresolved",
        usage: usage::UNRESOLVED_USAGE,
        run: unresolved_command,
    },
    Command {
        name: "dead",
        usage: usage::DEAD_USAGE,
        run: dead,
    },
    Command {
        name: "diff",
        usage: usage::DIFF_USAGE,
        run: crate::diff::diff,
    },
    Command {
        name: "area",
        usage: usage::AREA_USAGE,
        run: crate::declare::area,
    },
    Command {
        name: "database",
        usage: usage::DATABASE_USAGE,
        run: crate::declare::database,
    },
    Command {
        name: "knowledge",
        usage: usage::KNOWLEDGE_USAGE,
        run: crate::knowledge::knowledge,
    },
];

pub(crate) const REF: Opt = text("ref");

/// `parseCommand(args, options)`: a malformed command line is a usage error.
pub(crate) fn parse(args: &[String], options: &[Opt]) -> Result<Parsed, Fail> {
    args::parse(args, options).map_err(Fail::Usage)
}

pub(crate) fn usage_error(message: impl Into<String>) -> Fail {
    Fail::Usage(message.into())
}

/// A lookup's answer as the JSON object its text is.
pub(crate) fn value<T: Serialize>(answer: T) -> Result<Value, Fail> {
    serde_json::to_value(answer)
        .map_err(|error| Fail::Failure(format!("could not write the answer as JSON: {error}")))
}

/// `{...answer, ...note}`: the note's keys after the answer's.
pub fn with_note(answer: Value, note: Map<String, Value>) -> Value {
    let mut object = match answer {
        Value::Object(object) => object,
        _ => Map::new(),
    };
    for (key, value) in note {
        object.insert(key, value);
    }
    Value::Object(object)
}

/// `read(io, values, answer, lines)`: opens the graph of the repo the options name and answers,
/// as JSON with --json, else as the freshness lines and the answer's lines.
pub(crate) fn answer_read(
    values: &Parsed,
    here: &Here,
    answer: impl FnOnce(&GraphRead) -> Result<Value, Fail>,
    to_lines: fn(&Value) -> Vec<String>,
) -> Result<Out, Fail> {
    let name_repo = values.text("repo").is_some();
    let top = repo::repo_top(here, values.text("repo")).map_err(Fail::Failure)?;
    let advised = |fail: Fail| {
        let file = repo::graph_file(&here.env, &top);
        fail.with_damage_advice(OnDamage::Export, &file, &top, name_repo)
    };
    let read = repo::open_read(&here.env, &top, values.text("ref"), false, name_repo)
        .map_err(|error| advised(error.into()))?;
    let result = read.answer(answer(&read).map_err(advised)?);
    if values.flag("json") {
        return Ok(vec![js_json::stringify_indented(&result, "  ")]);
    }
    let mut out = read.freshness.lines(name_repo);
    out.extend(to_lines(&result));
    Ok(vec![out.join("\n")])
}

/// `Number(text)` as JavaScript reads a string: blank is 0, and text that is no number is NaN.
pub fn js_number(text: &str) -> f64 {
    let text = js_trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            if digits.is_empty() {
                return f64::NAN;
            }
            let mut n = 0.0f64;
            for c in digits.chars() {
                let Some(digit) = c.to_digit(radix) else {
                    return f64::NAN;
                };
                n = n * f64::from(radix) + f64::from(digit);
            }
            return n;
        }
    }
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    if unsigned == "Infinity" {
        return if text.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        };
    }
    let (mantissa, exponent) = match unsigned.find(['e', 'E']) {
        Some(at) => (&unsigned[..at], Some(&unsigned[at + 1..])),
        None => (unsigned, None),
    };
    let digits = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit());
    let mantissa_ok = match mantissa.split_once('.') {
        Some((whole, fraction)) => {
            (digits(whole) || whole.is_empty())
                && (digits(fraction) || fraction.is_empty())
                && !(whole.is_empty() && fraction.is_empty())
        }
        None => digits(mantissa),
    };
    let exponent_ok = exponent.is_none_or(|e| digits(e.strip_prefix(['+', '-']).unwrap_or(e)));
    if !(mantissa_ok && exponent_ok) {
        return f64::NAN;
    }
    text.parse::<f64>().unwrap_or(f64::NAN)
}

/// `Number.isSafeInteger(n)`.
fn is_safe_integer(n: f64) -> bool {
    n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0
}

/// `wholeNumber(name, value, min, max)`: a whole number option, or `None` when not given.
pub(crate) fn whole_number(
    name: &str,
    value: Option<&str>,
    min: f64,
    max: Option<f64>,
) -> Result<Option<f64>, Fail> {
    let Some(value) = value else {
        return Ok(None);
    };
    let n = js_number(value);
    if !(!js_trim(value).is_empty()
        && is_safe_integer(n)
        && n >= min
        && max.is_none_or(|max| n <= max))
    {
        let ceiling = max.map_or(String::new(), |max| {
            format!(" to {}", js_json::number_text(max))
        });
        return Err(usage_error(format!(
            "--{name} must be a whole number from {}{ceiling}, got {value}",
            js_json::number_text(min)
        )));
    }
    Ok(Some(n))
}

pub(crate) fn help(usage: &str) -> Result<Out, Fail> {
    Ok(vec![usage.to_string()])
}

/// The note an empty lookup adds: `notReadNote(db, layer, asked)`.
fn not_read_note(read: &GraphRead, asked: Option<&str>) -> Result<Map<String, Value>, Fail> {
    Ok(read.graph.not_read_note(&read.layer, asked)?)
}

fn is_empty_list(answer: &Value, key: &str) -> bool {
    answer
        .get(key)
        .and_then(Value::as_array)
        .is_some_and(Vec::is_empty)
}

fn find(args: &[String], here: &Here) -> Result<Out, Fail> {
    let values = parse(args, &[REF])?;
    if values.flag("help") {
        return help(usage::FIND_USAGE);
    }
    let query = js_trim(&values.positionals.join(" ")).to_string();
    if query.is_empty() {
        return Err(usage_error(
            "find needs a query: a symbol's name, a path, or words",
        ));
    }
    answer_read(
        &values,
        here,
        |read| find_answer(read, &query, None, None),
        lines::find_lines,
    )
}

/// The find answer of the command line and of code_graph_find: the hits, with the query's common words
/// when the hits match no other word of it, or with no hit, the nearest names and what the graph does not read.
pub fn find_answer(
    read: &GraphRead,
    query: &str,
    k: Option<f64>,
    areas: Option<&read::AreaOptions>,
) -> Result<Value, Fail> {
    let (hits, common) = read::search(&read.graph, &read.layer, query, k, areas)?;
    let mut answer = Map::new();
    let empty = hits.is_empty();
    answer.insert("hits".into(), value(hits)?);
    if !common.is_empty() {
        answer.insert("onlyCommonWords".into(), value(common)?);
    }
    if !empty {
        return Ok(Value::Object(answer));
    }
    let nearest = read::nearest_names(&read.graph, &read.layer, query, areas)?;
    if !nearest.is_empty() {
        answer.insert("nearest".into(), value(nearest)?);
    }
    Ok(with_note(Value::Object(answer), not_read_note(read, None)?))
}

/// The symbol answer: the cards, or with none, the note for the path or name asked.
pub fn symbol_answer(read: &GraphRead, name: &str, path: Option<&str>) -> Result<Value, Fail> {
    let result = value(read::lookup_symbol(&read.graph, &read.layer, name, path)?)?;
    if !is_empty_list(&result, "cards") {
        return Ok(result);
    }
    Ok(with_note(
        result,
        not_read_note(read, Some(path.unwrap_or(name)))?,
    ))
}

/// The scope answer: the draft, with the note when it holds no file and no test.
pub fn scope_answer(read: &GraphRead, options: &read::ScopeOptions) -> Result<Value, Fail> {
    let result = value(read::scope(&read.graph, &read.layer, options)?)?;
    if is_empty_list(&result, "files") && is_empty_list(&result, "tests") {
        return Ok(with_note(result, not_read_note(read, None)?));
    }
    Ok(result)
}

/// The impact answer: with the note when the name is no symbol and no candidates share it.
pub fn impact_answer(read: &GraphRead, name: &str, options: &ImpactOptions) -> Result<Value, Fail> {
    let result = value(read::impact(&read.graph, &read.layer, name, options)?)?;
    let no_symbol = result.get("symbol").is_none_or(Value::is_null);
    let no_candidates = result
        .get("miss")
        .and_then(|miss| miss.get("candidates"))
        .is_none();
    if no_symbol && no_candidates {
        let asked = options.path.as_deref().unwrap_or(name);
        return Ok(with_note(result, not_read_note(read, Some(asked))?));
    }
    Ok(result)
}

fn symbol(args: &[String], here: &Here) -> Result<Out, Fail> {
    let values = parse(args, &[REF, text("path")])?;
    if values.flag("help") {
        return help(usage::SYMBOL_USAGE);
    }
    if values.positionals.len() != 1 || js_trim(&values.positionals[0]).is_empty() {
        return Err(usage_error(format!(
            "symbol takes one symbol name or file path, got {}",
            values.positionals.len()
        )));
    }
    let name = values.positionals[0].clone();
    let path = values.text("path").map(str::to_string);
    answer_read(
        &values,
        here,
        |read| symbol_answer(read, &name, path.as_deref()),
        lines::symbol_lines,
    )
}

fn scope(args: &[String], here: &Here) -> Result<Out, Fail> {
    let values = parse(
        args,
        &[REF, text("objective"), texts("anchor"), text("path")],
    )?;
    if values.flag("help") {
        return help(usage::SCOPE_USAGE);
    }
    if !values.positionals.is_empty() {
        return Err(usage_error(format!(
            "scope takes its objective as --objective <text>, got {}",
            values.positionals.join(" ")
        )));
    }
    let objective = values.text("objective").unwrap_or("").to_string();
    let anchors = values
        .texts("anchor")
        .map(<[String]>::to_vec)
        .unwrap_or_default();
    if js_trim(&objective).is_empty() && anchors.is_empty() {
        return Err(usage_error(
            "scope needs --objective <text> or at least one --anchor",
        ));
    }
    let options = read::ScopeOptions {
        objective,
        anchors,
        path: values.text("path").map(str::to_string),
        ..Default::default()
    };
    answer_read(
        &values,
        here,
        |read| scope_answer(read, &options),
        lines::scope_lines,
    )
}

fn map(args: &[String], here: &Here) -> Result<Out, Fail> {
    let values = parse(args, &[REF, text("depth")])?;
    if values.flag("help") {
        return help(usage::MAP_USAGE);
    }
    if values.positionals.len() > 1 {
        return Err(usage_error(format!(
            "map takes at most one directory, got {}",
            values.positionals.len()
        )));
    }
    let depth = values.text("depth").map(js_number);
    if let Some(depth) = depth
        && !(depth.is_finite() && depth.fract() == 0.0 && (1.0..=20.0).contains(&depth))
    {
        return Err(usage_error(format!(
            "--depth must be a whole number from 1 to 20, got {}",
            values.text("depth").unwrap_or_default()
        )));
    }
    let start = values.positionals.first().cloned();
    answer_read(
        &values,
        here,
        |read| {
            value(read::project_map(
                &read.graph,
                &read.layer,
                start.as_deref(),
                depth,
            )?)
        },
        lines::map_lines,
    )
}

/// The stats answer: what the graph holds, as `statsOf` gives it.
pub fn stats_answer(read: &GraphRead) -> Result<Value, Fail> {
    value(read::stats(&read.graph, &read.layer)?)
}

fn stats(args: &[String], here: &Here) -> Result<Out, Fail> {
    let values = parse(args, &[REF])?;
    if values.flag("help") {
        return help(usage::STATS_USAGE);
    }
    if !values.positionals.is_empty() {
        return Err(usage_error(format!(
            "stats takes no arguments, got {}",
            values.positionals.join(" ")
        )));
    }
    answer_read(&values, here, stats_answer, lines::stats_lines)
}

fn edges(args: &[String], here: &Here) -> Result<Out, Fail> {
    let values = parse(
        args,
        &[
            REF,
            text("from"),
            text("to"),
            text("kind"),
            text("imports"),
            text("from-code-type"),
            text("to-code-type"),
            text("limit"),
            text("offset"),
        ],
    )?;
    if values.flag("help") {
        return help(usage::EDGES_USAGE);
    }
    if !values.positionals.is_empty() {
        return Err(usage_error(format!(
            "edges takes its areas as --from and --to, got {}",
            values.positionals.join(" ")
        )));
    }
    let choice = |option: &str, allowed: [&str; 2]| match values.text(option) {
        Some(value) if !allowed.contains(&value) => Err(usage_error(format!(
            "--{option} must be {}, got {value}",
            allowed.join(" or ")
        ))),
        value => Ok(value.map(str::to_string)),
    };
    let kind = choice("kind", area_edges::AREA_EDGE_KINDS)?;
    let imports = choice("imports", area_edges::IMPORT_USES)?;
    if imports.is_some() && kind.as_deref() == Some("call") {
        return Err(usage_error(
            "--imports lists imports alone, so it does not go with --kind call".to_string(),
        ));
    }
    let options = AreaEdgesOptions {
        from: values.text("from").map(str::to_string),
        to: values.text("to").map(str::to_string),
        kind,
        imports,
        from_code_type: choice("from-code-type", area_edges::CODE_TYPES)?,
        to_code_type: choice("to-code-type", area_edges::CODE_TYPES)?,
        limit: whole_number("limit", values.text("limit"), 1.0, Some(100.0))?,
        offset: whole_number("offset", values.text("offset"), 0.0, None)?,
    };
    answer_read(
        &values,
        here,
        |read| {
            value(area_edges::area_edges_of(
                &read.graph,
                &read.layer,
                &options,
            )?)
        },
        lines::area_edges_lines,
    )
}

/// `UNRESOLVED_CALL_REASONS` of src/index.ts.
pub const UNRESOLVED_CALL_REASONS: [&str; 8] = [
    "indirect",
    "untyped-receiver",
    "no-declaration",
    "tool-error",
    "ambiguous",
    "outside-type-only",
    "outside-produced",
    "not-stated",
];

fn unresolved_command(args: &[String], here: &Here) -> Result<Out, Fail> {
    let values = parse(
        args,
        &[
            REF,
            text("by"),
            text("reason"),
            text("name"),
            text("area"),
            texts("skip-area"),
            text("limit"),
            text("offset"),
            text("sites"),
        ],
    )?;
    if values.flag("help") {
        return help(usage::UNRESOLVED_USAGE);
    }
    if !values.positionals.is_empty() {
        return Err(usage_error(format!(
            "unresolved takes no arguments, got {}",
            values.positionals.join(" ")
        )));
    }
    let by = values.text("by").unwrap_or("reason").to_string();
    if !["reason", "name"].contains(&by.as_str()) {
        return Err(usage_error(format!(
            "--by must be reason or name, got {by}"
        )));
    }
    if let Some(reason) = values.text("reason")
        && !UNRESOLVED_CALL_REASONS.contains(&reason)
    {
        return Err(usage_error(format!(
            "--reason must be one of {}, got {reason}",
            UNRESOLVED_CALL_REASONS.join(", ")
        )));
    }
    let options = UnresolvedOptions {
        by: Some(by),
        reason: values.text("reason").map(str::to_string),
        name: values.text("name").map(str::to_string),
        area: values.text("area").map(str::to_string),
        skip_areas: values.texts("skip-area").map(<[String]>::to_vec),
        limit: whole_number("limit", values.text("limit"), 1.0, Some(100.0))?,
        offset: whole_number("offset", values.text("offset"), 0.0, None)?,
        sites: whole_number("sites", values.text("sites"), 1.0, Some(100.0))?,
    };
    answer_read(
        &values,
        here,
        |read| {
            value(unresolved::unresolved_calls_of(
                &read.graph,
                &read.layer,
                &options,
            )?)
        },
        lines::unresolved_lines,
    )
}

/// `DUPLICATE_KINDS` of src/index.ts.
const DUPLICATE_KINDS: [&str; 8] = [
    "type",
    "function",
    "method",
    "field",
    "global_variable",
    "data_source",
    "setting",
    "selector",
];

fn duplicates_command(args: &[String], here: &Here) -> Result<Out, Fail> {
    let values = parse(
        args,
        &[
            REF,
            text("by"),
            text("kind"),
            text("min"),
            text("area"),
            texts("skip-area"),
            text("limit"),
            text("offset"),
        ],
    )?;
    if values.flag("help") {
        return help(usage::DUPLICATES_USAGE);
    }
    if !values.positionals.is_empty() {
        return Err(usage_error(format!(
            "duplicates takes no arguments, got {}",
            values.positionals.join(" ")
        )));
    }
    if let Some(by) = values.text("by")
        && !["name", "signature"].contains(&by)
    {
        return Err(usage_error(format!(
            "--by must be one of name, signature, got {by}"
        )));
    }
    if let Some(kind) = values.text("kind")
        && !DUPLICATE_KINDS.contains(&kind)
    {
        return Err(usage_error(format!(
            "--kind must be one of {}, got {kind}",
            DUPLICATE_KINDS.join(", ")
        )));
    }
    let options = DuplicatesOptions {
        by: values.text("by").map(str::to_string),
        kind: values.text("kind").map(str::to_string),
        min: whole_number("min", values.text("min"), 2.0, Some(1000.0))?,
        area: values.text("area").map(str::to_string),
        skip_areas: values.texts("skip-area").map(<[String]>::to_vec),
        limit: whole_number("limit", values.text("limit"), 1.0, Some(100.0))?,
        offset: whole_number("offset", values.text("offset"), 0.0, Some(100_000.0))?,
    };
    answer_read(
        &values,
        here,
        |read| {
            value(duplicates::duplicates_of(
                &read.graph,
                &read.layer,
                &options,
            )?)
        },
        lines::duplicates_lines,
    )
}

const DEAD_CODE_CATEGORIES: [&str; 4] = ["unused", "test-only", "file-local", "unwritten-table"];
const DEAD_CODE_KINDS: [&str; 4] = ["function", "method", "type", "data_source"];

fn dead(args: &[String], here: &Here) -> Result<Out, Fail> {
    let values = parse(
        args,
        &[
            REF,
            text("category"),
            text("kind"),
            text("area"),
            texts("skip-area"),
            text("limit"),
            text("offset"),
        ],
    )?;
    if values.flag("help") {
        return help(usage::DEAD_USAGE);
    }
    if !values.positionals.is_empty() {
        return Err(usage_error(format!(
            "dead takes no arguments, got {}",
            values.positionals.join(" ")
        )));
    }
    if let Some(category) = values.text("category")
        && !DEAD_CODE_CATEGORIES.contains(&category)
    {
        return Err(usage_error(format!(
            "--category must be one of {}, got {category}",
            DEAD_CODE_CATEGORIES.join(", ")
        )));
    }
    if let Some(kind) = values.text("kind")
        && !DEAD_CODE_KINDS.contains(&kind)
    {
        return Err(usage_error(format!(
            "--kind must be one of {}, got {kind}",
            DEAD_CODE_KINDS.join(", ")
        )));
    }
    let options = DeadCodeOptions {
        category: values.text("category").map(str::to_string),
        kind: values.text("kind").map(str::to_string),
        area: values.text("area").map(str::to_string),
        skip: values.texts("skip-area").map(<[String]>::to_vec),
        limit: whole_number("limit", values.text("limit"), 1.0, Some(200.0))?,
        offset: whole_number("offset", values.text("offset"), 0.0, None)?,
    };
    answer_read(
        &values,
        here,
        |read| value(dead_code::dead_code_of(&read.graph, &read.layer, &options)?),
        lines::dead_lines,
    )
}

fn impact(args: &[String], here: &Here) -> Result<Out, Fail> {
    let values = parse(
        args,
        &[
            REF,
            text("path"),
            text("depth"),
            flag("include-possible"),
            flag("unreachable"),
            text("limit"),
            text("offset"),
        ],
    )?;
    if values.flag("help") {
        return help(usage::IMPACT_USAGE);
    }
    if values.positionals.len() != 1 || js_trim(&values.positionals[0]).is_empty() {
        return Err(usage_error(format!(
            "impact takes one symbol name or file path, got {}",
            values.positionals.len()
        )));
    }
    let name = values.positionals[0].clone();
    let options = ImpactOptions {
        path: values.text("path").map(str::to_string),
        max_depth: whole_number("depth", values.text("depth"), 1.0, None)?,
        include_possible: Some(values.flag("include-possible")),
        unreachable: Some(values.flag("unreachable")),
        limit: whole_number("limit", values.text("limit"), 1.0, Some(500.0))?,
        offset: whole_number("offset", values.text("offset"), 0.0, None)?,
    };
    answer_read(
        &values,
        here,
        |read| impact_answer(read, &name, &options),
        lines::impact_lines,
    )
}

/// `concept <subcommand>`: what the graph's concepts are asked, and the writes of one.
fn concept(args: &[String], here: &Here) -> Result<Out, Fail> {
    match args.split_first() {
        Some((subcommand, rest)) => match subcommand.as_str() {
            "list" => crate::concept_list::list(rest, here),
            "set" => crate::declare::concept_set(rest, here),
            "remove" => crate::declare::concept_remove(rest, here),
            "--help" | "-h" => help(usage::CONCEPT_USAGE),
            other => Err(usage_error(format!("concept has no subcommand {other}"))),
        },
        None => Err(usage_error(
            "concept needs a subcommand: list, set or remove",
        )),
    }
}

fn tests_for(args: &[String], here: &Here) -> Result<Out, Fail> {
    let values = parse(args, &[REF, text("path"), text("limit")])?;
    if values.flag("help") {
        return help(usage::TESTS_FOR_USAGE);
    }
    let names: Vec<String> = values
        .positionals
        .iter()
        .filter(|name| !js_trim(name).is_empty())
        .cloned()
        .collect();
    if names.is_empty() {
        return Err(usage_error(
            "tests-for needs at least one symbol name or file path",
        ));
    }
    let limit = whole_number("limit", values.text("limit"), 1.0, Some(500.0))?;
    answer_read(
        &values,
        here,
        |read| {
            value(read::tests_for(
                &read.graph,
                &read.layer,
                &names,
                values.text("path"),
                limit,
            )?)
        },
        lines::tests_for_lines,
    )
}

fn path(args: &[String], here: &Here) -> Result<Out, Fail> {
    let values = parse(args, &[REF, text("path"), text("max-depth")])?;
    if values.flag("help") {
        return help(usage::PATH_USAGE);
    }
    let positionals = &values.positionals;
    if positionals.len() != 2 || positionals.iter().any(|name| js_trim(name).is_empty()) {
        return Err(usage_error(format!(
            "path takes two symbol names, from and to, got {}",
            positionals.len()
        )));
    }
    let max_depth = whole_number("max-depth", values.text("max-depth"), 1.0, Some(20.0))?;
    let (from, to) = (positionals[0].clone(), positionals[1].clone());
    answer_read(
        &values,
        here,
        |read| {
            value(read::call_paths(
                &read.graph,
                &read.layer,
                &from,
                &to,
                max_depth,
                values.text("path"),
            )?)
        },
        lines::path_lines,
    )
}

#[cfg(test)]
mod tests {
    use super::js_number;

    #[test]
    fn numbers_are_read_as_javascript_reads_them() {
        assert_eq!(js_number(" 5 "), 5.0);
        assert_eq!(js_number(""), 0.0);
        assert_eq!(js_number("0x10"), 16.0);
        assert_eq!(js_number("1e1"), 10.0);
        assert_eq!(js_number("+.5"), 0.5);
        assert_eq!(js_number("5."), 5.0);
        assert_eq!(js_number("-Infinity"), f64::NEG_INFINITY);
        assert!(js_number("inf").is_nan());
        assert!(js_number("1_0").is_nan());
        assert!(js_number("-0x1").is_nan());
        assert!(js_number(".").is_nan());
        assert!(js_number("1e").is_nan());
    }
}
