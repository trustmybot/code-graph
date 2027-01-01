//! How a TypeScript or JavaScript file binds its names, as src/languages/typescript/rules.ts reads
//! them: the scopes around a reference (`localBinding`), the file's own names and string
//! constants, a class's members, and the type of the object a method is called on (`receiverTypes`).
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use tree_sitter::Node;

use super::load::Unfinished;
use super::{
    CLASS_DECLARATIONS, DECLARATIONS, FUNCTION_NODES, FUNCTION_VALUES, METHOD_SIGNATURES,
    declaration_of, declares_type, field, innermost_declaration, is_constructor, key_text,
    member_key, named, static_modifiers, symbol_start, text, unwrapped,
};
use crate::tree16::{Source16, ancestors, descendants_of_type};

/// The functions a name can be bound in (`FUNCTION_SCOPES`): the same nodes as FUNCTION_NODES.
const FUNCTION_SCOPES: &[&str] = FUNCTION_NODES;
const BLOCK_SCOPES: &[&str] = &["statement_block", "switch_case", "switch_default"];
/// Where a `var` is scoped: a function, a class's static block, or the file (`VAR_SCOPES`).
const VAR_SCOPES: &[&str] = &[
    "function_declaration",
    "generator_function_declaration",
    "function_expression",
    "function",
    "generator_function",
    "arrow_function",
    "method_definition",
    "class_static_block",
    "program",
];
/// A `namespace` or `declare module` body (`NAMESPACES`).
const NAMESPACES: &[&str] = &["internal_module", "module"];
/// The declarations whose own name binds nothing inside them (`NAME_BINDS_OUTSIDE`).
const NAME_BINDS_OUTSIDE: &[&str] = &[
    "function_declaration",
    "generator_function_declaration",
    "method_definition",
];
/// The module-level declarations a file calls by name (`MODULE_CALLABLES`).
const MODULE_CALLABLES: &[&str] = &[
    "function_declaration",
    "generator_function_declaration",
    "class_declaration",
    "abstract_class_declaration",
];

/// How a name is bound below the module (`LocalBinding`): a function or class declared there,
/// with the line its symbol starts on, or any other value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Local {
    Function(u32),
    Value,
}

impl Local {
    /// Its `bound`.
    pub fn bound(self) -> &'static str {
        match self {
            Self::Function(_) => "function",
            Self::Value => "value",
        }
    }
}

/// How a class's own body declares a member (`memberOf`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Member {
    Function,
    Value,
}

/// Whether a pattern binds `name` (`bindsName`).
pub fn binds_name(pattern: Option<Node<'_>>, name: &str, src: &Source16) -> bool {
    let Some(pattern) = pattern else {
        return false;
    };
    match pattern.kind() {
        "identifier" | "shorthand_property_identifier_pattern" => text(src, pattern) == name,
        "required_parameter" | "optional_parameter" => {
            binds_name(field(pattern, "pattern"), name, src)
        }
        "assignment_pattern" | "object_assignment_pattern" => {
            binds_name(field(pattern, "left"), name, src)
        }
        "pair_pattern" => binds_name(field(pattern, "value"), name, src),
        "rest_pattern" | "object_pattern" | "array_pattern" | "formal_parameters" => named(pattern)
            .into_iter()
            .any(|c| binds_name(Some(c), name, src)),
        _ => false,
    }
}

/// Every name a pattern binds, in order, each once (`patternNames`).
pub fn pattern_names(src: &Source16, pattern: Option<Node<'_>>) -> Vec<String> {
    fn walk(src: &Source16, pattern: Option<Node<'_>>, into: &mut Vec<String>) {
        let Some(pattern) = pattern else {
            return;
        };
        match pattern.kind() {
            "identifier" | "shorthand_property_identifier_pattern" => {
                let name = text(src, pattern);
                if !into.contains(&name) {
                    into.push(name);
                }
            }
            "assignment_pattern" | "object_assignment_pattern" => {
                walk(src, field(pattern, "left"), into);
            }
            "pair_pattern" => walk(src, field(pattern, "value"), into),
            "rest_pattern" | "object_pattern" | "array_pattern" => {
                for c in named(pattern) {
                    walk(src, Some(c), into);
                }
            }
            _ => {}
        }
    }
    let mut into = Vec::new();
    walk(src, pattern, &mut into);
    into
}

/// Whether a `var` written in `at` is scoped to the file (`varOfFile`).
fn var_of_file(at: Node<'_>) -> bool {
    ancestors(at)
        .find(|s| VAR_SCOPES.contains(&s.kind()) || NAMESPACES.contains(&s.kind()))
        .is_some_and(|s| s.kind() == "program")
}

/// Whether a statement is a `var` declaration the whole file sees (`fileVar`).
pub fn file_var(stmt: Node<'_>, _src: &Source16) -> bool {
    stmt.kind() == "variable_declaration" && var_of_file(stmt)
}

/// Whether a `for … in` or `for … of` declares its name with a file-wide `var` (`loopVarOfFile`).
pub fn loop_var_of_file(node: Node<'_>, src: &Source16) -> bool {
    field(node, "kind").is_some_and(|k| text(src, k) == "var") && var_of_file(node)
}

/// How a statement of a block binds `name` and the declarator or declaration that does, or `None`
/// when it does not (`declaredAs`).
fn declared_as<'t>(stmt: Node<'t>, name: &str, src: &Source16) -> Option<(Local, Node<'t>)> {
    if stmt.kind() == "lexical_declaration" || stmt.kind() == "variable_declaration" {
        for d in named(stmt) {
            if d.kind() != "variable_declarator" || !binds_name(field(d, "name"), name, src) {
                continue;
            }
            let value = unwrapped(field(d, "value"));
            let plain = field(d, "name").is_some_and(|n| n.kind() == "identifier");
            let local = match value {
                Some(v) if plain && FUNCTION_NODES.contains(&v.kind()) => {
                    Local::Function(symbol_start(src, v))
                }
                _ => Local::Value,
            };
            return Some((local, d));
        }
        return None;
    }
    let declared = MODULE_CALLABLES.contains(&stmt.kind())
        && field(stmt, "name").is_some_and(|n| text(src, n) == name);
    declared.then(|| (Local::Function(symbol_start(src, stmt)), stmt))
}

/// How a parameter or a declaration of an enclosing function or block, below the module, binds
/// the name `node` reads (`localBinding`); `None` when none does.
pub fn local_binding(node: Node<'_>, name: &str, src: &Source16) -> Option<Local> {
    binding(node, name, src).map(|(local, _)| local)
}

/// `local_binding`, with the node that binds the name: a declarator, a declaration, a function
/// expression for its own name or a parameter, or the statement whose head binds it.
pub fn binding<'t>(node: Node<'t>, name: &str, src: &Source16) -> Option<(Local, Node<'t>)> {
    for at in ancestors(node).take_while(|a| a.kind() != "program") {
        let kind = at.kind();
        if FUNCTION_SCOPES.contains(&kind) {
            let params = field(at, "parameters").or_else(|| field(at, "parameter"));
            if let Some(params) = params.filter(|p| binds_name(Some(*p), name, src)) {
                return Some((Local::Value, params));
            }
            if !NAME_BINDS_OUTSIDE.contains(&kind)
                && field(at, "name").is_some_and(|n| text(src, n) == name)
            {
                return Some((Local::Function(symbol_start(src, at)), at));
            }
        } else if BLOCK_SCOPES.contains(&kind) {
            for s in named(at) {
                if !file_var(s, src)
                    && let Some(bound) = declared_as(s, name, src)
                {
                    return Some(bound);
                }
            }
        } else if kind == "for_statement" {
            if let Some(init) = field(at, "initializer")
                && !file_var(init, src)
                && let Some((_, by)) = declared_as(init, name, src)
            {
                return Some((Local::Value, by));
            }
        } else if kind == "for_in_statement" {
            if field(at, "kind").is_some()
                && !loop_var_of_file(at, src)
                && binds_name(field(at, "left"), name, src)
            {
                return Some((Local::Value, at));
            }
        } else if kind == "catch_clause" && binds_name(field(at, "parameter"), name, src) {
            return Some((Local::Value, at));
        }
    }
    None
}

/// The class a `this` inside it is an instance of (`thisClass`).
pub fn this_class(node: Node<'_>) -> Option<Node<'_>> {
    this_body(node)?
        .parent()
        .filter(|c| CLASS_DECLARATIONS.contains(&c.kind()))
}

/// The body of the class, a class expression too, that a `this` is an instance of.
pub fn this_body(node: Node<'_>) -> Option<Node<'_>> {
    for at in ancestors(node) {
        let kind = at.kind();
        if kind == "arrow_function" {
            continue;
        }
        if kind == "class_body" {
            return Some(at);
        }
        let method =
            kind == "method_definition" && at.parent().is_some_and(|p| p.kind() == "class_body");
        if (FUNCTION_SCOPES.contains(&kind) && !method) || kind == "program" {
            return None;
        }
    }
    None
}

/// How a class's own body declares a member named `name` (`memberOf`).
pub fn member_of(src: &Source16, cls: Node<'_>, name: &str) -> Option<Member> {
    members_of(src, cls).remove(name)
}

/// How a class's own body declares each of its members: a function when one declaration of the
/// name is.
pub fn members_of(src: &Source16, cls: Node<'_>) -> HashMap<String, Member> {
    let mut members = HashMap::new();
    let body = field(cls, "body").unwrap_or(cls);
    let modifiers = static_modifiers(src, body);
    for m in named(body) {
        let Some(key) = member_key(m).filter(|_| !modifiers.contains(&m.id())) else {
            continue;
        };
        let is_field = m.kind() == "public_field_definition" || m.kind() == "field_definition";
        let is_function = m.kind() == "method_definition"
            || METHOD_SIGNATURES.contains(&m.kind())
            || is_field
                && unwrapped(field(m, "value")).is_some_and(|v| FUNCTION_NODES.contains(&v.kind()));
        let held = members.entry(key_text(src, key)).or_insert(Member::Value);
        if is_function {
            *held = Member::Function;
        }
    }
    members
}

/// The names an identifier may reference by value (`ModuleBindings`).
pub struct ModuleBindings {
    pub aliases: HashMap<String, String>,
    /// The names the file imports, and its functions and classes.
    pub names: HashSet<String>,
    /// The file's own variables whose value is no function.
    pub variables: HashSet<String>,
}

impl ModuleBindings {
    /// Adds each name a declarator of the file binds: to `names` when its value is a function,
    /// else to `variables`.
    fn add_declarator(&mut self, src: &Source16, declarator: Node<'_>) {
        let function =
            field(declarator, "value").is_some_and(|v| FUNCTION_VALUES.contains(&v.kind()));
        let bound = pattern_names(src, field(declarator, "name"));
        if function {
            self.names.extend(bound);
        } else {
            self.variables.extend(bound);
        }
    }
}

/// `moduleBindings`.
pub fn module_bindings(src: &Source16, root: Node<'_>) -> ModuleBindings {
    let mut bindings = ModuleBindings {
        aliases: HashMap::new(),
        names: HashSet::new(),
        variables: HashSet::new(),
    };
    let mut declared = HashSet::new();
    for s in descendants_of_type(root, &["import_specifier"]) {
        let Some(n) = field(s, "name")
            .map(|n| text(src, n))
            .filter(|n| !n.is_empty())
        else {
            continue;
        };
        let alias = field(s, "alias").map(|a| text(src, a));
        bindings
            .names
            .insert(alias.clone().unwrap_or_else(|| n.clone()));
        // `default` is no name a reference could go by: the resolver follows the import's own name.
        if let Some(alias) = alias.filter(|a| !a.is_empty() && n != super::DEFAULT)
            && super::import_source(src, s).is_some_and(|m| m.starts_with('.'))
        {
            bindings.aliases.insert(alias, n);
        }
    }
    for statement in descendants_of_type(root, &["import_statement"]) {
        if let Some(local) = super::default_import(statement) {
            bindings.names.insert(text(src, local));
        }
    }
    for top in named(root) {
        let decl = if top.kind() == "export_statement" {
            field(top, "declaration")
        } else {
            Some(top)
        };
        let Some(decl) = decl else {
            continue;
        };
        if decl.kind() == "lexical_declaration" || decl.kind() == "variable_declaration" {
            for d in named(decl) {
                bindings.add_declarator(src, d);
                if let Some(n) = field(d, "name").filter(|n| n.kind() == "identifier") {
                    declared.insert(text(src, n));
                }
            }
            continue;
        }
        let Some(n) = field(decl, "name")
            .map(|n| text(src, n))
            .filter(|n| !n.is_empty())
        else {
            continue;
        };
        if MODULE_CALLABLES.contains(&decl.kind()) {
            bindings.names.insert(n.clone());
        }
        declared.insert(n);
    }
    for d in descendants_of_type(root, &["variable_declarator"]) {
        if !d.parent().is_some_and(|p| file_var(p, src)) {
            continue;
        }
        bindings.add_declarator(src, d);
        if let Some(n) = field(d, "name").filter(|n| n.kind() == "identifier") {
            declared.insert(text(src, n));
        }
    }
    for f in descendants_of_type(root, &["for_in_statement"]) {
        if loop_var_of_file(f, src) {
            bindings
                .variables
                .extend(pattern_names(src, field(f, "left")));
        }
    }
    bindings
        .aliases
        .retain(|_, original| !declared.contains(original));
    bindings
}

/// Whether `stringValue` reads the node's value: a string, a template string or a `+` (`holdsString`).
fn holds_string(node: Node<'_>) -> bool {
    node.kind() == "string" || node.kind() == "template_string" || super::is_plus(Some(node))
}

/// Each name the file binds exactly once, by a `const` of its own, to a string, with that value
/// (`fileStringConstants`).
pub fn file_string_constants<'t>(
    src: &Source16,
    root: Node<'t>,
    imports: &HashMap<String, String>,
) -> HashMap<String, Node<'t>> {
    let mut count: HashMap<String, usize> = HashMap::new();
    let mut values: HashMap<String, Node<'t>> = HashMap::new();
    let mut bind = |name: String| *count.entry(name).or_default() += 1;
    for top in named(root) {
        let decl = if top.kind() == "export_statement" {
            field(top, "declaration").unwrap_or(top)
        } else {
            top
        };
        if decl.kind() == "lexical_declaration" || decl.kind() == "variable_declaration" {
            let is_const = decl.kind() == "lexical_declaration"
                && field(decl, "kind").is_some_and(|k| text(src, k) == "const");
            for d in named(decl) {
                if d.kind() != "variable_declarator" {
                    continue;
                }
                for name in pattern_names(src, field(d, "name")) {
                    bind(name);
                }
                let n = field(d, "name").filter(|n| n.kind() == "identifier");
                let value = unwrapped(field(d, "value")).filter(|v| holds_string(*v));
                if let (true, Some(n), Some(value)) = (is_const, n, value) {
                    values.insert(text(src, n), value);
                }
            }
        } else if DECLARATIONS.contains(&decl.kind())
            && let Some(n) = field(decl, "name")
        {
            bind(text(src, n));
        }
    }
    for d in descendants_of_type(root, &["variable_declarator"]) {
        let Some(stmt) = d.parent() else {
            continue;
        };
        let holder = match stmt.parent() {
            Some(p) if p.kind() == "export_statement" => p.parent(),
            other => other,
        };
        if file_var(stmt, src) && holder.is_none_or(|h| h.kind() != "program") {
            for name in pattern_names(src, field(d, "name")) {
                bind(name);
            }
        }
    }
    values.retain(|name, _| count.get(name) == Some(&1) && !imports.contains_key(name));
    values
}

/// The type of the object a method is called on (`receiverTypes`): a class by its name, a type the
/// file declares at its top that is no class, a value whose type is unknown (`null`), or a name no
/// variable binds (`undefined`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Receiver {
    Class(String),
    Type(String),
    Unknown,
    Unbound,
}

/// The declarators of each name.
type ByName<'t> = HashMap<String, Vec<Node<'t>>>;

/// What `receiverTypes` reads of the file once: each `var` by the scope it hoists to, and the
/// classes declared below the file.
pub struct ReceiverTypes<'t, 's> {
    src: &'s Source16,
    vars: HashMap<usize, ByName<'t>>,
    /// Each `var` of a namespace, by the namespace's node: no name of the file around it.
    namespace_vars: HashMap<usize, ByName<'t>>,
    /// The other blocks of a namespace written more than once, by each block: one sees what another exports.
    blocks: HashMap<usize, Vec<Node<'t>>>,
    nested_classes: HashSet<String>,
    /// What the statements of each scope already read declare, by the scope's node.
    declared: RefCell<HashMap<usize, Rc<Declared<'t>>>>,
    /// Each declarator or parameter with a name it holds of a loaded module's export, which names a
    /// class as an import does.
    pub loaded: LoadedNames,
}

/// What the statements of one scope declare by each name: the declarators of its `let` and `const`,
/// and each function, class or other declaration of the name.
type Declared<'t> = HashMap<String, (Vec<Node<'t>>, Vec<Node<'t>>)>;

/// The nearest scope that binds a name as a value, and what binds it there (`ReceiverTypes::bound`).
pub struct Bound<'t> {
    pub scope: Node<'t>,
    /// The declarators and the parameters that bind it.
    pub variables: Vec<Node<'t>>,
    /// The functions, classes, enums, namespaces and import aliases of that name.
    pub declarations: Vec<Node<'t>>,
    /// Whether the head of a statement, or an expression's own name, binds it.
    pub by_head: bool,
}

/// The module each name of a load comes from, by the declarator or the parameter that binds it.
#[derive(Default)]
pub struct LoadedNames {
    modules: HashMap<(usize, String), String>,
    unfinished: Rc<Unfinished>,
}

impl LoadedNames {
    pub fn new(modules: HashMap<(usize, String), String>, unfinished: Rc<Unfinished>) -> Self {
        Self {
            modules,
            unfinished,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.modules.is_empty()
    }

    /// Whether a variable of this name holds one.
    pub fn names(&self, name: &str) -> bool {
        self.modules.keys().any(|(_, held)| held == name)
    }

    fn holds(&self, binder: Node<'_>, name: &str) -> bool {
        self.modules
            .get(&(binder.id(), name.to_string()))
            .is_some_and(|module| !self.unfinished.is_unknown(module))
    }
}

/// What binds a name where it is read (`ReceiverTypes::binder`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Binder<'t> {
    /// Nothing of the file but, it may be, an import statement.
    Free,
    /// One declarator, or one parameter of a function.
    Node(Node<'t>),
    /// Two bindings of one scope, or one that is neither, such as a function's own name.
    Other,
}

/// Whether a node declares type parameters, one of them named `name` (`typeParameter`).
pub fn type_parameter(node: Node<'_>, name: &str, src: &Source16) -> bool {
    field(node, "type_parameters").is_some_and(|params| {
        named(params)
            .into_iter()
            .any(|p| field(p, "name").is_some_and(|n| text(src, n) == name))
    })
}

/// The declarators of a `let`, `const` or `var` statement that bind `name` (`declaratorsOf`).
fn declarators_of<'t>(stmt: Option<Node<'t>>, name: &str, src: &Source16) -> Vec<Node<'t>> {
    match stmt {
        Some(s) if s.kind() == "lexical_declaration" || s.kind() == "variable_declaration" => {
            named(s)
                .into_iter()
                .filter(|d| {
                    d.kind() == "variable_declarator" && binds_name(field(*d, "name"), name, src)
                })
                .collect()
        }
        _ => Vec::new(),
    }
}

/// A namespace with no `export` before it, which is read as an expression, or the statement itself.
pub(super) fn unwrapped_namespace(statement: Node<'_>) -> Node<'_> {
    statement
        .named_child(0)
        .filter(|n| statement.kind() == "expression_statement" && NAMESPACES.contains(&n.kind()))
        .unwrap_or(statement)
}

/// The other blocks of each namespace the file writes more than once, by each of its blocks.
fn shared_blocks<'t>(src: &Source16, root: Node<'t>) -> HashMap<usize, Vec<Node<'t>>> {
    let mut by_place: HashMap<String, Vec<Node<'t>>> = HashMap::new();
    for namespace in descendants_of_type(root, NAMESPACES) {
        if let (Some(name), Some(body)) = (field(namespace, "name"), field(namespace, "body")) {
            let place = super::type_place(src, namespace, &text(src, name));
            by_place.entry(place).or_default().push(body);
        }
    }
    let mut blocks = HashMap::new();
    for same in by_place.into_values().filter(|same| same.len() > 1) {
        for block in &same {
            let others = same.iter().copied().filter(|b| b != block);
            blocks.insert(block.id(), others.collect());
        }
    }
    blocks
}

/// The statements of a namespace's block that another block of it sees.
pub(super) fn exported_in(block: Node<'_>) -> Vec<Node<'_>> {
    let ambient = ancestors(block).any(|a| a.kind() == "ambient_declaration");
    named(block)
        .into_iter()
        .filter(|s| ambient || s.kind() == "export_statement")
        .collect()
}

impl<'t, 's> ReceiverTypes<'t, 's> {
    pub fn new(src: &'s Source16, root: Node<'t>) -> Self {
        let mut vars: HashMap<usize, ByName<'t>> = HashMap::new();
        let mut namespace_vars = vars.clone();
        for d in descendants_of_type(root, &["variable_declarator"]) {
            let Some(stmt) = d.parent().filter(|p| p.kind() == "variable_declaration") else {
                continue;
            };
            let names = pattern_names(src, field(d, "name"));
            let keep = |by_scope: &mut HashMap<usize, ByName<'t>>, scopes: &[&str]| {
                if let Some(scope) = ancestors(stmt).find(|s| scopes.contains(&s.kind())) {
                    let held = by_scope.entry(scope.id()).or_default();
                    for name in &names {
                        held.entry(name.clone()).or_default().push(d);
                    }
                }
            };
            keep(&mut vars, VAR_SCOPES);
            keep(&mut namespace_vars, &[VAR_SCOPES, NAMESPACES].concat());
        }
        let mut nested_classes = HashSet::new();
        for c in descendants_of_type(root, CLASS_DECLARATIONS) {
            let holder = match c.parent() {
                Some(p) if p.kind() == "export_statement" => p.parent(),
                other => other,
            };
            if let Some(n) = field(c, "name")
                .map(|n| text(src, n))
                .filter(|n| !n.is_empty())
                && holder.is_none_or(|h| h.kind() != "program")
            {
                nested_classes.insert(n);
            }
        }
        Self {
            src,
            vars,
            namespace_vars,
            blocks: shared_blocks(src, root),
            nested_classes,
            declared: RefCell::default(),
            loaded: LoadedNames::default(),
        }
    }

    /// What binds `name` for the code at `node`, in the nearest scope that does.
    pub fn binder(&self, node: Node<'t>, name: &str) -> Binder<'t> {
        let Some(bound) = self.bound(node, name) else {
            return Binder::Free;
        };
        match bound.variables[..] {
            [one] if !bound.by_head && bound.declarations.is_empty() => Binder::Node(one),
            _ => Binder::Other,
        }
    }

    /// The other blocks of each namespace written more than once, by each of its blocks.
    pub fn blocks(&self) -> &HashMap<usize, Vec<Node<'t>>> {
        &self.blocks
    }

    /// The nearest scope around `node` that binds `name` as a value; None when nothing of the file
    /// but, it may be, an import statement does.
    pub fn bound(&self, node: Node<'t>, name: &str) -> Option<Bound<'t>> {
        self.bound_in(ancestors(node), name)
    }

    /// `bound`, for a node with `around` as the nodes around it, the nearest first.
    pub fn bound_in(
        &self,
        around: impl Iterator<Item = Node<'t>>,
        name: &str,
    ) -> Option<Bound<'t>> {
        let src = self.src;
        for at in around {
            let kind = at.kind();
            let mut bound: Vec<Node<'t>> = Vec::new();
            let mut declarations = Vec::new();
            if FUNCTION_SCOPES.contains(&kind) {
                let params = match (field(at, "parameters"), field(at, "parameter")) {
                    (Some(list), _) => named(list),
                    (None, Some(single)) => vec![single],
                    (None, None) => Vec::new(),
                };
                bound.extend(
                    params
                        .into_iter()
                        .filter(|p| binds_name(Some(*p), name, src)),
                );
            }
            if VAR_SCOPES.contains(&kind) || NAMESPACES.contains(&kind) {
                let held = self.namespace_vars.get(&at.id()).and_then(|v| v.get(name));
                bound.extend(held.into_iter().flatten());
            }
            if let Some((declarators, declared)) = self.declared_in(at).get(name) {
                bound.extend(declarators);
                declarations.extend(declared);
            }
            let by_head = match kind {
                "for_statement" => {
                    let head = declarators_of(field(at, "initializer"), name, src);
                    bound.extend(&head);
                    !head.is_empty()
                }
                "for_in_statement" => {
                    field(at, "kind").is_some() && binds_name(field(at, "left"), name, src)
                }
                "catch_clause" => binds_name(field(at, "parameter"), name, src),
                "class" => field(at, "name").is_some_and(|n| text(src, n) == name),
                _ => false,
            };
            if by_head || !bound.is_empty() || !declarations.is_empty() {
                return Some(Bound {
                    scope: at,
                    variables: bound,
                    declarations,
                    by_head,
                });
            }
            // A function expression's own name is a scope around its parameters and variables.
            if FUNCTION_SCOPES.contains(&kind)
                && !NAME_BINDS_OUTSIDE.contains(&kind)
                && field(at, "name").is_some_and(|n| text(src, n) == name)
            {
                return Some(Bound {
                    scope: at,
                    variables: Vec::new(),
                    declarations: Vec::new(),
                    by_head: true,
                });
            }
        }
        None
    }

    /// What the statements of `scope` declare, read once.
    fn declared_in(&self, scope: Node<'t>) -> Rc<Declared<'t>> {
        let blocks: Vec<Node<'t>> = match scope.kind() {
            "switch_body" => named(scope),
            "statement_block" | "class_static_block" | "program" => vec![scope],
            _ => return Rc::default(),
        };
        if let Some(known) = self.declared.borrow().get(&scope.id()) {
            return Rc::clone(known);
        }
        let others = self.blocks.get(&scope.id()).into_iter().flatten();
        let exported = others.flat_map(|block| exported_in(*block));
        let mut found = Declared::new();
        for statement in blocks.into_iter().flat_map(named).chain(exported) {
            let declared = unwrapped_namespace(innermost_declaration(statement));
            if declared.kind() == "lexical_declaration" {
                for declarator in named(declared) {
                    if declarator.kind() != "variable_declarator" {
                        continue;
                    }
                    for name in pattern_names(self.src, field(declarator, "name")) {
                        found.entry(name).or_default().0.push(declarator);
                    }
                }
            } else if DECLARATIONS.contains(&declared.kind())
                && let Some(name) = field(declared, "name")
            {
                let held = found.entry(text(self.src, name)).or_default();
                held.1.push(declared);
            }
        }
        let found = Rc::new(found);
        self.declared
            .borrow_mut()
            .insert(scope.id(), Rc::clone(&found));
        found
    }

    /// The default value of the function's parameter the name at `node` is, a plain one that the
    /// function gives no other value anywhere in its body.
    pub fn parameter_default(&self, node: Node<'t>) -> Option<Node<'t>> {
        let src = self.src;
        let name = text(src, node);
        let Binder::Node(parameter) = self.binder(node, &name) else {
            return None;
        };
        let (pattern, value) = match parameter.kind() {
            "required_parameter" | "optional_parameter" => ("pattern", "value"),
            "assignment_pattern" => ("left", "right"),
            _ => return None,
        };
        field(parameter, pattern).filter(|p| p.kind() == "identifier")?;
        let value = field(parameter, value)?;
        let function = ancestors(parameter).find(|a| FUNCTION_SCOPES.contains(&a.kind()))?;
        let written = ["identifier", "shorthand_property_identifier_pattern"];
        let given_again = field(function, "body").is_some_and(|body| {
            descendants_of_type(body, &written)
                .into_iter()
                .any(|n| text(src, n) == name && (n.kind() != "identifier" || super::is_target(n)))
        });
        (!given_again).then_some(value)
    }

    /// The class a written type name names, looked up from where it is written (`classNamed`).
    fn type_named(&self, name: Node<'_>) -> Receiver {
        let src = self.src;
        let written = text(src, name);
        for at in ancestors(name) {
            if type_parameter(at, &written, src) {
                return Receiver::Unknown;
            }
            if !BLOCK_SCOPES.contains(&at.kind()) && at.kind() != "program" {
                continue;
            }
            let here: Vec<Node<'_>> = named(at)
                .into_iter()
                .map(declaration_of)
                .filter(|d| {
                    declares_type(*d) && field(*d, "name").is_some_and(|n| text(src, n) == written)
                })
                .collect();
            if !here.is_empty() {
                return if here.iter().all(|d| CLASS_DECLARATIONS.contains(&d.kind())) {
                    Receiver::Class(written)
                } else if at.kind() == "program" {
                    Receiver::Type(written)
                } else {
                    Receiver::Unknown
                };
            }
        }
        if self.nested_classes.contains(&written) {
            Receiver::Unknown
        } else {
            Receiver::Class(written)
        }
    }

    /// The name of the class one declaration of a receiver writes (`writtenClass`).
    fn written_class(&self, decl: Node<'t>) -> Option<Node<'t>> {
        let named = self.type_written(decl)?;
        if named.kind() == "type_identifier" {
            return Some(named);
        }
        let name = text(self.src, named);
        let loaded = || match self.binder(named, &name) {
            Binder::Node(binder) => self.loaded.holds(binder, &name),
            _ => false,
        };
        (local_binding(named, &name, self.src) != Some(Local::Value)
            || !self.loaded.modules.is_empty() && loaded())
        .then_some(named)
    }

    /// The name a declaration gives its variable or its field a type by: a `type_identifier` in an
    /// annotation, or the `identifier` a `new` constructs, whatever binds it.
    pub fn type_written(&self, decl: Node<'t>) -> Option<Node<'t>> {
        if let Some(written) = field(decl, "type") {
            let t = written.named_child(0)?;
            let name = if t.kind() == "generic_type" {
                field(t, "name")?
            } else {
                t
            };
            return (name.kind() == "type_identifier").then_some(name);
        }
        let value =
            if decl.kind() == "variable_declarator" || decl.kind() == "public_field_definition" {
                field(decl, "value")
            } else {
                None
            };
        value
            .filter(|v| v.kind() == "new_expression")
            .and_then(|v| field(v, "constructor"))
            .filter(|c| c.kind() == "identifier")
    }

    /// The declarations that give the object of a member its type: those of a plain variable in the
    /// nearest scope that binds its name, or of the field `this.f`. None when something else is nearer.
    pub fn declarations_of(&self, object: Node<'t>) -> Vec<Node<'t>> {
        if object.kind() == "identifier" {
            let name = text(self.src, object);
            return self
                .bound(object, &name)
                .filter(|b| b.declarations.is_empty())
                .map(|b| b.variables)
                .filter(|decls| self.are_plain(decls, &name))
                .unwrap_or_default();
        }
        match (field(object, "object"), field(object, "property")) {
            (Some(this), Some(property))
                if object.kind() == "member_expression" && this.kind() == "this" =>
            {
                self.field_declarations(this, &text(self.src, property))
            }
            _ => Vec::new(),
        }
    }

    /// The one type every declaration names, or `Unknown` (`soleType`).
    fn sole_type(&self, decls: &[Node<'t>]) -> Receiver {
        let mut types: Vec<Receiver> = Vec::new();
        for d in decls {
            let t = self
                .written_class(*d)
                .map_or(Receiver::Unknown, |n| self.type_named(n));
            if !types.contains(&t) {
                types.push(t);
            }
        }
        match types.as_slice() {
            [only] => only.clone(),
            _ => Receiver::Unknown,
        }
    }

    /// Whether each declaration binds `name` as a plain name, and no pattern.
    fn are_plain(&self, decls: &[Node<'t>], name: &str) -> bool {
        decls.iter().all(|d| {
            let n = if d.kind() == "variable_declarator" {
                field(*d, "name")
            } else {
                field(*d, "pattern")
            };
            n.is_some_and(|n| n.kind() == "identifier" && text(self.src, n) == name)
        })
    }

    /// A declaration's type when it binds `name` as a plain name (`bindingType`).
    fn binding_type(&self, decls: &[Node<'t>], name: &str) -> Receiver {
        if self.are_plain(decls, name) {
            self.sole_type(decls)
        } else {
            Receiver::Unknown
        }
    }

    fn hoisted(&self, scope: Node<'_>, name: &str) -> Vec<Node<'t>> {
        let held = self.vars.get(&scope.id()).and_then(|v| v.get(name));
        held.cloned().unwrap_or_default()
    }

    /// Whether a binding below the file hides the file's `name` from `node` in a way
    /// `local_binding` does not follow: a `var` hoisted out of a block, a declaration of another
    /// `case`, one a namespace exports, an enum or a namespace, and a class expression's own name.
    pub fn hides(&self, node: Node<'_>, name: &str) -> bool {
        self.hiding_scope(node, name).is_some()
    }

    /// The nearest scope around `node` with a binding `hides` finds.
    pub fn hiding_scope<'n>(&self, node: Node<'n>, name: &str) -> Option<Node<'n>> {
        let src = self.src;
        let declares = |block: Node<'_>| {
            named(block)
                .into_iter()
                .map(innermost_declaration)
                .any(|s| {
                    !declarators_of(Some(s), name, src).is_empty() && !file_var(s, src)
                        || DECLARATIONS.contains(&s.kind())
                            && field(s, "name").is_some_and(|n| text(src, n) == name)
                })
        };
        for at in ancestors(node).take_while(|a| a.kind() != "program") {
            let kind = at.kind();
            let hidden = if kind == "switch_body" {
                named(at).into_iter().any(declares)
            } else if BLOCK_SCOPES.contains(&kind) {
                declares(at)
            } else if kind == "class" {
                field(at, "name").is_some_and(|n| text(src, n) == name)
            } else {
                false
            };
            if hidden || VAR_SCOPES.contains(&kind) && !self.hoisted(at, name).is_empty() {
                return Some(at);
            }
        }
        None
    }

    fn of_name(&self, object: Node<'t>) -> Receiver {
        let src = self.src;
        let name = text(src, object);
        for at in ancestors(object) {
            let kind = at.kind();
            if FUNCTION_SCOPES.contains(&kind) {
                let params = match (field(at, "parameters"), field(at, "parameter")) {
                    (Some(list), _) => named(list),
                    (None, Some(single)) => vec![single],
                    (None, None) => Vec::new(),
                };
                let mut bound: Vec<Node<'t>> = params
                    .into_iter()
                    .filter(|p| binds_name(Some(*p), &name, src))
                    .collect();
                bound.extend(self.hoisted(at, &name));
                if !bound.is_empty() {
                    return self.binding_type(&bound, &name);
                }
                if !NAME_BINDS_OUTSIDE.contains(&kind)
                    && field(at, "name").is_some_and(|n| text(src, n) == name)
                {
                    return Receiver::Unbound;
                }
            } else if BLOCK_SCOPES.contains(&kind) || kind == "program" {
                let statements: Vec<Node<'t>> = named(at).into_iter().map(declaration_of).collect();
                let mut bound: Vec<Node<'t>> = statements
                    .iter()
                    .flat_map(|s| declarators_of(Some(*s), &name, src))
                    .collect();
                if kind == "program" {
                    let seen: HashSet<usize> = bound.iter().map(|d| d.id()).collect();
                    bound.extend(
                        self.hoisted(at, &name)
                            .into_iter()
                            .filter(|d| !seen.contains(&d.id())),
                    );
                }
                if !bound.is_empty() {
                    return self.binding_type(&bound, &name);
                }
                if statements
                    .iter()
                    .any(|s| declared_as(*s, &name, src).is_some())
                {
                    return Receiver::Unbound;
                }
            } else if kind == "class_static_block" {
                let bound = self.hoisted(at, &name);
                if !bound.is_empty() {
                    return self.binding_type(&bound, &name);
                }
            } else if kind == "for_statement" {
                let bound = declarators_of(field(at, "initializer"), &name, src);
                if !bound.is_empty() {
                    return self.binding_type(&bound, &name);
                }
            } else if kind == "for_in_statement" {
                if field(at, "kind").is_some() && binds_name(field(at, "left"), &name, src) {
                    return Receiver::Unknown;
                }
            } else if kind == "catch_clause" && binds_name(field(at, "parameter"), &name, src) {
                return Receiver::Unknown;
            }
        }
        Receiver::Unbound
    }

    fn of_field(&self, this: Node<'t>, name: &str) -> Receiver {
        self.sole_type(&self.field_declarations(this, name))
    }

    /// The declarations of the field `name` in the class around `this`; none when another kind of
    /// member has the name.
    fn field_declarations(&self, this: Node<'t>, name: &str) -> Vec<Node<'t>> {
        let src = self.src;
        let Some(body) = this_class(this).and_then(|c| field(c, "body")) else {
            return Vec::new();
        };
        let mut decls = Vec::new();
        for m in named(body) {
            let key = member_key(m);
            if key.is_some_and(|k| key_text(src, k) == name) {
                if m.kind() != "public_field_definition" {
                    return Vec::new();
                }
                decls.push(m);
            }
            if key.is_none() || !is_constructor(src, m) {
                continue;
            }
            for p in field(m, "parameters").map(named).unwrap_or_default() {
                if field(p, "pattern").is_some_and(|n| text(src, n) == name)
                    && super::is_parameter_property(src, p)
                {
                    decls.push(p);
                }
            }
        }
        decls
    }

    /// The type of the object a method is called on.
    pub fn type_of(&self, object: Node<'t>) -> Receiver {
        if object.kind() == "identifier" {
            return self.of_name(object);
        }
        let this = (object.kind() == "member_expression")
            .then(|| field(object, "object"))
            .flatten();
        match (this, field(object, "property")) {
            (Some(this), Some(property)) if this.kind() == "this" => {
                self.of_field(this, &text(self.src, property))
            }
            _ => Receiver::Unbound,
        }
    }
}
