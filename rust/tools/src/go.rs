//! Type-based resolution for Go. Go's own type checker,
//! go/types, makes the edges of the graph's calls. code-graph carries a small helper,
//! src/languages/go/gotypes.go, that uses only Go's standard library; it is built once with the
//! user's own `go` into `<state>/tools/gotypes/<key>/gotypes`, under the same key as the TypeScript
//! half builds it, so a helper either half built is the other's too. `go list` lays the repo's
//! packages out and go/types checks them. For each call the built-in parser found, the declaration
//! go/types names is:
//! - resolved, when it is in the repo and exactly one node of the graph: of its name, in its file,
//!   the innermost whose lines hold the declaration's name;
//! - external, when it is outside the repo: the standard library, a module on disk, or a
//!   predeclared name;
//! - resolved with no edge, when the callee is a local variable the helper proves holds one
//!   function literal of the call's own function declaration;
//! - unresolved, otherwise, with the reason the helper reads off the type checker's facts.
//!
//! A call of an interface method also gets a may edge, rule `override`, to the method of each repo
//! type that implements the interface, and keeps its state. It runs no code of the repo and
//! downloads nothing (GOPROXY=off).
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, PoisonError};

mod vendored;
pub(crate) use vendored::files_inside;

use crate::contract::{
    AccessAnswer, Answered, BuiltHelper, BuiltWith, FoundCopy, LanguageTool, MayEdgeGroup, Opened,
    OpenedTool, ProgramCopy, ToolAnswer, ToolCall, ToolCopy, ToolField, ToolInput, ToolNode,
    ToolSink, UnresolvedReason,
};
use crate::environment::ProcessEnv;
use crate::kit::{CopyPlaces, at_least, file_name, join, tools_folder, version_numbers};
use crate::marked::{Lost, clip, failed_answer, run_marked};
use crate::running;
use crate::scratch::ScratchPlace;
use crate::spawn::{absolute, command_in, command_in_own_folder, program_path, spawn_failure};

/// The helper's source, the very file the TypeScript adapter builds.
pub const GOTYPES: &str = include_str!("../../../src/languages/go/gotypes.go");

/// The settings files of a Go module or workspace that the go command reads beside the code; the
/// list of the vendored modules is vendored.rs's.
pub const SETTINGS_FILES: [&str; 4] = ["go.mod", "go.sum", "go.work", "go.work.sum"];

/// The environment the helper runs in: no module is downloaded, no other Go toolchain is fetched,
/// no C compiler runs and no workspace takes over. The checksum database is not asked about the
/// checksums a workspace lacks: that is a request over the network, which names the module, and the
/// go command takes them from the module cache, whose modules it verified when it downloaded them.
pub const HELPER_ENV: [(&str, &str); 5] = [
    ("GOPROXY", "off"),
    ("GOSUMDB", "off"),
    ("GOTOOLCHAIN", "local"),
    ("CGO_ENABLED", "0"),
    ("GOWORK", "off"),
];

/// The variable that names the helper's file of stand-ins for paths of the repo's copy, in the form
/// of the go command's `-overlay`; not set when the copy has no vendored packages.
const OVERLAY_ENV: &str = "CODE_GRAPH_GO_OVERLAY";

/// The rule a may edge to a method that implements a called interface method is made by.
pub const OVERRIDE_RULE: &str = "override";

/// What a declaration in the repo must be to be a node of the graph: no local, parameter or field.
pub const NODE_DECLARATIONS: [&str; 6] =
    ["func", "method", "interface method", "type", "var", "const"];

/// The program type-based resolution for Go runs: the user's own `go`.
pub const GO: &str = "go";

/// The lowest Go code-graph supports: the helper calls go/ast's Unparen, which Go 1.22 added.
pub const LOWEST_GO: &str = "1.22";

/// The files that list the module versions a module or a workspace needs, with their checksums.
const SUM_FILES: [&str; 2] = ["go.sum", "go.work.sum"];

/// The helper's name: its folder in code-graph's tools folder, and its program's name there.
pub const HELPER: &str = "gotypes";

/// The go.mod the helper is built under, in a folder of its own.
pub const BUILD_GO_MOD: &str = "module code-graph.invalid/gotypes\n\ngo 1.22\n";

/// How the helper is built: with no build paths and no version control facts in it.
pub const BUILD_FLAGS: [&str; 2] = ["-trimpath", "-buildvcs=false"];

/// The environment the helper is built in, over the user's with every Go setting taken out.
pub const BUILD_ENV: [(&str, &str); 6] = [
    ("GOENV", "off"),
    ("GOPROXY", "off"),
    ("GOTOOLCHAIN", "local"),
    ("GOWORK", "off"),
    ("CGO_ENABLED", "0"),
    ("GOFLAGS", ""),
];

/// The build's recipe, as the key reads it: its flags and environment, the TypeScript
/// `JSON.stringify({ flags: BUILD_FLAGS, env: BUILD_ENV })`.
pub fn build_recipe() -> String {
    let env: serde_json::Map<String, serde_json::Value> = BUILD_ENV
        .iter()
        .map(|(k, v)| ((*k).to_string(), serde_json::Value::from(*v)))
        .collect();
    serde_json::json!({ "flags": BUILD_FLAGS, "env": env }).to_string()
}

fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The digest of the helper's source code-graph carries.
pub static HELPER_SOURCE: LazyLock<String> = LazyLock::new(|| sha256_hex(GOTYPES));

/// What a built helper rests on: its source, the build's go.mod and recipe, the Go that builds it,
/// exactly, and the machine's kind.
pub struct HelperParts<'a> {
    pub source: &'a str,
    pub go_mod: &'a str,
    pub recipe: &'a str,
    pub go_version: &'a str,
    pub host: &'a str,
}

/// The helper's key: a digest of all it rests on, as the TypeScript `helperKey` makes it.
pub fn helper_key(parts: &HelperParts) -> String {
    let all = [
        parts.source,
        parts.go_mod,
        parts.recipe,
        parts.go_version,
        parts.host,
    ];
    sha256_hex(&serde_json::to_string(&all).expect("strings serialize"))
}

/// Whether a `go version` report is at or above the lowest Go code-graph supports: its first
/// `go<digits>(.<digits>)*` at a word's start, after a leading `go version `.
pub fn supported_go(report: &str) -> bool {
    let report = report.strip_prefix("go version ").unwrap_or(report);
    let word_char = |c: char| c.is_ascii_alphanumeric() || c == '_';
    for (at, _) in report.match_indices("go") {
        if report[..at].chars().next_back().is_some_and(word_char) {
            continue;
        }
        let bytes = &report.as_bytes()[at + 2..];
        let mut end = 0;
        while end < bytes.len() && bytes[end].is_ascii_digit() {
            end += 1;
        }
        if end == 0 {
            continue;
        }
        while end + 1 < bytes.len() && bytes[end] == b'.' && bytes[end + 1].is_ascii_digit() {
            end += 1;
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
        }
        let version = &report[at + 2..at + 2 + end];
        return at_least(&version_numbers(version), &version_numbers(LOWEST_GO));
    }
    false
}

/// A module path or version as the module cache writes it: each capital letter as `!` and the
/// letter in lower case.
fn case_encoded(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if c.is_ascii_uppercase() {
            out.push('!');
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c);
        }
    }
    out
}

/// The module cache's folder for each module version the go.sum files list: `<module>@<version>`,
/// case-encoded, sorted; a line for a module's go.mod alone names no folder.
pub fn cache_folders<'a>(sums: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut out = BTreeSet::new();
    for text in sums {
        for line in text.split('\n') {
            let mut words = line.split_whitespace();
            let (Some(module), Some(version)) = (words.next(), words.next()) else {
                continue;
            };
            if version.ends_with("/go.mod") {
                continue;
            }
            out.insert(format!(
                "{}@{}",
                case_encoded(module),
                case_encoded(version)
            ));
        }
    }
    out.into_iter().collect()
}

/// Every folder that holds one of the files, and each folder above it, up to the root ("."), in
/// the order the TypeScript `foldersOf` adds them.
pub fn folders_of<'a>(files: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut out = vec![".".to_string()];
    for file in files {
        let mut dir = dirname(file);
        while dir != "." && !out.contains(&dir) {
            out.push(dir.clone());
            dir = dirname(&dir);
        }
    }
    out
}

/// The folders that may hold a settings file of a module or a workspace: each that holds Go code or
/// a go.mod, and each folder above it. A module that is only required, through a go.work or a
/// `replace`, may hold no Go file the graph reads, and the go command still reads its go.mod.
fn settings_folders(input: &ToolInput) -> Vec<String> {
    let modules = input.configs.iter().map(|(rel, _)| rel.as_str());
    let modules = modules.filter(|rel| *rel == "go.mod" || rel.ends_with("/go.mod"));
    let files = input.files.iter().map(|(rel, _)| rel.as_str());
    folders_of(files.chain(modules))
}

/// The folder of a relative POSIX path, as `path.posix.dirname`: "." for none.
fn dirname(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        None => ".".to_string(),
        Some(0) => "/".to_string(),
        Some(at) => trimmed[..at].trim_end_matches('/').to_string(),
    }
}

/// What `go env` reports of a `go`, run as the helper runs it, with the user's own settings.
type GoEnv = HashMap<String, String>;

/// The `go`'s environment as it reports it, or why it does not say.
fn go_env(process: &ProcessEnv, program: &str) -> Result<GoEnv, String> {
    let output = running::output_of(
        command_in_own_folder(process, program)
            .args(["env", "-json"])
            .envs(HELPER_ENV),
    )
    .map_err(|error| spawn_failure(program, &error))?;
    if !output.status.success() {
        return Err(format!(
            "`go env` failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let values: HashMap<String, serde_json::Value> = serde_json::from_slice(&output.stdout)
        .map_err(|_| "`go env -json` gave no settings".to_string())?;
    Ok(values
        .into_iter()
        .filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_string())))
        .collect())
}

/// The helper the `go` builds and where it is kept in the tools folder, from what `go env` reports.
fn helper_of(env: &GoEnv, state_dir: &str) -> BuiltHelper {
    let get = |name: &str| env.get(name).cloned().unwrap_or_default();
    let built_by = get("GOVERSION");
    let host = format!("{}/{}", get("GOHOSTOS"), get("GOHOSTARCH"));
    let recipe = build_recipe();
    let key = helper_key(&HelperParts {
        source: &HELPER_SOURCE,
        go_mod: BUILD_GO_MOD,
        recipe: &recipe,
        go_version: &built_by,
        host: &host,
    });
    let path = join(&[&tools_folder(state_dir), HELPER, &key, &file_name(HELPER)]);
    let built = Path::new(&path).exists();
    BuiltHelper {
        name: HELPER.to_string(),
        key,
        source: HELPER_SOURCE.clone(),
        built_by,
        path,
        built,
    }
}

/// The helper the `go` builds, and whether it is built; None when the `go` does not say what it is.
pub fn go_helper(program: &str, places: &CopyPlaces) -> Option<BuiltHelper> {
    let env = go_env(&places.env, program).ok()?;
    Some(helper_of(&env, &places.state_dir))
}

/// Whether a folder, or the nearest folder above it that exists, takes a new folder.
fn takes_a_folder(dir: &str) -> bool {
    let Some(there) = Path::new(dir).ancestors().find(|dir| dir.exists()) else {
        return false;
    };
    new_folder(there, ".code-graph-probe-").is_ok_and(|made| std::fs::remove_dir(made).is_ok())
}

/// A new, empty folder in `base` whose name starts with `prefix`, as Node's `mkdtemp`.
pub(crate) fn new_folder(base: &Path, prefix: &str) -> Result<std::path::PathBuf, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    for attempt in 0..100u32 {
        let folder = base.join(format!(
            "{prefix}{:06x}",
            (stamp as u64 ^ (u64::from(std::process::id()) << 20)).wrapping_add(u64::from(attempt))
                & 0xff_ffff
        ));
        match std::fs::create_dir(&folder) {
            Ok(()) => return Ok(folder),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    Err(format!(
        "no folder {prefix}* could be made in {}",
        base.display()
    ))
}

/// Builds the helper in `work` with the environment `process`, `env` being the `go`'s own report, and
/// moves it to `helper_path`.
fn build_in(
    work: &Path,
    program: &str,
    process: &ProcessEnv,
    env: &GoEnv,
    helper_path: &str,
) -> Result<(), String> {
    let io = |error: std::io::Error| error.to_string();
    std::fs::write(work.join(format!("{HELPER}.go")), GOTYPES).map_err(io)?;
    std::fs::write(work.join("go.mod"), BUILD_GO_MOD).map_err(io)?;
    // None of the user's Go settings; the user's build cache, and the `go`'s own root.
    let out = work.join(file_name(HELPER));
    let get = |name: &str| env.get(name).cloned().unwrap_or_default();
    let mut build = command_in(process, program, work);
    for name in env.keys() {
        build.env_remove(name);
    }
    build
        .arg("build")
        .args(BUILD_FLAGS)
        .arg("-o")
        .arg(absolute(&out.to_string_lossy()))
        .arg(".")
        .envs(BUILD_ENV)
        .env("GOCACHE", get("GOCACHE"))
        .env("GOROOT", get("GOROOT"));
    let run = running::output_of(&mut build);
    let failed = |why: String| format!("the Go helper could not be built: {why}");
    match run {
        Err(error) => {
            return Err(failed(spawn_failure(program, &error)));
        }
        Ok(output) if !output.status.success() => {
            return Err(failed(
                String::from_utf8_lossy(&output.stderr).trim().to_string(),
            ));
        }
        Ok(_) => {}
    }
    std::fs::rename(&out, helper_path).map_err(io)
}

/// Held while the helper is built: of two builds run at once, the second finds the first's, which
/// Windows would not let it replace while it runs.
static BUILDING: Mutex<()> = Mutex::new(());

/// The helper the `go` builds: built once, the first time it is asked for, in a folder of its own
/// under a temporary name and moved into place; then each helper of another key is removed.
pub fn built_helper(program: &str, places: &CopyPlaces) -> Result<String, String> {
    let env = go_env(&places.env, program)
        .map_err(|why| format!("the Go helper could not be built: {why}"))?;
    let _building = BUILDING.lock().unwrap_or_else(PoisonError::into_inner);
    let helper = helper_of(&env, &places.state_dir);
    if helper.built {
        return Ok(helper.path);
    }
    let path = Path::new(&helper.path);
    let folder = path.parent().expect("the helper sits in its key's folder");
    std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
    let work = new_folder(folder, ".build-")?;
    let built = build_in(&work, program, &places.env, &env, &helper.path);
    let _ = std::fs::remove_dir_all(&work);
    built?;
    let all = folder
        .parent()
        .expect("the key's folder sits in the helper's folder");
    if let Ok(entries) = std::fs::read_dir(all) {
        for entry in entries.flatten() {
            let other = entry.path();
            if entry.file_name().to_string_lossy() != helper.key
                && other.join(file_name(HELPER)).exists()
            {
                let _ = std::fs::remove_dir_all(other);
            }
        }
    }
    Ok(helper.path)
}

/// A declaration in a file of the repo, as the helper names it.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct HelperPlace {
    pub file: String,
    pub line: u32,
    pub name: String,
    pub what: String,
}

/// What go/types names for one call; see gotypes.go.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct HelperAnswer {
    pub repo: Option<HelperPlace>,
    pub external: Option<String>,
    #[serde(default)]
    pub own: bool,
    pub unresolved: Option<String>,
    pub reason: Option<UnresolvedReason>,
}

/// The helper's answer for one call; see gotypes.go.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct HelperCall {
    pub file: String,
    pub pos: u32,
    #[serde(default)]
    pub line: u32,
    pub name: String,
    #[serde(default)]
    pub callee: String,
    #[serde(default)]
    pub kind: String,
    pub answer: HelperAnswer,
    /// For a call of an interface method: each repo method it may run by dispatch.
    #[serde(default)]
    pub may: Option<Vec<HelperPlace>>,
    /// What the helper failed with at this call.
    #[serde(default)]
    pub error: Option<String>,
}

/// A name a file reads or uses as a type, and the declaration in the repo go/types names for it.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct HelperRead {
    #[serde(default)]
    pub file: String,
    pub pos: u32,
    pub to: HelperPlace,
}

/// A name a file reads or writes a field by, and the field of the repo go/types names for it: its file
/// and the type that declares it.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct HelperField {
    pub pos: u32,
    pub file: String,
    pub holder: String,
}

/// One line of the helper's output; see gotypes.go.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct HelperLine {
    file: Option<String>,
    calls: Vec<HelperCall>,
    reads: Vec<HelperRead>,
    fields: Vec<HelperField>,
    lost: Option<String>,
    unread: Option<String>,
    may: Option<String>,
    error: String,
    cannot_check: Option<String>,
    end: Option<serde::de::IgnoredAny>,
}

/// The helper's answers: its answer for each call, each name read and each field, and what it failed at.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HelperOutput {
    pub calls: Vec<HelperCall>,
    pub reads: Vec<HelperRead>,
    /// The fields each file reads and writes, by the file.
    pub fields: HashMap<String, Vec<HelperField>>,
    pub lost: Lost,
    /// What could not be checked at all, a module, a workspace or a package, each with why.
    pub not_checked: Vec<String>,
}

/// How many of the things that could not be checked the layer's note names.
const NAMED_NOT_CHECKED: usize = 3;

/// The note's part about what could not be checked at all; None when everything could.
fn not_checked_note(what: &[String]) -> Option<String> {
    if what.is_empty() {
        return None;
    }
    let mut named: Vec<String> = what
        .iter()
        .take(NAMED_NOT_CHECKED)
        .map(|one| clip(one))
        .collect();
    if what.len() > NAMED_NOT_CHECKED {
        named.push(format!("and {} more", what.len() - NAMED_NOT_CHECKED));
    }
    Some(format!("go/types could not check {}", named.join("; ")))
}

/// Reads the helper's lines. What the type checker could not check at all costs the files the helper
/// says it does; a run that answered no file and failed gives no answer.
fn output_of(lines: Vec<HelperLine>, ended: Option<String>) -> Result<HelperOutput, String> {
    let mut out = HelperOutput::default();
    let mut whole = false;
    for line in lines {
        whole |= line.end.is_some();
        out.not_checked.extend(line.cannot_check);
        if let Some(package) = line.unread {
            out.lost.unread.insert(package, line.error);
        } else if let Some(at) = line.may {
            out.lost.may.push((at, line.error));
        } else if let Some(file) = line.file {
            match line.lost {
                Some(error) => {
                    out.lost.files.insert(file, error);
                }
                None => {
                    out.reads
                        .extend(line.reads.into_iter().map(|read| HelperRead {
                            file: file.clone(),
                            ..read
                        }));
                    out.fields.insert(file.clone(), line.fields);
                    out.lost.answered.insert(file);
                    out.calls.extend(line.calls);
                }
            }
        }
    }
    if !out.not_checked.is_empty() && out.lost.answered.is_empty() {
        let all = out.not_checked.join("; ");
        return Err(format!("go/types could not check {all}"));
    }
    if !whole {
        out.lost.ended = Some(ended.unwrap_or_else(|| "it ended with no last line".to_string()));
    }
    if let Some(why) = out.lost.everything() {
        return Err(format!("the Go helper failed: {why}"));
    }
    Ok(out)
}

/// Writes the repo's Go files and the settings files of its modules and workspaces under `scratch`,
/// with the packages the repo at `repo_dir` vendors, runs the helper and reads its answer.
fn run_in(
    scratch: &Path,
    repo_dir: &Path,
    input: &ToolInput,
    (program, helper): (&str, &str),
    process: &ProcessEnv,
) -> Result<HelperOutput, String> {
    let (files, read) = (&input.files, input.read);
    let io = |error: std::io::Error| error.to_string();
    let repo = scratch.join("repo");
    let write = |rel: &str, text: &str| -> Result<(), String> {
        let file = Path::new(&join(&[&repo.to_string_lossy(), rel])).to_path_buf();
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(io)?;
        }
        std::fs::write(&file, text).map_err(io)
    };
    let vendored = vendored::lay_out(repo_dir, scratch, input)?;
    for (rel, text) in files {
        if rel.ends_with(".go") && !vendored.set_aside.contains(rel) {
            write(rel, text)?;
        }
    }
    for dir in settings_folders(input) {
        for name in SETTINGS_FILES {
            let rel = if dir == "." {
                name.to_string()
            } else {
                format!("{dir}/{name}")
            };
            if let Some(text) = read(&rel) {
                write(&rel, &text)?;
            }
        }
    }
    let mut command = command_in(process, helper, scratch);
    command
        .arg(program_path(process, program))
        .arg(&repo)
        .envs(HELPER_ENV);
    command.env_remove(OVERLAY_ENV);
    if let Some(stand_ins) = vendored.stand_ins {
        let overlay = scratch.join("overlay.json");
        let text = serde_json::json!({ "Replace": stand_ins }).to_string();
        std::fs::write(&overlay, text).map_err(io)?;
        command.env(OVERLAY_ENV, &overlay);
    }
    let heard =
        run_marked(command, helper).map_err(|why| format!("the Go helper failed: {why}"))?;
    output_of(heard.lines, heard.ended)
}

/// Runs the helper on the repo's files, written to a scratch folder with the settings files of its
/// modules and workspaces and the packages the repo at `repo_dir` vendors, and returns
/// its answer.
pub fn run_helper(
    repo_dir: &Path,
    input: &ToolInput,
    program: &str,
    helper: &str,
    place: &ScratchPlace,
) -> Result<HelperOutput, String> {
    let scratch = place.make()?;
    run_in(
        scratch.path(),
        repo_dir,
        input,
        (program, helper),
        place.env(),
    )
}

/// A node of one file, by its index among all the input's nodes.
#[derive(Clone, Copy)]
struct Place<'a> {
    index: usize,
    name: &'a str,
    start: u32,
    end: u32,
}

fn unresolved(reason: Option<UnresolvedReason>, may: Vec<MayEdgeGroup>) -> ToolAnswer {
    ToolAnswer::Unresolved { reason, may }
}

/// The answers for the graph's calls and the names it asks about as reads, one for each, in order.
pub fn answer_calls(nodes: &[ToolNode], calls: &[ToolCall], out: &HelperOutput) -> Vec<ToolAnswer> {
    let mut by_file: HashMap<&str, Vec<Place>> = HashMap::new();
    for (index, node) in nodes.iter().enumerate() {
        by_file.entry(node.path.as_str()).or_default().push(Place {
            index,
            name: &node.name,
            start: node.start,
            end: node.end,
        });
    }
    // A later answer at one place stands, as a later `Map.set` does. A call whose callee is no
    // name: the graph names it by its callee's text, the helper by none.
    let mut by_place: HashMap<(&str, u32, &str), &HelperCall> = HashMap::new();
    let mut nameless: HashMap<(&str, u32), &HelperCall> = HashMap::new();
    for c in &out.calls {
        if c.name.is_empty() {
            nameless.insert((c.file.as_str(), c.pos), c);
        } else {
            by_place.insert((c.file.as_str(), c.pos, c.name.as_str()), c);
        }
    }
    let mut read_at: HashMap<(&str, u32), &HelperPlace> = HashMap::new();
    for read in &out.reads {
        read_at.insert((read.file.as_str(), read.pos), &read.to);
    }
    // The declaration is the innermost node of its name, in its file, that holds its line; several
    // alike: no proof picks one.
    let innermost_of = |place: &HelperPlace| -> Vec<usize> {
        let fit: Vec<&Place> = by_file
            .get(place.file.as_str())
            .map(|nodes| {
                nodes
                    .iter()
                    .filter(|n| {
                        n.name == place.name && n.start <= place.line && n.end >= place.line
                    })
                    .collect()
            })
            .unwrap_or_default();
        let Some(size) = fit
            .iter()
            .map(|n| i64::from(n.end) - i64::from(n.start))
            .min()
        else {
            return Vec::new();
        };
        fit.iter()
            .filter(|n| i64::from(n.end) - i64::from(n.start) == size)
            .map(|n| n.index)
            .collect()
    };
    // The call's may edges: each implementing method that is one node, once, never the must edge's.
    let may_of = |c: &HelperCall, must: Option<usize>| -> Vec<MayEdgeGroup> {
        let mut nodes: Vec<usize> = Vec::new();
        for place in c.may.iter().flatten() {
            let found = innermost_of(place);
            if found.len() == 1 && Some(found[0]) != must && !nodes.contains(&found[0]) {
                nodes.push(found[0]);
            }
        }
        if nodes.is_empty() {
            return Vec::new();
        }
        vec![MayEdgeGroup {
            rule: OVERRIDE_RULE.to_string(),
            nodes,
        }]
    };
    let answer_of = |c: &HelperCall| -> ToolAnswer {
        let a = &c.answer;
        if a.external.is_some() {
            return ToolAnswer::External {
                may: may_of(c, None),
            };
        }
        if a.own {
            return ToolAnswer::Own;
        }
        let Some(repo) = a
            .repo
            .as_ref()
            .filter(|r| NODE_DECLARATIONS.contains(&r.what.as_str()))
        else {
            return unresolved(a.reason, may_of(c, None));
        };
        let innermost = innermost_of(repo);
        if innermost.len() == 1 {
            return ToolAnswer::Resolved {
                nodes: vec![innermost[0]],
                may: may_of(c, Some(innermost[0])),
            };
        }
        // None: a declaration that is no node has no reason that is true of it.
        let reason = (innermost.len() > 1).then_some(UnresolvedReason::Ambiguous);
        unresolved(reason, may_of(c, None))
    };
    calls
        .iter()
        .map(|call| {
            if call.read {
                // A read go/types names no declaration of the repo for is left to the build's rules.
                let to = read_at.get(&(call.path.as_str(), call.pos));
                return match to.map(|to| innermost_of(to)).as_deref() {
                    Some([node]) => ToolAnswer::Resolved {
                        nodes: vec![*node],
                        may: Vec::new(),
                    },
                    _ => ToolAnswer::Unanswered,
                };
            }
            if let Some(c) = by_place.get(&(call.path.as_str(), call.pos, call.name.as_str())) {
                return answer_of(c);
            }
            if out.lost.holds(&call.path) {
                return failed_answer();
            }
            // A nameless call at its place gives its reason; any other has no declaration.
            match nameless.get(&(call.path.as_str(), call.pos)) {
                Some(at) => unresolved(at.answer.reason, Vec::new()),
                None => unresolved(Some(UnresolvedReason::NoDeclaration), Vec::new()),
            }
        })
        .collect()
}

/// The answers for the graph's accesses of a field, one for each, in order: the field go/types names.
/// Empty for a use of a type, which is answered as a read is, and where it names no field of the repo
/// that a node is.
fn answer_fields(
    fields: &[ToolField],
    asked: &[ToolCall],
    out: &HelperOutput,
) -> Vec<AccessAnswer> {
    let mut nodes: HashMap<(&str, &str, &str), Vec<usize>> = HashMap::new();
    for (index, f) in fields.iter().enumerate() {
        let key = (f.path.as_str(), f.holder.as_str(), f.name.as_str());
        nodes.entry(key).or_default().push(index);
    }
    let mut named: HashMap<(&str, u32), &HelperField> = HashMap::new();
    for (file, found) in &out.fields {
        named.extend(found.iter().map(|f| ((file.as_str(), f.pos), f)));
    }
    let field = |access: &ToolCall| {
        let to = named.get(&(access.path.as_str(), access.pos))?;
        let key = (to.file.as_str(), to.holder.as_str(), access.name.as_str());
        match nodes.get(&key)?[..] {
            [one] => Some(one),
            _ => None,
        }
    };
    let answer = |access: &ToolCall| AccessAnswer {
        fields: field(access).into_iter().collect(),
        ..AccessAnswer::default()
    };
    asked.iter().map(answer).collect()
}

/// The go.sum files of the folders.
fn sums_of(folders: &[String], read: &dyn Fn(&str) -> Option<String>) -> Vec<String> {
    let mut out = Vec::new();
    for dir in folders {
        for name in SUM_FILES {
            let rel = if dir == "." {
                name.to_string()
            } else {
                format!("{dir}/{name}")
            };
            if let Some(text) = read(&rel) {
                out.push(text);
            }
        }
    }
    out
}

/// Where the go command keeps the module cache, as `go env` reports it; None when it does not say.
fn module_cache(process: &ProcessEnv, program: &str) -> Option<String> {
    let output = running::output_of(
        command_in_own_folder(process, program)
            .args(["env", "GOMODCACHE"])
            .envs(HELPER_ENV),
    )
    .ok()?;
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (output.status.success() && !text.is_empty()).then_some(text)
}

/// The `go env` settings that select which files and packages the helper loads (the TypeScript
/// RECORDED_GO_SETTINGS says why each).
pub const RECORDED_GO_SETTINGS: [&str; 20] = [
    "CGO_ENABLED",
    "GO111MODULE",
    "GO386",
    "GOAMD64",
    "GOARCH",
    "GOARM",
    "GOARM64",
    "GOEXPERIMENT",
    "GOFIPS140",
    "GOFLAGS",
    "GOMIPS",
    "GOMIPS64",
    "GOOS",
    "GOPATH",
    "GOPPC64",
    "GORISCV64",
    "GOROOT",
    "GOTOOLCHAIN",
    "GOWASM",
    "GOWORK",
];

/// One line per recorded setting `go env` reports, `go env <NAME>: <value>`, sorted by name.
pub fn go_settings(env: &HashMap<String, String>) -> Vec<String> {
    let mut names = RECORDED_GO_SETTINGS.to_vec();
    names.sort_unstable();
    names
        .into_iter()
        .filter_map(|name| env.get(name).map(|value| format!("go env {name}: {value}")))
        .collect()
}

/// Go's type checker, the type-based tool for Go.
pub struct GoTypeChecker {
    copy: ToolCopy,
}

/// The type checker opened with the `go` the find order found and the helper it built.
struct OpenedGo {
    program: String,
    helper: String,
    scratch: ScratchPlace,
    repo_dir: PathBuf,
}

impl OpenedTool for OpenedGo {
    fn answer(&self, input: &ToolInput, sink: &mut dyn ToolSink) -> Result<Answered, String> {
        let folders = settings_folders(input);
        sink.read_from(&cache_folders(
            sums_of(&folders, input.read).iter().map(String::as_str),
        ));
        sink.read_from(&vendored::places(folders, input.read));
        let out = run_helper(
            &self.repo_dir,
            input,
            &self.program,
            &self.helper,
            &self.scratch,
        )?;
        let failed = out.calls.iter().filter_map(|c| {
            let error = c.error.as_deref()?;
            Some(((c.file.as_str(), c.pos, c.name.as_str()), error))
        });
        let notes = [
            out.lost.note(input, &failed.collect()),
            not_checked_note(&out.not_checked),
        ];
        for note in notes.into_iter().flatten() {
            sink.note(&note);
        }
        if let (Some(fields), Some(accesses)) = (&input.fields, &input.accesses) {
            sink.accessed(answer_fields(fields, accesses, &out));
        }
        Ok(Answered::Answers(answer_calls(
            &input.nodes,
            &input.calls,
            &out,
        )))
    }
}

impl LanguageTool for GoTypeChecker {
    fn name(&self) -> &str {
        "Go's type checker (go/types)"
    }

    fn copy(&self) -> &ToolCopy {
        &self.copy
    }

    /// The first index of a Go repo builds the helper; a failed build means name-based resolution.
    /// The state folder is checked before the helper, which is kept there, is built or run.
    fn open(&self, repo_dir: &Path, found: &FoundCopy, places: &CopyPlaces) -> Opened {
        let scratch = match ScratchPlace::open(places, Some(repo_dir)) {
            Ok(scratch) => scratch,
            Err(why) => return Opened::Unavailable(why),
        };
        match built_helper(&found.path, places) {
            Ok(helper) => Opened::Tool(Box::new(OpenedGo {
                program: found.path.clone(),
                helper,
                scratch,
                repo_dir: repo_dir.to_path_buf(),
            })),
            Err(why) => Opened::Unavailable(why),
        }
    }

    /// Opening builds the helper, a compile of go/types, so a check reads what that build needs
    /// instead: a `go` that reports its settings, its root with go/types' source, a build cache and a
    /// tools folder it can write, and a state folder that can hold scratch folders. With the helper built, opening is cheap and is itself the
    /// check: what lacks then is a place for scratch folders.
    fn open_conditions(
        &self,
        repo_dir: &Path,
        found: &FoundCopy,
        places: &CopyPlaces,
    ) -> Option<String> {
        if let Some(why) = ScratchPlace::inside_repo(places, repo_dir) {
            return Some(format!("scratch folders: {why}"));
        }
        let env = match go_env(&places.env, &found.path) {
            Ok(env) => env,
            Err(_) => return Some("go env: none".to_string()),
        };
        let helper = helper_of(&env, &places.state_dir);
        if helper.built {
            return None;
        }
        let get = |name: &str| env.get(name).map(String::as_str).unwrap_or_default();
        let says = |held: bool, yes: &str, no: &str| (if held { yes } else { no }).to_string();
        let source = join(&[get("GOROOT"), "src", "go", "types"]);
        let mut lines = vec![
            format!("helper: {}", helper.key),
            format!(
                "{source}: {}",
                says(Path::new(&source).exists(), "held", "not held")
            ),
        ];
        for folder in [get("GOCACHE"), &tools_folder(&places.state_dir)] {
            lines.push(format!(
                "{folder}: {}",
                says(takes_a_folder(folder), "writable", "not writable")
            ));
        }
        let scratch = ScratchPlace::open(places, Some(repo_dir));
        lines.push(format!(
            "scratch folders: {}",
            scratch.err().as_deref().unwrap_or("can be made")
        ));
        Some(lines.join("\n"))
    }

    /// The module cache: of each module version go.sum lists, whether the cache holds it; of each
    /// folder that may vendor packages, what it holds; then the Go settings that select what is loaded.
    fn built_with(
        &self,
        repo_dir: &Path,
        places: &[String],
        found: &FoundCopy,
        copy_places: &CopyPlaces,
    ) -> BuiltWith {
        if let Some(why) = ScratchPlace::inside_repo(copy_places, repo_dir) {
            return BuiltWith { packages: why };
        }
        let program = &found.path;
        let cache = module_cache(&copy_places.env, program);
        let mut lines = vec![format!(
            "module cache: {}",
            cache.as_deref().unwrap_or("none")
        )];
        for place in places {
            if let Some(line) = vendored::record(repo_dir, place) {
                lines.push(line);
                continue;
            }
            let held = cache.as_ref().is_some_and(|cache| {
                let mut parts = vec![cache.as_str()];
                parts.extend(place.split('/'));
                Path::new(&join(&parts)).exists()
            });
            lines.push(format!(
                "{place}: {}",
                if held { "held" } else { "not held" }
            ));
        }
        match go_env(&copy_places.env, program) {
            Ok(env) => lines.extend(go_settings(&env)),
            Err(_) => lines.push("go env: none".to_string()),
        }
        BuiltWith {
            packages: lines.join("\n"),
        }
    }

    fn helper(&self, found: &FoundCopy, places: &CopyPlaces) -> Option<BuiltHelper> {
        go_helper(&found.path, places)
    }
}

/// Go's type checker: the user's own `go`, never a copy of code-graph's.
pub static GO_TYPE_CHECKER: LazyLock<GoTypeChecker> = LazyLock::new(|| GoTypeChecker {
    copy: ToolCopy::Program(ProgramCopy {
        program: GO.to_string(),
        what: "the `go` command".to_string(),
        version_args: vec!["version".to_string()],
        env: HELPER_ENV
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect(),
        report: Box::new(|output| output.stdout.trim().to_string()),
        lowest: format!("Go {LOWEST_GO}"),
        supported: Box::new(supported_go),
        user_places: None,
        program_installs: false,
        release: None,
    }),
});

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supported_gos_start_at_1_22() {
        assert!(supported_go("go version go1.22.0 darwin/arm64"));
        assert!(supported_go("go version go1.27.5 linux/amd64"));
        assert!(supported_go("go version devel go1.23-abc linux/amd64"));
        assert!(!supported_go("go version go1.21.9 linux/amd64"));
        assert!(!supported_go("nothing"));
        assert!(!supported_go("ergo1.30"));
    }

    #[test]
    fn the_key_digests_every_part_and_the_recipe_is_the_typescript_json() {
        assert_eq!(
            build_recipe(),
            r#"{"flags":["-trimpath","-buildvcs=false"],"env":{"GOENV":"off","GOPROXY":"off","GOTOOLCHAIN":"local","GOWORK":"off","CGO_ENABLED":"0","GOFLAGS":""}}"#
        );
        let parts = |go_version| HelperParts {
            source: "s",
            go_mod: "m",
            recipe: "r",
            go_version,
            host: "darwin/arm64",
        };
        assert_eq!(
            helper_key(&parts("go1.22")),
            sha256_hex(r#"["s","m","r","go1.22","darwin/arm64"]"#)
        );
        assert_ne!(helper_key(&parts("go1.22")), helper_key(&parts("go1.23")));
    }

    #[test]
    fn cache_folders_are_case_encoded_and_skip_go_mod_lines() {
        let sums = [
            "github.com/BurntSushi/toml v1.2.0 h1:x=\ngithub.com/BurntSushi/toml v1.2.0/go.mod h1:y=\n\n",
            "a.test/b v0.1.0 h1:z=\n",
        ];
        assert_eq!(
            cache_folders(sums),
            ["a.test/b@v0.1.0", "github.com/!burnt!sushi/toml@v1.2.0"]
        );
    }

    #[test]
    fn folders_of_lists_each_folder_up_to_the_root() {
        assert_eq!(
            folders_of(["a/b/c.go", "a/d.go", "e.go"]),
            [".", "a/b", "a"]
        );
    }

    fn node(path: &str, name: &str, start: u32, end: u32) -> ToolNode {
        ToolNode {
            path: path.into(),
            name: name.into(),
            start,
            end,
        }
    }

    fn place(file: &str, line: u32, name: &str, what: &str) -> HelperPlace {
        HelperPlace {
            file: file.into(),
            line,
            name: name.into(),
            what: what.into(),
        }
    }

    fn call(
        pos: u32,
        name: &str,
        answer: HelperAnswer,
        may: Option<Vec<HelperPlace>>,
    ) -> HelperCall {
        HelperCall {
            file: "m.go".into(),
            pos,
            line: 1,
            name: name.into(),
            callee: "name".into(),
            kind: "call".into(),
            answer,
            may,
            error: None,
        }
    }

    fn tool_call(pos: u32, name: &str) -> ToolCall {
        ToolCall {
            path: "m.go".into(),
            pos,
            name: name.into(),
            in_macro: false,
            read: false,
        }
    }

    #[test]
    fn calls_map_to_innermost_nodes_with_reasons_and_may_edges() {
        let nodes = vec![
            node("a.go", "Fruit", 6, 8),
            node("a.go", "Ripen", 7, 7),
            node("a.go", "Ripen", 12, 12),
            node("b.go", "Twin", 1, 3),
            node("b.go", "Twin", 1, 3),
        ];
        let calls = vec![
            tool_call(10, "Ripen"),
            tool_call(20, "ToUpper"),
            tool_call(30, "pluck"),
            tool_call(40, "f"),
            tool_call(50, "Twin"),
            tool_call(60, "gone"),
            tool_call(70, "(x)"),
        ];
        let out = HelperOutput {
            reads: Vec::new(),
            fields: HashMap::new(),
            calls: vec![
                call(
                    10,
                    "Ripen",
                    HelperAnswer {
                        repo: Some(place("a.go", 7, "Ripen", "interface method")),
                        ..Default::default()
                    },
                    Some(vec![
                        place("a.go", 12, "Ripen", "method"),
                        place("a.go", 7, "Ripen", "method"),
                    ]),
                ),
                call(
                    20,
                    "ToUpper",
                    HelperAnswer {
                        external: Some("strings.ToUpper".into()),
                        ..Default::default()
                    },
                    None,
                ),
                call(
                    30,
                    "pluck",
                    HelperAnswer {
                        own: true,
                        ..Default::default()
                    },
                    None,
                ),
                call(
                    40,
                    "f",
                    HelperAnswer {
                        repo: Some(place("a.go", 18, "f", "local")),
                        reason: Some(UnresolvedReason::Indirect),
                        ..Default::default()
                    },
                    None,
                ),
                call(
                    50,
                    "Twin",
                    HelperAnswer {
                        repo: Some(place("b.go", 2, "Twin", "func")),
                        ..Default::default()
                    },
                    None,
                ),
                call(
                    70,
                    "",
                    HelperAnswer {
                        unresolved: Some("the callee is no name".into()),
                        reason: Some(UnresolvedReason::Indirect),
                        ..Default::default()
                    },
                    None,
                ),
            ],
            lost: Lost::default(),
            not_checked: vec![],
        };
        let json: Vec<String> = answer_calls(&nodes, &calls, &out)
            .iter()
            .map(|a| serde_json::to_string(a).unwrap())
            .collect();
        assert_eq!(
            json,
            [
                r#"{"nodes":[1],"may":[{"rule":"override","nodes":[2]}]}"#,
                r#"{"state":"external"}"#,
                r#"{"call":"own"}"#,
                r#"{"state":"unresolved","reason":"indirect"}"#,
                r#"{"state":"unresolved","reason":"ambiguous"}"#,
                r#"{"state":"unresolved","reason":"no-declaration"}"#,
                r#"{"state":"unresolved","reason":"indirect"}"#,
            ]
        );
    }

    #[test]
    fn a_read_goes_to_the_one_node_go_types_names_or_is_left_to_the_build() {
        let nodes = [
            node("a.go", "Rate", 3, 3),
            node("b.go", "Twin", 1, 3),
            node("b.go", "Twin", 1, 3),
        ];
        let read = |pos, to| HelperRead {
            file: "m.go".into(),
            pos,
            to,
        };
        let out = HelperOutput {
            reads: vec![
                read(5, place("a.go", 3, "Rate", "const")),
                read(9, place("b.go", 2, "Twin", "type")),
            ],
            ..Default::default()
        };
        let asked = [(5, "Rate"), (9, "Twin"), (12, "other")].map(|(pos, name)| ToolCall {
            read: true,
            ..tool_call(pos, name)
        });
        assert_eq!(
            answer_calls(&nodes, &asked, &out),
            [
                ToolAnswer::Resolved {
                    nodes: vec![0],
                    may: Vec::new()
                },
                ToolAnswer::Unanswered,
                ToolAnswer::Unanswered
            ]
        );
    }

    fn read(lines: &[&str], ended: Option<&str>) -> Result<HelperOutput, String> {
        let lines = lines.iter().map(|l| serde_json::from_str(l).unwrap());
        output_of(lines.collect(), ended.map(str::to_string))
    }

    const M: &str = r#"{"file":"m.go","calls":[{"file":"m.go","pos":10,"off":10,"line":1,"name":"len","callee":"name","kind":"builtin","answer":{"external":"predeclared"}}]}"#;

    #[test]
    fn a_lost_file_and_an_early_end_cost_only_what_was_not_answered() {
        let at = |path: &str| ToolCall {
            path: path.into(),
            ..tool_call(10, "len")
        };
        let answers = |out: &HelperOutput| -> Vec<String> {
            answer_calls(&[], &[at("m.go"), at("n.go"), at("o.go")], out)
                .iter()
                .map(|a| serde_json::to_string(a).unwrap())
                .collect()
        };
        const EXTERNAL: &str = r#"{"state":"external"}"#;
        const FAILED: &str = r#"{"state":"unresolved","reason":"tool-error"}"#;
        const NONE: &str = r#"{"state":"unresolved","reason":"no-declaration"}"#;
        let lost = r#"{"file":"n.go","lost":"boom"}"#;
        let whole = read(&[M, lost, r#"{"end":{"go":"go1.27"}}"#], None).unwrap();
        assert_eq!(answers(&whole), [EXTERNAL, FAILED, NONE]);
        let cut = read(&[M], Some("no memory")).unwrap();
        assert_eq!(answers(&cut), [EXTERNAL, FAILED, FAILED]);
    }

    #[test]
    fn a_run_with_no_answer_is_an_error() {
        assert_eq!(
            read(&[], Some("no memory")).unwrap_err(),
            "the Go helper failed: no memory"
        );
        let end = r#"{"end":{"go":"go1.27"}}"#;
        assert_eq!(
            read(&[r#"{"file":"m.go","lost":"boom"}"#, end], None).unwrap_err(),
            "the Go helper failed: boom"
        );
        assert_eq!(
            read(&[r#"{"cannotCheck":"p: too new"}"#], Some("cut")).unwrap_err(),
            "go/types could not check p: too new"
        );
        assert!(read(&[end], None).unwrap().calls.is_empty());
    }

    #[test]
    fn go_what_could_not_be_checked_costs_its_files_and_is_named() {
        let cannot = r#"{"cannotCheck":"the module at b: too new\nmore"}"#;
        let lost = r#"{"file":"b/n.go","lost":"could not check the module at b: too new"}"#;
        let out = read(&[M, cannot, lost, r#"{"end":{"go":"go1.27"}}"#], None).unwrap();
        assert_eq!(out.calls.len(), 1);
        assert!(out.lost.holds("b/n.go") && !out.lost.holds("m.go"));
        assert_eq!(
            not_checked_note(&out.not_checked).unwrap(),
            "go/types could not check the module at b: too new"
        );
        let four = ["a", "b", "c", "d"].map(str::to_string);
        assert_eq!(
            not_checked_note(&four).unwrap(),
            "go/types could not check a; b; c; and 1 more"
        );
        assert_eq!(not_checked_note(&[]), None);
    }

    #[test]
    fn go_settings_are_read_beside_each_go_mod_too() {
        let input = ToolInput {
            files: vec![("a/x.go".to_string(), String::new())],
            configs: ["b/c/go.mod", "d/package.json"]
                .map(|path| (path.to_string(), String::new()))
                .to_vec(),
            read: &|_| None,
            nodes: vec![],
            calls: vec![],
            fields: None,
            accesses: None,
        };
        assert_eq!(settings_folders(&input), [".", "a", "b/c", "b"]);
    }

    #[test]
    fn go_is_the_users_never_installed() {
        let ToolCopy::Program(copy) = GO_TYPE_CHECKER.copy() else {
            panic!("go is a program");
        };
        assert_eq!(copy.program, "go");
        assert!(!copy.program_installs);
        assert_eq!(GO_TYPE_CHECKER.name(), "Go's type checker (go/types)");
    }

    #[test]
    fn no_go_found_opens_unavailable() {
        let found = FoundCopy {
            whose: "user".into(),
            path: "/nowhere/go".into(),
            version: String::new(),
            note: None,
        };
        let own = crate::scratch::testing::PrivateFolder::new("no-go");
        let places = CopyPlaces {
            state_dir: own.state_dir(),
            ..CopyPlaces::default()
        };
        let Opened::Unavailable(why) = GO_TYPE_CHECKER.open(Path::new("."), &found, &places) else {
            panic!("no go opens nothing");
        };
        assert_eq!(
            why,
            "the Go helper could not be built: ENOENT: no such file or directory, posix_spawn '/nowhere/go'"
        );
    }

    #[cfg(unix)]
    #[test]
    fn go_env_starts_in_the_programs_folder() {
        let go = crate::spawn::recorder::Recorder::new(
            "go",
            r#"[ "$2" = -json ] && echo '{"GOROOT":"/go"}' || echo /cache"#,
        );
        assert_eq!(
            go_env(&ProcessEnv::now(), &go.program).unwrap()["GOROOT"],
            "/go"
        );
        assert_eq!(
            module_cache(&ProcessEnv::now(), &go.program).as_deref(),
            Some("/cache")
        );
        go.assert_started_in_own_folder(2);
    }
}
