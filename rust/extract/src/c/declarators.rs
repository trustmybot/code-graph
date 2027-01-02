//! Which names a scope of C or C++ may declare, asked for one reason: a local, a parameter or a member
//! hides the field of its name from an access that writes the name alone ([basic.lookup.unqual]).
//!
//! It names no node, owner or edge: [`declared`](super::family::declared) and
//! [`locals_of`](super::type_uses::locals_of) do. So it may give a name that is not sure to be declared,
//! as where a macro broke a declarator, and all it can do is take an edge of a field away. What it hides
//! by name is still asked of clangd.
//!
//! It reads the shapes tree-sitter gives a declarator that are no plain nesting of declarators:
//! - `N::*m` is a qualified name whose last name is the pointer with what it declares ([dcl.mptr]);
//! - a statement such as `void (*m)() = f;` or `int (m);` is an expression, a call of its type's name;
//! - `int N::*m;` in a class is a field `N` whose width is `*m`, after a `:` the grammar does not read;
//! - `int ALIGNED(4) m = 2;` may be a declaration of the macro with no `;`, and the statement `m = 2;`.
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use super::family::{DECLARATION_HOLDERS, NAME_TYPES, WRAPPERS, last_part};
use super::parse::kind_of;
use super::type_uses::{ANY_NAME, BLOCKS, classes_with_arguments, function_name, template_heads};
use crate::tree16::{COMMENT_TYPES, Source16, children, end, field_children, named, start};

/// A pointer to a member, `*m` of `N::*m` ([dcl.mptr]).
const MEMBER_POINTER: &str = "pointer_type_declarator";

/// The names an error or a typedef's declarator may declare, besides those of any declarator.
const WORDS: &[&str] = &["identifier", "field_identifier", "type_identifier"];

/// Where a name hides the members of its name: from a place on in a block.
pub(super) struct Hidden<'t> {
    pub from: usize,
    block: Node<'t>,
}

impl Hidden<'_> {
    /// Whether it hides what is written at `at`.
    pub fn is_seen(&self, at: usize) -> bool {
        self.from <= at && at < end(self.block)
    }

    /// Where its block starts.
    pub fn block(&self) -> usize {
        start(self.block)
    }
}

pub(super) type HiddenNames<'t> = HashMap<String, Vec<Hidden<'t>>>;

/// The names the declarators in `root`, a function or a member's declaration, may bind. `is_type` says
/// which names are a type's of the file.
pub(super) fn hidden_in<'t>(
    root: Node<'t>,
    src: &Source16,
    is_type: impl Fn(Node<'t>) -> bool,
) -> HiddenNames<'t> {
    let mut all = HiddenNames::new();
    // The parameters of `int N::*f(int m) { … }` in a class are read as values.
    if root.kind() == "function_definition" && !misread_widths(root).is_empty() {
        let (from, block) = (start(root), root);
        all.insert(ANY_NAME.to_string(), vec![Hidden { from, block }]);
    }
    let mut hide = |name: String, from: usize, block: Node<'t>| {
        // What has no name must not stand for any ([`ANY_NAME`]).
        if !name.is_empty() {
            all.entry(name).or_default().push(Hidden { from, block });
        }
    };
    // The heads of the classes around come after the members of those ([temp.local]).
    let of_classes = function_name(root, src)
        .filter(|_| root.kind() == "function_definition")
        .map_or(0, |name| classes_with_arguments(name).len());
    for head in template_heads(root).into_iter().skip(of_classes) {
        for name in named(head).into_iter().flat_map(names_of) {
            hide(last_part(name, src), start(root), root);
        }
    }
    let mut stack = vec![(root, root, false)];
    while let Some((n, outer, of_body)) = stack.pop() {
        let kind = n.kind();
        // A loop's variable is the loop's own ([stmt.ranged]), and a template's parameter the template's.
        let block = match kind {
            "for_range_loop" | "for_statement" => n,
            "template_parameter_list" => n.parent().unwrap_or(outer),
            _ => outer,
        };
        // What a range-based loop goes over is read outside its variable's scope.
        let body = (kind == "for_range_loop")
            .then(|| n.child_by_field_name("body"))
            .flatten();
        // A class's own members are no names of the function, but an anonymous union's are.
        let is_open_member =
            kind == "field_declaration" && n != root && block.kind() != "field_declaration_list";
        let names = if DECLARATION_HOLDERS.contains(&kind) || is_open_member {
            let mut names = names_of(n);
            if kind == "condition_clause" {
                let value = n.child_by_field_name("value");
                names.extend(value.into_iter().flat_map(|e| misread(e, true, &is_type)));
            }
            names.extend(after_macro(n));
            names
        } else {
            match kind {
                "expression_statement" => only(n),
                "for_statement" => n.child_by_field_name("initializer"),
                // `int *__ptr32 m`: the parser stops before the name.
                "parameter_list" => {
                    for name in names_in_errors(n) {
                        hide(src.text(name), start(name), block);
                    }
                    None
                }
                "using_declaration" => {
                    for name in using_names(n, src) {
                        hide(name, start(n), block);
                    }
                    None
                }
                _ => None,
            }
            .map_or_else(Vec::new, |e| misread(e, false, &is_type))
        };
        for name in names {
            let from = body.map_or_else(|| start(name), start);
            hide(last_part(name, src), from, block);
        }
        let is_block = match kind {
            "field_declaration_list" => !n.parent().is_some_and(is_anonymous),
            // The parameters of a function's type and of a declaration are seen in that declarator
            // alone ([basic.scope.param]), and those of a definition in its body.
            "function_declarator" | "abstract_function_declarator" => !of_body,
            _ => BLOCKS.contains(&kind),
        };
        let next = if is_block { n } else { block };
        // A pointer to a member is in the name of its class.
        let of_body = matches!(kind, "function_definition" | "lambda_expression" | "ERROR")
            || of_body && (kind.ends_with("_declarator") || kind == "qualified_identifier");
        stack.extend(inner(n).map(|c| (c, next, of_body)));
    }
    all
}

/// The children of `node` that hold something themselves: a word alone declares nothing.
fn inner(node: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    let all = named(node).into_iter();
    all.filter(|c| c.named_child_count() > 0)
}

/// The names the member `m` of the class `own` may declare, which hide those of a base and of the class
/// around. A constructor has none.
pub(super) fn hidden_by_member(m: Node<'_>, own: &str, src: &Source16) -> Vec<String> {
    let mut names = match m.kind() {
        "using_declaration" => using_names(m, src),
        "field_declaration" | "declaration" | "type_definition" | "function_definition" => {
            let names = names_of(m).into_iter();
            names.map(|name| last_part(name, src)).collect()
        }
        _ => Vec::new(),
    };
    names.retain(|name| !name.is_empty() && name != own);
    names
}

/// The names the declaration `holder` may declare.
pub(super) fn names_of(holder: Node<'_>) -> Vec<Node<'_>> {
    let mut out = Vec::new();
    for declarator in field_children(holder, "declarator") {
        names_from(declarator, &mut out);
    }
    for width in misread_widths(holder) {
        if let Some(declarator) = named(width).into_iter().next() {
            names_from(declarator, &mut out);
        }
    }
    // `int ALIGNED(4) m;`: the parser takes the macro for the name.
    out.extend(names_in_errors(holder));
    out
}

/// Keeps the name a declarator, or an expression it is read as, declares, and each the parser left in
/// an error before it.
fn names_from<'t>(declarator: Node<'t>, out: &mut Vec<Node<'t>>) {
    let mut at = declarator;
    loop {
        let kind = at.kind();
        let next = match kind {
            "qualified_identifier" => at.child_by_field_name("name"),
            "assignment_expression" => at.child_by_field_name("left"),
            "pointer_expression" | "subscript_expression" | "call_expression" => called(at),
            "parenthesized_expression" => only(at),
            // `N::*m{}`
            "compound_literal_expression" => at.child_by_field_name("type"),
            // `API *m`: a macro before the declarator.
            "binary_expression" => {
                out.extend(words(at));
                return;
            }
            _ if NAME_TYPES.contains(&kind) || WORDS.contains(&kind) => {
                out.extend(Some(at).filter(|n| !n.is_missing()));
                return;
            }
            _ if kind == MEMBER_POINTER || WRAPPERS.contains(&kind) => {
                at.child_by_field_name("declarator").or_else(|| {
                    let is_inner = |c: &Node<'_>| {
                        [WRAPPERS, NAME_TYPES, WORDS]
                            .iter()
                            .any(|kinds| kinds.contains(&c.kind()))
                    };
                    named(at).into_iter().find(is_inner)
                })
            }
            _ => {
                out.extend(in_parentheses(at));
                return;
            }
        };
        out.extend(names_in_errors(at));
        let Some(next) = next else { return };
        at = next;
    }
}

/// The names right in `node`; none when it holds code.
fn words(node: Node<'_>) -> Vec<Node<'_>> {
    let parts = children(node);
    let is_code = |part: &Node<'_>| matches!(part.kind(), "(" | "{" | ";");
    if parts.iter().any(is_code) {
        return Vec::new();
    }
    let is_word = |part: &Node<'_>| WORDS.contains(&part.kind());
    parts.into_iter().filter(is_word).collect()
}

/// The names in the errors right in `node`.
fn names_in_errors(node: Node<'_>) -> Vec<Node<'_>> {
    if !node.has_error() {
        return Vec::new();
    }
    let errors = named(node).into_iter().filter(Node::is_error);
    errors.flat_map(words).collect()
}

/// The widths of `holder` that are what follows a `::` the grammar did not read.
fn misread_widths(holder: Node<'_>) -> Vec<Node<'_>> {
    if !holder.has_error() {
        return Vec::new();
    }
    let parts = children(holder).into_iter();
    let parts = parts.flat_map(|c| if c.is_error() { children(c) } else { vec![c] });
    parts.filter(|n| is_misread_width(*n)).collect()
}

/// Whether the width of a field is what follows a `::` the grammar did not read, whose first `:` is
/// the error before it, or starts the error that holds both.
pub(super) fn is_misread_width(node: Node<'_>) -> bool {
    node.kind() == "bitfield_clause"
        && node
            .prev_sibling()
            .is_some_and(|before| before.is_error() || before.kind() == ":")
}

/// The one thing between brackets.
fn only(list: Node<'_>) -> Option<Node<'_>> {
    let mut all = named(list);
    all.retain(|c| !COMMENT_TYPES.contains(&c.kind()));
    all.pop().filter(|_| all.is_empty())
}

/// What a call calls, and what an index is into or a `*` is before.
pub(super) fn called(node: Node<'_>) -> Option<Node<'_>> {
    node.child_by_field_name("function")
        .or_else(|| node.child_by_field_name("argument"))
}

/// The name of a parameter in parentheses, `int (m)`, which the grammar reads as the type of a
/// function with a parameter of a type `m` ([dcl.ambig.res]).
fn in_parentheses(declarator: Node<'_>) -> Option<Node<'_>> {
    let mut at = declarator;
    while at.kind().starts_with("abstract_") {
        let inner = at.child_by_field_name("declarator").or_else(|| {
            let mut all = named(at).into_iter();
            all.find(|c| c.kind().starts_with("abstract_"))
        });
        let Some(inner) = inner else {
            let name = only(only(at.child_by_field_name("parameters")?)?)?;
            return (name.kind() == "type_identifier").then_some(name);
        };
        at = inner;
    }
    None
}

/// The names `declaration` declares after a macro with arguments, where the parser took the macro for the
/// name and ended the declaration there: it has no `;`, so what follows is the rest of it.
fn after_macro(declaration: Node<'_>) -> Vec<Node<'_>> {
    let is_cut = declaration.has_error()
        && children(declaration)
            .last()
            .is_some_and(|end| end.kind() == ";" && end.is_missing());
    // After a value, `int a = 1 M`, no other name is declared.
    let last = field_children(declaration, "declarator").pop();
    let has_arguments = |d: Node<'_>| kind_of(d.child_by_field_name("value")) == "argument_list";
    if !is_cut || !last.is_some_and(has_arguments) {
        return Vec::new();
    }
    // That of a condition is in an `init_statement`.
    let holder = declaration
        .parent()
        .filter(|p| p.kind() == "init_statement");
    let mut next = holder.unwrap_or(declaration).next_named_sibling();
    while let Some(comment) = next.filter(|n| COMMENT_TYPES.contains(&n.kind())) {
        next = comment.next_named_sibling();
    }
    let rest = next.and_then(|n| match n.kind() {
        "expression_statement" => only(n),
        _ => Some(n),
    });
    let parts = rest.map(between_commas).unwrap_or_default();
    // `m += 2` declares nothing, so the macro before it ended its own statement.
    let changes = |n: &Node<'_>| {
        n.kind() == "assignment_expression" && kind_of(n.child_by_field_name("operator")) != "="
    };
    let mut out = Vec::new();
    if !parts.iter().any(changes) {
        for part in parts {
            names_from(part, &mut out);
        }
    }
    out
}

/// The expressions `expression` has between its commas, in order.
fn between_commas(expression: Node<'_>) -> Vec<Node<'_>> {
    let mut parts = Vec::new();
    let mut stack = vec![expression];
    while let Some(part) = stack.pop() {
        if part.kind() == "comma_expression" {
            stack.extend(part.child_by_field_name("right"));
            stack.extend(part.child_by_field_name("left"));
        } else {
            parts.push(part);
        }
    }
    parts
}

/// The names a declaration read as an expression may declare: one that starts with a type and a `(` is
/// a declaration wherever it may be one ([stmt.ambig]). `K (m);` calls `K` unless `K` is a type.
fn misread<'t>(
    expression: Node<'t>,
    needs_value: bool,
    is_type: impl Fn(Node<'t>) -> bool,
) -> Vec<Node<'t>> {
    let mut parts = between_commas(expression);
    let mut out = Vec::new();
    if let Some(first) = first_declarator(parts[0], needs_value, is_type) {
        parts[0] = first;
        for part in parts {
            names_from(part, &mut out);
        }
    }
    out
}

/// The declarator after the type an expression starts with, when it may be a declaration.
fn first_declarator<'t>(
    expression: Node<'t>,
    needs_value: bool,
    is_type: impl Fn(Node<'t>) -> bool,
) -> Option<Node<'t>> {
    let is_name = |n: Node<'_>| {
        matches!(
            n.kind(),
            "identifier" | "qualified_identifier" | "template_function"
        )
    };
    let value_of = |n: Node<'t>| match n.kind() {
        "assignment_expression" => n
            .child_by_field_name("operator")
            .filter(|o| o.kind() == "=")
            .and_then(|_| n.child_by_field_name("left")),
        _ => (!needs_value).then_some(n),
    };
    // `K *(m);` multiplies for no use, as `K * m;` does, which the grammar takes for a declaration.
    if expression.kind() == "binary_expression" {
        let operator = expression.child_by_field_name("operator")?;
        let left = expression.child_by_field_name("left")?;
        let right = value_of(expression.child_by_field_name("right")?)?;
        let mut at = right;
        while matches!(at.kind(), "call_expression" | "subscript_expression") {
            at = called(at)?;
        }
        let declares = matches!(operator.kind(), "*" | "&")
            && is_name(left)
            && at.kind() == "parenthesized_expression";
        return declares.then_some(right);
    }
    let whole = value_of(expression)?;
    if is_member_pointer(whole) {
        return Some(whole);
    }
    let mut is_called = false;
    let mut at = whole;
    while matches!(at.kind(), "call_expression" | "subscript_expression") {
        let inner = called(at)?;
        let is_primitive = inner.kind() == "primitive_type";
        if at.kind() == "call_expression" && (is_name(inner) || is_primitive) {
            let declarator = only(at.child_by_field_name("arguments")?)?;
            // `K (*m)()` may call what `K(*m)` gives.
            let is_pointer = is_called
                && declarator.kind() == "pointer_expression"
                && declarator
                    .child_by_field_name("operator")
                    .is_some_and(|o| o.kind() == "*");
            let declares =
                is_primitive || is_pointer || is_member_pointer(declarator) || is_type(inner);
            return declares.then_some(declarator);
        }
        is_called = at.kind() == "call_expression";
        at = inner;
    }
    None
}

/// Whether an expression is a pointer to a member with a name, which only a declarator is.
fn is_member_pointer(expression: Node<'_>) -> bool {
    let mut at = Some(expression);
    while let Some(n) = at {
        at = match n.kind() {
            MEMBER_POINTER => return true,
            "qualified_identifier" => n.child_by_field_name("name"),
            "pointer_expression" => called(n),
            "parenthesized_expression" => only(n),
            _ => None,
        };
    }
    false
}

/// The names a using-declaration brings in: the grammar reads one alone, and the `,` after each other
/// as an error ([namespace.udecl]).
fn using_names(using: Node<'_>, src: &Source16) -> Vec<String> {
    let text = src.text(using);
    let names = text.trim_end_matches(';').split(',');
    names
        .filter_map(|one| one.rsplit("::").next())
        .map(|name| name.trim().to_string())
        .collect()
}

/// Whether the members of the class `specifier` are names of the block around it: a union with no
/// name that declares nothing else ([class.union.anon]), or such a struct, which compilers take too.
fn is_anonymous(specifier: Node<'_>) -> bool {
    if specifier.kind() == "enum_specifier" || specifier.child_by_field_name("name").is_some() {
        return false;
    }
    let Some(parent) = specifier.parent() else {
        return false;
    };
    match parent.kind() {
        // `static union { int m; };` is given a name that is not there, or that of the next statement.
        "declaration" | "field_declaration" => {
            let ends = specifier
                .next_named_sibling()
                .filter(Node::is_error)
                .and_then(|error| children(error).into_iter().next());
            ends.is_some_and(|c| c.kind() == ";")
                || field_children(parent, "declarator")
                    .iter()
                    .all(Node::is_missing)
        }
        kind => kind == "compound_statement" || kind == "case_statement",
    }
}

/// The names of the types a file declares in any scope but a lambda's: its classes, enumerations, typedefs and aliases,
/// and the parameters of its templates. A tag of C is no such name alone (C11 6.2.3).
pub(super) fn type_names(root: Node<'_>, cpp: bool, src: &Source16) -> HashSet<String> {
    const TYPES: &[&str] = &[
        "type_definition",
        "class_specifier",
        "struct_specifier",
        "union_specifier",
        "enum_specifier",
        "alias_declaration",
        "type_parameter_declaration",
        "optional_type_parameter_declaration",
    ];
    let mut out = HashSet::new();
    let types = if cpp { TYPES } else { &TYPES[..1] };
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        // No type is looked for in an expression, which only a lambda's body declares one in.
        if !matches!(n.kind(), "expression_statement" | "return_statement") {
            stack.extend(inner(n));
        }
        if !types.contains(&n.kind()) {
            continue;
        }
        let names = match n.kind() {
            "type_definition" => names_of(n),
            "type_parameter_declaration" => named(n),
            _ => n.child_by_field_name("name").into_iter().collect(),
        };
        out.extend(names.into_iter().map(|name| last_part(name, src)));
    }
    out
}
