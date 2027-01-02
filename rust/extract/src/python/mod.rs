//! Python, read through tree-sitter: classes, their fields, functions and methods, imports and
//! calls, the names a module gives other modules, and the SQL in its strings. Type-based resolution
//! is no part of the extraction: code-graph-tools does it.
pub mod builtins;
mod flow;
mod holders;
mod passed_sql;
mod reads;
mod scopes;
mod strings;
mod type_uses;

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use tree_sitter::{Node, Tree};

use crate::collector::Collector;
use crate::contract::{
    ExternalLookup, ExtractedEdge, ExtractedExport, ExtractedSymbol, Extraction, HeldDefault,
    Meaning, RE_EXPORT, labels,
};
use crate::js::{DOC_MAX, clip, one_line};
use crate::kit::{hash_file_row, member_hint};
use crate::md5_hex::md5_hex;
use crate::sql::{
    SQL_ARGUMENT_NAMES, has_sql_only_token, language_marked_lines, names_sql, sql_in_code,
};
use crate::tree16::{
    self, COMMENT_TYPES, Source16, ancestors, children, descendants_of_type, doc_of, end,
    field_children, named, normalized_hash, signature_of, start, start_line,
};
use builtins::BUILTINS;
use flow::{Several, Use};
use holders::{AttributeDefaults, Defaults, attribute_defaults, parameter_defaults};
use reads::{dotted_pattern, gives_value, is_read, is_target};
use scopes::{
    Binding, BodyNames, body_names, defined_more_than_once, field_text, global_names,
    has_type_parameter, import_names, is_scope, module_bindings_once, param_name, rebound_globals,
    scope_bindings, target_names, with_targets,
};
use strings::{joins_strings, string_value};
use type_uses::TypeUse;

/// The longest text a call whose callee is no name is named by (`CALLEE_TEXT_MAX`).
const CALLEE_TEXT_MAX: usize = 80;
/// How much of a module-level assignment's text its signature reads (`DATA_SIGNATURE_TEXT`).
const DATA_SIGNATURE_TEXT: usize = 140;
/// The longest a signature is kept (`SIGNATURE_MAX`).
const SIGNATURE_MAX: usize = 200;
/// The receivers that name the class a method is written in (`PY_RECEIVERS_OF_CLASS`).
const RECEIVERS_OF_CLASS: [&str; 2] = ["self", "cls"];
/// The methods a call of a class runs to make and set up its instance (`PY_CONSTRUCTORS`).
const CONSTRUCTORS: [&str; 2] = ["__init__", "__new__"];
/// The methods Python gives the class itself with no `@classmethod`.
const METHODS_OF_CLASS: [&str; 3] = ["__new__", "__init_subclass__", "__class_getitem__"];
/// The may edge rules of a call of a parameter and of an attribute, as in the other languages that
/// read a holder's default.
const PARAMETER_RULE: &str = "parameter";
const MEMBER_RULE: &str = "member";
/// The decorator that marks an overload stub, and the modules that give it (`OVERLOAD`).
const OVERLOAD: &str = "overload";
const OVERLOAD_MODULES: [&str; 2] = ["typing", "typing_extensions"];
/// The decorators that declare a method a subclass must give, by the module that gives them (the
/// Library Reference, "abc"), and the base that makes a class a protocol (the typing
/// specification, "Protocols").
const ABSTRACT_DECORATORS: [&str; 4] = [
    "abstractmethod",
    "abstractproperty",
    "abstractclassmethod",
    "abstractstaticmethod",
];
const ABSTRACT_MODULES: [&str; 1] = ["abc"];
/// The decorators whose property takes an assignment on the object itself, and so keeps its getter.
const PLAIN_PROPERTIES: [&str; 2] = ["property", "abstractproperty"];
const PROTOCOL: &str = "Protocol";
const PROTOCOL_MODULES: [&str; 2] = OVERLOAD_MODULES;
/// What the signature of a method declared with no code ends with, as a stub file writes one. The
/// dead-code listing reads it (`has_no_body` in rust/read/src/dead_code.rs).
const NO_CODE: &str = " ...";
/// The file a package is imported through, whose names are the package's.
const PACKAGE_FILE: &str = "__init__.py";
/// The parts of a target that hold several targets (`TARGET_GROUPS`).
const TARGET_GROUPS: [&str; 9] = [
    "pattern_list",
    "tuple_pattern",
    "list_pattern",
    "tuple",
    "list",
    "list_splat_pattern",
    "list_splat",
    "parenthesized_expression",
    "expression_list",
];

fn is_receiver_of_class(name: &str) -> bool {
    RECEIVERS_OF_CLASS.contains(&name)
}

/// Whether a name starts with an ASCII capital, `/^[A-Z]/`.
fn capitalized(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_uppercase())
}

/// The kind of a call of an imported name, which its spelling alone tells a class from a function.
fn call_kind(name: &str) -> &'static str {
    if capitalized(name) {
        "instantiates"
    } else {
        "calls"
    }
}

/// `exportedName`: 0 for a name that starts with `_`.
fn exported_name(name: &str) -> u32 {
    u32::from(!name.starts_with('_'))
}

/// A definition's anchor: the decorated definition around it, else itself.
fn anchor_of(node: Node<'_>) -> Node<'_> {
    match node.parent() {
        Some(p) if p.kind() == "decorated_definition" => p,
        _ => node,
    }
}

/// `lastCodeLine`: the last line of a node's code, past the comments tree-sitter puts at a block's end.
fn last_code_line(node: Node<'_>) -> u32 {
    let mut at = node;
    loop {
        let kids = children(at);
        match kids.iter().rev().find(|k| k.kind() != "comment") {
            None => return tree16::end_line(at),
            Some(k) => at = *k,
        }
    }
}

/// `pyDocstring`: the string a body opens with, '' when it opens with anything else.
fn py_docstring(body: Option<Node<'_>>, src: &Source16) -> String {
    let Some(first) = body.and_then(|b| named(b).into_iter().find(|c| c.kind() != "comment"))
    else {
        return String::new();
    };
    if first.kind() != "expression_statement" {
        return String::new();
    }
    let Some(string) = named(first)
        .into_iter()
        .next()
        .filter(|s| s.kind() == "string")
    else {
        return String::new();
    };
    let text: String = named(string)
        .into_iter()
        .filter(|c| c.kind() == "string_content")
        .map(|c| src.text(c))
        .collect();
    clip(&one_line(&text), DOC_MAX)
}

/// `isDottedName`: a name or a dotted chain of names and nothing else.
fn is_dotted_name(node: Node<'_>) -> bool {
    node.kind() == "identifier"
        || (node.kind() == "attribute"
            && node
                .child_by_field_name("object")
                .is_some_and(is_dotted_name))
}

/// The names of a dotted name, first to last; None for any other expression.
fn dotted_parts(node: Node<'_>) -> Option<Vec<Node<'_>>> {
    if !is_dotted_name(node) {
        return None;
    }
    let mut parts = Vec::new();
    let mut at = node;
    while let (Some(inner), Some(name)) = (
        at.child_by_field_name("object"),
        at.child_by_field_name("attribute"),
    ) {
        parts.push(name);
        at = inner;
    }
    parts.push(at);
    parts.reverse();
    Some(parts)
}

/// `insideDefinition`: whether a node sits inside a function or a class.
fn inside_definition(node: Node<'_>) -> bool {
    for p in ancestors(node) {
        if is_scope(p.kind()) || p.kind() == "class_definition" {
            return true;
        }
    }
    false
}

/// The name type checkers take as true and a running program as false.
const TYPE_CHECKING: &str = "TYPE_CHECKING";
/// The module that gives it.
const TYPING: &str = "typing";

/// The names a file gives what tells a type checker from a running program.
struct TypingNames {
    /// The module `typing`, by `import typing` or `import typing as t`.
    modules: HashSet<String>,
    /// `TYPE_CHECKING` itself, and what `from typing import TYPE_CHECKING as TC` calls it.
    flags: HashSet<String>,
}

impl TypingNames {
    fn of(root: Node<'_>, src: &Source16) -> TypingNames {
        let mut names = TypingNames {
            modules: HashSet::new(),
            flags: HashSet::from([TYPE_CHECKING.to_string()]),
        };
        for stmt in descendants_of_type(root, &["import_statement", "import_from_statement"]) {
            let (into, wanted) = if stmt.kind() == "import_statement" {
                (&mut names.modules, TYPING)
            } else if field_text(stmt, "module_name", src).as_deref() == Some(TYPING) {
                (&mut names.flags, TYPE_CHECKING)
            } else {
                continue;
            };
            into.extend(
                field_children(stmt, "name")
                    .into_iter()
                    .map(|name| import_names(name, src))
                    .filter(|(name, _)| name.as_deref() == Some(wanted))
                    .map(|(_, alias)| alias.unwrap_or_else(|| wanted.to_string())),
            );
        }
        names
    }
}

/// Whether `node` is in the branch of an `if TYPE_CHECKING:` or an `if typing.TYPE_CHECKING:` that
/// runs under a type checker alone, each by a name of `names`, in parentheses or not; an `else` is not.
fn for_type_checkers(node: Node<'_>, src: &Source16, names: &TypingNames) -> bool {
    let is_type_checking = |condition: Node<'_>| match condition.kind() {
        "identifier" => names.flags.contains(&src.text(condition)),
        "attribute" => {
            field_text(condition, "attribute", src).as_deref() == Some(TYPE_CHECKING)
                && field_text(condition, "object", src).is_some_and(|o| names.modules.contains(&o))
        }
        _ => false,
    };
    let mut child = node;
    for around in ancestors(node) {
        if ["if_statement", "elif_clause"].contains(&around.kind())
            && around.child_by_field_name("consequence") == Some(child)
            && unparenthesized(around.child_by_field_name("condition"))
                .is_some_and(is_type_checking)
        {
            return true;
        }
        child = around;
    }
    false
}

/// `plainString`: a plain string literal's text: no f-string, no bytes, no implicit concatenation.
fn plain_string(node: Node<'_>, src: &Source16) -> Option<String> {
    if node.kind() != "string" {
        return None;
    }
    let parts = named(node);
    if parts
        .iter()
        .any(|c| !matches!(c.kind(), "string_start" | "string_content" | "string_end"))
    {
        return None;
    }
    let open = parts
        .iter()
        .find(|c| c.kind() == "string_start")
        .map(|c| src.text(*c))
        .unwrap_or_default();
    if open.contains(['f', 'F', 'b', 'B']) {
        return None;
    }
    Some(
        parts
            .iter()
            .filter(|c| c.kind() == "string_content")
            .map(|c| src.text(*c))
            .collect(),
    )
}

/// `importMark`: a call through an import of `module`; a relative import names the repo's own code.
fn import_mark(module: &str) -> Option<ExternalLookup> {
    if module.starts_with('.') {
        return None;
    }
    let base = module.replace('.', "/");
    Some(ExternalLookup::Import {
        module: module.to_string(),
        searched: Some(vec![format!("{base}.py"), format!("{base}/")]),
    })
}

/// `attributeTargets`: the attributes a target assigns, one or each of a tuple or list.
fn attribute_targets<'t>(node: Option<Node<'t>>, into: &mut Vec<Node<'t>>) {
    let Some(node) = node else { return };
    if node.kind() == "attribute" {
        into.push(node);
    } else if matches!(
        node.kind(),
        "pattern_list"
            | "tuple_pattern"
            | "list_pattern"
            | "tuple"
            | "list"
            | "parenthesized_expression"
    ) {
        for c in named(node) {
            attribute_targets(Some(c), into);
        }
    }
}

fn nearest_of<'t>(node: Node<'t>, kinds: &[&str]) -> Option<Node<'t>> {
    ancestors(node).find(|p| kinds.contains(&p.kind()))
}

fn nearest_class(node: Node<'_>) -> Option<Node<'_>> {
    nearest_of(node, &["class_definition"])
}

fn nearest_function(node: Node<'_>) -> Option<Node<'_>> {
    nearest_of(node, &["function_definition", "lambda"])
}

/// `lambdaLabel`: the call a lambda is passed to, by keyword or not, else its line.
fn lambda_label(lambda: Node<'_>, src: &Source16) -> String {
    let arg = match lambda.parent() {
        Some(p) if p.kind() == "keyword_argument" => p,
        _ => lambda,
    };
    let function = arg
        .parent()
        .filter(|a| a.kind() == "argument_list")
        .and_then(|a| a.parent())
        .filter(|c| c.kind() == "call")
        .and_then(|c| c.child_by_field_name("function"));
    let name = function.and_then(|f| match f.kind() {
        "identifier" => Some(src.text(f)),
        "attribute" => field_text(f, "attribute", src),
        _ => None,
    });
    match name.filter(|n| !n.is_empty()) {
        Some(name) => format!("callback of `{name}`"),
        None => format!("function at line {}", start_line(lambda)),
    }
}

/// Strings sorted as JavaScript's default sort orders them, by UTF-16 code units.
fn sorted_utf16(names: HashSet<String>) -> Vec<String> {
    let mut names: Vec<String> = names.into_iter().collect();
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    names
}

/// `pyFields`: the names a class binds to anything but a method.
fn py_fields(cls: Node<'_>, bindings: &HashMap<String, Binding>, src: &Source16) -> Vec<String> {
    let own: HashMap<&String, &Binding> = bindings
        .iter()
        .filter(|(_, b)| **b != Binding::Global)
        .collect();
    let mut fields: HashSet<String> = own
        .iter()
        .filter(|(_, b)| !matches!(b, Binding::Function { .. }))
        .map(|(n, _)| (*n).clone())
        .collect();
    if let Some(body) = cls.child_by_field_name("body") {
        for a in descendants_of_type(body, &["assignment", "augmented_assignment"]) {
            if nearest_class(a).map(|c| c.id()) != Some(cls.id()) {
                continue;
            }
            let mut targets = Vec::new();
            attribute_targets(a.child_by_field_name("left"), &mut targets);
            for t in targets {
                let object = t.child_by_field_name("object");
                let attr = field_text(t, "attribute", src).filter(|a| !a.is_empty());
                if let (Some(object), Some(attr)) = (object, attr)
                    && object.kind() == "identifier"
                    && is_receiver_of_class(&src.text(object))
                    && !own.contains_key(&attr)
                {
                    fields.insert(attr);
                }
            }
        }
    }
    sorted_utf16(fields)
}

/// The names a read of an object's attribute gives no plain method of the class for, though a `def` of
/// the name may be its own or a parent's: an accessor, and a name a method binds on `self` or `cls`;
/// but for the class's `fields` (`py_fields`), which say so already.
fn no_plain_method(cls: Node<'_>, fields: &[String], src: &Source16) -> Vec<String> {
    let Some(body) = cls.child_by_field_name("body") else {
        return Vec::new();
    };
    let (mut assignments, mut methods) = (Vec::new(), Vec::new());
    assignments_in(body, &mut assignments, &mut methods);
    let accessors = methods
        .into_iter()
        .filter(|m| is_accessor(*m, src))
        .filter_map(|m| field_text(m, "name", src));
    let bound = bound_on_self(cls, body, src).filter_map(|a| field_text(a, "attribute", src));
    let names = accessors.chain(bound).filter(|n| !fields.contains(n));
    sorted_utf16(names.collect())
}

/// Whether a method is an accessor by a decorator: `@property` or one named after it, such as
/// `@functools.cached_property`, or a part of a property, `@total.setter`.
fn is_accessor(method: Node<'_>, src: &Source16) -> bool {
    decorator_names(method, src).iter().any(|name| {
        name.ends_with("property") || matches!(name.as_str(), "setter" | "getter" | "deleter")
    })
}

/// The getters of a class's properties that a read of the name on an object of the class runs: the one
/// method of the name under a decorator whose name ends in `property`, where the class's body binds
/// the name to nothing but it and the other parts of its property. Where a method also assigns the
/// name on `self`, only a plain property's: that assignment runs its setter, and replaces any other's
/// value, as a `cached_property`'s.
fn property_getters<'t>(
    cls: Node<'t>,
    bindings: &HashMap<String, Binding>,
    src: &Source16,
    is_stub: &dyn Fn(Node<'_>) -> bool,
) -> Vec<Node<'t>> {
    let Some(body) = cls.child_by_field_name("body") else {
        return Vec::new();
    };
    let mut methods = Vec::new();
    assignments_in(body, &mut Vec::new(), &mut methods);
    let mut by_name: HashMap<String, Vec<Node<'t>>> = HashMap::new();
    for method in methods.iter().copied().filter(|m| is_accessor(*m, src)) {
        if let Some(name) = field_text(method, "name", src) {
            by_name.entry(name).or_default().push(method);
        }
    }
    if by_name.is_empty() {
        return Vec::new();
    }
    let several = defined_more_than_once(cls, src, is_stub);
    let assigned: HashSet<String> = bound_on_self(cls, body, src)
        .filter(|a| a.parent().is_none_or(|p| p.kind() != "delete_statement"))
        .filter_map(|a| field_text(a, "attribute", src))
        .collect();
    let getter_of = |(name, parts): (String, Vec<Node<'t>>)| {
        let bound = match bindings.get(&name) {
            Some(Binding::Function { .. }) => 1,
            _ => several.get(&name).map_or(0, Vec::len),
        };
        let mut getters = parts.iter().copied().filter_map(|part| {
            let names = decorator_names(part, src);
            let getter = names.iter().find(|n| n.ends_with("property"))?;
            Some((part, PLAIN_PROPERTIES.contains(&getter.as_str())))
        });
        let (getter, plain) = getters.next()?;
        let is_one = getters.next().is_none() && parts.len() == bound;
        (is_one && (plain || !assigned.contains(&name))).then_some(getter)
    };
    by_name.into_iter().filter_map(getter_of).collect()
}

/// The name of each decorator of a method: a plain name, an attribute's own, or what a call calls.
fn decorator_names(method: Node<'_>, src: &Source16) -> Vec<String> {
    let Some(definition) = method
        .parent()
        .filter(|p| p.kind() == "decorated_definition")
    else {
        return Vec::new();
    };
    named(definition)
        .into_iter()
        .filter(|d| d.kind() == "decorator")
        .filter_map(|d| named(d).into_iter().find(|c| c.kind() != "comment"))
        .filter_map(|c| match c.kind() {
            "call" => called_name(c, src),
            _ => target_name(c, src),
        })
        .collect()
}

/// Each attribute a method of a class binds on `self` or `cls`, or deletes there.
fn bound_on_self<'t>(
    cls: Node<'t>,
    body: Node<'t>,
    src: &Source16,
) -> impl Iterator<Item = Node<'t>> {
    descendants_of_type(body, &["attribute"])
        .into_iter()
        .filter(move |a| {
            a.child_by_field_name("object")
                .is_some_and(|o| o.kind() == "identifier" && is_receiver_of_class(&src.text(o)))
                && is_target(*a)
                && nearest_class(*a).map(|c| c.id()) == Some(cls.id())
        })
}

/// `assignmentTargets`: each target of an assignment chain, and the value at its end.
fn assignment_targets(a: Node<'_>) -> (Vec<Node<'_>>, Option<Node<'_>>) {
    let mut targets = Vec::new();
    let mut at = Some(a);
    while let Some(n) = at.filter(|n| matches!(n.kind(), "assignment" | "augmented_assignment")) {
        if let Some(left) = n.child_by_field_name("left") {
            targets.push(left);
        }
        at = n.child_by_field_name("right");
    }
    (targets, at)
}

fn unparenthesized(node: Option<Node<'_>>) -> Option<Node<'_>> {
    let mut n = node;
    while let Some(p) =
        n.filter(|p| p.kind() == "parenthesized_expression" && p.named_child_count() == 1)
    {
        n = p.named_child(0);
    }
    n
}

/// `writtenAttributes`: the attributes a target writes, starred ones included.
fn written_attributes<'t>(node: Option<Node<'t>>, into: &mut Vec<Node<'t>>) {
    let Some(n) = unparenthesized(node) else {
        return;
    };
    if n.kind() == "attribute" {
        into.push(n);
    } else if matches!(
        n.kind(),
        "pattern_list"
            | "tuple_pattern"
            | "list_pattern"
            | "tuple"
            | "list"
            | "list_splat_pattern"
            | "list_splat"
    ) {
        for c in named(n) {
            written_attributes(Some(c), into);
        }
    }
}

/// `firstParameter`: a function's first parameter when it is positional.
fn first_parameter(function: Node<'_>, src: &Source16) -> Option<String> {
    let params = function.child_by_field_name("parameters")?;
    let first = named(params).into_iter().find(|p| p.kind() != "comment")?;
    if !matches!(
        first.kind(),
        "identifier" | "typed_parameter" | "default_parameter" | "typed_default_parameter"
    ) {
        return None;
    }
    if first.kind() == "typed_parameter"
        && named(first).first().map(|n| n.kind()) != Some("identifier")
    {
        return None;
    }
    param_name(first, src)
}

/// Whether `function` is decorated by the built-in `name`, `@staticmethod` or
/// `@builtins.staticmethod`; a name rebound to it or imported under another name is not followed.
fn is_decorated(function: Node<'_>, name: &str, src: &Source16) -> bool {
    function
        .parent()
        .filter(|p| p.kind() == "decorated_definition")
        .is_some_and(|p| {
            named(p).into_iter().any(|d| {
                d.kind() == "decorator"
                    && named(d)
                        .into_iter()
                        .find(|c| c.kind() != "comment")
                        .is_some_and(|c| {
                            let written = src.text(c);
                            written.strip_prefix("builtins.").unwrap_or(&written) == name
                        })
            })
        })
}

/// `assignmentsIn`: each outermost assignment under `node` outside the scopes in it, and each
/// function defined there.
fn assignments_in<'t>(
    node: Node<'t>,
    assignments: &mut Vec<Node<'t>>,
    functions: &mut Vec<Node<'t>>,
) {
    for c in named(node) {
        if c.kind() == "function_definition" {
            functions.push(c);
        } else if matches!(c.kind(), "assignment" | "augmented_assignment") {
            assignments.push(c);
        } else if c.kind() != "class_definition" && !is_scope(c.kind()) {
            assignments_in(c, assignments, functions);
        }
    }
}

/// `pyFieldNodes`: the fields of a class, each by its name with the statement its node spans.
fn py_field_nodes<'t>(cls: Node<'t>, src: &Source16) -> Vec<(String, Node<'t>)> {
    let Some(body) = cls.child_by_field_name("body") else {
        return Vec::new();
    };
    let statement_of = |a: Node<'t>| match a.parent() {
        Some(p) if p.kind() == "expression_statement" => p,
        _ => a,
    };
    let (mut assignments, mut methods) = (Vec::new(), Vec::new());
    assignments_in(body, &mut assignments, &mut methods);
    let mut in_body: Vec<(String, Node<'t>)> = Vec::new();
    let mut callables: HashSet<String> = methods
        .iter()
        .filter_map(|m| field_text(*m, "name", src))
        .collect();
    for a in &assignments {
        let (targets, value) = assignment_targets(*a);
        for t in targets {
            let target = unparenthesized(Some(t));
            if let Some(target) = target
                && target.kind() == "identifier"
                && unparenthesized(value).is_some_and(|v| v.kind() == "lambda")
            {
                callables.insert(src.text(target));
            }
            let mut names = Vec::new();
            target_names(target, src, &mut names);
            for n in names {
                if !in_body.iter().any(|(k, _)| *k == n) {
                    in_body.push((n, statement_of(*a)));
                }
            }
        }
    }
    let mut on_first: Vec<(String, Node<'t>)> = Vec::new();
    for m in &methods {
        let first = if is_decorated(*m, "staticmethod", src) {
            None
        } else {
            first_parameter(*m, src)
        };
        let (Some(first), Some(m_body)) = (first, m.child_by_field_name("body")) else {
            continue;
        };
        let (mut written, mut ignored) = (Vec::new(), Vec::new());
        assignments_in(m_body, &mut written, &mut ignored);
        for a in written {
            for t in assignment_targets(a).0 {
                let mut attrs = Vec::new();
                written_attributes(Some(t), &mut attrs);
                for attr in attrs {
                    let object = attr.child_by_field_name("object");
                    let name = field_text(attr, "attribute", src).filter(|n| !n.is_empty());
                    if let (Some(object), Some(name)) = (object, name)
                        && object.kind() == "identifier"
                        && src.text(object) == first
                        && !on_first.iter().any(|(k, _)| *k == name)
                    {
                        on_first.push((name, statement_of(a)));
                    }
                }
            }
        }
    }
    let mut fields = in_body;
    for (name, statement) in on_first {
        if !fields.iter().any(|(k, _)| *k == name) {
            fields.push((name, statement));
        }
    }
    fields.retain(|(name, _)| !callables.contains(name));
    fields
}

/// The built-in type an expression of this kind has by its form alone.
fn literal_type(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "string" | "concatenated_string" => "str",
        "integer" => "int",
        "float" => "float",
        "list" | "list_comprehension" => "list",
        "dictionary" | "dictionary_comprehension" => "dict",
        "set" | "set_comprehension" => "set",
        "tuple" => "tuple",
        _ => return None,
    })
}

/// `fieldAccess`: what an attribute does to the field it names.
fn field_access(attribute: Node<'_>) -> Option<&'static str> {
    let parent = attribute.parent();
    if let Some(p) = parent {
        if p.kind() == "call"
            && p.child_by_field_name("function").map(|f| f.id()) == Some(attribute.id())
        {
            return None;
        }
        if p.kind() == "decorator" {
            return None;
        }
    }
    let mut child = attribute;
    let mut at = parent;
    while let Some(a) = at.filter(|a| TARGET_GROUPS.contains(&a.kind())) {
        child = a;
        at = a.parent();
    }
    if let Some(a) = at {
        if a.kind() == "delete_statement" {
            return Some("writes_field");
        }
        if matches!(a.kind(), "assignment" | "augmented_assignment")
            && a.child_by_field_name("left").map(|l| l.id()) == Some(child.id())
        {
            return if a.kind() == "assignment" && a.child_by_field_name("right").is_none() {
                None
            } else {
                Some("writes_field")
            };
        }
    }
    Some("reads_field")
}

/// `evaluatedOutside`: whether `child` of `scope`, through `grandchild`, is evaluated in the scope
/// around it.
fn evaluated_outside(scope: Node<'_>, child: Node<'_>, grandchild: Option<Node<'_>>) -> bool {
    let is_field =
        |field: &str| scope.child_by_field_name(field).map(|f| f.id()) == Some(child.id());
    match scope.kind() {
        "function_definition" => is_field("parameters") || is_field("return_type"),
        "lambda" => is_field("parameters"),
        "class_definition" => !is_field("body"),
        _ => named(scope)
            .into_iter()
            .find(|c| c.kind() == "for_in_clause")
            .is_some_and(|first| {
                child.id() == first.id()
                    && grandchild.is_some_and(|g| {
                        first.child_by_field_name("right").map(|r| r.id()) == Some(g.id())
                    })
            }),
    }
}

/// What code is written directly in (`PyPlace`).
#[derive(Clone, Copy, PartialEq, Eq)]
enum Place {
    Module,
    Class,
    Function,
}

/// The names a Python database entry point is called by, whatever its receiver
/// (`PYTHON_SQL_CALLS`): DB-API cursors and connections, datasette's database, pandas,
/// SQLAlchemy's `text` and Django's `raw`. A string handed to one as its first positional argument,
/// or as a keyword argument of SQL_ARGUMENT_NAMES, is SQL in any letter case.
const PYTHON_SQL_CALLS: [&str; 12] = [
    "execute",
    "executemany",
    "executescript",
    "execute_fn",
    "execute_write",
    "execute_write_script",
    "execute_write_many",
    "read_sql",
    "read_sql_query",
    "raw",
    "text",
    "mogrify",
];

/// Whether `call` is a call of a database entry point, by the name it calls.
fn is_sql_call(call: Node<'_>, src: &Source16) -> bool {
    called_name(call, src).is_some_and(|n| PYTHON_SQL_CALLS.contains(&n.as_str()))
}

/// The key of the symbol of the definition at `anchor`, its first decorator's place.
fn definition_key(anchor: Node<'_>) -> String {
    format!("def\u{0}{}", start(anchor))
}

/// The name a call calls: a plain name, or an attribute's own name.
fn called_name(call: Node<'_>, src: &Source16) -> Option<String> {
    let function = call.child_by_field_name("function")?;
    match function.kind() {
        "identifier" => Some(src.text(function)),
        "attribute" => field_text(function, "attribute", src),
        _ => None,
    }
}

/// The name a target of an assignment gives a value: a plain name, an attribute's own name, or a
/// subscript's key written as a plain string.
fn target_name(target: Node<'_>, src: &Source16) -> Option<String> {
    match target.kind() {
        "identifier" => Some(src.text(target)),
        "attribute" => field_text(target, "attribute", src),
        "subscript" => target
            .child_by_field_name("subscript")
            .and_then(|k| plain_string(k, src)),
        _ => None,
    }
}

/// The arguments of `call` that hand it its SQL: the first positional one, and the value of each
/// keyword argument of SQL_ARGUMENT_NAMES.
fn sql_arguments<'t>(call: Node<'t>, src: &Source16) -> Vec<Node<'t>> {
    let keywords = call
        .child_by_field_name("arguments")
        .filter(|a| a.kind() == "argument_list")
        .map(named)
        .unwrap_or_default()
        .into_iter()
        .filter(|a| {
            a.kind() == "keyword_argument"
                && field_text(*a, "name", src)
                    .is_some_and(|n| SQL_ARGUMENT_NAMES.contains(&n.as_str()))
        })
        .filter_map(|a| a.child_by_field_name("value"));
    first_positional(call).into_iter().chain(keywords).collect()
}

/// The first positional argument of `call`, if it has one.
fn first_positional<'t>(call: Node<'t>) -> Option<Node<'t>> {
    let arguments = call
        .child_by_field_name("arguments")
        .filter(|a| a.kind() == "argument_list")?;
    named(arguments)
        .into_iter()
        .find(|a| a.kind() != "comment")
        .filter(|a| {
            !matches!(
                a.kind(),
                "keyword_argument" | "list_splat" | "dictionary_splat"
            )
        })
}

/// The names of the file handed bare to a database call as its SQL (`sqlBoundNames`), directly or
/// as the variable of a `for` loop over the name, as `MIGRATIONS` in
/// `for statement in MIGRATIONS: db.execute(statement)`.
fn sql_bound_names(root: Node<'_>, src: &Source16) -> HashSet<String> {
    let mut bound: HashSet<String> = descendants_of_type(root, &["call"])
        .into_iter()
        .filter(|call| is_sql_call(*call, src))
        .flat_map(|call| sql_arguments(call, src))
        .filter(|a| a.kind() == "identifier")
        .map(|a| src.text(a))
        .collect();
    let looped: Vec<String> = descendants_of_type(root, &["for_statement"])
        .into_iter()
        .filter(|f| loops_bound_name(*f, src, &bound))
        .filter_map(|f| f.child_by_field_name("right"))
        .filter(|over| over.kind() == "identifier")
        .map(|over| src.text(over))
        .collect();
    bound.extend(looped);
    bound
}

/// Whether the variable of a `for` loop is a plain name of `bound`.
fn loops_bound_name(for_loop: Node<'_>, src: &Source16, bound: &HashSet<String>) -> bool {
    for_loop
        .child_by_field_name("left")
        .is_some_and(|v| v.kind() == "identifier" && bound.contains(&src.text(v)))
}

/// The expression a string of code is the value of: the string itself, or the parentheses, `%`
/// template or `.format` call around it, or the `+` or implicit concatenation it is part of.
fn string_expression<'t>(node: Node<'t>, src: &Source16) -> Node<'t> {
    let mut at = node;
    for parent in ancestors(node) {
        let left = parent.child_by_field_name("left") == Some(at);
        at = match parent.kind() {
            "parenthesized_expression" => parent,
            "binary_operator"
                if left && field_text(parent, "operator", src).as_deref() == Some("%") =>
            {
                parent
            }
            "attribute" if field_text(parent, "attribute", src).as_deref() == Some("format") => {
                match parent.parent() {
                    Some(call)
                        if call.kind() == "call"
                            && call.child_by_field_name("function") == Some(parent) =>
                    {
                        call
                    }
                    _ => return at,
                }
            }
            _ if joins_strings(Some(parent), src) => parent,
            _ => return at,
        };
    }
    at
}

/// Whether a string of code is SQL by where it goes (`sqlCallSite`), rules 1, 2 and 4 of "SQL in
/// strings" in src/languages/sql/README.md: an argument that hands a database call its SQL; the
/// value assigned to a plain name of `bound`, itself or as an element of a list or tuple, or an
/// element of a list or tuple a `for` loop over a name of `bound` runs over; or the value given to
/// a name that says SQL (`names_sql`): a variable, attribute or subscript key it is assigned to, a
/// dict key, a keyword argument, or the first positional argument of a call so named.
fn goes_to_sql_call(node: Node<'_>, src: &Source16, bound: &HashSet<String>) -> bool {
    let value = string_expression(node, src);
    let Some(parent) = value.parent() else {
        return false;
    };
    if matches!(parent.kind(), "list" | "tuple") {
        return element_bound_to_sql(parent, src, bound);
    }
    match parent.kind() {
        "argument_list" => parent.parent().is_some_and(|call| {
            (is_sql_call(call, src) && sql_arguments(call, src).contains(&value))
                || (called_name(call, src).is_some_and(|n| names_sql(&n))
                    && first_positional(call) == Some(value))
        }),
        "keyword_argument" => {
            parent.child_by_field_name("value") == Some(value)
                && field_text(parent, "name", src).is_some_and(|n| names_sql(&n))
        }
        "pair" => {
            parent.child_by_field_name("value") == Some(value)
                && parent
                    .child_by_field_name("key")
                    .and_then(|k| plain_string(k, src))
                    .is_some_and(|k| names_sql(&k))
        }
        "assignment" | "augmented_assignment" => {
            let Some(target) = parent.child_by_field_name("left") else {
                return false;
            };
            parent.child_by_field_name("right") == Some(value)
                && ((target.kind() == "identifier" && bound.contains(&src.text(target)))
                    || target_name(target, src).is_some_and(|n| names_sql(&n)))
        }
        _ => false,
    }
}

/// Whether a list or tuple holds SQL in each element (rule 2): it is assigned to a plain name of
/// `bound`, or a `for` loop whose variable is a plain name of `bound` runs over it.
fn element_bound_to_sql(list: Node<'_>, src: &Source16, bound: &HashSet<String>) -> bool {
    let list = string_expression(list, src);
    let Some(parent) = list.parent() else {
        return false;
    };
    match parent.kind() {
        "assignment" => {
            parent.child_by_field_name("right") == Some(list)
                && parent
                    .child_by_field_name("left")
                    .is_some_and(|t| t.kind() == "identifier" && bound.contains(&src.text(t)))
        }
        "for_statement" => {
            parent.child_by_field_name("right") == Some(list)
                && loops_bound_name(parent, src, bound)
        }
        _ => false,
    }
}

/// Where the walk is (`Around`).
#[derive(Clone)]
struct Around {
    scope: usize,
    container: usize,
    owner: usize,
    place: Place,
    holder: Option<String>,
    cls: Option<String>,
    in_function: bool,
}

/// An edge as `Collector.edge` writes it: `call` is a call's position and what its lookup proves,
/// `at` where a use that is no call writes its name.
struct Edge<'a> {
    kind: &'a str,
    dst: String,
    line: u32,
    hint: Option<String>,
    bound: Option<&'a str>,
    local: Option<String>,
    call: Option<(usize, Option<ExternalLookup>)>,
    at: Option<usize>,
    /// The module the name may be reached through (`Py::module_path`).
    key: Option<Vec<String>>,
}

/// The edge a rule states, from row `src`.
fn written(src: usize, e: Edge<'_>) -> ExtractedEdge {
    let (call, pos, external) = match (e.call, e.at) {
        (Some((pos, external)), _) => (Some(1), Some(pos), external),
        (None, at) => (None, at, None),
    };
    ExtractedEdge {
        src,
        kind: e.kind.to_string(),
        dst_name: e.dst,
        line: e.line,
        hint: e.hint,
        bound: e.bound.map(str::to_string),
        local: e.local.filter(|l| !l.is_empty()),
        call,
        pos,
        external,
        key: e.key,
        ..Default::default()
    }
}

type Bindings = Rc<HashMap<String, Binding>>;

/// A value read: its symbol, its name, the module it is imported from and the one it is reached through.
type ValueRead = (usize, String, Option<String>, Option<Vec<String>>);

/// A scope's unfollowed `@overload` stubs, by stub: all such stubs of its name, in order.
type StubGroups<'t> = Rc<HashMap<usize, Rc<Vec<Node<'t>>>>>;

/// The walk of one file, with the lookups its rules cache.
struct Py<'t> {
    src: &'t Source16,
    root: Node<'t>,
    /// Whether the file is a package's `__init__`.
    is_package: bool,
    /// `defined_more_than_once` of each scope asked, by the scope's node.
    several: HashMap<usize, Rc<HashMap<String, Vec<u32>>>>,
    out: Collector,
    aliases: HashMap<String, String>,
    sources: HashMap<String, String>,
    bound: HashSet<String>,
    classes: HashSet<String>,
    bare: RefCell<HashMap<usize, Bindings>>,
    with_stubs: RefCell<HashMap<usize, Bindings>>,
    stub_groups: RefCell<HashMap<usize, StubGroups<'t>>>,
    stub_nodes: HashMap<usize, usize>,
    /// The getters of the classes visited (`property_getters`), by node.
    getters: HashSet<usize>,
    module_names: BodyNames,
    /// The names the module binds once, and how; filled before the walk.
    module_once: HashMap<String, Binding>,
    /// The names the module binds to more than one thing; filled before the walk.
    several_names: Several,
    /// The module's names a function or a class rebinds through `global`.
    rebound: HashSet<String>,
    /// Each value read already written.
    read: HashSet<ValueRead>,
    /// Each value read of a name with several bindings already written: its symbol, its name and
    /// what it may be.
    several_reads: HashSet<(usize, String, Vec<Meaning>)>,
    globals: HashSet<String>,
    class_names: RefCell<HashMap<usize, Rc<BodyNames>>>,
    /// The defaults of each function's parameters and of each class's attributes a call reads.
    parameter_defaults: RefCell<HashMap<usize, Rc<Defaults<'t>>>>,
    attribute_defaults: RefCell<HashMap<usize, Rc<AttributeDefaults<'t>>>>,
    /// The names handed bare to a database call as its SQL.
    sql_bound: HashSet<String>,
    /// The lines a `language=` comment marks, each with whether it marks SQL.
    language_marked: HashMap<u32, bool>,
    /// The row of each class, by the line it starts on and its name.
    class_rows: HashMap<(u32, String), usize>,
    /// The names in types, written once the walk has made every symbol (`Py::write_type_uses`).
    type_uses: Vec<TypeUse<'t>>,
}

impl<'t> Py<'t> {
    fn text(&self, node: Node<'_>) -> String {
        self.src.text(node)
    }

    fn edge(&mut self, src: usize, e: Edge<'_>) {
        self.out.push_edge(written(src, e));
    }

    /// `edge` of an import or a re-export of the file, `type_only` when type checkers alone run it.
    fn import_edge(&mut self, type_only: bool, e: Edge<'_>) {
        self.out.push_edge(ExtractedEdge {
            type_only: type_only.then_some(1),
            ..written(0, e)
        });
    }

    /// `edge` of an attribute read or written as a field. A read on one of Python's built-ins, or on a
    /// literal of one, is marked with it.
    fn field_edge(&mut self, attribute: Node<'_>, src: usize, e: Edge<'_>) {
        let reads = e.kind == "reads_field";
        let no_value = reads && !gives_value(attribute);
        let object = attribute.child_by_field_name("object");
        let external = object
            .filter(|_| reads && !no_value && e.bound.is_none() && e.key.is_none())
            .and_then(|object| match object.kind() {
                "identifier" => self.external_mark(object, &self.text(object), Some(&e.dst)),
                kind => literal_type(kind).map(ExternalLookup::builtin),
            });
        self.out.push_edge(ExtractedEdge {
            no_value: no_value.then_some(1),
            external,
            ..written(src, e)
        });
    }

    /// `edge` for a call of what may be a holder, with the default the file gives it.
    fn holder_call(&mut self, callee: Node<'t>, src: usize, e: Edge<'_>) {
        let held = self.held_default(callee, src).map(Box::new);
        self.out.push_edge(ExtractedEdge {
            held,
            ..written(src, e)
        });
    }

    fn bare(&self, scope: Node<'_>) -> Bindings {
        if let Some(b) = self.bare.borrow().get(&scope.id()) {
            return b.clone();
        }
        let b = Rc::new(scope_bindings(scope, self.src, &|_| false));
        self.bare.borrow_mut().insert(scope.id(), b.clone());
        b
    }

    fn bindings_of(&self, scope: Node<'_>) -> Bindings {
        if let Some(b) = self.with_stubs.borrow().get(&scope.id()) {
            return b.clone();
        }
        let b = Rc::new(scope_bindings(scope, self.src, &|d| self.is_stub(d)));
        self.with_stubs.borrow_mut().insert(scope.id(), b.clone());
        b
    }

    /// `bindingWhere`: how the scopes around a node bind a name, with the scope that answers.
    fn binding_where<'n>(
        &self,
        stubs: bool,
        node: Node<'n>,
        name: &str,
    ) -> Option<(Binding, Node<'n>)> {
        let mut crossed = false;
        let mut child = node;
        let mut grandchild: Option<Node<'n>> = None;
        for scope in ancestors(node) {
            let class_scope = scope.kind() == "class_definition";
            let own_scope = class_scope || is_scope(scope.kind());
            let outside = own_scope && evaluated_outside(scope, child, grandchild);
            if own_scope && !outside && !(class_scope && crossed) {
                let bindings = if stubs {
                    self.bindings_of(scope)
                } else {
                    self.bare(scope)
                };
                match bindings.get(name) {
                    Some(Binding::Global) => return None,
                    Some(b) => return Some((b.clone(), scope)),
                    None => {}
                }
                // A class's names are seen in its own body alone, not in a class or a def inside it.
                crossed = true;
            }
            // A class's type parameters are seen in its bases and in its methods, unlike its names.
            if own_scope && (class_scope || !outside) && has_type_parameter(scope, name, self.src) {
                return Some((Binding::Value, scope));
            }
            grandchild = Some(child);
            child = scope;
        }
        None
    }

    fn local_binding(&self, node: Node<'_>, name: &str) -> Option<Binding> {
        self.binding_where(true, node, name).map(|(b, _)| b)
    }

    /// `isStub`: whether a definition is an `@overload` stub.
    fn is_stub(&self, definition: Node<'_>) -> bool {
        self.is_marked(definition, &[OVERLOAD], &OVERLOAD_MODULES)
    }

    /// Whether a decorator of a definition is one of `names` of one of `modules`, by its import.
    fn is_marked(&self, definition: Node<'_>, names: &[&str], modules: &[&str]) -> bool {
        definition
            .parent()
            .filter(|p| p.kind() == "decorated_definition")
            .is_some_and(|decorated| {
                named(decorated)
                    .into_iter()
                    .filter(|c| c.kind() == "decorator")
                    .filter_map(|d| named(d).into_iter().find(|c| c.kind() != "comment"))
                    .any(|e| self.is_import_of(e, names, modules))
            })
    }

    /// Whether the expression `e` is one of `names` as one of `modules` gives it: imported from the
    /// module, or read on the module's own name.
    fn is_import_of(&self, e: Node<'_>, names: &[&str], modules: &[&str]) -> bool {
        let lookup = |n: Node<'_>| {
            let name = self.text(n);
            self.binding_where(false, n, &name)
                .map(|(b, _)| b)
                .or_else(|| self.bare(self.root).get(&name).cloned())
        };
        match e.kind() {
            "identifier" => matches!(lookup(e), Some(Binding::Import { name, module })
                if names.contains(&name.as_str()) && modules.contains(&module.as_str())),
            "attribute" => {
                let named_so = field_text(e, "attribute", self.src)
                    .is_some_and(|name| names.contains(&name.as_str()));
                let object = e
                    .child_by_field_name("object")
                    .filter(|o| o.kind() == "identifier");
                named_so
                    && matches!(object.and_then(lookup), Some(Binding::Module { module })
                        if modules.contains(&module.as_str()))
            }
            _ => false,
        }
    }

    /// Whether a method is declared and holds no code: abstract, or one of a protocol, with a body
    /// of nothing but a docstring, `...`, `pass` or `raise NotImplementedError`.
    fn declares_only(&self, method: Node<'_>) -> bool {
        let Some(class) = nearest_class(method) else {
            return false;
        };
        let of_protocol = || {
            let bases = class.child_by_field_name("superclasses");
            bases.map(named).unwrap_or_default().into_iter().any(|b| {
                let base = generic_base(b);
                self.is_import_of(base, &[PROTOCOL], &PROTOCOL_MODULES)
            })
        };
        let body = method.child_by_field_name("body");
        body.is_some_and(|b| named(b).into_iter().all(|s| self.does_nothing(s)))
            && (self.is_marked(method, &ABSTRACT_DECORATORS, &ABSTRACT_MODULES) || of_protocol())
    }

    /// Whether a statement is a docstring, `...`, `pass` or `raise NotImplementedError`.
    fn does_nothing(&self, statement: Node<'_>) -> bool {
        let inner = named(statement).into_iter().find(|c| c.kind() != "comment");
        match statement.kind() {
            "comment" | "pass_statement" => true,
            "expression_statement" => {
                inner.is_some_and(|e| matches!(e.kind(), "ellipsis" | "string"))
            }
            "raise_statement" => inner
                .and_then(|e| match e.kind() {
                    "call" => e.child_by_field_name("function"),
                    _ => Some(e),
                })
                .is_some_and(|e| self.text(e) == "NotImplementedError"),
            _ => false,
        }
    }

    /// `unfollowed`: the `@overload` stubs of a scope no definition of their name follows there.
    fn unfollowed(&self, definition: Node<'t>, scope: Node<'t>) -> Option<Rc<Vec<Node<'t>>>> {
        let known = self.stub_groups.borrow().get(&scope.id()).cloned();
        let groups = match known {
            Some(g) => g,
            None => {
                let mut by_name: Vec<(String, Vec<Node<'t>>)> = Vec::new();
                fn walk<'t>(
                    n: Node<'t>,
                    src: &Source16,
                    by_name: &mut Vec<(String, Vec<Node<'t>>)>,
                ) {
                    for c in named(n) {
                        let name = (c.kind() == "function_definition")
                            .then(|| field_text(c, "name", src))
                            .flatten()
                            .filter(|n| !n.is_empty());
                        if let Some(name) = name {
                            match by_name.iter_mut().find(|(k, _)| *k == name) {
                                Some((_, list)) => list.push(c),
                                None => by_name.push((name, vec![c])),
                            }
                        } else if c.kind() != "function_definition"
                            && c.kind() != "class_definition"
                            && !is_scope(c.kind())
                        {
                            walk(c, src, by_name);
                        }
                    }
                }
                let body = if scope.kind() == "module" {
                    Some(scope)
                } else {
                    scope.child_by_field_name("body")
                };
                if let Some(body) = body {
                    walk(body, self.src, &mut by_name);
                }
                let mut groups = HashMap::new();
                for (_, list) in by_name {
                    let mut runs = list.len();
                    while runs > 0 && self.is_stub(list[runs - 1]) {
                        runs -= 1;
                    }
                    let open = Rc::new(list[runs..].to_vec());
                    for d in open.iter() {
                        groups.insert(d.id(), open.clone());
                    }
                }
                let groups = Rc::new(groups);
                self.stub_groups
                    .borrow_mut()
                    .insert(scope.id(), groups.clone());
                groups
            }
        };
        groups.get(&definition.id()).cloned()
    }

    /// `externalMark`: where a call's lookup ends past the functions around it.
    fn external_mark(
        &self,
        at: Node<'_>,
        name: &str,
        member: Option<&str>,
    ) -> Option<ExternalLookup> {
        for p in ancestors(at).take_while(|p| !is_scope(p.kind())) {
            if p.kind() == "class_definition" {
                let known = self.class_names.borrow().get(&p.id()).cloned();
                let names = known.or_else(|| {
                    let body = p.child_by_field_name("body")?;
                    let names = Rc::new(body_names(body, self.src));
                    self.class_names.borrow_mut().insert(p.id(), names.clone());
                    Some(names)
                });
                if names.is_some_and(|n| n.bound.contains(name) || n.star) {
                    return None;
                }
            }
        }
        if let Some(module) = self.module_names.imports.get(name)
            && !self.globals.contains(name)
        {
            return import_mark(module);
        }
        if self.module_names.bound.contains(name)
            || self.module_names.star
            || self.globals.contains(name)
        {
            return None;
        }
        let builtin = BUILTINS.get(name)?;
        (member.is_none_or(|m| builtin.contains(m))).then(|| ExternalLookup::builtin(name))
    }

    fn target(&self, name: &str) -> String {
        self.aliases
            .get(name)
            .cloned()
            .unwrap_or_else(|| name.to_string())
    }

    fn is_class(&self, name: &str) -> bool {
        self.classes.contains(name)
            || (self.bound.contains(name) && capitalized(&self.target(name)))
    }

    /// What a use of a module-level name is of, among the things the module binds it to.
    fn module_use(&self, node: Node<'_>, name: &str) -> Use {
        self.several_names
            .at(node, name, self.src, &|d| self.is_stub(d))
    }

    /// Whether the name a member is read on is one the module binds to several things, of which no
    /// one that a lookup of the name in the file gives holds there on proof.
    fn is_unproven_object(&self, object: Node<'_>, name: &str) -> bool {
        match self.module_use(object, name) {
            Use::Only => false,
            Use::Of(Binding::Import { .. } | Binding::Module { .. }) => {
                self.several_names.defines(name)
            }
            Use::Of(_) => false,
            Use::Unproven(_) => true,
        }
    }

    /// `moduleReference`: a module-level name, looked up in the module a `from m import A as B` names,
    /// or the one of its several bindings that holds at `node`.
    #[allow(clippy::too_many_arguments)]
    fn module_reference(
        &mut self,
        node: Node<'_>,
        scope: usize,
        kind: &str,
        name: &str,
        line: u32,
        call: Option<(usize, Option<ExternalLookup>)>,
        at: Option<usize>,
    ) {
        let mut kind = kind;
        let mut call = call;
        let mut several = None;
        let (dst, module, bound) = match self.module_use(node, name) {
            Use::Only => {
                let module = self.sources.get(name).cloned();
                let bound = module.is_some().then_some("import");
                (self.target(name), module, bound)
            }
            Use::Of(Binding::Import {
                name: original,
                module,
            }) => {
                if let Some((_, external)) = &mut call {
                    *external = import_mark(&module);
                    kind = call_kind(&original);
                }
                (original, Some(module), Some("import"))
            }
            Use::Of(one @ (Binding::Function { line } | Binding::Class { line })) => {
                if call.is_some() {
                    let is_class = matches!(one, Binding::Class { .. });
                    kind = if is_class { "instantiates" } else { "calls" };
                }
                (name.to_string(), Some(line.to_string()), Some("function"))
            }
            Use::Of(_) => (name.to_string(), None, Some("value")),
            Use::Unproven(may) => {
                several = Some(may);
                (name.to_string(), None, Some("value"))
            }
        };
        let edge = Edge {
            kind,
            dst,
            line,
            hint: module,
            bound,
            local: None,
            call,
            at,
            key: None,
        };
        self.out.push_edge(ExtractedEdge {
            several,
            ..written(scope, edge)
        });
    }

    /// What a name is on proof, where it is written: what the scopes around it bind it to, else what
    /// the module binds it to once. A function, a class or an import some function rebinds through
    /// `global` is not proven.
    fn proven_binding(&self, node: Node<'_>, name: &str) -> Option<Binding> {
        match self.binding_where(true, node, name) {
            Some((local, _)) => Some(local),
            None => self
                .module_once
                .get(name)
                .filter(|b| **b == Binding::Value || !self.rebound.contains(name))
                .cloned(),
        }
    }

    /// The module the dotted name written as `parts` may be, when its first name is bound by an
    /// import: that import's module as it writes it, then each name looked up from there. `conf`
    /// under `from pkg import conf` is `["pkg", "conf"]`, `pkg.conf` under `import pkg.conf` the
    /// same, and `c` under `import pkg.conf as c` is `["pkg.conf"]`. Only the resolver knows
    /// whether each of those names is a module.
    fn module_path(&self, parts: &[Node<'_>]) -> Option<Vec<String>> {
        let (first, rest) = parts.split_first()?;
        let mut path = match self.proven_binding(*first, &self.text(*first))? {
            Binding::Module { module } => vec![module],
            Binding::Import { name, module } => vec![module, name],
            _ => return None,
        };
        path.extend(rest.iter().map(|part| self.text(*part)));
        Some(path)
    }

    /// `module_path` of an expression that is a dotted name, else None.
    fn module_path_of(&self, object: Node<'_>) -> Option<Vec<String>> {
        self.module_path(&dotted_parts(object)?)
    }

    /// A name read as a value through what may be a module, `conf.RATE`: a `references` edge, once
    /// per symbol and target.
    fn member_read(&mut self, member: Node<'_>, object: String, key: Vec<String>, scope: usize) {
        let edge = self.member_value(member, &object, key);
        self.read_once(scope, edge);
    }

    /// A name read as a value: a `references` edge, once per symbol and target.
    fn value_read(&mut self, node: Node<'_>, scope: usize) {
        if let Some(edge) = self.name_value(node) {
            return self.read_once(scope, edge);
        }
        let name = self.text(node);
        let around = self.binding_where(true, node, &name);
        if around.is_none() {
            return self.several_read(node, name, scope);
        }
        // A name a function or a class defines more than once may mean each definition.
        if let Some((Binding::Value, holder)) = around {
            let known = self.several.get(&holder.id()).cloned();
            let several = known.unwrap_or_else(|| {
                let found = defined_more_than_once(holder, self.src, &|d| self.is_stub(d));
                Rc::new(found)
            });
            self.several.insert(holder.id(), several.clone());
            for line in several.get(&name).into_iter().flatten() {
                self.read_once(scope, self.definition_read(node, *line));
            }
        }
    }

    /// A name the module binds to more than one thing, read as a value: a `references` edge that
    /// names each it may be there, once per symbol and what they are.
    fn several_read(&mut self, node: Node<'_>, name: String, scope: usize) {
        let may = self
            .several_names
            .may_be(node, &name, self.src, &|d| self.is_stub(d));
        let Some(may) = may.filter(|may| !may.is_empty()) else {
            return;
        };
        if self
            .several_reads
            .insert((scope, name.clone(), may.clone()))
        {
            self.out.push_edge(ExtractedEdge {
                src: scope,
                kind: "references".to_string(),
                dst_name: name,
                line: start_line(node),
                bound: Some("value".to_string()),
                pos: Some(start(node)),
                several: Some(may),
                ..Default::default()
            });
        }
    }

    /// The `references` edge of a name read as a value where it means the definition on `line`.
    fn definition_read(&self, node: Node<'_>, line: u32) -> Edge<'static> {
        Edge {
            kind: "references",
            dst: self.text(node),
            line: start_line(node),
            hint: Some(line.to_string()),
            bound: Some("function"),
            local: None,
            call: None,
            at: Some(start(node)),
            key: None,
        }
    }

    fn read_once(&mut self, scope: usize, edge: Edge<'_>) {
        let module = edge.hint.clone().filter(|_| edge.key.is_none());
        let read = (scope, edge.dst.clone(), module, edge.key.clone());
        if !edge.dst.is_empty() && self.read.insert(read) {
            self.edge(scope, edge);
        }
    }

    /// The `references` edge of `member`, read on `object`, which may be the module `key`.
    fn member_value(&self, member: Node<'_>, object: &str, key: Vec<String>) -> Edge<'static> {
        Edge {
            kind: "references",
            dst: self.text(member),
            line: start_line(member),
            hint: Some(member_hint(object)),
            bound: None,
            local: None,
            call: None,
            at: Some(start(member)),
            key: Some(key),
        }
    }

    /// The `references` edge of a name read as a value, to what the name is on proof
    /// (`proven_binding`): a name imported from a module, one the module itself binds, or a function
    /// or a class defined inside a function or a class around the read, found by its line.
    fn name_value(&self, node: Node<'_>) -> Option<Edge<'static>> {
        let name = self.text(node);
        let (dst, module) = match self.binding_where(true, node, &name) {
            Some((Binding::Import { name, module }, _)) => (name, Some(module)),
            Some((Binding::Function { line } | Binding::Class { line }, _)) => {
                return Some(self.definition_read(node, line));
            }
            Some(_) => return None,
            None => match self.proven_binding(node, &name)? {
                Binding::Import { name, module } => (name, Some(module)),
                Binding::Value | Binding::Function { .. } | Binding::Class { .. } => (name, None),
                _ => return None,
            },
        };
        Some(Edge {
            kind: "references",
            dst,
            line: start_line(node),
            bound: module.is_some().then_some("import"),
            hint: module,
            local: None,
            call: None,
            at: Some(start(node)),
            key: None,
        })
    }

    /// The default the file gives the holder a call calls: a parameter, or an attribute of the class
    /// the call is in, read on the method's own first parameter. None when it is no name.
    fn held_default(&self, callee: Node<'t>, scope: usize) -> Option<HeldDefault> {
        let (rule, value) = match callee.kind() {
            "identifier" => (PARAMETER_RULE, self.parameter_default(callee)?),
            "attribute" => (MEMBER_RULE, self.attribute_default(callee)?),
            _ => return None,
        };
        let value = unparenthesized(Some(value))?;
        let edge = match value.kind() {
            "identifier" => self.name_value(value)?,
            "attribute" => {
                let object = value.child_by_field_name("object")?;
                let key = self.module_path_of(object)?;
                let member = value.child_by_field_name("attribute")?;
                self.member_value(member, &self.text(object), key)
            }
            _ => return None,
        };
        Some(HeldDefault {
            rule: rule.to_string(),
            value: written(scope, edge),
        })
    }

    /// The default of the parameter a name is, when nothing gives the parameter another value.
    fn parameter_default(&self, name: Node<'t>) -> Option<Node<'t>> {
        let text = self.text(name);
        let (_, function) = self.binding_where(true, name, &text)?;
        let known = self
            .parameter_defaults
            .borrow()
            .get(&function.id())
            .cloned();
        let defaults = known.unwrap_or_else(|| {
            let read = Rc::new(parameter_defaults(function, self.src));
            let mut cache = self.parameter_defaults.borrow_mut();
            cache.insert(function.id(), read.clone());
            read
        });
        defaults.get(&text).copied()
    }

    /// The value the class around a method gives the attribute `self.x` the method reads: what
    /// `__init__` stores there, a parameter's default when it stores that parameter, else what the
    /// class's body gives it.
    fn attribute_default(&self, attribute: Node<'t>) -> Option<Node<'t>> {
        let object = attribute.child_by_field_name("object")?;
        if object.kind() != "identifier" {
            return None;
        }
        let receiver = self.text(object);
        let (_, method) = self.binding_where(true, object, &receiver)?;
        let around = ["class_definition", "function_definition", "lambda"];
        let class = nearest_of(method, &around).filter(|c| c.kind() == "class_definition")?;
        if method.kind() != "function_definition"
            || is_decorated(method, "staticmethod", self.src)
            || first_parameter(method, self.src).as_ref() != Some(&receiver)
        {
            return None;
        }
        let of_class = is_decorated(method, "classmethod", self.src)
            || field_text(method, "name", self.src)
                .is_some_and(|n| METHODS_OF_CLASS.contains(&n.as_str()));
        let known = self.attribute_defaults.borrow().get(&class.id()).cloned();
        let defaults = known.unwrap_or_else(|| {
            let read = attribute_defaults(class, self.src, &|d| self.is_stub(d));
            let read = Rc::new(read);
            let mut cache = self.attribute_defaults.borrow_mut();
            cache.insert(class.id(), read.clone());
            read
        });
        let name = field_text(attribute, "attribute", self.src)?;
        let value = self.wrapped_value(defaults.get(&name, !of_class)?)?;
        let passed = (value.kind() == "identifier").then(|| self.parameter_default(value));
        Some(passed.flatten().unwrap_or(value))
    }

    /// The value an attribute given `value` has: what the built-in `staticmethod(…)` wraps, the
    /// `default` of a dataclass's `field(…)`, else `value` itself.
    fn wrapped_value(&self, value: Node<'t>) -> Option<Node<'t>> {
        let value = unparenthesized(Some(value))?;
        if value.kind() != "call" {
            return Some(value);
        }
        let function = value.child_by_field_name("function")?;
        let name = self.text(function);
        if name == "staticmethod"
            && self.local_binding(function, &name).is_none()
            && self.external_mark(function, &name, None) == Some(ExternalLookup::builtin(&name))
        {
            return first_positional(value);
        }
        if self.module_path_of(function)? != ["dataclasses", "field"] {
            return None;
        }
        named(value.child_by_field_name("arguments")?)
            .into_iter()
            .filter(|a| a.kind() == "keyword_argument")
            .find(|a| field_text(*a, "name", self.src).as_deref() == Some("default"))?
            .child_by_field_name("value")
    }

    /// `definition`: a definition's node; `last` is where stubs that are one node together end.
    #[allow(clippy::too_many_arguments)]
    fn definition(
        &mut self,
        node: Node<'_>,
        kind: &str,
        qualified_name: String,
        exported: u32,
        parent: usize,
        last: Node<'_>,
        reach: Option<&str>,
    ) -> usize {
        let anchor = anchor_of(node);
        let doc = match py_docstring(node.child_by_field_name("body"), self.src) {
            d if d.is_empty() => doc_of(anchor, self.src),
            d => d,
        };
        let body_hash = if last.id() == node.id() {
            normalized_hash(anchor, self.src)
        } else {
            md5_hex(&String::from_utf16_lossy(
                self.src.slice(start(anchor), end(anchor_of(last))),
            ))
        };
        let mut signature = signature_of(node, self.src, COMMENT_TYPES);
        if kind == labels::METHOD && self.declares_only(node) {
            signature = clip(&signature, SIGNATURE_MAX - NO_CODE.len()) + NO_CODE;
        }
        self.out.symbol(
            ExtractedSymbol {
                kind: kind.to_string(),
                qualified_name,
                signature,
                doc,
                start_line: start_line(anchor),
                end_line: last_code_line(last),
                body_hash,
                exported,
                parent: Some(parent),
                reach: reach.map(str::to_string),
                ..Default::default()
            },
            Some(definition_key(anchor)),
        )
    }

    /// Marks each function that hands a parameter unchanged to a database call.
    fn keep_sql_params(&mut self) {
        for (function, params) in passed_sql::sql_params(self) {
            if let Some(row) = self.out.row_of(&definition_key(anchor_of(function))) {
                self.out.symbol_mut(row).sql_params = Some(params);
            }
        }
    }

    /// `globalVariable`: a global variable node for a name `stmt` binds, up to the end of `last`.
    fn global_variable(&mut self, name: &str, stmt: Node<'_>, last: Node<'_>) -> usize {
        let units = self.src.slice(start(stmt), end(last));
        let text = String::from_utf16_lossy(units);
        let head = String::from_utf16_lossy(&units[..units.len().min(DATA_SIGNATURE_TEXT)]);
        let body_hash = if last.id() == stmt.id() {
            normalized_hash(stmt, self.src)
        } else {
            md5_hex(&text)
        };
        self.out.symbol(
            ExtractedSymbol {
                kind: labels::GLOBAL_VARIABLE.to_string(),
                qualified_name: name.to_string(),
                signature: clip(&one_line(&head), SIGNATURE_MAX),
                doc: doc_of(stmt, self.src),
                start_line: start_line(stmt),
                end_line: tree16::end_line(last),
                body_hash,
                exported: exported_name(name),
                ..Default::default()
            },
            None,
        )
    }

    /// `classBases`: a class's bases and their references, looked up where the class is written.
    fn class_bases(&mut self, node: Node<'_>, cls: usize) {
        let superclasses = node.child_by_field_name("superclasses");
        let list = superclasses.map(named).unwrap_or_default();
        let mut bases = Vec::new();
        for c in &list {
            let c = generic_base(*c);
            if let (Some(object), Some(attribute)) = (
                c.child_by_field_name("object"),
                c.child_by_field_name("attribute"),
            ) {
                // `class A(conf.Shop)`, whose `conf` may be a module.
                if let Some(key) = self.module_path_of(object) {
                    self.edge(
                        cls,
                        Edge {
                            kind: "instantiates",
                            dst: self.text(attribute),
                            line: start_line(attribute),
                            hint: Some(member_hint(&self.text(object))),
                            bound: None,
                            local: None,
                            call: None,
                            at: Some(start(attribute)),
                            key: Some(key),
                        },
                    );
                }
            } else if c.kind() == "identifier" {
                let text = self.text(c);
                let line = start_line(c);
                let at = Some(start(c));
                let b = self.local_binding(c, &text);
                match &b {
                    None => self.module_reference(c, cls, "instantiates", &text, line, None, at),
                    Some(Binding::Import { name, module }) => self.edge(
                        cls,
                        Edge {
                            kind: "instantiates",
                            dst: name.clone(),
                            line,
                            hint: Some(module.clone()),
                            bound: Some("import"),
                            local: None,
                            call: None,
                            at,
                            key: None,
                        },
                    ),
                    Some(_) => self.edge(
                        cls,
                        Edge {
                            kind: "instantiates",
                            dst: text.clone(),
                            line,
                            hint: None,
                            bound: Some("value"),
                            local: None,
                            call: None,
                            at,
                            key: None,
                        },
                    ),
                }
            }
        }
        // `pyBases`
        for c in list {
            if matches!(c.kind(), "keyword_argument" | "comment") {
                continue;
            }
            if c.kind() == "identifier" {
                let text = self.text(c);
                if text != "object" {
                    let local =
                        self.local_binding(c, &text).is_some() || self.is_unproven_object(c, &text);
                    bases.push(if local { String::new() } else { text });
                }
            } else {
                bases.push(self.module_base(c).unwrap_or_default());
            }
        }
        if !bases.is_empty() {
            self.out.symbol_mut(cls).bases = Some(bases);
        }
    }

    /// A base written through what may be a module, `conf.Shop`, as a lookup from the file's top
    /// follows it; None for any other expression, and when a scope around the class binds its first
    /// name, as for a base that is a plain name.
    fn module_base(&self, base: Node<'_>) -> Option<String> {
        let parts = dotted_parts(base)?;
        let first = *parts.first().filter(|_| parts.len() > 1)?;
        self.module_path(&parts[..parts.len() - 1])?;
        if self.local_binding(first, &self.text(first)).is_some() {
            return None;
        }
        let names: Vec<String> = parts.iter().map(|part| self.text(*part)).collect();
        Some(names.join("."))
    }

    /// `calledName`: a call of `fn` on `line`, when `fn` is a name or an attribute.
    fn called_name(&mut self, function: Node<'t>, line: u32, at: &Around) -> bool {
        let scope = at.scope;
        if function.kind() == "identifier" {
            let text = self.text(function);
            let pos = start(function);
            match self.local_binding(function, &text) {
                None => {
                    let kind = if self.is_class(&text) {
                        "instantiates"
                    } else {
                        "calls"
                    };
                    let external = self.external_mark(function, &text, None);
                    let call = Some((pos, external));
                    self.module_reference(function, scope, kind, &text, line, call, None);
                }
                Some(Binding::Import { name, module }) => {
                    let kind = call_kind(&name);
                    let external = import_mark(&module);
                    self.edge(
                        scope,
                        Edge {
                            kind,
                            dst: name,
                            line,
                            hint: Some(module),
                            bound: Some("import"),
                            local: None,
                            call: Some((pos, external)),
                            at: None,
                            key: None,
                        },
                    );
                }
                Some(Binding::Function { line: l }) => self.edge(
                    scope,
                    Edge {
                        kind: "calls",
                        dst: text,
                        line,
                        hint: Some(l.to_string()),
                        bound: Some("function"),
                        local: None,
                        call: Some((pos, None)),
                        at: None,
                        key: None,
                    },
                ),
                Some(Binding::Class { line: l }) => self.edge(
                    scope,
                    Edge {
                        kind: "instantiates",
                        dst: text,
                        line,
                        hint: Some(l.to_string()),
                        bound: Some("function"),
                        local: None,
                        call: Some((pos, None)),
                        at: None,
                        key: None,
                    },
                ),
                Some(_) => self.holder_call(
                    function,
                    scope,
                    Edge {
                        kind: "calls",
                        dst: text,
                        line,
                        hint: None,
                        bound: Some("value"),
                        local: None,
                        call: Some((pos, None)),
                        at: None,
                        key: None,
                    },
                ),
            }
            return true;
        }
        if function.kind() != "attribute" {
            return false;
        }
        let attribute = function.child_by_field_name("attribute");
        let object = function.child_by_field_name("object");
        let (Some(attribute), Some(object)) = (attribute, object) else {
            return false;
        };
        let callee = self.text(attribute);
        if callee.is_empty() {
            return false;
        }
        let object_text = self.text(object);
        let is_name = object.kind() == "identifier";
        let of_class = at
            .cls
            .clone()
            .filter(|c| !c.is_empty() && is_name && is_receiver_of_class(&object_text));
        let place = if of_class.is_none() && is_name {
            self.binding_where(true, object, &object_text)
        } else {
            None
        };
        let local = place.is_some()
            || is_name && of_class.is_none() && self.is_unproven_object(object, &object_text);
        let local_class = place.as_ref().is_some_and(|(b, s)| {
            matches!(b, Binding::Class { .. }) && s.kind() == "function_definition"
        });
        let external = if of_class.is_none() && !local && is_name {
            self.external_mark(object, &object_text, Some(&callee))
        } else {
            None
        };
        let call = Some((start(attribute), external));
        let key = match of_class {
            Some(_) => None,
            None => self.module_path_of(object),
        };
        match of_class {
            Some(cls) => self.holder_call(
                function,
                scope,
                Edge {
                    kind: "calls",
                    dst: callee,
                    line,
                    hint: Some(cls),
                    bound: Some("self"),
                    local: None,
                    call,
                    at: None,
                    key: None,
                },
            ),
            None => self.holder_call(
                function,
                scope,
                Edge {
                    kind: "calls",
                    dst: callee,
                    line,
                    hint: Some(member_hint(&object_text)),
                    bound: (local && !local_class).then_some("value"),
                    local: None,
                    call,
                    at: None,
                    key,
                },
            ),
        }
        true
    }

    /// `pyImports`: each import as a module-level `imports` edge. A package's `__init__` gives each name its top level
    /// imports from a module to the package's users, so it re-exports the name too, unless its own
    /// code reads it: there the import is a use.
    fn imports(&mut self) {
        let typing_names = TypingNames::of(self.root, self.src);
        let read = if self.is_package {
            names_read(self.root, self.src)
        } else {
            HashSet::new()
        };
        // What the file re-exports: the name, the module as written, the line and whether it is type-only.
        let mut re_exported: Vec<(String, String, u32, bool)> = Vec::new();
        for stmt in descendants_of_type(self.root, &["import_statement", "import_from_statement"]) {
            let line = start_line(stmt);
            let from = (stmt.kind() == "import_from_statement")
                .then(|| field_text(stmt, "module_name", self.src))
                .flatten();
            if stmt.kind() == "import_from_statement" && from.as_deref().is_none_or(str::is_empty) {
                continue;
            }
            let local = inside_definition(stmt);
            let bound = local.then_some("import");
            let type_only = for_type_checkers(stmt, self.src, &typing_names);
            for n in field_children(stmt, "name") {
                let (original, alias) = import_names(n, self.src);
                let Some(original) = original.filter(|o| !o.is_empty()) else {
                    continue;
                };
                if !local {
                    if let Some(alias) = alias.as_ref().filter(|a| !a.is_empty()) {
                        self.aliases.insert(alias.clone(), original.clone());
                        if let Some(from) = &from {
                            self.sources.insert(alias.clone(), from.clone());
                        }
                    }
                    self.bound
                        .insert(alias.clone().unwrap_or_else(|| original.clone()));
                }
                // `import a.b` binds `a`, and `import a.b as c` the module `a.b`.
                let key = from.is_none().then(|| {
                    let whole = alias.as_ref().is_some_and(|a| !a.is_empty());
                    let first = original.split('.').next().unwrap_or(&original);
                    vec![if whole { original.as_str() } else { first }.to_string()]
                });
                let hint = from.clone().unwrap_or_else(|| original.clone());
                let given = alias.as_ref().unwrap_or(&original);
                if from.is_some() && !local && !read.contains(given) {
                    re_exported.push((original.clone(), hint.clone(), line, type_only));
                }
                self.import_edge(
                    type_only,
                    Edge {
                        kind: "imports",
                        dst: original,
                        line,
                        hint: Some(hint),
                        bound,
                        local: alias,
                        call: None,
                        at: None,
                        key,
                    },
                );
            }
            if let Some(from) = &from
                && named(stmt).iter().any(|c| c.kind() == "wildcard_import")
            {
                if !local {
                    re_exported.push(("*".to_string(), from.clone(), line, type_only));
                }
                self.import_edge(
                    type_only,
                    Edge {
                        kind: "imports",
                        dst: "*".to_string(),
                        line,
                        hint: Some(from.clone()),
                        bound,
                        local: None,
                        call: None,
                        at: None,
                        key: None,
                    },
                );
            }
        }
        if !self.is_package {
            return;
        }
        for (name, from, line, type_only) in re_exported {
            self.import_edge(
                type_only,
                Edge {
                    kind: RE_EXPORT,
                    dst: name,
                    line,
                    hint: Some(from),
                    bound: None,
                    local: None,
                    call: None,
                    at: None,
                    key: None,
                },
            );
        }
    }

    /// `pyExports`: the names a module gives other modules without declaring them.
    fn exports(&mut self) {
        for (name, is) in self.several_names.settled() {
            let (line, may) = match is {
                Ok(line) => (Some(line), Vec::new()),
                Err(may) => (None, may),
            };
            self.out
                .export(ExtractedExport::Settled { name, line, may });
        }
        for stmt in named(self.root) {
            if stmt.kind() != "import_from_statement" {
                continue;
            }
            let Some(from) = field_text(stmt, "module_name", self.src).filter(|f| !f.is_empty())
            else {
                continue;
            };
            for n in field_children(stmt, "name") {
                let (original, alias) = import_names(n, self.src);
                let Some(original) = original.filter(|o| !o.is_empty() && !o.contains('.')) else {
                    continue;
                };
                let name = if n.kind() == "aliased_import" {
                    alias.unwrap_or_else(|| original.clone())
                } else {
                    original.clone()
                };
                self.out.export(ExtractedExport::Name {
                    name,
                    original,
                    source: Some(from.clone()),
                    target: None,
                });
            }
            if named(stmt).iter().any(|c| c.kind() == "wildcard_import") {
                self.out.export(ExtractedExport::Star { source: from });
            }
        }
        let mentions: Vec<Node<'_>> = descendants_of_type(self.root, &["identifier"])
            .into_iter()
            .filter(|n| self.text(*n) == "__all__")
            .collect();
        if mentions.is_empty() {
            return;
        }
        let mut names = None;
        let assignment = if mentions.len() == 1 {
            mentions[0].parent()
        } else {
            None
        };
        let right = assignment
            .filter(|a| {
                a.kind() == "assignment"
                    && a.parent()
                        .and_then(|p| p.parent())
                        .is_some_and(|g| g.kind() == "module")
            })
            .and_then(|a| a.child_by_field_name("right"));
        if let (Some(right), Some(assignment)) = (right, assignment)
            && assignment.child_by_field_name("left").map(|l| l.id()) == Some(mentions[0].id())
            && matches!(right.kind(), "list" | "tuple")
        {
            let items: Option<Vec<String>> = named(right)
                .into_iter()
                .filter(|c| c.kind() != "comment")
                .map(|c| plain_string(c, self.src))
                .collect();
            names = items;
        }
        self.out.export(ExtractedExport::All { names });
    }

    fn visit(&mut self, node: Node<'t>, at: &Around) -> Result<(), String> {
        let mut next = at.clone();
        let t = node.kind();
        if matches!(
            t,
            "import_statement" | "import_from_statement" | "future_import_statement"
        ) {
            return Ok(());
        }
        match t {
            "class_definition" => self.visit_class(node, at, &mut next),
            "function_definition" => self.visit_function(node, at, &mut next),
            "lambda" => {
                let id = self.out.symbol(
                    ExtractedSymbol {
                        kind: labels::FUNCTION.to_string(),
                        qualified_name: lambda_label(node, self.src),
                        signature: signature_of(node, self.src, COMMENT_TYPES),
                        doc: String::new(),
                        start_line: start_line(node),
                        end_line: tree16::end_line(node),
                        body_hash: normalized_hash(node, self.src),
                        exported: 0,
                        parent: Some(at.container),
                        unnamed: Some(1),
                        owner: Some(at.owner),
                        ..Default::default()
                    },
                    Some(format!("lambda\u{0}{}", start(node))),
                );
                next = Around {
                    scope: id,
                    container: id,
                    place: Place::Function,
                    holder: None,
                    in_function: true,
                    ..at.clone()
                };
            }
            "expression_statement" if at.place == Place::Module => {
                let assignment = named(node).into_iter().next();
                let left = assignment
                    .filter(|a| {
                        a.kind() == "assignment" && a.child_by_field_name("right").is_some()
                    })
                    .and_then(|a| a.child_by_field_name("left"));
                if let Some(left) = left {
                    if left.kind() == "identifier" {
                        let id = self.global_variable(&self.text(left), node, node);
                        next = Around {
                            scope: id,
                            owner: id,
                            ..at.clone()
                        };
                    } else {
                        let mut names = Vec::new();
                        target_names(Some(left), self.src, &mut names);
                        for name in unique(names) {
                            self.global_variable(&name, node, node);
                        }
                    }
                }
            }
            "for_statement" | "with_statement" if at.place == Place::Module => {
                let targets = if t == "for_statement" {
                    node.child_by_field_name("left").into_iter().collect()
                } else {
                    with_targets(node)
                };
                let mut names = Vec::new();
                for target in targets {
                    target_names(Some(target), self.src, &mut names);
                }
                let header = node
                    .child_by_field_name("body")
                    .and_then(|b| b.prev_sibling())
                    .unwrap_or(node);
                for name in unique(names) {
                    self.global_variable(&name, node, header);
                }
            }
            "call" => {
                let function = node.child_by_field_name("function");
                let line = start_line(node);
                let named_call = match function {
                    Some(f) => self.called_name(f, line, at),
                    None => false,
                };
                if !named_call {
                    let text = self.text(function.unwrap_or(node));
                    self.edge(
                        at.scope,
                        Edge {
                            kind: "calls",
                            dst: clip(&one_line(&text), CALLEE_TEXT_MAX),
                            line,
                            hint: None,
                            bound: None,
                            local: None,
                            call: Some((start(node), None)),
                            at: None,
                            key: None,
                        },
                    );
                }
            }
            "attribute" => {
                let kind = field_access(node);
                let attribute = node.child_by_field_name("attribute");
                let object = node.child_by_field_name("object");
                if let (Some(kind), Some(attribute), Some(object)) = (kind, attribute, object) {
                    let name = self.text(attribute);
                    if !name.is_empty() {
                        let line = start_line(attribute);
                        let object_text = self.text(object);
                        let is_name = object.kind() == "identifier";
                        let pos = Some(start(attribute));
                        let cls = at.cls.clone().filter(|c| !c.is_empty());
                        match cls.filter(|_| is_name && is_receiver_of_class(&object_text)) {
                            Some(cls) => self.field_edge(
                                node,
                                at.scope,
                                Edge {
                                    kind,
                                    dst: name,
                                    line,
                                    hint: Some(cls),
                                    bound: Some("self"),
                                    local: None,
                                    call: None,
                                    at: pos,
                                    key: None,
                                },
                            ),
                            None => {
                                let key = self.module_path_of(object);
                                if let Some(key) = key.clone().filter(|_| is_read(node)) {
                                    let object = object_text.clone();
                                    self.member_read(attribute, object, key, at.scope);
                                }
                                let place = if is_name {
                                    self.binding_where(true, object, &object_text)
                                } else {
                                    None
                                };
                                let value = place.is_some_and(|(b, s)| {
                                    !(matches!(b, Binding::Class { .. })
                                        && s.kind() == "function_definition")
                                }) || is_name
                                    && self.is_unproven_object(object, &object_text);
                                self.field_edge(
                                    node,
                                    at.scope,
                                    Edge {
                                        kind,
                                        dst: name,
                                        line,
                                        hint: Some(member_hint(&object_text)),
                                        bound: value.then_some("value"),
                                        local: None,
                                        call: None,
                                        at: pos,
                                        key,
                                    },
                                );
                            }
                        }
                    }
                }
            }
            "identifier" if is_read(node) => self.value_read(node, at.scope),
            "dotted_name" if dotted_pattern(node) => {
                let parts = named(node);
                for (i, member) in parts.iter().enumerate().skip(1) {
                    if let Some(key) = self.module_path(&parts[..i]) {
                        let object = parts[..i].iter().map(|p| self.text(*p)).collect::<Vec<_>>();
                        self.member_read(*member, object.join("."), key, at.scope);
                    }
                }
            }
            "decorator" => {
                if let Some(expression) = named(node).into_iter().find(|c| c.kind() != "comment")
                    && is_dotted_name(expression)
                {
                    self.called_name(expression, start_line(node), at);
                }
            }
            _ => {}
        }
        self.keep_types_of(node, at.scope);
        if (t == "string" || joins_strings(Some(node), self.src))
            && !joins_strings(node.parent(), self.src)
            && let Some(text) = string_value(node, self.src)?
        {
            let (first, last) = (start_line(node), tree16::end_line(node));
            let marked = self.language_marked.get(&first).copied();
            if marked != Some(false) {
                let called =
                    marked == Some(true) || goes_to_sql_call(node, self.src, &self.sql_bound);
                let passed = passed_sql::passed_string(node, self.src)
                    .filter(|_| !called && !has_sql_only_token(&text));
                match passed {
                    Some(passed) => self.out.passed_string(&passed, |out| {
                        sql_in_code(&text, next.scope, first, last, true, out);
                    }),
                    None => sql_in_code(&text, next.scope, first, last, called, &mut self.out),
                }
            }
        }
        for c in named(node) {
            let outside = evaluated_outside(node, c, None) && t != "list_comprehension";
            self.visit(c, if outside { at } else { &next })?;
        }
        Ok(())
    }

    fn visit_class(&mut self, node: Node<'t>, at: &Around, next: &mut Around) {
        let n = field_text(node, "name", self.src);
        *next = Around {
            place: Place::Class,
            holder: None,
            cls: None,
            ..at.clone()
        };
        let qualified = match (&n, at.place) {
            (None, _) => None,
            (Some(n), Place::Class) => at.holder.as_ref().map(|h| format!("{h}.{n}")),
            (Some(n), _) => Some(n.clone()),
        };
        let Some(qualified) = qualified else { return };
        let top = at.place == Place::Module;
        let exported = if top {
            exported_name(n.as_deref().unwrap_or(""))
        } else {
            0
        };
        let reach = at.in_function.then_some("nested");
        let id = self.definition(
            node,
            labels::TYPE,
            qualified.clone(),
            exported,
            at.container,
            node,
            reach,
        );
        self.out.symbol_mut(id).makes_objects = Some(1);
        if let Some(n) = n {
            self.class_rows.insert((start_line(anchor_of(node)), n), id);
        }
        self.class_bases(node, id);
        self.keep_class_types(node, id);
        let bindings = self.bindings_of(node);
        let fields = py_fields(node, &bindings, self.src);
        let data = no_plain_method(node, &fields, self.src);
        let getters = property_getters(node, &bindings, self.src, &|d| self.is_stub(d));
        self.getters.extend(getters.iter().map(Node::id));
        if !fields.is_empty() {
            self.out.symbol_mut(id).fields = Some(fields);
        }
        if !data.is_empty() {
            self.out.symbol_mut(id).data = Some(data);
        }
        *next = Around {
            scope: id,
            container: id,
            owner: id,
            place: Place::Class,
            holder: Some(qualified.clone()),
            cls: (!at.in_function).then(|| qualified.clone()),
            in_function: at.in_function,
        };
        if !top {
            return;
        }
        for (name, statement) in py_field_nodes(node, self.src) {
            let units = self.src.slice(start(statement), end(statement));
            let head = String::from_utf16_lossy(&units[..units.len().min(DATA_SIGNATURE_TEXT)]);
            self.out.symbol(
                ExtractedSymbol {
                    kind: labels::FIELD.to_string(),
                    qualified_name: format!("{qualified}.{name}"),
                    signature: clip(&one_line(&head), SIGNATURE_MAX),
                    doc: doc_of(statement, self.src),
                    start_line: start_line(statement),
                    end_line: tree16::end_line(statement),
                    body_hash: normalized_hash(statement, self.src),
                    exported: 0,
                    parent: Some(id),
                    ..Default::default()
                },
                Some(format!("field\u{0}{}\u{0}{name}", start(node))),
            );
        }
    }

    fn visit_function(&mut self, node: Node<'t>, at: &Around, next: &mut Around) {
        let n = field_text(node, "name", self.src);
        *next = Around {
            place: Place::Function,
            holder: None,
            in_function: true,
            ..at.clone()
        };
        let Some(n) = n else { return };
        let id = match at.place {
            Place::Module => self.runs(
                node,
                at,
                labels::FUNCTION,
                n.clone(),
                exported_name(&n),
                self.root,
                None,
            ),
            Place::Class => match (&at.holder, nearest_class(node)) {
                (Some(holder), Some(around)) => {
                    let reach = at.in_function.then_some("member");
                    let id = self.runs(
                        node,
                        at,
                        labels::METHOD,
                        format!("{holder}.{n}"),
                        0,
                        around,
                        reach,
                    );
                    if let Some(id) = id
                        && self.getters.contains(&node.id())
                    {
                        self.out.symbol_mut(id).getter = Some(1);
                    }
                    if let Some(id) = id
                        && CONSTRUCTORS.contains(&n.as_str())
                    {
                        self.out.symbol_mut(id).constructs = Some(1);
                    }
                    id
                }
                _ => None,
            },
            Place::Function => match nearest_function(node) {
                Some(around) => self.runs(
                    node,
                    at,
                    labels::FUNCTION,
                    n.clone(),
                    0,
                    around,
                    Some("nested"),
                ),
                None => None,
            },
        };
        if let Some(id) = id {
            next.scope = id;
            next.container = id;
            next.owner = id;
        }
        self.keep_signature_types(node, next.scope);
    }

    /// `runs`: the node of a definition that runs; stubs that no definition follows are one node.
    #[allow(clippy::too_many_arguments)]
    fn runs(
        &mut self,
        node: Node<'t>,
        at: &Around,
        kind: &str,
        qualified_name: String,
        exported: u32,
        around: Node<'t>,
        reach: Option<&str>,
    ) -> Option<usize> {
        if !self.is_stub(node) {
            return Some(self.definition(
                node,
                kind,
                qualified_name,
                exported,
                at.container,
                node,
                reach,
            ));
        }
        let group = self.unfollowed(node, around)?;
        let first = group[0];
        if let Some(&id) = self.stub_nodes.get(&first.id()) {
            return Some(id);
        }
        let last = group[group.len() - 1];
        let id = self.definition(
            first,
            kind,
            qualified_name,
            exported,
            at.container,
            last,
            reach,
        );
        self.stub_nodes.insert(first.id(), id);
        Some(id)
    }
}

/// The class a base names, `Repo` in `class Disk(Repo[User])`.
fn generic_base(base: Node<'_>) -> Node<'_> {
    match base.kind() {
        "subscript" => base.child_by_field_name("value").unwrap_or(base),
        _ => base,
    }
}

/// Every name the file reads: each it writes outside its import statements, less a target of `=`.
fn names_read(root: Node<'_>, src: &Source16) -> HashSet<String> {
    let assigned = |n: Node<'_>| {
        n.parent()
            .filter(|p| p.kind() == "assignment")
            .and_then(|p| p.child_by_field_name("left"))
            .is_some_and(|left| left.id() == n.id())
    };
    descendants_of_type(root, &["identifier"])
        .into_iter()
        .filter(|n| !assigned(*n))
        .filter(|n| nearest_of(*n, &["import_statement", "import_from_statement"]).is_none())
        .map(|n| src.text(n))
        .collect()
}

/// Each name once, in the order first written (`new Set(names)`).
fn unique(names: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    names
        .into_iter()
        .filter(|n| seen.insert(n.clone()))
        .collect()
}

fn parse(rel_path: &str, src: &Source16) -> Result<Tree, String> {
    let mut parser = tree16::parser(&tree_sitter_python::LANGUAGE.into(), rel_path)?;
    tree16::parse(&mut parser, rel_path, src, &[])
}

/// The extraction of the Python file at `rel_path` with text `src`, as `extractFile` gives it for
/// the Python module.
pub fn extract_python(rel_path: &str, src: &str) -> Result<Extraction, String> {
    let source = Source16::new(src);
    let tree = parse(rel_path, &source)?;
    let root = tree.root_node();
    let mut out = Collector::with_file(hash_file_row(rel_path, src));
    let doc = py_docstring(Some(root), &source);
    if !doc.is_empty() {
        out.symbol_mut(0).doc = doc;
    }
    let classes = descendants_of_type(root, &["class_definition"])
        .into_iter()
        .filter_map(|c| field_text(c, "name", &source))
        .collect();
    let mut py = Py {
        src: &source,
        root,
        is_package: rel_path.rsplit('/').next() == Some(PACKAGE_FILE),
        several: HashMap::new(),
        out,
        aliases: HashMap::new(),
        sources: HashMap::new(),
        bound: HashSet::new(),
        classes,
        bare: RefCell::default(),
        with_stubs: RefCell::default(),
        stub_groups: RefCell::default(),
        stub_nodes: HashMap::new(),
        getters: HashSet::new(),
        module_names: body_names(root, &source),
        module_once: HashMap::new(),
        several_names: Several::default(),
        rebound: rebound_globals(root, &source),
        read: HashSet::new(),
        several_reads: HashSet::new(),
        globals: global_names(root, &source),
        class_names: RefCell::default(),
        parameter_defaults: RefCell::default(),
        attribute_defaults: RefCell::default(),
        sql_bound: sql_bound_names(root, &source),
        language_marked: language_marked_lines(src),
        class_rows: HashMap::new(),
        type_uses: Vec::new(),
    };
    py.module_once = module_bindings_once(root, &source, &|d| py.is_stub(d));
    py.several_names = Several::of(root, &source, &|d| py.is_stub(d), &py.rebound);
    py.imports();
    py.exports();
    let at = Around {
        scope: 0,
        container: 0,
        owner: 0,
        place: Place::Module,
        holder: None,
        cls: None,
        in_function: false,
    };
    py.visit(root, &at)?;
    py.keep_sql_params();
    py.write_type_uses();
    Ok(py.out.finish())
}

#[cfg(test)]
mod tests {
    use super::extract_python;
    use crate::contract::RE_EXPORT;

    #[test]
    fn a_method_declared_with_no_code_says_so_in_its_signature() {
        let src = "import abc\nimport typing as t\nfrom abc import abstractmethod as must\nfrom other import abstractmethod\nclass A(abc.ABC):\n    @must\n    def one(self): ...\n    @property\n    @abc.abstractmethod\n    def two(self):\n        'Doc.'\n        raise NotImplementedError('two')\n    @must\n    def coded(self): return 1\n    @abstractmethod\n    def of_another(self): ...\n    def empty(self): ...\nclass P(t.Protocol[int]):\n    def three(self) -> int: pass\nclass Below(P):\n    def four(self): ...\n";
        let x = extract_python("a.py", src).expect("python reads");
        let declared: Vec<_> = x
            .symbols
            .iter()
            .filter(|s| s.signature.ends_with(": ..."))
            .map(|s| s.qualified_name.as_str())
            .collect();
        assert_eq!(declared, ["A.one", "A.two", "P.three"]);
    }

    #[test]
    fn an_init_file_re_exports_what_its_top_level_imports_and_it_does_not_read() {
        let src = "import os\nfrom .a import one, two as deux, read, given\nfrom .b import *\nfrom . import sub\ngiven = given or None\ndef f():\n    from .a import inside\n    return read()\n";
        let given = |path: &str| -> Vec<String> {
            let x = extract_python(path, src).expect("python reads");
            let edges = x.edges.iter().filter(|e| e.kind == RE_EXPORT);
            let hint = |h: &Option<String>| h.clone().unwrap_or_default();
            edges
                .map(|e| format!("{} {}", e.dst_name, hint(&e.hint)))
                .collect()
        };
        assert_eq!(
            given("pkg/__init__.py"),
            ["one .a", "two .a", "* .b", "sub ."]
        );
        assert_eq!(given("pkg/other.py"), [""; 0]);
    }

    #[test]
    fn an_import_under_type_checking_is_type_only() {
        let src = "import typing\nimport typing as t\nimport other as o\nfrom .a import run\nif TYPE_CHECKING:\n    from .a import one\n    try:\n        import two\n    except ImportError:\n        pass\nelse:\n    from .a import three\nif typing.TYPE_CHECKING:\n    from .b import *\nif t.TYPE_CHECKING:\n    from .a import four\nelif run:\n    from .a import five\nif run:\n    from .a import six\nelif TYPE_CHECKING:\n    from .a import seven\nif o.TYPE_CHECKING:\n    from .a import eight\nif not TYPE_CHECKING:\n    from .a import nine\nif run:\n    if TYPE_CHECKING:\n        from .a import ten\ndef f():\n    if TYPE_CHECKING:\n        from .a import eleven\n";
        let x = extract_python("pkg/__init__.py", src).expect("python reads");
        let marked = |kind: &str| -> Vec<&str> {
            let edges = x.edges.iter().filter(|e| e.kind == kind);
            edges
                .filter(|e| e.type_only == Some(1))
                .map(|e| e.dst_name.as_str())
                .collect()
        };
        assert_eq!(
            marked("imports"),
            ["one", "two", "*", "four", "seven", "ten", "eleven"]
        );
        assert_eq!(marked(RE_EXPORT), ["one", "*", "four", "seven", "ten"]);
        assert_eq!(x.edges.iter().filter(|e| e.kind == "imports").count(), 16);
    }

    #[test]
    fn type_checking_in_parentheses_or_by_another_name_marks_an_import_type_only() {
        let src = "import typing as t\nfrom typing import TYPE_CHECKING as TC, cast as ct\nfrom other import TYPE_CHECKING as OC\nif (TYPE_CHECKING):\n    from .a import one\nif TC:\n    from .a import two\nif ((t.TYPE_CHECKING)):\n    from .a import three\nif run:\n    pass\nelif (TC):\n    from .a import four\nif OC:\n    from .a import five\nif ct:\n    from .a import six\nif (not TC):\n    from .a import seven\nif t.TC:\n    from .a import eight\n";
        let x = extract_python("a.py", src).expect("python reads");
        let marked: Vec<&str> = x
            .edges
            .iter()
            .filter(|e| e.kind == "imports" && e.type_only == Some(1))
            .map(|e| e.dst_name.as_str())
            .collect();
        assert_eq!(marked, ["one", "two", "three", "four"]);
    }

    #[test]
    fn an_attribute_that_is_a_target_a_callee_or_in_an_annotation_gives_no_value() {
        let src = "for a.t1 in a.r1: pass\nwith a.r2 as a.t2, cm as (a.t3, x): pass\n[1 for [a.t4, *a.t5] in a.r3]\n(a.t6)()\nv: a.t7 = a.r4\nfor a.r5.t8 in xs: pass\nfor xs[a.r6] in xs: pass\n@a.r7.hook\ndef f(p: a.t9 = a.r8): pass\n";
        let x = extract_python("a.py", src).expect("python reads");
        let reads = x.edges.iter().filter(|e| e.kind == "reads_field");
        let (none, value): (Vec<_>, Vec<_>) = reads.partition(|e| e.no_value == Some(1));
        let names = |edges: Vec<&crate::contract::ExtractedEdge>| {
            let mut names: Vec<String> = edges.iter().map(|e| e.dst_name.clone()).collect();
            names.sort();
            names
        };
        let numbered = |c: char, n: usize| (1..=n).map(|i| format!("{c}{i}")).collect::<Vec<_>>();
        assert_eq!(names(none), numbered('t', 9));
        assert_eq!(names(value), numbered('r', 8));
    }

    #[test]
    fn a_class_its_method_and_a_call_on_self() {
        let src = "class A(Base):\n    def run(self):\n        self.go()\n";
        let x = extract_python("a.py", src).expect("python reads");
        let names: Vec<_> = x
            .symbols
            .iter()
            .map(|s| s.qualified_name.as_str())
            .collect();
        assert_eq!(names, vec!["a.py", "A", "A.run"]);
        assert_eq!(x.symbols[1].bases, Some(vec!["Base".to_string()]));
        let call = x
            .edges
            .iter()
            .find(|e| e.dst_name == "go")
            .expect("the call");
        assert_eq!(
            (call.src, call.hint.as_deref(), call.bound.as_deref()),
            (2, Some("A"), Some("self"))
        );
    }

    #[test]
    fn a_base_through_a_module_is_kept_as_written_when_an_import_at_the_top_binds_it() {
        let src = "import shop.conf as c\nclass A(c.Shop): pass\nclass B(other.Shop): pass\ndef f(c):\n    class C(c.Shop): pass\n";
        let x = extract_python("a.py", src).expect("python reads");
        let bases = |name: &str| {
            let class = x.symbols.iter().find(|s| s.qualified_name == name);
            class.and_then(|s| s.bases.clone()).expect("a class")
        };
        assert_eq!(bases("A"), ["c.Shop"]);
        assert_eq!(bases("B"), [""]);
        assert_eq!(bases("C"), [""]);
        let edges: Vec<_> = x
            .edges
            .iter()
            .filter(|e| e.kind == "instantiates")
            .map(|e| (e.dst_name.as_str(), e.key.clone()))
            .collect();
        assert_eq!(edges, [("Shop", Some(vec!["shop.conf".to_string()]))]);
    }

    #[test]
    fn sql_in_an_f_string_is_read_from_its_function() {
        let src = "def load(cur, t):\n    cur.execute(f\"select * from moves where id = {t}\")\n";
        let x = extract_python("a.py", src).expect("python reads");
        let read = x.edges.iter().find(|e| e.data.is_some()).expect("a read");
        assert_eq!(
            (read.src, read.kind.as_str(), read.dst_name.as_str()),
            (1, "reads_data", "moves")
        );
    }

    #[test]
    fn a_class_lists_its_accessors_and_the_names_its_methods_bind_on_self() {
        let src = "class A:\n    @property\n    def p(self): return self.plain\n    @p.setter\n    def p(self, v): self.kept = v\n    @functools.cached_property\n    def c(self): pass\n    @cache()\n    def plain(self): pass\n    def rebound(self): pass\n    def f(self, other):\n        self.rebound = other\n        for self.looped in other: pass\n        other.left = 1\nclass B:\n    def plain(self): return self.plain\n";
        let x = extract_python("a.py", src).expect("python reads");
        let data = |name: &str| {
            let class = x.symbols.iter().find(|s| s.qualified_name == name);
            class.expect("a class").data.clone()
        };
        let named = ["c", "looped", "rebound"];
        assert_eq!(data("A"), Some(named.map(String::from).to_vec()));
        assert_eq!(data("B"), None);
    }
}
