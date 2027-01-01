//! Type-based resolution for Python on Pyrefly (docs/RUST_MIGRATION.md, "Step 3: the build, by
//! type"): Pyrefly's batch export, `pyrefly check --report-pysa`, is Python's type-based source.
//! The user's own `pyrefly` is found by the find order, at 1.5 or later, else code-graph installs its
//! pinned 1.5.3 from PyPI, when Python's tool rule chooses Pyrefly (python_types.rs); it is run on a
//! scratch copy of the commit's tracked `.py` files and the settings files Pyrefly reads above them
//! ([`CONFIG_FILES`]); it runs no code of the repo and downloads nothing. Its Pysa report (format
//! version 1) holds, per module, the call graph of each function: each call site, keyed by the place
//! of the call expression, with the functions it may call.
//!
//! Each call the built-in parser found is matched to its site, the one whose callee name is written
//! at the call's position and whose argument list ends where the site ends, and answered:
//! - resolved, to each target in the repo, `call_targets` of kind `Function` or `Overrides` and the
//!   `__init__` and `__new__` of a construction (`init_targets`, `new_targets`), as the one node of
//!   the graph of its name, in its file, the innermost whose lines hold its definition's name; a
//!   construction of a class of the repo reaches the class first, as the parser's `instantiates`
//!   names it, whoever writes the `__init__` it runs: the class, one above it, Python or a dataclass;
//! - external, when every target is outside the repo: the standard library or an installed package;
//! - unresolved, otherwise, with the reason Pyrefly's facts at the call give ([`reason_of`]).
//!
//! A call of a method Pyrefly marks `Overrides`, a method a subclass may override, also gets a may
//! edge, rule `override`, to each override in the repo of a class at or below the receiver's class.
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use crate::contract::{
    AccessAnswer, Answered, BuiltWith, FoundCopy, LanguageTool, MayEdgeGroup, Opened, OpenedTool,
    ProgramCopy, ReleaseArchive, ReleaseAsset, ToolAnswer, ToolCall, ToolCopy, ToolInput, ToolNode,
    ToolRelease, ToolSink, UnresolvedReason,
};
use crate::environment::ProcessEnv;
use crate::go::folders_of;
use crate::kit::{CopyPlaces, at_least, join, version_numbers};
use crate::lsp::{HERE, PathStyle};
use crate::python_env::{
    Environment, NO_ENVIRONMENT, Packages, PyreflySettings, ask_packages, environment_of,
    lends_settings, pyproject_has_tool, pyproject_stub_path, pyright_stub_path,
};
use crate::python_ignored::lay_out;
use crate::python_init::Constructions;
use crate::python_scripts::answer_with_scripts;
use crate::python_types::{Nodes, PythonModules, PythonTool, PythonTypes, RunAgain, named_types};
use crate::running::output_of;
use crate::scratch::{ScratchPlace, plain};
use crate::spawn::{absolute, command_in, command_in_own_folder, spawn_failure};

/// The program: the user's own `pyrefly`, else code-graph's copy.
pub const PYREFLY: &str = "pyrefly";

/// The lowest Pyrefly code-graph supports: the first whose Pysa report it was written against.
pub const LOWEST_PYREFLY: &str = "1.5";

/// The Pyrefly code-graph installs.
pub const PYREFLY_RELEASE: &str = "1.5.3";

/// The Pysa report's format version this adapter reads.
pub const PYSA_FORMAT_VERSION: u64 = 1;

/// The settings each `pyrefly check` run is given: Pyrefly skips the body of a def with no
/// annotation unless told to check it, and most tests have none; and with no settings file it
/// infers no return type, so a value an unannotated def returns would be `Unknown`.
pub const CHECK_SETTINGS: [&str; 2] = [
    "--check-unannotated-defs=true",
    "--infer-return-types=checked",
];

/// mypy's settings file, which Pyrefly takes settings from when it has none of its own.
pub(crate) const MYPY_SETTINGS: &str = "mypy.ini";

/// pyright's settings file, which Pyrefly takes settings from when it has none of its own.
pub(crate) const PYRIGHT_SETTINGS: &str = "pyrightconfig.json";

/// The settings files Pyrefly reads beside the code, in the order it prefers them in one folder: its
/// own, a `pyproject.toml` being one by its `[tool.pyrefly]` table; then mypy's and pyright's, before
/// their tables in a `pyproject.toml`. Which folder's it reads is in [`settings_above`].
pub const CONFIG_FILES: [&str; 5] = [
    "pyrefly.toml",
    ".pyrefly.toml",
    PROJECT_MARKER,
    MYPY_SETTINGS,
    PYRIGHT_SETTINGS,
];

/// The settings file that marks the root of a repo with none there, empty.
pub(crate) const PROJECT_MARKER: &str = "pyproject.toml";

/// The table of a `pyproject.toml` that holds no settings of Pyrefly's, its head left open, by which
/// Pyrefly, with no settings file of its own, takes the file's folder for the project's root before
/// one a plain `pyproject.toml` marks.
const ROOT_TABLE: &str = "[tool.ruff";

/// The tools whose tables in a `pyproject.toml` Pyrefly takes settings from: its own, and with none,
/// mypy's or pyright's, basedpyright's among them.
const SETTINGS_TOOLS: [&str; 3] = ["pyrefly", "mypy", "pyright"];

/// The tools whose table in a `pyproject.toml` makes Pyrefly, with no settings file of its own, take
/// the file's folder for the project's root before a nearer one that has none.
const ROOT_TOOLS: [&str; 3] = ["mypy", "pyright", "ruff"];

/// The end of the name a folder's own `pyrefly.toml` or `.pyrefly.toml` has in the scratch copy once
/// another one of its name extends it.
const OWN_SETTINGS: &str = ".own.toml";

/// What Pyrefly says, told to be verbose, when it cannot read the settings of mypy's or pyright's it
/// would take: it checked the code under them without them.
const NOT_TAKEN: &str = "Failed to migrate nearby mypy/pyright config";

/// The method a construction runs on the new object.
const INIT: &str = "__init__";

/// The rule a may edge to an override of a called method is made by.
pub const OVERRIDE_RULE: &str = "override";

/// The tag of the call Pysa adds for a decorator applied to the def or class below it.
const DECORATOR_TAG: &str = "artificial-call|for-decorated-target";

/// The kinds of error Pyrefly reports at a callee that names nothing: a name never bound, or an
/// attribute a known type does not have.
const NO_DECLARATION_ERRORS: [&str; 2] = ["unknown-name", "missing-attribute"];

/// Whether a `pyrefly --version` report, such as `pyrefly 1.5.3`, is a Pyrefly code-graph supports.
pub fn supported_pyrefly(report: &str) -> bool {
    let mut words = report.split_whitespace();
    while let Some(word) = words.next() {
        if word != PYREFLY {
            continue;
        }
        if let Some(version) = words
            .next()
            .filter(|v| v.starts_with(|c: char| c.is_ascii_digit()))
        {
            return at_least(&version_numbers(version), &version_numbers(LOWEST_PYREFLY));
        }
    }
    false
}

/// Whether the commit's file at `path` is one Pyrefly reads beside the code: a settings file.
pub fn reads_file(path: &str) -> bool {
    CONFIG_FILES.contains(&name_of(path))
}

/// The name of the file at `path`.
pub(crate) fn name_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// A file's text, by character: where each character starts in UTF-16 units and where each line
/// starts, to place Pysa's line and UTF-8 byte columns and the graph's UTF-16 positions alike.
struct Text {
    chars: Vec<char>,
    units: Vec<u32>,
    lines: Vec<usize>,
}

impl Text {
    fn new(text: &str) -> Text {
        let chars: Vec<char> = text.chars().collect();
        let mut units = Vec::with_capacity(chars.len() + 1);
        let mut lines = vec![0];
        let mut at = 0u32;
        for (i, c) in chars.iter().enumerate() {
            units.push(at);
            at += c.len_utf16() as u32;
            if *c == '\n' {
                lines.push(i + 1);
            }
        }
        units.push(at);
        Text {
            chars,
            units,
            lines,
        }
    }

    /// The character at a 1-based line and 1-based UTF-8 byte column.
    fn at(&self, line: u32, column: u32) -> Option<usize> {
        let start = *self.lines.get((line as usize).checked_sub(1)?)?;
        let mut bytes = column.checked_sub(1)? as usize;
        let mut i = start;
        while bytes > 0 {
            let c = self.chars.get(i)?;
            bytes = bytes.saturating_sub(c.len_utf8());
            i += 1;
        }
        Some(i)
    }

    /// The character at a UTF-16 position.
    fn of_unit(&self, pos: u32) -> Option<usize> {
        self.units.binary_search(&pos).ok()
    }

    /// The character after what the attribute that starts at `name` is read on, `app` in `app . name`.
    fn object_end(&self, name: usize) -> Option<usize> {
        let before = |at: usize| {
            let blank = |c: &&char| c.is_whitespace() || **c == '\\';
            at - self.chars[..at].iter().rev().take_while(blank).count()
        };
        let dot = before(name).checked_sub(1)?;
        (self.chars[dot] == '.').then(|| before(dot))
    }

    /// The character after the identifier written at `from`. The graph names a call of a name
    /// imported under an alias by the name imported, `from m import f as g` then `g()` is a call of
    /// `f`, while Pyrefly's report places the call by the name written, `g`.
    fn name_end(&self, from: usize) -> usize {
        let mut i = from;
        while self
            .chars
            .get(i)
            .is_some_and(|c| *c == '_' || c.is_alphanumeric())
        {
            i += 1;
        }
        i
    }

    /// The character after the argument list that follows `from`, past spaces and comments: the
    /// end of a call written with its arguments there; None when no `(` follows.
    fn arguments_end(&self, from: usize) -> Option<usize> {
        let c = &self.chars;
        let mut i = from;
        loop {
            match c.get(i)? {
                ' ' | '\t' | '\r' | '\n' | '\x0c' => i += 1,
                '\\' if c.get(i + 1) == Some(&'\n') => i += 2,
                '#' => {
                    while c.get(i).is_some_and(|x| *x != '\n') {
                        i += 1;
                    }
                }
                '(' => break,
                _ => return None,
            }
        }
        let mut depth = 0usize;
        while i < c.len() {
            match c[i] {
                '(' | '[' | '{' => depth += 1,
                ')' | ']' | '}' => {
                    depth = depth.checked_sub(1)?;
                    if depth == 0 {
                        return Some(i + 1);
                    }
                }
                '#' => {
                    while c.get(i + 1).is_some_and(|x| *x != '\n') {
                        i += 1;
                    }
                }
                q @ ('\'' | '"') => {
                    let triple = c.get(i + 1) == Some(&q) && c.get(i + 2) == Some(&q);
                    i += if triple { 3 } else { 1 };
                    while i < c.len() {
                        if c[i] == '\\' {
                            i += 2;
                            continue;
                        }
                        if c[i] == q
                            && (!triple || (c.get(i + 1) == Some(&q) && c.get(i + 2) == Some(&q)))
                        {
                            i += if triple { 2 } else { 0 };
                            break;
                        }
                        if !triple && c[i] == '\n' {
                            break;
                        }
                        i += 1;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        None
    }
}

/// A function or method of the repo Pyrefly defines: its name, the line of its name (none for a
/// method Pyrefly makes, as a dataclass's `__init__`), the class that defines it and the method it
/// overrides.
struct Def {
    name: String,
    line: Option<u32>,
    class: Option<(u64, u64)>,
    overrides: Option<(u64, String)>,
}

/// A class of the repo: its name, the line of its name and its method resolution order.
struct Class {
    name: String,
    line: u32,
    mro: Vec<(u64, u64)>,
}

/// One target of a call site: the function, whether a subclass may override it, the receiver's
/// class Pyrefly gives, and whether it is what a construction runs.
struct Target {
    module: u64,
    function: String,
    overrides: bool,
    receiver: Option<(u64, u64)>,
    constructs: bool,
}

/// What a site of Pysa's call graph is: a call; the call Pysa adds for a decorator; or a name or
/// an attribute that is no call there, with what it would call if called, which answers a bare
/// decorator Pysa adds no call for.
#[derive(Clone, Copy, PartialEq)]
enum SiteKind {
    Call,
    Decorator,
    Value,
}

/// A call site of a file, as characters of its text: where the call starts and ends, what it is,
/// whether its attribute holds data or is an accessor, its targets, none when Pyrefly leaves it
/// unresolved, and what Pyrefly names there, the getters a read of it runs included: each function's
/// module and own name.
struct Site {
    start: usize,
    end: usize,
    kind: SiteKind,
    data: bool,
    targets: Vec<Target>,
    named: Vec<(u64, String)>,
}

/// One error Pyrefly reports, as characters of its file's text.
struct Error {
    start: usize,
    end: usize,
    kind: String,
}

/// What Pyrefly's report says of the repo's files.
#[derive(Default)]
pub struct Report {
    /// Each module of the repo by its id: its file.
    modules: HashMap<u64, String>,
    /// The files of the repo Pyrefly checked.
    checked: HashSet<String>,
    /// The name of every module Pyrefly loaded.
    loaded: HashSet<String>,
    /// Each checked file of the repo: the module name Pyrefly gives it.
    names: HashMap<String, String>,
    defs: HashMap<(u64, String), Def>,
    classes: HashMap<(u64, u64), Class>,
    /// Each class from outside the repo in the order of one of the repo: its module and its name.
    library: HashMap<(u64, u64), (String, String)>,
    /// Each module of an installed package: its source files, one for each project that reads its own.
    sources: HashMap<String, Vec<String>>,
    /// In a repo whose settings files name packages, the other names a file has: its module name, and
    /// the file. A project may import a file another project holds, by a name of its own.
    other_names: HashSet<(String, String)>,
    /// In such a repo, the name of every module loaded from outside the repo.
    outside: HashSet<String>,
    sites: HashMap<String, Vec<Site>>,
    /// Per file, the type of each expression Pyrefly gives, by its start and end.
    types: HashMap<String, HashMap<(usize, usize), String>>,
    errors: HashMap<String, Vec<Error>>,
    /// The `aliases` module (python_types.rs): a call's name ends where the name written at the
    /// call ends, not where the name the graph gives it would.
    pub aliases: bool,
}

/// `L:C-L:C`, 1-based lines and UTF-8 byte columns.
fn range_of(text: &str) -> Option<((u32, u32), (u32, u32))> {
    let (a, b) = text.split_once('-')?;
    let point = |p: &str| -> Option<(u32, u32)> {
        let (l, c) = p.split_once(':')?;
        Some((l.parse().ok()?, c.parse().ok()?))
    };
    Some((point(a)?, point(b)?))
}

fn read_json(path: &Path) -> Result<Value, String> {
    let text = std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    serde_json::from_slice(&text).map_err(|e| format!("{}: {e}", path.display()))
}

fn id_of(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| v.as_str()?.parse().ok())
}

/// A function reference, `{module_id, function_id}`.
fn function_of(v: &Value) -> Option<(u64, String)> {
    Some((
        id_of(v.get("module_id")?)?,
        v.get("function_id")?.as_str()?.to_string(),
    ))
}

/// Writes each module id in a part of the report as the id it stands for.
fn rename_modules(value: &mut Value, stands_for: &HashMap<u64, u64>) {
    match value {
        Value::Object(fields) => {
            for (key, field) in fields.iter_mut() {
                match id_of(field).and_then(|id| stands_for.get(&id)) {
                    Some(id) if key == "module_id" => *field = Value::from(*id),
                    _ => rename_modules(field, stands_for),
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                rename_modules(item, stands_for);
            }
        }
        _ => {}
    }
}

/// A class reference, `{module_id, class_id}`.
fn class_of(v: &Value) -> Option<(u64, u64)> {
    Some((id_of(v.get("module_id")?)?, id_of(v.get("class_id")?)?))
}

impl Report {
    /// Reads the Pysa report in `out` of the files given, copied under `root`. When the settings
    /// files name packages (`named`), one module name may be a file of the repo in one project and an
    /// installed package in another, and one file may be loaded again under another project's name.
    pub(crate) fn read(
        style: PathStyle,
        out: &Path,
        root: &Path,
        files: &[(String, String)],
        named: bool,
    ) -> Result<Report, String> {
        let index = read_json(&out.join("pyrefly.pysa.json"))?;
        let version = index.get("format_version").and_then(Value::as_u64);
        if version != Some(PYSA_FORMAT_VERSION) {
            return Err(format!(
                "Pyrefly's Pysa report is format version {}; code-graph reads version {PYSA_FORMAT_VERSION}",
                version.map_or("none".to_string(), |v| v.to_string())
            ));
        }
        let texts: HashMap<&str, Text> = files
            .iter()
            .map(|(rel, text)| (rel.as_str(), Text::new(text)))
            .collect();
        let roots: Vec<String> = [root.to_path_buf(), root.canonicalize().unwrap_or_default()]
            .iter()
            .filter(|p| !p.as_os_str().is_empty())
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        let rel_of = |source: &str| roots.iter().find_map(|root| style.below(root, source));
        let mut report = Report::default();
        let mut infos: Vec<(u64, String, String)> = Vec::new();
        // Each module of a file of the repo that is not the one Pyrefly checked: its id and name.
        let mut again: Vec<(u64, String, String)> = Vec::new();
        let modules: Vec<&Value> = match index.get("modules") {
            Some(Value::Object(m)) => m.values().collect(),
            Some(Value::Array(m)) => m.iter().collect(),
            _ => Vec::new(),
        };
        for m in modules {
            if let Some(name) = m.get("module_name").and_then(Value::as_str) {
                report.loaded.insert(name.to_string());
                if let Some(source) = m.pointer("/source_path/FileSystem").and_then(Value::as_str) {
                    let sources = report.sources.entry(name.to_string()).or_default();
                    if !sources.iter().any(|s| s == source) {
                        sources.push(source.to_string());
                    }
                }
            }
            if m.get("is_internal").and_then(Value::as_bool) != Some(true) {
                if named && let Some(name) = m.get("module_name").and_then(Value::as_str) {
                    let source = m.pointer("/source_path/FileSystem").and_then(Value::as_str);
                    let rel = source
                        .and_then(rel_of)
                        .filter(|rel| texts.contains_key(rel.as_str()));
                    match (m.get("module_id").and_then(id_of), rel) {
                        (Some(id), Some(rel)) => {
                            again.push((id, rel, name.to_string()));
                        }
                        _ => {
                            report.outside.insert(name.to_string());
                        }
                    }
                }
                continue;
            }
            let (Some(id), Some(source), Some(info)) = (
                m.get("module_id").and_then(id_of),
                m.pointer("/source_path/FileSystem").and_then(Value::as_str),
                m.get("info_filename").and_then(Value::as_str),
            ) else {
                continue;
            };
            let Some(rel) = rel_of(source) else {
                continue;
            };
            if !texts.contains_key(rel.as_str()) {
                continue;
            }
            report.modules.insert(id, rel.clone());
            if let Some(name) = m.get("module_name").and_then(Value::as_str) {
                report.names.insert(rel.clone(), name.to_string());
            }
            report.checked.insert(rel.clone());
            infos.push((id, rel, info.to_string()));
        }
        let checked: HashMap<&str, u64> = infos
            .iter()
            .map(|(id, rel, _)| (rel.as_str(), *id))
            .collect();
        let mut stands_for: HashMap<u64, u64> = HashMap::new();
        for (id, rel, name) in again {
            if let Some(of) = checked.get(rel.as_str()) {
                stands_for.insert(id, *of);
                report.other_names.insert((name, rel));
            }
        }
        let read_part = |path: &Path| -> Result<Value, String> {
            let mut part = read_json(path)?;
            if !stands_for.is_empty() {
                rename_modules(&mut part, &stands_for);
            }
            Ok(part)
        };
        for (id, rel, info) in &infos {
            let text = &texts[rel.as_str()];
            let defs = out.join("definitions").join(info);
            if defs.exists() {
                report.read_definitions(*id, &read_part(&defs)?);
            }
            let graphs = out.join("call_graphs").join(info);
            if graphs.exists() {
                let sites = sites_of(&read_part(&graphs)?, text);
                report.sites.entry(rel.clone()).or_default().extend(sites);
            }
            let types = out.join("type_of_expressions").join(info);
            if types.exists() {
                let types = types_of(&read_json(&types)?, text);
                report.types.entry(rel.clone()).or_default().extend(types);
            }
        }
        let errors = out.join("errors.json");
        if errors.exists() {
            let errors = read_json(&errors)?;
            for e in errors
                .get("errors")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let (Some(source), Some(location), Some(kind)) = (
                    e.pointer("/module_path/FileSystem").and_then(Value::as_str),
                    e.get("location").and_then(Value::as_str),
                    e.get("kind").and_then(Value::as_str),
                ) else {
                    continue;
                };
                let Some(rel) = rel_of(source) else {
                    continue;
                };
                let (Some(text), Some(((l1, c1), (l2, c2)))) =
                    (texts.get(rel.as_str()), range_of(location))
                else {
                    continue;
                };
                let (Some(start), Some(end)) = (text.at(l1, c1), text.at(l2, c2)) else {
                    continue;
                };
                report.errors.entry(rel).or_default().push(Error {
                    start,
                    end,
                    kind: kind.to_string(),
                });
            }
        }
        Ok(report)
    }

    /// The `__init__` written in the repo that constructing the class runs, by its class and line:
    /// the first in the class's method resolution order; None once the order leaves the repo or
    /// meets one Pyrefly makes.
    fn written_init(&self, class: (u64, u64)) -> Option<((u64, u64), u32)> {
        for c in self.order_of(class) {
            if !self.modules.contains_key(&c.0) {
                return None;
            }
            let found: Vec<&Def> = self
                .defs
                .values()
                .filter(|d| d.name == INIT && d.class == Some(c))
                .collect();
            if !found.is_empty() {
                // The last def of the name is the one `@overload` stubs lead to.
                let line = found.iter().map(|d| d.line).max()??;
                return Some((c, line));
            }
        }
        None
    }

    /// The names of the repo's modules, those a module from outside it shares included.
    fn repo_modules(&self) -> HashSet<&str> {
        let others = self.other_names.iter().map(|(name, _)| name);
        self.names
            .values()
            .chain(others)
            .map(String::as_str)
            .collect()
    }

    fn read_definitions(&mut self, module: u64, defs: &Value) {
        let line_of =
            |v: &Value| -> Option<u32> { Some(range_of(v.get("name_location")?.as_str()?)?.0.0) };
        if let Some(functions) = defs.get("function_definitions").and_then(Value::as_object) {
            for (fid, f) in functions {
                let Some(name) = f.get("name").and_then(Value::as_str) else {
                    continue;
                };
                self.defs.insert(
                    (module, fid.clone()),
                    Def {
                        name: name.to_string(),
                        line: line_of(f),
                        class: f.get("defining_class").and_then(class_of),
                        overrides: f.get("overridden_base_method").and_then(function_of),
                    },
                );
            }
        }
        if let Some(classes) = defs.get("class_definitions").and_then(Value::as_object) {
            for c in classes.values() {
                let (Some(id), Some(name), Some(line)) = (
                    c.get("class_id").and_then(id_of),
                    c.get("name").and_then(Value::as_str),
                    line_of(c),
                ) else {
                    continue;
                };
                let above = c.pointer("/mro/Resolved").and_then(Value::as_array);
                let mut mro = Vec::new();
                for base in above.into_iter().flatten() {
                    let Some(id) = class_of(base) else {
                        continue;
                    };
                    mro.push(id);
                    let text = |key: &str| base.get(key)?.as_str().map(str::to_string);
                    if !self.modules.contains_key(&id.0)
                        && let (Some(module), Some(name)) =
                            (text("module_name"), text("class_name"))
                    {
                        self.library.insert(id, (module, name));
                    }
                }
                self.classes.insert(
                    (module, id),
                    Class {
                        name: name.to_string(),
                        line,
                        mro,
                    },
                );
            }
        }
    }
}

/// Pyrefly's report answers the modules' questions.
impl PythonTypes for Report {
    fn module_name(&self, file: &str) -> Option<&str> {
        self.names.get(file).map(String::as_str)
    }

    fn is_repo_module(&self, module: &str) -> bool {
        self.names.values().any(|m| m == module)
            || self.other_names.iter().any(|(name, _)| name == module)
    }

    /// The one class of the repo a type names, as `app.made.App`; its arguments, as `App[int]`,
    /// are left out. None when the module's name is also one from outside the repo.
    fn class_of_type(&self, ty: &str) -> Option<(u64, u64)> {
        let (module, name) = ty.split('[').next()?.rsplit_once('.')?;
        if self.outside.contains(module) {
            return None;
        }
        let named = |file: &String| {
            self.names.get(file).is_some_and(|m| m == module)
                || self
                    .other_names
                    .contains(&(module.to_string(), file.clone()))
        };
        let mut found = self
            .classes
            .iter()
            .filter(|(id, c)| c.name == name && self.modules.get(&id.0).is_some_and(named));
        match (found.next(), found.next()) {
            (Some((id, _)), None) => Some(*id),
            _ => None,
        }
    }

    /// The type Pyrefly gives the expression at a place, in characters, of a file.
    fn type_at(&self, file: &str, start: usize, end: usize) -> Option<Cow<'_, str>> {
        self.types
            .get(file)?
            .get(&(start, end))
            .map(|t| Cow::Borrowed(t.as_str()))
    }

    /// A class of the repo: its file, its name and the line of its name.
    fn class_place(&self, class: (u64, u64)) -> Option<(&str, &str, u32)> {
        let c = self.classes.get(&class)?;
        Some((self.modules.get(&class.0)?, &c.name, c.line))
    }

    /// A class and then its method resolution order, some of them outside the repo.
    fn order_of(&self, class: (u64, u64)) -> Vec<(u64, u64)> {
        let mro = self.classes.get(&class).map(|c| c.mro.as_slice());
        std::iter::once(class)
            .chain(
                mro.unwrap_or_default()
                    .iter()
                    .copied()
                    .filter(|c| *c != class),
            )
            .collect()
    }

    /// A class from outside the repo that a class of the repo derives from: its module and its name.
    fn library_class(&self, class: (u64, u64)) -> Option<&(String, String)> {
        self.library.get(&class)
    }

    fn library_classes(&self) -> Vec<&(String, String)> {
        self.library.values().collect()
    }

    /// The source files of a module of an installed package; none for the standard library's.
    fn library_sources(&self, module: &str) -> Vec<&str> {
        let sources = self.sources.get(module).into_iter().flatten();
        sources.map(String::as_str).collect()
    }

    /// The class of the repo written at a line of a file.
    fn class_written_at(&self, file: &str, line: u32) -> Option<(u64, u64)> {
        let mut found = self
            .classes
            .iter()
            .filter(|(id, c)| c.line == line && self.modules.get(&id.0).is_some_and(|f| f == file));
        found.next().map(|(id, _)| *id)
    }

    /// The classes of the repo below a class.
    fn classes_below(&self, class: (u64, u64)) -> Vec<(u64, u64)> {
        self.classes
            .iter()
            .filter(|(id, c)| **id != class && c.mro.contains(&class))
            .map(|(id, _)| *id)
            .collect()
    }

    fn method_node(
        &self,
        nodes: &[ToolNode],
        file: &str,
        class: &str,
        method: &str,
    ) -> Option<usize> {
        method_node(nodes, self, file, class, method)
    }

    fn answer_calls(
        &self,
        nodes: &[ToolNode],
        calls: &[ToolCall],
        files: &[(String, String)],
        constructions: &Constructions,
    ) -> Vec<ToolAnswer> {
        answer_calls(nodes, calls, files, self, constructions)
    }
}

/// Each call site of a module's call graphs: a call, a decorator's call, or what a name or an
/// attribute would call.
fn sites_of(graphs: &Value, text: &Text) -> Vec<Site> {
    let mut out = Vec::new();
    let Some(functions) = graphs.get("call_graphs").and_then(Value::as_object) else {
        return out;
    };
    for sites in functions.values().filter_map(Value::as_object) {
        for (key, value) in sites {
            let (place, tag) = key.split_once('|').unwrap_or((key, ""));
            let (kind, call) = if let Some(call) = value.get("Call") {
                if !tag.is_empty() && tag != DECORATOR_TAG {
                    continue;
                }
                let kind = if tag.is_empty() {
                    SiteKind::Call
                } else {
                    SiteKind::Decorator
                };
                (kind, call)
            } else if let Some(called) = value
                .get("Identifier")
                .or_else(|| value.get("AttributeAccess"))
                .and_then(|v| v.get("if_called"))
            {
                (SiteKind::Value, called)
            } else {
                continue;
            };
            let Some(((l1, c1), (l2, c2))) = range_of(place) else {
                continue;
            };
            let (Some(start), Some(end)) = (text.at(l1, c1), text.at(l2, c2)) else {
                continue;
            };
            let mut targets = Vec::new();
            for (field, constructs) in [
                ("call_targets", false),
                ("init_targets", true),
                ("new_targets", true),
            ] {
                for t in call
                    .get(field)
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let receiver = t.get("receiver_class").and_then(class_of);
                    let (target, overrides) = match (
                        t.pointer("/target/Function"),
                        t.pointer("/target/Overrides"),
                    ) {
                        (Some(f), _) => (f, false),
                        (None, Some(f)) => (f, true),
                        _ => continue,
                    };
                    let Some((module, function)) = function_of(target) else {
                        continue;
                    };
                    targets.push(Target {
                        module,
                        function,
                        overrides,
                        receiver,
                        constructs,
                    });
                }
            }
            let getters = value.pointer("/AttributeAccess/property_getters");
            out.push(Site {
                start,
                end,
                kind,
                data: value.pointer("/AttributeAccess/is_attribute") == Some(&Value::Bool(true))
                    || getters.is_some(),
                targets,
                named: [call.get("call_targets"), getters]
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_array)
                    .flatten()
                    .filter_map(|t| t.get("target")?.as_object()?.values().next())
                    .filter_map(|f| Some((function_of(f)?.0, f.get("function_name")?.as_str()?)))
                    .map(|(module, name)| (module, name.to_string()))
                    .collect(),
            });
        }
    }
    out
}

/// The type Pyrefly gives each expression of a module, by its place.
fn types_of(types: &Value, text: &Text) -> Vec<((usize, usize), String)> {
    let mut out = Vec::new();
    let Some(functions) = types.get("functions").and_then(Value::as_object) else {
        return out;
    };
    for f in functions.values() {
        let table = f.get("type_table").and_then(Value::as_array);
        let Some(locations) = f.get("locations").and_then(Value::as_object) else {
            continue;
        };
        for (place, index) in locations {
            let ty = index
                .as_u64()
                .and_then(|i| table?.get(i as usize)?.get("string")?.as_str());
            let (Some(ty), Some(((l1, c1), (l2, c2)))) = (ty, range_of(place)) else {
                continue;
            };
            if let (Some(start), Some(end)) = (text.at(l1, c1), text.at(l2, c2)) {
                out.push(((start, end), ty.to_string()));
            }
        }
    }
    out
}

/// Whether a callee name is a Python identifier; the parser names a call whose callee is no name by
/// its text.
fn is_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(|c: char| c.is_ascii_digit())
        && name.chars().all(|c| c == '_' || c.is_alphanumeric())
}

/// A node of one file, by its index among all the input's nodes.
struct Place<'a> {
    index: usize,
    name: &'a str,
    start: u32,
    end: u32,
}

/// The node of a method of the repo that a call of `method` on an instance of the class `class`,
/// written at the top of `file`, runs: the method the class or the first class of its method
/// resolution order defines, written in the repo; none when the class is not one class of Pyrefly's
/// report or no class there defines it, or several nodes are alike.
pub(crate) fn method_node(
    nodes: &[ToolNode],
    report: &Report,
    file: &str,
    class: &str,
    method: &str,
) -> Option<usize> {
    let classes: Vec<(u64, u64)> = report
        .classes
        .iter()
        .filter(|(c, k)| k.name == class && report.modules.get(&c.0).is_some_and(|f| f == file))
        .map(|(c, _)| *c)
        .collect();
    let [class] = classes[..] else {
        return None;
    };
    let mut order = vec![class];
    order.extend(report.classes[&class].mro.iter().copied());
    for c in order {
        let Some(file) = report.modules.get(&c.0) else {
            continue;
        };
        let Some(line) = report
            .defs
            .values()
            .find(|d| d.name == method && d.class == Some(c))
            .and_then(|d| d.line)
        else {
            continue;
        };
        let fit: Vec<(usize, &ToolNode)> = nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| {
                n.path == *file && n.name == method && n.start <= line && n.end >= line
            })
            .collect();
        let size = fit.iter().map(|(_, n)| n.end - n.start).min()?;
        let smallest: Vec<usize> = fit
            .iter()
            .filter(|(_, n)| n.end - n.start == size)
            .map(|(i, _)| *i)
            .collect();
        return (smallest.len() == 1).then(|| smallest[0]);
    }
    None
}

/// The answers for the graph's calls, one per call, in order, from Pyrefly's report on the files.
pub fn answer_calls(
    nodes: &[ToolNode],
    calls: &[ToolCall],
    files: &[(String, String)],
    report: &Report,
    constructions: &Constructions,
) -> Vec<ToolAnswer> {
    let mut by_file: HashMap<&str, Vec<Place>> = HashMap::new();
    for (index, node) in nodes.iter().enumerate() {
        by_file.entry(node.path.as_str()).or_default().push(Place {
            index,
            name: &node.name,
            start: node.start,
            end: node.end,
        });
    }
    let texts: HashMap<&str, Text> = files
        .iter()
        .map(|(rel, text)| (rel.as_str(), Text::new(text)))
        .collect();
    // Each file's sites by the character they end at.
    let mut ends: HashMap<&str, HashMap<usize, Vec<&Site>>> = HashMap::new();
    for (rel, sites) in &report.sites {
        let at = ends.entry(rel.as_str()).or_default();
        for s in sites {
            at.entry(s.end).or_default().push(s);
        }
    }
    // The methods of the repo that override each method, directly.
    let mut overridden_by: HashMap<(u64, &str), Vec<(u64, &str)>> = HashMap::new();
    for ((module, fid), def) in &report.defs {
        if let Some((base_module, base)) = &def.overrides {
            overridden_by
                .entry((*base_module, base.as_str()))
                .or_default()
                .push((*module, fid.as_str()));
        }
    }
    // The innermost nodes of a name, in a file, whose lines hold a line; several alike: no proof
    // picks one.
    let innermost = |file: &str, name: &str, line: u32| -> Vec<usize> {
        let fit: Vec<&Place> = by_file
            .get(file)
            .map(|nodes| {
                nodes
                    .iter()
                    .filter(|n| n.name == name && n.start <= line && n.end >= line)
                    .collect()
            })
            .unwrap_or_default();
        let Some(size) = fit.iter().map(|n| n.end - n.start).min() else {
            return Vec::new();
        };
        fit.iter()
            .filter(|n| n.end - n.start == size)
            .map(|n| n.index)
            .collect()
    };
    let class_nodes = |class: (u64, u64)| -> Vec<usize> {
        match (report.modules.get(&class.0), report.classes.get(&class)) {
            (Some(file), Some(c)) => innermost(file, &c.name, c.line),
            _ => Vec::new(),
        }
    };
    let def_nodes = |module: u64, fid: &str| -> Vec<usize> {
        let (Some(file), Some(def)) = (
            report.modules.get(&module),
            report.defs.get(&(module, fid.to_string())),
        ) else {
            return Vec::new();
        };
        match (def.line, def.class) {
            (Some(line), _) => innermost(file, &def.name, line),
            (None, Some(class)) => class_nodes(class),
            (None, None) => Vec::new(),
        }
    };
    // Whether a class of the repo is the receiver's class or below it.
    let at_or_below = |class: Option<(u64, u64)>, receiver: Option<(u64, u64)>| -> bool {
        let Some(receiver) = receiver else {
            return true;
        };
        let Some(class) = class else {
            return false;
        };
        class == receiver
            || report
                .classes
                .get(&class)
                .is_some_and(|c| c.mro.contains(&receiver))
    };
    // Each override in the repo of a method, at any depth, of a class at or below the receiver's.
    let overrides_of = |t: &Target| -> Vec<(u64, String)> {
        let mut out = Vec::new();
        let mut seen: HashSet<(u64, &str)> = HashSet::new();
        let mut next = vec![(t.module, t.function.as_str())];
        while let Some(at) = next.pop() {
            for &o in overridden_by.get(&at).into_iter().flatten() {
                if !seen.insert(o) {
                    continue;
                }
                next.push(o);
                let class = report
                    .defs
                    .get(&(o.0, o.1.to_string()))
                    .and_then(|d| d.class);
                if at_or_below(class, t.receiver) {
                    out.push((o.0, o.1.to_string()));
                }
            }
        }
        out.sort();
        out
    };
    let answer_site = |site: &Site, file: &str, name_end: usize| -> Option<ToolAnswer> {
        if site.targets.is_empty() {
            return None;
        }
        let mut must: Vec<usize> = Vec::new();
        let mut may: Vec<usize> = Vec::new();
        let mut ambiguous = false;
        let mut in_repo = false;
        // A method written in the repo: Pyrefly makes some, as a dataclass's `__init__` or a
        // NamedTuple's `__new__`, which have no text and run no code of the repo.
        let written = |t: &Target| {
            report.modules.contains_key(&t.module)
                && report
                    .defs
                    .get(&(t.module, t.function.clone()))
                    .is_some_and(|d| d.line.is_some())
        };
        let defined = |t: &Target| report.defs.get(&(t.module, t.function.clone()));
        let constructed: Vec<&Target> = site.targets.iter().filter(|t| t.constructs).collect();
        // The classes constructed, several for a callee of a union type: Pyrefly's receivers, else
        // the class the callee's type names, as for one below a class outside the repo, else the one
        // whose written method runs.
        let mut classes: Vec<(u64, u64)> = Vec::new();
        for class in constructed.iter().filter_map(|t| t.receiver) {
            if !classes.contains(&class) {
                classes.push(class);
            }
        }
        if classes.is_empty() && !constructed.is_empty() {
            let named = || {
                let callee = report.types.get(file)?.get(&(site.start, name_end))?;
                report.class_of_type(callee.strip_prefix("type[")?.strip_suffix(']')?)
            };
            let mut runs = constructed.iter().filter(|t| written(t));
            classes.extend(named().or_else(|| runs.find_map(|t| defined(t)?.class)));
        }
        let only = match classes[..] {
            [class] => Some(class),
            _ => None,
        };
        // Whether the construction is proven to run the method: python_init.rs.
        let runs = |t: &Target| {
            let Some(def) = defined(t) else {
                return true;
            };
            let Some(class) = t.receiver.or(only).or(def.class) else {
                return true;
            };
            let by = def.class.unwrap_or(class);
            if def.name == INIT {
                constructions.runs_init(report, class, by)
            } else {
                !constructions.replaced(report, class, by)
            }
        };
        // A construction reaches its class first, whoever writes the `__init__` it runs.
        for class in classes {
            if !report.modules.contains_key(&class.0) {
                continue;
            }
            let of_class = |t: &&&Target| t.receiver.or(only).is_none_or(|c| c == class);
            let found = class_nodes(class);
            // A class that is no node and runs no method written in the repo leaves the call external.
            in_repo |= !found.is_empty() || constructed.iter().filter(of_class).any(|t| written(t));
            add(found, &mut must, &mut ambiguous);
            // Pyrefly names `object.__init__` for a class whose own `__init__` takes a `ParamSpec` or
            // types its `self`; Python runs the first one in the class's method resolution order.
            if constructed
                .iter()
                .filter(of_class)
                .all(|t| !report.modules.contains_key(&t.module))
                && constructions.on()
                && let Some((by, line)) = report.written_init(class)
            {
                in_repo = true;
                if constructions.runs_init(report, class, by) {
                    let file = &report.modules[&by.0];
                    add(innermost(file, INIT, line), &mut must, &mut ambiguous);
                }
            }
        }
        for t in &site.targets {
            if report.modules.contains_key(&t.module) && (!t.constructs || written(t) && runs(t)) {
                in_repo = true;
                add(def_nodes(t.module, &t.function), &mut must, &mut ambiguous);
            }
            if t.overrides {
                for (module, fid) in overrides_of(t) {
                    let mut none = false;
                    add(def_nodes(module, &fid), &mut may, &mut none);
                }
            }
        }
        may.retain(|n| !must.contains(n));
        let may = if may.is_empty() {
            Vec::new()
        } else {
            vec![MayEdgeGroup {
                rule: OVERRIDE_RULE.to_string(),
                nodes: may,
            }]
        };
        Some(if !must.is_empty() {
            ToolAnswer::Resolved { nodes: must, may }
        } else if ambiguous {
            ToolAnswer::Unresolved {
                reason: Some(UnresolvedReason::Ambiguous),
                may,
            }
        } else if in_repo {
            // A target of the repo that is no node: no reason is true of it.
            ToolAnswer::Unresolved { reason: None, may }
        } else {
            ToolAnswer::External { may }
        })
    };
    calls
        .iter()
        .map(|call| {
            let file = call.path.as_str();
            if !is_name(&call.name) {
                return unresolved(UnresolvedReason::Indirect);
            }
            let Some(text) = texts.get(file).filter(|_| report.checked.contains(file)) else {
                // A file Pyrefly did not check.
                return unresolved(UnresolvedReason::ToolError);
            };
            let none = HashMap::new();
            let sites = ends.get(file).unwrap_or(&none);
            let Some(name_start) = text.of_unit(call.pos) else {
                return unresolved(UnresolvedReason::NoDeclaration);
            };
            let name_end = if report.aliases {
                text.name_end(name_start)
            } else {
                name_start + call.name.chars().count()
            };
            let arguments_end = text.arguments_end(name_end);
            let pick = |end: usize, kind: SiteKind| -> Option<&Site> {
                sites
                    .get(&end)?
                    .iter()
                    .filter(|s| s.kind == kind && s.start <= name_start)
                    .max_by_key(|s| s.start)
                    .copied()
            };
            // A call ends with its arguments; a bare decorator, `@d`, ends with its name.
            let site = match arguments_end {
                Some(end) => pick(end, SiteKind::Call).or_else(|| pick(end, SiteKind::Decorator)),
                None => {
                    pick(name_end, SiteKind::Decorator).or_else(|| pick(name_end, SiteKind::Value))
                }
            };
            if let Some(answer) = site.and_then(|s| answer_site(s, file, name_end)) {
                return answer;
            }
            let start = site.map_or(name_start, |s| s.start);
            let end = site.map_or(arguments_end.unwrap_or(name_end), |s| s.end);
            unresolved(reason_of(
                report,
                file,
                (start, end),
                name_start,
                name_end,
                site.is_some(),
            ))
        })
        .collect()
}

/// The answers for the graph's accesses: a read of an attribute that holds no data gives each method of
/// the repo of its name that Pyrefly says a call of it would run. One that Pyrefly finds on a type
/// outside the repo, or by functions outside it alone, is outside it.
fn answer_accesses(
    nodes: &[ToolNode],
    accesses: &[ToolCall],
    files: &[(String, String)],
    report: &Report,
) -> Vec<AccessAnswer> {
    let by_name = Nodes::new(nodes);
    let read: HashSet<&str> = accesses
        .iter()
        .filter(|a| a.read)
        .map(|a| a.path.as_str())
        .collect();
    let texts: HashMap<&str, Text> = files
        .iter()
        .filter(|(rel, _)| read.contains(rel.as_str()))
        .map(|(rel, text)| (rel.as_str(), Text::new(text)))
        .collect();
    let mut ends: HashMap<(&str, usize), Vec<&Site>> = HashMap::new();
    for (rel, sites) in &report.sites {
        for site in sites.iter().filter(|s| s.kind == SiteKind::Value) {
            ends.entry((rel, site.end)).or_default().push(site);
        }
    }
    let method = |target: &Target, name: &str| -> Option<usize> {
        let def = report.defs.get(&(target.module, target.function.clone()))?;
        let file = report.modules.get(&target.module)?;
        if def.class.is_none() || def.name != name {
            return None;
        }
        match by_name.innermost(file, name, def.line?)[..] {
            [node] => Some(node),
            _ => None,
        }
    };
    let methods = |access: &ToolCall| -> Option<Vec<usize>> {
        let start = texts.get(access.path.as_str())?.of_unit(access.pos)?;
        let end = start + access.name.chars().count();
        let site = ends
            .get(&(access.path.as_str(), end))?
            .iter()
            .filter(|s| s.start < start)
            .max_by_key(|s| s.start)?;
        if site.data {
            return None;
        }
        let mut found: Vec<usize> = site
            .targets
            .iter()
            .map(|t| method(t, &access.name))
            .collect::<Option<_>>()?;
        found.sort_unstable();
        found.dedup();
        Some(found)
    };
    // The names a read of which may be of a method or an accessor of the repo.
    let of_repo: HashSet<&str> = report
        .defs
        .iter()
        .filter(|((module, _), def)| def.class.is_some() && report.modules.contains_key(module))
        .map(|(_, def)| def.name.as_str())
        .collect();
    // The longest expression that ends at each character of a file, with its type.
    let mut objects: HashMap<&str, HashMap<usize, (usize, &str)>> = HashMap::new();
    for rel in &read {
        let of_file = objects.entry(rel).or_default();
        for ((start, end), ty) in report.types.get(*rel).into_iter().flatten() {
            let longest = of_file.entry(*end).or_insert((*start, ty));
            if *start < longest.0 {
                *longest = (*start, ty);
            }
        }
    }
    let repo_modules = report.repo_modules();
    let outside = |access: &ToolCall| -> Option<bool> {
        let path = access.path.as_str();
        let text = texts.get(path)?;
        let start = text.of_unit(access.pos)?;
        let end = start + access.name.chars().count();
        let missing = |e: &Error| {
            e.start < end && e.end > start && NO_DECLARATION_ERRORS.contains(&e.kind.as_str())
        };
        if report.errors.get(path).into_iter().flatten().any(missing) {
            return None;
        }
        let (_, object) = objects.get(path)?.get(&text.object_end(start)?)?;
        let types = named_types(object)?;
        let sites = ends.get(&(path, end)).into_iter().flatten();
        let named: Vec<&(u64, String)> = sites.flat_map(|site| &site.named).collect();
        if named.iter().any(|(m, _)| report.modules.contains_key(m)) {
            return None;
        }
        // What is named as the attribute is, is the attribute. Any other function is one of the value it
        // holds, as a `__call__`, or of what wraps it, as the `__get__` of a cached property.
        let is_named = !named.is_empty() && named.iter().all(|(_, name)| *name == access.name);
        // A type outside the repo, as `requests.models.Response`: no part of its name is a module of it.
        let is_outside = |ty: &String| {
            let mut modules = ty.match_indices('.').map(|(at, _)| &ty[..at]).peekable();
            modules.peek().is_some() && modules.all(|m| !repo_modules.contains(m))
        };
        Some(types.iter().all(is_outside) || types.len() == 1 && is_named)
    };
    accesses
        .iter()
        .map(|access| {
            if !access.read {
                return AccessAnswer::default();
            }
            let methods = methods(access).unwrap_or_default();
            AccessAnswer {
                outside: methods.is_empty()
                    && of_repo.contains(access.name.as_str())
                    && outside(access) == Some(true),
                methods,
                ..AccessAnswer::default()
            }
        })
        .collect()
}

/// Adds the one node found to `to`, once; several found mark the answer ambiguous.
fn add(found: Vec<usize>, to: &mut Vec<usize>, ambiguous: &mut bool) {
    if found.len() == 1 {
        if !to.contains(&found[0]) {
            to.push(found[0]);
        }
    } else if found.len() > 1 {
        *ambiguous = true;
    }
}

fn unresolved(reason: UnresolvedReason) -> ToolAnswer {
    ToolAnswer::Unresolved {
        reason: Some(reason),
        may: Vec::new(),
    }
}

/// Why a call Pyrefly gives no target has none, by Pyrefly's facts at the call (`call` is its
/// start and end, the callee name ends at `name_end`):
/// - an error Pyrefly reports at the callee that it names nothing, a name never bound or an
///   attribute its known type lacks: no-declaration;
/// - any other error Pyrefly reports inside the call, a type error: tool-error;
/// - a call of an attribute whose receiver's type is unknown to Pyrefly, `Unknown` or `Any`, or a
///   module it could not find: untyped-receiver;
/// - a call of a bare name that is bound, a parameter or a variable, whose value Pyrefly takes no
///   function from: indirect;
/// - otherwise, and for a call Pyrefly has no site for: no-declaration.
fn reason_of(
    report: &Report,
    file: &str,
    call: (usize, usize),
    name_start: usize,
    name_end: usize,
    has_site: bool,
) -> UnresolvedReason {
    let errors: Vec<&Error> = report
        .errors
        .get(file)
        .into_iter()
        .flatten()
        .filter(|e| e.start >= call.0 && e.end <= call.1)
        .collect();
    if errors
        .iter()
        .any(|e| e.end <= name_end && NO_DECLARATION_ERRORS.contains(&e.kind.as_str()))
    {
        return UnresolvedReason::NoDeclaration;
    }
    if !errors.is_empty() {
        return UnresolvedReason::ToolError;
    }
    if !has_site {
        return UnresolvedReason::NoDeclaration;
    }
    if name_start == call.0 {
        return UnresolvedReason::Indirect;
    }
    // The receiver: the longest expression from the call's start that ends before the name.
    let receiver = report.types.get(file).and_then(|types| {
        types
            .iter()
            .filter(|((start, end), _)| *start == call.0 && *end < name_start)
            .max_by_key(|((_, end), _)| *end)
            .map(|(_, ty)| ty.as_str())
    });
    let untyped = receiver.is_some_and(|ty| {
        ty == "Unknown"
            || ty == "Any"
            || ty == "typing.Any"
            || ty
                .strip_prefix("Module[")
                .and_then(|m| m.strip_suffix(']'))
                .is_some_and(|m| !report.loaded.contains(m))
    });
    if untyped {
        UnresolvedReason::UntypedReceiver
    } else {
        UnresolvedReason::NoDeclaration
    }
}

/// What a Pyrefly run read: its report on the files; the site-packages folders it read from, but for
/// the commit's own; whether its settings name a folder of packages; the file under no settings file
/// for which those folders were not read; why it read no environment's packages, when it read none;
/// and each file of mypy's or pyright's settings it could not read, with why.
pub struct Checked {
    pub report: Report,
    pub site_packages: Vec<String>,
    pub settings_name_packages: bool,
    pub folders_not_read_for: Option<String>,
    pub no_environment: Option<String>,
    pub settings_not_taken: Vec<String>,
}

/// The packages the environment gives a type checker, or why it gives none.
pub(crate) fn packages_of(
    environment: &Environment,
    place: &ScratchPlace,
) -> Result<Packages, String> {
    match environment {
        Environment::Folder(dir) => {
            let prefix = absolute(&dir.to_string_lossy());
            Ok(Packages {
                folders: crate::python_env::site_packages_of(Path::new(&prefix)),
                prefix,
            })
        }
        Environment::Interpreter(program) => ask_packages(program, place).map_err(|why| {
            format!("the Python on the PATH ({program}) did not say where its packages are ({why})")
        }),
        Environment::None(why) => Err(why.clone()),
    }
}

/// A settings file of the repo, as Pyrefly's run takes it.
struct SettingsFile {
    rel: String,
    text: String,
    /// Whether it makes its folder a project of Pyrefly's: a `pyproject.toml` does with a table for
    /// Pyrefly.
    is_pyreflys: bool,
    /// Whether it is a `pyproject.toml` with a table for one of [`ROOT_TOOLS`].
    marks_root: bool,
    /// The folders `site-package-path` names, as written; of pyright's settings, the one its
    /// `stubPath` names, which Pyrefly reads as that, in a `pyrightconfig.json` or a `pyproject.toml`.
    folders: Vec<String>,
}

impl SettingsFile {
    /// The file, or why Pyrefly is not started. The settings decide where imports are found, so
    /// Pyrefly runs with every settings file of its own in full or not at all: not when one names a
    /// program for it to start, nor when one that is its own or may hold settings it takes is not
    /// read as TOML 1.0. mypy's and pyright's files have no setting that makes it start one or read
    /// another settings file, and Pyrefly goes on without one it cannot read ([`NOT_TAKEN`]).
    fn read(rel: String, text: String) -> Result<SettingsFile, String> {
        let name = name_of(&rel);
        if [MYPY_SETTINGS, PYRIGHT_SETTINGS].contains(&name) {
            let stubs = (name == PYRIGHT_SETTINGS).then(|| pyright_stub_path(&text));
            return Ok(SettingsFile {
                folders: stubs.flatten().into_iter().collect(),
                rel,
                text,
                is_pyreflys: false,
                marks_root: false,
            });
        }
        let Some(settings) = PyreflySettings::read(&rel, &text) else {
            if !may_hold_settings(&rel, &text) {
                // It marks its folder all the same, as it would were it read.
                let head = if text.contains(ROOT_TABLE) {
                    format!("{ROOT_TABLE}]\n")
                } else {
                    String::new()
                };
                return Ok(SettingsFile {
                    rel,
                    marks_root: !head.is_empty(),
                    text: head,
                    is_pyreflys: false,
                    folders: Vec::new(),
                });
            }
            return Err(format!(
                "{rel} is not read as TOML 1.0 and may hold Pyrefly's settings, so Pyrefly was not started"
            ));
        };
        if settings.sets(&PROGRAM_KEYS) {
            return Err(format!(
                "{rel} names a program for Pyrefly to start, or a settings file it extends, so Pyrefly was not started"
            ));
        }
        Ok(SettingsFile {
            is_pyreflys: settings.present,
            marks_root: name == PROJECT_MARKER
                && ROOT_TOOLS
                    .iter()
                    .any(|tool| pyproject_has_tool(&text, tool)),
            folders: if settings.present {
                settings.site_packages()
            } else {
                pyproject_stub_path(&text).into_iter().collect()
            },
            rel,
            text,
        })
    }

    /// The folder it is in; empty at the repo's root.
    fn folder(&self) -> &str {
        self.rel.rsplit_once('/').map_or("", |(dir, _)| dir)
    }
}

/// The settings file of each project: the one Pyrefly reads in its folder. `configs` lists a
/// folder's in the order Pyrefly prefers them.
fn projects_of(configs: &[SettingsFile]) -> Vec<&SettingsFile> {
    let mut out: Vec<&SettingsFile> = Vec::new();
    for file in configs.iter().filter(|f| f.is_pyreflys) {
        if !out.iter().any(|p| p.folder() == file.folder()) {
            out.push(file);
        }
    }
    out
}

/// The settings file Pyrefly takes a file's settings from, as runs of Pyrefly 1.5.3 show: its own in
/// the nearest folder that holds one. With none, the project's root is the nearest folder whose
/// `pyproject.toml` has a table for one of [`ROOT_TOOLS`], else the nearest that holds any settings
/// file; in it, mypy's file comes before pyright's, and both before `pyproject.toml`.
fn settings_above<'a>(file: &str, configs: &'a [SettingsFile]) -> Option<&'a SettingsFile> {
    let nearest = |is_one: &dyn Fn(&SettingsFile) -> bool| {
        let mut dir = file;
        while !dir.is_empty() {
            dir = dir.rsplit_once('/').map_or("", |(above, _)| above);
            let found = configs.iter().find(|f| f.folder() == dir && is_one(f));
            if found.is_some() {
                return found;
            }
        }
        None
    };
    if let Some(own) = nearest(&|f| f.is_pyreflys) {
        return Some(own);
    }
    let root = nearest(&|f| f.marks_root).or_else(|| nearest(&|_| true))?;
    let named = |name: &str| {
        let mut files = configs.iter();
        files.find(|f| f.folder() == root.folder() && name_of(&f.rel) == name)
    };
    named(MYPY_SETTINGS)
        .or_else(|| named(PYRIGHT_SETTINGS))
        .or(Some(root))
}

/// The folder of the copy at `repo` that pyright's settings name for its stub files, when Pyrefly
/// reads it for all the Python files: it is then given beside the environment's packages, since an
/// argument that names those replaces it. An error when it is read for a part of them, since an
/// argument holds for all.
fn stub_folders(
    repo: &Path,
    python: &[&(String, String)],
    configs: &[SettingsFile],
) -> Result<Vec<String>, String> {
    if configs
        .iter()
        .all(|f| f.is_pyreflys || f.folders.is_empty())
    {
        return Ok(Vec::new());
    }
    let mut all: Option<Vec<String>> = None;
    let mut names_one: Option<&SettingsFile> = None;
    let mut differ = false;
    for (rel, _) in python {
        let settings = settings_above(rel, configs).filter(|f| !f.is_pyreflys);
        let folders = settings.map_or(Vec::new(), |f| own_packages(repo, f));
        if !folders.is_empty() {
            names_one = names_one.or(settings);
        }
        differ |= all.as_ref().is_some_and(|known| *known != folders);
        all.get_or_insert(folders);
    }
    match names_one {
        Some(settings) if differ => Err(format!(
            "{} names a folder of stub files for a part of the code, which Pyrefly cannot be given beside the environment's packages, so Pyrefly was not started",
            settings.rel
        )),
        _ => Ok(all.unwrap_or_default()),
    }
}

/// The folders of stub files Pyrefly reads for some Python file, by the settings of pyright's it takes
/// for that file.
fn stub_places(repo: &Path, python: &[&(String, String)], configs: &[SettingsFile]) -> Vec<String> {
    let names_one = |f: &SettingsFile| !f.is_pyreflys && !f.folders.is_empty();
    if !configs.iter().any(names_one) {
        return Vec::new();
    }
    let taken = python
        .iter()
        .filter_map(|(rel, _)| settings_above(rel, configs).filter(|f| names_one(f)));
    each_once(taken.flat_map(|f| own_packages(repo, f)))
}

/// Whether a settings file of Pyrefly's is in a file's folder or in one above it.
fn is_in_a_project(file: &str, projects: &[(&SettingsFile, Vec<String>)]) -> bool {
    projects.iter().any(|(settings, _)| {
        let rest = file.strip_prefix(settings.folder());
        settings.folder().is_empty() || rest.is_some_and(|rest| rest.starts_with('/'))
    })
}

/// The folders a settings file names in `site-package-path`, in the repo's copy at `repo`: a
/// relative one is in the settings file's folder. One that is not there is left out, since Pyrefly
/// refuses to run when an argument names it. One of the copy's own is given by the path Pyrefly has
/// of it.
fn own_packages(repo: &Path, settings: &SettingsFile) -> Vec<String> {
    let dir = repo.join(settings.folder());
    let folders = settings.folders.iter().map(|folder| dir.join(folder));
    folders
        .filter(|folder| folder.exists())
        .map(|folder| match folder.canonicalize().map(plain) {
            Ok(real) if real.starts_with(repo) => real,
            _ => folder,
        })
        .map(|folder| folder.to_string_lossy().into_owned())
        .collect()
}

/// Folders as a TOML array of strings. JSON writes a string as TOML does, but for the delete
/// character, which TOML wants escaped.
fn toml_strings(folders: &[String]) -> String {
    Value::from(folders.to_vec())
        .to_string()
        .replace('\u{7f}', "\\u007F")
}

/// Gives a project of the repo's copy its packages: a settings file of Pyrefly's, which it prefers in
/// the folder, that sets them and extends the project's own, whose other settings stand.
fn write_packages(repo: &Path, settings: &SettingsFile, packages: &[String]) -> Result<(), String> {
    let dir = repo.join(settings.folder());
    let name = name_of(&settings.rel);
    let (first, own) = if name == PROJECT_MARKER {
        (CONFIG_FILES[0], name.to_string())
    } else {
        let own = name.replace(".toml", OWN_SETTINGS);
        std::fs::rename(dir.join(name), dir.join(&own)).map_err(|e| e.to_string())?;
        (name, own)
    };
    let text = format!(
        "extends = \"{own}\"\nsite-package-path = {}\n",
        toml_strings(packages)
    );
    std::fs::write(dir.join(first), text).map_err(|e| e.to_string())
}

/// `folders`, each once, as first given.
fn each_once(folders: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for folder in folders {
        if !out.contains(&folder) {
            out.push(folder);
        }
    }
    out
}

/// The settings files, of these names, of every folder that holds Python code and of each folder
/// above it.
fn configs_of(
    files: &[(String, String)],
    names: &[&str],
    read: &dyn Fn(&str) -> Option<String>,
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for dir in folders_of(files.iter().map(|(rel, _)| rel.as_str())) {
        for name in names {
            let rel = if dir == "." {
                name.to_string()
            } else {
                format!("{dir}/{name}")
            };
            if let Some(text) = read(&rel) {
                out.push((rel, text));
            }
        }
    }
    out
}

/// Writes the repo's Python files and the settings files of these names above them under `repo`, and
/// gives the Python files. A type checker takes a folder for the project's root by its settings file; with
/// none, Pyrefly names `shop/app.py` the module `app`, which no import finds, so an empty
/// `pyproject.toml` marks the root and sets nothing.
pub(crate) fn write_repo<'a>(
    repo: &Path,
    files: &'a [(String, String)],
    names: &[&str],
    read: &dyn Fn(&str) -> Option<String>,
) -> Result<Vec<&'a (String, String)>, String> {
    let write = |rel: &str, text: &str| -> Result<(), String> {
        let file = PathBuf::from(join(&[&repo.to_string_lossy(), rel]));
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&file, text).map_err(|e| e.to_string())
    };
    let python: Vec<&(String, String)> = files
        .iter()
        .filter(|(rel, _)| rel.ends_with(".py"))
        .collect();
    for (rel, text) in &python {
        write(rel, text)?;
    }
    let configs = configs_of(files, names, read);
    for (rel, text) in &configs {
        write(rel, text)?;
    }
    if !configs.iter().any(|(rel, _)| !rel.contains('/')) {
        write(PROJECT_MARKER, "")?;
    }
    Ok(python)
}

/// The keys of the settings that name a program Pyrefly starts though told to start no interpreter:
/// a build system, the command that finds a script's environment, or another settings file it
/// extends, which may name either.
const PROGRAM_KEYS: [&str; 5] = [
    "build-system",
    "build_system",
    "script-command",
    "script_command",
    "extends",
];

/// Whether a settings file that is not read as TOML 1.0 may hold settings Pyrefly takes: any but a
/// `pyproject.toml` that names none of the tools and holds no backslash, by which a key may spell one.
fn may_hold_settings(file: &str, text: &str) -> bool {
    !file.ends_with(PROJECT_MARKER)
        || text.contains('\\')
        || SETTINGS_TOOLS.iter().any(|tool| text.contains(tool))
}

/// What Pyrefly says, each file named by its path in the repo: Pyrefly names one by its path in the
/// repo's copy, at one of `roots`.
pub(crate) fn in_repo(said: &str, roots: [&Path; 2]) -> String {
    let mut said = said.to_string();
    for root in roots {
        said = HERE.without_root(&said, &root.to_string_lossy());
    }
    said.replace(OWN_SETTINGS, ".toml")
}

/// Why a run of Pyrefly gave no report, in its own words: from the first error it logs or the place
/// it panicked, else what it says after the last line of its log; how it ended when it says neither.
/// Its log, told to be verbose, comes first and is left out.
fn why_failed(stderr: &str, status: &str, roots: [&Path; 2]) -> String {
    let logged = |line: &&str| {
        let level = line.split_whitespace().next().unwrap_or("");
        ["TRACE", "DEBUG", "INFO", "WARN"].contains(&level)
    };
    let lines: Vec<&str> = stderr.lines().collect();
    let first_error = lines
        .iter()
        .position(|line| line.starts_with("ERROR ") || line.contains(" panicked at "));
    let from = first_error.unwrap_or_else(|| {
        let last_logged = lines.iter().rposition(logged);
        last_logged.map_or(0, |at| at + 1)
    });
    let said: Vec<&str> = lines[from..]
        .iter()
        .copied()
        .filter(|line| !logged(line))
        .collect();
    match in_repo(said.join("\n").trim().trim_start_matches("ERROR "), roots) {
        said if said.is_empty() => format!("it ended with {status}"),
        said => said,
    }
}

/// The first settings file Pyrefly says it cannot read, and why: it checked the code under that one
/// without its settings. Those it takes from mypy's and pyright's are in [`settings_not_taken`].
fn unread_settings(stderr: &str, roots: [&Path; 2]) -> Option<String> {
    let is_of_settings = |line: &&str| {
        let mut names = CONFIG_FILES.iter();
        line.starts_with("ERROR ") && names.any(|name| line.contains(&format!("{name}: ")))
    };
    let said = stderr.lines().map(str::trim).find(is_of_settings)?;
    Some(in_repo(said.trim_start_matches("ERROR "), roots))
}

/// Each file of mypy's or pyright's settings that Pyrefly says it would take and cannot read, a
/// `pyproject.toml` among them, and why. It checks the code under that one as with no settings, in
/// the repo itself too.
fn settings_not_taken(stderr: &str, roots: [&Path; 2]) -> Vec<String> {
    each_once(stderr.lines().filter_map(|line| {
        // `…: While parsing pyright config at <path>: <why>`.
        let (_, said) = line.split_once(NOT_TAKEN)?.1.split_once(" at ")?;
        Some(in_repo(said.trim(), roots))
    }))
}

/// Leaves out of pyright's settings files the folders Pyrefly does not read, as it takes no setting
/// of a file it cannot read. Pyrefly is asked only when one names a folder: the run is given those as
/// arguments, before it can say so itself.
fn drop_folders_not_taken(
    configs: &mut [SettingsFile],
    env: &ProcessEnv,
    program: &str,
    repo: &Path,
    own: &Path,
    python: &[&(String, String)],
) -> Result<(), String> {
    let names_folders = |f: &SettingsFile| !f.is_pyreflys && !own_packages(own, f).is_empty();
    if !configs.iter().any(names_folders) {
        return Ok(());
    }
    let output = output_of(
        command_in(env, program, repo)
            .args(["dump-config", "--verbose", "--skip-interpreter-query", "--"])
            .args(python.iter().map(|(rel, _)| rel.as_str())),
    )
    .map_err(|error| format!("Pyrefly failed: {}", spawn_failure(program, &error)))?;
    let not_taken = settings_not_taken(&String::from_utf8_lossy(&output.stderr), [own, repo]);
    for file in configs {
        let is_named = |said: &String| said.starts_with(&format!("{}: ", file.rel));
        if not_taken.iter().any(is_named) {
            file.folders.clear();
        }
    }
    Ok(())
}

/// The file on disk that a file Pyrefly names in the repo's copy, at one of `roots`, was read from;
/// none for a file of the commit or one outside the copy.
fn file_on_disk<'a>(
    style: PathStyle,
    roots: &[String],
    source: &str,
    ignored: &'a HashMap<String, PathBuf>,
) -> Option<&'a PathBuf> {
    let rel = roots.iter().find_map(|root| style.below(root, source))?;
    ignored.get(&rel)
}

fn run_in(
    scratch: &Path,
    files: &[(String, String)],
    read: &dyn Fn(&str) -> Option<String>,
    program: &str,
    environment: &Environment,
    place: &ScratchPlace,
    repo_dir: &Path,
) -> Result<Checked, String> {
    let repo = scratch.join("repo");
    let out = scratch.join("pysa");
    let mut configs: Vec<SettingsFile> = configs_of(files, &CONFIG_FILES, read)
        .into_iter()
        .map(|(rel, text)| SettingsFile::read(rel, text))
        .collect::<Result<_, _>>()?;
    let given = |rel: &str| Some(configs.iter().find(|f| f.rel == rel)?.text.clone());
    let python = write_repo(&repo, files, &CONFIG_FILES, &given)?;
    let packages = packages_of(environment, place).map(|packages| packages.folders);
    let installed = packages.iter().flatten();
    let texts: Vec<(String, String)> = configs
        .iter()
        .map(|f| (f.rel.clone(), f.text.clone()))
        .collect();
    let ignored = lay_out(
        place.env(),
        repo_dir,
        &repo,
        &texts,
        packages.as_deref().unwrap_or_default(),
    )?;
    // The copy's own folders by the path Pyrefly has of it, its links resolved: by another path a
    // file in one is a second module, outside the repo.
    let own = repo.canonicalize().map_or_else(|_| repo.clone(), plain);
    drop_folders_not_taken(&mut configs, place.env(), program, &repo, &own, &python)?;
    let projects: Vec<(&SettingsFile, Vec<String>)> = projects_of(&configs)
        .into_iter()
        .map(|settings| (settings, own_packages(&own, settings)))
        .collect();
    let named = projects.iter().any(|(_, folders)| !folders.is_empty());
    // A file under no settings file reads the arguments alone, and an argument replaces the folders
    // of every settings file. Were it left without the environment's packages, its import of one
    // could find a folder of the repo instead, also for the code that imports it. A settings file
    // added above it would change how Pyrefly resolves its imports.
    let folders_not_read_for = python
        .iter()
        .map(|(rel, _)| rel)
        .find(|rel| !is_in_a_project(rel, &projects))
        .filter(|_| named && installed.clone().next().is_some())
        .cloned();
    // Pyrefly starts no interpreter, whatever its settings name. In the scratch copy it would ask the
    // first Python on the PATH, never the repo's own.
    let mut environment_args = vec!["--skip-interpreter-query".to_string()];
    let mut stubs = Vec::new();
    if named && folders_not_read_for.is_none() {
        // The folders the project's settings name, then the environment's: the order Pyrefly 1.5.3
        // looks them up in when it asks an interpreter itself.
        for (settings, folders) in &projects {
            let places = each_once(folders.iter().chain(installed.clone()).cloned());
            write_packages(&own, settings, &places)?;
        }
    } else if installed.clone().next().is_some() {
        stubs = stub_folders(&own, &python, &configs)?;
        for place in each_once(stubs.iter().chain(installed.clone()).cloned()) {
            environment_args.push("--site-package-path".to_string());
            environment_args.push(place);
        }
    }
    let mut check = command_in(place.env(), program, &repo);
    check
        .arg("check")
        .arg("--report-pysa")
        .arg(&out)
        .args([
            "--report-pysa-format",
            "json",
            "--output-format",
            "omit-errors",
            "--progress-bar",
            "no",
            // It says no otherwise that it could not read mypy's or pyright's settings.
            "--verbose",
        ])
        .args(CHECK_SETTINGS)
        .args(&environment_args)
        .arg("--")
        .args(python.iter().map(|(rel, _)| rel.as_str()));
    let output = output_of(&mut check)
        .map_err(|error| format!("Pyrefly failed: {}", spawn_failure(program, &error)))?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !out.join("pyrefly.pysa.json").exists() {
        return Err(format!(
            "Pyrefly failed: {}",
            why_failed(&stderr, &output.status.to_string(), [&own, &repo])
        ));
    }
    if let Some(said) = unread_settings(&stderr, [&own, &repo]) {
        return Err(format!("Pyrefly could not read its settings in {said}"));
    }
    let stub_places = stub_places(&own, &python, &configs);
    let mut report = Report::read(HERE, &out, &repo, files, named || !stubs.is_empty())?;
    // A file read from disk is named by its place there, as the copy goes.
    let roots = [&own, &repo].map(|root| root.to_string_lossy().into_owned());
    for source in report.sources.values_mut().flatten() {
        if let Some(file) = file_on_disk(HERE, &roots, source, &ignored.files) {
            *source = file.to_string_lossy().into_owned();
        }
    }
    let folders = projects.iter().flat_map(|(_, folders)| folders);
    let read = folders.filter(|_| folders_not_read_for.is_none());
    Ok(Checked {
        report,
        site_packages: each_once(read.chain(&stub_places).chain(installed).cloned())
            .into_iter()
            .filter(|place| !Path::new(place).starts_with(&own))
            .chain(ignored.places)
            .collect(),
        settings_name_packages: named,
        folders_not_read_for,
        no_environment: packages.as_ref().err().cloned(),
        settings_not_taken: settings_not_taken(&stderr, [&own, &repo]),
    })
}

/// Runs Pyrefly on the repo's Python files, written to a scratch folder with the settings files
/// above them, with the environment chosen for the repo at `repo_dir`, and reads its report.
pub fn run_pyrefly(
    files: &[(String, String)],
    read: &dyn Fn(&str) -> Option<String>,
    program: &str,
    environment: &Environment,
    place: &ScratchPlace,
    repo_dir: &Path,
) -> Result<Checked, String> {
    let scratch = place.make()?;
    run_in(
        scratch.path(),
        files,
        read,
        program,
        environment,
        place,
        repo_dir,
    )
}

/// The settings file Pyrefly reads at the repo's root, as it chooses: the first of [`CONFIG_FILES`]
/// there, a `pyproject.toml` with a `[tool.pyrefly]` table, else the `pyproject.toml` whose table for
/// mypy or pyright it takes; None for Pyrefly's defaults.
pub fn config_of(repo_dir: &Path) -> Option<&'static str> {
    let is_read = |name: &&str| {
        let file = repo_dir.join(name);
        if *name != PROJECT_MARKER {
            return file.is_file();
        }
        std::fs::read_to_string(file)
            .ok()
            .and_then(|text| PyreflySettings::read(name, &text))
            .is_some_and(|settings| settings.present)
    };
    let lends = || {
        std::fs::read_to_string(repo_dir.join(PROJECT_MARKER))
            .is_ok_and(|text| lends_settings(&text))
    };
    let own = CONFIG_FILES.into_iter().find(is_read);
    own.or_else(|| lends().then_some(PROJECT_MARKER))
}

/// The most files of a folder [`held_in`] tells apart.
const MAX_HELD_FILES: usize = 10_000;

/// What a site-packages folder holds, for the layer's record: the distributions installed there; or,
/// for a folder with none, as one of stub files, each file of Python code with its size and the time
/// it was changed, so that a change there makes the layer stale.
pub(crate) fn held_in(place: &str) -> String {
    let installed = distributions(place);
    if !installed.is_empty() {
        return installed.join(", ");
    }
    let mut files: Vec<String> = Vec::new();
    let mut folders = vec![PathBuf::from(place)];
    while let Some(folder) = folders.pop() {
        let mut entries: Vec<_> = std::fs::read_dir(&folder)
            .into_iter()
            .flatten()
            .flatten()
            .collect();
        entries.sort_by_key(std::fs::DirEntry::file_name);
        for entry in entries {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let file = entry.path();
            if kind.is_dir() {
                folders.push(file);
                continue;
            }
            let is_python = file.extension().is_some_and(|e| e == "py" || e == "pyi");
            if !is_python || files.len() >= MAX_HELD_FILES {
                continue;
            }
            let facts = std::fs::metadata(&file).ok();
            let changed = facts.as_ref().and_then(|m| m.modified().ok());
            let changed = changed.and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
            files.push(format!(
                "{} ({} bytes, {})",
                file.strip_prefix(place).unwrap_or(&file).display(),
                facts.map_or(0, |m| m.len()),
                changed.map_or(0, |t| t.as_nanos()),
            ));
        }
    }
    if files.is_empty() {
        return "none".to_string();
    }
    files.join(", ")
}

/// The installed distributions a site-packages folder lists, by their metadata folders' names.
fn distributions(place: &str) -> Vec<String> {
    let mut out: Vec<String> = std::fs::read_dir(place)
        .map(|entries| {
            entries
                .filter_map(|e| e.ok()?.file_name().into_string().ok())
                .filter(|n| n.ends_with(".dist-info") || n.ends_with(".egg-info"))
                .collect()
        })
        .unwrap_or_default();
    out.sort();
    out
}

/// Pyrefly, the type-based tool for Python.
pub struct PyreflyTool {
    copy: ToolCopy,
}

/// Pyrefly opened with the `pyrefly` the find order found, and the environment chosen for the repo.
struct OpenedPyrefly {
    program: String,
    environment: Environment,
    scratch: ScratchPlace,
    repo_dir: PathBuf,
}

impl OpenedPyrefly {
    fn run(
        &self,
        files: &[(String, String)],
        read: &dyn Fn(&str) -> Option<String>,
    ) -> Result<Checked, String> {
        run_pyrefly(
            files,
            read,
            &self.program,
            &self.environment,
            &self.scratch,
            &self.repo_dir,
        )
    }
}

impl OpenedTool for OpenedPyrefly {
    fn answer(&self, input: &ToolInput, sink: &mut dyn ToolSink) -> Result<Answered, String> {
        answer_with_scripts(input, sink, |input, sink| self.answer_files(input, sink))
    }
}

impl OpenedPyrefly {
    /// Answers for files whose names all end in `.py`.
    fn answer_files(&self, input: &ToolInput, sink: &mut dyn ToolSink) -> Result<Answered, String> {
        let modules = PythonModules::chosen(PythonTool::Pyrefly, self.scratch.env())?;
        let mut checked = self.run(&input.files, input.read)?;
        checked.report.aliases = modules.aliases;
        if let Some(why) = &checked.no_environment {
            let read = if checked.settings_name_packages {
                "of the installed packages, only those in the folders site-package-path names are read"
            } else {
                "calls into installed packages are left unresolved"
            };
            sink.note(&format!("{NO_ENVIRONMENT}: {why}; {read}"));
        }
        if let Some(file) = &checked.folders_not_read_for {
            sink.note(&format!(
                "the folders site-package-path names were not read: {file} is under no settings file of Pyrefly's, so all code reads the environment's packages alone"
            ));
        }
        if let Some(said) = checked.settings_not_taken.first() {
            let others = match checked.settings_not_taken.len() {
                1 => String::new(),
                2 => " (and those in 1 other file)".to_string(),
                n => format!(" (and those in {} other files)", n - 1),
            };
            sink.note(&format!(
                "settings for mypy or pyright it could not read are left out, as they are in the repo itself: {said}{others}"
            ));
        }
        sink.read_from(&checked.site_packages);
        if let Some(accesses) = &input.accesses {
            sink.accessed(answer_accesses(
                &input.nodes,
                accesses,
                &input.files,
                &checked.report,
            ));
        }
        let constructions = if modules.construction {
            Constructions::read(&input.files, &checked.report)
        } else {
            Constructions::off()
        };
        let mut answers = answer_calls(
            &input.nodes,
            &input.calls,
            &input.files,
            &checked.report,
            &constructions,
        );
        let again = |files: &[(String, String)]| {
            self.run(files, input.read).map(|c| {
                let mut report = c.report;
                report.aliases = modules.aliases;
                Box::new(report) as Box<dyn PythonTypes>
            })
        };
        let again: RunAgain = &again;
        let second = if modules.fixtures {
            crate::pytest_fixtures::answer_fixtures(
                input,
                &checked.report,
                &constructions,
                again,
                &mut answers,
                modules.contextmanager,
            )
        } else {
            None
        };
        if modules.values {
            crate::python_values::answer_values(
                input,
                &checked.report,
                second.as_ref(),
                &mut answers,
                crate::python_values::Infer {
                    returns: modules.returns,
                    attributes: modules.attributes,
                },
            );
        }
        if modules.rebound
            && let Some(overlay) = crate::python_own::rebound_overlay(&input.files)
        {
            crate::python_own::answer_again(input, &overlay, again, &constructions, &mut answers);
        }
        Ok(Answered::Answers(answers))
    }
}

impl LanguageTool for PyreflyTool {
    fn name(&self) -> &str {
        "Pyrefly"
    }

    fn copy(&self) -> &ToolCopy {
        &self.copy
    }

    fn reads(&self, path: &str) -> bool {
        reads_file(path)
    }

    /// Such a file is in the scratch copy under a name that ends in `.py` (python_scripts.rs).
    fn reads_unnamed(&self) -> bool {
        true
    }

    fn open(&self, repo_dir: &Path, found: &FoundCopy, places: &CopyPlaces) -> Opened {
        let scratch = match ScratchPlace::open(places, Some(repo_dir)) {
            Ok(scratch) => scratch,
            Err(why) => return Opened::Unavailable(why),
        };
        Opened::Tool(Box::new(OpenedPyrefly {
            program: found.path.clone(),
            environment: environment_of(repo_dir, places),
            scratch,
            repo_dir: repo_dir.to_path_buf(),
        }))
    }

    /// Pyrefly's version, the settings each check runs with, the settings files it is given, so a
    /// layer built when it was given fewer is stale, the one it reads at the repo's root, the environment chosen for the repo, and each site-packages folder it read with the distributions installed there.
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
        let version =
            output_of(command_in_own_folder(&copy_places.env, &found.path).arg("--version"))
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .filter(|v| !v.is_empty());
        let mut lines = vec![
            format!("pyrefly: {}", version.as_deref().unwrap_or("none")),
            format!("check: {}", CHECK_SETTINGS.join(" ")),
            format!("settings files: {}", CONFIG_FILES.join(", ")),
            format!(
                "config: {}",
                config_of(repo_dir).unwrap_or("none (Pyrefly's defaults)")
            ),
            environment_of(repo_dir, copy_places).describe(),
        ];
        for place in places {
            lines.push(format!("site-packages {place}: {}", held_in(place)));
        }
        BuiltWith {
            packages: lines.join("\n"),
        }
    }
}

/// Pyrefly's release for each machine ty's release covers: its wheel on PyPI, whose
/// `pyrefly-1.5.3.data/scripts/` holds the program; each sha256 is PyPI's.
pub fn pyrefly_pin() -> ToolRelease {
    let asset = |path: &str, platform: &str, sha256: &str| ReleaseAsset {
        url: format!(
            "https://files.pythonhosted.org/packages/{path}/pyrefly-{PYREFLY_RELEASE}-py3-none-{platform}.whl"
        ),
        archive: ReleaseArchive::Zip {
            from: format!("pyrefly-{PYREFLY_RELEASE}.data/scripts/"),
            to: "bin/".to_string(),
        },
        sha256: Some(sha256.to_string()),
        sha512: None,
    };
    ToolRelease {
        version: PYREFLY_RELEASE.to_string(),
        page: format!("https://pypi.org/project/pyrefly/{PYREFLY_RELEASE}/"),
        assets: [
            (
                "darwin-arm64",
                asset(
                    "0a/f3/a73b59215bfce2013b620aaa421f8c87dd5fcb91a3e5a9edfe47ff73751b",
                    "macosx_11_0_arm64",
                    "7851870a932bac8d3db37ffc3da56ed3a817c9a577bbb3cd6a36d1ec3687b116",
                ),
            ),
            (
                "darwin-x64",
                asset(
                    "e5/77/9fc64a0fc287ce5fbd4f41fb4a281f996cb6dabf5780e614e6d342ce4d9e",
                    "macosx_10_12_x86_64",
                    "906d8eef3c02c3b0663755208acf60ef289a5191d7cadfc77e06b88f580fa65d",
                ),
            ),
            (
                "linux-x64",
                asset(
                    "c9/2e/d210f13b876f9331754decc79737795a9079dfc5e57ed186ea7a63885302",
                    "manylinux2014_x86_64.manylinux_2_17_x86_64",
                    "207bd2875664e8c124c6dad1d1b5dbba2455b5a3e66a88aa615ff80ef7d22ed6",
                ),
            ),
            (
                "linux-arm64",
                asset(
                    "8b/05/34e2c9c49a33810cf34a36d6a2160a54243ca3fd242824ced649eb4ef7ef",
                    "manylinux2014_aarch64.manylinux_2_17_aarch64",
                    "1ab1da13f0d66deea53fec30bdf5c03de6f5e3be3f9c077ac872f6abb3c6e1e0",
                ),
            ),
            (
                "win32-x64",
                asset(
                    "29/d5/b2255f54603e6ef65fc10820c345192fc05f2b3365770c0ee9dcafc7d780",
                    "win_amd64",
                    "329ccda2802749d3cf4f5c8692bba9fed4f2a0d357fb3cec30f4643678d136ef",
                ),
            ),
            (
                "win32-arm64",
                asset(
                    "86/fa/ba1eea382d59ac37884875f2a85780d955516bd1f847dbd7ae6fe694f95f",
                    "win_arm64",
                    "1d0b64b3234e708377c7adf5a6d6de723a62fb95c8c2dc01f5626f03b1202ebd",
                ),
            ),
        ]
        .into_iter()
        .map(|(machine, asset)| (machine.to_string(), asset))
        .collect(),
        every_machine: None,
    }
}

/// Pyrefly: the user's own `pyrefly` at a version code-graph supports, else code-graph's pinned copy.
pub static PYREFLY_TOOL: LazyLock<PyreflyTool> = LazyLock::new(|| PyreflyTool {
    copy: ToolCopy::Program(ProgramCopy {
        program: PYREFLY.to_string(),
        what: "the `pyrefly` command".to_string(),
        version_args: vec!["--version".to_string()],
        env: Vec::new(),
        report: Box::new(|output| output.stdout.trim().to_string()),
        lowest: format!("Pyrefly {LOWEST_PYREFLY}"),
        supported: Box::new(supported_pyrefly),
        user_places: Some(Box::new(crate::copy::installer_places)),
        program_installs: true,
        release: Some(pyrefly_pin()),
    }),
});

#[cfg(test)]
mod tests {
    use super::*;
    use crate::go::new_folder;
    use serde_json::json;

    #[test]
    fn supported_pyreflys_start_at_1_5() {
        assert!(supported_pyrefly("pyrefly 1.5.3"));
        assert!(supported_pyrefly("pyrefly 2.0.0"));
        assert!(!supported_pyrefly("pyrefly 0.44.1"));
        assert!(!supported_pyrefly("pyrefly"));
        assert!(!supported_pyrefly("something 1.9"));
    }

    #[test]
    fn pysa_places_are_utf8_bytes_and_calls_utf16() {
        let text = Text::new("é = 1\n  𝔸(x)\n");
        // `𝔸` is 4 bytes and 2 UTF-16 units: line 2, byte column 3 is it.
        let at = text.at(2, 3).unwrap();
        assert_eq!(text.chars[at], '𝔸');
        assert_eq!(text.of_unit(text.units[at]), Some(at));
        assert_eq!(text.arguments_end(at + 1), Some(at + 4));
    }

    #[test]
    fn a_call_of_an_aliased_name_ends_at_the_name_written() {
        // `from ._types import is_prepared as _is_prepared`: Python runs `is_prepared` at
        // `_is_prepared(r)`; the graph names the call `is_prepared`, Pyrefly places it by `_is_prepared`.
        let source = "assert _is_prepared(r)\n";
        let text = Text::new(source);
        let start = source.find('_').unwrap();
        let end = start + "_is_prepared".len();
        assert_eq!(text.name_end(start), end);
        assert_eq!(text.arguments_end(text.name_end(start)), Some(end + 3));
        // Ended by the graph's name, the call has no argument list to end with, and no site.
        assert_eq!(text.arguments_end(start + "is_prepared".len()), None);
        // A name written as the graph names it ends where it did.
        let plain = Text::new("json(x)");
        assert_eq!(plain.name_end(0), "json".len());
    }

    #[test]
    fn a_call_through_an_import_alias_resolves_with_the_aliases_module() {
        // `from x import json as json_response`, then `json_response(1)`: the graph names the call
        // `json`, the def Python runs; Pyrefly's report places it by `json_response`.
        let lib = "def json(b):\n    return b\n";
        let use_ = "from x import json as json_response\ndef h():\n    return json_response(1)\n";
        let files = [
            ("x.py".to_string(), lib.to_string()),
            ("use.py".to_string(), use_.to_string()),
        ];
        let nodes = [
            ToolNode {
                path: "x.py".to_string(),
                name: "json".to_string(),
                start: 1,
                end: 2,
            },
            ToolNode {
                path: "use.py".to_string(),
                name: "h".to_string(),
                start: 2,
                end: 3,
            },
        ];
        let start = use_.rfind("json_response").unwrap();
        let calls = [ToolCall {
            path: "use.py".to_string(),
            pos: start as u32,
            name: "json".to_string(),
            in_macro: false,
            read: false,
        }];
        let mut report = Report {
            modules: HashMap::from([(0, "x.py".to_string()), (1, "use.py".to_string())]),
            checked: HashSet::from(["x.py".to_string(), "use.py".to_string()]),
            ..Report::default()
        };
        report.defs.insert(
            (0, "json".to_string()),
            Def {
                name: "json".to_string(),
                line: Some(1),
                class: None,
                overrides: None,
            },
        );
        report.sites.insert(
            "use.py".to_string(),
            vec![Site {
                start,
                end: use_.rfind(')').unwrap() + 1,
                kind: SiteKind::Call,
                data: false,
                targets: vec![Target {
                    module: 0,
                    function: "json".to_string(),
                    overrides: false,
                    receiver: None,
                    constructs: false,
                }],
                named: Vec::new(),
            }],
        );
        let mut answer = |aliases: bool| {
            report.aliases = aliases;
            answer_calls(&nodes, &calls, &files, &report, &Constructions::off()).remove(0)
        };
        assert_eq!(
            answer(true),
            ToolAnswer::Resolved {
                nodes: vec![0],
                may: Vec::new()
            }
        );
        // With the module off, the call's name ends inside `json_response`: no site, no answer.
        assert!(!matches!(answer(false), ToolAnswer::Resolved { .. }));
    }

    #[test]
    fn an_argument_list_ends_past_its_strings_and_comments() {
        let text = Text::new("f (a, ')', \"\"\"(\"\"\", # (\n b)  \n");
        assert_eq!(text.arguments_end(1), Some(text.chars.len() - 3));
        assert_eq!(Text::new("deco\ndef f(): pass").arguments_end(4), None);
    }

    #[test]
    fn settings_files_are_read() {
        assert!(reads_file("pyrefly.toml"));
        assert!(reads_file("a/b/pyproject.toml"));
        assert!(reads_file(".pyrefly.toml"));
        assert!(reads_file("a/mypy.ini"));
        assert!(reads_file("a/pyrightconfig.json"));
        for other in [
            "setup.cfg",
            "tox.ini",
            ".mypy.ini",
            "a/basedpyrightconfig.json",
        ] {
            assert!(!reads_file(other), "{other}");
        }
    }

    #[test]
    fn pyrefly_installs_from_its_pin_one_wheel_for_each_machine_ty_covers() {
        let ToolCopy::Program(copy) = PYREFLY_TOOL.copy() else {
            panic!("a program");
        };
        assert_eq!(copy.program, "pyrefly");
        assert!(copy.program_installs);
        let pin = copy.release.as_ref().expect("a release");
        assert_eq!(pin.version, "1.5.3");
        let ty = crate::ty::ty_pin();
        let mut machines: Vec<&String> = pin.assets.keys().collect();
        let mut ty_machines: Vec<&String> = ty.assets.keys().collect();
        machines.sort();
        ty_machines.sort();
        assert_eq!(machines, ty_machines);
        for asset in pin.assets.values() {
            assert!(asset.url.ends_with(".whl"), "{}", asset.url);
            assert!(
                asset.url.contains("/pyrefly-1.5.3-py3-none-"),
                "{}",
                asset.url
            );
            assert!(asset.sha256.as_deref().is_some_and(|s| s.len() == 64));
            assert_eq!(
                asset.archive,
                ReleaseArchive::Zip {
                    from: "pyrefly-1.5.3.data/scripts/".to_string(),
                    to: "bin/".to_string()
                }
            );
        }
        assert!(supported_pyrefly(&format!("pyrefly {PYREFLY_RELEASE}")));
    }

    #[cfg(unix)]
    #[test]
    fn the_version_is_asked_in_the_programs_folder() {
        let tool = crate::spawn::recorder::Recorder::new("pyrefly", "echo 'pyrefly 9.9.9'");
        let found = FoundCopy {
            whose: "user".to_string(),
            path: tool.program.clone(),
            version: String::new(),
            note: None,
        };
        let repo = Path::new("/nowhere");
        let built = PYREFLY_TOOL.built_with(repo, &[], &found, &CopyPlaces::default());
        assert!(built.packages.starts_with("pyrefly: pyrefly 9.9.9\n"));
        // A layer built when Pyrefly was given fewer settings files is stale by this line.
        let given = "\nsettings files: pyrefly.toml, .pyrefly.toml, pyproject.toml, mypy.ini, pyrightconfig.json\n";
        assert!(built.packages.contains(given));
        tool.assert_started_in_own_folder(1);
    }

    /// Whether Pyrefly is not started because this settings file names a program.
    fn names_a_program(file: &str, text: &str) -> bool {
        SettingsFile::read(file.to_string(), text.to_string())
            .is_err_and(|why| why.starts_with(&format!("{file} names a program for Pyrefly")))
    }

    #[test]
    fn settings_that_name_a_program_are_told_from_the_rest() {
        let toml = |text: &str| {
            let dotted = names_a_program("a/.pyrefly.toml", text);
            assert_eq!(names_a_program("a/pyrefly.toml", text), dotted, "{text}");
            dotted
        };
        for text in [
            "[build-system]\ntype = \"custom\"\n",
            "build-system = { type = \"buck\" }\n",
            "script-command = [\"run\"]\n",
            "\"script_command\" = [\"run\"]\n",
            "extends = \"other.toml\"\n",
            "\"\\u0065xtends\" = \"other.toml\"\n",
            "\"script\\U0000002Dcommand\" = [\"run\"]\n",
        ] {
            assert!(toml(text), "{text}");
        }
        assert!(!toml(
            "search-path = [\"src\"]\npython-version = \"3.12\"\n"
        ));
        assert!(!toml("\"search\\u002Dpath\" = [\"extends\"]\n"));
        assert!(!toml("python-interpreter-path = \"/p\"\n"));
        assert!(!toml("python-interpreter-find-command = [\"run\"]\n"));
        let project = |text: &str| names_a_program("pyproject.toml", text);
        let packaging = "[build-system]\nrequires = [\"hatchling\"]\n";
        assert!(!project(packaging));
        assert!(!project(&format!(
            "{packaging}[tool.pyrefly]\nsearch-path = [\"src\"]\n"
        )));
        for text in [
            "[tool.pyrefly.build-system]\ntype = \"custom\"\n",
            "[tool.pyrefly]\nbuild-system.type = \"custom\"\n",
            "[tool]\npyrefly = { script-command = [\"run\"] }\n",
        ] {
            assert!(project(&format!("{packaging}{text}")), "{text}");
        }
    }

    #[test]
    fn only_pyreflys_own_keys_name_a_program_for_it() {
        let project = |text: &str| names_a_program("a/pyproject.toml", text);
        let own = "[tool.pyrefly]\nsearch-path = [\"src\"]\n";
        for other in [
            "[tool.ruff]\nextends = \"ruff.toml\"\n",
            "[tool.ruff]\n\"\\u0065xtends\" = \"ruff.toml\"\n",
            "[tool.\"r\\u0075ff\"]\nextends = \"ruff.toml\"\n",
            "[tool]\nruff = { extends = \"ruff.toml\" }\n",
            "tool.ruff.extends = \"ruff.toml\"\n",
            "[project]\ndescription = \"\"\"\n[tool.pyrefly]\nextends = 'x'\n\"\"\"\n",
            "# extends = \"x\"\n",
        ] {
            assert!(!project(&format!("{other}{own}")), "{other}");
        }
        for text in [
            "[tool.pyrefly]\nextends = \"x.toml\"\n",
            "[tool.pyrefly]\n'extends' = \"x.toml\"\n",
            "[tool.pyrefly]\n\"\\u0065xtends\" = \"x.toml\"\n",
            "[ tool . \"pyrefly\" ]\nextends = \"x.toml\"\n",
            "[\"\\u0074ool\".pyrefly]\nextends = \"x.toml\"\n",
            "[tool]\npyrefly.extends = \"x.toml\"\n",
            "tool = { pyrefly = { extends = \"x.toml\" } }\n",
            "tool.pyrefly.extends = \"x.toml\"\n",
            "[[tool.pyrefly.build-system]]\ntype = \"custom\"\n",
        ] {
            assert!(project(text), "{text}");
        }
    }

    #[test]
    fn a_settings_file_not_read_as_toml_stops_pyrefly_unless_it_cannot_hold_settings() {
        let read = |file: &str, text: &str| SettingsFile::read(file.to_string(), text.to_string());
        for (file, text) in [
            // Not read as TOML 1.0, though Pyrefly reads it as TOML 1.1.
            (
                "a/pyproject.toml",
                "[tool]\npyrefly = {\n  extends = \"x.toml\",\n}\n",
            ),
            ("pyproject.toml", "[tool.pyrefly]\nsearch-path = [\n"),
            (
                "pyproject.toml",
                "[\"\\x74ool\".pyrefly]\nextends = \"x.toml\"\n",
            ),
            ("pyproject.toml", "[tool.\"\\u0070yrefl\\u0079\"\n"),
            ("pyrefly.toml", "search-path = [\n"),
            ("a/.pyrefly.toml", "search-path = [\n"),
            // Pyrefly takes mypy's and pyright's settings when it has none of its own.
            (
                "pyproject.toml",
                "[x]\na = {\n  b = 1,\n}\n[tool.mypy]\nmypy_path = \"libs\"\n",
            ),
            (
                "a/pyproject.toml",
                "[x]\na = {\n  b = 1,\n}\n[tool.pyright]\nextraPaths = [\"libs\"]\n",
            ),
            (
                "pyproject.toml",
                "[tool]\nbasedpyright = {\n  extraPaths = [\"libs\"],\n}\n",
            ),
            (
                "pyproject.toml",
                "[tool.\"m\\u0079py\"]\nmypy_path = \"libs\"\n[x\n",
            ),
        ] {
            let why = read(file, text).err();
            let expected = format!(
                "{file} is not read as TOML 1.0 and may hold Pyrefly's settings, so Pyrefly was not started"
            );
            assert_eq!(why, Some(expected), "{text}");
        }
        let other = read("pyproject.toml", "[tool.ruff\n").unwrap();
        assert!(!other.is_pyreflys);
        assert_eq!(other.text, "[tool.ruff]\n");
        assert_eq!(read("pyproject.toml", "[project\n").unwrap().text, "");
    }

    #[test]
    fn a_settings_file_pyrefly_cannot_read_is_named_and_a_warning_is_not() {
        let stderr = " WARN /s/repo/pyrefly.toml: Extra keys found in config: a\n\
            ERROR /s/repo/a b/pyrefly.toml: While loading extended config `/s/repo/a b/pyrefly.own.toml`: TOML parse error at line 1, column 13\n";
        let said =
            |text: &str| unread_settings(text, [Path::new("/r/s/repo"), Path::new("/s/repo")]);
        assert_eq!(
            said(stderr).unwrap(),
            "a b/pyrefly.toml: While loading extended config `a b/pyrefly.toml`: TOML parse error at line 1, column 13"
        );
        assert_eq!(said(stderr.lines().next().unwrap()), None);
        assert_eq!(said("ERROR something else\n"), None);
        let dotted = "ERROR /s/repo/.pyrefly.toml: While loading extended config `/s/repo/.pyrefly.own.toml`: no\n";
        assert_eq!(
            said(dotted).unwrap(),
            ".pyrefly.toml: While loading extended config `.pyrefly.toml`: no"
        );
        let not_taken = "DEBUG Failed to migrate nearby mypy/pyright config; falling back to Basic preset: While trying to read mypy config at /s/repo/a/mypy.ini: line 1: no closing bracket\n";
        assert_eq!(said(not_taken), None);
        assert_eq!(
            settings_not_taken(
                &not_taken.repeat(2),
                [Path::new("/r/s/repo"), Path::new("/s/repo")]
            ),
            ["a/mypy.ini: line 1: no closing bracket"]
        );
    }

    #[test]
    fn a_failed_run_gives_pyreflys_own_error_without_its_log() {
        let roots = [Path::new("/r/s/repo"), Path::new("/s/repo")];
        let why = |stderr: &str| why_failed(stderr, "signal: 9 (SIGKILL)", roots);
        let log = "DEBUG Checking 1 files (listing took 0.00s)\n INFO Running\n WARN Slow\n";
        // What Pyrefly 1.5.3 writes when it cannot write its report, and when it cannot start to check.
        let last = "When creating directory `/s/repo/x`: Operation not permitted (os error 1)\n";
        let said = "When creating directory `x`: Operation not permitted (os error 1)";
        assert_eq!(why(&format!("{log}{last}")), said);
        assert_eq!(why(last), said);
        let config = "ERROR /s/repo/pyrefly.toml: TOML parse error\n  |\nunclosed array\n\nFatal configuration error\n";
        assert_eq!(
            why(&format!("{log}{config}{log}")),
            "pyrefly.toml: TOML parse error\n  |\nunclosed array\n\nFatal configuration error"
        );
        let panicked = "thread 'main' (1) panicked at crates/x.rs:1:2:\nno entry\n";
        assert_eq!(
            why(&format!("{log}{panicked}{log}")),
            panicked.trim(),
            "a line another thread logs after it is left out"
        );
        assert_eq!(why(log), "it ended with signal: 9 (SIGKILL)");
        assert_eq!(why(""), "it ended with signal: 9 (SIGKILL)");
    }

    #[test]
    fn a_folder_of_stub_files_is_recorded_by_its_files_and_an_environment_by_its_distributions() {
        let folder = new_folder(&std::env::temp_dir(), "code-graph-pyrefly-held-").unwrap();
        let place = folder.to_string_lossy().into_owned();
        assert_eq!(held_in(&place), "none");
        std::fs::create_dir_all(folder.join("own")).unwrap();
        std::fs::write(folder.join("own/notes.txt"), "x").unwrap();
        assert_eq!(held_in(&place), "none");
        std::fs::write(folder.join("own/a.py"), "x = 1\n").unwrap();
        let first = held_in(&place);
        assert!(first.contains("a.py (6 bytes, "), "{first}");
        std::fs::write(folder.join("own/a.py"), "x = 12\n").unwrap();
        assert_ne!(held_in(&place), first);
        std::fs::create_dir_all(folder.join("own-1.0.dist-info")).unwrap();
        let installed = held_in(&place);
        let _ = std::fs::remove_dir_all(&folder);
        assert_eq!(installed, "own-1.0.dist-info");
        assert_eq!(held_in("/nowhere/site"), "none");
    }

    #[test]
    fn the_settings_file_read_at_the_root_may_be_a_pyproject_with_another_tools_table() {
        let root = new_folder(&std::env::temp_dir(), "code-graph-pyrefly-config-").unwrap();
        let write = |name: &str, text: &str| std::fs::write(root.join(name), text).unwrap();
        write(PROJECT_MARKER, "[tool.ruff]\n");
        let ruff = config_of(&root);
        write(PROJECT_MARKER, "[tool.mypy]\n");
        let mypy = config_of(&root);
        write(PYRIGHT_SETTINGS, "{}");
        let pyright = config_of(&root);
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(ruff, None);
        assert_eq!(mypy, Some(PROJECT_MARKER));
        assert_eq!(pyright, Some(PYRIGHT_SETTINGS));
    }

    #[test]
    fn a_files_settings_are_the_ones_pyrefly_takes() {
        let ruff = "[tool.ruff]\n";
        let mypy = "[tool.mypy]\n";
        let pyreflys = "[tool.pyrefly]\n";
        // What runs of Pyrefly 1.5.3 on `s/app.py` show: the settings files, and the one it takes.
        let cases: [(&[(&str, &str)], &str); 17] = [
            (
                &[("pyrefly.toml", ""), (".pyrefly.toml", "")],
                "pyrefly.toml",
            ),
            (
                &[(".pyrefly.toml", ""), ("pyproject.toml", pyreflys)],
                ".pyrefly.toml",
            ),
            (
                &[("pyproject.toml", pyreflys), ("mypy.ini", "")],
                "pyproject.toml",
            ),
            (
                &[("mypy.ini", ""), ("pyrightconfig.json", "{}")],
                "mypy.ini",
            ),
            (&[("pyproject.toml", mypy), ("mypy.ini", "")], "mypy.ini"),
            (
                &[("pyproject.toml", mypy), ("pyrightconfig.json", "{}")],
                "pyrightconfig.json",
            ),
            (
                &[("pyproject.toml", ""), ("pyrightconfig.json", "{}")],
                "pyrightconfig.json",
            ),
            // Pyrefly's own in a parent folder comes before another tool's beside the code.
            (
                &[(".pyrefly.toml", ""), ("s/mypy.ini", "")],
                ".pyrefly.toml",
            ),
            (
                &[("pyproject.toml", pyreflys), ("s/pyrightconfig.json", "{}")],
                "pyproject.toml",
            ),
            (
                &[("pyrefly.toml", ""), ("s/.pyrefly.toml", "")],
                "s/.pyrefly.toml",
            ),
            (
                &[("mypy.ini", ""), ("s/pyrightconfig.json", "{}")],
                "s/pyrightconfig.json",
            ),
            (
                &[("mypy.ini", ""), ("s/pyproject.toml", "")],
                "s/pyproject.toml",
            ),
            (&[("pyproject.toml", ""), ("s/mypy.ini", "")], "s/mypy.ini"),
            // So does a parent's pyproject.toml with a table for mypy, pyright or ruff.
            (
                &[("pyproject.toml", mypy), ("s/mypy.ini", "")],
                "pyproject.toml",
            ),
            (
                &[("pyproject.toml", ruff), ("s/pyrightconfig.json", "{}")],
                "pyproject.toml",
            ),
            (
                &[
                    ("pyproject.toml", ruff),
                    ("mypy.ini", ""),
                    ("s/pyrightconfig.json", "{}"),
                ],
                "mypy.ini",
            ),
            (
                &[("pyproject.toml", ruff), ("s/pyproject.toml", mypy)],
                "s/pyproject.toml",
            ),
        ];
        let python = [("s/app.py".to_string(), String::new())];
        for (settings, taken) in cases {
            let read = |rel: &str| {
                let (_, text) = settings.iter().find(|(name, _)| *name == rel)?;
                Some(text.to_string())
            };
            let configs: Vec<SettingsFile> = configs_of(&python, &CONFIG_FILES, &read)
                .into_iter()
                .map(|(rel, text)| SettingsFile::read(rel, text).unwrap())
                .collect();
            let found = settings_above("s/app.py", &configs).map(|f| f.rel.as_str());
            assert_eq!(found, Some(taken), "{settings:?}");
        }
        assert!(settings_above("s/app.py", &[]).is_none());
    }

    #[test]
    fn a_pyproject_not_read_marks_a_root_as_its_text_does() {
        let marks = |text: &str| {
            let file = SettingsFile::read("pyproject.toml".to_string(), text.to_string());
            file.unwrap().marks_root
        };
        assert!(marks("[tool.ruff\n"));
        assert!(!marks("[project\n"));
        assert!(!marks("# [tool.ruff]\n[tool.basedpyright]\n"));
    }

    #[test]
    fn each_project_has_the_folders_its_own_settings_file_names() {
        let repo = new_folder(&std::env::temp_dir(), "code-graph-pyrefly-folders-").unwrap();
        let repo = repo.canonicalize().unwrap();
        for dir in ["vendor", "app/vendor", "installed"] {
            std::fs::create_dir_all(repo.join(dir)).unwrap();
        }
        let installed = repo.join("installed").to_string_lossy().into_owned();
        let read = |rel: &str| match rel {
            "app/pyproject.toml" => {
                Some("[tool.pyrefly]\nsite-package-path = ['vendor', '../vendor']\n".into())
            }
            "pyrefly.toml" => Some(format!(
                "site-package-path = [\n  'vendor',\n  'gone',\n  '{installed}',\n]\n"
            )),
            // Pyrefly prefers the folder's pyrefly.toml.
            "pyproject.toml" => Some("[tool.pyrefly]\nsite-package-path = ['app']\n".into()),
            "bare/pyproject.toml" => Some("[tool.pyrefly]\n".into()),
            "other/pyproject.toml" => Some("[project]\nname = 'other'\n".into()),
            _ => None,
        };
        let files = ["app/main.py", "bare/main.py", "other/main.py"]
            .map(|file| (file.to_string(), String::new()));
        let configs: Vec<SettingsFile> = configs_of(&files, &CONFIG_FILES, &read)
            .into_iter()
            .map(|(rel, text)| SettingsFile::read(rel, text).unwrap())
            .collect();
        let found: HashMap<&str, Vec<String>> = projects_of(&configs)
            .into_iter()
            .map(|settings| (settings.folder(), own_packages(&repo, settings)))
            .collect();
        let _ = std::fs::remove_dir_all(&repo);
        let at = |dirs: &[&str]| -> Vec<String> {
            let paths = dirs.iter().map(|dir| repo.join(dir));
            paths.map(|p| p.to_string_lossy().into_owned()).collect()
        };
        let expected = HashMap::from([
            ("", at(&["vendor", "installed"])),
            ("app", at(&["app/vendor", "vendor"])),
            ("bare", Vec::new()),
        ]);
        assert_eq!(found, expected);
    }

    #[test]
    fn a_file_is_in_a_project_when_a_settings_file_is_above_it() {
        let toml = |rel: &str| SettingsFile::read(rel.to_string(), String::new()).unwrap();
        let [one, two, root] =
            ["one/pyrefly.toml", "two/in/pyrefly.toml", "pyrefly.toml"].map(toml);
        let projects = [&one, &two].map(|settings| (settings, Vec::new()));
        for file in ["one/a.py", "one/b/a.py", "two/in/b/a.py"] {
            assert!(is_in_a_project(file, &projects), "{file}");
        }
        for file in ["a.py", "one.py", "onemore/a.py", "two/a.py"] {
            assert!(!is_in_a_project(file, &projects), "{file}");
        }
        assert!(is_in_a_project("a.py", &[(&root, Vec::new())]));
    }

    #[test]
    fn folders_are_written_as_toml_strings() {
        let folders =
            ["/a b/\"q\"", "C:\\new\\x", "/é/日本", "/tab\t\u{1}\u{7f}"].map(str::to_string);
        let text = format!("site-package-path = {}\n", toml_strings(&folders));
        assert_eq!(
            text,
            "site-package-path = [\"/a b/\\\"q\\\"\",\"C:\\\\new\\\\x\",\"/é/日本\",\"/tab\\t\\u0001\\u007F\"]\n"
        );
        assert!(PyreflySettings::read("pyrefly.toml", &text).is_some());
    }

    #[test]
    fn a_report_with_windows_paths_names_the_repos_files() {
        let folder = new_folder(&std::env::temp_dir(), "code-graph-pyrefly-windows-").unwrap();
        let write = |rel: &str, value: Value| {
            let file = folder.join(rel);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, value.to_string()).unwrap();
        };
        write(
            "pyrefly.pysa.json",
            serde_json::json!({ "format_version": 1, "modules": [
                { "module_id": 1, "module_name": "libs.ext", "is_internal": true, "info_filename": "1.json",
                  "source_path": { "FileSystem": r"C:\s\repo\libs\ext.py" } },
                { "module_id": 2, "module_name": "ext", "source_path": { "FileSystem": r"c:\s\repo\libs/ext.py" } },
                { "module_id": 3, "module_name": "app", "is_internal": true, "info_filename": "3.json",
                  "source_path": { "FileSystem": r"\\?\C:\s\repo\app.py" } },
                { "module_id": 4, "module_name": "other", "source_path": { "FileSystem": r"C:\s\repo2\app.py" } },
            ] }),
        );
        write(
            "call_graphs/3.json",
            serde_json::json!({ "call_graphs": { "f": { "2:1-2:5": { "Call": { "call_targets": [
                { "target": { "Function": { "module_id": 2, "function_id": "go" } } },
            ] } } } } }),
        );
        write(
            "errors.json",
            serde_json::json!({ "errors": [
                { "module_path": { "FileSystem": r"C:\s\repo\app.py" }, "location": "2:1-2:3", "kind": "unbound-name" },
            ] }),
        );
        let files = [
            ("libs/ext.py".to_string(), "def go(): ...\n".to_string()),
            ("app.py".to_string(), "import ext\ngo()\n".to_string()),
        ];
        let root = Path::new(r"C:\s\repo");
        let report = Report::read(PathStyle::Windows, &folder, root, &files, true);
        let _ = std::fs::remove_dir_all(&folder);
        let report = report.unwrap();
        assert_eq!(report.names["libs/ext.py"], "libs.ext");
        assert_eq!(report.names["app.py"], "app");
        assert_eq!(report.sites["app.py"][0].targets[0].module, 1);
        assert_eq!(report.errors["app.py"].len(), 1);
        assert!(report.outside.contains("other"));
    }

    #[test]
    fn a_file_git_ignores_is_named_by_its_place_on_disk() {
        let ignored: HashMap<String, PathBuf> = ["libs/ext.py", "libs/pkg/ext.py"]
            .map(|rel| (rel.to_string(), Path::new("/disk").join(rel)))
            .into();
        let named = |style, roots: [&str; 2], source: &str| {
            let file = file_on_disk(style, &roots.map(str::to_string), source, &ignored)?;
            Some(file.to_string_lossy().replace('\\', "/"))
        };
        let posix = |source: &str| named(PathStyle::Posix, ["/private/s/repo", "/s/repo"], source);
        let windows = |source: &str| {
            let roots = [r"C:\Users\runner\s\repo", r"C:\Users\RUNNER~1\s\repo"];
            named(PathStyle::Windows, roots, source)
        };
        let on_disk = |rel: &str| Some(format!("/disk/{rel}"));
        for root in ["/private/s/repo", "/s/repo"] {
            for rel in ["libs/ext.py", "libs/pkg/ext.py"] {
                assert_eq!(posix(&format!("{root}/{rel}")), on_disk(rel), "{root}");
            }
        }
        for source in [
            "/s/repo/app.py",
            r"/s/repo/libs\pkg\ext.py",
            "/s/repo2/libs/ext.py",
            "/site/libs/ext.py",
            "libs/ext.py",
        ] {
            assert_eq!(posix(source), None, "{source}");
        }
        for (source, rel) in [
            (r"C:\Users\runner\s\repo\libs\pkg\ext.py", "libs/pkg/ext.py"),
            (r"C:\Users\RUNNER~1\s\repo\libs\ext.py", "libs/ext.py"),
            (r"\\?\C:\Users\runner\s\repo\libs\ext.py", "libs/ext.py"),
            ("c:/Users/runner/s/repo/libs/pkg/ext.py", "libs/pkg/ext.py"),
        ] {
            assert_eq!(windows(source), on_disk(rel), "{source}");
        }
        for source in [
            r"C:\Users\runner\s\repo\app.py",
            r"C:\Users\runner\s\repo2\libs\ext.py",
            r"C:\site\libs\ext.py",
            r"libs\ext.py",
        ] {
            assert_eq!(windows(source), None, "{source}");
        }
    }

    #[test]
    fn a_file_a_second_project_loads_is_the_one_checked() {
        let folder = new_folder(&std::env::temp_dir(), "code-graph-pyrefly-report-").unwrap();
        let root = folder.join("repo");
        let source = |rel: &str| root.join(rel).to_string_lossy().into_owned();
        let write = |rel: &str, value: Value| {
            let file = folder.join(rel);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, value.to_string()).unwrap();
        };
        write(
            "pyrefly.pysa.json",
            serde_json::json!({ "format_version": 1, "modules": [
                { "module_id": 1, "module_name": "libs.ext", "is_internal": true, "info_filename": "1.json",
                  "source_path": { "FileSystem": source("libs/ext.py") } },
                { "module_id": 2, "module_name": "ext", "source_path": { "FileSystem": source("libs/ext.py") } },
                { "module_id": 3, "module_name": "app", "is_internal": true, "info_filename": "3.json",
                  "source_path": { "FileSystem": source("app.py") } },
                { "module_id": 4, "module_name": "other", "source_path": { "FileSystem": "/site/other.py" } },
            ] }),
        );
        write(
            "definitions/1.json",
            serde_json::json!({ "class_definitions": { "0": { "class_id": 0, "name": "C", "name_location": "1:7-1:8" } } }),
        );
        write(
            "call_graphs/3.json",
            serde_json::json!({ "call_graphs": { "f": { "2:1-2:5": { "Call": { "call_targets": [
                { "target": { "Function": { "module_id": 2, "function_id": "go" } } },
            ] } } } } }),
        );
        let files = [
            ("libs/ext.py".to_string(), "class C: ...\n".to_string()),
            ("app.py".to_string(), "import ext\ngo()\n".to_string()),
        ];
        let read = |named: bool| Report::read(HERE, &folder, &root, &files, named).unwrap();
        let (by_project, plain) = (read(true), read(false));
        let _ = std::fs::remove_dir_all(&folder);
        assert_eq!(by_project.sites["app.py"][0].targets[0].module, 1);
        assert_eq!(by_project.class_of_type("ext.C"), Some((1, 0)));
        assert_eq!(by_project.class_of_type("libs.ext.C"), Some((1, 0)));
        assert!(by_project.is_repo_module("ext"));
        assert!(by_project.outside.contains("other"));
        assert_eq!(plain.sites["app.py"][0].targets[0].module, 2);
        assert_eq!(plain.class_of_type("ext.C"), None);
    }

    #[test]
    fn a_read_gives_the_method_a_call_would_run_unless_the_attribute_holds_data() {
        let text = "class A:\n    def run(self): pass\n\na.run\n";
        let start = text.rfind("run").unwrap();
        let files = [("a.py".to_string(), text.to_string())];
        let nodes = [ToolNode {
            path: "a.py".to_string(),
            name: "run".to_string(),
            start: 2,
            end: 2,
        }];
        let read = |read: bool| ToolCall {
            path: "a.py".to_string(),
            pos: start as u32,
            name: "run".to_string(),
            in_macro: false,
            read,
        };
        let methods = |more: Value| {
            let mut access = json!({"if_called": {"call_targets": [{"target": {"Function": {"module_id": 0, "function_id": "F:0"}}}]}});
            for (key, value) in more.as_object().unwrap() {
                access[key] = value.clone();
            }
            let graphs = json!({"call_graphs": {"MTL": {"4:1-4:6": {"AttributeAccess": access}}}});
            let mut report = Report {
                modules: HashMap::from([(0, "a.py".to_string())]),
                ..Report::default()
            };
            let sites = sites_of(&graphs, &Text::new(text));
            report.defs.insert(
                (0, sites[0].targets[0].function.clone()),
                Def {
                    name: "run".to_string(),
                    line: Some(2),
                    class: Some((0, 0)),
                    overrides: None,
                },
            );
            report.sites.insert("a.py".to_string(), sites);
            let asked = [read(true), read(false)];
            answer_accesses(&nodes, &asked, &files, &report)
                .into_iter()
                .map(|a| a.methods)
                .collect::<Vec<_>>()
        };
        assert_eq!(methods(json!({})), [vec![0], vec![]]);
        let none = [Vec::<usize>::new(), Vec::new()];
        assert_eq!(methods(json!({"is_attribute": true})), none);
        assert_eq!(methods(json!({"property_getters": []})), none);
    }
}
