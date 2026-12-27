//! Which constructions run the `__init__` the source shows (docs/CODE_GRAPH.md, "A construction
//! resolves to the class"). Pyrefly names the first `__init__` of the class's method resolution
//! order, but Python may run another, or none. Read from the code of every file, tests included, a
//! construction keeps its edge to the class and gets none to its `__init__` when, in the class's
//! order:
//!
//! - **Decorated** (edge case 1). A class up to the one whose `__init__` runs has a decorator, which
//!   may give the class another `__init__`, or another class in its place.
//! - **Metaclass or `__new__`** (edge case 2). Any class of the order has a metaclass other than
//!   a safe one, or a class of the repo there defines `__new__`. Safe means `type`, `abc.ABCMeta`,
//!   and typing's and typing_extensions' metaclasses, with every base of the metaclass safe too.
//!   A metaclass of the repo is never safe, whatever its body does; nor is a library one off that
//!   list, the enum metaclass among them (its `__call__` looks a member up). The inferring modules
//!   (python_infer.rs) read the same rule through [`Constructions::metaclass_may_answer`].
//! - **Rebound** (edge case 5). The `__init__` of a class up to that one is bound again after its
//!   body: by an assignment, a `for` or a `with` target, `setattr` or `delattr` under any receiver
//!   with the name a literal, pytest's `monkeypatch` too, or `del`. A rebinding on `cls` may land on
//!   the method's class or any class below it; one on the first parameter of a metaclass's method,
//!   on any class not proven to have a plain metaclass; one on a receiver that names no one class,
//!   on every class. A receiver an import of a library brings in is no class of the repo.
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

use tree_sitter::{Node, Parser};

use crate::pytest_fixtures::{
    Import, Parsed, absolute_module, definition, dotted, module_file, named, parameter_name,
    string_value,
};
use crate::python_types::{ClassId, PythonTypes};
use crate::python_values::{Binding, bindings_of};

const INIT: &str = "__init__";
const NEW: &str = "__new__";
/// The methods Python gives the class, not an instance, without a `@classmethod` above them.
const ON_THE_CLASS: [&str; 3] = [NEW, "__init_subclass__", "__class_getitem__"];
const TYPE: (&str, &str) = ("builtins", "type");

/// A class by its file and the line of its name: the same in both of Pyrefly's runs.
type Place = (String, u32);

/// What a class's `metaclass=` proves of the `__call__` that a construction runs first.
#[derive(Clone, Copy, PartialEq)]
enum Metaclass {
    /// None is named, or `type`.
    Type,
    /// A safe one: `abc.ABCMeta`, or typing's.
    Plain,
    /// Any other: one of the repo, or a library's off the safe list.
    Own,
}

/// What a class statement says of its constructions.
struct Written {
    decorated: bool,
    metaclass: Metaclass,
    new: bool,
}

/// What the files prove of every construction.
#[derive(Default)]
pub struct Constructions {
    written: HashMap<Place, Written>,
    /// The classes whose `__init__` is bound again.
    rebound: HashSet<Place>,
    /// The classes a rebinding may land on, or on any class below them.
    rebound_below: HashSet<Place>,
    /// A metaclass's method rebinds the `__init__` of the class it is given.
    by_metaclass: bool,
    /// A rebinding names no one class.
    anywhere: bool,
    /// The library classes in the orders of the repo's whose metaclass may answer the call.
    own_call: HashSet<ClassName>,
    /// The module is off: every constructor the tool names runs, as the tool answers it.
    off: bool,
}

/// A library's class: its module and its name.
type ClassName = (String, String);

impl Constructions {
    /// The constructions with the module off (python_types.rs, `PythonModules`): nothing is
    /// replaced, and every `__init__` the tool names runs.
    pub fn off() -> Constructions {
        Constructions {
            off: true,
            ..Constructions::default()
        }
    }

    /// Whether the module is on, so its own answers, such as the first `__init__` written in the
    /// order where the tool names none, are added.
    pub fn on(&self) -> bool {
        !self.off
    }

    pub fn read(files: &[(String, String)], report: &dyn PythonTypes) -> Constructions {
        let mut parser = Parser::new();
        let _ = parser.set_language(&tree_sitter_python::LANGUAGE.into());
        let by_rel = files
            .iter()
            .enumerate()
            .map(|(i, (rel, _))| (rel.as_str(), i))
            .collect();
        let parsed: Vec<Parsed> = files
            .iter()
            .filter(|(_, text)| text.contains("class ") || text.contains(INIT))
            .filter_map(|(rel, text)| Parsed::new(&mut parser, rel, text))
            .collect();
        let mut reader = Reader {
            report,
            by_rel,
            metaclasses: Vec::new(),
            out: Constructions::default(),
        };
        for p in &parsed {
            reader.file(p);
        }
        reader.name_metaclasses();
        reader.library_metaclasses(&mut parser);
        reader.out
    }

    /// Whether what a construction of `class` runs may be another than the method `runs` defines:
    /// a decorator or a metaclass may put another class or value in its place.
    pub fn replaced(&self, report: &dyn PythonTypes, class: ClassId, runs: ClassId) -> bool {
        if self.off {
            return false;
        }
        // A class of the order the tool does not know may bring in a metaclass or a decorator.
        if !report.order_known(class) {
            return true;
        }
        let order = report.order_of(class);
        let upto = order
            .iter()
            .position(|c| *c == runs)
            .unwrap_or(order.len() - 1);
        if self.metaclass_may_answer(report, class) {
            return true;
        }
        order
            .iter()
            .enumerate()
            .any(|(i, c)| i <= upto && self.written_at(report, *c).is_some_and(|w| w.decorated))
    }

    /// Whether calling `class` may run another `__call__` than `type`'s: a class of its order, of
    /// the repo or a library, has a metaclass with one of its own, or not proven to have none. A
    /// class whose order the tool does not know may.
    pub fn metaclass_may_answer(&self, report: &dyn PythonTypes, class: ClassId) -> bool {
        if !report.order_known(class) {
            return true;
        }
        report.order_of(class).into_iter().any(|c| {
            if let Some(name) = report.library_class(c) {
                return self.own_call.contains(name);
            }
            self.written_at(report, c)
                .is_some_and(|w| w.metaclass == Metaclass::Own)
        })
    }

    /// Whether a construction of `class` is proven to run the `__init__` written in the class
    /// `runs`, the first of its order that has one.
    pub fn runs_init(&self, report: &dyn PythonTypes, class: ClassId, runs: ClassId) -> bool {
        if self.off {
            return true;
        }
        if self.anywhere || self.replaced(report, class, runs) {
            return false;
        }
        let mut after = false;
        for c in report.order_of(class) {
            if self.written_at(report, c).is_some_and(|w| w.new) {
                return false;
            }
            if let Some(place) = place_of(report, c)
                && (self.rebound_below.contains(&place) || !after && self.rebound.contains(&place))
            {
                return false;
            }
            // A library class may bring in a metaclass that the repo's code derives from.
            if self.by_metaclass
                && report
                    .library_class(c)
                    .is_some_and(|(module, _)| !matches!(module.as_str(), "builtins" | "typing"))
            {
                return false;
            }
            after |= c == runs;
        }
        true
    }

    fn written_at(&self, report: &dyn PythonTypes, class: ClassId) -> Option<&Written> {
        self.written.get(&place_of(report, class)?)
    }
}

fn place_of(report: &dyn PythonTypes, class: ClassId) -> Option<Place> {
    let (file, _, line) = report.class_place(class)?;
    Some((file.to_string(), line))
}

/// Reads the files into a Constructions.
struct Reader<'a> {
    report: &'a dyn PythonTypes,
    by_rel: HashMap<&'a str, usize>,
    /// Each class that names a metaclass other than `type`: the metaclass's name and its type.
    metaclasses: Vec<(Place, String, Option<String>)>,
    out: Constructions,
}

/// What a rebinding's receiver names.
enum Receiver {
    Class(Place),
    ClassOrBelow(Place),
    MadeByMetaclass,
    /// A class from outside the repo.
    Library,
    Unknown,
}

impl Reader<'_> {
    fn file(&mut self, p: &Parsed) {
        let rebinds = p.text.contains(INIT);
        let mut stack = vec![p.tree.root_node()];
        while let Some(n) = stack.pop() {
            match n.kind() {
                "class_definition" => self.class(p, n),
                "attribute" if rebinds && is_init(p, n) && written_to(n) => {
                    if let Some(object) = n.child_by_field_name("object") {
                        let receiver = self.receiver(p, object);
                        self.rebind(receiver);
                    }
                }
                "call" if rebinds => {
                    if let Some(receiver) = self.set_by_name(p, n) {
                        self.rebind(receiver);
                    }
                }
                _ => {}
            }
            stack.extend(named(n));
        }
    }

    fn rebind(&mut self, receiver: Receiver) {
        match receiver {
            Receiver::Class(c) => {
                self.out.rebound.insert(c);
            }
            Receiver::ClassOrBelow(c) => {
                self.out.rebound_below.insert(c);
            }
            Receiver::MadeByMetaclass => self.out.by_metaclass = true,
            Receiver::Library => {}
            Receiver::Unknown => self.out.anywhere = true,
        }
    }

    fn class(&mut self, p: &Parsed, class: Node<'_>) {
        let (Some(name), Some(body)) = (
            class.child_by_field_name("name"),
            class.child_by_field_name("body"),
        ) else {
            return;
        };
        let place = (p.rel.clone(), name.start_position().row as u32 + 1);
        let bound = bindings_of(p, body);
        if let Some(meta) = metaclass_of(p, class) {
            let name = dotted(p, meta).unwrap_or_default();
            if name != TYPE.1 {
                let ty = self.type_of(p, meta).map(Cow::into_owned);
                self.metaclasses.push((place.clone(), name, ty));
            }
        }
        self.out.written.insert(
            place,
            Written {
                decorated: class
                    .parent()
                    .is_some_and(|d| d.kind() == "decorated_definition"),
                metaclass: Metaclass::Type,
                new: bound.contains_key(NEW),
            },
        );
    }

    /// Says what each metaclass named proves, once every class was read.
    fn name_metaclasses(&mut self) {
        for (place, name, ty) in std::mem::take(&mut self.metaclasses) {
            let class = ty
                .as_deref()
                .and_then(|t| self.report.class_of_type(class_named(t)?));
            let plain = match class {
                // A metaclass of the repo, or with a base of the repo, is never proven plain,
                // whatever its body does: its `__new__`, `__init__`, `__prepare__` or `__call__`
                // may give the class another `__init__`, or make another class.
                Some(class) => self.report.order_of(class).into_iter().all(|c| {
                    self.report
                        .library_class(c)
                        .is_some_and(|(module, name)| is_plain_metaclass(module, name))
                }),
                None => match ty.as_deref().and_then(class_named) {
                    Some(t) => t
                        .rsplit_once('.')
                        .is_some_and(|(module, name)| is_plain_metaclass(module, name)),
                    None => is_plain_metaclass_named(&name),
                },
            };
            if let Some(written) = self.out.written.get_mut(&place) {
                written.metaclass = if plain {
                    Metaclass::Plain
                } else {
                    Metaclass::Own
                };
            }
        }
    }

    /// Finds the library classes whose metaclass may answer a construction: the standard library's
    /// enums, and a class of an installed package whose source names a metaclass that is not
    /// Python's own.
    fn library_metaclasses(&mut self, parser: &mut Parser) {
        let mut by_source: HashMap<&str, Vec<&ClassName>> = HashMap::new();
        for class in self.report.library_classes() {
            if class.0 == "enum" {
                self.out.own_call.insert(class.clone());
            } else {
                for source in self.report.library_sources(&class.0) {
                    by_source.entry(source).or_default().push(class);
                }
            }
        }
        for (source, classes) in by_source {
            let Some(p) = std::fs::read_to_string(source)
                .ok()
                .filter(|text| text.contains("metaclass"))
                .and_then(|text| Parsed::new(parser, source, &text))
            else {
                continue;
            };
            let mut stack = vec![p.tree.root_node()];
            while let Some(n) = stack.pop() {
                stack.extend(named(n));
                if n.kind() != "class_definition" {
                    continue;
                }
                let name = n.child_by_field_name("name").map(|x| p.src(x));
                let meta = metaclass_of(&p, n).map(|m| dotted(&p, m).unwrap_or_default());
                if meta.is_some_and(|m| m != TYPE.1 && !is_plain_metaclass_named(&m)) {
                    let own = classes.iter().filter(|c| Some(c.1.as_str()) == name);
                    self.out.own_call.extend(own.map(|c| (*c).clone()));
                }
            }
        }
    }

    /// The type Pyrefly gives an expression.
    fn type_of(&self, p: &Parsed, expr: Node<'_>) -> Option<Cow<'_, str>> {
        let at = |byte: usize| p.text[..byte].chars().count();
        self.report
            .type_at(&p.rel, at(expr.start_byte()), at(expr.end_byte()))
    }

    /// The receiver of `setattr(x, "__init__", v)` or `delattr(x, "__init__")`, under any name
    /// before `setattr`, and of pytest's `monkeypatch.setattr("module.Class.__init__", v)`.
    fn set_by_name(&self, p: &Parsed, call: Node<'_>) -> Option<Receiver> {
        let function = call.child_by_field_name("function")?;
        let called = match function.kind() {
            "attribute" => function.child_by_field_name("attribute")?,
            _ => function,
        };
        if !matches!(p.src(called), "setattr" | "delattr") {
            return None;
        }
        let arguments: Vec<Node> = named(call.child_by_field_name("arguments")?)
            .into_iter()
            .filter(|a| a.kind() != "comment")
            .collect();
        let argument = |at: usize, name: &str| {
            let plain = arguments
                .get(at)
                .copied()
                .filter(|a| !matches!(a.kind(), "keyword_argument" | "list_splat"));
            plain.or_else(|| {
                let by_name = arguments.iter().find(|a| {
                    a.kind() == "keyword_argument"
                        && a.child_by_field_name("name").map(|n| p.src(n)) == Some(name)
                })?;
                by_name.child_by_field_name("value")
            })
        };
        let target = argument(0, "target")?;
        if let Some(path) = string_value(p, target) {
            let class = path.strip_suffix(INIT)?.strip_suffix('.')?;
            return Some(self.class_by_path(p, class));
        }
        let name = argument(1, "name")?;
        (string_value(p, name)? == INIT).then(|| self.receiver(p, target))
    }

    /// What `module.Class`, written in a string, names.
    fn class_by_path(&self, p: &Parsed, path: &str) -> Receiver {
        match self.report.class_of_type(path) {
            Some(class) => self.class_place(class),
            None if self.is_library(p, path) => Receiver::Library,
            None => Receiver::Unknown,
        }
    }

    fn class_place(&self, class: ClassId) -> Receiver {
        place_of(self.report, class).map_or(Receiver::Unknown, Receiver::Class)
    }

    /// What the object a rebinding is written on names.
    fn receiver(&self, p: &Parsed, object: Node<'_>) -> Receiver {
        // `self.__class__` and `type(self)`: the instance's class, which may be any below.
        let instance = match object.kind() {
            "attribute"
                if object.child_by_field_name("attribute").map(|a| p.src(a))
                    == Some("__class__") =>
            {
                object.child_by_field_name("object")
            }
            "call" if object.child_by_field_name("function").map(|f| p.src(f)) == Some(TYPE.1) => {
                object
                    .child_by_field_name("arguments")
                    .map(named)
                    .filter(|a| a.len() == 1)
                    .map(|a| a[0])
            }
            _ => None,
        };
        if let Some(instance) = instance {
            return match self.first_parameter(p, instance) {
                Some(Receiver::Class(c)) => Receiver::ClassOrBelow(c),
                _ => Receiver::Unknown,
            };
        }
        if let Some(receiver) = self.first_parameter(p, object) {
            return receiver;
        }
        let Some(name) = dotted(p, object) else {
            return Receiver::Unknown;
        };
        let head = name.split('.').next().unwrap_or(&name);
        let bindings = match bound_around(p, object, head) {
            Around::Parameter => return Receiver::Unknown,
            Around::Bound(b) => b,
            Around::Nothing => Vec::new(),
        };
        if let [Binding::Import(import)] = &bindings[..] {
            let (Import::Name { module, .. } | Import::Module { module, .. }) = import;
            if self.is_library(p, module) {
                return Receiver::Library;
            }
        }
        if bindings.iter().any(|b| matches!(b, Binding::Value(..))) {
            return Receiver::Unknown;
        }
        let Some(written) = self.type_of(p, object) else {
            return Receiver::Unknown;
        };
        let Some(ty) = class_named(&written) else {
            return Receiver::Unknown;
        };
        let last = name.rsplit('.').next().unwrap_or(&name);
        let alias = last == name && matches!(bindings[..], [Binding::Import(_)]);
        if ty.rsplit('.').next() != Some(last) && !alias {
            return Receiver::Unknown;
        }
        match self.report.class_of_type(ty) {
            Some(class) => self.class_place(class),
            // A library's class, which a module of the repo imports.
            None if ty
                .rsplit_once('.')
                .is_some_and(|(module, _)| !self.report.is_repo_module(module)) =>
            {
                Receiver::Library
            }
            None => Receiver::Unknown,
        }
    }

    /// What a name holds when it is the first parameter of the method it is written in.
    fn first_parameter(&self, p: &Parsed, name: Node<'_>) -> Option<Receiver> {
        if name.kind() != "identifier" {
            return None;
        }
        let binds = |f: Node<'_>| -> Vec<String> {
            let parameters = f.child_by_field_name("parameters").map(named);
            parameters
                .into_iter()
                .flatten()
                .filter_map(|x| parameter_name(p, x).map(str::to_string))
                .collect()
        };
        let mut method = name.parent()?;
        while !(method.kind() == "function_definition"
            || method.kind() == "lambda" && binds(method).iter().any(|b| b == p.src(name)))
        {
            method = method.parent()?;
        }
        if binds(method).first().map(String::as_str) != Some(p.src(name)) {
            return None;
        }
        let statement = method
            .parent()
            .filter(|d| d.kind() == "decorated_definition")
            .unwrap_or(method);
        let class = statement
            .parent()?
            .parent()
            .filter(|c| c.kind() == "class_definition")?;
        let line = class.child_by_field_name("name")?.start_position().row as u32 + 1;
        let place = (p.rel.clone(), line);
        let Some(id) = self.report.class_written_at(&p.rel, line) else {
            return Some(Receiver::Unknown);
        };
        let makes_classes = self.report.order_of(id).into_iter().any(|c| {
            self.report
                .library_class(c)
                .is_some_and(|(m, n)| (m.as_str(), n.as_str()) == TYPE)
        });
        if makes_classes {
            return Some(Receiver::MadeByMetaclass);
        }
        let decorators: Vec<&str> = definition(statement)?
            .1
            .iter()
            .filter_map(|d| named(*d).first().map(|e| p.src(*e)))
            .collect();
        if decorators.contains(&"staticmethod") {
            return None;
        }
        let own = method.child_by_field_name("name").map(|n| p.src(n));
        Some(
            if decorators.contains(&"classmethod") || own.is_some_and(|n| ON_THE_CLASS.contains(&n))
            {
                Receiver::ClassOrBelow(place)
            } else {
                Receiver::Class(place)
            },
        )
    }

    /// Whether a module's path leads to no file of the repo, nor to a folder of it.
    fn is_library(&self, p: &Parsed, module: &str) -> bool {
        let module = absolute_module(&p.rel, module);
        let top = module.split('.').next().unwrap_or_default();
        if top.is_empty() || module_file(&self.by_rel, top, &p.rel).is_some() {
            return false;
        }
        let folders = std::iter::successors(p.rel.rsplit_once('/').map(|(d, _)| d), |d| {
            d.rsplit_once('/').map(|(d, _)| d)
        });
        let mut roots: Vec<String> = folders.map(|d| format!("{d}/{top}/")).collect();
        roots.extend([format!("{top}/"), format!("src/{top}/")]);
        !self
            .by_rel
            .keys()
            .any(|rel| roots.iter().any(|root| rel.starts_with(root.as_str())))
    }
}

/// Whether a metaclass of the standard library is known to leave what calling a class does to
/// `type.__call__`: `abc.ABCMeta` and typing's. The enum metaclass is not: its `__call__` looks a
/// member up, and `Color(1)` runs no `__init__`.
fn is_plain_metaclass(module: &str, name: &str) -> bool {
    matches!(
        (module, name),
        ("builtins", "type" | "object") | ("abc", "ABCMeta") | ("typing" | "typing_extensions", _)
    )
}

/// Whether a metaclass, by the name the code writes and no type, is a known plain one: the
/// standard library's names, bare or under their module.
fn is_plain_metaclass_named(written: &str) -> bool {
    match written.rsplit_once('.') {
        Some((module, name)) => is_plain_metaclass(module, name),
        None => written == "ABCMeta",
    }
}

/// The class `type[module.C]` is, without its arguments; None for any other type, or several.
fn class_named(ty: &str) -> Option<&str> {
    let inner = ty.strip_prefix("type[")?.strip_suffix(']')?;
    let class = inner.split('[').next()?;
    (class.contains('.') && !inner.contains(" | ")).then_some(class)
}

/// The value of a class statement's `metaclass=`.
fn metaclass_of<'t>(p: &Parsed, class: Node<'t>) -> Option<Node<'t>> {
    named(class.child_by_field_name("superclasses")?)
        .into_iter()
        .find(|a| {
            a.kind() == "keyword_argument"
                && a.child_by_field_name("name").map(|n| p.src(n)) == Some("metaclass")
        })?
        .child_by_field_name("value")
}

fn is_init(p: &Parsed, attribute: Node<'_>) -> bool {
    attribute
        .child_by_field_name("attribute")
        .is_some_and(|a| p.src(a) == INIT)
}

/// Whether an attribute is the target of an assignment, a loop, a `with` or a `del`, alone or in a
/// list of targets.
fn written_to(attribute: Node<'_>) -> bool {
    let mut n = attribute;
    while let Some(parent) = n.parent() {
        match parent.kind() {
            "pattern_list"
            | "tuple_pattern"
            | "list_pattern"
            | "list_splat_pattern"
            | "expression_list"
            | "parenthesized_expression"
            | "tuple"
            | "list" => n = parent,
            "as_pattern_target" | "delete_statement" => return true,
            // `x.__init__: T` binds nothing.
            "assignment" => {
                return parent.child_by_field_name("left") == Some(n)
                    && parent.child_by_field_name("right").is_some();
            }
            "augmented_assignment" | "for_statement" | "for_in_clause" => {
                return parent.child_by_field_name("left") == Some(n);
            }
            _ => return false,
        }
    }
    false
}

/// What binds a name where it is read.
enum Around {
    Parameter,
    Bound(Vec<Binding>),
    Nothing,
}

/// The bindings of the innermost scope around a node that binds a name.
fn bound_around(p: &Parsed, at: Node<'_>, name: &str) -> Around {
    let mut crossed = false;
    let mut up = at.parent();
    while let Some(n) = up {
        let function = matches!(n.kind(), "function_definition" | "lambda");
        if function {
            let parameters = n.child_by_field_name("parameters").map(named);
            let mut parameters = parameters.into_iter().flatten();
            if parameters.any(|x| parameter_name(p, x) == Some(name)) {
                return Around::Parameter;
            }
        }
        let class_body = n
            .child_by_field_name("body")
            .filter(|b| n.kind() == "class_definition" && at.start_byte() >= b.start_byte());
        let body = match n.kind() {
            "module" => Some(n),
            // A class's names are seen in its own body alone.
            "class_definition" if crossed || class_body.is_none() => None,
            "class_definition" | "function_definition" => n.child_by_field_name("body"),
            _ => None,
        };
        if let Some(found) = body.and_then(|b| bindings_of(p, b).remove(name)) {
            return Around::Bound(found);
        }
        crossed |= function || class_body.is_some();
        up = n.parent();
    }
    Around::Nothing
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::python_values::tests::Classes;

    /// Whether a construction of `Db`, the last class of `text`, runs its own `__init__`, with
    /// `typed` giving the type of a metaclass the fake tool does not read from the file.
    fn db_runs_init(text: &str, typed: &[(&str, &str)]) -> bool {
        let classes = Classes::new(text, typed);
        let line = text[..text.find("class Db").expect("Db is written")]
            .matches('\n')
            .count() as u32
            + 1;
        let db = classes.class_written_at("app.py", line).expect("Db's id");
        let files = [("app.py".to_string(), text.to_string())];
        let constructions = Constructions::read(&files, &classes);
        constructions.runs_init(&classes, db, db)
    }

    #[test]
    fn a_class_body_does_not_see_the_names_of_the_class_around_it() {
        let rebound = |within: &str| {
            format!(
                "class Db:\n    def __init__(self):\n        pass\n\n\nclass Out:\n    from somelib import Db\n{within}"
            )
        };
        // In `In`'s body `Db` is the module's class; in `Out`'s own it is the library's.
        let below = rebound("    class In:\n        Db.__init__ = print\n");
        assert!(!db_runs_init(&below, &[]));
        assert!(db_runs_init(&rebound("    Db.__init__ = print\n"), &[]));
    }

    const DB: &str = "    def __init__(self):\n        self.n = 1\n";

    /// The safe metaclasses, each as the code writes it and the type the tool gives it.
    pub(crate) const SAFE_METACLASSES: [(&str, &[(&str, &str)]); 5] = [
        ("class Db:\n", &[]),
        (
            "class Db(metaclass=abc.ABCMeta):\n",
            &[("abc.ABCMeta", "type[abc.ABCMeta]")],
        ),
        ("class Db(metaclass=ABCMeta):\n", &[]),
        (
            "class Db(metaclass=typing._ProtocolMeta):\n",
            &[("typing._ProtocolMeta", "type[typing._ProtocolMeta]")],
        ),
        (
            "class Db(metaclass=typing_extensions._ProtocolMeta):\n",
            &[(
                "typing_extensions._ProtocolMeta",
                "type[typing_extensions._ProtocolMeta]",
            )],
        ),
    ];

    #[test]
    fn a_safe_metaclass_keeps_the_init() {
        for (head, typed) in SAFE_METACLASSES {
            assert!(db_runs_init(&format!("{head}{DB}"), typed), "{head}");
        }
    }

    #[test]
    fn a_library_metaclass_off_the_safe_list_drops_the_init() {
        for (head, typed) in [
            (
                "class Db(metaclass=lib.Meta):\n",
                &[("lib.Meta", "type[lib.Meta]")][..],
            ),
            (
                "class Db(metaclass=enum.EnumMeta):\n",
                &[("enum.EnumMeta", "type[enum.EnumMeta]")][..],
            ),
            // A metaclass the tool gives no type and the name does not prove safe.
            ("class Db(metaclass=Meta):\n", &[][..]),
        ] {
            assert!(!db_runs_init(&format!("{head}{DB}"), typed), "{head}");
        }
    }

    /// A metaclass `Meta(type)` with the method given, written above `class Db(metaclass=Meta)`.
    fn meta(method: &str) -> String {
        format!("class Other:\n    pass\nclass Meta(type):\n{method}")
    }

    /// Bodies of a metaclass of the repo: each one drops the edge and the exact class, whatever it
    /// does, those that change nothing too.
    pub(crate) const REPO_METACLASS_METHODS: [&str; 31] = [
        // Changes nothing.
        "    pass\n",
        "    def register(cls):\n        pass\n",
        "    def __new__(mcs, name, bases, ns):\n        return type.__new__(mcs, name, bases, ns)\n",
        "    def __new__(mcs, name, bases, ns):\n        return super().__new__(mcs, name, bases, ns)\n",
        "    def __new__(mcs, name, bases, ns, **kw):\n        klass = super().__new__(mcs, name, bases, ns, **kw)\n        register(klass)\n        return klass\n",
        "    def __init__(cls, name, bases, ns):\n        super().__init__(name, bases, ns)\n        register(cls.__name__)\n",
        // Only deletes keys of the namespace, as marshmallow's `SchemaMeta`.
        "    def __new__(mcs, name, bases, attrs):\n        for k in [k for k in attrs if k.startswith('f')]:\n            del attrs[k]\n        attrs.pop('x', None)\n        meta = attrs.get('Meta')\n        return super().__new__(mcs, name, bases, attrs)\n",
        // Its own `__call__`.
        "    def __call__(cls, *a):\n        return 1\n",
        // The second review's probes.
        "    def __new__(mcs, name, bases, ns):\n        ns['__init__'] = lambda self: None\n        return super().__new__(mcs, name, bases, ns)\n",
        "    def __new__(mcs, name, bases, ns):\n        return Other\n",
        "    def __new__(mcs, name, bases, ns):\n        ns.update(execute=None)\n        return super().__new__(mcs, name, bases, ns)\n",
        "    def __new__(mcs, name, bases, ns):\n        ns.setdefault('__init__', None)\n        return type.__new__(mcs, name, bases, ns)\n",
        "    def __new__(mcs, name, bases, ns):\n        fill(ns)\n        return super().__new__(mcs, name, bases, ns)\n",
        "    def __new__(mcs, name, bases, ns):\n        cls = super().__new__(mcs, name, bases, ns)\n        cls.__init__ = None\n        return cls\n",
        "    def __new__(mcs, name, bases, ns):\n        cls = super().__new__(mcs, name, bases, ns)\n        setattr(cls, 'execute', None)\n        return cls\n",
        "    def __new__(mcs, name, bases, ns):\n        cls = super().__new__(mcs, name, bases, ns)\n        cls = Other\n        return cls\n",
        "    def __new__(mcs, name, bases, ns):\n        super().__new__(mcs, name, bases, ns)\n",
        "    def __init__(cls, name, bases, ns):\n        cls.__init__ = lambda self: None\n",
        "    def __init__(cls, name, bases, ns):\n        setattr(cls, 'execute', None)\n",
        "    __new__ = staticmethod(make)\n",
        // The third review's probes: a copy of the namespace, a literal dict, another dict, other
        // bases, the class through another local, `__prepare__`.
        "    def __new__(mcs, name, bases, attrs):\n        new_attrs = {k: v for k, v in attrs.items()}\n        new_attrs['__init__'] = lambda self: None\n        return super().__new__(mcs, name, bases, new_attrs)\n",
        "    def __new__(mcs, name, bases, ns):\n        return super().__new__(mcs, name, bases, {'__init__': lambda self: None})\n",
        "    def __new__(mcs, name, bases, ns):\n        other = {'__init__': lambda self: None}\n        return super().__new__(mcs, name, bases, other)\n",
        "    def __new__(mcs, name, bases, ns):\n        bases = (Other,)\n        return super().__new__(mcs, name, bases, ns)\n",
        "    def __new__(mcs, name, bases, ns):\n        cls = super().__new__(mcs, name, bases, ns)\n        c = cls\n        c.execute = None\n        return cls\n",
        "    def __init__(cls, name, bases, ns):\n        c = cls\n        c.__init__ = lambda self: None\n",
        "    @classmethod\n    def __prepare__(mcs, name, bases):\n        return {'__init__': lambda self: None}\n",
        "    def __new__(mcs, name, bases, ns):\n        cls = super().__new__(mcs, name, bases, ns)\n        fix(cls)\n        return cls\n",
        "    def __new__(mcs, name, bases, ns):\n        d = ns\n        d['__init__'] = lambda self: None\n        return super().__new__(mcs, name, bases, ns)\n",
        "    def __new__(mcs, name, bases, ns):\n        ns |= {'__init__': None}\n        return super().__new__(mcs, name, bases, ns)\n",
        "    def __new__(mcs, name, bases, namespace=None, **kw):\n        return super().__new__(mcs, name, bases, {'__init__': None})\n",
    ];

    #[test]
    fn any_metaclass_of_the_repo_drops_the_init() {
        for method in REPO_METACLASS_METHODS {
            let text = format!("{}class Db(metaclass=Meta):\n{DB}", meta(method));
            assert!(!db_runs_init(&text, &[]), "{method}");
            // The same in a base of the metaclass.
            let text = format!(
                "{}class Sub(Meta):\n    pass\nclass Db(metaclass=Sub):\n{DB}",
                meta(method)
            );
            assert!(!db_runs_init(&text, &[]), "{method}");
            // And on a base of the class.
            let text = format!(
                "{}class Base(metaclass=Meta):\n    pass\nclass Db(Base):\n{DB}",
                meta(method)
            );
            assert!(!db_runs_init(&text, &[]), "{method}");
        }
    }
}
