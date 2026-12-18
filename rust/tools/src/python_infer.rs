//! The classes the tool leaves unknown, inferred from the code (docs/RUST_MIGRATION.md, "Step 10:
//! inferred return types and attributes"). Where the tool gives the receiver of `x.m(...)` no type,
//! the values module (python_values.rs) asks here for the class `x` is an instance of, and follows
//! `m` on it. A class is proven, or nothing is: a missed edge, never a wrong one.
//!
//! - **Return types** (`returns`). A call's value is an instance of class C when every return path
//!   of the def it runs gives C: a construction of C, `self`, or another value proven C, as a call
//!   of a def whose return is proven, followed to a fixed depth. A def that may fall off its end
//!   (Python returns `None`), a bare `return` or `return None`, a generator, an async def (its call
//!   gives a coroutine) or a decorator the values module does not follow gives no class.
//! - **Attributes** (`attributes`). `obj.x` is an instance of C when every assignment to `x` on an
//!   instance of `obj`'s class, its bases or the classes below it is `self.x = ...` in one of their
//!   methods, binding a construction of C or a parameter annotated C. Any other write gives no
//!   class: `self.x += ...`, a tuple target, a write to `other.x`, `setattr` of the name, a write to
//!   `__dict__`, `__slots__`, `__setattr__`, and a class attribute, property or descriptor named `x`.
//! - **Construction.** `C(...)` is an instance of C itself, unless a class of its order defines
//!   `__new__`, or has a metaclass that may change what calling it does (python_init.rs's rule: one
//!   with a `__call__` of its own or in a base of the repo, or a `__new__` or `__init__` that may
//!   change the class it makes, or a library one not known plain), which may give another object,
//!   or the repo writes any `obj.__class__`, which may change it after.
//! - **Exact or not.** A construction gives the class itself; `self` and a parameter annotated C
//!   may be an instance of a class below C. A method is followed on a class that may be below only
//!   when no class of the repo below it binds the method again.
use std::cell::{OnceCell, RefCell};
use std::collections::HashMap;

use tree_sitter::Node;

use super::{
    Binding, ClassId, MAX_STEPS, MAX_WORK, Values, class_around, def_at, is_async, is_function,
    node_at, own_nodes, parameters_of,
};
use crate::pytest_fixtures::{named, parameter_name};
use crate::python_init::Constructions;

/// Which inferring modules run: `returns` and `attributes` of `CODE_GRAPH_PYTHON_MODULES`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Infer {
    pub returns: bool,
    pub attributes: bool,
}

impl Infer {
    pub const OFF: Infer = Infer {
        returns: false,
        attributes: false,
    };
}

/// A class an expression is an instance of: exactly, or it or a class below it.
type Instance = (ClassId, bool);

/// The key [`Values::sites`] files the calls of `setattr` and of `__setattr__` under: no
/// attribute's name.
const SETATTR: &str = "setattr()";

/// The key [`Values::sites`] files the calls of `vars` under.
const VARS: &str = "vars()";

type Sites = HashMap<String, Vec<(usize, usize, usize)>>;

/// What the inferring modules read once per run: the sites of each attribute, and each
/// attribute's class.
#[derive(Default)]
pub(crate) struct InferCache {
    sites: OnceCell<Sites>,
    /// Whether the repo has a write that may bind any attribute of any object.
    writes_anything: OnceCell<bool>,
    /// Whether the repo assigns or deletes any `obj.__class__`.
    writes_class: OnceCell<bool>,
    attributes: RefCell<HashMap<(ClassId, String), Option<Instance>>>,
    /// What the files prove of constructions (python_init.rs), read for the metaclass rule.
    constructions: OnceCell<Constructions>,
}

/// The attribute or call node of a site.
fn site_node(p: &crate::pytest_fixtures::Parsed, start: usize, end: usize) -> Option<Node<'_>> {
    let mut n = p.tree.root_node().descendant_for_byte_range(start, end)?;
    while !(matches!(n.kind(), "attribute" | "call")
        && n.start_byte() == start
        && n.end_byte() == end)
    {
        n = n.parent()?;
    }
    Some(n)
}

/// The text of a string literal with no interpolation.
fn literal<'p>(p: &'p crate::pytest_fixtures::Parsed, n: Node<'_>) -> Option<&'p str> {
    if n.kind() != "string" || named(n).iter().any(|c| c.kind() == "interpolation") {
        return None;
    }
    Some(p.src(n).trim_matches(|c| c == '"' || c == '\''))
}

/// The object and the name argument of `setattr(obj, name, v)`, `X.__setattr__(obj, name, v)`
/// or `obj.__setattr__(name, v)`. None when the call is none of these, or misses an argument.
fn setattr_parts<'t>(
    p: &crate::pytest_fixtures::Parsed,
    call: Node<'t>,
) -> Option<(Node<'t>, Node<'t>)> {
    let callee = call.child_by_field_name("function")?;
    let arguments: Vec<Node> = call
        .child_by_field_name("arguments")
        .into_iter()
        .flat_map(named)
        .filter(|a| a.kind() != "comment")
        .collect();
    match callee.kind() {
        "identifier" if p.src(callee) == "setattr" => {}
        "attribute"
            if callee
                .child_by_field_name("attribute")
                .is_some_and(|a| p.src(a) == "__setattr__") =>
        {
            if arguments.len() == 2 {
                return Some((callee.child_by_field_name("object")?, arguments[0]));
            }
        }
        _ => return None,
    }
    Some((*arguments.first()?, *arguments.get(1)?))
}

/// An instance's `__dict__` as `obj.__dict__` or `vars(obj)`, and what it is used for.
enum DictUse<'t> {
    /// `d.update(...)`, or `d[key] = ...` with a key that is no string literal.
    Any,
    /// `d["name"] = ...`.
    Name(&'t str),
    /// Any other use.
    Other,
}

/// What a `__dict__` or `vars(...)` node is used for.
fn dict_use<'p>(p: &'p crate::pytest_fixtures::Parsed, dict: Node<'_>) -> DictUse<'p> {
    let Some(up) = dict.parent() else {
        return DictUse::Other;
    };
    if up.kind() == "attribute"
        && up.child_by_field_name("object") == Some(dict)
        && up
            .child_by_field_name("attribute")
            .is_some_and(|a| p.src(a) == "update")
    {
        return DictUse::Any;
    }
    if up.kind() == "subscript"
        && up.child_by_field_name("value") == Some(dict)
        && written(up).is_some()
    {
        return match up
            .child_by_field_name("subscript")
            .and_then(|k| literal(p, k))
        {
            Some(name) => DictUse::Name(name),
            None => DictUse::Any,
        };
    }
    DictUse::Other
}

/// The dunder names whose presence lets an assignment bind something other than what it is given.
const ATTRIBUTE_HOOKS: [&str; 4] = [
    "__slots__",
    "__setattr__",
    "__getattr__",
    "__getattribute__",
];

/// Whether a block may end without a `return` or a `raise`: Python then returns `None`.
fn may_fall_off(block: Node<'_>) -> bool {
    let statements: Vec<Node> = named(block)
        .into_iter()
        .filter(|n| n.kind() != "comment")
        .collect();
    let Some(last) = statements.last() else {
        return true;
    };
    match last.kind() {
        "return_statement" | "raise_statement" => false,
        "if_statement" => {
            let mut ends = last
                .child_by_field_name("consequence")
                .is_some_and(|c| !may_fall_off(c));
            let mut has_else = false;
            for clause in named(*last) {
                match clause.kind() {
                    "elif_clause" => {
                        ends &= clause
                            .child_by_field_name("consequence")
                            .is_some_and(|c| !may_fall_off(c));
                    }
                    "else_clause" => {
                        has_else = true;
                        ends &= clause
                            .child_by_field_name("body")
                            .is_some_and(|c| !may_fall_off(c));
                    }
                    _ => {}
                }
            }
            !(ends && has_else)
        }
        "with_statement" => last.child_by_field_name("body").is_none_or(may_fall_off),
        "try_statement" => {
            let body = last.child_by_field_name("body").is_none_or(may_fall_off);
            let handlers = named(*last).into_iter().any(|c| match c.kind() {
                "except_clause" | "except_group_clause" => named(c)
                    .into_iter()
                    .rfind(|b| b.kind() == "block")
                    .is_none_or(may_fall_off),
                "else_clause" => true,
                _ => false,
            });
            body || handlers
        }
        _ => true,
    }
}

impl Values<'_> {
    /// The class the tool gives an expression's instance, `type[...]` excluded.
    fn typed_instance(&self, file: usize, expr: Node<'_>) -> Option<ClassId> {
        let ty = self.type_of(file, expr)?;
        if ty.starts_with("type[") {
            return None;
        }
        self.report.class_of_type(&ty)
    }

    /// Whether the tool gives an expression no type: the receivers inferred here.
    pub(super) fn untyped(&self, file: usize, expr: Node<'_>) -> bool {
        self.type_of(file, expr).is_none_or(|t| t == "Unknown")
    }

    /// The class of the receiver of `object.name`, inferred where the tool gives it no type, when
    /// `name` is looked up on that class alone: a class below it binds `name` in no case.
    pub(super) fn inferred_receiver(
        &self,
        file: usize,
        object: Node<'_>,
        name: &str,
        steps: u32,
    ) -> Option<ClassId> {
        if (!self.infer.returns && !self.infer.attributes) || !self.untyped(file, object) {
            return None;
        }
        let (class, exact) = self.instance_of(file, object, steps)?;
        (exact || !self.bound_below(class, name)).then_some(class)
    }

    /// The class an expression is proven an instance of.
    fn instance_of(&self, file: usize, expr: Node<'_>, steps: u32) -> Option<Instance> {
        if steps > MAX_STEPS || self.work.get() > MAX_WORK {
            return None;
        }
        self.work.set(self.work.get() + 1);
        let steps = steps + 1;
        if expr.kind() == "parenthesized_expression" {
            return self.instance_of(file, named(expr).into_iter().next()?, steps);
        }
        if expr.kind() == "call" {
            if let Some(class) = self.constructed(file, expr) {
                return Some((class, true));
            }
            return self
                .infer
                .returns
                .then(|| self.returned_class(file, expr, steps))?;
        }
        if let Some(class) = self.typed_instance(file, expr) {
            return Some((class, false));
        }
        match expr.kind() {
            "identifier" => {
                if let Some((_, class)) = self.own_instance(file, expr) {
                    return Some((class, false));
                }
                self.local_instance(file, expr, steps)
            }
            "attribute" if self.infer.attributes => {
                let object = expr.child_by_field_name("object")?;
                let name = self.p(file)?.src(expr.child_by_field_name("attribute")?);
                let (class, _) = self.instance_of(file, object, steps)?;
                self.attribute_class(class, name)
            }
            _ => None,
        }
    }

    /// The class a call constructs: its callee is a class of the repo, no class of its order
    /// defines `__new__`, and none has a metaclass that may change what calling it does
    /// ([`Constructions::metaclass_may_answer`]).
    fn constructed(&self, file: usize, call: Node<'_>) -> Option<ClassId> {
        let callee = call.child_by_field_name("function")?;
        let class = match self.type_of(file, callee) {
            Some(ty) => self
                .report
                .class_of_type(ty.strip_prefix("type[")?.strip_suffix(']')?)?,
            None => self.class_named(file, callee, 0)?,
        };
        let constructions = self
            .cache
            .constructions
            .get_or_init(|| Constructions::read(&self.input.files, self.report));
        if constructions.metaclass_may_answer(self.report, class) {
            return None;
        }
        // `db = Db(); db.__class__ = Other` gives the construction another class after it.
        if *self.cache.writes_class.get_or_init(|| self.writes_class()) {
            return None;
        }
        for c in self.report.order_of(class) {
            if self.report.library_class(c).is_some() {
                continue;
            }
            let (f, body) = self.class_body(c)?;
            if self.scope(f, body)?.contains_key("__new__") {
                return None;
            }
        }
        Some(class)
    }

    /// The class of the repo a name or `module.Name` is bound to, read from the code where the
    /// tool types no class name (Pyrefly's report types few expressions): a class written at the
    /// top of a module, undecorated, and bound by nothing else there, or imported from one; and
    /// bound in no def around the name.
    fn class_named(&self, file: usize, expr: Node<'_>, depth: u32) -> Option<ClassId> {
        if depth > 4 {
            return None;
        }
        let p = self.p(file)?;
        let (module, name) = match expr.kind() {
            "identifier" => {
                let mut up = expr.parent();
                while let Some(n) = up {
                    if is_function(n)
                        && let Some(body) = n.child_by_field_name("body")
                        && (self.scope(file, body)?.contains_key(p.src(expr))
                            || parameters_of(p, n).contains(&p.src(expr)))
                    {
                        return None;
                    }
                    up = n.parent();
                }
                (file, p.src(expr))
            }
            "attribute" => (
                self.module_of(file, expr.child_by_field_name("object")?)?,
                p.src(expr.child_by_field_name("attribute")?),
            ),
            _ => return None,
        };
        self.module_class(module, name, depth)
    }

    /// The class a module binds a name to: by a class statement at its top, or an import of one.
    fn module_class(&self, file: usize, name: &str, depth: u32) -> Option<ClassId> {
        if depth > 4 {
            return None;
        }
        let p = self.p(file)?;
        let root = p.tree.root_node();
        let scope = self.scope(file, root)?;
        let [binding] = &scope.get(name)?[..] else {
            return None;
        };
        // A `from m import *` after the statement that binds the name may bind it again.
        let bound_at = own_nodes(root)
            .into_iter()
            .filter(|n| match n.kind() {
                "class_definition" => n.child_by_field_name("name").map(|x| p.src(x)) == Some(name),
                "import_statement" | "import_from_statement" => {
                    let mut stack = vec![*n];
                    let mut found = false;
                    while let Some(i) = stack.pop() {
                        found |= i.kind() == "identifier" && p.src(i) == name;
                        stack.extend(named(i));
                    }
                    found
                }
                _ => false,
            })
            .map(|n| n.start_byte())
            .max()?;
        if own_nodes(root).into_iter().any(|n| {
            n.kind() == "import_from_statement"
                && n.start_byte() > bound_at
                && named(n).iter().any(|c| c.kind() == "wildcard_import")
        }) {
            return None;
        }
        match binding {
            Binding::Import(crate::pytest_fixtures::Import::Name { module, name }) => {
                let from = crate::pytest_fixtures::module_file(&self.by_rel, module, &p.rel)?;
                (from != file).then(|| self.module_class(from, name, depth + 1))?
            }
            Binding::Other => {
                let class = named(root).into_iter().find(|n| {
                    n.kind() == "class_definition"
                        && n.child_by_field_name("name").map(|x| p.src(x)) == Some(name)
                })?;
                let line = class.child_by_field_name("name")?.start_position().row as u32 + 1;
                self.report.class_written_at(&p.rel, line)
            }
            _ => None,
        }
    }

    /// The class every value a call's def returns is an instance of (the `returns` module).
    fn returned_class(&self, file: usize, call: Node<'_>, steps: u32) -> Option<Instance> {
        let callee = call.child_by_field_name("function")?;
        let called = self.value(file, callee, &None, steps)?;
        let p = self.p(called.file)?;
        let def = def_at(p, called.start)?;
        let body = def.child_by_field_name("body")?;
        if def.kind() == "lambda" {
            return self.instance_of(called.file, body, steps);
        }
        if is_async(p, def) || may_fall_off(body) {
            return None;
        }
        let mut class: Option<Instance> = None;
        for n in own_nodes(body) {
            let value = match n.kind() {
                "yield" => return None,
                "return_statement" => named(n).into_iter().next()?,
                _ => continue,
            };
            let (c, exact) = self.instance_of(called.file, value, steps)?;
            match class {
                Some((held, _)) if held != c => return None,
                Some((_, was)) => class = Some((c, was && exact)),
                None => class = Some((c, exact)),
            }
        }
        class
    }

    /// The class a name of a def's own scope holds: the def binds it once, by `name = value`, and
    /// it is no parameter of the def.
    fn local_instance(&self, file: usize, name: Node<'_>, steps: u32) -> Option<Instance> {
        let p = self.p(file)?;
        let text = p.src(name);
        let mut def = name.parent()?;
        while !is_function(def) {
            if def.kind() == "class_definition" {
                return None;
            }
            def = def.parent()?;
        }
        if parameters_of(p, def).contains(&text) {
            return None;
        }
        let bindings = self.scope(file, def.child_by_field_name("body")?)?;
        let [Binding::Value(start, end)] = bindings.get(text)?[..] else {
            return None;
        };
        self.instance_of(file, node_at(p, start, end)?, steps)
    }

    /// The classes whose instances may hold an attribute of an instance of `class`: its order, the
    /// classes below it and theirs. None when one of them is not a class of the repo but `object`
    /// or another builtin, whose attributes are not read.
    fn family(&self, class: ClassId) -> Option<Vec<ClassId>> {
        let mut out: Vec<ClassId> = Vec::new();
        let mut tops = vec![class];
        tops.extend(self.report.classes_below(class));
        for top in tops {
            if !self.report.order_known(top) {
                return None;
            }
            for c in self.report.order_of(top) {
                if let Some((module, _)) = self.report.library_class(c) {
                    if module != "builtins" {
                        return None;
                    }
                    continue;
                }
                if !out.contains(&c) {
                    out.push(c);
                }
            }
        }
        Some(out)
    }

    /// The class `obj.name` holds for an instance `obj` of `class` (the `attributes` module).
    fn attribute_class(&self, class: ClassId, name: &str) -> Option<Instance> {
        let key = (class, name.to_string());
        if let Some(known) = self.cache.attributes.borrow().get(&key) {
            return *known;
        }
        let found = self.attribute_class_read(class, name);
        self.cache.attributes.borrow_mut().insert(key, found);
        found
    }

    fn attribute_class_read(&self, class: ClassId, name: &str) -> Option<Instance> {
        let family = self.family(class)?;
        let mut bodies = Vec::new();
        for c in &family {
            let (file, body) = self.class_body(*c)?;
            let scope = self.scope(file, body)?;
            if scope.contains_key(name)
                || ATTRIBUTE_HOOKS.iter().any(|h| scope.contains_key(*h))
                || self.annotates(file, body, name)
            {
                return None;
            }
            bodies.push((file, body.start_byte()));
        }
        if *self
            .cache
            .writes_anything
            .get_or_init(|| self.writes_anything())
        {
            return None;
        }
        let mut found: Option<Instance> = None;
        let sites = self.cache.sites.get_or_init(|| self.sites());
        let at = |key: &str| sites.get(key).map(Vec::as_slice).unwrap_or_default();
        let wanted = at(name)
            .iter()
            .chain(at("__dict__"))
            .chain(at(VARS))
            .chain(at(SETATTR));
        for &(file, start, end) in wanted {
            let Some(p) = self.p(file) else {
                continue;
            };
            let Some(n) = site_node(p, start, end) else {
                continue;
            };
            let value = match n.kind() {
                "call" if self.vars_call(p, n) => {
                    if self.dict_writes(file, n, name, &bodies) {
                        return None;
                    }
                    continue;
                }
                "call" => {
                    if self.sets_attribute(file, n, name, &bodies) {
                        return None;
                    }
                    continue;
                }
                _ if n
                    .child_by_field_name("attribute")
                    .is_some_and(|a| p.src(a) == "__dict__") =>
                {
                    // Any use of an instance's `__dict__` in the family's methods, and
                    // `obj.__dict__["name"] = ...` anywhere.
                    if self.in_family(file, n, &bodies) || self.dict_writes(file, n, name, &bodies)
                    {
                        return None;
                    }
                    continue;
                }
                _ => {
                    let Some(write) = written(n) else {
                        continue;
                    };
                    self.own_write(file, n, write, &bodies)?
                }
            };
            let (c, exact) = self.assigned_class(file, n, value)?;
            match found {
                Some((held, _)) if held != c => return None,
                Some((_, was)) => found = Some((c, was && exact)),
                None => found = Some((c, exact)),
            }
        }
        found
    }

    /// Whether a class body annotates a name, as `name: T` or `name: T = value`: a decorator or a
    /// base, as `@dataclass` or `NamedTuple`, may then write any value to it.
    fn annotates(&self, file: usize, body: Node<'_>, name: &str) -> bool {
        let Some(p) = self.p(file) else {
            return true;
        };
        own_nodes(body).into_iter().any(|n| {
            n.kind() == "assignment"
                && n.child_by_field_name("type").is_some()
                && n.child_by_field_name("left")
                    .is_some_and(|l| l.kind() == "identifier" && p.src(l) == name)
        })
    }

    /// Whether a call is `vars(obj)`.
    fn vars_call(&self, p: &crate::pytest_fixtures::Parsed, call: Node<'_>) -> bool {
        call.child_by_field_name("function")
            .is_some_and(|f| f.kind() == "identifier" && p.src(f) == "vars")
    }

    /// The object whose `__dict__` a `obj.__dict__` or `vars(obj)` node is. None for `vars()`.
    fn dict_object<'t>(&self, dict: Node<'t>) -> Option<Node<'t>> {
        match dict.kind() {
            "call" => dict
                .child_by_field_name("arguments")
                .into_iter()
                .flat_map(named)
                .find(|a| a.kind() != "comment"),
            _ => dict.child_by_field_name("object"),
        }
    }

    /// Whether a `obj.__dict__` or `vars(obj)` node may write the attribute `name` of an instance
    /// of the family: `d["name"] = ...` on any object, or any use on the first parameter of a
    /// method of the family.
    fn dict_writes(
        &self,
        file: usize,
        dict: Node<'_>,
        name: &str,
        bodies: &[(usize, usize)],
    ) -> bool {
        let Some(p) = self.p(file) else {
            return true;
        };
        let Some(object) = self.dict_object(dict) else {
            return false;
        };
        if self
            .self_body(file, object)
            .is_some_and(|b| bodies.contains(&b))
        {
            return true;
        }
        matches!(dict_use(p, dict), DictUse::Name(n) if n == name)
    }

    /// Whether the repo has a write that may bind any attribute of an object of any class: a
    /// `setattr` or `__setattr__` call whose name is no string literal on an object that is no
    /// method's first parameter, as a helper `def apply(o, k, v): setattr(o, k, v)`; such an
    /// object's `__dict__.update(...)`, `vars(obj).update(...)` or computed `__dict__` key; or an
    /// assignment to any `obj.__class__`.
    fn writes_anything(&self) -> bool {
        let sites = self.cache.sites.get_or_init(|| self.sites());
        let at = |key: &str| sites.get(key).map(Vec::as_slice).unwrap_or_default();
        let nodes = |key: &'static str| {
            at(key).iter().filter_map(move |&(file, start, end)| {
                let p = self.p(file)?;
                Some((file, p, site_node(p, start, end)?))
            })
        };
        for (file, p, call) in nodes(SETATTR) {
            let Some((object, attribute)) = setattr_parts(p, call) else {
                return true;
            };
            if literal(p, attribute).is_none() && self.self_body(file, object).is_none() {
                return true;
            }
        }
        if self.writes_class() {
            return true;
        }
        let mut dicts = nodes("__dict__")
            .chain(nodes(VARS))
            .filter(|(_, p, n)| n.kind() == "attribute" || self.vars_call(p, *n));
        dicts.any(|(file, p, dict)| {
            matches!(dict_use(p, dict), DictUse::Any)
                && self
                    .dict_object(dict)
                    .is_none_or(|o| self.self_body(file, o).is_none())
        })
    }

    /// Whether the repo assigns or deletes any `obj.__class__`, by `setattr` with a name that is
    /// `__class__` or no literal too.
    fn writes_class(&self) -> bool {
        let sites = self.cache.sites.get_or_init(|| self.sites());
        let at = |key: &str| sites.get(key).map(Vec::as_slice).unwrap_or_default();
        let nodes = |key: &'static str| {
            at(key).iter().filter_map(move |&(file, start, end)| {
                let p = self.p(file)?;
                Some((p, site_node(p, start, end)?))
            })
        };
        nodes("__class__").any(|(_, n)| written(n).is_some())
            || nodes(SETATTR).any(|(p, call)| {
                // A name that is no literal may be `__class__`.
                setattr_parts(p, call)
                    .is_some_and(|(_, name)| literal(p, name).is_none_or(|n| n == "__class__"))
            })
    }

    /// The class body whose method a node is the first parameter of, or `super()` in: its file
    /// and the byte it starts at. None for a static method's or a lambda's.
    fn self_body(&self, file: usize, object: Node<'_>) -> Option<(usize, usize)> {
        let p = self.p(file)?;
        let is_super = object.kind() == "call"
            && object
                .child_by_field_name("function")
                .is_some_and(|f| f.kind() == "identifier" && p.src(f) == "super");
        if !is_super && object.kind() != "identifier" {
            return None;
        }
        let mut method = object.parent()?;
        while !is_function(method) {
            method = method.parent()?;
        }
        if method.kind() == "lambda" {
            return None;
        }
        let class = class_around(method)?;
        if !is_super {
            let text = p.src(object);
            if parameters_of(p, method).first() != Some(&text)
                || self.is_static(file, method)
                || self
                    .scope(file, method.child_by_field_name("body")?)?
                    .contains_key(text)
            {
                return None;
            }
        }
        Some((file, class.child_by_field_name("body")?.start_byte()))
    }

    /// Every attribute node of the repo by its attribute's name, every call of `setattr` or of an
    /// attribute `__setattr__` under [`SETATTR`], and every call of `vars` under [`VARS`]: their
    /// file, start and end.
    fn sites(&self) -> Sites {
        let mut out: Sites = HashMap::new();
        for file in 0..self.parsed.len() {
            let Some(p) = self.p(file) else {
                continue;
            };
            let mut stack = vec![p.tree.root_node()];
            while let Some(n) = stack.pop() {
                stack.extend(named(n));
                let key = match n.kind() {
                    "attribute" => n.child_by_field_name("attribute").map(|a| p.src(a)),
                    "call" => {
                        n.child_by_field_name("function")
                            .and_then(|f| match (f.kind(), p.src(f)) {
                                ("identifier", "setattr") => Some(SETATTR),
                                ("identifier", "vars") => Some(VARS),
                                ("attribute", _)
                                    if f.child_by_field_name("attribute")
                                        .is_some_and(|a| p.src(a) == "__setattr__") =>
                                {
                                    Some(SETATTR)
                                }
                                _ => None,
                            })
                    }
                    _ => None,
                };
                if let Some(key) = key {
                    out.entry(key.to_string()).or_default().push((
                        file,
                        n.start_byte(),
                        n.end_byte(),
                    ));
                }
            }
        }
        out
    }

    /// Whether a node is inside a method of a class of the family.
    fn in_family(&self, file: usize, node: Node<'_>, bodies: &[(usize, usize)]) -> bool {
        let mut up = node.parent();
        while let Some(n) = up {
            if n.kind() == "class_definition" {
                return n
                    .child_by_field_name("body")
                    .is_some_and(|b| bodies.contains(&(file, b.start_byte())));
            }
            up = n.parent();
        }
        false
    }

    /// The value of a write `obj.name = value` that binds the attribute of an instance of the
    /// family: `obj` is the first parameter of a method of one of its classes, written alone on the
    /// left. None for any other write, which proves nothing.
    fn own_write<'t>(
        &self,
        file: usize,
        target: Node<'t>,
        write: Node<'t>,
        bodies: &[(usize, usize)],
    ) -> Option<Node<'t>> {
        let p = self.p(file)?;
        if write.kind() != "assignment" || write.child_by_field_name("left") != Some(target) {
            return None;
        }
        let object = target.child_by_field_name("object")?;
        let mut method = target.parent()?;
        while !is_function(method) {
            method = method.parent()?;
        }
        let class = class_around(method)?;
        let first = parameters_of(p, method).first().copied();
        if object.kind() != "identifier"
            || Some(p.src(object)) != first
            || self.is_static(file, method)
            || !bodies.contains(&(file, class.child_by_field_name("body")?.start_byte()))
        {
            return None;
        }
        write.child_by_field_name("right")
    }

    /// Whether a `setattr` or `__setattr__` call may write `name` on an instance of the family:
    /// a literal `"name"` on any object, or a computed name on the first parameter of a method of
    /// the family or on a value the tool types as one of its classes.
    fn sets_attribute(
        &self,
        file: usize,
        call: Node<'_>,
        name: &str,
        bodies: &[(usize, usize)],
    ) -> bool {
        let Some(p) = self.p(file) else {
            return false;
        };
        let Some((object, attribute)) = setattr_parts(p, call) else {
            return true;
        };
        if let Some(written) = literal(p, attribute) {
            return written == name;
        }
        let own = self
            .self_body(file, object)
            .is_some_and(|b| bodies.contains(&b));
        let typed = self.typed_instance(file, object).is_some_and(|c| {
            self.class_body(c)
                .is_some_and(|(f, b)| bodies.contains(&(f, b.start_byte())))
        });
        own || typed
    }

    /// The class the value of an own write binds: a construction, or a parameter of the method
    /// annotated with a class of the repo.
    fn assigned_class(&self, file: usize, _target: Node<'_>, value: Node<'_>) -> Option<Instance> {
        if value.kind() == "call" {
            return Some((self.constructed(file, value)?, true));
        }
        if value.kind() != "identifier" {
            return None;
        }
        let p = self.p(file)?;
        let mut method = value.parent()?;
        while !is_function(method) {
            method = method.parent()?;
        }
        let annotated = method
            .child_by_field_name("parameters")
            .into_iter()
            .flat_map(named)
            .any(|n| {
                matches!(n.kind(), "typed_parameter" | "typed_default_parameter")
                    && parameter_name(p, n) == Some(p.src(value))
            });
        let rebound = self
            .scope(file, method.child_by_field_name("body")?)?
            .contains_key(p.src(value));
        if !annotated || rebound {
            return None;
        }
        if let Some(class) = self.typed_instance(file, value) {
            return Some((class, false));
        }
        let annotation = method
            .child_by_field_name("parameters")
            .into_iter()
            .flat_map(named)
            .find(|n| parameter_name(p, *n) == Some(p.src(value)))?
            .child_by_field_name("type")?;
        let written = named(annotation).into_iter().next()?;
        Some((self.class_named(file, written, 0)?, false))
    }
}

/// The statement that writes to an attribute node, when it is written to: an assignment or an
/// augmented one with the node in its target, a `for` or a `with` target, or a `del`.
fn written(target: Node<'_>) -> Option<Node<'_>> {
    let mut n = target;
    while let Some(up) = n.parent() {
        match up.kind() {
            "assignment" | "augmented_assignment" | "for_statement" | "for_in_clause" => {
                return (up.child_by_field_name("left") == Some(n)).then_some(up);
            }
            "as_pattern" => {
                return (up.child_by_field_name("alias") == Some(n)).then_some(up);
            }
            "delete_statement" => return Some(up),
            "pattern_list"
            | "tuple_pattern"
            | "list_pattern"
            | "as_pattern_target"
            | "list_splat_pattern"
            | "parenthesized_expression"
            | "expression_list"
            | "tuple"
            | "list" => n = up,
            _ => return None,
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::super::tests::{Classes, held_with};
    use super::*;

    const ON: Infer = Infer {
        returns: true,
        attributes: true,
    };

    /// The lines of the defs the call at `needle` holds, with the inferring modules on and off.
    fn both(text: &str, needle: &str, typed: &[(&str, &str)]) -> (Vec<usize>, Vec<usize>) {
        let classes = Classes::new(text, typed);
        (
            held_with(text, needle, &classes, ON),
            held_with(text, needle, &classes, Infer::OFF),
        )
    }

    const DB: &str = "class Db:\n    def execute(self):\n        pass\n";

    #[test]
    fn a_call_is_typed_by_the_one_class_every_return_of_its_def_constructs() {
        for def in [
            "def get():\n    return Db()\n",
            "def get():\n    if x:\n        return Db()\n    else:\n        return Db()\n",
            "def make():\n    return Db()\ndef get():\n    return make()\n",
            "def get():\n    db = Db()\n    return db\n",
        ] {
            let text = format!("{DB}{def}def run():\n    db = get()\n    db.execute()\n");
            let (on, off) = both(&text, "execute()\n", &[]);
            assert_eq!(on, [2], "{def}");
            assert!(off.is_empty(), "{def}");
        }
    }

    #[test]
    fn a_method_returning_self_gives_the_class_of_its_receiver() {
        let text = format!(
            "{DB}    def fresh(self):\n        return self\ndef run():\n    Db().fresh().execute()\n"
        );
        assert_eq!(both(&text, "execute()\n", &[]).0, [2]);
        // A class below Db binds `execute` again: `self` may be one of its instances.
        let text = format!(
            "{DB}    def fresh(self):\n        return self\nclass Other(Db):\n    def execute(self):\n        pass\n    def run(self):\n        self.fresh().execute()\n"
        );
        assert!(both(&text, "execute()\n", &[]).0.is_empty());
    }

    #[test]
    fn a_def_that_may_return_anything_else_gives_no_class() {
        for def in [
            // Falls off its end: Python returns None.
            "def get():\n    if x:\n        return Db()\n",
            "def get():\n    return\n",
            "def get():\n    if x:\n        return Db()\n    return None\n",
            // A generator's call gives a generator, an async def's a coroutine.
            "def get():\n    yield Db()\n    return Db()\n",
            "async def get():\n    return Db()\n",
            // A decorator the values module does not follow may give anything.
            "@cache\ndef get():\n    return Db()\n",
            // Two classes.
            "class Other:\n    pass\ndef get():\n    if x:\n        return Other()\n    return Db()\n",
            // A value the code does not prove.
            "def get():\n    return dbs[0]\n",
        ] {
            let text = format!("{DB}{def}def run():\n    db = get()\n    db.execute()\n");
            assert!(both(&text, "execute()\n", &[]).0.is_empty(), "{def}");
        }
    }

    #[test]
    fn a_construction_whose_class_defines_new_or_a_metaclass_with_its_own_call_gives_no_class() {
        let call = "class Meta(type):\n    def __call__(cls, *a):\n        return 1\n";
        let below = "class Sub(Meta):\n    pass\n";
        for (above, head, typed) in [
            (
                "",
                "class Db:\n    def __new__(cls):\n        return 1\n",
                &[][..],
            ),
            // A metaclass with its own `__call__`, and one whose base of the repo has one.
            (call, "class Db(metaclass=Meta):\n", &[][..]),
            (
                &format!("{call}{below}")[..],
                "class Db(metaclass=Sub):\n",
                &[][..],
            ),
            // A library metaclass not known plain, and one the tool gives no type.
            (
                "",
                "class Db(metaclass=lib.Meta):\n",
                &[("lib.Meta", "type[lib.Meta]")][..],
            ),
            ("", "class Db(metaclass=Meta):\n", &[][..]),
        ] {
            let text = format!(
                "{above}{head}    def execute(self):\n        pass\ndef get():\n    return Db()\ndef run():\n    get().execute()\n"
            );
            assert!(both(&text, "execute()\n", typed).0.is_empty(), "{head}");
        }
    }

    #[test]
    fn a_construction_whose_metaclass_is_safe_gives_its_class() {
        use crate::python_init::tests::SAFE_METACLASSES;
        for (head, typed) in SAFE_METACLASSES {
            let text = format!(
                "{head}    def execute(self):\n        pass\ndef get():\n    return Db()\ndef run():\n    get().execute()\n"
            );
            let line = text[..text.find("def execute").unwrap()]
                .matches('\n')
                .count()
                + 1;
            assert_eq!(both(&text, "execute()\n", typed).0, [line], "{head}");
        }
    }

    const APP: &str = "class Db:\n    def execute(self):\n        pass\nclass App:\n    def __init__(self, path):\n        self.db = Db()\n    def run(self):\n        self.db.execute()\n";

    #[test]
    fn an_attribute_every_write_binds_to_one_class_is_typed_by_it() {
        assert_eq!(both(APP, "execute()\n", &[]), (vec![2], vec![]));
        // An annotated parameter: its class, or one below it, binds `execute` nowhere else.
        let text = APP
            .replace("(self, path)", "(self, db: Db)")
            .replace("Db()\n    def run", "db\n    def run");
        assert_eq!(both(&text, "execute()\n", &[("db", "app.Db")]).0, [2]);
        // Through a call's result: `get_db` returns the attribute.
        let text = format!(
            "{APP}    def get_db(self):\n        return self.db\ndef use(app: App):\n    app.get_db().execute()\n"
        );
        let at = text.rfind("execute()").unwrap();
        let classes = Classes::new(&text, &[("app", "app.App")]);
        assert_eq!(held_with(&text[..], &text[at..], &classes, ON), [2]);
    }

    #[test]
    fn any_other_write_of_the_attribute_gives_no_class() {
        for (head, tail) in [
            // Another class bound by another write.
            ("", "    def reset(self):\n        self.db = None\n"),
            // An unannotated parameter.
            ("", "    def reset(self, db):\n        self.db = db\n"),
            // An augmented write, a tuple target, a `for` target.
            ("", "    def reset(self):\n        self.db += 1\n"),
            ("", "    def reset(self):\n        self.db, x = 1, 2\n"),
            (
                "",
                "    def reset(self):\n        for self.db in []:\n            pass\n",
            ),
            // setattr of the name, or with a computed name on the instance.
            (
                "",
                "    def reset(self):\n        setattr(self, \"db\", 1)\n",
            ),
            ("", "    def reset(self, n):\n        setattr(self, n, 1)\n"),
            ("def out(o):\n    setattr(o, 'db', 1)\n", ""),
            // A write to the instance's `__dict__`.
            (
                "",
                "    def reset(self):\n        self.__dict__[\"db\"] = 1\n",
            ),
            // A write outside the class's methods.
            ("def out(app):\n    app.db = 1\n", ""),
            (
                "",
                "    def copy(self):\n        other = App(1)\n        other.db = 1\n",
            ),
            // A slot, a hook, a property or a class attribute of the name.
            ("", "    __slots__ = (\"db\",)\n"),
            ("", "    def __setattr__(self, k, v):\n        pass\n"),
            (
                "",
                "    @property\n    def db(self):\n        return Db()\n",
            ),
            ("", "    db = Db()\n"),
        ] {
            let text = format!("{head}{APP}{tail}");
            assert!(both(&text, "execute()\n", &[]).0.is_empty(), "{head}{tail}");
        }
        // A write in a subclass's method counts too.
        let text = format!("{APP}class Sub(App):\n    def reset(self):\n        self.db = 1\n");
        assert!(both(&text, "execute()\n", &[]).0.is_empty());
    }

    const SUB: &str = "class SubDb(Db):\n    def execute(self):\n        pass\n";
    const OTHER: &str = "class Other:\n    def execute(self):\n        pass\n";

    #[test]
    fn a_field_annotated_in_a_class_body_gives_no_class() {
        for (decorator, field) in [
            // A dataclass's `__init__` writes whatever the caller passes.
            ("@dataclass\n", "    db: Db\n"),
            ("@dataclass\n", "    db: Db = None\n"),
            ("", "    db: Db\n"),
            ("@define\n", "    db: \"Db\"\n"),
        ] {
            let text = format!(
                "{DB}{SUB}{decorator}class App:\n{field}    def reset(self):\n        self.db = Db()\n    def run(self):\n        self.db.execute()\n"
            );
            assert!(
                both(&text, "execute()\n", &[]).0.is_empty(),
                "{decorator}{field}"
            );
        }
        // In a base of the class.
        let text = format!(
            "{DB}class Base:\n    db: Db\nclass App(Base):\n    def reset(self):\n        self.db = Db()\n    def run(self):\n        self.db.execute()\n"
        );
        assert!(both(&text, "execute()\n", &[]).0.is_empty());
        // Another name annotated leaves `db` known.
        let text = format!("{APP}    path: str\n");
        assert_eq!(both(&text, "execute()\n", &[]).0, [2]);
    }

    #[test]
    fn setattr_dunder_and_dict_writes_of_the_name_give_no_class() {
        for tail in [
            "    def swap(self):\n        object.__setattr__(self, \"db\", Other())\n",
            "    def swap(self):\n        App.__setattr__(self, 'db', Other())\n",
            "    def swap(self):\n        self.__setattr__(\"db\", Other())\n",
            "    def swap(self):\n        vars(self)[\"db\"] = Other()\n",
            "    def swap(self, k):\n        vars(self).update(k)\n",
            "    def swap(self, k):\n        self.__dict__.update(k)\n",
        ] {
            let text = format!("{OTHER}{APP}{tail}");
            assert!(
                both(&text, "execute()\n    def", &[]).0.is_empty(),
                "{tail}"
            );
        }
        for head in [
            "def swap(app):\n    object.__setattr__(app, \"db\", 1)\n",
            "def swap(app):\n    vars(app)['db'] = 1\n",
            "def swap(app):\n    app.__dict__[\"db\"] = 1\n",
        ] {
            let text = format!("{head}{APP}");
            assert!(both(&text, "execute()\n", &[]).0.is_empty(), "{head}");
        }
        // A literal write of another name, or one on another class's instance, proves nothing
        // against `db`.
        for head in [
            "def swap(app):\n    setattr(app, \"path\", 1)\n",
            "def swap(app):\n    vars(app)['path'] = 1\n",
        ] {
            let text = format!("{head}{APP}");
            let line = head.lines().count() + 2;
            assert_eq!(both(&text, "execute()\n", &[]).0, [line], "{head}");
        }
        // A name that is no literal, even on the method's own instance, may be `__class__`, which
        // gives a construction anywhere another class after it.
        let text =
            format!("class Cfg:\n    def set(self, k, v):\n        setattr(self, k, v)\n{APP}");
        assert!(both(&text, "execute()\n", &[]).0.is_empty());
    }

    #[test]
    fn a_write_that_may_bind_any_attribute_anywhere_gives_no_class() {
        for head in [
            // A helper may reach any object.
            "def apply(o, k, v):\n    setattr(o, k, v)\n",
            "def apply(o, k, v):\n    object.__setattr__(o, k, v)\n",
            "def apply(o, k, v):\n    o.__setattr__(k, v)\n",
            "def apply(o, kw):\n    o.__dict__.update(kw)\n",
            "def apply(o, kw):\n    vars(o).update(kw)\n",
            "def apply(o, k, v):\n    vars(o)[k] = v\n",
            "def apply(o, k, v):\n    o.__dict__[k] = v\n",
            // An object's class assigned anywhere.
            "def apply(o):\n    o.__class__ = int\n",
        ] {
            let text = format!("{head}{APP}");
            assert!(both(&text, "execute()\n", &[]).0.is_empty(), "{head}");
        }
        // The review's probe: `apply(app, "db", Other())`.
        let text = format!(
            "{OTHER}def apply(o, k, v):\n    setattr(o, k, v)\n{APP}def go(app):\n    apply(app, \"db\", Other())\n"
        );
        assert!(both(&text, "execute()\ndef go", &[]).0.is_empty());
    }

    #[test]
    fn a_star_import_after_a_class_refuses_its_name() {
        let call = "def run():\n    Db().execute()\n";
        let text = format!("{DB}from other import *\n{call}");
        let classes = Classes::new(&text, &[]).names_untyped();
        assert!(held_with(&text, "execute()\n", &classes, ON).is_empty());
        // Before the class, the class binds the name again.
        let text = format!("from other import *\n{DB}{call}");
        let classes = Classes::new(&text, &[]).names_untyped();
        assert_eq!(held_with(&text, "execute()\n", &classes, ON), [3]);
    }

    #[test]
    fn a_class_name_the_tool_does_not_type_is_read_from_the_code() {
        let text = format!("{DB}def get():\n    return Db()\ndef run():\n    get().execute()\n");
        let classes = Classes::new(&text, &[]).names_untyped();
        assert_eq!(held_with(&text, "execute()\n", &classes, ON), [2]);
        // A parameter or a local of the def around the call that shadows the class's name.
        for shadow in ["def run(Db):\n", "def run():\n    Db = list\n"] {
            let text = format!("{DB}{shadow}    Db().execute()\n");
            let classes = Classes::new(&text, &[]).names_untyped();
            assert!(
                held_with(&text, "execute()\n", &classes, ON).is_empty(),
                "{shadow}"
            );
        }
        let text = APP
            .to_string()
            .replace("(self, path)", "(self, db: Db)")
            .replace("Db()\n    def run", "db\n    def run");
        let classes = Classes::new(&text, &[]).names_untyped();
        assert_eq!(held_with(&text, "execute()\n", &classes, ON), [2]);
    }

    #[test]
    fn a_construction_whose_metaclass_is_of_the_repo_gives_no_class() {
        use crate::python_init::tests::REPO_METACLASS_METHODS;
        for method in REPO_METACLASS_METHODS {
            let text = format!(
                "class Other:\n    def execute(self):\n        pass\nclass Meta(type):\n{method}class Db(metaclass=Meta):\n    def execute(self):\n        pass\ndef get():\n    return Db()\ndef run():\n    get().execute()\n"
            );
            assert!(both(&text, "execute()\n", &[]).0.is_empty(), "{method}");
        }
    }

    #[test]
    fn a_local_whose_class_is_written_gives_no_class() {
        let other = "class Other:\n    def execute(self):\n        pass\n";
        for write in [
            "    db.__class__ = Other\n",
            "    setattr(db, '__class__', Other)\n",
        ] {
            let text = format!("{DB}{other}def run():\n    db = Db()\n{write}    db.execute()\n");
            assert!(both(&text, "execute()\n", &[]).0.is_empty(), "{write}");
        }
        let text = format!("{DB}{other}def run():\n    db = Db()\n    db.execute()\n");
        assert_eq!(both(&text, "execute()\n", &[]).0, [2]);
    }

    #[test]
    fn a_setattr_whose_name_is_no_literal_anywhere_may_write_a_class() {
        let other = "class Other:\n    def execute(self):\n        pass\n";
        let run = "def run():\n    db = Db()\n    db.execute()\n";
        for helper in [
            "def apply(o, k, v):\n    setattr(o, k, v)\n",
            "def apply(o, v):\n    setattr(o, '__cl' + 'ass__', v)\n",
            "def apply(o, k, v):\n    o.__setattr__(k, v)\n",
        ] {
            let text = format!("{DB}{other}{helper}{run}");
            assert!(both(&text, "execute()\n", &[]).0.is_empty(), "{helper}");
        }
        // A literal name other than `__class__` writes no class.
        let text = format!("{DB}{other}def apply(o, v):\n    setattr(o, 'n', v)\n{run}");
        assert_eq!(both(&text, "execute()\n", &[]).0, [2]);
    }
}
