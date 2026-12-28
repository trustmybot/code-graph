//! What the language tools share about the program's tools folder, its places and versions: the
//! twin of src/languages/tool-kit.ts and of programStateDir in src/program.ts. Paths are joined as
//! Node's `path.join` joins them, so both halves name the same files in the same words.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

use crate::environment::ProcessEnv;
use crate::lsp::{HERE, PathStyle};

/// The name of the code-graph command, as its messages name it.
pub const PROGRAM_NAME: &str = "code-graph";

/// The variable that moves code-graph's own state folder, and never another program's.
pub const STATE_DIR_ENV: &str = "CODE_GRAPH_STATE_DIR";

/// The program's tools folder, inside its machine-wide state folder: one folder per tool, holding
/// `bin/<program>`, or a library's package.
pub const TOOLS_FOLDER: &str = "tools";

/// The machine's places the find order looks in: the PATH it searches, the program's machine-wide
/// state folder, the program's name for the command its messages name (PROGRAM_NAME when absent),
/// and the user's home folder.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CopyPlaces {
    pub search_path: String,
    pub state_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub program: Option<String>,
    /// The user's home folder, where installers such as uv's put their programs; None looks only
    /// on PATH.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home: Option<String>,
    /// The environment of the call these places are for, which its programs start with; no part of
    /// their JSON. Places made without one take the process's as it is then.
    #[serde(skip)]
    pub env: ProcessEnv,
}

/// The separator of a search path's folders, as Node's `path.delimiter`.
pub const PATH_DELIMITER: char = if cfg!(windows) { ';' } else { ':' };

/// The separator of a path's parts, as Node's `path.sep`.
pub const SEP: &str = if cfg!(windows) { "\\" } else { "/" };

/// The start of an absolute path that no `..` takes back, ending in a separator, and the rest: `/`;
/// on Windows a drive, a network share, or one separator alone. Nothing for a relative path.
pub(crate) fn root_of(style: PathStyle, path: &str) -> (String, &str) {
    let separates = |at: usize| path[at..].starts_with(|c| style.separates(c));
    if style == PathStyle::Windows {
        let bytes = path.as_bytes();
        if bytes.first().is_some_and(u8::is_ascii_alphabetic)
            && bytes.get(1) == Some(&b':')
            && separates(2)
        {
            return (format!("{}\\", &path[..2]), &path[3..]);
        }
        if separates(0) && separates(1) {
            let mut parts = path[2..].splitn(3, |c| style.separates(c));
            let mut next = || parts.next().unwrap_or_default();
            let (server, share, rest) = (next(), next(), next());
            return (format!(r"\\{server}\{share}\"), rest);
        }
    }
    match separates(0) {
        true => (sep(style).to_string(), &path[1..]),
        false => (String::new(), path),
    }
}

/// The separator a path is written with.
fn sep(style: PathStyle) -> &'static str {
    match style {
        PathStyle::Posix => "/",
        PathStyle::Windows => "\\",
    }
}

/// A path normalised as Node's `path.normalize`: `.` parts and repeated separators dropped, `..`
/// taken back, a trailing separator dropped; "." for an empty relative path.
pub fn normalize(path: &str) -> String {
    normalize_as(HERE, path)
}

/// [`normalize`] for paths of this style.
pub(crate) fn normalize_as(style: PathStyle, path: &str) -> String {
    let (root, rest) = root_of(style, path);
    let mut parts: Vec<&str> = Vec::new();
    for part in rest.split(|c| style.separates(c)) {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else if root.is_empty() {
                    parts.push("..");
                }
            }
            _ => parts.push(part),
        }
    }
    match (root.is_empty(), parts.is_empty()) {
        (true, true) => ".".to_string(),
        _ => format!("{root}{}", parts.join(sep(style))),
    }
}

/// The parts joined and normalised, as Node's `path.join`.
pub fn join(parts: &[&str]) -> String {
    let given: Vec<&str> = parts.iter().copied().filter(|p| !p.is_empty()).collect();
    if given.is_empty() {
        return ".".to_string();
    }
    normalize(&given.join(SEP))
}

/// The path made absolute against the working folder and normalised, as Node's `path.resolve`.
pub fn resolve(base: &str, path: &str) -> String {
    resolve_as(HERE, base, path)
}

/// [`resolve`] for paths of this style.
pub(crate) fn resolve_as(style: PathStyle, base: &str, path: &str) -> String {
    if !root_of(style, path).0.is_empty() {
        return normalize_as(style, path);
    }
    normalize_as(style, &format!("{base}/{path}"))
}

/// The working folder, as `process.cwd()`.
pub fn cwd() -> String {
    std::env::current_dir()
        .map(|dir| dir.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "/".to_string())
}

/// The program's tools folder in a state folder.
pub fn tools_folder(state_dir: &str) -> String {
    join(&[state_dir, TOOLS_FOLDER])
}

/// Where a program keeps its machine-wide state: for the code-graph command, the folder
/// STATE_DIR_ENV names when set; else one folder per program under XDG_STATE_HOME (or
/// ~/.local/state), or under LOCALAPPDATA on Windows.
pub fn program_state_dir(name: &str, env: &ProcessEnv, platform: &str) -> String {
    let set = |key: &str| {
        let value = env.named().get(key);
        value.filter(|value| !value.is_empty()).cloned()
    };
    if name == PROGRAM_NAME
        && let Some(named) = set(STATE_DIR_ENV)
    {
        return named;
    }
    let home = set("HOME")
        .or_else(|| set("USERPROFILE"))
        .unwrap_or_else(|| {
            env.home_dir()
                .map(|dir| dir.to_string_lossy().into_owned())
                .unwrap_or_default()
        });
    let root = if platform == "win32" {
        set("LOCALAPPDATA").unwrap_or_else(|| join(&[&home, "AppData", "Local"]))
    } else {
        set("XDG_STATE_HOME").unwrap_or_else(|| join(&[&home, ".local", "state"]))
    };
    join(&[&root, name])
}

/// The running platform as Node names it: `darwin`, `linux`, `win32`, …
pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// The running machine's architecture as Node names it: `arm64`, `x64`, …
pub fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        "x86" => "ia32",
        other => other,
    }
}

/// A variable of an environment. Windows reads its name in any case, and writes PATH as `Path`.
pub(crate) fn variable<'a>(
    style: PathStyle,
    env: &'a HashMap<String, String>,
    name: &str,
) -> Option<&'a String> {
    env.get(name).or_else(|| {
        let mut held = env.iter().filter(|_| style == PathStyle::Windows);
        held.find_map(|(key, value)| key.eq_ignore_ascii_case(name).then_some(value))
    })
}

/// The user's home folder as the environment names it: `HOME`, else on Windows `USERPROFILE`, which
/// Node's `os.homedir` reads there.
fn home_folder(style: PathStyle, env: &HashMap<String, String>) -> Option<&String> {
    let names: &[&str] = match style {
        PathStyle::Posix => &["HOME"],
        PathStyle::Windows => &["HOME", "USERPROFILE"],
    };
    let mut named = names.iter().filter_map(|name| variable(style, env, name));
    named.find(|home| !home.is_empty())
}

/// The machine's places as `env` names them: its PATH and the state folder of the program `program`.
pub fn machine_places(env: &ProcessEnv, program: &str) -> CopyPlaces {
    CopyPlaces {
        search_path: env.search_path().to_string(),
        state_dir: program_state_dir(program, env, platform()),
        program: Some(program.to_string()),
        home: home_folder(HERE, env.named()).cloned(),
        env: env.clone(),
    }
}

/// Whether a version, as numbers, is at or above the lowest, as numbers: a part not given is 0.
pub fn at_least(version: &[i64], lowest: &[i64]) -> bool {
    for i in 0..version.len().max(lowest.len()) {
        let a = version.get(i).copied().unwrap_or(0);
        let b = lowest.get(i).copied().unwrap_or(0);
        if a != b {
            return a > b;
        }
    }
    true
}

/// The integer at the start of `text` as JavaScript's `parseInt(text, radix)` reads it, 0 for none.
pub fn leading_int(text: &str, radix: u32) -> i64 {
    let text = text.trim_start();
    let (sign, digits) = match text.strip_prefix('-') {
        Some(rest) => (-1, rest),
        None => (1, text.strip_prefix('+').unwrap_or(text)),
    };
    let mut n: i64 = 0;
    for c in digits.chars() {
        let Some(d) = c.to_digit(radix) else { break };
        n = n
            .saturating_mul(i64::from(radix))
            .saturating_add(i64::from(d));
    }
    sign * n
}

/// The numbers of a dotted version, such as `1.92.0`.
pub fn version_numbers(text: &str) -> Vec<i64> {
    text.split('.').map(|part| leading_int(part, 10)).collect()
}

/// A program's file name on this platform.
pub fn file_name(program: &str) -> String {
    if cfg!(windows) {
        format!("{program}.exe")
    } else {
        program.to_string()
    }
}

/// Whether a file is there and may be run.
pub fn runnable(file: &str) -> bool {
    let Ok(meta) = std::fs::metadata(Path::new(file)) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// The first folder of a search path that holds the program.
pub fn on_path(program: &str, folders: &[String]) -> Option<String> {
    folders
        .iter()
        .filter(|folder| !folder.is_empty())
        .map(|folder| join(&[folder, &file_name(program)]))
        .find(|file| runnable(file))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Unix only: the paths it expects are written with `/`.
    #[cfg(unix)]
    #[test]
    fn joins_as_node_does() {
        assert_eq!(join(&["/a/b", "tools"]), "/a/b/tools");
        assert_eq!(join(&["/a/b/", "./c", "../d"]), "/a/b/d");
        assert_eq!(join(&["a", ""]), "a");
        assert_eq!(resolve("/w", "x/../y"), "/w/y");
        assert_eq!(resolve("/w", "/abs/./p"), "/abs/p");
    }

    #[test]
    fn windows_paths_are_joined_and_resolved_as_node_does() {
        let windows = PathStyle::Windows;
        for (path, normal) in [
            (r"C:\a\.\b\..\c\", r"C:\a\c"),
            ("C:/a//b/c.go", r"C:\a\b\c.go"),
            (r"C:\..\a", r"C:\a"),
            ("C:/", r"C:\"),
            (r"\\server\share\..\a/b", r"\\server\share\a\b"),
            (r"a/..\..\b", r"..\b"),
            (r"\a", r"\a"),
            ("", "."),
        ] {
            assert_eq!(normalize_as(windows, path), normal, "{path}");
        }
        for (path, absolute) in [
            ("src/a.c", r"C:\w\src\a.c"),
            (r"..\a.c", r"C:\a.c"),
            (r"D:\x\a.c", r"D:\x\a.c"),
            ("d:/x/a.c", r"d:\x\a.c"),
            (r"\\server\share\a.c", r"\\server\share\a.c"),
        ] {
            assert_eq!(resolve_as(windows, r"C:\w", path), absolute, "{path}");
        }
        assert_eq!(normalize_as(PathStyle::Posix, r"//a\b/../c"), "/c");
        assert_eq!(
            resolve_as(PathStyle::Posix, "/w", "C:/x"),
            "/w/C:/x",
            "a drive is a name on other systems"
        );
    }

    #[test]
    fn windows_reads_a_variable_in_any_case() {
        let env: HashMap<String, String> = [("Path".to_string(), r"C:\go".to_string())].into();
        let read = |style| variable(style, &env, "PATH").map(String::as_str);
        assert_eq!(read(PathStyle::Windows), Some(r"C:\go"));
        assert_eq!(read(PathStyle::Posix), None);
    }

    #[test]
    fn the_home_folder_is_home_else_on_windows_the_users_profile() {
        let read = |style, set: &[(&str, &str)]| {
            let pairs = set.iter().map(|(k, v)| (k.to_string(), v.to_string()));
            home_folder(style, &pairs.collect()).cloned()
        };
        let (home, profile) = (("HOME", "/h"), ("USERPROFILE", r"C:\Users\u"));
        let (posix, windows) = (PathStyle::Posix, PathStyle::Windows);
        assert_eq!(read(windows, &[profile]).as_deref(), Some(profile.1));
        assert_eq!(
            read(windows, &[("HOME", ""), profile]).as_deref(),
            Some(profile.1)
        );
        assert_eq!(read(windows, &[home, profile]).as_deref(), Some(home.1));
        assert_eq!(read(windows, &[]), None);
        assert_eq!(read(posix, &[home, profile]).as_deref(), Some(home.1));
        assert_eq!(read(posix, &[profile]), None);
    }

    #[test]
    fn versions_compare_by_number() {
        assert!(at_least(&version_numbers("11.0.2"), &version_numbers("11")));
        assert!(!at_least(&version_numbers("10.9"), &version_numbers("11")));
        assert_eq!(version_numbers("1.8.0_202"), vec![1, 8, 0]);
        assert_eq!(version_numbers("x.3"), vec![0, 3]);
    }

    // Unix only: the paths it expects are written with `/`.
    #[cfg(unix)]
    #[test]
    fn state_dir_follows_the_variable_only_for_code_graph() {
        let env = ProcessEnv::from([
            (STATE_DIR_ENV.to_string(), "/moved".to_string()),
            ("HOME".to_string(), "/home/u".to_string()),
        ]);
        assert_eq!(program_state_dir(PROGRAM_NAME, &env, "linux"), "/moved");
        assert_eq!(
            program_state_dir("acme", &env, "linux"),
            "/home/u/.local/state/acme"
        );
    }
}
