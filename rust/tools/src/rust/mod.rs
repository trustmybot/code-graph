//! Type-based resolution for Rust. rust-analyzer makes the
//! edges of the graph's calls. Its `scip` command writes, for every name of the repo's code it
//! resolves, the symbol the name refers to and where that symbol is defined, and its `diagnostics`
//! command the errors it reports. For each call the built-in parser found, the symbol
//! rust-analyzer gives at the call's name is resolved, external or unresolved with the reason its
//! facts give, as tool.ts says call by call (answers.rs).
//!
//! It runs no code of the repo and downloads nothing. The repo's `.rs` files and Cargo's manifests
//! are written to a scratch folder, with settings that name the folders the repo vendors its crates in
//! (vendored.rs); Cargo runs offline, so a dependency that is not on disk is not loaded, and the
//! layer's note says so (missing.rs). No build script and no proc macro runs. The environment rust-analyzer runs in is the
//! process's, given whole to the opened tool, so a caller that keeps its own (the addon's tests)
//! gives the very one the TypeScript half spawns with.
pub mod answers;
mod missing;
pub mod scip;
mod vendored;

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::LazyLock;

use regex::Regex;

use crate::contract::{
    Answered, BuiltWith, FoundCopy, LanguageTool, Opened, OpenedTool, ProgramCopy, ReleaseArchive,
    ReleaseAsset, ToolCopy, ToolInput, ToolRelease, ToolSink,
};
use crate::kit::{self, CopyPlaces, at_least, join, version_numbers};
use crate::lsp::{HERE, PathStyle};
use crate::quoted::cut;
use crate::running::output_of;
use crate::scratch::{ScratchPlace, folder_to_ask_in};
use crate::spawn::{command_on, program_path, set_search_path, spawn_failure};

pub use answers::answer_calls;
use scip::{ScipDocument, read_scip};
use vendored::Vendored;

/// The program type-based resolution for Rust runs, as the find order names it.
pub const RUST_ANALYZER: &str = "rust-analyzer";

/// Cargo's files that lay a package out.
pub const MANIFESTS: [&str; 2] = ["Cargo.toml", "Cargo.lock"];

/// The environment rust-analyzer runs in, over the process's: Cargo downloads nothing, and rustup
/// installs no toolchain.
pub const TOOL_ENV: [(&str, &str); 2] =
    [("CARGO_NET_OFFLINE", "true"), ("RUSTUP_AUTO_INSTALL", "0")];

/// The same, for `diagnostics`, which takes them as flags.
pub const DIAGNOSTICS_FLAGS: [&str; 2] = ["--disable-build-scripts", "--disable-proc-macros"];

/// The lowest rust-analyzer code-graph supports: rustup's copy of Rust 1.92.0, or a release of
/// rust-analyzer's own built from a commit of 2025-09-14 on.
pub const LOWEST_TOOLCHAIN: &str = "1.92.0";
pub const LOWEST_COMMIT_DAY: &str = "2025-09-14";

/// The release of rust-analyzer's own code-graph installs when a machine has none it supports.
pub const RUST_ANALYZER_RELEASE: &str = "2026-11-09";
const RELEASE_PAGE: &str = "https://github.com/rust-lang/rust-analyzer/releases";

/// An environment, by variable.
pub type Env = HashMap<String, String>;

/// The process's environment now.
pub fn process_env() -> Env {
    std::env::vars_os()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.to_string_lossy().into_owned(),
            )
        })
        .collect()
}

/// `rust-analyzer --version`: `rust-analyzer <version> (<commit> <day>)`.
static VERSION_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^rust-analyzer ([0-9]+(?:\.[0-9]+)*)\S* \(\S+ ([0-9]{4}-[0-9]{2}-[0-9]{2})\)")
        .expect("a valid pattern")
});

/// Whether a report is at or above the lowest rust-analyzer code-graph supports: a toolchain's
/// version from 1 on is rustup's copy, compared with LOWEST_TOOLCHAIN; one below 1 is a release
/// of rust-analyzer's own, compared by its commit's day.
pub fn supported_rust_analyzer(report: &str) -> bool {
    let Some(found) = VERSION_LINE.captures(report.trim()) else {
        return false;
    };
    let version = version_numbers(&found[1]);
    if version.first().copied().unwrap_or(0) >= 1 {
        at_least(&version, &version_numbers(LOWEST_TOOLCHAIN))
    } else {
        &found[2] >= LOWEST_COMMIT_DAY
    }
}

/// The release's assets, each the program gzipped, but on Windows a zip holding `rust-analyzer.exe`.
pub fn rust_analyzer_pin() -> ToolRelease {
    let asset = |target: &str, ending: &str, sha256: &str| ReleaseAsset {
        url: format!(
            "{RELEASE_PAGE}/download/{RUST_ANALYZER_RELEASE}/rust-analyzer-{target}.{ending}"
        ),
        archive: if ending == "gz" {
            ReleaseArchive::Gzip
        } else {
            ReleaseArchive::Zip {
                from: String::new(),
                to: "bin/".to_string(),
            }
        },
        sha256: Some(sha256.to_string()),
        sha512: None,
    };
    let assets = [
        (
            "darwin-arm64",
            asset(
                "aarch64-apple-darwin",
                "gz",
                "e43a65008f8f4291320f33c0545dd577ad7623a7407b584a27155833d3722dfb",
            ),
        ),
        (
            "darwin-x64",
            asset(
                "x86_64-apple-darwin",
                "gz",
                "abf410a54e33e9f8b2d37f76dde8884db86a030d6a9cc70c0e3f87a77c084c5c",
            ),
        ),
        (
            "linux-x64",
            asset(
                "x86_64-unknown-linux-gnu",
                "gz",
                "8c039b25cb338b3970c731646677a4c9d4e9dd7a92c9ab9ae459c71467fbf4a9",
            ),
        ),
        (
            "linux-arm64",
            asset(
                "aarch64-unknown-linux-gnu",
                "gz",
                "813ca3cec78ac6dab99c7bc9d51e63578f6d401b994ecf29cc0dcad86f9b2cd4",
            ),
        ),
        (
            "win32-x64",
            asset(
                "x86_64-pc-windows-msvc",
                "zip",
                "973ab11e84955a7f8e3cf01ccd98a33f3ecbd6d4a14bf59bb164aa9e831c6fef",
            ),
        ),
        (
            "win32-arm64",
            asset(
                "aarch64-pc-windows-msvc",
                "zip",
                "ca0770b76d3881642221d0437f7535e324f22a9499bcd00bbebeb0228617249e",
            ),
        ),
    ];
    ToolRelease {
        version: RUST_ANALYZER_RELEASE.to_string(),
        page: RELEASE_PAGE.to_string(),
        assets: assets
            .into_iter()
            .map(|(kind, asset)| (kind.to_string(), asset))
            .collect(),
        every_machine: None,
    }
}

/// A variable of the environment, when it is set and not empty.
fn set<'a>(env: &'a Env, key: &str) -> Option<&'a str> {
    env.get(key).map(String::as_str).filter(|v| !v.is_empty())
}

/// The user's home folder, as Node's `os.homedir` finds it.
fn home_dir(env: &Env) -> String {
    set(env, "HOME").map(str::to_string).unwrap_or_else(|| {
        std::env::home_dir()
            .map(|dir| dir.to_string_lossy().into_owned())
            .unwrap_or_default()
    })
}

/// Cargo's home, where it keeps the crates it fetched: `$CARGO_HOME`, else `~/.cargo`.
pub fn cargo_home(env: &Env) -> String {
    match env
        .get("CARGO_HOME")
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
    {
        Some(home) => kit::resolve(&kit::cwd(), home),
        None => join(&[&home_dir(env), ".cargo"]),
    }
}

/// The value of `key = "…"` on a line of a Cargo.lock block, the first such line.
fn lock_field(block: &str, key: &str) -> Option<String> {
    let pattern = Regex::new(&format!(r#"(?m)^{}\s*=\s*"([^"]*)""#, regex::escape(key)))
        .expect("a valid pattern");
    pattern.captures(block).map(|found| found[1].to_string())
}

/// Each `[[package]]` block of the Cargo.lock files' texts, with its name, version and source.
fn lock_packages(locks: &[String]) -> Vec<(String, String, String)> {
    static PACKAGE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?m)^\[\[package\]\]\s*$").expect("a valid pattern"));
    let mut out = Vec::new();
    for text in locks {
        for block in PACKAGE.split(text).skip(1) {
            if let (Some(name), Some(version), Some(source)) = (
                lock_field(block, "name"),
                lock_field(block, "version"),
                lock_field(block, "source"),
            ) {
                out.push((name, version, source));
            }
        }
    }
    out
}

/// The crates the repo's Cargo.lock files resolve from a registry, as Cargo names their unpacked
/// folders: `<name>-<version>`, sorted.
pub fn registry_crates(locks: &[String]) -> Vec<String> {
    let out: BTreeSet<String> = lock_packages(locks)
        .into_iter()
        .filter(|(_, _, source)| source.starts_with("registry+") || source.starts_with("sparse+"))
        .map(|(name, version, _)| format!("{name}-{version}"))
        .collect();
    out.into_iter().collect()
}

/// How a git package is named among the places the tool read.
const GIT_PLACE: &str = "git:";

/// How the folders a workspace vendors its crates in are named among the places the tool read, with
/// the workspace's folder after it.
const VENDORED_PLACE: &str = "vendored:";

/// How a workspace with no Cargo.lock in the commit is named there, with its folder after it.
const UNLOCKED_PLACE: &str = "unlocked:";

/// The packages the repo's Cargo.lock files resolve from git, as places the tool read:
/// `git:<name>-<version>#<commit>`, sorted. A source with no commit names none.
pub fn git_packages(locks: &[String]) -> Vec<String> {
    let out: BTreeSet<String> = lock_packages(locks)
        .into_iter()
        .filter_map(|(name, version, source)| {
            if !source.starts_with("git+") {
                return None;
            }
            let (_, commit) = source.rsplit_once('#')?;
            (!commit.is_empty()).then(|| format!("{GIT_PLACE}{name}-{version}#{commit}"))
        })
        .collect();
    out.into_iter().collect()
}

/// The names of a folder's entries; none when it cannot be read.
fn entries_of(dir: &str) -> Option<Vec<String>> {
    let read = std::fs::read_dir(dir).ok()?;
    Some(
        read.filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect(),
    )
}

/// Whether Cargo's git checkouts folder holds the commit: a folder of any repository there whose
/// name is a prefix of the commit.
pub fn checkout_held(home: &str, commit: &str) -> bool {
    let checkouts = join(&[home, "git", "checkouts"]);
    entries_of(&checkouts)
        .unwrap_or_default()
        .iter()
        .any(|repo| {
            entries_of(&join(&[&checkouts, repo]))
                .unwrap_or_default()
                .iter()
                .any(|short| !short.is_empty() && commit.starts_with(short.as_str()))
        })
}

/// The folders Cargo unpacks crates and checks git packages out in.
struct CrateFolders {
    home: String,
    sources: String,
    /// The folder of each registry in `sources`.
    registries: Vec<String>,
}

impl CrateFolders {
    /// Those of Cargo's home at `home`.
    fn of(home: &str) -> CrateFolders {
        let sources = join(&[home, "registry", "src"]);
        let mut registries = entries_of(&sources).unwrap_or_default();
        registries.sort();
        CrateFolders {
            home: home.to_string(),
            sources,
            registries,
        }
    }

    /// Whether they hold a place `registry_crates` or `git_packages` names: a crate unpacked, in any
    /// registry's folder, or a git package's commit checked out.
    fn hold(&self, place: &str) -> bool {
        match place.strip_prefix(GIT_PLACE) {
            Some(_) => checkout_held(&self.home, place.rsplit_once('#').map_or("", |(_, c)| c)),
            None => self
                .registries
                .iter()
                .any(|r| Path::new(&join(&[&self.sources, r, place])).exists()),
        }
    }
}

/// The program of the Rust toolchain rust-analyzer finds, `rustc` or `cargo`: the one `$RUSTC` or
/// `$CARGO` names, else the first on PATH, else the one in `<CARGO_HOME>/bin`, else the bare name.
fn toolchain_program(env: &Env, program: &str) -> String {
    if let Some(named) = set(env, &program.to_uppercase()) {
        return named.to_string();
    }
    let mut names = vec![program.to_string()];
    if cfg!(windows) {
        names.insert(0, format!("{program}.exe"));
    }
    let path = kit::variable(HERE, env, "PATH")
        .cloned()
        .unwrap_or_default();
    for dir in path.split(kit::PATH_DELIMITER) {
        for name in &names {
            let file = join(&[dir, name]);
            if !dir.is_empty() && Path::new(&file).exists() {
                return file;
            }
        }
    }
    for name in &names {
        let in_home = join(&[&cargo_home(env), "bin", name]);
        if Path::new(&in_home).exists() {
            return in_home;
        }
    }
    program.to_string()
}

/// A command of the tool, run in `folder`, or in the program's own when none is given. Its
/// environment is the process's, then TOOL_ENV, then `more`.
fn command(program: &str, env: &Env, more: &[(&str, &str)], folder: Option<&Path>) -> Command {
    let search_path = kit::variable(HERE, env, "PATH").map(String::as_str);
    let mut run = command_on(program, search_path.unwrap_or_default(), folder);
    run.env_clear()
        .envs(env)
        .envs(TOOL_ENV)
        .envs(more.iter().copied());
    if let Some(search_path) = search_path {
        set_search_path(&mut run, search_path);
    }
    run
}

/// The toolchain rust-analyzer's run sees, as lines: `rustc --version`, `rustc --print sysroot`,
/// and whether the sysroot holds the standard library's sources. rustup chooses the toolchain by the
/// settings files of the folder it starts in and of each above it, so `rustc` is asked in the state
/// folder `state_dir`, above the run's scratch folder, and answers with the toolchain the run uses;
/// where no scratch folder can be, in its own folder. It has the tool's environment. No rustc: one
/// line, `toolchain: none`; one that is there and cannot start: one line, `toolchain: does not run`
/// with why.
pub fn rust_toolchain(env: &Env, state_dir: &str) -> Vec<String> {
    let program = toolchain_program(env, "rustc");
    let folder = folder_to_ask_in(state_dir);
    let run = |args: &[&str]| {
        output_of(command(&program, env, &[], folder.as_deref()).args(args)).map(|out| {
            match out.status.success() {
                true => String::from_utf8_lossy(&out.stdout).trim().to_string(),
                false => String::new(),
            }
        })
    };
    let version = match run(&["--version"]) {
        Ok(version) if !version.is_empty() => version,
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            let why = spawn_failure(&program, &error);
            return vec![format!("{TOOLCHAIN_DOES_NOT_RUN} ({why})")];
        }
        _ => return vec!["toolchain: none".to_string()],
    };
    let mut lines = vec![format!("toolchain: {version}")];
    let root = run(&["--print", "sysroot"]).unwrap_or_default();
    if root.is_empty() {
        lines.push("sysroot: none".to_string());
        return lines;
    }
    let sources = Path::new(&join(&[&root, "lib", "rustlib", "src", "rust", "library"])).exists();
    lines.push(format!("sysroot: {root}"));
    lines.push(format!(
        "standard library sources: {}",
        if sources { "held" } else { "not held" }
    ));
    lines
}

/// The folders of the files, "." first, each once: `foldersOf` in src/languages/kit.ts.
fn folders_of<'a>(files: impl Iterator<Item = &'a str>) -> Vec<String> {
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

/// A repo path's folder, as `path.posix.dirname` gives it for a relative path.
fn dirname(path: &str) -> String {
    match path.rfind('/') {
        Some(0) => "/".to_string(),
        Some(at) => path[..at].to_string(),
        None => ".".to_string(),
    }
}

/// The repo's path of a folder's file, "." being the root.
fn in_folder(dir: &str, name: &str) -> String {
    if dir == "." {
        name.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

/// A settings file of the commit: the configs the build gives, else read from the commit.
fn config_of(input: &ToolInput, rel: &str) -> Option<String> {
    input
        .configs
        .iter()
        .find(|(path, _)| path == rel)
        .map(|(_, text)| text.clone())
        .or_else(|| (input.read)(rel))
}

/// The text of each Cargo.lock in a folder that holds Rust code or is above one.
fn locks_of(input: &ToolInput) -> Vec<String> {
    folders_of(input.files.iter().map(|(f, _)| f.as_str()))
        .iter()
        .filter_map(|dir| config_of(input, &in_folder(dir, "Cargo.lock")))
        .collect()
}

/// The folders rust-analyzer is run in: each that holds a Cargo.toml with none in a folder above it.
fn workspace_roots(manifests: &BTreeSet<String>) -> Vec<String> {
    manifests
        .iter()
        .filter(|dir| {
            let mut d = dir.to_string();
            while d != "." {
                d = dirname(&d);
                if manifests.contains(&d) {
                    return false;
                }
            }
            true
        })
        .cloned()
        .collect()
}

/// Writes the repo's `.rs` files and Cargo's manifests to `repo`; returns the folders that hold a Cargo.toml.
fn write_repo(input: &ToolInput, repo: &Path) -> Result<BTreeSet<String>, String> {
    let write = |rel: &str, text: &str| -> Result<(), String> {
        let file = repo.join(rel);
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&file, text).map_err(|e| e.to_string())
    };
    for (rel, text) in &input.files {
        if rel.ends_with(".rs") {
            write(rel, text)?;
        }
    }
    let mut manifests = BTreeSet::new();
    for dir in folders_of(input.files.iter().map(|(f, _)| f.as_str())) {
        for name in MANIFESTS {
            let rel = in_folder(&dir, name);
            let Some(text) = config_of(input, &rel) else {
                continue;
            };
            write(&rel, &text)?;
            if name == "Cargo.toml" {
                manifests.insert(dir.clone());
            }
        }
    }
    Ok(manifests)
}

/// An error rust-analyzer reports: its file from the repo's root, and its range in UTF-16 offsets.
#[derive(Clone, Debug, PartialEq)]
pub struct ReportedError {
    pub file: String,
    pub start: usize,
    pub end: usize,
}

/// What rust-analyzer gives for the repo.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RustAnalyzerOutput {
    /// Each Cargo workspace's folder, from the repo's root ("." for the root), with its SCIP documents.
    pub workspaces: Vec<(String, Vec<ScipDocument>)>,
    pub errors: Vec<ReportedError>,
    /// A workspace rust-analyzer could not index, with why.
    pub failed: Vec<String>,
    /// The folder of each workspace rust-analyzer could not index.
    pub unindexed: Vec<String>,
}

/// An error `rust-analyzer diagnostics` prints: its file, and its range as 0-based lines and UTF-8 columns.
static ERROR_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^at crate .*?, file (.+?): Error .*? from LineCol \{ line: ([0-9]+), col: ([0-9]+) \} to LineCol \{ line: ([0-9]+), col: ([0-9]+) \}")
        .expect("a valid pattern")
});

/// The errors `rust-analyzer diagnostics` prints, in the files of the repo at `repo`.
fn read_errors(
    style: PathStyle,
    stdout: &str,
    repo: &str,
    files: &HashMap<&str, Vec<u16>>,
) -> Vec<ReportedError> {
    let mut out = Vec::new();
    for line in stdout.split('\n') {
        let Some(m) = ERROR_LINE.captures(line) else {
            continue;
        };
        let Some(rel) = style.below(repo, &m[1]) else {
            continue;
        };
        let Some(units) = files.get(rel.as_str()) else {
            continue;
        };
        let starts = answers::line_starts(units);
        let n = |i: usize| m[i].parse::<usize>().unwrap_or(usize::MAX);
        out.push(ReportedError {
            file: rel,
            start: answers::offset_of(units, &starts, n(2), n(3), answers::ENCODING_UTF8),
            end: answers::offset_of(units, &starts, n(4), n(5), answers::ENCODING_UTF8),
        });
    }
    out
}

/// A Rust panic's first line.
static PANIC_HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*thread '[^']*' panicked at ").expect("a valid pattern"));
/// Where a panic's message ends: its backtrace, or the note that offers one.
static PANIC_END: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(stack backtrace:|[0-9]+:\s|note: run with `RUST_BACKTRACE=)")
        .expect("a valid pattern")
});
/// The longest a failure's reason may be, in UTF-16 code units, a long path in it counted as a short one.
const MAX_REASON_CHARS: usize = 500;

/// A failure's reason cut to MAX_REASON_CHARS.
fn capped(reason: String) -> String {
    if cut(&reason, MAX_REASON_CHARS).len() < reason.len() {
        format!("{}…", cut(&reason, MAX_REASON_CHARS - 1))
    } else {
        reason
    }
}

/// The start of the toolchain's line when `rustc` is there and cannot start; why follows.
const TOOLCHAIN_DOES_NOT_RUN: &str = "toolchain: does not run";

/// Said after a failure's reason when no Rust toolchain is found.
const NO_TOOLCHAIN_HINT: &str = "; cargo and rustc were not found, so rust-analyzer cannot load the crate: install Rust (https://rustup.rs) and index again";

/// The name Node gives a signal that ended a process.
#[cfg(unix)]
fn signal_name(signal: i32) -> String {
    let name = match signal {
        1 => "SIGHUP",
        2 => "SIGINT",
        3 => "SIGQUIT",
        4 => "SIGILL",
        5 => "SIGTRAP",
        6 => "SIGABRT",
        8 => "SIGFPE",
        9 => "SIGKILL",
        11 => "SIGSEGV",
        13 => "SIGPIPE",
        14 => "SIGALRM",
        15 => "SIGTERM",
        _ if cfg!(target_os = "macos") && signal == 10 => "SIGBUS",
        _ if cfg!(target_os = "linux") && signal == 7 => "SIGBUS",
        _ => return signal.to_string(),
    };
    name.to_string()
}

/// Why a run of rust-analyzer failed, from its stderr: a panic's header and message; else the
/// last `Error:` line and its `Caused by:` chain; else stderr's last non-empty line; with no
/// stderr, the exit status or the signal.
fn failure_reason(output: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let lines: Vec<&str> = stderr
        .split('\n')
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if let Some(header) = lines.iter().position(|l| PANIC_HEADER.is_match(l)) {
        let mut message = vec![lines[header]];
        for line in &lines[header + 1..] {
            if PANIC_END.is_match(line) {
                break;
            }
            message.push(line);
        }
        return capped(message.join(" "));
    }
    if let Some(error) = lines.iter().rposition(|l| l.starts_with("Error:")) {
        return capped(lines[error..].join(" "));
    }
    if let Some(last) = lines.last() {
        return last.to_string();
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = output.status.signal() {
            return format!("no output, signal {}", signal_name(signal));
        }
    }
    match output.status.code() {
        Some(code) => format!("no output, exit status {code}"),
        None => "no output, exit status null".to_string(),
    }
}

/// The folder in a scratch folder that the repo's files are written to.
const SCRATCH_REPO: &str = "repo";

/// Runs rust-analyzer on the repo's files at the commit, written to the scratch folder `scratch`
/// with Cargo's manifests: `scip` and `diagnostics` in each workspace's folder, whose vendored crates
/// `vendored` gives. When a run fails,
/// `toolchain` (asked at most once) tells whether to add that no Rust toolchain was found, or that
/// the one there cannot start.
pub fn run_rust_analyzer(
    scratch: &Path,
    input: &ToolInput,
    program: &str,
    env: &Env,
    vendored: &dyn Fn(&str) -> Vendored,
    toolchain: &dyn Fn() -> Vec<String>,
) -> Result<RustAnalyzerOutput, String> {
    let mut hint: Option<String> = None;
    let mut hint_on_failure = || {
        hint.get_or_insert_with(|| {
            let lines = toolchain();
            if lines.iter().any(|l| l == "toolchain: none") {
                return NO_TOOLCHAIN_HINT.to_string();
            }
            let why = lines
                .iter()
                .find_map(|l| l.strip_prefix(TOOLCHAIN_DOES_NOT_RUN));
            why.map_or_else(String::new, |why| {
                format!("; rustc does not run{why}, so rust-analyzer cannot load the crate")
            })
        })
        .clone()
    };
    let repo = scratch.join(SCRATCH_REPO);
    std::fs::create_dir(&repo).map_err(|e| e.to_string())?;
    let roots = workspace_roots(&write_repo(input, &repo)?);
    let settings = scratch.join("settings.json");
    let settings_json = serde_json::json!({
        "cargo": { "buildScripts": { "enable": false, "overrideCommand": [program_path(program), "--version"] } },
        "procMacro": { "enable": false },
    });
    std::fs::write(&settings, settings_json.to_string()).map_err(|e| e.to_string())?;
    // Cargo's own output folder is in scratch too, though nothing is built.
    let target = scratch.join("target").to_string_lossy().into_owned();
    let more = [("CARGO_TARGET_DIR", target.as_str())];
    let repo_text = repo.to_string_lossy().into_owned();
    let units: HashMap<&str, Vec<u16>> = input
        .files
        .iter()
        .map(|(f, t)| (f.as_str(), t.encode_utf16().collect()))
        .collect();
    let mut out = RustAnalyzerOutput::default();
    for (i, root) in roots.iter().enumerate() {
        let cwd = if root == "." {
            repo.clone()
        } else {
            repo.join(root)
        };
        vendored(root).write(input, &repo, root)?;
        let index = scratch.join(format!("index-{i}.scip"));
        let scip = output_of(
            command(program, env, &more, Some(&cwd))
                .args(["scip", ".", "--output"])
                .arg(&index)
                .arg("--config-path")
                .arg(&settings),
        );
        let why = match &scip {
            Err(error) => Some(spawn_failure(program, error)),
            Ok(run) if !run.status.success() => Some(failure_reason(run)),
            Ok(_) => None,
        };
        if let Some(why) = why {
            out.unindexed.push(root.clone());
            out.failed.push(format!(
                "{root}: `rust-analyzer scip` failed ({why}{})",
                hint_on_failure()
            ));
            continue;
        }
        let bytes = std::fs::read(&index).map_err(|e| e.to_string())?;
        let mut documents = read_scip(&bytes)?;
        for document in &mut documents {
            document.path = HERE.slashed(&document.path);
        }
        // It exits with an error when it reports one; its report ends with this line.
        let diagnostics = output_of(
            command(program, env, &more, Some(&cwd))
                .arg("diagnostics")
                .arg(".")
                .args(DIAGNOSTICS_FLAGS),
        );
        let why = match &diagnostics {
            Err(error) => Some(spawn_failure(program, error)),
            Ok(run)
                if !String::from_utf8_lossy(&run.stdout).contains("diagnostic scan complete") =>
            {
                Some(failure_reason(run))
            }
            Ok(_) => None,
        };
        if let Some(why) = why {
            // Without its errors, no answer in this workspace stands.
            out.unindexed.push(root.clone());
            out.failed.push(format!(
                "{root}: `rust-analyzer diagnostics` failed ({why}{})",
                hint_on_failure()
            ));
            continue;
        }
        out.workspaces.push((root.clone(), documents));
        if let Ok(run) = &diagnostics {
            out.errors.extend(read_errors(
                HERE,
                &String::from_utf8_lossy(&run.stdout),
                &repo_text,
                &units,
            ));
        }
    }
    Ok(out)
}

/// rust-analyzer, the type-based tool for Rust.
pub struct RustAnalyzerTool {
    copy: ToolCopy,
}

/// rust-analyzer opened with the copy the find order found, run in `env` on scratch copies in the
/// state folder `state_dir`.
pub struct OpenedRustAnalyzer {
    program: String,
    env: Env,
    state_dir: String,
    scratch: ScratchPlace,
    repo_dir: Option<PathBuf>,
}

impl OpenedRustAnalyzer {
    /// Opened for the repo at `repo_dir`, or why rust-analyzer cannot run on a scratch copy of it.
    pub fn new(
        program: String,
        env: Env,
        places: &CopyPlaces,
        repo_dir: Option<&Path>,
    ) -> Result<OpenedRustAnalyzer, String> {
        Ok(OpenedRustAnalyzer {
            program,
            env,
            state_dir: places.state_dir.clone(),
            scratch: ScratchPlace::open(places, repo_dir)?,
            repo_dir: repo_dir.map(Path::to_path_buf),
        })
    }

    /// The folders the workspace in the repo's folder `root` vendors its crates in.
    fn vendored(&self, root: &str) -> Vendored {
        self.repo_dir
            .as_deref()
            .map_or_else(Vendored::default, |repo| {
                Vendored::of(&self.env, repo, root, &self.state_dir)
            })
    }
}

impl OpenedTool for OpenedRustAnalyzer {
    fn answer(&self, input: &ToolInput, sink: &mut dyn ToolSink) -> Result<Answered, String> {
        let locks = locks_of(input);
        let mut places = registry_crates(&locks);
        places.extend(git_packages(&locks));
        sink.read_from(&places);
        let scratch = self.scratch.make()?;
        let out = run_rust_analyzer(
            scratch.path(),
            input,
            &self.program,
            &self.env,
            &|root| self.vendored(root),
            &|| rust_toolchain(&self.env, &self.state_dir),
        )?;
        for failed in &out.failed {
            sink.note(failed);
        }
        // After the run, in which Cargo unpacks a crate it holds only packed.
        for (root, _) in &out.workspaces {
            let lock = config_of(input, &in_folder(root, "Cargo.lock"));
            let vendored = self.vendored(root);
            let copy = scratch.path().join(SCRATCH_REPO);
            let note = missing::missing_note(lock.as_deref(), root, &self.env, &vendored, &copy);
            if self.repo_dir.is_some() && (note.is_some() || !vendored.is_empty()) {
                sink.read_from(&[format!("{VENDORED_PLACE}{root}")]);
            }
            if let Some(note) = note {
                if self.repo_dir.is_some() && lock.is_none() {
                    sink.read_from(&[format!("{UNLOCKED_PLACE}{root}")]);
                }
                sink.note(&note);
            }
        }
        if out.workspaces.is_empty() && out.failed.is_empty() {
            sink.note("no Cargo.toml: rust-analyzer loads no file");
        }
        Ok(Answered::Answers(answer_calls(input, &out)))
    }
}

/// What the tool's answers rest on: of each crate Cargo.lock resolves from a registry, whether
/// Cargo has unpacked it, in any registry's folder; of each package from git, whether Cargo has
/// checked its commit out; of each workspace among the places, the folders it vendors its crates in,
/// or the crates of the Cargo.lock on disk that the commit has not; then the toolchain rust-analyzer
/// sees in the state folder `state_dir`. The workspaces are the repo's at `repo_dir`.
pub fn built_with_in(
    env: &Env,
    repo_dir: Option<&Path>,
    places: &[String],
    state_dir: &str,
) -> BuiltWith {
    let folders = CrateFolders::of(&cargo_home(env));
    let held = |place: &str| {
        let held = if folders.hold(place) {
            "held"
        } else {
            "not held"
        };
        format!("{place}: {held}")
    };
    let mut lines = vec![format!("registry: {}", folders.sources)];
    lines.extend(places.iter().map(|place| {
        let repo = repo_dir.unwrap_or(Path::new("."));
        if let Some(root) = place.strip_prefix(VENDORED_PLACE) {
            let vendored = Vendored::of(env, repo, root, state_dir);
            return format!("{place}: {}", vendored.record());
        }
        if let Some(root) = place.strip_prefix(UNLOCKED_PLACE) {
            let lock = std::fs::read_to_string(repo.join(root).join("Cargo.lock"));
            let lock: Vec<String> = lock.into_iter().collect();
            let mut packages = registry_crates(&lock);
            packages.extend(git_packages(&lock));
            let packages: Vec<String> = packages.iter().map(|p| held(p)).collect();
            return format!("{place}: {}", packages.join(", "));
        }
        held(place)
    }));
    lines.extend(rust_toolchain(env, state_dir));
    BuiltWith {
        packages: lines.join("\n"),
    }
}

impl LanguageTool for RustAnalyzerTool {
    fn name(&self) -> &str {
        "rust-analyzer"
    }

    fn copy(&self) -> &ToolCopy {
        &self.copy
    }

    fn reads(&self, path: &str) -> bool {
        MANIFESTS.contains(&path.rsplit('/').next().unwrap_or(path))
    }

    fn open(&self, repo_dir: &Path, found: &FoundCopy, places: &CopyPlaces) -> Opened {
        let program = found.path.clone();
        match OpenedRustAnalyzer::new(program, process_env(), places, Some(repo_dir)) {
            Ok(opened) => Opened::Tool(Box::new(opened)),
            Err(why) => Opened::Unavailable(why),
        }
    }

    fn built_with(
        &self,
        repo_dir: &Path,
        places: &[String],
        _: &FoundCopy,
        copy_places: &CopyPlaces,
    ) -> BuiltWith {
        if let Some(why) = ScratchPlace::inside_repo(copy_places, repo_dir) {
            return BuiltWith { packages: why };
        }
        built_with_in(
            &process_env(),
            Some(repo_dir),
            places,
            &copy_places.state_dir,
        )
    }
}

/// rust-analyzer, the type-based tool for Rust. The user's copy comes from rustup, which puts it in
/// Cargo's bin folder, or is on PATH; else code-graph's.
pub static RUST_ANALYZER_TOOL: LazyLock<RustAnalyzerTool> = LazyLock::new(|| RustAnalyzerTool {
    copy: ToolCopy::Program(ProgramCopy {
        program: RUST_ANALYZER.to_string(),
        what: "rust-analyzer".to_string(),
        version_args: vec!["--version".to_string()],
        env: TOOL_ENV
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        report: Box::new(|output| output.stdout.trim().to_string()),
        lowest: format!(
            "rust-analyzer of Rust {LOWEST_TOOLCHAIN}, or a release of rust-analyzer's own from {LOWEST_COMMIT_DAY}"
        ),
        supported: Box::new(supported_rust_analyzer),
        user_places: Some(Box::new(|_places| {
            vec![join(&[&cargo_home(&process_env()), "bin"])]
        })),
        program_installs: true,
        release: Some(rust_analyzer_pin()),
    }),
});

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supported_versions() {
        assert!(supported_rust_analyzer(
            "rust-analyzer 1.100.1 (20ddd0171 2026-11-25)"
        ));
        assert!(supported_rust_analyzer(
            "rust-analyzer 1.92.0 (abc 2025-12-01)"
        ));
        assert!(!supported_rust_analyzer(
            "rust-analyzer 1.91.0 (abc 2025-10-01)"
        ));
        assert!(supported_rust_analyzer(
            "rust-analyzer 0.3.2700-standalone (abc 2025-09-14)"
        ));
        assert!(!supported_rust_analyzer(
            "rust-analyzer 0.3.2600-standalone (abc 2025-09-13)"
        ));
        assert!(!supported_rust_analyzer("nothing"));
    }

    #[test]
    fn an_error_in_a_windows_path_is_of_the_repos_file() {
        let line = |file: &str| {
            format!(
                "at crate a, file {file}: Error RustcHardError(\"E0425\") from LineCol {{ line: 1, col: 0 }} to LineCol {{ line: 1, col: 2 }}: no such value\n"
            )
        };
        let said = [r"C:\s\repo\src\a.rs", r"C:\s\repo2\src\a.rs"].map(line);
        let files = [("src/a.rs", "//\nxy\n".encode_utf16().collect())].into();
        assert_eq!(
            read_errors(PathStyle::Windows, &said.concat(), r"C:\s\repo", &files),
            [ReportedError {
                file: "src/a.rs".to_string(),
                start: 3,
                end: 5,
            }]
        );
    }

    #[test]
    fn lock_files_name_registry_crates_and_git_packages() {
        let lock = [
            "version = 3",
            "",
            "[[package]]",
            "name = \"grove\"",
            "version = \"0.1.0\"",
            "",
            "[[package]]",
            "name = \"serde\"",
            "version = \"1.0.0\"",
            "source = \"registry+https://github.com/rust-lang/crates.io-index\"",
            "",
            "[[package]]",
            "name = \"far\"",
            "version = \"0.2.0\"",
            "source = \"git+https://example.com/far?branch=main#0123abcd\"",
            "",
            "[[package]]",
            "name = \"near\"",
            "version = \"0.2.0\"",
            "source = \"git+https://example.com/near\"",
            "",
        ]
        .join("\n");
        assert_eq!(
            registry_crates(std::slice::from_ref(&lock)),
            ["serde-1.0.0"]
        );
        assert_eq!(git_packages(&[lock]), ["git:far-0.2.0#0123abcd"]);
    }

    #[test]
    fn workspaces_are_the_topmost_manifests() {
        let manifests: BTreeSet<String> = [".", "a", "b/c", "d/e", "d/e/f"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(workspace_roots(&manifests), ["."]);
        let manifests: BTreeSet<String> = ["b/c", "d/e", "d/e/f"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(workspace_roots(&manifests), ["b/c", "d/e"]);
        assert_eq!(
            folders_of(["a/b/c.rs", "a/d.rs"].into_iter()),
            [".", "a/b", "a"]
        );
    }

    // Unix only: it makes the exit status of a process a signal ended.
    #[cfg(unix)]
    #[test]
    fn a_failure_reads_its_cause() {
        use std::os::unix::process::ExitStatusExt;
        let output = |stderr: &str, raw: i32| std::process::Output {
            status: std::process::ExitStatus::from_raw(raw),
            stdout: Vec::new(),
            stderr: stderr.as_bytes().to_vec(),
        };
        assert_eq!(
            failure_reason(&output(
                "thread 'main' panicked at src/x.rs:1:2:\nboom\nnote: run with `RUST_BACKTRACE=1`\n",
                256
            )),
            "thread 'main' panicked at src/x.rs:1:2: boom"
        );
        assert_eq!(
            failure_reason(&output("x\nError: failed\nCaused by:\n  no cargo\n", 256)),
            "Error: failed Caused by: no cargo"
        );
        assert_eq!(failure_reason(&output("", 256)), "no output, exit status 1");
        assert_eq!(failure_reason(&output("", 9)), "no output, signal SIGKILL");
        assert_eq!(capped("é".repeat(600)).encode_utf16().count(), 500);
    }

    // Unix only: a `Recorder` is a script of `/bin/sh`.
    #[cfg(unix)]
    #[test]
    fn rustc_is_asked_in_its_own_folder_with_no_state_folder_to_run_in() {
        let rustc = crate::spawn::recorder::Recorder::new("rustc", "echo 'rustc 1.92.0'");
        let env = Env::from([("RUSTC".to_string(), rustc.program.clone())]);
        assert_eq!(rust_toolchain(&env, "")[0], "toolchain: rustc 1.92.0");
        rustc.assert_started_in_own_folder(2);
    }

    // Unix only: a `Recorder` is a script of `/bin/sh`.
    #[cfg(unix)]
    #[test]
    fn a_rustc_that_cannot_start_is_told_from_one_that_is_not_there() {
        let rustc = crate::spawn::recorder::Recorder::new("rustc-broken", "");
        // Run by a folder, which no system permits.
        std::fs::write(&rustc.program, "#!/\n").unwrap();
        let env = Env::from([("RUSTC".to_string(), rustc.program.clone())]);
        let why = format!(
            "(EACCES: permission denied, posix_spawn '{}')",
            rustc.program
        );
        let lines = rust_toolchain(&env, "");
        assert_eq!(lines, [format!("toolchain: does not run {why}")]);
        let gone = Env::from([("RUSTC".to_string(), "/nowhere/rustc".to_string())]);
        assert_eq!(rust_toolchain(&gone, ""), ["toolchain: none"]);
        let input = ToolInput {
            files: vec![("src/lib.rs".to_string(), String::new())],
            configs: vec![("Cargo.toml".to_string(), "[package]\n".to_string())],
            read: &|_| None,
            nodes: vec![],
            calls: vec![],
            fields: None,
            accesses: None,
        };
        let own = crate::scratch::testing::PrivateFolder::new("broken-rustc");
        let failed = |toolchain: &dyn Fn() -> Vec<String>| {
            let scratch = own.place().make().unwrap();
            run_rust_analyzer(
                scratch.path(),
                &input,
                "/nowhere/ra",
                &env,
                &|_| Vendored::default(),
                toolchain,
            )
            .unwrap()
            .failed
            .remove(0)
        };
        let told = failed(&|| lines.clone());
        assert!(
            told.contains(&format!("; rustc does not run {why}")),
            "{told}"
        );
        assert!(!told.contains("not found"), "{told}");
        assert!(failed(&|| rust_toolchain(&gone, "")).contains("rustc were not found"));
    }

    /// rustup's way to choose: the nearest `rust-toolchain` file, from the folder it starts in up.
    #[cfg(unix)]
    const NEAREST_TOOLCHAIN: &str = r#"d=$PWD
while [ ! -f "$d/rust-toolchain" ] && [ "$d" != "" ]; do d=${d%/*}; done
v=$(cat "$d/rust-toolchain" 2>/dev/null || echo default)"#;

    // Unix only: a `Recorder` is a script of `/bin/sh`.
    #[cfg(unix)]
    #[test]
    fn the_recorded_toolchain_is_the_one_the_run_uses() {
        let recorder = crate::spawn::recorder::Recorder::new;
        let rustc = recorder(
            "rustc-named",
            &format!("{NEAREST_TOOLCHAIN}\necho \"rustc $v\""),
        );
        let analyzer = recorder(
            "analyzer-named",
            &format!("{NEAREST_TOOLCHAIN}\necho \"used $v\" >&2\nexit 1"),
        );
        let env = Env::from([
            ("RUSTC".to_string(), rustc.program.clone()),
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
        ]);
        let own = crate::scratch::testing::PrivateFolder::new("toolchain");
        std::fs::write(own.0.join("rust-toolchain"), "chosen-above\n").unwrap();
        let input = ToolInput {
            files: vec![("src/lib.rs".to_string(), String::new())],
            configs: vec![("Cargo.toml".to_string(), "[package]\n".to_string())],
            // The commit's own file reaches neither the run nor the record.
            read: &|path| (path == "rust-toolchain").then(|| "the-repos\n".to_string()),
            nodes: vec![],
            calls: vec![],
            fields: None,
            accesses: None,
        };
        // Before the state folder is made, and once it is there.
        let recorded = |env: &Env| rust_toolchain(env, &own.state_dir())[0].clone();
        assert_eq!(recorded(&env), "toolchain: rustc chosen-above");
        let out = run_rust_analyzer(
            own.place().make().unwrap().path(),
            &input,
            &analyzer.program,
            &env,
            &|_| Vendored::default(),
            &|| vec![],
        )
        .unwrap();
        assert!(
            out.failed[0].contains("used chosen-above"),
            "{:?}",
            out.failed
        );
        assert_eq!(recorded(&env), "toolchain: rustc chosen-above");
        // The user's own choice for every folder counts in both.
        std::fs::remove_file(own.0.join("rust-toolchain")).unwrap();
        let out = run_rust_analyzer(
            own.place().make().unwrap().path(),
            &input,
            &analyzer.program,
            &env,
            &|_| Vendored::default(),
            &|| vec![],
        )
        .unwrap();
        let used = out.failed[0]
            .split("used ")
            .nth(1)
            .unwrap()
            .split(')')
            .next()
            .unwrap();
        assert_eq!(recorded(&env), format!("toolchain: rustc {used}"));
    }
}
