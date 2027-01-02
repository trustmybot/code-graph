//! The name a declarator of C or C++ gives its node (C11 6.7.6; [dcl.decl]), and none where the text proves
//! the parser's name false.
//!
//! The grammar expands no macro, so a macro in a declaration is a word too many: the parser skips words as an
//! error, or makes up a token nobody wrote. The name is the one its tree gives, but for a function after a `::`
//! nobody wrote: `EXPORT ns::T f()` is read as `ns::T::f`, and the name is what follows. Where the declaration
//! is broken, its text is read around that name, and the name is false where no declaration can have it there:
//! - **A keyword** is no name (C11 6.4.1; [lex.key]), with or without an error.
//! - **What stands before it** starts no declarator: a `.`, a `=`, an access specifier, or the `(` of the
//!   parameters it is one of.
//! - **What follows it** continues no declarator: a `*`, a `::`, a keyword, the head of a function with its
//!   parameters, or the end of the class.
//!
//! A word more, as in `T m MACRO;` and `MACRO T m;`, proves nothing, so the parser's name stays. What proves
//! a word to be a macro is in [`proofs`](super::proofs), and it is blanked before the file is parsed again.
use tree_sitter::Node;

use super::family::{NAME_TYPES, WRAPPERS, parts_of};
use super::head_macros::AFTER_PARAMETERS;
use super::parse::{kind_of, matching_braces};
use super::tokens::{Tokens, is, is_builtin_type, is_keyword, is_word};
use crate::cpp::CLASS_KEYS;
use crate::tree16::{Source16, ancestors, children, end, named, start};

/// The wrappers that leave a declarator's type as it is: parentheses (C11 6.7.6 p6), an attribute and an initializer.
const TRANSPARENT_WRAPPERS: &[&str] = &[
    "parenthesized_declarator",
    "attributed_declarator",
    "init_declarator",
];

/// A pointer after a qualified name, `*f` of `T::*f`.
const MEMBER_POINTER: &str = "pointer_type_declarator";

/// What the declarator `declarator` of the declaration `holder` declares: its name, and whether it is a
/// function's.
pub(super) fn told<'t>(
    holder: Node<'t>,
    declarator: Node<'t>,
    cpp: bool,
    src: &Source16,
) -> Option<(Node<'t>, bool)> {
    told_by_place(holder, declarator, cpp, src).filter(|(name, _)| {
        let parts = parts_of(*name, src).0;
        !parts.iter().any(|part| {
            let units: Vec<u16> = part.encode_utf16().collect();
            is_keyword(&units, cpp)
        })
    })
}

/// [`told`], without asking whether the name is a keyword.
pub(super) fn told_by_place<'t>(
    holder: Node<'t>,
    declarator: Node<'t>,
    cpp: bool,
    src: &Source16,
) -> Option<(Node<'t>, bool)> {
    let (name, is_function) = walk(declarator)?;
    let is_told = !holder.has_error() || {
        let before = Before::of(holder, name, src);
        // A structure of C holds no function, so that the parentheses in it are a macro's.
        !cpp && holder.kind() == "field_declaration" && before.is_in_call()
            || before.may_declare(holder, is_function)
                && may_follow(name, holder, is_function, &before, src)
    };
    is_told.then_some((name, is_function))
}

/// The declarator or the name right in a declarator.
fn inner(declarator: Node<'_>) -> Option<Node<'_>> {
    declarator.child_by_field_name("declarator").or_else(|| {
        named(declarator)
            .into_iter()
            .find(|c| WRAPPERS.contains(&c.kind()) || NAME_TYPES.contains(&c.kind()))
    })
}

/// The name a declarator holds, after the last `::` the parser made up, and whether it is a function's.
fn walk(declarator: Node<'_>) -> Option<(Node<'_>, bool)> {
    let mut near = "";
    let mut at = declarator;
    // Whether the name follows a `::` the parser made up.
    let mut is_joined = false;
    loop {
        let kind = at.kind();
        if at.is_missing() {
            return None;
        }
        if kind == "qualified_identifier"
            && let Some(after) = after_made_up_scope(at)
        {
            is_joined = true;
            at = after;
            continue;
        }
        if NAME_TYPES.contains(&kind) || is_joined && kind == "type_identifier" {
            let is_function = kind == "operator_cast" || near == "function_declarator";
            return Some((at, is_function));
        }
        if !WRAPPERS.contains(&kind) && !(is_joined && kind == MEMBER_POINTER) {
            return None;
        }
        if !TRANSPARENT_WRAPPERS.contains(&kind) {
            near = kind;
        }
        at = inner(at).or_else(|| {
            let is_name = |c: &Node<'_>| is_joined && c.kind() == "type_identifier";
            named(at).into_iter().find(is_name)
        })?;
    }
}

/// What follows the last `::` nobody wrote in a qualified name.
fn after_made_up_scope(name: Node<'_>) -> Option<Node<'_>> {
    let mut found = None;
    let mut at = Some(name);
    while let Some(part) = at.filter(|n| n.kind() == "qualified_identifier") {
        let next = part.child_by_field_name("name");
        let is_made_up = |c: &Node<'_>| c.kind() == "::" && c.is_missing();
        if children(part).iter().any(is_made_up) {
            found = next;
        }
        at = next;
    }
    found
}

/// The name with what stands before a `::` the parser made up, `T::f` for the `T f` of a function, where the
/// parser lost the class `T` around it: the text has the function in the body of that class, so it is its member.
pub(super) fn in_lost_class<'t>(name: Node<'t>, src: &Source16) -> Option<Node<'t>> {
    let whole = name.parent().filter(|parent| {
        parent.kind() == "qualified_identifier"
            && after_made_up_scope(*parent) == Some(name)
            && kind_of(parent.parent()) != "qualified_identifier"
    })?;
    if ancestors(whole).any(|around| CLASS_KEYS.contains(&around.kind())) {
        return None;
    }
    let scope = whole.child_by_field_name("scope")?;
    let class = src.slice(start(scope), end(scope));
    let braces = matching_braces(&src.units);
    let mut head: Vec<&[u16]> = Vec::new();
    let mut is_in_bases = false;
    let all = Tokens::outside_directives(&src.units, 0);
    for (from, _, token) in all.take_while(|(from, _, _)| *from < start(name)) {
        let holds = braces.get(&from).is_some_and(|to| *to > start(name));
        let is_class = head.iter().any(|t| is(t, "class") || is(t, "struct"));
        if holds && is_class && head.contains(&class) {
            return Some(whole);
        }
        if [";", "{", "}"].iter().any(|mark| is(token, mark)) {
            head.clear();
            is_in_bases = false;
        } else {
            is_in_bases |= is(token, ":");
            if !is_in_bases {
                head.push(token);
            }
        }
    }
    None
}

/// The declaration's text before a name, from where the last one ended: its tokens, with `)` or `}` for each
/// group.
struct Before<'s> {
    tokens: Vec<&'s [u16]>,
    /// Whether the name is in parentheses the declaration opens before it.
    in_parentheses: bool,
}

impl<'s> Before<'s> {
    fn of(holder: Node<'_>, name: Node<'_>, src: &'s Source16) -> Self {
        let mut tokens: Vec<&[u16]> = Vec::new();
        let mut open: Vec<usize> = Vec::new();
        let all = Tokens::outside_directives(&src.units, start(holder));
        for (_, _, token) in all.take_while(|(from, _, _)| *from < start(name)) {
            let brace = open.iter().rposition(|at| is(tokens[*at], "{"));
            // Where the declaration around this token starts: the file's text, or a body's.
            let own = brace.map_or(0, |at| open[at] + 1);
            let in_group = open.len() > brace.map_or(0, |at| at + 1);
            if is(token, "(") || is(token, "{") {
                open.push(tokens.len());
            } else if is(token, ")") && in_group {
                tokens.truncate(open.pop().unwrap_or(own));
            } else if is(token, "}")
                && let Some(at) = brace
            {
                tokens.truncate(open[at]);
                open.truncate(at);
            } else if is(token, ")")
                || is(token, "}")
                || is(token, ";") && !in_group
                || is(token, ":") && tokens.len() == own + 1
            {
                // The end of another declaration, or an access specifier.
                tokens.truncate(own);
                open.truncate(brace.map_or(0, |at| at + 1));
                continue;
            }
            tokens.push(token);
        }
        // The body of a function or a class the parser skipped to get here.
        if let Some(brace) = open.iter().rposition(|at| is(tokens[*at], "{")) {
            tokens.drain(..=open[brace]);
            open.drain(..=brace);
        }
        Self {
            tokens,
            in_parentheses: !open.is_empty(),
        }
    }

    /// Whether the name is the first argument of a macro, `M(T m)`: a word before the `(` that has no type.
    fn is_in_call(&self) -> bool {
        matches!(&self.tokens[..], [name, open, rest @ ..]
            if is_word(name) && is(open, "(") && !rest.iter().any(|token| is(token, "(")))
    }

    fn has(&self, text: &str) -> bool {
        self.tokens.iter().any(|token| is(token, text))
    }

    /// Whether a name of `holder` may stand right after these tokens.
    fn may_declare(&self, holder: Node<'_>, is_function: bool) -> bool {
        let Some(last) = self.tokens.last() else {
            // Only a constructor, a destructor or a conversion has no type.
            return is_function;
        };
        let last_is = |marks: &[&str]| marks.iter().any(|mark| is(last, mark));
        if self.has("typedef") && holder.kind() != "type_definition" {
            return false;
        }
        if is_word(last) {
            const NO_TYPES: &[&str] = &[
                "case",
                "delete",
                "else",
                "goto",
                "namespace",
                "new",
                "operator",
                "private",
                "protected",
                "public",
                "return",
                "throw",
            ];
            return !last_is(NO_TYPES);
        }
        if is_function {
            // What follows a `,` or a `:` in a function's head is a member of its initializer list.
            return last_is(&["*", "&", ">", ")", "}", "]", "^"]) && !self.ends_in_arrow()
                || self.in_parentheses && last_is(&["("]);
        }
        let is_mark = last_is(&["*", "&", ">", ")", "}", "]", "^", ",", "("]);
        is_mark && !self.ends_in_arrow() && !self.ends_in_function()
    }

    /// Whether the last tokens are the head of a function whole, `T f() const`, so that its body follows.
    fn ends_in_head(&self) -> bool {
        let is_after = |token: &&&[u16]| AFTER_PARAMETERS.iter().any(|word| is(token, word));
        let after = self.tokens.iter().rev().take_while(is_after).count();
        let head = &self.tokens[..self.tokens.len() - after];
        matches!(head, [.., ty, name, group]
            if is(group, ")") && is_word(name) && !is_keyword(name, true) && (is_word(ty) || is(ty, ">")))
    }

    /// Whether the last mark is a `->`.
    fn ends_in_arrow(&self) -> bool {
        matches!(&self.tokens[..], [.., dash, mark] if is(dash, "-") && is(mark, ">"))
    }

    /// Whether the last tokens are a function with its parameters, `int *f()`: a type, a name and a group.
    fn ends_in_function(&self) -> bool {
        matches!(&self.tokens[..], [.., ty, name, group]
            if is(group, ")") && is_word(name) && !is_keyword(name, true)
                && (["*", "&", ">"].iter().any(|mark| is(ty, mark)) || is_builtin_type(ty)))
    }
}

/// Whether what follows `name` may follow the name of a declarator of `holder`.
fn may_follow(
    name: Node<'_>,
    holder: Node<'_>,
    is_function: bool,
    before: &Before<'_>,
    src: &Source16,
) -> bool {
    let mut tokens = Tokens::outside_directives(&src.units, end(name))
        .map(|(_, _, token)| token)
        .peekable();
    let has_body = holder.kind() == "function_definition";
    if is_function {
        // `a(true)` is the call of a macro or the initializer of a member: a parameter starts with its type.
        let is_open = tokens.next().is_some_and(|token| is(token, "("));
        let first = tokens.next().unwrap_or_default();
        let is_value = ["true", "false", "nullptr", "this"]
            .iter()
            .any(|value| is(first, value));
        let is_literal = first
            .first()
            .is_some_and(|u| b"\"'".iter().any(|q| *u == u16::from(*q)))
            || first.first().is_some_and(|u| (0x30..0x3A).contains(u));
        // A `;` right after the parameters ends the declaration, so that the body is another's.
        let is_ended = has_body && is_open && ends_after_group(first, tokens);
        return !is_open || !is_value && !is_literal && !is_ended;
    }
    // A class or a namespace is no function.
    let keys = ["class", "struct", "union", "enum", "namespace"];
    let is_pointer = before.has("*");
    let is_class = !is_pointer && keys.iter().any(|key| before.has(key));
    if has_body && (is_class || before.ends_in_head()) {
        return false;
    }
    if tokens.next_if(|token| is(token, "(")).is_some() {
        // `T m(1);` gives its value, and `T f(int);` is a function.
        return !has_body && !group_declares(&mut tokens);
    }
    // Words and calls more, `T m A B(x);`, may be macros.
    let mut has_more = false;
    let mut has_parameters = false;
    while let Some(word) = tokens.next_if(|token| is_word(token)) {
        if is_keyword(word, true) {
            return false;
        }
        has_more = true;
        if tokens.peek().is_some_and(|token| is(token, "(")) {
            tokens.next();
            has_parameters = group_declares(&mut tokens);
        }
    }
    let Some(mark) = tokens.next() else {
        return false;
    };
    if before.in_parentheses {
        // `(*name)(int)`, and no parameter of a function.
        // A macro's call may be the head of a function, `M(name) {`.
        let next = tokens.next().unwrap_or_default();
        let may_be_next = |mark: &&str| is(next, mark) && (has_body || *mark != "{");
        return is(mark, "[")
            || is(mark, "(")
            || is(mark, ")") && ["(", "[", "{"].iter().any(may_be_next);
    }
    if is(mark, "{") {
        return !has_parameters;
    }
    if is(mark, "[") {
        return !has_more;
    }
    let is_end = [";", "=", ",", ":"].iter().any(|end| is(mark, end));
    is_end && !(has_body && is(mark, ":")) && (is(mark, ";") || !leaves_parentheses(tokens))
}

/// Whether a `;` follows the `)` of a group whose first token after the `(` is `first`.
fn ends_after_group<'s>(first: &'s [u16], rest: impl Iterator<Item = &'s [u16]>) -> bool {
    let mut depth = 1;
    let mut tokens = std::iter::once(first).chain(rest);
    for token in tokens.by_ref() {
        depth += i32::from(is(token, "(")) - i32::from(is(token, ")"));
        if depth == 0 {
            break;
        }
    }
    tokens.next().is_some_and(|token| is(token, ";"))
}

/// Reads a group in parentheses after its `(`, and tells whether it is the parameters of a function: nothing, or a type
/// with its name, which stand beside each other in no expression.
fn group_declares<'s>(tokens: &mut impl Iterator<Item = &'s [u16]>) -> bool {
    let mut depth = 1;
    let mut declares = false;
    let mut count = 0;
    let mut before: &[u16] = &[];
    for token in tokens {
        depth += i32::from(is(token, "(")) - i32::from(is(token, ")"));
        if depth == 0 {
            break;
        }
        count += 1;
        declares |= is_builtin_type(token) || is_word(before) && is_word(token);
        before = token;
    }
    declares || count == 0
}

/// Whether a `)` nobody opened comes before the end of the declaration: what was read is a parameter.
fn leaves_parentheses<'s>(tokens: impl Iterator<Item = &'s [u16]>) -> bool {
    let mut depth = 0;
    for token in tokens {
        if is(token, "(") || is(token, "{") {
            depth += 1;
        } else if is(token, ")") || is(token, "}") {
            depth -= 1;
        }
        if depth < 0 {
            return is(token, ")");
        }
        if depth == 0 && is(token, ";") {
            return false;
        }
    }
    false
}
