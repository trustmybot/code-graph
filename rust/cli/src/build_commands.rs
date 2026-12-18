//! The commands that build and set up the graph, `index` and `tools`: the twins of
//! src/cli/index-command.ts and src/cli/tools-command.ts, run in Rust through code-graph-build and
//! code-graph-tools with the same output, refusals and exit codes. The one part that is not Rust is
//! the TypeScript compiler's JS process, which the type-based build of TypeScript and JavaScript
//! runs: its script is `typescript_script`'s, and without one those languages stay name-based and
//! the layer's note says so.
use code_graph_build::database::{layer_row, open_graph_db};
use code_graph_build::git_source::{has_no_commit, resolve_commit};
use code_graph_build::languages::LANGUAGES;
use code_graph_build::layer::{BuildOptions, build_layer};
use code_graph_build::tool_edges::{still_built_with, tool_in};
use code_graph_cli::args::{self, Opt, Parsed, flag, text};
use code_graph_cli::commands::Fail;
use code_graph_cli::repo::{self, BASE_LAYER, PROGRAM};
use code_graph_cli::usage;
use code_graph_extract::settings::FORMATS;
use code_graph_read::{EXTRACTOR_VERSION, Graph, js_json, text as lines};
use code_graph_tools::{
    CopyPlaces, Fetched, InstallResult, LanguageTool, ToolCopy, ToolOf, install_tool, machine_places,
    missing_tools, tool_line, tool_rows,
};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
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
}

/// The environment variable that names the TypeScript compiler's process script, as the addon's
/// caller names it with the `typescriptScript` option.
pub const TYPESCRIPT_SCRIPT_ENV: &str = "CODE_GRAPH_TYPESCRIPT_SCRIPT";

/// The process script's path inside a package: src/languages/typescript/process.ts.
const PROCESS_SCRIPT: [&str; 4] = ["src", "languages", "typescript", "process.ts"];

/// The script a package ships beside the binary.
const SHIPPED_SCRIPT: &str = "typescript-process.js";

/// The TypeScript compiler's process script: the one `CODE_GRAPH_TYPESCRIPT_SCRIPT` names, else
/// the one beside the binary (`typescript-process.js` in its folder, or process.ts of the package
/// the binary was built in); `None` when there is none.
fn typescript_script(env: &HashMap<String, String>) -> Option<String> {
    if let Some(script) = env.get(TYPESCRIPT_SCRIPT_ENV).filter(|s| !s.is_empty()) {
        return Some(script.clone());
    }
    let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
    let shipped = exe.parent()?.join(SHIPPED_SCRIPT);
    if shipped.is_file() {
        return Some(shipped.to_string_lossy().into_owned());
    }
    exe.ancestors().find_map(|dir| {
        let script: PathBuf = PROCESS_SCRIPT
            .iter()
            .fold(dir.to_path_buf(), |p, part| p.join(part));
        (script.is_file() && dir.join("package.json").is_file())
            .then(|| script.to_string_lossy().into_owned())
    })
}

fn environment() -> HashMap<String, String> {
    std::env::vars().collect()
}

fn parse(args: &[String], options: &[Opt]) -> Result<Parsed, Fail> {
    args::parse(args, options).map_err(Fail::Usage)
}

const NAME_BASED: &str = "name-based";
const TYPE_BASED: &str = "type-based";

/// `strategyOf`: the strategy --strategy names, type-based when absent.
fn strategy_of(value: Option<&str>) -> Result<String, Fail> {
    match value {
        None => Ok(TYPE_BASED.to_string()),
        Some(name) if name == NAME_BASED || name == TYPE_BASED => Ok(name.to_string()),
        Some(name) => Err(Fail::Usage(format!(
            "--strategy must be {NAME_BASED} or {TYPE_BASED}, got {name}"
        ))),
    }
}

/// `indexCommand(args)`.
pub fn index(args: &[String], cwd: &Path) -> Result<Done, Fail> {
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
    let repo = repo::repo_top(cwd, values.text("repo")).map_err(Fail::Failure)?;
    let reference = values.text("ref").unwrap_or("HEAD");
    let json = values.flag("json");
    if values.text("ref").is_none() && has_no_commit(&repo) {
        // The graph is built from a commit, and there is none yet.
        return Ok(Done::out(vec![if json {
            stringify(&json!({ "repo": repo, "skipped": "no commit yet" }))
        } else {
            format!(
                "Skipped {repo}: no commit yet; the first {} after its first commit builds its code graph.",
                repo::index_command_text(&repo, reference, name_repo)
            )
        }]));
    }
    let commit = resolve_commit(&repo, reference)
        .ok_or_else(|| Fail::Failure(format!("{reference} names no commit in {repo}")))?;
    let file = repo::graph_file(&repo);
    let mut db = open_graph_db(Path::new(&file), PROGRAM).map_err(Fail::Failure)?;
    // The folder ignores itself, so `git add .` never stages the graph and the repo's own
    // .gitignore is left alone; a folder an earlier index made without one gets it now.
    let ignore = Path::new(&file).with_file_name(".gitignore");
    if !ignore.exists() {
        std::fs::write(&ignore, "*\n")
            .map_err(|error| Fail::Failure(format!("{}: {error}", ignore.display())))?;
    }
    let env = environment();
    let places = machine_places(&env, PROGRAM);
    let held = layer_row(&db, BASE_LAYER).map_err(|e| Fail::Failure(e.to_string()))?;
    let current = held.is_some_and(|held| {
        held.commit_sha == commit
            && held.extractor == EXTRACTOR_VERSION
            && held.strategy == strategy
            && (held.strategy != TYPE_BASED
                || still_built_with(&repo, held.built_with.as_deref(), &places))
    });
    if !values.flag("force") && current {
        return Ok(Done::out(vec![if json {
            stringify(
                &json!({ "repo": repo, "ref": reference, "commit": commit, "current": true, "strategy": strategy }),
            )
        } else {
            format!(
                "The code graph of {repo} is current: built from {reference} at {} by this {PROGRAM}; nothing to build (--force builds it again).",
                &commit[..commit.len().min(12)]
            )
        }]));
    }
    let options = BuildOptions {
        force: true,
        program: Some(PROGRAM.to_string()),
        strategy: Some(strategy),
        places: Some(places),
        typescript_script: typescript_script(&env),
    };
    let stats =
        build_layer(&mut db, &repo, &commit, BASE_LAYER, &options).map_err(Fail::Failure)?;
    drop(db);
    let graph = Graph::open(&file).map_err(Fail::from)?;
    let languages = code_graph_read::language_counts(&graph, BASE_LAYER).map_err(Fail::from)?;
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
        return Ok(Done::out(vec![stringify(&Value::Object(answer))]));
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
    Ok(Done::out(out))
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
        None if FORMATS.contains(&language) => ToolOf::KeysOnly,
        None => ToolOf::NoTool,
    }
}

/// `toolsCommand(args)`.
pub fn tools(args: &[String], cwd: &Path) -> Result<Done, Fail> {
    let values = parse(args, &[])?;
    if values.flag("help") {
        return Ok(Done::out(vec![usage::TOOLS_USAGE.to_string()]));
    }
    let places = machine_places(&environment(), PROGRAM);
    // The repo the build would read, so the report and the install name the tool it runs.
    let repo = PathBuf::from(repo::resolve(cwd, values.text("repo").unwrap_or(".")));
    let tool_of = |language: &str| tool_in(language, &places, Some(&repo));
    match values.positionals.split_first() {
        Some((action, languages)) if action == "install" => {
            return install_tools(languages, &values, cwd, &places, &tool_of);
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
fn indexed_languages(cwd: &Path, repo_option: Option<&str>) -> Result<Vec<String>, Fail> {
    let repo = repo::repo_top(cwd, repo_option).map_err(Fail::Failure)?;
    let refusal = || {
        Fail::Failure(format!(
            "no indexed code in {repo} to read the languages of; run {}, or name a language: `{PROGRAM} tools install <language>`",
            repo::index_command_text(&repo, "HEAD", repo_option.is_some())
        ))
    };
    let file = repo::graph_file(&repo);
    if !Path::new(&file).exists() {
        return Err(refusal());
    }
    let db = open_graph_db(Path::new(&file), PROGRAM).map_err(Fail::Failure)?;
    let failure = |e: rusqlite::Error| Fail::Failure(e.to_string());
    let indexed = db
        .prepare("SELECT 1 FROM layers WHERE layer = 'base'")
        .and_then(|mut query| query.exists([]))
        .map_err(failure)?;
    if !indexed {
        return Err(refusal());
    }
    code_graph_tools::base_languages(&db).map_err(failure)
}

/// Downloads an address, as `fetch` does for an install.
fn fetch(url: &str) -> Fetched {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .build()
        .into();
    match agent.get(url).call() {
        Ok(mut response) => {
            let status = response.status().as_u16();
            match response
                .body_mut()
                .with_config()
                .limit(u64::MAX)
                .read_to_vec()
            {
                Ok(body) => Fetched::Response { status, body },
                Err(error) => Fetched::Failed(error.to_string()),
            }
        }
        Err(error) => Fetched::Failed(error.to_string()),
    }
}

/// `installTools`: installs each tool the languages miss; a tool the find order finds a copy of is
/// not installed again, and a language's own command never is.
fn install_tools(
    named: &[String],
    values: &Parsed,
    cwd: &Path,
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
        indexed_languages(cwd, values.text("repo"))?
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
