//! The reads and writes of a field a C or C++ file writes, and the fields its types have. A field is
//! named through an object, `p->x`, or in C++ through its class, `C::x`, or by its name alone in a
//! member function. What the object is may rest on a header, so an edge says how the object is
//! written and `HeaderFacts` what each type holds: the resolver follows the one through the other
//! (rust/resolve/src/resolver/c_fields.rs). An access no rule reads goes with its place alone, for
//! clangd to answer.
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use tree_sitter::Node;

use super::declarators::{HiddenNames, called, hidden_in, names_of, type_names};
use super::family::{
    CONDITIONAL_GROUPS, NAME_TYPES, TYPE_SPECIFIERS, WRAPPERS, declared, last_part, parts_of,
};
use super::parse::kind_of;
use super::type_uses::{
    ANY_NAME, Locals, Reader, classes_with_arguments, conditions, in_macro_head,
    is_template_parameter, known_name, locals_of, name_of, names_enumerators, parameter_names,
    scope_at, template_heads,
};
use crate::collector::Collector;
use crate::contract::{
    CAccess, CMember, CName, CObject, CStep, CTyped, ExtractedEdge, HeaderFacts,
};
use crate::tree16::{
    Source16, ancestors, children, descendants_of_type, field_children, named, start, start_line,
};

/// The edges of an access: a read, and a write.
const READS_FIELD: &str = "reads_field";
const WRITES_FIELD: &str = "writes_field";

/// An access of what may be a field, and the symbol that owns it.
pub(super) struct FieldUse<'t> {
    pub owner: usize,
    /// The name of what is accessed.
    pub name: Node<'t>,
    /// What writes the access: an expression, a designator with its place in the list of its pair, or
    /// a constructor's initializer.
    pub written: Written<'t>,
    pub is_write: bool,
    /// The outermost function around it.
    pub function: Option<Node<'t>>,
    /// The innermost conditional group between that function and it.
    pub group: Option<Node<'t>>,
    /// Whether the rules may read it: not in a macro's arguments, nor where the parser met an error.
    pub is_plain: bool,
    /// Whether it is in a class of a function, whose members are no nodes.
    pub in_local_class: bool,
}

#[derive(Clone, Copy)]
pub(super) enum Written<'t> {
    Expression(Node<'t>),
    Designator(Node<'t>, usize),
    Initializer,
    /// `offsetof(T, x)`, which reads no object.
    Offset,
}

/// A field of a type of the file: its row, its type's, and what declares it.
pub(super) struct FieldRow<'t> {
    pub of: usize,
    pub row: usize,
    pub name: String,
    pub declaration: Node<'t>,
    pub declarator: Node<'t>,
    /// Whether the type is sure to hold it: a macro among the members may end the type before it
    /// ([`misread_from`]).
    pub is_held: bool,
}

/// A variable declared outside every function: the scope it is in and what declares it.
pub(super) struct Variable<'t> {
    pub scope: String,
    pub declaration: Node<'t>,
    pub declarator: Node<'t>,
}

/// An object as it is written: where it starts, the members read from there, and how many pointers
/// are followed from the last of them.
#[derive(Clone)]
struct Value {
    object: CObject,
    steps: Vec<CStep>,
    through: i32,
}

impl Value {
    fn member(mut self, name: String) -> Self {
        let through = std::mem::take(&mut self.through);
        self.steps.push(CStep(name, through));
        self
    }

    fn followed(mut self, by: i32) -> Self {
        self.through += by;
        self
    }
}

/// What the classes around a function or a member's declaration say of a name written in it alone.
struct Around {
    /// Whether each of them is read as a class of its name.
    is_known: bool,
    /// The parameters of their templates, innermost first, each with the scope of its class.
    parameters: Vec<(String, String)>,
}

/// What the accesses of one function share.
#[derive(Default)]
struct Shared<'t> {
    around: HashMap<usize, Rc<Around>>,
    locals: HashMap<usize, Rc<Locals<'t>>>,
    hidden: HashMap<usize, Rc<HiddenNames<'t>>>,
    /// The names of the file's types.
    types: OnceCell<HashSet<String>>,
    /// The scope a name of a function's body is looked up from, and whether its class is known by it.
    scopes: HashMap<usize, Option<(String, bool)>>,
    conditions: HashMap<(usize, Vec<usize>), Vec<String>>,
}

/// Whether the access `node` writes: it is what an assignment, one with an operator included, or an
/// increment changes. `parents` are the nodes around it, innermost first. What is done to `p->*m` is
/// done to the member `m` points to: both operands are read ([expr.mptr.oper]).
pub(super) fn is_written<'t>(node: Node<'t>, mut parents: impl Iterator<Item = Node<'t>>) -> bool {
    // `p->*o->m` is `p->*(o->m)`, which the grammar reads as `(p->*o)->m`.
    let mut operand = Some(node);
    while let Some(part) = operand {
        if part.kind() == "field_expression" && member_pointer_operator(part).is_some() {
            return false;
        }
        operand = called(part);
    }
    let mut at = node;
    while let Some(parent) = parents.next() {
        match parent.kind() {
            "parenthesized_expression" if member_pointer_operator(parent).is_some() => {
                return false;
            }
            "parenthesized_expression" => at = parent,
            "assignment_expression" => {
                return parent.child_by_field_name("left") == Some(at)
                    && !parents.next().is_some_and(is_split_member_pointer);
            }
            "update_expression" => return true,
            _ => return false,
        }
    }
    false
}

/// Whether the identifier `node`, a child of `parent`, is read or written as a value, and not a name
/// a declaration, a capture or another name gives.
pub(super) fn is_value(node: Node<'_>, parent: Node<'_>) -> bool {
    let is = |field: &str| parent.child_by_field_name(field) == Some(node);
    match parent.kind() {
        "init_declarator" => is("value"),
        "array_declarator" => is("size"),
        kind if kind.ends_with("_declarator") => false,
        "enumerator" => is("value"),
        "lambda_capture_initializer" => is("right"),
        "lambda_capture_specifier"
        | "qualified_identifier"
        | "nested_namespace_specifier"
        | "template_function"
        | "dependent_name"
        | "using_declaration"
        | "namespace_alias_definition"
        | "alias_declaration"
        | "concept_definition"
        | "attribute"
        | "attribute_specifier"
        | "preproc_defined"
        | "ERROR" => false,
        _ => !field_children(parent, "declarator").contains(&node),
    }
}

/// How many pointers a declarator makes of its type, an array counted as one, or None for a function.
fn pointers_of(declarator: Node<'_>) -> Option<i32> {
    let mut at = declarator;
    let mut pointers = 0;
    while !NAME_TYPES.contains(&at.kind()) {
        match at.kind() {
            "pointer_declarator"
            | "array_declarator"
            | "abstract_pointer_declarator"
            | "abstract_array_declarator" => pointers += 1,
            "abstract_parenthesized_declarator" | "abstract_reference_declarator" => {}
            kind if kind != "function_declarator" && WRAPPERS.contains(&kind) => {}
            _ => return None,
        }
        let next = at.child_by_field_name("declarator").or_else(|| {
            named(at).into_iter().find(|c| {
                WRAPPERS.contains(&c.kind())
                    || NAME_TYPES.contains(&c.kind())
                    || c.kind().starts_with("abstract_")
            })
        });
        match next {
            Some(next) => at = next,
            None => return at.kind().starts_with("abstract_").then_some(pointers),
        }
    }
    Some(pointers)
}

/// Whether a class a function's name is qualified by, `Keg<int>::f`, is written for arguments of its
/// own: it may be of a specialization, which has its own members.
fn names_specialization(name: Node<'_>, src: &Source16) -> bool {
    let mut at = Some(name);
    while let Some(part) = at.filter(|n| n.kind() == "qualified_identifier") {
        if let Some(scope) = part.child_by_field_name("scope")
            && scope.kind() == "template_type"
            && let Some(arguments) = scope.child_by_field_name("arguments")
            && !named(arguments).into_iter().all(|argument| {
                let inner = match argument.kind() {
                    "type_descriptor" if argument.child_by_field_name("declarator").is_none() => {
                        argument.child_by_field_name("type")
                    }
                    "parameter_pack_expansion" => argument.child_by_field_name("pattern"),
                    _ => Some(argument),
                };
                let text = inner.map(|n| src.text(n)).unwrap_or_default();
                is_template_parameter(name, text.trim_end_matches("...").trim(), src)
            })
        {
            return true;
        }
        at = part.child_by_field_name("name");
    }
    false
}

impl<'t> Reader<'t, '_> {
    /// Writes an edge for each access: with how its object is written when the rules read that.
    pub fn write_fields(
        &self,
        uses: Vec<FieldUse<'t>>,
        variables: &HashMap<String, Vec<Variable<'t>>>,
        out: &mut Collector,
    ) {
        let mut shared = Shared::default();
        for one in uses {
            let name = self.src.text(one.name);
            // A name a block of the function declares is that one (C11 6.2.1; [basic.scope.block]).
            if matches!(one.written, Written::Expression(at) if at.kind() == "identifier")
                && self.local(&one, &name, &mut shared).is_some()
            {
                continue;
            }
            let access = (one.is_plain && !self.macros.contains(&name))
                .then(|| self.access(&one, &name, variables, &mut shared))
                .flatten();
            out.push_edge(ExtractedEdge {
                src: one.owner,
                kind: if one.is_write {
                    WRITES_FIELD
                } else {
                    READS_FIELD
                }
                .to_string(),
                dst_name: name,
                line: start_line(one.name),
                pos: Some(start(one.name)),
                field: access.map(Box::new),
                ..Default::default()
            });
        }
    }

    /// How the object of an access is written, when the rules read all of it.
    fn access(
        &self,
        one: &FieldUse<'t>,
        name: &str,
        variables: &HashMap<String, Vec<Variable<'t>>>,
        shared: &mut Shared<'t>,
    ) -> Option<CAccess> {
        let value = match one.written {
            Written::Expression(at) => self.value(at, one, variables, shared)?,
            Written::Designator(pair, place) => {
                self.designated(pair, place, one, variables, shared)?
            }
            // The name of a member is looked up in the constructor's own class ([class.base.init] p2).
            Written::Initializer => Value {
                object: CObject::This,
                steps: Vec::new(),
                through: 1,
            }
            .member(name.to_string()),
            Written::Offset => return None,
        };
        let (scope, is_class_known) = self.scope(one, shared)?;
        let is_own = matches!(value.object, CObject::This | CObject::Bare { .. });
        let is_unknown = |around: Rc<Around>| !around.is_known;
        if is_own
            && (one.in_local_class
                || !is_class_known
                || self.around(one, shared).is_some_and(is_unknown))
        {
            return None;
        }
        let mut steps = value.steps;
        let CStep(_, through) = steps.pop()?;
        Some(CAccess {
            object: value.object,
            steps,
            through,
            scope,
            when: self.when(one, shared),
        })
    }

    /// The scope the names around an access are looked up from, and whether it says the class.
    fn scope(&self, one: &FieldUse<'t>, shared: &mut Shared<'t>) -> Option<(String, bool)> {
        if !self.cpp {
            return Some((String::new(), false));
        }
        let read = |at: Node<'t>| {
            let is_class_known = one
                .function
                .and_then(|f| known_name(f, self.src, &self.names))
                .is_none_or(|name| !names_specialization(name, self.src));
            Some((scope_at(at, self.src, &self.names)?, is_class_known))
        };
        match one.function {
            Some(function) if !one.in_local_class => shared
                .scopes
                .entry(function.id())
                .or_insert_with(|| read(one.name))
                .clone(),
            _ => read(one.name),
        }
    }

    /// The conditions an access is under.
    fn when(&self, one: &FieldUse<'t>, shared: &mut Shared<'t>) -> Vec<String> {
        let Some(anchor) = one.group.or(one.function) else {
            return conditions(one.name, self.opened_by, self.src);
        };
        let at = start(one.name);
        let opened: Vec<usize> = self
            .opened_by
            .iter()
            .filter(|((begin, end), _)| at >= *begin && at < *end)
            .map(|((begin, _), _)| *begin)
            .collect();
        shared
            .conditions
            .entry((anchor.id(), opened))
            .or_insert_with(|| conditions(one.name, self.opened_by, self.src))
            .clone()
    }

    /// What is around an access a name in it may be declared in: its function, or in a class the
    /// declaration of the member it is in.
    fn frame(one: &FieldUse<'t>) -> Option<Node<'t>> {
        one.function.or_else(|| {
            let mut member = one.name;
            for at in ancestors(one.name) {
                if at.kind() == "field_declaration_list" {
                    return Some(member);
                }
                member = at;
            }
            None
        })
    }

    /// The names the function or the member's declaration around an access binds.
    fn locals(&self, one: &FieldUse<'t>, shared: &mut Shared<'t>) -> Option<Rc<Locals<'t>>> {
        let frame = Self::frame(one)?;
        let known = shared
            .locals
            .entry(frame.id())
            .or_insert_with(|| Rc::new(locals_of(frame, self.src)));
        Some(known.clone())
    }

    fn around(&self, one: &FieldUse<'t>, shared: &mut Shared<'t>) -> Option<Rc<Around>> {
        let frame = Self::frame(one)?;
        let known = shared
            .around
            .entry(frame.id())
            .or_insert_with(|| Rc::new(self.read_around(frame)));
        Some(known.clone())
    }

    fn read_around(&self, frame: Node<'t>) -> Around {
        let mut parameters = Vec::new();
        // A class the parser lost in an error is read as the declaration of a member.
        let mut is_known = frame.kind() == "function_definition" || !frame.has_error();
        let mut keep = |head: Node<'t>, scope: &str| {
            let names = parameter_names(head, self.src).into_iter();
            let names = names.map(|(name, _)| name);
            let hidden = named(head).into_iter().flat_map(names_of);
            let names = names.chain(hidden.map(|n| last_part(n, self.src)));
            parameters.extend(names.map(|name| (name, scope.to_string())));
        };
        if frame.kind() == "function_definition" {
            // A class with a macro in its head, `class EXPORT Cart {`, may be read as a function.
            let is_class = |ty: Node<'t>| TYPE_SPECIFIERS.contains(&ty.kind());
            is_known = !frame.child_by_field_name("type").is_some_and(is_class)
                || declared(frame.child_by_field_name("declarator")).is_none_or(|(_, fn_)| fn_);
            if let Some(name) = known_name(frame, self.src, &self.names) {
                let (path, global) = parts_of(name, self.src);
                let outer = if global {
                    None
                } else {
                    scope_at(frame, self.src, &self.names)
                };
                let heads = template_heads(frame).into_iter();
                let of: Vec<_> = heads.zip(classes_with_arguments(name)).collect();
                for (head, place) in of.into_iter().rev() {
                    let scope = outer.iter().filter(|o| !o.is_empty());
                    let parts = scope.chain(&path[..=place]).cloned();
                    keep(head, &parts.collect::<Vec<_>>().join("::"));
                }
            }
        }
        let mut member = frame;
        for at in ancestors(frame) {
            let is_class = TYPE_SPECIFIERS.contains(&at.kind()) && at != frame;
            if is_class {
                let heads = template_heads(at);
                if !heads.is_empty()
                    && let Some(scope) = scope_at(member, self.src, &self.names)
                {
                    heads.into_iter().rev().for_each(|head| keep(head, &scope));
                }
                // A class with no name is no scope of a lookup, though its members come first. Those
                // of one with no declarator either are the class's around ([class.union.anon]).
                is_known &= at.child_by_field_name("name").is_some()
                    || at
                        .parent()
                        .is_none_or(|p| p.child_by_field_name("declarator").is_none());
            }
            if at.kind() != "field_declaration_list" {
                member = at;
            }
        }
        Around {
            is_known,
            parameters,
        }
    }

    /// Whether a block around an access may declare `name` by a declarator the locals do not hold, as
    /// near as those of that name or nearer. No rule reads that access, and clangd tells.
    fn is_hidden(&self, one: &FieldUse<'t>, name: &str, shared: &mut Shared<'t>) -> bool {
        let Some(frame) = Self::frame(one) else {
            return false;
        };
        let Shared { hidden, types, .. } = &mut *shared;
        let hidden = hidden
            .entry(frame.id())
            .or_insert_with(|| {
                Rc::new(hidden_in(frame, self.src, |n| {
                    types
                        .get_or_init(|| type_names(self.root, self.cpp, self.src))
                        .contains(&last_part(n, self.src))
                }))
            })
            .clone();
        let at = start(one.name);
        let known = self.locals(one, shared);
        let known = known.iter().filter_map(|known| known.get(name)).flatten();
        let known: Vec<_> = known.filter(|l| l.from <= at && l.holds(at)).collect();
        [name, ANY_NAME]
            .iter()
            .filter_map(|name| hidden.get(*name))
            .flatten()
            .filter(|h| h.is_seen(at))
            .any(|h| {
                known
                    .iter()
                    .all(|l| l.from != h.from && start(l.block) <= h.block())
            })
    }

    /// Whether a block around an access may declare any name.
    fn is_unsure(&self, one: &FieldUse<'t>, shared: &mut Shared<'t>) -> bool {
        let at = start(one.name);
        self.locals(one, shared).is_some_and(|known| {
            let any = known.get(ANY_NAME).into_iter().flatten();
            any.into_iter().any(|l| l.from <= at && l.holds(at))
        })
    }

    /// The type the local variables `name` nearest to an access are declared with, or None in it when
    /// nothing proves one; None for no such variable.
    fn local(
        &self,
        one: &FieldUse<'t>,
        name: &str,
        shared: &mut Shared<'t>,
    ) -> Option<Option<(CName, i32)>> {
        let known = self.locals(one, shared)?;
        let at = start(one.name);
        // In C++ a class of a block hides a member too ([basic.scope.hiding]).
        let seen: Vec<_> = known
            .get(name)?
            .iter()
            .filter(|l| (self.cpp || !l.is_tag) && l.from <= at && l.holds(at))
            .collect();
        let nearest = seen.iter().map(|l| start(l.block)).max()?;
        let mut here: Vec<_> = seen
            .into_iter()
            .filter(|l| start(l.block) == nearest)
            .collect();
        // A variable hides the class of its name in one scope.
        if here.iter().any(|l| !l.is_tag) {
            here.retain(|l| !l.is_tag);
        }
        // Two in one block are in two groups of a conditional.
        let mut types = here.into_iter().map(|l| {
            let (declaration, declarator) = l.declared?;
            let ty = self.declared_type(declaration, declarator)?;
            self.is_free(&ty.0, at, &known).then_some(ty)
        });
        let first = types.next()?;
        Some(first.filter(|first| types.all(|ty| ty.as_ref() == Some(first))))
    }

    /// Whether no block around `at` declares the first name of a type.
    fn is_free(&self, name: &CName, at: usize, known: &Locals<'t>) -> bool {
        name.global
            || !known
                .get(&name.path[0])
                .into_iter()
                .flatten()
                .any(|l| (self.cpp || l.is_tag == name.tag) && l.from <= at && l.holds(at))
    }

    /// The type's name a declaration writes, and how many pointers to it the declarator makes.
    fn declared_type(&self, declaration: Node<'t>, declarator: Node<'t>) -> Option<(CName, i32)> {
        let ty = declaration.child_by_field_name("type")?;
        // With a macro before it, the type's name is what the parser could not place.
        let is_misread = named(declaration).iter().any(Node::is_error);
        if is_misread || in_macro_head(ty, self.src) {
            return None;
        }
        Some((self.type_named(ty)?, pointers_of(declarator)?))
    }

    /// The name of the one type `ty` writes, when a lookup may prove it.
    fn type_named(&self, ty: Node<'t>) -> Option<CName> {
        let name = match ty.child_by_field_name("body") {
            // `struct jar { … } one;` declares its type and a variable of it.
            Some(_) if ty.kind() != "enum_specifier" => {
                let name = ty.child_by_field_name("name")?;
                (name.kind() != "template_type").then(|| name_of(name, true, self.src))?
            }
            _ => self.plain_name(ty)?,
        };
        let (first, last) = (name.path.first()?, name.path.last()?);
        let is_parameter = !name.global && self.cpp && is_template_parameter(ty, first, self.src);
        (!is_parameter && !self.macros.contains(last)).then_some(name)
    }

    /// The object an expression gives.
    fn value(
        &self,
        node: Node<'t>,
        one: &FieldUse<'t>,
        variables: &HashMap<String, Vec<Variable<'t>>>,
        shared: &mut Shared<'t>,
    ) -> Option<Value> {
        let from = |object: CObject| Value {
            object,
            steps: Vec::new(),
            through: 0,
        };
        match node.kind() {
            "this" => Some(from(CObject::This)),
            "parenthesized_expression" => {
                let inner = named(node);
                let [inner] = inner[..] else { return None };
                self.value(inner, one, variables, shared)
            }
            "pointer_expression" => {
                let operator = node.child_by_field_name("operator")?;
                let by = if operator.kind() == "*" { 1 } else { -1 };
                let argument = node.child_by_field_name("argument")?;
                Some(self.value(argument, one, variables, shared)?.followed(by))
            }
            "subscript_expression" => {
                let argument = node.child_by_field_name("argument")?;
                Some(self.value(argument, one, variables, shared)?.followed(1))
            }
            "cast_expression" => {
                let ty = node.child_by_field_name("type")?;
                let pointers = match ty.child_by_field_name("declarator") {
                    Some(declarator) => pointers_of(declarator)?,
                    None => 0,
                };
                let name = self.type_named(ty.child_by_field_name("type")?)?;
                Some(from(self.typed(name, pointers, one, shared)?))
            }
            "field_expression" => {
                let field = node.child_by_field_name("field")?;
                match member_pointer_operator(node) {
                    // The `m` of `p->*m` is a value, no member of `*p`.
                    Some("*" | ".*") if self.src.text(field) == "this" => {
                        return Some(from(CObject::This));
                    }
                    Some("*" | ".*") => return self.value(field, one, variables, shared),
                    Some(_) => return None,
                    None => {}
                }
                match field.kind() {
                    "field_identifier" => {
                        let arrow = node.child_by_field_name("operator")?;
                        let by = i32::from(arrow.kind() == "->");
                        let object = node.child_by_field_name("argument")?;
                        let object = self.value(object, one, variables, shared)?;
                        Some(object.followed(by).member(self.src.text(field)))
                    }
                    // `p->Base::x` names a member of `Base`, whatever `p` is ([expr.ref]).
                    "qualified_identifier" => self.value(field, one, variables, shared),
                    _ => None,
                }
            }
            "qualified_identifier" => {
                let (mut path, global) = parts_of(node, self.src);
                let member = path.pop().filter(|_| !path.is_empty())?;
                let is_template = |n: Node<'t>| n.kind().starts_with("template_");
                let mut at = Some(node);
                while let Some(part) = at.filter(|n| n.kind() == "qualified_identifier") {
                    if part.child_by_field_name("scope").is_some_and(is_template) {
                        return None;
                    }
                    at = part.child_by_field_name("name");
                }
                if !at.is_some_and(|last| matches!(last.kind(), "identifier" | "field_identifier"))
                    || is_template_parameter(node, &path[0], self.src)
                {
                    return None;
                }
                let name = CName {
                    path,
                    global,
                    tag: false,
                };
                Some(from(self.typed(name, 0, one, shared)?).member(member))
            }
            // A `field_identifier` is the `m` of `p->*m`.
            "identifier" | "field_identifier" => {
                let name = self.src.text(node);
                if self.macros.contains(&name) || self.is_hidden(one, &name, shared) {
                    return None;
                }
                if let Some(ty) = self.local(one, &name, shared) {
                    let (ty, pointers) = ty?;
                    return Some(from(CObject::Typed(CTyped {
                        name: ty,
                        pointers,
                        at: None,
                    })));
                }
                if self.is_unsure(one, shared) {
                    return None;
                }
                let (scope, _) = self.scope(one, shared)?;
                let variable = self.variable(&name, &scope, variables);
                if !self.cpp {
                    return Some(from(CObject::Typed(variable?)));
                }
                // A member of the class around, or of one around that, comes before the file's variables.
                let until = self.around(one, shared).and_then(|around| {
                    let mut all = around.parameters.iter();
                    let (_, class) = all.find(|(parameter, _)| *parameter == name)?;
                    Some(class.clone())
                });
                Some(from(CObject::Bare { variable, until }).member(name))
            }
            _ => None,
        }
    }

    /// An object of the type `name`, written where an access is, `pointers` away.
    fn typed(
        &self,
        name: CName,
        pointers: i32,
        one: &FieldUse<'t>,
        shared: &mut Shared<'t>,
    ) -> Option<CObject> {
        if let Some(known) = self.locals(one, shared)
            && !self.is_free(&name, start(one.name), &known)
        {
            return None;
        }
        Some(CObject::Typed(CTyped {
            name,
            pointers,
            at: None,
        }))
    }

    /// The type of the variable `name` the file declares in the innermost scope around `scope`.
    fn variable(
        &self,
        name: &str,
        scope: &str,
        variables: &HashMap<String, Vec<Variable<'t>>>,
    ) -> Option<CTyped> {
        let all = variables.get(name)?;
        let mut at = scope;
        let nearest = loop {
            let here: Vec<&Variable<'t>> = all.iter().filter(|v| v.scope == at).collect();
            if !here.is_empty() {
                break here;
            }
            if at.is_empty() {
                return None;
            }
            at = at.rsplit_once("::").map_or("", |(outer, _)| outer);
        };
        let of = |v: &Variable<'t>| self.declared_type(v.declaration, v.declarator);
        let (ty, pointers) = of(nearest[0])?;
        if !nearest[1..]
            .iter()
            .all(|v| of(v).is_some_and(|other| other == (ty.clone(), pointers)))
        {
            return None;
        }
        Some(CTyped {
            name: ty,
            pointers,
            at: Some((
                at.to_string(),
                conditions(nearest[0].declaration, self.opened_by, self.src),
            )),
        })
    }

    /// The member the designator at `place` of `pair` names, `.x = 1` (C11 6.7.9 p7; [dcl.init.aggr]).
    fn designated(
        &self,
        pair: Node<'t>,
        place: usize,
        one: &FieldUse<'t>,
        variables: &HashMap<String, Vec<Variable<'t>>>,
        shared: &mut Shared<'t>,
    ) -> Option<Value> {
        let list = pair.parent()?;
        let mut value = self.initialized(list, one, variables, shared)?;
        for designator in field_children(pair, "designator")
            .into_iter()
            .take(place + 1)
        {
            value = match designated_name(designator) {
                Some(name) => value.member(self.src.text(name)),
                None => value.followed(1),
            };
        }
        Some(value)
    }

    /// The object the values in the braces `list` initialize.
    fn initialized(
        &self,
        list: Node<'t>,
        one: &FieldUse<'t>,
        variables: &HashMap<String, Vec<Variable<'t>>>,
        shared: &mut Shared<'t>,
    ) -> Option<Value> {
        let holder = list.parent()?;
        let of = |object: CObject| Value {
            object,
            steps: Vec::new(),
            through: 0,
        };
        let (ty, pointers) = match holder.kind() {
            // A list in a list is of an element where the outer one is an array's.
            "initializer_list" => {
                return Some(
                    self.initialized(holder, one, variables, shared)?
                        .followed(1),
                );
            }
            "initializer_pair" => {
                let last = field_children(holder, "designator").len().checked_sub(1)?;
                return self.designated(holder, last, one, variables, shared);
            }
            "assignment_expression" => {
                let left = holder.child_by_field_name("left")?;
                return self.value(left, one, variables, shared);
            }
            "field_initializer" => {
                let member = named(holder).into_iter().next()?;
                let mut value = of(CObject::This).followed(1);
                if member.kind() != "field_identifier" {
                    return None;
                }
                value = value.member(self.src.text(member));
                return Some(value);
            }
            "init_declarator" => {
                let declaration = ancestors(holder).find(|p| !p.kind().ends_with("_declarator"))?;
                self.declared_type(declaration, holder)?
            }
            "field_declaration" | "optional_parameter_declaration" => {
                let declarator = holder.child_by_field_name("declarator")?;
                self.declared_type(holder, declarator)?
            }
            "compound_literal_expression" => {
                let ty = holder.child_by_field_name("type")?;
                if ty.kind() == "type_descriptor" {
                    let pointers = match ty.child_by_field_name("declarator") {
                        Some(declarator) => pointers_of(declarator)?,
                        None => 0,
                    };
                    (self.type_named(ty.child_by_field_name("type")?)?, pointers)
                } else {
                    (self.type_named(ty)?, 0)
                }
            }
            _ => return None,
        };
        Some(of(self.typed(ty, pointers, one, shared)?))
    }

    /// Keeps the fields of the file's types, and the other names a class has, which hide a base's and
    /// those of the class around ([class.member.lookup], [basic.lookup.unqual]).
    pub fn write_members(
        &self,
        fields: &[FieldRow<'t>],
        hiding: Vec<(usize, String)>,
        facts: &mut HeaderFacts,
    ) {
        for field in fields {
            facts.members.push(CMember {
                of: field.of,
                name: field.name.clone(),
                field: field.is_held.then_some(field.row),
                is: self.declared_type(field.declaration, field.declarator),
                when: conditions(field.declaration, self.opened_by, self.src),
            });
        }
        let own: HashSet<(usize, &str)> = fields.iter().map(|f| (f.of, f.name.as_str())).collect();
        for (of, name) in hiding {
            if !own.contains(&(of, name.as_str())) {
                facts.members.push(CMember {
                    of,
                    name,
                    ..Default::default()
                });
            }
        }
    }
}

/// Where the members of a type's `body` may have ended, when the parser read on: it took the `}` for an
/// error, as after a macro that writes members and has no `;`.
pub(super) fn misread_from(body: Node<'_>) -> Option<usize> {
    if !body.has_error() {
        return None;
    }
    let ends = |error: &Node<'_>| children(*error).iter().any(|c| c.kind() == "}");
    descendants_of_type(body, &["ERROR"])
        .into_iter()
        .filter(ends)
        .map(start)
        .min()
}

/// The names a member `m` of the class `own` may declare by what the parser could not read: each name
/// an error declares, and each in a macro called among the members. A macro such as one that forbids copies says
/// nothing of a base's field, so a name it makes of none written there is not seen.
pub(super) fn unread_names(m: Node<'_>, own: &str, src: &Source16) -> Vec<String> {
    const WORDS: &[&str] = &["identifier", "field_identifier", "type_identifier"];
    let words = |n: Node<'_>| {
        let own = Some(n).filter(|n| WORDS.contains(&n.kind()));
        let all = own.into_iter().chain(descendants_of_type(n, WORDS));
        all.map(|w| src.text(w)).collect::<Vec<_>>()
    };
    if is_macro_call(m, own, src) && !m.is_error() {
        // `M(a) { … }` is code after the macro, which declares no member.
        let parts = named(m).into_iter();
        return parts
            .filter(|n| n.kind() != "compound_statement")
            .flat_map(words)
            .collect();
    }
    if m.kind() == "using_declaration" && names_enumerators(m) {
        return vec![ANY_NAME.to_string()];
    }
    // An error may take in the code of whole functions, which declares no member.
    let is_declarator =
        |n: &Node<'_>| WORDS.contains(&n.kind()) || n.kind().ends_with("_declarator");
    let errors = named(m).into_iter().filter(Node::is_error);
    Some(m)
        .filter(Node::is_error)
        .into_iter()
        .chain(errors)
        .flat_map(named)
        .filter(is_declarator)
        .flat_map(words)
        .collect()
}

/// Whether a macro is called among the members `body` of the class `own` holds, those of a conditional
/// group included.
pub(super) fn calls_macro(body: Node<'_>, own: &str, src: &Source16) -> bool {
    named(body).into_iter().any(|m| {
        if CONDITIONAL_GROUPS.contains(&m.kind()) {
            calls_macro(m, own, src)
        } else {
            is_macro_call(m, own, src)
        }
    })
}

/// Whether what is read as a member of the class `own` is a macro: `M(a, b);`, `M(a)` with no `;` or
/// `M;`. A function states its type, but for a constructor, a destructor and a conversion ([dcl.fct]).
fn is_macro_call(m: Node<'_>, own: &str, src: &Source16) -> bool {
    if m.is_error() {
        return true;
    }
    if !matches!(
        m.kind(),
        "declaration" | "field_declaration" | "function_definition"
    ) {
        return false;
    }
    let declarators = field_children(m, "declarator");
    let Some(ty) = m.child_by_field_name("type") else {
        return declared(declarators.first().copied())
            .is_some_and(|(name, _)| name.kind() == "identifier" && last_part(name, src) != own);
    };
    let is_name = ty.kind() == "type_identifier";
    match declarators[..] {
        [] => is_name,
        [one] => is_name && one.kind() == "parenthesized_declarator",
        _ => false,
    }
}

/// The name a designator gives, `.x` or the older `x:`; None for an element's, `[2]`.
pub(super) fn designated_name(designator: Node<'_>) -> Option<Node<'_>> {
    match designator.kind() {
        "field_identifier" => Some(designator),
        "field_designator" => named(designator)
            .into_iter()
            .find(|c| c.kind() == "field_identifier"),
        _ => None,
    }
}

/// The accesses `node` writes itself, those of what is in it left out: each name, how it is written
/// and whether it is a write. `path` holds the nodes around `node`, outermost first.
pub(super) fn accesses_at<'t>(
    node: Node<'t>,
    path: &[Node<'t>],
    cpp: bool,
    reads_bare: bool,
) -> Vec<(Node<'t>, Written<'t>, bool)> {
    let around = || path.iter().rev().copied();
    let Some(parent) = path.last().copied() else {
        return Vec::new();
    };
    // In C what `p->open(x)` calls is a field. In C++ it is a method's name as a rule: a call through a
    // field is a call alone there.
    if cpp
        && parent.kind() == "call_expression"
        && parent.child_by_field_name("function") == Some(node)
    {
        return Vec::new();
    }
    let expression =
        |name: Node<'t>| vec![(name, Written::Expression(node), is_written(node, around()))];
    match node.kind() {
        "field_expression" => {
            let is_member = |o: Node<'t>| matches!(o.kind(), "." | "->" | ".*");
            if !node.child_by_field_name("operator").is_some_and(is_member) {
                return Vec::new();
            }
            let mut field = node.child_by_field_name("field");
            while let Some(at) = field.filter(|f| f.kind() == "qualified_identifier") {
                field = at.child_by_field_name("name");
            }
            match field.filter(|f| matches!(f.kind(), "field_identifier" | "identifier")) {
                Some(name) => expression(name),
                None => Vec::new(),
            }
        }
        // The name of a member of a class, where it is no name a declaration gives.
        "qualified_identifier" => {
            let holds = matches!(kind_of(Some(parent)), "field_expression")
                && parent.child_by_field_name("field") == Some(node);
            if holds || !is_value(node, parent) {
                return Vec::new();
            }
            let mut last = node;
            while let Some(name) = last
                .child_by_field_name("name")
                .filter(|_| last.kind() == "qualified_identifier")
            {
                last = name;
            }
            let has_scope = node.child_by_field_name("scope").is_some();
            if last.kind() == "identifier" && has_scope {
                expression(last)
            } else {
                Vec::new()
            }
        }
        "identifier" if reads_bare && is_value(node, parent) && !in_condition(path) => {
            expression(node)
        }
        "initializer_pair" => {
            let designators = field_children(node, "designator");
            let last = designators.len().saturating_sub(1);
            designators
                .into_iter()
                .enumerate()
                .filter_map(|(i, d)| {
                    Some((designated_name(d)?, Written::Designator(node, i), i == last))
                })
                .collect()
        }
        "field_initializer" => named(node)
            .into_iter()
            .next()
            .filter(|n| n.kind() == "field_identifier")
            .map(|n| (n, Written::Initializer, true))
            .into_iter()
            .collect(),
        "offsetof_expression" => node
            .child_by_field_name("member")
            .map(|n| (n, Written::Offset, false))
            .into_iter()
            .collect(),
        _ => Vec::new(),
    }
}

/// The operator right in `node` that goes through a pointer to a member ([expr.mptr.oper]). The grammar
/// has `.*`, and takes the `*` of `p->*m`, or the `->*` with what is beside it, for an error.
fn member_pointer_operator(node: Node<'_>) -> Option<&'static str> {
    let operator = node.child_by_field_name("operator");
    if operator.is_some_and(|o| o.kind() == ".*") {
        return Some(".*");
    }
    if !node.has_error() {
        return None;
    }
    let errors = children(node).into_iter().filter(Node::is_error);
    errors.map(children).find_map(|parts| {
        if parts.iter().any(|c| c.kind() == "->*") {
            return Some("->*");
        }
        let is_arrow = operator.is_some_and(|o| o.kind() == "->");
        let is_star = parts.first().is_some_and(|c| c.kind() == "*");
        (is_arrow && is_star).then_some("*")
    })
}

/// Whether `product` is `p->*(m) = v`, which the grammar reads as `p->` with no name times `(m) = v`.
fn is_split_member_pointer(product: Node<'_>) -> bool {
    product.kind() == "binary_expression"
        && product
            .child_by_field_name("left")
            .filter(|left| left.kind() == "field_expression")
            .and_then(|left| left.child_by_field_name("field"))
            .is_some_and(|field| field.is_missing())
}

/// Whether the node `path` leads to is in the condition of an `#if`, which the preprocessor reads.
fn in_condition(path: &[Node<'_>]) -> bool {
    let mut child: Option<Node<'_>> = None;
    for at in path.iter().rev() {
        if CONDITIONAL_GROUPS.contains(&at.kind()) {
            return child.is_none() || at.child_by_field_name("condition") == child;
        }
        if at.kind().ends_with("statement") {
            return false;
        }
        child = Some(*at);
    }
    false
}
