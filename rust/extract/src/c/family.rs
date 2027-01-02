//! What C and C++ share in the code graph. The nodes of a file, the calls each makes, and the edges
//! name-based resolution proves inside one file; each rule names the section of the C standard
//! (ISO/IEC 9899:2011, "C11") or of the C++ standard (ISO/IEC 14882:2020, by its stable names) it
//! reads.
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use super::compare::{Declared, Kind};
use super::declarators::{hidden_by_member, is_misread_width};
use super::field_uses::{FieldRow, FieldUse, Variable, accesses_at, misread_from, unread_names};
use super::names;
use super::parse::{Blank, ConditionalReading, kind_of};
use super::scopes::Scopes;
use super::type_uses::{Made, Reader, TypeUse};
use crate::collector::{CallAt, Collector};
use crate::contract::{Declares, ExtractedSymbol, HeaderFacts, labels};
use crate::cpp::constructions::{self, Construction, Initialized, Names};
use crate::js::{is_space, trim};
use crate::kit::member_hint;
use crate::tree16::{
    COMMENT_TYPES, Source16, ancestors, children, descendants_of_type, doc_of, end, end_line,
    field_children, named, normalized_hash, signature_of, start, start_line,
};

/// The nodes a declarator names its entity by (C11 6.7.6; [dcl.decl]).
pub(super) const NAME_TYPES: &[&str] = &[
    "identifier",
    "field_identifier",
    "qualified_identifier",
    "destructor_name",
    "operator_name",
    "operator_cast",
    "template_function",
];

/// The declarators that wrap a name (C11 6.7.6; [dcl.meaning]).
pub(super) const WRAPPERS: &[&str] = &[
    "function_declarator",
    "pointer_declarator",
    "reference_declarator",
    "variadic_declarator",
    "array_declarator",
    "init_declarator",
    "attributed_declarator",
    "parenthesized_declarator",
];

/// The wrappers that leave a declarator's type as it is: parentheses (C11 6.7.6 p6), an attribute and an initializer.
const TRANSPARENT_WRAPPERS: &[&str] = &[
    "parenthesized_declarator",
    "attributed_declarator",
    "init_declarator",
];

/// A class (C++ [class.pre]), a structure or a union (C11 6.7.2.1), and an enumeration (C11 6.7.2.2; [dcl.enum]).
pub(super) const TYPE_SPECIFIERS: &[&str] = &[
    "class_specifier",
    "struct_specifier",
    "union_specifier",
    "enum_specifier",
];

/// The preprocessor's conditional groups (C11 6.10.1).
pub(super) const CONDITIONAL_GROUPS: &[&str] = &[
    "preproc_if",
    "preproc_ifdef",
    "preproc_else",
    "preproc_elif",
    "preproc_elifdef",
];

/// The C++ casts written like a function's call that are operators, not calls ([expr.cast]).
const CAST_KEYWORDS: &[&str] = &[
    "static_cast",
    "dynamic_cast",
    "const_cast",
    "reinterpret_cast",
];

/// The declarations that bind a name in a block or a parameter list (C11 6.2.1 p4; [basic.scope.block]).
pub(crate) const DECLARATION_HOLDERS: &[&str] = &[
    "parameter_declaration",
    "optional_parameter_declaration",
    "variadic_parameter_declaration",
    "declaration",
    "type_definition",
    "for_range_loop",
    "condition_clause",
];

/// Whether an enumeration's enumerators are named through it alone ([dcl.enum] p2).
pub(super) fn is_scoped_enum(node: Node<'_>) -> bool {
    node.kind() == "enum_specifier"
        && children(node)
            .iter()
            .any(|c| matches!(c.kind(), "class" | "struct"))
}

/// The nodes that hold declarations in sequence and add no scope of their own: a conditional group
/// and a linkage specification's body.
fn pass_through(kind: &str) -> bool {
    CONDITIONAL_GROUPS.contains(&kind) || kind == "declaration_list"
}

/// A C++ class-key's default access (C++ [class.access] p2).
fn default_access(kind: &str) -> &'static str {
    match kind {
        "class_specifier" => "private",
        _ => "public",
    }
}

/// Where the last part of a name starts.
pub(super) fn place_of(name: Node<'_>) -> usize {
    let mut at = name;
    while matches!(
        at.kind(),
        "qualified_identifier" | "nested_namespace_specifier"
    ) && let Some(last) = at.child_by_field_name("name").or_else(|| named(at).pop())
    {
        at = last;
    }
    start(at)
}

/// `declared`: the name a declarator may declare, and whether it declares a function. Where the parser broke the
/// declaration the name is a guess: it may hide another, and only [`names::told`] names a node.
pub fn declared(decl: Option<Node<'_>>) -> Option<(Node<'_>, bool)> {
    let mut chain: Vec<&str> = Vec::new();
    let mut n = decl;
    while let Some(at) = n {
        if NAME_TYPES.contains(&at.kind()) {
            let near = chain
                .iter()
                .rev()
                .find(|t| !TRANSPARENT_WRAPPERS.contains(t));
            let fn_ = at.kind() == "operator_cast" || near == Some(&"function_declarator");
            return Some((at, fn_));
        }
        if !WRAPPERS.contains(&at.kind()) {
            return None;
        }
        chain.push(at.kind());
        n = at.child_by_field_name("declarator").or_else(|| {
            named(at)
                .into_iter()
                .find(|c| WRAPPERS.contains(&c.kind()) || NAME_TYPES.contains(&c.kind()))
        });
    }
    None
}

/// `s.replace(/\s+/g, ' ')`.
fn collapse_spaces(s: &str) -> String {
    let mut out = String::new();
    let mut in_space = false;
    for c in s.chars() {
        if is_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

/// `s.replace(/^~\s*/, '')`.
fn without_tilde(s: &str) -> &str {
    s.strip_prefix('~')
        .map_or(s, |rest| rest.trim_start_matches(is_space))
}

/// `partsOf`: a name as its parts, `a::B::f` as [a, B, f]; `global` when it starts with `::`.
pub fn parts_of(n: Node<'_>, src: &Source16) -> (Vec<String>, bool) {
    match n.kind() {
        "qualified_identifier" => {
            let (mut head, global) = n
                .child_by_field_name("scope")
                .map_or((Vec::new(), true), |s| parts_of(s, src));
            if let Some(name) = n.child_by_field_name("name") {
                head.extend(parts_of(name, src).0);
            }
            (head, global)
        }
        "template_function" | "template_type" | "template_method" => n
            .child_by_field_name("name")
            .map_or_else(|| (vec![src.text(n)], false), |name| parts_of(name, src)),
        // `template N<T>`, whose first word the parser may take from a template's head before it.
        "dependent_name" => named(n)
            .into_iter()
            .rfind(|c| !c.is_error())
            .map_or_else(|| (vec![src.text(n)], false), |name| parts_of(name, src)),
        "destructor_name" => (vec![format!("~{}", without_tilde(&src.text(n)))], false),
        "operator_name" => {
            let units: Vec<u16> = src.text(n).encode_utf16().skip("operator".len()).collect();
            let rest: String = String::from_utf16_lossy(&units)
                .chars()
                .filter(|&c| !is_space(c))
                .collect();
            let word = rest
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_');
            let part = if word {
                format!("operator {rest}")
            } else {
                format!("operator{rest}")
            };
            (vec![part], false)
        }
        "operator_cast" => {
            let ty = n
                .child_by_field_name("type")
                .map(|t| src.text(t))
                .unwrap_or_default();
            (vec![format!("operator {}", collapse_spaces(&ty))], false)
        }
        "nested_namespace_specifier" => {
            let parts = src
                .text(n)
                .split("::")
                .map(|p| trim(without_inline(p)).to_string())
                .filter(|p| !p.is_empty())
                .collect();
            (parts, false)
        }
        _ => (vec![src.text(n)], false),
    }
}

/// `p.replace(/^\s*inline\s+/, '')`.
fn without_inline(p: &str) -> &str {
    let rest = p.trim_start_matches(is_space);
    match rest.strip_prefix("inline") {
        Some(after) if after.starts_with(is_space) => after.trim_start_matches(is_space),
        _ => p,
    }
}

/// The last part of a name, or `''`.
pub(crate) fn last_part(n: Node<'_>, src: &Source16) -> String {
    parts_of(n, src).0.pop().unwrap_or_default()
}

/// `spanOf`: the node a declaration's lines and doc start at, its outermost `template <…>` head.
fn span_of(n: Node<'_>) -> Node<'_> {
    ancestors(n)
        .take_while(|p| p.kind() == "template_declaration")
        .last()
        .unwrap_or(n)
}

/// `groupsOf`: the conditional groups around a node, the grammar's and the kept ones, as keys.
fn groups_of(n: Node<'_>, kept: &[Blank]) -> Vec<String> {
    let mut out = Vec::new();
    for at in ancestors(n) {
        if CONDITIONAL_GROUPS.contains(&at.kind()) {
            out.push(format!("node {}", at.id()));
        }
    }
    for &(from, to) in kept {
        if start(n) >= from && start(n) < to {
            out.push(format!("kept {from}"));
        }
    }
    out
}

/// `compiledWith`: every conditional group around `target` is around `call` too.
fn compiled_with(target: Node<'_>, call: Node<'_>, kept: &[Blank]) -> bool {
    let around: HashSet<String> = groups_of(call, kept).into_iter().collect();
    groups_of(target, kept).iter().all(|g| around.contains(g))
}

/// `membersOf`: the members a body holds in order, those inside a conditional group included.
fn members_of(body: Node<'_>) -> Vec<Node<'_>> {
    named(body)
        .into_iter()
        .flat_map(|m| {
            if pass_through(m.kind()) {
                members_of(m)
            } else {
                vec![m]
            }
        })
        .collect()
}

/// `hasStorage`: whether a declaration has the storage class `word` (C11 6.7.1; [dcl.stc]).
fn has_storage(decl: Node<'_>, word: &str, src: &Source16) -> bool {
    named(decl)
        .into_iter()
        .any(|c| c.kind() == "storage_class_specifier" && src.text(c) == word)
}

/// `isExtern`: written `extern`, or directly in a linkage specification with no braces ([dcl.link] p8).
fn is_extern(decl: Node<'_>, src: &Source16) -> bool {
    has_storage(decl, "extern", src) || kind_of(decl.parent()) == "linkage_specification"
}

/// One class of the file and what its body declares (C++ [class.mem]).
struct ClassInfo<'t> {
    node: Node<'t>,
    full: String,
    own: String,
    symbol: usize,
    functions: HashMap<String, Vec<Node<'t>>>,
    others: HashSet<String>,
    usings: HashSet<String>,
    /// The functions it names as friends, which are no members of it ([class.friend]).
    friends: HashSet<String>,
    /// The names it may have by what the parser could not read ([`unread_names`]), and by its
    /// declarators ([`hidden_by_member`]). They only hide a field from an access.
    unread: HashSet<String>,
    nested: HashMap<String, Vec<usize>>,
}

/// The function a call is written in.
struct FnInfo<'t> {
    node: Node<'t>,
    cls: Option<usize>,
    member: bool,
    ns: String,
    /// Whether it is a member of a class of a function.
    in_local_class: bool,
    /// Whether its head states a type, as each function's does but a member's (C11 6.9.1; [dcl.fct]):
    /// another's is a macro's.
    has_type: bool,
}

#[derive(PartialEq, Eq, Clone, Copy)]
enum EntryKind {
    Definition,
    Declaration,
    Other,
}

/// A declaration at namespace scope, by its namespace and name.
struct NsEntry<'t> {
    kind: EntryKind,
    node: Node<'t>,
    symbol: Option<usize>,
    template: bool,
    provable: bool,
}

/// Where the visit is.
#[derive(Clone)]
struct Ctx {
    prefix: Vec<String>,
    ns: String,
    internal: bool,
    container: usize,
    scope: usize,
    owner: usize,
    cls: Option<usize>,
    fn_: Option<usize>,
    local: bool,
    /// Whether the parser reads what is around as a function and the text does not.
    is_misread: bool,
    /// The symbol that writes a type there, when it is not `scope`.
    type_owner: Option<usize>,
}

/// The hint of a C++ call that copies its argument when it constructs that argument's class: it has one
/// argument, of a type its text does not tell. The build keeps it on a construction alone.
pub const MAY_COPY: &str = "<may-copy>";

/// Whether `call` has one argument, which may be an object of a class: no literal, pointer or lambda.
fn may_copy(call: Node<'_>) -> bool {
    let Some(arguments) = call.child_by_field_name("arguments") else {
        return false;
    };
    let mut cursor = arguments.walk();
    let given: Vec<Node> = arguments
        .named_children(&mut cursor)
        .filter(|n| !COMMENT_TYPES.contains(&n.kind()))
        .collect();
    matches!(given[..], [one] if may_be_object(one))
}

/// Whether the value `one` may be an object of a class: no literal, pointer or lambda.
fn may_be_object(one: Node<'_>) -> bool {
    let address = one.kind() == "pointer_expression"
        && one
            .child_by_field_name("operator")
            .is_some_and(|operator| operator.kind() == "&");
    let no_object = [
        "number_literal",
        "string_literal",
        "raw_string_literal",
        "concatenated_string",
        "char_literal",
        "true",
        "false",
        "null",
        "this",
        "new_expression",
        "sizeof_expression",
        "lambda_expression",
    ];
    !address && !no_object.contains(&one.kind())
}

/// A call waiting for the rules once every declaration is known.
struct Pending<'t> {
    call: Node<'t>,
    name: Node<'t>,
    hint: Option<String>,
    scope: usize,
    fn_: Option<usize>,
}

struct Family<'t, 's> {
    cpp: bool,
    src: &'s Source16,
    kept: &'s [Blank],
    out: &'s mut Collector,
    module_symbol: usize,
    class_infos: Vec<ClassInfo<'t>>,
    fns: Vec<FnInfo<'t>>,
    classes: HashMap<String, Vec<usize>>,
    namespaces: HashMap<String, usize>,
    symbol_by_node: HashMap<usize, usize>,
    out_of_line: HashMap<String, Vec<(usize, Node<'t>)>>,
    ns_entries: HashMap<String, Vec<NsEntry<'t>>>,
    pending: Vec<Pending<'t>>,
    /// The row of each type with a body, by its node.
    type_rows: HashMap<usize, usize>,
    type_uses: Vec<TypeUse<'t>>,
    /// The constructions C++ writes with no call expression, and the types' names they hold.
    made: Vec<Written<'t>>,
    made_names: HashSet<usize>,
    names: Names<'t>,
    macros: HashSet<String>,
    /// The nodes around the one visited, outermost first. Inside a function none is left out but the
    /// body of a class.
    path: Vec<Node<'t>>,
    field_uses: Vec<FieldUse<'t>>,
    field_rows: Vec<FieldRow<'t>>,
    /// Where the members of a type may have ended before the parser says, by its row.
    misread: HashMap<usize, usize>,
    /// The variables declared outside every function, by name.
    variables: HashMap<String, Vec<Variable<'t>>>,
    /// The bodies of the file's text.
    scopes: &'s Scopes<'s>,
    /// What the file declares, and where the text proves a name of the parser false.
    declared: Vec<Declared>,
    false_names: RefCell<HashSet<usize>>,
}

/// A construction written with no call expression, waiting for the rules.
struct Written<'t> {
    made: Made<'t>,
    /// What writes it, a declaration, a literal or an initializer.
    node: Node<'t>,
    fn_: Option<usize>,
}

/// What a parse of a file declares, to be compared with another's: each name by its place in the text, and the places
/// of the names the text proves false.
pub(super) struct Answer {
    pub declared: Vec<Declared>,
    pub false_names: HashSet<usize>,
}

/// `extractFamily`: the nodes and calls of a C or C++ file, by its dialect's rules, into `out`. With `only_declared`
/// it stops at what the file declares, which is all a comparison of two parses reads.
pub(super) fn extract_family(
    cpp: bool,
    root: Node<'_>,
    src: &Source16,
    reading: &ConditionalReading,
    scopes: &Scopes<'_>,
    only_declared: bool,
    out: &mut Collector,
) -> Answer {
    let mut family = Family {
        cpp,
        src,
        kept: &reading.kept,
        out,
        module_symbol: 0,
        class_infos: Vec::new(),
        fns: Vec::new(),
        classes: HashMap::new(),
        namespaces: HashMap::new(),
        symbol_by_node: HashMap::new(),
        out_of_line: HashMap::new(),
        ns_entries: HashMap::new(),
        pending: Vec::new(),
        type_rows: HashMap::new(),
        type_uses: Vec::new(),
        made: Vec::new(),
        made_names: HashSet::new(),
        names: Names::default(),
        macros: HashSet::new(),
        path: Vec::new(),
        field_uses: Vec::new(),
        field_rows: Vec::new(),
        misread: HashMap::new(),
        variables: HashMap::new(),
        scopes,
        declared: Vec::new(),
        false_names: RefCell::default(),
    };
    let ctx = Ctx {
        prefix: Vec::new(),
        ns: String::new(),
        internal: false,
        container: 0,
        scope: 0,
        owner: 0,
        cls: None,
        fn_: None,
        local: false,
        is_misread: false,
        type_owner: None,
    };
    let macros = family.macros(root, &reading.dropped);
    family.macros = macros.clone();
    family.visit_children(root, &ctx, None);
    if only_declared {
        return Answer {
            declared: family.declared,
            false_names: family.false_names.into_inner(),
        };
    }
    family.calls(&macros);
    let made = family.proven_made(&macros);
    let reader = Reader {
        cpp,
        src,
        opened_by: &reading.opened_by,
        rows: &family.type_rows,
        macros: &macros,
        root,
        names: RefCell::default(),
    };
    reader.write_made(made, family.out);
    reader.write_uses(family.type_uses, family.out);
    reader.write_fields(family.field_uses, &family.variables, family.out);
    let mut facts = HeaderFacts::default();
    let hiding = family.class_infos.iter().flat_map(|class| {
        let names = class.functions.keys().chain(&class.others);
        names
            .chain(&class.usings)
            .chain(&class.unread)
            .map(|name| (class.symbol, name.clone()))
    });
    let mut hiding: Vec<(usize, String)> = hiding.collect();
    hiding.sort();
    hiding.dedup();
    reader.write_members(&family.field_rows, hiding, &mut facts);
    reader.write_facts(facts, family.out);
    Answer {
        declared: family.declared,
        false_names: family.false_names.into_inner(),
    }
}

impl<'t> Family<'t, '_> {
    fn text(&self, n: Node<'_>) -> String {
        self.src.text(n)
    }

    /// The name the declarator of `holder` gives a node, and whether it is a function's ([`names::told`]).
    fn told(&self, holder: Node<'t>, declarator: Node<'t>) -> Option<(Node<'t>, bool)> {
        let Some((name, is_function)) = names::told(holder, declarator, self.cpp, self.src) else {
            if let Some((name, _)) = declared(Some(declarator)) {
                self.false_names.borrow_mut().insert(place_of(name));
            }
            return None;
        };
        let whole =
            (self.cpp && is_function).then(|| names::in_lost_class(name, self.src, self.scopes));
        Some((whole.flatten().unwrap_or(name), is_function))
    }

    /// [`told`](Self::told) of the first declarator of `holder`.
    fn first_told(&self, holder: Node<'t>) -> Option<(Node<'t>, bool)> {
        self.told(holder, holder.child_by_field_name("declarator")?)
    }

    /// Records that `node` declares `name` as `path`, for the comparison of two parses.
    fn declare(&mut self, kind: Kind, name: Node<'t>, node: Node<'t>, path: &str, ctx: &Ctx) {
        let of_type = node
            .child_by_field_name("type")
            .and_then(|ty| ty.child_by_field_name("body"));
        let body = node.child_by_field_name("body");
        let head = body.or(of_type).map_or(end(node), start);
        self.declared.push(Declared {
            kind,
            place: place_of(name),
            head: (start(node), head.max(end(name))),
            body: body.map(|body| (start(body), end(body))),
            own: last_part(name, self.src),
            path: path.to_string(),
            around: ctx.prefix.clone(),
            is_local: ctx.local,
            is_misread: kind == Kind::Data && ctx.is_misread,
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn symbol_of(
        &mut self,
        kind: &str,
        name: &str,
        node: Node<'t>,
        anchor: Node<'t>,
        parent: usize,
        exported: bool,
        reach: Option<&str>,
    ) -> usize {
        let symbol = ExtractedSymbol {
            kind: kind.to_string(),
            qualified_name: name.to_string(),
            signature: signature_of(node, self.src, COMMENT_TYPES),
            doc: doc_of(anchor, self.src),
            start_line: start_line(anchor),
            end_line: end_line(anchor),
            body_hash: normalized_hash(anchor, self.src),
            exported: u32::from(exported),
            parent: Some(parent),
            reach: reach.map(str::to_string),
            ..Default::default()
        };
        let key = format!("{kind}\u{0}{}\u{0}{name}", start(anchor));
        self.out.symbol(symbol, Some(key))
    }

    fn add_entry(&mut self, ns: &str, name: &str, entry: NsEntry<'t>) {
        self.ns_entries
            .entry(format!("{ns}\u{0}{name}"))
            .or_default()
            .push(entry);
    }

    fn other_entry(node: Node<'t>) -> NsEntry<'t> {
        NsEntry {
            kind: EntryKind::Other,
            node,
            symbol: None,
            template: false,
            provable: false,
        }
    }

    /// `recordDeclaration`: a namespace-scope declaration's entries for the lookup rules.
    fn record_declaration(&mut self, decl: Node<'t>, ctx: &Ctx) {
        for d in field_children(decl, "declarator") {
            let Some((name, fn_)) = self.told(decl, d) else {
                // A name that cannot be told may still be that of what it hides.
                if let Some((name, _)) = declared(Some(d)) {
                    let name = last_part(name, self.src);
                    self.add_entry(&ctx.ns, &name, Self::other_entry(decl));
                }
                continue;
            };
            let (parts, _) = parts_of(name, self.src);
            if parts.len() != 1 {
                continue;
            }
            if !fn_ {
                let variable = Variable {
                    scope: ctx.prefix.join("::"),
                    declaration: decl,
                    declarator: d,
                };
                let known = self.variables.entry(parts[0].clone()).or_default();
                known.push(variable);
            }
            let entry = NsEntry {
                kind: if fn_ {
                    EntryKind::Declaration
                } else {
                    EntryKind::Other
                },
                node: decl,
                symbol: None,
                template: kind_of(decl.parent()) == "template_declaration",
                provable: false,
            };
            self.add_entry(&ctx.ns, &parts[0], entry);
        }
    }

    /// `fieldsOf`: a data member declaration's fields, held by `holder`.
    fn fields_of(&mut self, decl: Node<'t>, holder: (&str, usize), visible: bool, ctx: &Ctx) {
        let exported = visible && self.out.symbol_mut(holder.1).exported == 1;
        let declarators = field_children(decl, "declarator");
        if declarators.is_empty() {
            let ty = decl.child_by_field_name("type");
            let body = ty.and_then(|t| t.child_by_field_name("body"));
            if let (Some(ty), Some(body)) = (ty, body)
                && matches!(ty.kind(), "struct_specifier" | "union_specifier")
                && ty.child_by_field_name("name").is_none()
            {
                for m in members_of(body) {
                    if m.kind() == "field_declaration" {
                        self.fields_of(m, holder, visible, ctx);
                    }
                }
            }
            return;
        }
        let anchor = span_of(decl);
        for d in declarators {
            let Some((name, fn_)) = self.told(decl, d) else {
                continue;
            };
            if fn_ {
                continue;
            }
            let own = last_part(name, self.src);
            if !own.is_empty() {
                let field = format!("{}.{own}", holder.0);
                self.declare(Kind::Data, name, decl, &field, ctx);
                let row = self.symbol_of(
                    labels::FIELD,
                    &field,
                    decl,
                    anchor,
                    holder.1,
                    exported,
                    None,
                );
                self.field_rows.push(FieldRow {
                    of: holder.1,
                    row,
                    name: own,
                    declaration: decl,
                    declarator: d,
                    is_held: self
                        .misread
                        .get(&holder.1)
                        .is_none_or(|at| start(decl) < *at),
                });
            }
        }
    }

    /// Records what the enumeration of `body` declares in the scope around it, for the lookup rules: a
    /// scoped one declares nothing there ([dcl.enum] p11).
    fn enumerators(&mut self, body: Node<'t>, ctx: &Ctx) {
        if body.parent().is_some_and(is_scoped_enum) {
            return;
        }
        for e in named(body) {
            let name = (e.kind() == "enumerator")
                .then(|| e.child_by_field_name("name"))
                .flatten()
                .map(|n| self.text(n));
            let Some(name) = name.filter(|n| !n.is_empty()) else {
                continue;
            };
            if let Some(cls) = ctx.cls {
                self.class_infos[cls].others.insert(name);
            } else if !ctx.local {
                self.add_entry(&ctx.ns, &name, Self::other_entry(e));
            }
        }
    }

    /// `visitType`: a class, structure, union or enumeration with a body.
    fn visit_type(&mut self, node: Node<'t>, ctx: &Ctx, access: Option<&str>) {
        let body = node.child_by_field_name("body");
        let statement = node.parent().filter(|h| {
            matches!(
                h.kind(),
                "type_definition" | "declaration" | "field_declaration"
            )
        });
        let mut own: Option<Vec<String>> = None;
        let mut named_by = node.child_by_field_name("name");
        if let Some(name) = named_by {
            own = Some(parts_of(name, self.src).0);
        } else if let Some(statement) = statement.filter(|s| s.kind() == "type_definition") {
            let typedef = self.first_told(statement).map(|(n, _)| n).or_else(|| {
                named(statement)
                    .into_iter()
                    .find(|c| c.kind() == "type_identifier")
            });
            named_by = typedef;
            if let Some(n) = typedef {
                own = Some(vec![self.text(n)]);
            }
        }
        let (Some(body), Some(own)) = (body, own.filter(|o| !o.is_empty())) else {
            if let Some(body) = body.filter(|_| node.kind() == "enum_specifier") {
                self.enumerators(body, ctx);
            }
            self.visit_children(node, ctx, None);
            return;
        };
        let full: Vec<String> = if self.cpp {
            ctx.prefix.iter().chain(&own).cloned().collect()
        } else {
            own.clone()
        };
        let name = full.join(".");
        let anchor = span_of(statement.unwrap_or(node));
        let exported = !ctx.internal && !ctx.local && access.is_none_or(|a| a == "public");
        let label = if ctx.local && self.cpp {
            own.join(".")
        } else {
            name.clone()
        };
        let reach = ctx.local.then_some("nested");
        if let Some(named_by) = named_by {
            self.declare(Kind::Type, named_by, node, &label, ctx);
        }
        let symbol = self.symbol_of(
            labels::TYPE,
            &label,
            node,
            anchor,
            ctx.container,
            exported,
            reach,
        );
        self.type_rows.insert(node.id(), symbol);
        self.misread
            .extend(misread_from(body).map(|at| (symbol, at)));
        if self.cpp && node.kind() != "enum_specifier" {
            self.out.symbol_mut(symbol).makes_objects = Some(1);
        }
        let own_last = own.last().cloned().unwrap_or_default();
        if let Some(cls) = ctx.cls {
            self.class_infos[cls].others.insert(own_last.clone());
        } else if !ctx.local && self.cpp {
            let is_class = node.kind() != "enum_specifier";
            let entry = NsEntry {
                symbol: is_class.then_some(symbol),
                template: kind_of(node.parent()) == "template_declaration",
                ..Self::other_entry(node)
            };
            self.add_entry(&ctx.ns, &own_last, entry);
        }
        let inner = Ctx {
            container: symbol,
            scope: symbol,
            owner: symbol,
            type_owner: None,
            ..ctx.clone()
        };
        if node.kind() == "enum_specifier" {
            self.enumerators(body, ctx);
            if let Some(base) = node.child_by_field_name("base") {
                self.visit(base, &inner, None);
            }
            self.visit_children(body, &inner, None);
            return;
        }
        if !self.cpp {
            if !ctx.local {
                for m in members_of(body) {
                    if m.kind() == "field_declaration" {
                        self.fields_of(m, (&name, symbol), true, ctx);
                    }
                }
            }
            self.visit_children(body, &inner, None);
            return;
        }
        let info = ClassInfo {
            node,
            full: name.clone(),
            own: own_last.clone(),
            symbol,
            functions: HashMap::new(),
            others: HashSet::new(),
            usings: HashSet::new(),
            friends: HashSet::new(),
            unread: HashSet::new(),
            nested: HashMap::new(),
        };
        self.class_infos.push(info);
        let index = self.class_infos.len() - 1;
        self.classes.entry(name).or_default().push(index);
        if let Some(cls) = ctx.cls {
            self.class_infos[cls]
                .nested
                .entry(own_last)
                .or_default()
                .push(index);
        }
        self.symbol_by_node.insert(node.id(), symbol);
        let inner = Ctx {
            prefix: if ctx.local { own } else { full },
            cls: Some(index),
            ..inner
        };
        for c in named(node) {
            if c.kind() == "base_class_clause" {
                // The class writes the types it is made from; what runs there is the code's around it.
                self.visit(
                    c,
                    &Ctx {
                        type_owner: Some(symbol),
                        ..ctx.clone()
                    },
                    None,
                );
            } else if c != body {
                self.visit(c, ctx, None);
            }
        }
        self.visit_class_body(body, &inner, default_access(node.kind()));
    }

    /// `visitClassBody`: each member in order, with the access the last access specifier gives.
    fn visit_class_body(&mut self, body: Node<'t>, ctx: &Ctx, start_access: &str) {
        let mut access = start_access.to_string();
        for m in named(body) {
            self.class_member(m, ctx, &mut access);
        }
    }

    fn class_member(&mut self, m: Node<'t>, ctx: &Ctx, access: &mut String) {
        let cls = ctx.cls.expect("a class body is visited with its class");
        if m.kind() == "access_specifier" {
            *access = self
                .text(m)
                .chars()
                .filter(|&c| !is_space(c) && c != ':')
                .collect();
            return;
        }
        if pass_through(m.kind()) {
            for c in named(m) {
                self.class_member(c, ctx, access);
            }
            return;
        }
        if m.kind() == "template_declaration"
            && let Some(inner) = named(m)
                .into_iter()
                .find(|c| c.kind() != "template_parameter_list")
        {
            self.class_member(inner, ctx, access);
            return;
        }
        let public = access == "public";
        let unread = unread_names(m, &self.class_infos[cls].own, self.src);
        self.class_infos[cls].unread.extend(unread);
        let hidden = hidden_by_member(m, &self.class_infos[cls].own, self.src);
        self.class_infos[cls].unread.extend(hidden);
        match m.kind() {
            "function_definition" => self.visit_function(m, ctx, Some(access), false),
            "field_declaration" | "declaration" => {
                if !ctx.local {
                    let full = self.class_infos[cls].full.clone();
                    let symbol = self.class_infos[cls].symbol;
                    self.fields_of(m, (&full, symbol), public, ctx);
                }
                for d in field_children(m, "declarator") {
                    let Some((d_name, fn_)) = self.told(m, d) else {
                        continue;
                    };
                    let own = last_part(d_name, self.src);
                    if !fn_ {
                        self.class_infos[cls].others.insert(own);
                        continue;
                    }
                    let info = &mut self.class_infos[cls];
                    if own != info.own {
                        info.functions.entry(own.clone()).or_default().push(m);
                    }
                    let pure = m
                        .child_by_field_name("default_value")
                        .is_some_and(|v| self.text(v) == "0");
                    if pure {
                        let name = format!("{}.{own}", self.class_infos[cls].full);
                        let parent = self.class_infos[cls].symbol;
                        self.declare(Kind::Function, d_name, m, &name, ctx);
                        let symbol = self.symbol_of(
                            labels::METHOD,
                            &name,
                            m,
                            span_of(m),
                            parent,
                            public,
                            None,
                        );
                        self.symbol_by_node.insert(m.id(), symbol);
                    }
                }
                self.construction(m, ctx);
                self.visit_children(m, ctx, Some(access));
            }
            "friend_declaration" => {
                for c in named(m) {
                    let f = if matches!(c.kind(), "function_definition" | "declaration") {
                        self.first_told(c)
                    } else {
                        None
                    };
                    if let Some((name, _)) = f {
                        let own = last_part(name, self.src);
                        self.class_infos[cls].friends.insert(own);
                    }
                    if c.kind() == "function_definition" {
                        self.visit_function(c, ctx, Some(access), true);
                    } else {
                        self.visit(c, ctx, None);
                    }
                }
            }
            "using_declaration" => {
                let q = named(m)
                    .into_iter()
                    .find(|c| matches!(c.kind(), "qualified_identifier" | "identifier"));
                if let Some(q) = q {
                    let own = last_part(q, self.src);
                    self.class_infos[cls].usings.insert(own);
                }
            }
            "alias_declaration" | "type_definition" => {
                let n = m
                    .child_by_field_name("name")
                    .or_else(|| declared(m.child_by_field_name("declarator")).map(|(n, _)| n));
                if let Some(n) = n {
                    let text = self.text(n);
                    self.class_infos[cls].others.insert(text);
                }
                self.visit_children(m, ctx, Some(access));
            }
            _ => self.visit(m, ctx, Some(access)),
        }
    }

    /// `visitFunction`: a function definition, a member function, a constructor, a destructor or a
    /// conversion function.
    fn visit_function(&mut self, node: Node<'t>, ctx: &Ctx, access: Option<&str>, friend: bool) {
        let Some((d_name, d_fn)) = self.first_told(node) else {
            self.visit_unnamed(node, ctx, friend);
            return;
        };
        let (parts, global) = parts_of(d_name, self.src);
        let own = parts.last().cloned().unwrap_or_else(|| self.text(d_name));
        let anchor = span_of(node);
        let is_member = ctx.cls.is_some() && !friend;
        let has_type = node.child_by_field_name("type").is_some();
        let provable = d_fn
            && (!self.cpp
                || has_type
                || is_member
                || parts.len() > 1
                || matches!(d_name.kind(), "destructor_name" | "operator_cast"));
        let mut kind = labels::FUNCTION;
        let name: String;
        let mut parent = ctx.container;
        let exported: bool;
        let mut cls: Option<usize> = None;
        let mut ns = ctx.ns.clone();
        let mut qualified_ns: Option<String> = None;
        if is_member {
            let c = ctx.cls.expect("a member has its class");
            kind = labels::METHOD;
            cls = Some(c);
            let info = &mut self.class_infos[c];
            name = format!("{}.{own}", info.full);
            parent = info.symbol;
            exported = access == Some("public");
            if own != info.own {
                info.functions.entry(own.clone()).or_default().push(node);
            }
        } else if self.cpp && parts.len() > 1 {
            // A qualified name defines a member of the class or the namespace it names ([dcl.meaning]
            // p1), looked up from the scope the definition is in, out ([basic.lookup.qual]).
            let qual = &parts[..parts.len() - 1];
            let mut bases: Vec<&[String]> = Vec::new();
            if !global {
                for i in 0..ctx.prefix.len() {
                    bases.push(&ctx.prefix[..ctx.prefix.len() - i]);
                }
            }
            bases.push(&[]);
            let mut found: Option<usize> = None;
            let mut found_ns: Option<Vec<String>> = None;
            for base in bases {
                let path: Vec<String> = base.iter().chain(qual).cloned().collect();
                if let Some(known) = self.classes.get(&path.join(".")) {
                    found = (known.len() == 1).then(|| known[0]);
                    break;
                }
                if self.namespaces.contains_key(&path.join("::")) {
                    found_ns = Some(path);
                    break;
                }
            }
            if let Some(found_ns) = found_ns {
                let key = found_ns.join("::");
                name = found_ns
                    .iter()
                    .chain([&own])
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(".");
                parent = self.namespaces[&key];
                ns = key.clone();
                qualified_ns = Some(key);
            } else {
                kind = labels::METHOD;
                cls = found;
                name = match found {
                    Some(f) => format!("{}.{own}", self.class_infos[f].full),
                    None => {
                        let head: &[String] = if global { &[] } else { &ctx.prefix };
                        head.iter()
                            .chain(&parts)
                            .cloned()
                            .collect::<Vec<_>>()
                            .join(".")
                    }
                };
                parent = found.map_or(self.module_symbol, |f| self.class_infos[f].symbol);
            }
            exported = !ctx.internal;
        } else {
            name = if self.cpp && !friend {
                ctx.prefix
                    .iter()
                    .chain([&own])
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(".")
            } else {
                own.clone()
            };
            exported = !ctx.internal && !has_storage(node, "static", self.src);
        }
        let reach = (ctx.local && !is_member).then_some("nested");
        self.declare(Kind::Function, d_name, node, &name, ctx);
        let symbol = self.symbol_of(kind, &name, node, anchor, parent, exported, reach);
        // One defined apart from its class says its class's name twice ([class.qual] p2) and states no
        // type, whether or not the file defines the class.
        let constructs = match cls {
            Some(c) => own == self.class_infos[c].own,
            None => !has_type && parts.len() > 1 && parts[parts.len() - 2] == own,
        };
        if self.cpp && kind == labels::METHOD && constructs {
            self.out.symbol_mut(symbol).constructs = Some(1);
        }
        self.symbol_by_node.insert(node.id(), symbol);
        if kind == labels::METHOD
            && !is_member
            && let Some(c) = cls
        {
            let key = format!("{}\u{0}{own}", self.class_infos[c].full);
            self.out_of_line
                .entry(key)
                .or_default()
                .push((symbol, anchor));
        }
        if !is_member && !friend && !ctx.local && (kind == labels::FUNCTION || !self.cpp) {
            let entry = NsEntry {
                kind: EntryKind::Definition,
                node: anchor,
                symbol: Some(symbol),
                template: anchor != node,
                provable,
            };
            let at = qualified_ns.unwrap_or_else(|| ctx.ns.clone());
            self.add_entry(&at, &own, entry);
        }
        self.fns.push(FnInfo {
            node,
            cls,
            member: kind == labels::METHOD,
            ns,
            in_local_class: is_member && ctx.local,
            has_type,
        });
        let inner = Ctx {
            prefix: Vec::new(),
            container: symbol,
            scope: symbol,
            owner: symbol,
            cls: None,
            fn_: Some(self.fns.len() - 1),
            local: true,
            ..ctx.clone()
        };
        self.visit_children(node, &inner, None);
    }

    /// Visits a function whose name cannot be told. It is no node, so what is around it owns what it
    /// writes. Its locals are a function's, but for two that are not: one the parser gives no name, unless the text has
    /// a function's body there, and one that is a namespace or a class the parser lost, where the text has the
    /// same ones around it as the parser.
    fn visit_unnamed(&mut self, node: Node<'t>, ctx: &Ctx, friend: bool) {
        let place = node.child_by_field_name("body").unwrap_or(node);
        let is_function = self.scopes.is_in_function(start(place));
        let has_name = declared(node.child_by_field_name("declarator")).is_some();
        let is_around = || {
            let units = |name: &String| name.encode_utf16().collect();
            let prefix: Vec<Vec<u16>> = ctx.prefix.iter().map(units).collect();
            self.scopes.are_around(start(node), &prefix)
        };
        if !ctx.local && !is_function && (!has_name || is_around()) {
            let inner = Ctx {
                is_misread: true,
                ..ctx.clone()
            };
            self.visit_children(node, &inner, None);
            return;
        }
        let cls = ctx.cls.filter(|_| !friend);
        self.fns.push(FnInfo {
            node,
            cls,
            member: cls.is_some(),
            ns: ctx.ns.clone(),
            in_local_class: cls.is_some() && ctx.local,
            has_type: node.child_by_field_name("type").is_some(),
        });
        let inner = Ctx {
            prefix: Vec::new(),
            cls: None,
            fn_: Some(self.fns.len() - 1),
            local: true,
            ..ctx.clone()
        };
        self.visit_children(node, &inner, None);
    }

    /// `visitDeclaration`: a declaration at namespace scope, its global variables or a namespace's fields.
    fn visit_declaration(&mut self, node: Node<'t>, ctx: &Ctx) {
        self.record_declaration(node, ctx);
        let file_level = !self.cpp || ctx.prefix.is_empty();
        let mut data: Vec<(String, Node<'t>, Node<'t>)> = Vec::new();
        for d in field_children(node, "declarator") {
            let Some((name, fn_)) = self.told(node, d) else {
                continue;
            };
            // A variable of a function the parser lost.
            let is_lost = ctx.is_misread && self.scopes.is_in_function(place_of(name));
            if fn_ || is_lost {
                continue;
            }
            let (mut parts, _) = parts_of(name, self.src);
            if parts.len() != 1 {
                continue;
            }
            if is_extern(node, self.src) && d.kind() != "init_declarator" {
                continue;
            }
            data.push((parts.remove(0), d, name));
        }
        let exported = !ctx.internal && !has_storage(node, "static", self.src);
        let mut scope = ctx.scope;
        let lambda = if data.len() == 1 {
            data[0].1.child_by_field_name("value")
        } else {
            None
        };
        if file_level && let Some(lambda) = lambda.filter(|l| l.kind() == "lambda_expression") {
            self.declare(Kind::Function, data[0].2, node, &data[0].0, ctx);
            let symbol = self.symbol_of(
                labels::FUNCTION,
                &data[0].0,
                node,
                node,
                ctx.container,
                exported,
                None,
            );
            let inner = Ctx {
                container: symbol,
                scope: symbol,
                owner: symbol,
                ..ctx.clone()
            };
            self.visit_children(lambda, &inner, None);
            return;
        }
        if file_level {
            let made: Vec<usize> = data
                .iter()
                .map(|(name, _, at)| {
                    self.declare(Kind::Data, *at, node, name, ctx);
                    self.symbol_of(
                        labels::GLOBAL_VARIABLE,
                        name,
                        node,
                        node,
                        ctx.container,
                        exported,
                        None,
                    )
                })
                .collect();
            if made.len() == 1 {
                scope = made[0];
            }
        } else {
            for (name, _, at) in &data {
                let field = ctx
                    .prefix
                    .iter()
                    .chain([name])
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(".");
                self.declare(Kind::Data, *at, node, &field, ctx);
                self.symbol_of(
                    labels::FIELD,
                    &field,
                    node,
                    span_of(node),
                    ctx.container,
                    exported,
                    None,
                );
            }
        }
        let inner = Ctx {
            scope,
            ..ctx.clone()
        };
        self.construction(node, &inner);
        self.visit_children(node, &inner, None);
    }

    /// Keeps the construction `node` writes with no call expression, when it writes one.
    fn construction(&mut self, node: Node<'t>, ctx: &Ctx) {
        if !self.cpp {
            return;
        }
        let mut target = None;
        let mut looked_up = None;
        let found: Option<Construction<'t>> = match node.kind() {
            "declaration" if ctx.cls.is_some() => constructions::of_member(node, self.src),
            "declaration" => {
                let is_extern = is_extern(node, self.src);
                constructions::of_declaration(node, is_extern, &mut self.names, self.src)
            }
            "field_declaration" => constructions::of_member(node, self.src),
            "compound_literal_expression" => constructions::of_literal(node),
            "field_initializer" => {
                let Some((written, made)) = constructions::of_initializer(node) else {
                    return;
                };
                let Some(within) = ctx.fn_.map(|f| &self.fns[f]) else {
                    return;
                };
                // What a template's code constructs is known only for its arguments, but for its own class.
                let is_dependent = constructions::in_template(node);
                if let Some(class) = within.cls.map(|c| &self.class_infos[c]) {
                    match self.names.initialized(class.node, written, self.src) {
                        Initialized::Own => target = Some(class.symbol),
                        _ if is_dependent => return,
                        Initialized::Nothing => return,
                        Initialized::Member(_) if made.may_be_given(self.src) => {}
                        Initialized::Member(name) | Initialized::Base(name) => {
                            looked_up = Some(name);
                        }
                        Initialized::Unknown => {}
                    }
                } else if is_dependent {
                    return;
                } else if written == made.name {
                    // No member has the name of its class when that has a constructor ([class.mem] p20).
                    let name = self.first_told(within.node);
                    let mut parts = name.map_or_else(Vec::new, |(n, _)| parts_of(n, self.src).0);
                    parts.pop();
                    if parts.last() == Some(&self.text(written)) {
                        looked_up = Some(written);
                    }
                }
                Some(made)
            }
            _ => None,
        };
        let Some(made) = found else { return };
        if node.kind() != "field_initializer" {
            looked_up = Some(made.name);
            self.made_names.insert(made.name.id());
        }
        self.made.push(Written {
            made: Made {
                owner: ctx.scope,
                name: made.name,
                looked_up,
                pos: made.pos,
                declares: made.declares,
                may_copy: made.argument.is_some_and(may_be_object),
                target,
            },
            node,
            fn_: ctx.fn_,
        });
    }

    /// The constructions kept, each with the class the rules of a call prove.
    fn proven_made(&mut self, macros: &HashSet<String>) -> Vec<Made<'t>> {
        let mut bound = HashMap::new();
        let made = std::mem::take(&mut self.made);
        made.into_iter()
            .map(
                |Written {
                     mut made,
                     node,
                     fn_,
                 }| {
                    if made.declares == Declares::Object {
                        made.target = self.target_of(node, made.name, fn_, macros, &mut bound);
                    }
                    made
                },
            )
            .collect()
    }

    fn visit_children(&mut self, node: Node<'t>, ctx: &Ctx, access: Option<&str>) {
        self.path.push(node);
        for c in named(node) {
            self.visit(c, ctx, access);
        }
        self.path.pop();
    }

    /// Keeps what `node` itself reads or writes that may be a field.
    fn field_accesses(&mut self, node: Node<'t>, ctx: &Ctx) {
        let within = ctx.fn_.map(|f| &self.fns[f]);
        // A name alone is a member's only in a class and in its functions; what a macro writes the head
        // of may be one.
        let reads_bare =
            self.cpp && (ctx.cls.is_some() || within.is_some_and(|f| f.member || !f.has_type));
        let found = accesses_at(node, &self.path, self.cpp, reads_bare);
        if found.is_empty() {
            return;
        }
        let place = self
            .path
            .iter()
            .position(|p| matches!(p.kind(), "function_definition" | "lambda_expression"));
        let inside = &self.path[place.unwrap_or(0)..];
        let calls_macro = |n: &Node<'t>| {
            n.kind() == "call_expression"
                && n.child_by_field_name("function").is_some_and(|f| {
                    f.kind() == "identifier" && self.macros.contains(&self.text(f))
                })
        };
        let is_plain = !self
            .path
            .iter()
            .any(|p| p.kind() == "ERROR" || calls_macro(p) || is_misread_width(*p));
        let group = inside
            .iter()
            .rfind(|p| CONDITIONAL_GROUPS.contains(&p.kind()))
            .copied();
        let in_local_class =
            ctx.local && ctx.cls.is_some() || within.is_some_and(|f| f.in_local_class);
        for (name, written, is_write) in found {
            self.field_uses.push(FieldUse {
                owner: ctx.scope,
                name,
                written,
                is_write,
                function: place.map(|p| self.path[p]),
                group,
                is_plain,
                in_local_class,
            });
        }
    }

    fn visit(&mut self, node: Node<'t>, ctx: &Ctx, access: Option<&str>) {
        self.field_accesses(node, ctx);
        match node.kind() {
            "namespace_definition" => {
                // A namespace is a type-like container, named through the ones around it; an
                // unnamed one adds no name, and its members have internal linkage ([namespace.unnamed]).
                let body = node.child_by_field_name("body");
                let Some(name_node) = node.child_by_field_name("name") else {
                    if let Some(body) = body {
                        let inner = Ctx {
                            ns: format!("{}::(unnamed)", ctx.ns),
                            internal: true,
                            ..ctx.clone()
                        };
                        self.visit_children(body, &inner, None);
                    }
                    return;
                };
                let parts = parts_of(name_node, self.src).0;
                let full: Vec<String> = ctx.prefix.iter().chain(&parts).cloned().collect();
                let mut key_parts: Vec<String> = Vec::new();
                if !ctx.ns.is_empty() {
                    key_parts.push(ctx.ns.clone());
                }
                key_parts.extend(parts);
                let key = key_parts.join("::");
                self.declare(Kind::Type, name_node, node, &full.join("."), ctx);
                let symbol = self.symbol_of(
                    labels::TYPE,
                    &full.join("."),
                    node,
                    node,
                    ctx.container,
                    !ctx.internal,
                    None,
                );
                self.namespaces.entry(full.join("::")).or_insert(symbol);
                if let Some(body) = body {
                    let inner = Ctx {
                        prefix: full,
                        ns: key,
                        container: symbol,
                        scope: symbol,
                        owner: symbol,
                        ..ctx.clone()
                    };
                    self.visit_children(body, &inner, None);
                }
                return;
            }
            "linkage_specification" => {
                if let Some(body) = node.child_by_field_name("body") {
                    self.visit(body, ctx, access);
                }
                return;
            }
            "class_specifier" | "struct_specifier" | "union_specifier" | "enum_specifier" => {
                self.visit_type(node, ctx, access);
                return;
            }
            "function_definition" => {
                self.visit_function(node, ctx, access, false);
                return;
            }
            "declaration" => {
                if !ctx.local && ctx.cls.is_none() {
                    self.visit_declaration(node, ctx);
                    return;
                }
                self.construction(node, ctx);
            }
            "field_initializer" | "compound_literal_expression" => {
                self.construction(node, ctx);
            }
            "type_definition" | "alias_declaration" => {
                if !ctx.local && ctx.cls.is_none() {
                    let n = node.child_by_field_name("name").or_else(|| {
                        declared(node.child_by_field_name("declarator")).map(|(n, _)| n)
                    });
                    if let Some(n) = n {
                        let text = self.text(n);
                        self.add_entry(&ctx.ns, &text, Self::other_entry(node));
                    }
                }
            }
            "type_identifier" if self.made_names.contains(&node.id()) => {}
            "type_identifier" => self.type_uses.push(TypeUse {
                owner: ctx.type_owner.unwrap_or(ctx.scope),
                at: node,
            }),
            // `sizeof(foo)` may be of a type or of a value: only a type is found by the name.
            "sizeof_expression" => {
                let inner = node
                    .child_by_field_name("value")
                    .filter(|v| v.kind() == "parenthesized_expression")
                    .and_then(|v| v.named_child(0))
                    .filter(|v| v.kind() == "identifier");
                if let Some(at) = inner {
                    self.type_uses.push(TypeUse {
                        owner: ctx.scope,
                        at,
                    });
                }
            }
            "lambda_expression" => {
                // A lambda ([expr.prim.lambda]) is a function with no name, owned by the nearest named node.
                let symbol = ExtractedSymbol {
                    kind: labels::FUNCTION.to_string(),
                    qualified_name: self.lambda_label(node),
                    signature: signature_of(node, self.src, COMMENT_TYPES),
                    doc: String::new(),
                    start_line: start_line(node),
                    end_line: end_line(node),
                    body_hash: normalized_hash(node, self.src),
                    exported: 0,
                    parent: Some(ctx.container),
                    unnamed: Some(1),
                    owner: Some(ctx.owner),
                    ..Default::default()
                };
                let symbol = self
                    .out
                    .symbol(symbol, Some(format!("lambda\u{0}{}", start(node))));
                let inner = Ctx {
                    container: symbol,
                    scope: symbol,
                    ..ctx.clone()
                };
                self.visit_children(node, &inner, None);
                return;
            }
            "call_expression" => {
                if let Some((name, hint)) = callee_of(node, self.cpp, self.src) {
                    let copies = self.cpp && hint.is_none() && may_copy(node);
                    self.pending.push(Pending {
                        call: node,
                        name,
                        hint: hint.or_else(|| copies.then(|| MAY_COPY.to_string())),
                        scope: ctx.scope,
                        fn_: ctx.fn_,
                    });
                }
            }
            "new_expression" => {
                // `new T(…)` constructs a T ([expr.new]); `new T*[n]` makes pointers, and the grammar
                // leaves the `*` right after the expression.
                let name = node.child_by_field_name("type").and_then(type_name);
                let after = self.src.slice(end(node), end(node) + 64);
                let lead = after
                    .iter()
                    .take_while(|&&u| crate::js::is_space_unit(u))
                    .count();
                let pointer = after.get(lead) == Some(&u16::from(b'*'));
                if let Some(name) = name.filter(|_| !pointer) {
                    self.pending.push(Pending {
                        call: node,
                        name,
                        hint: may_copy(node).then(|| MAY_COPY.to_string()),
                        scope: ctx.scope,
                        fn_: ctx.fn_,
                    });
                }
            }
            _ => {}
        }
        self.visit_children(node, ctx, access);
    }

    /// `lambdaLabel`: the name of a call's callee as a lambda's label.
    fn lambda_label(&self, lambda: Node<'t>) -> String {
        let call = lambda
            .parent()
            .filter(|a| a.kind() == "argument_list")
            .and_then(|a| a.parent());
        let callee = call
            .filter(|c| c.kind() == "call_expression")
            .and_then(|c| callee_of(c, true, self.src))
            .map(|(n, _)| n);
        let created = call
            .filter(|c| c.kind() == "new_expression")
            .and_then(|c| type_name(c.child_by_field_name("type").unwrap_or(c)));
        match callee
            .or(created)
            .map(|n| self.text(n))
            .filter(|n| !n.is_empty())
        {
            Some(name) => format!("callback of `{name}`"),
            None => format!("function at line {}", start_line(lambda)),
        }
    }

    /// `boundIn`: every name a function binds in its blocks and parameters.
    fn bound_in(&self, fn_node: Node<'t>) -> HashSet<String> {
        let mut names = HashSet::new();
        let mut stack = vec![fn_node];
        while let Some(n) = stack.pop() {
            let kind = n.kind();
            if DECLARATION_HOLDERS.contains(&kind) {
                for d in field_children(n, "declarator") {
                    if let Some((name, _)) = declared(Some(d)) {
                        names.insert(last_part(name, self.src));
                    } else if d.kind() == "type_identifier" {
                        names.insert(self.text(d));
                    }
                }
            } else if TYPE_SPECIFIERS.contains(&kind) {
                if let Some(name) = n.child_by_field_name("name") {
                    names.insert(last_part(name, self.src));
                }
            } else if matches!(kind, "enumerator" | "alias_declaration") {
                if let Some(name) = n.child_by_field_name("name") {
                    names.insert(self.text(name));
                }
            } else if kind == "using_declaration" {
                let q = named(n)
                    .into_iter()
                    .find(|c| matches!(c.kind(), "qualified_identifier" | "identifier"));
                if let Some(q) = q {
                    names.insert(last_part(q, self.src));
                }
            } else if matches!(
                kind,
                "structured_binding_declarator" | "lambda_capture_initializer"
            ) {
                for c in named(n) {
                    if c.kind() == "identifier" {
                        names.insert(self.text(c));
                    }
                }
            }
            stack.extend(named(n).into_iter().rev());
        }
        names
    }

    /// `oneDefinition`: the one node of `entries` that is a definition the rules can resolve to,
    /// compiled whenever the call is.
    fn one_definition(&self, entries: &[NsEntry<'t>], call: Node<'t>) -> Option<usize> {
        let defs: Vec<&NsEntry<'t>> = entries
            .iter()
            .filter(|e| e.kind == EntryKind::Definition)
            .collect();
        if defs.len() != 1 || entries.iter().any(|e| e.kind == EntryKind::Other) {
            return None;
        }
        let def = defs[0];
        if !def.provable || def.template || !compiled_with(def.node, call, self.kept) {
            return None;
        }
        def.symbol
    }

    /// `markOf`: the target the rules prove a call goes to, if any.
    fn target_of(
        &self,
        call: Node<'t>,
        name: Node<'t>,
        fn_: Option<usize>,
        macros: &HashSet<String>,
        bound: &mut HashMap<usize, HashSet<String>>,
    ) -> Option<usize> {
        let info = &self.fns[fn_?];
        let text = self.text(name);
        if macros.contains(&text) {
            return None;
        }
        let names = bound
            .entry(info.node.id())
            .or_insert_with(|| self.bound_in(info.node));
        if names.contains(&text) || in_macro_arguments(call, macros, self.src) {
            return None;
        }
        let callee = if call.kind() == "call_expression" {
            call.child_by_field_name("function")
        } else {
            None
        };
        let no_entries: Vec<NsEntry<'t>> = Vec::new();
        if !self.cpp {
            // C has one ordinary-identifier namespace in a file's scope and no overloading (C11
            // 6.2.1, 6.2.3): `f(…)` with no block declaring `f` calls the file's one definition of `f`.
            if kind_of(callee) != "identifier" {
                return None;
            }
            let entries = self
                .ns_entries
                .get(&format!("\u{0}{text}"))
                .unwrap_or(&no_entries);
            return self.one_definition(entries, call);
        }
        let plain = kind_of(callee) == "identifier";
        let on_this = callee.is_some_and(|c| {
            c.kind() == "field_expression"
                && kind_of(c.child_by_field_name("argument")) == "this"
                && kind_of(c.child_by_field_name("field")) == "field_identifier"
        });
        let cls = info.cls.map(|c| &self.class_infos[c]);
        if info.member
            && let Some(cls) = cls
            && (plain || on_this)
        {
            // In a member function, an unqualified name is looked up in the class before the
            // namespaces around it ([class.member.lookup], [basic.lookup.unqual] p8).
            let decls = cls.functions.get(&text).map_or(&[][..], Vec::as_slice);
            if decls.len() == 1
                && !cls.usings.contains(&text)
                && !cls.others.contains(&text)
                && !cls.friends.contains(&text)
                && compiled_with(decls[0], call, self.kept)
            {
                if let Some(&in_body) = self.symbol_by_node.get(&decls[0].id()) {
                    return Some(in_body);
                }
                let defs = self.out_of_line.get(&format!("{}\u{0}{text}", cls.full));
                return match defs.map(Vec::as_slice) {
                    Some([(symbol, node)]) if compiled_with(*node, call, self.kept) => {
                        Some(*symbol)
                    }
                    _ => None,
                };
            }
            // The class's own name in its scope is the class ([class.pre] p2), and a member class
            // is named by its name there.
            if plain && decls.is_empty() && !cls.usings.contains(&text) {
                if text == cls.own && !cls.others.contains(&text) {
                    return Some(cls.symbol);
                }
                return self.one_nested(cls, &text, call);
            }
            return None;
        }
        if matches!(
            call.kind(),
            "new_expression" | "declaration" | "field_declaration" | "compound_literal_expression"
        ) {
            let cls = cls.filter(|_| info.member)?;
            if kind_of(call.child_by_field_name("type")) != "type_identifier" {
                return None;
            }
            if cls.functions.contains_key(&text) || cls.usings.contains(&text) {
                return None;
            }
            if text == cls.own && !cls.others.contains(&text) {
                return Some(cls.symbol);
            }
            return self.one_nested(cls, &text, call);
        }
        // Outside a class, `f()` with no arguments has no associated namespaces to search
        // ([basic.lookup.argdep] p2): the name is looked up from its block out to its namespace.
        let no_arguments = named(call.child_by_field_name("arguments").unwrap_or(call)).is_empty();
        if !info.member && plain && call.kind() == "call_expression" && no_arguments {
            let entries = self
                .ns_entries
                .get(&format!("{}\u{0}{text}", info.ns))
                .unwrap_or(&no_entries);
            if !entries.iter().any(|e| start(e.node) < start(call)) {
                return None;
            }
            return self
                .one_definition(entries, call)
                .or_else(|| self.one_class(entries, call));
        }
        None
    }

    /// The class of the file `T()` makes an object of ([expr.type.conv]): the one declaration of its name in the
    /// namespace, compiled whenever the call is.
    fn one_class(&self, entries: &[NsEntry<'t>], call: Node<'t>) -> Option<usize> {
        match entries {
            [one]
                if one.kind == EntryKind::Other
                    && !one.template
                    && compiled_with(one.node, call, self.kept) =>
            {
                one.symbol
            }
            _ => None,
        }
    }

    /// The one member class of `cls` named `text`, compiled whenever the call is.
    fn one_nested(&self, cls: &ClassInfo<'t>, text: &str, call: Node<'t>) -> Option<usize> {
        match cls.nested.get(text).map(Vec::as_slice) {
            Some([one]) if compiled_with(self.class_infos[*one].node, call, self.kept) => {
                Some(self.class_infos[*one].symbol)
            }
            _ => None,
        }
    }

    /// The names the file defines as macros.
    fn macros(&self, root: Node<'t>, dropped: &HashSet<String>) -> HashSet<String> {
        let mut macros: HashSet<String> = HashSet::new();
        for m in descendants_of_type(root, &["preproc_def", "preproc_function_def"]) {
            if let Some(name) = m.child_by_field_name("name") {
                let text = self.text(name);
                if !text.is_empty() {
                    macros.insert(text);
                }
            }
        }
        // A macro a blanked group defines is still the file's: the compiler may read that group instead.
        macros.extend(dropped.iter().cloned());
        macros
    }

    /// The calls of the file, each with the target the rules prove.
    fn calls(&mut self, macros: &HashSet<String>) {
        let mut bound: HashMap<usize, HashSet<String>> = HashMap::new();
        let pending = std::mem::take(&mut self.pending);
        for p in pending {
            let target = self.target_of(p.call, p.name, p.fn_, macros, &mut bound);
            let at = CallAt {
                hint: p.hint,
                bound: Some("value"),
                pos: start(p.name),
                target,
                ..Default::default()
            };
            let called = called_text(p.name, self.src);
            self.out.call(p.scope, &called, start_line(p.name), at);
        }
    }
}

/// `inMacroArguments`: whether the call is written in the arguments of one of the file's macros.
pub(super) fn in_macro_arguments(call: Node<'_>, macros: &HashSet<String>, src: &Source16) -> bool {
    for at in ancestors(call) {
        if at.kind() == "argument_list" {
            let callee = at
                .parent()
                .filter(|p| p.kind() == "call_expression")
                .and_then(|p| p.child_by_field_name("function"));
            if let Some(callee) = callee.filter(|c| c.kind() == "identifier")
                && macros.contains(&src.text(callee))
            {
                return true;
            }
        }
    }
    false
}

/// `calledText`: the text a call names, a destructor's name with its `~`.
fn called_text(name: Node<'_>, src: &Source16) -> String {
    if name.kind() == "destructor_name" {
        format!("~{}", without_tilde(&src.text(name)))
    } else {
        src.text(name)
    }
}

/// `typeName`: the last name of a type a `new` writes; none for a built-in type.
fn type_name(ty: Node<'_>) -> Option<Node<'_>> {
    let mut t = Some(ty);
    for _ in 0..8 {
        let at = t?;
        match at.kind() {
            "type_identifier" => return Some(at),
            "qualified_identifier" | "template_type" => t = at.child_by_field_name("name"),
            _ => return None,
        }
    }
    None
}

/// `calleeOf`: the name a call names and the object it is called on; none for no name, a cast or a
/// functional cast to a built-in type.
fn callee_of<'t>(call: Node<'t>, cpp: bool, src: &Source16) -> Option<(Node<'t>, Option<String>)> {
    let mut f = call.child_by_field_name("function");
    let mut hint = None;
    if let Some(fe) = f.filter(|f| f.kind() == "field_expression") {
        hint = fe
            .child_by_field_name("argument")
            .map(|o| member_hint(&src.text(o)));
        f = fe.child_by_field_name("field");
    }
    for _ in 0..8 {
        let at = f?;
        match at.kind() {
            "identifier" | "field_identifier" => {
                return if cpp && CAST_KEYWORDS.contains(&src.text(at).as_str()) {
                    None
                } else {
                    Some((at, hint))
                };
            }
            "destructor_name" => return Some((at, hint)),
            "qualified_identifier" | "template_function" | "template_method" => {
                f = at.child_by_field_name("name");
            }
            "dependent_name" => f = named(at).first().copied(),
            _ => return None,
        }
    }
    None
}
