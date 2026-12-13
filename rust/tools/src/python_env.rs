//! The Python environment Pyrefly reads the repo's installed packages from, chosen as the pyright
//! adapter chose it (src/languages/python/tool.ts, `chooseEnvironment`; CODE_GRAPH.md, "Type-based
//! resolution for Python uses the developer's own Python"). Pyrefly runs in a scratch copy of the
//! repo, so it never finds the repo's own environment itself: the choice is made here, against the
//! repo's folder, and handed to it as `--site-package-path` folders.
//!
//! The order: the environment the repo's Pyrefly settings name (`site-package-path`,
//! `python-interpreter-path` or `conda-environment`), which Pyrefly reads from the copied settings
//! file itself; else the one folder at the top of the repo that holds `pyvenv.cfg`; else `python3`,
//! else `python`, on the PATH. Several folders at the top is none, and the PATH is not tried. Neither
//! is an environment git tracks: a folder whose `pyvenv.cfg` git tracks, or a Python on the PATH
//! whose file, or the file it links to, git tracks. The only Python ever started is the one on the
//! PATH, once, in a fresh empty folder, to ask where its packages are; a folder environment's
//! packages are read from its `site-packages` folders.
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::go::new_folder;
use crate::kit::{PATH_DELIMITER, on_path};

/// The file that marks a folder as a virtual environment (PEP 405).
pub const ENVIRONMENT_MARK: &str = "pyvenv.cfg";

/// The folder of a virtual environment's installed packages.
const SITE_PACKAGES: &str = "site-packages";

/// The start of every reason no environment was found, as the pyright adapter words it.
pub const NO_ENVIRONMENT: &str = "no Python environment found";

/// How long the Python on the PATH has to say where its packages are.
pub const ASK_TIMEOUT: Duration = Duration::from_secs(15);

/// The keys of a Pyrefly settings file that choose the environment.
const ENVIRONMENT_KEYS: [&str; 3] = [
    "site-package-path",
    "python-interpreter-path",
    "conda-environment",
];

/// The environment Pyrefly reads: the one its settings name, which it finds itself; a virtual
/// environment's folder; the Python on the PATH; or none, with why.
#[derive(Clone, Debug, PartialEq)]
pub enum Environment {
    Configured,
    Folder(PathBuf),
    Interpreter(String),
    None(String),
}

impl Environment {
    /// The environment as the layer's built-with record holds it: a different environment is a
    /// different line.
    pub fn describe(&self) -> String {
        match self {
            Environment::Configured => "environment: the one Pyrefly's settings name".to_string(),
            Environment::Folder(dir) => format!("environment: folder {}", dir.display()),
            Environment::Interpreter(program) => {
                let files = interpreter_files(program);
                format!("environment: interpreter {}", files.join(" -> "))
            }
            Environment::None(why) => format!("environment: none ({why})"),
        }
    }
}

/// Whether a Pyrefly settings file's text names the environment: one of [`ENVIRONMENT_KEYS`] at
/// the top of a `pyrefly.toml`, or in the `[tool.pyrefly]` table of a `pyproject.toml`.
pub fn config_names_environment(file: &str, text: &str) -> bool {
    let pyproject = file.rsplit('/').next() == Some("pyproject.toml");
    let mut in_table = !pyproject;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            let table = line.trim_matches(|c| c == '[' || c == ']').trim();
            in_table = if pyproject {
                table == "tool.pyrefly" || table.starts_with("tool.pyrefly.")
            } else {
                false
            };
            continue;
        }
        if !in_table {
            continue;
        }
        if let Some((key, _)) = line.split_once('=') {
            let key = key.trim().trim_matches('"').replace('_', "-");
            if ENVIRONMENT_KEYS.contains(&key.as_str()) {
                return true;
            }
        }
    }
    false
}

/// What the choice of an environment reads, each given so a test can stand in for the machine.
pub struct EnvironmentFacts<'a> {
    /// The repo's folder.
    pub root: &'a Path,
    /// Whether the Pyrefly settings file at the root names the environment.
    pub configured: bool,
    /// The folders at the top of the repo that hold `pyvenv.cfg`, by name, sorted.
    pub tops: Vec<String>,
    /// The first `python3`, else `python`, on the PATH, or None.
    pub python_on_path: Option<String>,
    /// Whether git tracks this file itself.
    pub tracked: &'a dyn Fn(&Path) -> bool,
}

/// Which environment, in the pyright adapter's order.
pub fn choose(facts: &EnvironmentFacts) -> Environment {
    if facts.configured {
        return Environment::Configured;
    }
    if facts.tops.len() > 1 {
        return Environment::None(format!(
            "{} virtual environments at the top of the repo ({}) and no config naming one",
            facts.tops.len(),
            facts.tops.join(", ")
        ));
    }
    if let Some(top) = facts.tops.first() {
        let dir = facts.root.join(top);
        if (facts.tracked)(&dir.join(ENVIRONMENT_MARK)) {
            return Environment::None(format!(
                "the virtual environment {top} is in a folder git tracks, so it is not used"
            ));
        }
        return Environment::Folder(dir);
    }
    let Some(program) = &facts.python_on_path else {
        return Environment::None(
            "no virtual environment at the top of the repo, none the config names, and no python3 or python on the PATH"
                .to_string(),
        );
    };
    if interpreter_files(program)
        .iter()
        .any(|f| (facts.tracked)(Path::new(f)))
    {
        return Environment::None(format!(
            "the Python on the PATH ({program}) is a file git tracks, so it is not started"
        ));
    }
    Environment::Interpreter(program.clone())
}

/// The environment for the repo at `root` as the machine is now, the PATH being `search_path`.
pub fn environment_of(root: &Path, search_path: &str) -> Environment {
    choose(&EnvironmentFacts {
        root,
        configured: root_config_names_environment(root),
        tops: tops_of(root),
        python_on_path: python_on(search_path),
        tracked: &git_tracks,
    })
}

/// Whether the settings file Pyrefly reads at the repo's root names the environment.
fn root_config_names_environment(root: &Path) -> bool {
    for name in ["pyrefly.toml", "pyproject.toml"] {
        if let Ok(text) = std::fs::read_to_string(root.join(name)) {
            if name == "pyrefly.toml" || text.lines().any(|l| l.trim().starts_with("[tool.pyrefly"))
            {
                return config_names_environment(name, &text);
            }
        }
    }
    false
}

/// The folders at the top of the repo that hold `pyvenv.cfg`, by name, sorted.
pub fn tops_of(root: &Path) -> Vec<String> {
    let mut out: Vec<String> = std::fs::read_dir(root)
        .map(|entries| {
            entries
                .filter_map(|e| e.ok())
                .filter(|e| e.path().join(ENVIRONMENT_MARK).is_file())
                .filter_map(|e| e.file_name().into_string().ok())
                .collect()
        })
        .unwrap_or_default();
    out.sort();
    out
}

/// The first `python3`, else `python`, on a search path, as pyright's own host looks.
pub fn python_on(search_path: &str) -> Option<String> {
    let folders: Vec<String> = search_path
        .split(PATH_DELIMITER)
        .map(str::to_string)
        .collect();
    let programs: &[&str] = if cfg!(windows) {
        &["python"]
    } else {
        &["python3", "python"]
    };
    programs.iter().find_map(|p| on_path(p, &folders))
}

/// An interpreter's file as found, and the file it resolves to when it is a link.
fn interpreter_files(program: &str) -> Vec<String> {
    match std::fs::canonicalize(program) {
        Ok(resolved) if resolved.to_string_lossy() != program => {
            vec![program.to_string(), resolved.to_string_lossy().into_owned()]
        }
        _ => vec![program.to_string()],
    }
}

/// Whether git tracks this file itself, asked from its folder; a file in no repo is not.
pub fn git_tracks(file: &Path) -> bool {
    let (Some(dir), Some(name)) = (file.parent(), file.file_name()) else {
        return false;
    };
    Command::new("git")
        .arg("--literal-pathspecs")
        .arg("-C")
        .arg(dir)
        .args(["ls-files", "--error-unmatch", "--"])
        .arg(name)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// The folders of a virtual environment that hold its installed packages: `site-packages` under
/// `lib/<python>` (`lib64` too) on POSIX and under `Lib` on Windows, each folder once.
pub fn site_packages_of(environment: &Path) -> Vec<String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    for lib in ["lib", "lib64", "Lib"] {
        let dir = environment.join(lib);
        if dir.join(SITE_PACKAGES).is_dir() {
            candidates.push(dir.join(SITE_PACKAGES));
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut inner: Vec<PathBuf> = entries.filter_map(|e| Some(e.ok()?.path())).collect();
        inner.sort();
        for path in inner {
            if path.join(SITE_PACKAGES).is_dir() {
                candidates.push(path.join(SITE_PACKAGES));
            }
        }
    }
    // One folder reached twice, as `lib64` linked to `lib`, or `Lib` and `lib` on a file system
    // that ignores case, is given once, as first found.
    let mut seen: Vec<PathBuf> = Vec::new();
    let mut out = Vec::new();
    for candidate in candidates {
        let real = std::fs::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone());
        if !seen.contains(&real) {
            seen.push(real);
            out.push(candidate.to_string_lossy().into_owned());
        }
    }
    out
}

/// What the interpreter is asked, as pyright's own host asks it: its import path, the current
/// folder left out, as JSON. No flag, so the user's site-packages and PYTHONPATH count; the current
/// folder leaves `sys.path` before `json` is imported, and is a fresh empty one.
const PATHS_SCRIPT: &str = "import os, os.path, sys\n\
normalize = lambda p: os.path.normcase(os.path.normpath(p))\n\
cwd = normalize(os.getcwd())\n\
sys.path[:] = [p for p in sys.path if p != \"\" and normalize(p) != cwd]\n\
import json\n\
json.dump(dict(path=sys.path, prefix=sys.prefix), sys.stdout)";

/// The folders the interpreter imports from, as it reports them, or why it gave none.
pub fn ask_package_paths(program: &str) -> Result<Vec<String>, String> {
    let empty = new_folder(&std::env::temp_dir(), "code-graph-python-ask-")?;
    let asked = run_for(program, &empty);
    let _ = std::fs::remove_dir_all(&empty);
    let stdout = asked?;
    let value: serde_json::Value =
        serde_json::from_str(stdout.trim()).map_err(|e| format!("its answer is not JSON ({e})"))?;
    let paths = value
        .get("path")
        .and_then(|v| v.as_array())
        .ok_or("its answer names no path")?;
    Ok(paths
        .iter()
        .filter_map(|p| p.as_str())
        .filter(|p| Path::new(p).is_dir())
        .map(str::to_string)
        .collect())
}

fn run_for(program: &str, cwd: &Path) -> Result<String, String> {
    let mut child = Command::new(program)
        .args(["-c", PATHS_SCRIPT])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let started = Instant::now();
    loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(_) => break,
            None if started.elapsed() > ASK_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("it did not answer in {}s", ASK_TIMEOUT.as_secs()));
            }
            None => std::thread::sleep(Duration::from_millis(5)),
        }
    }
    let output = child.wait_with_output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let last = stderr.trim().lines().last().unwrap_or("");
        return Err(format!(
            "it exited {}{}",
            output
                .status
                .code()
                .map_or("on a signal".to_string(), |c| c.to_string()),
            if last.is_empty() {
                String::new()
            } else {
                format!(": {last}")
            }
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts<'a>(
        root: &'a Path,
        configured: bool,
        tops: &[&str],
        python: Option<&str>,
        tracked: &'a dyn Fn(&Path) -> bool,
    ) -> EnvironmentFacts<'a> {
        EnvironmentFacts {
            root,
            configured,
            tops: tops.iter().map(|t| t.to_string()).collect(),
            python_on_path: python.map(str::to_string),
            tracked,
        }
    }

    #[test]
    fn the_config_then_one_folder_at_the_top_then_the_path() {
        let root = Path::new("/repo");
        let never = |_: &Path| false;
        assert_eq!(
            choose(&facts(root, true, &[".venv"], Some("/bin/python3"), &never)),
            Environment::Configured
        );
        assert_eq!(
            choose(&facts(
                root,
                false,
                &[".venv"],
                Some("/bin/python3"),
                &never
            )),
            Environment::Folder(PathBuf::from("/repo/.venv"))
        );
        assert_eq!(
            choose(&facts(root, false, &[], Some("/no/such/python3"), &never)),
            Environment::Interpreter("/no/such/python3".to_string())
        );
        assert!(matches!(
            choose(&facts(root, false, &[], None, &never)),
            Environment::None(_)
        ));
    }

    #[test]
    fn several_folders_or_a_tracked_one_is_none_and_the_path_is_not_tried() {
        let root = Path::new("/repo");
        let never = |_: &Path| false;
        let Environment::None(why) = choose(&facts(
            root,
            false,
            &[".venv", "venv"],
            Some("/bin/python3"),
            &never,
        )) else {
            panic!("none");
        };
        assert!(why.contains(".venv, venv"));
        let cfg_tracked = |p: &Path| p.ends_with(".venv/pyvenv.cfg");
        assert!(matches!(
            choose(&facts(
                root,
                false,
                &[".venv"],
                Some("/bin/python3"),
                &cfg_tracked
            )),
            Environment::None(_)
        ));
        let python_tracked = |p: &Path| p == Path::new("/repo/bin/python3");
        assert!(matches!(
            choose(&facts(
                root,
                false,
                &[],
                Some("/repo/bin/python3"),
                &python_tracked
            )),
            Environment::None(_)
        ));
    }

    #[test]
    fn a_site_packages_folder_reached_twice_is_given_once() {
        let env =
            std::env::temp_dir().join(format!("code-graph-python-env-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&env);
        std::fs::create_dir_all(env.join("lib/python3.12/site-packages")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("lib", env.join("lib64")).unwrap();
        let found = site_packages_of(&env);
        let _ = std::fs::remove_dir_all(&env);
        assert_eq!(
            found,
            [env.join("lib/python3.12/site-packages")
                .to_string_lossy()
                .into_owned()]
        );
    }

    #[test]
    fn settings_that_name_the_environment() {
        assert!(config_names_environment(
            "pyrefly.toml",
            "site-package-path = [\"/a\"]\n"
        ));
        assert!(config_names_environment(
            "pyrefly.toml",
            "python_interpreter_path = \"/p\"\n"
        ));
        assert!(!config_names_environment(
            "pyrefly.toml",
            "project-includes = [\"a\"]\n"
        ));
        assert!(config_names_environment(
            "pyproject.toml",
            "[project]\nname = \"x\"\n[tool.pyrefly]\nconda-environment = \"e\"\n"
        ));
        assert!(!config_names_environment(
            "pyproject.toml",
            "[tool.other]\nsite-package-path = [\"/a\"]\n"
        ));
    }
}
