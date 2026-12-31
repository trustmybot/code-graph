//! The constructions C++ writes with no call expression: a variable's definition, `T x(3);`, `T x;`,
//! `T x{5};` or `T b = a;` ([dcl.init]), a member's initializer in its class ([class.mem]), a
//! constructor's initializer of a base, a member or its own class ([class.base.init]), and `T{3}`
//! ([expr.type.conv]). What is found here is what the syntax says alone: that the type is a class is
//! for the lookup of its name or the language's tool to prove. Code of a template is left out, and so
//! is a variable's initial value that may be the object itself, as a call's result is
//! ([dcl.init] p17.6.1): no constructor runs for it there.
use std::iter;

use tree_sitter::Node;

use crate::c::family::{DECLARATION_HOLDERS, declared, last_part};
use crate::contract::Declares;
use crate::cpp::CLASS_KEYS;
use crate::tree16::{
    COMMENT_TYPES, Source16, ancestors, children, descendants_of_type, field_children, named, start,
};

/// A construction, by what writes it.
pub(crate) struct Construction<'t> {
    /// The name written: the type's, or a constructor's initializer's.
    pub name: Node<'t>,
    /// Where the name is, or for one the name does not tell the class of, where its arguments open.
    pub pos: usize,
    pub declares: Declares,
    /// Its one argument, when it has one.
    pub argument: Option<Node<'t>>,
}

impl Construction<'_> {
    /// Whether its one argument may be the object itself, for which no constructor runs.
    pub fn may_be_given(&self, src: &Source16) -> bool {
        self.argument.is_some_and(|one| !makes_from(one, src))
    }
}

/// What a constructor's initializer initializes, as far as the file tells.
pub(crate) enum Initialized<'t> {
    /// A member of the type named there.
    Member(Node<'t>),
    /// The base named there.
    Base(Node<'t>),
    /// The constructor's own class, by another of its constructors.
    Own,
    /// No object of a class: a pointer, a reference or a built-in type.
    Nothing,
    Unknown,
}

/// Whether `node` is in code of a template: one whole specialization, `template <>`, is none.
pub(crate) fn in_template(node: Node<'_>) -> bool {
    ancestors(node)
        .filter(|at| at.kind() == "template_declaration")
        .any(|at| {
            named(at)
                .into_iter()
                .any(|c| c.kind() == "template_parameter_list" && !named(c).is_empty())
        })
}

/// The last name of the type a declaration writes, `B` in `struct a::B`; none for a built-in type,
/// `auto`, an enumeration's specifier or a type defined there.
pub(crate) fn type_name(declaration: Node<'_>) -> Option<Node<'_>> {
    let mut at = declaration.child_by_field_name("type")?;
    if CLASS_KEYS.contains(&at.kind()) {
        if at.child_by_field_name("body").is_some() {
            return None;
        }
        at = at.child_by_field_name("name")?;
    }
    loop {
        match at.kind() {
            "type_identifier" => return Some(at),
            "qualified_identifier" | "template_type" => at = at.child_by_field_name("name")?,
            _ => return None,
        }
    }
}

/// Whether what `declarator` declares is an object of the declaration's type, or an array of them.
fn declares_object(declarator: Node<'_>) -> bool {
    let mut at = Some(declarator);
    while let Some(n) = at {
        match n.kind() {
            "identifier" | "field_identifier" | "qualified_identifier" => return true,
            "init_declarator" | "array_declarator" => at = n.child_by_field_name("declarator"),
            "parenthesized_declarator" | "attributed_declarator" => {
                at = named(n)
                    .into_iter()
                    .find(|c| !COMMENT_TYPES.contains(&c.kind()));
            }
            _ => return false,
        }
    }
    false
}

/// What a list in brackets holds.
fn given(list: Node<'_>) -> Vec<Node<'_>> {
    named(list)
        .into_iter()
        .filter(|c| !COMMENT_TYPES.contains(&c.kind()))
        .collect()
}

fn only(list: Node<'_>) -> Option<Node<'_>> {
    let mut all = given(list);
    (all.len() == 1).then(|| all.remove(0))
}

/// Whether `= value` makes an object of a value that is another: an object by its name, a member of
/// one, a literal or a list. The result of a call or of an operator may be the new object itself.
fn makes_from(value: Node<'_>, src: &Source16) -> bool {
    match value.kind() {
        "identifier"
        | "qualified_identifier"
        | "field_expression"
        | "initializer_list"
        | "number_literal"
        | "string_literal"
        | "raw_string_literal"
        | "concatenated_string"
        | "char_literal"
        | "true"
        | "false"
        | "null"
        | "this"
        | "new_expression"
        | "lambda_expression" => true,
        "parenthesized_expression" => only(value).is_some_and(|inner| makes_from(inner, src)),
        "unary_expression" => value
            .child_by_field_name("argument")
            .is_some_and(|a| a.kind() == "number_literal"),
        "pointer_expression" => {
            let is = |field: &str, text: &str| {
                value
                    .child_by_field_name(field)
                    .is_some_and(|c| src.text(c) == text)
            };
            is("operator", "&") || is("argument", "this")
        }
        _ => false,
    }
}

/// What a declarator's initial value says of its construction.
struct Initial<'t> {
    argument: Option<Node<'t>>,
    /// Where its arguments open, when the one it has may be the object itself, `T x(f());`: a
    /// constructor runs there only when `f()` gives something else.
    unsure_at: Option<usize>,
}

/// The construction the initial value `value` of `declarator` writes, or None when it writes none.
fn initial<'t>(declarator: Node<'_>, value: Node<'t>, src: &Source16) -> Option<Initial<'t>> {
    if !matches!(value.kind(), "argument_list" | "initializer_list") {
        return makes_from(value, src).then_some(Initial {
            argument: Some(value),
            unsure_at: None,
        });
    }
    let all = given(value);
    let is_array = iter::once(declarator)
        .chain(descendants_of_type(declarator, &["array_declarator"]))
        .any(|d| d.kind() == "array_declarator" && start(d) < start(value));
    // Each object of an array's list is made by its own element.
    if is_array && !all.is_empty() && !all.iter().any(|one| makes_from(*one, src)) {
        return None;
    }
    let argument = only(value).filter(|_| !is_array);
    let is_unsure = argument.is_some_and(|one| !makes_from(one, src));
    Some(Initial {
        argument,
        unsure_at: is_unsure.then(|| start(value)),
    })
}

/// The construction of an object of the type `name` with an initial value or none.
fn object<'t>(name: Node<'t>, initial: Option<Initial<'t>>) -> Construction<'t> {
    let unsure_at = initial.as_ref().and_then(|i| i.unsure_at);
    Construction {
        name,
        pos: unsure_at.unwrap_or_else(|| start(name)),
        declares: if unsure_at.is_some() {
            Declares::Maybe
        } else {
            Declares::Object
        },
        argument: initial.and_then(|i| i.argument),
    }
}

/// Whether the innermost declaration of `name` before `node` in the function around it is of a
/// variable or a parameter; false when the function declares no such name.
fn names_variable(node: Node<'_>, name: &str, src: &Source16) -> bool {
    /// What `at` declares `name` to be: whether a variable, or None when it does not declare it.
    fn declares(at: Node<'_>, name: &str, src: &Source16) -> Option<bool> {
        if DECLARATION_HOLDERS.contains(&at.kind()) {
            for d in field_children(at, "declarator") {
                match declared(Some(d)) {
                    Some((n, is_function)) if last_part(n, src) == name => {
                        return Some(!is_function && at.kind() != "type_definition");
                    }
                    None if src.text(d) == name => return Some(false),
                    _ => {}
                }
            }
        }
        match at.kind() {
            "alias_declaration" | "using_declaration" => named(at)
                .into_iter()
                .any(|c| last_part(c, src) == name)
                .then_some(false),
            kind if CLASS_KEYS.contains(&kind) || kind == "enum_specifier" => at
                .child_by_field_name("name")
                .is_some_and(|n| src.text(n) == name)
                .then_some(false),
            "declaration" => at
                .child_by_field_name("type")
                .and_then(|ty| declares(ty, name, src)),
            _ => None,
        }
    }
    let mut child = node;
    for at in ancestors(node) {
        let mut before: Vec<Node<'_>> = named(at)
            .into_iter()
            .filter(|c| start(*c) < start(child))
            .collect();
        // A function's parameters, and what an `if` or a loop declares in its head.
        if matches!(at.kind(), "function_definition" | "lambda_expression") {
            let mut declarator = at.child_by_field_name("declarator");
            while let Some(d) = declarator {
                before.extend(
                    d.child_by_field_name("parameters")
                        .map(named)
                        .unwrap_or_default(),
                );
                declarator = d.child_by_field_name("declarator").or_else(|| {
                    named(d)
                        .into_iter()
                        .find(|c| c.kind().ends_with("_declarator"))
                });
            }
        }
        if matches!(at.kind(), "for_range_loop" | "condition_clause") {
            before.push(at);
        }
        let heads: Vec<Node<'_>> = before
            .iter()
            .filter(|c| c.kind() == "condition_clause")
            .flat_map(|c| named(*c))
            .collect();
        before.extend(heads);
        if let Some(is) = before.iter().rev().find_map(|c| declares(*c, name, src)) {
            return is;
        }
        if at.kind() == "function_definition" {
            return false;
        }
        child = at;
    }
    false
}

/// Whether `T x(y)`, read as a function `x` that takes a `y`, declares a variable: each of its
/// parameters starts with the name of one ([dcl.ambig.res]). None when it can be no variable.
fn is_variable(function: Node<'_>, src: &Source16) -> Option<bool> {
    let own = function.child_by_field_name("declarator")?;
    let parameters = given(function.child_by_field_name("parameters")?);
    let after = named(function).into_iter().any(|c| {
        !COMMENT_TYPES.contains(&c.kind())
            && c != own
            && Some(c) != function.child_by_field_name("parameters")
    });
    if parameters.is_empty()
        || after
        || !matches!(own.kind(), "identifier" | "qualified_identifier")
    {
        return None;
    }
    let mut all = true;
    for parameter in parameters {
        let ty = parameter.child_by_field_name("type")?;
        // `const y`, or a default value, is a parameter's alone.
        let first = named(parameter).first().copied() == Some(ty);
        if parameter.kind() != "parameter_declaration"
            || !first
            || !matches!(ty.kind(), "type_identifier" | "qualified_identifier")
        {
            return None;
        }
        all &= ty.kind() == "type_identifier" && names_variable(function, &src.text(ty), src);
    }
    Some(all)
}

/// Whether `node` is in the body of a class read as a function's, for a macro before its name,
/// `class API T : public B { … }`: a function has a list of parameters.
fn in_misread_class(node: Node<'_>) -> bool {
    ancestors(node)
        .find(|at| at.kind() == "function_definition")
        .is_some_and(|f| {
            !declared(f.child_by_field_name("declarator"))
                .is_some_and(|(_, is_function)| is_function)
        })
}

/// The construction a variable's definition writes, one for all its declarators.
pub(crate) fn of_declaration<'t>(
    declaration: Node<'t>,
    is_extern: bool,
    src: &Source16,
) -> Option<Construction<'t>> {
    let name = type_name(declaration)?;
    if declaration.has_error() || in_template(declaration) || in_misread_class(declaration) {
        return None;
    }
    let mut maybe = None;
    for d in field_children(declaration, "declarator") {
        if d.kind() == "function_declarator" {
            let parameters = d.child_by_field_name("parameters")?;
            let argument = only(parameters);
            // `y[0]` and `y(3)`, read as a parameter with a declarator, may give the object itself.
            let is_name = argument.is_none_or(|p| p.child_by_field_name("declarator").is_none());
            let unsure_at = match is_variable(d, src) {
                Some(is_sure) => (!is_sure || !is_name).then(|| start(parameters)),
                None => continue,
            };
            let found = object(
                name,
                Some(Initial {
                    argument,
                    unsure_at,
                }),
            );
            if found.declares == Declares::Object {
                return Some(found);
            }
            maybe = maybe.or(Some(found));
            continue;
        }
        if !declares_object(d) {
            continue;
        }
        let value = d
            .child_by_field_name("value")
            .or_else(|| declaration.child_by_field_name("value"));
        match value {
            Some(value) => {
                let Some(initial) = initial(d, value, src) else {
                    continue;
                };
                let found = object(name, Some(initial));
                if found.declares == Declares::Object {
                    return Some(found);
                }
                maybe = maybe.or(Some(found));
            }
            None if !is_extern && d.kind() != "init_declarator" => return Some(object(name, None)),
            None => {}
        }
    }
    maybe
}

/// The construction a data member's initial value in its class writes; none without one.
pub(crate) fn of_member<'t>(member: Node<'t>, src: &Source16) -> Option<Construction<'t>> {
    let name = type_name(member)?;
    let value = member.child_by_field_name("default_value")?;
    let [declarator] = field_children(member, "declarator")[..] else {
        return None;
    };
    if member.has_error() || in_template(member) || !declares_object(declarator) {
        return None;
    }
    Some(object(name, Some(initial(declarator, value, src)?)))
}

/// The construction `T{3}` writes.
pub(crate) fn of_literal<'t>(literal: Node<'t>) -> Option<Construction<'t>> {
    let name = type_name(literal)?;
    let value = literal.child_by_field_name("value")?;
    if literal.has_error() || in_template(literal) {
        return None;
    }
    let argument = only(value);
    Some(object(
        name,
        Some(Initial {
            argument,
            unsure_at: None,
        }),
    ))
}

/// The name a constructor's initializer writes, whole, with the construction it is when what it
/// names is a class.
pub(crate) fn of_initializer<'t>(initializer: Node<'t>) -> Option<(Node<'t>, Construction<'t>)> {
    if initializer.has_error() || in_template(initializer) {
        return None;
    }
    let list = named(initializer)
        .into_iter()
        .find(|c| matches!(c.kind(), "argument_list" | "initializer_list"))?;
    // `Base(rest)...` is a template's.
    if children(initializer).iter().any(|c| c.kind() == "...") {
        return None;
    }
    let whole = named(initializer)
        .into_iter()
        .find(|c| !COMMENT_TYPES.contains(&c.kind()))
        .filter(|c| *c != list)?;
    let mut name = whole;
    while let Some(inner) = name.child_by_field_name("name") {
        name = inner;
    }
    let construction = Construction {
        name,
        pos: start(list),
        declares: Declares::Initializer,
        argument: only(list),
    };
    Some((whole, construction))
}

/// The members a class's body declares in order, those of its unnamed structures and unions and of
/// its conditional groups included.
fn members_of(body: Node<'_>) -> Vec<Node<'_>> {
    named(body)
        .into_iter()
        .flat_map(|m| {
            let inner = m
                .child_by_field_name("type")
                .filter(|t| {
                    CLASS_KEYS.contains(&t.kind())
                        && t.child_by_field_name("name").is_none()
                        && field_children(m, "declarator").is_empty()
                })
                .and_then(|t| t.child_by_field_name("body"));
            match inner {
                Some(inner) => members_of(inner),
                None if m.kind().starts_with("preproc_") => members_of(m),
                None => vec![m],
            }
        })
        .collect()
}

/// What `written`, an initializer's whole name, initializes in a constructor of `class`: a member is
/// looked for before a base ([class.base.init] p2).
pub(crate) fn initialized<'t>(
    class: Node<'t>,
    written: Node<'_>,
    src: &Source16,
) -> Initialized<'t> {
    let own = last_part(written, src);
    let is_plain = written.kind() == "field_identifier";
    let body = class.child_by_field_name("body");
    let members = body.map(members_of).unwrap_or_default();
    let mut found = members.into_iter().filter_map(|m| {
        field_children(m, "declarator")
            .into_iter()
            .find(|d| declared(Some(*d)).is_some_and(|(n, _)| src.text(n) == own))
            .map(|d| (m, d))
    });
    if is_plain && let Some((member, declarator)) = found.next() {
        if found.next().is_some() {
            return Initialized::Unknown;
        }
        return match type_name(member) {
            Some(name) if declares_object(declarator) => Initialized::Member(name),
            _ => Initialized::Nothing,
        };
    }
    let is_own = class
        .child_by_field_name("name")
        .is_some_and(|n| last_part(n, src) == own);
    if is_plain && is_own {
        return Initialized::Own;
    }
    let bases: Vec<Node<'_>> = named(class)
        .into_iter()
        .filter(|c| c.kind() == "base_class_clause")
        .flat_map(named)
        .filter(|b| last_part(*b, src) == own)
        .collect();
    let [mut base] = bases[..] else {
        return Initialized::Unknown;
    };
    while let Some(name) = base.child_by_field_name("name") {
        base = name;
    }
    if base.kind() == "type_identifier" {
        Initialized::Base(base)
    } else {
        Initialized::Unknown
    }
}
