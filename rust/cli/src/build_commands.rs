//! The commands that build and set up the graph, `index` and `tools`, run in Rust through
//! code-graph-build and code-graph-tools. The one part that is not Rust is
//! the TypeScript compiler's JS process, which the type-based build of TypeScript and JavaScript
//! runs: its script is `typescript_script`'s, and without one those languages stay name-based and
//! the layer's note says so. A type-based `index` first installs the pinned tool of each language of
//! the commit that the find order finds no copy of, as `tools install` does.
use code_graph_build::database::{BASE_LAYER, open_graph_db, recheck_against_current};
use code_graph_build::git_source::{has_no_commit, resolve_commit};
use code_graph_build::languages::LANGUAGES;
use code_graph_build::layer::{BuildOptions, build_layer};
use code_graph_build::tool_edges::tool_in;
use code_graph_cli::args::{self, Opt, Parsed, flag, text};
use code_graph_cli::build_setup::{
    Downloads, TYPE_BASED, ignore_graph_folder, install_build_tools, strategy_of, typescript_script,
};
use code_graph_cli::commands::Fail;
use code_graph_cli::repo::{self, Here, OnDamage, PROGRAM};
use code_graph_cli::usage;
use code_graph_extract::holds_no_code;
use code_graph_read::{Graph, GraphError, js_json, text as lines};
use code_graph_tools::{
    CopyPlaces, InstallResult, LanguageTool, ProcessEnv, ToolCopy, ToolOf, install_tool,
    machine_places, missing_tools, tool_line, tool_rows,
};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

/// What a build command writes and its exit code.
pub struct Done {
    pub out: Vec<String>,
    pub err: Vec<String>,
    pub code: u8,
}

impl Done {
    fn out(out: Vec<String>) -> Self {
        Done {
            out,
            err: Vec::new(),
            code: 0,
        }
    }

    /// What succeeded, with what it says on the error stream: the tools a build installed or could not.
    fn with_err(out: Vec<String>, err: Vec<String>) -> Self {
        Done { out, err, code: 0 }
    }
}

fn parse(args: &[String], options: &[Opt]) -> Result<Parsed, Fail> {
    args::parse(args, options).map_err(Fail::Usage)
}

/// `indexCommand(args)`.
pub fn index(args: &[String], here: &Here) -> Result<Done, Fail> {
    let values = parse(args, &[text("ref"), text("strategy"), flag("force")])?;
    if values.flag("help") {
        return Ok(Done::out(vec![usage::INDEX_USAGE.to_string()]));
    }
    if !values.positionals.is_empty() {
        return Err(Fail::Usage(format!(
            "index takes no arguments, got {}",
            values.positionals.join(" ")
        )));
    }
    let strategy = strategy_of(values.text("strategy"))?;
    let name_repo = values.text("repo").is_some();
    let repo = repo::repo_top(here, values.text("repo")).map_err(Fail::Failure)?;
    let reference = values.text("ref").unwrap_or("HEAD");
    if values.text("ref").is_none() && has_no_commit(&here.env, &repo) {
        // The graph is built from a commit, and there is none yet.
        return Ok(Done::out(vec![if values.flag("json") {
            stringify(&json!({ "repo": repo, "skipped": "no commit yet" }))
        } else {
            format!(
                "Skipped {repo}: no commit yet; the first {} after its first commit builds its code graph.",
                repo::index_command_text(&repo, reference, name_repo)
            )
        }]));
    }
    let commit = resolve_commit(&here.env, &repo, reference)
        .ok_or_else(|| Fail::Failure(format!("{reference} names no commit in {repo}")))?;
    let own_layer = repo::own_layer(&here.env, &repo).ok_or_else(|| {
        Fail::Failure(format!(
            "git does not say which checkout {repo} is, so there is no layer to build; run `git -C {repo} rev-parse --git-dir --git-common-dir` to see why"
        ))
    })?;
    let file = repo::graph_file(&here.env, &repo);
    let asked = Asked {
        repo: repo.clone(),
        reference,
        commit,
        own_layer,
        strategy,
        force: values.flag("force"),
        json: values.flag("json"),
    };
    index_into(&here.env, &file, asked)
        .map_err(|fail| fail.with_damage_advice(OnDamage::Export, &file, &repo, name_repo))
}

/// What an `index` was asked to build.
struct Asked<'a> {
    repo: String,
    reference: &'a str,
    commit: String,
    own_layer: String,
    strategy: String,
    force: bool,
    json: bool,
}

/// Builds what was asked in the graph file `file`, unless it holds that already.
fn index_into(env: &ProcessEnv, file: &str, asked: Asked) -> Result<Done, Fail> {
    let Asked {
        repo,
        reference,
        commit,
        own_layer,
        strategy,
        force,
        json,
    } = asked;
    let sql_failure = |e: rusqlite::Error| Fail::from(GraphError::from(e));
    let mut db = open_graph_db(Path::new(file), PROGRAM)?;
    ignore_graph_folder(file).map_err(Fail::Failure)?;
    let places = machine_places(env, PROGRAM);
    // Before the layer is judged current, so a tool installed now makes a layer built without it stale.
    let (installed, failed) = if strategy == TYPE_BASED {
        let downloads = Downloads::now();
        install_build_tools(&repo, &commit, &places, &|url: &str| downloads.fetch(url))
    } else {
        Default::default()
    };
    let mut err: Vec<String> = installed;
    err.extend(failed.iter().map(|line| format!("{PROGRAM}: {line}")));
    let typescript_script = typescript_script(env);
    // The checkout's own layer, or a host's `base` a read would answer from just as well.
    let current = if force {
        None
    } else {
        let script = typescript_script.as_deref();
        repo::current_layer(&db, &repo, &commit, &strategy, &places, script).map_err(sql_failure)?
    };
    if let Some(layer) = current {
        // Before a layer is dropped: the rows may follow the one to go, which is then built last no more.
        recheck_against_current(&mut db, PROGRAM, (env, &repo), &layer, &commit)?;
        repo::drop_gone_checkouts(env, &mut db, &repo).map_err(sql_failure)?;
        return Ok(Done::with_err(
            vec![if json {
                stringify(
                    &json!({ "repo": repo, "ref": reference, "commit": commit, "current": true, "layer": layer, "strategy": strategy }),
                )
            } else if layer == BASE_LAYER {
                format!(
                    "The code graph of {repo} is current: its layer {layer} was built from {reference} at {} by this {PROGRAM}; nothing to build (--force builds this checkout's own layer).",
                    &commit[..commit.len().min(12)]
                )
            } else {
                format!(
                    "The code graph of {repo} is current: built from {reference} at {} by this {PROGRAM}; nothing to build (--force builds it again).",
                    &commit[..commit.len().min(12)]
                )
            }],
            err,
        ));
    }
    let options = BuildOptions {
        force: true,
        program: Some(PROGRAM.to_string()),
        strategy: Some(strategy),
        places: Some(places),
        typescript_script,
    };
    let stats = build_layer(&mut db, &repo, &commit, &own_layer, &options)?;
    // After the build, which reuses the parses the dropped layers held.
    repo::drop_gone_checkouts(env, &mut db, &repo).map_err(sql_failure)?;
    drop(db);
    let graph = Graph::open(file).map_err(Fail::from)?;
    let languages = code_graph_read::language_counts(&graph, &own_layer).map_err(Fail::from)?;
    let stats = serde_json::to_value(&stats).map_err(|e| Fail::Failure(e.to_string()))?;
    let languages = serde_json::to_value(&languages).map_err(|e| Fail::Failure(e.to_string()))?;
    if json {
        let mut answer = Map::new();
        answer.insert("repo".into(), Value::String(repo));
        answer.insert("ref".into(), Value::String(reference.to_string()));
        answer.insert("current".into(), Value::Bool(false));
        if let Value::Object(stats) = stats {
            answer.extend(stats);
        }
        answer.insert("languages".into(), languages);
        return Ok(Done::with_err(vec![stringify(&Value::Object(answer))], err));
    }
    let mut out = vec![lines::indexed_line(reference, &stats)];
    // Every part of the layer's note, of either kind, as written.
    if let Some(Value::String(note)) = stats.get("strategyNote") {
        out.push(format!("Note: {note}"));
    }
    let line = language_counts_line(&languages);
    if !line.is_empty() {
        out.push(line);
    }
    Ok(Done::with_err(out, err))
}

/// `languageCountsLine`: each language with its files, the files of no language as "no language".
fn language_counts_line(counts: &Value) -> String {
    counts
        .as_array()
        .map(|counts| {
            counts
                .iter()
                .map(|count| {
                    let language = count
                        .get("language")
                        .and_then(Value::as_str)
                        .unwrap_or("no language");
                    let files = js_json::display(count.get("files"));
                    format!("{language} {files}")
                })
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default()
}

fn stringify(value: &Value) -> String {
    js_json::stringify_indented(value, "  ")
}

/// What a language has for a tool, as the tools report reads it for the places and the repo at or
/// above `repo`.
fn report_tool_of(language: &str, places: &CopyPlaces, repo: &Path) -> ToolOf {
    match tool_in(language, places, Some(repo)) {
        Some(tool) => ToolOf::Tool(tool),
        None if holds_no_code(language) => ToolOf::NoCode,
        None => ToolOf::NoTool,
    }
}

/// `toolsCommand(args)`.
pub fn tools(args: &[String], here: &Here) -> Result<Done, Fail> {
    let values = parse(args, &[])?;
    if values.flag("help") {
        return Ok(Done::out(vec![usage::TOOLS_USAGE.to_string()]));
    }
    let places = machine_places(&here.env, PROGRAM);
    // The repo the build would read, so the report and the install name the tool it runs.
    let repo = PathBuf::from(repo::resolve(&here.cwd, values.text("repo").unwrap_or(".")));
    let tool_of = |language: &str| tool_in(language, &places, Some(&repo));
    match values.positionals.split_first() {
        Some((action, languages)) if action == "install" => {
            return install_tools(languages, &values, here, &places, &tool_of);
        }
        Some(_) => {
            return Err(Fail::Usage(format!(
                "tools takes no arguments but install, got {}",
                values.positionals.join(" ")
            )));
        }
        None => {}
    }
    // Every language with a tool, so the list says what each would be built with before any index.
    let languages: Vec<String> = LANGUAGES
        .iter()
        .filter(|module| tool_of(module.name).is_some())
        .map(|module| module.name.to_string())
        .collect();
    let rows = tool_rows(
        &languages,
        &|language: &str| report_tool_of(language, &places, &repo),
        &places,
    );
    if values.flag("json") {
        let rows = serde_json::to_value(&rows).map_err(|e| Fail::Failure(e.to_string()))?;
        return Ok(Done::out(vec![stringify(&rows)]));
    }
    Ok(Done::out(vec![
        rows.iter().map(tool_line).collect::<Vec<_>>().join("\n"),
    ]))
}

fn is_language(name: &str) -> bool {
    LANGUAGES.iter().any(|module| module.name == name)
}

/// `indexedLanguages`: the languages of the repo's indexed code; refused when it has no graph yet.
fn indexed_languages(here: &Here, repo_option: Option<&str>) -> Result<Vec<String>, Fail> {
    let repo = repo::repo_top(here, repo_option).map_err(Fail::Failure)?;
    let refusal = || {
        Fail::Failure(format!(
            "no indexed code in {repo} to read the languages of; run {}, or name a language: `{PROGRAM} tools install <language>`",
            repo::index_command_text(&repo, "HEAD", repo_option.is_some())
        ))
    };
    let file = repo::graph_file(&here.env, &repo);
    if !Path::new(&file).exists() {
        return Err(refusal());
    }
    let db = open_graph_db(Path::new(&file), PROGRAM)?;
    let failure = |e: rusqlite::Error| Fail::Failure(e.to_string());
    let head = resolve_commit(&here.env, &repo, "HEAD");
    // One read transaction, so a layer a host drops meanwhile is still read whole.
    let reading = db.unchecked_transaction().map_err(failure)?;
    let layer = repo::read_layer(&here.env, &reading, &repo, head.as_deref())
        .map_err(failure)?
        .ok_or_else(refusal)?;
    code_graph_tools::layer_languages(&reading, &layer).map_err(failure)
}

/// `installTools`: installs each tool the languages miss; a tool the find order finds a copy of is
/// not installed again, and a language's own command never is.
fn install_tools(
    named: &[String],
    values: &Parsed,
    here: &Here,
    places: &CopyPlaces,
    tool_of: &dyn Fn(&str) -> Option<&'static dyn LanguageTool>,
) -> Result<Done, Fail> {
    for name in named {
        if !is_language(name) {
            return Err(Fail::Usage(format!(
                "{name} is not a language {PROGRAM} reads"
            )));
        }
        if let Some(tool) = tool_of(name)
            && let ToolCopy::Program(program) = tool.copy()
            && !program.program_installs
        {
            return Err(Fail::Failure(format!(
                "{name}: {} is the user's own: {PROGRAM} installs a tool, never a language",
                program.what
            )));
        }
    }
    let mut notes: Vec<String> = Vec::new();
    let toolless: Vec<&String> = named
        .iter()
        .filter(|name| tool_of(name).is_none())
        .collect();
    for name in &toolless {
        notes.push(format!(
            "{name} has no language tool: it is resolved name-based, and there is nothing to install"
        ));
    }
    let languages: Vec<String> = if named.is_empty() {
        indexed_languages(here, values.text("repo"))?
    } else {
        named
            .iter()
            .filter(|name| !toolless.contains(name))
            .cloned()
            .collect()
    };
    let mut installed: Vec<Value> = Vec::new();
    let mut failures: Vec<(String, String)> = Vec::new();
    let mut failed = false;
    if !languages.is_empty() {
        let (offers, missing_notes) = missing_tools(&languages, tool_of, places);
        failed = !missing_notes.is_empty();
        if offers.is_empty() && missing_notes.is_empty() {
            notes.push(format!(
                "Nothing to install: the find order finds a copy of the tool of {}; `{PROGRAM} tools` lists whose",
                languages.join(", ")
            ));
        }
        notes.extend(missing_notes);
        let downloads = Downloads::now();
        let fetch = |url: &str| downloads.fetch(url);
        for offer in offers {
            // The tool the offer names, which is what is installed.
            let Some(tool) = offer
                .languages
                .first()
                .and_then(|l| tool_of(l))
                .filter(|tool| tool.name() == offer.tool)
            else {
                continue;
            };
            match install_tool(tool.copy(), places, None, None, &fetch) {
                InstallResult::Installed(path) => installed.push(json!({
                    "tool": offer.tool,
                    "languages": offer.languages,
                    "path": path,
                })),
                InstallResult::Failed(reason) => {
                    failures.push((offer.tool, reason));
                    failed = true;
                }
            }
        }
    }
    let mut out = Vec::new();
    if values.flag("json") {
        let failed_rows: Vec<Value> = failures
            .iter()
            .map(|(tool, reason)| json!({ "tool": tool, "reason": reason }))
            .collect();
        out.push(stringify(&json!({
            "installed": installed,
            "failed": failed_rows,
            "notes": notes,
        })));
    } else {
        out.extend(notes);
        for done in &installed {
            let languages: Vec<&str> = done["languages"]
                .as_array()
                .map(|l| l.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            out.push(format!(
                "Installed {} for {} at {}",
                done["tool"].as_str().unwrap_or_default(),
                languages.join(", "),
                done["path"].as_str().unwrap_or_default()
            ));
        }
    }
    let err = failures
        .iter()
        .map(|(tool, reason)| format!("{PROGRAM}: {tool} was not installed: {reason}"))
        .collect();
    Ok(Done {
        out,
        err,
        code: u8::from(failed),
    })
}
