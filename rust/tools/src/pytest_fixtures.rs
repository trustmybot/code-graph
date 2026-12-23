//! The pytest fixture module, on Pyrefly's answers (docs/RUST_MIGRATION.md, "Step 5: Python's
//! modules on Pyrefly"). pytest fills a test function's parameter, and a fixture's, with the value
//! of the fixture of that name, which no type checker knows; Pyrefly leaves the parameter untyped and
//! a call on it unresolved. This module finds each parameter's fixture as pytest looks it up, types
//! the fixture, and answers again the calls on the parameter Pyrefly left unresolved.
//!
//! - **Files.** pytest's default discovery: test files `test_*.py` and `*_test.py` and every
//!   `conftest.py`, with the files they take fixtures from: plugins the repo declares, by
//!   `pytest_plugins` or a `pytest11` entry point in `pyproject.toml`, `setup.py` or `setup.cfg`, and
//!   modules a fixture is imported from. Each is parsed with the tree-sitter Python grammar, as the extractor
//!   parses it.
//! - **Fixtures.** A def decorated by a `fixture` (`@pytest.fixture`, `@pytest_asyncio.fixture`,
//!   `@fixture(...)`), named by its `name=` argument, else its own name; a fixture function imported
//!   by name into a module is that module's fixture too, as pytest reads a module's attributes.
//! - **Requests.** Each plain parameter of a test function (`test*`, at the top or in a class that
//!   has no `__init__`) and of a fixture. Not a parameter with a default or an annotation, `*args`
//!   and `**kwargs`, the first parameter of a method (`self`, `cls`), or a name a
//!   `parametrize` decorator gives.
//! - **Lookup, in pytest's order.** The class around the request, innermost first, by its method
//!   resolution order over the repo's classes; then its module; then the `conftest.py` of its folder
//!   and of each folder above, nearest first; then the plugins. A fixture that requests its own name
//!   gets the next one in that order.
//! - **From the test that runs.** pytest looks up a fixture's own parameters from the requesting
//!   test, not from where the fixture is written. So each test is read once per place it is collected
//!   (its module, its class, each class that derives from it, a test file that imports it), and the
//!   fixtures it asks for, by a parameter, `usefixtures`, `autouse` or `getfixturevalue("name")`,
//!   are looked up from there, and theirs in turn. A parameter whose class is not the same from every
//!   test that runs its def has no type.
//! - **Values that are no fixture's.** A name a `parametrize` mark gives, on the def, on a class
//!   around it or a base of one, or by a class's or the module's `pytestmark`, or that a
//!   `pytest_generate_tests` hook of the module, the class, a `conftest.py` above or a plugin gives,
//!   is no fixture in that test, and a fixture that takes it has no type there. A mark or hook whose
//!   names are not written as strings may give any name.
//! - **Type.** The fixture's return annotation, an iterator's or a generator's item type for a
//!   generator fixture; else the class every value it returns or yields is: a construction `C(...)`,
//!   a call of a def of the repo annotated to return a class, a name assigned once in its body from
//!   one of these, or a parameter whose own fixture has a type. Values of two classes, or one with
//!   no class, leave the fixture untyped: a missed edge, never a wrong one.
//! - **Answers.** Pyrefly runs a second time with each typed request annotated in place by its
//!   fixture's class (an overlay: text inserted on the line, so no line moves, and one import per
//!   module appended at the end); a call on the parameter Pyrefly left unresolved the first time
//!   takes the second run's answer when it resolves it. A call `p.m(...)` still unresolved resolves
//!   to the method `m` the class or its method resolution order defines in the repo.
//! - **A value passed through.** The overlay also types, by one type variable, the parameter and the
//!   return of every def of the repo that returns that parameter every time and annotates neither:
//!   in `db = app.add(Database())`, `db` is then a `Database`. So a repo with such a def has a second
//!   run with no fixture too, and every call the first run left unresolved takes its answer.
//! - **A called fixture.** A call `p(...)` of the parameter, whose fixture returns one def every
//!   time, resolves to that def, or to the fixture function when the def is a lambda or a def nested
//!   in it: the edge from the test to the fixture function the deleted TypeScript module made.
use code_graph_extract::within_max_depth;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use tree_sitter::{Node, Parser, Tree};

use crate::contract::{ToolAnswer, ToolInput};
use crate::python_init::Constructions;
use crate::python_types::{PythonTypes, RunAgain};
use crate::python_values::{Binding, bindings_of, is_async};

/// The last name of a decorator that makes a def a fixture.
const FIXTURE: &str = "fixture";

/// The hook that gives tests values for their parameters.
const GENERATE_TESTS: &str = "pytest_generate_tests";

/// The generic types whose first argument is the value a generator fixture yields.
const ITERATORS: [&str; 6] = [
    "Iterator",
    "Generator",
    "AsyncIterator",
    "AsyncGenerator",
    "Iterable",
    "AsyncIterable",
];

/// Modules whose names are no class a call can be resolved on.
const NO_CLASS_MODULES: [&str; 4] = ["typing", "typing_extensions", "collections.abc", "builtins"];

/// The entry point group pytest loads its plugins from.
const PLUGIN_GROUP: &str = "pytest11";

/// How deep a type is followed through imports, calls and fixtures.
const MAX_DEPTH: u32 = 6;

/// The prefix of the names the overlay gives the modules it imports.
const OVERLAY_ALIAS: &str = "_cg_fixture_m";

/// The type variable the overlay gives a parameter its def returns, and the def's return.
const OVERLAY_VALUE: &str = "_cg_value";

/// A parsed file: its text, its tree and each byte's UTF-16 offset.
pub(crate) struct Parsed {
    pub(crate) rel: String,
    pub(crate) text: String,
    pub(crate) tree: Tree,
    pub(crate) to16: Vec<u32>,
}

impl Parsed {
    /// `None` for a file nested too deeply for the walks over its tree, as for one that gives no tree.
    pub(crate) fn new(parser: &mut Parser, rel: &str, text: &str) -> Option<Parsed> {
        let tree = parser.parse(text, None).filter(within_max_depth)?;
        let mut to16 = Vec::with_capacity(text.len() + 1);
        let mut at = 0u32;
        for c in text.chars() {
            for _ in 0..c.len_utf8() {
                to16.push(at);
            }
            at += c.len_utf16() as u32;
        }
        to16.push(at);
        Some(Parsed {
            rel: rel.to_string(),
            text: text.to_string(),
            tree,
            to16,
        })
    }

    pub(crate) fn src(&self, node: Node<'_>) -> &str {
        &self.text[node.byte_range()]
    }
}

/// A class a fixture's value is: in a module of the repo, by its file, or in an installed module.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ClassRef {
    /// The repo file that defines the class; None for an installed module's.
    pub file: Option<String>,
    /// The module the class is imported from when it is installed.
    pub module: String,
    /// The class's name in its module, dotted for a nested class.
    pub qual: String,
}

/// A fixture: the file and the start of the def.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct FixtureId {
    file: usize,
    start: usize,
}

/// What a module imports at its top, by the name it binds.
#[derive(Clone, Debug)]
pub(crate) enum Import {
    /// `from module import name`.
    Name { module: String, name: String },
    /// `import module` or `import module as alias`, by the alias or the first name.
    Module { module: String, alias: bool },
}

/// A class: its file and its start byte.
type ClassAt = (usize, usize);

/// A def or a class written directly in a module or in a class's body.
#[derive(Clone)]
struct Member {
    name: String,
    start: usize,
    class: bool,
}

/// Where pytest looks fixtures up for one test: from the module that collects it and the classes
/// around it, innermost first, past the names its marks and hooks give values of their own.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Scope {
    file: usize,
    classes: Vec<ClassAt>,
    /// None when they may give any name.
    given: Option<BTreeSet<String>>,
    /// The given names whose every value constructs one class of the repo, with that class.
    valued: Vec<(String, ClassRef)>,
}

/// What the module reads of one file.
#[derive(Default)]
struct FileFacts {
    /// The fixtures defined at the top, by fixture name.
    fixtures: HashMap<String, FixtureId>,
    /// The fixtures each class defines, by the class's start byte, by fixture name.
    class_fixtures: HashMap<usize, HashMap<String, FixtureId>>,
    /// The classes at any depth, by start byte: their name and the names of their bases.
    classes: HashMap<usize, (String, Vec<String>)>,
    imports: HashMap<String, Import>,
    /// The modules `pytest_plugins` names.
    plugins: Vec<String>,
    /// The modules a `from module import *` at the top brings every name of.
    stars: Vec<String>,
    /// The names of the fixtures that every test in their sight asks for.
    autouse: HashSet<String>,
    /// The defs and classes of the module, under None, and of each class's body, by its start byte.
    members: HashMap<Option<usize>, Vec<Member>>,
    /// The fixtures each def asks for, and the marks its decorators are, by its start byte.
    asks: HashMap<usize, Vec<String>>,
    def_marks: HashMap<usize, Marks>,
    /// The marks of the module, under None, and of each class: its decorators and its `pytestmark`.
    marks: HashMap<Option<usize>, Marks>,
    /// What the `pytest_generate_tests` of the module, under None, or of a class gives.
    hooks: HashMap<Option<usize>, Marks>,
    /// The marks each variable of the module holds.
    held_marks: HashMap<String, Marks>,
    /// The names the module binds by a `for`, a `with ... as`, a walrus or a tuple target, whose
    /// value is not read.
    targets: HashSet<String>,
}

/// One use of a requested parameter in its def's body: a call on it, or of it.
#[derive(Clone, Debug)]
pub struct Use {
    /// The UTF-16 position of the called name.
    pub pos: u32,
    /// `p(...)`: the parameter itself is called.
    pub called: bool,
    /// `p.m(...)`: the method is called on the parameter itself, not on what a chain from it gives.
    pub direct: bool,
    /// The called name.
    pub name: String,
}

/// One run of a test: its def, the scope pytest looks its fixtures up from and the fixtures it asks
/// for.
struct Run {
    def: FixtureId,
    scope: usize,
    asks: Vec<String>,
}

/// A def that requests fixtures: its start, the classes around it, its own fixture, its requested
/// parameters and each one's uses.
type Requesting = (
    usize,
    Vec<usize>,
    Option<FixtureId>,
    Vec<(String, usize)>,
    Vec<(String, Vec<Use>)>,
);

/// The second run: its report on the overlay, and the insertions that shift each overlaid file's
/// positions.
pub struct Overlaid {
    pub(crate) report: Box<dyn PythonTypes>,
    pub(crate) shifts: HashMap<String, Vec<(u32, u32)>>,
}

/// A parameter pytest fills with a fixture, with its uses.
#[derive(Debug)]
pub struct Request {
    pub file: String,
    pub param: String,
    /// The byte the parameter's name ends at, where the overlay writes its annotation.
    pub name_end: usize,
    pub uses: Vec<Use>,
    /// The fixture pytest fills it with in each scope the def is run from; None where it is no
    /// fixture of the repo, or a value a mark or a hook gives.
    fixtures: Vec<(usize, Option<FixtureId>)>,
}

/// The fixtures of the repo's test files, as pytest looks them up.
pub struct Fixtures<'a> {
    parser: Parser,
    files: &'a [(String, String)],
    by_rel: HashMap<&'a str, usize>,
    read: &'a dyn Fn(&str) -> Option<String>,
    /// Pyrefly's first report on the files.
    report: Option<&'a dyn PythonTypes>,
    parsed: Vec<Option<Parsed>>,
    facts: Vec<Option<FileFacts>>,
    /// The plugin modules the repo declares by entry point.
    entry_plugins: Vec<String>,
    /// The scopes tests are run from, each once.
    scopes: Vec<Scope>,
    scope_at: HashMap<Scope, usize>,
    /// Each class's method resolution order, over the classes of the repo.
    orders: HashMap<ClassAt, Vec<ClassAt>>,
    /// The fixtures of a name in pytest's order, by where it is looked up from.
    seen_from: HashMap<(usize, Vec<ClassAt>, String), Vec<FixtureId>>,
    typing: HashSet<FixtureId>,
    /// The marks of each module's body, read once (module_marks).
    module_marks: HashMap<usize, Marks>,
    /// The class of a def's value, under None when no parameter of a fixture decides it, else in the
    /// scope it is asked from.
    types: HashMap<(Option<usize>, FixtureId), Option<ClassRef>>,
    /// Whether the type being computed read a fixture's parameter.
    scoped: bool,
    /// The `contextmanager` module (python_types.rs): a name bound by `with f() as x` takes the
    /// class an unannotated `@contextmanager` def `f` yields.
    contextmanager: bool,
}

/// Whether a file is one pytest collects tests or fixtures from by default.
pub fn is_test_file(rel: &str) -> bool {
    let base = rel.rsplit('/').next().unwrap_or(rel);
    base == "conftest.py"
        || (base.ends_with(".py") && (base.starts_with("test_") || base.ends_with("_test.py")))
}

pub(crate) fn named<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor).collect()
}

/// The def or class a definition is, past its decorators, with the decorators.
pub(crate) fn definition(node: Node<'_>) -> Option<(Node<'_>, Vec<Node<'_>>)> {
    match node.kind() {
        "function_definition" | "class_definition" => Some((node, Vec::new())),
        "decorated_definition" => {
            let def = node.child_by_field_name("definition")?;
            let decorators = named(node)
                .into_iter()
                .filter(|n| n.kind() == "decorator")
                .collect();
            Some((def, decorators))
        }
        _ => None,
    }
}

/// The decorators of a `decorated_definition`.
fn definition_parts(node: Node<'_>) -> Option<Vec<Node<'_>>> {
    (node.kind() == "decorated_definition").then(|| definition(node).map(|(_, d)| d))?
}

/// The dotted name an expression is, `a.b.c`; None for any other expression.
pub(crate) fn dotted(p: &Parsed, node: Node<'_>) -> Option<String> {
    match node.kind() {
        "identifier" => Some(p.src(node).to_string()),
        "attribute" => {
            let object = dotted(p, node.child_by_field_name("object")?)?;
            let attr = node.child_by_field_name("attribute")?;
            Some(format!("{object}.{}", p.src(attr)))
        }
        _ => None,
    }
}

/// The text of a string literal with no interpolation, unquoted.
pub(crate) fn string_value(p: &Parsed, node: Node<'_>) -> Option<String> {
    if node.kind() != "string" {
        return None;
    }
    let parts = named(node);
    if parts.iter().any(|n| n.kind() == "interpolation") {
        return None;
    }
    Some(
        parts
            .iter()
            .filter(|n| n.kind() == "string_content")
            .map(|n| p.src(*n))
            .collect(),
    )
}

/// The fixture name a decorator gives its def: Some(name) when it is a fixture's, with the `name=`
/// argument's value when one is written.
fn fixture_decorator(p: &Parsed, decorator: Node<'_>) -> Option<Option<String>> {
    let expr = named(decorator).into_iter().next()?;
    let (callee, arguments) = match expr.kind() {
        "call" => (
            expr.child_by_field_name("function")?,
            expr.child_by_field_name("arguments"),
        ),
        _ => (expr, None),
    };
    let name = dotted(p, callee)?;
    if name.rsplit('.').next() != Some(FIXTURE) {
        return None;
    }
    let given = arguments.into_iter().flat_map(named).find_map(|a| {
        if a.kind() != "keyword_argument" {
            return None;
        }
        let key = a.child_by_field_name("name")?;
        (p.src(key) == "name")
            .then(|| string_value(p, a.child_by_field_name("value")?))
            .flatten()
    });
    Some(given)
}

/// What pytest marks, or a `pytest_generate_tests` hook, give the tests they reach.
#[derive(Clone, Default)]
struct Marks {
    /// The names `parametrize` gives values of its own, in place of the fixtures of those names.
    given: BTreeSet<String>,
    /// A mark whose names are not read exactly: any name may be given.
    any: bool,
    /// The fixtures `usefixtures` asks for.
    uses: Vec<String>,
    /// The names a mark is read through, to follow where they are bound: a plain name used as a
    /// mark, and the first name of a called or dotted one.
    held: Vec<String>,
    /// For each given name, the callee every value of its `parametrize` constructs, as written; None
    /// when its values are not all one written construction.
    written: BTreeMap<String, Option<String>>,
    /// For each given name, the repo class every value constructs, resolved where it is written.
    classes: BTreeMap<String, Option<ClassRef>>,
}

/// Keeps one value for a name: the one given each time, else None.
fn merge<V: PartialEq>(into: &mut BTreeMap<String, Option<V>>, name: &str, value: Option<V>) {
    match into.get(name) {
        None => {
            into.insert(name.to_string(), value);
        }
        Some(old) if *old != value => {
            into.insert(name.to_string(), None);
        }
        Some(_) => {}
    }
}

impl Marks {
    fn add(&mut self, other: &Marks) {
        self.given.extend(other.given.iter().cloned());
        self.any |= other.any;
        self.uses.extend(other.uses.iter().cloned());
        self.held.extend(other.held.iter().cloned());
        for (name, text) in &other.written {
            merge(&mut self.written, name, text.clone());
        }
        for (name, class) in &other.classes {
            merge(&mut self.classes, name, class.clone());
        }
    }

    /// Reads a call of `parametrize`: the names its first argument or `argnames=` writes, and the
    /// callee its values construct when there is one name and every value constructs the same one.
    fn parametrize(&mut self, p: &Parsed, call: Node<'_>) {
        let arguments: Vec<Node> = call
            .child_by_field_name("arguments")
            .map(named)
            .unwrap_or_default()
            .into_iter()
            .filter(|a| a.kind() != "comment")
            .collect();
        let keyword = |key: &str| {
            arguments.iter().find_map(|a| {
                let name = a.child_by_field_name("name")?;
                (a.kind() == "keyword_argument" && p.src(name) == key)
                    .then(|| a.child_by_field_name("value"))?
            })
        };
        let positional: Vec<Node> = arguments
            .iter()
            .copied()
            .filter(|a| a.kind() != "keyword_argument")
            .collect();
        let names = keyword("argnames")
            .or(positional.first().copied())
            .and_then(|n| match n.kind() {
                "list" | "tuple" => named(n)
                    .into_iter()
                    .filter(|i| i.kind() != "comment")
                    .map(|i| string_value(p, i))
                    .collect::<Option<Vec<_>>>(),
                _ => string_value(p, n).map(|s| s.split(',').map(str::to_string).collect()),
            });
        let Some(names) = names else {
            self.any = true;
            return;
        };
        let names: Vec<String> = names.iter().map(|n| n.trim().to_string()).collect();
        // `indirect=`, an `ids=` callable or a splat may change what the values give.
        let plain = arguments.iter().all(|a| match a.kind() {
            "keyword_argument" => {
                let key = a.child_by_field_name("name").map(|n| p.src(n));
                let value = a.child_by_field_name("value").map(|v| v.kind());
                match key {
                    Some("argnames" | "argvalues" | "scope") => true,
                    Some("ids") => matches!(value, Some("list" | "tuple" | "none")),
                    _ => false,
                }
            }
            "list_splat" | "dictionary_splat" => false,
            _ => true,
        });
        let values = keyword("argvalues").or(positional.get(1).copied());
        let constructed = values
            .filter(|v| plain && names.len() == 1 && matches!(v.kind(), "list" | "tuple"))
            .and_then(|v| {
                let items: Vec<Node> = named(v)
                    .into_iter()
                    .filter(|i| i.kind() != "comment")
                    .collect();
                let callees = items.iter().map(|i| {
                    let f = i
                        .child_by_field_name("function")
                        .filter(|_| i.kind() == "call");
                    f.and_then(|f| dotted(p, f))
                });
                let callees: Option<Vec<String>> = callees.collect();
                let callees = callees?;
                let first = callees.first()?.clone();
                callees.iter().all(|c| *c == first).then_some(first)
            });
        for name in names {
            merge(&mut self.written, &name, constructed.clone());
            self.given.insert(name);
        }
    }

    /// Reads a mark, or each mark of a list of them.
    fn read(&mut self, p: &Parsed, node: Node<'_>) {
        // A stack, not recursion: a `+` of thousands of terms is as deep.
        let mut stack = vec![node];
        while let Some(node) = stack.pop() {
            match node.kind() {
                "call" => {
                    let callee = node
                        .child_by_field_name("function")
                        .and_then(|f| dotted(p, f));
                    let Some(callee) = callee else {
                        self.any = true;
                        continue;
                    };
                    match callee.rsplit('.').next() {
                        Some("parametrize") => self.parametrize(p, node),
                        Some("usefixtures") => {
                            let names = node.child_by_field_name("arguments").map(named);
                            let names = names.into_iter().flatten();
                            self.uses.extend(names.filter_map(|n| string_value(p, n)));
                        }
                        // A mark of `pytest`'s, or a call that may return one: by where its name
                        // is bound.
                        _ => self
                            .held
                            .extend(callee.split('.').next().map(str::to_string)),
                    }
                }
                "attribute" => match dotted(p, node) {
                    // `parametrize` held under another name.
                    Some(d) if d.rsplit('.').next() == Some("parametrize") => self.any = true,
                    Some(d) => self.held.extend(d.split('.').next().map(str::to_string)),
                    None => self.any = true,
                },
                "identifier" => self.held.push(p.src(node).to_string()),
                "subscript" => self.any = true,
                "decorator"
                | "argument_list"
                | "list"
                | "tuple"
                | "parenthesized_expression"
                | "binary_operator"
                | "conditional_expression"
                | "list_splat" => stack.extend(named(node)),
                _ => {}
            }
        }
    }

    /// Leaves unknown what a class body's own bindings may change, for marks evaluated there: a
    /// name a mark is read through gives any name, and a `parametrize` callee bound there gives no
    /// class.
    fn in_class_body(&mut self, bound: &HashMap<String, Vec<Binding>>) {
        let head = |name: &str| name.split('.').next().unwrap_or(name).to_string();
        if self.held.iter().any(|h| bound.contains_key(h)) {
            self.any = true;
        }
        for callee in self.written.values_mut() {
            if callee
                .as_deref()
                .is_some_and(|c| bound.contains_key(&head(c)))
            {
                *callee = None;
            }
        }
    }

    /// The marks a def's or a class's decorators are.
    fn of_decorators(p: &Parsed, decorators: &[Node<'_>]) -> Marks {
        let mut out = Marks::default();
        for d in decorators {
            out.read(p, *d);
        }
        out
    }

    /// The marks every `pytestmark = ...` and `pytestmark += ...` of a module's or a class's body
    /// holds.
    fn of_body(p: &Parsed, body: Node<'_>) -> Marks {
        let mut out = Marks::default();
        for n in own_nodes(body) {
            if matches!(n.kind(), "assignment" | "augmented_assignment")
                && n.child_by_field_name("left").map(|l| p.src(l)) == Some("pytestmark")
                && let Some(right) = n.child_by_field_name("right")
            {
                out.read(p, right);
            }
        }
        out
    }

    /// What the `metafunc.parametrize(...)` calls of a `pytest_generate_tests` hook give. A hook that
    /// hands `metafunc`, or its `parametrize`, to other code may give any name.
    fn of_hook(p: &Parsed, hook: Node<'_>) -> Marks {
        let mut out = Marks::default();
        let mut stack: Vec<Node> = hook.child_by_field_name("body").into_iter().collect();
        while let Some(n) = stack.pop() {
            stack.extend(named(n));
            let parent = n.parent();
            match n.kind() {
                "attribute"
                    if n.child_by_field_name("attribute").map(|a| p.src(a))
                        == Some("parametrize") =>
                {
                    match parent.filter(|c| {
                        c.kind() == "call" && c.child_by_field_name("function") == Some(n)
                    }) {
                        Some(call) => out.parametrize(p, call),
                        None => out.any = true,
                    }
                }
                "identifier" if p.src(n) == "metafunc" => {
                    out.any |= parent.is_some_and(|a| {
                        a.kind() == "argument_list"
                            || (a.kind() == "keyword_argument"
                                && a.child_by_field_name("value") == Some(n))
                    });
                }
                _ => {}
            }
        }
        // A hook may give its values only to some tests: they are no one class.
        for (name, _) in std::mem::take(&mut out.written) {
            out.classes.insert(name, None);
        }
        out
    }
}

/// The fixtures a def asks pytest for: by its parameters with no default, an annotated one too, and
/// by each `getfixturevalue("name")` in its body.
fn asked_by(p: &Parsed, def: Node<'_>, method: bool) -> Vec<String> {
    let parameters = def.child_by_field_name("parameters").map(named);
    let mut out: Vec<String> = parameters
        .into_iter()
        .flatten()
        .skip(usize::from(method))
        .filter(|n| matches!(n.kind(), "identifier" | "typed_parameter"))
        .filter_map(|n| parameter_name(p, n).map(str::to_string))
        .collect();
    let mut stack: Vec<Node> = def.child_by_field_name("body").into_iter().collect();
    while let Some(n) = stack.pop() {
        stack.extend(named(n));
        let callee = n
            .child_by_field_name("function")
            .filter(|_| n.kind() == "call");
        let callee = callee.and_then(|f| f.child_by_field_name("attribute"));
        if callee.map(|a| p.src(a)) == Some("getfixturevalue") {
            let arguments = n.child_by_field_name("arguments").map(named);
            let first = arguments.into_iter().flatten().next();
            out.extend(first.and_then(|a| string_value(p, a)));
        }
    }
    out
}

/// Whether a fixture's decorator makes every test that sees it ask for it: `autouse=`, but `False`.
fn is_autouse(p: &Parsed, decorator: Node<'_>) -> bool {
    let call = named(decorator).into_iter().next();
    let arguments = call.and_then(|c| c.child_by_field_name("arguments"));
    arguments.into_iter().flat_map(named).any(|a| {
        a.kind() == "keyword_argument"
            && a.child_by_field_name("name").map(|n| p.src(n)) == Some("autouse")
            && a.child_by_field_name("value").map(|v| v.kind()) != Some("false")
    })
}

/// The absolute module a `from` import names, from the importing file's package for a relative one.
pub(crate) fn absolute_module(rel: &str, written: &str) -> String {
    let dots = written.chars().take_while(|c| *c == '.').count();
    if dots == 0 {
        return written.to_string();
    }
    let mut package: Vec<&str> = rel.split('/').collect();
    package.pop();
    for _ in 1..dots {
        package.pop();
    }
    let rest = &written[dots..];
    let mut parts: Vec<&str> = package;
    if !rest.is_empty() {
        parts.extend(rest.split('.'));
    }
    parts.join(".")
}

/// The imports of a block's statements, by the name each binds.
pub(crate) fn imports_of(p: &Parsed, block: Node<'_>, into: &mut HashMap<String, Import>) {
    for stmt in named(block) {
        match stmt.kind() {
            "import_from_statement" => {
                let Some(module) = stmt.child_by_field_name("module_name") else {
                    continue;
                };
                let module = absolute_module(&p.rel, p.src(module));
                let mut cursor = stmt.walk();
                for n in stmt.children_by_field_name("name", &mut cursor) {
                    let (name, alias) = match n.kind() {
                        "dotted_name" => (p.src(n), p.src(n)),
                        "aliased_import" => match (
                            n.child_by_field_name("name"),
                            n.child_by_field_name("alias"),
                        ) {
                            (Some(a), Some(b)) => (p.src(a), p.src(b)),
                            _ => continue,
                        },
                        _ => continue,
                    };
                    into.insert(
                        alias.to_string(),
                        Import::Name {
                            module: module.clone(),
                            name: name.to_string(),
                        },
                    );
                }
            }
            "import_statement" => {
                let mut cursor = stmt.walk();
                for n in stmt.children_by_field_name("name", &mut cursor) {
                    match n.kind() {
                        "dotted_name" => {
                            let module = p.src(n).to_string();
                            let first = module.split('.').next().unwrap_or("").to_string();
                            into.insert(
                                first,
                                Import::Module {
                                    module,
                                    alias: false,
                                },
                            );
                        }
                        "aliased_import" => {
                            if let (Some(a), Some(b)) = (
                                n.child_by_field_name("name"),
                                n.child_by_field_name("alias"),
                            ) {
                                into.insert(
                                    p.src(b).to_string(),
                                    Import::Module {
                                        module: p.src(a).to_string(),
                                        alias: true,
                                    },
                                );
                            }
                        }
                        _ => {}
                    }
                }
            }
            "if_statement" | "try_statement" => {
                // `try: import x except ImportError: ...` and `if TYPE_CHECKING:` at the top.
                for part in named(stmt) {
                    if part.kind() == "block" {
                        imports_of(p, part, into);
                    } else if let Some(b) = named(part).into_iter().find(|b| b.kind() == "block") {
                        imports_of(p, b, into);
                    }
                }
            }
            _ => {}
        }
    }
}

/// The names a module's own body binds by a `for` or a `with ... as` target, a walrus, or a tuple
/// or list target of an assignment.
fn unread_targets(p: &Parsed, root: Node<'_>) -> HashSet<String> {
    let mut out = HashSet::new();
    for n in own_nodes(root) {
        let target = match n.kind() {
            "for_statement" => n.child_by_field_name("left"),
            "named_expression" => n.child_by_field_name("name"),
            "as_pattern" => n.child_by_field_name("alias"),
            "assignment" => n
                .child_by_field_name("left")
                .filter(|l| l.kind() != "identifier"),
            _ => None,
        };
        let mut stack: Vec<Node> = target.into_iter().collect();
        while let Some(t) = stack.pop() {
            match t.kind() {
                "identifier" => {
                    out.insert(p.src(t).to_string());
                }
                // `x.a = 1` and `x[0] = 1` bind no name.
                "attribute" | "subscript" => {}
                _ => stack.extend(named(t)),
            }
        }
    }
    out
}

/// The parameters `unittest.mock`'s `@patch(...)` and `@patch.object(...)` decorators fill with a
/// mock, not pytest: for N such decorators given no `new`, the first N positional parameters, after
/// `self` on a method. Mock passes its mocks positionally and pytest passes fixtures by name, so
/// pytest's `getfuncargnames` drops `arg_names[:num_mock_patch_args(function)]`.
fn patched(p: &Parsed, def: Node<'_>, decorators: &[Node<'_>], method: bool) -> Vec<String> {
    let mocks = decorators
        .iter()
        .filter_map(|d| named(*d).into_iter().next())
        .filter(|call| call.kind() == "call")
        .filter(|call| {
            let callee = call
                .child_by_field_name("function")
                .and_then(|f| dotted(p, f))
                .unwrap_or_default();
            let new_at = if callee == "patch" || callee.ends_with(".patch") {
                1
            } else if callee == "patch.object" || callee.ends_with(".patch.object") {
                2
            } else {
                return false;
            };
            let arguments: Vec<Node> = call
                .child_by_field_name("arguments")
                .map(named)
                .unwrap_or_default()
                .into_iter()
                .filter(|a| a.kind() != "comment")
                .collect();
            let given_new = arguments.iter().any(|a| {
                a.kind() == "keyword_argument"
                    && a.child_by_field_name("name").map(|n| p.src(n)) == Some("new")
            });
            let splat = arguments
                .iter()
                .any(|a| matches!(a.kind(), "list_splat" | "dictionary_splat"));
            let positional = arguments
                .iter()
                .filter(|a| a.kind() != "keyword_argument")
                .count();
            splat || !given_new && positional <= new_at
        })
        .count();
    if mocks == 0 {
        return Vec::new();
    }
    let parameters: Vec<String> = def
        .child_by_field_name("parameters")
        .map(named)
        .unwrap_or_default()
        .into_iter()
        .skip(usize::from(method))
        .take_while(|n| matches!(n.kind(), "identifier" | "typed_parameter"))
        .filter_map(|n| parameter_name(p, n).map(str::to_string))
        .take(mocks)
        .collect();
    parameters
}

/// The modules the `from module import *` lines at a file's top name.
fn star_imports(p: &Parsed, root: Node<'_>) -> Vec<String> {
    own_nodes(root)
        .into_iter()
        .filter(|n| n.kind() == "import_from_statement")
        .filter(|n| named(*n).iter().any(|c| c.kind() == "wildcard_import"))
        .filter_map(|n| n.child_by_field_name("module_name"))
        .map(|m| absolute_module(&p.rel, p.src(m)))
        .collect()
}

/// The plain parameters of a def that pytest fills, by name and the byte the name ends at.
fn requested(
    p: &Parsed,
    def: Node<'_>,
    method: bool,
    skip: &BTreeSet<String>,
) -> Vec<(String, usize)> {
    let Some(params) = def.child_by_field_name("parameters") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (i, n) in named(params).into_iter().enumerate() {
        if n.kind() == "keyword_separator" || n.kind() == "positional_separator" {
            continue;
        }
        if i == 0 && method {
            continue;
        }
        if n.kind() != "identifier" {
            continue;
        }
        let name = p.src(n).to_string();
        if !skip.contains(&name) {
            out.push((name, n.end_byte()));
        }
    }
    out
}

/// Whether a def's body binds `name` again, so the parameter is not its one binding.
pub(crate) fn rebinds(p: &Parsed, body: Node<'_>, name: &str) -> bool {
    let mut stack = vec![body];
    while let Some(n) = stack.pop() {
        let target = match n.kind() {
            "assignment" | "augmented_assignment" | "for_statement" | "for_in_clause" => {
                n.child_by_field_name("left")
            }
            "as_pattern" => n.child_by_field_name("alias"),
            "global_statement" | "nonlocal_statement" => Some(n),
            "named_expression" => n.child_by_field_name("name"),
            _ => None,
        };
        if let Some(t) = target {
            let mut inner = vec![t];
            while let Some(i) = inner.pop() {
                if i.kind() == "identifier" && p.src(i) == name {
                    return true;
                }
                if matches!(
                    i.kind(),
                    "pattern_list" | "tuple_pattern" | "list_pattern" | "as_pattern_target"
                ) || n.kind() == "global_statement"
                    || n.kind() == "nonlocal_statement"
                {
                    inner.extend(named(i));
                }
            }
        }
        stack.extend(named(n));
    }
    false
}

/// The nodes of a def's own body, not in a def, class or lambda nested in it.
pub(crate) fn own_nodes<'t>(body: Node<'t>) -> Vec<Node<'t>> {
    let mut out = Vec::new();
    let mut stack = vec![body];
    while let Some(n) = stack.pop() {
        out.push(n);
        for c in named(n) {
            if !matches!(
                c.kind(),
                "function_definition" | "class_definition" | "lambda" | "decorated_definition"
            ) {
                stack.push(c);
            }
        }
    }
    out
}

/// The nodes of a def's body where a name is the def's own parameter: all of it, but the body of a
/// def or lambda nested in it that takes a parameter of that name.
fn nodes_seeing<'t>(p: &Parsed, body: Node<'t>, param: &str) -> Vec<Node<'t>> {
    let mut out = Vec::new();
    let mut stack = vec![body];
    while let Some(n) = stack.pop() {
        out.push(n);
        let hidden = matches!(n.kind(), "function_definition" | "lambda")
            && n.child_by_field_name("parameters").is_some_and(|ps| {
                named(ps)
                    .into_iter()
                    .any(|x| parameter_name(p, x) == Some(param))
            });
        let inner = n.child_by_field_name("body").filter(|_| hidden);
        stack.extend(named(n).into_iter().filter(|c| Some(*c) != inner));
    }
    out
}

/// The name a parameter binds: `a`, `a=1`, `a: T`, `*a`, `**a`.
pub(crate) fn parameter_name<'p>(p: &'p Parsed, param: Node<'_>) -> Option<&'p str> {
    match param.kind() {
        "identifier" => Some(p.src(param)),
        "default_parameter" | "typed_default_parameter" => {
            parameter_name(p, param.child_by_field_name("name")?)
        }
        _ => parameter_name(p, named(param).into_iter().next()?),
    }
}

/// The uses of a parameter in a def's body, and in the defs nested there: the calls on it and of it.
fn uses_of(p: &Parsed, body: Node<'_>, param: &str) -> Vec<Use> {
    let mut out = Vec::new();
    for n in nodes_seeing(p, body, param) {
        if n.kind() != "call" {
            continue;
        }
        let Some(f) = n.child_by_field_name("function") else {
            continue;
        };
        match f.kind() {
            "identifier" if p.src(f) == param => out.push(Use {
                pos: p.to16[f.start_byte()],
                called: true,
                direct: false,
                name: param.to_string(),
            }),
            "attribute" => {
                let (Some(object), Some(attr)) = (
                    f.child_by_field_name("object"),
                    f.child_by_field_name("attribute"),
                ) else {
                    continue;
                };
                let mut root = object;
                loop {
                    let next = match root.kind() {
                        "attribute" => root.child_by_field_name("object"),
                        "call" => root.child_by_field_name("function"),
                        "subscript" => root.child_by_field_name("value"),
                        "await" | "parenthesized_expression" => named(root).into_iter().next(),
                        _ => None,
                    };
                    match next {
                        Some(n) => root = n,
                        None => break,
                    }
                }
                if root.kind() == "identifier" && p.src(root) == param {
                    out.push(Use {
                        pos: p.to16[attr.start_byte()],
                        called: false,
                        direct: object.kind() == "identifier",
                        name: p.src(attr).to_string(),
                    });
                }
            }
            _ => {}
        }
    }
    out.sort_by_key(|u| u.pos);
    out
}

/// The places, in bytes, of the values a def's body yields, else returns; None when it gives none,
/// or yields nothing at one of them.
fn values_of(body: Node<'_>) -> Option<Vec<(usize, usize)>> {
    let mut yielded = Vec::new();
    let mut returned = Vec::new();
    for n in own_nodes(body) {
        let value = named(n).into_iter().next();
        match n.kind() {
            // `yield from` gives the items of its value.
            "yield" if n.child(1).is_some_and(|c| c.kind() == "from") => return None,
            "yield" => yielded.push(value?),
            "return_statement" => returned.extend(value),
            _ => {}
        }
    }
    let values = if yielded.is_empty() {
        returned
    } else {
        yielded
    };
    (!values.is_empty()).then(|| {
        values
            .iter()
            .map(|v| (v.start_byte(), v.end_byte()))
            .collect()
    })
}

/// Whether a def nested in a body declares a name `nonlocal`, so it may bind the body's name again.
fn declared_nonlocal(p: &Parsed, body: Node<'_>, name: &str) -> bool {
    let mut stack = vec![body];
    while let Some(n) = stack.pop() {
        if n.kind() == "nonlocal_statement" && named(n).iter().any(|x| p.src(*x) == name) {
            return true;
        }
        stack.extend(named(n));
    }
    false
}

/// Whether a def's own body yields, so that a call of it gives a generator.
fn yields(body: Node<'_>) -> bool {
    own_nodes(body).iter().any(|n| n.kind() == "yield")
}

/// Whether a def is decorated by `contextlib.contextmanager`, written so or imported by that name
/// from `contextlib` at the top of its file.
fn is_context_manager(p: &Parsed, def: Node<'_>) -> bool {
    let Some(decorators) = def.parent().and_then(definition_parts) else {
        return false;
    };
    let mut imports = HashMap::new();
    imports_of(p, p.tree.root_node(), &mut imports);
    decorators.iter().any(|d| {
        let Some(name) = named(*d).into_iter().next().and_then(|e| dotted(p, e)) else {
            return false;
        };
        match name.split_once('.') {
            Some((head, "contextmanager")) => matches!(
                imports.get(head),
                Some(Import::Module { module, alias: false }) if module == "contextlib"
            ),
            None => matches!(
                imports.get(&name),
                Some(Import::Name { module, name }) if module == "contextlib" && name == "contextmanager"
            ),
            _ => false,
        }
    })
}

/// Whether a def binds a name itself, as a parameter or in its body, by anything but an import.
fn binds(p: &Parsed, def: Node<'_>, name: &str) -> bool {
    let parameters = def.child_by_field_name("parameters").map(named);
    let mut parameters = parameters.into_iter().flatten();
    parameters.any(|x| parameter_name(p, x) == Some(name))
        || def.child_by_field_name("body").is_some_and(|body| {
            bindings_of(p, body)
                .get(name)
                .is_some_and(|b| b.iter().any(|b| !matches!(b, Binding::Import(_))))
        })
}

/// The last name of an annotation's dotted base and its arguments' text, from its source text:
/// `a.B[C, D]` is `("a.B", ["C", "D"])`; None for a union or anything else.
fn annotation_parts(text: &str) -> Option<(String, Vec<String>)> {
    let text = text.trim();
    let text = text
        .strip_prefix('"')
        .and_then(|t| t.strip_suffix('"'))
        .or_else(|| text.strip_prefix('\'').and_then(|t| t.strip_suffix('\'')))
        .unwrap_or(text)
        .trim();
    let (base, args) = match text.find('[') {
        Some(i) if text.ends_with(']') => (&text[..i], Some(&text[i + 1..text.len() - 1])),
        Some(_) => return None,
        None => (text, None),
    };
    let base = base.trim();
    if base.is_empty()
        || !base
            .split('.')
            .all(|s| !s.is_empty() && s.chars().all(|c| c == '_' || c.is_alphanumeric()))
    {
        return None;
    }
    let mut parts = Vec::new();
    if let Some(args) = args {
        let mut depth = 0;
        let mut start = 0;
        for (i, c) in args.char_indices() {
            match c {
                '[' => depth += 1,
                ']' => depth -= 1,
                ',' if depth == 0 => {
                    parts.push(args[start..i].trim().to_string());
                    start = i + 1;
                }
                _ => {}
            }
        }
        parts.push(args[start..].trim().to_string());
    }
    Some((base.to_string(), parts))
}

/// The repo file of a module, among the files by path, as an import from `from` finds it: by the
/// module's path from the repo's root, from `src/`, or from a folder above the importing file, as
/// pytest's root folder and its `conftest.py` folders are on the import path.
pub(crate) fn module_file(
    by_rel: &HashMap<&str, usize>,
    module: &str,
    from: &str,
) -> Option<usize> {
    let path = module.replace('.', "/");
    let mut roots = vec![String::new(), "src/".to_string()];
    let mut dir = from;
    while let Some(i) = dir.rfind('/') {
        dir = &dir[..i];
        roots.push(format!("{dir}/"));
    }
    roots
        .iter()
        .find_map(|root| {
            by_rel
                .get(format!("{root}{path}.py").as_str())
                .or_else(|| by_rel.get(format!("{root}{path}/__init__.py").as_str()))
        })
        .copied()
}

/// What a dotted name of a file names.
enum Named {
    Class(ClassRef),
    /// A def of the repo: its file and its node's start byte.
    Def(usize, usize),
}

impl<'a> Fixtures<'a> {
    pub fn new(
        files: &'a [(String, String)],
        read: &'a dyn Fn(&str) -> Option<String>,
        report: Option<&'a dyn PythonTypes>,
    ) -> Self {
        let mut parser = Parser::new();
        let _ = parser.set_language(&tree_sitter_python::LANGUAGE.into());
        let by_rel = files
            .iter()
            .enumerate()
            .map(|(i, (rel, _))| (rel.as_str(), i))
            .collect();
        let mut out = Fixtures {
            parser,
            files,
            by_rel,
            read,
            report,
            parsed: (0..files.len()).map(|_| None).collect(),
            facts: (0..files.len()).map(|_| None).collect(),
            entry_plugins: Vec::new(),
            scopes: Vec::new(),
            scope_at: HashMap::new(),
            orders: HashMap::new(),
            seen_from: HashMap::new(),
            typing: HashSet::new(),
            module_marks: HashMap::new(),
            types: HashMap::new(),
            scoped: false,
            contextmanager: false,
        };
        out.entry_plugins = out.entry_point_plugins();
        out
    }

    /// Turns the `contextmanager` module on or off.
    pub fn with_contextmanager(mut self, on: bool) -> Self {
        self.contextmanager = on;
        self
    }

    /// The modules the repo's `pyproject.toml`, `setup.py` or `setup.cfg` declares as `pytest11` entry points.
    fn entry_point_plugins(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(text) = (self.read)("pyproject.toml") {
            let mut inside = false;
            for line in text.lines() {
                let line = line.trim();
                if line.starts_with('[') {
                    inside = line.replace('"', "") == "[project.entry-points.pytest11]";
                    continue;
                }
                if inside && let Some((_, value)) = line.split_once('=') {
                    let value = value.trim().trim_matches('"').trim_matches('\'');
                    out.push(value.split(':').next().unwrap_or("").trim().to_string());
                }
            }
        }
        let pattern = regex::Regex::new(r#"["']?\s*[\w.-]+\s*=\s*([\w.]+)(?::\w+)?\s*["']?"#)
            .expect("a valid pattern");
        // setuptools reads both files, so a setup.py is no reason to leave out setup.cfg.
        for text in ["setup.py", "setup.cfg"].into_iter().filter_map(self.read) {
            let Some(at) = text.find(PLUGIN_GROUP) else {
                continue;
            };
            let end = (at + 400).min(text.len());
            // A slice ends between two characters, never inside one.
            let end = (at..=end).rev().find(|i| text.is_char_boundary(*i));
            let tail = &text[at..end.unwrap_or(at)];
            // In setup.cfg the group is itself a key, `pytest11 =`, over its entries.
            let entries = tail[PLUGIN_GROUP.len()..].trim_start();
            let entries = entries.strip_prefix('=').unwrap_or(entries);
            for c in pattern.captures_iter(entries) {
                out.push(c[1].to_string());
            }
        }
        out.retain(|m| !m.is_empty());
        out
    }

    fn file_of(&self, rel: &str) -> Option<usize> {
        self.by_rel.get(rel).copied()
    }

    fn parse(&mut self, file: usize) -> bool {
        if self.parsed[file].is_none() {
            let (rel, text) = &self.files[file];
            self.parsed[file] = Parsed::new(&mut self.parser, rel, text);
        }
        self.parsed[file].is_some()
    }

    /// The repo file of a module, as an import from `from` finds it (module_file).
    fn module_file(&self, module: &str, from: &str) -> Option<usize> {
        module_file(&self.by_rel, module, from)
    }

    fn facts(&mut self, file: usize) -> Option<&FileFacts> {
        if self.facts[file].is_none() {
            if !self.parse(file) {
                return None;
            }
            let p = self.parsed[file].as_ref().expect("parsed");
            let mut facts = FileFacts::default();
            let root = p.tree.root_node();
            imports_of(p, root, &mut facts.imports);
            facts.stars = star_imports(p, root);
            facts.targets = unread_targets(p, root);
            facts.marks.insert(None, Marks::of_body(p, root));
            for n in own_nodes(root) {
                let (Some(left), Some(right)) = (
                    n.child_by_field_name("left"),
                    n.child_by_field_name("right"),
                ) else {
                    continue;
                };
                if matches!(n.kind(), "assignment" | "augmented_assignment")
                    && left.kind() == "identifier"
                {
                    let mut marks = Marks::default();
                    marks.read(p, right);
                    let held = facts.held_marks.entry(p.src(left).to_string());
                    held.or_default().add(&marks);
                }
            }
            // What a list of marks is given in place, anywhere in the file: `x.append(mark)`,
            // `x.extend(marks)`, `x.insert(0, mark)`, `x[i] = mark` and `x += marks`.
            let mut stack = vec![root];
            while let Some(n) = stack.pop() {
                stack.extend(named(n));
                let (held, given) = match n.kind() {
                    "call" => {
                        let f = n.child_by_field_name("function").filter(|f| {
                            f.kind() == "attribute"
                                && f.child_by_field_name("attribute").is_some_and(|a| {
                                    matches!(p.src(a), "append" | "extend" | "insert")
                                })
                        });
                        (
                            f.and_then(|f| f.child_by_field_name("object")),
                            n.child_by_field_name("arguments"),
                        )
                    }
                    "assignment" | "augmented_assignment" => {
                        let left = n.child_by_field_name("left");
                        let left = left.map(|l| match l.kind() {
                            "subscript" => l.child_by_field_name("value"),
                            _ if n.kind() == "augmented_assignment" => Some(l),
                            _ => None,
                        });
                        (left.flatten(), n.child_by_field_name("right"))
                    }
                    _ => (None, None),
                };
                if let (Some(held), Some(given)) = (held, given)
                    && held.kind() == "identifier"
                    && let Some(marks) = facts.held_marks.get_mut(p.src(held))
                {
                    marks.read(p, given);
                }
            }
            let mut stack: Vec<(Node, Option<usize>)> = vec![(root, None)];
            while let Some((block, class)) = stack.pop() {
                // A decorator in a class body is evaluated there, before the module.
                let class_bound = class.map(|_| bindings_of(p, block));
                let decorated = |p: &Parsed, decorators: &[Node<'_>]| {
                    let mut marks = Marks::of_decorators(p, decorators);
                    if let Some(bound) = &class_bound {
                        marks.in_class_body(bound);
                    }
                    marks
                };
                for stmt in named(block) {
                    if stmt.kind() == "expression_statement"
                        && class.is_none()
                        && let Some(a) = named(stmt).into_iter().next()
                        && a.kind() == "assignment"
                        && a.child_by_field_name("left").map(|l| p.src(l)) == Some("pytest_plugins")
                        && let Some(right) = a.child_by_field_name("right")
                    {
                        if let Some(s) = string_value(p, right) {
                            facts.plugins.push(s);
                        }
                        for item in named(right) {
                            if let Some(s) = string_value(p, item) {
                                facts.plugins.push(s);
                            }
                        }
                    }
                    let Some((def, decorators)) = definition(stmt) else {
                        continue;
                    };
                    if let Some(name) = def.child_by_field_name("name") {
                        facts.members.entry(class).or_default().push(Member {
                            name: p.src(name).to_string(),
                            start: def.start_byte(),
                            class: def.kind() == "class_definition",
                        });
                    }
                    if def.kind() == "class_definition" {
                        let name = def
                            .child_by_field_name("name")
                            .map(|n| p.src(n).to_string());
                        let bases = def
                            .child_by_field_name("superclasses")
                            .map(|s| named(s).into_iter().filter_map(|b| dotted(p, b)).collect())
                            .unwrap_or_default();
                        facts
                            .classes
                            .insert(def.start_byte(), (name.unwrap_or_default(), bases));
                        let mut marks = decorated(p, &decorators);
                        if let Some(body) = def.child_by_field_name("body") {
                            let mut own = Marks::of_body(p, body);
                            own.in_class_body(&bindings_of(p, body));
                            marks.add(&own);
                            stack.push((body, Some(def.start_byte())));
                        }
                        facts.marks.insert(Some(def.start_byte()), marks);
                        continue;
                    }
                    let start = def.start_byte();
                    facts.asks.insert(start, asked_by(p, def, class.is_some()));
                    let mut marks = decorated(p, &decorators);
                    for name in patched(p, def, &decorators, class.is_some()) {
                        merge(&mut marks.written, &name, None);
                        marks.given.insert(name);
                    }
                    facts.def_marks.insert(start, marks);
                    if def.child_by_field_name("name").map(|n| p.src(n)) == Some(GENERATE_TESTS) {
                        facts.hooks.insert(class, Marks::of_hook(p, def));
                    }
                    let Some(given) = decorators.iter().find_map(|d| fixture_decorator(p, *d))
                    else {
                        continue;
                    };
                    let Some(own) = def.child_by_field_name("name") else {
                        continue;
                    };
                    let name = given.unwrap_or_else(|| p.src(own).to_string());
                    let id = FixtureId {
                        file,
                        start: def.start_byte(),
                    };
                    if decorators.iter().any(|d| is_autouse(p, *d)) {
                        facts.autouse.insert(name.clone());
                    }
                    match class {
                        None => {
                            facts.fixtures.insert(name, id);
                        }
                        Some(c) => {
                            facts.class_fixtures.entry(c).or_default().insert(name, id);
                        }
                    }
                }
            }
            self.facts[file] = Some(facts);
        }
        self.facts[file].as_ref()
    }

    /// The def a fixture is.
    fn def_of(&self, id: FixtureId) -> Option<Node<'_>> {
        let p = self.parsed[id.file].as_ref()?;
        let mut n = p
            .tree
            .root_node()
            .descendant_for_byte_range(id.start, id.start)?;
        while n.kind() != "function_definition" || n.start_byte() != id.start {
            n = n.parent()?;
        }
        Some(n)
    }

    /// The module-level fixture of a name in a file: its own, or a fixture function imported there.
    fn module_fixture(&mut self, file: usize, name: &str, depth: u32) -> Option<FixtureId> {
        let facts = self.facts(file)?;
        if let Some(id) = facts.fixtures.get(name) {
            return Some(*id);
        }
        // pytest reads a module's attributes: a fixture function imported under any name is one,
        // by its own fixture name.
        let imported: Vec<(String, String)> = facts
            .imports
            .values()
            .filter_map(|i| match i {
                Import::Name { module, name } => Some((module.clone(), name.clone())),
                _ => None,
            })
            .collect();
        if depth >= MAX_DEPTH {
            return None;
        }
        let rel = self.files[file].0.clone();
        for (module, imported_name) in imported {
            let Some(from) = self.module_file(&module, &rel) else {
                continue;
            };
            if from == file {
                continue;
            }
            let Some(id) = self.facts(from).and_then(|f| f.fixtures.get(name).copied()) else {
                continue;
            };
            // The import names that fixture's def.
            let def_name = self
                .def_of(id)
                .and_then(|d| d.child_by_field_name("name"))
                .and_then(|n| Some(self.parsed[from].as_ref()?.src(n).to_string()));
            if def_name.as_deref() == Some(imported_name.as_str()) {
                return Some(id);
            }
        }
        for module in self.facts(file)?.stars.clone() {
            if let Some(from) = self.module_file(&module, &rel).filter(|f| *f != file)
                && let Some(id) = self.module_fixture(from, name, depth + 1)
            {
                return Some(id);
            }
        }
        None
    }

    /// The fixtures of a module that pytest's lookup reads as plugins, by the module's name.
    fn plugin_files(&mut self, rel: &str) -> Vec<usize> {
        let mut out: Vec<usize> = Vec::new();
        let mut modules: Vec<String> = self.entry_plugins.clone();
        let mut dirs = Vec::new();
        let mut dir = rel;
        while let Some(i) = dir.rfind('/') {
            dir = &dir[..i];
            dirs.push(format!("{dir}/conftest.py"));
        }
        dirs.push("conftest.py".to_string());
        let mut declaring: Vec<usize> = self.file_of(rel).into_iter().collect();
        declaring.extend(dirs.iter().filter_map(|c| self.file_of(c)));
        for f in declaring {
            if let Some(facts) = self.facts(f) {
                modules.extend(facts.plugins.iter().cloned());
            }
        }
        let mut seen = HashSet::new();
        while let Some(m) = modules.pop() {
            if !seen.insert(m.clone()) {
                continue;
            }
            if let Some(f) = self.module_file(&m, rel)
                && !out.contains(&f)
            {
                out.push(f);
                if let Some(facts) = self.facts(f) {
                    modules.extend(facts.plugins.iter().cloned());
                }
            }
        }
        out
    }

    /// The start of the class a reference names in the repo.
    fn class_place(&mut self, class: &ClassRef) -> Option<ClassAt> {
        let file = self.file_of(class.file.as_deref()?)?;
        self.parse(file);
        let start = self.class_node(file, &class.qual)?.start_byte();
        Some((file, start))
    }

    /// The method resolution order of a class over the classes of the repo, by C3 as Python lays it
    /// out; a base that is no class of the repo is left out.
    fn class_order(&mut self, class: ClassAt) -> Vec<ClassAt> {
        if let Some(order) = self.orders.get(&class) {
            return order.clone();
        }
        // A class that derives from itself ends here.
        self.orders.insert(class, vec![class]);
        let names = self
            .facts(class.0)
            .and_then(|f| f.classes.get(&class.1))
            .map(|c| c.1.clone())
            .unwrap_or_default();
        let mut bases: Vec<ClassAt> = Vec::new();
        for name in names {
            let found = match self.resolve(class.0, None, &name, 0) {
                Some(Named::Class(c)) => self.class_place(&c),
                // A class nested in another, by its one name in the file.
                _ => self.facts(class.0).and_then(|f| {
                    let mut named = f.classes.iter().filter(|(_, (n, _))| *n == name);
                    let first = named.next().map(|(start, _)| (class.0, *start));
                    first.filter(|_| named.next().is_none())
                }),
            };
            bases.extend(found.filter(|b| !bases.contains(b)));
        }
        let mut lists: Vec<Vec<ClassAt>> = bases.iter().map(|b| self.class_order(*b)).collect();
        lists.push(bases);
        let mut order = vec![class];
        while lists.iter().any(|l| !l.is_empty()) {
            let heads = lists.iter().filter_map(|l| l.first().copied());
            let next = heads
                .clone()
                .find(|h| !lists.iter().any(|l| l.iter().skip(1).any(|c| c == h)))
                // Python raises on bases with no such order.
                .or_else(|| heads.clone().next());
            let Some(next) = next else { break };
            if !order.contains(&next) {
                order.push(next);
            }
            for l in &mut lists {
                l.retain(|c| *c != next);
            }
        }
        self.orders.insert(class, order.clone());
        order
    }

    /// The fixtures of a name in pytest's order, nearest first, as a test that `file` collects in
    /// these classes sees them: one of each class around it, by the class's method resolution order,
    /// then the module's, each `conftest.py`'s and the plugins'.
    fn seen(&mut self, file: usize, classes: &[ClassAt], name: &str) -> Vec<FixtureId> {
        let key = (file, classes.to_vec(), name.to_string());
        if let Some(found) = self.seen_from.get(&key) {
            return found.clone();
        }
        let mut out: Vec<FixtureId> = Vec::new();
        for class in classes {
            let order = self.class_order(*class);
            let found = order.into_iter().find_map(|(f, start)| {
                let fixtures = self.facts(f)?.class_fixtures.get(&start)?;
                fixtures.get(name).copied()
            });
            out.extend(found);
        }
        let rel = self.files[file].0.clone();
        let mut places = vec![file];
        places.extend(self.conftests(&rel));
        places.extend(self.plugin_files(&rel));
        for f in places {
            out.extend(self.module_fixture(f, name, 0));
        }
        let mut once = HashSet::new();
        out.retain(|id| once.insert(*id));
        self.seen_from.insert(key, out.clone());
        out
    }

    /// The `conftest.py` of a file's folder and of each folder above, nearest first.
    fn conftests(&self, rel: &str) -> Vec<usize> {
        let mut dir = rel;
        let mut out = Vec::new();
        while let Some(i) = dir.rfind('/') {
            dir = &dir[..i];
            out.extend(self.file_of(&format!("{dir}/conftest.py")));
        }
        out.extend(self.file_of("conftest.py"));
        out
    }

    /// The fixture pytest fills `name` with in a scope, asked for by the fixture `own` when given: one
    /// that asks for its own name gets the next one in pytest's order.
    fn fixture_in(
        &mut self,
        scope: usize,
        name: &str,
        own: Option<FixtureId>,
    ) -> Option<FixtureId> {
        let Scope {
            file,
            classes,
            given,
            ..
        } = self.scopes[scope].clone();
        if given?.contains(name) {
            return None;
        }
        let found = self.seen(file, &classes, name);
        match own.and_then(|own| found.iter().position(|id| *id == own)) {
            Some(i) => found.get(i + 1).copied(),
            None => found.first().copied(),
        }
    }

    /// The index of a scope, the same for the same one.
    fn scope(&mut self, scope: Scope) -> usize {
        let next = self.scopes.len();
        let at = *self.scope_at.entry(scope.clone()).or_insert(next);
        if at == next {
            self.scopes.push(scope);
        }
        at
    }

    /// Adds marks written in `file`, with those of the names they are read through there, each name
    /// once.
    fn add_marks(
        &mut self,
        file: usize,
        marks: &Marks,
        into: &mut Marks,
        seen: &mut HashSet<(usize, String)>,
        depth: u32,
    ) {
        let mut resolved = Marks {
            given: marks.given.clone(),
            any: marks.any,
            uses: marks.uses.clone(),
            classes: marks.classes.clone(),
            ..Marks::default()
        };
        for (name, callee) in &marks.written {
            let class = callee
                .as_ref()
                .and_then(|c| match self.resolve(file, None, c, 0) {
                    Some(Named::Class(c)) if c.file.is_some() => Some(c),
                    _ => None,
                });
            merge(&mut resolved.classes, name, class);
        }
        into.add(&resolved);
        for name in &marks.held {
            self.follow(file, name, into, seen, depth);
        }
    }

    /// Adds the marks a name read in `file` holds where it is bound. A variable of the module is read;
    /// a name the repo binds otherwise, a def that may return a mark or a module, may give any name.
    /// A name of an installed module, `pytest` too, or a builtin gives none.
    fn follow(
        &mut self,
        file: usize,
        name: &str,
        into: &mut Marks,
        seen: &mut HashSet<(usize, String)>,
        depth: u32,
    ) {
        if !seen.insert((file, name.to_string())) {
            return;
        }
        if depth > MAX_DEPTH {
            into.any = true;
            return;
        }
        let Some(facts) = self.facts(file) else {
            return;
        };
        let import = facts.imports.get(name).cloned();
        let target = facts.targets.contains(name);
        let stars = facts.stars.clone();
        let rel = self.files[file].0.clone();
        // A name a loop, a `with`, a walrus or a tuple binds, or that a star import of the repo may.
        if target
            || import.is_none()
                && stars
                    .iter()
                    .any(|module| self.module_file(module, &rel).is_some())
        {
            into.any = true;
            return;
        }
        let Some(facts) = self.facts(file) else {
            return;
        };
        if let Some(held) = facts.held_marks.get(name).cloned() {
            self.add_marks(file, &held, into, seen, depth + 1);
            return;
        }
        let defined = facts
            .members
            .get(&None)
            .is_some_and(|m| m.iter().any(|m| m.name == name));
        match import {
            Some(Import::Name { module, name }) => {
                if self
                    .module_file(&format!("{module}.{name}"), &rel)
                    .is_some()
                {
                    into.any = true;
                } else if let Some(from) = self.module_file(&module, &rel) {
                    self.follow(from, &name, into, seen, depth + 1);
                }
            }
            Some(Import::Module { module, .. }) => {
                into.any |= self.module_file(&module, &rel).is_some();
            }
            None => into.any |= defined,
        }
    }

    /// The marks of a module's own body, with the names they are read through, read once per file.
    fn module_marks(&mut self, file: usize) -> Marks {
        if let Some(marks) = self.module_marks.get(&file) {
            return marks.clone();
        }
        let own = self.facts(file).and_then(|f| f.marks.get(&None).cloned());
        let mut marks = Marks::default();
        self.add_marks(
            file,
            &own.unwrap_or_default(),
            &mut marks,
            &mut HashSet::new(),
            0,
        );
        self.module_marks.insert(file, marks.clone());
        marks
    }

    /// What the `pytest_generate_tests` a module holds gives, its own or one it imports.
    fn module_hook(&mut self, file: usize) -> Option<Marks> {
        let facts = self.facts(file)?;
        if let Some(hook) = facts.hooks.get(&None) {
            return Some(hook.clone());
        }
        let Some(Import::Name { module, .. }) = facts.imports.get(GENERATE_TESTS).cloned() else {
            return None;
        };
        let from = self.module_file(&module, &self.files[file].0);
        let hook = from.and_then(|f| self.facts(f)?.hooks.get(&None).cloned());
        // One from outside the repo may give any name.
        Some(hook.unwrap_or(Marks {
            any: true,
            ..Marks::default()
        }))
    }

    /// One run of a test: the def, collected by `file` in these classes. Its scope and the fixtures it
    /// asks for.
    fn test_run(&mut self, file: usize, classes: &[ClassAt], def: FixtureId) -> Run {
        let mut marks = Marks::default();
        let own = self
            .facts(def.file)
            .and_then(|f| f.def_marks.get(&def.start).cloned());
        let own = own.unwrap_or_default();
        self.add_marks(def.file, &own, &mut marks, &mut HashSet::new(), 0);
        for class in classes {
            for (f, start) in self.class_order(*class) {
                let Some(facts) = self.facts(f) else { continue };
                let hook = facts.hooks.get(&Some(start)).cloned();
                let own = facts.marks.get(&Some(start)).cloned().unwrap_or_default();
                marks.add(&hook.unwrap_or_default());
                self.add_marks(f, &own, &mut marks, &mut HashSet::new(), 0);
            }
        }
        marks.add(&self.module_marks(file));
        let rel = self.files[file].0.clone();
        let mut places = vec![file];
        places.extend(self.conftests(&rel));
        places.extend(self.plugin_files(&rel));
        for f in places {
            marks.add(&self.module_hook(f).unwrap_or_default());
        }
        let mut asks = marks.uses;
        let asked = self
            .facts(def.file)
            .and_then(|f| f.asks.get(&def.start).cloned());
        asks.extend(asked.unwrap_or_default());
        let valued = marks.classes.into_iter();
        let valued = valued.filter_map(|(name, class)| Some((name, class?)));
        let valued = valued.filter(|(name, _)| marks.given.contains(name) && !marks.any);
        let scope = self.scope(Scope {
            file,
            classes: classes.to_vec(),
            valued: valued.collect(),
            given: (!marks.any).then_some(marks.given),
        });
        Run { def, scope, asks }
    }

    /// The runs of the tests a class gives, `classes` with it innermost: each test method of its
    /// method resolution order, and those of the classes nested there. None when pytest does not
    /// collect the class, as one with an `__init__`.
    fn class_runs(&mut self, file: usize, classes: &[ClassAt], out: &mut Vec<Run>) {
        let Some(class) = classes.first() else { return };
        let mut members: Vec<(usize, Member)> = Vec::new();
        for (f, start) in self.class_order(*class) {
            let own = self.facts(f).and_then(|x| x.members.get(&Some(start)));
            let own = own.cloned().unwrap_or_default();
            let new: Vec<Member> = own
                .into_iter()
                .filter(|m| !members.iter().any(|(_, o)| o.name == m.name))
                .collect();
            members.extend(new.into_iter().map(|m| (f, m)));
        }
        if members
            .iter()
            .any(|(_, m)| matches!(m.name.as_str(), "__init__" | "__new__"))
        {
            return;
        }
        for (f, m) in members {
            self.member_runs(file, classes, (f, &m), out);
        }
    }

    /// Whether a class derives from `unittest.TestCase`, which pytest collects whatever its name: a
    /// base of it, or of a base in the repo, that is an installed module's `...TestCase` class.
    fn is_test_case(&mut self, class: ClassAt) -> bool {
        for (f, start) in self.class_order(class) {
            let bases = self.facts(f).and_then(|x| x.classes.get(&start));
            for base in bases.map(|b| b.1.clone()).unwrap_or_default() {
                if let Some(Named::Class(c)) = self.resolve(f, None, &base, 0)
                    && c.file.is_none()
                    && c.qual
                        .rsplit('.')
                        .next()
                        .unwrap_or("")
                        .ends_with("TestCase")
                {
                    return true;
                }
            }
        }
        false
    }

    /// The runs a def or class gives when `file` collects it in these classes.
    fn member_runs(
        &mut self,
        file: usize,
        classes: &[ClassAt],
        (f, m): (usize, &Member),
        out: &mut Vec<Run>,
    ) {
        if m.class
            && classes.len() <= MAX_DEPTH as usize
            && (m.name.starts_with("Test") || self.is_test_case((f, m.start)))
        {
            let mut inner = vec![(f, m.start)];
            inner.extend(classes);
            self.class_runs(file, &inner, out);
        } else if !m.class && m.name.starts_with("test") {
            let def = FixtureId {
                file: f,
                start: m.start,
            };
            out.push(self.test_run(file, classes, def));
        }
    }

    /// Every run of a test of these files, by its def: where its module, its class or a class that
    /// derives from it is collected, and where another test file imports it.
    fn runs(&mut self, tests: &[usize]) -> Vec<Run> {
        let mut out = Vec::new();
        for &file in tests {
            let Some(facts) = self.facts(file) else {
                continue;
            };
            let mut members: Vec<(usize, Member)> = Vec::new();
            let own = facts.members.get(&None).cloned().unwrap_or_default();
            members.extend(own.into_iter().map(|m| (file, m)));
            let is_test = |n: &str| n.starts_with("test") || n.starts_with("Test");
            let names = facts.imports.keys().filter(|n| is_test(n));
            let names: Vec<String> = names.cloned().collect();
            let stars = facts.stars.clone();
            for name in names {
                let place = match self.resolve(file, None, &name, 0) {
                    Some(Named::Class(c)) => self.class_place(&c).map(|p| (p, true)),
                    Some(Named::Def(f, start)) => Some(((f, start), false)),
                    None => None,
                };
                if let Some(((f, start), class)) = place {
                    members.push((f, Member { name, start, class }));
                }
            }
            for module in stars {
                let from = self.module_file(&module, &self.files[file].0);
                if let Some(from) = from.filter(|f| *f != file)
                    && let Some(facts) = self.facts(from)
                {
                    let all = facts.members.get(&None).cloned().unwrap_or_default();
                    members.extend(all.into_iter().map(|m| (from, m)));
                }
            }
            for (f, m) in &members {
                self.member_runs(file, &[], (*f, m), &mut out);
            }
        }
        out
    }

    /// The scopes each def is run from: a test's own runs, and for a fixture every scope of a test
    /// that asks for it, itself or through another fixture.
    fn scopes_of_defs(&mut self, tests: &[usize]) -> HashMap<FixtureId, Vec<usize>> {
        let mut out: HashMap<FixtureId, Vec<usize>> = HashMap::new();
        let runs = self.runs(tests);
        let autouse: HashSet<String> = self
            .facts
            .iter()
            .flatten()
            .flat_map(|f| f.autouse.iter().cloned())
            .collect();
        let mut done: HashSet<(usize, FixtureId)> = HashSet::new();
        let mut scopes: HashSet<usize> = HashSet::new();
        for Run { def, scope, asks } in runs {
            let at = out.entry(def).or_default();
            if !at.contains(&scope) {
                at.push(scope);
            }
            let mut stack: Vec<(String, Option<FixtureId>)> =
                asks.into_iter().map(|n| (n, None)).collect();
            if scopes.insert(scope) {
                stack.extend(autouse.iter().map(|n| (n.clone(), None)));
            }
            while let Some((name, own)) = stack.pop() {
                let Some(id) = self.fixture_in(scope, &name, own) else {
                    continue;
                };
                if !done.insert((scope, id)) {
                    continue;
                }
                out.entry(id).or_default().push(scope);
                let asks = self.facts(id.file).and_then(|f| f.asks.get(&id.start));
                let asks = asks.cloned().unwrap_or_default();
                stack.extend(asks.into_iter().map(|n| (n, Some(id))));
            }
        }
        out
    }

    /// Every request of the repo's test files and fixtures, with its fixture and the uses of the
    /// parameter in the def's body.
    pub fn requests(&mut self) -> Vec<Request> {
        let mut out = Vec::new();
        let tests: Vec<usize> = (0..self.files.len())
            .filter(|i| is_test_file(&self.files[*i].0))
            .collect();
        let mut fixture_files: Vec<usize> = tests.clone();
        for t in &tests {
            let rel = self.files[*t].0.clone();
            for f in self.plugin_files(&rel) {
                if !fixture_files.contains(&f) {
                    fixture_files.push(f);
                }
            }
        }
        let scopes = self.scopes_of_defs(&tests);
        for file in fixture_files {
            let test_file = is_test_file(&self.files[file].0);
            if self.facts(file).is_none() {
                continue;
            }
            let starts: Vec<usize> = self
                .facts(file)
                .map_or_else(Vec::new, |f| f.classes.keys().copied().collect());
            let cases: HashSet<usize> = starts
                .into_iter()
                .filter(|start| self.is_test_case((file, *start)))
                .collect();
            // The defs that request fixtures: (def start, classes around it, its fixture).
            let mut found: Vec<Requesting> = Vec::new();
            {
                let p = self.parsed[file].as_ref().expect("parsed");
                let facts = self.facts[file].as_ref().expect("facts");
                let mut stack: Vec<(Node, Vec<usize>, bool)> =
                    vec![(p.tree.root_node(), Vec::new(), true)];
                while let Some((block, classes, collected)) = stack.pop() {
                    for stmt in named(block) {
                        let Some((def, decorators)) = definition(stmt) else {
                            continue;
                        };
                        let Some(name) = def.child_by_field_name("name").map(|n| p.src(n)) else {
                            continue;
                        };
                        if def.kind() == "class_definition" {
                            let body = def.child_by_field_name("body");
                            let has_init = body.is_some_and(|b| {
                                named(b).into_iter().filter_map(definition).any(|(d, _)| {
                                    d.child_by_field_name("name")
                                        .is_some_and(|n| matches!(p.src(n), "__init__" | "__new__"))
                                })
                            });
                            let named_test =
                                name.starts_with("Test") || cases.contains(&def.start_byte());
                            let collected = collected && named_test && !has_init;
                            if let Some(body) = body {
                                let mut inner = vec![def.start_byte()];
                                inner.extend(classes.iter().copied());
                                stack.push((body, inner, collected));
                            }
                            continue;
                        }
                        let fixture = decorators.iter().find_map(|d| fixture_decorator(p, *d));
                        let id = FixtureId {
                            file,
                            start: def.start_byte(),
                        };
                        let own = match (&fixture, classes.first()) {
                            (None, _) => None,
                            (Some(_), None) => facts.fixtures.values().find(|f| **f == id).copied(),
                            (Some(_), Some(c)) => facts
                                .class_fixtures
                                .get(c)
                                .and_then(|f| f.values().find(|f| **f == id).copied()),
                        };
                        let is_test = test_file && collected && name.starts_with("test");
                        if own.is_none() && !is_test {
                            continue;
                        }
                        // A name its own `parametrize` gives, but one it may give a class.
                        let marks = Marks::of_decorators(p, &decorators);
                        let mut skip = marks.given;
                        skip.retain(|n| !matches!(marks.written.get(n), Some(Some(_))));
                        let params = requested(p, def, !classes.is_empty(), &skip);
                        let Some(body) = def.child_by_field_name("body") else {
                            continue;
                        };
                        let uses = params
                            .iter()
                            .filter(|(n, _)| !rebinds(p, body, n))
                            .map(|(n, _)| (n.clone(), uses_of(p, body, n)))
                            .collect();
                        found.push((def.start_byte(), classes.clone(), own, params, uses));
                    }
                }
            }
            for (start, classes, own, params, mut uses) in found {
                let mut at = scopes
                    .get(&FixtureId { file, start })
                    .cloned()
                    .unwrap_or_default();
                if at.is_empty() && own.is_some() {
                    // A fixture no test asks for: as a test beside it would see it.
                    at.push(self.scope(Scope {
                        file,
                        classes: classes.iter().map(|c| (file, *c)).collect(),
                        given: Some(BTreeSet::new()),
                        valued: Vec::new(),
                    }));
                }
                if at.is_empty() {
                    continue;
                }
                for (param, name_end) in params {
                    let Some(used) = uses.iter().position(|(n, _)| *n == param) else {
                        continue;
                    };
                    let (_, uses) = uses.swap_remove(used);
                    let fixtures = at
                        .iter()
                        .map(|s| (*s, self.fixture_in(*s, &param, own)))
                        .collect();
                    out.push(Request {
                        file: self.files[file].0.clone(),
                        param,
                        name_end,
                        uses,
                        fixtures,
                    });
                }
            }
        }
        out
    }

    /// The one class of a requested parameter in every scope its def is run from; None when they
    /// differ, or one is not known.
    pub fn type_of(&mut self, request: &Request) -> Option<ClassRef> {
        let mut held: Option<ClassRef> = None;
        for (scope, fixture) in &request.fixtures {
            let t = match fixture {
                Some(fixture) => self.type_at(*scope, *fixture, 0)?,
                // A value a `parametrize` gives: the one class it constructs, if any.
                None => self.scopes[*scope]
                    .valued
                    .iter()
                    .find(|(name, _)| *name == request.param)
                    .map(|(_, class)| class.clone())?,
            };
            if held.as_ref().is_some_and(|h| *h != t) {
                return None;
            }
            held = Some(t);
        }
        held
    }

    /// The one def a requested parameter is in every scope its def is run from (def_returned).
    pub fn called_def(&mut self, request: &Request) -> Option<(String, String, u32)> {
        let fixtures: HashSet<Option<FixtureId>> =
            request.fixtures.iter().map(|(_, f)| *f).collect();
        let mut held: Option<(String, String, u32)> = None;
        for fixture in fixtures {
            let def = self.def_returned(fixture?)?;
            if held.as_ref().is_some_and(|h| *h != def) {
                return None;
            }
            held = Some(def);
        }
        held
    }

    /// The class of a fixture's values in a scope, or of what a def of the repo returns.
    fn type_at(&mut self, scope: usize, id: FixtureId, depth: u32) -> Option<ClassRef> {
        if let Some(t) = self.types.get(&(None, id)) {
            return t.clone();
        }
        if let Some(t) = self.types.get(&(Some(scope), id)) {
            self.scoped = true;
            return t.clone();
        }
        if depth > MAX_DEPTH || !self.typing.insert(id) {
            return None;
        }
        let around = std::mem::take(&mut self.scoped);
        let t = self.compute_type(scope, id, depth);
        self.typing.remove(&id);
        let key = self.scoped.then_some(scope);
        self.scoped |= around;
        self.types.insert((key, id), t.clone());
        t
    }

    /// The class of a def's values, by its annotation or by what it returns or yields.
    fn compute_type(&mut self, scope: usize, id: FixtureId, depth: u32) -> Option<ClassRef> {
        let def = self.def_of(id)?;
        let p = self.parsed[id.file].as_ref().expect("parsed");
        let body = def.child_by_field_name("body")?;
        if let Some(annotation) = def.child_by_field_name("return_type") {
            let mut text = p.src(annotation).to_string();
            // pytest takes the item a generator fixture yields; any other def gives the iterator.
            if self.is_fixture(id)
                && yields(body)
                && let Some((base, args)) = annotation_parts(&text)
                && ITERATORS.contains(&base.rsplit('.').next().unwrap_or(&base))
            {
                text = args.first()?.clone();
            }
            return self.annotated(id.file, Some(id.start), &text, depth);
        }
        let values = values_of(body)?;
        self.syntax_type(scope, id, &values, depth)
            .or_else(|| self.inferred_type(id.file, &values))
    }

    /// The one class of the values at these places of a def's body, as the syntax shows it.
    fn syntax_type(
        &mut self,
        scope: usize,
        id: FixtureId,
        values: &[(usize, usize)],
        depth: u32,
    ) -> Option<ClassRef> {
        let mut held: Option<ClassRef> = None;
        for (start, end) in values {
            let t = self.value_type(scope, id, *start, *end, depth)?;
            if held.as_ref().is_some_and(|h| *h != t) {
                return None;
            }
            held = Some(t);
        }
        held
    }

    /// The one class of the repo Pyrefly's first run gives the values at these places of a file.
    fn inferred_type(&self, file: usize, values: &[(usize, usize)]) -> Option<ClassRef> {
        let report = self.report?;
        let (rel, text) = &self.files[file];
        let at = |byte: usize| text[..byte].chars().count();
        let mut held: Option<(String, String)> = None;
        for (start, end) in values {
            let t = report.class_at(rel, at(*start), at(*end))?;
            if held.as_ref().is_some_and(|h| *h != t) {
                return None;
            }
            held = Some(t);
        }
        let (file, qual) = held?;
        Some(ClassRef {
            file: Some(file),
            module: String::new(),
            qual,
        })
    }

    /// The class of the value an expression of a fixture's body is.
    fn value_type(
        &mut self,
        scope: usize,
        id: FixtureId,
        start: usize,
        end: usize,
        depth: u32,
    ) -> Option<ClassRef> {
        let p = self.parsed[id.file].as_ref()?;
        let mut n = p.tree.root_node().descendant_for_byte_range(start, end)?;
        let mut awaited = false;
        while n.kind() == "await" || n.kind() == "parenthesized_expression" {
            awaited |= n.kind() == "await";
            n = named(n).into_iter().next()?;
        }
        match n.kind() {
            "call" => {
                let function = n.child_by_field_name("function")?;
                let callee = dotted(p, function)?;
                let on = function
                    .child_by_field_name("object")
                    .zip(function.child_by_field_name("attribute"));
                let on = on.map(|(o, m)| (o.start_byte(), o.end_byte(), p.src(m).to_string()));
                let head = callee.split('.').next().unwrap_or(&callee);
                let named_callee = if binds(p, self.def_of(id)?, head) {
                    None
                } else {
                    self.resolve(id.file, Some(id.start), &callee, depth + 1)
                };
                if named_callee.is_none()
                    && let Some((s, e, method)) = on
                {
                    // `x.m(...)`: the method `m` of the class `x` is, by what it returns.
                    let class = self.value_type(scope, id, s, e, depth + 1)?;
                    let file = self.file_of(class.file.as_deref()?)?;
                    let def = self.method_def(file, &class.qual, &method)?;
                    return self.call_type(scope, def, awaited, depth + 1);
                }
                match named_callee? {
                    Named::Class(c) => Some(c),
                    // A def of the repo: by its annotation, else by what it returns.
                    Named::Def(file, start) => {
                        self.call_type(scope, FixtureId { file, start }, awaited, depth + 1)
                    }
                }
            }
            "attribute" => {
                let object = n.child_by_field_name("object")?;
                let attr = p.src(n.child_by_field_name("attribute")?).to_string();
                let (s, e) = (object.start_byte(), object.end_byte());
                let class = self.value_type(scope, id, s, e, depth + 1)?;
                let file = self.file_of(class.file.as_deref()?)?;
                self.attribute_type(scope, file, &class.qual, &attr, depth + 1)
            }
            "identifier" => {
                let name = p.src(n).to_string();
                let def = self.def_of(id)?;
                let body = def.child_by_field_name("body")?;
                let p = self.parsed[id.file].as_ref()?;
                let is_param = def.child_by_field_name("parameters").is_some_and(|ps| {
                    named(ps)
                        .iter()
                        .any(|x| x.kind() == "identifier" && p.src(*x) == name)
                });
                match (bindings_of(p, body).get(&name).map(Vec::as_slice), is_param) {
                    (None, true) if self.is_fixture(id) => {
                        self.scoped = true;
                        let fixture = self.fixture_in(scope, &name, Some(id))?;
                        self.type_at(scope, fixture, depth + 1)
                    }
                    (Some([Binding::Value(s, e)]), false) => {
                        self.value_type(scope, id, *s, *e, depth + 1)
                    }
                    (Some([Binding::Other]), false) if self.contextmanager => {
                        self.managed_type(scope, id, &name, depth + 1)
                    }
                    _ => None,
                }
            }
            _ => None,
        }
    }

    /// The class of a name a def binds once, by `with f(...) as name`, where `f` is a def of the repo
    /// decorated by `contextlib.contextmanager` with no return annotation: the one class every value
    /// its generator yields is, as a generator fixture's (`contextmanager` module).
    fn managed_type(
        &mut self,
        scope: usize,
        id: FixtureId,
        name: &str,
        depth: u32,
    ) -> Option<ClassRef> {
        let p = self.parsed[id.file].as_ref()?;
        let body = self.def_of(id)?.child_by_field_name("body")?;
        let call = own_nodes(body).into_iter().find_map(|n| {
            if n.kind() != "with_item" {
                return None;
            }
            let value = n.child_by_field_name("value")?;
            let alias = value.child_by_field_name("alias")?;
            let target = named(alias).into_iter().next()?;
            (value.kind() == "as_pattern"
                && target.kind() == "identifier"
                && p.src(target) == name
                && !n
                    .parent()?
                    .parent()
                    .is_some_and(|w| p.src(w).starts_with("async")))
            .then(|| named(value).into_iter().next())
            .flatten()
            .filter(|c| c.kind() == "call")
        })?;
        let callee = dotted(p, call.child_by_field_name("function")?)?;
        let Named::Def(file, start) = self.resolve(id.file, Some(id.start), &callee, depth)? else {
            return None;
        };
        let manager = FixtureId { file, start };
        let def = self.def_of(manager)?;
        let p = self.parsed[file].as_ref()?;
        if def.child_by_field_name("return_type").is_some()
            || is_async(p, def)
            || !is_context_manager(p, def)
        {
            return None;
        }
        let body = def.child_by_field_name("body")?;
        if !yields(body) {
            return None;
        }
        let values = values_of(body)?;
        self.syntax_type(scope, manager, &values, depth)
    }

    /// The class of what a call of a def gives, awaited or not.
    fn call_type(
        &mut self,
        scope: usize,
        def: FixtureId,
        awaited: bool,
        depth: u32,
    ) -> Option<ClassRef> {
        let node = self.def_of(def)?;
        let p = self.parsed[def.file].as_ref()?;
        if yields(node.child_by_field_name("body")?) || is_async(p, node) != awaited {
            return None;
        }
        self.type_at(scope, def, depth)
    }

    /// Whether a def is a fixture, decorated by a `fixture`.
    fn is_fixture(&self, id: FixtureId) -> bool {
        let (Some(def), Some(p)) = (self.def_of(id), self.parsed[id.file].as_ref()) else {
            return false;
        };
        def.parent()
            .and_then(definition_parts)
            .is_some_and(|ds| ds.iter().any(|d| fixture_decorator(p, *d).is_some()))
    }

    /// The class of a dotted name written at the top of `file`.
    fn class_node(&self, file: usize, qual: &str) -> Option<Node<'_>> {
        let p = self.parsed[file].as_ref()?;
        let mut block = p.tree.root_node();
        let mut class = None;
        for part in qual.split('.') {
            let c = named(block)
                .into_iter()
                .filter_map(definition)
                .map(|(d, _)| d)
                .find(|d| {
                    d.kind() == "class_definition"
                        && d.child_by_field_name("name").map(|n| p.src(n)) == Some(part)
                })?;
            block = c.child_by_field_name("body")?;
            class = Some(c);
        }
        class
    }

    /// The def of a method a class written at the top of `file` defines in its own body.
    fn method_def(&self, file: usize, qual: &str, method: &str) -> Option<FixtureId> {
        let p = self.parsed[file].as_ref()?;
        let block = self.class_node(file, qual)?.child_by_field_name("body")?;
        named(block)
            .into_iter()
            .filter_map(definition)
            .map(|(d, _)| d)
            .find(|d| {
                d.kind() == "function_definition"
                    && d.child_by_field_name("name").map(|n| p.src(n)) == Some(method)
            })
            .map(|d| FixtureId {
                file,
                start: d.start_byte(),
            })
    }

    /// The class an attribute of the instances of a class written at the top of `file` holds: a
    /// property's, by its annotation or what it returns; else the one value its methods assign
    /// `self.<attr>`; else its annotation in the class body.
    fn attribute_type(
        &mut self,
        scope: usize,
        file: usize,
        qual: &str,
        attr: &str,
        depth: u32,
    ) -> Option<ClassRef> {
        if depth > MAX_DEPTH {
            return None;
        }
        let p = self.parsed[file].as_ref()?;
        let block = self.class_node(file, qual)?.child_by_field_name("body")?;
        let mut assigned: Vec<(usize, usize, usize)> = Vec::new();
        let mut annotation: Option<String> = None;
        for stmt in named(block) {
            if let Some((def, decorators)) = definition(stmt) {
                if def.kind() != "function_definition" {
                    continue;
                }
                let name = def.child_by_field_name("name").map(|n| p.src(n));
                let property = decorators.iter().any(|d| {
                    let t = p.src(*d).trim_start_matches('@').trim();
                    t == "property" || t.ends_with("cached_property")
                });
                if property && name == Some(attr) {
                    let id = FixtureId {
                        file,
                        start: def.start_byte(),
                    };
                    return self.call_type(scope, id, false, depth + 1);
                }
                let Some(body) = def.child_by_field_name("body") else {
                    continue;
                };
                for a in own_nodes(body) {
                    if a.kind() != "assignment" {
                        continue;
                    }
                    let Some(left) = a
                        .child_by_field_name("left")
                        .filter(|l| l.kind() == "attribute")
                    else {
                        continue;
                    };
                    let target = (
                        left.child_by_field_name("object").map(|o| p.src(o)),
                        left.child_by_field_name("attribute").map(|o| p.src(o)),
                    );
                    if target == (Some("self"), Some(attr))
                        && let Some(right) = a.child_by_field_name("right")
                    {
                        assigned.push((def.start_byte(), right.start_byte(), right.end_byte()));
                    }
                }
            } else if stmt.kind() == "expression_statement"
                && let Some(a) = named(stmt).into_iter().next()
                && a.kind() == "assignment"
                && a.child_by_field_name("left").map(|l| p.src(l)) == Some(attr)
                && let Some(t) = a.child_by_field_name("type")
            {
                annotation = Some(p.src(t).to_string());
            }
        }
        if let [(start, s, e)] = assigned[..] {
            return self.value_type(scope, FixtureId { file, start }, s, e, depth + 1);
        }
        let text = annotation?;
        self.annotated(file, None, &text, depth + 1)
    }

    fn def_at(&self, file: usize, start: usize) -> Option<Node<'_>> {
        self.def_of(FixtureId { file, start })
    }

    /// The class an annotation's text names, written in `file`, inside the def at `scope` when given.
    fn annotated(
        &mut self,
        file: usize,
        scope: Option<usize>,
        text: &str,
        depth: u32,
    ) -> Option<ClassRef> {
        let (base, args) = annotation_parts(text)?;
        if !args.is_empty() {
            return None;
        }
        match self.resolve(file, scope, &base, depth + 1)? {
            Named::Class(c) => Some(c),
            Named::Def(..) => None,
        }
    }

    /// What a dotted name written in `file` names, inside the def at `scope` when given: a class or a
    /// def of the repo, or a class of an installed module (only a name an annotation writes is taken
    /// for an installed class, as a call of it may be a function).
    fn resolve(
        &mut self,
        file: usize,
        scope: Option<usize>,
        name: &str,
        depth: u32,
    ) -> Option<Named> {
        if depth > MAX_DEPTH {
            return None;
        }
        self.parse(file);
        let (head, rest) = match name.split_once('.') {
            Some((h, r)) => (h, Some(r)),
            None => (name, None),
        };
        // The imports of the def's own body, then of the module.
        let mut imports: HashMap<String, Import> = HashMap::new();
        if let Some(start) = scope
            && let Some(def) = self.def_at(file, start)
            && let Some(body) = def.child_by_field_name("body")
        {
            let p = self.parsed[file].as_ref()?;
            imports_of(p, body, &mut imports);
        }
        // A def or class written at the top of the file, unless the body imports the name.
        if !imports.contains_key(head) {
            let p = self.parsed[file].as_ref()?;
            for stmt in named(p.tree.root_node()) {
                let Some((def, _)) = definition(stmt) else {
                    continue;
                };
                if def.child_by_field_name("name").map(|n| p.src(n)) != Some(head) {
                    continue;
                }
                if def.kind() == "function_definition" {
                    return rest.is_none().then_some(Named::Def(file, def.start_byte()));
                }
                // A class, or a class nested in it.
                let mut at = def;
                for part in rest.into_iter().flat_map(|r| r.split('.')) {
                    let body = at.child_by_field_name("body")?;
                    at = named(body)
                        .into_iter()
                        .filter_map(definition)
                        .map(|(d, _)| d)
                        .find(|d| {
                            d.kind() == "class_definition"
                                && d.child_by_field_name("name").map(|n| p.src(n)) == Some(part)
                        })?;
                }
                return Some(Named::Class(ClassRef {
                    file: Some(p.rel.clone()),
                    module: String::new(),
                    qual: name.to_string(),
                }));
            }
        }
        if !imports.contains_key(head) {
            imports_of(
                self.parsed[file].as_ref()?,
                self.parsed[file].as_ref()?.tree.root_node(),
                &mut imports,
            );
        }
        let rel = self.files[file].0.clone();
        let (module, name_in) = match imports.get(head)? {
            Import::Name { module, name } => (
                module.clone(),
                match rest {
                    Some(r) => format!("{name}.{r}"),
                    None => name.clone(),
                },
            ),
            Import::Module { module, alias } => {
                let rest = rest?;
                if *alias {
                    (module.clone(), rest.to_string())
                } else {
                    // `import a.b` binds `a`: the longest module the dotted name starts with.
                    let full = name.to_string();
                    let mut parts: Vec<&str> = full.split('.').collect();
                    let mut qual = Vec::new();
                    while parts.len() > 1 {
                        qual.insert(0, parts.pop().expect("a part"));
                        let m = parts.join(".");
                        if self.module_file(&m, &rel).is_some() || m == *module {
                            break;
                        }
                    }
                    (parts.join("."), qual.join("."))
                }
            }
        };
        if name_in.is_empty() {
            return None;
        }
        match self.module_file(&module, &rel) {
            Some(f) if f != file => self.resolve(f, None, &name_in, depth + 1),
            Some(_) => None,
            None => {
                if NO_CLASS_MODULES.contains(&module.as_str()) || module.starts_with('.') {
                    return None;
                }
                // An installed module's name: a class only as an annotation's, the caller's check.
                let last = name_in.rsplit('.').next().unwrap_or("");
                last.starts_with(|c: char| c.is_ascii_uppercase())
                    .then_some({
                        Named::Class(ClassRef {
                            file: None,
                            module,
                            qual: name_in,
                        })
                    })
            }
        }
    }

    /// The def a field of a fixture's value holds, `p.send(...)` in a test whose `p` the fixture
    /// fills (field_def), when one in every scope its def is run from.
    pub fn field_def(&mut self, request: &Request, field: &str) -> Option<(String, String, u32)> {
        let fixtures: HashSet<Option<FixtureId>> =
            request.fixtures.iter().map(|(_, f)| *f).collect();
        let mut held: Option<(String, String, u32)> = None;
        for fixture in fixtures {
            let def = self.def_in_field(fixture?, field)?;
            if held.as_ref().is_some_and(|h| *h != def) {
                return None;
            }
            held = Some(def);
        }
        held
    }

    /// The def a field of every value of a fixture holds, where each value constructs a class the
    /// fixture binds once to `collections.namedtuple("Name", fields)` with its fields written as
    /// strings: an instance's field is the argument given at the field's place or by its name. The
    /// argument must be a def nested in the fixture and bound once there, or a lambda: the edge goes
    /// to the fixture, the named symbol around it. As (file, name, line).
    fn def_in_field(&mut self, id: FixtureId, field: &str) -> Option<(String, String, u32)> {
        let def = self.def_of(id)?;
        let p = self.parsed[id.file].as_ref()?;
        let body = def.child_by_field_name("body")?;
        let own = def.child_by_field_name("name")?;
        let found = (
            p.rel.clone(),
            p.src(own).to_string(),
            own.start_position().row as u32 + 1,
        );
        let bindings = bindings_of(p, body);
        let mut imports: HashMap<String, Import> = HashMap::new();
        imports_of(p, p.tree.root_node(), &mut imports);
        let from_collections = |name: &str| match imports.get(name) {
            Some(Import::Name { module, name }) => module == "collections" && name == "namedtuple",
            Some(Import::Module { module, alias }) => module == "collections" && !alias,
            None => false,
        };
        for (start, end) in values_of(body)? {
            let mut value = p.tree.root_node().descendant_for_byte_range(start, end)?;
            while value.kind() == "parenthesized_expression" {
                value = named(value).into_iter().next()?;
            }
            let class = value.child_by_field_name("function")?;
            if value.kind() != "call" || class.kind() != "identifier" {
                return None;
            }
            let [Binding::Value(s, e)] = bindings.get(p.src(class))?.as_slice() else {
                return None;
            };
            let made = p.tree.root_node().descendant_for_byte_range(*s, *e)?;
            let maker = dotted(p, made.child_by_field_name("function")?)?;
            let maker_head = maker.split('.').next().unwrap_or(&maker);
            if made.kind() != "call"
                || !matches!(maker.as_str(), "namedtuple" | "collections.namedtuple")
                || !from_collections(maker_head)
                || bindings.contains_key(maker_head)
            {
                return None;
            }
            let written = named(made.child_by_field_name("arguments")?);
            let fields: Vec<String> = match written.get(1).map(|f| (f.kind(), *f)) {
                Some(("string", f)) => string_value(p, f)?
                    .split(|c: char| c == ',' || c.is_whitespace())
                    .filter(|x| !x.is_empty())
                    .map(str::to_string)
                    .collect(),
                Some(("tuple" | "list", f)) => named(f)
                    .into_iter()
                    .map(|x| (x.kind() == "string").then(|| string_value(p, x)).flatten())
                    .collect::<Option<_>>()?,
                _ => return None,
            };
            let at = fields.iter().position(|f| f == field)?;
            let mut positional = Vec::new();
            let mut given = None;
            for a in named(value.child_by_field_name("arguments")?) {
                match a.kind() {
                    "list_splat" | "dictionary_splat" => return None,
                    "keyword_argument" => {
                        if a.child_by_field_name("name")
                            .is_some_and(|n| p.src(n) == field)
                        {
                            given = a.child_by_field_name("value");
                        }
                    }
                    "comment" => {}
                    _ => positional.push(a),
                }
            }
            let given = match given {
                Some(g) => g,
                None => *positional.get(at)?,
            };
            // Bound once, by an undecorated def, and by no `nonlocal` def nested in it.
            let nested = given.kind() == "identifier"
                && matches!(
                    bindings.get(p.src(given)).map(Vec::as_slice),
                    Some([Binding::Def(at)]) if self
                        .def_at(id.file, *at)
                        .and_then(|d| d.parent())
                        .is_some_and(|d| d.kind() != "decorated_definition")
                )
                && !declared_nonlocal(p, body, p.src(given));
            if given.kind() != "lambda" && !nested {
                return None;
            }
        }
        Some(found)
    }

    /// The def every value of a fixture is, when one: a def of the repo the fixture returns by name,
    /// or the fixture itself when it returns a lambda or a def nested in it. As (file, name, line).
    fn def_returned(&mut self, id: FixtureId) -> Option<(String, String, u32)> {
        self.def_given(id, true, 0)
    }

    /// The def every value a def gives is, as [`def_returned`](Self::def_returned) reads it: a
    /// fixture's values are what it returns or yields; any other def's are what it returns, and it
    /// gives none when it is async, a generator or decorated, as a call of it then runs other code
    /// or gives no def, as it does when it may run off its end. A value that calls a def of the repo by name, `prepare_url(httpbin)`, is
    /// the one def that def gives: a lambda or a def nested in it counts as it.
    fn def_given(
        &mut self,
        id: FixtureId,
        fixture: bool,
        depth: u32,
    ) -> Option<(String, String, u32)> {
        if depth > MAX_DEPTH {
            return None;
        }
        let def = self.def_of(id)?;
        let p = self.parsed[id.file].as_ref()?;
        if !fixture
            && (is_async(p, def)
                || def
                    .parent()
                    .is_some_and(|d| d.kind() == "decorated_definition"))
        {
            return None;
        }
        let body = def.child_by_field_name("body")?;
        let own_name = p.src(def.child_by_field_name("name")?).to_string();
        let own_line = def.child_by_field_name("name")?.start_position().row as u32 + 1;
        let nested: HashSet<String> = named(body)
            .into_iter()
            .filter_map(definition)
            .filter(|(d, _)| d.kind() == "function_definition")
            .filter_map(|(d, _)| d.child_by_field_name("name").map(|n| p.src(n).to_string()))
            .collect();
        let mut values = Vec::new();
        let mut yields = false;
        let mut returns = Vec::new();
        for n in own_nodes(body) {
            match n.kind() {
                "yield" => {
                    yields = true;
                    values.push(named(n).into_iter().next()?);
                }
                "return_statement" => returns.push(named(n).into_iter().next()?),
                _ => {}
            }
        }
        // A def that may run off its end gives None there.
        if !fixture
            && (yields
                || named(body)
                    .last()
                    .is_none_or(|last| last.kind() != "return_statement"))
        {
            return None;
        }
        if !yields {
            values = returns;
        }
        if values.is_empty() {
            return None;
        }
        let mut held: Option<(String, String, u32)> = None;
        let mut names = Vec::new();
        let mut called = Vec::new();
        for v in values {
            let found = match v.kind() {
                "lambda" => Some((p.rel.clone(), own_name.clone(), own_line)),
                "identifier" if nested.contains(p.src(v)) => {
                    Some((p.rel.clone(), own_name.clone(), own_line))
                }
                "identifier" if !binds(p, def, p.src(v)) => {
                    names.push(p.src(v).to_string());
                    continue;
                }
                "call" => {
                    let callee = dotted(p, v.child_by_field_name("function")?)?;
                    let head = callee.split('.').next().unwrap_or(&callee);
                    if binds(p, def, head) {
                        return None;
                    }
                    called.push(callee);
                    continue;
                }
                _ => None,
            }?;
            if held.as_ref().is_some_and(|h| *h != found) {
                return None;
            }
            held = Some(found);
        }
        for name in names {
            let Named::Def(file, start) = self.resolve(id.file, Some(id.start), &name, 0)? else {
                return None;
            };
            let d = self.def_at(file, start)?;
            let n = d.child_by_field_name("name")?;
            let found = (
                self.files[file].0.clone(),
                self.parsed[file].as_ref()?.src(n).to_string(),
                n.start_position().row as u32 + 1,
            );
            if held.as_ref().is_some_and(|h| *h != found) {
                return None;
            }
            held = Some(found);
        }
        for callee in called {
            let Named::Def(file, start) = self.resolve(id.file, Some(id.start), &callee, depth)?
            else {
                return None;
            };
            let found = self.def_given(FixtureId { file, start }, false, depth + 1)?;
            if held.as_ref().is_some_and(|h| *h != found) {
                return None;
            }
            held = Some(found);
        }
        held
    }
}

/// A def with no annotation there that returns one of its parameters every time, so that a call of it
/// is of its argument's type: the bytes where the parameter's name and the parameter list end.
#[derive(Debug, PartialEq)]
pub struct PassThrough {
    name_end: usize,
    parameters_end: usize,
}

/// The defs of a file, at any depth, that return one parameter, written as a plain name and bound
/// nowhere else, at every `return`.
fn pass_throughs(p: &Parsed) -> Vec<PassThrough> {
    let mut out = Vec::new();
    let mut stack = vec![p.tree.root_node()];
    while let Some(n) = stack.pop() {
        stack.extend(named(n));
        if n.kind() != "function_definition" || n.child_by_field_name("return_type").is_some() {
            continue;
        }
        let (Some(parameters), Some(body)) = (
            n.child_by_field_name("parameters"),
            n.child_by_field_name("body"),
        ) else {
            continue;
        };
        let mut returned: Vec<Option<&str>> = Vec::new();
        for s in own_nodes(body) {
            match s.kind() {
                "yield" => returned.push(None),
                "return_statement" => returned.push(
                    named(s)
                        .into_iter()
                        .next()
                        .filter(|v| v.kind() == "identifier")
                        .map(|v| p.src(v)),
                ),
                _ => {}
            }
        }
        let Some(Some(name)) = returned.first().copied() else {
            continue;
        };
        if returned.iter().any(|r| *r != Some(name)) || rebinds(p, body, name) {
            continue;
        }
        let method = n
            .parent()
            .map(|b| {
                if b.kind() == "decorated_definition" {
                    b.parent()
                } else {
                    Some(b)
                }
            })
            .and_then(|b| b?.parent())
            .is_some_and(|c| c.kind() == "class_definition");
        // A method's first parameter is its instance, whose type Pyrefly knows.
        let parameter = named(parameters)
            .into_iter()
            .skip(usize::from(method))
            .find(|x| x.kind() == "identifier" && p.src(*x) == name);
        if let Some(x) = parameter {
            out.push(PassThrough {
                name_end: x.end_byte(),
                parameters_end: parameters.end_byte(),
            });
        }
    }
    out
}

/// A file's text with each typed request annotated by its class in place, each pass-through's parameter
/// and return by one type variable, and one import per module of those classes appended at its end: the overlay Pyrefly checks the second time. With the
/// UTF-16 insertions, `(position, length)`, that shift the positions after them on their line.
pub fn overlay(
    text: &str,
    typed: &[(usize, &ClassRef, Option<&str>)],
    passing: &[PassThrough],
) -> (String, Vec<(u32, u32)>) {
    let mut modules: Vec<String> = Vec::new();
    let mut inserts: Vec<(usize, String)> = Vec::new();
    for (name_end, class, module) in typed {
        let annotation = match module {
            None => class.qual.clone(),
            Some(m) => {
                let k = match modules.iter().position(|x| x == m) {
                    Some(k) => k,
                    None => {
                        modules.push(m.to_string());
                        modules.len() - 1
                    }
                };
                format!("{OVERLAY_ALIAS}{k}.{}", class.qual)
            }
        };
        inserts.push((*name_end, format!(": \"{annotation}\"")));
    }
    for p in passing {
        inserts.push((p.name_end, format!(": \"{OVERLAY_VALUE}\"")));
        inserts.push((p.parameters_end, format!(" -> \"{OVERLAY_VALUE}\"")));
    }
    inserts.sort_by_key(|(at, _)| *at);
    inserts.dedup_by_key(|(at, _)| *at);
    let mut out = String::with_capacity(text.len() + 64 * inserts.len());
    let mut shifts = Vec::new();
    let mut from = 0;
    let mut units = 0u32;
    for (at, insert) in &inserts {
        out.push_str(&text[from..*at]);
        units += text[from..*at].encode_utf16().count() as u32;
        shifts.push((units, insert.len() as u32));
        out.push_str(insert);
        from = *at;
    }
    out.push_str(&text[from..]);
    if !modules.is_empty() || !passing.is_empty() {
        if !out.ends_with('\n') {
            out.push('\n');
        }
        if !passing.is_empty() {
            out.push_str(&format!(
                "import typing as {OVERLAY_ALIAS}  # code-graph overlay\n{OVERLAY_VALUE} = {OVERLAY_ALIAS}.TypeVar(\"{OVERLAY_VALUE}\")\n"
            ));
        }
        for (k, m) in modules.iter().enumerate() {
            out.push_str(&format!(
                "import {m} as {OVERLAY_ALIAS}{k}  # code-graph fixture overlay\n"
            ));
        }
    }
    (out, shifts)
}

/// A position of the original text in the overlay: past every insertion made at or before it.
pub fn shifted(pos: u32, shifts: &[(u32, u32)]) -> u32 {
    pos + shifts
        .iter()
        .filter(|(at, _)| *at <= pos)
        .map(|(_, len)| len)
        .sum::<u32>()
}

/// Answers again the calls on and of fixture parameters that Pyrefly's first answers leave
/// unresolved: a called fixture by the def it returns; a call on a typed parameter by Pyrefly's
/// answer on the overlay (`again` runs Pyrefly on the files given), else by the class's method.
/// Any other call the first answers leave unresolved takes the second run's answer too, as a value a
/// typed parameter or a pass-through gives is typed there. Gives the second run, when one is made.
pub fn answer_fixtures(
    input: &ToolInput,
    report: &dyn PythonTypes,
    constructions: &Constructions,
    again: RunAgain,
    answers: &mut [ToolAnswer],
    contextmanager: bool,
) -> Option<Overlaid> {
    let unresolved = |a: &ToolAnswer| matches!(a, ToolAnswer::Unresolved { .. });
    let mut call_at: HashMap<(&str, u32), Vec<usize>> = HashMap::new();
    for (i, c) in input.calls.iter().enumerate() {
        call_at.entry((c.path.as_str(), c.pos)).or_default().push(i);
    }
    let find_call = |file: &str, u: &Use| -> Option<usize> {
        call_at
            .get(&(file, u.pos))?
            .iter()
            .copied()
            .find(|i| input.calls[*i].name == u.name)
    };
    // The node of the named symbol a def counts for, by its file, name and line.
    let node_of = |(file, name, line): &(String, String, u32)| -> Option<usize> {
        let fit: Vec<(usize, u32)> = input
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| {
                n.path == *file && n.name == *name && n.start <= *line && n.end >= *line
            })
            .map(|(i, n)| (i, n.end - n.start))
            .collect();
        let size = fit.iter().map(|(_, s)| *s).min();
        let smallest: Vec<usize> = fit
            .iter()
            .filter(|(_, s)| Some(*s) == size)
            .map(|(i, _)| *i)
            .collect();
        match smallest[..] {
            [node] => Some(node),
            _ => None,
        }
    };
    let mut fixtures =
        Fixtures::new(&input.files, input.read, Some(report)).with_contextmanager(contextmanager);
    let requests = fixtures.requests();
    // Per file, the typed requests the overlay annotates; per call, the use and the class.
    let mut typed: HashMap<String, Vec<(usize, ClassRef)>> = HashMap::new();
    let mut asked: Vec<(usize, bool, String, ClassRef)> = Vec::new();
    for r in &requests {
        let open: Vec<(usize, &Use)> = r
            .uses
            .iter()
            .filter_map(|u| Some((find_call(&r.file, u)?, u)))
            .filter(|(i, _)| unresolved(&answers[*i]))
            .collect();
        if open.is_empty() {
            continue;
        }
        if open.iter().any(|(_, u)| u.called)
            && let Some(node) = fixtures.called_def(r).and_then(|d| node_of(&d))
        {
            for (i, u) in &open {
                if u.called {
                    answers[*i] = ToolAnswer::Resolved {
                        nodes: vec![node],
                        may: Vec::new(),
                    };
                }
            }
        }
        // `p.send(...)` of a field that holds a def: the def.
        for (i, u) in &open {
            if u.direct
                && let Some(node) = fixtures.field_def(r, &u.name).and_then(|d| node_of(&d))
            {
                answers[*i] = ToolAnswer::Resolved {
                    nodes: vec![node],
                    may: Vec::new(),
                };
            }
        }
        let open: Vec<(usize, &Use)> = open
            .into_iter()
            .filter(|(i, _)| unresolved(&answers[*i]))
            .collect();
        let Some(class) = fixtures.type_of(r) else {
            continue;
        };
        typed
            .entry(r.file.clone())
            .or_default()
            .push((r.name_end, class.clone()));
        for (i, u) in open {
            if !u.called {
                asked.push((i, u.direct, u.name.clone(), class.clone()));
            }
        }
    }
    let mut passing: HashMap<String, Vec<PassThrough>> = HashMap::new();
    for file in 0..input.files.len() {
        if !fixtures.parse(file) {
            continue;
        }
        let found = pass_throughs(fixtures.parsed[file].as_ref().expect("parsed"));
        if !found.is_empty() {
            passing.insert(input.files[file].0.clone(), found);
        }
    }
    if asked.is_empty() && passing.is_empty() {
        return None;
    }
    // The second run, on the overlay.
    let mut files = input.files.clone();
    let mut shifts: HashMap<String, Vec<(u32, u32)>> = HashMap::new();
    for (rel, text) in files.iter_mut() {
        let requests = typed.get(rel.as_str()).map_or(&[][..], Vec::as_slice);
        let passing = passing.get(rel.as_str()).map_or(&[][..], Vec::as_slice);
        if requests.is_empty() && passing.is_empty() {
            continue;
        }
        let with_modules: Vec<(usize, &ClassRef, Option<String>)> = requests
            .iter()
            .map(|(at, c)| {
                let module = match &c.file {
                    Some(f) if f == rel => None,
                    Some(f) => Some(
                        report
                            .module_name(f)
                            .map_or_else(|| module_name_of(f), str::to_string),
                    ),
                    None => Some(c.module.clone()),
                };
                (*at, c, module)
            })
            .collect();
        let refs: Vec<(usize, &ClassRef, Option<&str>)> = with_modules
            .iter()
            .map(|(a, c, m)| (*a, *c, m.as_deref()))
            .collect();
        let (new_text, s) = overlay(text, &refs, passing);
        *text = new_text;
        shifts.insert(rel.clone(), s);
    }
    let second = again(&files).ok();
    if let Some(second) = &second {
        // Every other call the first run left unresolved.
        let on_parameter: HashSet<usize> = asked.iter().map(|(i, ..)| *i).collect();
        let others = input
            .calls
            .iter()
            .enumerate()
            .filter(|(i, _)| !on_parameter.contains(i) && unresolved(&answers[*i]));
        let wanted: Vec<usize> = asked
            .iter()
            .map(|(i, ..)| *i)
            .chain(others.map(|(i, _)| i))
            .collect();
        let calls: Vec<_> = wanted
            .iter()
            .map(|i| {
                let mut c = input.calls[*i].clone();
                if let Some(s) = shifts.get(&c.path) {
                    c.pos = shifted(c.pos, s);
                }
                c
            })
            .collect();
        let again_answers = second.answer_calls(&input.nodes, &calls, &files, constructions);
        for (i, a) in wanted.iter().zip(again_answers) {
            if matches!(a, ToolAnswer::Resolved { .. } | ToolAnswer::External { .. }) {
                answers[*i] = a;
            }
        }
    }
    // A direct call on the parameter still unresolved: the class's method in the graph.
    for (i, direct, name, class) in &asked {
        if !*direct || !unresolved(&answers[*i]) {
            continue;
        }
        let Some(file) = &class.file else {
            continue;
        };
        let last = class.qual.rsplit('.').next().unwrap_or(&class.qual);
        if let Some(node) = report.method_node(&input.nodes, file, last, name) {
            answers[*i] = ToolAnswer::Resolved {
                nodes: vec![node],
                may: Vec::new(),
            };
        }
    }
    second.map(|report| Overlaid { report, shifts })
}

/// A repo file's module name by its path, for a file Pyrefly's report does not name.
fn module_name_of(rel: &str) -> String {
    let rel = rel.strip_suffix(".py").unwrap_or(rel);
    let rel = rel.strip_suffix("/__init__").unwrap_or(rel);
    rel.replace('/', ".")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(files: &[(&str, &str)]) -> Vec<(String, String)> {
        files
            .iter()
            .map(|(a, b)| (a.to_string(), b.to_string()))
            .collect()
    }

    fn no_read(_: &str) -> Option<String> {
        None
    }

    /// Each request's parameter, with its fixture's def name and type's name.
    fn found(files: &[(&str, &str)]) -> Vec<(String, String, Option<String>, Option<String>)> {
        found_with(files, false)
    }

    fn found_with(
        files: &[(&str, &str)],
        contextmanager: bool,
    ) -> Vec<(String, String, Option<String>, Option<String>)> {
        let files = repo(files);
        let mut f = Fixtures::new(&files, &no_read, None).with_contextmanager(contextmanager);
        let requests = f.requests();
        requests
            .iter()
            .map(|r| {
                let fixture = r.fixtures[0].1.map(|id| {
                    let d = f.def_of(id).expect("def");
                    let name = d.child_by_field_name("name").expect("name");
                    format!(
                        "{}:{}",
                        f.files[id.file].0,
                        f.parsed[id.file].as_ref().expect("parsed").src(name)
                    )
                });
                let ty = f.type_of(r).map(|c| c.qual);
                (r.file.clone(), r.param.clone(), fixture, ty)
            })
            .collect()
    }

    fn one(
        rows: &[(String, String, Option<String>, Option<String>)],
        file: &str,
        param: &str,
    ) -> (Option<String>, Option<String>) {
        let r = rows
            .iter()
            .find(|r| r.0 == file && r.1 == param)
            .unwrap_or_else(|| panic!("no request {file} {param}: {rows:?}"));
        (r.2.clone(), r.3.clone())
    }

    const APP: &str = "class App:\n    def route(self):\n        pass\n\nclass Other:\n    pass\n";

    /// datasette's form: `with make_ds() as ds: yield ds` gives the `Datasette` the generator of
    /// `make_ds` yields, as `contextlib.contextmanager` makes `__enter__` return it.
    const MANAGED: &str = "import contextlib\nfrom contextlib import contextmanager\nimport pytest\n\nclass Datasette:\n    pass\n\n@contextlib.contextmanager\ndef make_ds():\n    ds = Datasette()\n    try:\n        yield ds\n    finally:\n        pass\n\n@contextmanager\ndef make_two(flag):\n    if flag:\n        yield Datasette()\n    else:\n        yield App()\n\ndef not_managed():\n    yield Datasette()\n\n@pytest.fixture\ndef ds():\n    with make_ds() as ds:\n        yield ds\n\n@pytest.fixture\ndef two():\n    with make_two(1) as d:\n        yield d\n\n@pytest.fixture\ndef plain():\n    with not_managed() as d:\n        yield d\n\ndef test_a(ds, two, plain):\n    ds.get()\n    two.get()\n    plain.get()\n";

    #[test]
    fn a_name_a_context_manager_binds_takes_the_class_its_generator_yields() {
        let files = [("tests/conftest.py", APP), ("tests/test_a.py", MANAGED)];
        let on = found_with(&files, true);
        let (_, ty) = one(&on, "tests/test_a.py", "ds");
        assert_eq!(ty.as_deref(), Some("Datasette"));
        // Two classes yielded, or a generator no `contextmanager` decorates: no class.
        assert_eq!(one(&on, "tests/test_a.py", "two").1, None);
        assert_eq!(one(&on, "tests/test_a.py", "plain").1, None);
        // The module off: the name has no class from the syntax.
        assert_eq!(
            one(&found_with(&files, false), "tests/test_a.py", "ds").1,
            None
        );
    }

    #[test]
    fn a_conftest_fixture_is_found_and_typed_by_its_annotation() {
        let rows = found(&[
            ("shop/app.py", APP),
            (
                "tests/conftest.py",
                "import pytest\nfrom shop.app import App\n\n@pytest.fixture\ndef app() -> App:\n    return make()\n",
            ),
            ("tests/test_a.py", "def test_x(app):\n    app.route()\n"),
        ]);
        assert_eq!(
            one(&rows, "tests/test_a.py", "app"),
            (Some("tests/conftest.py:app".into()), Some("App".into()))
        );
    }

    #[test]
    fn the_class_shadows_the_module_and_the_module_shadows_the_conftest() {
        let rows = found(&[
            ("shop/app.py", APP),
            (
                "tests/conftest.py",
                "import pytest\nfrom shop.app import Other\n@pytest.fixture\ndef app():\n    return Other()\n",
            ),
            (
                "tests/test_a.py",
                "import pytest\nfrom shop.app import App\n@pytest.fixture\ndef app():\n    return App()\n\ndef test_m(app):\n    pass\n\nclass TestK:\n    @pytest.fixture\n    def app(self):\n        return 1\n    def test_k(self, app):\n        pass\n",
            ),
            ("tests/test_b.py", "def test_c(app):\n    pass\n"),
        ]);
        assert_eq!(one(&rows, "tests/test_a.py", "app").1, Some("App".into()));
        assert_eq!(one(&rows, "tests/test_b.py", "app").1, Some("Other".into()));
        let class = rows
            .iter()
            .find(|r| r.1 == "app" && r.0 == "tests/test_a.py" && r.3.is_none());
        assert!(class.is_some(), "{rows:?}");
    }

    #[test]
    fn the_nearest_conftest_shadows_an_outer_one() {
        let rows = found(&[
            ("shop/app.py", APP),
            (
                "conftest.py",
                "import pytest\nfrom shop.app import Other\n@pytest.fixture\ndef app():\n    return Other()\n",
            ),
            (
                "tests/sub/conftest.py",
                "import pytest\nfrom shop.app import App\n@pytest.fixture\ndef app():\n    yield App()\n",
            ),
            ("tests/sub/test_a.py", "def test_x(app):\n    pass\n"),
            ("tests/test_b.py", "def test_y(app):\n    pass\n"),
        ]);
        assert_eq!(
            one(&rows, "tests/sub/test_a.py", "app").1,
            Some("App".into())
        );
        assert_eq!(one(&rows, "tests/test_b.py", "app").1, Some("Other".into()));
    }

    #[test]
    fn a_plugin_fixture_is_found_last_and_a_fixture_asking_its_own_name_gets_the_next() {
        let rows = found(&[
            ("shop/app.py", APP),
            (
                "shop/plugin.py",
                "import pytest\nfrom shop.app import App\n@pytest.fixture\ndef app():\n    return App()\n",
            ),
            (
                "tests/conftest.py",
                "import pytest\npytest_plugins = ['shop.plugin']\n@pytest.fixture\ndef app(app):\n    return app\n",
            ),
            ("tests/test_a.py", "def test_x(app):\n    pass\n"),
        ]);
        assert_eq!(
            one(&rows, "tests/test_a.py", "app"),
            (Some("tests/conftest.py:app".into()), Some("App".into()))
        );
        assert_eq!(
            one(&rows, "tests/conftest.py", "app").0,
            Some("shop/plugin.py:app".into())
        );
    }

    #[test]
    fn an_imported_fixture_is_its_modules_and_name_is_the_fixture_name() {
        let rows = found(&[
            ("shop/app.py", APP),
            (
                "shop/fixtures.py",
                "import pytest\nfrom shop.app import App\n@pytest.fixture(name='app')\ndef make_app():\n    a = App()\n    return a\n",
            ),
            (
                "tests/test_a.py",
                "from shop.fixtures import make_app\ndef test_x(app):\n    pass\n",
            ),
        ]);
        assert_eq!(
            one(&rows, "tests/test_a.py", "app"),
            (Some("shop/fixtures.py:make_app".into()), Some("App".into()))
        );
    }

    #[test]
    fn values_of_two_classes_a_str_and_excluded_parameters_give_no_type_or_request() {
        let rows = found(&[
            ("shop/app.py", APP),
            (
                "tests/test_a.py",
                "import pytest\nfrom shop.app import App, Other\n@pytest.fixture\ndef two(flag):\n    if flag:\n        return App()\n    return Other()\n@pytest.fixture\ndef s() -> str:\n    return 'x'\n@pytest.mark.parametrize('p', [1])\ndef test_x(two, s, p, d=1, a: int = 2, *args, **kw):\n    pass\n",
            ),
        ]);
        assert_eq!(one(&rows, "tests/test_a.py", "two").1, None);
        assert_eq!(one(&rows, "tests/test_a.py", "s").1, None);
        let params: Vec<&str> = rows
            .iter()
            .filter(|r| r.0 == "tests/test_a.py")
            .map(|r| r.1.as_str())
            .collect();
        assert!(
            !params.contains(&"p") && !params.contains(&"d") && !params.contains(&"a"),
            "{params:?}"
        );
    }

    #[test]
    fn a_generator_annotation_types_by_its_item() {
        let rows = found(&[
            ("shop/app.py", APP),
            (
                "tests/test_a.py",
                "import pytest\nfrom typing import Iterator\nimport shop.app\n@pytest.fixture\ndef app() -> Iterator[shop.app.App]:\n    yield make()\ndef test_x(app):\n    pass\n",
            ),
        ]);
        assert_eq!(one(&rows, "tests/test_a.py", "app").1, Some("App".into()));
    }

    #[test]
    fn the_overlay_inserts_on_the_line_and_shifts_positions_after_it() {
        let class = ClassRef {
            file: Some("shop/app.py".into()),
            module: String::new(),
            qual: "App".into(),
        };
        let text = "def test_x(app, b):\n    app.route()\n";
        let (out, shifts) = overlay(text, &[(14, &class, Some("shop.app"))], &[]);
        assert_eq!(
            out,
            "def test_x(app: \"_cg_fixture_m0.App\", b):\n    app.route()\nimport shop.app as _cg_fixture_m0  # code-graph fixture overlay\n"
        );
        assert_eq!(shifts, vec![(14, 22)]);
        assert_eq!(shifted(4, &shifts), 4);
        assert_eq!(shifted(24, &shifts), 46);
    }

    #[test]
    fn the_overlay_types_a_parameter_its_def_returns_every_time() {
        let passed = |text: &str| {
            let mut parser = Parser::new();
            parser
                .set_language(&tree_sitter_python::LANGUAGE.into())
                .expect("python");
            let p = Parsed::new(&mut parser, "a.py", text).expect("parsed");
            overlay(text, &[], &pass_throughs(&p)).0
        };
        assert_eq!(
            passed("class A:\n    def add(self, db, name=None):\n        return db\n"),
            "class A:\n    def add(self, db: \"_cg_value\", name=None) -> \"_cg_value\":\n        return db\nimport typing as _cg_fixture_m  # code-graph overlay\n_cg_value = _cg_fixture_m.TypeVar(\"_cg_value\")\n"
        );
        for unchanged in [
            "class A:\n    def own(self):\n        return self\n",
            "def typed(x: int):\n    return x\n",
            "def returns(x) -> int:\n    return x\n",
            "def bound(x):\n    x = 1\n    return x\n",
            "def two(x, y):\n    if x:\n        return x\n    return y\n",
            "def gives(x):\n    yield 1\n    return x\n",
            "def default(x=None):\n    return x\n",
        ] {
            assert_eq!(passed(unchanged), unchanged);
        }
    }

    #[test]
    fn a_called_fixture_resolves_to_the_def_it_returns_or_to_itself() {
        let files = repo(&[(
            "tests/test_a.py",
            "import pytest\ndef build():\n    pass\n@pytest.fixture\ndef maker():\n    return build\n@pytest.fixture\ndef lam():\n    return lambda: 1\ndef test_x(maker, lam):\n    maker()\n    lam()\n",
        )]);
        let mut f = Fixtures::new(&files, &no_read, None);
        let requests = f.requests();
        let maker = requests.iter().find(|r| r.param == "maker").expect("maker");
        assert!(maker.uses[0].called);
        assert_eq!(
            f.called_def(maker),
            Some(("tests/test_a.py".into(), "build".into(), 2))
        );
        let lam = requests.iter().find(|r| r.param == "lam").expect("lam");
        assert_eq!(
            f.called_def(lam),
            Some(("tests/test_a.py".into(), "lam".into(), 8))
        );
    }

    #[test]
    fn a_called_fixture_that_returns_a_call_resolves_to_the_def_the_call_returns() {
        // requests' conftest.py: `return prepare_url(httpbin)`, where `prepare_url` returns its
        // nested `inner` on its one path, so `httpbin("get")` in a test runs `inner`, counted as
        // `prepare_url`, the named symbol around it.
        let files = repo(&[
            (
                "tests/conftest.py",
                "import pytest\ndef prepare_url(value):\n    url = value\n    def inner(*suffix):\n        return url\n    return inner\n@pytest.fixture\ndef httpbin(httpbin):\n    return prepare_url(httpbin)\n",
            ),
            (
                "tests/test_a.py",
                "def test_x(httpbin):\n    httpbin(\"get\")\n",
            ),
        ]);
        let mut f = Fixtures::new(&files, &no_read, None);
        let requests = f.requests();
        let r = requests
            .iter()
            .find(|r| r.param == "httpbin" && r.file == "tests/test_a.py")
            .expect("httpbin");
        assert_eq!(
            f.called_def(r),
            Some(("tests/conftest.py".into(), "prepare_url".into(), 2))
        );
    }

    #[test]
    fn a_field_of_a_namedtuple_fixture_resolves_to_the_def_given_at_its_place() {
        // sanic's tests/test_http.py: `client.send(...)` reads the namedtuple's field `send`, the
        // second argument the fixture gave, so it runs the nested `send`, counted as the fixture.
        let fixture = |made: &str, value: &str| {
            format!(
                "import pytest\nfrom collections import namedtuple\n@pytest.fixture\ndef client():\n    client = {made}\n    def send(msg):\n        pass\n    def recv():\n        pass\n    yield {value}\ndef test_x(client):\n    client.send(1)\n"
            )
        };
        let field = |text: &str| {
            let files = repo(&[("tests/test_a.py", text)]);
            let mut f = Fixtures::new(&files, &no_read, None);
            let requests = f.requests();
            let r = requests
                .iter()
                .find(|r| r.param == "client")
                .expect("client");
            f.field_def(r, "send")
        };
        let at_fixture = Some(("tests/test_a.py".into(), "client".into(), 4));
        for (made, value) in [
            (
                "namedtuple(\"C\", (\"raw\", \"send\", \"recv\"))",
                "client(1, send, recv)",
            ),
            (
                "namedtuple(\"C\", \"raw send recv\")",
                "client(1, recv=recv, send=send)",
            ),
            (
                "namedtuple(\"C\", [\"raw\", \"send\"])",
                "client(1, lambda m: m)",
            ),
        ] {
            assert_eq!(field(&fixture(made, value)), at_fixture, "{made} {value}");
        }
        // The field holds another argument, a def not nested here, or what a splat gives.
        for (made, value) in [
            (
                "namedtuple(\"C\", (\"raw\", \"send\", \"recv\"))",
                "client(send, 1, recv)",
            ),
            ("namedtuple(\"C\", (\"raw\", \"send\"))", "client(1, print)"),
            (
                "namedtuple(\"C\", (\"raw\", \"send\"))",
                "client(*(1, send))",
            ),
            ("make(\"C\", (\"raw\", \"send\"))", "client(1, send)"),
        ] {
            assert_eq!(field(&fixture(made, value)), None, "{made} {value}");
        }
        // A namedtuple bound by another import is not collections' own.
        let other = fixture("namedtuple(\"C\", (\"raw\", \"send\"))", "client(1, send)").replace(
            "from collections import namedtuple",
            "from typing import NamedTuple as namedtuple",
        );
        assert_eq!(field(&other), None);
    }

    #[test]
    fn a_called_def_that_may_give_no_def_proves_nothing() {
        // A generator, a coroutine, a decorated def and one that may run off its end give, when
        // called, a generator, a coroutine, what the decorator's def does, and None.
        for maker in [
            "def make():\n    def inner():\n        pass\n    yield inner\n",
            "async def make():\n    def inner():\n        pass\n    return inner\n",
            "@wrap\ndef make():\n    def inner():\n        pass\n    return inner\n",
            "def make(x):\n    def inner():\n        pass\n    if x:\n        return inner\n",
        ] {
            let text = format!(
                "import pytest\n{maker}@pytest.fixture\ndef it():\n    return make(1)\ndef test_x(it):\n    it()\n"
            );
            let files = repo(&[("tests/test_a.py", text.as_str())]);
            let mut f = Fixtures::new(&files, &no_read, None);
            let requests = f.requests();
            let r = requests.iter().find(|r| r.param == "it").expect("it");
            assert_eq!(f.called_def(r), None, "{maker}");
        }
    }

    #[test]
    fn a_value_is_typed_through_a_def_it_calls_and_an_attribute_its_class_assigns() {
        let rows = found(&[
            (
                "shop/app.py",
                "class Client:\n    pass\n\nclass App:\n    def __init__(self):\n        self.client = Client()\n\n    @property\n    def other(self) -> 'Client':\n        return self.client\n",
            ),
            (
                "tests/fixtures.py",
                "from shop.app import App\n\nasync def make_app(x=None):\n    app = App()\n    return app\n",
            ),
            (
                "tests/conftest.py",
                "import pytest\n\n@pytest.fixture\nasync def client():\n    from .fixtures import make_app\n    app = await make_app()\n    yield app.client\n\n@pytest.fixture\ndef other(client):\n    return make().other\n",
            ),
            ("tests/test_a.py", "def test_x(client):\n    pass\n"),
        ]);
        assert_eq!(
            one(&rows, "tests/test_a.py", "client").1,
            Some("Client".into())
        );
    }

    /// tests/conftest.py's `app`, an `App`, and `client`, which gives it back.
    const CLIENT: (&str, &str) = (
        "tests/conftest.py",
        "import pytest\nfrom shop.app import App\n@pytest.fixture\ndef app():\n    return App()\n@pytest.fixture\ndef client(app):\n    app.route()\n    return app\n",
    );

    /// An `app` fixture that gives an `Other`, to write over the conftest.py's.
    const OVERRIDE: &str = "@pytest.fixture\ndef app():\n    return Other()\n";

    /// The class of the parameter `param` of each request in `file`, in a repo of shop/app.py,
    /// `CLIENT` and these files.
    fn types(files: &[(&str, &str)], file: &str, param: &str) -> Vec<Option<String>> {
        let mut all = vec![("shop/app.py", APP), CLIENT];
        all.extend(files);
        let mut types: Vec<_> = found(&all)
            .into_iter()
            .filter(|r| r.0 == file && r.1 == param)
            .map(|r| r.3)
            .collect();
        types.dedup();
        types
    }

    #[test]
    fn a_fixtures_own_parameter_is_looked_up_from_the_requesting_test() {
        let head = "import pytest\nfrom shop.app import Other\n";
        let over = format!("{head}{OVERRIDE}def test_x(client):\n    client.route()\n");
        let files = [
            ("tests/test_a.py", over.as_str()),
            (
                "tests/test_b.py",
                "def test_x(client):\n    client.route()\n",
            ),
        ];
        assert_eq!(
            types(&files, "tests/test_a.py", "client"),
            [Some("Other".into())]
        );
        assert_eq!(
            types(&files, "tests/test_b.py", "client"),
            [Some("App".into())]
        );
        // `client`'s own `app` is an `App` in one test and an `Other` in the next.
        assert_eq!(types(&files, "tests/conftest.py", "app"), [None]);
        assert_eq!(
            types(&files[1..], "tests/conftest.py", "app"),
            [Some("App".into())]
        );
    }

    #[test]
    fn a_test_that_parametrizes_a_fixtures_parameter_leaves_the_fixture_untyped() {
        let test = "import pytest\n@pytest.mark.parametrize('app', [1])\ndef test_x(client, app):\n    pass\n";
        assert_eq!(
            types(&[("tests/test_a.py", test)], "tests/test_a.py", "client"),
            [None]
        );
    }

    #[test]
    fn an_override_reaches_a_fixture_no_parameter_asks_for() {
        for asks in [
            "@pytest.mark.usefixtures('client')\ndef test_x():\n    pass\n",
            "pytestmark = [pytest.mark.usefixtures('client')]\ndef test_x():\n    pass\n",
            "def test_x(request):\n    request.getfixturevalue('client')\n",
            "@pytest.fixture(autouse=True)\ndef always(client):\n    pass\ndef test_x():\n    pass\n",
        ] {
            let test = format!("import pytest\nfrom shop.app import Other\n{OVERRIDE}{asks}");
            let files = [("tests/test_a.py", test.as_str())];
            // The one test that asks for `client` overrides its `app`.
            let got = types(&files, "tests/conftest.py", "app");
            assert_eq!(got, [Some("Other".into())], "{asks}");
        }
    }

    #[test]
    fn a_fixture_over_one_that_takes_its_own_name_gets_the_next_each_time() {
        let rows = found(&[
            ("shop/app.py", APP),
            (
                "conftest.py",
                "import pytest\nfrom shop.app import App\n@pytest.fixture\ndef app():\n    return App()\n",
            ),
            (
                "tests/conftest.py",
                "import pytest\n@pytest.fixture\ndef app(app):\n    return app\n",
            ),
            (
                "tests/test_a.py",
                "import pytest\n@pytest.fixture\ndef app(app):\n    return app\ndef test_x(app):\n    pass\n",
            ),
        ]);
        let types: Vec<_> = rows.iter().map(|r| r.3.as_deref()).collect();
        assert_eq!(types, [Some("App"); 3], "{rows:?}");
    }

    #[test]
    fn a_test_run_by_a_subclass_sees_the_subclass_and_its_bases_in_other_files() {
        let base = "import pytest\nclass TestBase:\n    def test_x(self, client):\n        pass\n";
        let sub = "import pytest\nfrom shop.app import Other\nfrom tests.test_base import TestBase\nclass TestSub(TestBase):\n    @pytest.fixture\n    def app(self):\n        return Other()\n    def test_y(self, client):\n        pass\n";
        let files = [("tests/test_base.py", base), ("tests/test_sub.py", sub)];
        assert_eq!(types(&files, "tests/test_base.py", "client"), [None]);
        assert_eq!(
            types(&files, "tests/test_sub.py", "client"),
            [Some("Other".into())]
        );
        let held = "import pytest\nfrom shop.app import Other\nclass Held:\n    @pytest.fixture\n    def app(self):\n        return Other()\n";
        let uses = "from tests.held import Held\nclass TestHeld(Held):\n    def test_x(self, client):\n        pass\n";
        let files = [("tests/held.py", held), ("tests/test_held.py", uses)];
        assert_eq!(
            types(&files, "tests/test_held.py", "client"),
            [Some("Other".into())]
        );
    }

    #[test]
    fn a_class_or_module_level_parametrize_fills_the_parameter() {
        let mark = "pytest.mark.parametrize('app', [Other(), None])";
        let body = "def test_x(self, app):\n        app.route()\n";
        let test = "def test_x(app):\n    app.route()\n";
        for tests in [
            format!("@{mark}\nclass TestX:\n    {body}"),
            format!("class TestX:\n    pytestmark = {mark}\n    {body}"),
            format!("@{mark}\nclass Base:\n    pass\nclass TestX(Base):\n    {body}"),
            format!(
                "@{mark}\nclass TestOuter:\n    class TestX:\n        {}",
                body.replace("\n    ", "\n        ")
            ),
            format!("pytestmark = {mark}\n{test}"),
            format!("pytestmark: list = [pytest.mark.slow, {mark}]\n{test}"),
            format!("pytestmark = [pytest.mark.slow]\npytestmark += [{mark}]\n{test}"),
            format!("apps = {mark}\npytestmark = [apps]\n{test}"),
            format!("apps = {mark}\n@apps\n{test}"),
            format!("@pytest.mark.parametrize(argvalues=[1], argnames=('app',))\n{test}"),
            format!("NAMES = 'app'\n@pytest.mark.parametrize(NAMES, [1])\n{test}"),
        ] {
            let text = format!("import pytest\nfrom shop.app import Other\n{tests}");
            let got = types(&[("tests/test_a.py", &text)], "tests/test_a.py", "app");
            assert!(matches!(got[..], [] | [None]), "{got:?} for {tests}");
        }
        let other =
            format!("import pytest\npytestmark = pytest.mark.parametrize('n', [1])\n{test}");
        let got = types(&[("tests/test_a.py", &other)], "tests/test_a.py", "app");
        assert_eq!(got, [Some("App".into())]);
    }

    #[test]
    fn a_generate_tests_hook_fills_the_parameters_it_names_or_any_when_it_names_none() {
        let test = "def test_x(app):\n    app.route()\n";
        let hook = |call: &str| format!("def pytest_generate_tests(metafunc):\n    {call}\n");
        let of = |files: &[(&str, &str)]| types(files, "tests/sub/test_a.py", "app");
        for call in [
            "metafunc.parametrize('app', [1])",
            "metafunc.parametrize('n, app', [1])",
            "metafunc.parametrize(NAMES, [1])",
            "helper(metafunc)",
        ] {
            let own = format!("{}{test}", hook(call));
            assert_eq!(of(&[("tests/sub/test_a.py", &own)]), [None], "{call}");
            let above = [
                ("conftest.py", hook(call)),
                ("tests/sub/test_a.py", test.into()),
            ];
            let above = above.each_ref().map(|(f, t)| (*f, t.as_str()));
            assert_eq!(of(&above), [None], "{call} in conftest.py");
        }
        let class = "class TestX:\n    def pytest_generate_tests(self, metafunc):\n        metafunc.parametrize('app', [1])\n    def test_x(self, app):\n        pass\n";
        assert_eq!(of(&[("tests/sub/test_a.py", class)]), [None]);
        let imported = format!("from shop.hooks import pytest_generate_tests\n{test}");
        let hooks = hook("metafunc.parametrize('app', [1])");
        assert_eq!(
            of(&[
                ("shop/hooks.py", &hooks),
                ("tests/sub/test_a.py", &imported)
            ]),
            [None]
        );
        let elsewhere = hook("metafunc.parametrize('app', [1])");
        let named = hook("metafunc.parametrize('n', [1])");
        assert_eq!(
            of(&[
                ("other/conftest.py", &elsewhere),
                ("conftest.py", &named),
                ("tests/sub/test_a.py", test),
            ]),
            [Some("App".into())]
        );
    }

    /// The type of a fixture `it` of tests/test_a.py with this body, in a module with these defs.
    fn type_with(defs: &str, body: &str) -> Option<String> {
        let body = body.replace('\n', "\n    ");
        let text = format!(
            "import pytest\nfrom typing import Iterator\nfrom shop.app import App, Other\n{defs}\n@pytest.fixture\ndef it():\n    {body}\ndef test_x(it):\n    pass\n"
        );
        types(&[("tests/test_a.py", &text)], "tests/test_a.py", "it")[0].clone()
    }

    #[test]
    fn a_name_bound_again_in_any_way_has_no_type() {
        assert_eq!(type_with("", "x = App()\nreturn x"), Some("App".into()));
        for again in [
            "for x in [Other()]:\n    pass",
            "with open('f') as x:\n    pass",
            "try:\n    pass\nexcept ValueError as x:\n    pass",
            "if (x := Other()):\n    pass",
            "global x",
            "def swap():\n    nonlocal x\n    x = Other()\nswap()",
            "x, y = Other(), 1",
            "x += 1",
            "del x",
            "import x",
            "def x():\n    pass",
        ] {
            let body = format!("x = App()\n{again}\nreturn x");
            assert_eq!(type_with("", &body), None, "{again}");
        }
    }

    #[test]
    fn a_called_name_the_fixture_binds_itself_is_not_the_modules() {
        let make = "def make():\n    return App()\n";
        assert_eq!(type_with(make, "return make()"), Some("App".into()));
        assert_eq!(type_with(make, "make = other()\nreturn make()"), None);
        assert_eq!(
            type_with(make, "def make():\n    return Other()\nreturn make()"),
            None
        );
        let local = "from shop.app import Other as App\nreturn App()";
        assert_eq!(type_with("", local), Some("Other".into()));
        // `app` is the fixture's value, not the fixture function beside it.
        let rows = found(&[
            ("shop/app.py", APP),
            (
                "tests/test_a.py",
                "import pytest\nfrom shop.app import App\n@pytest.fixture\ndef app():\n    return App()\n@pytest.fixture\ndef called(app):\n    return app()\ndef test_x(called):\n    pass\n",
            ),
        ]);
        assert_eq!(one(&rows, "tests/test_a.py", "called").1, None);
    }

    #[test]
    fn a_call_of_a_generator_or_an_unawaited_coroutine_is_not_what_it_gives() {
        let gen_def = "def gen():\n    yield App()\n";
        assert_eq!(type_with(gen_def, "return gen()"), None);
        assert_eq!(type_with(gen_def, "yield from gen()"), None);
        let written = "def gen() -> Iterator[App]:\n    yield App()\n";
        assert_eq!(type_with(written, "return gen()"), None);
        let gives = "def gen() -> Iterator[App]:\n    return iter([App()])\n";
        assert_eq!(type_with(gives, "return gen()"), None);
        let method = "class Maker:\n    def gen(self):\n        yield App()\n";
        assert_eq!(type_with(method, "return Maker().gen()"), None);
        let coroutine = "async def make():\n    return App()\n";
        assert_eq!(type_with(coroutine, "return make()"), None);
        assert_eq!(
            type_with(coroutine, "return await make()"),
            Some("App".into())
        );
    }

    #[test]
    fn a_called_parameter_of_a_name_the_module_also_defines_is_not_that_def() {
        let text = "import pytest\n@pytest.fixture\ndef make():\n    return 1\n@pytest.fixture\ndef it(make):\n    return make\ndef test_x(it):\n    it()\n";
        let files = repo(&[("tests/test_a.py", text)]);
        let mut f = Fixtures::new(&files, &no_read, None);
        let requests = f.requests();
        let it = requests.iter().find(|r| r.param == "it").expect("it");
        assert_eq!(f.called_def(it), None);
    }

    /// The plugins a repo with these setup files at its root declares.
    fn plugins(setup: &[(&str, &str)]) -> Vec<String> {
        let read = |rel: &str| {
            let found = setup.iter().find(|(f, _)| *f == rel);
            found.map(|(_, t)| t.to_string())
        };
        Fixtures::new(&[], &read, None).entry_plugins
    }

    #[test]
    fn a_setup_file_with_multi_byte_text_after_its_entry_points_is_read() {
        // At each of the two offsets a two-byte letter can start at.
        for pad in ["", " "] {
            let setup = format!(
                "setup(entry_points={{'pytest11': ['x = shop.app']}},{pad} author='{}')\n",
                "é".repeat(400)
            );
            assert_eq!(plugins(&[("setup.py", &setup)]), ["shop.app"]);
        }
    }

    #[test]
    fn both_setup_files_entry_points_are_read() {
        let found = plugins(&[
            ("setup.py", "from setuptools import setup\nsetup()\n"),
            (
                "setup.cfg",
                "[options.entry_points]\npytest11 =\n    shop = shop.plugin\n",
            ),
        ]);
        assert_eq!(found, ["shop.plugin"]);
    }

    #[test]
    fn a_pytestmark_that_reassigns_itself_is_read_in_linear_time() {
        let mut text = String::from("import pytest\npytestmark = []\n");
        for _ in 0..200 {
            text.push_str("pytestmark = pytestmark + [pytest.mark.slow]\n");
        }
        text.push_str("def test_x(app):\n    app.route()\n");
        let started = std::time::Instant::now();
        let got = types(&[("tests/test_a.py", &text)], "tests/test_a.py", "app");
        assert!(
            started.elapsed().as_secs_f64() < 1.0,
            "{:?}",
            started.elapsed()
        );
        assert_eq!(got, [Some("App".into())]);
    }

    #[test]
    fn a_mark_the_module_cannot_read_exactly_leaves_the_parameter_untyped() {
        let test = "def test_x(app):\n    app.route()\n";
        let marks = "import pytest\nfrom shop.app import Other\nwith_app = pytest.mark.parametrize('app', [Other()])\n";
        let helper = "import pytest\nfrom shop.app import Other\ndef with_app(value):\n    return pytest.mark.parametrize('app', [value])\n";
        for (extra, tests) in [
            (
                Some(("tests/marks.py", marks)),
                format!("from tests import marks\n@marks.with_app\n{test}"),
            ),
            (
                Some(("tests/helpers.py", helper)),
                format!("from tests.helpers import with_app\n@with_app(Other())\n{test}"),
            ),
            (
                None,
                format!(
                    "def with_app(value):\n    return pytest.mark.parametrize('app', [value])\n@with_app(Other())\n{test}"
                ),
            ),
            (
                None,
                format!("param = pytest.mark.parametrize\n@param('app', [Other()])\n{test}"),
            ),
            (
                None,
                format!(
                    "marks = []\nmarks.append(pytest.mark.parametrize('app', [Other()]))\npytestmark = marks\n{test}"
                ),
            ),
            // A star import of the repo, a loop, a `with`, a walrus and a tuple bind the mark.
            (
                Some(("tests/marks.py", marks)),
                format!("from tests.marks import *\n@with_app\n{test}"),
            ),
            (
                None,
                format!(
                    "for with_app in [pytest.mark.parametrize('app', [Other()])]:\n    pass\n@with_app\n{test}"
                ),
            ),
            (
                None,
                format!("with marks() as with_app:\n    pass\n@with_app\n{test}"),
            ),
            (
                None,
                format!(
                    "if (with_app := pytest.mark.parametrize('app', [Other()])):\n    pass\n@with_app\n{test}"
                ),
            ),
            (
                None,
                format!(
                    "with_app, _ = pytest.mark.parametrize('app', [Other()]), 1\n@with_app\n{test}"
                ),
            ),
            // A class body's own binding of the mark's name.
            (
                None,
                "class TestX:\n    with_app = pytest.mark.parametrize('app', [Other()])\n    @with_app\n    def test_x(self, app):\n        app.route()\n".to_string(),
            ),
            (
                None,
                "class TestX:\n    with_app = pytest.mark.parametrize('app', [Other()])\n    pytestmark = with_app\n    def test_x(self, app):\n        app.route()\n".to_string(),
            ),
            // A mock `patch` with no `new` fills the first parameter, after `self` on a method.
            (
                None,
                "from unittest import mock\n@mock.patch('os.getcwd')\ndef test_x(app, getcwd):\n    app.route()\n".to_string(),
            ),
            (
                None,
                "from unittest import mock\nclass TestX:\n    @mock.patch('os.getcwd')\n    def test_x(self, app, getcwd):\n        app.route()\n".to_string(),
            ),
            (
                None,
                "from unittest import mock\n@mock.patch('os.getcwd')\n@mock.patch('os.getpid')\ndef test_x(pid, app, getcwd):\n    app.route()\n".to_string(),
            ),
            (
                None,
                format!("from unittest import mock\n@mock.patch('os.getcwd')\n{test}"),
            ),
            (
                None,
                format!("from unittest.mock import patch\nimport os\n@patch.object(os, 'getcwd')\n{test}"),
            ),
        ] {
            let text = format!("import pytest\nfrom shop.app import Other\n{tests}");
            let mut files = vec![("tests/test_a.py", text.as_str())];
            files.extend(extra);
            let got = types(&files, "tests/test_a.py", "app");
            // No `App`: unknown, or the `Other` a list read exactly gives.
            assert!(!got.contains(&Some("App".into())), "{got:?} for {tests}");
        }
        // Marks of installed modules, plain decorators and a `patch` given its `new`, or one that
        // fills a parameter before it, still leave the fixture's class.
        for known in [
            format!(
                "import pytest\nfrom unittest import mock\n@pytest.mark.slow\n@mock.patch('os.getcwd', new=str)\n@mock.patch.object(os, 'getcwd', str)\n@staticmethod\n{test}"
            ),
            "from unittest import mock\n@mock.patch('os.getcwd')\ndef test_x(getcwd, app):\n    app.route()\n".to_string(),
            "from unittest import mock\nclass TestX:\n    @mock.patch('os.getcwd')\n    def test_x(self, getcwd, app):\n        app.route()\n".to_string(),
            "from unittest import mock\n@mock.patch('os.getcwd')\n@mock.patch('os.getpid')\ndef test_x(pid, getcwd, app):\n    app.route()\n".to_string(),
            "class TestX:\n    pytestmark = [pytest.mark.slow]\n    with_app = 1\n    @pytest.mark.slow\n    def test_x(self, app):\n        app.route()\n".to_string(),
        ] {
            let known = format!("import pytest\nimport os\n{known}");
            let got = types(&[("tests/test_a.py", &known)], "tests/test_a.py", "app");
            assert_eq!(got, [Some("App".into())], "{known}");
        }
    }

    #[test]
    fn a_parametrize_callee_a_class_body_binds_gives_no_class() {
        let head = "import pytest\nfrom shop.app import Other\n";
        let mark = "    @pytest.mark.parametrize('app', [Other()])\n    def test_x(self, app):\n        app.route()\n";
        let read = format!("{head}class TestX:\n{mark}");
        let got = types(&[("tests/test_a.py", &read)], "tests/test_a.py", "app");
        assert_eq!(got, [Some("Other".into())]);
        let bound = format!("{head}class TestX:\n    Other = staticmethod(lambda: 1)\n{mark}");
        let got = types(&[("tests/test_a.py", &bound)], "tests/test_a.py", "app");
        assert!(!got.contains(&Some("Other".into())), "{got:?}");
    }

    #[test]
    fn a_unittest_case_not_named_test_is_collected() {
        let over = "import pytest\nimport unittest\nfrom shop.app import Other\n";
        let fixture = "    @pytest.fixture\n    def app(self):\n        return Other()\n";
        let own = format!(
            "{over}class Checks(unittest.TestCase):\n{fixture}    def test_x(self):\n        self.client = None\n    @pytest.fixture(autouse=True)\n    def setup(self, client):\n        pass\n"
        );
        // `client`'s `app` is the case's `Other`, from the case's scope only.
        let got = types(&[("tests/test_a.py", &own)], "tests/conftest.py", "app");
        assert_eq!(got, [Some("Other".into())]);
        let base = "import unittest\nclass Base(unittest.TestCase):\n    pass\n";
        let sub = format!(
            "{over}from tests.base import Base\nclass Checks(Base):\n{fixture}    @pytest.fixture(autouse=True)\n    def setup(self, client):\n        pass\n    def test_x(self):\n        pass\n"
        );
        let files = [("tests/base.py", base), ("tests/test_a.py", sub.as_str())];
        let got = types(&files, "tests/conftest.py", "app");
        assert_eq!(got, [Some("Other".into())]);
    }

    #[test]
    fn a_plus_expression_of_twenty_thousand_terms_does_not_overflow() {
        let terms = vec!["1"; 20_000].join(" + ");
        let text = format!(
            "import pytest\nx = {terms}\npytestmark = {terms}\n@pytest.fixture\ndef it():\n    return {terms}\ndef test_x(it, app):\n    app.route()\n"
        );
        let got = types(&[("tests/test_a.py", &text)], "tests/test_a.py", "app");
        assert_eq!(got, [Some("App".into())]);
    }

    #[test]
    fn a_parametrize_of_one_repo_class_gives_that_class() {
        let test = "def test_x(app):\n    app.route()\n";
        let of = |mark: &str| {
            let text = format!("import pytest\nfrom shop.app import App, Other\n{mark}\n{test}");
            types(&[("tests/test_a.py", &text)], "tests/test_a.py", "app")
        };
        assert_eq!(
            of("@pytest.mark.parametrize('app', [App(), App(1)])"),
            [Some("App".into())]
        );
        assert_eq!(
            of("@pytest.mark.parametrize('app', [Other()])"),
            [Some("Other".into())]
        );
        assert_eq!(
            of("pytestmark = pytest.mark.parametrize('app', (Other(),))"),
            [Some("Other".into())]
        );
        assert_eq!(
            of("@pytest.mark.parametrize('app', [Other()], ids=['one'])"),
            [Some("Other".into())]
        );
        for refused in [
            "@pytest.mark.parametrize('app', [Other(), App()])",
            "@pytest.mark.parametrize('app', [Other(), None])",
            "@pytest.mark.parametrize('app', [*OTHERS])",
            "@pytest.mark.parametrize('app', [Other()], ids=str)",
            "@pytest.mark.parametrize('app', [Other()], indirect=True)",
            "@pytest.mark.parametrize('app, n', [(Other(), 1)])",
            "@pytest.mark.parametrize('app', [dict()])",
            "@pytest.mark.parametrize('app', [Other()])\n@pytest.mark.parametrize('app', [App()])",
        ] {
            let got = of(refused);
            assert!(matches!(got[..], [] | [None]), "{got:?} for {refused}");
        }
        // The fixture a test's parametrize overrides is that value for the fixtures over it too.
        let text = "import pytest\nfrom shop.app import Other\n@pytest.mark.parametrize('app', [Other()])\ndef test_x(client):\n    pass\n";
        assert_eq!(
            types(&[("tests/test_a.py", text)], "tests/conftest.py", "app"),
            [Some("Other".into())]
        );
    }
}
