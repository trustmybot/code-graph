//! The uses of a type a C or C++ file writes, and what the file declares that such a name may mean.
//! A name of a block is settled here, by the scopes of the function around it (C11 6.2.1;
//! [basic.scope.block]). Any other may be the file's own or a header's it includes, so the edge says
//! what is written and where, and `HeaderFacts` what a file declares: the resolver looks the one up in
//! the other (rust/resolve/src/resolver/c_types.rs).
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use super::family::{
    CONDITIONAL_GROUPS, DECLARATION_HOLDERS, MAY_COPY, TYPE_SPECIFIERS, declared,
    in_macro_arguments, is_scoped_enum, last_part, parts_of,
};
use super::field_uses::calls_macro;
use super::names::told_by_place;
use super::parse::{Blank, kind_of};
use crate::collector::Collector;
use crate::contract::{
    CDeclared, CInclude, CName, CNameIs, CUse, Declares, ExtractedEdge, ExtractedExport,
    HeaderFacts, TYPE_USE,
};
use crate::js::one_line;
use crate::tree16::{
    Source16, ancestors, children, descendants_of_type, end, field_children, named, start,
    start_line,
};

/// A type's name the walk met, and the symbol that owns it.
pub(super) struct TypeUse<'t> {
    pub owner: usize,
    pub at: Node<'t>,
}

/// A construction written with no call expression, and the symbol that owns it.
pub(super) struct Made<'t> {
    pub owner: usize,
    /// The name it writes, a type's or a constructor's initializer's.
    pub name: Node<'t>,
    /// The type's name that says what it constructs, where the file has it.
    pub looked_up: Option<Node<'t>>,
    /// Where a tool is asked what it constructs.
    pub pos: usize,
    pub declares: Declares,
    pub may_copy: bool,
    /// The class of the file it is proven to construct.
    pub target: Option<usize>,
}

/// The nodes a name in a block is seen in, from where it is declared on.
pub(super) const BLOCKS: &[&str] = &[
    "compound_statement",
    "for_statement",
    "for_range_loop",
    "if_statement",
    "while_statement",
    "switch_statement",
    "catch_clause",
    "lambda_expression",
    "field_declaration_list",
    "function_definition",
    "requires_expression",
];

/// The name of a local that stands for names the function does not write: those of the enumeration a
/// `using enum` names ([enum.udecl]).
pub(super) const ANY_NAME: &str = "";

/// The nodes a type specifier with no body declares a type in, when no declarator follows it.
const STATEMENT_HOLDERS: &[&str] = &[
    "translation_unit",
    "declaration_list",
    "compound_statement",
    "field_declaration_list",
    "linkage_specification",
    "template_declaration",
    "friend_declaration",
];

/// The declarations that hold a type specifier and, it may be, declarators.
const SPECIFIER_HOLDERS: &[&str] = &["declaration", "field_declaration"];

/// The nodes that hold declarations of the scope they are in.
const TRANSPARENT: &[&str] = &[
    "translation_unit",
    "declaration_list",
    "linkage_specification",
    "field_declaration_list",
];

/// The declarations of a template's parameters that name a type.
const TYPE_PARAMETERS: &[&str] = &[
    "type_parameter_declaration",
    "optional_type_parameter_declaration",
    "variadic_type_parameter_declaration",
];

/// The macro a C++ compiler defines, and no C compiler does (C++ [cpp.predefined]).
const CPLUSPLUS: &str = "__cplusplus";

/// The outermost node of the longer name `node` is the last name of: `a::B<K>` for its `B`.
fn whole_name(node: Node<'_>) -> Node<'_> {
    let mut at = node;
    for parent in ancestors(node) {
        let is_last = matches!(parent.kind(), "qualified_identifier" | "template_type")
            && parent.child_by_field_name("name") == Some(at);
        if !is_last && parent.kind() != "dependent_type" {
            break;
        }
        at = parent;
    }
    at
}

/// The name `node` writes, `tag` when it follows `struct` or another such word.
pub(super) fn name_of(node: Node<'_>, tag: bool, src: &Source16) -> CName {
    let mut at = node;
    if at.kind() == "dependent_type"
        && let Some(inner) = named(at).first().copied()
    {
        at = inner;
    }
    let (path, global) = parts_of(at, src);
    CName { path, global, tag }
}

/// Whether a type specifier with no body declares its type, `struct foo;`, and does not use it.
fn declares(specifier: Node<'_>) -> bool {
    let Some(parent) = specifier.parent() else {
        return false;
    };
    if SPECIFIER_HOLDERS.contains(&parent.kind()) {
        return field_children(parent, "declarator").is_empty();
    }
    STATEMENT_HOLDERS.contains(&parent.kind()) || CONDITIONAL_GROUPS.contains(&parent.kind())
}

/// Whether a type's name `node` declares it, or names a parameter of a template.
fn names_itself(node: Node<'_>) -> bool {
    let Some(parent) = node.parent() else {
        return true;
    };
    let is = |field: &str| parent.child_by_field_name(field) == Some(node);
    match parent.kind() {
        kind if kind.ends_with("_declarator") => true,
        "type_definition" => !is("type"),
        "alias_declaration" | "concept_definition" => is("name"),
        "optional_type_parameter_declaration" => !is("default_type"),
        kind if TYPE_PARAMETERS.contains(&kind) => true,
        "namespace_alias_definition" | "ERROR" => true,
        _ => false,
    }
}

/// Whether `at` is in the parameters of what is written as a function with no return type and is no
/// constructor, destructor or conversion: each other one states its type (C11 6.9.1; [dcl.fct]), so
/// `TEST(Shop, Opens) { … }` calls a macro, which may make anything of what it is given.
pub(super) fn in_macro_head(at: Node<'_>, src: &Source16) -> bool {
    for list in ancestors(at) {
        let declarator = if list.kind() == "parameter_list" {
            list.parent().filter(|d| d.kind() == "function_declarator")
        } else {
            None
        };
        let Some(declarator) = declarator else {
            continue;
        };
        let holder = ancestors(declarator).find(|p| !p.kind().ends_with("_declarator"));
        let Some(holder) = holder.filter(|h| {
            ["function_definition", "declaration", "field_declaration"].contains(&h.kind())
        }) else {
            continue;
        };
        if holder.child_by_field_name("type").is_some()
            || named(declarator)
                .iter()
                .any(|c| c.kind() == "trailing_return_type")
        {
            continue;
        }
        let Some(name) = declarator.child_by_field_name("declarator") else {
            continue;
        };
        let mut parts = parts_of(name, src).0;
        let own = parts.pop().unwrap_or_default();
        let class = parts.pop().or_else(|| {
            ancestors(holder)
                .find(|p| TYPE_SPECIFIERS.contains(&p.kind()))
                .and_then(|class| class.child_by_field_name("name"))
                .map(|name| last_part(name, src))
        });
        let is_made = own.starts_with('~') || own.starts_with("operator");
        if !is_made && class.as_ref() != Some(&own) {
            return true;
        }
    }
    false
}

/// The conditions around `node`, one text for each `#if` group; an include guard's is none. The parse
/// left out the directives of the groups in `opened_by`.
pub(super) fn conditions(
    node: Node<'_>,
    opened_by: &[(Blank, String)],
    src: &Source16,
) -> Vec<String> {
    let mut out = Vec::new();
    // Whether `node` is in a group after the first of the conditional at hand.
    let mut in_next = false;
    for at in ancestors(node) {
        if !CONDITIONAL_GROUPS.contains(&at.kind()) {
            continue;
        }
        // A conditional's next group is a node of the one before it, whose own code is not around
        // what that group holds.
        let negated = in_next;
        in_next = at.parent().is_some_and(|p| {
            CONDITIONAL_GROUPS.contains(&p.kind())
                && p.child_by_field_name("alternative") == Some(at)
        });
        if at.kind() != "preproc_else" && !is_guard(at, src) {
            out.push(condition_of(at, negated, src));
        }
    }
    for ((begin, end), directive) in opened_by {
        if start(node) >= *begin && start(node) < *end {
            out.push(condition_opened(directive));
        }
    }
    out.sort();
    out.dedup();
    out
}

/// The condition a group is compiled on, or the one it is not when `negated`.
fn condition_of(group: Node<'_>, negated: bool, src: &Source16) -> String {
    let directive = children(group).first().map_or("", |c| c.kind());
    let field = if directive.ends_with("def") {
        "name"
    } else {
        "condition"
    };
    let written = group.child_by_field_name(field).map(|c| src.text(c));
    condition(directive, &written.unwrap_or_default(), negated)
}

/// What the directive `directive` says of `written`, or that it does not when `negated`; `#ifdef X`
/// and `#if defined(X)` have one text.
fn condition(directive: &str, written: &str, negated: bool) -> String {
    let written = one_line(written).trim().to_string();
    let (is_not, name) = match directive {
        "#ifdef" | "#elifdef" => (false, Some(written.clone())),
        "#ifndef" | "#elifndef" => (true, Some(written.clone())),
        _ => {
            let (is_not, rest) = match written.strip_prefix('!') {
                Some(rest) => (true, rest),
                None => (false, written.as_str()),
            };
            let name = rest.trim_start().strip_prefix("defined").map(|name| {
                let name = name.trim();
                let bare = name.strip_prefix('(').and_then(|n| n.strip_suffix(')'));
                bare.unwrap_or(name).trim().to_string()
            });
            (is_not, name)
        }
    };
    let is_word = |name: &String| name.chars().all(|c| c == '_' || c.is_alphanumeric());
    match name.filter(is_word) {
        Some(name) if is_not == negated => format!("defined {name}"),
        Some(name) => format!("!defined {name}"),
        None if negated => format!("!({written})"),
        None => written,
    }
}

/// The condition the text of a directive that opens a conditional states, `# ifdef X  // why`.
fn condition_opened(directive: &str) -> String {
    let text = directive.trim_start_matches('#').trim_start();
    let word = text
        .split(|c: char| !c.is_alphabetic())
        .next()
        .unwrap_or(text);
    let rest = &text[word.len()..];
    let end = [rest.find("//"), rest.find("/*")]
        .into_iter()
        .flatten()
        .min();
    condition(
        &format!("#{word}"),
        &rest[..end.unwrap_or(rest.len())],
        false,
    )
}

/// Whether a conditional is an include guard: the file's outermost, `#ifndef X` whose first line
/// defines `X`.
fn is_guard(group: Node<'_>, src: &Source16) -> bool {
    let mut parts = named(group).into_iter().filter(|c| c.kind() != "comment");
    let (Some(name), Some(first)) = (parts.next(), parts.next()) else {
        return false;
    };
    kind_of(group.parent()) == "translation_unit"
        && children(group)
            .first()
            .is_some_and(|c| c.kind() == "#ifndef")
        && first.kind() == "preproc_def"
        && first
            .child_by_field_name("name")
            .is_some_and(|n| src.text(n) == src.text(name))
}

/// The parts a namespace or a class adds to the scope of what is in its body. A specialization of a
/// template is a scope of its own, by its whole name.
fn scope_parts(name: Node<'_>, src: &Source16) -> Vec<String> {
    let (mut parts, _) = parts_of(name, src);
    let own = own_name(name);
    if own.kind() == "template_type" {
        parts.pop();
        parts.push(src.text(own).split_whitespace().collect());
    }
    parts
}

/// The last name of `name`, with its arguments: `K<T>` of `a::K<T>`.
fn own_name(name: Node<'_>) -> Node<'_> {
    let mut at = name;
    while at.kind() == "qualified_identifier"
        && let Some(inner) = at.child_by_field_name("name")
    {
        at = inner;
    }
    at
}

/// What the name of a template alone is in the body of a class it names.
enum OwnName {
    /// The specialization around it, by its node.
    Specialization(usize),
    /// An argument of another template, which may take a type or a template there.
    Unknown,
}

/// What `at`, a type's name with no arguments, is when the innermost class of its name around it is a
/// specialization: that one, not the template ([temp.local] p1).
fn own_specialization(at: Node<'_>, src: &Source16) -> Option<OwnName> {
    let own = src.text(at);
    let mut child = at;
    for class in ancestors(at) {
        let name = (TYPE_SPECIFIERS.contains(&class.kind())
            && class.child_by_field_name("body") == Some(child))
        .then(|| class.child_by_field_name("name"))
        .flatten();
        child = class;
        let Some(name) = name.filter(|n| last_part(*n, src) == own) else {
            continue;
        };
        if own_name(name).kind() != "template_type" {
            return None;
        }
        let is_argument = at.parent().is_some_and(|p| {
            p.kind() == "type_descriptor"
                && p.child_by_field_name("declarator").is_none()
                && kind_of(p.parent()) == "template_argument_list"
        });
        return Some(if is_argument {
            OwnName::Unknown
        } else {
            OwnName::Specialization(class.id())
        });
    }
    None
}

/// `scope` with `parts` inside it.
fn inside(scope: &str, parts: &[String]) -> String {
    let around = (!scope.is_empty()).then(|| scope.to_string());
    let all: Vec<String> = around.into_iter().chain(parts.iter().cloned()).collect();
    all.join("::")
}

/// The scope around `scope`, '' for the outermost, and the last name of `scope`. A `::` in the arguments of a
/// specialization, `a::K<std::less<T>>`, is none between two scopes.
pub fn split_scope(scope: &str) -> (&str, &str) {
    let bytes = scope.as_bytes();
    let (mut angles, mut brackets) = (0usize, 0usize);
    let mut cut = None;
    let mut at = 0;
    while at < bytes.len() {
        match (bytes[at], bytes.get(at + 1)) {
            (b'(' | b'[' | b'{', _) => brackets += 1,
            (b')' | b']' | b'}', _) => brackets = brackets.saturating_sub(1),
            // In brackets a `<` or a `>` may compare ([temp.names] p4).
            _ if brackets > 0 => {}
            // No list of arguments opens or closes with an operator of two characters.
            (b'<', Some(b'<' | b'=')) | (b'-', Some(b'>')) => at += 1,
            (b'<', _) => angles += 1,
            (b'>', _) => angles = angles.saturating_sub(1),
            (b':', Some(b':')) => {
                if angles == 0 {
                    cut = Some(at);
                }
                at += 1;
            }
            _ => {}
        }
        at += 1;
    }
    cut.map_or(("", scope), |cut| (&scope[..cut], &scope[cut + 2..]))
}

/// The last name of `scope`, a specialization's with its arguments.
pub fn last_of(scope: &str) -> &str {
    split_scope(scope).1
}

/// The function's name a function definition writes, itself or in the declarators around it.
pub(super) fn function_name<'t>(function: Node<'t>, src: &Source16) -> Option<Node<'t>> {
    let declarator = function.child_by_field_name("declarator")?;
    told_by_place(function, declarator, true, src).map(|(name, _)| name)
}

/// The names of a file's functions, by their nodes. One with an error in it is long to read, and each type in it asks.
pub(super) type FunctionNames<'t> = RefCell<HashMap<usize, Option<Node<'t>>>>;

/// [`function_name`], read once.
pub(super) fn known_name<'t>(
    function: Node<'t>,
    src: &Source16,
    names: &FunctionNames<'t>,
) -> Option<Node<'t>> {
    let mut names = names.borrow_mut();
    *names
        .entry(function.id())
        .or_insert_with(|| function_name(function, src))
}

/// The scope a type written at `node` is looked up from, outside every block: the namespaces and the
/// classes around it, and in a member's definition outside its class, the class once the name has
/// said which ([basic.lookup.unqual]). None in a class of a function that has a base, whose members
/// are not read.
pub(super) fn scope_at<'t>(
    node: Node<'t>,
    src: &Source16,
    names: &FunctionNames<'t>,
) -> Option<String> {
    let around: Vec<Node<'t>> = ancestors(node).collect();
    let mut parts: Vec<String> = Vec::new();
    let mut in_function = false;
    for (i, at) in around.iter().enumerate().rev() {
        let child = if i == 0 { node } else { around[i - 1] };
        match at.kind() {
            "namespace_definition" => {
                if let Some(name) = at.child_by_field_name("name") {
                    parts.extend(parts_of(name, src).0);
                }
            }
            "class_specifier" | "struct_specifier" | "union_specifier"
                if at.child_by_field_name("body") == Some(child) =>
            {
                if in_function {
                    if named(*at).iter().any(|c| c.kind() == "base_class_clause") {
                        return None;
                    }
                } else if let Some(name) = at.child_by_field_name("name") {
                    parts.extend(scope_parts(name, src));
                }
            }
            "function_definition" if !in_function => {
                in_function = true;
                if let Some(name) = known_name(*at, src, names)
                    && start(name) < start(node)
                {
                    let (mut qualifier, global) = parts_of(name, src);
                    qualifier.pop();
                    if global {
                        parts.clear();
                    }
                    parts.extend(qualifier);
                }
            }
            "lambda_expression" => in_function = true,
            _ => {}
        }
    }
    Some(parts.join("::"))
}

/// Whether a template around `node` has a parameter `name`.
pub(super) fn is_template_parameter(node: Node<'_>, name: &str, src: &Source16) -> bool {
    let holds_parameters = |at: &Node<'_>| {
        matches!(
            at.kind(),
            "template_declaration"
                | "template_template_parameter_declaration"
                | "lambda_expression"
        )
    };
    ancestors(node).filter(holds_parameters).any(|at| {
        named(at)
            .into_iter()
            .filter(|c| c.kind() == "template_parameter_list")
            .flat_map(named)
            .any(|p| parameter_name(p, src).as_deref() == Some(name))
    })
}

/// The name of a template's parameter, one that is a template or a value included.
fn parameter_name(parameter: Node<'_>, src: &Source16) -> Option<String> {
    if parameter.kind() == "template_template_parameter_declaration" {
        let inner = named(parameter)
            .into_iter()
            .rfind(|c| TYPE_PARAMETERS.contains(&c.kind()))?;
        return parameter_name(inner, src);
    }
    if TYPE_PARAMETERS.contains(&parameter.kind()) {
        let name = parameter.child_by_field_name("name").or_else(|| {
            named(parameter)
                .into_iter()
                .find(|c| c.kind() == "type_identifier")
        })?;
        return Some(src.text(name));
    }
    let (name, _) = declared(parameter.child_by_field_name("declarator"))?;
    Some(src.text(name))
}

/// A name a function binds in one of its blocks: where, the block, and its type's node when the name
/// is that of a type with a body.
pub(super) struct Local<'t> {
    pub from: usize,
    pub block: Node<'t>,
    pub is_tag: bool,
    body_of: Option<Node<'t>>,
    /// The declaration and the declarator a variable or a parameter is declared by.
    pub declared: Option<(Node<'t>, Node<'t>)>,
}

impl Local<'_> {
    /// Whether the block holds what is written at `at`.
    pub fn holds(&self, at: usize) -> bool {
        start(self.block) <= at && at < end(self.block)
    }
}

pub(super) type Locals<'t> = HashMap<String, Vec<Local<'t>>>;

/// The parameters' lists of the templates directly around `node`, outermost first.
pub(super) fn template_heads<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let mut heads: Vec<Node<'t>> = ancestors(node)
        .take_while(|p| p.kind() == "template_declaration")
        .filter_map(|p| p.child_by_field_name("parameters"))
        .collect();
    heads.reverse();
    heads
}

/// The names of a template's parameters, each with its node.
pub(super) fn parameter_names<'t>(head: Node<'t>, src: &Source16) -> Vec<(String, Node<'t>)> {
    named(head)
        .into_iter()
        .filter_map(|p| Some((parameter_name(p, src)?, p)))
        .collect()
}

/// The place in a qualified name of each class it writes with arguments: 1 in `a::K<T>::f`. The
/// outermost heads around the definition of a member are of these, in order ([temp.mem] p1).
pub(super) fn classes_with_arguments(name: Node<'_>) -> Vec<usize> {
    let mut at = Some(name);
    let mut places = Vec::new();
    let mut place = 0;
    while let Some(part) = at.filter(|n| n.kind() == "qualified_identifier") {
        if let Some(scope) = part.child_by_field_name("scope") {
            if scope.kind() == "template_type" {
                places.push(place);
            }
            place += 1;
        }
        at = part.child_by_field_name("name");
    }
    places
}

/// Whether the parameters of a function's declarator are seen in that declarator alone, as those of a
/// function's type and of a declaration are ([basic.scope.param]), and not in a body.
fn is_prototype(declarator: Node<'_>) -> bool {
    matches!(
        declarator.kind(),
        "function_declarator" | "abstract_function_declarator"
    ) && ancestors(declarator)
        .find(|p| !p.kind().ends_with("_declarator"))
        .is_some_and(|holder| {
            !matches!(
                holder.kind(),
                "function_definition" | "lambda_expression" | "ERROR"
            )
        })
}

/// Every name the blocks and the parameters of `root` bind, a function or a member's declaration, and
/// those of its own template's parameters.
pub(super) fn locals_of<'t>(root: Node<'t>, src: &Source16) -> Locals<'t> {
    let mut locals: Locals<'t> = HashMap::new();
    let of_classes = Some(root)
        .filter(|f| f.kind() == "function_definition")
        .and_then(|f| function_name(f, src))
        .map_or(0, |name| classes_with_arguments(name).len());
    for head in template_heads(root).into_iter().skip(of_classes) {
        for (name, at) in parameter_names(head, src) {
            locals.entry(name).or_default().push(Local {
                from: start(at),
                block: root,
                is_tag: false,
                body_of: None,
                declared: None,
            });
        }
    }
    let mut stack: Vec<(Node<'t>, Node<'t>)> = vec![(root, root)];
    while let Some((n, block)) = stack.pop() {
        let kind = n.kind();
        // A loop's variable is the loop's own ([stmt.ranged]), and a template's parameter the template's.
        let block = match kind {
            "for_range_loop" => n,
            "template_parameter_list" => n.parent().unwrap_or(block),
            _ => block,
        };
        // What a range-based loop goes over is read before its variable is there.
        let after = n
            .child_by_field_name("body")
            .filter(|_| kind == "for_range_loop")
            .map(start);
        let mut add = |name: String, at: Node<'t>, is_tag, body_of, declared| {
            locals.entry(name).or_default().push(Local {
                from: after.unwrap_or_else(|| start(at)),
                block,
                is_tag,
                body_of,
                declared,
            });
        };
        if DECLARATION_HOLDERS.contains(&kind) {
            let made = n
                .child_by_field_name("type")
                .filter(|_| kind == "type_definition")
                .filter(|t| {
                    TYPE_SPECIFIERS.contains(&t.kind()) && t.child_by_field_name("body").is_some()
                });
            for d in field_children(n, "declarator") {
                if let Some((name, _)) = declared(Some(d)) {
                    let by = (kind != "type_definition").then_some((n, d));
                    add(last_part(name, src), name, false, None, by);
                } else {
                    let plain = d.kind() == "type_identifier";
                    let names = if plain {
                        vec![d]
                    } else {
                        descendants_of_type(d, &["type_identifier"])
                    };
                    if let Some(name) = names.first() {
                        add(src.text(*name), *name, false, made.filter(|_| plain), None);
                    }
                }
            }
        } else if TYPE_SPECIFIERS.contains(&kind) {
            let has_body = n.child_by_field_name("body").is_some();
            if let Some(name) = n.child_by_field_name("name")
                && (has_body || declares(n))
            {
                add(last_part(name, src), n, true, has_body.then_some(n), None);
            }
        } else if matches!(kind, "enumerator" | "alias_declaration") {
            if let Some(name) = n.child_by_field_name("name") {
                add(src.text(name), name, false, None, None);
            }
        } else if kind == "using_declaration" {
            let name = named(n)
                .into_iter()
                .find(|c| matches!(c.kind(), "qualified_identifier" | "identifier"));
            if let Some(name) = name {
                let bound = if names_enumerators(n) {
                    ANY_NAME.to_string()
                } else {
                    last_part(name, src)
                };
                add(bound, name, false, None, None);
            }
        } else if kind == "template_parameter_list" {
            for (name, at) in parameter_names(n, src) {
                add(name, at, false, None, None);
            }
        } else if kind == "structured_binding_declarator" {
            // In the head of a range-based loop, it is there from the body on as a variable is.
            let body = ancestors(n)
                .find(|p| !p.kind().ends_with("_declarator"))
                .filter(|p| p.kind() == "for_range_loop")
                .and_then(|p| p.child_by_field_name("body"));
            for c in named(n).into_iter().filter(|c| c.kind() == "identifier") {
                add(src.text(c), body.unwrap_or(c), false, None, None);
            }
        } else if kind == "lambda_capture_specifier" {
            // What an init-capture is given is read outside the lambda ([expr.prim.lambda.capture]).
            for capture in named(n) {
                if capture.kind() == "lambda_capture_initializer"
                    && let Some(name) = capture.child_by_field_name("left")
                    && let Some(next) = n.next_named_sibling()
                {
                    add(src.text(name), next, false, None, None);
                }
            }
        }
        let next = if BLOCKS.contains(&kind) || is_scoped_enum(n) || is_prototype(n) {
            n
        } else {
            block
        };
        stack.extend(named(n).into_iter().rev().map(|c| (c, next)));
    }
    locals
}

/// Whether a using-declaration names an enumeration, whose enumerators it brings in.
pub(super) fn names_enumerators(using: Node<'_>) -> bool {
    children(using).iter().any(|c| c.kind() == "enum")
}

/// What the function around a use binds its name to.
enum InBlock {
    /// A type of the function, by its symbol.
    Row(usize),
    /// Something with no symbol, or no type.
    Hidden,
    Free,
}

/// What a file's types and their uses are read from.
pub(super) struct Reader<'t, 's> {
    pub cpp: bool,
    pub src: &'s Source16,
    pub opened_by: &'s [(Blank, String)],
    /// The row of each type with a body, by its node.
    pub rows: &'s HashMap<usize, usize>,
    /// The names the file defines as macros, those of a group the parse left out included.
    pub macros: &'s HashSet<String>,
    pub root: Node<'t>,
    pub names: FunctionNames<'t>,
}

impl<'t> Reader<'t, '_> {
    fn text(&self, n: Node<'_>) -> String {
        self.src.text(n)
    }

    /// Writes an edge for each use of a type that may be proven, those of a heritage clause first: one
    /// edge stands for every use of a type a symbol writes, and says when any of them is heritage.
    pub fn write_uses(&self, uses: Vec<TypeUse<'t>>, out: &mut Collector) {
        let mut locals: HashMap<usize, Locals<'t>> = HashMap::new();
        let mut seen: HashSet<(usize, Option<usize>, Option<CUse>)> = HashSet::new();
        let mut heritage = Vec::new();
        let mut others = Vec::new();
        for TypeUse { owner, at } in uses {
            let Some((edge, is_heritage)) = self.edge_of(owner, at, &mut locals) else {
                continue;
            };
            let list = if is_heritage {
                &mut heritage
            } else {
                &mut others
            };
            list.push(edge);
        }
        for edge in heritage.into_iter().chain(others) {
            if seen.insert((edge.src, edge.target, edge.c.as_deref().cloned())) {
                out.push_edge(edge);
            }
        }
    }

    /// Writes a call for each construction, with the lookup of its type's name when a use of the type
    /// there would have one.
    pub fn write_made(&self, made: Vec<Made<'t>>, out: &mut Collector) {
        let mut locals: HashMap<usize, Locals<'t>> = HashMap::new();
        for one in made {
            let named = one
                .looked_up
                .and_then(|at| self.edge_of(one.owner, at, &mut locals))
                .map(|(edge, _)| edge)
                .unwrap_or_default();
            out.push_edge(ExtractedEdge {
                src: one.owner,
                kind: "calls".to_string(),
                dst_name: self.text(one.looked_up.unwrap_or(one.name)),
                line: start_line(one.name),
                hint: one.may_copy.then(|| MAY_COPY.to_string()),
                bound: Some("value".to_string()),
                call: Some(1),
                pos: Some(one.pos),
                target: one.target.or(named.target),
                c: named.c,
                declares: Some(one.declares),
                ..Default::default()
            });
        }
    }

    /// The edge of a use, and whether a class's base clause writes it.
    fn edge_of(
        &self,
        owner: usize,
        at: Node<'t>,
        locals: &mut HashMap<usize, Locals<'t>>,
    ) -> Option<(ExtractedEdge, bool)> {
        if names_itself(at) {
            return None;
        }
        let mut whole = whole_name(at);
        let mut around = whole.parent()?;
        let is = |around: Node<'_>, whole: Node<'_>, field: &str| {
            around.child_by_field_name(field) == Some(whole)
        };
        let tag = TYPE_SPECIFIERS.contains(&around.kind()) && is(around, whole, "name");
        if tag {
            if around.child_by_field_name("body").is_some() || declares(around) {
                return None;
            }
            whole = around;
            around = whole.parent()?;
        }
        match around.kind() {
            // A call names what `new` makes, and a friend is named by its declaration.
            "new_expression" if is(around, whole, "type") => return None,
            "friend_declaration" | "macro_type_specifier" | "ERROR" => return None,
            // `C<K>::f` names a member: its class is no type written there.
            "qualified_identifier" if is(around, whole, "scope") => return None,
            _ => {}
        }
        if ancestors(at).any(|p| p.kind() == "macro_type_specifier")
            || in_macro_arguments(at, self.macros, self.src)
            || in_macro_head(at, self.src)
        {
            return None;
        }
        let name = match whole.child_by_field_name("name") {
            Some(name) if tag => name_of(name, true, self.src),
            _ => name_of(whole_name(at), false, self.src),
        };
        let first = name.path.first().cloned()?;
        let last = name.path.last().cloned()?;
        if self.macros.contains(&last) {
            return None;
        }
        let mut edge = ExtractedEdge {
            src: owner,
            kind: TYPE_USE.to_string(),
            dst_name: last,
            line: start_line(at),
            ..Default::default()
        };
        let is_heritage = around.kind() == "base_class_clause";
        edge.heritage = is_heritage.then_some(1);
        if !name.global {
            if is_template_parameter(at, &first, self.src) {
                return None;
            }
            match self.in_block(at, &name, locals) {
                InBlock::Hidden => return None,
                InBlock::Row(row) => {
                    edge.target = Some(row);
                    return Some((edge, is_heritage));
                }
                InBlock::Free => {}
            }
            if !tag && whole_name(at) == at {
                match own_specialization(at, self.src) {
                    Some(OwnName::Specialization(class)) => {
                        edge.target = Some(*self.rows.get(&class)?);
                        return Some((edge, is_heritage));
                    }
                    Some(OwnName::Unknown) => return None,
                    None => {}
                }
            }
        }
        edge.c = Some(Box::new(CUse {
            name,
            scope: if self.cpp {
                scope_at(at, self.src, &self.names)?
            } else {
                String::new()
            },
            when: conditions(at, self.opened_by, self.src),
        }));
        Some((edge, is_heritage))
    }

    /// What the innermost block around `at` that binds the first part of `name` binds it to.
    fn in_block(
        &self,
        at: Node<'t>,
        name: &CName,
        locals: &mut HashMap<usize, Locals<'t>>,
    ) -> InBlock {
        let around: Vec<Node<'t>> = ancestors(at).collect();
        let function = around
            .iter()
            .rfind(|p| matches!(p.kind(), "function_definition" | "lambda_expression"));
        let Some(function) = function else {
            return InBlock::Free;
        };
        let known = locals
            .entry(function.id())
            .or_insert_with(|| locals_of(*function, self.src));
        let nearest = known
            .get(&name.path[0])
            .into_iter()
            .flatten()
            .filter(|l| l.from <= start(at) && (l.is_tag || !name.tag) && around.contains(&l.block))
            // In C a tag is told apart from every other name (C11 6.2.3).
            .filter(|l| self.cpp || l.is_tag == name.tag)
            .max_by_key(|l| (start(l.block), l.from));
        let Some(nearest) = nearest else {
            return InBlock::Free;
        };
        let row = nearest
            .body_of
            .filter(|_| name.path.len() == 1)
            .and_then(|node| self.rows.get(&node.id()));
        row.map_or(InBlock::Hidden, |row| InBlock::Row(*row))
    }

    /// Writes what the file declares, for its own uses and those of each file that includes it.
    /// `facts` holds what is known of it already, the members of its types.
    pub fn write_facts(&self, mut facts: HeaderFacts, out: &mut Collector) {
        facts.cpp = self.cpp;
        for include in descendants_of_type(self.root, &["preproc_include"]) {
            let Some(path) = include.child_by_field_name("path") else {
                continue;
            };
            let written = self.text(path);
            let system = path.kind() == "system_lib_string";
            if !system && path.kind() != "string_literal" {
                continue;
            }
            facts.includes.push(CInclude {
                path: written.trim_matches(['"', '<', '>', ' ']).to_string(),
                system,
                when: conditions(include, self.opened_by, self.src),
            });
        }
        for define in descendants_of_type(self.root, &["preproc_def"]) {
            let is_word = define
                .child_by_field_name("value")
                .map(|v| self.text(v))
                .is_some_and(|v| {
                    v.trim_start()
                        .starts_with(|c: char| c == '_' || c.is_alphabetic())
                });
            if let Some(name) = define.child_by_field_name("name").filter(|_| is_word) {
                facts.macros.push(self.text(name));
            }
        }
        self.declare(self.root, "", &mut facts);
        if facts.includes.is_empty() && facts.names.is_empty() && facts.nominated.is_empty() {
            return;
        }
        out.export(ExtractedExport::Header(Box::new(facts)));
    }

    /// Keeps `name`, declared in `scope` at `node`.
    fn keep(&self, node: Node<'_>, scope: &str, name: &str, is: CNameIs, facts: &mut HeaderFacts) {
        if name.is_empty() {
            return;
        }
        facts.names.push(CDeclared {
            scope: scope.to_string(),
            name: name.to_string(),
            is,
            when: conditions(node, self.opened_by, self.src),
        });
    }

    /// Keeps each type `node` declares in `scope`, those of its own body included.
    fn declare(&self, node: Node<'t>, scope: &str, facts: &mut HeaderFacts) {
        match node.kind() {
            kind if TRANSPARENT.contains(&kind) || CONDITIONAL_GROUPS.contains(&kind) => {
                for c in named(node) {
                    self.declare(c, scope, facts);
                }
            }
            // C has one scope outside its functions, so what the parser cannot place there loses none.
            "ERROR" if !self.cpp => {
                for c in named(node) {
                    self.declare(c, scope, facts);
                }
            }
            "template_declaration" => {
                for c in named(node) {
                    if c.kind() != "template_parameter_list" {
                        self.declare(c, scope, facts);
                    }
                }
            }
            "namespace_definition" => self.declare_namespace(node, scope, facts),
            kind if TYPE_SPECIFIERS.contains(&kind) => self.declare_type(node, scope, facts),
            "declaration" | "field_declaration" => {
                if let Some(ty) = node.child_by_field_name("type")
                    && TYPE_SPECIFIERS.contains(&ty.kind())
                {
                    self.declare_type(ty, scope, facts);
                }
            }
            "type_definition" => self.declare_typedef(node, scope, facts),
            "alias_declaration" => {
                let ty = node.child_by_field_name("type");
                let is_template = kind_of(node.parent()) == "template_declaration";
                let same = ty
                    .filter(|_| !is_template)
                    .filter(|t| t.child_by_field_name("declarator").is_none())
                    .and_then(|t| t.child_by_field_name("type"))
                    .and_then(|t| self.plain_name(t));
                if let Some(name) = node.child_by_field_name("name") {
                    let is = same.map_or(CNameIs::Derived, CNameIs::Same);
                    self.keep(node, scope, &self.text(name), is, facts);
                }
            }
            "using_declaration" => self.declare_using(node, scope, facts),
            "namespace_alias_definition" => {
                let parts = named(node);
                if let [name, target] = parts[..] {
                    let is = CNameIs::Same(name_of(target, false, self.src));
                    self.keep(node, scope, &self.text(name), is, facts);
                }
            }
            _ => {}
        }
    }

    fn declare_namespace(&self, node: Node<'t>, scope: &str, facts: &mut HeaderFacts) {
        let Some(body) = node.child_by_field_name("body") else {
            return;
        };
        let Some(name) = node.child_by_field_name("name") else {
            // The names of an unnamed namespace are seen in the scope around it ([namespace.unnamed]).
            self.declare(body, scope, facts);
            return;
        };
        let parts = parts_of(name, self.src).0;
        let mut at = scope.to_string();
        for part in &parts {
            self.keep(node, &at, part, CNameIs::Namespace, facts);
            at = inside(&at, std::slice::from_ref(part));
        }
        if children(node).iter().any(|c| c.kind() == "inline") {
            let target = CName {
                path: at.split("::").map(str::to_string).collect(),
                global: true,
                tag: false,
            };
            facts.nominated.push((scope.to_string(), target));
        }
        self.declare(body, &at, facts);
    }

    fn declare_type(&self, node: Node<'t>, scope: &str, facts: &mut HeaderFacts) {
        let name = node.child_by_field_name("name");
        let mut parts = name.map_or_else(Vec::new, |n| scope_parts(n, self.src));
        let body = node.child_by_field_name("body");
        let full = inside(scope, &parts);
        let own = parts.pop().unwrap_or_default();
        let around = inside(scope, &parts);
        if let Some(body) = body {
            if let Some(&row) = self.rows.get(&node.id()) {
                let (bases, dependent) = self.bases(node);
                let is = CNameIs::Type {
                    row,
                    tag: true,
                    internal: ancestors(node).any(|p| {
                        p.kind() == "namespace_definition"
                            && p.child_by_field_name("name").is_none()
                    }),
                    bases,
                    open: dependent || self.cpp && calls_macro(body, &own, self.src),
                };
                self.keep(node, &around, &own, is, facts);
            }
            if node.kind() != "enum_specifier" {
                // A type of C in another's body is in the scope around that one (C11 6.2.1 p4).
                self.declare(body, if self.cpp { &full } else { scope }, facts);
            }
        } else if declares(node) && kind_of(node.parent()) != "friend_declaration" {
            self.keep(node, &around, &own, CNameIs::Forward, facts);
        }
    }

    /// The base classes a class names, and whether a parameter of a template makes one more, which is
    /// left out: a lookup of a name with no qualifier does not look in it ([temp.dep]).
    fn bases(&self, class: Node<'t>) -> (Vec<Option<CName>>, bool) {
        let clause = named(class)
            .into_iter()
            .find(|c| c.kind() == "base_class_clause");
        let Some(clause) = clause else {
            return (Vec::new(), false);
        };
        let written: Vec<Node<'t>> = named(clause)
            .into_iter()
            .filter(|c| {
                !matches!(
                    c.kind(),
                    "access_specifier" | "comment" | "virtual" | "attribute_declaration"
                )
            })
            .collect();
        let is_dependent = |base: &Node<'t>| {
            let mut names = descendants_of_type(*base, &["type_identifier", "identifier"]);
            names.push(*base);
            names
                .into_iter()
                .any(|n| is_template_parameter(*base, &self.text(n), self.src))
        };
        let dependent = written.iter().any(is_dependent);
        let bases = written
            .into_iter()
            .filter(|base| !is_dependent(base))
            .map(|base| {
                matches!(
                    base.kind(),
                    "type_identifier" | "qualified_identifier" | "template_type"
                )
                .then(|| name_of(base, false, self.src))
            })
            .collect();
        (bases, dependent)
    }

    /// The name of a type that is another's and nothing made from it.
    pub fn plain_name(&self, ty: Node<'t>) -> Option<CName> {
        if TYPE_SPECIFIERS.contains(&ty.kind()) {
            let name = ty.child_by_field_name("name")?;
            return (ty.child_by_field_name("body").is_none() && name.kind() != "template_type")
                .then(|| name_of(name, true, self.src));
        }
        let is_plain = matches!(ty.kind(), "type_identifier" | "qualified_identifier")
            && descendants_of_type(ty, &["template_type"]).is_empty();
        is_plain.then(|| name_of(ty, false, self.src))
    }

    fn declare_typedef(&self, node: Node<'t>, scope: &str, facts: &mut HeaderFacts) {
        let Some(ty) = node.child_by_field_name("type") else {
            return;
        };
        let mut row = None;
        if TYPE_SPECIFIERS.contains(&ty.kind()) {
            self.declare_type(ty, scope, facts);
            row = self.rows.get(&ty.id()).copied();
            if row.is_none()
                && let Some(name) = ty.child_by_field_name("name")
                && let [own] = &scope_parts(name, self.src)[..]
            {
                self.keep(node, scope, own, CNameIs::Forward, facts);
            }
        }
        for d in field_children(node, "declarator") {
            let plain = d.kind() == "type_identifier";
            let names = if plain {
                vec![d]
            } else {
                descendants_of_type(d, &["type_identifier"])
            };
            let Some(name) = names.first() else { continue };
            let is = match (plain, row) {
                (true, Some(row)) => CNameIs::Type {
                    row,
                    tag: false,
                    internal: false,
                    bases: Vec::new(),
                    open: false,
                },
                (true, None) => self.plain_name(ty).map_or(CNameIs::Derived, CNameIs::Same),
                _ => CNameIs::Derived,
            };
            self.keep(node, scope, &self.text(*name), is, facts);
        }
    }

    fn declare_using(&self, node: Node<'t>, scope: &str, facts: &mut HeaderFacts) {
        let target = named(node)
            .into_iter()
            .find(|c| matches!(c.kind(), "qualified_identifier" | "identifier"));
        let Some(target) = target else { return };
        let name = name_of(target, false, self.src);
        if children(node).iter().any(|c| c.kind() == "namespace") {
            facts.nominated.push((scope.to_string(), name));
            return;
        }
        // `using Base::Base` takes the constructors of a base, and names no type.
        if let [.., before, last] = &name.path[..]
            && before != last
        {
            let last = last.clone();
            self.keep(node, scope, &last, CNameIs::Same(name), facts);
        }
    }
}

/// Whether the condition `when` holds wherever a file of the language is compiled, or never does:
/// `__cplusplus` tells C++ from C.
pub fn by_language(when: &str, cpp: bool) -> Option<bool> {
    let (is_not, name) = match when.strip_prefix("!defined ") {
        Some(name) => (true, name),
        None => (false, when.strip_prefix("defined ")?),
    };
    (name == CPLUSPLUS).then_some(cpp != is_not)
}

#[cfg(test)]
mod tests {
    use super::split_scope;

    #[test]
    fn a_scope_is_split_outside_its_arguments() {
        for (scope, outer, own) in [
            ("", "", ""),
            ("a", "", "a"),
            ("a::b::C", "a::b", "C"),
            ("a::K<std::less<T>>", "a", "K<std::less<T>>"),
            ("K<std::less<T>,::U>::In", "K<std::less<T>,::U>", "In"),
            ("a::K<(n>1),b::C>", "a", "K<(n>1),b::C>"),
            ("a::K<1<<2,b::C>", "a", "K<1<<2,b::C>"),
            ("a::K<decltype(p->x::y)>::I", "a::K<decltype(p->x::y)>", "I"),
            ("a::K<R(b::C...)>", "a", "K<R(b::C...)>"),
        ] {
            assert_eq!(split_scope(scope), (outer, own), "{scope}");
        }
    }
}
