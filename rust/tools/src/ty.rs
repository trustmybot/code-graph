//! Type-based resolution for Python on ty (docs/RUST_MIGRATION.md, "Python on ty"), chosen in place
//! of Pyrefly by Python's tool rule (`choose_python_tool` in python_types.rs). The user's own `ty` is found by the
//! find order, at 1.5.0 or later, else code-graph installs its pinned 1.5.0 from PyPI. One
//! `ty server` runs over LSP on a scratch copy of the commit's tracked `.py` files and the settings
//! files above them ([`TY_CONFIG_FILES`]), with `return-type-inference = "always"`, and is asked, with at most
//! [`MAX_IN_FLIGHT`] requests unanswered:
//! - at each call's name, its definition and its type's definition;
//! - at each base of each class of the repo, the same, for the class's method resolution order
//!   (C3), which ty's LSP does not give; a base outside the repo is followed into its typeshed or
//!   site-packages file, read there, and up its own bases by the declaration at each;
//! - at a call whose type is a class of the repo that its definition is not, the hover, which tells
//!   a class object from an instance.
//!
//! Each call is then answered from those places, as the one node of the graph of its name, in its
//! file, the innermost whose lines hold the name's line ([`answer_call`]):
//! - a def of the repo its type or its definition names, an `@overload` stub standing for the def
//!   of its name below it, a property's getter and a method a construction does not run left out;
//! - a class object called: the class, then the first `__init__` and the first `__new__` written in
//!   its order, as the parser's `instantiates` names it; an `__init__` made by a dataclass or attrs
//!   decorator is no code of the repo, so the class alone is reached;
//! - an instance called: its class's `__call__`, the first in its order, as Python runs
//!   `type(obj).__call__` for `obj()` and for a bare decorator `@obj`;
//! - a name whose type ty does not know: the def or class the name itself declares, as calling it
//!   runs what the name holds.
//!
//! A class's `__init__` and `__new__` join only where the constructions module (python_init.rs)
//! proves a construction runs them; a class whose order holds a base ty does not answer proves none.
//!
//! The modules of python_types.rs then run on ty's answers, as on Pyrefly's, through [`TyTypes`]:
//! the fixture module, value following and the constructions. A type is asked lazily, at the
//! expression a module asks of, and identified by where ty's definitions lead ([`TyTypes`]). The
//! fixture module's second run asks one more `ty server` on the same scratch copy, given the
//! overlaid texts by `didOpen`. Giving them to the one server by `didChange` and the commit's texts
//! back after each question was tried: value following asks the commit and the overlay in turn, so
//! on flask that sent 90,735 `didChange`s and took 12.9 s, against 1.8 s with the second server and
//! the same answers (docs/RUST_MIGRATION.md, "Step 6"). A question ty does not answer so is unknown,
//! and gives no edge. A server that ends midway leaves the calls it had answered
//! ([`TyTypes::answer_in`]).
use serde_json::{Value, json};
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::LazyLock;
use tree_sitter::{Node, Parser};

use crate::contract::{
    AccessAnswer, Answered, BuiltWith, FoundCopy, LanguageTool, Opened, OpenedTool, ProgramCopy,
    ReleaseArchive, ReleaseAsset, ToolAnswer, ToolCall, ToolCopy, ToolInput, ToolNode, ToolRelease,
    ToolSink, UnresolvedReason,
};
use crate::environment::ProcessEnv;
use crate::kit::{CopyPlaces, at_least, version_numbers};
use crate::lsp::{LanguageServer, file_uri, standard_path, uri_path};
use crate::marked::{Lost, counted, failed_answer};
use crate::pyrefly::{PROJECT_MARKER, held_in, in_repo, name_of, packages_of, write_repo};
use crate::pytest_fixtures::answer_fixtures;
use crate::python_env::{
    ENVIRONMENT_MARK, Environment, NO_ENVIRONMENT, environment_of, pyproject_has_tool,
    ty_environment,
};
use crate::python_init::Constructions;
use crate::python_scripts::answer_with_scripts;
use crate::python_types::{
    ClassId, Nodes, PythonModules, PythonTool, PythonTypes, RunAgain, named_types,
};
use crate::python_values::{Infer, answer_values};
use crate::running::output_of;
use crate::scratch::{ScratchPlace, plain};
use crate::spawn::command_in_own_folder;

/// The program: the user's own `ty`, else code-graph's copy.
pub const TY: &str = "ty";

/// The lowest ty code-graph supports: the one its answers were read against.
pub const LOWEST_TY: &str = "1.5.0";

/// The ty code-graph installs.
pub const TY_RELEASE: &str = "1.5.0";

/// ty's own settings file, which it reads before the `[tool.ty]` table of a `pyproject.toml` beside
/// it: with both, it takes nothing of the table.
const TY_SETTINGS: &str = "ty.toml";

/// The settings files the scratch copy holds, as ty 1.5.0 reads them. Asked of a repo, ty takes the
/// settings at the repo's root for all its code, and none further down.
const TY_CONFIG_FILES: [&str; 2] = [TY_SETTINGS, PROJECT_MARKER];

/// What ty's log says before why it could not take its settings, and what it says after.
const NOT_LOADED: &str = "Failed to load project for workspace `";
const GOES_ON: &str = ". Continuing with";

/// How many calls ty is asked about before the next ones: each call among them has its whole
/// answer when ty ends at a later one.
const CALLS_AT_ONCE: usize = 1024;

/// The most requests sent to ty that it has not answered yet.
pub const MAX_IN_FLIGHT: usize = 64;

/// ty's setting for the return type of a def with no annotation: inferred from its body always,
/// as most of a repo's defs, tests above all, have none.
pub const RETURN_TYPE_INFERENCE: &str = "always";

const DEFINITION: &str = "textDocument/definition";
/// As the definition, but of a name a stub declares, the stub's place: given an environment to read,
/// ty's definition leads from typeshed on to Python's own source, whose `typing.Mapping` is no class.
const DECLARATION: &str = "textDocument/declaration";
const TYPE_DEFINITION: &str = "textDocument/typeDefinition";
const HOVER: &str = "textDocument/hover";
const INLAY_HINT: &str = "textDocument/inlayHint";

const INIT: &str = "__init__";
const NEW: &str = "__new__";
const CALL: &str = "__call__";

/// The decorators that write a class's `__init__` for it: dataclasses' and attrs'.
const MAKES_INIT: [&str; 7] = [
    "dataclass",
    "s",
    "attrs",
    "attributes",
    "define",
    "frozen",
    "mutable",
];

/// The bases a class's method resolution order passes over: they define no method a call runs.
const PASSED_BASES: [&str; 4] = ["Generic", "Protocol", "ABC", "object"];

/// Whether a `ty --version` report, such as `ty 1.5.0 (0942e1bcb 2026-12-17)`, is a ty code-graph
/// supports.
pub fn supported_ty(report: &str) -> bool {
    let mut words = report.split_whitespace();
    while let Some(word) = words.next() {
        if word != TY {
            continue;
        }
        if let Some(version) = words
            .next()
            .filter(|v| v.starts_with(|c: char| c.is_ascii_digit()))
        {
            return at_least(&version_numbers(version), &version_numbers(LOWEST_TY));
        }
    }
    false
}

/// ty's release for each machine: its wheel on PyPI, whose `ty-1.5.0.data/scripts/` holds the
/// program.
pub fn ty_pin() -> ToolRelease {
    let asset = |path: &str, platform: &str, sha256: &str| ReleaseAsset {
        url: format!(
            "https://files.pythonhosted.org/packages/{path}/ty-{TY_RELEASE}-py3-none-{platform}.whl"
        ),
        archive: ReleaseArchive::Zip {
            from: format!("ty-{TY_RELEASE}.data/scripts/"),
            to: "bin/".to_string(),
        },
        sha256: Some(sha256.to_string()),
        sha512: None,
    };
    ToolRelease {
        version: TY_RELEASE.to_string(),
        page: format!("https://pypi.org/project/ty/{TY_RELEASE}/"),
        assets: [
            (
                "darwin-arm64",
                asset(
                    "b2/19/b6681ee5642d6ac2b3b40cc7599c14cd518238b14b7d94d67d8e1ab1f3ff",
                    "macosx_11_0_arm64",
                    "ad9f3530a051f37eae87a95abb52fb41d0ebc664c8dfed5e2b151da626423168",
                ),
            ),
            (
                "darwin-x64",
                asset(
                    "88/96/d7673a811c4977e068269303f4a2d9a98a9bc9a12de45e549bbc29407c9b",
                    "macosx_10_12_x86_64",
                    "8108868f6654f3cd495f022d171397995d3490a22ae200e57c569c0778907402",
                ),
            ),
            (
                "linux-x64",
                asset(
                    "e9/55/3bd5e411bc3b41c457fb0c4a61e19db5223b47b2b7ce6a10273d7247fe44",
                    "manylinux2014_x86_64.manylinux_2_17_x86_64",
                    "af44fb4ec1a86f03c1689e45428886a9c1758307ef39af094f143d067534543a",
                ),
            ),
            (
                "linux-arm64",
                asset(
                    "9f/00/71f2e242fb4194037a6f196e9289d9436fcf7b3161af9769eb1999db7e64",
                    "manylinux2014_aarch64.manylinux_2_17_aarch64",
                    "6e73da1399c70f802c717f1bc2983e5dc86118f80dc63653788a450c166d45b7",
                ),
            ),
            (
                "win32-x64",
                asset(
                    "b2/96/e425c6d203dca6ea6a086a9773f48468221743c4fc08618c83adc0631710",
                    "win_amd64",
                    "17498058539ef9ba5fc90259ac0e5837f31e98812ffb7c380316aa59ccdab72a",
                ),
            ),
            (
                "win32-arm64",
                asset(
                    "34/c5/c41e424e5727b3406ea243d7d0a29e1bd48a5dc017897bf2842311b95b45",
                    "win_arm64",
                    "f0d81d10f852c4c4436846d66de67469e1694713dc815d3219bdda69bc226c58",
                ),
            ),
        ]
        .into_iter()
        .map(|(machine, asset)| (machine.to_string(), asset))
        .collect(),
        every_machine: None,
    }
}

/// A place of the repo: a file's index, a 0-based line and a UTF-16 column, as LSP counts them.
type At = (usize, u32, u32);

/// A class or a def of the repo: its file's index and the 1-based line of its name.
type Written = (usize, u32);

/// What calling a def of the repo gives, as ty can tell it by a place.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Returns {
    /// No annotation: ty's inlay hint at this place, the end of the parameters, names the type it
    /// infers.
    Hint(At),
    /// An annotation `C`, an instance, or `type[C]`, the class object (true): the place of C's
    /// last name.
    Annotated(At, bool),
    /// An `async` def, a def a decorator may replace, or an annotation that names no one class.
    Unknown,
}

/// A class statement of the repo.
struct ClassFacts {
    name: String,
    /// The last name of each base, as `Base` of `mod.Base[T]`, and its place.
    bases: Vec<(String, At)>,
    /// The line of the last def in the class's body of `__init__`, `__new__` and `__call__`.
    init: Option<u32>,
    new: Option<u32>,
    call: Option<u32>,
    /// A dataclass or attrs decorator writes its `__init__`.
    makes_init: bool,
}

/// A def statement of the repo.
struct DefFacts {
    name: String,
    /// The class whose body the def is written in directly.
    class: Option<Written>,
    property: bool,
    overload: bool,
    returns: Returns,
}

/// What one file's syntax says of its classes and defs.
#[derive(Default)]
struct Source {
    classes: HashMap<u32, ClassFacts>,
    defs: HashMap<u32, DefFacts>,
    /// Each def in the order written: its scope, its name, its line and whether it is an
    /// `@overload` stub.
    order: Vec<(usize, String, u32, bool)>,
    /// The place of each class's and def's name.
    names: Vec<At>,
}

/// The last name of a base or a decorator: `b` of `a.b`, `a.b(...)` and `a.b[...]`.
fn last_name(n: Node<'_>) -> Option<Node<'_>> {
    match n.kind() {
        "identifier" => Some(n),
        "attribute" => n.child_by_field_name("attribute"),
        "call" => last_name(n.child_by_field_name("function")?),
        "subscript" => last_name(n.child_by_field_name("value")?),
        _ => None,
    }
}

/// The LSP place of a point of a text split into lines: its 0-based line and UTF-16 column.
fn lsp_place(lines: &[&str], p: tree_sitter::Point) -> (u32, u32) {
    let column = lines
        .get(p.row)
        .and_then(|l| l.get(..p.column))
        .map_or(0, |s| s.encode_utf16().count());
    (p.row as u32, column as u32)
}

/// The classes and defs of one file's text, the file being `file`.
fn read_source(file: usize, text: &str, parser: &mut Parser) -> Source {
    let mut out = Source::default();
    let Some(tree) = parser.parse(text, None) else {
        return out;
    };
    let lines: Vec<&str> = text.split('\n').collect();
    let place = |p: tree_sitter::Point| -> At {
        let (line, column) = lsp_place(&lines, p);
        (file, line, column)
    };
    let at = |n: Node| place(n.start_position());
    let word = |n: Node| text.get(n.byte_range()).unwrap_or("").to_string();
    // Each node with the class whose body is its direct scope and its scope's id.
    let mut stack: Vec<(Node, Option<u32>, usize)> = vec![(tree.root_node(), None, 0)];
    let mut scopes = 0;
    while let Some((n, class, scope)) = stack.pop() {
        let mut inner = (class, scope);
        let decorators: Vec<String> = n
            .parent()
            .filter(|p| p.kind() == "decorated_definition")
            .map(|p| {
                let mut c = p.walk();
                p.named_children(&mut c)
                    .filter(|d| d.kind() == "decorator")
                    .filter_map(|d| {
                        let e = d.named_child(0)?;
                        let name = word(last_name(e)?);
                        // `@dataclass(init=False)` writes no `__init__`.
                        Some(if word(e).contains("init=False") {
                            format!("{name}!")
                        } else {
                            name
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        if n.kind() == "class_definition"
            && let Some(name) = n.child_by_field_name("name")
        {
            let line = name.start_position().row as u32 + 1;
            let mut bases = Vec::new();
            if let Some(args) = n.child_by_field_name("superclasses") {
                let mut c = args.walk();
                for b in args.named_children(&mut c) {
                    if b.kind() != "keyword_argument"
                        && b.kind() != "comment"
                        && let Some(b) = last_name(b)
                    {
                        bases.push((word(b), at(b)));
                    }
                }
            }
            out.names.push(at(name));
            out.classes.insert(
                line,
                ClassFacts {
                    name: word(name),
                    bases,
                    init: None,
                    new: None,
                    call: None,
                    makes_init: decorators.iter().any(|d| MAKES_INIT.contains(&d.as_str())),
                },
            );
            scopes += 1;
            inner = (Some(line), scopes);
        } else if n.kind() == "function_definition"
            && let Some(name) = n.child_by_field_name("name")
        {
            let line = name.start_position().row as u32 + 1;
            let own = word(name);
            let overload = decorators.iter().any(|d| d == "overload");
            out.order.push((scope, own.clone(), line, overload));
            if let Some(c) = class.and_then(|c| out.classes.get_mut(&c)) {
                let slot = match own.as_str() {
                    INIT => Some(&mut c.init),
                    NEW => Some(&mut c.new),
                    CALL => Some(&mut c.call),
                    _ => None,
                };
                if let Some(slot) = slot {
                    *slot = (*slot).max(Some(line));
                }
            }
            let is_async = n.child(0).is_some_and(|c| c.kind() == "async");
            let replaceable = decorators
                .iter()
                .any(|d| !matches!(d.as_str(), "staticmethod" | "classmethod"));
            let returns = match n.child_by_field_name("return_type") {
                _ if is_async || replaceable => Returns::Unknown,
                None => n
                    .child_by_field_name("parameters")
                    .map_or(Returns::Unknown, |p| Returns::Hint(place(p.end_position()))),
                Some(a) => annotated(a, &word).map_or(Returns::Unknown, |(c, object)| {
                    Returns::Annotated(at(c), object)
                }),
            };
            out.names.push(at(name));
            out.defs.insert(
                line,
                DefFacts {
                    name: own,
                    class: class.map(|c| (file, c)),
                    property: decorators.iter().any(|d| {
                        d.ends_with("property")
                            || matches!(d.as_str(), "setter" | "getter" | "deleter")
                    }),
                    overload,
                    returns,
                },
            );
            scopes += 1;
            inner = (None, scopes);
        }
        let mut c = n.walk();
        let kids: Vec<Node> = n.named_children(&mut c).collect();
        for k in kids.into_iter().rev() {
            stack.push((k, inner.0, inner.1));
        }
    }
    out
}

/// The class a return annotation names, by its last name, and whether it is the class object
/// (`type[C]`) rather than an instance (`C`); None for any other annotation.
fn annotated<'t>(a: Node<'t>, word: &dyn Fn(Node) -> String) -> Option<(Node<'t>, bool)> {
    match a.kind() {
        "type" => annotated(a.named_child(0)?, word),
        "identifier" | "attribute" => Some((last_name(a)?, false)),
        // `type[C]`: a generic type of one parameter, itself one name.
        "generic_type" => {
            let value = word(a.named_child(0)?);
            let parameters = a.named_child(1).filter(|p| p.kind() == "type_parameter")?;
            let [arg] = named_children(parameters)[..] else {
                return None;
            };
            let arg = if arg.kind() == "type" {
                arg.named_child(0)?
            } else {
                arg
            };
            (matches!(value.as_str(), "type" | "Type")
                && a.named_child_count() == 2
                && matches!(arg.kind(), "identifier" | "attribute"))
            .then_some((last_name(arg)?, true))
        }
        _ => None,
    }
}

fn named_children(n: Node<'_>) -> Vec<Node<'_>> {
    let mut c = n.walk();
    n.named_children(&mut c).collect()
}

/// A place ty answers with: in the repo, the file, the 1-based line and whether it is a class's or
/// a def's name; or outside the repo.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Goal {
    Repo(usize, u32, bool),
    Outside,
}

/// A class of a method resolution order: of the repo, from outside it by its index in
/// [`Repo::library`], or one ty does not answer.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum Class {
    Repo(Written),
    Library(usize),
    Unknown,
}

/// A class from outside the repo that ty's definitions lead to.
#[derive(Clone, Debug, PartialEq)]
struct LibraryClass {
    /// Its module and its name.
    name: (String, String),
    bases: Vec<Class>,
}

impl LibraryClass {
    /// One that defines no method a call runs, as `object` or `typing.Generic`.
    fn passed(&self) -> bool {
        PASSED_BASES.contains(&self.name.1.as_str())
            && matches!(
                self.name.0.as_str(),
                "builtins" | "typing" | "typing_extensions" | "abc"
            )
    }
}

/// The repo's files as ty is asked of them.
#[derive(Clone)]
struct Repo {
    sources: Rc<Vec<Source>>,
    /// Each class's bases as ty resolves them.
    bases: HashMap<Written, Vec<Class>>,
    library: Vec<LibraryClass>,
}

impl Repo {
    fn new(texts: &[&str]) -> Repo {
        let mut parser = Parser::new();
        let _ = parser.set_language(&tree_sitter_python::LANGUAGE.into());
        Repo {
            sources: Rc::new(
                texts
                    .iter()
                    .enumerate()
                    .map(|(i, t)| read_source(i, t, &mut parser))
                    .collect(),
            ),
            bases: HashMap::new(),
            library: Vec::new(),
        }
    }

    fn class(&self, goal: &Goal) -> Option<Written> {
        match goal {
            Goal::Repo(f, line, true) if self.sources[*f].classes.contains_key(line) => {
                Some((*f, *line))
            }
            _ => None,
        }
    }

    fn def(&self, goal: &Goal) -> Option<Written> {
        match goal {
            Goal::Repo(f, line, true) if self.sources[*f].defs.contains_key(line) => {
                Some((*f, *line))
            }
            _ => None,
        }
    }

    fn class_facts(&self, (f, line): Written) -> &ClassFacts {
        &self.sources[f].classes[&line]
    }

    fn def_facts(&self, (f, line): Written) -> &DefFacts {
        &self.sources[f].defs[&line]
    }

    /// The def an `@overload` stub stands for: the next def of its name in its scope that is none;
    /// any other def is itself.
    fn written(&self, (f, line): Written) -> Written {
        let s = &self.sources[f];
        if !s.defs[&line].overload {
            return (f, line);
        }
        let Some(me) = s.order.iter().find(|o| o.2 == line) else {
            return (f, line);
        };
        s.order
            .iter()
            .filter(|o| o.0 == me.0 && o.1 == me.1 && o.2 > line && !o.3)
            .map(|o| (f, o.2))
            .min()
            .unwrap_or((f, line))
    }

    fn bases_of(&self, class: Class) -> Vec<Class> {
        match class {
            Class::Repo(c) => self.bases.get(&c).cloned().unwrap_or_default(),
            Class::Library(i) => self
                .library
                .get(i)
                .map(|l| l.bases.clone())
                .unwrap_or_default(),
            Class::Unknown => Vec::new(),
        }
    }

    /// A class and its method resolution order by C3, depth-first where C3 finds none.
    fn order(&self, class: Class) -> Vec<Class> {
        self.order_at(class, 0)
    }

    fn order_at(&self, class: Class, depth: usize) -> Vec<Class> {
        if depth > 40 {
            return vec![class];
        }
        let own = self.bases_of(class);
        let mut lists: Vec<Vec<Class>> = own.iter().map(|b| self.order_at(*b, depth + 1)).collect();
        lists.push(own);
        let mut out = vec![class];
        loop {
            lists.retain(|l| !l.is_empty());
            if lists.is_empty() {
                return out;
            }
            let head = lists
                .iter()
                .map(|l| l[0])
                .find(|h| *h == Class::Unknown || !lists.iter().any(|l| l[1..].contains(h)))
                .unwrap_or(lists[0][0]);
            out.push(head);
            for l in &mut lists {
                l.retain(|x| *x != head);
            }
        }
    }

    /// The classes of the repo in a class's order whose methods a call may run: up to the first
    /// class from outside the repo that may define one, past those that define none.
    fn repo_order(&self, class: Written) -> Vec<Written> {
        let mut out = Vec::new();
        for c in self.order(Class::Repo(class)) {
            match c {
                Class::Repo(c) => out.push(c),
                Class::Library(i) if self.library[i].passed() => {}
                _ => break,
            }
        }
        out
    }
}

/// What ty answered at one call's name: its definition's places and its type's, None where ty
/// answered nothing, and the hover's text where it was asked.
#[derive(Default)]
struct AtCall<'a> {
    definition: Option<Vec<Goal>>,
    type_definition: Option<Vec<Goal>>,
    hover: Option<&'a str>,
}

fn unresolved(reason: UnresolvedReason) -> ToolAnswer {
    ToolAnswer::Unresolved {
        reason: Some(reason),
        may: Vec::new(),
    }
}

/// Whether a construction of a class runs a constructor its order shows: the class, the class of
/// the order that writes it, and whether it is `__new__` (python_init.rs).
type Proven<'a> = &'a dyn Fn(Written, Written, bool) -> bool;

/// The answer for one call of `name` from what ty answered at it; `files` are the repo's paths by
/// index. `proven` says which constructors a construction is proven to run.
fn answer_call(
    repo: &Repo,
    files: &[&str],
    nodes: &Nodes,
    name: &str,
    at: &AtCall,
    proven: Proven,
) -> ToolAnswer {
    let definition = at.definition.clone().unwrap_or_default();
    let type_definition = at.type_definition.clone().unwrap_or_default();
    // The defs the call runs, the classes it constructs, and the classes of the instances it calls.
    let mut targets: Vec<Written> = Vec::new();
    let mut built: Vec<Written> = Vec::new();
    let mut instances: Vec<Written> = Vec::new();
    for goal in &type_definition {
        if let Some(def) = repo.def(goal) {
            targets.push(repo.written(def));
        } else if let Some(class) = repo.class(goal) {
            let class_name = &repo.class_facts(class).name;
            let object = at.hover.is_none_or(|h| {
                h.starts_with("class ")
                    || h.contains(&format!("<class '{class_name}"))
                    || h.contains(&format!("type[{class_name}"))
            });
            if object {
                built.push(class);
            } else {
                instances.push(class);
            }
        }
    }
    for goal in &definition {
        let Some(def) = repo.def(goal) else {
            if type_definition.is_empty()
                && let Some(class) = repo.class(goal)
            {
                built.push(class);
            }
            continue;
        };
        let def = repo.written(def);
        let facts = repo.def_facts(def);
        if facts.property {
            continue;
        }
        // On an instance, ty adds the `__call__` the call runs; any other def is the name's.
        if !instances.is_empty() && facts.name != CALL {
            continue;
        }
        // ty adds the constructor a construction runs, which the class's order settles below.
        if (facts.name == INIT || facts.name == NEW) && name != facts.name {
            if built.is_empty()
                && let Some(class) = facts.class
            {
                built.push(class);
            }
            continue;
        }
        // A def the name is bound to again, in the same file, where the type settles on another.
        let typed_defs: Vec<Written> = type_definition
            .iter()
            .filter_map(|g| repo.def(g).map(|d| repo.written(d)))
            .collect();
        let rebound = targets
            .iter()
            .any(|t| *t != def && t.0 == def.0 && repo.def_facts(*t).name == facts.name);
        if rebound && !typed_defs.is_empty() && !typed_defs.contains(&def) {
            continue;
        }
        targets.push(def);
    }
    // An instance called, by `obj()` or as a bare decorator `@obj`: Python runs
    // `type(obj).__call__`, the first `__call__` in its class's order.
    if targets.is_empty() {
        for class in &instances {
            let call = repo
                .repo_order(*class)
                .into_iter()
                .find_map(|c| repo.class_facts(c).call.map(|line| (c.0, line)));
            targets.extend(call);
        }
    }
    // A name whose type ty does not know: calling it runs what the name holds, the def or the class
    // it declares, not a def a decorator's value adds.
    if !type_definition.iter().any(|g| matches!(g, Goal::Repo(..))) {
        if built.iter().any(|c| repo.class_facts(*c).name == name) {
            targets.clear();
        } else {
            let own: Vec<Written> = targets
                .iter()
                .copied()
                .filter(|t| repo.def_facts(*t).name == name)
                .collect();
            if !own.is_empty() {
                targets = own;
            }
        }
    }
    let mut must: Vec<usize> = Vec::new();
    let mut ambiguous = false;
    let mut in_repo = false;
    let mut add = |found: Vec<usize>| match found[..] {
        [] => {}
        [node] => {
            if !must.contains(&node) {
                must.push(node);
            }
        }
        _ => ambiguous = true,
    };
    for class in &built {
        let order = repo.repo_order(*class);
        let itself = nodes.innermost(files[class.0], &repo.class_facts(*class).name, class.1);
        in_repo |= !itself.is_empty();
        add(itself);
        for new in [false, true] {
            for c in order.iter().copied() {
                let facts = repo.class_facts(c);
                if let Some(line) = if new { facts.new } else { facts.init } {
                    in_repo = true;
                    if proven(*class, c, new) {
                        add(nodes.innermost(files[c.0], if new { NEW } else { INIT }, line));
                    }
                    break;
                }
                if !new && facts.makes_init {
                    break;
                }
            }
        }
    }
    for def in &targets {
        in_repo = true;
        add(nodes.innermost(files[def.0], &repo.def_facts(*def).name, def.1));
    }
    let answered_in_repo = definition.iter().any(|g| matches!(g, Goal::Repo(..)));
    if !must.is_empty() {
        ToolAnswer::Resolved {
            nodes: must,
            may: Vec::new(),
        }
    } else if ambiguous {
        unresolved(UnresolvedReason::Ambiguous)
    } else if in_repo {
        // A target of the repo that is no node: no reason is true of it.
        ToolAnswer::Unresolved {
            reason: None,
            may: Vec::new(),
        }
    } else if !built.is_empty() || (at.definition.is_some() && !answered_in_repo) {
        ToolAnswer::External { may: Vec::new() }
    } else if at.definition.is_some() {
        unresolved(UnresolvedReason::Indirect)
    } else {
        unresolved(UnresolvedReason::UntypedReceiver)
    }
}

/// Whether a callee name is a Python identifier; the parser names a call whose callee is no name by
/// its text.
fn is_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(|c: char| c.is_ascii_digit())
        && name.chars().all(|c| c == '_' || c.is_alphanumeric())
}

/// Whether ty's hover at a name shows a class object, as `<class 'App'>`, `type[App]` or a
/// constructor's signature `class App(...)`, rather than an instance, as `App`. The hover is read
/// only here: ty's places name the class but not which of the two the name holds.
fn hover_shows_class_object(hover: &str) -> bool {
    let shown = hover
        .trim_start()
        .strip_prefix("```python")
        .or_else(|| hover.trim_start().strip_prefix("```"))
        .unwrap_or(hover)
        .trim_start();
    shown.starts_with("<class '") || shown.starts_with("type[") || shown.starts_with("class ")
}

/// The type ty's inlay hint for a def's return names, as its one place, and whether it is the class
/// object (`<class 'App'>`) rather than an instance (`App`); None for any other type.
fn hint_return(label: &Value) -> Option<(&Value, bool)> {
    let parts = label.as_array()?;
    fn value(p: &Value) -> &str {
        p.as_str()
            .or_else(|| p.get("value").and_then(Value::as_str))
            .unwrap_or("")
    }
    let (first, rest) = parts.split_first()?;
    if value(first) != " -> " {
        return None;
    }
    match rest {
        [one] => Some((one.get("location")?, false)),
        [open, one, close] if value(open) == "<class '" && value(close) == "'>" => {
            Some((one.get("location")?, true))
        }
        _ => None,
    }
}

/// A library module's name by its file: the path below `site-packages`, `dist-packages` or
/// typeshed's `stdlib`, as `enum` for `.../stdlib/enum.pyi`; None for a file below none of them.
fn library_module(path: &str) -> Option<String> {
    let rest = ["/site-packages/", "/dist-packages/", "/stdlib/"]
        .iter()
        .filter_map(|m| path.rfind(m).map(|i| &path[i + m.len()..]))
        .min_by_key(|r| r.len())?;
    let rest = rest
        .strip_suffix(".pyi")
        .or_else(|| rest.strip_suffix(".py"))?;
    let rest = rest.strip_suffix("/__init__").unwrap_or(rest);
    let mut parts: Vec<&str> = rest.split('/').collect();
    // A stub-only package, `requests-stubs`, stands for `requests`.
    if let Some(first) = parts.first_mut() {
        *first = first.strip_suffix("-stubs").unwrap_or(first);
    }
    if parts.iter().any(|p| p.is_empty() || p.contains('.')) {
        return None;
    }
    Some(parts.join("."))
}

/// A library file, or the `.py` beside it when it is a stub, which may leave out what the code does.
fn source_of(path: &str) -> String {
    let source = path.strip_suffix(".pyi").map(|stem| format!("{stem}.py"));
    source
        .filter(|source| Path::new(source).is_file())
        .unwrap_or_else(|| path.to_string())
}

/// Whether a library file is typeshed's standard library, whose modules have no source to read.
fn is_standard_library(path: &str) -> bool {
    path.contains("/typeshed/") && path.contains("/stdlib/")
}

/// The module name of each file of the repo, as ty imports it: from the top of its package where
/// that sits at the repo's top or in `src`, else by its whole path, as a namespace package.
fn module_names(rels: &[String]) -> Vec<String> {
    let files: HashSet<&str> = rels.iter().map(String::as_str).collect();
    rels.iter()
        .map(|rel| {
            let path = rel.strip_suffix(".py").unwrap_or(rel);
            let parts: Vec<&str> = path.split('/').collect();
            let dirs = &parts[..parts.len() - 1];
            let mut top = dirs.len();
            while top > 0
                && files.contains(format!("{}/__init__.py", dirs[..top].join("/")).as_str())
            {
                top -= 1;
            }
            let start = match dirs[..top].join("/").as_str() {
                "" => top,
                "src" => top,
                _ => 0,
            };
            let mut name: Vec<&str> = parts[start..].to_vec();
            if name.len() > 1 && name.last() == Some(&"__init__") {
                name.pop();
            }
            name.join(".")
        })
        .collect()
}

/// A class of a library file: its name, and the last name and place of each of its bases.
type LibraryStatement = (String, Vec<(String, (u32, u32))>);

/// A library file ty's definitions lead to, as read for its classes, each by the place of its name.
struct LibraryFile {
    classes: HashMap<(u32, u32), LibraryStatement>,
}

impl LibraryFile {
    fn read(text: &str, parser: &mut Parser) -> Option<LibraryFile> {
        let tree = parser.parse(text, None)?;
        let lines: Vec<&str> = text.split('\n').collect();
        let word = |n: Node| text.get(n.byte_range()).unwrap_or("").to_string();
        let mut classes = HashMap::new();
        let mut stack = vec![tree.root_node()];
        while let Some(n) = stack.pop() {
            let mut c = n.walk();
            stack.extend(n.named_children(&mut c));
            if n.kind() != "class_definition" {
                continue;
            }
            let Some(name) = n.child_by_field_name("name") else {
                continue;
            };
            let mut bases = Vec::new();
            if let Some(args) = n.child_by_field_name("superclasses") {
                let mut c = args.walk();
                for b in args.named_children(&mut c) {
                    if b.kind() != "keyword_argument"
                        && b.kind() != "comment"
                        && let Some(b) = last_name(b)
                    {
                        bases.push((word(b), lsp_place(&lines, b.start_position())));
                    }
                }
            }
            classes.insert(
                lsp_place(&lines, name.start_position()),
                (word(name), bases),
            );
        }
        Some(LibraryFile { classes })
    }
}

/// The running `ty server` that every state of the repo's files asks, and which state's text it
/// holds for each file. Dropping it shuts the server down.
struct Server {
    /// The server of each state that was asked, by state: state 0 is the commit.
    lsps: Vec<Option<LanguageServer>>,
    /// Starts one more server on the scratch copy, for a state other than the commit.
    start: Option<Starter>,
    /// The scratch copy's folder, ending in `/`.
    root: String,
    uris: Vec<String>,
    /// Each file's text in the commit.
    originals: Rc<Vec<String>>,
    /// Each state's texts that differ from the commit's, by file: state 0 is the commit.
    states: Vec<HashMap<usize, String>>,
    /// Why a question had no answer since [`Server::take_lost`] was last asked: a server ended, or
    /// did not start.
    lost: Option<String>,
    /// Each library file read, None for one that cannot be read.
    library_files: HashMap<String, Option<LibraryFile>>,
    parser: Parser,
}

type Starter = Box<dyn Fn() -> Result<LanguageServer, String>>;

impl Drop for Server {
    fn drop(&mut self) {
        for lsp in self.lsps.drain(..).flatten() {
            lsp.close();
        }
    }
}

impl Server {
    fn new(
        lsp: LanguageServer,
        start: Starter,
        root: String,
        rels: &[String],
        originals: Vec<String>,
    ) -> Server {
        let mut parser = Parser::new();
        let _ = parser.set_language(&tree_sitter_python::LANGUAGE.into());
        Server {
            lsps: vec![Some(lsp)],
            start: Some(start),
            uris: rels
                .iter()
                .map(|r| file_uri(&format!("{root}{r}")))
                .collect(),
            root,
            originals: Rc::new(originals),
            states: vec![HashMap::new()],
            lost: None,
            library_files: HashMap::new(),
            parser,
        }
    }

    /// The server of a state: for a state other than the commit, one more `ty server` on the same
    /// scratch copy, started at its first question and given the state's texts by `didOpen`, so
    /// the commit's server never changes.
    fn lsp(&mut self, state: usize) -> Result<&mut LanguageServer, String> {
        if self.lsps.len() <= state {
            self.lsps.resize_with(state + 1, || None);
        }
        if self.lsps[state].is_none() {
            let start = self
                .start
                .as_ref()
                .ok_or_else(|| "ty server: closed".to_string())?;
            let mut lsp = start()?;
            let mut files: Vec<(&usize, &String)> = self.states[state].iter().collect();
            files.sort_unstable();
            for (f, text) in files {
                let message = json!({"textDocument": {"uri": self.uris[*f], "languageId": "python", "version": 1, "text": text}});
                if let Err(e) = lsp.notify("textDocument/didOpen", message) {
                    lsp.close();
                    return Err(e);
                }
            }
            self.lsps[state] = Some(lsp);
        }
        self.lsps[state]
            .as_mut()
            .ok_or_else(|| "ty server: closed".to_string())
    }

    /// Sends the requests with the files in a state; a request ty answers with an error is no
    /// answer (null).
    fn ask(&mut self, state: usize, requests: &[(&str, Value)]) -> Result<Vec<Value>, String> {
        if requests.is_empty() {
            return Ok(Vec::new());
        }
        // What asks on is left out as a whole ([`ask_rules`]), so ty is asked no more for it.
        if let Some(why) = &self.lost {
            return Err(why.clone());
        }
        let answers = self
            .lsp(state)
            .and_then(|lsp| lsp.request_all(requests, MAX_IN_FLIGHT));
        match answers {
            Ok(answers) => Ok(answers
                .into_iter()
                .map(|r| r.unwrap_or(Value::Null))
                .collect()),
            Err(why) => {
                self.lost = Some(why.clone());
                Err(why)
            }
        }
    }

    /// As [`Server::ask`], but a server that ends midway leaves the answers it had given: None for
    /// each request it did not answer.
    fn ask_each(
        &mut self,
        state: usize,
        requests: &[(&str, Value)],
    ) -> Result<Vec<Option<Value>>, String> {
        if requests.is_empty() {
            return Ok(Vec::new());
        }
        let lsp = self.lsp(state)?;
        let answers = lsp.request_each(requests, MAX_IN_FLIGHT);
        if let Some(why) = lsp.stopped_why().map(str::to_string) {
            self.lost.get_or_insert(why);
        }
        Ok(answers
            .into_iter()
            .map(|a| a.map(|r| r.unwrap_or(Value::Null)))
            .collect())
    }

    /// Why a question had no answer since this was last asked; None when each had one.
    fn take_lost(&mut self) -> Option<String> {
        self.lost.take()
    }

    /// Whether the commit's server still runs.
    fn answers(&self) -> bool {
        matches!(self.lsps.first(), Some(Some(lsp)) if lsp.stopped_why().is_none())
    }

    /// The class of a library file whose name is at a place: its module, its name and its bases.
    fn library_class_at(
        &mut self,
        path: &str,
        at: (u32, u32),
    ) -> Option<(String, LibraryStatement)> {
        let module = library_module(path)?;
        if !self.library_files.contains_key(path) {
            let read = std::fs::read_to_string(path)
                .ok()
                .and_then(|text| LibraryFile::read(&text, &mut self.parser));
            self.library_files.insert(path.to_string(), read);
        }
        let file = self.library_files.get(path)?.as_ref()?;
        Some((module, file.classes.get(&at)?.clone()))
    }
}

/// A position request at a place: a document's URI, a line and a UTF-16 column.
fn at_place(method: &'static str, uri: &str, line: u32, character: u32) -> (&'static str, Value) {
    (
        method,
        json!({"textDocument": {"uri": uri}, "position": {"line": line, "character": character}}),
    )
}

/// Where a definition answer, or a location, points: its file's path, and the 0-based line and
/// UTF-16 column of the name it selects; None when ty answered nothing (null).
fn targets_of(answer: &Value) -> Option<Vec<(String, (u32, u32))>> {
    let list: Vec<&Value> = match answer {
        Value::Array(a) => a.iter().collect(),
        Value::Object(_) => vec![answer],
        _ => return None,
    };
    Some(
        list.into_iter()
            .map(|t| {
                let uri = t
                    .get("targetUri")
                    .or_else(|| t.get("uri"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let start = t
                    .pointer("/targetSelectionRange/start")
                    .or_else(|| t.pointer("/range/start"));
                let number = |key: &str| {
                    start
                        .and_then(|s| s.get(key))
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as u32
                };
                (uri_path(uri), (number("line"), number("character")))
            })
            .collect(),
    )
}

/// The text of a hover answer.
fn hover_text(answer: &Value) -> &str {
    answer
        .pointer("/contents/value")
        .and_then(Value::as_str)
        .unwrap_or("")
}

/// The most classes from outside the repo followed up the bases of the repo's classes, and the most
/// steps up.
const MAX_LIBRARY_CLASSES: usize = 4096;
const MAX_LIBRARY_DEPTH: usize = 32;

/// A class from outside the repo whose bases are still to be asked: its index, its file and its
/// bases.
type Pending = (usize, String, Vec<(String, (u32, u32))>);

/// The class id of the trait for a class from outside the repo: [`LIBRARY_ID`] and its index; a
/// class of the repo is its file's index and its line.
const LIBRARY_ID: u64 = u64::MAX;

fn class_id(class: Class) -> Option<ClassId> {
    match class {
        Class::Repo((f, line)) => Some((f as u64, u64::from(line))),
        Class::Library(i) => Some((LIBRARY_ID, i as u64)),
        Class::Unknown => None,
    }
}

fn class_of_id((a, b): ClassId) -> Class {
    if a == LIBRARY_ID {
        Class::Library(b as usize)
    } else {
        Class::Repo((a as usize, b as u32))
    }
}

/// ty's answers to the modules' questions (python_types.rs) for one state of the repo's files: the
/// commit's, or an overlay of them that the fixture module's second run asks of. Every state asks
/// the one running `ty server`, which is given the state's texts by `didOpen` and `didChange`
/// before it is asked, and the commit's texts back when the commit's state is asked again.
///
/// A class is identified by where ty's definitions lead, never by a name ty displays: a class of the
/// repo by its file and the line of its name, one from outside it by the typeshed or site-packages
/// file and the class there. A question ty does not answer so is unknown.
pub struct TyTypes {
    server: Rc<RefCell<Server>>,
    state: usize,
    rels: Rc<Vec<String>>,
    by_rel: Rc<HashMap<String, usize>>,
    modules: Rc<Vec<String>>,
    /// This state's texts.
    texts: Rc<Vec<String>>,
    repo: Repo,
    /// The place of each class's and def's name.
    names: HashSet<At>,
    /// Each class's method resolution order.
    orders: Rc<HashMap<Written, Vec<Class>>>,
    /// Each module of an installed package that a class of an order is from: its source file.
    sources: Rc<HashMap<String, String>>,
    /// The types given so far, by file and place.
    types: RefCell<HashMap<(usize, usize, usize), Option<String>>>,
    trees: RefCell<HashMap<usize, tree_sitter::Tree>>,
    /// Each file's inlay hints.
    hints: RefCell<HashMap<usize, Vec<Value>>>,
}

/// The place of each class's and def's name of a repo's sources.
fn names_of(repo: &Repo) -> HashSet<At> {
    repo.sources
        .iter()
        .flat_map(|s| s.names.iter().copied())
        .collect()
}

impl TyTypes {
    /// The commit's state, with each class's bases asked of ty and followed outside the repo.
    fn open(server: Server, rels: Vec<String>) -> Result<TyTypes, String> {
        let texts = server.originals.clone();
        let by_rel: HashMap<String, usize> = rels
            .iter()
            .enumerate()
            .map(|(i, r)| (r.clone(), i))
            .collect();
        let modules = module_names(&rels);
        let repo = Repo::new(&texts.iter().map(String::as_str).collect::<Vec<_>>());
        let mut types = TyTypes {
            server: Rc::new(RefCell::new(server)),
            state: 0,
            rels: Rc::new(rels),
            by_rel: Rc::new(by_rel),
            modules: Rc::new(modules),
            names: names_of(&repo),
            texts,
            repo,
            orders: Rc::new(HashMap::new()),
            sources: Rc::new(HashMap::new()),
            types: RefCell::new(HashMap::new()),
            trees: RefCell::new(HashMap::new()),
            hints: RefCell::new(HashMap::new()),
        };
        let sources = types.read_bases()?;
        types.sources = Rc::new(sources);
        types.orders = Rc::new(types.all_orders());
        Ok(types)
    }

    /// A second state: the commit's files with the texts given in place of theirs. The overlay
    /// keeps each line, so the classes, their bases and their orders are the commit's.
    fn overlaid(&self, files: &[(String, String)]) -> TyTypes {
        let originals = self.server.borrow().originals.clone();
        let mut changed: HashMap<usize, String> = HashMap::new();
        for (rel, text) in files {
            if let Some(&f) = self.by_rel.get(rel)
                && originals[f] != *text
            {
                changed.insert(f, text.clone());
            }
        }
        let mut texts: Vec<String> = originals.to_vec();
        for (f, text) in &changed {
            texts[*f] = text.clone();
        }
        let state = {
            let mut server = self.server.borrow_mut();
            server.states.push(changed);
            server.states.len() - 1
        };
        let mut repo = Repo::new(&texts.iter().map(String::as_str).collect::<Vec<_>>());
        repo.bases = self.repo.bases.clone();
        repo.library = self.repo.library.clone();
        TyTypes {
            server: self.server.clone(),
            state,
            rels: self.rels.clone(),
            by_rel: self.by_rel.clone(),
            modules: self.modules.clone(),
            names: names_of(&repo),
            texts: Rc::new(texts),
            repo,
            orders: self.orders.clone(),
            sources: self.sources.clone(),
            types: RefCell::new(HashMap::new()),
            trees: RefCell::new(HashMap::new()),
            hints: RefCell::new(HashMap::new()),
        }
    }

    /// Asks `method` at each place of the repo, with the files in this state.
    fn ask(&self, method: &'static str, places: &[At]) -> Result<Vec<Value>, String> {
        let mut server = self.server.borrow_mut();
        let requests: Vec<(&str, Value)> = places
            .iter()
            .map(|(f, line, column)| at_place(method, &server.uris[*f], *line, *column))
            .collect();
        server.ask(self.state, &requests)
    }

    /// Asks each method at its place, as [`Server::ask_each`].
    fn ask_each(&self, places: &[(&'static str, At)]) -> Result<Vec<Option<Value>>, String> {
        let mut server = self.server.borrow_mut();
        let requests: Vec<(&str, Value)> = places
            .iter()
            .map(|(method, (f, line, column))| at_place(method, &server.uris[*f], *line, *column))
            .collect();
        server.ask_each(self.state, &requests)
    }

    /// One question, whose failure is no answer.
    fn ask_one(&self, method: &'static str, at: At) -> Value {
        self.ask(method, &[at])
            .ok()
            .and_then(|mut v| v.pop())
            .unwrap_or(Value::Null)
    }

    /// The repo's file of a path ty answers with.
    fn file_of(&self, path: &str) -> Option<usize> {
        let server = self.server.borrow();
        path.strip_prefix(&server.root)
            .and_then(|r| self.by_rel.get(r))
            .copied()
    }

    /// The places of the repo a definition answer names; None when ty answered nothing (null).
    fn goals(&self, answer: &Value) -> Option<Vec<Goal>> {
        Some(
            targets_of(answer)?
                .into_iter()
                .map(|(path, (line, column))| match self.file_of(&path) {
                    Some(f) => Goal::Repo(f, line + 1, self.names.contains(&(f, line, column))),
                    None => Goal::Outside,
                })
                .collect(),
        )
    }

    /// The class of the repo whose name a target selects.
    fn repo_class_at(&self, (path, (line, column)): &(String, (u32, u32))) -> Option<Written> {
        let f = self.file_of(path)?;
        self.repo.class(&Goal::Repo(
            f,
            line + 1,
            self.names.contains(&(f, *line, *column)),
        ))
    }

    /// The class whose name a target selects, of the repo or from outside it; one from outside it
    /// is added to the library table, its bases to be asked.
    fn class_at_target(
        &mut self,
        target: &(String, (u32, u32)),
        pending: &mut Vec<Pending>,
        sources: &mut HashMap<String, String>,
    ) -> Option<Class> {
        if self.file_of(&target.0).is_some() {
            return self.repo_class_at(target).map(Class::Repo);
        }
        let (module, (name, bases)) = self
            .server
            .borrow_mut()
            .library_class_at(&target.0, target.1)?;
        let key = (module, name);
        if let Some(i) = self.repo.library.iter().position(|l| l.name == key) {
            return Some(Class::Library(i));
        }
        if self.repo.library.len() >= MAX_LIBRARY_CLASSES {
            return None;
        }
        if !is_standard_library(&target.0) {
            sources.insert(key.0.clone(), source_of(&target.0));
        }
        self.repo.library.push(LibraryClass {
            name: key,
            bases: Vec::new(),
        });
        let i = self.repo.library.len() - 1;
        pending.push((i, target.0.clone(), bases));
        Some(Class::Library(i))
    }

    /// Asks ty for each base of each class of the repo, and follows those from outside the repo up
    /// their own bases in their files; gives each installed package's module those classes are from
    /// with its source file.
    fn read_bases(&mut self) -> Result<HashMap<String, String>, String> {
        let mut of: Vec<(Written, String)> = Vec::new();
        let mut places: Vec<At> = Vec::new();
        for (f, s) in self.repo.sources.iter().enumerate() {
            for (line, c) in &s.classes {
                for (name, at) in &c.bases {
                    of.push(((f, *line), name.clone()));
                    places.push(*at);
                }
            }
        }
        let types = self.ask(TYPE_DEFINITION, &places)?;
        let definitions = self.ask(DEFINITION, &places)?;
        let mut pending: Vec<Pending> = Vec::new();
        let mut sources: HashMap<String, String> = HashMap::new();
        let mut bases: HashMap<Written, Vec<Class>> = HashMap::new();
        for ((class, name), (ty, definition)) in of.iter().zip(types.iter().zip(&definitions)) {
            let ty = targets_of(ty).unwrap_or_default();
            let definition = targets_of(definition).unwrap_or_default();
            // A class of the repo, by its type's definition or else its definition.
            let in_repo = ty
                .iter()
                .chain(&definition)
                .find_map(|t| self.repo_class_at(t));
            let base = match in_repo {
                Some(base) if base != *class => Some(Class::Repo(base)),
                Some(_) => Some(Class::Unknown),
                None => {
                    let outside = if ty.is_empty() { &definition } else { &ty };
                    match &outside[..] {
                        [one] if self.file_of(&one.0).is_none() => {
                            self.class_at_target(one, &mut pending, &mut sources)
                        }
                        _ => None,
                    }
                    .or_else(|| (!PASSED_BASES.contains(&name.as_str())).then_some(Class::Unknown))
                }
            };
            let list = bases.entry(*class).or_default();
            if let Some(base) = base
                && !list.contains(&base)
            {
                list.push(base);
            }
        }
        self.repo.bases = bases;
        // Up the bases of the classes from outside the repo, by their own files.
        for _ in 0..MAX_LIBRARY_DEPTH {
            if pending.is_empty() {
                break;
            }
            let round = std::mem::take(&mut pending);
            let mut requests: Vec<(&str, Value)> = Vec::new();
            let mut whose: Vec<(usize, &str)> = Vec::new();
            for (i, path, bases) in &round {
                let uri = file_uri(path);
                for (name, (line, column)) in bases {
                    requests.push(at_place(DECLARATION, &uri, *line, *column));
                    whose.push((*i, name));
                }
            }
            let answers = self.server.borrow_mut().ask(self.state, &requests)?;
            for ((i, name), answer) in whose.into_iter().zip(&answers) {
                let targets = targets_of(answer).unwrap_or_default();
                let base = match &targets[..] {
                    [one] => self.class_at_target(one, &mut pending, &mut sources),
                    _ => None,
                }
                .or_else(|| (!PASSED_BASES.contains(&name)).then_some(Class::Unknown));
                let list = &mut self.repo.library[i].bases;
                if let Some(base) = base
                    && base != Class::Library(i)
                    && !list.contains(&base)
                {
                    list.push(base);
                }
            }
        }
        // A class whose bases were not asked, past the limits, has bases ty was not asked of.
        for (i, _, bases) in pending {
            if !bases.is_empty() {
                self.repo.library[i].bases.push(Class::Unknown);
            }
        }
        Ok(sources)
    }

    fn all_orders(&self) -> HashMap<Written, Vec<Class>> {
        let mut out = HashMap::new();
        for (f, s) in self.repo.sources.iter().enumerate() {
            for line in s.classes.keys() {
                out.insert((f, *line), self.repo.order(Class::Repo((f, *line))));
            }
        }
        out
    }

    /// A class's order, the class first.
    fn order(&self, class: Class) -> Vec<Class> {
        match class {
            Class::Repo(c) => self
                .orders
                .get(&c)
                .cloned()
                .unwrap_or_else(|| self.repo.order(class)),
            _ => self.repo.order(class),
        }
    }

    /// The type written for a class: `module.Name`; None for a class of the repo another class of
    /// its name and module hides.
    fn type_name(&self, class: Class) -> Option<String> {
        match class {
            Class::Repo(c) => {
                let name = format!("{}.{}", self.modules[c.0], self.repo.class_facts(c).name);
                (self.class_of_type(&name) == class_id(class)).then_some(name)
            }
            Class::Library(i) => {
                let (module, name) = &self.repo.library.get(i)?.name;
                Some(format!("{module}.{name}"))
            }
            Class::Unknown => None,
        }
    }

    /// The type of a class whose name a target selects, without adding it to the library table.
    fn type_name_at(&self, target: &(String, (u32, u32))) -> Option<String> {
        if self.file_of(&target.0).is_some() {
            return self.type_name(Class::Repo(self.repo_class_at(target)?));
        }
        let (module, (name, _)) = self
            .server
            .borrow_mut()
            .library_class_at(&target.0, target.1)?;
        Some(format!("{module}.{name}"))
    }

    /// The type of the value a name holds: the class its type's definition selects, an instance
    /// or, as ty's hover shows it, the class object.
    fn value_type(&self, at: At) -> Option<String> {
        let targets = targets_of(&self.ask_one(TYPE_DEFINITION, at))?;
        let [one] = &targets[..] else {
            return None;
        };
        let name = self.type_name_at(one)?;
        let hover = self.ask_one(HOVER, at);
        Some(if hover_shows_class_object(hover_text(&hover)) {
            format!("type[{name}]")
        } else {
            name
        })
    }

    /// The type a call gives, by its callee's last name: an instance of a class called, or what a
    /// def of the repo returns, by its annotation or ty's inlay hint.
    fn call_type(&self, at: At) -> Option<String> {
        let answer = self.ask_one(TYPE_DEFINITION, at);
        let targets = targets_of(&answer)?;
        let [one] = &targets[..] else {
            return None;
        };
        if let Some(name) = self.type_name_at(one) {
            // Calling an instance runs its `__call__`, whose return is not asked.
            let hover = self.ask_one(HOVER, at);
            return hover_shows_class_object(hover_text(&hover)).then_some(name);
        }
        let goal = self.goals(&answer)?.pop()?;
        let def = self.repo.written(self.repo.def(&goal)?);
        match self.repo.def_facts(def).returns {
            Returns::Hint(place) => {
                let hints = self.hints_of(place.0);
                let label = hints.iter().find_map(|h| {
                    let line = h.pointer("/position/line")?.as_u64()? as u32;
                    let column = h.pointer("/position/character")?.as_u64()? as u32;
                    ((line, column) == (place.1, place.2)).then(|| h.get("label"))?
                })?;
                let (location, object) = hint_return(label)?;
                let targets = targets_of(location)?;
                let [one] = &targets[..] else {
                    return None;
                };
                let name = self.type_name_at(one)?;
                Some(if object {
                    format!("type[{name}]")
                } else {
                    name
                })
            }
            Returns::Annotated(place, object) => {
                let targets = targets_of(&self.ask_one(TYPE_DEFINITION, place))?;
                let [one] = &targets[..] else {
                    return None;
                };
                let name = self.type_name_at(one)?;
                Some(if object {
                    format!("type[{name}]")
                } else {
                    name
                })
            }
            Returns::Unknown => None,
        }
    }

    /// A file's inlay hints in this state, asked once.
    fn hints_of(&self, f: usize) -> Vec<Value> {
        if let Some(h) = self.hints.borrow().get(&f) {
            return h.clone();
        }
        let lines = self.texts[f].split('\n').count() as u32;
        let hints = {
            let mut server = self.server.borrow_mut();
            let request = json!({
                "textDocument": {"uri": server.uris[f]},
                "range": {"start": {"line": 0, "character": 0}, "end": {"line": lines, "character": 0}},
            });
            server
                .ask(self.state, &[(INLAY_HINT, request)])
                .ok()
                .and_then(|mut v| v.pop())
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default()
        };
        self.hints.borrow_mut().insert(f, hints.clone());
        hints
    }

    /// The type of the expression exactly at bytes of a file: a name, an attribute or a call.
    fn find_type(&self, f: usize, start: usize, end: usize) -> Option<String> {
        let text = &self.texts[f];
        let tree = {
            let mut trees = self.trees.borrow_mut();
            match trees.entry(f) {
                Entry::Occupied(tree) => tree.get().clone(),
                Entry::Vacant(slot) => {
                    let mut parser = Parser::new();
                    let _ = parser.set_language(&tree_sitter_python::LANGUAGE.into());
                    slot.insert(parser.parse(text, None)?).clone()
                }
            }
        };
        let mut node = tree.root_node().descendant_for_byte_range(start, end)?;
        if node.byte_range() != (start..end) {
            return None;
        }
        while node.kind() == "parenthesized_expression" {
            node = node.named_child(0)?;
        }
        let place = |n: Node| -> At {
            let p = n.start_position();
            let line_start = n.start_byte() - p.column;
            let column = text
                .get(line_start..n.start_byte())
                .map_or(0, |s| s.encode_utf16().count());
            (f, p.row as u32, column as u32)
        };
        match node.kind() {
            "identifier" | "attribute" => self.value_type(place(last_name(node)?)),
            "call" => self.call_type(place(last_name(node.child_by_field_name("function")?)?)),
            _ => None,
        }
    }

    /// Whether a construction of `class` is proven to run the constructor written in `by`, the
    /// first of its order with one: its `__new__`, or its `__init__` (python_init.rs).
    fn proven(
        &self,
        constructions: &Constructions,
        class: Written,
        by: Written,
        new: bool,
    ) -> bool {
        if !constructions.on() {
            return true;
        }
        let (Some(class), Some(by)) = (class_id(Class::Repo(class)), class_id(Class::Repo(by)))
        else {
            return false;
        };
        if new {
            !constructions.replaced(self, class, by)
        } else {
            constructions.runs_init(self, class, by)
        }
    }

    /// The place of each of `calls` that ty is asked at, its line and UTF-16 column, by its index.
    fn places_of(&self, calls: &[ToolCall]) -> Vec<(usize, At)> {
        let line_starts: Vec<Vec<usize>> = self
            .texts
            .iter()
            .map(|t| {
                let mut starts = vec![0];
                starts.extend(
                    t.encode_utf16()
                        .enumerate()
                        .filter(|(_, c)| *c == u16::from(b'\n'))
                        .map(|(i, _)| i + 1),
                );
                starts
            })
            .collect();
        let mut asked: Vec<(usize, At)> = Vec::new();
        for (i, call) in calls.iter().enumerate() {
            let Some(&f) = self.by_rel.get(call.path.as_str()) else {
                continue;
            };
            if !is_name(&call.name) {
                continue;
            }
            let starts = &line_starts[f];
            let line = starts.partition_point(|s| *s <= call.pos as usize) - 1;
            asked.push((i, (f, line as u32, call.pos - starts[line] as u32)));
        }
        asked
    }

    /// The answers for the graph's accesses: a read whose every definition ty gives is a method of
    /// the repo, and no accessor, gives those methods, and one whose every definition is outside the
    /// repo is outside it, unless what it is read on may be something else too. One that names no method
    /// and no accessor of the repo is not asked about. None where ty ended before it had answered.
    fn answer_accesses(&self, nodes: &[ToolNode], accesses: &[ToolCall]) -> Vec<AccessAnswer> {
        let defs = self.repo.sources.iter().flat_map(|s| s.defs.values());
        let methods: HashSet<&str> = defs
            .filter(|d| d.class.is_some())
            .map(|d| d.name.as_str())
            .collect();
        let mut asked = self.places_of(accesses);
        asked.retain(|(i, _)| accesses[*i].read && methods.contains(accesses[*i].name.as_str()));
        let by_name = Nodes::new(nodes);
        let mut out = vec![AccessAnswer::default(); accesses.len()];
        for asked in asked.chunks(CALLS_AT_ONCE) {
            let places: Vec<(&'static str, At)> =
                asked.iter().map(|(_, at)| (DEFINITION, *at)).collect();
            let Ok(definitions) = self.ask_each(&places) else {
                return out;
            };
            // The reads ty finds outside the repo alone, each with the place of what it is read on.
            let mut outside: Vec<(usize, At)> = Vec::new();
            for ((i, at), definition) in asked.iter().zip(definitions) {
                let goals = definition.and_then(|d| self.goals(&d)).unwrap_or_default();
                if !goals.is_empty() && goals.iter().all(|goal| *goal == Goal::Outside) {
                    outside.extend(self.object_before(*at).map(|object| (*i, object)));
                    continue;
                }
                let found = goals
                    .iter()
                    .map(|goal| self.method_at(goal, &accesses[*i].name, &by_name))
                    .collect::<Option<Vec<usize>>>();
                let mut found = found.unwrap_or_default();
                found.sort_unstable();
                found.dedup();
                out[*i].methods = found;
            }
            let places: Vec<(&'static str, At)> = outside
                .iter()
                .flat_map(|(_, at)| [(TYPE_DEFINITION, *at), (HOVER, *at)])
                .collect();
            let Ok(objects) = self.ask_each(&places) else {
                return out;
            };
            for ((i, _), object) in outside.iter().zip(objects.chunks(2)) {
                if let [Some(of_type), Some(hover)] = object {
                    out[*i].outside = self.is_known_type(of_type, hover_text(hover));
                }
            }
        }
        out
    }

    /// The place of the last character of what the attribute at `at` is read on, when a name ends there.
    fn object_before(&self, (f, line, column): At) -> Option<At> {
        let mut before = self.texts[f].split('\n').nth(line as usize)?.encode_utf16();
        let units: Vec<u16> = before.by_ref().take(column as usize).collect();
        let text = String::from_utf16(&units).ok()?;
        let object = text.trim_end().strip_suffix('.')?.trim_end();
        let is_name = object.ends_with(|c: char| c == '_' || c.is_alphanumeric());
        is_name.then(|| (f, line, object.encode_utf16().count() as u32 - 1))
    }

    /// Whether ty knows all that a value may be: one type, or several that are each outside the repo,
    /// by the definitions of its type and how ty shows it.
    fn is_known_type(&self, of_type: &Value, shown: &str) -> bool {
        let goals = self.goals(of_type).unwrap_or_default();
        let text = shown.trim_start_matches("```python").trim_start();
        let text = text.lines().next().unwrap_or_default();
        // `Self@method (invariant)` is one type: the class the method is in, or one below it.
        let first = text.split(" (").next().unwrap_or_default();
        if first.starts_with("Self@") && !first.contains(' ') {
            return true;
        }
        named_types(text).is_some_and(|types| {
            goals.len() == 1 && types.len() == 1
                || !goals.is_empty() && goals.iter().all(|goal| *goal == Goal::Outside)
        })
    }

    /// The one node of the method `name`, no accessor, whose `def` a definition of ty's is.
    fn method_at(&self, goal: &Goal, name: &str, nodes: &Nodes) -> Option<usize> {
        let def = self.repo.written(self.repo.def(goal)?);
        let facts = self.repo.def_facts(def);
        if facts.class.is_none() || facts.property || facts.name != name {
            return None;
        }
        match nodes.innermost(&self.rels[def.0], name, def.1)[..] {
            [node] => Some(node),
            _ => None,
        }
    }

    /// The answers for the calls from ty's definitions at each call's name in this state; `proven`
    /// gates each constructor by the constructions (python_init.rs). A call ty ended before it had
    /// answered whole is a tool error, and is listed.
    fn answer_in(
        &self,
        nodes: &[ToolNode],
        calls: &[ToolCall],
        constructions: &Constructions,
    ) -> Result<CallsAnswered, String> {
        let asked = self.places_of(calls);
        let by_name = Nodes::new(nodes);
        let rels: Vec<&str> = self.rels.iter().map(String::as_str).collect();
        let proven = |class, by, new| self.proven(constructions, class, by, new);
        let mut out = CallsAnswered {
            answers: calls
                .iter()
                .map(|_| unresolved(UnresolvedReason::Indirect))
                .collect(),
            answered: 0,
            left: Vec::new(),
        };
        for asked in asked.chunks(CALLS_AT_ONCE) {
            let places: Vec<At> = asked.iter().map(|a| a.1).collect();
            // A call's two questions follow each other, so ty ends between two calls.
            let both: Vec<(&'static str, At)> = places
                .iter()
                .flat_map(|at| [(DEFINITION, *at), (TYPE_DEFINITION, *at)])
                .collect();
            let both = self.ask_each(&both)?;
            let given: Vec<Option<(&Value, &Value)>> = both
                .chunks(2)
                .map(|two| Some((two[0].as_ref()?, two[1].as_ref()?)))
                .collect();
            let hover_at: Vec<usize> = given
                .iter()
                .enumerate()
                .filter(|(_, two)| {
                    two.is_some_and(|(definition, ty)| self.needs_hover(definition, ty))
                })
                .map(|(k, _)| k)
                .collect();
            let hovers: Vec<(&'static str, At)> =
                hover_at.iter().map(|k| (HOVER, places[*k])).collect();
            let hovers: HashMap<usize, Option<Value>> =
                hover_at.into_iter().zip(self.ask_each(&hovers)?).collect();
            for (k, (i, _)) in asked.iter().enumerate() {
                let hover = hovers.get(&k);
                let (Some((definition, ty)), false) = (given[k], matches!(hover, Some(None)))
                else {
                    out.answers[*i] = failed_answer();
                    out.left.push(*i);
                    continue;
                };
                let at = AtCall {
                    definition: self.goals(definition),
                    type_definition: self.goals(ty),
                    hover: hover.and_then(Option::as_ref).map(hover_text),
                };
                out.answers[*i] =
                    answer_call(&self.repo, &rels, &by_name, &calls[*i].name, &at, &proven);
                out.answered += 1;
            }
        }
        Ok(out)
    }

    /// Whether the hover must tell what a call calls: its type is a class of the repo that its
    /// definition is not, so it is the class object or an instance of it.
    fn needs_hover(&self, definition: &Value, ty: &Value) -> bool {
        let classes = |answer: &Value| -> HashSet<Written> {
            let goals = self.goals(answer).unwrap_or_default();
            goals.iter().filter_map(|g| self.repo.class(g)).collect()
        };
        !classes(ty).is_subset(&classes(definition))
    }
}

/// What ty answered of the calls: an answer for each, how many of them ty answered, and the calls
/// it ended before it had answered.
struct CallsAnswered {
    answers: Vec<ToolAnswer>,
    answered: usize,
    left: Vec<usize>,
}

impl PythonTypes for TyTypes {
    /// The module name a file is imported by: see [`module_names`].
    fn module_name(&self, file: &str) -> Option<&str> {
        self.by_rel.get(file).map(|f| self.modules[*f].as_str())
    }

    fn is_repo_module(&self, module: &str) -> bool {
        self.modules.iter().any(|m| m == module)
    }

    /// The type of the expression at a place, in characters, of a file, as ty's definitions lead to
    /// its class: `module.Class` for an instance and `type[module.Class]` for the class object; none
    /// where ty's places name no one class.
    fn type_at(&self, file: &str, start: usize, end: usize) -> Option<Cow<'_, str>> {
        let f = *self.by_rel.get(file)?;
        if let Some(t) = self.types.borrow().get(&(f, start, end)) {
            return t.clone().map(Cow::Owned);
        }
        let text = &self.texts[f];
        let byte = |at: usize| {
            if text.is_ascii() {
                Some(at)
            } else {
                text.char_indices()
                    .map(|(b, _)| b)
                    .chain(std::iter::once(text.len()))
                    .nth(at)
            }
        };
        let found = match (byte(start), byte(end)) {
            (Some(s), Some(e)) if s < e && e <= text.len() => self.find_type(f, s, e),
            _ => None,
        };
        self.types
            .borrow_mut()
            .insert((f, start, end), found.clone());
        found.map(Cow::Owned)
    }

    /// The one class of the repo a type names, as `app.made.App`; its arguments are left out.
    fn class_of_type(&self, ty: &str) -> Option<ClassId> {
        let (module, name) = ty.split('[').next()?.rsplit_once('.')?;
        let mut found = self
            .modules
            .iter()
            .enumerate()
            .filter(|(_, m)| *m == module)
            .flat_map(|(f, _)| {
                self.repo.sources[f]
                    .classes
                    .iter()
                    .filter(|(_, c)| c.name == name)
                    .map(move |(line, _)| (f, *line))
            });
        match (found.next(), found.next()) {
            (Some(c), None) => class_id(Class::Repo(c)),
            _ => None,
        }
    }

    fn class_place(&self, class: ClassId) -> Option<(&str, &str, u32)> {
        let Class::Repo((f, line)) = class_of_id(class) else {
            return None;
        };
        let c = self.repo.sources.get(f)?.classes.get(&line)?;
        Some((self.rels[f].as_str(), c.name.as_str(), line))
    }

    fn class_written_at(&self, file: &str, line: u32) -> Option<ClassId> {
        let f = *self.by_rel.get(file)?;
        self.repo.sources[f]
            .classes
            .contains_key(&line)
            .then(|| class_id(Class::Repo((f, line))))?
    }

    /// The classes of the repo whose order holds the class.
    fn classes_below(&self, class: ClassId) -> Vec<ClassId> {
        let class = class_of_id(class);
        let mut below: Vec<ClassId> = self
            .orders
            .iter()
            .filter(|(c, order)| Class::Repo(**c) != class && order.contains(&class))
            .filter_map(|(c, _)| class_id(Class::Repo(*c)))
            .collect();
        below.sort_unstable();
        below
    }

    /// The class and its order by C3 from each base's definition, up to the first class ty does not
    /// answer.
    fn order_of(&self, class: ClassId) -> Vec<ClassId> {
        self.order(class_of_id(class))
            .into_iter()
            .map_while(class_id)
            .collect()
    }

    fn order_known(&self, class: ClassId) -> bool {
        !self.order(class_of_id(class)).contains(&Class::Unknown)
    }

    fn library_class(&self, class: ClassId) -> Option<&(String, String)> {
        match class_of_id(class) {
            Class::Library(i) => self.repo.library.get(i).map(|l| &l.name),
            _ => None,
        }
    }

    fn library_classes(&self) -> Vec<&(String, String)> {
        self.repo.library.iter().map(|l| &l.name).collect()
    }

    /// The file of site-packages ty's definitions lead to for a module; none for typeshed's
    /// standard library.
    fn library_sources(&self, module: &str) -> Vec<&str> {
        self.sources
            .get(module)
            .map(String::as_str)
            .into_iter()
            .collect()
    }

    /// The first method of its name in the order of the one class of its name at the top of the
    /// file, as one node of the graph.
    fn method_node(
        &self,
        nodes: &[ToolNode],
        file: &str,
        class: &str,
        method: &str,
    ) -> Option<usize> {
        let f = *self.by_rel.get(file)?;
        let classes: Vec<Written> = self.repo.sources[f]
            .classes
            .iter()
            .filter(|(_, c)| c.name == class)
            .map(|(line, _)| (f, *line))
            .collect();
        let [class] = classes[..] else {
            return None;
        };
        let by_name = Nodes::new(nodes);
        for c in self.repo.repo_order(class) {
            let source = &self.repo.sources[c.0];
            let Some(line) = source
                .defs
                .iter()
                .filter(|(_, d)| d.name == method && d.class == Some(c) && !d.overload)
                .map(|(line, _)| *line)
                .max()
            else {
                continue;
            };
            let found = by_name.innermost(&self.rels[c.0], method, line);
            return (found.len() == 1).then(|| found[0]);
        }
        None
    }

    fn answer_calls(
        &self,
        nodes: &[ToolNode],
        calls: &[ToolCall],
        _files: &[(String, String)],
        constructions: &Constructions,
    ) -> Vec<ToolAnswer> {
        self.answer_in(nodes, calls, constructions)
            .map(|given| given.answers)
            .unwrap_or_else(|why| {
                self.server.borrow_mut().lost.get_or_insert(why);
                calls
                    .iter()
                    .map(|_| unresolved(UnresolvedReason::Indirect))
                    .collect()
            })
    }
}

/// The environment ty's server runs in, over the process's: ty starts no uv, which a project's or a
/// script's `project-manager` settings may ask for, and which may install what they name.
const SERVER_ENV: [(&str, &str); 1] = [("TY_UV", "off")];

/// The folder of packages of an environment that holds none, in the layout of a system's Python whose
/// folders name no version: one with a version would have ty take that version for the repo's code.
const NO_PACKAGES: &str = if cfg!(windows) {
    "Lib/site-packages"
} else {
    "lib/python3/dist-packages"
};

/// Makes the folder of an environment that holds no package, which ty reads in place of what the
/// shell would have it read.
fn make_empty_environment(scratch: &Path) -> Result<PathBuf, String> {
    let dir = scratch.join("no-packages");
    std::fs::create_dir_all(dir.join(NO_PACKAGES))
        .map_err(|e| format!("{} could not be made: {e}", dir.display()))?;
    Ok(dir)
}

/// The variables by which the shell would have ty read more packages than the environment it is
/// given, each naming the folder `empty` instead. `XDG_CONFIG_HOME`, else the home folder, and on
/// Windows `APPDATA`, holds the user's own `ty.toml`, whose `extra-paths` ty adds to the repo's. ty
/// reads `PYTHONPATH` itself: it stays when the Python on the PATH is `given`, which reports those
/// folders among the ones it imports from.
fn shell_env(
    on_windows: bool,
    (environment, given): (&Environment, Option<&Path>),
    empty: &Path,
) -> Vec<(&'static str, String)> {
    let mut names = vec![if on_windows {
        "APPDATA"
    } else {
        "XDG_CONFIG_HOME"
    }];
    if given.is_none() || !matches!(environment, Environment::Interpreter(_)) {
        names.push("PYTHONPATH");
    }
    let empty = empty.to_string_lossy();
    names.into_iter().map(|n| (n, empty.to_string())).collect()
}

/// ty's settings: no diagnostics, return types inferred, and the folder of the environment to read,
/// the one chosen for the repo or an empty one: given none, ty looks for one by `VIRTUAL_ENV`,
/// `CONDA_PREFIX` and the PATH. ty takes the folder above an interpreter's `bin` for its environment,
/// which the one above a link to it, or above a starter of another Python, is not; so it is given no
/// interpreter.
fn settings_of(python: &Path) -> Value {
    json!({
        "diagnosticMode": "off",
        "configuration": {
            "analysis": {"return-type-inference": RETURN_TYPE_INFERENCE},
            "environment": {"python": python.to_string_lossy()},
        },
    })
}

/// ty's answers for the calls, then the modules' (python_types.rs) on ty's answers: one `ty server`
/// on a scratch copy of the files, given the chosen environment by its folder, `given`.
pub fn answer_with_ty(
    input: &ToolInput,
    program: &str,
    (environment, given): (&Environment, Option<&Path>),
    place: &ScratchPlace,
    repo_dir: &Path,
    sink: &mut dyn ToolSink,
) -> Result<Vec<ToolAnswer>, String> {
    let modules = PythonModules::chosen(PythonTool::Ty, place.env())?;
    let scratch = place.make()?;
    run_in(
        scratch.path(),
        input,
        program,
        (environment, given),
        modules,
        (place.env(), repo_dir),
        sink,
    )
}

/// The settings file ty takes its settings from at the repo's root, and its text; None when the root
/// has none of ty's.
fn settings_at_root(read: &dyn Fn(&str) -> Option<String>) -> Option<(&'static str, String)> {
    read(TY_SETTINGS)
        .map(|text| (TY_SETTINGS, text))
        .or_else(|| {
            read(PROJECT_MARKER)
                .filter(|text| pyproject_has_tool(text, TY))
                .map(|text| (PROJECT_MARKER, text))
        })
}

/// Why ty could not take its settings, from its log: what it says up to where it goes on, on one
/// line and without the lines of the file it shows; None when the log says nothing of it.
fn why_not_loaded(log: &str, roots: [&Path; 2]) -> Option<String> {
    let said = log.split_once(NOT_LOADED)?.1.split_once("`: ")?.1;
    let said = said.split_once(GOES_ON).map_or(said, |(why, _)| why);
    let lines: Vec<&str> = said
        .lines()
        .map(|line| {
            line.trim()
                .trim_start_matches("--> ")
                .trim_start_matches(": ")
        })
        .filter(|line| !line.is_empty() && !line.split(' ').take(2).any(|word| word == "|"))
        .collect();
    (!lines.is_empty()).then(|| in_repo(&lines.join(": "), roots))
}

/// The folder of the environment an interpreter is in, as ty takes it: the one above its `bin`.
fn folder_above(program: &Path) -> Option<PathBuf> {
    program
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
}

/// Whether ty's reason is about the environment it is given, which it then names whole, and not
/// about a setting.
fn is_of_environment(why: &str, given: &Path) -> bool {
    why.contains(&format!("`{}`", given.display()))
}

/// The note for what ty could not take as it started: `why` is its own reason, `settings` the
/// settings file at the root, `given` the folder of the environment chosen.
fn not_taken_note(
    why: Option<&str>,
    settings: Option<&str>,
    environment: &Environment,
    given: Option<&Path>,
) -> String {
    if let Some(why) = why.filter(|why| given.is_some_and(|given| is_of_environment(why, given))) {
        // ty gives one reason only, so one of its settings may be left out for another.
        let hidden = settings.map_or(String::new(), |file| {
            format!("; ty gives no other reason, so not all of {file} may be in use")
        });
        let fix = match environment {
            Environment::Folder(_) => "make that environment again",
            _ => "make a virtual environment at the top of the repo (`python3 -m venv .venv`)",
        };
        return format!(
            "ty could not read the Python environment it is given: {why}{hidden}; to have its packages read, {fix} and install them there"
        );
    }
    let named = why.is_some_and(|why| TY_CONFIG_FILES.iter().any(|name| why.contains(name)));
    let said: Vec<&str> = settings.filter(|_| !named).into_iter().chain(why).collect();
    if said.is_empty() {
        return "ty could not take all its settings".to_string();
    }
    format!("ty could not take all its settings: {}", said.join(": "))
}

/// Whether the environment a settings file names, a folder or an interpreter relative to the repo's
/// root, is the one chosen, whose folder is `given`; never when there is none.
fn is_chosen(
    named: &str,
    environment: &Environment,
    given: Option<&Path>,
    repo_dir: &Path,
) -> bool {
    let Some(given) = given else {
        return false;
    };
    let named = repo_dir.join(named);
    if matches!(environment, Environment::Interpreter(program) if Path::new(program) == named) {
        return true;
    }
    let real = |file: &Path| file.canonicalize().ok();
    // An interpreter stands for the folder of its environment: a virtual environment's is often a
    // link out of it, and an installation's may be a link into it.
    let above = folder_above(&named);
    let is_virtual = |dir: &PathBuf| dir.join(ENVIRONMENT_MARK).is_file();
    let installation = match &above {
        Some(dir) if is_virtual(dir) => None,
        _ => real(&named).as_deref().and_then(folder_above),
    };
    let folders = [Some(named), above, installation];
    let given = real(given);
    given.is_some() && folders.iter().flatten().any(|dir| real(dir) == given)
}

/// Asks one of the rules that ask ty on after its answers (python_types.rs), whose answers are whole
/// or none: with ty ended midway, a rule would take a question with no answer for one ty cannot
/// answer. Gives what the rule gives, or why its answers are left out.
fn ask_rules<T>(
    types: &TyTypes,
    answers: &mut Vec<ToolAnswer>,
    rule: impl FnOnce(&mut Vec<ToolAnswer>) -> T,
) -> Result<T, String> {
    let before = answers.clone();
    let out = rule(answers);
    match types.server.borrow_mut().take_lost() {
        None => Ok(out),
        Some(why) => {
            *answers = before;
            Err(why)
        }
    }
}

fn run_in(
    scratch: &Path,
    input: &ToolInput,
    program: &str,
    (environment, given): (&Environment, Option<&Path>),
    modules: PythonModules,
    (env, repo_dir): (&ProcessEnv, &Path),
    sink: &mut dyn ToolSink,
) -> Result<Vec<ToolAnswer>, String> {
    let folder = scratch.join("repo");
    let files = write_repo(&folder, &input.files, &TY_CONFIG_FILES, input.read)?;
    let of_ty = settings_at_root(input.read);
    let configs: Vec<(String, String)> = of_ty
        .iter()
        .map(|(name, text)| (name.to_string(), text.clone()))
        .collect();
    let installed: Vec<String> = given
        .into_iter()
        .flat_map(crate::python_env::site_packages_of)
        .collect();
    let ignored = crate::python_ignored::lay_out(env, repo_dir, &folder, &configs, &installed)?;
    sink.read_from(&ignored.places);
    let rels: Vec<String> = files.iter().map(|(r, _)| r.clone()).collect();
    let texts: Vec<String> = files.iter().map(|(_, t)| t.clone()).collect();
    let root = standard_path(&folder.to_string_lossy());
    let uri = file_uri(&root);
    let empty = make_empty_environment(scratch)?;
    let settings = settings_of(given.unwrap_or(&empty));
    let shell = shell_env(cfg!(windows), (environment, given), &empty);
    // ty names a settings file it cannot take in its log alone.
    let log = scratch.join("ty.log");
    let start = {
        let (program, folder, root, uri) = (program.to_string(), folder.clone(), root.clone(), uri);
        let mut options = settings.clone();
        options["logLevel"] = json!("error");
        options["logFile"] = json!(log.to_string_lossy());
        let first = rels.first().cloned();
        let env = env.clone();
        move || {
            let shell = shell.iter().map(|(name, value)| (*name, value.as_str()));
            let more: Vec<(&str, &str)> = SERVER_ENV.into_iter().chain(shell).collect();
            let mut lsp =
                LanguageServer::start(TY, &program, &["server".to_string()], &folder, &env, &more)?;
            lsp.answer_configuration(settings.clone());
            match start_session(&mut lsp, &uri, &root, options.clone(), first.as_ref()) {
                Ok(()) => Ok(lsp),
                Err(e) => {
                    lsp.close();
                    Err(e)
                }
            }
        }
    };
    let lsp = start()?;
    if !lsp.shown_errors().is_empty() {
        let own = folder.canonicalize().map_or_else(|_| folder.clone(), plain);
        let said = std::fs::read_to_string(&log).unwrap_or_default();
        let why = why_not_loaded(&said, [&own, &folder]);
        sink.note(&not_taken_note(
            why.as_deref(),
            of_ty.as_ref().map(|(name, _)| *name),
            environment,
            given,
        ));
    } else if let Some((name, text)) = &of_ty
        && let Some(named) = ty_environment(name, text)
        && !is_chosen(&named, environment, given, repo_dir)
    {
        let why = match given {
            Some(_) => "ty is given the one chosen for the repo",
            None => "none is chosen for the repo",
        };
        sink.note(&format!(
            "the Python environment {name} names ({named}) is not read, as {why}"
        ));
    }
    let server = Server::new(lsp, Box::new(start), format!("{root}/"), &rels, texts);
    let types = TyTypes::open(server, rels)?;
    let constructions = if modules.construction {
        Constructions::read(&input.files, &types)
    } else {
        Constructions::off()
    };
    // What the constructions rest on must be whole, as each answer rests on it.
    if let Some(why) = types.server.borrow_mut().take_lost() {
        return Err(why);
    }
    let CallsAnswered {
        mut answers,
        answered,
        left,
    } = types.answer_in(&input.nodes, &input.calls, &constructions)?;
    let ended = types.server.borrow_mut().take_lost();
    if let Some(why) = &ended {
        if answered == 0 {
            return Err(why.clone());
        }
        let calls = left.iter().map(|i| &input.calls[*i]);
        let failed: HashMap<(&str, u32, &str), &str> = calls
            .map(|call| ((call.path.as_str(), call.pos, call.name.as_str()), &**why))
            .collect();
        let lost = Lost {
            answered: input.calls.iter().map(|call| call.path.clone()).collect(),
            ended: Some(why.clone()),
            ..Lost::default()
        };
        if let Some(note) = lost.note(input, &failed) {
            sink.note(&note);
        }
    }
    let again =
        |files: &[(String, String)]| Ok(Box::new(types.overlaid(files)) as Box<dyn PythonTypes>);
    let again: RunAgain = &again;
    let mut left_out: Option<String> = None;
    // Whether ty can be asked on; the first reason it could not is kept for the note.
    let mut goes_on = |lost: Option<String>| {
        if left_out.is_none() {
            left_out = lost;
        }
        types.server.borrow().answers()
    };
    let mut runs = goes_on(ended);
    let mut second = None;
    if runs && modules.fixtures {
        let fixtures = ask_rules(&types, &mut answers, |answers| {
            answer_fixtures(
                input,
                &types,
                &constructions,
                again,
                answers,
                modules.contextmanager,
            )
        });
        match fixtures {
            Ok(given) => second = given,
            Err(why) => runs = goes_on(Some(why)),
        }
    }
    if runs && modules.values {
        let values = ask_rules(&types, &mut answers, |answers| {
            answer_values(
                input,
                &types,
                second.as_ref(),
                answers,
                Infer {
                    returns: modules.returns,
                    attributes: modules.attributes,
                },
            );
        });
        runs = goes_on(values.err());
    }
    let own_rules = [
        (
            modules.asserts,
            crate::python_own::assert_overlay as fn(&[(String, String)]) -> _,
        ),
        (modules.submodules, crate::python_own::submodule_overlay),
    ];
    for (on, overlay) in own_rules {
        if runs
            && on
            && let Some(overlay) = overlay(&input.files)
        {
            let own = ask_rules(&types, &mut answers, |answers| {
                crate::python_own::answer_again(input, &overlay, again, &constructions, answers);
            });
            runs = goes_on(own.err());
        }
    }
    if let Some(why) = left_out {
        let open = answers
            .iter()
            .filter(|a| matches!(a, ToolAnswer::Unresolved { .. }))
            .count();
        sink.note(&format!(
            "{why} before code-graph's rules for fixtures, values and overlays had every answer, so those cut short add none: {} unresolved in all",
            counted(open, "call")
        ));
    }
    if let Some(accesses) = input.accesses.as_deref().filter(|_| runs) {
        sink.accessed(types.answer_accesses(&input.nodes, accesses));
        if let Some(why) = types.server.borrow_mut().take_lost() {
            sink.note(&format!(
                "{why} before it had answered every method read as a value, so name-based resolution for the rest"
            ));
        }
    }
    Ok(answers)
}

/// Initializes the server, then waits for its settings: ty asks for them and holds every request
/// back until they come, so one request waits for that.
fn start_session(
    lsp: &mut LanguageServer,
    uri: &str,
    root: &str,
    settings: Value,
    first: Option<&String>,
) -> Result<(), String> {
    lsp.request(
        "initialize",
        json!({
            "processId": null, "rootUri": uri, "workspaceFolders": [{"uri": uri, "name": "repo"}],
            "initializationOptions": settings,
            "capabilities": {
                "workspace": {"configuration": true},
                "textDocument": {
                    "definition": {"linkSupport": true},
                    "declaration": {"linkSupport": true},
                    "typeDefinition": {"linkSupport": true},
                    "inlayHint": {},
                },
                "general": {"positionEncodings": ["utf-16"]},
            },
        }),
    )?;
    lsp.notify("initialized", json!({}))?;
    if let Some(first) = first {
        lsp.request(
            HOVER,
            json!({"textDocument": {"uri": file_uri(&format!("{root}/{first}"))}, "position": {"line": 0, "character": 0}}),
        )?;
    }
    Ok(())
}

/// ty, the type-based tool for Python when chosen.
pub struct TyTool {
    copy: ToolCopy,
}

/// ty opened with the `ty` the find order found, and the environment chosen for the repo.
struct OpenedTy {
    program: String,
    environment: Environment,
    scratch: ScratchPlace,
    repo_dir: PathBuf,
}

impl OpenedTool for OpenedTy {
    fn answer(&self, input: &ToolInput, sink: &mut dyn ToolSink) -> Result<Answered, String> {
        answer_with_scripts(input, sink, |input, sink| self.answer_files(input, sink))
    }
}

impl OpenedTy {
    /// Answers for files whose names all end in `.py`.
    fn answer_files(&self, input: &ToolInput, sink: &mut dyn ToolSink) -> Result<Answered, String> {
        let packages = packages_of(&self.environment, &self.scratch);
        match &packages {
            Ok(packages) => sink.read_from(&packages.folders),
            Err(why) => sink.note(&format!(
                "{NO_ENVIRONMENT}: {why}; calls into installed packages are left unresolved"
            )),
        }
        let given = packages.ok().map(|packages| PathBuf::from(packages.prefix));
        answer_with_ty(
            input,
            &self.program,
            (&self.environment, given.as_deref()),
            &self.scratch,
            &self.repo_dir,
            sink,
        )
        .map(Answered::Answers)
    }
}

impl LanguageTool for TyTool {
    fn name(&self) -> &str {
        "ty"
    }

    fn copy(&self) -> &ToolCopy {
        &self.copy
    }

    fn reads(&self, path: &str) -> bool {
        TY_CONFIG_FILES.contains(&name_of(path))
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
        Opened::Tool(Box::new(OpenedTy {
            program: found.path.clone(),
            environment: environment_of(repo_dir, places),
            scratch,
            repo_dir: repo_dir.to_path_buf(),
        }))
    }

    /// ty's version, the settings it runs with, the settings files it is given, so a layer built when
    /// it was given fewer is stale, the environment chosen for the repo, and each site-packages folder
    /// it read with what is installed there.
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
            format!("ty: {}", version.as_deref().unwrap_or("none")),
            format!("settings: return-type-inference = {RETURN_TYPE_INFERENCE}"),
            format!("settings files: {}", TY_CONFIG_FILES.join(", ")),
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

/// ty: the user's own `ty` at a version code-graph supports, else code-graph's pinned copy.
pub static TY_TOOL: LazyLock<TyTool> = LazyLock::new(|| TyTool {
    copy: ToolCopy::Program(ProgramCopy {
        program: TY.to_string(),
        what: "ty".to_string(),
        version_args: vec!["--version".to_string()],
        env: Vec::new(),
        report: Box::new(|output| output.stdout.trim().to_string()),
        lowest: format!("ty {LOWEST_TY}"),
        supported: Box::new(supported_ty),
        user_places: Some(Box::new(crate::copy::installer_places)),
        program_installs: true,
        release: Some(ty_pin()),
    }),
});

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::contract::NoSink;

    fn node(name: &str, start: u32, end: u32) -> ToolNode {
        ToolNode {
            path: "app.py".to_string(),
            name: name.to_string(),
            start,
            end,
        }
    }

    /// A class object or an instance called at a bare decorator, as Python runs it: `@hook`
    /// applies `type(hook).__call__`, the first `__call__` in Hook's order, written on Base.
    const BARE_DECORATOR: &str = "\
import functools


class Base:
    def __call__(self, fn):
        return fn


class Hook(Base):
    pass


hook = Hook()


@hook
def handler():
    return 1
";

    /// A name rebound by a decorator whose value ty does not know: calling `other` runs plain's
    /// `inner`, which runs `other` itself, the def the name declares.
    const DECORATED_NAME: &str = "\
import functools


def untyped(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        return fn(*args, **kwargs)
    return wrapper


def plain(fn):
    def inner(*args):
        return fn(*args)
    return inner


@untyped
def task():
    return 1


@plain
def other():
    return 2


def main():
    task()
    other()
";

    #[test]
    fn a_bare_decorator_runs_the_first_call_in_its_class_order() {
        let mut repo = Repo::new(&[BARE_DECORATOR]);
        // ty 1.5.0 at Hook's base `Base` (line 9): Base's class name (line 4).
        repo.bases.insert((0, 9), vec![Class::Repo((0, 4))]);
        let nodes = [
            node("Base", 4, 6),
            node("__call__", 5, 6),
            node("Hook", 9, 10),
            node("handler", 16, 18),
        ];
        // ty 1.5.0 at `@hook` (line 16): the definition is `hook = Hook()` (line 13), no class's or
        // def's name; the type's is Hook's name (line 9); the hover is "Hook", an instance.
        let at = AtCall {
            definition: Some(vec![Goal::Repo(0, 13, false)]),
            type_definition: Some(vec![Goal::Repo(0, 9, true)]),
            hover: Some("Hook"),
        };
        assert_eq!(
            answer_call(
                &repo,
                &["app.py"],
                &Nodes::new(&nodes),
                "hook",
                &at,
                &|_, _, _| true
            ),
            ToolAnswer::Resolved {
                nodes: vec![1],
                may: Vec::new()
            }
        );
        // A hover naming the class object, `type[Hook]`, constructs Hook instead: Hook has no
        // `__init__` of the repo in its order, so the class alone is reached.
        let object = AtCall {
            hover: Some("<class 'Hook'>"),
            ..at
        };
        assert_eq!(
            answer_call(
                &repo,
                &["app.py"],
                &Nodes::new(&nodes),
                "hook",
                &object,
                &|_, _, _| true
            ),
            ToolAnswer::Resolved {
                nodes: vec![2],
                may: Vec::new()
            }
        );
    }

    #[test]
    fn a_decorated_name_whose_type_ty_does_not_know_keeps_its_own_def() {
        let repo = Repo::new(&[DECORATED_NAME]);
        let nodes = [
            node("untyped", 4, 9),
            node("wrapper", 6, 7),
            node("plain", 11, 14),
            node("inner", 12, 13),
            node("task", 17, 19),
            node("other", 22, 24),
            node("main", 27, 29),
        ];
        let files = ["app.py"];
        // ty 1.5.0 at `other()` (line 29): definitions plain's `inner` (line 12) and `other`
        // (line 23), no type's definition. Python runs inner, then other through it.
        let other = AtCall {
            definition: Some(vec![Goal::Repo(0, 12, true), Goal::Repo(0, 23, true)]),
            type_definition: Some(Vec::new()),
            hover: None,
        };
        assert_eq!(
            answer_call(
                &repo,
                &files,
                &Nodes::new(&nodes),
                "other",
                &other,
                &|_, _, _| true
            ),
            ToolAnswer::Resolved {
                nodes: vec![5],
                may: Vec::new()
            }
        );
        // ty 1.5.0 at `task()` (line 28): the definition is task (line 18), and no type's.
        let task = AtCall {
            definition: Some(vec![Goal::Repo(0, 18, true)]),
            type_definition: Some(Vec::new()),
            hover: None,
        };
        assert_eq!(
            answer_call(
                &repo,
                &files,
                &Nodes::new(&nodes),
                "task",
                &task,
                &|_, _, _| true
            ),
            ToolAnswer::Resolved {
                nodes: vec![4],
                may: Vec::new()
            }
        );
    }

    #[test]
    fn an_overload_stub_stands_for_the_def_below_it() {
        let text = "\
from typing import overload


@overload
def pick(x: int) -> int: ...


def pick(x):
    return x
";
        let repo = Repo::new(&[text]);
        assert_eq!(repo.written((0, 5)), (0, 8));
        assert_eq!(repo.written((0, 8)), (0, 8));
    }

    #[test]
    fn the_class_order_is_c3_and_stops_at_a_class_outside_the_repo() {
        let text = "\
class A:
    pass
class B(A):
    pass
class C(A):
    pass
class D(B, C):
    pass
class E(Exception):
    pass
";
        let mut repo = Repo::new(&[text]);
        let r = Class::Repo;
        repo.bases.insert((0, 3), vec![r((0, 1))]);
        repo.bases.insert((0, 5), vec![r((0, 1))]);
        repo.bases.insert((0, 7), vec![r((0, 3)), r((0, 5))]);
        repo.bases.insert((0, 9), vec![Class::Unknown]);
        let order = |c| repo.order(r(c));
        assert_eq!(
            order((0, 7)),
            vec![r((0, 7)), r((0, 3)), r((0, 5)), r((0, 1))]
        );
        assert_eq!(order((0, 9)), vec![r((0, 9)), Class::Unknown]);
        assert_eq!(repo.repo_order((0, 9)), vec![(0, 9)]);
    }

    #[test]
    fn a_dataclass_writes_its_own_init_unless_init_is_false() {
        let text = "\
from dataclasses import dataclass


@dataclass
class Made:
    x: int


@dataclass(init=False)
class Own:
    def __init__(self):
        pass
";
        let repo = Repo::new(&[text]);
        assert!(repo.class_facts((0, 5)).makes_init);
        assert!(!repo.class_facts((0, 10)).makes_init);
        assert_eq!(repo.class_facts((0, 10)).init, Some(11));
    }

    #[test]
    fn ty_1_5_0_and_later_are_supported() {
        assert!(supported_ty("ty 1.5.0 (0942e1bcb 2026-12-17)"));
        assert!(supported_ty("ty 1.10.2"));
        assert!(!supported_ty("ty 1.4.0 (aaaaaaaaa 2026-11-01)"));
        assert!(!supported_ty("pyrefly 1.5.0"));
        assert!(!supported_ty(""));
    }

    #[test]
    fn the_pin_holds_one_wheel_for_each_machine_with_its_program_under_bin() {
        let pin = ty_pin();
        assert_eq!(pin.version, LOWEST_TY);
        assert_eq!(pin.assets.len(), 6);
        for asset in pin.assets.values() {
            assert!(asset.url.ends_with(".whl"));
            assert!(asset.sha256.as_deref().is_some_and(|s| s.len() == 64));
            assert_eq!(
                asset.archive,
                ReleaseArchive::Zip {
                    from: "ty-1.5.0.data/scripts/".to_string(),
                    to: "bin/".to_string()
                }
            );
        }
    }

    #[test]
    fn ty_runs_with_return_types_inferred_and_the_chosen_environments_folder() {
        let settings = settings_of(Path::new("/env"));
        assert_eq!(
            settings["configuration"]["analysis"]["return-type-inference"],
            "always"
        );
        assert_eq!(settings["configuration"]["environment"]["python"], "/env");
        assert_eq!(settings["diagnosticMode"], "off");
    }

    #[test]
    fn the_shells_folders_of_packages_reach_ty_only_with_the_python_on_the_path() {
        // The folder of the user's own settings is another variable's on Windows.
        for (on_windows, settings) in [(false, "XDG_CONFIG_HOME"), (true, "APPDATA")] {
            let names = |environment: &Environment, given: Option<&str>| -> Vec<&str> {
                let given = given.map(Path::new);
                let env = shell_env(on_windows, (environment, given), Path::new("/none"));
                assert!(env.iter().all(|(_, folder)| folder == "/none"));
                env.into_iter().map(|(name, _)| name).collect()
            };
            let both = [settings, "PYTHONPATH"];
            assert_eq!(names(&Environment::None(String::new()), None), both);
            assert_eq!(
                names(&Environment::Folder("/env".into()), Some("/env")),
                both
            );
            let on_path = Environment::Interpreter("/bin/python3".to_string());
            assert_eq!(names(&on_path, Some("/")), [settings]);
            // One that did not say where its packages are is no environment.
            assert_eq!(names(&on_path, None), both);
        }
    }

    /// The answers' types of a repo with no `ty server` behind them: every question to ty is
    /// unanswered, and the classes' bases and the library's classes are as given.
    fn offline(
        files: &[(&str, &str)],
        bases: &[(Written, Vec<Class>)],
        library: Vec<LibraryClass>,
    ) -> TyTypes {
        let rels: Vec<String> = files.iter().map(|(r, _)| r.to_string()).collect();
        let texts: Vec<String> = files.iter().map(|(_, t)| t.to_string()).collect();
        let mut parser = Parser::new();
        let _ = parser.set_language(&tree_sitter_python::LANGUAGE.into());
        let server = Server {
            lsps: vec![None],
            start: None,
            root: "/nowhere/".to_string(),
            uris: rels
                .iter()
                .map(|r| file_uri(&format!("/nowhere/{r}")))
                .collect(),
            originals: Rc::new(texts.clone()),
            states: vec![HashMap::new()],
            lost: None,
            library_files: HashMap::new(),
            parser,
        };
        let mut repo = Repo::new(&texts.iter().map(String::as_str).collect::<Vec<_>>());
        repo.bases = bases.iter().cloned().collect();
        repo.library = library;
        let mut types = TyTypes {
            server: Rc::new(RefCell::new(server)),
            state: 0,
            by_rel: Rc::new(
                rels.iter()
                    .enumerate()
                    .map(|(i, r)| (r.clone(), i))
                    .collect(),
            ),
            modules: Rc::new(module_names(&rels)),
            rels: Rc::new(rels),
            names: names_of(&repo),
            texts: Rc::new(texts),
            repo,
            orders: Rc::new(HashMap::new()),
            sources: Rc::new(HashMap::new()),
            types: RefCell::new(HashMap::new()),
            trees: RefCell::new(HashMap::new()),
            hints: RefCell::new(HashMap::new()),
        };
        types.orders = Rc::new(types.all_orders());
        types
    }

    fn library(module: &str, name: &str, bases: Vec<Class>) -> LibraryClass {
        LibraryClass {
            name: (module.to_string(), name.to_string()),
            bases,
        }
    }

    #[test]
    fn a_library_module_is_named_by_its_path_below_site_packages_or_typeshed() {
        let typeshed = "/c/ty/vendored/typeshed/54c9/stdlib/";
        assert_eq!(
            library_module(&format!("{typeshed}enum.pyi")).as_deref(),
            Some("enum")
        );
        assert_eq!(
            library_module(&format!("{typeshed}collections/__init__.pyi")).as_deref(),
            Some("collections")
        );
        assert!(is_standard_library(&format!("{typeshed}enum.pyi")));
        let site = "/env/lib/python3.12/site-packages/";
        assert_eq!(
            library_module(&format!("{site}werkzeug/routing/map.py")).as_deref(),
            Some("werkzeug.routing.map")
        );
        assert_eq!(
            library_module(&format!("{site}click/__init__.py")).as_deref(),
            Some("click")
        );
        assert_eq!(
            library_module(&format!("{site}requests-stubs/api.pyi")).as_deref(),
            Some("requests.api")
        );
        assert!(!is_standard_library(&format!("{site}click/__init__.py")));
        assert_eq!(
            library_module("/usr/lib/python3/dist-packages/yaml/__init__.py").as_deref(),
            Some("yaml")
        );
        assert_eq!(library_module("/home/me/other/thing.py"), None);
        assert_eq!(library_module(&format!("{site}data.json")), None);
    }

    #[test]
    fn a_repo_file_is_named_as_ty_imports_it() {
        let rels: Vec<String> = [
            "conftest.py",
            "tests/test_app.py",
            "src/flask/__init__.py",
            "src/flask/app.py",
            "pkg/__init__.py",
            "pkg/sub/__init__.py",
            "pkg/sub/mod.py",
            "docs/conf/settings.py",
            "lib/inner/__init__.py",
            "lib/inner/x.py",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert_eq!(
            module_names(&rels),
            [
                "conftest",
                "tests.test_app",
                "flask",
                "flask.app",
                "pkg",
                "pkg.sub",
                "pkg.sub.mod",
                "docs.conf.settings",
                "lib.inner",
                "lib.inner.x",
            ]
        );
    }

    #[test]
    fn the_hover_tells_a_class_object_from_an_instance() {
        assert!(hover_shows_class_object("```python\n<class 'App'>\n```"));
        assert!(hover_shows_class_object("type[App]"));
        assert!(hover_shows_class_object(
            "```python\nclass App(\n    name: str\n)\n```"
        ));
        assert!(!hover_shows_class_object("```python\nApp\n```"));
        assert!(!hover_shows_class_object("def make() -> Unknown"));
        assert!(!hover_shows_class_object(""));
    }

    #[test]
    fn an_inlay_hint_names_a_return_by_one_located_class() {
        // ty 1.5.0's hints after `def make()` returning `App()`, after `def make_cls()` returning
        // `App`, and after a def returning `1` or a generator.
        let at = json!({"range": {"start": {"line": 8, "character": 6}, "end": {"line": 8, "character": 9}}, "uri": "file:///r/pkg/app.py"});
        let instance = json!([{"value": " -> "}, {"location": at, "value": "App"}]);
        let object = json!([{"value": " -> "}, {"value": "<class '"}, {"location": at, "value": "App"}, {"value": "'>"}]);
        let union = json!([{"value": " -> "}, {"location": at, "value": "Literal"}, {"value": "["}, {"location": at, "value": "1"}, {"value": "] | "}, {"location": at, "value": "Unknown"}]);
        let variable = json!([{"value": ": "}, {"location": at, "value": "App"}]);
        let unlocated = json!([{"value": " -> "}, {"value": "App"}]);
        assert_eq!(hint_return(&instance), Some((&at, false)));
        assert_eq!(hint_return(&object), Some((&at, true)));
        assert_eq!(hint_return(&union), None);
        assert_eq!(hint_return(&variable), None);
        assert_eq!(hint_return(&unlocated), None);
        assert_eq!(
            targets_of(&at),
            Some(vec![("/r/pkg/app.py".to_string(), (8, 6))])
        );
    }

    #[test]
    fn a_def_returns_by_its_annotation_or_ty_s_hint_and_a_replaced_def_is_unknown() {
        let text = "\
import functools
def plain(a, b):
    return App()
def annotated() -> App:
    pass
def object() -> type[app.App]:
    pass
def quoted() -> \"App\":
    pass
def union() -> App | None:
    pass
async def later():
    pass
@functools.cache
def cached():
    pass
class App:
    @staticmethod
    def build(x):
        pass
";
        let repo = Repo::new(&[text]);
        let returns = |line| repo.def_facts((0, line)).returns;
        assert_eq!(returns(2), Returns::Hint((0, 1, 15)));
        assert_eq!(returns(4), Returns::Annotated((0, 3, 19), false));
        assert_eq!(returns(6), Returns::Annotated((0, 5, 25), true));
        assert_eq!(returns(8), Returns::Unknown);
        assert_eq!(returns(10), Returns::Unknown);
        assert_eq!(returns(12), Returns::Unknown);
        assert_eq!(returns(15), Returns::Unknown);
        assert_eq!(returns(19), Returns::Hint((0, 18, 16)));
    }

    #[test]
    fn a_library_file_gives_its_classes_by_the_place_of_their_names() {
        let mut parser = Parser::new();
        let _ = parser.set_language(&tree_sitter_python::LANGUAGE.into());
        let file = LibraryFile::read(
            "class EnumMeta(type):\n    pass\nclass Flag(int, enum.Enum, metaclass=EnumMeta):\n    pass\n",
            &mut parser,
        )
        .unwrap();
        assert_eq!(
            file.classes[&(0, 6)],
            ("EnumMeta".to_string(), vec![("type".to_string(), (0, 15))])
        );
        assert_eq!(
            file.classes[&(2, 6)],
            (
                "Flag".to_string(),
                vec![("int".to_string(), (2, 11)), ("Enum".to_string(), (2, 21))]
            )
        );
    }

    const ORDERS: &str = "\
class Base:
    def run(self):
        pass
class Mid(Base):
    pass
class Top(Mid):
    def __init__(self):
        pass
class Lost(Base):
    def __init__(self):
        pass
class Other:
    pass
";

    #[test]
    fn the_order_passes_library_classes_that_define_no_method_and_stops_at_the_first_ty_does_not_answer()
     {
        // Base derives from builtins.object; Mid from Base; Top from Mid; Lost from Base and a base
        // ty does not answer; Other from enum.Enum, which derives from object.
        let r = Class::Repo;
        let types = offline(
            &[("pkg/app.py", ORDERS)],
            &[
                ((0, 1), vec![Class::Library(0)]),
                ((0, 4), vec![r((0, 1))]),
                ((0, 6), vec![r((0, 4))]),
                ((0, 9), vec![r((0, 1)), Class::Unknown]),
                ((0, 12), vec![Class::Library(1)]),
            ],
            vec![
                library("builtins", "object", Vec::new()),
                library("enum", "Enum", vec![Class::Library(0)]),
            ],
        );
        let id = |line: u64| (0u64, line);
        let object = (LIBRARY_ID, 0);
        assert_eq!(types.order_of(id(6)), vec![id(6), id(4), id(1), object]);
        assert!(types.order_known(id(6)));
        // Lost's order stops before the base ty does not answer.
        assert_eq!(types.order_of(id(9)), vec![id(9), id(1), object]);
        assert!(!types.order_known(id(9)));
        assert_eq!(
            types.library_class(object),
            Some(&("builtins".to_string(), "object".to_string()))
        );
        assert_eq!(types.library_class(id(1)), None);
        assert_eq!(types.library_classes().len(), 2);
        let mut below = types.classes_below(id(1));
        below.sort();
        assert_eq!(below, vec![id(4), id(6), id(9)]);
        assert_eq!(types.classes_below(object).len(), 5);
        // The repo's own order for a call: object passed, Enum a stop.
        assert_eq!(types.repo.repo_order((0, 6)), vec![(0, 6), (0, 4), (0, 1)]);
        assert_eq!(types.repo.repo_order((0, 12)), vec![(0, 12)]);
        assert_eq!(types.class_place(id(4)), Some(("pkg/app.py", "Mid", 4)));
        assert_eq!(types.class_place(object), None);
        assert_eq!(types.class_written_at("pkg/app.py", 6), Some(id(6)));
        assert_eq!(types.class_written_at("pkg/app.py", 7), None);
        // The method a call on an instance of Top runs: Base's run, by Top's order.
        let nodes = [
            ToolNode {
                path: "pkg/app.py".to_string(),
                name: "Base".to_string(),
                start: 1,
                end: 3,
            },
            ToolNode {
                path: "pkg/app.py".to_string(),
                name: "run".to_string(),
                start: 2,
                end: 3,
            },
        ];
        assert_eq!(
            types.method_node(&nodes, "pkg/app.py", "Top", "run"),
            Some(1)
        );
        assert_eq!(types.method_node(&nodes, "pkg/app.py", "Top", "gone"), None);
    }

    #[test]
    fn a_type_names_one_class_of_the_repo_by_its_module() {
        let types = offline(
            &[
                ("pkg/__init__.py", ""),
                (
                    "pkg/app.py",
                    "class App:\n    pass\nclass Twice:\n    pass\nclass Twice:\n    pass\n",
                ),
            ],
            &[],
            vec![library("click", "Group", Vec::new())],
        );
        assert_eq!(types.module_name("pkg/app.py"), Some("pkg.app"));
        assert!(types.is_repo_module("pkg"));
        assert!(!types.is_repo_module("click"));
        assert_eq!(types.class_of_type("pkg.app.App"), Some((1, 1)));
        assert_eq!(types.class_of_type("pkg.app.App[int]"), Some((1, 1)));
        assert_eq!(
            types.type_name(Class::Repo((1, 1))).as_deref(),
            Some("pkg.app.App")
        );
        // Two classes of one name in one module: neither is named by a type.
        assert_eq!(types.class_of_type("pkg.app.Twice"), None);
        assert_eq!(types.type_name(Class::Repo((1, 3))), None);
        assert_eq!(
            types.type_name(Class::Library(0)).as_deref(),
            Some("click.Group")
        );
        assert_eq!(types.class_of_type("click.Group"), None);
        assert_eq!(types.type_name(Class::Unknown), None);
    }

    #[test]
    fn a_question_ty_does_not_answer_gives_no_type_and_no_edge() {
        let text = "class App:\n    def run(self):\n        pass\ndef main():\n    a = App()\n    a.run()\n";
        let types = offline(&[("app.py", text)], &[], Vec::new());
        // `a` and `App()`, by their characters: ty answers nothing, so no type.
        assert_eq!(types.type_at("app.py", 56, 57), None);
        assert_eq!(types.type_at("app.py", 60, 65), None);
        assert_eq!(types.class_at("app.py", 60, 65), None);
        // A place that is no one expression, and a file outside the repo.
        assert_eq!(types.type_at("app.py", 55, 61), None);
        assert_eq!(types.type_at("other.py", 0, 1), None);
        let nodes = [
            ToolNode {
                path: "app.py".to_string(),
                name: "App".to_string(),
                start: 1,
                end: 3,
            },
            ToolNode {
                path: "app.py".to_string(),
                name: "run".to_string(),
                start: 2,
                end: 3,
            },
        ];
        let calls = [
            ToolCall {
                path: "app.py".to_string(),
                pos: 60,
                name: "App".to_string(),
                in_macro: false,
                read: false,
            },
            ToolCall {
                path: "app.py".to_string(),
                pos: 74,
                name: "run".to_string(),
                in_macro: false,
                read: false,
            },
        ];
        let files = [("app.py".to_string(), text.to_string())];
        let constructions = Constructions::read(&files, &types);
        let answers = types.answer_calls(&nodes, &calls, &files, &constructions);
        assert_eq!(answers.len(), 2);
        assert!(
            answers
                .iter()
                .all(|a| !matches!(a, ToolAnswer::Resolved { .. }))
        );
    }

    #[test]
    fn a_construction_runs_init_only_where_ty_answers_the_whole_order() {
        // ty's answer at `Top()` and at `Lost()`: the class object of each.
        let r = Class::Repo;
        let types = offline(
            &[("pkg/app.py", ORDERS)],
            &[
                ((0, 4), vec![r((0, 1))]),
                ((0, 6), vec![r((0, 4))]),
                ((0, 9), vec![r((0, 1)), Class::Unknown]),
            ],
            Vec::new(),
        );
        let files = [("pkg/app.py".to_string(), ORDERS.to_string())];
        let constructions = Constructions::read(&files, &types);
        let nodes = [
            ToolNode {
                path: "pkg/app.py".to_string(),
                name: "Top".to_string(),
                start: 6,
                end: 8,
            },
            ToolNode {
                path: "pkg/app.py".to_string(),
                name: "__init__".to_string(),
                start: 7,
                end: 8,
            },
            ToolNode {
                path: "pkg/app.py".to_string(),
                name: "Lost".to_string(),
                start: 9,
                end: 11,
            },
            ToolNode {
                path: "pkg/app.py".to_string(),
                name: "__init__".to_string(),
                start: 10,
                end: 11,
            },
        ];
        let proven = |class, by, new| types.proven(&constructions, class, by, new);
        let built = |line| AtCall {
            definition: Some(vec![Goal::Repo(0, line, true)]),
            type_definition: Some(vec![Goal::Repo(0, line, true)]),
            hover: None,
        };
        let by_name = Nodes::new(&nodes);
        assert_eq!(
            answer_call(
                &types.repo,
                &["pkg/app.py"],
                &by_name,
                "Top",
                &built(6),
                &proven
            ),
            ToolAnswer::Resolved {
                nodes: vec![0, 1],
                may: Vec::new()
            }
        );
        // Lost's order holds a base ty does not answer, which may replace the construction: the
        // class alone.
        assert_eq!(
            answer_call(
                &types.repo,
                &["pkg/app.py"],
                &by_name,
                "Lost",
                &built(9),
                &proven
            ),
            ToolAnswer::Resolved {
                nodes: vec![2],
                may: Vec::new()
            }
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_version_is_asked_in_the_programs_folder() {
        let tool = crate::spawn::recorder::Recorder::new("ty", "echo 'ty 9.9.9'");
        let found = FoundCopy {
            whose: "user".to_string(),
            path: tool.program.clone(),
            version: String::new(),
            note: None,
        };
        let repo = Path::new("/nowhere");
        let built = TY_TOOL.built_with(repo, &[], &found, &CopyPlaces::default());
        assert!(built.packages.starts_with("ty: ty 9.9.9\n"));
        tool.assert_started_in_own_folder(1);
    }

    #[test]
    fn tys_reason_for_settings_it_does_not_take_is_read_from_its_log() {
        let log = |why: &str| {
            format!(
                "2026-12-25 17:29:11 ERROR Failed to load project for workspace `file:///r/repo`: {why}. Continuing with valid settings\n"
            )
        };
        let roots = [Path::new("/r/repo"), Path::new("/s/repo")];
        let why = |text: &str| why_not_loaded(&log(text), roots).unwrap();
        // What ty 1.5.0 logs of a file with an unknown key, an environment that is not there and a
        // folder that is not there, which it does not name the file of.
        let broken = why(
            "Failed to discover project configuration: /r/repo/ty.toml is not a valid `ty.toml`: TOML parse error at line 2, column 1\n  |\n2 | foo=1\n  | ^^^\nunknown field `foo`, expected `root`\n",
        );
        assert_eq!(
            broken,
            "Failed to discover project configuration: ty.toml is not a valid `ty.toml`: TOML parse error at line 2, column 1: unknown field `foo`, expected `root`"
        );
        let environment = why(
            "Invalid `environment.python` setting\n\n--> Invalid setting in configuration file `/r/repo/ty.toml`\n  |\n2 | python='no'\n  |        ^^^^ does not point to a directory\n  |\n: No such file or directory (os error 2)",
        );
        assert_eq!(
            environment,
            "Invalid `environment.python` setting: Invalid setting in configuration file `ty.toml`: No such file or directory (os error 2)"
        );
        let folder = why("/r/repo/stubs does not point to a directory");
        assert_eq!(folder, "stubs does not point to a directory");
        assert_eq!(why_not_loaded("", roots), None);
        let start = "ty could not take all its settings";
        let note = |why: Option<&str>| {
            not_taken_note(
                why,
                Some("ty.toml"),
                &Environment::None(String::new()),
                None,
            )
        };
        assert_eq!(note(Some(&broken)), format!("{start}: {broken}"));
        assert_eq!(note(Some(&folder)), format!("{start}: ty.toml: {folder}"));
        assert_eq!(note(None), format!("{start}: ty.toml"));
        assert_eq!(
            not_taken_note(None, None, &Environment::None(String::new()), None),
            start
        );
        // The environment ty is given is no setting of the file's.
        let given = "Failed to iterate over the contents of the Python installation `/home/a`";
        let interpreter = Environment::Interpreter("/usr/bin/python3".to_string());
        let prefix = Some(Path::new("/home/a"));
        assert_eq!(
            not_taken_note(Some(given), Some("ty.toml"), &interpreter, prefix),
            format!(
                "ty could not read the Python environment it is given: {given}; ty gives no other reason, so not all of ty.toml may be in use; to have its packages read, make a virtual environment at the top of the repo (`python3 -m venv .venv`) and install them there"
            )
        );
        assert_eq!(
            not_taken_note(
                Some(given),
                None,
                &Environment::Folder("/home/a".into()),
                prefix
            ),
            format!(
                "ty could not read the Python environment it is given: {given}; to have its packages read, make that environment again and install them there"
            )
        );
        let folder_note = not_taken_note(Some(&folder), Some("ty.toml"), &interpreter, prefix);
        assert_eq!(folder_note, format!("{start}: ty.toml: {folder}"));
    }

    #[test]
    fn ty_takes_its_settings_from_its_own_file_before_the_table_of_a_pyproject() {
        let table = "[tool.ty]\n";
        let taken = |files: &[(&str, &str)]| {
            let read = |rel: &str| {
                let found = files.iter().find(|(name, _)| *name == rel);
                found.map(|(_, text)| text.to_string())
            };
            settings_at_root(&read).map(|(name, _)| name)
        };
        let both = [("ty.toml", ""), ("pyproject.toml", table)];
        assert_eq!(taken(&both), Some("ty.toml"));
        assert_eq!(taken(&both[1..]), Some("pyproject.toml"));
        assert_eq!(taken(&[("pyproject.toml", "[project]\n")]), None);
        assert_eq!(taken(&[("a/ty.toml", "")]), None);
        assert!(TY_TOOL.reads("ty.toml") && TY_TOOL.reads("a/pyproject.toml"));
        assert!(!TY_TOOL.reads("pyrefly.toml"));
    }

    #[test]
    fn a_stub_stands_for_the_source_beside_it() {
        let own = crate::scratch::testing::PrivateFolder::new("ty-stub");
        let made = own.place().make().unwrap();
        for name in ["both.py", "both.pyi", "alone.pyi"] {
            std::fs::write(made.path().join(name), "").unwrap();
        }
        let of = |name: &str| source_of(&made.path().join(name).to_string_lossy());
        assert!(of("both.pyi").ends_with("both.py"));
        assert!(of("both.py").ends_with("both.py"));
        assert!(of("alone.pyi").ends_with("alone.pyi"));
    }

    #[cfg(unix)]
    #[test]
    fn an_environment_named_by_its_folder_or_its_interpreter_is_the_one_chosen() {
        let own = crate::scratch::testing::PrivateFolder::new("ty-chosen");
        let made = own.place().make().unwrap();
        let repo = made.path().canonicalize().unwrap();
        for dir in [".venv/bin", "other/bin", "base/bin"] {
            std::fs::create_dir_all(repo.join(dir)).unwrap();
        }
        std::fs::write(repo.join("base/bin/python3"), "").unwrap();
        for env in [".venv", "other"] {
            let link = repo.join(env).join("bin/python");
            std::os::unix::fs::symlink(repo.join("base/bin/python3"), link).unwrap();
            std::fs::write(repo.join(env).join(ENVIRONMENT_MARK), "").unwrap();
        }
        // A link into the installation, and a starter that says its prefix is the installation.
        std::fs::create_dir_all(repo.join("links")).unwrap();
        std::os::unix::fs::symlink(repo.join("base/bin/python3"), repo.join("links/python3"))
            .unwrap();
        std::fs::write(repo.join("links/starter"), "").unwrap();
        let folder = Environment::Folder(repo.join(".venv"));
        let base = repo.join("base/bin/python3").to_string_lossy().into_owned();
        let interpreter = Environment::Interpreter(base);
        let chosen = |named: &str, environment: &Environment| {
            let given = match environment {
                Environment::Folder(dir) => dir.clone(),
                _ => repo.join("base"),
            };
            is_chosen(named, environment, Some(&given), &repo)
        };
        for named in [".venv", "./.venv/", ".venv/bin/python"] {
            assert!(chosen(named, &folder), "{named}");
        }
        for named in ["other", "other/bin/python", "base/bin/python3", "gone"] {
            assert!(!chosen(named, &folder), "{named}");
        }
        assert!(chosen("base", &interpreter));
        assert!(chosen("base/bin/python3", &interpreter));
        assert!(chosen("links/python3", &interpreter));
        assert!(!chosen("links/starter", &interpreter));
        let starter = repo.join("links/starter").to_string_lossy().into_owned();
        assert!(chosen("links/starter", &Environment::Interpreter(starter)));
        assert!(!chosen(".venv/bin/python", &interpreter));
        assert!(!chosen(".venv", &interpreter));
        assert!(!chosen("gone", &interpreter));
    }

    #[cfg(unix)]
    #[test]
    fn the_server_is_told_to_start_no_uv() {
        let ty = crate::spawn::recorder::Recorder::new("ty-server", "echo \"$TY_UV\" > \"$0.uv\"");
        let input = ToolInput {
            files: vec![("app.py".to_string(), "print()\n".to_string())],
            configs: vec![],
            read: &|_| None,
            nodes: vec![],
            calls: vec![],
            fields: None,
            accesses: None,
        };
        let none = Environment::None(String::new());
        let own = crate::scratch::testing::PrivateFolder::new("ty-server");
        let nowhere = Path::new("/nowhere");
        let answered = answer_with_ty(
            &input,
            &ty.program,
            (&none, None),
            &own.place(),
            nowhere,
            &mut NoSink,
        );
        assert!(answered.is_err());
        let told = std::fs::read_to_string(format!("{}.uv", ty.program)).unwrap();
        assert_eq!(told, "off\n");
    }
}
