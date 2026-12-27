//! What the language tools share about the program's tools folder, its places and versions: the
//! twin of src/languages/tool-kit.ts and of programStateDir in src/program.ts. Paths are joined as
//! Node's `path.join` joins them, so both halves name the same files in the same words.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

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
}

/// The separator of a search path's folders, as Node's `path.delimiter`.
pub const PATH_DELIMITER: char = if cfg!(windows) { ';' } else { ':' };

/// The separator of a path's parts, as Node's `path.sep`.
pub const SEP: &str = if cfg!(windows) { "\\" } else { "/" };

/// A path normalised as Node's `path.normalize` does on POSIX: `.` parts and repeated separators
/// dropped, `..` taken back, a trailing separator dropped; "." for an empty relative path.
pub fn normalize(path: &str) -> String {
    let absolute = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            _ => parts.push(part),
        }
    }
    let mut joined = parts.join("/");
    if cfg!(windows) && path.starts_with("//") {
        // A network path, `//server/share`, keeps both.
        joined.insert(0, '/');
    }
    match (absolute, joined.is_empty()) {
        (true, _) => format!("/{joined}"),
        (false, true) => ".".to_string(),
        (false, false) => joined,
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
    if path.starts_with('/') || Path::new(path).is_absolute() {
        return normalize(path);
    }
    normalize(&format!("{base}/{path}"))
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
pub fn program_state_dir(name: &str, env: &HashMap<String, String>, platform: &str) -> String {
    let set = |key: &str| env.get(key).filter(|value| !value.is_empty()).cloned();
    if name == PROGRAM_NAME
        && let Some(named) = set(STATE_DIR_ENV)
    {
        return named;
    }
    let home = set("HOME")
        .or_else(|| set("USERPROFILE"))
        .unwrap_or_else(|| {
            std::env::home_dir()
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

/// The machine's places now: its PATH and the state folder of the program `program`.
pub fn machine_places(env: &HashMap<String, String>, program: &str) -> CopyPlaces {
    CopyPlaces {
        search_path: env.get("PATH").cloned().unwrap_or_default(),
        state_dir: program_state_dir(program, env, platform()),
        program: Some(program.to_string()),
        home: env.get("HOME").filter(|home| !home.is_empty()).cloned(),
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

    #[test]
    fn joins_as_node_does() {
        assert_eq!(join(&["/a/b", "tools"]), "/a/b/tools");
        assert_eq!(join(&["/a/b/", "./c", "../d"]), "/a/b/d");
        assert_eq!(join(&["a", ""]), "a");
        assert_eq!(resolve("/w", "x/../y"), "/w/y");
        assert_eq!(resolve("/w", "/abs/./p"), "/abs/p");
    }

    #[test]
    fn versions_compare_by_number() {
        assert!(at_least(&version_numbers("11.0.2"), &version_numbers("11")));
        assert!(!at_least(&version_numbers("10.9"), &version_numbers("11")));
        assert_eq!(version_numbers("1.8.0_202"), vec![1, 8, 0]);
        assert_eq!(version_numbers("x.3"), vec![0, 3]);
    }

    #[test]
    fn state_dir_follows_the_variable_only_for_code_graph() {
        let env: HashMap<String, String> = [
            (STATE_DIR_ENV.to_string(), "/moved".to_string()),
            ("HOME".to_string(), "/home/u".to_string()),
        ]
        .into();
        assert_eq!(program_state_dir(PROGRAM_NAME, &env, "linux"), "/moved");
        assert_eq!(
            program_state_dir("acme", &env, "linux"),
            "/home/u/.local/state/acme"
        );
    }
}
