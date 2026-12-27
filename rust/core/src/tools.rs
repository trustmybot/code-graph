//! The shared tool layer and the Java, Go, C/C++, Rust, Python and TypeScript adapters through the
//! addon (docs/RUST_MIGRATION.md, "Step 3: the build, by type"): code-graph-tools' find order,
//! installs, tools report, javac, Go's type checker, clangd, rust-analyzer, Pyrefly and the
//! TypeScript compiler's process, as JavaScript calls them. Inputs and answers cross as JSON text.
//! A tool's facts hold functions, so a test names a tool the crate has (`{"tool":"javac"}`) or
//! describes one: a program whose report is its standard output, trimmed, supported from the first
//! version number it prints at or above `lowestVersion`; or a library.
use std::collections::HashMap;

use code_graph_cli::build_setup::Downloads;
use code_graph_extract::holds_no_code;
use code_graph_tools::{
    self as tools, Answered, CopyPlaces, Fetched, LanguageTool, LibraryCopy, Opened, ProcessEnv,
    ProgramCopy, ToolCall, ToolCopy, ToolInput, ToolNode, ToolOf, ToolRelease, ToolRow,
    clangd::{self, CLANGD_TOOL},
    go::{self, GO_TYPE_CHECKER},
    java::{self, JAVAC_TOOL},
    kit,
    pyrefly::{self, PYREFLY_TOOL},
    rust::{self as rust_tool, RUST_ANALYZER_TOOL},
    ty::TY_TOOL,
    typescript::{self as typescript_tool, TYPESCRIPT_COMPILER},
};
use napi::bindgen_prelude::{AsyncTask, Buffer, Error, Result, Status};
use napi::{Env, Task};
use napi_derive::napi;
use serde::{Deserialize, Serialize};

fn invalid(what: &str, error: impl std::fmt::Display) -> Error {
    Error::new(
        Status::InvalidArg,
        format!("{what} is not valid JSON of its shape: {error}"),
    )
}

fn to_json<T: Serialize>(value: &T) -> String {
    serde_json::to_string(value).expect("an answer holds only strings, numbers and booleans")
}

fn parse<'a, T: Deserialize<'a>>(what: &str, text: &'a str) -> Result<T> {
    serde_json::from_str(text).map_err(|error| invalid(what, error))
}

/// A tool's facts as a test gives them.
#[derive(Deserialize)]
#[serde(untagged, rename_all = "camelCase")]
enum DescribedCopy {
    Named {
        tool: String,
    },
    #[serde(rename_all = "camelCase")]
    Program {
        program: String,
        what: String,
        version_args: Vec<String>,
        #[serde(default)]
        env: HashMap<String, String>,
        lowest: String,
        lowest_version: String,
        program_installs: bool,
        #[serde(default)]
        release: Option<ToolRelease>,
        #[serde(default)]
        user_places: Option<Vec<String>>,
    },
    Library {
        library: String,
        what: String,
        holds: Vec<String>,
        release: ToolRelease,
    },
}

/// The first version number a report prints, as `\d+(\.\d+)*` finds it.
fn first_version(report: &str) -> Option<&str> {
    let start = report.find(|c: char| c.is_ascii_digit())?;
    let rest = &report[start..];
    let bytes = rest.as_bytes();
    let mut end = 0;
    while end < bytes.len()
        && (bytes[end].is_ascii_digit()
            || (bytes[end] == b'.' && bytes.get(end + 1).is_some_and(u8::is_ascii_digit)))
    {
        end += 1;
    }
    Some(&rest[..end])
}

/// A tool the crate has, by name, or one made from a test's description.
enum CopyOf {
    Javac,
    Go,
    Clangd,
    RustAnalyzer,
    Pyrefly,
    Ty,
    TypeScript,
    Owned(Box<ToolCopy>),
}

impl CopyOf {
    fn get(&self) -> &ToolCopy {
        match self {
            CopyOf::Javac => JAVAC_TOOL.copy(),
            CopyOf::Go => GO_TYPE_CHECKER.copy(),
            CopyOf::Clangd => CLANGD_TOOL.copy(),
            CopyOf::RustAnalyzer => RUST_ANALYZER_TOOL.copy(),
            CopyOf::Pyrefly => PYREFLY_TOOL.copy(),
            CopyOf::Ty => TY_TOOL.copy(),
            CopyOf::TypeScript => TYPESCRIPT_COMPILER.copy(),
            CopyOf::Owned(copy) => copy,
        }
    }
}

fn copy_of(text: &str) -> Result<CopyOf> {
    Ok(match parse::<DescribedCopy>("copy", text)? {
        DescribedCopy::Named { tool } if tool == JAVAC_TOOL.name() => CopyOf::Javac,
        DescribedCopy::Named { tool } if tool == GO_TYPE_CHECKER.name() => CopyOf::Go,
        DescribedCopy::Named { tool } if tool == CLANGD_TOOL.name() => CopyOf::Clangd,
        DescribedCopy::Named { tool } if tool == RUST_ANALYZER_TOOL.name() => CopyOf::RustAnalyzer,
        DescribedCopy::Named { tool } if tool == PYREFLY_TOOL.name() => CopyOf::Pyrefly,
        DescribedCopy::Named { tool } if tool == TY_TOOL.name() => CopyOf::Ty,
        DescribedCopy::Named { tool } if tool == TYPESCRIPT_COMPILER.name() => CopyOf::TypeScript,
        DescribedCopy::Named { tool } => {
            return Err(Error::new(
                Status::InvalidArg,
                format!("code-graph-tools has no tool named {tool}"),
            ));
        }
        DescribedCopy::Program {
            program,
            what,
            version_args,
            env,
            lowest,
            lowest_version,
            program_installs,
            release,
            user_places,
        } => CopyOf::Owned(Box::new(ToolCopy::Program(ProgramCopy {
            program,
            what,
            version_args,
            env: env.into_iter().collect(),
            report: Box::new(|output| output.stdout.trim().to_string()),
            lowest,
            supported: Box::new(move |report| {
                first_version(report).is_some_and(|version| {
                    kit::at_least(
                        &kit::version_numbers(version),
                        &kit::version_numbers(&lowest_version),
                    )
                })
            }),
            user_places: user_places.map(|places| {
                Box::new(move |_: &CopyPlaces| places.clone()) as tools::contract::UserPlaces
            }),
            program_installs,
            release,
        }))),
        DescribedCopy::Library {
            library,
            what,
            holds,
            release,
        } => CopyOf::Owned(Box::new(ToolCopy::Library(LibraryCopy {
            library,
            what,
            holds,
            release,
        }))),
    })
}

/// The tools the Rust half has, by language: javac for Java, Go's type checker for Go, clangd for C
/// and C++, rust-analyzer for Rust, Pyrefly or ty for Python (as the build chooses it for the
/// places and the repo at or above `repo`, the working folder's when None) and the TypeScript
/// compiler for TypeScript, TSX and JavaScript; a settings format and a stylesheet wait on no tool;
/// every other language has none here yet (its adapter is a later task).
fn ported_tool_of(language: &str, places: &CopyPlaces, repo: Option<&str>) -> ToolOf {
    if language == "java" {
        ToolOf::Tool(&*JAVAC_TOOL)
    } else if language == "go" {
        ToolOf::Tool(&*GO_TYPE_CHECKER)
    } else if language == "c" || language == "cpp" {
        ToolOf::Tool(&*CLANGD_TOOL)
    } else if language == "rust" {
        ToolOf::Tool(&*RUST_ANALYZER_TOOL)
    } else if language == "python" {
        ToolOf::Tool(
            code_graph_tools::python_types::python_tool_in(places, repo.map(std::path::Path::new))
                .tool,
        )
    } else if matches!(language, "typescript" | "tsx" | "javascript") {
        ToolOf::Tool(&*TYPESCRIPT_COMPILER)
    } else if holds_no_code(language) {
        ToolOf::NoCode
    } else {
        ToolOf::NoTool
    }
}

/// The copy the find order finds for the tool, as `findCopy` answers: JSON text of a found copy or
/// of `{ missing }`.
#[napi(js_name = "toolsFindCopy")]
pub fn tools_find_copy(copy: String, places: String) -> Result<String> {
    let copy = copy_of(&copy)?;
    let places: CopyPlaces = parse("places", &places)?;
    Ok(to_json(&tools::find_copy(copy.get(), &places)))
}

/// Installs the tool as `installTool` does, every download answered with `status` and `body`, or
/// failing with `error` when given; `platform` is the machine's kind when not this one's. JSON
/// text of `{ installed }` or `{ failed }`.
#[napi(js_name = "toolsInstall")]
pub fn tools_install(
    copy: String,
    places: String,
    platform: Option<String>,
    status: u32,
    body: Buffer,
    error: Option<String>,
) -> Result<String> {
    let copy = copy_of(&copy)?;
    let places: CopyPlaces = parse("places", &places)?;
    let body: Vec<u8> = body.to_vec();
    let fetch = |_url: &str| match &error {
        Some(message) => Fetched::Failed(message.clone()),
        None => Fetched::Response {
            status: u16::try_from(status).unwrap_or(u16::MAX),
            body: body.clone(),
        },
    };
    Ok(to_json(&tools::install_tool(
        copy.get(),
        &places,
        platform.as_deref(),
        None,
        &fetch,
    )))
}

#[derive(Serialize)]
struct Missing {
    offers: Vec<tools::Offer>,
    notes: Vec<String>,
}

/// The tools the languages given miss, as `missingTools` answers for the repo at or above `repo`
/// (the working folder's when absent), each offer without its copy: JSON text of
/// `{ offers: [{ tool, languages, why }], notes }`; `toolNamed` describes an offer's tool.
#[napi(js_name = "toolsMissing")]
pub fn tools_missing(
    languages: Vec<String>,
    places: String,
    repo: Option<String>,
) -> Result<String> {
    let places: CopyPlaces = parse("places", &places)?;
    let tool_of = |language: &str| match ported_tool_of(language, &places, repo.as_deref()) {
        ToolOf::Tool(tool) => Some(tool),
        _ => None,
    };
    let (offers, notes) = tools::missing_tools(&languages, &tool_of, &places);
    Ok(to_json(&Missing { offers, notes }))
}

/// Each language's tool and the copy found for it now, as `toolRows` answers for the repo at or
/// above `repo` (the working folder's when absent): JSON text.
#[napi(js_name = "toolsRows")]
pub fn tools_rows(languages: Vec<String>, places: String, repo: Option<String>) -> Result<String> {
    let places: CopyPlaces = parse("places", &places)?;
    Ok(to_json(&tools::tool_rows(
        &languages,
        &|language: &str| ported_tool_of(language, &places, repo.as_deref()),
        &places,
    )))
}

/// One row as a line of `<program> tools`, as `toolLine` writes it.
#[napi(js_name = "toolsLine")]
pub fn tools_line(row: String) -> Result<String> {
    let row: ToolRow = parse("row", &row)?;
    Ok(tools::tool_line(&row))
}

/// The languages of the indexed base branch of the graph `db`, as `baseLanguages` answers.
#[napi(js_name = "toolsBaseLanguages")]
pub fn tools_base_languages(db: crate::handle::GraphRef) -> Result<Vec<String>> {
    let failure = |error: rusqlite::Error| Error::new(Status::GenericFailure, error.to_string());
    let open = |file: &str| {
        crate::forget_stale_graph(file);
        rusqlite::Connection::open_with_flags(file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(failure)
    };
    db.on(open, |db| tools::base_languages(db).map_err(failure))
}

/// The machine's places for `program` from the environment given (JSON text of its variables), as
/// `machinePlaces` answers: JSON text.
#[napi(js_name = "toolsMachinePlaces")]
pub fn tools_machine_places(env: String, program: String) -> Result<String> {
    let env: HashMap<String, String> = parse("env", &env)?;
    Ok(to_json(&tools::machine_places(&env.into(), &program)))
}

/// The tools folder and one tool's folder in a state folder, as `toolsFolder` and `toolFolder` name them.
#[napi(js_name = "toolsFolders")]
pub fn tools_folders(state_dir: String, name: String) -> Vec<String> {
    vec![
        tools::tools_folder(&state_dir),
        tools::tool_folder(&state_dir, &name),
    ]
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    reason_not_stated: &'static str,
    unresolved_reasons: [&'static str; 7],
    tools_folder: &'static str,
    tool_paths_file: &'static str,
    platforms: [&'static str; 6],
    machine_kind: String,
}

/// The contract's names: REASON_NOT_STATED, UNRESOLVED_REASONS, TOOLS_FOLDER, TOOL_PATHS_FILE,
/// PLATFORMS and this machine's kind, as JSON text.
#[napi(js_name = "toolsContract")]
pub fn tools_contract() -> String {
    to_json(&Contract {
        reason_not_stated: tools::REASON_NOT_STATED,
        unresolved_reasons: tools::UNRESOLVED_REASONS,
        tools_folder: tools::TOOLS_FOLDER,
        tool_paths_file: tools::copy::TOOL_PATHS_FILE,
        platforms: tools::install::PLATFORMS,
        machine_kind: tools::machine_kind(),
    })
}

/// How many may edges a call has, as `mayCandidates` counts them, from JSON text of its groups.
#[napi(js_name = "toolsMayCandidates")]
pub fn tools_may_candidates(may: String) -> Result<u32> {
    let may: Vec<tools::MayEdgeGroup> = parse("may", &may)?;
    Ok(tools::may_candidates(&may) as u32)
}

/// Whether a `java -version` report is a JDK code-graph supports, as `supportedJdk` answers.
#[napi(js_name = "javaSupported")]
pub fn java_supported(report: String) -> bool {
    java::supported_jdk(&report)
}

/// What javac's adapter is given: the repo's files and the graph's nodes and calls.
#[derive(Deserialize)]
struct JavaInput {
    files: Vec<(String, String)>,
    #[serde(default)]
    configs: Vec<(String, String)>,
    nodes: Vec<ToolNode>,
    calls: Vec<ToolCall>,
}

/// javac's answers for the calls, opened with the `java` at `program` and the state folder
/// `state_dir` and run as the build runs it: JSON text of the answers, in order, or of
/// `{ unavailable }` when that state folder cannot hold a scratch folder. A failure is thrown with the TypeScript error's message.
#[napi(js_name = "javaAnswer")]
pub fn java_answer(input: String, program: String, state_dir: String) -> Result<String> {
    let input: JavaInput = parse("input", &input)?;
    let found = tools::FoundCopy {
        whose: "user".to_string(),
        path: program,
        version: String::new(),
        note: None,
    };
    let places = CopyPlaces {
        state_dir,
        ..CopyPlaces::default()
    };
    let opened = match JAVAC_TOOL.open(std::path::Path::new("."), &found, &places) {
        Opened::Tool(opened) => opened,
        Opened::Unavailable(why) => {
            return Ok(to_json(&serde_json::json!({ "unavailable": why })));
        }
    };
    let read = |_: &str| None;
    let tool_input = ToolInput {
        files: input.files,
        configs: input.configs,
        read: &read,
        nodes: input.nodes,
        calls: input.calls,
        fields: None,
        accesses: None,
    };
    match opened
        .answer(&tool_input, &mut tools::contract::NoSink)
        .map_err(|message| Error::new(Status::GenericFailure, message))?
    {
        Answered::Answers(answers) => Ok(to_json(&answers)),
        Answered::Unavailable(why) => Ok(to_json(&serde_json::json!({ "unavailable": why }))),
    }
}

/// Whether a `go version` report is a Go code-graph supports, as `supportedGo` answers.
#[napi(js_name = "goSupported")]
pub fn go_supported(report: String) -> bool {
    go::supported_go(&report)
}

/// The helper the `go` at `program` builds and whether it is built in the state folder, as
/// `goHelper` answers: JSON text of it, or null when the `go` does not say what it is.
#[napi(js_name = "goHelper")]
pub fn go_helper(program: String, state_dir: String) -> Option<String> {
    let places = CopyPlaces {
        state_dir,
        ..CopyPlaces::default()
    };
    go::go_helper(&program, &places).map(|helper| to_json(&helper))
}

/// The helper's key from its parts, as `helperKey` makes it.
#[napi(js_name = "goHelperKey")]
pub fn go_helper_key(
    source: String,
    go_mod: String,
    recipe: String,
    go_version: String,
    host: String,
) -> String {
    go::helper_key(&go::HelperParts {
        source: &source,
        go_mod: &go_mod,
        recipe: &recipe,
        go_version: &go_version,
        host: &host,
    })
}

/// What Go's type checker is given: the repo's Go files, every other file of the commit it may
/// read (its module settings files), and the graph's nodes and calls.
#[derive(Deserialize)]
struct GoInput {
    files: Vec<(String, String)>,
    #[serde(default)]
    reads: HashMap<String, String>,
    nodes: Vec<ToolNode>,
    calls: Vec<ToolCall>,
}

/// The places a tool read installed packages from.
#[derive(Default)]
struct ReadFrom(Vec<String>);
impl tools::ToolSink for ReadFrom {
    fn read_from(&mut self, places: &[String]) {
        self.0.extend_from_slice(places);
    }
}

/// Go's answers for the calls, opened with the `go` at `program` and the state folder `state_dir`
/// and run as the build runs it: JSON text of `{ answers, readFrom }`, or of `{ unavailable }` when
/// the helper cannot be built. A failure is thrown with the TypeScript error's message.
#[napi(js_name = "goAnswer")]
pub fn go_answer(input: String, program: String, state_dir: String) -> Result<String> {
    let input: GoInput = parse("input", &input)?;
    let found = tools::FoundCopy {
        whose: "user".to_string(),
        path: program,
        version: String::new(),
        note: None,
    };
    let places = CopyPlaces {
        state_dir,
        ..CopyPlaces::default()
    };
    let opened = match GO_TYPE_CHECKER.open(std::path::Path::new("."), &found, &places) {
        Opened::Tool(opened) => opened,
        Opened::Unavailable(why) => {
            return Ok(to_json(&serde_json::json!({ "unavailable": why })));
        }
    };
    let reads = input.reads;
    let read = move |rel: &str| reads.get(rel).cloned();
    let tool_input = ToolInput {
        files: input.files,
        configs: Vec::new(),
        read: &read,
        nodes: input.nodes,
        calls: input.calls,
        fields: None,
        accesses: None,
    };
    let mut sink = ReadFrom::default();
    match opened
        .answer(&tool_input, &mut sink)
        .map_err(|message| Error::new(Status::GenericFailure, message))?
    {
        Answered::Answers(answers) => Ok(to_json(
            &serde_json::json!({ "answers": answers, "readFrom": sink.0 }),
        )),
        Answered::Unavailable(why) => Ok(to_json(&serde_json::json!({ "unavailable": why }))),
    }
}

/// What Go's answers rest on, as `goTypeChecker.builtWith` answers for the places read and the `go`
/// at `program`: JSON text of `{ packages }`.
#[napi(js_name = "goBuiltWith")]
pub fn go_built_with(places: Vec<String>, program: String) -> String {
    let found = tools::FoundCopy {
        whose: "user".to_string(),
        path: program,
        version: String::new(),
        note: None,
    };
    to_json(&GO_TYPE_CHECKER.built_with(
        std::path::Path::new("."),
        &places,
        &found,
        &CopyPlaces::default(),
    ))
}

/// Whether a `clangd --version` report is a clangd code-graph supports, as `supportedClangd` answers.
#[napi(js_name = "clangdSupported")]
pub fn clangd_supported(report: String) -> bool {
    clangd::supported_clangd(&report)
}

/// What clangd's adapter is given: the repo's files and the graph's nodes and calls.
#[derive(Deserialize)]
struct ClangdInput {
    files: Vec<(String, String)>,
    nodes: Vec<ToolNode>,
    calls: Vec<ToolCall>,
}

/// What clangd tells beside its answers: its notes, the headers outside the repo it read, and the
/// nodes its macros' expansions define.
#[derive(Default)]
struct ClangdSink {
    notes: Vec<String>,
    read_from: Vec<String>,
    made: Vec<tools::MadeNode>,
}
impl tools::ToolSink for ClangdSink {
    fn note(&mut self, text: &str) {
        self.notes.push(text.to_string());
    }
    fn read_from(&mut self, places: &[String]) {
        self.read_from.extend_from_slice(places);
    }
    fn made(&mut self, nodes: Vec<tools::MadeNode>) {
        self.made.extend(nodes);
    }
}

/// clangd's answers for the calls of the repo at `repo_dir`, opened with the clangd at `program` and
/// run as the build runs it: JSON text of `{ answers, readFrom, made, notes }`, or of
/// `{ unavailable }` when the repo has no compile database to use. A failure is thrown with the
/// TypeScript error's message.
#[napi(js_name = "clangdAnswer")]
pub fn clangd_answer(input: String, program: String, repo_dir: String) -> Result<String> {
    let input: ClangdInput = parse("input", &input)?;
    let found = tools::FoundCopy {
        whose: "user".to_string(),
        path: program,
        version: String::new(),
        note: None,
    };
    let places = CopyPlaces::default();
    let opened = match CLANGD_TOOL.open(std::path::Path::new(&repo_dir), &found, &places) {
        Opened::Tool(opened) => opened,
        Opened::Unavailable(why) => {
            return Ok(to_json(&serde_json::json!({ "unavailable": why })));
        }
    };
    let read = |_: &str| None;
    let tool_input = ToolInput {
        files: input.files,
        configs: Vec::new(),
        read: &read,
        nodes: input.nodes,
        calls: input.calls,
        fields: None,
        accesses: None,
    };
    let mut sink = ClangdSink::default();
    match opened
        .answer(&tool_input, &mut sink)
        .map_err(|message| Error::new(Status::GenericFailure, message))?
    {
        Answered::Answers(answers) => Ok(to_json(&serde_json::json!({
            "answers": answers,
            "readFrom": sink.read_from,
            "made": sink.made,
            "notes": sink.notes,
        }))),
        Answered::Unavailable(why) => Ok(to_json(&serde_json::json!({ "unavailable": why }))),
    }
}

/// What clangd's answers rest on, as `clangdTool.builtWith` answers for the repo at `repo_dir` and
/// the places read: JSON text of `{ packages }`.
#[napi(js_name = "clangdBuiltWith")]
pub fn clangd_built_with(repo_dir: String, places: Vec<String>) -> String {
    let found = tools::FoundCopy {
        whose: "user".to_string(),
        path: clangd::CLANGD.to_string(),
        version: String::new(),
        note: None,
    };
    to_json(&CLANGD_TOOL.built_with(
        std::path::Path::new(&repo_dir),
        &places,
        &found,
        &CopyPlaces::default(),
    ))
}

/// Whether a `rust-analyzer --version` report is one code-graph supports, as `supportedRustAnalyzer` answers.
#[napi(js_name = "rustSupported")]
pub fn rust_supported(report: String) -> bool {
    rust_tool::supported_rust_analyzer(&report)
}

/// What rust-analyzer is given: the repo's Rust files, the settings files the build hands it, the
/// other files of the commit it may read, and the graph's nodes and calls.
#[derive(Deserialize)]
struct RustInput {
    files: Vec<(String, String)>,
    #[serde(default)]
    configs: Vec<(String, String)>,
    #[serde(default)]
    commit: Vec<(String, String)>,
    nodes: Vec<ToolNode>,
    calls: Vec<ToolCall>,
}

/// What the build hears from a tool beside its answers.
#[derive(Default)]
struct HeardSink {
    notes: Vec<String>,
    read_from: Vec<String>,
}

impl tools::ToolSink for HeardSink {
    fn note(&mut self, text: &str) {
        self.notes.push(text.to_string());
    }
    fn read_from(&mut self, places: &[String]) {
        self.read_from.extend(places.iter().cloned());
    }
}

/// An environment as JSON text of its variables: the one the caller's TypeScript half spawns with,
/// which the process's own may not be.
fn env_of(env: &str) -> Result<rust_tool::Env> {
    Ok(parse::<HashMap<String, String>>("env", env)?.into())
}

/// rust-analyzer's answers for the calls, opened with the program at `program` and run as the
/// build runs it, in the environment `env`, which names the state folder too: JSON text of `{ answers, notes, readFrom }`, the notes
/// and places the tool tells the build. A failure is thrown with the TypeScript error's message.
#[napi(js_name = "rustAnswer")]
pub fn rust_answer(input: String, program: String, env: String) -> Result<String> {
    let input: RustInput = parse("input", &input)?;
    let env = env_of(&env)?;
    let places = kit::machine_places(&env, kit::PROGRAM_NAME);
    let opened = match rust_tool::OpenedRustAnalyzer::new(program, env, &places, None) {
        Ok(opened) => opened,
        Err(why) => return Ok(to_json(&serde_json::json!({ "unavailable": why }))),
    };
    let commit = input.commit;
    let read = |path: &str| {
        commit
            .iter()
            .find(|(file, _)| file == path)
            .map(|(_, text)| text.clone())
    };
    let tool_input = ToolInput {
        files: input.files,
        configs: input.configs,
        read: &read,
        nodes: input.nodes,
        calls: input.calls,
        fields: None,
        accesses: None,
    };
    let mut heard = HeardSink::default();
    match tools::OpenedTool::answer(&opened, &tool_input, &mut heard)
        .map_err(|message| Error::new(Status::GenericFailure, message))?
    {
        Answered::Answers(answers) => Ok(to_json(&serde_json::json!({
            "answers": answers,
            "notes": heard.notes,
            "readFrom": heard.read_from,
        }))),
        Answered::Unavailable(why) => Ok(to_json(&serde_json::json!({ "unavailable": why }))),
    }
}

/// What rust-analyzer's answers rest on, for the places it read, in the environment `env`, as
/// `builtWith` answers: its packages text.
#[napi(js_name = "rustBuiltWith")]
pub fn rust_built_with(places: Vec<String>, env: String) -> Result<String> {
    let env = env_of(&env)?;
    let state_dir = kit::machine_places(&env, kit::PROGRAM_NAME).state_dir;
    Ok(rust_tool::built_with_in(&env, None, &places, &state_dir).packages)
}

/// Whether a `pyrefly --version` report is a Pyrefly code-graph supports.
#[napi(js_name = "pyreflySupported")]
pub fn pyrefly_supported(report: String) -> bool {
    pyrefly::supported_pyrefly(&report)
}

/// Pyrefly's answers for the calls, opened with the `pyrefly` at `program` and the state folder
/// `state_dir` for the repo at `repo_dir` (the current folder when absent) with `search_path` as the PATH its environment is
/// chosen by (none when absent), and run as the build runs it: JSON text of `{ answers, readFrom }`,
/// `readFrom` being the site-packages folders it read. The input is Go's: the repo's Python files,
/// every other file of the commit it may read (its settings files), and the graph's nodes and
/// calls. A failure is thrown with its message.
#[napi(js_name = "pyreflyAnswer")]
pub fn pyrefly_answer(
    input: String,
    program: String,
    state_dir: String,
    repo_dir: Option<String>,
    search_path: Option<String>,
) -> Result<String> {
    python_answer(
        &*PYREFLY_TOOL,
        input,
        program,
        state_dir,
        repo_dir,
        search_path,
    )
}

/// ty's answers for a Python graph, with the modules on ty's answers, as [`pyrefly_answer`] gives
/// Pyrefly's: `program` is the `ty` to run.
#[napi(js_name = "tyAnswer")]
pub fn ty_answer(
    input: String,
    program: String,
    state_dir: String,
    repo_dir: Option<String>,
    search_path: Option<String>,
) -> Result<String> {
    python_answer(&*TY_TOOL, input, program, state_dir, repo_dir, search_path)
}

/// A Python tool's answers for a Python graph, as the build runs it.
fn python_answer(
    tool: &dyn LanguageTool,
    input: String,
    program: String,
    state_dir: String,
    repo_dir: Option<String>,
    search_path: Option<String>,
) -> Result<String> {
    let input: GoInput = parse("input", &input)?;
    let found = tools::FoundCopy {
        whose: "user".to_string(),
        path: program,
        version: String::new(),
        note: None,
    };
    let places = CopyPlaces {
        search_path: search_path.unwrap_or_default(),
        state_dir,
        ..CopyPlaces::default()
    };
    let repo_dir = repo_dir.unwrap_or_else(|| ".".to_string());
    let opened = match tool.open(std::path::Path::new(&repo_dir), &found, &places) {
        Opened::Tool(opened) => opened,
        Opened::Unavailable(why) => {
            return Ok(to_json(&serde_json::json!({ "unavailable": why })));
        }
    };
    let reads = input.reads;
    let read = move |rel: &str| reads.get(rel).cloned();
    let tool_input = ToolInput {
        files: input.files,
        configs: Vec::new(),
        read: &read,
        nodes: input.nodes,
        calls: input.calls,
        fields: None,
        accesses: None,
    };
    let mut sink = ReadFrom::default();
    match opened
        .answer(&tool_input, &mut sink)
        .map_err(|message| Error::new(Status::GenericFailure, message))?
    {
        Answered::Answers(answers) => Ok(to_json(
            &serde_json::json!({ "answers": answers, "readFrom": sink.0 }),
        )),
        Answered::Unavailable(why) => Ok(to_json(&serde_json::json!({ "unavailable": why }))),
    }
}

/// What Pyrefly's answers rest on for the repo at `repo_dir`, the site-packages folders read, the
/// `pyrefly` at `program` and `search_path` as the PATH its environment is chosen by (none when
/// absent): JSON text of `{ packages }`.
#[napi(js_name = "pyreflyBuiltWith")]
pub fn pyrefly_built_with(
    repo_dir: String,
    places: Vec<String>,
    program: String,
    search_path: Option<String>,
) -> String {
    let found = tools::FoundCopy {
        whose: "user".to_string(),
        path: program,
        version: String::new(),
        note: None,
    };
    let copy_places = CopyPlaces {
        search_path: search_path.unwrap_or_default(),
        ..CopyPlaces::default()
    };
    to_json(&PYREFLY_TOOL.built_with(
        std::path::Path::new(&repo_dir),
        &places,
        &found,
        &copy_places,
    ))
}

/// What the TypeScript compiler is given: the repo's files and settings files, the other files of
/// the commit it may read, and the graph's nodes and calls.
#[derive(Deserialize)]
struct TypeScriptInput {
    files: Vec<(String, String)>,
    #[serde(default)]
    configs: Vec<(String, String)>,
    #[serde(default)]
    commit: HashMap<String, String>,
    nodes: Vec<ToolNode>,
    calls: Vec<ToolCall>,
}

/// The TypeScript compiler's answers for the calls of the repo at `repo_dir`: its process runs the
/// script at `script` on the JS runtime at `runtime` (Bun's own `process.execPath`, or Node) with the
/// compiler's copy in the folder `compiler`. JSON text of `{ answers, notes, readFrom }`, or of
/// `{ unavailable }` when the compiler cannot load. A failure is thrown with its message: tool.ts's
/// own, or the process's that did not start, ended early or ran past its time.
#[napi(js_name = "typescriptAnswer")]
pub fn typescript_answer(
    input: String,
    runtime: String,
    script: String,
    compiler: String,
    repo_dir: String,
) -> Result<String> {
    let input: TypeScriptInput = parse("input", &input)?;
    let opened = typescript_tool::OpenedTypeScript {
        runtimes: vec![runtime],
        script,
        compiler,
        repo_dir,
        timeout: typescript_tool::PROCESS_TIMEOUT,
        env: ProcessEnv::now(),
    };
    let commit = input.commit;
    let read = move |path: &str| commit.get(path).cloned();
    let tool_input = ToolInput {
        files: input.files,
        configs: input.configs,
        read: &read,
        nodes: input.nodes,
        calls: input.calls,
        fields: None,
        accesses: None,
    };
    let mut heard = HeardSink::default();
    match tools::OpenedTool::answer(&opened, &tool_input, &mut heard)
        .map_err(|message| Error::new(Status::GenericFailure, message))?
    {
        Answered::Answers(answers) => Ok(to_json(&serde_json::json!({
            "answers": answers,
            "notes": heard.notes,
            "readFrom": heard.read_from,
        }))),
        Answered::Unavailable(why) => Ok(to_json(&serde_json::json!({ "unavailable": why }))),
    }
}

/// What the TypeScript compiler's answers rest on, for the places it read, as
/// `typescriptCompiler.builtWith` answers: its packages text.
#[napi(js_name = "typescriptBuiltWith")]
pub fn typescript_built_with(places: Vec<String>) -> String {
    typescript_tool::built_with(&places).packages
}

#[cfg(test)]
mod tests {
    use super::{environment_changes, environment_read, environment_write, first_version};
    use std::collections::HashMap;
    use std::ffi::OsString;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, mpsc};
    use std::time::Duration;

    #[test]
    fn a_write_waits_for_a_held_read_guard() {
        let reading = environment_read();
        let written = Arc::new(AtomicBool::new(false));
        let (started, waiting) = mpsc::channel();
        let writer = {
            let written = Arc::clone(&written);
            std::thread::spawn(move || {
                started.send(()).unwrap();
                let _writing = environment_write();
                written.store(true, Ordering::SeqCst);
            })
        };
        waiting.recv().unwrap();
        std::thread::sleep(Duration::from_millis(200));
        assert!(
            !written.load(Ordering::SeqCst),
            "the write went ahead while a read guard was held"
        );
        drop(reading);
        writer.join().unwrap();
        assert!(written.load(Ordering::SeqCst));
    }

    fn vars(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs
            .iter()
            .map(|(n, v)| (OsString::from(n), OsString::from(v)))
            .collect()
    }

    fn wanted(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(n, v)| (n.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn an_environment_already_given_changes_nothing() {
        let same = [("PATH", "/bin"), ("HOME", "/h")];
        let (stale, set) = environment_changes(vars(&same).into_iter(), &wanted(&same));
        assert!(stale.is_empty() && set.is_empty());
    }

    #[test]
    fn a_changed_environment_names_what_to_remove_and_set() {
        let (stale, set) = environment_changes(
            vars(&[("PATH", "/bin"), ("GONE", "1"), ("HOME", "/h")]).into_iter(),
            &wanted(&[
                ("PATH", "/usr/bin"),
                ("HOME", "/h"),
                ("NEW", "2"),
                ("A=B", "x"),
            ]),
        );
        assert_eq!(stale, vec![OsString::from("GONE")]);
        let mut set = set;
        set.sort();
        assert_eq!(
            set,
            vec![
                ("NEW".to_string(), "2".to_string()),
                ("PATH".to_string(), "/usr/bin".to_string())
            ]
        );
    }

    #[test]
    fn the_first_version_a_report_prints() {
        assert_eq!(first_version("widget 2.5"), Some("2.5"));
        assert_eq!(first_version("widget 3.1. built"), Some("3.1"));
        assert_eq!(first_version("none"), None);
    }
}

/// The tool of a language as the build uses it for the places given (JSON text of `CopyPlaces`, the
/// machine's when absent) and the repo at or above `repo` (the working folder's when absent),
/// `languageNamed(name).tool` without its functions: JSON text of `{ name, copy }`, the copy's
/// facts a caller reads (`program`, `what`, `versionArgs`, `lowest` and `programInstalls` of a
/// program; `library`, `what` and `holds` of a library) and `tool`, the name `toolsInstallNamed`
/// takes; null for a language with no tool.
#[napi(js_name = "languageTool")]
pub fn language_tool(
    language: String,
    places: Option<String>,
    repo: Option<String>,
) -> Result<Option<String>> {
    let places = match places {
        Some(places) => parse("places", &places)?,
        None => tools::machine_places(&ProcessEnv::now(), tools::PROGRAM_NAME),
    };
    let repo = repo.as_deref().map(std::path::Path::new);
    Ok(code_graph_build::tool_edges::tool_in(&language, &places, repo).map(described_tool))
}

/// The tool named `tool` (a name `languageTool` or `toolsMissing` gives), described as
/// `languageTool` describes it; null for a name no tool has. An offer's install is the tool the
/// offer names.
#[napi(js_name = "toolNamed")]
pub fn tool_named(tool: String) -> Option<String> {
    let tools: [&'static dyn LanguageTool; 7] = [
        &*JAVAC_TOOL,
        &*GO_TYPE_CHECKER,
        &*CLANGD_TOOL,
        &*RUST_ANALYZER_TOOL,
        &*PYREFLY_TOOL,
        &*TY_TOOL,
        &*TYPESCRIPT_COMPILER,
    ];
    tools
        .into_iter()
        .find(|known| known.name() == tool)
        .map(described_tool)
}

/// A tool as `languageTool` describes it: JSON text of `{ name, copy }`.
fn described_tool(tool: &dyn LanguageTool) -> String {
    let copy = match tool.copy() {
        ToolCopy::Program(program) => serde_json::json!({
            "tool": tool.name(),
            "program": program.program,
            "what": program.what,
            "versionArgs": program.version_args,
            "lowest": program.lowest,
            "programInstalls": program.program_installs,
        }),
        ToolCopy::Library(library) => serde_json::json!({
            "tool": tool.name(),
            "library": library.library,
            "what": library.what,
            "holds": library.holds,
        }),
    };
    to_json(&serde_json::json!({ "name": tool.name(), "copy": copy }))
}

/// A tool's install, its inputs taken from JavaScript before it starts, run on libuv's thread pool
/// so the caller's event loop keeps running while it downloads.
pub struct InstallTool {
    copy: CopyOf,
    places: CopyPlaces,
    platform: Option<String>,
    downloads: Downloads,
}

impl Task for InstallTool {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<String> {
        let _environment = environment_read();
        Ok(to_json(&tools::install_tool(
            self.copy.get(),
            &self.places,
            self.platform.as_deref(),
            None,
            &|url: &str| self.downloads.fetch(url),
        )))
    }

    fn resolve(&mut self, _env: Env, output: String) -> Result<String> {
        Ok(output)
    }
}

/// Installs the tool named `tool` (a name `languageTool` gives) into the places given (JSON text of
/// `CopyPlaces`), downloading its release, as `installTool` does; `platform` is the machine's kind
/// when not this one's. Answers a Promise of JSON text of `{ installed }` or `{ failed }`; the
/// download runs on libuv's thread pool.
#[napi(js_name = "toolsInstallNamed", ts_return_type = "Promise<string>")]
pub fn tools_install_named(
    tool: String,
    places: String,
    platform: Option<String>,
) -> Result<AsyncTask<InstallTool>> {
    let copy = copy_of(&to_json(&serde_json::json!({ "tool": tool })))?;
    let places: CopyPlaces = parse("places", &places)?;
    Ok(AsyncTask::new(InstallTool {
        copy,
        places,
        platform,
        downloads: Downloads::now(),
    }))
}

/// The process environment's lock: a task running on libuv's thread pool (a build, an install)
/// holds a read guard while it runs, and `syncEnvironment` the write guard while it changes a
/// variable, so on Bun the environment never changes under the C code a running task calls, which
/// reads it without Rust's own lock: the lookup of a server's name (getaddrinfo) in a download, and
/// SQLite's choice of a folder for temporary files. On Node nothing takes the write guard, as a write
/// to `process.env` changes the C environment at once. So a task reads no variable itself, on
/// either: it is given the copy its call took on JavaScript's thread (`ProcessEnv`), and its programs
/// start with that copy (trustmybot/code-graph#199).
static ENVIRONMENT: std::sync::RwLock<()> = std::sync::RwLock::new(());

/// A read guard on the process environment, which a task holds while it runs.
pub(crate) fn environment_read() -> std::sync::RwLockReadGuard<'static, ()> {
    ENVIRONMENT
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The write guard on the process environment: it waits until no task holds a read guard.
fn environment_write() -> std::sync::RwLockWriteGuard<'static, ()> {
    ENVIRONMENT
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// What making `current` the environment `wanted` changes: the variables to remove, and those to
/// set with their values. A variable whose name or value the C environment cannot hold is left out.
fn environment_changes(
    current: impl Iterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
    wanted: &HashMap<String, String>,
) -> (Vec<std::ffi::OsString>, Vec<(String, String)>) {
    let current: HashMap<std::ffi::OsString, std::ffi::OsString> = current.collect();
    let stale = current
        .keys()
        .filter(|name| name.to_str().is_none_or(|name| !wanted.contains_key(name)))
        .cloned()
        .collect();
    let set = wanted
        .iter()
        .filter(|(name, value)| {
            !(name.is_empty() || name.contains('=') || name.contains('\0') || value.contains('\0'))
        })
        .filter(|(name, value)| {
            current
                .get(std::ffi::OsStr::new(name.as_str()))
                .is_none_or(|held| held != value.as_str())
        })
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    (stale, set)
}

/// Makes the process environment the one given: each variable set as given, and each one the map
/// leaves out removed. Bun's `process.env` is a copy the C environment never sees, so the
/// package's wrappers call this on Bun before a call whose answer reads the environment (the
/// PATH, the state folder, Go's and Cargo's caches), as Node's `process.env` does by itself.
/// When a variable would change, it waits for the running builds and installs to end first.
#[napi(js_name = "syncEnvironment")]
pub fn sync_environment(environment: HashMap<String, String>) {
    let (stale, set) = environment_changes(std::env::vars_os(), &environment);
    if stale.is_empty() && set.is_empty() {
        return;
    }
    let _writing = environment_write();
    for name in stale {
        // SAFETY: the write guard is held, so no task of the addon runs, and JavaScript calls
        // the addon from its one thread.
        unsafe { std::env::remove_var(name) };
    }
    for (name, value) in set {
        // SAFETY: as above.
        unsafe { std::env::set_var(&name, &value) };
    }
}
