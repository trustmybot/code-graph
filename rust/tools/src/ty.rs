//! Type-based resolution for Python on ty (docs/RUST_MIGRATION.md, "Python on ty"), chosen in place
//! of Pyrefly by `CODE_GRAPH_PYTHON_TOOL=ty` (python_types.rs). The user's own `ty` is found by the
//! find order, at 1.5.0 or later, else code-graph installs its pinned 1.5.0 from PyPI. One
//! `ty server` runs over LSP on a scratch copy of the commit's tracked `.py` files and the settings
//! files above them, with `return-type-inference = "always"`, and is asked, with at most
//! [`MAX_IN_FLIGHT`] requests unanswered:
//! - at each call's name, its definition and its type's definition;
//! - at each base of each class of the repo, the same, for the class's method resolution order
//!   (C3), which ty's LSP does not give;
//! - at a call whose type is a class of the repo that its definition is not, the hover, which tells
//!   a class object from an instance.
//!
//! Each call is then answered from those places, as the one node of the graph of its name, in its
//! file, the innermost whose lines hold the name's line ([`answer_call`]):
//! - a def of the repo its type or its definition names, an `@overload` stub standing for the def
//!   of its name below it, a property's getter and a method a construction does not run left out;
//! - a class object called: the class, then the first `__init__` and the first `__new__` written in
//!   its order, as the parser's `instantiates` names it; one made by a dataclass or attrs decorator
//!   is no code of the repo;
//! - an instance called: its class's `__call__`, the first in its order, as Python runs
//!   `type(obj).__call__` for `obj()` and for a bare decorator `@obj`;
//! - a name whose type ty does not know: the def or class the name itself declares, as calling it
//!   runs what the name holds.
//!
//! No module of python_types.rs runs on ty yet: the graph is ty's answers alone.
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;
use tree_sitter::{Node, Parser};

use crate::contract::{
    Answered, BuiltWith, FoundCopy, LanguageTool, Opened, OpenedTool, ProgramCopy, ReleaseArchive,
    ReleaseAsset, ToolAnswer, ToolCopy, ToolInput, ToolNode, ToolRelease, ToolSink,
    UnresolvedReason,
};
use crate::go::new_folder;
use crate::kit::{CopyPlaces, at_least, version_numbers};
use crate::lsp::{LanguageServer, file_uri, uri_path};
use crate::pyrefly::{distributions, packages_of, reads_file, write_repo};
use crate::python_env::{Environment, NO_ENVIRONMENT, environment_of};

/// The program: the user's own `ty`, else code-graph's copy.
pub const TY: &str = "ty";

/// The lowest ty code-graph supports: the one its answers were read against.
pub const LOWEST_TY: &str = "1.5.0";

/// The ty code-graph installs.
pub const TY_RELEASE: &str = "1.5.0";

/// The most requests sent to ty that it has not answered yet.
pub const MAX_IN_FLIGHT: usize = 64;

/// ty's setting for the return type of a def with no annotation: inferred from its body always,
/// as most of a repo's defs, tests above all, have none.
pub const RETURN_TYPE_INFERENCE: &str = "always";

const DEFINITION: &str = "textDocument/definition";
const TYPE_DEFINITION: &str = "textDocument/typeDefinition";
const HOVER: &str = "textDocument/hover";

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

/// The classes and defs of one file's text, the file being `file`.
fn read_source(file: usize, text: &str, parser: &mut Parser) -> Source {
    let mut out = Source::default();
    let Some(tree) = parser.parse(text, None) else {
        return out;
    };
    let lines: Vec<&str> = text.split('\n').collect();
    let at = |n: Node| -> At {
        let p = n.start_position();
        let column = lines[p.row]
            .get(..p.column)
            .map_or(0, |s| s.encode_utf16().count());
        (file, p.row as u32, column as u32)
    };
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

/// A place ty answers with: in the repo, the file, the 1-based line and whether it is a class's or
/// a def's name; or outside the repo.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Goal {
    Repo(usize, u32, bool),
    Outside,
}

/// The repo's files as ty is asked of them.
struct Repo {
    sources: Vec<Source>,
    /// Each class's bases as ty resolves them: a class of the repo, or None for one outside it.
    bases: HashMap<Written, Vec<Option<Written>>>,
}

impl Repo {
    fn new(texts: &[&str]) -> Repo {
        let mut parser = Parser::new();
        let _ = parser.set_language(&tree_sitter_python::LANGUAGE.into());
        Repo {
            sources: texts
                .iter()
                .enumerate()
                .map(|(i, t)| read_source(i, t, &mut parser))
                .collect(),
            bases: HashMap::new(),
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

    /// A class and its method resolution order by C3, depth-first where C3 finds none; None is a
    /// class outside the repo, past which the repo's code says nothing.
    fn order(&self, class: Written) -> Vec<Option<Written>> {
        self.order_at(class, 0)
    }

    fn order_at(&self, class: Written, depth: usize) -> Vec<Option<Written>> {
        if depth > 40 {
            return vec![Some(class)];
        }
        let own = self.bases.get(&class).cloned().unwrap_or_default();
        let mut lists: Vec<Vec<Option<Written>>> = own
            .iter()
            .map(|b| match b {
                Some(b) => self.order_at(*b, depth + 1),
                None => vec![None],
            })
            .collect();
        lists.push(own);
        let mut out = vec![Some(class)];
        loop {
            lists.retain(|l| !l.is_empty());
            if lists.is_empty() {
                return out;
            }
            let head = lists
                .iter()
                .map(|l| l[0])
                .find(|h| h.is_none() || !lists.iter().any(|l| l[1..].contains(h)))
                .unwrap_or(lists[0][0]);
            out.push(head);
            for l in &mut lists {
                l.retain(|x| *x != head);
            }
        }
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

/// A node of the graph: its index, its first line and its last.
type Lines = (usize, u32, u32);

/// The nodes of the graph by file and name.
struct Nodes<'a> {
    by_name: HashMap<(&'a str, &'a str), Vec<Lines>>,
}

impl<'a> Nodes<'a> {
    fn new(nodes: &'a [ToolNode]) -> Self {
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
    fn innermost(&self, file: &str, name: &str, line: u32) -> Vec<usize> {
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

fn unresolved(reason: UnresolvedReason) -> ToolAnswer {
    ToolAnswer::Unresolved {
        reason: Some(reason),
        may: Vec::new(),
    }
}

/// The answer for one call of `name` from what ty answered at it; `files` are the repo's paths by
/// index.
fn answer_call(repo: &Repo, files: &[&str], nodes: &Nodes, name: &str, at: &AtCall) -> ToolAnswer {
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
                .order(*class)
                .into_iter()
                .map_while(|c| c)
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
        let order = repo.order(*class);
        for new in [false, true] {
            for c in order.iter().map_while(|c| *c) {
                let facts = repo.class_facts(c);
                if let Some(line) = if new { facts.new } else { facts.init } {
                    in_repo = true;
                    add(nodes.innermost(files[class.0], &repo.class_facts(*class).name, class.1));
                    add(nodes.innermost(files[c.0], if new { NEW } else { INIT }, line));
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

/// A running `ty server` on the scratch copy, and what reading its answers needs.
struct Session<'a> {
    server: LanguageServer,
    /// The scratch copy's folder, ending in `/`.
    root: String,
    by_rel: &'a HashMap<&'a str, usize>,
    uris: Vec<String>,
    /// The place of each class's and def's name.
    names: HashSet<At>,
}

impl Session<'_> {
    /// Asks `method` at each place; a request ty answers with an error is no answer.
    fn ask(&mut self, method: &'static str, places: &[At]) -> Result<Vec<Value>, String> {
        let requests: Vec<(&str, Value)> = places
            .iter()
            .map(|(f, line, character)| {
                (
                    method,
                    json!({"textDocument": {"uri": self.uris[*f]}, "position": {"line": line, "character": character}}),
                )
            })
            .collect();
        Ok(self
            .server
            .request_all(&requests, MAX_IN_FLIGHT)?
            .into_iter()
            .map(|r| r.unwrap_or(Value::Null))
            .collect())
    }

    /// The places a definition answer names; None when ty answered nothing (null).
    fn goals(&self, answer: &Value) -> Option<Vec<Goal>> {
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
                    let (line, character) = (number("line"), number("character"));
                    match uri_path(uri)
                        .strip_prefix(&self.root)
                        .and_then(|r| self.by_rel.get(r))
                    {
                        Some(f) => {
                            Goal::Repo(*f, line + 1, self.names.contains(&(*f, line, character)))
                        }
                        None => Goal::Outside,
                    }
                })
                .collect(),
        )
    }
}

/// ty's settings: no diagnostics, return types inferred, and the environment chosen for the repo.
fn settings_of(environment: &Environment) -> Value {
    let mut chosen = json!({});
    match environment {
        Environment::Interpreter(program) => chosen["python"] = json!(program),
        Environment::Folder(dir) => chosen["python"] = json!(dir.to_string_lossy()),
        Environment::Configured | Environment::None(_) => {}
    }
    json!({
        "diagnosticMode": "off",
        "configuration": {
            "analysis": {"return-type-inference": RETURN_TYPE_INFERENCE},
            "environment": chosen,
        },
    })
}

/// ty's answers for the calls: one `ty server` on a scratch copy of the files.
pub fn answer_with_ty(
    input: &ToolInput,
    program: &str,
    environment: &Environment,
) -> Result<Vec<ToolAnswer>, String> {
    let scratch = new_folder(&std::env::temp_dir(), "code-graph-ty-")?;
    let answers = scratch
        .canonicalize()
        .map_err(|e| e.to_string())
        .and_then(|folder| run_in(&folder, input, program, environment));
    let _ = std::fs::remove_dir_all(&scratch);
    answers
}

fn run_in(
    scratch: &Path,
    input: &ToolInput,
    program: &str,
    environment: &Environment,
) -> Result<Vec<ToolAnswer>, String> {
    let folder = scratch.join("repo");
    let files = write_repo(&folder, &input.files, input.read)?;
    let rels: Vec<&str> = files.iter().map(|(r, _)| r.as_str()).collect();
    let by_rel: HashMap<&str, usize> = rels.iter().enumerate().map(|(i, r)| (*r, i)).collect();
    let mut repo = Repo::new(&files.iter().map(|(_, t)| t.as_str()).collect::<Vec<_>>());
    let root = folder.to_string_lossy().into_owned();
    let uri = file_uri(&root);
    let settings = settings_of(environment);
    let mut server = LanguageServer::start(TY, program, &["server".to_string()], &folder)?;
    server.answer_configuration(settings.clone());
    server.request(
        "initialize",
        json!({
            "processId": null, "rootUri": uri, "workspaceFolders": [{"uri": uri, "name": "repo"}],
            "initializationOptions": settings,
            "capabilities": {
                "workspace": {"configuration": true},
                "textDocument": {"definition": {"linkSupport": true}, "typeDefinition": {"linkSupport": true}},
                "general": {"positionEncodings": ["utf-16"]},
            },
        }),
    )?;
    server.notify("initialized", json!({}))?;
    // ty asks for its settings and holds every request back until they come: one request waits
    // for that.
    if let Some(first) = rels.first() {
        server.request(
            HOVER,
            json!({"textDocument": {"uri": file_uri(&format!("{root}/{first}"))}, "position": {"line": 0, "character": 0}}),
        )?;
    }
    let mut session = Session {
        server,
        root: format!("{root}/"),
        by_rel: &by_rel,
        uris: rels
            .iter()
            .map(|r| file_uri(&format!("{root}/{r}")))
            .collect(),
        names: repo
            .sources
            .iter()
            .flat_map(|s| s.names.iter().copied())
            .collect(),
    };
    let answers = ask_and_answer(&mut session, &mut repo, input, &files, &rels);
    session.server.close();
    answers
}

fn ask_and_answer(
    session: &mut Session,
    repo: &mut Repo,
    input: &ToolInput,
    files: &[&(String, String)],
    rels: &[&str],
) -> Result<Vec<ToolAnswer>, String> {
    // Each call's place: its line and UTF-16 column.
    let line_starts: Vec<Vec<usize>> = files
        .iter()
        .map(|(_, t)| {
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
    for (i, call) in input.calls.iter().enumerate() {
        let Some(&f) = session.by_rel.get(call.path.as_str()) else {
            continue;
        };
        if !is_name(&call.name) {
            continue;
        }
        let starts = &line_starts[f];
        let line = starts.partition_point(|s| *s <= call.pos as usize) - 1;
        asked.push((i, (f, line as u32, call.pos - starts[line] as u32)));
    }
    let places: Vec<At> = asked.iter().map(|a| a.1).collect();
    let definitions = session.ask(DEFINITION, &places)?;
    let types = session.ask(TYPE_DEFINITION, &places)?;
    // Each class's bases: a class of the repo, or one outside it. A class of typeshed has no file,
    // so its type's definition is empty as an unknown name's is; the definition tells them apart.
    let mut base_of: Vec<(Written, &str)> = Vec::new();
    let mut base_at: Vec<At> = Vec::new();
    for (f, s) in repo.sources.iter().enumerate() {
        for (line, c) in &s.classes {
            for (name, at) in &c.bases {
                base_of.push(((f, *line), name));
                base_at.push(*at);
            }
        }
    }
    let base_types = session.ask(TYPE_DEFINITION, &base_at)?;
    let base_definitions = session.ask(DEFINITION, &base_at)?;
    let mut bases: HashMap<Written, Vec<Option<Written>>> = HashMap::new();
    for ((class, name), (ty, definition)) in
        base_of.iter().zip(base_types.iter().zip(&base_definitions))
    {
        let in_repo = |answer: &Value| {
            session
                .goals(answer)
                .unwrap_or_default()
                .iter()
                .find_map(|g| repo.class(g))
        };
        let list = bases.entry(*class).or_default();
        match in_repo(ty).or_else(|| in_repo(definition)) {
            Some(base) if base != *class => {
                if !list.contains(&Some(base)) {
                    list.push(Some(base));
                }
            }
            _ => {
                let outside = session
                    .goals(definition)
                    .is_some_and(|g| g.iter().all(|g| *g == Goal::Outside));
                if outside && !PASSED_BASES.contains(name) {
                    list.push(None);
                }
            }
        }
    }
    repo.bases = bases;
    // The hover where the type is a class of the repo the definition is not: the class object or
    // an instance of it.
    let mut hover_at: Vec<usize> = Vec::new();
    for (k, ty) in types.iter().enumerate() {
        let classes: Vec<Written> = session
            .goals(ty)
            .unwrap_or_default()
            .iter()
            .filter_map(|g| repo.class(g))
            .collect();
        if classes.is_empty() {
            continue;
        }
        let defined: HashSet<Written> = session
            .goals(&definitions[k])
            .unwrap_or_default()
            .iter()
            .filter_map(|g| repo.class(g))
            .collect();
        if !classes.iter().all(|c| defined.contains(c)) {
            hover_at.push(k);
        }
    }
    let hovers = session.ask(
        HOVER,
        &hover_at.iter().map(|k| places[*k]).collect::<Vec<_>>(),
    )?;
    let hover: HashMap<usize, &str> = hover_at
        .iter()
        .zip(&hovers)
        .map(|(k, h)| {
            (
                *k,
                h.pointer("/contents/value")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            )
        })
        .collect();
    let nodes = Nodes::new(&input.nodes);
    let mut answers: Vec<ToolAnswer> = input
        .calls
        .iter()
        .map(|_| unresolved(UnresolvedReason::Indirect))
        .collect();
    for (k, (i, _)) in asked.iter().enumerate() {
        let at = AtCall {
            definition: session.goals(&definitions[k]),
            type_definition: session.goals(&types[k]),
            hover: hover.get(&k).copied(),
        };
        answers[*i] = answer_call(repo, rels, &nodes, &input.calls[*i].name, &at);
    }
    Ok(answers)
}

/// ty, the type-based tool for Python when chosen.
pub struct TyTool {
    copy: ToolCopy,
}

/// ty opened with the `ty` the find order found, and the environment chosen for the repo.
struct OpenedTy {
    program: String,
    environment: Environment,
}

impl OpenedTool for OpenedTy {
    fn answer(&self, input: &ToolInput, sink: &mut dyn ToolSink) -> Result<Answered, String> {
        match packages_of(&self.environment) {
            Some(Ok(places)) => sink.read_from(&places),
            Some(Err(why)) => sink.note(&format!(
                "{NO_ENVIRONMENT}: {why}; calls into installed packages are left unresolved"
            )),
            None => {}
        }
        answer_with_ty(input, &self.program, &self.environment).map(Answered::Answers)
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
        reads_file(path)
    }

    fn open(&self, repo_dir: &Path, found: &FoundCopy, places: &CopyPlaces) -> Opened {
        Opened::Tool(Box::new(OpenedTy {
            program: found.path.clone(),
            environment: environment_of(repo_dir, &places.search_path),
        }))
    }

    /// ty's version, the settings it runs with, the environment chosen for the repo, and each
    /// site-packages folder it read with the distributions installed there.
    fn built_with(
        &self,
        repo_dir: &Path,
        places: &[String],
        found: &FoundCopy,
        copy_places: &CopyPlaces,
    ) -> BuiltWith {
        let version = std::process::Command::new(&found.path)
            .arg("--version")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|v| !v.is_empty());
        let mut lines = vec![
            format!("ty: {}", version.as_deref().unwrap_or("none")),
            format!("settings: return-type-inference = {RETURN_TYPE_INFERENCE}"),
            environment_of(repo_dir, &copy_places.search_path).describe(),
        ];
        for place in places {
            let held = distributions(place);
            lines.push(format!(
                "site-packages {place}: {}",
                if held.is_empty() {
                    "none".to_string()
                } else {
                    held.join(", ")
                }
            ));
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
        user_places: None,
        program_installs: true,
        release: Some(ty_pin()),
    }),
});

#[cfg(test)]
mod tests {
    use super::*;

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
        repo.bases.insert((0, 9), vec![Some((0, 4))]);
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
            answer_call(&repo, &["app.py"], &Nodes::new(&nodes), "hook", &at),
            ToolAnswer::Resolved {
                nodes: vec![1],
                may: Vec::new()
            }
        );
        // A hover naming the class object, `type[Hook]`, constructs Hook instead: Hook has no
        // `__init__` of the repo in its order, so no constructor of the repo runs.
        let object = AtCall {
            hover: Some("<class 'Hook'>"),
            ..at
        };
        assert!(!matches!(
            answer_call(&repo, &["app.py"], &Nodes::new(&nodes), "hook", &object),
            ToolAnswer::Resolved { .. }
        ));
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
            answer_call(&repo, &files, &Nodes::new(&nodes), "other", &other),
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
            answer_call(&repo, &files, &Nodes::new(&nodes), "task", &task),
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
        repo.bases.insert((0, 3), vec![Some((0, 1))]);
        repo.bases.insert((0, 5), vec![Some((0, 1))]);
        repo.bases.insert((0, 7), vec![Some((0, 3)), Some((0, 5))]);
        repo.bases.insert((0, 9), vec![None]);
        let order = |c| repo.order(c);
        assert_eq!(
            order((0, 7)),
            vec![Some((0, 7)), Some((0, 3)), Some((0, 5)), Some((0, 1))]
        );
        assert_eq!(order((0, 9)), vec![Some((0, 9)), None]);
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
    fn ty_runs_with_return_types_inferred_and_the_chosen_interpreter() {
        let settings = settings_of(&Environment::Interpreter("/env/bin/python".to_string()));
        assert_eq!(
            settings["configuration"]["analysis"]["return-type-inference"],
            "always"
        );
        assert_eq!(
            settings["configuration"]["environment"]["python"],
            "/env/bin/python"
        );
        assert_eq!(settings["diagnosticMode"], "off");
    }
}
