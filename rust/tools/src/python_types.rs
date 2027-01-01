//! The questions Python's modules ask of a type checker (docs/RUST_MIGRATION.md, "Python's modules
//! on any type checker"): the pytest fixtures (pytest_fixtures.rs), the values a name holds
//! (python_values.rs) and the constructions that run the written `__init__` (python_init.rs) ask
//! them through [`PythonTypes`], so they run on any tool that answers them: Pyrefly's report, and ty's
//! answers (ty.rs).
//!
//! A tool that cannot answer a question answers None, or an empty list: the module then gives no
//! edge, never a guess.
use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use crate::contract::{LanguageTool, ToolAnswer, ToolCall, ToolNode};
use crate::copy::{
    TOOL_PATHS_FILE, copy_name, installer_places, tool_folder, tool_paths, user_copy,
};
use crate::environment::ProcessEnv;
use crate::kit::{CopyPlaces, PATH_DELIMITER, cwd, file_name, join, on_path};
use crate::python_init::Constructions;
use crate::running::stopped;

/// A class the tool knows, by an id of its own: the same class has the same id within one run.
pub type ClassId = (u64, u64);

/// What a type checker answers of the repo's Python files.
///
/// Places are characters of a file's text, a file is its path in the repo, and a line is 1-based.
/// A type is written as Pyrefly writes it: `module.Class[args]` for an instance, `type[...]` for a
/// class object, `Module[name]` for a module, `Unknown` or `Any` for no type.
pub trait PythonTypes {
    /// The module name the tool gives a file of the repo.
    fn module_name(&self, file: &str) -> Option<&str>;

    /// Whether a module name is one of the repo's files.
    fn is_repo_module(&self, module: &str) -> bool;

    /// The type of the expression at a place of a file.
    fn type_at(&self, file: &str, start: usize, end: usize) -> Option<Cow<'_, str>>;

    /// The one class of the repo a type names; its arguments are left out.
    fn class_of_type(&self, ty: &str) -> Option<ClassId>;

    /// A class of the repo: its file, its name and the line of its name.
    fn class_place(&self, class: ClassId) -> Option<(&str, &str, u32)>;

    /// The class of the repo written at a line of a file.
    fn class_written_at(&self, file: &str, line: u32) -> Option<ClassId>;

    /// The classes of the repo below a class.
    fn classes_below(&self, class: ClassId) -> Vec<ClassId>;

    /// A class and then its method resolution order, some of them outside the repo.
    fn order_of(&self, class: ClassId) -> Vec<ClassId>;

    /// Whether the tool knows every class of a class's method resolution order; when it does not,
    /// [`order_of`](Self::order_of) stops before the first it does not know, and no construction
    /// of the class is proven to run what the order shows.
    fn order_known(&self, _class: ClassId) -> bool {
        true
    }

    /// A class from outside the repo in the order of a class of the repo: its module and its name.
    fn library_class(&self, class: ClassId) -> Option<&(String, String)>;

    /// Every class from outside the repo in the order of a class of the repo.
    fn library_classes(&self) -> Vec<&(String, String)>;

    /// The source files of a module of an installed package, several when projects of the repo read
    /// their own; none for the standard library's.
    fn library_sources(&self, module: &str) -> Vec<&str>;

    /// The node of the method a call of `method` on an instance of the class named `class`, written
    /// at the top of `file`, runs; none when no one node is proven.
    fn method_node(
        &self,
        nodes: &[ToolNode],
        file: &str,
        class: &str,
        method: &str,
    ) -> Option<usize>;

    /// The answers for the calls, one per call, in order: the tool's own answers, before any module.
    fn answer_calls(
        &self,
        nodes: &[ToolNode],
        calls: &[ToolCall],
        files: &[(String, String)],
        constructions: &Constructions,
    ) -> Vec<ToolAnswer>;

    /// The class of the repo the tool gives the expression at a place of a file: its file and name.
    fn class_at(&self, file: &str, start: usize, end: usize) -> Option<(String, String)> {
        let id = self.class_of_type(&self.type_at(file, start, end)?)?;
        let (file, name, _) = self.class_place(id)?;
        Some((file.to_string(), name.to_string()))
    }
}

/// A node of the graph: its index, its first line and its last.
type Lines = (usize, u32, u32);

/// The nodes of the graph by file and name.
pub(crate) struct Nodes<'a> {
    by_name: HashMap<(&'a str, &'a str), Vec<Lines>>,
}

impl<'a> Nodes<'a> {
    pub(crate) fn new(nodes: &'a [ToolNode]) -> Self {
        let mut by_name: HashMap<(&str, &str), Vec<Lines>> = HashMap::new();
        for (i, n) in nodes.iter().enumerate() {
            by_name
                .entry((&n.path, &n.name))
                .or_default()
                .push((i, n.start, n.end));
        }
        Nodes { by_name }
    }

    /// The innermost nodes of a name, in a file, whose lines hold a line; several alike: no proof
    /// picks one.
    pub(crate) fn innermost(&self, file: &str, name: &str, line: u32) -> Vec<usize> {
        let fit: Vec<&Lines> = self
            .by_name
            .get(&(file, name))
            .into_iter()
            .flatten()
            .filter(|n| n.1 <= line && n.2 >= line)
            .collect();
        let Some(size) = fit.iter().map(|n| n.2 - n.1).min() else {
            return Vec::new();
        };
        fit.iter()
            .filter(|n| n.2 - n.1 == size)
            .map(|n| n.0)
            .collect()
    }
}

/// The second run: runs the tool again on the files given, an overlay of the repo's, and gives its
/// answers.
pub type RunAgain<'a> = &'a dyn Fn(&[(String, String)]) -> Result<Box<dyn PythonTypes>, String>;

/// The environment variable that names Python's tool: `ty` for ty, any other value for Pyrefly;
/// unset, the find order below chooses.
pub const PYTHON_TOOL_ENV: &str = "CODE_GRAPH_PYTHON_TOOL";

/// What a type checker shows for a type it does not know, and for one that says nothing of its value.
const UNKNOWN_TYPES: [&str; 7] = [
    "Unknown",
    "Any",
    "Todo",
    "Divergent",
    "Never",
    "NoReturn",
    "object",
];

/// The names of the types a value may be of, as a type checker shows its type: one, or each part of a
/// union or an intersection, without its arguments and without what narrowing takes out of it
/// (`Path & ~AlwaysFalsy`). None when a part is not known, or is written in a form that is no name.
pub(crate) fn named_types(shown: &str) -> Option<Vec<String>> {
    let mut names = vec![String::new()];
    let mut depth = 0usize;
    for c in shown.trim().chars() {
        match c {
            '[' => depth += 1,
            ']' => depth = depth.checked_sub(1)?,
            _ if depth > 0 => {}
            '|' | '&' => names.push(String::new()),
            _ => names.last_mut()?.push(c),
        }
    }
    let names: Vec<String> = names
        .iter()
        .map(|name| name.trim().trim_matches(['(', ')']).trim().to_string())
        .filter(|name| !name.starts_with('~'))
        .collect();
    let is_known = |name: &String| {
        let last = name.rsplit('.').next().unwrap_or_default();
        !UNKNOWN_TYPES.contains(&last)
            && name.split('.').all(|part| {
                !part.is_empty() && part.chars().all(|c| c == '_' || c.is_alphanumeric())
            })
    };
    (depth == 0 && !names.is_empty() && names.iter().all(is_known)).then_some(names)
}

/// The tool a value of [`PYTHON_TOOL_ENV`] names: ty for `ty`, else Pyrefly.
pub fn python_tool_named(chosen: Option<&str>) -> &'static dyn LanguageTool {
    match chosen.map(str::trim) {
        Some(name) if name.eq_ignore_ascii_case(crate::ty::TY) => &*crate::ty::TY_TOOL,
        _ => &*crate::pyrefly::PYREFLY_TOOL,
    }
}

/// Python's tool and why it was chosen, for the layer's note: such as "Pyrefly found too; the repo
/// configures ty (ty.toml)". The note names whose copy it is, its version and its path.
#[derive(Clone)]
pub struct PythonChoice {
    pub tool: &'static dyn LanguageTool,
    pub why: String,
}

/// The settings files and `pyproject.toml` tables that say a repo uses a program.
struct RepoSigns {
    files: &'static [&'static str],
    table: &'static str,
}

const PYREFLY_CONFIG: RepoSigns = RepoSigns {
    files: &["pyrefly.toml", ".pyrefly.toml"],
    table: "tool.pyrefly",
};
const TY_CONFIG: RepoSigns = RepoSigns {
    files: &["ty.toml"],
    table: "tool.ty",
};
const UV_SIGNS: RepoSigns = RepoSigns {
    files: &["uv.lock"],
    table: "tool.uv",
};
const RUFF_SIGNS: RepoSigns = RepoSigns {
    files: &["ruff.toml", ".ruff.toml"],
    table: "tool.ruff",
};

/// Whether a TOML text has the table `name` or one below it, such as `[tool.ruff.lint]`.
fn has_table(text: &str, name: &str) -> bool {
    text.lines().any(|line| {
        let line = line.trim();
        let Some(header) = line.strip_prefix('[') else {
            return false;
        };
        let header = header.trim_start_matches('[');
        let Some(end) = header.find(']') else {
            return false;
        };
        let header: String = header[..end]
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        header == name || header.starts_with(&format!("{name}."))
    })
}

/// The first of the signs found at the repo's top, as it is written: a file's name, or a table of
/// `pyproject.toml`.
fn repo_sign(repo: &Path, signs: &RepoSigns) -> Option<String> {
    if let Some(file) = signs.files.iter().find(|file| repo.join(file).is_file()) {
        return Some(file.to_string());
    }
    let pyproject = std::fs::read_to_string(repo.join("pyproject.toml")).ok()?;
    has_table(&pyproject, signs.table).then(|| format!("[{}] in pyproject.toml", signs.table))
}

/// The sign that the user works in uv's or ruff's toolchain, as the note words it: `uv` or `ruff`
/// on PATH or where its installer puts it (`~/.local/bin`, `~/.cargo/bin`), or the repo's
/// `uv.lock`, `ruff.toml`, `.ruff.toml`, or `[tool.uv]` or `[tool.ruff]` in its `pyproject.toml`.
fn astral_sign(places: &CopyPlaces, repo: Option<&Path>) -> Option<String> {
    let mut folders: Vec<String> = places
        .search_path
        .split(PATH_DELIMITER)
        .map(str::to_string)
        .collect();
    folders.extend(installer_places(places));
    for program in ["uv", "ruff"] {
        if let Some(found) = on_path(program, &folders) {
            return Some(format!("{program} is found at {found}"));
        }
    }
    let repo = repo?;
    for (program, signs) in [("uv", &UV_SIGNS), ("ruff", &RUFF_SIGNS)] {
        if let Some(sign) = repo_sign(repo, signs) {
            return Some(format!("the repo uses {program} ({sign})"));
        }
    }
    None
}

fn pyrefly() -> &'static dyn LanguageTool {
    &*crate::pyrefly::PYREFLY_TOOL
}

fn ty() -> &'static dyn LanguageTool {
    &*crate::ty::TY_TOOL
}

/// Python's tool, in the find order of docs/CODE_GRAPH.md, "Where a language's tool comes from":
/// 1. a setting names it: [`PYTHON_TOOL_ENV`], else the one tool whose path tools.json names;
/// 2. exactly one of the user's own `pyrefly` and `ty` is found, at a version code-graph supports:
///    that one, and nothing is installed;
/// 3. both are: the one the repo's top configures (`pyrefly.toml`, `.pyrefly.toml` or
///    `[tool.pyrefly]`, `ty.toml` or `[tool.ty]`); configuring neither or both, rule 4's choice;
/// 4. neither is: ty when the user works with uv or ruff ([`astral_sign`]), else Pyrefly; the
///    find order then finds code-graph's copy, or names the install.
///
/// `repo` is the repo's top; None reads no repo file. Choosing runs only the version commands.
pub fn choose_python_tool(
    setting: Option<&str>,
    places: &CopyPlaces,
    repo: Option<&Path>,
) -> PythonChoice {
    if let Some(named) = setting.map(str::trim).filter(|n| !n.is_empty()) {
        let tool = python_tool_named(Some(named));
        return PythonChoice {
            tool,
            why: format!("{PYTHON_TOOL_ENV}={named} names it"),
        };
    }
    let paths = tool_paths(&places.state_dir);
    let set_pyrefly = paths.contains_key(crate::pyrefly::PYREFLY);
    let set_ty = paths.contains_key(crate::ty::TY);
    let settings_file = join(&[&places.state_dir, TOOL_PATHS_FILE]);
    if set_pyrefly != set_ty {
        let tool = if set_pyrefly { pyrefly() } else { ty() };
        return PythonChoice {
            tool,
            why: format!("{settings_file} names its path"),
        };
    }
    let named = if set_pyrefly {
        format!(", as {settings_file} names both")
    } else {
        String::new()
    };
    // Here the settings name both or neither; both named, neither is asked for its version.
    let users = |tool: &dyn LanguageTool| match set_pyrefly {
        true => Ok(None),
        false => user_copy(tool.copy(), places),
    };
    let (user_pyrefly, user_ty) = (users(pyrefly()), users(ty()));
    let has_pyrefly = set_pyrefly || matches!(user_pyrefly, Ok(Some(_)));
    let has_ty = set_ty || matches!(user_ty, Ok(Some(_)));
    // Why a tool is not used: a copy that is there and does not run is never "not found".
    let unused = |name: &str, copy: &Result<Option<String>, String>| match copy {
        Err(fails) => fails.clone(),
        Ok(_) => format!("{name} not found"),
    };
    match (has_pyrefly, has_ty) {
        (true, false) => PythonChoice {
            tool: pyrefly(),
            why: unused("ty", &user_ty),
        },
        (false, true) => PythonChoice {
            tool: ty(),
            why: unused("Pyrefly", &user_pyrefly),
        },
        (true, true) => {
            let configured = |signs: &RepoSigns| repo.and_then(|repo| repo_sign(repo, signs));
            match (configured(&PYREFLY_CONFIG), configured(&TY_CONFIG)) {
                (Some(sign), None) => PythonChoice {
                    tool: pyrefly(),
                    why: format!("ty found too{named}; the repo configures Pyrefly ({sign})"),
                },
                (None, Some(sign)) => PythonChoice {
                    tool: ty(),
                    why: format!("Pyrefly found too{named}; the repo configures ty ({sign})"),
                },
                (pyrefly_sign, _) => {
                    let configures = if pyrefly_sign.is_some() {
                        "both"
                    } else {
                        "neither"
                    };
                    let (tool, why) = match astral_sign(places, repo) {
                        Some(sign) => (ty(), sign),
                        None => (pyrefly(), "no uv or ruff found".to_string()),
                    };
                    PythonChoice {
                        tool,
                        why: format!(
                            "both found{named}; the repo configures {configures}, and {why}"
                        ),
                    }
                }
            }
        }
        (false, false) => {
            let mut why = Vec::new();
            let mut absent = Vec::new();
            for (name, copy) in [("Pyrefly", user_pyrefly), ("ty", user_ty)] {
                match copy {
                    Err(fails) => why.push(fails),
                    Ok(_) => absent.push(name),
                }
            }
            let sign = astral_sign(places, repo);
            if sign.is_none() {
                absent.extend(["uv", "ruff"]);
            }
            if let Some((last, others)) = absent.split_last() {
                why.push(if others.is_empty() {
                    format!("no {last} found")
                } else {
                    format!("no {} or {last} found", others.join(", "))
                });
            }
            let tool = if sign.is_some() { ty() } else { pyrefly() };
            why.extend(sign);
            PythonChoice {
                tool,
                why: why.join("; "),
            }
        }
    }
}

/// The files that mark a Python project's top when no `.git` is found above a folder.
const PYTHON_TOP_FILES: [&str; 4] = ["pyproject.toml", "pyrefly.toml", ".pyrefly.toml", "ty.toml"];

/// The repo's top for a folder in it: the nearest folder at or above `from` holding `.git`, else
/// the nearest holding one of [`PYTHON_TOP_FILES`]; None when no folder above holds any. A relative `from` is read from the working folder.
pub fn repo_top(from: &Path) -> Option<PathBuf> {
    let from = if from.is_absolute() {
        from.to_path_buf()
    } else {
        Path::new(&cwd()).join(from)
    };
    let mut configured: Option<&Path> = None;
    for folder in from.ancestors() {
        if folder.join(".git").exists() {
            return Some(folder.to_path_buf());
        }
        if configured.is_none() && PYTHON_TOP_FILES.iter().any(|f| folder.join(f).is_file()) {
            configured = Some(folder);
        }
    }
    configured.map(Path::to_path_buf)
}

/// What one choice depends on: the setting, the places, the repo's top, and the programs found
/// ([`programs_found`]).
type ChoiceKey = (Option<String>, String, Option<PathBuf>, String);

/// The programs a choice reads, as they are now: the first `pyrefly`, `ty`, `uv` and `ruff` on PATH
/// or where their installers put them, code-graph's own copies of Pyrefly and ty, and tools.json,
/// each by its path and modification time. A copy the user installs, removes or replaces later, and
/// one code-graph installs in this process (`tools install`, or `missingTools` then a build),
/// changes it, so the choice is made again; finding them costs file checks, no version command.
fn programs_found(places: &CopyPlaces) -> String {
    let stamp = |file: &str| {
        let modified = std::fs::metadata(file).and_then(|m| m.modified()).ok();
        format!("{file}@{modified:?}")
    };
    let mut folders: Vec<String> = places
        .search_path
        .split(PATH_DELIMITER)
        .map(str::to_string)
        .collect();
    folders.extend(installer_places(places));
    let mut found: Vec<String> = ["pyrefly", "ty", "uv", "ruff"]
        .iter()
        .filter_map(|program| on_path(program, &folders))
        .map(|file| stamp(&file))
        .collect();
    for tool in [pyrefly(), ty()] {
        let name = copy_name(tool.copy());
        let folder = tool_folder(&places.state_dir, name);
        found.push(stamp(&join(&[&folder, "bin", &file_name(name)])));
    }
    found.push(stamp(&join(&[&places.state_dir, TOOL_PATHS_FILE])));
    found.join("\n")
}

/// The files at the repo's top a choice reads ([`repo_sign`]), each by its path and modification
/// time: one added, removed or changed later in a long-running process changes the choice.
fn repo_files_found(top: Option<&Path>) -> String {
    let Some(top) = top else {
        return String::new();
    };
    let files = [&PYREFLY_CONFIG, &TY_CONFIG, &UV_SIGNS, &RUFF_SIGNS]
        .iter()
        .flat_map(|signs| signs.files.iter())
        .chain(std::iter::once(&"pyproject.toml"));
    files
        .map(|name| {
            let file = top.join(name);
            let modified = std::fs::metadata(&file).and_then(|m| m.modified()).ok();
            format!("{}@{modified:?}", file.display())
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The choices made in this process, so the version commands and the uv and ruff search run once
/// per repo, places and programs found, however often Python's tool is asked for.
static CHOICES: LazyLock<Mutex<HashMap<ChoiceKey, PythonChoice>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Python's tool for a repo, as [`PYTHON_TOOL_ENV`] and the machine's places choose it, once per
/// process for each setting, places, repo and programs found ([`programs_found`]). `repo` is any folder in the repo, None the working
/// folder; its top ([`repo_top`]) is the repo read, or the folder given when none is found above.
pub fn python_tool_in(places: &CopyPlaces, repo: Option<&Path>) -> PythonChoice {
    let setting = places.env.get(PYTHON_TOOL_ENV).map(str::to_string);
    let top = match repo {
        Some(repo) => repo_top(repo).or_else(|| Some(repo.to_path_buf())),
        None => repo_top(Path::new(".")),
    };
    let key: ChoiceKey = (
        setting.clone(),
        serde_json::to_string(places).unwrap_or_default(),
        top.clone(),
        format!(
            "{}\n{}",
            programs_found(places),
            repo_files_found(top.as_deref())
        ),
    );
    if let Some(choice) = CHOICES.lock().ok().and_then(|c| c.get(&key).cloned()) {
        return choice;
    }
    let choice = choose_python_tool(setting.as_deref(), places, top.as_deref());
    // A tool whose build was stopped did not say its version, so the choice is not one to keep.
    if !stopped()
        && let Ok(mut choices) = CHOICES.lock()
    {
        choices.insert(key, choice.clone());
    }
    choice
}

/// The environment variable that chooses Python's modules: a comma list of module names, or
/// `none`. Each tool's default set runs when it is unset; it serves measuring each module on each
/// tool (docs/RUST_MIGRATION.md, "Step 7: each tool's gaps" and "Step 8: each tool's own modules").
pub const PYTHON_MODULES_ENV: &str = "CODE_GRAPH_PYTHON_MODULES";

/// The tool Python's modules run on: each tool has modules of its own, for its own gaps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PythonTool {
    Pyrefly,
    Ty,
}

/// Which of Python's modules run on the tool's answers. A module that is off leaves the tool's own
/// answers as they are.
///
/// Every tool's: the pytest fixtures (pytest_fixtures.rs), the values a name holds
/// (python_values.rs), the constructions (python_init.rs), and the classes inferred where the tool
/// gives none: a call's return (`returns`) and an attribute of an instance (`attributes`), both
/// asked by the values module (python_infer.rs). Pyrefly's own: a class its module
/// binds again (`rebound`) and a name imported under an alias (`aliases`). ty's own: code after
/// `assert obj.flag` (`asserts`), the value an unannotated `@contextmanager` yields
/// (`contextmanager`) and a submodule reached as an attribute (`submodules`); see python_own.rs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PythonModules {
    pub fixtures: bool,
    pub values: bool,
    pub construction: bool,
    pub returns: bool,
    pub attributes: bool,
    pub rebound: bool,
    pub aliases: bool,
    pub asserts: bool,
    pub contextmanager: bool,
    pub submodules: bool,
}

/// Each module's name, and the tool it is built for; None for every tool's.
const MODULE_NAMES: [(&str, Option<PythonTool>); 10] = [
    ("fixtures", None),
    ("values", None),
    ("construction", None),
    ("returns", None),
    ("attributes", None),
    ("rebound", Some(PythonTool::Pyrefly)),
    ("aliases", Some(PythonTool::Pyrefly)),
    ("asserts", Some(PythonTool::Ty)),
    ("contextmanager", Some(PythonTool::Ty)),
    ("submodules", Some(PythonTool::Ty)),
];

impl PythonModules {
    pub const NONE: PythonModules = PythonModules {
        fixtures: false,
        values: false,
        construction: false,
        returns: false,
        attributes: false,
        rebound: false,
        aliases: false,
        asserts: false,
        contextmanager: false,
        submodules: false,
    };

    fn flag(&mut self, name: &str) -> &mut bool {
        match name {
            "fixtures" => &mut self.fixtures,
            "values" => &mut self.values,
            "construction" => &mut self.construction,
            "returns" => &mut self.returns,
            "attributes" => &mut self.attributes,
            "rebound" => &mut self.rebound,
            "aliases" => &mut self.aliases,
            "asserts" => &mut self.asserts,
            "contextmanager" => &mut self.contextmanager,
            _ => &mut self.submodules,
        }
    }

    /// Every module built for a tool: the tool's default set.
    pub fn all_of(tool: PythonTool) -> PythonModules {
        let mut on = PythonModules::NONE;
        for (name, of) in MODULE_NAMES {
            if of.is_none_or(|t| t == tool) {
                *on.flag(name) = true;
            }
        }
        on
    }

    /// The modules a value of [`PYTHON_MODULES_ENV`] turns on for a tool: its default set when it
    /// is unset or blank. A module built for the other tool is refused.
    pub fn named(chosen: Option<&str>, tool: PythonTool) -> Result<PythonModules, String> {
        let Some(chosen) = chosen.map(str::trim).filter(|c| !c.is_empty()) else {
            return Ok(PythonModules::all_of(tool));
        };
        if chosen.eq_ignore_ascii_case("none") {
            return Ok(PythonModules::NONE);
        }
        let names: Vec<&str> = MODULE_NAMES
            .iter()
            .filter(|(_, of)| of.is_none_or(|t| t == tool))
            .map(|(n, _)| *n)
            .collect();
        let mut on = PythonModules::NONE;
        for name in chosen.split(',').map(str::trim) {
            let lower = name.to_ascii_lowercase();
            if !names.contains(&lower.as_str()) {
                let other = MODULE_NAMES
                    .iter()
                    .any(|(n, of)| *n == lower && of.is_some_and(|t| t != tool));
                let why = if other {
                    format!("'{name}' is a module of the other Python tool, not of {tool:?}")
                } else {
                    format!("got '{name}'")
                };
                return Err(format!(
                    "{PYTHON_MODULES_ENV} must be a comma list of {}, or none, for {tool:?}; {why} in '{chosen}'",
                    names.join(", ")
                ));
            }
            *on.flag(&lower) = true;
        }
        Ok(on)
    }

    /// The modules [`PYTHON_MODULES_ENV`] of `env` turns on for a tool.
    pub fn chosen(tool: PythonTool, env: &ProcessEnv) -> Result<PythonModules, String> {
        PythonModules::named(env.get(PYTHON_MODULES_ENV), tool)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use PythonTool::{Pyrefly, Ty};

    fn on(names: &[&str]) -> PythonModules {
        let mut m = PythonModules::NONE;
        for n in names {
            *m.flag(n) = true;
        }
        m
    }

    #[test]
    fn unset_or_blank_turns_on_each_tools_own_default_set() {
        let pyrefly = on(&[
            "fixtures",
            "values",
            "construction",
            "returns",
            "attributes",
            "rebound",
            "aliases",
        ]);
        let ty = on(&[
            "fixtures",
            "values",
            "construction",
            "returns",
            "attributes",
            "asserts",
            "contextmanager",
            "submodules",
        ]);
        assert_eq!(PythonModules::named(None, Pyrefly), Ok(pyrefly));
        assert_eq!(PythonModules::named(Some("  "), Pyrefly), Ok(pyrefly));
        assert_eq!(PythonModules::named(None, Ty), Ok(ty));
        assert_eq!(PythonModules::all_of(Ty), ty);
    }

    #[test]
    fn none_turns_every_module_off() {
        assert_eq!(
            PythonModules::named(Some("none"), Pyrefly),
            Ok(PythonModules::NONE)
        );
        assert_eq!(
            PythonModules::named(Some(" NONE "), Ty),
            Ok(PythonModules::NONE)
        );
    }

    #[test]
    fn each_name_turns_exactly_its_module_on() {
        for tool in [Pyrefly, Ty] {
            for name in [
                "fixtures",
                "values",
                "construction",
                "returns",
                "attributes",
            ] {
                assert_eq!(PythonModules::named(Some(name), tool), Ok(on(&[name])));
            }
        }
        for name in ["rebound", "aliases"] {
            assert_eq!(PythonModules::named(Some(name), Pyrefly), Ok(on(&[name])));
        }
        for name in ["asserts", "contextmanager", "submodules"] {
            assert_eq!(PythonModules::named(Some(name), Ty), Ok(on(&[name])));
        }
        assert_eq!(
            PythonModules::named(Some("values, construction"), Pyrefly),
            Ok(on(&["values", "construction"]))
        );
        assert_eq!(
            PythonModules::named(
                Some("construction,values,fixtures,returns,attributes,rebound,aliases"),
                Pyrefly
            ),
            Ok(PythonModules::all_of(Pyrefly))
        );
    }

    #[test]
    fn an_unknown_name_is_refused_with_the_names_it_takes() {
        let err = PythonModules::named(Some("fixtures,decorators"), Pyrefly).unwrap_err();
        assert!(err.contains("got 'decorators'"), "{err}");
        assert!(
            err.contains(
                "fixtures, values, construction, returns, attributes, rebound, aliases, or none"
            ),
            "{err}"
        );
        assert!(PythonModules::named(Some("fixtures,"), Ty).is_err());
    }

    #[test]
    fn a_module_of_the_other_tool_is_refused() {
        let err = PythonModules::named(Some("asserts"), Pyrefly).unwrap_err();
        assert!(
            err.contains("'asserts' is a module of the other Python tool"),
            "{err}"
        );
        let err = PythonModules::named(Some("fixtures,rebound"), Ty).unwrap_err();
        assert!(err.contains("not of Ty"), "{err}");
    }
}

#[cfg(all(test, unix))]
mod choice_tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    /// A machine of its own: an empty PATH folder, a state folder, a home and a repo.
    struct Machine {
        root: PathBuf,
    }

    impl Machine {
        fn new() -> Machine {
            let root = std::env::temp_dir().join(format!(
                "code-graph-python-choice-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::SeqCst)
            ));
            let _ = std::fs::remove_dir_all(&root);
            for folder in ["bin", "state", "home", "repo"] {
                std::fs::create_dir_all(root.join(folder)).unwrap();
            }
            Machine { root }
        }

        fn at(&self, folder: &str) -> PathBuf {
            self.root.join(folder)
        }

        fn places(&self) -> CopyPlaces {
            CopyPlaces {
                search_path: self.at("bin").to_string_lossy().into_owned(),
                state_dir: self.at("state").to_string_lossy().into_owned(),
                home: Some(self.at("home").to_string_lossy().into_owned()),
                ..CopyPlaces::default()
            }
        }

        /// A fake program in a folder of the machine that prints `report` for its version.
        fn program(&self, folder: &str, program: &str, report: &str) -> String {
            use std::os::unix::fs::PermissionsExt;
            let dir = self.at(folder);
            std::fs::create_dir_all(&dir).unwrap();
            let file = dir.join(program);
            std::fs::write(&file, format!("#!/bin/sh\necho '{report}'\n")).unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            file.to_string_lossy().into_owned()
        }

        fn repo_file(&self, name: &str, text: &str) {
            std::fs::write(self.at("repo").join(name), text).unwrap();
        }

        fn choose(&self) -> PythonChoice {
            choose_python_tool(None, &self.places(), Some(&self.at("repo")))
        }
    }

    impl Drop for Machine {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn chosen(choice: &PythonChoice) -> (&str, &str) {
        (choice.tool.name(), choice.why.as_str())
    }

    #[test]
    fn the_variable_names_the_tool_whatever_is_found() {
        let m = Machine::new();
        m.program("bin", "pyrefly", "pyrefly 1.5.3");
        let choice = choose_python_tool(Some(" ty "), &m.places(), Some(&m.at("repo")));
        assert_eq!(
            chosen(&choice),
            ("ty", "CODE_GRAPH_PYTHON_TOOL=ty names it")
        );
        let choice = choose_python_tool(Some("pyrefly"), &m.places(), None);
        assert_eq!(choice.tool.name(), "Pyrefly");
    }

    #[test]
    fn a_path_in_tools_json_names_the_tool() {
        let m = Machine::new();
        m.program("bin", "pyrefly", "pyrefly 1.5.3");
        let ty = m.program("elsewhere", "ty", "ty 1.5.0");
        std::fs::write(
            m.at("state").join(TOOL_PATHS_FILE),
            format!(r#"{{"paths":{{"ty":"{ty}"}}}}"#),
        )
        .unwrap();
        let choice = m.choose();
        assert_eq!(choice.tool.name(), "ty");
        assert!(
            choice.why.ends_with("tools.json names its path"),
            "{}",
            choice.why
        );
    }

    #[test]
    fn only_the_users_pyrefly_is_used_and_nothing_installed() {
        let m = Machine::new();
        m.program("bin", "pyrefly", "pyrefly 1.5.3");
        m.program("bin", "uv", "uv 0.9.0");
        assert_eq!(chosen(&m.choose()), ("Pyrefly", "ty not found"));
    }

    #[test]
    fn only_the_users_ty_is_used_and_nothing_installed() {
        let m = Machine::new();
        m.program("bin", "ty", "ty 1.5.0 (0942e1bcb 2026-12-17)");
        assert_eq!(chosen(&m.choose()), ("ty", "Pyrefly not found"));
    }

    fn both() -> Machine {
        let m = Machine::new();
        m.program("bin", "pyrefly", "pyrefly 1.5.3");
        m.program("bin", "ty", "ty 1.5.0");
        m
    }

    #[test]
    fn with_both_the_repo_configuring_pyrefly_chooses_pyrefly() {
        let m = both();
        m.repo_file("pyrefly.toml", "");
        assert_eq!(
            chosen(&m.choose()),
            (
                "Pyrefly",
                "ty found too; the repo configures Pyrefly (pyrefly.toml)"
            )
        );
        let m = both();
        m.repo_file("uv.lock", "");
        m.repo_file(".pyrefly.toml", "");
        assert_eq!(
            chosen(&m.choose()),
            (
                "Pyrefly",
                "ty found too; the repo configures Pyrefly (.pyrefly.toml)"
            )
        );
        let m = both();
        m.repo_file(
            "pyproject.toml",
            "[project]\nname = \"a\"\n\n[tool.pyrefly]\n",
        );
        assert_eq!(
            m.choose().why,
            "ty found too; the repo configures Pyrefly ([tool.pyrefly] in pyproject.toml)"
        );
    }

    #[test]
    fn with_both_the_repo_configuring_ty_chooses_ty() {
        let m = both();
        m.repo_file("ty.toml", "");
        assert_eq!(
            chosen(&m.choose()),
            ("ty", "Pyrefly found too; the repo configures ty (ty.toml)")
        );
        let m = both();
        m.repo_file("pyproject.toml", "[tool.ty.rules]\nx = \"ignore\"\n");
        assert_eq!(m.choose().tool.name(), "ty");
    }

    #[test]
    fn with_both_and_no_config_the_install_rule_chooses() {
        let m = both();
        assert_eq!(
            chosen(&m.choose()),
            (
                "Pyrefly",
                "both found; the repo configures neither, and no uv or ruff found"
            )
        );
        let m = both();
        m.repo_file("uv.lock", "");
        assert_eq!(
            chosen(&m.choose()),
            (
                "ty",
                "both found; the repo configures neither, and the repo uses uv (uv.lock)"
            )
        );
    }

    #[test]
    fn with_both_and_both_configured_the_install_rule_chooses() {
        let m = both();
        m.repo_file("pyrefly.toml", "");
        m.repo_file("ty.toml", "");
        let choice = m.choose();
        assert_eq!(choice.tool.name(), "Pyrefly");
        assert!(
            choice
                .why
                .contains("the repo configures both, and no uv or ruff found"),
            "{}",
            choice.why
        );
        m.program("bin", "ruff", "ruff 0.14.0");
        assert_eq!(m.choose().tool.name(), "ty");
    }

    #[test]
    fn with_neither_uv_on_path_installs_ty() {
        let m = Machine::new();
        let uv = m.program("bin", "uv", "uv 0.9.0");
        assert_eq!(
            chosen(&m.choose()),
            (
                "ty",
                format!("no Pyrefly or ty found; uv is found at {uv}").as_str()
            )
        );
    }

    #[test]
    fn with_neither_ruff_where_its_installer_puts_it_installs_ty() {
        let m = Machine::new();
        let ruff = m.program("home/.local/bin", "ruff", "ruff 0.14.0");
        assert_eq!(
            chosen(&m.choose()),
            (
                "ty",
                format!("no Pyrefly or ty found; ruff is found at {ruff}").as_str()
            )
        );
        let m = Machine::new();
        m.program("home/.cargo/bin", "uv", "uv 0.9.0");
        assert_eq!(m.choose().tool.name(), "ty");
    }

    #[test]
    fn with_neither_each_repo_sign_of_uv_or_ruff_installs_ty() {
        for (file, text, sign) in [
            ("uv.lock", "", "the repo uses uv (uv.lock)"),
            ("ruff.toml", "", "the repo uses ruff (ruff.toml)"),
            (".ruff.toml", "", "the repo uses ruff (.ruff.toml)"),
            (
                "pyproject.toml",
                "[tool.uv]\ndev-dependencies = []\n",
                "the repo uses uv ([tool.uv] in pyproject.toml)",
            ),
            (
                "pyproject.toml",
                "[tool.ruff.lint]\nselect = [\"E\"]\n",
                "the repo uses ruff ([tool.ruff] in pyproject.toml)",
            ),
        ] {
            let m = Machine::new();
            m.repo_file(file, text);
            assert_eq!(
                chosen(&m.choose()),
                ("ty", format!("no Pyrefly or ty found; {sign}").as_str())
            );
        }
    }

    #[test]
    fn with_neither_and_nothing_found_installs_pyrefly() {
        let m = Machine::new();
        m.repo_file(
            "pyproject.toml",
            "[project]\nname = \"uv-ruff\"\n# [tool.uv]\n",
        );
        assert_eq!(
            chosen(&m.choose()),
            ("Pyrefly", "no Pyrefly, ty, uv or ruff found")
        );
        // No repo read: the repo's signs count for nothing.
        let m = Machine::new();
        m.repo_file("uv.lock", "");
        let choice = choose_python_tool(None, &m.places(), None);
        assert_eq!(choice.tool.name(), "Pyrefly");
    }

    #[test]
    fn a_user_copy_below_the_lowest_version_counts_as_not_found() {
        let m = Machine::new();
        m.program("bin", "pyrefly", "pyrefly 0.44.1");
        m.program("bin", "ty", "ty 1.5.0");
        assert_eq!(chosen(&m.choose()), ("ty", "Pyrefly not found"));
        let m = Machine::new();
        m.program("bin", "ty", "ty 1.4.0");
        assert_eq!(
            chosen(&m.choose()),
            ("Pyrefly", "no Pyrefly, ty, uv or ruff found")
        );
    }

    #[test]
    fn a_user_copy_that_cannot_start_is_named_with_why_and_never_as_not_found() {
        let m = Machine::new();
        // Run by a folder, which no system permits.
        let broken = |program: &str| {
            let file = m.program("bin", program, "");
            std::fs::write(&file, "#!/\n").unwrap();
            format!(
                "the `{program}` at {file} does not run (EACCES: permission denied, posix_spawn '{file}')"
            )
        };
        let pyrefly = broken("pyrefly");
        m.program("bin", "ty", "ty 1.5.0");
        assert_eq!(chosen(&m.choose()), ("ty", pyrefly.as_str()));
        std::fs::remove_file(m.at("bin").join("ty")).unwrap();
        let why = format!("{pyrefly}; no ty, uv or ruff found");
        assert_eq!(chosen(&m.choose()), ("Pyrefly", why.as_str()));
        let ty = broken("ty");
        let why = format!("{pyrefly}; {ty}; no uv or ruff found");
        assert_eq!(chosen(&m.choose()), ("Pyrefly", why.as_str()));
        m.program("bin", "uv", "uv 1.0.0");
        let choice = m.choose();
        assert_eq!(choice.tool.name(), "ty");
        assert!(
            choice.why.starts_with(&format!("{pyrefly}; {ty}; ")) && !choice.why.contains("found;"),
            "{}",
            choice.why
        );
        m.program("bin", "pyrefly", "pyrefly 1.5.3");
        assert_eq!(chosen(&m.choose()), ("Pyrefly", ty.as_str()));
    }

    #[test]
    fn the_users_own_copies_are_found_where_their_installers_put_them() {
        let m = Machine::new();
        m.program("home/.local/bin", "pyrefly", "pyrefly 1.5.3");
        assert_eq!(chosen(&m.choose()), ("Pyrefly", "ty not found"));
        let m = Machine::new();
        m.program("home/.cargo/bin", "ty", "ty 1.5.0");
        assert_eq!(chosen(&m.choose()), ("ty", "Pyrefly not found"));
        // Without a home, only PATH is searched.
        let m = Machine::new();
        m.program("home/.local/bin", "ty", "ty 1.5.0");
        let places = CopyPlaces {
            home: None,
            ..m.places()
        };
        let choice = choose_python_tool(None, &places, Some(&m.at("repo")));
        assert_eq!(choice.tool.name(), "Pyrefly");
    }

    #[test]
    fn the_repo_top_is_found_from_a_subfolder() {
        let m = Machine::new();
        let sub = m.at("repo").join("pkg").join("inner");
        std::fs::create_dir_all(&sub).unwrap();
        // With no `.git`, the nearest folder with a Python config file is the top.
        m.repo_file("pyproject.toml", "[tool.ty]\n");
        assert_eq!(repo_top(&sub), Some(m.at("repo")));
        // A `.git` above wins over a config file below it.
        std::fs::create_dir_all(m.at("repo").join(".git")).unwrap();
        std::fs::write(m.at("repo").join("pkg").join("ty.toml"), "").unwrap();
        assert_eq!(repo_top(&sub), Some(m.at("repo")));
        assert_eq!(repo_top(&m.at("repo")), Some(m.at("repo")));
    }

    #[test]
    fn run_from_a_subfolder_the_choice_reads_the_tops_config() {
        for (file, text, tool) in [
            ("pyrefly.toml", "", "Pyrefly"),
            (".pyrefly.toml", "", "Pyrefly"),
            ("ty.toml", "", "ty"),
            ("pyproject.toml", "[tool.ty]\n", "ty"),
            ("pyproject.toml", "[tool.pyrefly]\n", "Pyrefly"),
        ] {
            let m = Machine::new();
            m.program("bin", "pyrefly", "pyrefly 1.5.3");
            m.program("bin", "ty", "ty 1.5.0");
            std::fs::create_dir_all(m.at("repo").join(".git")).unwrap();
            m.repo_file(file, text);
            let sub = m.at("repo").join("src").join("pkg");
            std::fs::create_dir_all(&sub).unwrap();
            let choice = python_tool_in(&m.places(), Some(&sub));
            assert_eq!(choice.tool.name(), tool, "{file}: {}", choice.why);
            assert!(choice.why.contains("the repo configures"), "{}", choice.why);
        }
    }

    #[test]
    fn the_choice_runs_once_per_process_for_a_repo_and_places() {
        use std::os::unix::fs::PermissionsExt;
        let m = Machine::new();
        let runs = m.at("runs");
        for program in ["pyrefly", "ty", "uv"] {
            let file = m.at("bin").join(program);
            std::fs::write(
                &file,
                format!(
                    "#!/bin/sh\necho {program} >> '{}'\necho '{program} 0.0.1'\n",
                    runs.display()
                ),
            )
            .unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let first = python_tool_in(&m.places(), Some(&m.at("repo")));
        let ran = std::fs::read_to_string(&runs).unwrap();
        for _ in 0..3 {
            let again = python_tool_in(&m.places(), Some(&m.at("repo")));
            assert_eq!((again.tool.name(), again.why.as_str()), chosen(&first));
        }
        assert_eq!(std::fs::read_to_string(&runs).unwrap(), ran);
        assert!(ran.contains("pyrefly") && ran.contains("ty"), "{ran}");
    }

    #[test]
    fn a_choice_made_while_its_build_is_stopped_is_not_kept() {
        use crate::running::ToolRun;
        let m = Machine::new();
        m.program("bin", "ty", "ty 1.5.0");
        let choice = || python_tool_in(&m.places(), Some(&m.at("repo")));
        let run = std::sync::Arc::new(ToolRun::default());
        run.stop();
        // No program starts, so none says its version.
        assert_eq!(run.within(choice).tool.name(), "Pyrefly");
        assert_eq!(choice().tool.name(), "ty");
    }

    #[test]
    fn a_copy_code_graph_installs_in_the_process_makes_the_choice_again() {
        let m = Machine::new();
        let first = python_tool_in(&m.places(), Some(&m.at("repo")));
        assert_eq!(first.tool.name(), "Pyrefly", "{}", first.why);
        // A repo file read by the choice makes it again too.
        m.repo_file("uv.lock", "");
        let after = python_tool_in(&m.places(), Some(&m.at("repo")));
        assert_eq!(chosen(&after), chosen(&m.choose()));
        assert_ne!(chosen(&after), chosen(&first));
        // Pyrefly's copy, where `tools install` puts it: the next choice is made again.
        let state = m.places().state_dir;
        let folder = tool_folder(&state, "pyrefly");
        m.program(&format!("{folder}/bin"), "pyrefly", "pyrefly 1.5.3");
        let again = python_tool_in(&m.places(), Some(&m.at("repo")));
        assert_eq!(again.tool.name(), "ty", "{}", again.why);
    }

    #[test]
    fn a_copy_the_user_installs_later_is_seen_by_the_next_choice() {
        let m = Machine::new();
        let first = python_tool_in(&m.places(), Some(&m.at("repo")));
        assert_eq!(first.tool.name(), "Pyrefly", "{}", first.why);
        // ty installed where its installer puts it.
        m.program("home/.local/bin", "ty", "ty 1.5.0");
        let after = python_tool_in(&m.places(), Some(&m.at("repo")));
        assert_eq!(chosen(&after), ("ty", "Pyrefly not found"));
        // Removed again: the next choice no longer finds it.
        std::fs::remove_file(m.at("home/.local/bin/ty")).unwrap();
        let gone = python_tool_in(&m.places(), Some(&m.at("repo")));
        assert_eq!(chosen(&gone), chosen(&first));
    }

    #[test]
    fn a_config_file_added_at_the_repo_top_makes_the_choice_again() {
        for file in [
            "ty.toml",
            "uv.lock",
            "ruff.toml",
            ".ruff.toml",
            "pyproject.toml",
        ] {
            let m = Machine::new();
            m.program("home/.local/bin", "pyrefly", "pyrefly 1.5.3");
            m.program("home/.local/bin", "ty", "ty 1.5.0");
            let first = python_tool_in(&m.places(), Some(&m.at("repo")));
            let text = if file == "pyproject.toml" {
                "[tool.ty]\n"
            } else {
                ""
            };
            m.repo_file(file, text);
            let after = python_tool_in(&m.places(), Some(&m.at("repo")));
            assert_eq!(after.why, m.choose().why, "{file}");
            assert_ne!(after.why, first.why, "{file}");
        }
    }
}
