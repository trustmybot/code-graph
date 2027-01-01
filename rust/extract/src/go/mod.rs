//! Go, read through tree-sitter-go: its functions, methods, types and file-level names, the
//! function literals in them, the calls each makes and the types each names; each rule names the part of the Go spec
//! (https://go.dev/ref/spec) it reads.
pub mod builtins;
mod fields;
mod reads;
mod type_uses;

use std::collections::{HashMap, HashSet};
use std::ops::Range;

use tree_sitter::Node;

use crate::collector::{CallAt, Collector};
use crate::contract::{
    ExternalLookup, ExtractedEdge, ExtractedSymbol, Extraction, GO_IMPORT, GO_PACKAGE,
    PACKAGE_ELEMENT, PACKAGE_NAME, PACKAGE_OPERAND, PACKAGE_UNPROVEN, labels,
};
use crate::js::{clip, one_line};
use crate::kit::{member_hint, slash_file_row};
use crate::tree16::{
    self, COMMENT_TYPES, Source16, ancestors, descendants_of_type, doc_of, end, end_line,
    field_children, named, normalized_hash, signature_of, start, start_line,
};
use builtins::BUILTINS;

/// The longest a call's text is kept as its name when its callee is no name.
const CALLEE_TEXT_MAX: usize = 80;
/// How much of a declaration's text a signature without a body reads, and the longest a signature is kept.
const SIGNATURE_TEXT: usize = 140;
const SIGNATURE_MAX: usize = 200;
/// The blank identifier, which declares nothing ("Blank identifier").
const BLANK: &str = "_";

/// The extraction of a Go file, as `extractFile` gives it for the `go` module.
pub fn extract_go(rel_path: &str, text: &str) -> Result<Extraction, String> {
    let src = Source16::new(text);
    let mut parser = tree16::parser(&tree_sitter_go::LANGUAGE.into(), rel_path)?;
    let tree = tree16::parse(&mut parser, rel_path, &src, &[])?;
    let mut out = Collector::with_file(slash_file_row(rel_path, text));
    Go::new(&src, &mut out).extract(tree.root_node());
    Ok(out.finish())
}

/// Whether the first character is an upper-case letter, `\p{Lu}` ("Exported identifiers").
pub fn exported_name(name: &str) -> u32 {
    name.chars().next().is_some_and(is_lu).into()
}

/// `\p{Lu}`: an upper-case letter, which Rust's `is_uppercase` is but for the Other_Uppercase
/// characters, which are letter numbers and symbols.
fn is_lu(c: char) -> bool {
    let other_uppercase = matches!(
        c,
        '\u{2160}'..='\u{216F}'
            | '\u{24B6}'..='\u{24CF}'
            | '\u{1F130}'..='\u{1F149}'
            | '\u{1F150}'..='\u{1F169}'
            | '\u{1F170}'..='\u{1F189}'
    );
    c.is_uppercase() && !other_uppercase
}

/// Whether a declaration writes its specs in parentheses, `var ( … )`: each spec then starts at its own name.
fn grouped(decl: Node<'_>) -> bool {
    tree16::children(decl)
        .iter()
        .any(|c| c.kind() == "(" || c.kind() == "var_spec_list")
}

/// The package-level declaration that holds a `var` or `const` spec, or `None` inside a function.
fn top_declaration(spec: Node<'_>) -> Option<Node<'_>> {
    let mut decl = spec.parent()?;
    if decl.kind() == "var_spec_list" {
        decl = decl.parent()?;
    }
    (decl.parent()?.kind() == "source_file").then_some(decl)
}

/// Where a spec's node starts: at its declaration's keyword for a lone spec, else at the spec.
fn spec_anchor<'t>(spec: Node<'t>, decl: Node<'t>) -> Node<'t> {
    if grouped(decl) { spec } else { decl }
}

/// The type a type declaration gives its name, past any parentheses.
fn shape_of(spec: Node<'_>) -> Option<Node<'_>> {
    let mut t = spec.child_by_field_name("type");
    while let Some(p) = t.filter(|t| t.kind() == "parenthesized_type") {
        t = named(p).first().copied();
    }
    t
}

/// The name an embedded field takes: its type's name without the package, the `*` or type arguments.
fn embedded_name<'t>(t: Option<Node<'t>>, src: &Source16) -> Option<String> {
    let mut t = t;
    if let Some(g) = t.filter(|t| t.kind() == "generic_type") {
        t = g.child_by_field_name("type");
    }
    if let Some(q) = t.filter(|t| t.kind() == "qualified_type") {
        t = q.child_by_field_name("name");
    }
    t.filter(|t| t.kind() == "type_identifier")
        .map(|t| src.text(t))
}

/// Whether a node is a function's body or in one.
fn in_function(node: Node<'_>) -> bool {
    node.kind() == "block" || ancestors(node).any(|a| a.kind() == "block")
}

/// The base type a method's receiver names: `T` in `(r *T)`, `(T)` and `(r T[K])`.
fn receiver_base(method: Node<'_>) -> Option<Node<'_>> {
    let receiver = method.child_by_field_name("receiver")?;
    let param = named(receiver)
        .into_iter()
        .find(|c| c.kind() == "parameter_declaration")?;
    let mut t = param.child_by_field_name("type");
    while let Some(at) = t.filter(|t| t.kind() != "type_identifier") {
        t = match at.kind() {
            "pointer_type" | "parenthesized_type" => named(at).last().copied(),
            "generic_type" => at.child_by_field_name("type"),
            _ => return None,
        };
    }
    t
}

/// The package-level declaration around `node`, or itself.
fn top_around(node: Node<'_>) -> Node<'_> {
    ancestors(node)
        .take_while(|p| p.kind() != "source_file")
        .last()
        .unwrap_or(node)
}

/// The nodes that are a block, written or implicit ("Blocks").
const BLOCKS: [&str; 10] = [
    "block",
    "if_statement",
    "for_statement",
    "expression_switch_statement",
    "type_switch_statement",
    "select_statement",
    "expression_case",
    "type_case",
    "default_case",
    "communication_case",
];

/// A binding of a name inside a package-level declaration: the bytes it is in scope over, and the
/// node id of the type declaration it is, if it is one.
struct Binding {
    scope: Range<usize>,
    of_type: Option<usize>,
}

/// The names a package-level declaration binds anywhere inside it, each with its bindings
/// ("Declarations and scope").
type Bindings = HashMap<String, Vec<Binding>>;

/// From `from` to the end of the innermost block around `node`.
fn to_block_end(node: Node<'_>, from: usize) -> Range<usize> {
    let block = ancestors(node).find(|a| BLOCKS.contains(&a.kind()));
    from..block.map_or(from, |b| b.end_byte())
}

/// The body of the function a parameter or a result is of, where its name is in scope; nothing for
/// one of a function type.
fn body_around(parameter: Node<'_>) -> Range<usize> {
    let function = ancestors(parameter).find(|a| a.kind() != "parameter_list");
    function
        .and_then(|f| f.child_by_field_name("body"))
        .map_or(0..0, |body| body.byte_range())
}

fn bindings_of(top: Node<'_>, src: &Source16) -> Bindings {
    let mut names = Bindings::new();
    let mut bind = |n: Option<Node<'_>>, scope: Range<usize>, of_type: Option<usize>| {
        if let Some(n) = n.filter(|n| matches!(n.kind(), "identifier" | "type_identifier")) {
            let text = src.text(n);
            if text != BLANK {
                names
                    .entry(text)
                    .or_default()
                    .push(Binding { scope, of_type });
            }
        }
    };
    if top.kind() == "method_declaration"
        && let Some(receiver) = top.child_by_field_name("receiver")
    {
        for t in descendants_of_type(receiver, &["type_arguments"]) {
            for id in descendants_of_type(t, &["type_identifier"]) {
                bind(Some(id), top.byte_range(), None);
            }
        }
    }
    let mut stack = vec![top];
    while let Some(node) = stack.pop() {
        match node.kind() {
            "parameter_declaration" | "variadic_parameter_declaration" => {
                for n in field_children(node, "name") {
                    bind(Some(n), body_around(node), None);
                }
            }
            "type_parameter_declaration" => {
                let of = ancestors(node).find(|a| a.kind() != "type_parameter_list");
                for n in field_children(node, "name") {
                    bind(Some(n), of.map_or(0..0, |of| of.byte_range()), None);
                }
            }
            // The parameters of one list are all named or none is ("Function types"), but the
            // grammar reads the first names of a long `a, b, …, k int` as types.
            "parameter_list" => {
                let parameters = named(node);
                let is_named = |p: &Node<'_>| p.child_by_field_name("name").is_some();
                if parameters.iter().any(is_named) {
                    for p in parameters.iter().filter(|p| !is_named(p)) {
                        bind(p.child_by_field_name("type"), body_around(*p), None);
                    }
                }
            }
            "var_spec" | "const_spec" => {
                if top_declaration(node).is_none() {
                    for n in field_children(node, "name") {
                        bind(Some(n), to_block_end(node, node.end_byte()), None);
                    }
                }
            }
            "type_spec" | "type_alias" => {
                if node.parent().and_then(|p| p.parent()).map(|p| p.kind()) != Some("source_file") {
                    let name = node.child_by_field_name("name");
                    let from = name.map_or(node.start_byte(), |n| n.start_byte());
                    bind(name, to_block_end(node, from), Some(node.id()));
                }
            }
            "short_var_declaration"
            | "range_clause"
            | "receive_statement"
            | "type_switch_statement" => {
                // A type switch's name is in scope in its clauses, after the value it is given.
                let (field, scope) = if node.kind() == "type_switch_statement" {
                    let value = node.child_by_field_name("value");
                    let from = value.map_or(node.start_byte(), |v| v.end_byte());
                    ("alias", from..node.end_byte())
                } else {
                    ("left", to_block_end(node, node.end_byte()))
                };
                match node.child_by_field_name(field) {
                    Some(list) if list.kind() == "expression_list" => {
                        for n in named(list) {
                            bind(Some(n), scope.clone(), None);
                        }
                    }
                    list => bind(list, scope, None),
                }
            }
            _ => {}
        }
        stack.extend(named(node).into_iter().rev());
    }
    names
}

/// The `bound` of a name another file may declare, `indexed` when it is the `f` of `f[x]()`.
fn bound_of_package(indexed: bool) -> &'static str {
    if indexed {
        PACKAGE_ELEMENT
    } else {
        PACKAGE_NAME
    }
}

/// What a call's callee names, and where it is written.
enum Callee<'t> {
    Bare {
        name: Node<'t>,
        indexed: bool,
    },
    Member {
        name: Node<'t>,
        on: Node<'t>,
        indexed: bool,
    },
    None,
}

/// The callee of a call, or the type of a conversion the grammar reads as one.
fn callee_node(call: Node<'_>) -> Option<Node<'_>> {
    if call.kind() == "type_conversion_expression" {
        call.child_by_field_name("type")
    } else {
        call.child_by_field_name("function")
    }
}

/// What a call calls ("Calls", "Instantiations", "Conversions").
fn callee(call: Node<'_>) -> Callee<'_> {
    let mut fn_node = callee_node(call);
    let mut indexed = false;
    let f = loop {
        let Some(f) = fn_node else {
            return Callee::None;
        };
        fn_node = match f.kind() {
            "parenthesized_expression" => named(f).first().copied(),
            "generic_type" => {
                indexed = true;
                f.child_by_field_name("type")
            }
            "index_expression" => {
                indexed = true;
                f.child_by_field_name("operand")
            }
            _ => break f,
        };
    };
    if matches!(f.kind(), "identifier" | "type_identifier") {
        return Callee::Bare { name: f, indexed };
    }
    let fields = match f.kind() {
        "selector_expression" => ("field", "operand"),
        "qualified_type" => ("name", "package"),
        _ => return Callee::None,
    };
    match (
        f.child_by_field_name(fields.0),
        f.child_by_field_name(fields.1),
    ) {
        (Some(name), Some(on)) => Callee::Member { name, on, indexed },
        _ => Callee::None,
    }
}

/// The name of a function literal no declaration names: the call it is passed to, else its line.
fn unnamed_label(lit: Node<'_>, src: &Source16) -> String {
    let called = lit
        .parent()
        .filter(|args| args.kind() == "argument_list")
        .and_then(|args| args.parent())
        .and_then(|call| match callee(call) {
            Callee::Bare { name, .. } | Callee::Member { name, .. } => Some(src.text(name)),
            Callee::None => None,
        });
    match called {
        Some(name) => format!("callback of `{name}`"),
        None => format!("function at line {}", start_line(lit)),
    }
}

/// The owner, the name, the qualifier, the target and the `bound` of a use of a type.
type TypeUse = (
    usize,
    String,
    Option<String>,
    Option<usize>,
    Option<&'static str>,
);

/// The rules of one file, as `extractGo` closes over them.
struct Go<'a> {
    src: &'a Source16,
    out: &'a mut Collector,
    /// The package-level types by name, the first of each name.
    types: HashMap<String, usize>,
    /// The names package-level `var` and `const` declarations bind.
    top_data: HashSet<String>,
    /// The names each package-level declaration binds inside it, by the declaration's node id.
    bindings: HashMap<usize, Bindings>,
    /// A function literal that is the one value of a package-level name: that name's own node.
    made: HashMap<usize, usize>,
    /// The names package-level function declarations bind.
    functions: HashSet<String>,
    /// The names and the selectors calls call, by node id: no reads.
    callees: HashSet<usize>,
    /// Those of `f[x]()`, by node id: a read of a variable `f`, and none of a generic function.
    elements: HashSet<usize>,
    /// The names imports give, but for the packages' own names, which their paths do not state.
    aliases: HashSet<String>,
    /// Whether an import is `import . "path"`, which may give the file any exported name.
    dot_import: bool,
    /// The symbols and the names they read, each once, with the qualifier and the `bound` of one
    /// another file declares.
    read: HashSet<(usize, String, Option<String>, Option<&'static str>)>,
    /// The symbol each type and each method of a package-level interface is, by its declaration's node
    /// id: a type declared in a function once the walk is past its name.
    declared: HashMap<usize, usize>,
    /// The one of them the walk is in.
    declaring: Option<usize>,
    /// The uses of a type met so far, and of each the owner, the name, the qualifier and what proves it.
    type_uses: Vec<ExtractedEdge>,
    typed: HashSet<TypeUse>,
}

impl<'a> Go<'a> {
    fn new(src: &'a Source16, out: &'a mut Collector) -> Self {
        Self {
            src,
            out,
            types: HashMap::new(),
            top_data: HashSet::new(),
            bindings: HashMap::new(),
            made: HashMap::new(),
            functions: HashSet::new(),
            callees: HashSet::new(),
            elements: HashSet::new(),
            aliases: HashSet::new(),
            dot_import: false,
            read: HashSet::new(),
            declared: HashMap::new(),
            declaring: None,
            type_uses: Vec::new(),
            typed: HashSet::new(),
        }
    }

    /// Each declaration is its own symbol, by its place: Go allows several `init` and `_` functions.
    fn symbol_of(
        &mut self,
        kind: &str,
        name: &str,
        node: Node<'_>,
        anchor: Node<'_>,
        parent: usize,
        signature: String,
    ) -> usize {
        let own = name.rsplit('.').next().unwrap_or(name);
        let symbol = ExtractedSymbol {
            kind: kind.to_string(),
            qualified_name: name.to_string(),
            signature,
            doc: doc_of(anchor, self.src),
            start_line: start_line(anchor),
            end_line: end_line(node),
            body_hash: normalized_hash(node, self.src),
            exported: exported_name(own),
            parent: Some(parent),
            ..Default::default()
        };
        self.out.symbol(
            symbol,
            Some(format!("{kind}\u{0}{}\u{0}{name}", start(anchor))),
        )
    }

    /// A declaration's text from `from` to `to`, at most `SIGNATURE_TEXT` code units, on one line.
    fn text_signature(&self, from: Node<'_>, to: usize) -> String {
        let begin = start(from);
        let units = self.src.slice(begin, to.min(begin + SIGNATURE_TEXT));
        clip(&one_line(&String::from_utf16_lossy(units)), SIGNATURE_MAX)
    }

    fn text(&self, node: Node<'_>) -> String {
        self.src.text(node)
    }

    fn extract(&mut self, root: Node<'_>) {
        self.package(root);
        self.declare_types(root);
        self.visit(root, 0, 0, 0);
        for edge in std::mem::take(&mut self.type_uses) {
            self.out.push_edge(edge);
        }
    }

    /// The file's package clause with its build constraint, and its imports ("Packages").
    fn package(&mut self, root: Node<'_>) {
        let mut constraint = None;
        for node in named(root) {
            match node.kind() {
                // A constraint is a comment before the clause (go/build/constraint).
                "comment" => {
                    let text = self.text(node);
                    let rest = text.strip_prefix("//").unwrap_or("");
                    if rest.starts_with("go:build ") || rest.trim_start().starts_with("+build ") {
                        constraint.get_or_insert(text);
                    }
                }
                "package_clause" => {
                    if let Some(name) = named(node)
                        .into_iter()
                        .find(|n| n.kind() == "package_identifier")
                    {
                        self.out.push_edge(ExtractedEdge {
                            kind: GO_PACKAGE.to_string(),
                            dst_name: self.src.text(name),
                            line: start_line(node),
                            hint: constraint.take(),
                            ..Default::default()
                        });
                    }
                }
                "import_declaration" => {
                    for spec in descendants_of_type(node, &["import_spec"]) {
                        self.import(spec);
                    }
                }
                _ => {}
            }
        }
    }

    fn import(&mut self, spec: Node<'_>) {
        let Some(path) = spec.child_by_field_name("path").map(|p| self.text(p)) else {
            return;
        };
        let alias = spec.child_by_field_name("name").map(|n| self.text(n));
        match alias.as_deref() {
            Some(BLANK) => return,
            Some(".") => {
                self.dot_import = true;
                return;
            }
            Some(alias) => {
                self.aliases.insert(alias.to_string());
            }
            None => {}
        }
        self.out.push_edge(ExtractedEdge {
            kind: GO_IMPORT.to_string(),
            dst_name: path.trim_matches(['"', '`']).to_string(),
            line: start_line(spec),
            local: alias,
            ..Default::default()
        });
    }

    /// The package-level types first, so a method finds its type wherever the file declares it.
    fn declare_types(&mut self, root: Node<'_>) {
        for decl in named(root) {
            match decl.kind() {
                "type_declaration" => {
                    for spec in named(decl) {
                        self.declare_type(decl, spec);
                    }
                }
                "var_declaration" | "const_declaration" => {
                    for spec in descendants_of_type(decl, &["var_spec", "const_spec"]) {
                        for n in field_children(spec, "name") {
                            let name = self.text(n);
                            self.top_data.insert(name);
                        }
                    }
                }
                "function_declaration" => {
                    if let Some(name) = decl.child_by_field_name("name") {
                        let name = self.text(name);
                        self.functions.insert(name);
                    }
                }
                _ => {}
            }
        }
    }

    fn declare_type(&mut self, decl: Node<'_>, spec: Node<'_>) {
        if !matches!(spec.kind(), "type_spec" | "type_alias") {
            return;
        }
        let Some(name) = spec.child_by_field_name("name").map(|n| self.text(n)) else {
            return;
        };
        if name.is_empty() {
            return;
        }
        let shape = shape_of(spec);
        let anchor = spec_anchor(spec, decl);
        let signature = self.text_signature(anchor, end(spec));
        let type_symbol = self.symbol_of(labels::TYPE, &name, spec, anchor, 0, signature);
        self.types.entry(name.clone()).or_insert(type_symbol);
        self.declared.insert(spec.id(), type_symbol);
        self.out.symbol_mut(type_symbol).bases = fields::embedded(spec, shape, self.src);
        if let Some(shape) = shape.filter(|s| s.kind() == "struct_type") {
            let fields = named(shape).into_iter().flat_map(|list| {
                named(list)
                    .into_iter()
                    .filter(|c| c.kind() == "field_declaration")
            });
            for field in fields.collect::<Vec<_>>() {
                let names: Vec<String> = field_children(field, "name")
                    .into_iter()
                    .map(|n| self.text(n))
                    .collect();
                let own: Vec<Option<String>> = if names.is_empty() {
                    vec![embedded_name(field.child_by_field_name("type"), self.src)]
                } else {
                    names.into_iter().map(Some).collect()
                };
                for f in own.into_iter().flatten().filter(|f| f != BLANK) {
                    let signature = clip(&one_line(&self.text(field)), SIGNATURE_MAX);
                    self.symbol_of(
                        labels::FIELD,
                        &format!("{name}.{f}"),
                        field,
                        field,
                        type_symbol,
                        signature,
                    );
                }
            }
            return;
        }
        let Some(iface) = spec
            .child_by_field_name("type")
            .filter(|t| t.kind() == "interface_type")
        else {
            return;
        };
        for m in named(iface) {
            if m.kind() != "method_elem" {
                continue;
            }
            let Some(own) = m.child_by_field_name("name").map(|n| self.text(n)) else {
                continue;
            };
            if own.is_empty() {
                continue;
            }
            let signature = clip(&one_line(&self.text(m)), SIGNATURE_MAX);
            let method = self.symbol_of(
                labels::METHOD,
                &format!("{name}.{own}"),
                m,
                m,
                type_symbol,
                signature,
            );
            self.declared.insert(m.id(), method);
        }
    }

    /// The bindings of `name` inside the package-level declaration around `node`.
    fn bindings_around(&mut self, node: Node<'_>, name: &str) -> &[Binding] {
        let top = top_around(node);
        let src = self.src;
        self.bindings
            .entry(top.id())
            .or_insert_with(|| bindings_of(top, src))
            .get(name)
            .map_or(&[], Vec::as_slice)
    }

    /// The symbol of a type declared in a function: its own name, held by the function around it. What
    /// it declares inside, a field or an interface's method, is no symbol.
    fn type_in_function(&mut self, spec: Node<'_>, container: usize) {
        if self.declared.contains_key(&spec.id()) {
            return;
        }
        let (Some(decl), Some(name)) = (spec.parent(), spec.child_by_field_name("name")) else {
            return;
        };
        let name = self.text(name);
        if name.is_empty() || name == BLANK || decl.parent().is_none_or(|p| !in_function(p)) {
            return;
        }
        let anchor = spec_anchor(spec, decl);
        let signature = self.text_signature(anchor, end(spec));
        let id = self.symbol_of(labels::TYPE, &name, spec, anchor, container, signature);
        self.out.symbol_mut(id).reach = Some("nested".to_string());
        self.declared.insert(spec.id(), id);
    }

    /// Whether the package-level declaration around `node` binds `name` inside it.
    fn bound_around(&mut self, node: Node<'_>, name: &str) -> bool {
        !self.bindings_around(node, name).is_empty()
    }

    /// The binding of `name` in scope at `node` inside the package-level declaration around it: of
    /// several, the one of the innermost block, which starts last.
    fn bound_at(&mut self, node: Node<'_>, name: &str) -> Option<&Binding> {
        let at = node.start_byte();
        self.bindings_around(node, name)
            .iter()
            .filter(|b| b.scope.contains(&at))
            .max_by_key(|b| b.scope.start)
    }

    fn call_edge(&mut self, call: Node<'_>, scope: usize) {
        let line = start_line(call);
        match callee(call) {
            Callee::None => {
                // A call that names nothing, such as `[]byte(s)`, is named by its callee's text.
                let name = clip(
                    &one_line(&self.text(callee_node(call).unwrap_or(call))),
                    CALLEE_TEXT_MAX,
                );
                self.out.call(
                    scope,
                    &name,
                    line,
                    CallAt {
                        pos: start(call),
                        ..Default::default()
                    },
                );
            }
            Callee::Member { name, on, indexed } => {
                if let Some(selector) = name.parent() {
                    if indexed {
                        self.elements.insert(selector.id());
                    } else {
                        self.callees.insert(selector.id());
                    }
                }
                let (at, qualifier) = (start(name), self.text(on));
                let name = self.text(name);
                let of_import = matches!(on.kind(), "identifier" | "package_identifier")
                    && self.is_qualified(call, &qualifier, &name);
                let at = CallAt {
                    hint: Some(member_hint(&qualifier)),
                    bound: of_import.then(|| bound_of_package(indexed)),
                    pos: at,
                    ..Default::default()
                };
                self.out.call(scope, &name, line, at);
            }
            Callee::Bare {
                name: node,
                indexed,
            } => {
                let name = self.text(node);
                // An element of a global variable is called, so the variable itself is read.
                if indexed {
                    self.elements.insert(node.id());
                } else {
                    self.callees.insert(node.id());
                }
                // A name bound in the declaration is no package-level one; `x[i](…)` on a global
                // variable calls an element of it.
                let bound =
                    self.bound_around(call, &name) || (indexed && self.top_data.contains(&name));
                // A predeclared name is in the universe scope, the last place Go looks.
                let universe = !bound
                    && !self.top_data.contains(&name)
                    && !self.types.contains_key(&name)
                    && BUILTINS.contains(name.as_str());
                let bound = if bound {
                    Some("value")
                } else {
                    (!self.declares(&name) && self.is_of_package(call, &name))
                        .then(|| bound_of_package(indexed))
                };
                let at = CallAt {
                    bound,
                    pos: start(node),
                    external: universe.then(|| ExternalLookup::builtin(&name)),
                    ..Default::default()
                };
                self.out.call(scope, &name, line, at);
            }
        }
    }

    /// Whether the file declares `name` at package level.
    fn declares(&self, name: &str) -> bool {
        self.top_data.contains(name)
            || self.functions.contains(name)
            || self.types.contains_key(name)
    }

    /// Whether a name the file does not declare, written at `node`, may be one another file of the
    /// package declares: no dot import may give it, and the parser read all of the declaration
    /// around it, which may else bind the name unseen.
    fn is_of_package(&self, node: Node<'_>, name: &str) -> bool {
        !(self.dot_import && exported_name(name) == 1) && !top_around(node).has_error()
    }

    /// Whether `qualifier.name`, written at `node`, may be an exported name of a package the file
    /// imports as `qualifier` ("Qualified identifiers").
    fn is_qualified(&mut self, node: Node<'_>, qualifier: &str, name: &str) -> bool {
        exported_name(name) == 1
            && !self.declares(qualifier)
            && !self.bound_around(node, qualifier)
            && !top_around(node).has_error()
    }

    /// A name read as a value and not called ("Declarations and scope"): a `references` edge to the
    /// package-level `var`, `const` or function of that name, once per symbol and name. One the file
    /// does not declare is left to the resolver, which knows the package's other files. One that the
    /// package-level declaration around the read binds elsewhere, that a dot import may give or that
    /// may be a struct's field instead is left to the type checker.
    fn value_read(&mut self, node: Node<'_>, scope: usize) {
        let name = self.text(node);
        if name == BLANK || self.callees.contains(&node.id()) {
            return;
        }
        let unproven = !reads::is_read(node);
        if unproven && !reads::may_be_read(node) || self.bound_at(node, &name).is_some() {
            return;
        }
        if unproven || self.bound_around(node, &name) {
            self.read_edge(node, scope, name, None, Some(PACKAGE_UNPROVEN));
            return;
        }
        let element = self.elements.contains(&node.id());
        if self.declares(&name) {
            let read = self.top_data.contains(&name) || !element && self.functions.contains(&name);
            if read {
                self.read_edge(node, scope, name, None, None);
            }
            return;
        }
        let operand = node.parent().is_some_and(|p| {
            p.kind() == "selector_expression" && p.child_by_field_name("operand") == Some(node)
        });
        if operand && self.aliases.contains(&name) {
            return;
        }
        let bound = if !self.is_of_package(node, &name) {
            PACKAGE_UNPROVEN
        } else if operand && !element {
            PACKAGE_OPERAND
        } else {
            bound_of_package(element)
        };
        self.read_edge(node, scope, name, None, Some(bound));
    }

    /// `x.Name` read as a value: where `x` may be an import, an exported name of that package
    /// ("Qualified identifiers"), which the resolver looks up; else what may be a method
    /// ("Method values", "Method expressions"), which the type checker alone tells from a field.
    fn member_read(&mut self, node: Node<'_>, scope: usize) {
        let (Some(on), Some(field)) = (
            node.child_by_field_name("operand"),
            node.child_by_field_name("field"),
        ) else {
            return;
        };
        if self.callees.contains(&node.id()) || !reads::is_read(node) {
            return;
        }
        let (qualifier, name) = (self.text(on), self.text(field));
        if on.kind() == "identifier" && self.is_qualified(node, &qualifier, &name) {
            let bound = bound_of_package(self.elements.contains(&node.id()));
            self.read_edge(field, scope, name, Some(qualifier), Some(bound));
        } else {
            let on = member_hint(&qualifier);
            self.read_edge(field, scope, name, Some(on), Some(PACKAGE_UNPROVEN));
        }
    }

    fn read_edge(
        &mut self,
        node: Node<'_>,
        scope: usize,
        name: String,
        hint: Option<String>,
        bound: Option<&'static str>,
    ) {
        if !self.read.insert((scope, name.clone(), hint.clone(), bound)) {
            return;
        }
        self.out.push_edge(ExtractedEdge {
            src: scope,
            kind: "references".to_string(),
            dst_name: name,
            line: start_line(node),
            hint,
            bound: bound.map(str::to_string),
            pos: Some(start(node)),
            ..Default::default()
        });
    }

    /// `scope` is the symbol a call here starts from, `container` what holds a symbol made here,
    /// and `owner` the nearest named symbol.
    fn visit(&mut self, node: Node<'_>, scope: usize, container: usize, owner: usize) {
        let (mut inner, mut inner_container, mut inner_owner) = (scope, container, owner);
        match node.kind() {
            "function_declaration" => {
                if let Some(name) = node
                    .child_by_field_name("name")
                    .map(|n| self.text(n))
                    .filter(|n| !n.is_empty())
                {
                    let signature = signature_of(node, self.src, COMMENT_TYPES);
                    let id = self.symbol_of(labels::FUNCTION, &name, node, node, 0, signature);
                    (inner, inner_container, inner_owner) = (id, id, id);
                }
            }
            "method_declaration" => {
                // A method is named through its receiver's base type, and held by it when the file declares it.
                if let Some(name) = node
                    .child_by_field_name("name")
                    .map(|n| self.text(n))
                    .filter(|n| !n.is_empty())
                {
                    let base = receiver_base(node).map(|b| self.text(b));
                    let parent = base
                        .as_ref()
                        .and_then(|b| self.types.get(b).copied())
                        .unwrap_or(0);
                    let qualified = format!("{}.{name}", base.as_deref().unwrap_or("?"));
                    let signature = signature_of(node, self.src, COMMENT_TYPES);
                    let id =
                        self.symbol_of(labels::METHOD, &qualified, node, node, parent, signature);
                    (inner, inner_container, inner_owner) = (id, id, id);
                }
            }
            "func_literal" => {
                let id = match self.made.get(&node.id()) {
                    Some(&known) => known,
                    None => {
                        let symbol = ExtractedSymbol {
                            kind: labels::FUNCTION.to_string(),
                            qualified_name: unnamed_label(node, self.src),
                            signature: signature_of(node, self.src, COMMENT_TYPES),
                            doc: String::new(),
                            start_line: start_line(node),
                            end_line: end_line(node),
                            body_hash: normalized_hash(node, self.src),
                            exported: 0,
                            parent: Some(container),
                            unnamed: Some(1),
                            owner: Some(owner),
                            ..Default::default()
                        };
                        self.out
                            .symbol(symbol, Some(format!("lit\u{0}{}", start(node))))
                    }
                };
                (inner, inner_container) = (id, id);
            }
            "type_spec" | "type_alias" => self.type_in_function(node, container),
            "var_spec" | "const_spec" => {
                if let Some(id) = self.package_value(node) {
                    (inner, inner_owner) = (id, id);
                }
            }
            "call_expression" | "type_conversion_expression" => self.call_edge(node, scope),
            "identifier" => self.value_read(node, scope),
            "selector_expression" => {
                self.member_read(node, scope);
                self.field_access(node, scope);
            }
            "keyed_element" => self.field_key(node, scope),
            _ => {}
        }
        self.type_use(node, scope);
        let around = self.declaring;
        self.declaring = self.declared.get(&node.id()).copied().or(around);
        for c in named(node) {
            self.visit(c, inner, inner_container, inner_owner);
        }
        self.declaring = around;
    }

    /// Each name a package-level `var` or `const` declares is a global variable, or the function of
    /// a function literal that is its one value. The node a call in the spec's value belongs to,
    /// when the spec binds one name.
    fn package_value(&mut self, spec: Node<'_>) -> Option<usize> {
        let decl = top_declaration(spec)?;
        let anchor = spec_anchor(spec, decl);
        let names = field_children(spec, "name");
        let own: Vec<Node<'_>> = names
            .iter()
            .copied()
            .filter(|n| self.text(*n) != BLANK)
            .collect();
        let values: Vec<Node<'_>> = spec
            .child_by_field_name("value")
            .map(|list| {
                named(list)
                    .into_iter()
                    .filter(|v| v.kind() != "comment")
                    .collect()
            })
            .unwrap_or_default();
        let lit = (names.len() == 1
            && own.len() == 1
            && values.len() == 1
            && values[0].kind() == "func_literal")
            .then(|| values[0]);
        let mut ids = Vec::new();
        for n in own {
            let name = self.text(n);
            let id = match lit {
                Some(lit) => {
                    let to = lit
                        .child_by_field_name("body")
                        .map_or_else(|| end(lit), start);
                    let signature = self.text_signature(anchor, to);
                    self.symbol_of(labels::FUNCTION, &name, spec, anchor, 0, signature)
                }
                None => {
                    let signature = self.text_signature(anchor, end(spec));
                    self.symbol_of(labels::GLOBAL_VARIABLE, &name, spec, anchor, 0, signature)
                }
            };
            ids.push(id);
        }
        if let Some(lit) = lit {
            self.made.insert(lit.id(), ids[0]);
        }
        (names.len() == 1 && ids.len() == 1).then(|| ids[0])
    }
}

#[cfg(test)]
mod tests {
    use super::extract_go;
    use crate::contract::{ExtractedEdge, PACKAGE_UNPROVEN};

    fn is_unproven(edge: &ExtractedEdge) -> bool {
        edge.bound.as_deref() == Some(PACKAGE_UNPROVEN)
    }

    /// Each `references` edge of a file, as its reader and the name it reads, but for those the type
    /// checker alone may answer.
    fn reads(text: &str) -> Vec<(String, String)> {
        let extraction = extract_go("shop.go", text).expect("the file parses");
        extraction
            .edges
            .iter()
            .filter(|e| e.kind == "references" && !is_unproven(e))
            .map(|e| {
                let reader = extraction.symbols[e.src].qualified_name.clone();
                (reader, e.dst_name.clone())
            })
            .collect()
    }

    fn pair(reader: &str, name: &str) -> (String, String) {
        (reader.to_string(), name.to_string())
    }

    #[test]
    fn go_reads_a_package_level_name_once_per_symbol() {
        let text = "package shop\nconst Rate = 2\nfunc helper() int { return Rate }\nfunc Price(n int) int { return apply(helper) * Rate + Rate }\n";
        assert_eq!(
            reads(text),
            vec![
                pair("helper", "Rate"),
                pair("Price", "helper"),
                pair("Price", "Rate")
            ]
        );
    }

    #[test]
    fn go_reads_no_name_its_declaration_binds() {
        let text = "package shop\nvar limit = 1\nfunc helper() {}\nfunc a(limit int) int { return limit }\nfunc b() (limit int) { return limit }\nfunc c() int { helper := 1; return helper }\nfunc d(xs []int) { for limit := range xs { _ = limit } }\n";
        assert_eq!(reads(text), vec![]);
    }

    #[test]
    fn go_binds_every_name_of_a_long_parameter_list() {
        let text = "package shop\nvar a, k = 1, 2\nfunc f(a, b, c, d, e, f2, g, h, i, j, k int) int { return a + k }\nfunc g() (a, b, c, d, e, f2, g, h, i, j, k int) { return a + k, b, c, d, e, f2, g, h, i, j, k }\n";
        assert_eq!(reads(text), vec![]);
    }

    #[test]
    fn go_reads_no_callee_target_or_field_key() {
        let text = "package shop\nvar limit = 1\nfunc helper() {}\ntype T struct{ limit int }\nfunc a() T { helper(); limit = 2; limit++; return T{limit: 3} }\n";
        assert_eq!(reads(text), vec![]);
    }

    #[test]
    fn go_table_reads_the_functions_it_holds() {
        let text = "package shop\nfunc hookA() {}\nvar HOOKS = map[string]func(){\"a\": hookA}\nfunc Fire(n string) { HOOKS[n]() }\n";
        assert_eq!(
            reads(text),
            vec![pair("HOOKS", "hookA"), pair("Fire", "HOOKS")]
        );
    }

    /// Each read with a bound that is `unproven` or not, as its qualifier, its name and how it is bound.
    fn bound_reads(text: &str, unproven: bool) -> Vec<String> {
        let extraction = extract_go("shop.go", text).expect("the file parses");
        let of = |e: &ExtractedEdge| {
            let bound = e.bound.as_ref().filter(|_| e.kind == "references")?;
            let hint = e.hint.as_ref().map(|h| format!("{h}.")).unwrap_or_default();
            (is_unproven(e) == unproven).then(|| format!("{hint}{} {bound}", e.dst_name))
        };
        extraction.edges.iter().filter_map(of).collect()
    }

    /// Each read another file may answer.
    fn asked(text: &str) -> Vec<String> {
        bound_reads(text, false)
    }

    #[test]
    fn go_leaves_what_no_name_proves_to_the_type_checker() {
        for (body, left) in [
            ("func f(m T) { g(m.Rate) }", "m.Rate"),
            ("func f() { _ = T{Rate: 1} }", "Rate"),
            ("func f() { n := Rate; Rate := n; _ = Rate }", "Rate"),
            ("func f(Rate int) { g(Rate) }", ""),
            ("func f(m T) { m.Rate = 1; m.Rate() }", ""),
        ] {
            let left: Vec<String> = [left]
                .into_iter()
                .filter(|l| !l.is_empty())
                .map(|l| format!("{l} package-unproven"))
                .collect();
            assert_eq!(
                bound_reads(&format!("package shop\n{body}\n"), true),
                left,
                "{body}"
            );
        }
    }

    #[test]
    fn go_leaves_a_name_the_file_does_not_declare_to_the_package() {
        let text = "package shop\nimport m \"ex.com/m\"\nfunc f() { g(Rate, cfg.N, m.Rate, m.low); hooks[0](); m.Hooks[0](); m.Open() }\n";
        assert_eq!(
            asked(text),
            [
                "Rate package",
                "cfg.N package",
                "cfg package-operand",
                "m.Rate package",
                "hooks package-element",
                "m.Hooks package-element",
            ]
        );
    }

    #[test]
    fn go_asks_no_name_written_bound_or_in_a_declaration_it_cannot_read() {
        for body in [
            "func f() { Rate = 2; Rate++ }",
            "func f(m T, Rate int) { g(m.Rate, Rate) }",
            "func f() { _ = T{Rate: 1} }",
            "func f() { g(Rate ] ) }",
        ] {
            let asked = asked(&format!("package shop\n{body}\n"));
            assert!(asked.is_empty(), "{body}: {asked:?}");
        }
        // A selector that is written reads its operand alone.
        assert_eq!(
            asked("package shop\nfunc f() { m.Rate = 1; m.Rate++ }\n"),
            ["m package-operand"]
        );
        // A selector is no field's name, so as a key it is a value whatever the literal's type.
        assert_eq!(
            asked("package shop\nfunc f() { _ = T{m.Rate: 1} }\n"),
            ["m.Rate package", "m package-operand"]
        );
    }

    #[test]
    fn go_states_its_package_its_constraint_and_its_imports() {
        let text = "// Copyright\n\n//go:build linux\n\npackage shop\n\n//go:build no\nimport (\n\t\"fmt\"\n\tm \"ex.com/m\"\n\t_ \"ex.com/n\"\n\t. \"ex.com/o\"\n)\n";
        let extraction = extract_go("shop.go", text).expect("the file parses");
        let stated: Vec<_> = extraction
            .edges
            .iter()
            .map(|e| {
                (
                    e.kind.as_str(),
                    e.dst_name.as_str(),
                    e.hint.as_deref(),
                    e.local.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            stated,
            [
                ("in_package", "shop", Some("//go:build linux"), None),
                ("imports_package", "fmt", None, None),
                ("imports_package", "ex.com/m", None, Some("m")),
            ]
        );
    }
}
