//! The Python environment Pyrefly reads the repo's installed packages from (CODE_GRAPH.md,
//! "Type-based resolution for Python uses the developer's own Python"). Pyrefly runs in a scratch
//! copy of the repo, so it never finds the repo's own environment itself: the choice is made here,
//! against the repo's folder, and handed to it as `--site-package-path` folders.
//!
//! The order: the environment the repo's Pyrefly settings name; else the one folder at the top of
//! the repo that holds `pyvenv.cfg`; else `python3`, else `python`, on the PATH. Several folders at
//! the top is none, and the PATH is not tried. Neither is an environment git tracks: a folder whose
//! `pyvenv.cfg` git tracks, or a Python on the PATH whose file, or the file it links to, git tracks.
//! The only Python ever started is the one on the PATH, once, in a fresh empty folder, to ask where
//! its packages are; a folder environment's packages are read from its `site-packages` folders.
//!
//! Of the settings that name an environment, `site-package-path` names folders, which Pyrefly reads
//! from the copied settings file itself. `python-interpreter-path` names the virtual environment
//! that holds the interpreter, or the Python on the PATH when it is that one. `conda-environment`
//! names a folder conda lists in its own record of its environments. Any other is no environment.
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::go::new_folder;
use crate::kit::{PATH_DELIMITER, on_path};
use crate::spawn::command_in;

/// The file that marks a folder as a virtual environment (PEP 405).
pub const ENVIRONMENT_MARK: &str = "pyvenv.cfg";

/// The folder of a virtual environment's installed packages.
const SITE_PACKAGES: &str = "site-packages";

/// The start of every reason no environment was found, as the pyright adapter words it.
pub const NO_ENVIRONMENT: &str = "no Python environment found";

/// How long the Python on the PATH has to say where its packages are.
pub const ASK_TIMEOUT: Duration = Duration::from_secs(15);

/// The file that marks a folder as a conda environment.
const CONDA_MARK: &str = "conda-meta/history";

/// Conda's record of the environments it made, a folder a line, in the user's home folder.
const CONDA_RECORD: &str = ".conda/environments.txt";

/// The environment a Pyrefly settings file names, by the setting that names it.
#[derive(Clone, Debug, PartialEq)]
pub enum Named {
    /// `site-package-path`: the folders themselves, which Pyrefly reads.
    SitePackages,
    /// `python-interpreter-path`: an interpreter.
    Interpreter(String),
    /// `conda-environment`: a conda environment's name.
    Conda(String),
}

/// The environment Pyrefly reads: the site-packages folders its settings name, which it finds
/// itself; an environment's folder; the Python on the PATH; or none, with why.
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

/// The environment a Pyrefly settings file's text names, at the top of a `pyrefly.toml` or in the
/// `[tool.pyrefly]` table of a `pyproject.toml`: folders before an interpreter, an interpreter
/// before a conda environment.
pub fn named_environment(file: &str, text: &str) -> Option<Named> {
    let pyproject = file.rsplit('/').next() == Some("pyproject.toml");
    let mut in_table = !pyproject;
    let (mut interpreter, mut conda) = (None, None);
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
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        match key.trim().trim_matches('"').replace('_', "-").as_str() {
            "site-package-path" | "site-packages-path" => return Some(Named::SitePackages),
            "python-interpreter-path" | "python-interpreter" => {
                interpreter = Some(Named::Interpreter(string_value(value)));
            }
            "conda-environment" => conda = Some(Named::Conda(string_value(value))),
            _ => {}
        }
    }
    interpreter.or(conda)
}

/// The text of a setting's string value: what its quotes hold; empty for a value that is no string.
fn string_value(value: &str) -> String {
    let value = value.trim();
    value
        .chars()
        .next()
        .filter(|quote| matches!(quote, '"' | '\''))
        .and_then(|quote| value[1..].split(quote).next())
        .unwrap_or_default()
        .to_string()
}

/// What the choice of an environment reads, each given so a test can stand in for the machine.
pub struct EnvironmentFacts<'a> {
    /// The repo's folder.
    pub root: &'a Path,
    /// The environment the Pyrefly settings file at the root names.
    pub configured: Option<Named>,
    /// The folders conda's record of its environments lists.
    pub conda_environments: Vec<String>,
    /// The folders at the top of the repo that hold `pyvenv.cfg`, by name, sorted.
    pub tops: Vec<String>,
    /// The first `python3`, else `python`, on the PATH, or None.
    pub python_on_path: Option<String>,
    /// Whether git tracks this file itself.
    pub tracked: &'a dyn Fn(&Path) -> bool,
}

/// Which environment, in the pyright adapter's order.
pub fn choose(facts: &EnvironmentFacts) -> Environment {
    match &facts.configured {
        Some(Named::SitePackages) => return Environment::Configured,
        Some(Named::Interpreter(named)) => return of_interpreter(facts, named),
        Some(Named::Conda(name)) => return of_conda(facts, name),
        None => {}
    }
    if facts.tops.len() > 1 {
        return Environment::None(format!(
            "{} virtual environments at the top of the repo ({}) and no config naming one",
            facts.tops.len(),
            facts.tops.join(", ")
        ));
    }
    if let Some(top) = facts.tops.first() {
        return of_folder(facts, facts.root.join(top), top);
    }
    let Some(program) = &facts.python_on_path else {
        return Environment::None(
            "no virtual environment at the top of the repo, none the config names, and no python3 or python on the PATH"
                .to_string(),
        );
    };
    of_python_on_path(facts, program)
}

/// A virtual environment's folder, shown as `shown`, unless git tracks it.
fn of_folder(facts: &EnvironmentFacts, dir: PathBuf, shown: &str) -> Environment {
    if (facts.tracked)(&dir.join(ENVIRONMENT_MARK)) {
        return Environment::None(format!(
            "the virtual environment {shown} is in a folder git tracks, so it is not used"
        ));
    }
    Environment::Folder(dir)
}

/// The environment of the interpreter the settings name, which is not started: the virtual
/// environment whose `bin`, or `Scripts` on Windows, holds it, or the Python on the PATH when the two
/// are one file.
fn of_interpreter(facts: &EnvironmentFacts, named: &str) -> Environment {
    let file = facts.root.join(named);
    if let Some(programs) = file.parent()
        && (programs.ends_with("bin") || programs.ends_with("Scripts"))
        && let Some(dir) = programs.parent()
        && dir.join(ENVIRONMENT_MARK).is_file()
    {
        return of_folder(facts, dir.to_path_buf(), &dir.to_string_lossy());
    }
    if let Some(program) = &facts.python_on_path
        && let (Ok(asked), Ok(found)) = (file.canonicalize(), Path::new(program).canonicalize())
        && asked == found
    {
        return of_python_on_path(facts, program);
    }
    Environment::None(format!(
        "the interpreter Pyrefly's settings name ({named}) is in no virtual environment and is not the Python on the PATH, so it is not started"
    ))
}

/// The conda environment the settings name, when conda's record lists one folder of that name.
fn of_conda(facts: &EnvironmentFacts, name: &str) -> Environment {
    let mut listed = facts
        .conda_environments
        .iter()
        .map(PathBuf::from)
        .filter(|dir| {
            dir.file_name()
                .is_some_and(|last| last.to_string_lossy() == name)
                && dir.join(CONDA_MARK).is_file()
        });
    match (listed.next(), listed.next()) {
        (Some(dir), None) if !(facts.tracked)(&dir.join(CONDA_MARK)) => Environment::Folder(dir),
        _ => Environment::None(format!(
            "conda's record of its environments gives no one folder for the conda environment Pyrefly's settings name ({name}), and conda is not started"
        )),
    }
}

/// The Python on the PATH, unless git tracks it.
fn of_python_on_path(facts: &EnvironmentFacts, program: &String) -> Environment {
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
        configured: root_config_environment(root),
        conda_environments: conda_environments(),
        tops: tops_of(root),
        python_on_path: python_on(search_path),
        tracked: &git_tracks,
    })
}

/// The environment the settings file Pyrefly reads at the repo's root names.
fn root_config_environment(root: &Path) -> Option<Named> {
    let name = crate::pyrefly::config_of(root)?;
    named_environment(name, &std::fs::read_to_string(root.join(name)).ok()?)
}

/// The folders conda's record lists; none when there is no record.
fn conda_environments() -> Vec<String> {
    std::env::home_dir()
        .and_then(|home| std::fs::read_to_string(home.join(CONDA_RECORD)).ok())
        .map(|text| text.lines().map(|line| line.trim().to_string()).collect())
        .unwrap_or_default()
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
    let mut child = command_in(program, cwd)
        .args(["-c", PATHS_SCRIPT])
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
        configured: Option<Named>,
        tops: &[&str],
        python: Option<&str>,
        tracked: &'a dyn Fn(&Path) -> bool,
    ) -> EnvironmentFacts<'a> {
        EnvironmentFacts {
            root,
            configured,
            conda_environments: Vec::new(),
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
            choose(&facts(
                root,
                Some(Named::SitePackages),
                &[".venv"],
                Some("/bin/python3"),
                &never
            )),
            Environment::Configured
        );
        assert_eq!(
            choose(&facts(root, None, &[".venv"], Some("/bin/python3"), &never)),
            Environment::Folder(PathBuf::from("/repo/.venv"))
        );
        assert_eq!(
            choose(&facts(root, None, &[], Some("/no/such/python3"), &never)),
            Environment::Interpreter("/no/such/python3".to_string())
        );
        assert!(matches!(
            choose(&facts(root, None, &[], None, &never)),
            Environment::None(_)
        ));
    }

    #[test]
    fn several_folders_or_a_tracked_one_is_none_and_the_path_is_not_tried() {
        let root = Path::new("/repo");
        let never = |_: &Path| false;
        let Environment::None(why) = choose(&facts(
            root,
            None,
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
                None,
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
                None,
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
        let named = |file: &str, text: &str| named_environment(file, text);
        let interpreter = |path: &str| Some(Named::Interpreter(path.to_string()));
        let toml = "pyrefly.toml";
        assert_eq!(
            named(toml, "site-package-path = [\"/a\"]\n"),
            Some(Named::SitePackages)
        );
        assert_eq!(
            named(toml, "python_interpreter_path = \"/p\" # mine\n"),
            interpreter("/p")
        );
        assert_eq!(
            named(toml, "python-interpreter = '/p'\n"),
            interpreter("/p")
        );
        assert_eq!(
            named(
                toml,
                "conda-environment = \"e\"\npython-interpreter-path = \"/p\"\n"
            ),
            interpreter("/p")
        );
        assert_eq!(named(toml, "project-includes = [\"a\"]\n"), None);
        assert_eq!(
            named(
                "pyproject.toml",
                "[project]\nname = \"x\"\n[tool.pyrefly]\nconda-environment = \"e\"\n"
            ),
            Some(Named::Conda("e".to_string()))
        );
        assert_eq!(
            named(
                "pyproject.toml",
                "[tool.other]\nsite-package-path = [\"/a\"]\n"
            ),
            None
        );
    }

    /// A new folder of this test's own, made real.
    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("code-graph-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn a_named_interpreter_gives_its_virtual_environment_or_the_python_on_the_path() {
        let root = scratch("named-interpreter");
        std::fs::create_dir_all(root.join("env/bin")).unwrap();
        std::fs::write(root.join("env").join(ENVIRONMENT_MARK), "").unwrap();
        std::fs::write(root.join("python3"), "").unwrap();
        std::fs::write(root.join("other"), "").unwrap();
        let at = |rel: &str| root.join(rel).to_string_lossy().into_owned();
        let on_path = at("python3");
        let never = |_: &Path| false;
        let chosen = |named: &str, tracked: &dyn Fn(&Path) -> bool| {
            choose(&EnvironmentFacts {
                root: &root,
                configured: Some(Named::Interpreter(named.to_string())),
                conda_environments: Vec::new(),
                tops: vec!["env".to_string()],
                python_on_path: Some(on_path.clone()),
                tracked,
            })
        };
        let env = Environment::Folder(root.join("env"));
        assert_eq!(chosen("env/bin/python", &never), env);
        assert_eq!(chosen(&at("env/bin/python"), &never), env);
        assert!(matches!(
            chosen("env/bin/python", &|p| p.ends_with(ENVIRONMENT_MARK)),
            Environment::None(_)
        ));
        assert_eq!(
            chosen(&on_path, &never),
            Environment::Interpreter(on_path.clone())
        );
        for other in [at("other"), "other".to_string(), at("gone"), String::new()] {
            assert!(matches!(chosen(&other, &never), Environment::None(_)));
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_named_conda_environment_is_the_one_folder_condas_record_lists() {
        let root = scratch("named-conda");
        for dir in ["a/web", "a/twice", "b/twice"] {
            std::fs::create_dir_all(root.join(dir).join("conda-meta")).unwrap();
            std::fs::write(root.join(dir).join(CONDA_MARK), "").unwrap();
        }
        let chosen = |name: &str| {
            choose(&EnvironmentFacts {
                root: &root,
                configured: Some(Named::Conda(name.to_string())),
                conda_environments: ["a/web", "a/twice", "b/twice", "a/gone"]
                    .iter()
                    .map(|dir| root.join(dir).to_string_lossy().into_owned())
                    .collect(),
                tops: Vec::new(),
                python_on_path: None,
                tracked: &|_| false,
            })
        };
        assert_eq!(chosen("web"), Environment::Folder(root.join("a/web")));
        for name in ["twice", "gone", "unknown"] {
            assert!(matches!(chosen(name), Environment::None(_)));
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}
