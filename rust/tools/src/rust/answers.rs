//! rust-analyzer's answers for the graph's calls, read from its output. For each call the built-in
//! parser found, the symbol rust-analyzer gives at the call's name is:
//! - resolved, when it is defined in the repo, at one place, and that place is one node of the
//!   graph: in the same file, of the same name, its lines holding the definition; when two hold
//!   it, the one that starts on its line. An enum's variant resolves to its enum, and a tuple
//!   struct's name is the struct;
//! - external, when it belongs to no package of the repo;
//! - unresolved, otherwise, with the reason rust-analyzer's facts give.
//!
//! A name written as a call in a macro's input is a call when the symbol at it is a function or a
//! method, and is then answered as above; any other name there is dropped.
//!
//! A use of a field is answered with the field's node where the symbol at its name is a field
//! defined in the repo at one place, in a macro's input too. The files are parsed
//! over their UTF-16 text, as web-tree-sitter parses them, so every offset is the TypeScript one's.
use std::cell::{OnceCell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use code_graph_extract::rust::keywords::RUST_KEYWORDS;
use tree_sitter::{Node, Parser, Tree};

use super::RustAnalyzerOutput;
use super::scip::{
    ENCODING_UTF16, KIND_ENUM_MEMBER, KIND_FIELD, ROLE_DEFINITION, ScipDocument, VALUE_KINDS,
    is_builtin_derive, is_free_function, is_function, is_local, owner_of_type, package_of,
    trait_impl_method, trait_impl_method_descriptor,
};
use crate::contract::{
    AccessAnswer, MayEdgeGroup, ToolAnswer, ToolCall, ToolField, ToolInput, UnresolvedReason,
};

/// PositionEncoding in scip.proto: a character is a UTF-8 byte.
pub const ENCODING_UTF8: u64 = 1;

/// The may edge rule of dispatch to an implementation's method.
pub const OVERRIDE_RULE: &str = "override";

/// A macro invocation (The Rust Reference, "Macros"), as the grammar names its node.
const MACRO_INVOCATION: &str = "macro_invocation";

/// Offsets of each line's start, in UTF-16 code units.
pub fn line_starts(units: &[u16]) -> Vec<usize> {
    let mut out = vec![0];
    out.extend(
        units
            .iter()
            .enumerate()
            .filter(|(_, u)| **u == 10)
            .map(|(i, _)| i + 1),
    );
    out
}

fn is_high(u: u16) -> bool {
    (0xd800..0xdc00).contains(&u)
}

fn is_low(u: u16) -> bool {
    (0xdc00..0xe000).contains(&u)
}

/// The UTF-16 offset of a line's character, counted in the given encoding.
pub fn offset_of(
    units: &[u16],
    starts: &[usize],
    line: usize,
    column: usize,
    encoding: u64,
) -> usize {
    let start = starts.get(line).copied().unwrap_or(units.len());
    if encoding == ENCODING_UTF16 {
        return start + column;
    }
    let mut i = start;
    let mut bytes = 0;
    while bytes < column && i < units.len() {
        let u = units[i];
        let pair = is_high(u) && units.get(i + 1).is_some_and(|n| is_low(*n));
        bytes += if pair {
            4
        } else if u < 0x80 {
            1
        } else if u < 0x800 {
            2
        } else {
            3
        };
        i += if pair { 2 } else { 1 };
    }
    i
}

/// A line and its character, in the given encoding, of a UTF-16 offset.
fn place_of(units: &[u16], starts: &[usize], pos: usize, encoding: u64) -> (u64, u64) {
    let line = starts.partition_point(|s| *s <= pos).saturating_sub(1);
    let start = starts[line];
    if encoding == ENCODING_UTF16 {
        return (line as u64, (pos - start) as u64);
    }
    let end = pos.min(units.len());
    let mut bytes = 0u64;
    let mut i = start;
    while i < end {
        let u = units[i];
        if is_high(u) && i + 1 < end && is_low(units[i + 1]) {
            bytes += 4;
            i += 2;
            continue;
        }
        bytes += if u < 0x80 {
            1
        } else if u < 0x800 {
            2
        } else {
            3
        };
        i += 1;
    }
    (line as u64, bytes)
}

/// The name an identifier is: a raw identifier, `r#fn`, is the name `fn`.
pub fn identifier_name(identifier: &str) -> &str {
    identifier.strip_prefix("r#").unwrap_or(identifier)
}

/// Where a symbol is defined in the repo: its file, the line of its name (1-based), its name, and
/// whether rust-analyzer gives it a kind that holds a value: a field, a constant or a static.
#[derive(Clone, Debug, PartialEq)]
pub struct Definition {
    pub file: String,
    pub line: u32,
    pub name: String,
    pub value: bool,
}

/// rust-analyzer's answer for the name at a place: the definition in the repo it names, an
/// external one, or why there is none.
#[derive(Clone, Debug, PartialEq)]
pub enum Answer {
    Repo(Definition),
    External,
    Unresolved(Option<UnresolvedReason>),
}

/// A node's index, in UTF-16 code units, as web-tree-sitter gives it.
fn start(node: Node) -> usize {
    node.start_byte() / 2
}

fn end(node: Node) -> usize {
    node.end_byte() / 2
}

/// The smallest node over the UTF-16 range, as web-tree-sitter's `descendantForIndex`.
fn descendant(root: Node<'_>, from: usize, to: usize) -> Option<Node<'_>> {
    root.descendant_for_byte_range(from * 2, to * 2)
}

/// A node's text.
fn text_of(node: Node, units: &[u16]) -> String {
    String::from_utf16_lossy(&units[start(node).min(units.len())..end(node).min(units.len())])
}

/// `isNameToken`: a word of a token tree that is a name, an identifier, or a word the parser
/// makes a keyword that is none of Rust's.
fn is_name_token(token: Node, units: &[u16]) -> bool {
    if token.kind() == "identifier" {
        return true;
    }
    if token.child_count() != 0 {
        return false;
    }
    let text = text_of(token, units);
    let mut chars = text.chars();
    let word = chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
    token.kind() == text && word && !RUST_KEYWORDS.contains(text.as_str())
}

/// A callee that is a path: a name, a path with segments, or either with generic arguments.
const PATH_CALLEES: [&str; 3] = ["identifier", "scoped_identifier", "generic_function"];

/// The items a built-in derive may be on.
const DERIVABLE_ITEMS: [&str; 3] = ["struct_item", "enum_item", "union_item"];

/// Comments, which may stand between an item and its attributes.
const COMMENTS: [&str; 2] = ["line_comment", "block_comment"];

/// An assignment, plain or compound, whose `left` is the place it writes.
const ASSIGNMENTS: [&str; 2] = ["assignment_expression", "compound_assignment_expr"];

/// The extent of the call around the name at `pos`, and whether its callee is a path.
struct Extent {
    start: usize,
    end: usize,
    by_path: bool,
}

/// The call expression around the name at `pos`: the whole call; in a macro's input, the name and
/// the group in parentheses after it; else the name.
fn call_extent(root: Node, units: &[u16], pos: usize, length: usize) -> Extent {
    let name = descendant(root, pos, pos + length);
    let mut n = name;
    while let Some(node) = n {
        if node.kind() == "call_expression"
            && let Some(callee) = node.child_by_field_name("function")
            && start(callee) <= pos
            && end(callee) >= pos + length
        {
            return Extent {
                start: start(node),
                end: end(node),
                by_path: PATH_CALLEES.contains(&callee.kind()),
            };
        }
        n = node.parent();
    }
    let args = name
        .filter(|name| {
            is_name_token(*name, units) && name.parent().is_some_and(|p| p.kind() == "token_tree")
        })
        .and_then(|name| name.next_sibling());
    if let Some(args) = args
        && args.kind() == "token_tree"
        && args.child(0).is_some_and(|c| c.kind() == "(")
    {
        return Extent {
            start: pos,
            end: end(args),
            by_path: false,
        };
    }
    Extent {
        start: pos,
        end: pos + length,
        by_path: false,
    }
}

/// The function item a node is in, a closure being part of it.
fn function_around(node: Node<'_>) -> Option<Node<'_>> {
    let mut n = node.parent();
    while let Some(p) = n {
        if p.kind() == "function_item" {
            return Some(p);
        }
        n = p.parent();
    }
    None
}

/// Every node below `node` of the kind, in document order.
fn descendants_of_kind<'t>(node: Node<'t>, kind: &str, into: &mut Vec<Node<'t>>) {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() == kind {
            into.push(child);
        }
        descendants_of_kind(child, kind, into);
    }
}

/// A file of the repo: its UTF-16 text and its lines' starts.
struct Text {
    units: Vec<u16>,
    starts: Vec<usize>,
}

/// rust-analyzer's answers, read from its output for the repo's files.
pub struct Answers<'a> {
    texts: HashMap<&'a str, Text>,
    out: &'a RustAnalyzerOutput,
    /// Every document by its path from the repo's root, in the order first set; a later one of a
    /// path takes the earlier's place.
    documents: Vec<(String, &'a ScipDocument)>,
    document_at: HashMap<String, usize>,
    defined: HashMap<String, Definition>,
    defined_at: HashMap<String, usize>,
    twice: HashSet<String>,
    own_packages: HashSet<String>,
    kinds: HashMap<String, u64>,
    /// The symbols each document gives at each place, but definitions, each once in order.
    at: Vec<HashMap<(u64, u64), Vec<String>>>,
    errors: HashMap<String, Vec<(usize, usize)>>,
    parser: RefCell<Parser>,
    trees: RefCell<HashMap<String, Option<Rc<Tree>>>>,
    implemented: OnceCell<HashMap<String, Vec<Definition>>>,
}

/// The symbols rust-analyzer gives at a name, or the answer when it gives none.
enum Symbols {
    Found(Vec<String>),
    None(Answer),
}

/// What rust-analyzer says of a name written as a call in a macro's input.
pub enum InMacro {
    Call(Answer),
    NotACall,
    Unread,
}

impl<'a> Answers<'a> {
    pub fn new(files: &'a [(String, String)], out: &'a RustAnalyzerOutput) -> Self {
        let texts: HashMap<&str, Text> = files
            .iter()
            .map(|(file, text)| {
                let units: Vec<u16> = text.encode_utf16().collect();
                let starts = line_starts(&units);
                (file.as_str(), Text { units, starts })
            })
            .collect();
        let mut documents: Vec<(String, &ScipDocument)> = Vec::new();
        let mut document_at: HashMap<String, usize> = HashMap::new();
        for (root, docs) in &out.workspaces {
            for doc in docs {
                let path = if root == "." {
                    doc.path.clone()
                } else {
                    format!("{root}/{}", doc.path)
                };
                match document_at.get(&path) {
                    Some(&i) => documents[i].1 = doc,
                    None => {
                        document_at.insert(path.clone(), documents.len());
                        documents.push((path, doc));
                    }
                }
            }
        }
        let mut defined: HashMap<String, Definition> = HashMap::new();
        let mut defined_at: HashMap<String, usize> = HashMap::new();
        let mut twice: HashSet<String> = HashSet::new();
        let mut own_packages: HashSet<String> = HashSet::new();
        let mut kinds: HashMap<String, u64> = HashMap::new();
        for (file, doc) in &documents {
            for (symbol, kind) in &doc.kinds {
                kinds.insert(symbol.clone(), *kind);
            }
            let Some(text) = texts.get(file.as_str()) else {
                continue;
            };
            for o in &doc.occurrences {
                if o.roles & ROLE_DEFINITION == 0 || is_local(&o.symbol) {
                    continue;
                }
                own_packages.insert(package_of(&o.symbol));
                let from = offset_of(
                    &text.units,
                    &text.starts,
                    o.line as usize,
                    o.start as usize,
                    doc.encoding,
                );
                let to = offset_of(
                    &text.units,
                    &text.starts,
                    o.end_line as usize,
                    o.end as usize,
                    doc.encoding,
                );
                let written = String::from_utf16_lossy(&text.units[from.min(to)..to]);
                let line = (o.line + 1) as u32;
                match defined.get(&o.symbol) {
                    None => {
                        defined.insert(
                            o.symbol.clone(),
                            Definition {
                                file: file.clone(),
                                line,
                                name: identifier_name(&written).to_string(),
                                value: VALUE_KINDS.contains(doc.kinds.get(&o.symbol).unwrap_or(&0)),
                            },
                        );
                        defined_at.insert(o.symbol.clone(), from);
                    }
                    Some(prior) if prior.file != *file || prior.line != line => {
                        twice.insert(o.symbol.clone());
                    }
                    Some(_) => {}
                }
            }
        }
        let at = documents
            .iter()
            .map(|(_, doc)| {
                let mut by_place: HashMap<(u64, u64), Vec<String>> = HashMap::new();
                for o in &doc.occurrences {
                    if o.roles & ROLE_DEFINITION != 0 {
                        continue;
                    }
                    let symbols = by_place.entry((o.line, o.start)).or_default();
                    if !symbols.contains(&o.symbol) {
                        symbols.push(o.symbol.clone());
                    }
                }
                by_place
            })
            .collect();
        let mut errors: HashMap<String, Vec<(usize, usize)>> = HashMap::new();
        for e in &out.errors {
            errors
                .entry(e.file.clone())
                .or_default()
                .push((e.start, e.end));
        }
        let mut parser = Parser::new();
        parser
            .set_language(&tree_sitter_rust::LANGUAGE.into())
            .expect("the Rust grammar loads");
        Answers {
            texts,
            out,
            documents,
            document_at,
            defined,
            defined_at,
            twice,
            own_packages,
            kinds,
            at,
            errors,
            parser: RefCell::new(parser),
            trees: RefCell::new(HashMap::new()),
            implemented: OnceCell::new(),
        }
    }

    /// A file's tree, parsed when a rule first reads it; None when it does not parse.
    fn tree_of(&self, file: &str) -> Option<Rc<Tree>> {
        if let Some(tree) = self.trees.borrow().get(file) {
            return tree.clone();
        }
        let tree = self.texts.get(file).and_then(|text| {
            self.parser
                .borrow_mut()
                .parse_utf16_le(&text.units, None)
                .map(Rc::new)
        });
        self.trees
            .borrow_mut()
            .insert(file.to_string(), tree.clone());
        tree
    }

    fn document(&self, file: &str) -> Option<(usize, &'a ScipDocument)> {
        self.document_at
            .get(file)
            .map(|&i| (i, self.documents[i].1))
    }

    fn symbols_at(&self, doc: usize, line: u64, column: u64) -> Option<&Vec<String>> {
        self.at[doc].get(&(line, column))
    }

    /// Whether an error rust-analyzer reports inside the call leaves its answer unproven. A call
    /// whose callee is a path to a free function keeps its answer: no error can change which
    /// function the path names.
    fn in_error(&self, file: &str, pos: usize, length: usize, symbol: &str) -> bool {
        let Some(here) = self.errors.get(file) else {
            return false;
        };
        let (Some(tree), Some(text)) = (self.tree_of(file), self.texts.get(file)) else {
            return true;
        };
        let extent = call_extent(tree.root_node(), &text.units, pos, length);
        if !here
            .iter()
            .any(|(s, e)| *s < extent.end && *e > extent.start)
        {
            return false;
        }
        !(extent.by_path && is_free_function(symbol))
    }

    /// Whether a file is in a workspace rust-analyzer could not index.
    fn in_unindexed(&self, file: &str) -> bool {
        self.out
            .unindexed
            .iter()
            .any(|root| root == "." || file.starts_with(&format!("{root}/")))
    }

    /// Whether the type `type_symbol` names carries a built-in derive of `trait_name`.
    fn derives_builtin(&self, type_symbol: &str, trait_name: &str) -> bool {
        let (Some(definition), Some(&offset)) = (
            self.defined.get(type_symbol),
            self.defined_at.get(type_symbol),
        ) else {
            return false;
        };
        let (Some(text), Some((doc, scip))) = (
            self.texts.get(definition.file.as_str()),
            self.document(&definition.file),
        ) else {
            return false;
        };
        let Some(tree) = self.tree_of(&definition.file) else {
            return false;
        };
        let Some(name) = descendant(tree.root_node(), offset, offset + 1) else {
            return false;
        };
        let Some(item) = name.parent() else {
            return false;
        };
        if !DERIVABLE_ITEMS.contains(&item.kind()) || item.child_by_field_name("name") != Some(name)
        {
            return false;
        }
        let mut a = item.prev_named_sibling();
        while let Some(attr) =
            a.filter(|a| a.kind() == "attribute_item" || COMMENTS.contains(&a.kind()))
        {
            a = attr.prev_named_sibling();
            if attr.kind() != "attribute_item" {
                continue;
            }
            let mut cursor = attr.walk();
            let Some(attribute) = attr
                .named_children(&mut cursor)
                .find(|c| c.kind() == "attribute")
            else {
                continue;
            };
            let Some(args) = attribute.child_by_field_name("arguments") else {
                continue;
            };
            if attribute
                .named_child(0)
                .map(|c| text_of(c, &text.units))
                .as_deref()
                != Some("derive")
            {
                continue;
            }
            let mut ids = Vec::new();
            descendants_of_kind(args, "identifier", &mut ids);
            for id in ids {
                let (line, column) = place_of(&text.units, &text.starts, start(id), scip.encoding);
                if self
                    .symbols_at(doc, line, column)
                    .is_some_and(|symbols| symbols.iter().any(|s| is_builtin_derive(s, trait_name)))
                {
                    return true;
                }
            }
        }
        false
    }

    /// The method of a trait an implementation's header names, the trait's own symbol then the
    /// method's descriptor, and the repo's definitions of it.
    fn implemented_methods(&self) -> &HashMap<String, Vec<Definition>> {
        self.implemented.get_or_init(|| {
            let mut implemented: HashMap<String, Vec<Definition>> = HashMap::new();
            for (i, (file, doc)) in self.documents.iter().enumerate() {
                if !self.texts.contains_key(file.as_str()) {
                    continue;
                }
                for o in &doc.occurrences {
                    if o.roles & ROLE_DEFINITION == 0 || self.twice.contains(&o.symbol) {
                        continue;
                    }
                    let Some(descriptor) = trait_impl_method_descriptor(&o.symbol) else {
                        continue;
                    };
                    let (Some(definition), Some(&offset)) =
                        (self.defined.get(&o.symbol), self.defined_at.get(&o.symbol))
                    else {
                        continue;
                    };
                    if definition.file != *file {
                        continue;
                    }
                    let Some(trait_symbol) = self.implemented_trait(file, i, doc, offset) else {
                        continue;
                    };
                    implemented
                        .entry(format!("{trait_symbol}{descriptor}"))
                        .or_default()
                        .push(definition.clone());
                }
            }
            implemented
        })
    }

    /// The symbol of the trait whose implementation defines the method named at `offset`.
    fn implemented_trait(
        &self,
        file: &str,
        doc: usize,
        scip: &ScipDocument,
        offset: usize,
    ) -> Option<String> {
        let text = self.texts.get(file)?;
        let tree = self.tree_of(file)?;
        let name = descendant(tree.root_node(), offset, offset + 1)?;
        let function = name.parent()?;
        if function.kind() != "function_item" || function.child_by_field_name("name") != Some(name)
        {
            return None;
        }
        let body = function.parent()?;
        let implementation = body.parent()?;
        if body.kind() != "declaration_list"
            || implementation.kind() != "impl_item"
            || implementation.child_by_field_name("body") != Some(body)
        {
            return None;
        }
        let mut trait_node = implementation.child_by_field_name("trait")?;
        if trait_node.kind() == "generic_type" {
            trait_node = trait_node.child_by_field_name("type")?;
        }
        if trait_node.kind() == "scoped_type_identifier" {
            trait_node = trait_node.child_by_field_name("name")?;
        }
        if trait_node.kind() != "type_identifier" {
            return None;
        }
        let (line, column) = place_of(&text.units, &text.starts, start(trait_node), scip.encoding);
        let symbols = self.symbols_at(doc, line, column)?;
        match &symbols[..] {
            [one] if !is_local(one) && one.ends_with('#') => Some(one.clone()),
            _ => None,
        }
    }

    /// A file rust-analyzer gives no document for: one of a workspace it could not index, where it
    /// failed; else one it does not load, where it gives no declaration at all.
    fn not_loaded(&self, file: &str) -> Answer {
        Answer::Unresolved(Some(if self.in_unindexed(file) {
            UnresolvedReason::ToolError
        } else {
            UnresolvedReason::NoDeclaration
        }))
    }

    /// The symbols rust-analyzer gives at the name at `pos`, or why it gives none.
    fn symbols_of(&self, file: &str, pos: usize) -> Symbols {
        let (Some((doc, scip)), Some(text)) = (self.document(file), self.texts.get(file)) else {
            return Symbols::None(self.not_loaded(file));
        };
        let (line, column) = place_of(&text.units, &text.starts, pos, scip.encoding);
        match self.symbols_at(doc, line, column) {
            Some(symbols) => Symbols::Found(symbols.clone()),
            None => Symbols::None(Answer::Unresolved(Some(UnresolvedReason::NoDeclaration))),
        }
    }

    /// The answer for the name at a place.
    pub fn at(&self, file: &str, pos: usize, length: usize) -> Answer {
        let symbols = match self.symbols_of(file, pos) {
            Symbols::None(answer) => return answer,
            Symbols::Found(symbols) => symbols,
        };
        if symbols.len() != 1 {
            return Answer::Unresolved(Some(UnresolvedReason::Ambiguous));
        }
        let mut symbol = symbols[0].clone();
        if is_local(&symbol) {
            return Answer::Unresolved(Some(UnresolvedReason::Indirect));
        }
        if self.in_error(file, pos, length, &symbol) {
            return Answer::Unresolved(Some(UnresolvedReason::ToolError));
        }
        // A variant is its enum's: a construction resolves to the type.
        if self.kinds.get(&symbol) == Some(&KIND_ENUM_MEMBER) {
            match owner_of_type(&symbol) {
                None => return Answer::Unresolved(None),
                Some(owner) => symbol = owner,
            }
        }
        if self.twice.contains(&symbol) {
            return Answer::Unresolved(Some(UnresolvedReason::Ambiguous));
        }
        if let Some(definition) = self.defined.get(&symbol) {
            return Answer::Repo(definition.clone());
        }
        if !self.own_packages.contains(&package_of(&symbol)) {
            return Answer::External;
        }
        // A method a built-in derive writes has no definition; the code is its type's.
        if let Some(implementation) = trait_impl_method(&symbol)
            && !self.twice.contains(&implementation.type_symbol)
            && let Some(type_definition) = self.defined.get(&implementation.type_symbol)
            && self.derives_builtin(&implementation.type_symbol, &implementation.trait_name)
        {
            return Answer::Repo(type_definition.clone());
        }
        Answer::Unresolved(Some(UnresolvedReason::NoDeclaration))
    }

    /// Where the field the name at a place uses is defined in the repo; None when rust-analyzer names
    /// no one field of it there, or reports an error inside the field's object. The short form of a
    /// struct expression or pattern, `T { x }`, names a local variable too.
    pub fn field_at(&self, file: &str, pos: usize, length: usize) -> Option<&Definition> {
        let (doc, scip) = self.document(file)?;
        let text = self.texts.get(file)?;
        let (line, column) = place_of(&text.units, &text.starts, pos, scip.encoding);
        let mut fields = self
            .symbols_at(doc, line, column)?
            .iter()
            .filter(|s| !is_local(s));
        let (Some(symbol), None) = (fields.next(), fields.next()) else {
            return None;
        };
        if self.kinds.get(symbol) != Some(&KIND_FIELD)
            || self.twice.contains(symbol)
            || self.in_error_before(file, pos, length)
        {
            return None;
        }
        self.defined.get(symbol)
    }

    /// Whether rust-analyzer reports an error in the field expression that ends with the name at
    /// `pos`, its object included; for a field named any other way, at the name.
    fn in_error_before(&self, file: &str, pos: usize, length: usize) -> bool {
        let Some(here) = self.errors.get(file) else {
            return false;
        };
        let Some(tree) = self.tree_of(file) else {
            return true;
        };
        let from = descendant(tree.root_node(), pos, pos + length)
            .and_then(|name| name.parent())
            .filter(|parent| parent.kind() == "field_expression")
            .map_or(pos, start);
        here.iter().any(|(s, e)| *s < pos + length && *e > from)
    }

    /// A name written as a call in a macro's input: a call when the one symbol at it is a function
    /// or a method, and no call when its symbols are anything else. With no symbol at it, it is a
    /// call rust-analyzer does not resolve when rust-analyzer names the macro, and unread when it
    /// does not, as for a macro of a crate that is not on disk: it then says nothing of the input.
    pub fn as_call(&self, file: &str, pos: usize, length: usize) -> InMacro {
        match self.symbols_of(file, pos) {
            Symbols::Found(symbols) if symbols.len() == 1 && is_function(&symbols[0]) => {
                InMacro::Call(self.at(file, pos, length))
            }
            Symbols::Found(_) => InMacro::NotACall,
            Symbols::None(_) if self.in_unnamed_macro(file, pos, length) => InMacro::Unread,
            Symbols::None(answer) => InMacro::Call(answer),
        }
    }

    /// Whether the name at `pos` is in the input of a macro invocation, in a file rust-analyzer
    /// read, whose macro's name it gives no symbol for.
    fn in_unnamed_macro(&self, file: &str, pos: usize, length: usize) -> bool {
        if self.document(file).is_none() {
            return false;
        }
        let Some(tree) = self.tree_of(file) else {
            return false;
        };
        let Some(name) = descendant(tree.root_node(), pos, pos + length) else {
            return false;
        };
        let mut around = name.parent();
        while let Some(node) = around {
            if node.kind() == MACRO_INVOCATION {
                // The macro's own name: the last segment of its path.
                let named = node
                    .child_by_field_name("macro")
                    .map(|path| path.child_by_field_name("name").unwrap_or(path));
                return named.is_some_and(|macro_name| {
                    matches!(self.symbols_of(file, start(macro_name)), Symbols::None(_))
                });
            }
            around = node.parent();
        }
        false
    }

    /// A call of a local closure: its callee is a plain name, the one symbol at it is a local,
    /// bound at one place, by a `let` with no `mut` whose pattern is that name and whose value is
    /// a closure written there, in the same function item as the call, and never assigned again;
    /// and rust-analyzer reports no error inside the call.
    pub fn own_closure(&self, file: &str, pos: usize, length: usize) -> bool {
        let (Some((_, scip)), Some(text)) = (self.document(file), self.texts.get(file)) else {
            return false;
        };
        let symbol = match self.symbols_of(file, pos) {
            Symbols::Found(symbols) if symbols.len() == 1 => symbols[0].clone(),
            _ => return false,
        };
        if !is_local(&symbol) {
            return false;
        }
        let Some(tree) = self.tree_of(file) else {
            return false;
        };
        let root = tree.root_node();
        let Some(callee) = descendant(root, pos, pos + length) else {
            return false;
        };
        let Some(call) = callee.parent() else {
            return false;
        };
        if callee.kind() != "identifier"
            || call.kind() != "call_expression"
            || call.child_by_field_name("function") != Some(callee)
        {
            return false;
        }
        if self.in_error(file, pos, length, &symbol) {
            return false;
        }
        let node_at = |line: u64, column: u64| {
            let offset = offset_of(
                &text.units,
                &text.starts,
                line as usize,
                column as usize,
                scip.encoding,
            );
            descendant(root, offset, offset + 1)
        };
        let occurrences: Vec<_> = scip
            .occurrences
            .iter()
            .filter(|o| o.symbol == symbol)
            .collect();
        let definitions: Vec<_> = occurrences
            .iter()
            .filter(|o| o.roles & ROLE_DEFINITION != 0)
            .collect();
        if definitions.len() != 1 {
            return false;
        }
        let Some(binding) = node_at(definitions[0].line, definitions[0].start) else {
            return false;
        };
        let Some(bound) = binding.parent() else {
            return false;
        };
        if binding.kind() != "identifier"
            || bound.kind() != "let_declaration"
            || bound.child_by_field_name("pattern") != Some(binding)
        {
            return false;
        }
        let mut cursor = bound.walk();
        if bound
            .children(&mut cursor)
            .any(|c| c.kind() == "mutable_specifier")
            || bound.child_by_field_name("alternative").is_some()
        {
            return false;
        }
        if bound.child_by_field_name("value").map(|v| v.kind()) != Some("closure_expression") {
            return false;
        }
        let Some(function) = function_around(bound) else {
            return false;
        };
        if function_around(call) != Some(function) {
            return false;
        }
        !occurrences.iter().any(|o| {
            let Some(node) = node_at(o.line, o.start) else {
                return false;
            };
            let Some(parent) = node.parent() else {
                return false;
            };
            ASSIGNMENTS.contains(&parent.kind()) && parent.child_by_field_name("left") == Some(node)
        })
    }

    /// The repo's definitions of the trait's method the one symbol at the name names.
    pub fn implementations(&self, file: &str, pos: usize) -> Vec<Definition> {
        match self.symbols_of(file, pos) {
            Symbols::Found(symbols) if symbols.len() == 1 => self
                .implemented_methods()
                .get(&symbols[0])
                .cloned()
                .unwrap_or_default(),
            _ => Vec::new(),
        }
    }
}

/// The answers for the graph's uses of a field, one for each, in order: the field node the definition
/// rust-analyzer gives is, in its file, of its name, its lines holding the definition's; when two hold
/// it, the one that starts on its line. Empty when it proves none, and for a use of a type.
pub fn answer_fields(
    fields: &[ToolField],
    accesses: &[ToolCall],
    answers: &Answers,
) -> Vec<AccessAnswer> {
    let mut by_name: HashMap<&str, Vec<usize>> = HashMap::new();
    for (index, field) in fields.iter().enumerate() {
        let name = identifier_name(&field.name);
        by_name.entry(name).or_default().push(index);
    }
    let field_of = |used: &ToolCall| -> Option<usize> {
        // No lookup for the name of no field of the repo.
        let named = by_name.get(identifier_name(&used.name))?;
        let length = used.name.encode_utf16().count();
        let d = answers.field_at(&used.path, used.pos as usize, length)?;
        let holding: Vec<usize> = named
            .iter()
            .copied()
            .filter(|&i| {
                let f = &fields[i];
                f.path == d.file
                    && identifier_name(&f.name) == d.name
                    && (f.start..=f.end).contains(&d.line)
            })
            .collect();
        match holding[..] {
            [] => None,
            [one] => Some(one),
            _ => {
                let mut there = holding.iter().filter(|&&i| fields[i].start == d.line);
                there.next().filter(|_| there.next().is_none()).copied()
            }
        }
    };
    accesses
        .iter()
        .map(|used| AccessAnswer {
            fields: field_of(used).into_iter().collect(),
            ..Default::default()
        })
        .collect()
}

/// The answers for the graph's calls, one per call, in order.
pub fn answer_calls(input: &ToolInput, answers: &Answers) -> Vec<ToolAnswer> {
    let mut nodes_by_file: HashMap<&str, Vec<usize>> = HashMap::new();
    for (index, node) in input.nodes.iter().enumerate() {
        nodes_by_file
            .entry(node.path.as_str())
            .or_default()
            .push(index);
    }
    let unresolved = |reason: Option<UnresolvedReason>| ToolAnswer::Unresolved {
        reason,
        may: Vec::new(),
    };
    // The node a definition is, by place: in its file, of its name, its lines holding the
    // definition's; when two hold it, the one that starts on its line. With none, a definition
    // that holds a value is a value the call calls.
    let node_of = |d: &Definition| -> ToolAnswer {
        let holding: Vec<usize> = nodes_by_file
            .get(d.file.as_str())
            .map(|indexes| {
                indexes
                    .iter()
                    .copied()
                    .filter(|&i| {
                        let n = &input.nodes[i];
                        identifier_name(&n.name) == d.name && n.start <= d.line && n.end >= d.line
                    })
                    .collect()
            })
            .unwrap_or_default();
        let chosen: Vec<usize> = if holding.len() > 1 {
            holding
                .into_iter()
                .filter(|&i| input.nodes[i].start == d.line)
                .collect()
        } else {
            holding
        };
        match chosen.len() {
            1 => ToolAnswer::Resolved {
                nodes: vec![chosen[0]],
                may: Vec::new(),
            },
            0 if d.value => unresolved(Some(UnresolvedReason::Indirect)),
            0 => unresolved(None),
            _ => unresolved(Some(UnresolvedReason::Ambiguous)),
        }
    };
    input
        .calls
        .iter()
        .map(|call| {
            let pos = call.pos as usize;
            let length = call.name.encode_utf16().count();
            let a = if call.in_macro {
                match answers.as_call(&call.path, pos, length) {
                    InMacro::NotACall => return ToolAnswer::NotACall,
                    InMacro::Unread => return ToolAnswer::Unanswered,
                    InMacro::Call(a) => a,
                }
            } else {
                answers.at(&call.path, pos, length)
            };
            if !call.in_macro
                && matches!(a, Answer::Unresolved(_))
                && answers.own_closure(&call.path, pos, length)
            {
                return ToolAnswer::Own;
            }
            let answer = match a {
                Answer::Unresolved(reason) => return unresolved(reason),
                Answer::Repo(definition) => node_of(&definition),
                Answer::External => ToolAnswer::External { may: Vec::new() },
            };
            let must: Vec<usize> = match &answer {
                ToolAnswer::Resolved { nodes, .. } => nodes.clone(),
                ToolAnswer::External { .. } => Vec::new(),
                _ => return answer,
            };
            let mut may: Vec<usize> = Vec::new();
            for definition in answers.implementations(&call.path, pos) {
                if let ToolAnswer::Resolved { nodes, .. } = node_of(&definition)
                    && nodes.len() == 1
                    && !may.contains(&nodes[0])
                    && !must.contains(&nodes[0])
                {
                    may.push(nodes[0]);
                }
            }
            if may.is_empty() {
                return answer;
            }
            let may = vec![MayEdgeGroup {
                rule: OVERRIDE_RULE.to_string(),
                nodes: may,
            }];
            match answer {
                ToolAnswer::Resolved { nodes, .. } => ToolAnswer::Resolved { nodes, may },
                _ => ToolAnswer::External { may },
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offsets_count_utf8_bytes_and_utf16_units() {
        let units: Vec<u16> = "aé😀b\nx".encode_utf16().collect();
        let starts = line_starts(&units);
        assert_eq!(starts, [0, 6]);
        // a=1 byte, é=2, 😀=4: column 7 in UTF-8 is `b`, at UTF-16 offset 4.
        assert_eq!(offset_of(&units, &starts, 0, 7, ENCODING_UTF8), 4);
        assert_eq!(offset_of(&units, &starts, 0, 4, ENCODING_UTF16), 4);
        assert_eq!(place_of(&units, &starts, 4, ENCODING_UTF8), (0, 7));
        assert_eq!(place_of(&units, &starts, 6, ENCODING_UTF8), (1, 0));
        assert_eq!(identifier_name("r#yield"), "yield");
    }
}
