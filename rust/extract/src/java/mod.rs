//! Java, read through tree-sitter-java: its classes,
//! interfaces, enums, records and annotation interfaces, their fields, methods and constructors, the
//! lambdas in them, and the calls each makes; each rule names the section of the Java Language
//! Specification, Java SE 21, it reads.
pub mod builtins;

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use tree_sitter::Node;

use crate::collector::{CallAt, Collector};
use crate::contract::{ExternalLookup, ExtractedSymbol, Extraction, labels};
use crate::js::trim;
use crate::kit::{member_hint, slash_file_row};
use crate::tree16::{
    self, COMMENT_TYPES, Source16, descendants_of_type, doc_of_with, end_line, named,
    normalized_hash_with, signature_of, start, start_line,
};
use builtins::{BUILTINS, JAVA_LANG_TYPES};

/// The grammar's node types for a comment.
const JAVA_COMMENTS: &[&str] = &["line_comment", "block_comment"];

/// The kinds of type declaration (8.1, 8.9, 8.10, 9.1, 9.6), by the grammar's node type, as builtins.ts names them.
fn type_declaration(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "class_declaration" => "class",
        "enum_declaration" => "enum",
        "record_declaration" => "record",
        "interface_declaration" => "interface",
        "annotation_type_declaration" => "annotation",
        _ => return None,
    })
}

/// The kinds of type declaration that are classes (8.1, 8.9, 8.10).
const CLASS_KINDS: &[&str] = &["class", "enum", "record"];

/// A method, a constructor, a compact constructor and an annotation interface element: each a method node.
const CALLABLES: &[&str] = &[
    "method_declaration",
    "constructor_declaration",
    "compact_constructor_declaration",
    "annotation_type_element_declaration",
];

/// Of those, the constructors.
const CONSTRUCTORS: &[&str] = &["constructor_declaration", "compact_constructor_declaration"];

/// Of those, the ones an invocation names by their own name (15.12).
const INVOKED: &[&str] = &["method_declaration", "annotation_type_element_declaration"];

/// The bodies whose declarations are members of the type around them (8.1.7, 8.9.2, 9.1.5, 9.6.1).
const MEMBER_BODIES: &[&str] = &[
    "class_body",
    "interface_body",
    "annotation_type_body",
    "enum_body_declarations",
];

/// What holds an anonymous class body: a class instance creation (15.9.5) or an enum constant (8.9.1).
const ANONYMOUS_HOLDERS: &[&str] = &["object_creation_expression", "enum_constant"];

/// Every member of an interface or an annotation interface is public unless it is private.
const PUBLIC_BODIES: &[&str] = &["interface_body", "annotation_type_body"];

/// The methods an enum declares implicitly (8.9.3).
const ENUM_IMPLICIT_METHODS: &[&str] = &["values", "valueOf"];

/// The methods a record declares implicitly unless it declares them itself (8.10.3).
const RECORD_IMPLICIT_METHODS: &[&str] = &["equals", "hashCode", "toString"];

/// The type `super(…)` reaches in a class that names no superclass (8.1.4).
const OBJECT: &str = "Object";

/// Every place the language declares a variable by a name (4.12.3, 6.1).
const VARIABLE_HOLDERS: &[&str] = &[
    "variable_declarator",
    "formal_parameter",
    "catch_formal_parameter",
    "resource",
    "enhanced_for_statement",
    "instanceof_expression",
    "enum_constant",
];
/// Nodes whose every identifier child is a variable.
const VARIABLE_LISTS: &[&str] = &[
    "inferred_parameters",
    "record_pattern_component",
    "type_pattern",
];

/// The extraction of a Java file, as `extractFile` gives it for the `java` module.
pub fn extract_java(rel_path: &str, text: &str) -> Result<Extraction, String> {
    let src = Source16::new(text);
    let mut parser = tree16::parser(&tree_sitter_java::LANGUAGE.into(), rel_path)?;
    let tree = tree16::parse(&mut parser, &src, &[])
        .ok_or_else(|| format!("tree-sitter returned no tree for {rel_path}"))?;
    let mut out = Collector::with_file(slash_file_row(rel_path, text));
    let root = tree.root_node();
    let mut java = Java {
        src: &src,
        out: &mut out,
        decls: Vec::new(),
        types: HashMap::new(),
        callables: HashMap::new(),
        pending: Vec::new(),
    };
    java.visit(root, 0, 0, 0, None);
    java.calls(root);
    Ok(out.finish())
}

/// One type declaration of the file, or an anonymous class body (`kind` `None`), and the type around it.
struct TypeDecl<'t> {
    node: Node<'t>,
    kind: Option<&'static str>,
    name: String,
    symbol: usize,
    outer: Option<usize>,
}

/// A declaration's place: a member of a named type, a member of an anonymous class, at the file's top level, or local to a block.
enum Place<'t> {
    Member(Node<'t>),
    Anonymous,
    Top,
    Local,
}

fn place_of(decl: Node<'_>) -> Place<'_> {
    let Some(holder) = decl.parent() else {
        return Place::Local;
    };
    if holder.kind() == "program" {
        return Place::Top;
    }
    if !MEMBER_BODIES.contains(&holder.kind()) {
        return Place::Local;
    }
    let body = if holder.kind() == "enum_body_declarations" {
        holder.parent()
    } else {
        Some(holder)
    };
    let Some(owner) = body.and_then(|b| b.parent()) else {
        return Place::Local;
    };
    if ANONYMOUS_HOLDERS.contains(&owner.kind()) {
        return Place::Anonymous;
    }
    if type_declaration(owner.kind()).is_some() {
        Place::Member(owner)
    } else {
        Place::Local
    }
}

/// The declarations of a type's body, an enum's after its constants included.
fn body_members(t: Node<'_>) -> Vec<Node<'_>> {
    let Some(body) = t.child_by_field_name("body") else {
        return Vec::new();
    };
    named(body)
        .into_iter()
        .flat_map(|c| {
            if c.kind() == "enum_body_declarations" {
                named(c)
            } else {
                vec![c]
            }
        })
        .collect()
}

/// Whether a declaration has the modifier `word`.
fn has_modifier(decl: Node<'_>, word: &str) -> bool {
    named(decl)
        .into_iter()
        .any(|c| c.kind() == "modifiers" && tree16::children(c).iter().any(|m| m.kind() == word))
}

/// The simple name a type is written by, `T` in `T` or `T<A>`.
fn simple_type_name(t: Option<Node<'_>>, src: &Source16) -> Option<String> {
    let mut t = t;
    if let Some(g) = t.filter(|t| t.kind() == "generic_type") {
        t = named(g).first().copied();
    }
    t.filter(|t| t.kind() == "type_identifier")
        .map(|t| src.text(t))
}

/// The class a class declaration extends (8.1.4).
fn superclass_of(decl: Node<'_>) -> Option<Node<'_>> {
    decl.child_by_field_name("superclass")
        .and_then(|s| named(s).first().copied())
}

/// Every supertype a declaration names: its superclass and the interfaces it implements or extends.
fn supertypes_of(decl: Node<'_>) -> Vec<Node<'_>> {
    let mut out: Vec<Node<'_>> = superclass_of(decl).into_iter().collect();
    for c in named(decl) {
        if c.kind() != "super_interfaces" && c.kind() != "extends_interfaces" {
            continue;
        }
        for list in named(c) {
            if list.kind() == "type_list" {
                out.extend(named(list));
            } else {
                out.push(list);
            }
        }
    }
    out
}

/// A record component's name (8.10.1).
fn component_name(c: Node<'_>, src: &Source16) -> Option<String> {
    match c.kind() {
        "formal_parameter" => c.child_by_field_name("name").map(|n| src.text(n)),
        "spread_parameter" => named(c)
            .into_iter()
            .find(|d| d.kind() == "variable_declarator")
            .and_then(|d| d.child_by_field_name("name"))
            .map(|n| src.text(n)),
        _ => None,
    }
}

/// The simple name a class instance creation writes for its class (15.9).
fn created_name(creation: Node<'_>) -> Option<Node<'_>> {
    let mut t = creation.child_by_field_name("type");
    if let Some(g) = t.filter(|t| t.kind() == "generic_type") {
        t = named(g).first().copied();
    }
    if let Some(s) = t.filter(|t| t.kind() == "scoped_type_identifier") {
        t = named(s).last().copied();
    }
    t.filter(|t| t.kind() == "type_identifier")
}

/// The name of a call's callee as a lambda's label.
fn called_name(call: Node<'_>, src: &Source16) -> Option<String> {
    let name = match call.kind() {
        "method_invocation" => call.child_by_field_name("name"),
        "explicit_constructor_invocation" => call.child_by_field_name("constructor"),
        "object_creation_expression" => created_name(call),
        _ => None,
    };
    name.map(|n| src.text(n))
}

/// A lambda's name: the call it is passed to, else its line.
fn lambda_label(lambda: Node<'_>, src: &Source16) -> String {
    let name = lambda
        .parent()
        .filter(|args| args.kind() == "argument_list")
        .and_then(|args| args.parent())
        .and_then(|call| called_name(call, src))
        .filter(|n| !n.is_empty());
    match name {
        Some(name) => format!("callback of `{name}`"),
        None => format!("function at line {}", start_line(lambda)),
    }
}

/// What a file's imports name (7.5).
struct Imports {
    types: HashSet<String>,
    statics: HashSet<String>,
    static_on_demand: bool,
}

fn imports_of(root: Node<'_>, src: &Source16) -> Imports {
    let mut out = Imports {
        types: HashSet::new(),
        statics: HashSet::new(),
        static_on_demand: false,
    };
    for imp in named(root) {
        if imp.kind() != "import_declaration" {
            continue;
        }
        let all = tree16::children(imp);
        let is_static = all.iter().any(|c| c.kind() == "static");
        let on_demand = all.iter().any(|c| c.kind() == "asterisk");
        let path = named(imp)
            .into_iter()
            .find(|c| c.kind() == "scoped_identifier" || c.kind() == "identifier");
        let last = path.map(|p| {
            let text = src.text(p);
            trim(text.rsplit('.').next().unwrap_or("")).to_string()
        });
        if on_demand {
            out.static_on_demand |= is_static;
        } else if let Some(last) = last.filter(|l| !l.is_empty()) {
            if is_static {
                out.statics.insert(last)
            } else {
                out.types.insert(last)
            };
        }
    }
    out
}

/// Every name the file declares a variable by, anywhere in it.
fn variables_of(root: Node<'_>, src: &Source16) -> HashSet<String> {
    let mut names = HashSet::new();
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        if VARIABLE_HOLDERS.contains(&n.kind()) {
            if let Some(name) = n.child_by_field_name("name") {
                names.insert(src.text(name));
            }
        } else if VARIABLE_LISTS.contains(&n.kind()) {
            for c in named(n).into_iter().filter(|c| c.kind() == "identifier") {
                names.insert(src.text(c));
            }
        } else if n.kind() == "lambda_expression"
            && let Some(p) = n
                .child_by_field_name("parameters")
                .filter(|p| p.kind() == "identifier")
        {
            names.insert(src.text(p));
        }
        stack.extend(named(n));
    }
    names
}

/// What a lookup of a type's name gives: a type of the file, `java.lang`'s, or nothing proven.
enum Found {
    Decl(usize),
    Builtin,
    Unknown,
}

/// The member types of a type (8.5), and the names its built-in supertype gives.
struct Members {
    /// Two types of one name are as many as are kept: neither is proven then.
    types: HashMap<String, Vec<usize>>,
    builtin: HashSet<String>,
}

/// What the rules prove of a call: the symbol it goes to, or where its lookup ends.
#[derive(Default)]
struct Mark {
    external: Option<ExternalLookup>,
    target: Option<usize>,
}

impl Mark {
    fn builtin(name: &str) -> Self {
        Self {
            external: Some(ExternalLookup::builtin(name)),
            target: None,
        }
    }
    fn target(symbol: usize) -> Self {
        Self {
            external: None,
            target: Some(symbol),
        }
    }
}

struct Java<'a, 't> {
    src: &'a Source16,
    out: &'a mut Collector,
    /// Every type declaration and anonymous class body, in the order visited.
    decls: Vec<TypeDecl<'t>>,
    /// The type declarations of the file, by node id, as indices into `decls`.
    types: HashMap<usize, usize>,
    callables: HashMap<usize, usize>,
    /// The calls, each with the node it belongs to and the innermost type around it.
    pending: Vec<(Node<'t>, usize, Option<usize>)>,
}

/// The lookups of the second pass, over what the first found.
struct Lookup<'j, 'a, 't> {
    java: &'j Java<'a, 't>,
    imports: Imports,
    variables: HashSet<String>,
    hiding: HashSet<String>,
    top_types: HashMap<String, usize>,
    /// What `members_of` found, by type.
    members: RefCell<HashMap<usize, Option<Rc<Members>>>>,
}

impl<'a, 't> Java<'a, 't> {
    fn text(&self, node: Node<'_>) -> String {
        self.src.text(node)
    }

    fn symbol_of(
        &mut self,
        kind: &str,
        name: &str,
        node: Node<'_>,
        parent: usize,
        exported: bool,
        reach: Option<&str>,
    ) -> usize {
        let symbol = ExtractedSymbol {
            kind: kind.to_string(),
            qualified_name: name.to_string(),
            signature: signature_of(node, self.src, COMMENT_TYPES),
            doc: doc_of_with(node, self.src, JAVA_COMMENTS),
            start_line: start_line(node),
            end_line: end_line(node),
            body_hash: normalized_hash_with(node, self.src, JAVA_COMMENTS),
            exported: exported.into(),
            parent: Some(parent),
            reach: reach.map(str::to_string),
            ..Default::default()
        };
        self.out.symbol(
            symbol,
            Some(format!("{kind}\u{0}{}\u{0}{name}", start(node))),
        )
    }

    /// A declaration is exported when it is public (6.6.1), as every member of an interface is that is not private.
    fn exported_decl(decl: Node<'_>) -> bool {
        has_modifier(decl, "public")
            || (decl
                .parent()
                .is_some_and(|p| PUBLIC_BODIES.contains(&p.kind()))
                && !has_modifier(decl, "private"))
    }

    /// A field, enum constant or record component: a field node held by its type, or, in an anonymous class, by the node around it.
    fn field_of(
        &mut self,
        name: &str,
        node: Node<'_>,
        owner_type: Option<Node<'_>>,
        container: usize,
        exported: bool,
    ) {
        let holder = owner_type
            .and_then(|t| self.types.get(&t.id()))
            .map(|&i| (self.decls[i].name.clone(), self.decls[i].symbol));
        match holder {
            Some((holder, symbol)) => {
                self.symbol_of(
                    labels::FIELD,
                    &format!("{holder}.{name}"),
                    node,
                    symbol,
                    exported,
                    None,
                );
            }
            None => {
                self.symbol_of(
                    labels::FIELD,
                    name,
                    node,
                    container,
                    exported,
                    Some("member"),
                );
            }
        }
    }

    /// The type declaration a member's place names, as an index into `decls`.
    fn holder_of(&self, place: &Place<'_>) -> Option<usize> {
        match place {
            Place::Member(t) => self.types.get(&t.id()).copied(),
            _ => None,
        }
    }

    fn visit(
        &mut self,
        node: Node<'t>,
        scope: usize,
        container: usize,
        owner: usize,
        type_decl: Option<usize>,
    ) {
        let (mut inner, mut inner_container, mut inner_owner, mut inner_type) =
            (scope, container, owner, type_decl);
        if let Some(decl_kind) = type_declaration(node.kind()) {
            if let Some(own) = node
                .child_by_field_name("name")
                .map(|n| self.text(n))
                .filter(|n| !n.is_empty())
            {
                // A member type is named through the type it is declared in (8.5); a local class and
                // a member of an anonymous class are named by their own and reach only their block.
                let place = place_of(node);
                let holder = self.holder_of(&place);
                let exported = Self::exported_decl(node);
                let (symbol, name) = match holder {
                    Some(h) => {
                        let name = format!("{}.{own}", self.decls[h].name);
                        let parent = self.decls[h].symbol;
                        (
                            self.symbol_of(labels::TYPE, &name, node, parent, exported, None),
                            name,
                        )
                    }
                    None if matches!(place, Place::Top) => (
                        self.symbol_of(labels::TYPE, &own, node, 0, exported, None),
                        own,
                    ),
                    None => (
                        self.symbol_of(
                            labels::TYPE,
                            &own,
                            node,
                            container,
                            exported,
                            Some("nested"),
                        ),
                        own,
                    ),
                };
                if CLASS_KINDS.contains(&decl_kind) {
                    self.out.symbol_mut(symbol).makes_objects = Some(1);
                }
                self.decls.push(TypeDecl {
                    node,
                    kind: Some(decl_kind),
                    name,
                    symbol,
                    outer: type_decl,
                });
                let index = self.decls.len() - 1;
                self.types.insert(node.id(), index);
                (inner, inner_container, inner_owner, inner_type) =
                    (symbol, symbol, symbol, Some(index));
                // Each record component is a private final field of the record (8.10.3).
                if decl_kind == "record" {
                    let header = node.child_by_field_name("parameters").unwrap_or(node);
                    for c in named(header) {
                        if let Some(name) = component_name(c, self.src).filter(|n| !n.is_empty()) {
                            self.field_of(&name, c, Some(node), symbol, false);
                        }
                    }
                }
            }
        } else if node.kind() == "class_body"
            && node
                .parent()
                .is_some_and(|p| ANONYMOUS_HOLDERS.contains(&p.kind()))
        {
            // An anonymous class (15.9.5) is a type with no name: no node of its own.
            self.decls.push(TypeDecl {
                node,
                kind: None,
                name: String::new(),
                symbol: container,
                outer: type_decl,
            });
            inner_type = Some(self.decls.len() - 1);
        } else if CALLABLES.contains(&node.kind()) {
            if let Some(own) = node
                .child_by_field_name("name")
                .map(|n| self.text(n))
                .filter(|n| !n.is_empty())
            {
                let place = place_of(node);
                let holder = self.holder_of(&place);
                let exported = Self::exported_decl(node);
                let symbol = match holder {
                    Some(h) => {
                        let name = format!("{}.{own}", self.decls[h].name);
                        let parent = self.decls[h].symbol;
                        self.symbol_of(labels::METHOD, &name, node, parent, exported, None)
                    }
                    None => self.symbol_of(
                        labels::METHOD,
                        &own,
                        node,
                        container,
                        exported,
                        Some("member"),
                    ),
                };
                // A constructor and a record's compact constructor are what a creation of their class runs (15.9.4).
                if holder.is_some() && CONSTRUCTORS.contains(&node.kind()) {
                    self.out.symbol_mut(symbol).constructs = Some(1);
                }
                self.callables.insert(node.id(), symbol);
                (inner, inner_container, inner_owner) = (symbol, symbol, symbol);
            }
        } else if node.kind() == "field_declaration" || node.kind() == "constant_declaration" {
            // Each variable declarator is one field (8.3, 9.3), over the whole declaration.
            let place = place_of(node);
            let owner_type = match place {
                Place::Member(t) => Some(Some(t)),
                Place::Anonymous => Some(None),
                _ => None,
            };
            if let Some(owner_type) = owner_type {
                let exported = Self::exported_decl(node);
                for d in named(node) {
                    if d.kind() != "variable_declarator" {
                        continue;
                    }
                    if let Some(name) = d
                        .child_by_field_name("name")
                        .map(|n| self.text(n))
                        .filter(|n| !n.is_empty())
                    {
                        self.field_of(&name, node, owner_type, container, exported);
                    }
                }
            }
        } else if node.kind() == "enum_constant" {
            // An enum constant is an implicitly public static final field of its enum (8.9.3).
            let name = node
                .child_by_field_name("name")
                .map(|n| self.text(n))
                .filter(|n| !n.is_empty());
            let enum_decl = node
                .parent()
                .and_then(|p| p.parent())
                .filter(|e| e.kind() == "enum_declaration");
            if let (Some(name), Some(enum_decl)) = (name, enum_decl) {
                self.field_of(&name, node, Some(enum_decl), container, true);
            }
        } else if node.kind() == "lambda_expression" {
            // A lambda (15.27) is a function with no name, owned by the nearest named node.
            let symbol = ExtractedSymbol {
                kind: labels::FUNCTION.to_string(),
                qualified_name: lambda_label(node, self.src),
                signature: signature_of(node, self.src, COMMENT_TYPES),
                doc: String::new(),
                start_line: start_line(node),
                end_line: end_line(node),
                body_hash: normalized_hash_with(node, self.src, JAVA_COMMENTS),
                exported: 0,
                parent: Some(container),
                unnamed: Some(1),
                owner: Some(owner),
                ..Default::default()
            };
            let id = self
                .out
                .symbol(symbol, Some(format!("lambda\u{0}{}", start(node))));
            (inner, inner_container) = (id, id);
        } else if matches!(
            node.kind(),
            "method_invocation" | "object_creation_expression" | "explicit_constructor_invocation"
        ) {
            self.pending.push((node, scope, type_decl));
        }
        for c in named(node) {
            self.visit(c, inner, inner_container, inner_owner, inner_type);
        }
    }

    /// The edges of the calls the first pass found, each with what the rules prove of it.
    fn calls(&mut self, root: Node<'t>) {
        let mut hiding = HashSet::new();
        let mut top_types = HashMap::new();
        // `types` in the order the declarations were visited, as the TypeScript Map holds them.
        for (index, t) in self
            .decls
            .iter()
            .enumerate()
            .filter(|(_, t)| t.kind.is_some())
        {
            match place_of(t.node) {
                Place::Local | Place::Anonymous => {
                    hiding.insert(t.name.clone());
                }
                Place::Top => {
                    top_types.insert(t.name.clone(), index);
                }
                Place::Member(_) => {}
            }
        }
        for p in descendants_of_type(root, &["type_parameter"]) {
            if let Some(name) = named(p)
                .into_iter()
                .find(|c| c.kind() == "type_identifier" || c.kind() == "identifier")
            {
                hiding.insert(self.text(name));
            }
        }
        let lookup = Lookup {
            java: self,
            imports: imports_of(root, self.src),
            variables: variables_of(root, self.src),
            hiding,
            top_types,
            members: RefCell::default(),
        };
        let mut edges = Vec::new();
        for &(call, scope, type_decl) in &self.pending {
            let Some((name, hint, mark)) = lookup.mark_of(call, type_decl) else {
                continue;
            };
            edges.push((
                scope,
                self.text(name),
                start_line(name),
                CallAt {
                    hint,
                    bound: Some("value"),
                    pos: start(name),
                    external: mark.external,
                    target: mark.target,
                    ..Default::default()
                },
            ));
        }
        for (scope, name, line, at) in edges {
            self.out.call(scope, &name, line, at);
        }
    }
}

impl<'t> Lookup<'_, '_, 't> {
    fn decl(&self, index: usize) -> &TypeDecl<'t> {
        &self.java.decls[index]
    }

    fn text(&self, node: Node<'_>) -> String {
        self.java.text(node)
    }

    /// The member types of a type (8.5): its own and those it inherits; `None` when a supertype is no
    /// type of the file, and when finding them leads back to the type itself. Found once for each type,
    /// however many inherit from it: a type whose answer a cycle cut short is in that cycle, so it has
    /// none from anywhere.
    fn members_of(&self, t: usize, seen: &[usize]) -> Option<Rc<Members>> {
        if let Some(known) = self.members.borrow().get(&t) {
            return known.clone();
        }
        let found = self.find_members(t, seen).map(Rc::new);
        self.members.borrow_mut().insert(t, found.clone());
        found
    }

    fn find_members(&self, t: usize, seen: &[usize]) -> Option<Members> {
        let decl = self.decl(t);
        let kind = decl.kind?;
        if seen.contains(&t) {
            return None;
        }
        let mut result = Members {
            types: HashMap::new(),
            builtin: HashSet::new(),
        };
        for m in body_members(decl.node) {
            let Some(&member) = self.java.types.get(&m.id()) else {
                continue;
            };
            let name = m
                .child_by_field_name("name")
                .map(|n| self.text(n))
                .unwrap_or_default();
            result.types.entry(name).or_default().push(member);
        }
        // A class that names no superclass extends the one its kind gives it; an interface has Object's public members.
        if superclass_of(decl.node).is_none()
            && let Some(given) = BUILTINS.inherited.get(kind)
        {
            result
                .builtin
                .extend(given.types.iter().chain(&given.fields).cloned());
        }
        let in_seen: Vec<usize> = seen.iter().copied().chain([t]).collect();
        for sup in supertypes_of(decl.node) {
            let found = match simple_type_name(Some(sup), self.java.src) {
                Some(name) => self.type_named(&name, decl.outer, &in_seen),
                None => Found::Unknown,
            };
            let Found::Decl(found) = found else {
                return None;
            };
            let inherited = self.members_of(found, &in_seen)?;
            for (n, ds) in &inherited.types {
                let known = result.types.entry(n.clone()).or_default();
                known.extend(ds);
                known.truncate(2);
            }
            result.builtin.extend(inherited.builtin.iter().cloned());
        }
        Some(result)
    }

    /// The type a simple name means where `from` is the innermost type around it (6.5.5.1, 6.4.1).
    fn type_named(&self, name: &str, from: Option<usize>, seen: &[usize]) -> Found {
        if self.hiding.contains(name) {
            return Found::Unknown;
        }
        let mut at = from;
        while let Some(t) = at {
            let Some(members) = self.members_of(t, seen) else {
                return Found::Unknown;
            };
            if members.builtin.contains(name) {
                return Found::Unknown;
            }
            if let Some(found) = members.types.get(name) {
                return if found.len() == 1 {
                    Found::Decl(found[0])
                } else {
                    Found::Unknown
                };
            }
            at = self.decl(t).outer;
        }
        if let Some(&top) = self.top_types.get(name) {
            return Found::Decl(top);
        }
        if self.imports.types.contains(name) || self.imports.statics.contains(name) {
            return Found::Unknown;
        }
        if JAVA_LANG_TYPES.contains(name) {
            Found::Builtin
        } else {
            Found::Unknown
        }
    }

    /// The methods a type declares by `name`, as nodes.
    fn declared_methods(&self, t: usize, name: &str) -> Vec<usize> {
        body_members(self.decl(t).node)
            .into_iter()
            .filter(|m| {
                INVOKED.contains(&m.kind())
                    && m.child_by_field_name("name")
                        .is_some_and(|n| self.text(n) == name)
            })
            .filter_map(|m| self.java.callables.get(&m.id()).copied())
            .collect()
    }

    /// The names of a record's components, each of which has an accessor of that name (8.10.3).
    fn components_of(&self, t: usize) -> HashSet<String> {
        let node = self.decl(t).node;
        named(node.child_by_field_name("parameters").unwrap_or(node))
            .into_iter()
            .filter(|p| p.kind() == "formal_parameter")
            .map(|p| {
                p.child_by_field_name("name")
                    .map(|n| self.text(n))
                    .unwrap_or_default()
            })
            .collect()
    }

    /// The method a simple method name calls (15.12.1).
    fn method_named(&self, name: &str, from: Option<usize>, this_only: bool) -> Mark {
        let mut at = from;
        while let Some(t) = at {
            let decl = self.decl(t);
            let Some(kind) = decl.kind else {
                return Mark::default();
            };
            if !supertypes_of(decl.node).is_empty() {
                return Mark::default();
            }
            let declared = self.declared_methods(t, name);
            if kind == "enum" && ENUM_IMPLICIT_METHODS.contains(&name) {
                return Mark::default();
            }
            if kind == "record"
                && declared.is_empty()
                && (self.components_of(t).contains(name) || RECORD_IMPLICIT_METHODS.contains(&name))
            {
                return Mark::default();
            }
            let given = BUILTINS
                .inherited
                .get(kind)
                .is_some_and(|g| g.methods.iter().any(|m| m == name));
            if !declared.is_empty() {
                return if declared.len() == 1 && !given {
                    Mark::target(declared[0])
                } else {
                    Mark::default()
                };
            }
            if given {
                return Mark::builtin(name);
            }
            at = if this_only { None } else { decl.outer };
        }
        Mark::default()
    }

    /// The mark of a found type: its symbol, or `java.lang`'s type by `name`.
    fn found_mark(found: Found, name: &str) -> Mark {
        match found {
            Found::Decl(t) => Mark::target(t),
            Found::Builtin => Mark::builtin(name),
            Found::Unknown => Mark::default(),
        }
    }

    fn mark_of(
        &self,
        call: Node<'t>,
        from: Option<usize>,
    ) -> Option<(Node<'t>, Option<String>, Mark)> {
        match call.kind() {
            "method_invocation" => {
                let name = call.child_by_field_name("name")?;
                let Some(object) = call.child_by_field_name("object") else {
                    return Some((name, None, self.method_named(&self.text(name), from, false)));
                };
                let object_text = self.text(object);
                let hint = Some(member_hint(&object_text));
                if object.kind() == "this" {
                    return Some((name, hint, self.method_named(&self.text(name), from, true)));
                }
                // `T.m()`: a simple name that is no variable is a type (6.5.2); java.lang's type is external.
                if object.kind() == "identifier"
                    && !self.variables.contains(&object_text)
                    && !self.imports.statics.contains(&object_text)
                    && !self.imports.static_on_demand
                    && matches!(self.type_named(&object_text, from, &[]), Found::Builtin)
                {
                    return Some((name, hint, Mark::builtin(&object_text)));
                }
                Some((name, hint, Mark::default()))
            }
            "explicit_constructor_invocation" => {
                let name = call.child_by_field_name("constructor")?;
                let class = from.filter(|&f| {
                    call.child_by_field_name("object").is_none() && self.decl(f).kind.is_some()
                });
                let Some(class) = class else {
                    return Some((name, None, Mark::default()));
                };
                let decl = self.decl(class);
                // `this(…)` invokes a constructor of the class itself, `super(…)` one of its superclass (8.8.7.1).
                if name.kind() == "this" {
                    return Some((name, None, Mark::target(decl.symbol)));
                }
                let Some(sup) = superclass_of(decl.node) else {
                    let mark = if decl.kind == Some("class") {
                        Mark::builtin(OBJECT)
                    } else {
                        Mark::default()
                    };
                    return Some((name, None, mark));
                };
                // The superclass is named in the scope around the class, not in its own body (6.3).
                let mark = match simple_type_name(Some(sup), self.java.src) {
                    Some(sup_name) => Self::found_mark(
                        self.found_symbol(self.type_named(&sup_name, decl.outer, &[])),
                        &sup_name,
                    ),
                    None => Mark::default(),
                };
                Some((name, None, mark))
            }
            _ => {
                // A class instance creation (15.9) calls the class or interface it names.
                let name = created_name(call)?;
                let unqualified = call.child(0).is_some_and(|c| c.kind() == "new");
                let written = call.child_by_field_name("type");
                let simple = written.is_some_and(|t| t.kind() != "scoped_type_identifier")
                    && simple_type_name(written, self.java.src).is_some();
                if !unqualified || !simple {
                    return Some((name, None, Mark::default()));
                }
                let text = self.text(name);
                let found = self.found_symbol(self.type_named(&text, from, &[]));
                Some((name, None, Self::found_mark(found, &text)))
            }
        }
    }

    /// A found type with its declaration's index read as its symbol, for a call's target.
    fn found_symbol(&self, found: Found) -> Found {
        match found {
            Found::Decl(t) => Found::Decl(self.decl(t).symbol),
            other => other,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Whether `new Q()` in a class that extends `base` is proven to make an object of the file's.
    fn makes_a_q_of_the_file(types: &str, base: &str) -> bool {
        let text = format!(
            "class A {{\n{types}\n  class Z implements {base} {{ void f() {{ new Q(); }} }}\n}}\nclass Q {{}}\n"
        );
        let found = extract_java("A.java", &text).expect("an extraction");
        let made = found.edges.iter().find(|e| e.dst_name == "Q");
        made.expect("an edge to Q").target.is_some()
    }

    #[test]
    fn interfaces_that_share_their_parents_level_by_level_are_looked_in_once() {
        // Two interfaces a level, each with the one below that joins the level above.
        let levels: String = (1..=60)
            .map(|i| {
                let above = i - 1;
                format!(
                    "interface L{i} extends T{above} {{}} interface R{i} extends T{above} {{}} interface T{i} extends L{i}, R{i} {{}}\n"
                )
            })
            .collect();
        assert!(makes_a_q_of_the_file(
            &format!("interface T0 {{}}\n{levels}"),
            "T60"
        ));
        // A member type that comes by two ways is not proven, as when there were two of them.
        let holds = format!("interface T0 {{ class Q {{}} }}\n{levels}");
        assert!(!makes_a_q_of_the_file(&holds, "T60"));
        assert!(makes_a_q_of_the_file(&holds, "T0"));
    }

    #[test]
    fn interfaces_that_extend_one_another_prove_no_member_type() {
        let cycle = "interface B extends C {} interface C extends B {} interface D extends B {}";
        for base in ["B", "C", "D"] {
            assert!(!makes_a_q_of_the_file(cycle, base), "{base}");
        }
    }
}
