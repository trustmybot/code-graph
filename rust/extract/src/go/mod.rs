//! Go, read through tree-sitter-go: its functions, methods, types and file-level names, the
//! function literals in them, and the calls each makes; each rule names the part of the Go spec
//! (https://go.dev/ref/spec) it reads.
pub mod builtins;
mod reads;

use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use crate::collector::{CallAt, Collector};
use crate::contract::{ExternalLookup, ExtractedSymbol, Extraction, labels};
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
fn exported_name(name: &str) -> u32 {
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

/// The names a package-level declaration binds anywhere inside it ("Declarations and scope").
fn bound_names(top: Node<'_>, src: &Source16) -> HashSet<String> {
    let mut names = HashSet::new();
    let mut add = |n: Option<Node<'_>>| {
        if let Some(n) = n.filter(|n| matches!(n.kind(), "identifier" | "type_identifier")) {
            let text = src.text(n);
            if text != BLANK {
                names.insert(text);
            }
        }
    };
    if top.kind() == "method_declaration"
        && let Some(receiver) = top.child_by_field_name("receiver")
    {
        for t in descendants_of_type(receiver, &["type_arguments"]) {
            for id in descendants_of_type(t, &["type_identifier"]) {
                add(Some(id));
            }
        }
    }
    let mut stack = vec![top];
    while let Some(node) = stack.pop() {
        match node.kind() {
            "parameter_declaration"
            | "variadic_parameter_declaration"
            | "type_parameter_declaration" => {
                for n in field_children(node, "name") {
                    add(Some(n));
                }
            }
            "var_spec" | "const_spec" => {
                if top_declaration(node).is_none() {
                    for n in field_children(node, "name") {
                        add(Some(n));
                    }
                }
            }
            "type_spec" | "type_alias" => {
                if node.parent().and_then(|p| p.parent()).map(|p| p.kind()) != Some("source_file") {
                    add(node.child_by_field_name("name"));
                }
            }
            "short_var_declaration"
            | "range_clause"
            | "receive_statement"
            | "type_switch_statement" => {
                let field = if node.kind() == "type_switch_statement" {
                    "alias"
                } else {
                    "left"
                };
                match node.child_by_field_name(field) {
                    Some(list) if list.kind() == "expression_list" => {
                        for n in named(list) {
                            add(Some(n));
                        }
                    }
                    list => add(list),
                }
            }
            _ => {}
        }
        stack.extend(named(node).into_iter().rev());
    }
    names
}

/// What a call's callee names, and where it is written.
enum Callee<'t> {
    Bare { name: Node<'t>, indexed: bool },
    Member { name: Node<'t>, on: Node<'t> },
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
        (Some(name), Some(on)) => Callee::Member { name, on },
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

/// The rules of one file, as `extractGo` closes over them.
struct Go<'a> {
    src: &'a Source16,
    out: &'a mut Collector,
    /// The package-level types by name, the first of each name.
    types: HashMap<String, usize>,
    /// The names package-level `var` and `const` declarations bind.
    top_data: HashSet<String>,
    /// The names each package-level declaration binds inside it, by the declaration's node id.
    bindings: HashMap<usize, HashSet<String>>,
    /// A function literal that is the one value of a package-level name: that name's own node.
    made: HashMap<usize, usize>,
    /// The names package-level function declarations bind.
    functions: HashSet<String>,
    /// The names calls call, by node id: no reads.
    callees: HashSet<usize>,
    /// The symbols and the names they read, each once.
    read: HashSet<(usize, String)>,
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
            read: HashSet::new(),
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
        self.declare_types(root);
        self.visit(root, 0, 0, 0);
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
            self.symbol_of(
                labels::METHOD,
                &format!("{name}.{own}"),
                m,
                m,
                type_symbol,
                signature,
            );
        }
    }

    /// Whether the package-level declaration around `node` binds `name` inside it.
    fn bound_around(&mut self, node: Node<'_>, name: &str) -> bool {
        let top = ancestors(node)
            .take_while(|p| p.kind() != "source_file")
            .last()
            .unwrap_or(node);
        let src = self.src;
        self.bindings
            .entry(top.id())
            .or_insert_with(|| bound_names(top, src))
            .contains(name)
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
            Callee::Member { name, on } => {
                let at = CallAt {
                    hint: Some(member_hint(&self.text(on))),
                    pos: start(name),
                    ..Default::default()
                };
                let name = self.text(name);
                self.out.call(scope, &name, line, at);
            }
            Callee::Bare {
                name: node,
                indexed,
            } => {
                let name = self.text(node);
                // An element of a global variable is called, so the variable itself is read.
                if !(indexed && self.top_data.contains(&name)) {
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
                let at = CallAt {
                    bound: bound.then_some("value"),
                    pos: start(node),
                    external: universe.then(|| ExternalLookup::builtin(&name)),
                    ..Default::default()
                };
                self.out.call(scope, &name, line, at);
            }
        }
    }

    /// A name read as a value and not called ("Declarations and scope"): a `references` edge to the
    /// package-level `var`, `const` or function of that name the file declares, once per symbol
    /// and name. None when the package-level declaration around the read binds the name itself.
    fn value_read(&mut self, node: Node<'_>, scope: usize) {
        let name = self.text(node);
        let declared = self.top_data.contains(&name) || self.functions.contains(&name);
        if name == BLANK
            || !declared
            || self.callees.contains(&node.id())
            || !reads::is_read(node)
            || self.bound_around(node, &name)
            || !self.read.insert((scope, name.clone()))
        {
            return;
        }
        self.out.edge(
            scope,
            "references",
            &name,
            start_line(node),
            Some(start(node)),
        );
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
            "var_spec" | "const_spec" => {
                if let Some(id) = self.package_value(node) {
                    (inner, inner_owner) = (id, id);
                }
            }
            "call_expression" | "type_conversion_expression" => self.call_edge(node, scope),
            "identifier" => self.value_read(node, scope),
            _ => {}
        }
        for c in named(node) {
            self.visit(c, inner, inner_container, inner_owner);
        }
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

    /// Each `references` edge of a file, as its reader and the name it reads.
    fn reads(text: &str) -> Vec<(String, String)> {
        let extraction = extract_go("shop.go", text).expect("the file parses");
        extraction
            .edges
            .iter()
            .filter(|e| e.kind == "references")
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
}
