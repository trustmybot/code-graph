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
//! - **Lookup, in pytest's order.** The class around the request, innermost first, with the classes
//!   it derives from in its file; then its module; then the `conftest.py` of its folder and of each
//!   folder above, nearest first; then the plugins. A fixture that requests its own name gets the
//!   next one in that order.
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
use std::collections::{HashMap, HashSet};
use tree_sitter::{Node, Parser, Tree};

use crate::contract::{ToolAnswer, ToolInput};
use crate::pyrefly::{Report, answer_calls, method_node};

/// The last name of a decorator that makes a def a fixture.
const FIXTURE: &str = "fixture";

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
    pub(crate) fn new(parser: &mut Parser, rel: &str, text: &str) -> Option<Parsed> {
        let tree = parser.parse(text, None)?;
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
    pub(crate) report: Report,
    pub(crate) shifts: HashMap<String, Vec<(u32, u32)>>,
}

/// Runs Pyrefly on the files given and reads its report.
pub type RunAgain<'a> = &'a dyn Fn(&[(String, String)]) -> Result<Report, String>;

/// A parameter pytest fills with a fixture, with its uses.
#[derive(Debug)]
pub struct Request {
    pub file: String,
    pub param: String,
    /// The byte the parameter's name ends at, where the overlay writes its annotation.
    pub name_end: usize,
    pub uses: Vec<Use>,
    fixture: Option<FixtureId>,
}

/// The fixtures of the repo's test files, as pytest looks them up.
pub struct Fixtures<'a> {
    parser: Parser,
    files: &'a [(String, String)],
    by_rel: HashMap<&'a str, usize>,
    read: &'a dyn Fn(&str) -> Option<String>,
    /// Pyrefly's first report on the files.
    report: Option<&'a Report>,
    parsed: Vec<Option<Parsed>>,
    facts: Vec<Option<FileFacts>>,
    /// The plugin modules the repo declares by entry point.
    entry_plugins: Vec<String>,
    typing: HashSet<FixtureId>,
    types: HashMap<FixtureId, Option<ClassRef>>,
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
fn string_value(p: &Parsed, node: Node<'_>) -> Option<String> {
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

/// The names a `parametrize` decorator gives the def's parameters.
fn parametrized(p: &Parsed, decorators: &[Node<'_>]) -> HashSet<String> {
    let mut out = HashSet::new();
    for d in decorators {
        let Some(expr) = named(*d).into_iter().next().filter(|e| e.kind() == "call") else {
            continue;
        };
        let callee = expr
            .child_by_field_name("function")
            .and_then(|f| dotted(p, f));
        if callee.is_none_or(|c| !c.ends_with("parametrize")) {
            continue;
        }
        let first = expr
            .child_by_field_name("arguments")
            .and_then(|a| named(a).into_iter().next());
        match first {
            Some(n) if n.kind() == "string" => {
                if let Some(names) = string_value(p, n) {
                    out.extend(names.split(',').map(|s| s.trim().to_string()));
                }
            }
            Some(n) if matches!(n.kind(), "list" | "tuple") => {
                out.extend(named(n).iter().filter_map(|s| string_value(p, *s)));
            }
            _ => {}
        }
    }
    out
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

/// The plain parameters of a def that pytest fills, by name and the byte the name ends at.
fn requested(
    p: &Parsed,
    def: Node<'_>,
    method: bool,
    skip: &HashSet<String>,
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
fn rebinds(p: &Parsed, body: Node<'_>, name: &str) -> bool {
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
fn own_nodes<'t>(body: Node<'t>) -> Vec<Node<'t>> {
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
        report: Option<&'a Report>,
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
            typing: HashSet::new(),
            types: HashMap::new(),
        };
        out.entry_plugins = out.entry_point_plugins();
        out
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
        // setuptools reads both files, so a setup.py is no reason to leave out setup.cfg.
        for text in ["setup.py", "setup.cfg"].into_iter().filter_map(self.read) {
            let Some(at) = text.find(PLUGIN_GROUP) else {
                continue;
            };
            let end = (at + 400).min(text.len());
            // A slice ends between two characters, never inside one.
            let end = (at..=end).rev().find(|i| text.is_char_boundary(*i));
            let tail = &text[at..end.unwrap_or(at)];
            let pattern = regex::Regex::new(r#"["']?\s*[\w.-]+\s*=\s*([\w.]+)(?::\w+)?\s*["']?"#)
                .expect("a valid pattern");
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
            let mut stack: Vec<(Node, Option<usize>)> = vec![(root, None)];
            while let Some((block, class)) = stack.pop() {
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
                        if let Some(body) = def.child_by_field_name("body") {
                            stack.push((body, Some(def.start_byte())));
                        }
                        continue;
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

    /// The fixture pytest gives a request of `name` from a def in `file` whose classes around it are
    /// `classes`, innermost first, skipping the requesting fixture `own`.
    fn lookup(
        &mut self,
        file: usize,
        classes: &[usize],
        name: &str,
        own: Option<FixtureId>,
    ) -> Option<FixtureId> {
        let ok = |id: FixtureId| Some(id) != own;
        // The classes around the request, each with the classes it derives from in its file.
        for &class in classes {
            let mut order = vec![class];
            let mut i = 0;
            while i < order.len() && i < 32 {
                let facts = self.facts(file)?;
                let bases = facts
                    .classes
                    .get(&order[i])
                    .map(|c| c.1.clone())
                    .unwrap_or_default();
                for base in bases {
                    let found = facts
                        .classes
                        .iter()
                        .filter(|(_, (n, _))| *n == base)
                        .map(|(s, _)| *s)
                        .collect::<Vec<_>>();
                    if let [b] = found[..]
                        && !order.contains(&b)
                    {
                        order.push(b);
                    }
                }
                i += 1;
            }
            for c in order {
                let found = self
                    .facts(file)?
                    .class_fixtures
                    .get(&c)
                    .and_then(|f| f.get(name).copied());
                if let Some(id) = found.filter(|id| ok(*id)) {
                    return Some(id);
                }
            }
        }
        if let Some(id) = self.module_fixture(file, name, 0).filter(|id| ok(*id)) {
            return Some(id);
        }
        let rel = self.files[file].0.clone();
        let mut dir = rel.as_str();
        let mut conftests = Vec::new();
        while let Some(i) = dir.rfind('/') {
            dir = &dir[..i];
            conftests.push(format!("{dir}/conftest.py"));
        }
        conftests.push("conftest.py".to_string());
        for c in conftests {
            let Some(f) = self.file_of(&c).filter(|f| *f != file) else {
                continue;
            };
            if let Some(id) = self.module_fixture(f, name, 0).filter(|id| ok(*id)) {
                return Some(id);
            }
        }
        for f in self.plugin_files(&rel) {
            if let Some(id) = self.module_fixture(f, name, 0).filter(|id| ok(*id)) {
                return Some(id);
            }
        }
        None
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
        for file in fixture_files {
            let test_file = is_test_file(&self.files[file].0);
            if self.facts(file).is_none() {
                continue;
            }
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
                            let collected = collected && name.starts_with("Test") && !has_init;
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
                        let skip = parametrized(p, &decorators);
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
            for (_, classes, own, params, mut uses) in found {
                for (param, name_end) in params {
                    let Some(at) = uses.iter().position(|(n, _)| *n == param) else {
                        continue;
                    };
                    let (_, uses) = uses.swap_remove(at);
                    let fixture = self.lookup(file, &classes, &param, own);
                    out.push(Request {
                        file: self.files[file].0.clone(),
                        param,
                        name_end,
                        uses,
                        fixture,
                    });
                }
            }
        }
        out
    }

    /// The fixture a request of `name` from inside the fixture `of` gets.
    fn fixture_of_param(&mut self, of: FixtureId, name: &str) -> Option<FixtureId> {
        let def = self.def_of(of)?;
        let mut classes = Vec::new();
        let mut up = def.parent();
        while let Some(n) = up {
            if n.kind() == "class_definition" {
                classes.push(n.start_byte());
            }
            up = n.parent();
        }
        self.lookup(of.file, &classes, name, Some(of))
    }

    /// The class a fixture's values are, by its annotation or by what it returns or yields.
    pub fn type_of(&mut self, id: FixtureId) -> Option<ClassRef> {
        self.type_at(id, 0)
    }

    fn type_at(&mut self, id: FixtureId, depth: u32) -> Option<ClassRef> {
        if let Some(t) = self.types.get(&id) {
            return t.clone();
        }
        if depth > MAX_DEPTH || !self.typing.insert(id) {
            return None;
        }
        let t = self.compute_type(id, depth);
        self.typing.remove(&id);
        self.types.insert(id, t.clone());
        t
    }

    fn compute_type(&mut self, id: FixtureId, depth: u32) -> Option<ClassRef> {
        let def = self.def_of(id)?;
        let p = self.parsed[id.file].as_ref().expect("parsed");
        let body = def.child_by_field_name("body")?;
        if let Some(annotation) = def.child_by_field_name("return_type") {
            let text = p.src(annotation).to_string();
            return self.annotated(id.file, Some(id.start), &text, depth);
        }
        let values = values_of(body)?;
        self.syntax_type(id, &values, depth)
            .or_else(|| self.inferred_type(id.file, &values))
    }

    /// The one class of the values at these places of a def's body, as the syntax shows it.
    fn syntax_type(
        &mut self,
        id: FixtureId,
        values: &[(usize, usize)],
        depth: u32,
    ) -> Option<ClassRef> {
        let mut held: Option<ClassRef> = None;
        for (start, end) in values {
            let t = self.value_type(id, *start, *end, depth)?;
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
        id: FixtureId,
        start: usize,
        end: usize,
        depth: u32,
    ) -> Option<ClassRef> {
        let p = self.parsed[id.file].as_ref()?;
        let mut n = p.tree.root_node().descendant_for_byte_range(start, end)?;
        while n.kind() == "await" || n.kind() == "parenthesized_expression" {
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
                let named_callee = self.resolve(id.file, Some(id.start), &callee, depth + 1);
                if named_callee.is_none()
                    && let Some((s, e, method)) = on
                {
                    // `x.m(...)`: the method `m` of the class `x` is, by what it returns.
                    let class = self.value_type(id, s, e, depth + 1)?;
                    let file = self.file_of(class.file.as_deref()?)?;
                    let def = self.method_def(file, &class.qual, &method)?;
                    return self.type_at(def, depth + 1);
                }
                match named_callee? {
                    Named::Class(c) => Some(c),
                    // A def of the repo: by its annotation, else by what it returns.
                    Named::Def(file, start) => self.type_at(FixtureId { file, start }, depth + 1),
                }
            }
            "attribute" => {
                let object = n.child_by_field_name("object")?;
                let attr = p.src(n.child_by_field_name("attribute")?).to_string();
                let (s, e) = (object.start_byte(), object.end_byte());
                let class = self.value_type(id, s, e, depth + 1)?;
                let file = self.file_of(class.file.as_deref()?)?;
                self.attribute_type(file, &class.qual, &attr, depth + 1)
            }
            "identifier" => {
                let name = p.src(n).to_string();
                let def = self.def_of(id)?;
                let body = def.child_by_field_name("body")?;
                let p = self.parsed[id.file].as_ref()?;
                let assigned: Vec<Node> = own_nodes(body)
                    .into_iter()
                    .filter(|a| {
                        a.kind() == "assignment"
                            && a.child_by_field_name("left")
                                .is_some_and(|l| l.kind() == "identifier" && p.src(l) == name)
                    })
                    .collect();
                let is_param = def.child_by_field_name("parameters").is_some_and(|ps| {
                    named(ps)
                        .iter()
                        .any(|x| x.kind() == "identifier" && p.src(*x) == name)
                });
                match (assigned.len(), is_param) {
                    (0, true) if self.is_fixture(id) => {
                        let fixture = self.fixture_of_param(id, &name)?;
                        self.type_at(fixture, depth + 1)
                    }
                    (1, false) => {
                        let right = assigned[0].child_by_field_name("right")?;
                        let (s, e) = (right.start_byte(), right.end_byte());
                        self.value_type(id, s, e, depth + 1)
                    }
                    _ => None,
                }
            }
            _ => None,
        }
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

    /// The def of a method a class written at the top of `file` defines in its own body.
    fn method_def(&self, file: usize, qual: &str, method: &str) -> Option<FixtureId> {
        let p = self.parsed[file].as_ref()?;
        let mut block = p.tree.root_node();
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
        }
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
        file: usize,
        qual: &str,
        attr: &str,
        depth: u32,
    ) -> Option<ClassRef> {
        if depth > MAX_DEPTH {
            return None;
        }
        let p = self.parsed[file].as_ref()?;
        let mut class = None;
        let mut block = p.tree.root_node();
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
        class?;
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
                    return self.type_at(id, depth + 1);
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
            return self.value_type(FixtureId { file, start }, s, e, depth + 1);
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
        let last = base.rsplit('.').next().unwrap_or(&base);
        if ITERATORS.contains(&last) {
            let first = args.first()?;
            return self.annotated(file, scope, first, depth + 1);
        }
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
        // A def or class written at the top of the file.
        {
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

    /// The def every value of a fixture is, when one: a def of the repo the fixture returns by name,
    /// or the fixture itself when it returns a lambda or a def nested in it. As (file, name, line).
    pub fn called_def(&mut self, id: FixtureId) -> Option<(String, String, u32)> {
        let def = self.def_of(id)?;
        let p = self.parsed[id.file].as_ref()?;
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
        if !yields {
            values = returns;
        }
        if values.is_empty() {
            return None;
        }
        let mut held: Option<(String, String, u32)> = None;
        let mut names = Vec::new();
        for v in values {
            let found = match v.kind() {
                "lambda" => Some((p.rel.clone(), own_name.clone(), own_line)),
                "identifier" if nested.contains(p.src(v)) => {
                    Some((p.rel.clone(), own_name.clone(), own_line))
                }
                "identifier" => {
                    names.push(p.src(v).to_string());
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
    report: &Report,
    again: RunAgain,
    answers: &mut [ToolAnswer],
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
    let mut fixtures = Fixtures::new(&input.files, input.read, Some(report));
    let requests = fixtures.requests();
    // Per file, the typed requests the overlay annotates; per call, the use and the class.
    let mut typed: HashMap<String, Vec<(usize, ClassRef)>> = HashMap::new();
    let mut asked: Vec<(usize, bool, String, ClassRef)> = Vec::new();
    for r in &requests {
        let Some(fixture) = r.fixture else {
            continue;
        };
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
            && let Some((file, name, line)) = fixtures.called_def(fixture)
        {
            let fit: Vec<(usize, u32)> = input
                .nodes
                .iter()
                .enumerate()
                .filter(|(_, n)| {
                    n.path == file && n.name == name && n.start <= line && n.end >= line
                })
                .map(|(i, n)| (i, n.end - n.start))
                .collect();
            let size = fit.iter().map(|(_, s)| *s).min();
            let smallest: Vec<usize> = fit
                .iter()
                .filter(|(_, s)| Some(*s) == size)
                .map(|(i, _)| *i)
                .collect();
            if let [node] = smallest[..] {
                for (i, u) in &open {
                    if u.called {
                        answers[*i] = ToolAnswer::Resolved {
                            nodes: vec![node],
                            may: Vec::new(),
                        };
                    }
                }
            }
        }
        let Some(class) = fixtures.type_of(fixture) else {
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
                            .names
                            .get(f)
                            .cloned()
                            .unwrap_or_else(|| module_name_of(f)),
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
        let again_answers = answer_calls(&input.nodes, &calls, &files, second);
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
        if let Some(node) = method_node(&input.nodes, report, file, last, name) {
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
        let files = repo(files);
        let mut f = Fixtures::new(&files, &no_read, None);
        let requests = f.requests();
        requests
            .iter()
            .map(|r| {
                let fixture = r.fixture.map(|id| {
                    let d = f.def_of(id).expect("def");
                    let name = d.child_by_field_name("name").expect("name");
                    format!(
                        "{}:{}",
                        f.files[id.file].0,
                        f.parsed[id.file].as_ref().expect("parsed").src(name)
                    )
                });
                let ty = r.fixture.and_then(|id| f.type_of(id)).map(|c| c.qual);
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
            f.called_def(maker.fixture.expect("fixture")),
            Some(("tests/test_a.py".into(), "build".into(), 2))
        );
        let lam = requests.iter().find(|r| r.param == "lam").expect("lam");
        assert_eq!(
            f.called_def(lam.fixture.expect("fixture")),
            Some(("tests/test_a.py".into(), "lam".into(), 8))
        );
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
}
