//! Java, read through tree-sitter-java: its classes,
//! interfaces, enums, records and annotation interfaces, their fields, methods and constructors, the
//! lambdas in them, the calls each makes and the types each names; each rule names the section of the Java Language
//! Specification, Java SE 21, it reads.
pub mod builtins;
mod type_uses;

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::iter;
use std::rc::Rc;

use tree_sitter::Node;

use crate::collector::Collector;
use crate::contract::{
    ExternalLookup, ExtractedEdge, ExtractedSymbol, Extraction, JavaFacts, JavaName, JavaScope,
    JavaUse, TYPE_USE, labels,
};
use crate::js::trim;
use crate::kit::{member_hint, slash_file_row};
use crate::tree16::{
    self, COMMENT_TYPES, Source16, ancestors, callable_signature, descendants_of_type, doc_of_with,
    end_line, named, normalized_hash_with, signature_of, start, start_line,
};
use builtins::{BUILTINS, JAVA_LANG_TYPES};
use type_uses::{Named, Written, declared_in, kept, last_name, members_declared, type_use_at};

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

/// The declarations that make a field of a type (8.3, 9.3).
const FIELD_DECLARATIONS: &[&str] = &["field_declaration", "constant_declaration"];

/// The nodes an identifier child of which is no expression name (6.5.6.1): a part of a qualified name,
/// a label, a parameter with no type, a pattern's variable, a type parameter.
const NO_VALUE_HOLDERS: &[&str] = &[
    "scoped_identifier",
    "labeled_statement",
    "break_statement",
    "continue_statement",
    "inferred_parameters",
    "record_pattern_component",
    "type_pattern",
    "type_parameter",
    "receiver_parameter",
    "ERROR",
];

/// The edge of a field read (`reads_field`) and of a field written (`writes_field`), of a method named
/// as a value (`references`) and of a type a type declaration names above its own (`uses_type`, marked
/// as a heritage clause's).
const FIELD_READ: &str = "reads_field";
const FIELD_WRITE: &str = "writes_field";
const VALUE_REFERENCE: &str = "references";
/// The hint of a constructor's run that no call is written for: an enum constant's, or the `super()` a
/// constructor or a class leaves out. The build keeps one only where the language's tool answers it.
pub const IMPLICIT_RUN: &str = "<implicit>";
/// The hint of `Type::new`, a reference to a constructor of the type.
pub const CONSTRUCTOR_REFERENCE: &str = "<new>";

/// The extraction of a Java file, as `extractFile` gives it for the `java` module.
pub fn extract_java(rel_path: &str, text: &str) -> Result<Extraction, String> {
    let src = Source16::new(text);
    let mut parser = tree16::parser(&tree_sitter_java::LANGUAGE.into(), rel_path)?;
    let tree = tree16::parse(&mut parser, rel_path, &src, &[])?;
    let mut out = Collector::with_file(slash_file_row(rel_path, text));
    let root = tree.root_node();
    let mut java = Java {
        src: &src,
        out: &mut out,
        decls: Vec::new(),
        types: HashMap::new(),
        callables: HashMap::new(),
        fields: HashMap::new(),
        field_nodes: HashMap::new(),
        pending: Vec::new(),
        implicit_runs: Vec::new(),
        uses: Vec::new(),
        type_uses: Vec::new(),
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

/// The nodes that hold the statements a local class is declared among and in scope in (6.3).
const LOCAL_SCOPES: &[&str] = &["block", "constructor_body", "switch_block_statement_group"];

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

/// Who may use a declaration, by its modifiers (6.6.1).
fn access_of(decl: Node<'_>) -> JavaFacts {
    let public = Java::exported_decl(decl);
    JavaFacts {
        public: public.then_some(1),
        protected: (!public && has_modifier(decl, "protected")).then_some(1),
        private: has_modifier(decl, "private").then_some(1),
        ..Default::default()
    }
}

/// Whether a type declaration is a static member of a type (8.5.1, 9.5): one that says so, any but a
/// class, and any in an interface.
fn is_static_member(decl: Node<'_>) -> bool {
    let holder = decl.parent().map_or("", |p| p.kind());
    MEMBER_BODIES.contains(&holder)
        && (decl.kind() != "class_declaration"
            || PUBLIC_BODIES.contains(&holder)
            || has_modifier(decl, "static"))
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

/// The names a type is written by, in order, less its type arguments and annotations: `Outer` and
/// `Inner` in `Outer<A>.Inner`.
fn qualified_type_name(t: Node<'_>, src: &Source16) -> Option<Vec<String>> {
    match t.kind() {
        "type_identifier" => Some(vec![src.text(t)]),
        "generic_type" => qualified_type_name(named(t).first().copied()?, src),
        "annotated_type" => qualified_type_name(named(t).last().copied()?, src),
        "scoped_type_identifier" => {
            let mut names = Vec::new();
            for part in named(t) {
                match part.kind() {
                    "type_identifier" | "generic_type" | "scoped_type_identifier" => {
                        names.extend(qualified_type_name(part, src)?);
                    }
                    _ => {}
                }
            }
            (!names.is_empty()).then_some(names)
        }
        _ => None,
    }
}

/// The class a class declaration extends (8.1.4).
fn superclass_of(decl: Node<'_>) -> Option<Node<'_>> {
    decl.child_by_field_name("superclass")
        .and_then(|s| named(s).first().copied())
}

/// Whether a class writes a constructor.
fn writes_a_constructor(class: Node<'_>) -> bool {
    body_members(class)
        .iter()
        .any(|m| CONSTRUCTORS.contains(&m.kind()))
}

/// Whether a constructor writes the `this(…)` or `super(…)` it runs first (8.8.7).
fn writes_its_first_run(constructor: Node<'_>) -> bool {
    constructor.child_by_field_name("body").is_some_and(|body| {
        named(body)
            .iter()
            .any(|c| c.kind() == "explicit_constructor_invocation")
    })
}

/// The simple names an expression or a type before a `.` or a `::` is written by, `Outer` and `Inner`
/// in `Outer.Inner`, or the part of an annotation's name before its last `.`; None for any other
/// expression.
fn names_written(node: Node<'_>, src: &Source16) -> Option<Vec<String>> {
    match node.kind() {
        "identifier" => Some(vec![src.text(node)]),
        "field_access" => {
            let field = node.child_by_field_name("field")?;
            let mut names = names_written(node.child_by_field_name("object")?, src)?;
            names.push((field.kind() == "identifier").then(|| src.text(field))?);
            Some(names)
        }
        "scoped_identifier" => {
            let mut names = names_written(node.child_by_field_name("scope")?, src)?;
            names.push(src.text(node.child_by_field_name("name")?));
            Some(names)
        }
        _ => qualified_type_name(node, src),
    }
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

/// What a file's imports name (7.5), and the package it is in (7.4).
struct Imports {
    types: HashSet<String>,
    /// The canonical name of each type a single-type import names, by its simple name.
    canonical: HashMap<String, String>,
    /// The packages, and the types with member types, imported on demand.
    on_demand: Vec<String>,
    /// The file's own package, '' for the unnamed one; None when a syntax error may hide it.
    package: Option<String>,
    statics: HashSet<String>,
    /// The canonical name of the type each single static import names a member of, by the member's
    /// name; None for a name two of them import from two types (7.5.3).
    static_types: HashMap<String, Option<String>>,
    /// The canonical name of each type whose static members are imported on demand (7.5.4).
    static_on_demand: Vec<String>,
}

fn imports_of(root: Node<'_>, src: &Source16) -> Imports {
    let mut out = Imports {
        types: HashSet::new(),
        canonical: HashMap::new(),
        on_demand: Vec::new(),
        package: (!root.has_error()).then(String::new),
        statics: HashSet::new(),
        static_types: HashMap::new(),
        static_on_demand: Vec::new(),
    };
    // A qualified name as written, less the blanks and comments it may hold.
    let written = |n: Node<'_>| {
        let mut parts: Vec<String> = descendants_of_type(n, &["identifier"])
            .into_iter()
            .map(|part| src.text(part))
            .collect();
        if n.kind() == "identifier" {
            parts = vec![src.text(n)];
        }
        parts.join(".")
    };
    for imp in named(root) {
        if imp.kind() == "package_declaration" {
            let name = named(imp)
                .into_iter()
                .find(|c| c.kind() == "scoped_identifier" || c.kind() == "identifier");
            out.package = name.map(written).or(out.package);
        }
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
            let holders = if is_static {
                &mut out.static_on_demand
            } else {
                &mut out.on_demand
            };
            holders.extend(path.map(written));
        } else if let Some(last) = last.filter(|l| !l.is_empty()) {
            if is_static {
                let member = path.map(written).unwrap_or_default();
                let holder = member.rsplit_once('.').map(|(t, _)| t.to_string());
                out.static_types
                    .entry(last.clone())
                    .and_modify(|known| {
                        if *known != holder {
                            *known = None;
                        }
                    })
                    .or_insert(holder);
                out.statics.insert(last)
            } else {
                out.canonical
                    .extend(path.map(|p| (last.clone(), written(p))));
                out.types.insert(last)
            };
        }
    }
    out
}

/// The canonical name of the type `name` that a type or a package, '' for the unnamed one, holds (6.7).
fn canonical_name(holder: &str, name: &str) -> String {
    match holder {
        "" => name.to_string(),
        holder => format!("{holder}.{name}"),
    }
}

/// The names of the types a file with a syntax error may declare at its top level, wherever the parser
/// put them: each word after one that starts a type declaration (8.1, 8.9, 8.10, 9.1, 9.6).
fn types_the_text_names(text: &str) -> HashSet<&str> {
    let words: Vec<&str> = text
        .split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))
        .filter(|word| !word.is_empty())
        .collect();
    words
        .windows(2)
        .filter(|pair| ["class", "enum", "record", "interface"].contains(&pair[0]))
        .map(|pair| pair[1])
        .collect()
}

/// Whether a node that declares a variable declares a field: a field's declarator or an enum constant.
fn declares_field(holder: Node<'_>) -> bool {
    holder.kind() == "enum_constant"
        || holder
            .parent()
            .is_some_and(|p| FIELD_DECLARATIONS.contains(&p.kind()))
}

/// Whether a name or a member access is written, in parentheses or not: the left of an assignment, a
/// compound one among them (15.26), and what `++` or `--` steps (15.14.2, 15.15.1). An element written
/// into an array reads the array.
fn is_written(node: Node<'_>) -> bool {
    let mut at = node;
    while let Some(p) = at.parent() {
        match p.kind() {
            "parenthesized_expression" => at = p,
            "update_expression" => return true,
            "assignment_expression" => {
                return p.child_by_field_name("left").map(|l| l.id()) == Some(at.id());
            }
            _ => return false,
        }
    }
    false
}

/// What a name or a member access does to the field it may name.
fn field_kind(node: Node<'_>) -> &'static str {
    if is_written(node) {
        FIELD_WRITE
    } else {
        FIELD_READ
    }
}

/// Whether an identifier is an expression name (6.5.6.1), whose value is read or written: no name a
/// declaration, an invocation, a member access or an annotation's element gives.
fn is_expression_name(node: Node<'_>) -> bool {
    let Some(parent) = node.parent() else {
        return false;
    };
    let is = |field: &str| parent.child_by_field_name(field).map(|c| c.id()) == Some(node.id());
    if is("name") || is("field") || is("key") {
        return false;
    }
    match parent.kind() {
        "lambda_expression" => !is("parameters"),
        // `x::m` reads `x`; the method's name after `::` is no expression.
        "method_reference" => parent.child(0).map(|c| c.id()) == Some(node.id()),
        kind => !NO_VALUE_HOLDERS.contains(&kind),
    }
}

/// Every name a variable is declared by anywhere in `root`; without `fields`, every one but the
/// fields: the parameters, locals and pattern variables, each of which shadows a field in its scope (6.4.1).
fn variables_of(root: Node<'_>, src: &Source16, fields: bool) -> HashSet<String> {
    let mut names = HashSet::new();
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        if VARIABLE_HOLDERS.contains(&n.kind()) {
            if let Some(name) = n
                .child_by_field_name("name")
                .filter(|_| fields || !declares_field(n))
            {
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

/// The class instance creation whose anonymous class `body` is (15.9.5), and the type it names, when it
/// is written with no object before its `new`, whose member type it would name.
fn created_by(body: Node<'_>) -> Option<Node<'_>> {
    let creation = body
        .parent()
        .filter(|p| p.kind() == "object_creation_expression")?;
    creation.child(0).filter(|first| first.kind() == "new")?;
    creation.child_by_field_name("type")
}

/// Whether a type is the body of an enum constant, a class below the enum around it (8.9.1), from which
/// it inherits: what that enum has is found in the enum itself, the next type around.
fn is_enum_constants_body(body: Node<'_>) -> bool {
    body.parent().is_some_and(|p| p.kind() == "enum_constant")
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
    /// How the file names what a type of another file may declare, when no symbol of its own is proven.
    elsewhere: Option<Elsewhere>,
}

impl Mark {
    fn builtin(name: &str) -> Self {
        Self {
            external: Some(ExternalLookup::builtin(name)),
            ..Self::default()
        }
    }
    fn target(symbol: usize) -> Self {
        Self {
            target: Some(symbol),
            ..Self::default()
        }
    }
    /// The mark, with what `find` gives when it names no symbol of the file.
    fn or_elsewhere(self, find: impl FnOnce() -> Option<Elsewhere>) -> Self {
        let elsewhere = if self.target.is_none() { find() } else { None };
        Self { elsewhere, ..self }
    }
}

/// A field a type declares: its symbol, whether it is a constant, `static final` (8.3.1.1, 8.9.3, 9.3),
/// and whether it is `static`, as every constant is.
#[derive(Clone, Copy)]
struct Field {
    symbol: usize,
    constant: bool,
    is_static: bool,
}

/// A read, or a field's write: the edge's kind, the node that names what is read, the receiver as
/// written, and the symbol of the file the rules prove it reaches; without one, how the file names the type of another
/// file that may declare it, which a method reference alone may lack too.
struct ValueUse<'t> {
    kind: &'static str,
    /// Whether the target is a field that is no constant or is written, which each line that does so
    /// has an edge to.
    by_line: bool,
    name: Node<'t>,
    hint: Option<String>,
    target: Option<usize>,
    elsewhere: Option<Elsewhere>,
}

/// The canonical names the first name written may have, and how the file names the type by it.
type Elsewhere = (Vec<String>, JavaUse);

struct Java<'a, 't> {
    src: &'a Source16,
    out: &'a mut Collector,
    /// Every type declaration and anonymous class body, in the order visited.
    decls: Vec<TypeDecl<'t>>,
    /// The type declarations of the file, by node id, as indices into `decls`.
    types: HashMap<usize, usize>,
    callables: HashMap<usize, usize>,
    /// The fields each type declares, an anonymous class among them, by its index into `decls` and
    /// their name.
    fields: HashMap<usize, HashMap<String, Vec<Field>>>,
    /// The declaration of each of those fields, by its symbol.
    field_nodes: HashMap<usize, Node<'t>>,
    /// The calls, each with the node it belongs to and the innermost type around it.
    pending: Vec<(Node<'t>, usize, Option<usize>)>,
    /// The runs of a constructor that no call is written for.
    implicit_runs: Vec<ExtractedEdge>,
    /// The names read as values, the member accesses and the method references, each as a call is.
    uses: Vec<(Node<'t>, usize, Option<usize>)>,
    /// The uses of a type, each as a call is.
    type_uses: Vec<(Written<'t>, usize, Option<usize>)>,
}

/// The lookups of the second pass, over what the first found.
struct Lookup<'j, 'a, 't> {
    java: &'j Java<'a, 't>,
    imports: Imports,
    variables: HashSet<String>,
    /// The variables that are no fields, by the member of a type they are declared in.
    locals: RefCell<HashMap<usize, Rc<HashSet<String>>>>,
    hiding: HashSet<String>,
    top_types: HashMap<String, usize>,
    /// The member types each type of the file itself declares.
    declared: type_uses::Members,
    /// The place in `JavaFacts::anonymous` of each anonymous class that a creation writes.
    anonymous: HashMap<usize, usize>,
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
        let signature = if kind == labels::METHOD {
            callable_signature(node, self.src, COMMENT_TYPES)
        } else {
            signature_of(node, self.src, COMMENT_TYPES)
        };
        let symbol = ExtractedSymbol {
            kind: kind.to_string(),
            qualified_name: name.to_string(),
            signature,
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

    /// A field, enum constant or record component: a field node held by its type, or, in an anonymous
    /// class, `around`, by the node around it.
    fn field_of(
        &mut self,
        name: &str,
        node: Node<'t>,
        owner_type: Option<Node<'_>>,
        (container, around): (usize, Option<usize>),
        exported: bool,
        (constant, is_static): (bool, bool),
    ) {
        let holder = owner_type
            .and_then(|t| self.types.get(&t.id()))
            .map(|&i| (i, self.decls[i].name.clone(), self.decls[i].symbol));
        let (index, symbol) = match holder {
            Some((index, holder, symbol)) => {
                let field = self.symbol_of(
                    labels::FIELD,
                    &format!("{holder}.{name}"),
                    node,
                    symbol,
                    exported,
                    None,
                );
                self.field_nodes.insert(field, node);
                (Some(index), field)
            }
            None => {
                let field = self.symbol_of(
                    labels::FIELD,
                    name,
                    node,
                    container,
                    exported,
                    Some("member"),
                );
                let anonymous = |&t: &usize| self.decls[t].kind.is_none();
                (
                    around.filter(|t| owner_type.is_none() && anonymous(t)),
                    field,
                )
            }
        };
        if let Some(index) = index {
            let named = self.fields.entry(index).or_default();
            named.entry(name.to_string()).or_default().push(Field {
                symbol,
                constant,
                is_static,
            });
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
                // A class with no constructor has one that runs its superclass's (8.8.9).
                if decl_kind == "class" && !writes_a_constructor(node) {
                    self.runs_its_superclass(node, node, symbol);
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
                            self.field_of(
                                &name,
                                c,
                                Some(node),
                                (symbol, None),
                                false,
                                (false, false),
                            );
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
                    if let Place::Member(class) = place
                        && !writes_its_first_run(node)
                    {
                        self.runs_its_superclass(class, node, symbol);
                    }
                }
                self.callables.insert(node.id(), symbol);
                (inner, inner_container, inner_owner) = (symbol, symbol, symbol);
            }
        } else if FIELD_DECLARATIONS.contains(&node.kind()) {
            // Each variable declarator is one field (8.3, 9.3), over the whole declaration.
            let place = place_of(node);
            let owner_type = match place {
                Place::Member(t) => Some(Some(t)),
                Place::Anonymous => Some(None),
                _ => None,
            };
            if let Some(owner_type) = owner_type {
                let exported = Self::exported_decl(node);
                // Every field of an interface is implicitly static and final (9.3).
                let of_interface = node.kind() == "constant_declaration";
                let is_static = of_interface || has_modifier(node, "static");
                let constant = of_interface || is_static && has_modifier(node, "final");
                for d in named(node) {
                    if d.kind() != "variable_declarator" {
                        continue;
                    }
                    if let Some(name) = d
                        .child_by_field_name("name")
                        .map(|n| self.text(n))
                        .filter(|n| !n.is_empty())
                    {
                        self.field_of(
                            &name,
                            node,
                            owner_type,
                            (container, type_decl),
                            exported,
                            (constant, is_static),
                        );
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
                self.field_of(
                    &name,
                    node,
                    Some(enum_decl),
                    (container, None),
                    true,
                    (true, true),
                );
                // It is made by a constructor of its enum (8.9.1).
                if let Some(own) = enum_decl
                    .child_by_field_name("name")
                    .filter(|_| writes_a_constructor(enum_decl))
                {
                    self.implicit_run(self.text(own), node, scope);
                }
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
        } else if matches!(node.kind(), "field_access" | "method_reference")
            || (node.kind() == "identifier" && is_expression_name(node))
        {
            self.uses.push((node, scope, type_decl));
        }
        if let Some(written) = type_use_at(node) {
            self.type_uses.push((written, scope, type_decl));
        }
        // What a type declaration writes before its body, such as its annotations, is in the scope
        // around the type, not in the type's own (6.3).
        let body = type_declaration(node.kind())
            .and_then(|_| node.child_by_field_name("body"))
            .map(|b| b.id());
        for c in named(node) {
            let around = body.is_some_and(|b| b != c.id());
            let in_type = if around { type_decl } else { inner_type };
            self.visit(c, inner, inner_container, inner_owner, in_type);
        }
    }

    /// Keeps that `decl`, the class `class` or a constructor of it, runs a constructor of the
    /// superclass that `class` names, with no `super(…)` written (8.8.7, 8.8.9).
    fn runs_its_superclass(&mut self, class: Node<'t>, decl: Node<'t>, symbol: usize) {
        let name = superclass_of(class).and_then(|s| qualified_type_name(s, self.src));
        if let Some(name) = name.and_then(|mut names| names.pop()) {
            self.implicit_run(name, decl, symbol);
        }
    }

    /// Keeps that the declaration `decl`, in `symbol`, runs a constructor of the class named `class`
    /// that no call is written for: which one, the language's tool alone says, asked by the
    /// declaration's start.
    fn implicit_run(&mut self, class: String, decl: Node<'t>, symbol: usize) {
        self.implicit_runs.push(ExtractedEdge {
            src: symbol,
            kind: VALUE_REFERENCE.to_string(),
            dst_name: class,
            line: start_line(decl.child_by_field_name("name").unwrap_or(decl)),
            hint: Some(IMPLICIT_RUN.to_string()),
            bound: Some("value".to_string()),
            pos: Some(start(decl)),
            ..Default::default()
        });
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
        let anonymous = self.decls.iter().enumerate();
        let lookup = Lookup {
            java: self,
            imports: imports_of(root, self.src),
            variables: variables_of(root, self.src, true),
            locals: RefCell::default(),
            hiding,
            top_types,
            declared: members_declared(self),
            anonymous: anonymous
                .filter(|(_, t)| t.kind.is_none() && !is_enum_constants_body(t.node))
                .enumerate()
                .map(|(place, (index, _))| (index, place))
                .collect(),
            members: RefCell::default(),
        };
        let mut edges = Vec::new();
        for &(call, scope, type_decl) in &self.pending {
            let Some((name, hint, mark)) = lookup.mark_of(call, type_decl) else {
                continue;
            };
            let (key, java) = mark.elsewhere.unzip();
            edges.push(ExtractedEdge {
                src: scope,
                kind: "calls".to_string(),
                dst_name: self.text(name),
                line: start_line(name),
                hint,
                bound: Some("value".to_string()),
                call: Some(1),
                pos: Some(start(name)),
                external: mark.external,
                target: mark.target,
                key,
                java: java.map(Box::new),
                ..Default::default()
            });
        }
        // One edge for each symbol and what it reads, however often it reads it; of a field that is no
        // constant and of a write, one for each line.
        let mut read = HashSet::new();
        let mut reads = Vec::new();
        for &(node, scope, type_decl) in &self.uses {
            let Some(found) = lookup.value_of(node, type_decl) else {
                continue;
            };
            let pos = start(found.name);
            let (key, java) = if found.kind != VALUE_REFERENCE {
                kept(found.target, found.elsewhere)
            } else {
                let (key, java) = found.elsewhere.unzip();
                (key, java.map(Box::new))
            };
            // A reference no rule proves is a use of its own, by where it is written.
            let once = found.target.ok_or(pos);
            let line = found.by_line.then(|| start_line(found.name));
            if read.insert((scope, found.kind, once, line)) {
                reads.push(ExtractedEdge {
                    src: scope,
                    kind: found.kind.to_string(),
                    dst_name: self.text(found.name),
                    line: start_line(found.name),
                    hint: found.hint,
                    bound: found.target.is_none().then(|| "value".to_string()),
                    pos: Some(pos),
                    target: found.target,
                    key,
                    java,
                    ..Default::default()
                });
            }
        }
        // A type a symbol names both ways has the heritage clause's edge.
        let above = lookup.types_above();
        let named = lookup.type_uses();
        let facts = lookup.facts(root);
        for edge in edges.into_iter().chain(reads).chain(above).chain(named) {
            self.out.push_edge(edge);
        }
        for edge in std::mem::take(&mut self.implicit_runs) {
            self.out.push_edge(edge);
        }
        for (symbol, facts) in facts {
            self.out.symbol_mut(symbol).java = Some(Box::new(facts));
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
        let own = self.declared.get(&t);
        result.types.extend(own.cloned().unwrap_or_default());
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
            let hidden = |n: &String| own.is_some_and(|own| own.contains_key(n));
            for (n, ds) in inherited.types.iter().filter(|(n, _)| !hidden(n)) {
                // A private one is not inherited.
                let passed = |d: &&usize| !has_modifier(self.decl(**d).node, "private");
                let passed: Vec<usize> = ds.iter().filter(passed).copied().collect();
                if !passed.is_empty() {
                    let known = result.types.entry(n.clone()).or_default();
                    known.extend(passed);
                    known.truncate(2);
                }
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
        self.type_not_hidden(name, from, seen)
    }

    /// The type `new X()` creates by the simple name `name` (15.9.1): of the declarations whose scope
    /// `call` is in, the nearest one's (6.3, 6.4.1), a local class among them.
    fn type_created(&self, name: &str, call: Node<'t>, from: Option<usize>) -> Found {
        if !self.hiding.contains(name) {
            return self.type_not_hidden(name, from, &[]);
        }
        let is_named = |n: &Node<'_>| {
            let own = n.child_by_field_name("name");
            own.is_some_and(|own| self.text(own) == name)
        };
        let mut inner = call;
        for at in ancestors(call) {
            if LOCAL_SCOPES.contains(&at.kind()) {
                if at.has_error() {
                    return Found::Unknown;
                }
                // The scope of a local class is its own declaration and the rest of its block (6.3).
                let local = named(at).into_iter().find(|n| {
                    type_declaration(n.kind()).is_some() && is_named(n) && start(*n) <= start(inner)
                });
                if let Some(t) = local.and_then(|n| self.java.types.get(&n.id())) {
                    return Found::Decl(*t);
                }
            } else if let Some(&t) = self.java.types.get(&at.id())
                && at.child_by_field_name("body") == Some(inner)
            {
                if let Some(found) = self.member_type(t, name, &[]) {
                    return found;
                }
            } else if at.kind() == "class_body"
                && at
                    .parent()
                    .is_some_and(|p| ANONYMOUS_HOLDERS.contains(&p.kind()))
            {
                // What an anonymous class does not declare it may inherit.
                let own = named(at)
                    .into_iter()
                    .find(|n| type_declaration(n.kind()).is_some() && is_named(n));
                return own
                    .and_then(|n| self.java.types.get(&n.id()))
                    .map_or(Found::Unknown, |t| Found::Decl(*t));
            }
            let parameters = at.child_by_field_name("type_parameters");
            let is_parameter = |p: Node<'_>| {
                let own = named(p).into_iter();
                own.filter(|c| matches!(c.kind(), "type_identifier" | "identifier"))
                    .any(|c| self.text(c) == name)
            };
            if parameters.is_some_and(|all| named(all).into_iter().any(is_parameter)) {
                return Found::Unknown;
            }
            inner = at;
        }
        self.type_not_hidden(name, from, &[])
    }

    /// The member type `name` of the type `t`, or that it is not known; None when the type has none. One
    /// the type itself declares hides any it inherits (8.5, 9.5), so it is the one whatever is above the
    /// type.
    fn member_type(&self, t: usize, name: &str, seen: &[usize]) -> Option<Found> {
        match declared_in(&self.declared, t, name) {
            [] => {}
            [one] => return Some(Found::Decl(*one)),
            _ => return Some(Found::Unknown),
        }
        let Some(members) = self.members_of(t, seen) else {
            return Some(Found::Unknown);
        };
        if members.builtin.contains(name) {
            return Some(Found::Unknown);
        }
        members.types.get(name).map(|found| match found[..] {
            [one] => Found::Decl(one),
            _ => Found::Unknown,
        })
    }

    /// `type_named` for a name no local class or type parameter in scope has.
    fn type_not_hidden(&self, name: &str, from: Option<usize>, seen: &[usize]) -> Found {
        let mut around = iter::successors(from, |&t| self.decl(t).outer);
        if let Some(found) = around.find_map(|t| self.member_type(t, name, seen)) {
            return found;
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

    /// The type each type of the file extends or implements (8.1.4, 8.1.5, 9.1.3), once for each: one
    /// of the file by its row, any other by how the file names it.
    fn types_above(&self) -> Vec<ExtractedEdge> {
        let mut out = Vec::new();
        for decl in self.java.decls.iter().filter(|d| d.kind.is_some()) {
            let mut seen = HashSet::new();
            for sup in supertypes_of(decl.node) {
                let Some(name) = qualified_type_name(sup, self.java.src) else {
                    continue;
                };
                let written = name.join(".");
                if !seen.insert(written.clone()) {
                    continue;
                }
                let (target, elsewhere) = match self.type_above(&name, decl.outer) {
                    Some(Named::Decl(t)) => (Some(t), None),
                    Some(Named::Elsewhere(elsewhere)) => (None, Some(elsewhere)),
                    None => (None, None),
                };
                let (key, java) = kept(target, elsewhere);
                out.push(ExtractedEdge {
                    src: decl.symbol,
                    kind: TYPE_USE.to_string(),
                    dst_name: name.last().cloned().unwrap_or_default(),
                    line: start_line(sup),
                    key,
                    java,
                    pos: Some(start(target.map_or_else(|| last_name(sup), |_| sup))),
                    target: target.map(|t| self.decl(t).symbol),
                    heritage: Some(1),
                    ..Default::default()
                });
            }
        }
        out
    }

    /// The type of the file a type name written by its parts means, `Outer.Inner` among them (6.5.5).
    fn type_of_file(&self, name: &[String], from: Option<usize>) -> Option<usize> {
        let (first, members) = name.split_first()?;
        let Found::Decl(mut at) = self.type_named(first, from, &[]) else {
            return None;
        };
        for member in members {
            let Found::Decl(found) = self.member_type(at, member, &[])? else {
                return None;
            };
            at = found;
        }
        Some(at)
    }

    /// The type a supertype written by its parts means where `from` is the innermost type around it.
    fn type_above(&self, name: &[String], from: Option<usize>) -> Option<Named> {
        match self.type_of_file(name, from) {
            Some(t) => Some(Named::Decl(t)),
            None => self.type_used(name, JavaName::Type, from),
        }
    }

    /// How the file names the type of another file that `name`, by its parts, means, once no type
    /// around it but those `within` may have a member of the first: a type in scope, or,
    /// when none has the first name, a type of the package the names before it name (6.5.2, 6.5.4).
    fn elsewhere(
        &self,
        name: &[String],
        is: JavaName,
        within: Vec<JavaScope>,
    ) -> Option<Elsewhere> {
        let (first, members) = name.split_first()?;
        let (mut roots, imported) = self.roots_of(first)?;
        // Every file imports java.lang on demand (7.3): a type of it leaves one of another on-demand
        // import ambiguous, and is in scope where a package of the name would be meant.
        let in_java_lang = !imported && JAVA_LANG_TYPES.contains(first.as_str());
        if in_java_lang {
            roots.truncate(1);
        }
        let used = JavaUse {
            name: first.clone(),
            is,
            members: members.to_vec(),
            package: (!imported && !in_java_lang && !members.is_empty()).then_some(1),
            java_lang: in_java_lang.then_some(1),
            within,
        };
        Some((roots, used))
    }

    /// Whether a type's declaration has a syntax error, so that it may have what it does not show.
    fn is_broken(&self, t: usize) -> bool {
        self.decl(t).node.has_error()
    }

    /// The canonical names a type that no type around it holds may have under the simple name `name`,
    /// in the order they are looked up (6.4.1), and whether an import of that one type gives it,
    /// a static one among them (7.5.3). None when the file declares the name itself, two static imports
    /// may give it, or the file's package is not known.
    fn roots_of(&self, name: &str) -> Option<(Vec<String>, bool)> {
        if self.hiding.contains(name) || self.top_types.contains_key(name) {
            return None;
        }
        if let Some(imported) = self.imports.canonical.get(name) {
            return Some((vec![imported.clone()], true));
        }
        // One of this name that its type does not declare is a field or a method: the resolver finds no
        // type there, and goes no further.
        if let Some(holder) = self.imports.static_types.get(name) {
            return Some((vec![canonical_name(holder.as_ref()?, name)], true));
        }
        let roots = iter::once(self.imports.package.as_ref()?)
            .chain(&self.imports.on_demand)
            .chain(&self.imports.static_on_demand)
            .map(|holder| canonical_name(holder, name))
            .collect();
        Some((roots, false))
    }

    /// The types around `from`, itself included, that have a supertype, which may give them a member
    /// named `name`, out to the first that `holds` says declares it, or to the outermost. None when
    /// `holds` does not know, when a syntax error may hide a member, and when the kind of one of them
    /// gives it a member of the name that `is` says would be nearer.
    fn scopes(
        &self,
        name: &str,
        is: JavaName,
        from: Option<usize>,
        mut holds: impl FnMut(usize) -> Option<bool>,
    ) -> Option<Vec<JavaScope>> {
        let mut out = Vec::new();
        for t in iter::successors(from, |&t| self.decl(t).outer) {
            if holds(t)? {
                break;
            }
            let decl = self.decl(t);
            if self.is_broken(t) {
                return None;
            }
            if is_enum_constants_body(decl.node) {
                continue;
            }
            // An anonymous class has what every class has (15.9.5).
            let given = BUILTINS.inherited.get(decl.kind.unwrap_or("class"));
            if given.is_some_and(|given| given.has(name, is)) {
                return None;
            }
            if decl.kind.is_none() {
                let anonymous = *self.anonymous.get(&t)?;
                out.push(JavaScope::Anonymous { anonymous });
            } else if !supertypes_of(decl.node).is_empty() {
                out.push(JavaScope::Type(decl.symbol));
            }
        }
        Some(out)
    }

    /// How the file names the type that `written`, what is before a `.` or a `::`, means where `from`
    /// is the innermost type around it, one of the file among them: its first name is no variable's of
    /// the file (6.4.2, 6.5.2).
    fn type_elsewhere(&self, written: Node<'_>, from: Option<usize>) -> Option<Elsewhere> {
        let names = names_written(written, self.java.src)?;
        if self.may_be_variable(names.first()?) {
            return None;
        }
        match self.type_used(&names, JavaName::Value, from)? {
            Named::Elsewhere(elsewhere) => Some(elsewhere),
            Named::Decl(_) => None,
        }
    }

    /// `type_elsewhere` for a call or a method reference, which the rules prove on a type of another
    /// file alone.
    fn holder_elsewhere(&self, written: Node<'_>, from: Option<usize>) -> Option<Elsewhere> {
        let names = names_written(written, self.java.src)?;
        let first = names.first()?;
        let is_of_file = self.top_types.contains_key(first)
            || iter::successors(from, |&t| self.decl(t).outer)
                .any(|t| self.declared.get(&t).is_some_and(|d| d.contains_key(first)));
        (!is_of_file).then(|| self.type_elsewhere(written, from))?
    }

    /// How the file names the type of another file that a class instance creation writes, `written`,
    /// where `from` is the innermost type around it (15.9.1, 6.5.5).
    fn created_elsewhere(&self, written: Node<'_>, from: Option<usize>) -> Option<Elsewhere> {
        let names = qualified_type_name(written, self.java.src)?;
        match self.type_used(&names, JavaName::Type, from)? {
            Named::Elsewhere(elsewhere) => Some(elsewhere),
            Named::Decl(_) => None,
        }
    }

    /// How the file names the type a single static import takes the method called by its simple name
    /// `name` from (7.5.3): no type around the call has a method of the name (15.12.1). It shadows
    /// what an on-demand static import gives (6.4.1).
    fn method_elsewhere(&self, name: &str, from: Option<usize>) -> Option<Elsewhere> {
        let holder = self.imports.static_types.get(name)?.clone()?;
        let within = self.scopes(name, JavaName::Method, from, |t| {
            let declared = self.methods_by_name(t, name);
            let has = match self.decl(t).kind {
                Some(_) => self.method_in(t, name, &declared).is_some(),
                None => !declared.is_empty(),
            };
            (!has).then_some(false)
        })?;
        let used = JavaUse {
            name: name.to_string(),
            is: JavaName::Method,
            within,
            ..Default::default()
        };
        Some((vec![holder], used))
    }

    /// How the file names the field that `node`, a simple expression name, may mean where `from` is
    /// the innermost type around it (6.4.1, 6.5.6.1): one a type around it inherits, else that of the
    /// nearest type around that declares one, else one a static import gives (7.5.3, 7.5.4). None when
    /// no variable that is no field is proven not to have the name, and when nothing could give one.
    fn field_elsewhere(&self, node: Node<'_>, from: Option<usize>) -> Option<Elsewhere> {
        let name = self.text(node);
        let mut holder = None;
        let within = self.scopes(&name, JavaName::Constant, from, |t| {
            if !self.declares_a_field(t, &name) {
                return Some(false);
            }
            self.field_at(t, &name)?;
            holder = Some(t);
            Some(true)
        })?;
        let outermost = iter::successors(from, |&t| self.decl(t).outer).last();
        if (holder.or(outermost)).is_some_and(|t| self.shadowed_in(t, node, &name)) {
            return None;
        }
        let names = match holder {
            Some(t) => vec![self.canonical_name_of(t)?],
            None => match self.imports.static_types.get(&name) {
                Some(single) => vec![single.clone()?],
                None => Vec::new(),
            },
        };
        let nothing_gives = names.is_empty() && within.is_empty();
        if nothing_gives && self.imports.static_on_demand.is_empty() {
            return None;
        }
        let used = JavaUse {
            name,
            is: JavaName::Constant,
            within,
            ..Default::default()
        };
        Some((names, used))
    }

    /// Whether a type itself declares a field by the name.
    fn declares_a_field(&self, t: usize, name: &str) -> bool {
        let fields = self.java.fields.get(&t);
        fields.is_some_and(|f| f.contains_key(name))
    }

    /// How the file names the field that `this.name`, or `super.name`, in the type `t` may mean, one
    /// that `t` inherits (15.11.1, 15.11.2): None when `t` has nothing above it that may pass one on.
    fn inherited_field(&self, t: usize, name: &str) -> Option<Elsewhere> {
        let within = self.scopes(name, JavaName::Constant, Some(t), |at| Some(at != t))?;
        let used = JavaUse {
            name: name.to_string(),
            is: JavaName::Constant,
            within,
            ..Default::default()
        };
        (!used.within.is_empty()).then(|| (Vec::new(), used))
    }

    /// The type whose object `object`, what is before a `.`, is, where `from` is the innermost type
    /// around it: that one for `this`, and the type `T` around it for `T.this` (15.8.3, 15.8.4).
    fn type_of_this(&self, object: Node<'_>, from: Option<usize>) -> Option<usize> {
        if object.kind() == "this" {
            return from;
        }
        let is_this = |n: Node<'_>| n.kind() == "this";
        if object.kind() != "field_access"
            || !object.child_by_field_name("field").is_some_and(is_this)
        {
            return None;
        }
        let name = names_written(object.child_by_field_name("object")?, self.java.src)?;
        self.type_around(&name, from)
    }

    /// The type around `from`, itself included, that `name` before a `.this` names (15.8.4), when it is
    /// written by its simple name.
    fn type_around(&self, name: &[String], from: Option<usize>) -> Option<usize> {
        let [name] = name else {
            return None;
        };
        iter::successors(from, |&t| self.decl(t).outer).find(|&t| {
            let decl = self.decl(t);
            decl.kind.is_some() && decl.name.rsplit('.').next() == Some(name.as_str())
        })
    }

    /// Whether a name before a `.` or a `::` is that of a type the file declares or imports. A field a
    /// type around it inherits could have the name too, and is not looked for.
    fn is_types_name(&self, node: Node<'_>) -> bool {
        let name = self.text(node);
        let qualifies = node.parent().is_some_and(|p| {
            p.kind() == "method_reference" || p.child_by_field_name("object") == Some(node)
        });
        qualifies
            && !self.variables.contains(&name)
            && (self.top_types.contains_key(&name)
                || self.imports.types.contains(&name)
                || JAVA_LANG_TYPES.contains(name.as_str()))
    }

    /// Whether a simple expression name may be a field that the language's tool finds though
    /// `field_elsewhere` does not: no variable that is no field has it in the same member of the
    /// outermost type around, no type around declares it twice, and it is a
    /// `case` label, whose name the selector's type may give (14.11.1), or something may give it: a type
    /// around that has a supertype, or a static import.
    fn may_be_a_field(&self, node: Node<'_>, from: Option<usize>) -> bool {
        let name = self.text(node);
        if node.parent().is_some_and(|p| p.kind() == "switch_label") {
            return true;
        }
        let around = || iter::successors(from, |&t| self.decl(t).outer);
        let has_supertype = |t| {
            let decl = self.decl(t);
            decl.kind.is_none() || !supertypes_of(decl.node).is_empty()
        };
        let declared = around().find(|&t| self.declares_a_field(t, &name));
        (!self.imports.static_on_demand.is_empty()
            || self.imports.statics.contains(&name)
            || around().any(has_supertype))
            && declared.is_none_or(|t| self.field_at(t, &name).is_some())
            && !around()
                .last()
                .is_some_and(|t| self.shadowed_in(t, node, &name))
    }

    /// What the file says of its symbols to names in other files: its package, whether each type is
    /// public and the types above it, and the members its type's name and their own prove.
    fn facts(&self, root: Node<'_>) -> Vec<(usize, JavaFacts)> {
        let mut file = JavaFacts {
            package: self.imports.package.clone(),
            ..Default::default()
        };
        if root.has_error() {
            let text = self.text(root);
            let named = types_the_text_names(&text).into_iter();
            let unsure = named.filter(|name| !self.top_types.contains_key(*name));
            file.unsure = unsure.map(str::to_string).collect();
            file.unsure.sort();
        }
        file.static_imports = self.imports.static_on_demand.clone();
        let mut anonymous: Vec<(&usize, &usize)> = self.anonymous.iter().collect();
        anonymous.sort_by_key(|(_, place)| **place);
        file.anonymous = anonymous
            .into_iter()
            .map(|(&t, _)| {
                let decl = self.decl(t);
                created_by(decl.node).map_or_else(Elsewhere::default, |above| {
                    self.canonical_supertype(above, decl.outer)
                })
            })
            .collect();
        let mut out = vec![(0, file)];
        for (t, decl) in self.java.decls.iter().enumerate() {
            if decl.kind.is_none() {
                continue;
            }
            let supertypes = supertypes_of(decl.node);
            let broken = self.is_broken(t);
            let facts = JavaFacts {
                broken: broken.then_some(1),
                is_static: is_static_member(decl.node).then_some(1),
                supertypes: supertypes
                    .iter()
                    .map(|&sup| self.canonical_supertype(sup, decl.outer))
                    .collect(),
                ..access_of(decl.node)
            };
            if facts != JavaFacts::default() {
                out.push((decl.symbol, facts));
            }
            let fields = self.java.fields.get(&t).into_iter().flatten();
            let fields = fields.filter_map(|(name, _)| {
                let field = self.field_at(t, name)?;
                let facts = JavaFacts {
                    through_type: field.constant.then_some(1),
                    is_static: (field.is_static && !field.constant).then_some(1),
                    ..access_of(self.java.field_nodes[&field.symbol])
                };
                (facts != JavaFacts::default()).then_some((field.symbol, facts))
            });
            let mut methods: HashMap<String, Vec<usize>> = HashMap::new();
            let mut statics = HashSet::new();
            if supertypes.is_empty() && !broken {
                for (name, method, node) in self.methods_of(t) {
                    methods.entry(name).or_default().push(method);
                    if has_modifier(node, "static") {
                        statics.insert(method);
                    }
                }
            }
            let methods = methods
                .iter()
                .filter_map(|(name, declared)| self.method_in(t, name, declared)?.target);
            out.extend(fields);
            out.extend(methods.map(|member| {
                let facts = JavaFacts {
                    through_type: Some(1),
                    is_static: statics.contains(&member).then_some(1),
                    ..Default::default()
                };
                (member, facts)
            }));
        }
        out
    }

    /// The canonical names the first name of a supertype written in the scope of `from` may have, in
    /// the order they are looked up, and how it is written; no names when no lookup follows it, as for
    /// a local class, which has no such name (6.7).
    fn canonical_supertype(&self, sup: Node<'_>, from: Option<usize>) -> Elsewhere {
        let Some(name) = qualified_type_name(sup, self.java.src) else {
            return Elsewhere::default();
        };
        match self.type_above(&name, from) {
            Some(Named::Decl(t)) => {
                let names = self.canonical_name_of(t);
                (names.into_iter().collect(), JavaUse::default())
            }
            Some(Named::Elsewhere(elsewhere)) => elsewhere,
            None => Elsewhere::default(),
        }
    }

    /// The methods a type declares, each by its name, its symbol and its declaration.
    fn methods_of(&self, t: usize) -> impl Iterator<Item = (String, usize, Node<'t>)> {
        body_members(self.decl(t).node)
            .into_iter()
            .filter(|m| INVOKED.contains(&m.kind()))
            .filter_map(|m| {
                let name = self.text(m.child_by_field_name("name")?);
                Some((name, self.java.callables.get(&m.id()).copied()?, m))
            })
    }

    fn methods_by_name(&self, t: usize, name: &str) -> Vec<usize> {
        self.methods_of(t)
            .filter_map(|(own, method, _)| (own == name).then_some(method))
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
            if decl.kind.is_none() || !supertypes_of(decl.node).is_empty() {
                return Mark::default();
            }
            let declared = self.methods_by_name(t, name);
            if let Some(mark) = self.method_in(t, name, &declared) {
                return mark;
            }
            at = if this_only { None } else { decl.outer };
        }
        Mark::default()
    }

    /// What a method's name means in a type that names no supertype and declares `declared` by it;
    /// None when the type has no method of the name.
    fn method_in(&self, t: usize, name: &str, declared: &[usize]) -> Option<Mark> {
        let kind = self.decl(t).kind?;
        if kind == "enum" && ENUM_IMPLICIT_METHODS.contains(&name) {
            return Some(Mark::default());
        }
        if kind == "record"
            && declared.is_empty()
            && (self.components_of(t).contains(name) || RECORD_IMPLICIT_METHODS.contains(&name))
        {
            return Some(Mark::default());
        }
        let given = BUILTINS
            .inherited
            .get(kind)
            .is_some_and(|g| g.methods.iter().any(|m| m == name));
        match declared {
            [] => given.then(|| Mark::builtin(name)),
            [one] if !given => Some(Mark::target(*one)),
            _ => Some(Mark::default()),
        }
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
                    let method = self.text(name);
                    let mark = self.method_named(&method, from, false);
                    let mark = mark.or_elsewhere(|| self.method_elsewhere(&method, from));
                    return Some((name, None, mark));
                };
                let object_text = self.text(object);
                let hint = Some(member_hint(&object_text));
                if object.kind() == "this" {
                    return Some((name, hint, self.method_named(&self.text(name), from, true)));
                }
                // `T.m()`: a simple name that is no variable is a type (6.5.2); java.lang's type is external.
                let mark = if object.kind() == "identifier"
                    && !self.may_be_variable(&object_text)
                    && self.imports.static_on_demand.is_empty()
                    && matches!(self.type_named(&object_text, from, &[]), Found::Builtin)
                {
                    Mark::builtin(&object_text)
                } else {
                    Mark::default()
                };
                // `T.super.m()` runs a method of the object, not one of the type `T` (15.12.1).
                let through_super = tree16::children(call).iter().any(|c| c.kind() == "super");
                let mark = mark.or_elsewhere(|| {
                    (!through_super).then(|| self.holder_elsewhere(object, from))?
                });
                Some((name, hint, mark))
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
                if !unqualified {
                    return Some((name, None, Mark::default()));
                }
                let text = self.text(name);
                let mark = if simple {
                    let found = self.found_symbol(self.type_created(&text, call, from));
                    Self::found_mark(found, &text)
                } else {
                    Mark::default()
                };
                let mark = mark.or_elsewhere(|| self.created_elsewhere(written?, from));
                Some((name, None, mark))
            }
        }
    }

    /// The type of the file that `object`, the simple name before a `.` or a `::`, names: a simple
    /// name that is no variable is a type (6.5.2), by the proof a call on a type's name needs.
    fn type_written(&self, object: Node<'_>, from: Option<usize>) -> Option<usize> {
        if !matches!(object.kind(), "identifier" | "type_identifier") {
            return None;
        }
        let text = self.text(object);
        if self.may_be_variable(&text) || !self.imports.static_on_demand.is_empty() {
            return None;
        }
        let Found::Decl(t) = self.type_named(&text, from, &[]) else {
            return None;
        };
        // Out to the type that has it, a type with an unknown one above may inherit a variable of the
        // name: the resolver, which reads the other files, tells.
        for at in iter::successors(from, |&at| self.decl(at).outer) {
            self.members_of(at, &[])?;
            if self.member_type(at, &text, &[]).is_some() {
                break;
            }
        }
        Some(t)
    }

    /// Whether a variable of the file or a single static import may have the name, whose meaning comes
    /// before a type's (6.4.2). An on-demand static import may give a variable of it too, which only
    /// the resolver can tell.
    fn may_be_variable(&self, name: &str) -> bool {
        self.variables.contains(name) || self.imports.statics.contains(name)
    }

    /// The one field a type itself declares by `name`; one the type inherits is none.
    fn field_at(&self, t: usize, name: &str) -> Option<Field> {
        match self.java.fields.get(&t)?.get(name)?[..] {
            [field] => Some(field),
            _ => None,
        }
    }

    /// Whether a variable that is no field is declared by `name` in the member of the type `t` that
    /// `node` is written in: a parameter, a local, a lambda's parameter or a pattern variable, any of
    /// which may shadow a field of `t` where `node` is (6.4.1).
    fn shadowed_in(&self, t: usize, node: Node<'_>, name: &str) -> bool {
        let body = self
            .decl(t)
            .node
            .child_by_field_name("body")
            .map(|b| b.id());
        let mut member = node;
        while let Some(parent) = member.parent() {
            let holder = if parent.kind() == "enum_body_declarations" {
                parent.parent()
            } else {
                Some(parent)
            };
            if holder.map(|h| h.id()) == body {
                break;
            }
            member = parent;
        }
        let known = self.locals.borrow().get(&member.id()).cloned();
        let locals = known.unwrap_or_else(|| {
            let mut found = variables_of(member, self.java.src, false);
            // A compact constructor's parameters are its record's components (8.10.4.2).
            if member.kind() == "compact_constructor_declaration" {
                let header = self.decl(t).node.child_by_field_name("parameters");
                let components = header.map(named).unwrap_or_default().into_iter();
                found.extend(components.filter_map(|c| component_name(c, self.java.src)));
            }
            let found = Rc::new(found);
            self.locals.borrow_mut().insert(member.id(), found.clone());
            found
        });
        locals.contains(name)
    }

    /// The field the simple expression name `node` means where `from` is the innermost type around
    /// it (6.4.1, 6.5.6.1): the field of the nearest type around that declares one by the name. A
    /// variable of the name in the same member of that type may shadow it, and a type that has a
    /// supertype may inherit a field of the name, which is nearer than any field of a type around it.
    fn field_named(&self, node: Node<'_>, from: Option<usize>) -> Option<Field> {
        let name = &self.text(node);
        let mut at = from;
        while let Some(t) = at {
            if self.declares_a_field(t, name) {
                return self
                    .field_at(t, name)
                    .filter(|_| !self.shadowed_in(t, node, name));
            }
            let decl = self.decl(t);
            let kind = decl.kind?;
            let given = BUILTINS
                .inherited
                .get(kind)
                .is_some_and(|g| g.fields.iter().any(|f| f == name));
            if given || !supertypes_of(decl.node).is_empty() {
                return None;
            }
            at = decl.outer;
        }
        None
    }

    /// What an expression name, a member access or a method reference is proven to read or to write: a
    /// field by its simple name, as `this.name` or as `Type.name` (15.11), or the method `Type::name` or
    /// `this::name` names (15.13). One that a type of another file may declare is kept with how the
    /// file names that type, and a method reference the rules do not prove with no target.
    fn value_of(&self, node: Node<'t>, from: Option<usize>) -> Option<ValueUse<'t>> {
        match node.kind() {
            "identifier" => {
                if self.is_types_name(node) {
                    return None;
                }
                // What a `case` label means depends on its selector's type (14.11.1), which no rule
                // here proves.
                let is_label = node.parent().is_some_and(|p| p.kind() == "switch_label");
                let field = self.field_named(node, from).filter(|_| !is_label);
                let elsewhere = match field {
                    None if !is_label => self.field_elsewhere(node, from),
                    _ => None,
                };
                if field.is_none() && elsewhere.is_none() && !self.may_be_a_field(node, from) {
                    return None;
                }
                Some(Self::field_use(node, node, None, field, elsewhere))
            }
            "field_access" => {
                let object = node.child_by_field_name("object")?;
                let name = node.child_by_field_name("field")?;
                if name.kind() != "identifier" {
                    return None;
                }
                let own = self.text(name);
                let this = self.type_of_this(object, from);
                // `T.super.x` is no field of `T` itself (15.11.2).
                let through_super = object.kind() == "super"
                    || tree16::children(node).iter().any(|c| c.kind() == "super");
                let (field, elsewhere) = if through_super {
                    let of_super = from.filter(|_| object.kind() == "super");
                    (None, of_super.and_then(|t| self.inherited_field(t, &own)))
                } else if let Some(t) = this {
                    match self.field_at(t, &own) {
                        Some(field) => (Some(field), None),
                        None if self.declares_a_field(t, &own) => return None,
                        None => (None, self.inherited_field(t, &own)),
                    }
                } else {
                    let holder = self.type_written(object, from);
                    let field = holder.and_then(|t| self.field_at(t, &own));
                    let field = field.filter(|f| f.is_static);
                    if field.is_none() && holder.is_some_and(|t| self.declares_a_field(t, &own)) {
                        return None;
                    }
                    let elsewhere = match field {
                        Some(_) => None,
                        None => self.type_elsewhere(object, from),
                    };
                    (field, elsewhere)
                };
                let hint = Some(member_hint(&self.text(object)));
                Some(Self::field_use(node, name, hint, field, elsewhere))
            }
            _ => {
                let object = node.child(0)?;
                let last = node.child(node.child_count().checked_sub(1)?)?;
                if last.kind() == "new" {
                    return self.constructor_named(object);
                }
                let name =
                    Some(last).filter(|n| n.kind() == "identifier" && n.id() != object.id())?;
                let method = self.text(name);
                let (mark, elsewhere) = if object.kind() == "this" {
                    (self.method_named(&method, from, true), None)
                } else {
                    match self.type_written(object, from) {
                        Some(t) => (self.method_named(&method, Some(t), true), None),
                        None => (Mark::default(), self.holder_elsewhere(object, from)),
                    }
                };
                Some(ValueUse {
                    kind: VALUE_REFERENCE,
                    by_line: false,
                    name,
                    hint: Some(member_hint(&self.text(object))),
                    target: mark.target,
                    elsewhere,
                })
            }
        }
    }

    /// The use of a field that `node` is, whose last name is `name`.
    fn field_use(
        node: Node<'t>,
        name: Node<'t>,
        hint: Option<String>,
        field: Option<Field>,
        elsewhere: Option<Elsewhere>,
    ) -> ValueUse<'t> {
        let kind = field_kind(node);
        ValueUse {
            kind,
            by_line: kind == FIELD_WRITE || field.is_some_and(|f| !f.constant),
            name,
            hint,
            target: field.map(|f| f.symbol),
            elsewhere,
        }
    }

    /// What `Type::new` reads (15.13): a constructor of the class it names, which the language's tool
    /// alone tells apart from its overloads. An array's, `int[]::new`, is none.
    fn constructor_named(&self, object: Node<'t>) -> Option<ValueUse<'t>> {
        let written = if object.kind() == "generic_type" {
            named(object).first().copied()?
        } else {
            object
        };
        names_written(written, self.java.src)?;
        let name = match written.kind() {
            "field_access" => written.child_by_field_name("field")?,
            "scoped_type_identifier" => named(written).last().copied()?,
            _ => written,
        };
        Some(ValueUse {
            kind: VALUE_REFERENCE,
            by_line: false,
            name,
            hint: Some(CONSTRUCTOR_REFERENCE.to_string()),
            target: None,
            elsewhere: None,
        })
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

    /// Whether an edge is a name no rule of the language proves, kept for its tool alone.
    fn is_for_the_tool(e: &ExtractedEdge) -> bool {
        [FIELD_READ, FIELD_WRITE].contains(&e.kind.as_str())
            && e.target.is_none()
            && e.key.is_none()
    }

    /// The value edges of a file, each as `source kind target`, in the order made; one with no proof
    /// names what it reads after a `?`. One that only the language's tool may answer is left out.
    fn value_edges(text: &str) -> Vec<String> {
        let found = extract_java("A.java", text).expect("an extraction");
        let name = |row: usize| found.symbols[row].qualified_name.clone();
        found
            .edges
            .iter()
            .filter(|e| [FIELD_READ, FIELD_WRITE, VALUE_REFERENCE].contains(&e.kind.as_str()))
            .filter(|e| !is_for_the_tool(e))
            .map(|e| {
                let target = e.target.map_or(format!("?{}", e.dst_name), name);
                format!("{} {} {target}", name(e.src), e.kind)
            })
            .collect()
    }

    #[test]
    fn a_field_read_by_its_name_or_through_its_type_is_a_field_read() {
        let text = "class A {\n  static final int LIMIT = 1;\n  static int count;\n  int size;\n  int f() { return LIMIT + LIMIT + count + size; }\n  int g() { return B.MAX + A.LIMIT + B.next + Color.RED.ordinal(); }\n  class In { int h() { return LIMIT; } }\n}\nclass B { static final int MAX = 2; static int next; }\ninterface Rate { double RATE = 0.1; default double r() { return RATE; } }\nenum Color { RED, GREEN; Color other() { return GREEN; } }\n";
        assert_eq!(
            value_edges(text),
            [
                "A.f reads_field A.LIMIT",
                "A.f reads_field A.count",
                "A.f reads_field A.size",
                "A.g reads_field B.MAX",
                "A.g reads_field A.LIMIT",
                "A.g reads_field B.next",
                "A.g reads_field Color.RED",
                "A.In.h reads_field A.LIMIT",
                "Rate.r reads_field Rate.RATE",
                "Color.other reads_field Color.GREEN",
            ]
        );
    }

    #[test]
    fn a_constant_read_in_a_fields_value_or_a_lambda_is_read_by_what_owns_a_call_there() {
        let text = "class A {\n  static final int LIMIT = 1;\n  static final int TWICE = LIMIT * 2;\n  Runnable r() { return () -> use(LIMIT); }\n  static void use(int n) {}\n}\n";
        assert_eq!(
            value_edges(text),
            [
                "A reads_field A.LIMIT",
                "function at line 4 reads_field A.LIMIT"
            ]
        );
    }

    #[test]
    fn a_field_is_written_by_an_assignment_and_by_a_step_and_read_by_what_writes_into_it() {
        let writes = ["A.f writes_field A.x"];
        let reads = ["A.f reads_field A.x"];
        for (body, expected) in [
            ("x = 1;", writes),
            ("x += 1;", writes),
            ("this.x++;", writes),
            ("--(this.x);", writes),
            ("A.this.x = 1;", writes),
            ("x[0] = 1;", reads),
            ("this.x[0]++;", reads),
            ("x.at = 1;", reads),
            ("this.x.clear();", reads),
            ("use(-this.x);", reads),
        ] {
            let text = format!("class A {{\n  Object x;\n  void f() {{ {body} }}\n}}\n");
            assert_eq!(value_edges(&text), expected, "{body}");
        }
    }

    #[test]
    fn a_field_that_is_no_constant_has_an_edge_for_each_line() {
        let text = "class A {\n  static final int K = 1;\n  int x;\n  int f() {\n    x = x + K + K;\n    return x + x + K;\n  }\n}\n";
        assert_eq!(
            value_edges(text),
            [
                "A.f writes_field A.x",
                "A.f reads_field A.x",
                "A.f reads_field A.K",
                "A.f reads_field A.x"
            ]
        );
    }

    #[test]
    fn a_compact_constructors_names_are_its_components() {
        let text = "record P(int x, int y) {\n  P { x = x + 1; }\n  int f() { return x; }\n  int g(int y) { return this.y; }\n}\n";
        assert_eq!(
            value_edges(text),
            ["P.f reads_field P.x", "P.g reads_field P.y"]
        );
    }

    #[test]
    fn a_shadowed_name_reads_no_field() {
        for body in [
            "int f(int LIMIT) { return LIMIT; }",
            "int f() { int LIMIT = 2; return LIMIT; }",
            "java.util.function.IntUnaryOperator f() { return LIMIT -> LIMIT + 1; }",
            "java.util.function.IntBinaryOperator f() { return (LIMIT, b) -> LIMIT + b; }",
            "boolean f(Object o) { return o instanceof Integer LIMIT && LIMIT > 0; }",
            "int f() { for (int LIMIT : new int[0]) { return LIMIT; } return 0; }",
            "int f() { try { return 0; } catch (RuntimeException LIMIT) { return LIMIT.hashCode(); } }",
            "int f(int n) { switch (n) { case LIMIT: return 1; default: return 0; } }",
            "int f(A A) { return A.LIMIT; }",
        ] {
            let text = format!("class A {{\n  static final int LIMIT;\n  {body}\n}}\n");
            assert_eq!(value_edges(&text), [] as [&str; 0], "{body}");
        }
        // The resolver knows what a class above, in another file or the language's own, has.
        let text = "class A {\n  static final int LIMIT = 1;\n  int f() { return new Object() { int g() { return LIMIT; } }.g(); }\n  class In extends Base { int h() { return LIMIT; } }\n}\n";
        assert_eq!(
            value_edges(text),
            [
                "g reads_field ?LIMIT",
                "A.In.h reads_field ?LIMIT",
                "A.In references ?Base"
            ]
        );
    }

    #[test]
    fn a_name_shadowed_in_one_member_is_still_read_in_another() {
        let text = "class A {\n  static final int LIMIT = 1;\n  int f(int LIMIT) { return LIMIT; }\n  int g() { return LIMIT; }\n  int h() { Runnable r = new Runnable() { public void run() { int LIMIT = 2; } }; return LIMIT; }\n}\nenum E {\n  ONE;\n  static final int LIMIT = 1;\n  int f(int LIMIT) { return LIMIT; }\n  int g() { return LIMIT; }\n}\n";
        assert_eq!(
            value_edges(text),
            ["A.g reads_field A.LIMIT", "E.g reads_field E.LIMIT"]
        );
    }

    #[test]
    fn a_nearer_field_of_the_name_is_the_one_read() {
        let text = "class A {\n  static final int LIMIT = 1;\n  static class In {\n    static final int LIMIT = 2;\n    int f() { return LIMIT; }\n  }\n  static class Plain {\n    int LIMIT;\n    int f() { return LIMIT; }\n  }\n}\n";
        assert_eq!(
            value_edges(text),
            [
                "A.In.f reads_field A.In.LIMIT",
                "A.Plain.f reads_field A.Plain.LIMIT"
            ]
        );
    }

    #[test]
    fn a_constant_in_a_types_annotation_is_looked_up_around_the_type() {
        let text = "class A {\n  static final String NAME = \"a\";\n  @SuppressWarnings(NAME)\n  static class In { static final String NAME = \"b\"; }\n}\n";
        assert_eq!(value_edges(text), ["A.In reads_field A.NAME"]);
    }

    #[test]
    fn a_method_reference_references_the_one_method_of_the_name() {
        let text = "import java.util.function.Supplier;\nclass A {\n  static int helper() { return 1; }\n  int run() { return 2; }\n  int twice(int n) { return n; }\n  int twice(long n) { return 0; }\n  void f(Supplier<Integer> s, Other other) {\n    f(A::helper, other);\n    f(this::run, other);\n    f(A::helper, other);\n    f(B::made, other);\n    f(other::get, other);\n    f(A::new, other);\n    f(this::twice, other);\n    f(Far::get, other);\n  }\n}\nclass B { static Integer made() { return 3; } }\n";
        assert_eq!(
            value_edges(text),
            [
                "A.f references A.helper",
                "A.f references A.run",
                "A.f references B.made",
                "A.f references ?get",
                "A.f references ?A",
                "A.f references ?twice",
                "A.f references ?get",
            ]
        );
    }

    #[test]
    fn a_constructors_run_no_call_is_written_for_is_kept_for_the_tool() {
        let text = "class A extends far.B<String> {\n  A() {}\n  A(int n) { this(); }\n  A(long n) { super(n); }\n}\n@Deprecated class C extends A {}\nclass D { D() {} }\nenum E { ONE, TWO(2); E(int... n) {} }\nenum F { ONE }\n";
        let found = extract_java("A.java", text).expect("an extraction");
        let runs: Vec<String> = found
            .edges
            .iter()
            .filter(|e| e.hint.as_deref() == Some(IMPLICIT_RUN))
            .map(|e| {
                let from = &found.symbols[e.src].qualified_name;
                let at = &text[e.pos.expect("a position")..];
                format!("{from} {} {}", e.dst_name, &at[..3])
            })
            .collect();
        assert_eq!(runs, ["A.A B A()", "C A @De", "E E ONE", "E E TWO"]);
    }

    #[test]
    fn a_heritage_clause_is_an_edge_by_the_row_of_the_file_or_by_the_canonical_names_in_lookup_order()
     {
        let text = "package a.b;\nimport x.One;\nimport y.*;\nimport static z.Of.Named;\nclass A<T> extends Up<T> implements One, Two.In, B.Part, Named {}\nclass B { interface Part {} }\nclass C extends Far { class D extends Near {} }\n";
        let found = extract_java("a/b/A.java", text).expect("an extraction");
        let name = |row: usize| found.symbols[row].qualified_name.clone();
        let above: Vec<String> = found
            .edges
            .iter()
            .filter(|e| e.heritage == Some(1))
            .map(|e| {
                let used = e.java.as_deref().cloned().unwrap_or_default();
                let package = used.package.map(|_| format!("package {}", used.name));
                let names = e.key.iter().flatten().cloned().chain(package);
                let names = names.collect::<Vec<_>>().join(" ");
                let written = [vec![names], used.members].concat().join(", ");
                format!("{} {}", name(e.src), e.target.map_or(written, name))
            })
            .collect();
        // A type inside a class whose superclass may have a member of the name keeps that class.
        assert_eq!(
            above,
            [
                "A a.b.Up y.Up",
                "A x.One",
                "A a.b.Two y.Two package Two, In",
                "A B.Part",
                "A z.Of.Named",
                "C a.b.Far y.Far",
                "C.D a.b.Near y.Near",
            ]
        );
    }

    #[test]
    fn a_name_a_type_of_another_file_may_declare_is_kept_with_how_the_file_names_that_type() {
        let text = "package a.b;\nimport x.One;\nimport y.*;\nimport static z.Of.NAME;\nclass A extends Up {\n  Object f(Object v) { g(One.K, Two.In.K, v.K, Integer.MAX_VALUE, NAME); g(One::m, v::m); return new Object() { int K = One.K; }; }\n}\n";
        let found = extract_java("a/b/A.java", text).expect("an extraction");
        let uses: Vec<String> = found
            .edges
            .iter()
            .filter(|e| e.kind == FIELD_READ || e.kind == VALUE_REFERENCE)
            .filter(|e| !is_for_the_tool(e))
            .filter_map(|e| {
                let used = e.java.as_deref()?;
                let names = e.key.clone().unwrap_or_default().join(" ");
                let within = used.within.iter().map(|&scope| match scope {
                    JavaScope::Type(t) => found.symbols[t].qualified_name.clone(),
                    JavaScope::Anonymous { anonymous } => format!("anonymous {anonymous}"),
                });
                Some(format!(
                    "{} {}{} of {names}, inside {}",
                    used.name,
                    used.members.join("."),
                    e.dst_name,
                    within.collect::<Vec<_>>().join(" ")
                ))
            })
            .collect();
        // The value `v` names no type, and `Two` may be a constant `A` inherits.
        assert_eq!(
            uses,
            [
                "One K of x.One, inside A",
                "Two InK of a.b.Two y.Two, inside A",
                "Two In of a.b.Two y.Two, inside A",
                "Two Two of , inside A",
                "Integer MAX_VALUE of a.b.Integer, inside A",
                "NAME NAME of z.Of, inside A",
                "One m of x.One, inside A",
                "One K of x.One, inside anonymous 0 A",
            ]
        );
    }

    /// How a file names what each of its calls with no target of its own may reach in another file.
    fn calls_elsewhere(text: &str) -> Vec<String> {
        let found = extract_java("a/A.java", text).expect("an extraction");
        let calls = found.edges.iter().filter(|e| e.call == Some(1));
        calls
            .filter_map(|e| {
                let used = e.java.as_deref()?;
                let names = e.key.clone().unwrap_or_default().join(" ");
                Some(format!("{} {:?} {names}", e.dst_name, used.is))
            })
            .collect()
    }

    #[test]
    fn a_call_is_kept_with_how_the_file_names_the_type_that_may_declare_what_it_runs() {
        let head = "package a;\nimport x.One;\nimport static z.Of.help;\nimport static z.Of.own;\n";
        let text = format!(
            "{head}class A {{\n  void own() {{}}\n  void f(Object v, int help) {{ One.go(); help(1); own(); v.go(); new One(); new One.In(); new A(); A.go(); One.super.go(); }}\n}}\n"
        );
        assert_eq!(
            calls_elsewhere(&text),
            [
                "go Value x.One",
                "help Method z.Of",
                "One Type x.One",
                "In Type x.One"
            ]
        );
        // What a syntax error hides in the type around the calls may be nearer than an import.
        let broken =
            format!("{head}class A {{ void f() {{ One.go(); help(1); new One(); }} int = ; }}\n");
        assert_eq!(calls_elsewhere(&broken), [] as [&str; 0]);
    }

    #[test]
    fn a_file_with_a_syntax_error_says_which_types_it_may_declare_and_which_may_hold_more() {
        let text = "package a;\nclass One {}\nclass Two { static void f() {}\nenum Three {}\nclass Four {}\n";
        let found = extract_java("a/A.java", text).expect("an extraction");
        let facts = |s: &ExtractedSymbol| s.java.as_deref().cloned().unwrap_or_default();
        assert_eq!(facts(&found.symbols[0]).unsure, ["Four", "Three"]);
        let broken = |s: &&ExtractedSymbol| facts(s).broken == Some(1);
        let broken: Vec<&str> = found
            .symbols
            .iter()
            .filter(broken)
            .map(|s| s.qualified_name.as_str())
            .collect();
        assert_eq!(broken, ["Two"]);
        assert!(
            found
                .symbols
                .iter()
                .all(|s| facts(s).through_type.is_none())
        );
        let no_package = extract_java("a/B.java", "class B { int = ; }\n").expect("an extraction");
        assert_eq!(facts(&no_package.symbols[0]).package, None);
        let whole = extract_java("a/C.java", "class C {}\n").expect("an extraction");
        assert_eq!(facts(&whole.symbols[0]).package.as_deref(), Some(""));
        assert!(facts(&whole.symbols[0]).unsure.is_empty());
    }

    #[test]
    fn a_member_is_proven_through_its_type_when_it_is_a_constant_or_the_one_method_of_its_name() {
        let text = "package a;\npublic class A {\n  static final int K = 1;\n  static int k;\n  void one() {}\n  void two() {}\n  void two(int n) {}\n  public String toString() { return null; }\n}\nclass B extends A implements Far { static final int L = 1; void one() {} }\n";
        let found = extract_java("a/A.java", text).expect("an extraction");
        let facts = |s: &ExtractedSymbol| s.java.as_deref().cloned().unwrap_or_default();
        let proven: Vec<&str> = found
            .symbols
            .iter()
            .filter(|s| facts(s).through_type == Some(1))
            .map(|s| s.qualified_name.as_str())
            .collect();
        assert_eq!(proven, ["A.K", "A.one", "B.L"]);
        assert_eq!(facts(&found.symbols[0]).package.as_deref(), Some("a"));
        let types: Vec<JavaFacts> = found
            .symbols
            .iter()
            .filter(|s| s.kind == labels::TYPE)
            .map(facts)
            .collect();
        assert_eq!(types[0].public, Some(1));
        assert_eq!(types[1].public, None);
        let above: Vec<&[String]> = types[1].supertypes.iter().map(|(n, _)| &n[..]).collect();
        assert_eq!(above, [["a.A"], ["a.Far"]]);
    }

    #[test]
    fn interfaces_that_extend_one_another_prove_no_member_type() {
        let cycle = "interface B extends C {} interface C extends B {} interface D extends B {}";
        for base in ["B", "C", "D"] {
            assert!(!makes_a_q_of_the_file(cycle, base), "{base}");
        }
    }
}
