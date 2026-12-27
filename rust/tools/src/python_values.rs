//! What a called name holds, read from the code, on Pyrefly's answers (docs/RUST_MIGRATION.md,
//! "Step 5: Python's modules on Pyrefly"). A type checker types a decorated def as the def its
//! decorator's annotation keeps, and a value a call returns as a plain callable: neither names the
//! def Python runs. This module follows the value itself, from the name to the one def it is proven
//! to hold, and adds that def to the call's answer.
//!
//! - **A decorated def.** `@g` above `def f` binds `f` to `g(f)`, and `@g(args)` to `g(args)(f)`.
//!   When `g` returns a def nested in it, a call of `f` runs that def: the call keeps its edge to
//!   `f` and gains one to `g`. When `g` returns the function it is given, nothing changes.
//! - **A returned def.** `@route("/")` calls what `route("/")` returns, and `f(1)(2)` what `f(1)`
//!   does; a name bound once to such a call holds the def too, as does a class attribute.
//! - **The proof.** Every `return` of the called def gives the one same def, through
//!   `typing.cast`, `functools.update_wrapper` and `functools.wraps(...)`, and through the calls
//!   and the parameters it returns. A name bound twice, a parameter no call here fills, two
//!   returns that differ, a generator, or a value from outside the repo proves nothing: a missed
//!   edge, never a wrong one.
//! - **The receiver.** `x.m` is looked up on the class Pyrefly gives `x`, in its method resolution
//!   order, and the `self` of the method found is that class. `self.m` in a method whose receiver
//!   is not known is its own class's `m`, unless a class of the repo below it binds `m` again.
//! - **The node.** A def nested in a function is no node of the graph: the edge goes to the named
//!   symbol around it (docs/CODE_GRAPH.md, "Granularity").
use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

use tree_sitter::{Node, Parser};

use crate::contract::{ToolAnswer, ToolInput};
use crate::pytest_fixtures::{
    Import, Overlaid, Parsed, absolute_module, definition, dotted, imports_of, module_file, named,
    parameter_name, shifted,
};
use crate::python_types::PythonTypes;

#[path = "python_infer.rs"]
mod infer;
pub use infer::Infer;

/// How deep a value is followed through names, calls and returns.
const MAX_STEPS: u32 = 24;
/// How many expressions are read for one call site, over every branch: a def that calls itself
/// twice doubles the branches at each level, so the depth alone bounds nothing.
const MAX_WORK: u32 = 2_000;

/// The builtins that leave the function a call of the method runs as it was.
const PASS_THROUGH: [&str; 2] = ["staticmethod", "classmethod"];
const WRAPS: &str = "functools.wraps";
const UPDATE_WRAPPER: &str = "functools.update_wrapper";
/// `typing.cast(T, x)` returns `x` unchanged.
const CASTS: [&str; 2] = ["typing.cast", "typing_extensions.cast"];

type ClassId = (u64, u64);

/// A def or lambda of the repo a value is, with what its body sees: the class of the instance it is
/// looked up on, and the calls around it whose parameters it reads.
#[derive(Clone)]
struct Callable {
    file: usize,
    /// The byte the def or the lambda starts at.
    start: usize,
    receiver: Option<ClassId>,
    around: Option<Rc<Frame>>,
}

impl Callable {
    fn same(&self, other: &Callable) -> bool {
        (self.file, self.start) == (other.file, other.start)
    }
}

/// One call of a def: the values its parameters are given, where they are known.
struct Frame {
    file: usize,
    start: usize,
    receiver: Option<ClassId>,
    given: Vec<(String, Callable)>,
    /// The parameters that hold a value no call can run: a literal `None`, string, number or bool,
    /// given or left to its default.
    plain: Vec<String>,
    around: Option<Rc<Frame>>,
}

type Env = Option<Rc<Frame>>;

/// What one statement binds a name to, in a scope.
#[derive(Clone)]
pub(crate) enum Binding {
    /// A def, by the byte it starts at.
    Def(usize),
    /// `name = value`, by the value's bytes.
    Value(usize, usize),
    Import(Import),
    /// A class, a loop's target, a name another scope binds, or anything else.
    Other,
}

type Bindings = Rc<HashMap<String, Vec<Binding>>>;

/// A class body or another scope: its file and the byte it starts at.
type ScopeId = (usize, usize);

struct Values<'a> {
    input: &'a ToolInput<'a>,
    report: &'a dyn PythonTypes,
    second: Option<&'a Overlaid>,
    by_rel: HashMap<&'a str, usize>,
    parsed: Vec<Option<Parsed>>,
    /// The def of the repo each call resolves to alone, by its file and position.
    answered: HashMap<(usize, u32), usize>,
    /// Each scope's bindings, by its file and the byte it starts at.
    scopes: RefCell<HashMap<ScopeId, Bindings>>,
    /// Each class's attributes that its methods assign on their first parameter.
    assigned: RefCell<HashMap<ScopeId, Rc<Vec<String>>>>,
    /// The expressions read so far for the call site at hand.
    work: Cell<u32>,
    /// Which classes are inferred where the tool gives an instance no type (python_infer.rs).
    infer: Infer,
    cache: infer::InferCache,
}

/// Adds to each call's answer the def the called name holds, where it is proven to hold one the
/// answer lacks, and to a decorator's call the def its application runs.
pub fn answer_values(
    input: &ToolInput,
    report: &dyn PythonTypes,
    second: Option<&Overlaid>,
    answers: &mut [ToolAnswer],
    infer: Infer,
) {
    let values = Values::new(input, report, second, answers, infer);
    let mut nodes_of: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, n) in input.nodes.iter().enumerate() {
        nodes_of.entry(n.path.as_str()).or_default().push(i);
    }
    // The innermost node whose lines hold a line.
    let innermost = |file: usize, line: u32| -> Option<usize> {
        let nodes = nodes_of.get(input.files[file].0.as_str())?;
        let size = |i: usize| input.nodes[i].end - input.nodes[i].start;
        let fit = nodes
            .iter()
            .copied()
            .filter(|i| input.nodes[*i].start <= line && input.nodes[*i].end >= line);
        fit.min_by_key(|i| size(*i))
    };
    for (call, answer) in input.calls.iter().zip(answers.iter_mut()) {
        let Some(&file) = values.by_rel.get(call.path.as_str()) else {
            continue;
        };
        let Some(callee) = values.callee_at(file, call.pos, &call.name) else {
            continue;
        };
        let mut found: Vec<usize> = Vec::new();
        let around = outermost_line(callee).and_then(|line| innermost(file, line));
        let mut add = |held: Callable| {
            if let Some(line) = values.named_line(&held)
                && let Some(node) = innermost(held.file, line)
                && Some(node) != around
                && !found.contains(&node)
            {
                found.push(node);
            }
        };
        for held in values.held_at(file, callee) {
            add(held);
        }
        if found.is_empty() {
            continue;
        }
        match answer {
            ToolAnswer::Resolved { nodes, may } => {
                nodes.extend(
                    found
                        .iter()
                        .filter(|n| !nodes.contains(n))
                        .copied()
                        .collect::<Vec<_>>(),
                );
                for group in may.iter_mut() {
                    group.nodes.retain(|n| !nodes.contains(n));
                }
                may.retain(|g| !g.nodes.is_empty());
            }
            ToolAnswer::Unresolved { may, .. } => {
                let mut may = std::mem::take(may);
                for group in may.iter_mut() {
                    group.nodes.retain(|n| !found.contains(n));
                }
                may.retain(|g| !g.nodes.is_empty());
                *answer = ToolAnswer::Resolved { nodes: found, may };
            }
            _ => {}
        }
    }
}

/// The def or lambda that starts at a byte.
fn def_at(p: &Parsed, start: usize) -> Option<Node<'_>> {
    let mut n = p.tree.root_node().descendant_for_byte_range(start, start)?;
    while !(is_function(n) && n.start_byte() == start) {
        n = n.parent()?;
    }
    Some(n)
}

/// The largest node of exactly these bytes.
fn node_at(p: &Parsed, start: usize, end: usize) -> Option<Node<'_>> {
    let n = p.tree.root_node().descendant_for_byte_range(start, end)?;
    (n.start_byte() == start && n.end_byte() == end).then_some(n)
}

fn is_function(n: Node<'_>) -> bool {
    matches!(n.kind(), "function_definition" | "lambda")
}

/// The line of the named symbol code counts for: the def that holds it and that no function holds,
/// or the code's own def when no other does. None outside every def.
fn outermost_line(code: Node<'_>) -> Option<u32> {
    let mut def = is_function(code).then_some(code);
    let mut up = code.parent();
    while let Some(n) = up {
        if is_function(n) {
            def = Some(n);
        } else if n.kind() == "class_definition" {
            break;
        }
        up = n.parent();
    }
    Some(def?.start_position().row as u32 + 1)
}

pub(crate) fn is_async(p: &Parsed, def: Node<'_>) -> bool {
    def.kind() == "function_definition" && p.src(def).starts_with("async")
}

/// The decorators of a def, the top one first.
fn decorators_of(def: Node<'_>) -> Vec<Node<'_>> {
    def.parent()
        .filter(|p| p.kind() == "decorated_definition")
        .and_then(definition)
        .map(|(_, decorators)| decorators)
        .unwrap_or_default()
}

/// The names a def's parameters bind, in order.
fn parameters_of<'p>(p: &'p Parsed, def: Node<'_>) -> Vec<&'p str> {
    def.child_by_field_name("parameters")
        .into_iter()
        .flat_map(named)
        .filter_map(|n| parameter_name(p, n))
        .collect()
}

/// The parameters a def's positional arguments fill, in order: those before its `*args`, its bare
/// `*` or its `**kwargs`. And whether an `*args` takes the positional arguments past them.
fn positional_parameters<'p>(p: &'p Parsed, def: Node<'_>) -> (Vec<&'p str>, bool) {
    let mut out = Vec::new();
    for n in def
        .child_by_field_name("parameters")
        .into_iter()
        .flat_map(named)
    {
        // `*args: int` is a typed parameter around the splat.
        let inner = match n.kind() {
            "typed_parameter" => named(n).into_iter().next().unwrap_or(n),
            _ => n,
        };
        match inner.kind() {
            "list_splat_pattern" => return (out, true),
            "keyword_separator" | "dictionary_splat_pattern" => return (out, false),
            _ => out.extend(parameter_name(p, n)),
        }
    }
    (out, false)
}

/// The class whose body a def is written in.
fn class_around(def: Node<'_>) -> Option<Node<'_>> {
    let mut n = def.parent()?;
    loop {
        match n.kind() {
            "class_definition" => return Some(n),
            "function_definition" | "lambda" => return None,
            _ => n = n.parent()?,
        }
    }
}

/// The nodes a scope's own statements hold, in order: not those inside a def, a class or a lambda
/// nested in it, which are given themselves.
fn own_nodes(body: Node<'_>) -> Vec<Node<'_>> {
    let mut out = Vec::new();
    let mut stack = vec![body];
    while let Some(n) = stack.pop() {
        out.push(n);
        if n == body || !(is_function(n) || n.kind() == "class_definition") {
            stack.extend(named(n));
        }
    }
    out
}

/// The name of every identifier under a node.
fn names_under(p: &Parsed, node: Node<'_>) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![node];
    while let Some(n) = stack.pop() {
        if n.kind() == "identifier" {
            out.push(p.src(n).to_string());
        }
        // `x.a = 1` and `x[0] = 1` bind no name.
        if !matches!(n.kind(), "attribute" | "subscript") {
            stack.extend(named(n));
        }
    }
    out
}

/// What each name of a scope is bound to, by every statement that binds it.
pub(crate) fn bindings_of(p: &Parsed, body: Node<'_>) -> HashMap<String, Vec<Binding>> {
    let mut out: HashMap<String, Vec<Binding>> = HashMap::new();
    let mut bind = |name: String, to: Binding| out.entry(name).or_default().push(to);
    for n in own_nodes(body) {
        if n == body && n.kind() == "lambda" {
            continue;
        }
        match n.kind() {
            "function_definition" | "class_definition" if n != body => {
                // An `@overload` is a stub: the def after it binds the name.
                let stub = decorators_of(n).iter().any(|d| {
                    let expr = named(*d).into_iter().next().and_then(|e| dotted(p, e));
                    expr.is_some_and(|e| e.rsplit('.').next() == Some("overload"))
                });
                if let Some(name) = n.child_by_field_name("name").filter(|_| !stub) {
                    let to = match n.kind() {
                        "function_definition" => Binding::Def(n.start_byte()),
                        _ => Binding::Other,
                    };
                    bind(p.src(name).to_string(), to);
                }
                // A name a nested scope rebinds in this one.
                let mut stack = vec![n];
                while let Some(i) = stack.pop() {
                    if matches!(i.kind(), "nonlocal_statement" | "global_statement") {
                        for name in names_under(p, i) {
                            bind(name, Binding::Other);
                        }
                    }
                    stack.extend(named(i));
                }
            }
            "global_statement" | "nonlocal_statement" | "delete_statement" => {
                for name in names_under(p, n) {
                    bind(name, Binding::Other);
                }
            }
            "assignment" => {
                let (Some(left), right) = (
                    n.child_by_field_name("left"),
                    n.child_by_field_name("right"),
                ) else {
                    continue;
                };
                match right {
                    Some(r) if left.kind() == "identifier" => bind(
                        p.src(left).to_string(),
                        Binding::Value(r.start_byte(), r.end_byte()),
                    ),
                    Some(_) => {
                        for name in names_under(p, left) {
                            bind(name, Binding::Other);
                        }
                    }
                    // `name: T` binds nothing.
                    None => {}
                }
            }
            "augmented_assignment" | "for_statement" | "for_in_clause" => {
                for name in n
                    .child_by_field_name("left")
                    .map(|l| names_under(p, l))
                    .unwrap_or_default()
                {
                    bind(name, Binding::Other);
                }
            }
            "named_expression" | "as_pattern" | "case_pattern" => {
                let target = n
                    .child_by_field_name("name")
                    .or_else(|| n.child_by_field_name("alias"))
                    .unwrap_or(n);
                for name in names_under(p, target) {
                    bind(name, Binding::Other);
                }
            }
            "import_statement" | "import_from_statement" => {
                let mut imports = HashMap::new();
                one_import(p, n, &mut imports);
                for (name, import) in imports {
                    bind(name, Binding::Import(import));
                }
            }
            _ => {}
        }
    }
    out
}

/// The names one import statement binds.
fn one_import(p: &Parsed, statement: Node<'_>, into: &mut HashMap<String, Import>) {
    if let Some(block) = statement.parent() {
        let mut all = HashMap::new();
        imports_of(p, block, &mut all);
        let mut written = names_under(p, statement);
        written.sort();
        into.extend(
            all.into_iter()
                .filter(|(n, _)| written.binary_search(n).is_ok()),
        );
    }
}

/// The values a def's body returns, but `None`, which no call can run; None for a generator.
fn returned_values(def: Node<'_>) -> Option<Vec<Node<'_>>> {
    let body = def.child_by_field_name("body")?;
    if def.kind() == "lambda" {
        return Some(vec![body]);
    }
    let mut out = Vec::new();
    for n in own_nodes(body) {
        match n.kind() {
            "yield" => return None,
            "return_statement" => {
                out.extend(named(n).into_iter().next().filter(|v| v.kind() != "none"));
            }
            _ => {}
        }
    }
    Some(out)
}

/// The plain positional arguments a call is written with before any `*args`, and its named ones.
type Arguments<'t> = (Vec<Node<'t>>, Vec<(Node<'t>, Node<'t>)>);

fn arguments_of(call: Node<'_>) -> Arguments<'_> {
    let mut positional = Vec::new();
    let mut by_name = Vec::new();
    let mut open = true;
    for a in call
        .child_by_field_name("arguments")
        .into_iter()
        .flat_map(named)
    {
        match a.kind() {
            "list_splat" | "dictionary_splat" => open = false,
            "comment" => {}
            "keyword_argument" => {
                by_name.extend(
                    a.child_by_field_name("name")
                        .zip(a.child_by_field_name("value")),
                );
            }
            _ if open => positional.push(a),
            _ => {}
        }
    }
    (positional, by_name)
}

/// Whether a call is written with `*args` or `**kwargs`.
fn has_splat(call: Node<'_>) -> bool {
    call.child_by_field_name("arguments")
        .into_iter()
        .flat_map(named)
        .any(|a| matches!(a.kind(), "list_splat" | "dictionary_splat"))
}

/// A literal no call can run: `None`, a string, a number, `True` or `False`.
fn is_literal(n: Node<'_>) -> bool {
    matches!(
        n.kind(),
        "none" | "string" | "concatenated_string" | "integer" | "float" | "true" | "false"
    )
}

/// The parameters of a def written with a default, and the default.
fn defaults_of<'p, 't>(p: &'p Parsed, def: Node<'t>) -> Vec<(&'p str, Node<'t>)> {
    def.child_by_field_name("parameters")
        .into_iter()
        .flat_map(named)
        .filter(|n| matches!(n.kind(), "default_parameter" | "typed_default_parameter"))
        .filter_map(|n| Some((parameter_name(p, n)?, n.child_by_field_name("value")?)))
        .collect()
}

/// Whether the byte `at` of a def's body is in the body of an `if` whose condition `guard` holds.
fn in_guarded(def: Node<'_>, at: usize, guard: &dyn Fn(Node<'_>) -> bool) -> bool {
    let Some(mut n) = def.descendant_for_byte_range(at, at) else {
        return false;
    };
    while let Some(up) = n.parent() {
        if up == def {
            return false;
        }
        if up.kind() == "if_statement"
            && up.child_by_field_name("consequence") == Some(n)
            && up.child_by_field_name("condition").is_some_and(guard)
        {
            return true;
        }
        n = up;
    }
    false
}

impl<'a> Values<'a> {
    fn new(
        input: &'a ToolInput<'a>,
        report: &'a dyn PythonTypes,
        second: Option<&'a Overlaid>,
        answers: &[ToolAnswer],
        infer: Infer,
    ) -> Values<'a> {
        let mut parser = Parser::new();
        let _ = parser.set_language(&tree_sitter_python::LANGUAGE.into());
        let by_rel: HashMap<&str, usize> = input
            .files
            .iter()
            .enumerate()
            .map(|(i, (rel, _))| (rel.as_str(), i))
            .collect();
        let parsed = input
            .files
            .iter()
            .map(|(rel, text)| Parsed::new(&mut parser, rel, text))
            .collect();
        let mut answered = HashMap::new();
        for (call, answer) in input.calls.iter().zip(answers.iter()) {
            if let (Some(file), ToolAnswer::Resolved { nodes, .. }) =
                (by_rel.get(call.path.as_str()), answer)
                && let [node] = nodes[..]
            {
                answered.insert((*file, call.pos), node);
            }
        }
        Values {
            input,
            report,
            second,
            by_rel,
            parsed,
            answered,
            scopes: RefCell::default(),
            assigned: RefCell::default(),
            work: Cell::new(0),
            infer,
            cache: infer::InferCache::default(),
        }
    }

    /// The defs the call of a callee runs by what it holds: the callee's own value, and for
    /// `@g(args)` what `g(args)` gives, which is called with the def below. None once the work for
    /// the call site ran out, since what was not read could have changed the answer.
    fn held_at(&self, file: usize, callee: Node<'_>) -> Vec<Callable> {
        self.work.set(0);
        let mut held: Vec<Callable> = self.value(file, callee, &None, 0).into_iter().collect();
        if let Some(application) = callee.parent()
            && application.kind() == "call"
            && application
                .parent()
                .is_some_and(|p| p.kind() == "decorator")
        {
            held.extend(self.value(file, application, &None, 0));
        }
        if self.work.get() > MAX_WORK {
            held.clear();
        }
        held
    }

    fn p(&self, file: usize) -> Option<&Parsed> {
        self.parsed[file].as_ref()
    }

    /// The callee a graph's call is written with, the whole of `a.b` for its name `b`: the callee
    /// of a call, or the expression of a bare decorator.
    fn callee_at(&self, file: usize, pos: u32, name: &str) -> Option<Node<'_>> {
        let p = self.p(file)?;
        let start = p.to16.partition_point(|at| *at < pos);
        let mut n = p.tree.root_node().descendant_for_byte_range(start, start)?;
        loop {
            let parent = n.parent()?;
            let called = match parent.kind() {
                "call" => parent.child_by_field_name("function") == Some(n),
                "decorator" => n.kind() != "call",
                _ => false,
            };
            if called {
                let own = match n.kind() {
                    "attribute" => n.child_by_field_name("attribute")?,
                    _ => n,
                };
                if own.start_byte() == start && (own.kind() != "identifier" || p.src(own) == name) {
                    return Some(n);
                }
            }
            n = parent;
        }
    }

    /// The line of the named symbol a def counts for.
    fn named_line(&self, held: &Callable) -> Option<u32> {
        outermost_line(def_at(self.p(held.file)?, held.start)?)
    }

    fn scope(&self, file: usize, body: Node<'_>) -> Option<Bindings> {
        let key = (file, body.start_byte());
        if let Some(b) = self.scopes.borrow().get(&key) {
            return Some(b.clone());
        }
        let b = Rc::new(bindings_of(self.p(file)?, body));
        self.scopes.borrow_mut().insert(key, b.clone());
        Some(b)
    }

    /// The one def an expression's value is proven to be, with `env` the calls whose parameters it
    /// reads.
    fn value(&self, file: usize, expr: Node<'_>, env: &Env, steps: u32) -> Option<Callable> {
        if steps > MAX_STEPS || self.work.get() > MAX_WORK {
            return None;
        }
        self.work.set(self.work.get() + 1);
        let steps = steps + 1;
        match expr.kind() {
            "parenthesized_expression" => {
                self.value(file, named(expr).into_iter().next()?, env, steps)
            }
            "lambda" => Some(Callable {
                file,
                start: expr.start_byte(),
                receiver: None,
                around: env.clone(),
            }),
            "identifier" => self.name_value(file, expr, env, steps),
            "attribute" => self.attribute_value(file, expr, env, steps),
            "conditional_expression" => {
                let parts = named(expr);
                let [yes, _, no] = parts[..] else {
                    return None;
                };
                let a = self.value(file, yes, env, steps)?;
                let b = self.value(file, no, env, steps)?;
                a.same(&b).then_some(a)
            }
            "call" => self.call_value(file, expr, false, env, steps),
            "await" => {
                let call = named(expr)
                    .into_iter()
                    .next()
                    .filter(|c| c.kind() == "call")?;
                self.call_value(file, call, true, env, steps)
            }
            _ => None,
        }
    }

    fn call_value(
        &self,
        file: usize,
        call: Node<'_>,
        awaited: bool,
        env: &Env,
        steps: u32,
    ) -> Option<Callable> {
        let callee = call.child_by_field_name("function")?;
        let (positional, by_name) = arguments_of(call);
        // The standard library's calls that give back the function they are given.
        if let Some(name) = self.standard(file, callee) {
            let given = if name == UPDATE_WRAPPER {
                positional.first()
            } else if CASTS.contains(&name.as_str()) {
                positional.get(1)
            } else {
                None
            };
            return self.value(file, *given?, env, steps);
        }
        if callee.kind() == "call"
            && callee
                .child_by_field_name("function")
                .and_then(|f| self.standard(file, f))
                .is_some_and(|name| name == WRAPS)
        {
            return self.value(file, *positional.first()?, env, steps);
        }
        let called = self.value(file, callee, env, steps)?;
        let p = self.p(called.file)?;
        let def = def_at(p, called.start)?;
        let (mut parameters, takes_rest) = positional_parameters(p, def);
        // Every parameter a positional argument may fill, the first one included: the others are
        // keyword-only.
        let listed = parameters.clone();
        // Looked up on an instance or a class, the first parameter is filled by the lookup.
        if callee.kind() == "attribute"
            && called.receiver.is_some()
            && !parameters.is_empty()
            && !self.is_static(called.file, def)
            && !self.on_class(file, callee)
        {
            parameters.remove(0);
        }
        // More positional arguments than the def takes: the call raises TypeError, and gives nothing.
        if !takes_rest && positional.len() > parameters.len() {
            return None;
        }
        let mut given = Vec::new();
        for (name, argument) in parameters.iter().zip(&positional) {
            if let Some(v) = self.value(file, *argument, env, steps) {
                given.push((name.to_string(), v));
            }
        }
        let here = self.p(file)?;
        for (name, argument) in &by_name {
            if let Some(v) = self.value(file, *argument, env, steps) {
                given.push((here.src(*name).to_string(), v));
            }
        }
        let mut plain: Vec<String> = Vec::new();
        for (name, argument) in parameters.iter().zip(&positional) {
            if self.is_plain(file, *argument, env) {
                plain.push(name.to_string());
            }
        }
        for (name, argument) in &by_name {
            if self.is_plain(file, *argument, env) {
                plain.push(here.src(*name).to_string());
            }
        }
        // A parameter left to its literal default, where no `*args` or `**kwargs` may fill it: one
        // past the positional arguments, or a keyword-only one, not named in the call.
        if !has_splat(call) {
            let named_here: Vec<&str> = by_name.iter().map(|(n, _)| here.src(*n)).collect();
            for (name, default) in defaults_of(p, def) {
                // The first parameter a lookup fills is listed, but at no place of the call.
                let past = match parameters.iter().position(|x| *x == name) {
                    Some(at) => at >= positional.len(),
                    None => !listed.contains(&name),
                };
                if past && !named_here.contains(&name) && is_literal(default) {
                    plain.push(name.to_string());
                }
            }
        }
        self.returned(&called, given, plain, awaited, steps)
    }

    /// Whether `C.m` is written on the class itself.
    fn on_class(&self, file: usize, attribute: Node<'_>) -> bool {
        attribute
            .child_by_field_name("object")
            .and_then(|o| self.type_of(file, o))
            .is_some_and(|t| t.starts_with("type["))
    }

    fn is_static(&self, file: usize, def: Node<'_>) -> bool {
        let Some(p) = self.p(file) else {
            return false;
        };
        decorators_of(def).iter().any(|d| {
            named(*d)
                .first()
                .is_some_and(|e| p.src(*e) == PASS_THROUGH[0])
        })
    }

    /// The one def every value a call of `called` returns is.
    fn returned(
        &self,
        called: &Callable,
        given: Vec<(String, Callable)>,
        plain: Vec<String>,
        awaited: bool,
        steps: u32,
    ) -> Option<Callable> {
        if steps > MAX_STEPS {
            return None;
        }
        let p = self.p(called.file)?;
        let def = def_at(p, called.start)?;
        if is_async(p, def) != awaited {
            return None;
        }
        let env = Some(Rc::new(Frame {
            file: called.file,
            start: called.start,
            receiver: called.receiver,
            given,
            plain,
            around: called.around.clone(),
        }));
        let mut held: Option<Callable> = None;
        let plain = env.as_ref().map(|f| f.plain.as_slice()).unwrap_or_default();
        for v in returned_values(def)? {
            if self.not_taken(called.file, def, v, plain) {
                continue;
            }
            let found = self.value(called.file, v, &env, steps)?;
            if held.as_ref().is_some_and(|h| !h.same(&found)) {
                return None;
            }
            held = Some(found);
        }
        held
    }

    /// What a def's name holds once its decorators ran.
    fn decorated(
        &self,
        file: usize,
        def: Node<'_>,
        receiver: Option<ClassId>,
        env: &Env,
        steps: u32,
    ) -> Option<Callable> {
        let p = self.p(file)?;
        // What the decorators below gave; None once one is not proven, until one above it returns
        // the same def whatever it is given.
        let mut held = Some(Callable {
            file,
            start: def.start_byte(),
            receiver,
            around: env.clone(),
        });
        // The one nearest the def is applied first.
        for decorator in decorators_of(def).into_iter().rev() {
            let expr = named(decorator).into_iter().next()?;
            if expr.kind() == "identifier"
                && PASS_THROUGH.contains(&p.src(expr))
                && self.is_builtin(file, expr)
            {
                continue;
            }
            if expr.kind() == "call"
                && expr
                    .child_by_field_name("function")
                    .and_then(|f| self.standard(file, f))
                    .is_some_and(|name| name == WRAPS)
            {
                continue;
            }
            held = self
                .applied(file, expr, held, env, steps)
                .map(|h| Callable { receiver, ..h });
        }
        held
    }

    /// What a decorator's expression gives for the def it is applied to.
    fn applied(
        &self,
        file: usize,
        decorator: Node<'_>,
        to: Option<Callable>,
        env: &Env,
        steps: u32,
    ) -> Option<Callable> {
        let applier = self.value(file, decorator, env, steps)?;
        let p = self.p(applier.file)?;
        let (parameters, _) = positional_parameters(p, def_at(p, applier.start)?);
        let bound = decorator.kind() == "attribute" && applier.receiver.is_some();
        let first = parameters.get(usize::from(bound))?;
        let given = to.map(|v| (first.to_string(), v)).into_iter().collect();
        self.returned(&applier, given, Vec::new(), false, steps)
    }

    /// Whether an argument is a value no call can run: a literal, or a parameter of the def around
    /// the call that holds one and that its body binds nowhere.
    fn is_plain(&self, file: usize, argument: Node<'_>, env: &Env) -> bool {
        if is_literal(argument) {
            return true;
        }
        let (Some(p), Some(frame)) = (self.p(file), env.as_ref()) else {
            return false;
        };
        let text = p.src(argument);
        let mut up = argument.parent();
        while let Some(n) = up {
            if is_function(n) {
                return argument.kind() == "identifier"
                    && frame.file == file
                    && frame.start == n.start_byte()
                    && frame.plain.iter().any(|x| x == text)
                    && self
                        .scope(file, n.child_by_field_name("body").unwrap_or(n))
                        .is_some_and(|b| !b.contains_key(text));
            }
            up = n.parent();
        }
        false
    }

    /// Whether Python never reaches a value a def returns, for the parameters that hold a value no
    /// call can run: the value is in the body of an `if callable(x):` with `x` such a parameter,
    /// as `callable` of such a value is `False`; or of an `if y is not None:`, with each binding of
    /// the def's local `y` a `None` or in the body of such an `if callable(x):`. click's
    /// `@click.group()` gives `group` no `name`, so `group` returns `command(name, ...)`, whose
    /// `func` stays `None`, so `command` returns its nested `decorator`.
    fn not_taken(&self, file: usize, def: Node<'_>, value: Node<'_>, plain: &[String]) -> bool {
        let Some(p) = self.p(file) else {
            return false;
        };
        let Some(body) = def.child_by_field_name("body") else {
            return false;
        };
        let Some(bindings) = self.scope(file, body) else {
            return false;
        };
        let false_callable = |test: Node<'_>| -> bool {
            if test.kind() != "call" {
                return false;
            }
            let (Some(f), Some(args)) = (
                test.child_by_field_name("function"),
                test.child_by_field_name("arguments"),
            ) else {
                return false;
            };
            let [x] = named(args)[..] else {
                return false;
            };
            f.kind() == "identifier"
                && p.src(f) == "callable"
                && self.is_builtin(file, f)
                && x.kind() == "identifier"
                && plain.iter().any(|n| n == p.src(x))
                && bindings.get(p.src(x)).is_none_or(|bs| {
                    bs.iter().all(|b| match b {
                        Binding::Value(s, _) => in_guarded(def, *s, &|t| {
                            t.kind() == "call" && p.src(t) == format!("callable({})", p.src(x))
                        }),
                        _ => false,
                    })
                })
        };
        let false_not_none = |test: Node<'_>| -> bool {
            let parts = named(test);
            let [left, right] = parts[..] else {
                return false;
            };
            if test.kind() != "comparison_operator"
                || left.kind() != "identifier"
                || right.kind() != "none"
                || !p.src(test)[p.src(left).len()..]
                    .trim_start()
                    .starts_with("is not")
                || parameters_of(p, def).contains(&p.src(left))
            {
                return false;
            }
            bindings.get(p.src(left)).is_some_and(|bs| {
                bs.iter().all(|b| match b {
                    Binding::Value(s, e) => {
                        p.text.get(*s..*e) == Some("None") || in_guarded(def, *s, &false_callable)
                    }
                    _ => false,
                })
            })
        };
        let mut n = value;
        while let Some(up) = n.parent() {
            if up == body {
                break;
            }
            if up.kind() == "if_statement"
                && up.child_by_field_name("consequence") == Some(n)
                && let Some(test) = up.child_by_field_name("condition")
                && (false_callable(test) || false_not_none(test))
            {
                return true;
            }
            n = up;
        }
        false
    }

    /// Whether a name is bound in no scope around it.
    fn is_builtin(&self, file: usize, name: Node<'_>) -> bool {
        let Some(p) = self.p(file) else {
            return false;
        };
        let text = p.src(name);
        let mut up = Some(name);
        while let Some(n) = up {
            if (matches!(n.kind(), "module" | "class_definition") || is_function(n))
                && self
                    .scope(file, n.child_by_field_name("body").unwrap_or(n))
                    .is_none_or(|b| b.contains_key(text))
            {
                return false;
            }
            up = n.parent();
        }
        true
    }

    /// The dotted name of an installed or standard module's function an expression names by the
    /// file's imports, as `functools.wraps`.
    fn standard(&self, file: usize, expr: Node<'_>) -> Option<String> {
        let p = self.p(file)?;
        let name = dotted(p, expr)?;
        let (head, rest) = match name.split_once('.') {
            Some((h, r)) => (h, Some(r)),
            None => (name.as_str(), None),
        };
        let scope = self.scope(file, p.tree.root_node())?;
        let [Binding::Import(import)] = &scope.get(head)?[..] else {
            return None;
        };
        let full = match (import, rest) {
            (Import::Name { module, name }, None) => format!("{module}.{name}"),
            (Import::Module { module, .. }, Some(rest)) => format!("{module}.{rest}"),
            _ => return None,
        };
        (full == WRAPS || full == UPDATE_WRAPPER || CASTS.contains(&full.as_str())).then_some(full)
    }

    /// What a name holds, looked up from where it is written, outward.
    fn name_value(&self, file: usize, name: Node<'_>, env: &Env, steps: u32) -> Option<Callable> {
        let p = self.p(file)?;
        let text = p.src(name);
        let mut crossed = false;
        let mut up = name.parent();
        while let Some(n) = up {
            match n.kind() {
                "function_definition" | "lambda" => {
                    let body = n.child_by_field_name("body")?;
                    // A default or an annotation is read where the def is written.
                    if name.start_byte() >= body.start_byte() {
                        crossed = true;
                        let scope = self.scope(file, body)?;
                        if parameters_of(p, n).contains(&text) {
                            if scope.contains_key(text) {
                                return None;
                            }
                            let mut frame = env.as_ref();
                            while let Some(f) = frame {
                                if (f.file, f.start) == (file, n.start_byte()) {
                                    return f
                                        .given
                                        .iter()
                                        .find(|(k, _)| k == text)
                                        .map(|(_, v)| v.clone());
                                }
                                frame = f.around.as_ref();
                            }
                            return None;
                        }
                        if let Some(b) = scope.get(text) {
                            return self.bound(file, b, None, env, steps);
                        }
                    }
                }
                // A class's names are seen in its own body alone, not in a def or a class inside it.
                "class_definition" if !crossed => {
                    let body = n.child_by_field_name("body")?;
                    if name.start_byte() >= body.start_byte() {
                        crossed = true;
                        if let Some(b) = self.scope(file, body)?.get(text) {
                            return self.bound(file, b, None, env, steps);
                        }
                    }
                }
                _ => {}
            }
            up = n.parent();
        }
        self.module_value(file, text, steps)
    }

    /// What a module's name holds.
    fn module_value(&self, file: usize, name: &str, steps: u32) -> Option<Callable> {
        if steps > MAX_STEPS {
            return None;
        }
        let scope = self.scope(file, self.p(file)?.tree.root_node())?;
        self.bound(file, scope.get(name)?, None, &None, steps + 1)
    }

    /// What the one binding of a name gives it.
    fn bound(
        &self,
        file: usize,
        bindings: &[Binding],
        receiver: Option<ClassId>,
        env: &Env,
        steps: u32,
    ) -> Option<Callable> {
        let [binding] = bindings else {
            return None;
        };
        let p = self.p(file)?;
        match binding {
            Binding::Def(start) => self.decorated(file, def_at(p, *start)?, receiver, env, steps),
            Binding::Value(start, end) => self.value(file, node_at(p, *start, *end)?, env, steps),
            Binding::Import(Import::Name { module, name }) => {
                let from = module_file(&self.by_rel, module, &p.rel)?;
                if from == file {
                    return None;
                }
                self.module_value(from, name, steps)
            }
            _ => None,
        }
    }

    /// The type Pyrefly gives an expression: in its first run, else in the second.
    fn type_of(&self, file: usize, expr: Node<'_>) -> Option<Cow<'_, str>> {
        let p = self.p(file)?;
        let at = |byte: usize| {
            if p.text.is_ascii() {
                byte
            } else {
                p.text[..byte].chars().count()
            }
        };
        let (start, end) = (at(expr.start_byte()), at(expr.end_byte()));
        let first = self.report.type_at(&p.rel, start, end);
        if first.as_deref().is_some_and(|t| t != "Unknown") {
            return first;
        }
        let second = self.second?;
        let moved = |byte: usize, char: usize| {
            let at = p.to16[byte];
            let by = second.shifts.get(&p.rel).map_or(0, |s| shifted(at, s) - at);
            char + by as usize
        };
        second.report.type_at(
            &p.rel,
            moved(expr.start_byte(), start),
            moved(expr.end_byte(), end),
        )
    }

    /// The class of the repo an expression is an instance of, or is itself.
    fn class_of(&self, file: usize, expr: Node<'_>) -> Option<ClassId> {
        let written = self.type_of(file, expr)?;
        let ty: &str = &written;
        let ty = ty
            .strip_prefix("type[")
            .and_then(|t| t.strip_suffix(']'))
            .unwrap_or(ty);
        self.report.class_of_type(ty)
    }

    /// What `object.name` holds.
    fn attribute_value(
        &self,
        file: usize,
        expr: Node<'_>,
        env: &Env,
        steps: u32,
    ) -> Option<Callable> {
        let p = self.p(file)?;
        let object = expr.child_by_field_name("object")?;
        let attribute = expr.child_by_field_name("attribute")?;
        let name = p.src(attribute);
        if object.kind() == "identifier"
            && let Some((method, class)) = self.own_instance(file, object)
        {
            // The class of the instance the method around runs on, when a call here gives it.
            let mut frame = env.as_ref();
            while let Some(f) = frame {
                if (f.file, f.start) == (file, method) {
                    if let Some(receiver) = f.receiver {
                        return self.member(receiver, name, steps);
                    }
                    break;
                }
                frame = f.around.as_ref();
            }
            if self.bound_below(class, name) {
                return None;
            }
            return self.member(class, name, steps);
        }
        if let Some(class) = self.class_of(file, object) {
            return self.member(class, name, steps);
        }
        if let Some(class) = self.inferred_receiver(file, object, name, steps) {
            return self.member(class, name, steps);
        }
        if let Some(module) = self.module_of(file, object) {
            return self.module_value(module, name, steps);
        }
        // The def Pyrefly answers the call of `object.name` with.
        let node = *self.answered.get(&(file, p.to16[attribute.start_byte()]))?;
        let node = &self.input.nodes[node];
        let other = *self.by_rel.get(node.path.as_str())?;
        let q = self.p(other)?;
        let mut at = q.tree.root_node().descendant_for_point_range(
            tree_sitter::Point::new(node.start as usize - 1, 0),
            tree_sitter::Point::new(node.end as usize - 1, 0),
        )?;
        let mut stack = vec![at];
        while let Some(n) = stack.pop() {
            let rows = (
                n.start_position().row as u32 + 1,
                n.end_position().row as u32 + 1,
            );
            if rows.0 > node.end || rows.1 < node.start {
                continue;
            }
            if let Some((def, _)) = definition(n)
                && rows.0 == node.start
                && def.kind() == "function_definition"
                && def.child_by_field_name("name").map(|x| q.src(x)) == Some(node.name.as_str())
            {
                at = def;
                return self.decorated(other, at, None, &None, steps);
            }
            stack.extend(named(n));
        }
        None
    }

    /// The method a name is the first parameter of, `self` or `cls`, with that method's class; None
    /// for any other name, or one the method binds again.
    fn own_instance(&self, file: usize, name: Node<'_>) -> Option<(usize, ClassId)> {
        let p = self.p(file)?;
        let text = p.src(name);
        let mut up = name.parent();
        while let Some(n) = up {
            if is_function(n) {
                let body = n.child_by_field_name("body")?;
                let parameters = parameters_of(p, n);
                let rebound = self.scope(file, body)?.contains_key(text);
                if rebound || parameters.contains(&text) {
                    let class = class_around(n)?;
                    if rebound || parameters[0] != text || self.is_static(file, n) {
                        return None;
                    }
                    let line = class.child_by_field_name("name")?.start_position().row as u32 + 1;
                    let class = self.report.class_written_at(&p.rel, line)?;
                    return Some((n.start_byte(), class));
                }
            }
            up = n.parent();
        }
        None
    }

    /// The body of a class of the repo, with its file.
    fn class_body(&self, class: ClassId) -> Option<(usize, Node<'_>)> {
        let (rel, name, line) = self.report.class_place(class)?;
        let file = *self.by_rel.get(rel)?;
        let p = self.p(file)?;
        let row = line as usize - 1;
        let mut stack = vec![p.tree.root_node()];
        while let Some(n) = stack.pop() {
            if n.start_position().row > row || n.end_position().row < row {
                continue;
            }
            if n.kind() == "class_definition"
                && let Some(own) = n.child_by_field_name("name")
                && own.start_position().row == row
                && p.src(own) == name
            {
                return Some((file, n.child_by_field_name("body")?));
            }
            stack.extend(named(n));
        }
        None
    }

    /// The attributes a class's methods assign on their first parameter, as `self.run = run`.
    fn assigned_on_self(&self, file: usize, body: Node<'_>) -> Rc<Vec<String>> {
        let key = (file, body.start_byte());
        if let Some(a) = self.assigned.borrow().get(&key) {
            return a.clone();
        }
        let mut out = Vec::new();
        if let Some(p) = self.p(file) {
            let methods = named(body)
                .into_iter()
                .filter_map(definition)
                .filter(|(d, _)| d.kind() == "function_definition");
            for (method, _) in methods {
                let own = parameters_of(p, method).first().copied();
                let mut stack = vec![method];
                while let Some(n) = stack.pop() {
                    stack.extend(named(n));
                    let assigns = matches!(n.kind(), "assignment" | "augmented_assignment");
                    let mut targets: Vec<Node> = n
                        .child_by_field_name("left")
                        .filter(|_| assigns)
                        .into_iter()
                        .collect();
                    while let Some(t) = targets.pop() {
                        if t.kind() != "attribute" {
                            targets.extend(named(t));
                        } else if t.child_by_field_name("object").map(|o| p.src(o)) == own
                            && let Some(a) = t.child_by_field_name("attribute")
                        {
                            out.push(p.src(a).to_string());
                        }
                    }
                }
            }
        }
        let out = Rc::new(out);
        self.assigned.borrow_mut().insert(key, out.clone());
        out
    }

    /// Whether a class of the repo below this one binds the attribute again.
    fn bound_below(&self, class: ClassId, name: &str) -> bool {
        self.report.classes_below(class).into_iter().any(|c| {
            self.class_body(c).is_none_or(|(file, body)| {
                self.scope(file, body).is_none_or(|b| b.contains_key(name))
                    || self.assigned_on_self(file, body).iter().any(|a| a == name)
            })
        })
    }

    /// What an attribute of a class's instances holds: the first class of its method resolution
    /// order that binds it in its body, with no method there assigning it on the instance.
    fn member(&self, class: ClassId, name: &str, steps: u32) -> Option<Callable> {
        for c in self.report.order_of(class) {
            let (file, body) = self.class_body(c)?;
            if self.assigned_on_self(file, body).iter().any(|a| a == name) {
                return None;
            }
            if let Some(b) = self.scope(file, body)?.get(name) {
                return self.bound(file, b, Some(class), &None, steps);
            }
        }
        None
    }

    /// The repo file of the module an expression names by the file's imports.
    fn module_of(&self, file: usize, expr: Node<'_>) -> Option<usize> {
        let p = self.p(file)?;
        let name = dotted(p, expr)?;
        let head = name.split('.').next()?;
        let scope = self.scope(file, p.tree.root_node())?;
        let [Binding::Import(import)] = &scope.get(head)?[..] else {
            return None;
        };
        let rest = name.strip_prefix(head)?;
        let module = match import {
            Import::Module {
                module,
                alias: true,
            } => format!("{module}{rest}"),
            Import::Module { alias: false, .. } => name.clone(),
            Import::Name { module, name } => {
                let dot = if module.is_empty() { "" } else { "." };
                format!("{module}{dot}{name}{rest}")
            }
        };
        module_file(&self.by_rel, &absolute_module(&p.rel, &module), &p.rel)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::contract::{ToolCall, ToolNode};
    use crate::python_init::Constructions;

    /// A type checker's answers for one file, `app.py`, module `app`, read from its classes: a
    /// class's name is typed `type[app.Name]`, the order of a class is its bases', depth first, and
    /// `typed` gives the type of the other expressions it names, by their text.
    pub(crate) struct Classes {
        text: String,
        /// Each class: its name, the line of its name and the names of its bases.
        classes: Vec<(String, u32, Vec<String>)>,
        typed: Vec<(String, String)>,
        /// Whether a class's name is typed, as ty types it; Pyrefly's report types few names.
        names_typed: bool,
    }

    impl Classes {
        pub(crate) fn new(text: &str, typed: &[(&str, &str)]) -> Classes {
            let mut parser = Parser::new();
            let _ = parser.set_language(&tree_sitter_python::LANGUAGE.into());
            let p = Parsed::new(&mut parser, "app.py", text).expect("parsed");
            let mut classes = Vec::new();
            let mut stack = vec![p.tree.root_node()];
            while let Some(n) = stack.pop() {
                if n.kind() == "class_definition"
                    && let Some(name) = n.child_by_field_name("name")
                {
                    let bases = n
                        .child_by_field_name("superclasses")
                        .into_iter()
                        .flat_map(named)
                        .filter(|b| b.kind() == "identifier")
                        .map(|b| p.src(b).to_string())
                        .collect();
                    let line = name.start_position().row as u32 + 1;
                    classes.push((p.src(name).to_string(), line, bases));
                }
                stack.extend(named(n));
            }
            classes.sort_by_key(|c| c.1);
            let typed = typed
                .iter()
                .map(|(e, t)| (e.to_string(), t.to_string()))
                .collect();
            Classes {
                text: text.to_string(),
                classes,
                typed,
                names_typed: true,
            }
        }

        /// The same answers, with no class's name typed.
        pub(crate) fn names_untyped(self) -> Classes {
            Classes {
                names_typed: false,
                ..self
            }
        }

        fn id(&self, name: &str) -> Option<ClassId> {
            let i = self.classes.iter().position(|c| c.0 == name)?;
            Some((0, i as u64))
        }
    }

    impl PythonTypes for Classes {
        fn module_name(&self, _: &str) -> Option<&str> {
            Some("app")
        }
        fn is_repo_module(&self, module: &str) -> bool {
            module == "app"
        }
        fn type_at(&self, _: &str, start: usize, end: usize) -> Option<Cow<'_, str>> {
            let written = self.text.get(start..end)?;
            if self.id(written).is_some() && self.names_typed {
                return Some(Cow::Owned(format!("type[app.{written}]")));
            }
            let (_, ty) = self.typed.iter().find(|(e, _)| e == written)?;
            Some(Cow::Borrowed(ty))
        }
        fn class_of_type(&self, ty: &str) -> Option<ClassId> {
            self.id(ty.strip_prefix("app.")?)
        }
        fn class_place(&self, class: ClassId) -> Option<(&str, &str, u32)> {
            let (name, line, _) = self.classes.get(class.1 as usize)?;
            Some(("app.py", name, *line))
        }
        fn class_written_at(&self, _: &str, line: u32) -> Option<ClassId> {
            let i = self.classes.iter().position(|c| c.1 == line)?;
            Some((0, i as u64))
        }
        fn classes_below(&self, class: ClassId) -> Vec<ClassId> {
            (0..self.classes.len() as u64)
                .map(|i| (0, i))
                .filter(|c| *c != class && self.order_of(*c).contains(&class))
                .collect()
        }
        fn order_of(&self, class: ClassId) -> Vec<ClassId> {
            let mut out = vec![class];
            let mut i = 0;
            while i < out.len() {
                let (_, _, bases) = &self.classes[out[i].1 as usize];
                for b in bases {
                    if let Some(id) = self.id(b)
                        && !out.contains(&id)
                    {
                        out.push(id);
                    }
                }
                i += 1;
            }
            out
        }
        fn library_class(&self, _: ClassId) -> Option<&(String, String)> {
            None
        }
        fn library_classes(&self) -> Vec<&(String, String)> {
            Vec::new()
        }
        fn library_sources(&self, _: &str) -> Vec<&str> {
            Vec::new()
        }
        fn method_node(&self, _: &[ToolNode], _: &str, _: &str, _: &str) -> Option<usize> {
            None
        }
        fn answer_calls(
            &self,
            _: &[ToolNode],
            _: &[ToolCall],
            _: &[(String, String)],
            _: &Constructions,
        ) -> Vec<ToolAnswer> {
            Vec::new()
        }
    }

    /// For the call whose name starts at `needle` in one file, on a tool's answers and with the
    /// inferring modules chosen: the lines of the defs it holds.
    pub(crate) fn held_with(
        text: &str,
        needle: &str,
        report: &dyn PythonTypes,
        infer: Infer,
    ) -> Vec<usize> {
        let at = text.find(needle).expect("the call is written");
        let name: String = text[at..]
            .chars()
            .take_while(|c| c.is_alphanumeric() || *c == '_')
            .collect();
        let no_read = |_: &str| None;
        let input = ToolInput {
            files: vec![("app.py".into(), text.into())],
            configs: Vec::new(),
            read: &no_read,
            nodes: Vec::<ToolNode>::new(),
            calls: Vec::<ToolCall>::new(),
            fields: None,
            accesses: None,
        };
        let values = Values::new(&input, report, None, &[], infer);
        let callee = values.callee_at(0, at as u32, &name).expect("a callee");
        values
            .held_at(0, callee)
            .iter()
            .map(|h| text[..h.start].matches('\n').count() + 1)
            .collect()
    }

    /// For the call whose name starts at `needle` in one file: the lines of the defs it holds, and
    /// how many expressions were read to find them.
    fn held(text: &str, needle: &str) -> (Vec<usize>, u32) {
        let at = text.find(needle).expect("the call is written");
        let name: String = text[at..]
            .chars()
            .take_while(|c| c.is_alphanumeric() || *c == '_')
            .collect();
        let no_read = |_: &str| None;
        let input = ToolInput {
            files: vec![("app.py".into(), text.into())],
            configs: Vec::new(),
            read: &no_read,
            nodes: Vec::<ToolNode>::new(),
            calls: Vec::<ToolCall>::new(),
            fields: None,
            accesses: None,
        };
        let report = crate::pyrefly::Report::default();
        let values = Values::new(&input, &report, None, &[], Infer::OFF);
        let callee = values.callee_at(0, at as u32, &name).expect("a callee");
        let lines = values
            .held_at(0, callee)
            .iter()
            .map(|h| text[..h.start].matches('\n').count() + 1)
            .collect();
        (lines, values.work.get())
    }

    #[test]
    fn a_def_that_calls_itself_twice_is_read_a_bounded_number_of_times() {
        for body in [
            "comp(comp(f, None), comp(g, None))",
            "comp(comp(f, None), comp(g, comp(f, g)))",
        ] {
            let text = format!(
                "def a(x):\n    return x\ndef comp(f, g):\n    if g is None:\n        return f\n    return {body}\nfn = comp(a, a)\nfn(1)\n"
            );
            let (lines, work) = held(&text, "fn(1)");
            assert!(work < 10_000, "{body}: {work}");
            assert!(lines.is_empty(), "{body}: {lines:?}");
        }
    }

    #[test]
    fn each_call_site_has_the_whole_bound_to_itself() {
        let text = "def a(x):\n    return x\ndef same(f):\n    return f\nfn = same(same(same(a)))\nfn(1)\n";
        let (lines, work) = held(text, "fn(1)");
        assert_eq!(lines, [1]);
        assert!(work < 100, "{work}");
    }

    /// click's `group` and `command`, cut to what decides what they return.
    const CLICK: &str = "def command(name=None, cls=None, **attrs):\n    func = None\n    if callable(name):\n        func = name\n        name = None\n    def decorator(f):\n        return cls(name, f)\n    if func is not None:\n        return decorator(func)\n    return decorator\ndef group(name=None, cls=None, **attrs):\n    if callable(name):\n        return command(cls=cls, **attrs)(name)\n    return command(name, cls, **attrs)\n";

    #[test]
    fn a_return_under_callable_of_a_literal_is_never_reached() {
        // `callable(None)` and `callable("name")` are False, so `group` returns `command(...)`,
        // `func` stays None, and `command` returns `decorator`, which the `@` applies.
        for used in [
            "@group()",
            "@group(\"name\")",
            "@group(name=\"n\", cls=1)",
            "@command()",
        ] {
            let text = format!("{CLICK}{used}\ndef cli():\n    pass\n");
            // The callee's own def, and the nested `decorator` its application runs.
            assert!(held(&text, &used[1..]).0.contains(&6), "{used}");
        }
    }

    #[test]
    fn a_return_under_callable_of_what_may_be_a_def_is_still_read() {
        // A def given, a name that may hold anything, a splat that may give `name`, and a
        // `callable` the module binds itself: either return may be reached, so nothing is proven.
        for (head, used) in [
            ("", "@group(print)"),
            ("x = 1\n", "@group(x)"),
            ("", "@group(**{})"),
            ("def callable(x):\n    return False\n", "@group()"),
        ] {
            let text = format!("{head}{CLICK}{used}\ndef cli():\n    pass\n");
            let lines = held(&text, &used[1..]).0;
            let decorator = 6 + head.matches('\n').count();
            assert!(!lines.contains(&decorator), "{used}: {lines:?}");
        }
    }

    /// `pick` returns `a` when its keyword-only `name` holds a def, and `b` otherwise.
    const PICK: &str = "def a(f):\n    return f\ndef b(f):\n    return f\ndef pick(*xs, name=None):\n    if callable(name):\n        return a\n    return b\n";

    /// The lines of the defs a decorator call of `pick` holds, with `head` replacing its `def` line.
    fn picked(head: &str, used: &str) -> Vec<usize> {
        let pick = PICK.replace("def pick(*xs, name=None):", head);
        let text = format!("{pick}{used}\ndef run():\n    pass\n");
        held(&text, &used[1..]).0
    }

    #[test]
    fn a_positional_argument_is_never_given_to_a_parameter_past_args() {
        let head = "def pick(*xs, name=None):";
        // `2` goes into `xs` and `name` holds `a`, so `return a` may be reached: `b` is not proven.
        for used in ["@pick(1, 2, name=a)", "@pick(name=a)", "@pick(1, name=a)"] {
            assert_eq!(picked(head, used), [5], "{used}");
        }
        // `name` a literal, given or left to its default: `callable` is False, so `pick` gives `b`.
        for used in [
            "@pick(1, 2, name=\"x\")",
            "@pick(name=\"x\")",
            "@pick(1, 2)",
            "@pick()",
        ] {
            assert_eq!(picked(head, used), [5, 3], "{used}");
        }
        // Typed `*args` ends the positional parameters too.
        assert_eq!(
            picked("def pick(*xs: int, name=None):", "@pick(1, 2, name=a)"),
            [5]
        );
    }

    #[test]
    fn a_parameter_past_args_is_never_given_a_positional_def() {
        // `a` goes into `xs`; `f` stays None, so the `@` applies no def.
        let text = "def a(g):\n    return g\ndef give(*xs, f=None):\n    return f\n@give(1, a)\ndef run():\n    pass\n";
        assert_eq!(held(text, "give(1, a)").0, [3]);
        let text = text.replace("@give(1, a)", "@give(1, f=a)");
        assert_eq!(held(&text, "give(1, f=a)").0, [3, 1]);
    }

    #[test]
    fn a_positional_argument_stops_at_a_bare_star_and_at_kwargs() {
        for head in [
            "def pick(x, *, name=None):",
            "def pick(x, *, name=None, **kw):",
            "def pick(x, name=None, **kw):",
        ] {
            assert_eq!(picked(head, "@pick(1, name=a)"), [5], "{head}");
            assert_eq!(picked(head, "@pick(1, name=\"x\")"), [5, 3], "{head}");
            assert_eq!(picked(head, "@pick(1)"), [5, 3], "{head}");
        }
        // Python refuses a positional argument past the bare `*`: the call gives nothing.
        assert_eq!(picked("def pick(x, *, name=None):", "@pick(1, \"x\")"), [5]);
        assert_eq!(
            picked("def pick(x, *, name=None, **kw):", "@pick(1, a)"),
            [5]
        );
    }

    #[test]
    fn positional_only_parameters_are_filled_in_order_then_the_plain_ones() {
        let head = "def pick(x, /, name=None):";
        assert_eq!(picked(head, "@pick(1, a)"), [5]);
        assert_eq!(picked(head, "@pick(1, \"x\")"), [5, 3]);
        assert_eq!(picked(head, "@pick(1)"), [5, 3]);
    }

    #[test]
    fn a_decorator_that_may_fall_off_its_end_still_gives_the_def_it_returns() {
        // The None it gives otherwise is no def: a call of it raises, and runs nothing else.
        let text = "def deco(f):\n    def inner():\n        return f()\n    if f:\n        return inner\n@deco\ndef run():\n    pass\nrun()\n";
        assert_eq!(held(text, "run()\n").0, [2]);
    }

    #[test]
    fn the_first_parameter_a_lookup_fills_is_never_left_to_its_default() {
        // `self` is the instance, which `__call__` makes callable: `pick` may return `a`, so its
        // `self=None` default proves nothing, and `b` is not proven.
        let text = "def a(f):\n    return f\ndef b(f):\n    return f\nclass C:\n    def __call__(self):\n        pass\n    def pick(self=None, name=None):\n        if callable(self):\n            return a\n        return b\n    def run(self):\n        @self.pick()\n        def g():\n            pass\n";
        let classes = Classes::new(text, &[]);
        assert_eq!(held_with(text, "pick()", &classes, Infer::OFF), [8]);
        // A keyword-only parameter left to its literal default is still plain.
        let text = text
            .replace("pick(self=None, name=None)", "pick(self, *, name=None)")
            .replace("callable(self)", "callable(name)");
        let classes = Classes::new(&text, &[]);
        assert_eq!(held_with(&text, "pick()", &classes, Infer::OFF), [8, 3]);
    }

    #[test]
    fn a_plus_expression_of_twenty_thousand_terms_does_not_overflow() {
        let terms = vec!["a"; 20_000].join(" + ");
        let text = format!(
            "def a(x):\n    return x\nfn = a\nx = {terms}\ndef f():\n    return {terms}\nfn(f())\n"
        );
        let (lines, _) = held(&text, "fn(f");
        assert_eq!(lines, [1]);
    }
}
