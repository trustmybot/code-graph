//! The TypeScript compiler's adapter (docs/RUST_MIGRATION.md, "Step 3: the build, by type"): the
//! compiler has no Rust equivalent, so type-based resolution for TypeScript, TSX and JavaScript
//! stays in a JS process that runs src/languages/typescript/tool.ts unchanged. This adapter starts
//! that process (src/languages/typescript/process.ts) on Node or on Bun, writes it the repo's files
//! and the graph's calls, answers each file of the commit it asks for, and reads its answers: the
//! same ToolAnswers, notes and places tool.ts gives the build in its own process. Each line the
//! process writes for the adapter starts with a mark made up for the run: any other line of its
//! standard output is no answer and is skipped. A process that fails while it answers about one file
//! is started again without that file's calls, MAX_RETRIES times at most. A Node too old for
//! the script is passed over for Bun, and named when there is none. A runtime that does not start, a process that ends before it answers and one that runs past its time are each
//! the adapter's failure, worded as the other adapters word theirs.
use std::collections::HashSet;
use std::io::{BufReader, Write};
use std::path::Path;
use std::process::Stdio;
use std::sync::LazyLock;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::contract::{
    AccessAnswer, Answered, BuiltWith, FoundCopy, LanguageTool, LibraryCopy, MayEdgeGroup, Opened,
    OpenedTool, ReleaseArchive, ReleaseAsset, ToolAnswer, ToolCall, ToolCopy, ToolInput,
    ToolRelease, ToolSink, UnresolvedReason,
};
use crate::environment::ProcessEnv;
use crate::kit::{CopyPlaces, PATH_DELIMITER, join, on_path};
use crate::marked::{new_mark, read_marked};
use crate::quoted::cut;
use crate::running::{mark_short, start};
use crate::spawn::{absolute, command_in, folder_of, spawn_failure};

/// The compiler's package and the version code-graph pins, as TYPESCRIPT_PIN in tool.ts.
pub const TYPESCRIPT_PACKAGE: &str = "typescript";
pub const TYPESCRIPT_VERSION: &str = "5.9.3";
const TYPESCRIPT_SHA512: &str =
    "jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw==";

/// The files of its package a copy of the compiler must hold to be loaded, as COMPILER_HOLDS in load.ts.
pub const COMPILER_HOLDS: [&str; 2] = ["lib/typescript.js", "lib/lib.es5.d.ts"];

/// The JS runtimes that can run the process, in the order the find order tries them.
pub const RUNTIMES: [&str; 2] = ["node", "bun"];

/// What Node runs in place of the script, given the script's path and the mark of the run's lines: the script itself, imported, or
/// on a Node with no `module.registerHooks`, which the script needs, an answer that names the
/// version found and the lowest that works. It loads nothing of the script before the check and is
/// written in JavaScript any Node reads, since an older one may not load the script at all. A Bun
/// under Node's name needs no hooks. The names `node -e` makes global are taken away before the
/// import, so the script sees the globals it has when Node runs it as a file.
const NODE_START: &str = r#"
var script = process.argv[1];
if (process.versions.bun || typeof require("module").registerHooks === "function") {
  var url = require("url").pathToFileURL(script).href;
  ["require", "module", "exports", "__filename", "__dirname"].forEach(function (name) { delete globalThis[name]; });
  import(url);
} else {
  require("fs").writeSync(1, process.argv[2] + " " + JSON.stringify({
    unavailable: "Node " + process.versions.node + " at " + process.execPath + " is too old to run it: it needs Node 22.15 or later (on Node 23, 23.5 or later), or Bun",
    runtimeTooOld: true
  }) + "\n");
}
"#;

/// How long the process may run before it is stopped, every run of one answer together.
pub const PROCESS_TIMEOUT: Duration = Duration::from_secs(600);

/// How many times a process that failed on one file is started again, each time without that file's
/// calls. A process that failed on no file it named would fail alike, and is not started again.
pub const MAX_RETRIES: usize = 2;

/// The longest error of a failed process a note keeps, in UTF-16 units, a long path counted as a short one.
const NOTE_ERROR_CHARS: usize = 200;

/// The release of an npm package at a version, as `npmRelease` in src/languages/npm.ts makes it.
fn npm_release(name: &str, version: &str, sha512: &str) -> ToolRelease {
    ToolRelease {
        version: version.to_string(),
        page: format!("https://www.npmjs.com/package/{name}/v/{version}"),
        assets: Default::default(),
        every_machine: Some(ReleaseAsset {
            url: format!("https://registry.npmjs.org/{name}/-/{name}-{version}.tgz"),
            archive: ReleaseArchive::Tgz {
                from: "package/".to_string(),
                to: String::new(),
            },
            sha256: None,
            sha512: Some(sha512.to_string()),
        }),
    }
}

/// The JS runtimes the search path holds, `node` before `bun`.
pub fn find_runtimes(search_path: &str) -> Vec<String> {
    let folders: Vec<String> = search_path
        .split(PATH_DELIMITER)
        .map(str::to_string)
        .collect();
    RUNTIMES
        .iter()
        .filter_map(|runtime| on_path(runtime, &folders))
        .collect()
}

/// Whether a runtime's file is Node, by its name, as the search path is asked for it.
fn is_node(runtime: &str) -> bool {
    Path::new(runtime)
        .file_stem()
        .is_some_and(|name| name == RUNTIMES[0])
}

/// The compiler opened for one repo: the runtimes that can run the process, the first that is not
/// too old doing so, the process's script, the compiler's folder, the repo's folder (where its installed packages are read) how long the
/// process may run and the environment it runs with.
pub struct OpenedTypeScript {
    pub runtimes: Vec<String>,
    pub script: String,
    pub compiler: String,
    pub repo_dir: String,
    pub timeout: Duration,
    pub env: ProcessEnv,
}

/// What the process answers in its last line.
enum Reply {
    Answers {
        answers: Vec<ToolAnswer>,
        notes: Vec<String>,
        read_from: Vec<String>,
        accesses: Vec<Vec<usize>>,
    },
    Unavailable(String),
    /// The runtime cannot run the script, and why; another may.
    RuntimeTooOld(String),
    Error(String),
}

/// The may edge groups of an answer the process wrote; none when absent.
fn may_of(object: &serde_json::Map<String, Value>) -> Result<Vec<MayEdgeGroup>, String> {
    match object.get("may") {
        None => Ok(Vec::new()),
        Some(may) => serde_json::from_value(may.clone()).map_err(|error| error.to_string()),
    }
}

/// One ToolAnswer from the JSON the process wrote for it.
pub fn answer_of(value: &Value) -> Result<ToolAnswer, String> {
    let unknown = || format!("an answer of no known shape: {value}");
    let object = value.as_object().ok_or_else(unknown)?;
    if let Some(nodes) = object.get("nodes") {
        let nodes: Vec<usize> =
            serde_json::from_value(nodes.clone()).map_err(|error| error.to_string())?;
        return Ok(ToolAnswer::Resolved {
            nodes,
            may: may_of(object)?,
        });
    }
    match (object.get("state"), object.get("call")) {
        (Some(Value::String(state)), _) if state == "external" => Ok(ToolAnswer::External {
            may: may_of(object)?,
        }),
        (Some(Value::String(state)), _) if state == "unresolved" => {
            let reason: Option<UnresolvedReason> = match object.get("reason") {
                None => None,
                Some(reason) => Some(
                    serde_json::from_value(reason.clone()).map_err(|error| error.to_string())?,
                ),
            };
            Ok(ToolAnswer::Unresolved {
                reason,
                may: may_of(object)?,
            })
        }
        (None, Some(Value::Bool(false))) => Ok(ToolAnswer::NotACall),
        (None, Some(Value::String(call))) if call == "own" => Ok(ToolAnswer::Own),
        _ => Err(unknown()),
    }
}

/// The strings of a list the process wrote.
fn strings_of(value: Option<&Value>) -> Result<Vec<String>, String> {
    match value {
        None => Ok(Vec::new()),
        Some(value) => serde_json::from_value(value.clone()).map_err(|error| error.to_string()),
    }
}

/// The process's last line, read.
fn reply_of(value: &Value) -> Result<Reply, String> {
    let unknown = || format!("it answered no reply of a known shape: {value}");
    let object = value.as_object().ok_or_else(unknown)?;
    if let Some(Value::String(why)) = object.get("unavailable") {
        let too_old = object.get("runtimeTooOld") == Some(&Value::Bool(true));
        return Ok(if too_old {
            Reply::RuntimeTooOld(why.clone())
        } else {
            Reply::Unavailable(why.clone())
        });
    }
    if let Some(Value::String(message)) = object.get("error") {
        return Ok(Reply::Error(message.clone()));
    }
    let Some(Value::Array(answers)) = object.get("answers") else {
        return Err(unknown());
    };
    Ok(Reply::Answers {
        answers: answers.iter().map(answer_of).collect::<Result<_, _>>()?,
        notes: strings_of(object.get("notes"))?,
        read_from: strings_of(object.get("readFrom"))?,
        accesses: match object.get("accesses") {
            None => Vec::new(),
            Some(given) => {
                serde_json::from_value(given.clone()).map_err(|error| error.to_string())?
            }
        },
    })
}

/// What the process's standard output carried: a line, or the end of it.
enum Heard {
    Line(String),
    Ended,
}

/// A run of the process that gave no answers: why, and the file whose calls it was answering, when it
/// said one.
struct Failure {
    why: String,
    file: Option<String>,
}

impl From<String> for Failure {
    fn from(why: String) -> Self {
        Failure { why, file: None }
    }
}

/// Why the process failed, as the build words a failed tool: the adapter's name, then why.
fn failed(why: &str) -> String {
    format!("the TypeScript compiler's process failed: {why}")
}

impl OpenedTypeScript {
    /// The request's line: the compiler's folder and the repo's, absolute as the process starts in
    /// another folder, the repo's files and settings files, and the graph's nodes, its fields, and its
    /// calls and accesses but those of the files left out.
    fn request(&self, input: &ToolInput, left_out: &[(String, String)]) -> String {
        let calls: Vec<_> = input
            .calls
            .iter()
            .filter(|call| !is_left_out(left_out, &call.path))
            .collect();
        json!({
            "compiler": absolute(&self.compiler),
            "repoDir": absolute(&self.repo_dir),
            "files": input.files,
            "configs": input.configs,
            "nodes": input.nodes,
            "calls": calls,
            "fields": input.fields.as_deref().unwrap_or_default(),
            "accesses": asked_accesses(input, left_out).map(|(_, access)| access).collect::<Vec<_>>(),
        })
        .to_string()
    }

    /// Runs the process on the first runtime that is not too old for it; when each is, the first
    /// one's answer, the one a user expects to be used.
    fn run(
        &self,
        input: &ToolInput,
        left_out: &[(String, String)],
        deadline: Instant,
    ) -> Result<Reply, Failure> {
        let mut too_old = None;
        for runtime in &self.runtimes {
            match self.run_on(runtime, input, left_out, deadline)? {
                Reply::RuntimeTooOld(why) => too_old = too_old.or(Some(why)),
                reply => return Ok(reply),
            }
        }
        too_old
            .map(Reply::RuntimeTooOld)
            .ok_or_else(|| failed("it was given no JS runtime").into())
    }

    /// Runs the process on a runtime and the input, in its script's folder, and reads its last line; every file of
    /// the commit it asks for is answered from the input's reader.
    fn run_on(
        &self,
        runtime: &str,
        input: &ToolInput,
        left_out: &[(String, String)],
        deadline: Instant,
    ) -> Result<Reply, Failure> {
        let mark = new_mark();
        let script = absolute(&self.script);
        let mut command = command_in(&self.env, runtime, &folder_of(&script));
        if is_node(runtime) {
            command.args(["-e", NODE_START]);
        }
        command
            .arg(&script)
            .arg(&mark)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child =
            start(&mut command).map_err(|error| failed(&spawn_failure(runtime, &error)))?;
        let mut stdin = child.stdin.take().expect("its input is piped");
        let stdout = child.stdout.take().expect("its output is piped");
        let stderr = child.stderr.take().expect("its errors are piped");
        let (lines, heard) = mpsc::channel();
        std::thread::spawn(move || {
            read_marked(stdout, &mark, |text| lines.send(Heard::Line(text)).is_ok());
            let _ = lines.send(Heard::Ended);
        });
        let errors = std::thread::spawn(move || {
            let mut text = String::new();
            let _ = std::io::Read::read_to_string(&mut BufReader::new(stderr), &mut text);
            text
        });
        // A process that ends before it reads the request is heard ending below.
        let _ = writeln!(stdin, "{}", self.request(input, left_out)).and_then(|()| stdin.flush());
        // The file whose calls the process is answering, once it says one.
        let mut file: Option<String> = None;
        let outcome = loop {
            let line = match heard.recv_timeout(deadline.saturating_duration_since(Instant::now()))
            {
                Ok(Heard::Line(line)) => line,
                Ok(Heard::Ended) | Err(RecvTimeoutError::Disconnected) => break None,
                Err(RecvTimeoutError::Timeout) => {
                    mark_short();
                    child.kill();
                    return Err(failed(&format!(
                        "it ran past {} seconds and was stopped",
                        self.timeout.as_secs()
                    ))
                    .into());
                }
            };
            let value: Value = match serde_json::from_str(&line) {
                Ok(value) => value,
                Err(error) => {
                    child.kill();
                    let why = failed(&format!("it wrote a line that is no JSON ({error})"));
                    return Err(Failure { why, file });
                }
            };
            if let Some(path) = value.get("answering") {
                file = path.as_str().map(str::to_string);
                continue;
            }
            match value.get("read") {
                Some(Value::String(rel)) => {
                    let text = (input.read)(rel);
                    let reply = match text {
                        Some(text) => json!({ "text": text }),
                        None => json!({}),
                    };
                    let _ = writeln!(stdin, "{reply}").and_then(|()| stdin.flush());
                }
                _ => break Some(value),
            }
        };
        drop(stdin);
        match outcome {
            Some(value) => {
                let _ = child.wait();
                match reply_of(&value) {
                    Ok(Reply::Error(why)) => Err(Failure { why, file }),
                    Ok(reply) => Ok(reply),
                    Err(why) => Err(Failure {
                        why: failed(&why),
                        file,
                    }),
                }
            }
            None => {
                let status = child.wait().map_err(|error| failed(&error.to_string()))?;
                let text = errors.join().unwrap_or_default();
                let said = text.trim();
                let why = failed(&if said.is_empty() {
                    format!("it ended with {status} before it answered")
                } else {
                    format!("it ended with {status} before it answered ({said})")
                });
                Err(Failure { why, file })
            }
        }
    }
}

/// Whether a file's calls are left out of a run, the process having failed on them.
fn is_left_out(left_out: &[(String, String)], path: &str) -> bool {
    left_out.iter().any(|(file, _)| file == path)
}

/// The accesses of a field the process is asked about, each with its place in the input: those of a
/// name some field has, in a file that is not left out. No other can reach a field.
fn asked_accesses<'a>(
    input: &'a ToolInput,
    left_out: &[(String, String)],
) -> impl Iterator<Item = (usize, &'a ToolCall)> {
    let fields = input.fields.as_deref().unwrap_or_default();
    let names: HashSet<&str> = fields.iter().map(|field| field.name.as_str()).collect();
    let accesses = input.accesses.as_deref().unwrap_or_default();
    accesses.iter().enumerate().filter(move |(_, access)| {
        names.contains(access.name.as_str()) && !is_left_out(left_out, &access.path)
    })
}

/// The answers of a run for every call of the input: each of a file left out is unresolved, the tool
/// having failed at it.
fn with_left_out(
    input: &ToolInput,
    left_out: &[(String, String)],
    answers: Vec<ToolAnswer>,
) -> Vec<ToolAnswer> {
    if left_out.is_empty() {
        return answers;
    }
    let unanswered = || ToolAnswer::Unresolved {
        reason: Some(UnresolvedReason::ToolError),
        may: Vec::new(),
    };
    let mut answers = answers.into_iter();
    input
        .calls
        .iter()
        .map(|call| {
            if is_left_out(left_out, &call.path) {
                unanswered()
            } else {
                answers.next().unwrap_or_else(unanswered)
            }
        })
        .collect()
}

impl OpenedTool for OpenedTypeScript {
    fn answer(&self, input: &ToolInput, sink: &mut dyn ToolSink) -> Result<Answered, String> {
        let deadline = Instant::now() + self.timeout;
        // The files the process failed on, each with why.
        let mut left_out: Vec<(String, String)> = Vec::new();
        let reply = loop {
            match self.run(input, &left_out, deadline) {
                Ok(reply) => break reply,
                Err(Failure {
                    why,
                    file: Some(file),
                }) if left_out.len() < MAX_RETRIES && !is_left_out(&left_out, &file) => {
                    left_out.push((file, why));
                }
                Err(failure) => return Err(failure.why),
            }
        };
        match reply {
            Reply::Answers {
                answers,
                notes,
                read_from,
                accesses,
            } => {
                for (file, why) in &left_out {
                    let why = cut(why, NOTE_ERROR_CHARS);
                    sink.note(&format!(
                        "it failed while it answered about {file}, so the calls and member reads of that file are stored unresolved and no read or write of a field links in it ({why})"
                    ));
                }
                for note in &notes {
                    sink.note(note);
                }
                if !read_from.is_empty() {
                    sink.read_from(&read_from);
                }
                let count = input.accesses.as_ref().map_or(0, Vec::len);
                let mut given = vec![AccessAnswer::default(); count];
                for ((i, _), fields) in asked_accesses(input, &left_out).zip(accesses) {
                    given[i].fields = fields;
                }
                sink.accessed(given);
                Ok(Answered::Answers(with_left_out(input, &left_out, answers)))
            }
            Reply::Unavailable(why) | Reply::RuntimeTooOld(why) => Ok(Answered::Unavailable(why)),
            Reply::Error(message) => Err(message),
        }
    }
}

/// A file by its path, where its links lead, its size and when it was written.
fn file_identity(file: &str) -> String {
    let real = std::fs::canonicalize(file).unwrap_or_else(|_| file.into());
    let (size, written) = std::fs::metadata(&real).map_or((0, 0), |held| {
        let written = held
            .modified()
            .ok()
            .and_then(|at| at.duration_since(UNIX_EPOCH).ok());
        (held.len(), written.map_or(0, |since| since.as_millis()))
    });
    format!("{file}: {} {size} {written}", real.display())
}

/// A folder's entries in the order JavaScript's default sort gives them, by UTF-16 code units, or
/// none when it cannot be read.
fn entries_of(dir: &str) -> Vec<String> {
    let Ok(read) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = read
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    names
}

/// A `package.json`'s version as JavaScript's `String(json.version ?? "?")` writes it.
fn version_text(value: &Value) -> String {
    match value.get("version") {
        None | Some(Value::Null) => "?".to_string(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => match number.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 1e21 => format!("{f:.0}"),
            _ => number.to_string(),
        },
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                Value::String(text) => text.clone(),
                other => other.to_string(),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

/// The packages installed in one installed packages' folder, as `installedIn` in tool.ts lists
/// them: each `<name>@<version>`, a scoped package under its `@scope`, nothing whose name starts
/// with a dot; "none" for a folder that holds none.
pub fn installed_in(folder: &str) -> String {
    let names: Vec<String> = entries_of(folder)
        .into_iter()
        .filter(|name| !name.starts_with('.'))
        .flat_map(|name| {
            if name.starts_with('@') {
                entries_of(&join(&[folder, &name]))
                    .into_iter()
                    .map(|inner| format!("{name}/{inner}"))
                    .collect()
            } else {
                vec![name]
            }
        })
        .collect();
    let each: Vec<String> = names
        .iter()
        .map(|name| {
            let mut parts = vec![folder];
            parts.extend(name.split('/'));
            parts.push("package.json");
            let version = std::fs::read_to_string(join(&parts))
                .ok()
                .and_then(|text| serde_json::from_str::<Value>(&text).ok())
                .map_or_else(|| "?".to_string(), |value| version_text(&value));
            format!("{name}@{version}")
        })
        .collect();
    format!(
        "{folder}: {}",
        if each.is_empty() {
            "none".to_string()
        } else {
            each.join(" ")
        }
    )
}

/// What the compiler's answers rest on: the packages of each installed packages' folder it looked in.
pub fn built_with(places: &[String]) -> BuiltWith {
    BuiltWith {
        packages: places
            .iter()
            .map(|place| installed_in(place))
            .collect::<Vec<_>>()
            .join("\n"),
    }
}

/// The TypeScript compiler, the type-based tool for TypeScript, TSX and JavaScript: code-graph's
/// pinned copy in its tools folder, run by a JS runtime through the process's script.
pub struct TypeScriptCompiler {
    copy: ToolCopy,
    /// The process's script; where a program ships it is its own (step 4).
    script: Option<String>,
}

impl TypeScriptCompiler {
    /// The compiler run through the script at `script`.
    pub fn with_script(script: &str) -> Self {
        TypeScriptCompiler {
            copy: typescript_copy(),
            script: Some(script.to_string()),
        }
    }
}

fn typescript_copy() -> ToolCopy {
    ToolCopy::Library(LibraryCopy {
        library: TYPESCRIPT_PACKAGE.to_string(),
        what: "the TypeScript compiler".to_string(),
        holds: COMPILER_HOLDS.iter().map(|s| (*s).to_string()).collect(),
        release: npm_release(TYPESCRIPT_PACKAGE, TYPESCRIPT_VERSION, TYPESCRIPT_SHA512),
    })
}

impl LanguageTool for TypeScriptCompiler {
    fn name(&self) -> &str {
        "the TypeScript compiler"
    }

    fn copy(&self) -> &ToolCopy {
        &self.copy
    }

    /// The process runs on a JS runtime the search path holds. Whether it is too old is learned as
    /// it answers, so that no build starts it twice.
    fn open(&self, repo_dir: &Path, found: &FoundCopy, places: &CopyPlaces) -> Opened {
        let Some(script) = &self.script else {
            return Opened::Unavailable(
                "the TypeScript compiler's process script is not set".to_string(),
            );
        };
        if !Path::new(script).is_file() {
            return Opened::Unavailable(format!(
                "the TypeScript compiler's process script is not a file: {script}"
            ));
        }
        let runtimes = find_runtimes(&places.search_path);
        if runtimes.is_empty() {
            return Opened::Unavailable(format!(
                "no `{}` on PATH to run the TypeScript compiler",
                RUNTIMES.join("` or `")
            ));
        }
        Opened::Tool(Box::new(OpenedTypeScript {
            runtimes,
            script: script.clone(),
            compiler: found.path.clone(),
            repo_dir: repo_dir.to_string_lossy().into_owned(),
            timeout: PROCESS_TIMEOUT,
            env: places.env.clone(),
        }))
    }

    /// The copy, and each runtime's file as it is on disk: a compiler that could not run, its
    /// runtime too old, may run once one of them is another. None where `open` itself says why.
    fn open_conditions(
        &self,
        _repo_dir: &Path,
        found: &FoundCopy,
        places: &CopyPlaces,
    ) -> Option<String> {
        let script = self.script.as_ref()?;
        let runtimes = find_runtimes(&places.search_path);
        if runtimes.is_empty() || !Path::new(script).is_file() {
            return None;
        }
        let mut lines = vec![format!("{} {}", found.path, found.version)];
        lines.extend(runtimes.iter().map(|runtime| file_identity(runtime)));
        Some(lines.join("\n"))
    }

    fn built_with(
        &self,
        _repo_dir: &Path,
        places: &[String],
        _found: &FoundCopy,
        _copy_places: &CopyPlaces,
    ) -> BuiltWith {
        built_with(places)
    }
}

/// The TypeScript compiler for the find order, the tools report and the missing tools answer.
pub static TYPESCRIPT_COMPILER: LazyLock<TypeScriptCompiler> =
    LazyLock::new(|| TypeScriptCompiler {
        copy: typescript_copy(),
        script: None,
    });

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{NoSink, ToolCall, ToolNode};

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "code-graph-typescript-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A shell script standing in for the process: `sh <script>`.
    fn opened(dir: &Path, body: &str, timeout: Duration) -> OpenedTypeScript {
        let script = dir.join("process.sh");
        std::fs::write(&script, body).unwrap();
        OpenedTypeScript {
            runtimes: vec!["/bin/sh".to_string()],
            script: script.to_string_lossy().into_owned(),
            compiler: "/compiler".to_string(),
            repo_dir: dir.to_string_lossy().into_owned(),
            timeout,
            env: ProcessEnv::now(),
        }
    }

    fn answer(
        opened: &OpenedTypeScript,
        read: &dyn Fn(&str) -> Option<String>,
    ) -> Result<Answered, String> {
        let input = ToolInput {
            files: vec![("a.ts".into(), "a()".into())],
            configs: vec![],
            read,
            nodes: vec![ToolNode {
                path: "a.ts".into(),
                name: "a".into(),
                start: 1,
                end: 1,
            }],
            calls: vec![ToolCall {
                path: "a.ts".into(),
                pos: 0,
                name: "a".into(),
                in_macro: false,
                read: false,
            }],
            fields: None,
            accesses: None,
        };
        opened.answer(&input, &mut NoSink)
    }

    #[test]
    fn answers_of_every_shape_are_read_back_as_written() {
        for text in [
            r#"{"nodes":[1,2],"may":[{"rule":"override","nodes":[3]}]}"#,
            r#"{"state":"external"}"#,
            r#"{"state":"unresolved","reason":"tool-error"}"#,
            r#"{"state":"unresolved"}"#,
            r#"{"call":false}"#,
            r#"{"call":"own"}"#,
        ] {
            let value: Value = serde_json::from_str(text).unwrap();
            let answer = answer_of(&value).unwrap();
            assert_eq!(serde_json::to_string(&answer).unwrap(), text);
        }
        assert!(answer_of(&json!({ "state": "elsewhere" })).is_err());
    }

    // Unix only: `opened`'s process is a script of `/bin/sh`.
    #[cfg(unix)]
    #[test]
    fn a_read_is_answered_and_the_last_line_is_the_answer() {
        let dir = scratch("read");
        let tool = opened(
            &dir,
            concat!(
                "read request\n",
                "echo \"$1 \"'{\"read\":\"tsconfig.base.json\"}'\n",
                "read reply\n",
                "echo \"$1 \"'{\"read\":\"absent.json\"}'\n",
                "read none\n",
                "if [ \"$reply\" = '{\"text\":\"{}\"}' ] && [ \"$none\" = '{}' ]; then\n",
                "  echo \"$1 \"'{\"answers\":[{\"state\":\"external\"}],\"notes\":[\"n\"],\"readFrom\":[\"/p\"]}'\n",
                "else\n",
                "  echo \"$1 {\\\"error\\\":\\\"replies $reply $none\\\"}\"\n",
                "fi\n",
            ),
            PROCESS_TIMEOUT,
        );
        let read = |rel: &str| (rel == "tsconfig.base.json").then(|| "{}".to_string());
        let input = ToolInput {
            files: vec![],
            configs: vec![],
            read: &read,
            nodes: vec![],
            calls: vec![],
            fields: None,
            accesses: None,
        };
        #[derive(Default)]
        struct Heard(Vec<String>, Vec<String>);
        impl ToolSink for Heard {
            fn note(&mut self, text: &str) {
                self.0.push(text.to_string());
            }
            fn read_from(&mut self, places: &[String]) {
                self.1.extend_from_slice(places);
            }
        }
        let mut heard = Heard::default();
        assert_eq!(
            tool.answer(&input, &mut heard),
            Ok(Answered::Answers(vec![ToolAnswer::External {
                may: vec![]
            }]))
        );
        assert_eq!(heard.0, vec!["n"]);
        assert_eq!(heard.1, vec!["/p"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_runtime_not_there_is_worded_by_the_spawn_helper() {
        let dir = scratch("gone");
        let mut tool = opened(&dir, "", PROCESS_TIMEOUT);
        tool.runtimes = vec!["/nowhere/node".to_string()];
        assert_eq!(
            answer(&tool, &|_| None),
            Err("the TypeScript compiler's process failed: ENOENT: no such file or directory, posix_spawn '/nowhere/node'".to_string())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Unix only: `opened`'s process is a script of `/bin/sh`.
    #[cfg(unix)]
    #[test]
    fn the_process_starts_in_its_scripts_folder_with_absolute_paths() {
        let dir = scratch("folder");
        let mut tool = opened(
            &dir,
            "read request\npwd -P > folder\nprintf '%s' \"$request\" > request\necho \"$1 \"'{\"answers\":[]}'\n",
            PROCESS_TIMEOUT,
        );
        tool.compiler = "tools/typescript".to_string();
        tool.repo_dir = ".".to_string();
        assert_eq!(answer(&tool, &|_| None), Ok(Answered::Answers(vec![])));
        let written = |name: &str| std::fs::read_to_string(dir.join(name)).unwrap();
        assert_eq!(
            Path::new(written("folder").trim()),
            dir.canonicalize().unwrap()
        );
        let request: Value = serde_json::from_str(&written("request")).unwrap();
        let here = std::env::current_dir().unwrap();
        assert_eq!(
            Path::new(request["repoDir"].as_str().unwrap()),
            here.as_path()
        );
        assert_eq!(
            Path::new(request["compiler"].as_str().unwrap()),
            here.join("tools/typescript")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Unix only: `opened`'s process is a script of `/bin/sh`.
    #[cfg(unix)]
    #[test]
    fn a_process_that_exits_early_names_its_status_and_errors() {
        let dir = scratch("early");
        let tool = opened(&dir, "echo 'out of memory' >&2\nexit 3\n", PROCESS_TIMEOUT);
        assert_eq!(
            answer(&tool, &|_| None),
            Err("the TypeScript compiler's process failed: it ended with exit status: 3 before it answered (out of memory)".to_string())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Unix only: `opened`'s process is a script of `/bin/sh`.
    #[cfg(unix)]
    #[test]
    fn a_process_that_runs_past_its_time_is_stopped() {
        let dir = scratch("slow");
        let tool = opened(&dir, "sleep 30\n", Duration::from_secs(1));
        let started = Instant::now();
        assert_eq!(
            answer(&tool, &|_| None),
            Err(
                "the TypeScript compiler's process failed: it ran past 1 seconds and was stopped"
                    .to_string()
            )
        );
        assert!(started.elapsed() < Duration::from_secs(20));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Unix only: `opened`'s process is a script of `/bin/sh`.
    #[cfg(unix)]
    #[test]
    fn an_error_and_an_unavailable_compiler_are_told_as_tool_ts_tells_them() {
        let dir = scratch("error");
        let tool = opened(
            &dir,
            "read request\necho \"$1 \"'{\"error\":\"boom\"}'\n",
            PROCESS_TIMEOUT,
        );
        assert_eq!(answer(&tool, &|_| None), Err("boom".to_string()));
        let tool = opened(
            &dir,
            "read request\necho \"$1 \"'{\"unavailable\":\"no copy\"}'\n",
            PROCESS_TIMEOUT,
        );
        assert_eq!(
            answer(&tool, &|_| None),
            Ok(Answered::Unavailable("no copy".to_string()))
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What a run told the build, for an input of one call in each file named.
    #[cfg(unix)]
    #[derive(Default)]
    struct Told(Vec<String>);
    #[cfg(unix)]
    impl ToolSink for Told {
        fn note(&mut self, text: &str) {
            self.0.push(text.to_string());
        }
    }

    #[cfg(unix)]
    fn answer_files(
        opened: &OpenedTypeScript,
        files: &[&str],
    ) -> (Result<Answered, String>, Vec<String>) {
        let calls = files
            .iter()
            .map(|path| ToolCall {
                path: (*path).into(),
                pos: 0,
                name: "a".into(),
                in_macro: false,
                read: false,
            })
            .collect();
        let input = ToolInput {
            files: vec![],
            configs: vec![],
            read: &|_| None,
            nodes: vec![],
            calls,
            fields: None,
            accesses: None,
        };
        let mut told = Told::default();
        let answered = opened.answer(&input, &mut told);
        (answered, told.0)
    }

    #[cfg(unix)]
    const TOOL_ERROR: ToolAnswer = ToolAnswer::Unresolved {
        reason: Some(UnresolvedReason::ToolError),
        may: Vec::new(),
    };
    #[cfg(unix)]
    const EXTERNAL: ToolAnswer = ToolAnswer::External { may: Vec::new() };

    // Unix only: `opened`'s process is a script of `/bin/sh`.
    #[cfg(unix)]
    #[test]
    fn what_else_is_printed_is_no_answer() {
        let dir = scratch("printed");
        let tool = opened(
            &dir,
            concat!(
                "echo 'Resolving module x'\n",
                "echo '{\"answers\":[]}'\n",
                "echo '{\"error\":\"no\"}' >&2\n",
                "printf '\\377\\376\\n'\n",
                "read request\n",
                "echo \"said $1 \"'{\"answers\":[]}'\n",
                "printf 'no line end'\n",
                "printf '\\n%s %s\\n' \"$1\" '{\"answers\":[{\"state\":\"external\"}]}'\n",
                "echo 'done'\n",
            ),
            PROCESS_TIMEOUT,
        );
        assert_eq!(
            answer_files(&tool, &["a.ts"]),
            (Ok(Answered::Answers(vec![EXTERNAL])), vec![])
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Unix only: `opened`'s process is a script of `/bin/sh`.
    #[cfg(unix)]
    #[test]
    fn a_process_that_dies_on_a_file_is_run_again_without_its_calls() {
        let dir = scratch("dies");
        // It dies on b.ts whenever it is asked about it.
        let tool = opened(
            &dir,
            concat!(
                "read request\n",
                "echo \"$1 \"'{\"answering\":\"a.ts\"}'\n",
                "case \"$request\" in *'\"path\":\"b.ts\"'*)\n",
                "  echo \"$1 \"'{\"answering\":\"b.ts\"}'\n",
                "  echo 'out of memory' >&2\n",
                "  exit 3;;\n",
                "esac\n",
                "echo \"$1 \"'{\"answers\":[{\"state\":\"external\"},{\"state\":\"external\"}]}'\n",
            ),
            PROCESS_TIMEOUT,
        );
        let (answered, notes) = answer_files(&tool, &["a.ts", "b.ts", "c.ts"]);
        assert_eq!(
            answered,
            Ok(Answered::Answers(vec![EXTERNAL, TOOL_ERROR, EXTERNAL]))
        );
        assert_eq!(
            notes,
            vec![
                "it failed while it answered about b.ts, so the calls and member reads of that file are stored unresolved and no read or write of a field links in it (the TypeScript compiler's process failed: it ended with exit status: 3 before it answered (out of memory))"
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Unix only: `opened`'s process is a script of `/bin/sh`.
    #[cfg(unix)]
    #[test]
    fn a_process_that_keeps_failing_is_run_again_a_bounded_number_of_times() {
        let dir = scratch("keeps");
        // It dies on the first file it is asked about.
        let tool = opened(
            &dir,
            concat!(
                "read request\n",
                "echo run >> runs\n",
                "for file in a.ts b.ts c.ts d.ts; do\n",
                "  case \"$request\" in *'\"path\":\"'$file'\"'*)\n",
                "    echo \"$1 {\\\"answering\\\":\\\"$file\\\"}\"\n",
                "    exit 3;;\n",
                "  esac\n",
                "done\n",
            ),
            PROCESS_TIMEOUT,
        );
        let (answered, notes) = answer_files(&tool, &["a.ts", "b.ts", "c.ts", "d.ts"]);
        assert_eq!(answered, Err("the TypeScript compiler's process failed: it ended with exit status: 3 before it answered".to_string()));
        assert_eq!(notes, Vec::<String>::new());
        let runs = std::fs::read_to_string(dir.join("runs")).unwrap();
        assert_eq!(runs.lines().count(), 1 + MAX_RETRIES);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A runtime that answers it is too old, and what it says.
    #[cfg(unix)]
    fn too_old(dir: &Path, name: &str) -> String {
        let file = stand_in(dir, name);
        let answer = format!(r#"{{"unavailable":"{name} is too old","runtimeTooOld":true}}"#);
        std::fs::write(&file, format!("#!/bin/sh\necho \"$2 \"'{answer}'\n")).unwrap();
        file
    }

    #[cfg(unix)]
    #[test]
    fn a_runtime_that_is_too_old_is_passed_over_for_the_next() {
        let dir = scratch("tooold");
        let mut tool = opened(&dir, "echo \"$1 \"'{\"answers\":[]}'\n", PROCESS_TIMEOUT);
        tool.runtimes.insert(0, too_old(&dir, "old-one"));
        assert_eq!(answer(&tool, &|_| None), Ok(Answered::Answers(vec![])));
        tool.runtimes[1] = too_old(&dir, "old-two");
        assert_eq!(
            answer(&tool, &|_| None),
            Ok(Answered::Unavailable("old-one is too old".to_string()))
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn what_a_compiler_that_could_not_run_rested_on_changes_with_its_runtime() {
        let dir = scratch("conditions");
        let script = dir.join("s.js");
        std::fs::write(&script, "").unwrap();
        let tool = TypeScriptCompiler::with_script(&script.to_string_lossy());
        let found = FoundCopy {
            whose: "code-graph".into(),
            path: "/c".into(),
            version: "5.9.3".into(),
            note: None,
        };
        let places = CopyPlaces {
            search_path: dir.to_string_lossy().into_owned(),
            ..CopyPlaces::default()
        };
        let conditions = || tool.open_conditions(&dir, &found, &places);
        assert_eq!(conditions(), None);
        let node = stand_in(&dir, "node");
        let first = conditions();
        assert!(first.is_some());
        assert_eq!(conditions(), first);
        std::fs::write(&node, "#!/bin/sh\n# another\n").unwrap();
        let second = conditions();
        assert_ne!(second, first);
        stand_in(&dir, "bun");
        assert_ne!(conditions(), second);
        std::fs::remove_file(&script).unwrap();
        assert_eq!(conditions(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn installed_packages_are_listed_by_name_and_version() {
        let dir = scratch("installed");
        let folder = dir.join("node_modules");
        for (name, json) in [
            ("zed", r#"{"version":"1.0.0"}"#),
            ("@scope/inner", r#"{"version":"2.1.0"}"#),
            ("Alpha", r#"{"name":"alpha"}"#),
            ("noversion", "not json"),
        ] {
            let at = folder.join(name);
            std::fs::create_dir_all(&at).unwrap();
            std::fs::write(at.join("package.json"), json).unwrap();
        }
        std::fs::create_dir_all(folder.join(".bin")).unwrap();
        let folder = folder.to_string_lossy().into_owned();
        assert_eq!(
            installed_in(&folder),
            format!("{folder}: @scope/inner@2.1.0 Alpha@? noversion@? zed@1.0.0")
        );
        let missing = dir.join("none").to_string_lossy().into_owned();
        assert_eq!(installed_in(&missing), format!("{missing}: none"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_static_tool_has_no_script_and_the_pin_is_tool_ts_pin() {
        let found = FoundCopy {
            whose: "code-graph".into(),
            path: "/c".into(),
            version: String::new(),
            note: None,
        };
        assert!(matches!(
            TYPESCRIPT_COMPILER.open(Path::new("."), &found, &CopyPlaces::default()),
            Opened::Unavailable(_)
        ));
        let release = TYPESCRIPT_COMPILER.copy().release().unwrap();
        assert_eq!(release.version, "5.9.3");
        assert_eq!(
            release.every_machine.as_ref().unwrap().url,
            "https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz"
        );
    }

    #[test]
    fn no_runtime_on_the_search_path_opens_unavailable() {
        let dir = scratch("noruntime");
        let script = dir.join("s.ts");
        std::fs::write(&script, "").unwrap();
        let tool = TypeScriptCompiler::with_script(&script.to_string_lossy());
        let found = FoundCopy {
            whose: "code-graph".into(),
            path: "/c".into(),
            version: String::new(),
            note: None,
        };
        let places = CopyPlaces {
            search_path: dir.to_string_lossy().into_owned(),
            ..CopyPlaces::default()
        };
        match tool.open(Path::new("."), &found, &places) {
            Opened::Unavailable(why) => {
                assert_eq!(
                    why,
                    "no `node` or `bun` on PATH to run the TypeScript compiler"
                )
            }
            Opened::Tool(_) => panic!("opened with no runtime"),
        }
        assert!(find_runtimes(&dir.to_string_lossy()).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A runnable stand-in for a program in a folder.
    #[cfg(unix)]
    fn stand_in(dir: &Path, program: &str) -> String {
        use std::os::unix::fs::PermissionsExt;
        let file = dir.join(program);
        std::fs::write(&file, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        file.to_string_lossy().into_owned()
    }

    /// The compiler's process runs on Node when the search path has `node`, wherever `bun` is;
    /// on Bun when it has no `node`, or one that is too old.
    #[cfg(unix)]
    #[test]
    fn the_process_runs_on_node_when_found_else_on_bun() {
        let dir = scratch("runtimes");
        let (first, second) = (dir.join("first"), dir.join("second"));
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        let path = format!("{}{PATH_DELIMITER}{}", first.display(), second.display());
        let bun = stand_in(&first, "bun");
        assert_eq!(find_runtimes(&path), vec![bun.clone()]);
        let node = stand_in(&second, "node");
        assert_eq!(find_runtimes(&path), vec![node, bun]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
