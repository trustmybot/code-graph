//! The Python environment Pyrefly reads the repo's installed packages from (CODE_GRAPH.md,
//! "Type-based resolution for Python uses the developer's own Python"). Pyrefly runs in a scratch
//! copy of the repo, so it never finds the repo's own environment itself: the choice is made here,
//! against the repo's folder, and its folders handed to Pyrefly's run (pyrefly.rs, `run_in`).
//!
//! The order: the environment the repo's Pyrefly settings name; else the one folder at the top of
//! the repo that holds `pyvenv.cfg`; else `python3`, else `python`, on the PATH. Several folders at
//! the top is none, and the PATH is not tried. Neither is an environment git tracks: a folder whose
//! `pyvenv.cfg` git tracks, or a Python on the PATH whose file, or the file it links to, git tracks.
//! The only Python ever started is the one on the PATH, once, in a fresh empty folder, to ask where
//! its packages are; a folder environment's packages are read from its `site-packages` folders.
//!
//! Two settings name an environment. `python-interpreter-path` names the virtual environment that
//! holds the interpreter, or the Python on the PATH when it is that one. `conda-environment` names a
//! folder conda lists in its own record of its environments. Any other is no environment.
//! `site-package-path` names more folders to read, and no environment: it leaves the order as it is.
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use code_graph_extract::settings::ini_reader::{IniKey, read_ini};
use code_graph_extract::settings::quoted::unquoted;
use code_graph_extract::within_max_depth;
use code_graph_resolve::parse_jsonc;
use regex::{Captures, Regex};
use tree_sitter::{Node, Parser};

use crate::environment::ProcessEnv;
use crate::kit::{CopyPlaces, PATH_DELIMITER, on_path};
use crate::running::{output_of, output_within};
use crate::scratch::ScratchPlace;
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
    /// `python-interpreter-path`: an interpreter.
    Interpreter(String),
    /// `conda-environment`: a conda environment's name.
    Conda(String),
}

/// The environment Pyrefly reads: an environment's folder; the Python on the PATH; or none, with why.
#[derive(Clone, Debug, PartialEq)]
pub enum Environment {
    Folder(PathBuf),
    Interpreter(String),
    None(String),
}

impl Environment {
    /// The environment as the layer's built-with record holds it: a different environment is a
    /// different line.
    pub fn describe(&self) -> String {
        match self {
            Environment::Folder(dir) => format!("environment: folder {}", dir.display()),
            Environment::Interpreter(program) => {
                let files = interpreter_files(program);
                format!("environment: interpreter {}", files.join(" -> "))
            }
            Environment::None(why) => format!("environment: none ({why})"),
        }
    }
}

/// The settings Pyrefly reads from one settings file of its own: the whole of a `pyrefly.toml` or a
/// `.pyrefly.toml`, or the `[tool.pyrefly]` table of a `pyproject.toml`, however the file writes its tables and keys.
#[derive(Debug, Default)]
pub struct PyreflySettings {
    /// Whether the file has a table for Pyrefly; a `pyrefly.toml` is one.
    pub present: bool,
    settings: Vec<Setting>,
}

/// One setting: its key, and the text its value holds, one for each string of an array.
#[derive(Debug)]
struct Setting {
    key: String,
    texts: Vec<String>,
}

/// The table of a `pyproject.toml` Pyrefly reads.
const PYPROJECT_TABLE: [&str; 2] = ["tool", "pyrefly"];

impl PyreflySettings {
    /// The settings in a settings file's text; None when the text is not read as TOML 1.0.
    pub fn read(file: &str, text: &str) -> Option<PyreflySettings> {
        let above: &[&str] = if is_pyproject(file) {
            &PYPROJECT_TABLE
        } else {
            &[]
        };
        PyreflySettings::below(above, text)
    }

    /// The settings of the table at `above` in a TOML text, the whole of it when that is empty.
    fn below(above: &[&str], text: &str) -> Option<PyreflySettings> {
        // TOML allows a byte order mark at the start; tree-sitter counts it as text.
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let mut parser = Parser::new();
        parser
            .set_language(&tree_sitter_toml_ng::LANGUAGE.into())
            .ok()?;
        let tree = parser.parse(text, None).filter(within_max_depth)?;
        if tree.root_node().has_error() {
            return None;
        }
        let mut found = PyreflySettings {
            present: above.is_empty(),
            settings: Vec::new(),
        };
        found.read_pairs(tree.root_node(), &[], above, text);
        for table in children(tree.root_node()) {
            if matches!(table.kind(), "table" | "table_array_element") {
                let head = key_of(table, text);
                found.keep(&head, Vec::new(), above);
                found.read_pairs(table, &head, above, text);
            }
        }
        Some(found)
    }

    /// Keeps each pair of a table, or of an inline table, whose keys are all below `path`.
    fn read_pairs(&mut self, table: Node, path: &[String], above: &[&str], text: &str) {
        for pair in children(table).into_iter().filter(|c| c.kind() == "pair") {
            let path = [path, &key_of(pair, text)].concat();
            let Some(value) = children(pair).pop() else {
                continue;
            };
            let texts = match value.kind() {
                "string" => vec![string_text(value, text)],
                "array" => children(value)
                    .into_iter()
                    .filter(|item| item.kind() == "string")
                    .map(|item| string_text(item, text))
                    .collect(),
                _ => Vec::new(),
            };
            self.keep(&path, texts, above);
            if value.kind() == "inline_table" {
                self.read_pairs(value, &path, above, text);
            }
        }
    }

    /// Keeps the setting of Pyrefly's that a key at `path` writes, or writes a part of.
    fn keep(&mut self, path: &[String], texts: Vec<String>, above: &[&str]) {
        if path.len() < above.len() || !path.iter().zip(above).all(|(key, name)| key == name) {
            return;
        }
        self.present = true;
        let Some((key, rest)) = path[above.len()..].split_first() else {
            return;
        };
        self.settings.push(Setting {
            key: key.clone(),
            // A key further down is a part of the setting's value, not the value.
            texts: if rest.is_empty() { texts } else { Vec::new() },
        });
    }

    /// The settings written with one of these keys.
    fn of<'a>(&'a self, keys: &'a [&str]) -> impl Iterator<Item = &'a Setting> {
        self.settings
            .iter()
            .filter(|s| keys.contains(&s.key.as_str()))
    }

    /// The environment the settings name: an interpreter before a conda environment.
    pub fn environment(&self) -> Option<Named> {
        let text = |keys: &[&str]| {
            let setting = self.of(keys).last()?;
            Some(setting.texts.first().cloned().unwrap_or_default())
        };
        text(&INTERPRETER_KEYS)
            .map(Named::Interpreter)
            .or_else(|| text(&CONDA_KEYS).map(Named::Conda))
    }

    /// The one text the last setting with one of these keys holds.
    fn text(&self, keys: &[&str]) -> Option<String> {
        self.of(keys).last()?.texts.first().cloned()
    }

    /// The folders `site-package-path` names, as written.
    pub fn site_packages(&self) -> Vec<String> {
        self.texts(&SITE_PACKAGES_KEYS)
    }

    /// The texts of the settings with one of these keys, in order.
    fn texts(&self, keys: &[&str]) -> Vec<String> {
        self.of(keys)
            .flat_map(|setting| setting.texts.iter().cloned())
            .collect()
    }

    /// Whether a setting has one of these keys.
    pub fn sets(&self, keys: &[&str]) -> bool {
        self.of(keys).next().is_some()
    }
}

/// The keys of the setting that names an interpreter.
const INTERPRETER_KEYS: [&str; 4] = [
    "python-interpreter-path",
    "python_interpreter_path",
    "python-interpreter",
    "python_interpreter",
];

/// The keys of the setting that names a conda environment.
const CONDA_KEYS: [&str; 2] = ["conda-environment", "conda_environment"];

/// The keys Pyrefly 1.5.3 reads as `site-package-path`; it ignores `site_packages_path`.
const SITE_PACKAGES_KEYS: [&str; 3] = [
    "site-package-path",
    "site_package_path",
    "site-packages-path",
];

/// Whether a `pyproject.toml` of this text has a table for `tool`.
pub fn pyproject_has_tool(text: &str, tool: &str) -> bool {
    PyreflySettings::below(&["tool", tool], text).is_some_and(|settings| settings.present)
}

/// The folder a `pyrightconfig.json` names in `stubPath`, as written.
pub fn pyright_stub_path(text: &str) -> Option<String> {
    let settings = parse_jsonc(text)?;
    settings.get("stubPath")?.as_str().map(str::to_string)
}

/// The tool whose settings Pyrefly 1.5.3 takes from a `pyproject.toml` with no table of its own, as
/// runs of it show: mypy, else pyright, by a table whose head begins a line and is written with no
/// blanks or quotes. One set by a dotted key or an inline table is not read.
fn lent_by(text: &str) -> Option<&'static str> {
    let has_head = |tool: &str| {
        text.lines().any(|line| {
            let line = line.trim_start();
            let head = line.strip_prefix("[[").or_else(|| line.strip_prefix('['));
            head.and_then(|head| head.strip_prefix("tool."))
                .and_then(|head| head.strip_prefix(tool))
                .is_some_and(|rest| rest.starts_with(['.', ']']))
        })
    };
    ["mypy", "pyright", "basedpyright"]
        .into_iter()
        .find(|tool| has_head(tool))
}

/// Whether Pyrefly takes settings of mypy's or pyright's from a `pyproject.toml` of this text.
pub fn lends_settings(text: &str) -> bool {
    lent_by(text).is_some()
}

/// The folder a `pyproject.toml` names in pyright's `stubPath`, as written, where Pyrefly reads it.
pub fn pyproject_stub_path(text: &str) -> Option<String> {
    let tool = lent_by(text).filter(|tool| *tool != "mypy")?;
    PyreflySettings::below(&["tool", tool], text)?.text(&["stubPath"])
}

/// The interpreter a `pyproject.toml` names in mypy's `python_executable`, relative to the file's
/// folder, where Pyrefly reads it.
fn pyproject_interpreter(text: &str) -> Option<String> {
    let tool = lent_by(text).filter(|tool| *tool == "mypy")?;
    of_config_folder(&PyreflySettings::below(&["tool", tool], text)?.text(&["python_executable"])?)
}

/// A path of mypy's settings, relative to their file's folder; None when it is empty.
fn of_config_folder(path: &str) -> Option<String> {
    let own = path.strip_prefix("$MYPY_CONFIG_FILE_DIR/").unwrap_or(path);
    (!own.is_empty()).then(|| own.to_string())
}

/// The Python environment ty's settings name in `environment.python`, as written: those of a
/// `ty.toml`, or of the `[tool.ty]` table of a `pyproject.toml`.
pub fn ty_environment(file: &str, text: &str) -> Option<String> {
    let above: &[&str] = if is_pyproject(file) {
        &["tool", "ty", "environment"]
    } else {
        &["environment"]
    };
    PyreflySettings::below(above, text)?.text(&["python"])
}

/// The keys of the settings that name folders of packages: Pyrefly's `search-path`, ty's, pyright's.
const SEARCH_KEYS: [&str; 2] = ["search-path", "search_path"];
const TY_FOLDER_KEYS: [&str; 2] = ["extra-paths", "root"];
const PYRIGHT_FOLDER_KEYS: [&str; 2] = ["stubPath", "extraPaths"];
/// mypy's.
const MYPY_FOLDERS: &str = "mypy_path";

/// The folders the settings in a file of Pyrefly's, ty's, mypy's or pyright's name for packages and
/// stub files, as written, each relative to the file's folder.
pub(crate) fn package_folders(file: &str, text: &str) -> Vec<String> {
    let of_mypy = |written: String| -> Vec<String> {
        let parts = written.split([',', ':']).map(str::trim);
        parts.filter_map(of_config_folder).collect()
    };
    let below = |above: &[&str], keys: &[&str]| -> Vec<String> {
        PyreflySettings::below(above, text).map_or(Vec::new(), |found| found.texts(keys))
    };
    let of_pyrefly = |above: &[&str]| {
        [
            below(above, &SITE_PACKAGES_KEYS),
            below(above, &SEARCH_KEYS),
        ]
        .concat()
    };
    let folders = match file.rsplit('/').next().unwrap_or(file) {
        "mypy.ini" => mypy_setting(text, MYPY_FOLDERS).map_or(Vec::new(), of_mypy),
        "pyrightconfig.json" => {
            let Some(settings) = parse_jsonc(text) else {
                return Vec::new();
            };
            let extra = settings.get("extraPaths").and_then(|v| v.as_array());
            let extra = extra.into_iter().flatten().filter_map(|v| v.as_str());
            let stubs = settings.get("stubPath").and_then(|v| v.as_str());
            stubs.into_iter().chain(extra).map(str::to_string).collect()
        }
        "ty.toml" => below(&["environment"], &TY_FOLDER_KEYS),
        "pyproject.toml" => {
            let mypy = below(&["tool", "mypy"], &[MYPY_FOLDERS]);
            let pyright = ["pyright", "basedpyright"]
                .map(|tool| below(&["tool", tool], &PYRIGHT_FOLDER_KEYS))
                .concat();
            [
                of_pyrefly(&PYPROJECT_TABLE),
                below(&["tool", "ty", "environment"], &TY_FOLDER_KEYS),
                mypy.into_iter().flat_map(of_mypy).collect(),
                pyright,
            ]
            .concat()
        }
        _ => of_pyrefly(&[]),
    };
    folders.into_iter().filter(|f| !f.is_empty()).collect()
}

/// The interpreter a `mypy.ini` names in `python_executable`, relative to the file's folder.
fn mypy_interpreter(text: &str) -> Option<String> {
    of_config_folder(&mypy_setting(text, "python_executable")?)
}

/// What a `mypy.ini` sets a key to: the last value its `[mypy]` section gives it, a comment after it
/// left out. None when Pyrefly 1.5.3 takes nothing of the file, as it cannot read a section left open
/// or a key with no name.
fn mypy_setting(text: &str, name: &str) -> Option<String> {
    let ini = read_ini(text);
    if ini.sections.iter().any(|s| s.name.is_none()) || ini.keys.iter().any(|k| k.key.is_empty()) {
        return None;
    }
    let is_mypys = |key: &&IniKey| {
        let section = key.section.and_then(|at| ini.sections[at].name.as_deref());
        section.is_some_and(|name| name.trim().eq_ignore_ascii_case("mypy"))
            && key.key.eq_ignore_ascii_case(name)
    };
    let value = &ini.keys.iter().rev().find(is_mypys)?.value;
    let value = value.split(['#', ';']).next().unwrap_or("");
    Some(value.trim().to_string())
}

/// Whether a settings file is a `pyproject.toml`, which other tools' settings share.
fn is_pyproject(file: &str) -> bool {
    file.rsplit('/').next() == Some("pyproject.toml")
}

pub(crate) fn children<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor)
        .filter(|c| c.kind() != "comment")
        .collect()
}

/// The names of the key a pair, or a table's head, is written with, their escapes decoded.
pub(crate) fn key_of(node: Node, text: &str) -> Vec<String> {
    children(node)
        .first()
        .map_or(Vec::new(), |key| key_parts(*key, text))
}

fn key_parts(key: Node, text: &str) -> Vec<String> {
    match key.kind() {
        "dotted_key" => children(key)
            .into_iter()
            .flat_map(|part| key_parts(part, text))
            .collect(),
        _ => vec![unquoted(&text[key.byte_range()])],
    }
}

/// The text a TOML string holds, of any of its four kinds.
pub(crate) fn string_text(string: Node, text: &str) -> String {
    /// An escaped line end, which TOML drops with the blanks after it, or any other escape.
    static ESCAPES: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\\(?:[ \t]*\r?\n\s*|.)").expect("a valid pattern"));
    let written = &text[string.byte_range()];
    let multiline = |quotes: &str| {
        let body = written.strip_prefix(quotes)?.strip_suffix(quotes)?;
        let body = body.strip_prefix('\r').unwrap_or(body);
        Some(body.strip_prefix('\n').unwrap_or(body))
    };
    if let Some(body) = multiline("\'\'\'") {
        return body.to_string();
    }
    let Some(body) = multiline("\"\"\"") else {
        return unquoted(written);
    };
    let joined = ESCAPES.replace_all(body, |escape: &Captures| {
        let whole = &escape[0];
        if whole.contains('\n') { "" } else { whole }.to_string()
    });
    unquoted(&format!("\"{joined}\""))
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

/// The environment for the repo at `root` as the machine is now, by the PATH and the environment
/// of `places`.
pub fn environment_of(root: &Path, places: &CopyPlaces) -> Environment {
    choose(&EnvironmentFacts {
        root,
        configured: root_config_environment(root),
        conda_environments: conda_environments(&places.env),
        tops: tops_of(root),
        python_on_path: python_on(&places.search_path),
        tracked: &|file| git_tracks(&places.env, file),
    })
}

/// The environment the settings file Pyrefly reads at the repo's root names.
fn root_config_environment(root: &Path) -> Option<Named> {
    let name = crate::pyrefly::config_of(root)?;
    let text = std::fs::read_to_string(root.join(name)).ok()?;
    match name {
        crate::pyrefly::MYPY_SETTINGS => mypy_interpreter(&text).map(Named::Interpreter),
        // pyright's settings name no interpreter that Pyrefly takes.
        crate::pyrefly::PYRIGHT_SETTINGS => None,
        _ => {
            let own = PyreflySettings::read(name, &text)?;
            if own.present {
                own.environment()
            } else {
                pyproject_interpreter(&text).map(Named::Interpreter)
            }
        }
    }
}

/// The folders conda's record lists; none when there is no record.
fn conda_environments(env: &ProcessEnv) -> Vec<String> {
    env.home_dir()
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
pub fn git_tracks(env: &ProcessEnv, file: &Path) -> bool {
    let (Some(dir), Some(name)) = (file.parent(), file.file_name()) else {
        return false;
    };
    output_of(
        env.command("git")
            .arg("--literal-pathspecs")
            .arg("-C")
            .arg(dir)
            .args(["ls-files", "--error-unmatch", "--"])
            .arg(name),
    )
    .is_ok_and(|answer| answer.status.success())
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

/// The packages of a Python environment, as a type checker is given them.
#[derive(Debug, PartialEq)]
pub struct Packages {
    /// The folders its packages are imported from.
    pub folders: Vec<String>,
    /// The environment's own folder: a virtual environment's, or the installation's, wherever the
    /// links to its interpreter are.
    pub prefix: String,
}

/// The folders the interpreter imports from and its `sys.prefix`, as it reports them, or why it
/// gave none.
pub fn ask_packages(program: &str, place: &ScratchPlace) -> Result<Packages, String> {
    let empty = place.make()?;
    let stdout = run_for(program, empty.path(), place.env())?;
    let value: serde_json::Value =
        serde_json::from_str(stdout.trim()).map_err(|e| format!("its answer is not JSON ({e})"))?;
    let paths = value
        .get("path")
        .and_then(|v| v.as_array())
        .ok_or("its answer names no path")?;
    let prefix = value
        .get("prefix")
        .and_then(|v| v.as_str())
        .ok_or("its answer names no prefix")?;
    Ok(Packages {
        folders: paths
            .iter()
            .filter_map(|p| p.as_str())
            .filter(|p| Path::new(p).is_dir())
            .map(str::to_string)
            .collect(),
        prefix: prefix.to_string(),
    })
}

fn run_for(program: &str, cwd: &Path, env: &ProcessEnv) -> Result<String, String> {
    let output = output_within(
        command_in(env, program, cwd).args(["-c", PATHS_SCRIPT]),
        ASK_TIMEOUT,
    )
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("it did not answer in {}s", ASK_TIMEOUT.as_secs()))?;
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
    fn a_mypy_ini_names_its_interpreter_as_pyrefly_reads_it() {
        let named = |text: &str| mypy_interpreter(text);
        for text in [
            "[mypy]\npython_executable = v/bin/python\n",
            "[mypy]\nPYTHON_EXECUTABLE: v/bin/python\n",
            "[ MYPY ]\npython_executable = v/bin/python ; ours\n",
            "[mypy]\npython_executable = $MYPY_CONFIG_FILE_DIR/v/bin/python # ours\n",
            "[mypy]\npython_executable = a\npython_executable = v/bin/python\n",
        ] {
            assert_eq!(named(text).as_deref(), Some("v/bin/python"), "{text}");
        }
        for text in [
            "",
            "[mypy]\nstrict = True\n",
            "[mypy]\npython_executable =\n",
            "[mypy-shop.*]\npython_executable = v/bin/python\n",
            "# python_executable = v/bin/python\n",
            "[mypy]\npython_executable = v/bin/python\n[mypy-shop.*\n",
            "[mypy]\npython_executable = v/bin/python\n= 3\n",
        ] {
            assert_eq!(named(text), None, "{text}");
        }
    }

    #[test]
    fn a_pyrightconfig_names_its_stub_folder() {
        let commented = "{\n  // ours\n  \"stubPath\": \"stubs\", /* more */\n}\n";
        assert_eq!(pyright_stub_path(commented).as_deref(), Some("stubs"));
        for text in ["", "{}", "{\"stubPath\": 3}", "[\"stubPath\"]"] {
            assert_eq!(pyright_stub_path(text), None, "{text}");
        }
    }

    #[test]
    fn a_pyproject_lends_pyrefly_mypys_settings_or_pyrights() {
        let stubs = "[tool.pyright]\nstubPath = 'stubs'\n";
        for text in [
            stubs,
            "  [tool.basedpyright] # ours\n\"stubPath\" = \"stubs\"\n",
            "[tool.pyright]\nstubPath = 'stubs'\n# [tool.mypy]\n",
            "[tool.pyright]\nstubPath = 'stubs'\n[tool]\nmypy = {}\n",
        ] {
            assert_eq!(
                pyproject_stub_path(text).as_deref(),
                Some("stubs"),
                "{text}"
            );
            assert!(lends_settings(text), "{text}");
            assert_eq!(pyproject_interpreter(text), None, "{text}");
        }
        // Pyrefly reads neither table set so, and mypy's before pyright's.
        for text in [
            "tool.pyright.stubPath = 'stubs'\n",
            "[tool]\npyright = { stubPath = 'stubs' }\n",
            "[ tool . pyright ]\nstubPath = 'stubs'\n",
            "[project]\nname = 'x'\n",
        ] {
            assert_eq!(pyproject_stub_path(text), None, "{text}");
            assert!(!lends_settings(text), "{text}");
        }
        for mypy in ["[tool.mypy]\n", "[[tool.mypy.overrides]]\nmodule = 'x'\n"] {
            assert_eq!(pyproject_stub_path(&format!("{stubs}{mypy}")), None);
        }
        assert_eq!(pyproject_stub_path("[tool.pyright]\nstubPath = 3\n"), None);
        for path in ["v/bin/python", "$MYPY_CONFIG_FILE_DIR/v/bin/python"] {
            let text = format!("{stubs}[tool.mypy]\npython_executable = '{path}'\n");
            let named = pyproject_interpreter(&text);
            assert_eq!(named.as_deref(), Some("v/bin/python"), "{text}");
        }
        for text in [
            "[tool.mypy]\n",
            "[tool.mypy]\npython_executable = ''\n",
            "tool.mypy.python_executable = 'v/bin/python'\n",
        ] {
            assert_eq!(pyproject_interpreter(text), None, "{text}");
        }
    }

    #[test]
    fn the_environment_tys_settings_name_is_read_from_either_file() {
        let named = |file: &str, text: &str| ty_environment(file, text);
        let own = "[environment]\npython = 'env'\n";
        assert_eq!(named("ty.toml", own).as_deref(), Some("env"));
        assert_eq!(named("pyproject.toml", own), None);
        let table = "[tool.ty]\nenvironment = { python = 'env' }\n";
        assert_eq!(named("pyproject.toml", table).as_deref(), Some("env"));
        assert_eq!(named("ty.toml", "[environment]\nroot = ['src']\n"), None);
    }

    #[test]
    fn one_folder_at_the_top_then_the_path() {
        let root = Path::new("/repo");
        let never = |_: &Path| false;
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
        let packages = env.join("lib").join("python3.12").join(SITE_PACKAGES);
        std::fs::create_dir_all(&packages).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("lib", env.join("lib64")).unwrap();
        let found = site_packages_of(&env);
        let _ = std::fs::remove_dir_all(&env);
        assert_eq!(found, [packages.to_string_lossy().into_owned()]);
    }

    #[test]
    fn settings_that_name_the_environment() {
        let named = |file: &str, text: &str| {
            PyreflySettings::read(file, text)
                .expect("TOML")
                .environment()
        };
        let interpreter = |path: &str| Some(Named::Interpreter(path.to_string()));
        let toml = "pyrefly.toml";
        assert_eq!(named(toml, "site-package-path = [\"/a\"]\n"), None);
        assert_eq!(
            named(
                toml,
                "site-package-path = [\"/a\"]\nconda-environment = \"e\"\n"
            ),
            Some(Named::Conda("e".to_string()))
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
                "[tool.other]\npython-interpreter-path = \"/p\"\n"
            ),
            None
        );
    }

    #[test]
    fn site_package_path_is_read_however_it_is_written() {
        let read = |file: &str, text: &str| PyreflySettings::read(file, text).expect("TOML");
        for text in [
            "site-package-path = [\"/a\", '/b']",
            "site_package_path = [\n  \"/a\", # one\n  '/b',\n]\n",
            "'site-packages-path' = [\"\"\"\n/\\\n  a\"\"\", '''/b''']\n",
            "\u{feff}\"site-package-path\" = [\"\\u002Fa\", \"/b\"]\r\n",
        ] {
            let found = read("pyrefly.toml", text);
            assert_eq!(found.site_packages(), ["/a", "/b"], "{text}");
        }
        for text in [
            "[tool.pyrefly]\nsite-package-path = [\n\"/a\"]\n",
            "[ tool . 'pyrefly' ] # ours\nsite-package-path = ['/a']\n",
            "[tool]\npyrefly = { site-package-path = ['/a'] }\n",
            "[tool]\npyrefly.site-package-path = ['/a']\n[tool.other]\nsite-package-path = ['/c']\n",
        ] {
            let found = read("a/pyproject.toml", text);
            assert!(found.present, "{text}");
            assert_eq!(found.site_packages(), ["/a"], "{text}");
        }
        for text in [
            "site-package-path = ['/a']\n",
            "[tool.other]\nsite-package-path = ['/a']\n",
        ] {
            let found = read("pyproject.toml", text);
            assert!(!found.present && found.site_packages().is_empty(), "{text}");
        }
        for text in [
            "site-packages = ['/a']\n",
            "site_packages_path = ['/a']\n",
            "[errors]\nsite-package-path = ['/a']\n",
        ] {
            assert!(
                read("pyrefly.toml", text).site_packages().is_empty(),
                "{text}"
            );
        }
        assert!(PyreflySettings::read("pyrefly.toml", "site-package-path = [\n").is_none());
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
