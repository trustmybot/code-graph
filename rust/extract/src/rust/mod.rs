//! Rust, read through tree-sitter-rust: its
//! functions, the methods of its impl blocks and traits, its types, traits and inline modules, the
//! closures in them, its global constants and statics, the fields of its structs, unions, modules,
//! implementations and traits, the calls each makes, the types each names and the fields each uses; each rule names the page of the Rust
//! Reference (https://doc.rust-lang.org/reference/) it reads, as the TypeScript module does.
mod conditions;
mod field_uses;
mod globs;
pub mod keywords;
mod macro_calls;
pub mod manifest;
mod paths;
mod reads;
pub mod statement_macros;
mod test_marks;
mod type_uses;

use std::collections::hash_map::Entry;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::hash::Hash;
use std::iter;

use tree_sitter::Node;

use crate::collector::{CallAt, Collector};
use crate::contract::{ExtractedEdge, ExtractedSymbol, Extraction, labels};
use crate::js::{DOC_MAX, clip, is_space, one_line};
use crate::kit::{member_hint, slash_file_row};
use crate::tree16::{
    self, COMMENT_TYPES, Source16, ancestors, callable_signature, end_line, named,
    normalized_hash_with, signature_of, start, start_line,
};
use conditions::{file_included, is_conditional, is_there_with};
use field_uses::{FieldUse, FieldsOfTypes, Of};
use macro_calls::{Written, WrittenCall, names_written};
use paths::{names_of, plain, used};
use reads::is_read;
use statement_macros::{Macros, RESTS_ON_STANDARD};
use test_marks::marks_test;
use type_uses::is_type_use;

/// The grammar's node types for a comment.
const RUST_COMMENTS: &[&str] = &["line_comment", "block_comment"];
/// The longest a call's text is kept as its name when its callee is no name.
const CALLEE_TEXT_MAX: usize = 80;
/// The type items (items/structs.html, items/enumerations.html, items/unions.html, items/type-aliases.html), each a type node.
const TYPE_ITEMS: &[&str] = &["struct_item", "enum_item", "union_item", "type_item"];
/// A trait (items/traits.html): a type whose methods may have no body, as an interface's.
const TRAIT_ITEM: &str = "trait_item";
/// A module (items/modules.html). One written with a body is a type-like container; `mod m;` names a file and is no node.
const MOD_ITEM: &str = "mod_item";
/// An implementation (items/implementations.html): no node of its own; its associated items are members of the type it is for.
const IMPL_ITEM: &str = "impl_item";
/// An external block (items/external-blocks.html): its functions are declarations whose code is elsewhere, so they are no nodes.
const EXTERN_BLOCK: &str = "foreign_mod_item";
/// A function item with a body, and a function declared with none (items/functions.html).
const FUNCTION_ITEMS: &[&str] = &["function_item", "function_signature_item"];
/// A constant and a static item (items/constant-items.html, items/static-items.html).
const DATA_ITEMS: &[&str] = &["const_item", "static_item"];
/// The structs and unions whose named fields are field nodes; an enum's variants are none.
const FIELD_HOLDERS: &[&str] = &["struct_item", "union_item"];
/// The containers whose constants and statics are fields (items/modules.html, items/associated-items.html#associated-constants).
const DATA_FIELD_HOLDERS: &[&str] = &[MOD_ITEM, IMPL_ITEM, TRAIT_ITEM];
/// The name of an unnamed constant, `const _` (items/constant-items.html#unnamed-constant).
const UNNAMED: &str = "_";
/// The longest a field's signature is kept.
const SIGNATURE_MAX: usize = 200;
/// The node type an outer attribute is written as before an item (attributes.html).
const OUTER_ATTRIBUTE: &str = "attribute_item";
/// A doc comment's marker that makes it an outer doc attribute (comments.html#doc-comments).
const OUTER_DOC_MARKER: &str = "outer_doc_comment_marker";
/// A macro invocation (macros.html#macro-invocation): its input is a token tree.
const MACRO_INVOCATION: &str = "macro_invocation";
/// A block (expressions/block-expr.html), the scope of the items written in it.
const BLOCK: &str = "block";
/// A macro's input: a delimited token tree.
const TOKEN_TREE: &str = "token_tree";
/// The type `Self` names inside an implementation (paths.html#self-1).
const SELF_TYPE: &str = "Self";
/// The values the standard library's prelude gives every module, 1.80's included
/// (names/preludes.html): a scope around the outermost one of a file.
const PRELUDE_VALUES: &[&str] = &[
    "None",
    "Some",
    "Ok",
    "Err",
    "drop",
    "align_of",
    "align_of_val",
    "size_of",
    "size_of_val",
];
/// Whether the prelude gives the name to a type or a trait.
pub fn is_prelude_type(name: &str) -> bool {
    PRELUDE_TYPES.contains(&name)
}

/// The types and the traits it gives, the 2024 edition's included.
const PRELUDE_TYPES: &[&str] = &[
    "Option",
    "Result",
    "Box",
    "String",
    "Vec",
    "AsMut",
    "AsRef",
    "Clone",
    "Copy",
    "Default",
    "DoubleEndedIterator",
    "Drop",
    "Eq",
    "ExactSizeIterator",
    "Extend",
    "Fn",
    "FnMut",
    "FnOnce",
    "From",
    "FromIterator",
    "Future",
    "Into",
    "IntoFuture",
    "IntoIterator",
    "Iterator",
    "Ord",
    "PartialEq",
    "PartialOrd",
    "Send",
    "Sized",
    "Sync",
    "ToOwned",
    "ToString",
    "TryFrom",
    "TryInto",
    "Unpin",
];
/// The edge of a name read as a value, not called (`VALUE_REFERENCE` of rust/resolve).
const VALUE_REFERENCE: &str = "references";

/// The nodes whose identifiers a pattern binds as local variables (patterns.html,
/// statements.html#let-statements), with the field that holds the pattern; `None` when the whole
/// node is the pattern.
fn pattern_field(kind: &str) -> Option<Option<&'static str>> {
    Some(match kind {
        "parameter" => Some("pattern"),
        "closure_parameters" => None,
        "let_declaration" => Some("pattern"),
        "for_expression" => Some("pattern"),
        "let_condition" => Some("pattern"),
        "match_pattern" => None,
        _ => return None,
    })
}

/// The extraction of a Rust file, as `extractFile` gives it for the `rust` module.
pub fn extract_rust(rel_path: &str, text: &str) -> Result<Extraction, String> {
    let src = Source16::new(text);
    let mut parser = tree16::parser(&tree_sitter_rust::LANGUAGE.into(), rel_path)?;
    let tree = tree16::parse(&mut parser, rel_path, &src, &[])?;
    let mut out = Collector::with_file(slash_file_row(rel_path, text));
    RustFile::new(&src, &mut out).extract(tree.root_node());
    Ok(out.finish())
}

fn is_comment(n: Node<'_>) -> bool {
    RUST_COMMENTS.contains(&n.kind())
}

/// Whether a comment is a doc comment of the item after it, `///` or `/** */`.
fn is_outer_doc(n: Node<'_>) -> bool {
    is_comment(n) && named(n).iter().any(|c| c.kind() == OUTER_DOC_MARKER)
}

/// Whether a comment is an inner doc comment, `//!` or `/*! */`, which documents what holds it.
fn is_inner_doc(n: Node<'_>) -> bool {
    is_comment(n)
        && named(n)
            .iter()
            .any(|c| c.kind() == "inner_doc_comment_marker")
}

/// Whether a comment starts on the row where the code before it ends.
fn trails_code(comment: Node<'_>) -> bool {
    comment.prev_sibling().is_some_and(|before| {
        !is_comment(before) && before.end_position().row == comment.start_position().row
    })
}

/// The outer attributes and comments written right before an item, nearest first (attributes.html,
/// comments.html#doc-comments); a comment after code on its line is that code's.
fn leading(item: Node<'_>) -> Vec<Node<'_>> {
    let mut out = Vec::new();
    let mut prev = item.prev_sibling();
    while let Some(p) = prev {
        if p.kind() == OUTER_ATTRIBUTE || (is_comment(p) && !is_inner_doc(p) && !trails_code(p)) {
            out.push(p);
        } else {
            break;
        }
        prev = p.prev_sibling();
    }
    out
}

/// Where an item starts: at its first outer attribute or doc comment, else at the item.
fn item_start(item: Node<'_>) -> u32 {
    let mut first = start_line(item);
    for n in leading(item) {
        if n.kind() == OUTER_ATTRIBUTE || is_outer_doc(n) {
            first = start_line(n);
        }
    }
    first
}

/// `l.replace(/\*\//g, ' ').replace(/^\s*(\/\*[*!]?|\*|\/\/[/!]?)/, ' ')`: one line of a comment
/// without its closer and its marker.
fn without_marker(line: &str) -> String {
    let line = line.replace("*/", " ");
    let rest = line.trim_start_matches(is_space);
    let after = if let Some(r) = rest.strip_prefix("/*") {
        r.strip_prefix(['*', '!']).unwrap_or(r)
    } else if let Some(r) = rest.strip_prefix('*') {
        r
    } else if let Some(r) = rest.strip_prefix("//") {
        r.strip_prefix(['/', '!']).unwrap_or(r)
    } else {
        return line;
    };
    format!(" {after}")
}

/// The comments right above an item, past its attributes, with no blank row between, as one line.
fn doc_above(item: Node<'_>, src: &Source16) -> String {
    let mut blocks: Vec<String> = Vec::new();
    let mut edge = item.start_position().row as i64;
    for n in leading(item) {
        // A line comment's node ends on the row after it when it holds its newline.
        let p = n.end_position();
        let end = if p.column == 0 {
            p.row as i64 - 1
        } else {
            p.row as i64
        };
        if end < edge - 1 {
            break;
        }
        edge = n.start_position().row as i64;
        if n.kind() != OUTER_ATTRIBUTE {
            blocks.insert(0, src.text(n));
        }
    }
    let raw: Vec<String> = blocks
        .iter()
        .flat_map(|b| b.split('\n'))
        .map(without_marker)
        .collect();
    clip(&one_line(&raw.join(" ")), DOC_MAX)
}

/// Whether a node is inside a block (expressions/block-expr.html): an item there is local to it.
fn in_block_expression(node: Node<'_>) -> bool {
    for p in ancestors(node) {
        if p.kind() == "block" {
            return true;
        }
    }
    false
}

/// The node an implementation is for, its `Self`, with references, pointers and type arguments taken off.
fn impl_self(imp: Node<'_>) -> Option<Node<'_>> {
    let mut t = imp.child_by_field_name("type");
    loop {
        match t {
            Some(n) if matches!(n.kind(), "generic_type" | "reference_type" | "pointer_type") => {
                t = n.child_by_field_name("type");
            }
            _ => return t,
        }
    }
}

/// What a call's callee names, and where it is written (expressions/call-expr.html,
/// expressions/method-call-expr.html).
#[derive(Clone, Copy)]
enum Callee<'t> {
    Bare(Node<'t>),
    Path { name: Node<'t>, path: Node<'t> },
    Method { name: Node<'t>, on: Node<'t> },
    None(Node<'t>),
}

impl<'t> Callee<'t> {
    fn name(self) -> Option<Node<'t>> {
        match self {
            Callee::Bare(name) | Callee::Path { name, .. } | Callee::Method { name, .. } => {
                Some(name)
            }
            Callee::None(_) => None,
        }
    }
}

fn callee(call: Node<'_>) -> Callee<'_> {
    let mut f = call.child_by_field_name("function");
    let f = loop {
        let Some(n) = f else {
            return Callee::None(call);
        };
        match n.kind() {
            "parenthesized_expression" => f = named(n).first().copied(),
            "generic_function" => f = n.child_by_field_name("function"),
            _ => break n,
        }
    };
    match f.kind() {
        "identifier" | "self" => Callee::Bare(f),
        "scoped_identifier" => match (f.child_by_field_name("name"), f.child_by_field_name("path"))
        {
            (Some(name), Some(path)) => Callee::Path { name, path },
            (Some(name), None) => Callee::Bare(name),
            _ => Callee::None(f),
        },
        "field_expression" => match (
            f.child_by_field_name("field"),
            f.child_by_field_name("value"),
        ) {
            (Some(name), Some(on)) => Callee::Method { name, on },
            _ => Callee::None(f),
        },
        _ => Callee::None(f),
    }
}

/// Every identifier a pattern under `node` may bind, a path among them. The guard of a match arm is
/// an expression beside the arm's pattern (expressions/match-expr.html#match-guards).
fn pattern_names(node: Node<'_>, src: &Source16, into: &mut HashSet<String>) {
    if matches!(node.kind(), "identifier" | "shorthand_field_identifier") {
        into.insert(src.text(node));
    }
    let guard = node.child_by_field_name("condition");
    for c in named(node).into_iter().filter(|c| Some(*c) != guard) {
        pattern_names(c, src, into);
    }
}

/// Every name a pattern binds as a local variable anywhere inside `top`, its parameters included.
fn local_names(top: Node<'_>, src: &Source16) -> HashSet<String> {
    let mut names = HashSet::new();
    let mut stack = vec![top];
    while let Some(n) = stack.pop() {
        if let Some(field) = pattern_field(n.kind()) {
            let pattern = match field {
                None => Some(n),
                Some(f) => n.child_by_field_name(f),
            };
            if let Some(p) = pattern {
                pattern_names(p, src, &mut names);
            }
        }
        stack.extend(named(n));
    }
    names
}

/// What one item a scope holds binds a name to (names/namespaces.html).
#[derive(Clone, Copy)]
enum Binding<'t> {
    Function(Node<'t>),
    TupleStruct(Node<'t>),
    Data(Node<'t>),
    Enum(Node<'t>),
    Trait(Node<'t>),
    /// A struct, a union or a type alias, as a type.
    Type(Node<'t>),
    Module(Node<'t>),
    /// A name the `use` declaration brings in.
    Used(Node<'t>),
    Other,
}

impl<'t> Binding<'t> {
    /// The item that declares the name; None for one nothing is linked to.
    fn item(self) -> Option<Node<'t>> {
        match self {
            Binding::Function(item)
            | Binding::TupleStruct(item)
            | Binding::Data(item)
            | Binding::Enum(item)
            | Binding::Trait(item)
            | Binding::Type(item)
            | Binding::Module(item)
            | Binding::Used(item) => Some(item),
            Binding::Other => None,
        }
    }

    /// Whether some build has no such item, so that the name is there what another scope, a glob
    /// or a macro gives.
    fn is_conditional(self, src: &Source16) -> bool {
        self.item().is_some_and(|item| is_conditional(item, src))
    }

    /// Whether some build that holds the node `at` has no such item.
    fn may_be_missing(self, at: Node<'_>, src: &Source16) -> bool {
        self.is_conditional(src) && !self.item().is_some_and(|item| is_there_with(item, at, src))
    }
}

/// The names the items of one scope declare (names/scopes.html#item-scopes); `open` when it may
/// hold a name it does not write out, by a glob import or a macro invocation in an item's place that
/// may declare one; `globs` holds each `use` with a glob among them, and `macros` each macro
/// invocation there, with the file it takes in when it is an `include!` of one. `locals` are the
/// names such a macro may bind as variables, and `standard` the macros that `open` takes for the
/// standard library's.
#[derive(Default)]
struct Scope<'t> {
    values: HashMap<String, Vec<Binding<'t>>>,
    types: HashMap<String, Vec<Binding<'t>>>,
    open: bool,
    globs: Vec<Node<'t>>,
    macros: Vec<Option<String>>,
    locals: HashSet<String>,
    standard: BTreeSet<&'static str>,
}

#[derive(Clone, Copy)]
enum Space {
    Values,
    Types,
}

impl<'t> Scope<'t> {
    /// The items that declare the name, none when none does.
    fn named(&self, name: &str, space: Space) -> &[Binding<'t>] {
        let map = match space {
            Space::Values => &self.values,
            Space::Types => &self.types,
        };
        map.get(name).map_or(&[], Vec::as_slice)
    }

    /// Whether the scope may hold an item or a variable of the name that it does not write out.
    fn may_hold(&self, name: &str, space: Space) -> bool {
        self.open || (matches!(space, Space::Values) && self.locals.contains(name))
    }
}

/// The one binding of a name.
fn sole<'t>(bindings: &[Binding<'t>]) -> Option<Binding<'t>> {
    match bindings {
        [one] => Some(*one),
        _ => None,
    }
}

fn add<'t>(map: &mut HashMap<String, Vec<Binding<'t>>>, name: Option<String>, b: Binding<'t>) {
    if let Some(name) = name.filter(|n| !n.is_empty()) {
        map.entry(name).or_default().push(b);
    }
}

/// Whether a struct is a tuple struct, whose name is also a constructor function (items/structs.html).
fn is_tuple_struct(item: Node<'_>) -> bool {
    named(item)
        .iter()
        .any(|c| c.kind() == "ordered_field_declaration_list")
}

/// The text of a node's child under `field`.
fn field_text(node: Node<'_>, field: &str, src: &Source16) -> Option<String> {
    node.child_by_field_name(field).map(|c| src.text(c))
}

/// The macro written as a statement of `block` whose input `at` is in.
fn statement_around<'t>(block: Node<'t>, at: Node<'t>) -> Option<Node<'t>> {
    let call = ancestors(at)
        .take_while(|n| *n != block)
        .find(|n| n.kind() == MACRO_INVOCATION)?;
    let statement = call.parent().filter(|n| n.kind() == "expression_statement");
    let holder = statement.unwrap_or(call).parent();
    (holder == Some(block)).then_some(call)
}

/// The scope of `holder`, a module or a block, for a name written at `at`. In the input of a macro
/// written as a statement it is the scope without that macro: the name is looked up there as if it
/// stood in the macro's place.
fn scope_around<'s, 't>(
    scopes: &'s mut HashMap<usize, Scope<'t>>,
    macros: &Macros<'t>,
    holder: Node<'t>,
    at: Node<'t>,
    src: &Source16,
) -> &'s Scope<'t> {
    let around = (holder.kind() == BLOCK)
        .then(|| statement_around(holder, at))
        .flatten();
    scopes
        .entry(around.unwrap_or(holder).id())
        .or_insert_with(|| scope_without(holder, around, src, macros))
}

/// The items a module body, a file or a block declares, by name.
fn scope_of<'t>(holder: Node<'t>, src: &Source16, macros: &Macros<'t>) -> Scope<'t> {
    scope_without(holder, None, src, macros)
}

/// `scope_of`, but for what the macro `without` may add.
fn scope_without<'t>(
    holder: Node<'t>,
    without: Option<Node<'t>>,
    src: &Source16,
    macros: &Macros<'t>,
) -> Scope<'t> {
    let mut scope = Scope::default();
    for raw in named(holder) {
        // A macro invocation in a block is written as a statement.
        let item = match named(raw).first() {
            Some(&m) if raw.kind() == "expression_statement" && m.kind() == MACRO_INVOCATION => m,
            _ => raw,
        };
        let name = field_text(item, "name", src);
        match item.kind() {
            "function_item" => add(&mut scope.values, name, Binding::Function(item)),
            "struct_item" => {
                add(&mut scope.types, name.clone(), Binding::Type(item));
                // A tuple struct's name is a function too; a unit struct's is a constant.
                let value = if is_tuple_struct(item) {
                    Binding::TupleStruct(item)
                } else {
                    Binding::Other
                };
                add(&mut scope.values, name, value);
            }
            "enum_item" => add(&mut scope.types, name, Binding::Enum(item)),
            "union_item" | "type_item" => add(&mut scope.types, name, Binding::Type(item)),
            TRAIT_ITEM => add(&mut scope.types, name, Binding::Trait(item)),
            MOD_ITEM => add(&mut scope.types, name, Binding::Module(item)),
            "const_item" | "static_item" => add(&mut scope.values, name, Binding::Data(item)),
            "extern_crate_declaration" => {
                let alias = field_text(item, "alias", src).or(name);
                add(&mut scope.types, alias, Binding::Other);
            }
            "use_declaration" => {
                for brought in used(item, src) {
                    match brought.name {
                        None => {
                            scope.open = true;
                            scope.globs.push(item);
                        }
                        name => {
                            add(&mut scope.values, name.clone(), Binding::Used(item));
                            add(&mut scope.types, name, Binding::Used(item));
                        }
                    }
                }
            }
            EXTERN_BLOCK => {
                let body = item.child_by_field_name("body").unwrap_or(item);
                for f in named(body) {
                    add(
                        &mut scope.values,
                        field_text(f, "name", src),
                        Binding::Other,
                    );
                }
            }
            MACRO_INVOCATION if Some(item) != without => {
                if holder.kind() == BLOCK {
                    let added = macros.added_by(item, src);
                    scope.open |= added.items;
                    scope.locals.extend(added.locals);
                    scope.standard.extend(added.standard);
                } else {
                    scope.open = true;
                }
                scope.macros.push(file_included(item, src));
            }
            _ => {}
        }
    }
    scope
}

/// Whether a node is a module's own scope: the file, or the body of a `mod` (items/modules.html).
fn is_module_scope(n: Node<'_>) -> bool {
    n.kind() == "source_file"
        || (n.kind() == "declaration_list" && n.parent().is_some_and(|p| p.kind() == MOD_ITEM))
}

/// The generic parameters an item declares (items/generics.html).
fn generic_names(item: Node<'_>, src: &Source16) -> Vec<String> {
    item.child_by_field_name("type_parameters")
        .map(|params| {
            named(params)
                .into_iter()
                .filter_map(|p| field_text(p, "name", src))
                .collect()
        })
        .unwrap_or_default()
}

/// Whether a public item is `pub` with no restriction (visibility-and-privacy.html).
fn is_pub(item: Node<'_>, src: &Source16) -> bool {
    named(item)
        .iter()
        .any(|c| c.kind() == "visibility_modifier" && src.text(*c) == "pub")
}

/// The type an implementation's or a trait's items belong to.
#[derive(Clone)]
struct Member {
    name: String,
    symbol: Option<usize>,
    exported: bool,
}

/// Where a node is visited: `scope` is the node a call here belongs to, `container` what holds a
/// node made here, `owner` the nearest named node, `prefix` what a module's items are named
/// through, `in_block` set inside a function's body, `member` the type an implementation's or
/// a trait's items belong to, and `in_test` set in an item the file marks as test code.
#[derive(Clone)]
struct Around {
    scope: usize,
    container: usize,
    owner: usize,
    prefix: String,
    in_block: bool,
    member: Option<Member>,
    in_test: bool,
}

/// What a call edge is: its name, position, hint and what it calls.
#[derive(Default)]
struct Mark {
    name: String,
    pos: usize,
    hint: Option<String>,
    called: Called,
}

/// What a call calls: a symbol of the file, or with none the module and the name that another module
/// may declare it by.
#[derive(Default)]
struct Called {
    target: Option<usize>,
    through: Option<(String, String)>,
    unless_included: bool,
}

impl Called {
    fn is_proven(&self) -> bool {
        self.target.is_some() || self.through.is_some()
    }
}

/// A symbol of the file a name is, with whether it is one `unless_included`
/// (`ExtractedEdge::unless_included`).
type Target = (usize, bool);

/// The edges of one kind a file makes, one for each key. Of two with one key the first is kept, but
/// for one that rests on the standard library's macros, where another does not.
struct Kept<K> {
    edges: Vec<ExtractedEdge>,
    at: HashMap<K, usize>,
}

/// Whether an edge rests on the standard library's macros, as a flag.
fn on_standard(edge: &ExtractedEdge) -> u32 {
    edge.unless_included.unwrap_or(0) & RESTS_ON_STANDARD
}

impl<K: Hash + Eq> Kept<K> {
    fn new() -> Self {
        Self {
            edges: Vec::new(),
            at: HashMap::new(),
        }
    }

    /// Whether the edge of the key, if there is one, rests on no macro of the standard library.
    fn is_sure(&self, key: &K) -> bool {
        let held = self.at.get(key).map(|place| &self.edges[*place]);
        held.is_some_and(|edge| on_standard(edge) == 0)
    }

    fn keep(&mut self, key: K, edge: ExtractedEdge) {
        match self.at.entry(key) {
            Entry::Vacant(place) => {
                place.insert(self.edges.len());
                self.edges.push(edge);
            }
            Entry::Occupied(place) => {
                let held = &mut self.edges[*place.get()];
                if on_standard(held) > on_standard(&edge) {
                    *held = edge;
                }
            }
        }
    }
}

struct RustFile<'a, 't> {
    src: &'a Source16,
    out: &'a mut Collector,
    /// The node each item of the file is, by the item's syntax node.
    node_of: HashMap<usize, usize>,
    scopes: HashMap<usize, Scope<'t>>,
    locals: HashMap<usize, HashSet<String>>,
    pending: Vec<(Node<'t>, usize)>,
    /// The names written as calls in macros' inputs, each with the node a call there belongs to.
    in_macros: Vec<(WrittenCall<'t>, usize)>,
    /// The field each constant or static of a module is, by the item's syntax node.
    data_fields: HashMap<usize, usize>,
    /// The names read as values, each with the node the read belongs to and whether it is written
    /// in a macro's input.
    reads: Vec<(Node<'t>, usize, bool)>,
    /// The `use` declarations, and the implementations of a trait for a type of the file with the
    /// type's symbol, each looked up once every item has its node.
    uses: Vec<Node<'t>>,
    /// The uses of a type, each with the node that writes it, looked up then too.
    type_uses: Vec<(Node<'t>, usize)>,
    /// The uses of a field, looked up then too, among the fields of the file's types.
    field_uses: Vec<FieldUse<'t>>,
    type_fields: FieldsOfTypes<'t>,
    /// The modules a `use` path starts at by a name of its scope, each with the path it has in an
    /// edition before 2018, and the paths written in another way (`roots_given`).
    from_root: Vec<(String, String)>,
    not_from_root: Vec<String>,
    implementations: Vec<(Node<'t>, usize)>,
    /// The macros the file writes and imports.
    macros: Macros<'t>,
    /// The macros the lookups of the edge being written took for the standard library's, and those
    /// of every edge before it.
    assumed_here: BTreeSet<&'static str>,
    assumed: BTreeSet<&'static str>,
}

impl<'a, 't> RustFile<'a, 't> {
    fn new(src: &'a Source16, out: &'a mut Collector) -> Self {
        Self {
            src,
            out,
            node_of: HashMap::new(),
            scopes: HashMap::new(),
            locals: HashMap::new(),
            pending: Vec::new(),
            in_macros: Vec::new(),
            data_fields: HashMap::new(),
            reads: Vec::new(),
            uses: Vec::new(),
            type_uses: Vec::new(),
            field_uses: Vec::new(),
            type_fields: HashMap::new(),
            from_root: Vec::new(),
            not_from_root: Vec::new(),
            implementations: Vec::new(),
            macros: Macros::default(),
            assumed_here: BTreeSet::new(),
            assumed: BTreeSet::new(),
        }
    }

    /// What the edge just looked up rests on (`ExtractedEdge::unless_included`): with `alone`, that no
    /// `include!` takes the file in, and that the macros its lookups passed are the standard library's.
    fn rests_on(&mut self, alone: bool) -> Option<u32> {
        let passed = std::mem::take(&mut self.assumed_here);
        let standard = if passed.is_empty() {
            0
        } else {
            RESTS_ON_STANDARD
        };
        self.assumed.extend(passed);
        Some(u32::from(alone) | standard).filter(|rests| *rests != 0)
    }

    fn text(&self, node: Node<'_>) -> String {
        self.src.text(node)
    }

    fn extract(mut self, root: Node<'t>) {
        let at = Around {
            scope: 0,
            container: 0,
            owner: 0,
            prefix: String::new(),
            in_block: false,
            member: None,
            in_test: false,
        };
        self.visit(root, &at);
        for (call, scope) in std::mem::take(&mut self.pending) {
            self.assumed_here.clear();
            let mark = self.mark_of(call);
            let called = mark.called;
            let rests = called
                .is_proven()
                .then(|| self.rests_on(called.unless_included));
            self.out.call(
                scope,
                &mark.name,
                start_line(call),
                CallAt {
                    hint: mark.hint,
                    bound: Some("value"),
                    pos: mark.pos,
                    target: called.target,
                    key: called.through.map(|(module, name)| vec![module, name]),
                    unless_included: rests.flatten(),
                    ..Default::default()
                },
            );
        }
        // A name in a macro's input is a call only by its shape: the tool says whether it is one.
        // Its target is what the file's scopes give for the name, else what a call written as code
        // there has: a candidate and no proof, since no rule says the macro makes a call of it, or
        // declares no item of the name itself.
        for (call, scope) in std::mem::take(&mut self.in_macros) {
            let name = call.name;
            let text = self.text(name);
            self.assumed_here.clear();
            let own = self.own_target(name, &text, &call.written, true);
            let called = match own {
                Some((row, _)) => Called {
                    target: Some(row),
                    ..Default::default()
                },
                None if call.is_of_around => self.called(name, &text, &call.written),
                None => Called::default(),
            };
            let rests = own.is_none() && called.is_proven();
            let rests = rests.then(|| self.rests_on(called.unless_included));
            self.out.call(
                scope,
                &text,
                start_line(name),
                CallAt {
                    bound: Some("value"),
                    pos: start(name),
                    target: called.target,
                    key: called.through.map(|(module, name)| vec![module, name]),
                    unless_included: rests.flatten(),
                    in_macro: Some(1),
                    ..Default::default()
                },
            );
        }
        // A symbol has one edge to what it reads, however often it reads it; a read written as
        // code comes before one a macro's input only has the shape of. The latter stands beside one
        // that rests on the standard library's macros, for the layer to take where that is not proven.
        let mut reads = std::mem::take(&mut self.reads);
        reads.sort_by_key(|(_, _, in_macro)| *in_macro);
        let mut kept = Kept::new();
        for (name, scope, in_macro) in reads {
            // A path of more than one name is written from a module.
            let last = name.child_by_field_name("name").unwrap_or(name);
            let text = self.text(last);
            self.assumed_here.clear();
            let own = (last == name).then(|| self.read_target(name, &text, in_macro));
            let edge = ExtractedEdge {
                src: scope,
                kind: VALUE_REFERENCE.to_string(),
                line: start_line(last),
                pos: Some(start(last)),
                in_macro: in_macro.then_some(1),
                ..Default::default()
            };
            if let Some((target, unless_included)) = own.flatten() {
                let edge = ExtractedEdge {
                    dst_name: text,
                    target: Some(target),
                    unless_included: self.rests_on(unless_included),
                    ..edge
                };
                if !(in_macro && kept.is_sure(&(scope, false, Ok(target)))) {
                    kept.keep((scope, in_macro, Ok(target)), edge);
                }
            } else if let Some(((module, original), unless_included)) =
                self.used_from(name, in_macro, Space::Values)
            {
                // The resolver finds what another module, or a `use` of this one, gives.
                let edge = ExtractedEdge {
                    dst_name: original.clone(),
                    hint: Some(module.clone()),
                    unless_included: self.rests_on(unless_included),
                    ..edge
                };
                let from = Err((module, original));
                if !(in_macro && kept.is_sure(&(scope, false, from.clone()))) {
                    kept.keep((scope, in_macro, from), edge);
                }
            }
        }
        for edge in kept.edges {
            self.out.push_edge(edge);
        }
        for (item, of) in std::mem::take(&mut self.implementations) {
            self.implementation(item, of);
        }
        // After the heritage clauses: a type a symbol names both ways has the edge of one.
        self.write_type_uses();
        self.write_field_uses();
        for declaration in std::mem::take(&mut self.uses) {
            self.use_given(declaration);
        }
        for given in self.macros.given(&self.assumed, self.src) {
            self.out.export(given);
        }
        self.file_given(root);
        self.roots_given();
    }

    /// Each declaration is its own symbol, by its place: two items of one name stay two.
    #[allow(clippy::too_many_arguments)]
    fn symbol_of(
        &mut self,
        kind: &str,
        name: String,
        item: Node<'_>,
        parent: usize,
        exported: bool,
        nested: bool,
        signature: Option<String>,
        in_test: bool,
    ) -> usize {
        let key = format!("{kind}\u{0}{}\u{0}{name}", start(item));
        let symbol = ExtractedSymbol {
            kind: kind.to_string(),
            qualified_name: name,
            signature: signature.unwrap_or_else(|| match item.kind() {
                kind if FUNCTION_ITEMS.contains(&kind) => {
                    callable_signature(item, self.src, COMMENT_TYPES)
                }
                _ => signature_of(item, self.src, COMMENT_TYPES),
            }),
            doc: doc_above(item, self.src),
            start_line: item_start(item),
            end_line: end_line(item),
            body_hash: normalized_hash_with(item, self.src, RUST_COMMENTS),
            exported: exported.into(),
            parent: Some(parent),
            reach: nested.then(|| "nested".to_string()),
            marked_test: in_test.then_some(1),
            ..Default::default()
        };
        self.out.symbol(symbol, Some(key))
    }

    /// The type item of the scope around it that the implementation `imp` is for, with whether it is
    /// proven: the one of its name, or of several, as `cfg` writes them, the one that is there in each
    /// build with the implementation. Where none or more than one is, the first, and no proof.
    fn implemented_item(&self, imp: Node<'t>) -> Option<(Node<'t>, bool)> {
        let written = impl_self(imp).filter(|s| s.kind() == "type_identifier")?;
        let name = self.text(written);
        let items: Vec<Node<'t>> = named(imp.parent()?)
            .into_iter()
            .filter(|c| {
                (TYPE_ITEMS.contains(&c.kind()) || c.kind() == TRAIT_ITEM)
                    && field_text(*c, "name", self.src).as_deref() == Some(name.as_str())
            })
            .collect();
        if let [only] = items.as_slice() {
            return Some((*only, true));
        }
        let mut there = items.iter().filter(|i| is_there_with(**i, imp, self.src));
        match (there.next(), there.next()) {
            (Some(one), None) => Some((*one, true)),
            _ => items.first().map(|first| (*first, false)),
        }
    }

    /// The name of a closure: the call it is passed to, else its line.
    fn closure_label(&self, closure: Node<'_>) -> String {
        let called = closure
            .parent()
            .filter(|a| a.kind() == "arguments")
            .and_then(|a| a.parent())
            .filter(|c| c.kind() == "call_expression")
            .and_then(|c| callee(c).name());
        match called {
            Some(name) => format!("callback of `{}`", self.text(name)),
            None => format!("function at line {}", start_line(closure)),
        }
    }

    fn visit(&mut self, node: Node<'t>, at: &Around) {
        let mut inner: Option<Around> = None;
        let t = node.kind();
        self.macros.read(node, self.src);
        if matches!(t, "attribute" | TOKEN_TREE | MOD_ITEM) {
            self.files_named(node);
        } else if is_module_scope(node) {
            self.macros_called(node);
        }
        if matches!(t, MACRO_INVOCATION | TOKEN_TREE) {
            self.files_taken_in(node);
        }
        // What an item holds is test code when the item is, at any depth.
        let marked;
        let at = if !at.in_test
            && (t.ends_with("_item") || t == "source_file")
            && marks_test(node, self.src)
        {
            marked = Around {
                in_test: true,
                ..at.clone()
            };
            &marked
        } else {
            at
        };
        if t == MOD_ITEM && node.child_by_field_name("body").is_none() {
            self.file_loaded(node, at.in_test);
        }
        let name = field_text(node, "name", self.src).filter(|n| !n.is_empty());
        let qualified = |own: &str| {
            if at.in_block {
                own.to_string()
            } else {
                format!("{}{own}", at.prefix)
            }
        };
        let grand = node.parent().and_then(|p| p.parent());
        let grand_kind = grand.map(|g| g.kind());
        if FUNCTION_ITEMS.contains(&t) {
            // A function in an external block is a declaration whose code is elsewhere: no node.
            if let Some(name) = name.as_deref().filter(|_| grand_kind != Some(EXTERN_BLOCK)) {
                let symbol = match &at.member {
                    Some(member)
                        if grand_kind == Some(IMPL_ITEM) || grand_kind == Some(TRAIT_ITEM) =>
                    {
                        // An associated function is a member of the type its implementation is for, or of its trait.
                        let exported = if grand_kind == Some(TRAIT_ITEM) {
                            member.exported
                        } else {
                            is_pub(node, self.src)
                        };
                        let parent = member.symbol.unwrap_or(0);
                        let full = format!("{}.{name}", member.name);
                        self.symbol_of(
                            labels::METHOD,
                            full,
                            node,
                            parent,
                            exported,
                            false,
                            None,
                            at.in_test,
                        )
                    }
                    _ => self.symbol_of(
                        labels::FUNCTION,
                        qualified(name),
                        node,
                        at.container,
                        is_pub(node, self.src),
                        at.in_block,
                        None,
                        at.in_test,
                    ),
                };
                self.node_of.insert(node.id(), symbol);
                inner = Some(Around {
                    scope: symbol,
                    container: symbol,
                    owner: symbol,
                    in_block: true,
                    member: None,
                    ..at.clone()
                });
            }
        } else if TYPE_ITEMS.contains(&t)
            || t == TRAIT_ITEM
            || (t == MOD_ITEM && node.child_by_field_name("body").is_some())
        {
            if let Some(name) = name.as_deref() {
                let own = qualified(name);
                let exported = is_pub(node, self.src);
                let symbol = self.symbol_of(
                    labels::TYPE,
                    own.clone(),
                    node,
                    at.container,
                    exported,
                    at.in_block,
                    None,
                    at.in_test,
                );
                self.node_of.insert(node.id(), symbol);
                // A named field of a struct or a union is a field of its type; a tuple struct's
                // fields have no names, and a type inside a block has no field nodes.
                let fields = node.child_by_field_name("body");
                if let Some(fields) = fields.filter(|f| {
                    FIELD_HOLDERS.contains(&t)
                        && f.kind() == "field_declaration_list"
                        && !in_block_expression(node)
                }) {
                    for f in named(fields) {
                        if f.kind() != "field_declaration" {
                            continue;
                        }
                        let Some(field) = field_text(f, "name", self.src).filter(|n| !n.is_empty())
                        else {
                            continue;
                        };
                        let signature = clip(&one_line(&self.text(f)), SIGNATURE_MAX);
                        let pub_field = is_pub(f, self.src);
                        let row = self.symbol_of(
                            labels::FIELD,
                            format!("{own}.{field}"),
                            f,
                            symbol,
                            pub_field,
                            false,
                            Some(signature),
                            at.in_test || marks_test(f, self.src),
                        );
                        let declared = self.type_fields.entry((symbol, field)).or_default();
                        declared.push((f, row));
                    }
                }
                // A module's items are named through it, as a type's members are; a trait's are its members.
                inner = Some(Around {
                    scope: symbol,
                    container: symbol,
                    owner: symbol,
                    prefix: format!("{own}."),
                    in_block: false,
                    member: (t == TRAIT_ITEM).then(|| Member {
                        name: own.clone(),
                        symbol: Some(symbol),
                        exported,
                    }),
                    in_test: at.in_test,
                });
            }
        } else if t == IMPL_ITEM {
            // An implementation's items are members of its type: named through it, and held by it
            // when the scope the implementation is written in declares that type, else by the file.
            let type_name = match impl_self(node) {
                None => String::new(),
                Some(s) if s.kind() == "scoped_type_identifier" => {
                    field_text(s, "name", self.src).unwrap_or_else(|| self.text(s))
                }
                Some(s) => one_line(&self.text(s)),
            };
            let declared = self.implemented_item(node);
            let symbol = declared.and_then(|(d, _)| self.node_of.get(&d.id()).copied());
            if let Some(of) = symbol {
                self.implementations.push((node, of));
            }
            let member_name = match symbol {
                Some(s) => self.out_symbol_name(s),
                None => type_name,
            };
            inner = Some(Around {
                scope: symbol.unwrap_or(at.scope),
                member: Some(Member {
                    name: member_name,
                    symbol,
                    exported: false,
                }),
                ..at.clone()
            });
        } else if DATA_ITEMS.contains(&t)
            && node.parent().is_some_and(|p| p.kind() == "source_file")
        {
            // A constant or a static at a file's top level is a global variable; a call in its value belongs to it.
            if let Some(name) = name {
                let exported = is_pub(node, self.src);
                let symbol = self.symbol_of(
                    labels::GLOBAL_VARIABLE,
                    name,
                    node,
                    0,
                    exported,
                    false,
                    None,
                    at.in_test,
                );
                self.node_of.insert(node.id(), symbol);
                inner = Some(Around {
                    scope: symbol,
                    owner: symbol,
                    ..at.clone()
                });
            }
        } else if DATA_ITEMS.contains(&t)
            && name.as_deref().is_some_and(|n| n != UNNAMED)
            && node
                .parent()
                .is_some_and(|p| p.kind() == "declaration_list")
            && grand_kind.is_some_and(|g| DATA_FIELD_HOLDERS.contains(&g))
            && !in_block_expression(node)
        {
            // A constant or a static of a module is a field of the module; an associated constant
            // is a field of the type or the trait. A call in its value still belongs to what holds it.
            let name = name.unwrap_or_default();
            let exported = is_pub(node, self.src);
            if grand_kind == Some(MOD_ITEM) {
                let own = qualified(&name);
                let field = self.symbol_of(
                    labels::FIELD,
                    own,
                    node,
                    at.container,
                    exported,
                    false,
                    None,
                    at.in_test,
                );
                self.data_fields.insert(node.id(), field);
            } else if let Some(member) = &at.member {
                let exported = if grand_kind == Some(TRAIT_ITEM) {
                    member.exported
                } else {
                    exported
                };
                let full = format!("{}.{name}", member.name);
                let parent = member.symbol.unwrap_or(0);
                self.symbol_of(
                    labels::FIELD,
                    full,
                    node,
                    parent,
                    exported,
                    false,
                    None,
                    at.in_test,
                );
            }
        } else if t == "closure_expression" {
            // A closure is a function with no name, owned by the nearest named node.
            let symbol = ExtractedSymbol {
                kind: labels::FUNCTION.to_string(),
                qualified_name: self.closure_label(node),
                signature: signature_of(node, self.src, COMMENT_TYPES),
                doc: String::new(),
                start_line: start_line(node),
                end_line: end_line(node),
                body_hash: normalized_hash_with(node, self.src, RUST_COMMENTS),
                exported: 0,
                parent: Some(at.container),
                unnamed: Some(1),
                owner: Some(at.owner),
                marked_test: at.in_test.then_some(1),
                ..Default::default()
            };
            let symbol = self
                .out
                .symbol(symbol, Some(format!("closure\u{0}{}", start(node))));
            inner = Some(Around {
                scope: symbol,
                container: symbol,
                ..at.clone()
            });
        } else if t == "use_declaration" {
            self.uses.push(node);
        } else if t == "call_expression" {
            self.pending.push((node, at.scope));
        } else if t == MACRO_INVOCATION {
            if let Some(input) = named(node).into_iter().find(|c| c.kind() == TOKEN_TREE) {
                let written = names_written(input, self.src);
                for call in written.calls {
                    self.in_macros.push((call, at.scope));
                }
                for name in written.reads {
                    self.reads.push((name, at.scope, true));
                }
                // The tool alone says whether the macro reads the name as a field.
                for (name, is_write) in written.fields {
                    self.field_uses.push(FieldUse {
                        name,
                        owner: at.scope,
                        is_write,
                        of: Of::Object,
                    });
                }
            }
        } else if matches!(t, "identifier" | "scoped_identifier") && is_read(node) {
            self.reads.push((node, at.scope, false));
        } else if is_type_use(node) {
            self.type_uses.push((node, at.scope));
        } else {
            self.field_uses_at(node, at.scope);
        }
        // An item is in scope in its whole module or block, before its declaration too: the
        // implementations come after the types they are for.
        let inner = inner.as_ref().unwrap_or(at);
        let kids = named(node);
        for &c in kids.iter().filter(|c| c.kind() != IMPL_ITEM) {
            self.visit(c, inner);
        }
        for &c in kids.iter().filter(|c| c.kind() == IMPL_ITEM) {
            self.visit(c, inner);
        }
    }

    fn out_symbol_name(&mut self, index: usize) -> String {
        self.out.symbol_mut(index).qualified_name.clone()
    }

    /// Whether a local variable of the name, bound in the outermost function, closure or data item
    /// around `node`, hides every item of it (names/scopes.html#pattern-binding-scopes).
    fn bound_locally(&mut self, node: Node<'t>, name: &str) -> bool {
        let top = iter::once(node)
            .chain(ancestors(node))
            .filter(|n| {
                FUNCTION_ITEMS.contains(&n.kind())
                    || n.kind() == "closure_expression"
                    || DATA_ITEMS.contains(&n.kind())
            })
            .last();
        let Some(top) = top else { return false };
        let src = self.src;
        self.locals
            .entry(top.id())
            .or_insert_with(|| local_names(top, src))
            .contains(name)
    }

    /// Whether a generic parameter of an item around `node` is named `name`.
    fn generic_around(&self, node: Node<'_>, name: &str) -> bool {
        iter::once(node)
            .chain(ancestors(node))
            .any(|n| generic_names(n, self.src).iter().any(|g| g == name))
    }

    /// What a one-segment path names where it is written (names/name-resolution.html): the items
    /// of each block around it, innermost first, then the items of its module. `None` when no
    /// scope proves one binding. With `past_open`, a block that may hold a name it does not write
    /// out, by a glob import or a macro invocation, does not end the lookup: what is found is then
    /// a candidate, and no proof.
    fn lookup(
        &mut self,
        node: Node<'t>,
        name: &str,
        space: Space,
        past_open: bool,
    ) -> Option<Binding<'t>> {
        sole(self.bindings(node, name, space, past_open))
    }

    /// Every item of the name in the first scope that declares it, as `lookup` goes through them.
    fn bindings(
        &mut self,
        node: Node<'t>,
        name: &str,
        space: Space,
        past_open: bool,
    ) -> &[Binding<'t>] {
        for n in ancestors(node) {
            let module = is_module_scope(n);
            if n.kind() != BLOCK && !module {
                continue;
            }
            let src = self.src;
            let scope = scope_around(&mut self.scopes, &self.macros, n, node, src);
            if !scope.named(name, space).is_empty() {
                let held = scope_around(&mut self.scopes, &self.macros, n, node, src);
                return held.named(name, space);
            }
            if (scope.may_hold(name, space) && !past_open) || module {
                return &[];
            }
            if !past_open {
                self.assumed_here.extend(&scope.standard);
            }
        }
        &[]
    }

    /// What a name alone, read or called, names where it is written: as `lookup` finds it, but for
    /// an item that some build with the node leaves out. Such an item hides nothing, so it is the
    /// one only where no scope further out declares the name, none may hold it unwritten, and the
    /// prelude has none. With `past_open`, a macro in a block may still give it. With the item,
    /// whether the lookup came to rest on the whole of the file for such an item, so that it is
    /// proven `unless_included`.
    fn lookup_used(
        &mut self,
        node: Node<'t>,
        name: &str,
        space: Space,
        past_open: bool,
    ) -> Option<(Binding<'t>, bool)> {
        let mut found = None;
        let mut of_file = false;
        for n in ancestors(node) {
            let module = is_module_scope(n);
            if n.kind() != BLOCK && !module {
                continue;
            }
            let src = self.src;
            let scope = scope_around(&mut self.scopes, &self.macros, n, node, src);
            match (scope.named(name, space), found) {
                ([], None) if scope.may_hold(name, space) && !past_open => return None,
                ([], _) => {}
                ([one], None) if !one.may_be_missing(node, src) => {
                    return Some((*one, false));
                }
                ([one], None) => found = Some(*one),
                _ => return None,
            }
            let may_hold = scope.may_hold(name, space) && (module || !past_open);
            if found.is_some() && (!scope.globs.is_empty() || may_hold) {
                return None;
            }
            if !past_open {
                self.assumed_here.extend(&scope.standard);
            }
            if module {
                of_file = n.kind() == "source_file";
                break;
            }
        }
        let prelude = match space {
            Space::Values => PRELUDE_VALUES,
            Space::Types => PRELUDE_TYPES,
        };
        found
            .filter(|_| !prelude.contains(&name))
            .map(|item| (item, of_file))
    }

    /// `lookup_used`, then, for a name that no scope declares, what a glob import of its module takes
    /// from a module of the file. A type's use asks the resolver for the latter, which follows a glob
    /// into other files too.
    fn lookup_given(
        &mut self,
        node: Node<'t>,
        name: &str,
        space: Space,
        past_open: bool,
    ) -> Option<(Binding<'t>, bool)> {
        let found = self.lookup_used(node, name, space, past_open);
        if found.is_some() || past_open {
            return found;
        }
        self.given_by_glob(node, name, space)
    }

    /// The type item of the file `Self` names around a node; `None` outside an implementation, when
    /// the file does not declare its type, or when it is not proven which of two it is for.
    fn self_item(&self, node: Node<'t>) -> Option<Node<'t>> {
        for n in ancestors(node) {
            if n.kind() == TRAIT_ITEM {
                return None;
            }
            if n.kind() == IMPL_ITEM {
                let declared = self.implemented_item(n);
                return declared.filter(|(_, is_proven)| *is_proven).map(|(d, _)| d);
            }
        }
        None
    }

    /// Whether the enum item has a variant `name` written with fields in parentheses, a
    /// constructor function (items/enumerations.html).
    fn has_tuple_variant(&self, item: Node<'_>, name: &str) -> bool {
        let body = item.child_by_field_name("body").unwrap_or(item);
        named(body).iter().any(|v| {
            v.kind() == "enum_variant"
                && field_text(*v, "name", self.src).as_deref() == Some(name)
                && v.child_by_field_name("body")
                    .is_some_and(|b| b.kind() == "ordered_field_declaration_list")
        })
    }

    fn mark_of(&mut self, call: Node<'t>) -> Mark {
        let c = callee(call);
        let (name_node, path) = match c {
            Callee::None(at) => {
                return Mark {
                    name: clip(&one_line(&self.text(at)), CALLEE_TEXT_MAX),
                    pos: start(call),
                    ..Default::default()
                };
            }
            Callee::Method { name, on } => {
                return Mark {
                    name: self.text(name),
                    pos: start(name),
                    hint: Some(member_hint(&self.text(on))),
                    ..Default::default()
                };
            }
            Callee::Bare(name) => (name, None),
            Callee::Path { name, path } => (name, Some(path)),
        };
        let pos = start(name_node);
        let name = self.text(name_node);
        let hint = path.map(|path| member_hint(&self.text(path)));
        let written = match path {
            None => Written::Bare,
            Some(path) if matches!(path.kind(), "identifier" | "self") => {
                Written::In(vec![self.text(path)])
            }
            Some(path) => names_of(path, self.src).map_or(Written::Unproven, Written::In),
        };
        Mark {
            called: self.called(name_node, &name, &written),
            name,
            pos,
            hint,
        }
    }

    /// What the name called at `at` is when it is written as code: what the file's scopes prove, or
    /// what a `use` of theirs or a module's path names.
    fn called(&mut self, at: Node<'t>, name: &str, written: &Written) -> Called {
        if let Some((row, alone)) = self.own_target(at, name, written, false) {
            return Called {
                target: Some(row),
                through: None,
                unless_included: alone,
            };
        }
        let path: &[String] = match written {
            Written::Bare => &[],
            Written::In(path) => path,
            Written::Unproven => return Called::default(),
        };
        let names: Vec<String> = path
            .iter()
            .map(String::as_str)
            .chain([name])
            .map(plain)
            .collect();
        match self.used_along(at, &names, false, Space::Values) {
            Some((through, alone)) => Called {
                target: None,
                through: Some(through),
                unless_included: alone,
            },
            None => Called::default(),
        }
    }

    /// The symbol of the file that the name called at `at` is, by its scopes: a name alone, or a
    /// variant of an enum. `in_macro` as `lookup_called` reads it.
    fn own_target(
        &mut self,
        at: Node<'t>,
        name: &str,
        written: &Written,
        in_macro: bool,
    ) -> Option<Target> {
        match written {
            Written::Bare => self.value_target(at, name, in_macro),
            Written::In(path) => match path.as_slice() {
                [owner] => self.variant_target(at, owner, name, in_macro),
                _ => None,
            },
            Written::Unproven => None,
        }
    }

    /// The item a name called at `at` is. In a macro's input it is a candidate and no proof, so an
    /// item that some builds leave out is one too.
    fn lookup_called(
        &mut self,
        at: Node<'t>,
        name: &str,
        space: Space,
        in_macro: bool,
    ) -> Option<(Binding<'t>, bool)> {
        if in_macro {
            let candidate = self.lookup(at, name, space, true);
            candidate.map(|item| (item, false))
        } else {
            self.lookup_given(at, name, space, false)
        }
    }

    /// The node a one-segment path called at `at` names, when the file's scopes prove one;
    /// `in_macro` as `lookup_called` reads it.
    fn value_target(&mut self, at: Node<'t>, name: &str, in_macro: bool) -> Option<Target> {
        if name == SELF_TYPE {
            // `Self(…)` in an implementation for a tuple struct of the file constructs that struct.
            self.self_item(at)
                .filter(|item| is_tuple_struct(*item))
                .and_then(|item| self.target_at(item, self.is_alone_for(item, at)))
        } else if self.bound_locally(at, name) {
            // A local variable of the name hides every item of it.
            None
        } else {
            // A function resolves to itself; a tuple struct's constructor to the struct; a
            // global variable to its node.
            match self.lookup_called(at, name, Space::Values, in_macro) {
                Some((
                    Binding::Function(item) | Binding::TupleStruct(item) | Binding::Data(item),
                    alone,
                )) => self.target_at(item, alone),
                _ => None,
            }
        }
    }

    fn target_at(&self, item: Node<'t>, alone: bool) -> Option<Target> {
        self.node_of.get(&item.id()).map(|&row| (row, alone))
    }

    /// Whether `item`, the type of the implementation around `at`, is an item of the file's own
    /// module that some build with `at` leaves out: it is then that type `unless_included`.
    fn is_alone_for(&self, item: Node<'t>, at: Node<'t>) -> bool {
        let is_of_file = ancestors(item)
            .find(|n| is_module_scope(*n))
            .is_some_and(|n| n.kind() == "source_file");
        is_of_file && is_conditional(item, self.src) && !is_there_with(item, at, self.src)
    }

    /// The node a one-segment path read as a value at `at` names, when the file's scopes prove
    /// one: a function, a tuple struct, whose name is its constructor, or a constant or a static of
    /// the file or of the module the read is in. A local variable or a generic parameter of the
    /// name hides the items. In a macro's input (`in_macro`) what is found is a candidate, as for
    /// a call there, and only a function, a constant or a static: a tuple struct's name is as often
    /// written as a type.
    fn read_target(&mut self, at: Node<'t>, name: &str, in_macro: bool) -> Option<Target> {
        if self.bound_locally(at, name) || self.generic_around(at, name) {
            return None;
        }
        let (found, alone) = self.lookup_given(at, name, Space::Values, in_macro)?;
        match found {
            Binding::Function(item) => self.target_at(item, alone),
            Binding::TupleStruct(item) if !in_macro => self.target_at(item, alone),
            Binding::Data(item) => self
                .node_of
                .get(&item.id())
                .or_else(|| self.data_fields.get(&item.id()))
                .map(|&row| (row, alone)),
            _ => None,
        }
    }

    /// `E::V(…)` called at `at`, where `E` is an enum of the file and `V` its tuple variant,
    /// constructs the enum; `Self::V(…)` in its implementation too. `in_macro` as `lookup_called` reads it.
    fn variant_target(
        &mut self,
        at: Node<'t>,
        owner: &str,
        name: &str,
        in_macro: bool,
    ) -> Option<Target> {
        let found = if owner == SELF_TYPE {
            let item = self.self_item(at);
            item.map(|item| (item, self.is_alone_for(item, at)))
        } else if !self.generic_around(at, owner) {
            match self.lookup_called(at, owner, Space::Types, in_macro) {
                Some((Binding::Enum(item), alone)) => Some((item, alone)),
                _ => None,
            }
        } else {
            None
        };
        found
            .filter(|(i, _)| i.kind() == "enum_item" && self.has_tuple_variant(*i, name))
            .and_then(|(i, alone)| self.target_at(i, alone))
    }
}
