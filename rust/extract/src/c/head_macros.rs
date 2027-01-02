//! The macros that stand alone in C and C++ code the grammar cannot read for them: in a head, with no
//! arguments, and among the declarations of a namespace or a class, with no `;`. They are found to be blanked
//! before the file is parsed again. No macro's name says it is one: a keyword after it does, or the place it
//! stands in.
use tree_sitter::Node;

use super::parse::{Blank, kind_of};
use super::proofs::{Doubt, TypeBefore, scope_of};
use super::tokens::{Token, Tokens, is, is_builtin_type, is_keyword, is_word};
use crate::cpp::CLASS_KEYS;
use crate::tree16::{COMMENT_TYPES, Source16, children, descendants_of_type, end, start};

/// The keywords that start a declaration no word but a specifier may stand before (C11 6.7; [dcl.pre], [namespace.def],
/// [temp.pre], [class.pre], [dcl.enum]).
const C_STARTERS: &[&str] = &["struct", "union", "enum", "typedef"];
const CPP_STARTERS: &[&str] = &["namespace", "class", "template", "using"];

/// The nodes a declaration is read as.
const DECLARATIONS: &[&str] = &["function_definition", "declaration", "field_declaration"];

/// The spans of the macros alone in the head of `node`, and the names of a class's head where more than one
/// stands, to be told apart by what the file proves of them.
pub(super) fn macros_in_head<'s>(
    node: Node<'_>,
    src: &'s Source16,
    cpp: bool,
    doubts: &mut Vec<Doubt<'s>>,
) -> Vec<Blank> {
    if CLASS_KEYS.contains(&node.kind()) && !DECLARATIONS.contains(&kind_of(node.parent())) {
        doubts.extend(class_head(node, node, src));
        return Vec::new();
    }
    if !DECLARATIONS.contains(&node.kind()) {
        return Vec::new();
    }
    let Some(ty) = node.child_by_field_name("type") else {
        return Vec::new();
    };
    let mut blanks = match ty.kind() {
        "type_identifier" if node.has_error() => before_keyword(node, ty, src, cpp),
        "class_specifier" | "struct_specifier" | "union_specifier" => {
            doubts.extend(class_head(node, ty, src));
            return Vec::new();
        }
        _ => Vec::new(),
    };
    if blanks.is_empty() && cpp && ty.kind() == "type_identifier" {
        blanks = before_constructor(ty, src);
    }
    if blanks.is_empty() && node.kind() == "function_definition" && node.has_error() {
        blanks = before_body(node);
    }
    blanks
}

/// The words from `ty` on before a keyword that starts a declaration, `NS_BEGIN namespace a {`, before
/// a destructor or a conversion, which have no type ([class.dtor], [class.conv.fct]), `INLINE ~T() {}`, or before a built-in type the parser takes for
/// the scope of the name, `EXPORT void T::f() {}`.
fn before_keyword(node: Node<'_>, ty: Node<'_>, src: &Source16, cpp: bool) -> Vec<Blank> {
    let declarator = node.child_by_field_name("declarator");
    let name = declarator.and_then(|d| d.child_by_field_name("declarator"));
    let scope = name.and_then(|name| name.child_by_field_name("scope"));
    let is_operator_lost =
        cpp && descendants_of_type(node, &["operator_cast", "operator_name"]).is_empty();
    let mut words = Vec::new();
    let mut tokens = Tokens::new(&src.units, start(ty)).peekable();
    while let Some((from, to, token)) = tokens.next() {
        let is_start = |token: &[u16]| {
            C_STARTERS.iter().any(|k| is(token, k))
                || cpp && CPP_STARTERS.iter().any(|k| is(token, k))
        };
        let next = tokens.peek().map_or(&[][..], |(_, _, next)| *next);
        let starts = is_start(token)
            || cpp && is(token, "inline") && is(next, "namespace")
            || cpp && is(token, "extern") && next.first() == Some(&u16::from(b'"'))
            || cpp && is(token, "~") && is_word(next)
            || is_operator_lost && is(token, "operator") && is_word(next) && !is_allocation(next)
            || is_builtin_type(token) && scope.is_some_and(|scope| start(scope) == from);
        if starts {
            return words;
        }
        if !is_word(token) || is_keyword(token, cpp) {
            break;
        }
        words.push((from, to));
    }
    Vec::new()
}

/// Whether `operator` and `word` name a function with a type of its own, `void *operator new(size_t n)`, and no
/// conversion, `operator T()`.
fn is_allocation(word: &[u16]) -> bool {
    ["new", "delete", "co_await"].iter().any(|k| is(word, k))
}

/// The words from `ty` on before a constructor, `INLINE N(int a) : a_(a) {}`: one with an initializer list, which
/// no other function has ([class.base.init]), and a constructor has no type ([class.ctor]).
fn before_constructor(ty: Node<'_>, src: &Source16) -> Vec<Blank> {
    let mut words = Vec::new();
    let mut tokens = Tokens::new(&src.units, start(ty));
    let has_parameters = loop {
        let Some((from, to, token)) = tokens.next() else {
            break false;
        };
        if is(token, "(") {
            break true;
        }
        let is_specifier = ["constexpr", "explicit", "inline"]
            .iter()
            .any(|k| is(token, k));
        if is_word(token) && !is_keyword(token, true) {
            words.push((from, to));
        } else if !is_specifier {
            break false;
        }
    };
    words.pop();
    if !has_parameters || words.is_empty() {
        return Vec::new();
    }
    // What stands between the parameters and the list: an exception specification and its parentheses.
    let mut depth = 1;
    for (_, _, token) in tokens {
        if is(token, "(") {
            depth += 1;
        } else if is(token, ")") {
            depth -= 1;
        } else if is(token, "{") || is(token, ";") {
            break;
        } else if depth == 0 && is(token, ":") {
            return words;
        } else if depth == 0 && !is(token, "noexcept") && !is(token, "throw") {
            break;
        }
    }
    Vec::new()
}

/// The names of a class's head with a word too many, as it names one class ([class.pre]):
/// `class EXPORT N : public B {` and `class N FINAL : public B {`. The class may be the one its body declares
/// a constructor or a destructor of.
fn class_head<'s>(node: Node<'_>, class: Node<'_>, src: &'s Source16) -> Option<Doubt<'s>> {
    let name = class.child_by_field_name("name")?;
    let has_body = class.child_by_field_name("body").is_some();
    // With a body, the parser may have skipped a name before the one it took.
    let skipped = children(class)
        .into_iter()
        .find(|c| c.is_error() && start(*c) < start(name));
    if has_body && skipped.is_none() {
        return None;
    }
    let mut tokens = Tokens::new(&src.units, start(skipped.unwrap_or(name))).peekable();
    // Each name of the head: where it is, and its last word.
    let mut names: Vec<(Blank, &[u16])> = Vec::new();
    let mut is_scope = false;
    let mut has_bases = false;
    // The class's own brace is left for the search of its constructors.
    while let Some((from, to, token)) = tokens.next_if(|(_, _, token)| !is(token, "{")) {
        if is(token, "::") {
            is_scope = true;
        } else if is_word(token) && !is_keyword(token, true) {
            match names.last_mut().filter(|_| is_scope) {
                Some(last) => *last = ((last.0.0, to), token),
                None => names.push(((from, to), token)),
            }
            is_scope = false;
        } else if is(token, "<") {
            let close = arguments_end(&mut tokens)?;
            names.last_mut()?.0.1 = close;
        } else {
            has_bases = is(token, ":");
            if !has_bases {
                return None;
            }
            break;
        }
    }
    if names.last().is_some_and(|(_, last)| is(last, "final")) {
        names.pop();
    }
    // `struct S s { 1 };` defines an object, and a width follows no class.
    let is_class = if has_bases {
        node.has_error() || node.parent().is_some_and(|around| around.is_error())
    } else {
        has_body || node.kind() == "function_definition"
    };
    if names.len() < 2 || !is_class {
        return None;
    }
    let body = tokens.skip_while(|(_, _, token)| !is(token, "{") && !is(token, ";"));
    // Where the grammar reads `class M N {` as a function `N` of the type `class M`, the class is the last name.
    let declarator = node.child_by_field_name("declarator");
    let is_read_last = node.kind() == "function_definition"
        && declarator.is_some_and(|d| matches!(d.kind(), "identifier" | "field_identifier"));
    Some(Doubt {
        at: start(node),
        scope: scope_of(node),
        declared: constructed(body.map(|(_, _, token)| token), &names),
        read: is_read_last.then(|| names.len() - 1),
        words: names,
        before: Vec::new(),
        ty: TypeBefore::Class,
    })
}

/// Where the template arguments end whose `<` was read.
fn arguments_end<'s>(tokens: &mut impl Iterator<Item = Token<'s>>) -> Option<usize> {
    let mut depth = 1;
    for (_, to, token) in tokens {
        if is(token, "<") {
            depth += 1;
        } else if is(token, ">") {
            depth -= 1;
        } else if is(token, "{") || is(token, ";") {
            return None;
        }
        if depth == 0 {
            return Some(to);
        }
    }
    None
}

/// Which of `names` the class whose body `tokens` start at declares a constructor or a destructor of.
fn constructed<'s>(
    tokens: impl Iterator<Item = &'s [u16]>,
    names: &[(Blank, &[u16])],
) -> Option<usize> {
    let mut depth = 0;
    let mut before: &[u16] = &[];
    for token in tokens {
        if is(token, "{") {
            depth += 1;
        } else if is(token, "}") {
            depth -= 1;
        } else if depth == 1 && is(token, "(") {
            let own = names.iter().position(|(_, name)| *name == before);
            if own.is_some() {
                return own;
            }
        }
        if depth == 0 {
            return None;
        }
        before = token;
    }
    None
}

/// The words between a function's declarator and its body, `int f() const BOUND {`, where the grammar takes
/// the last for the name: nothing but a keyword may stand there ([dcl.fct.def.general]).
fn before_body(function: Node<'_>) -> Vec<Blank> {
    let mut around = function;
    loop {
        let Some(at) = around.child_by_field_name("declarator").or_else(|| {
            let is_inner = |c: &Node<'_>| c.kind().ends_with("identifier");
            children(around).into_iter().find(is_inner)
        }) else {
            return Vec::new();
        };
        match at.kind() {
            "pointer_declarator" | "reference_declarator" => around = at,
            "identifier" | "field_identifier" => {
                let mut before = children(around);
                before.retain(|c| start(*c) < start(at) && !COMMENT_TYPES.contains(&c.kind()));
                let Some(error) = before.pop().filter(Node::is_error) else {
                    return Vec::new();
                };
                let parts = children(error);
                let place = parts
                    .iter()
                    .rposition(|p| p.kind() == "function_declarator");
                let Some(after) = place.map(|p| &parts[p + 1..]) else {
                    return Vec::new();
                };
                let is_plain = |part: &Node<'_>| part.kind().ends_with("identifier");
                if !after.iter().all(is_plain) {
                    return Vec::new();
                }
                let words = after.iter().copied().chain([at]);
                return words.map(|word| (start(word), end(word))).collect();
            }
            _ => return Vec::new(),
        }
    }
}

/// The macros alone among the declarations of a namespace or a class, beside what the parser skipped: a call
/// with no `;`, `M(NE, !=)`, a word before a declaration's first keyword or an explicit instantiation's type,
/// and the words before the `}`. A declaration there ends with a `;` or a body ([dcl.pre], [class.mem]), and a macro
/// before a `}` may take it for its own, so that the scope never ends.
pub(super) fn macros_among_declarations(root: Node<'_>, src: &Source16) -> Vec<Blank> {
    let (skipped, made_up) = errors_of(root);
    if skipped.is_empty() && made_up.is_empty() {
        return Vec::new();
    }
    let all: Vec<_> = Tokens::outside_directives(&src.units, 0).collect();
    let token = |at: usize| all.get(at).map_or(&[][..], |(_, _, token)| *token);
    let mut blanks = Vec::new();
    // For each `{` open around a token, whether declarations stand in it, and the tokens of its head.
    let mut around: Vec<(bool, &[Token<'_>])> = Vec::new();
    let mut head = 0;
    let mut i = 0;
    let is_beside = |from: usize, to: usize| {
        skipped
            .iter()
            .any(|(start, end)| *start < to && from < *end)
    };
    // `A B }` is a declaration to the parser, `B` of the type `A`, whose `;` it makes up.
    let is_made_up_in = |from: usize, to: usize| made_up.iter().any(|at| (from..=to).contains(at));
    while let Some((from, _, word)) = all.get(i).copied() {
        if i == head
            && around.iter().all(|(holds, _)| *holds)
            && let Some((from, to)) = instantiation_macro(&all, i)
            && is_beside(from, to)
        {
            blanks.push((from, to));
        }
        if is(word, "{") {
            around.push((holds_declarations(&all[head..i]), &all[head..i]));
            head = i + 1;
        } else if is(word, "}") {
            around.pop();
            head = i + 1;
        } else if is(word, ";") || is(word, ":") && i == head + 1 && is_access(token(head)) {
            head = i + 1;
        } else if i == head
            && around.iter().all(|(holds, _)| *holds)
            && is_word(word)
            && !is_keyword(word, true)
        {
            let class = around.last().map_or(&[][..], |(_, head)| *head);
            let before_another = words_before_keyword(&all, i);
            let last = if before_another.is_some() {
                before_another
            } else if !around.is_empty()
                && let Some(last) = words_before(&all, i, |next| is(next, "}"))
            {
                Some(last)
            } else {
                group_end(&all, i + 1).filter(|close| starts_another(&all, close + 1, class))
            };
            if let Some(last) = last {
                let to = all[last].1;
                let beside = all.get(last + 1).map_or(to, |(_, next, _)| *next);
                let is_last = is(token(last + 1), "}");
                if is_beside(from, beside) || is_last && is_made_up_in(from, to) {
                    blanks.push((from, to));
                }
                i = last;
                head = last + 1;
            }
        }
        i += 1;
    }
    blanks
}

/// The word before the type of an explicit instantiation, `extern template EXPORT void f(int);`: a name before
/// a keyword that is no part of a type's end ([temp.explicit], [dcl.type.general]).
fn instantiation_macro(tokens: &[Token<'_>], at: usize) -> Option<Blank> {
    let at = at + usize::from(is(tokens.get(at)?.2, "extern"));
    let [(_, _, first), (from, to, word), (_, _, next)] = tokens.get(at..at + 3)? else {
        return None;
    };
    let ends_type = ["const", "volatile", "operator"]
        .iter()
        .any(|k| is(next, k));
    let is_before_type = is_keyword(next, true) && !ends_type;
    (is(first, "template") && is_word(word) && !is_keyword(word, true) && is_before_type)
        .then_some((*from, *to))
}

/// The last of the words from `at` on, when a keyword that starts a declaration follows them.
fn words_before_keyword(tokens: &[Token<'_>], at: usize) -> Option<usize> {
    words_before(tokens, at, |next| {
        CPP_STARTERS.iter().any(|keyword| is(next, keyword))
    })
}

/// The last of the words from `at` on that are no keywords, when `is_end` holds for the token after them.
fn words_before(tokens: &[Token<'_>], at: usize, is_end: impl Fn(&[u16]) -> bool) -> Option<usize> {
    let words = tokens[at..]
        .iter()
        .take_while(|(_, _, token)| is_word(token) && !is_keyword(token, true))
        .count();
    let (_, _, next) = tokens.get(at + words)?;
    (words > 0 && is_end(next)).then(|| at + words - 1)
}

/// Whether `word` is an access specifier ([class.access.spec]).
fn is_access(word: &[u16]) -> bool {
    ["public", "protected", "private"]
        .iter()
        .any(|access| is(word, access))
}

/// Whether the `{` after `head` opens a namespace, a linkage specification or a class, and no function's body:
/// no parameters end the head.
fn holds_declarations(head: &[Token<'_>]) -> bool {
    let mut is_scope = false;
    let mut depth = 0;
    let mut after_group = false;
    for (at, (_, _, token)) in head.iter().enumerate() {
        if is(token, "<") || is(token, "(") {
            depth += 1;
        } else if is(token, ">") || is(token, ")") {
            depth -= 1;
            after_group |= depth == 0 && is(token, ")");
        } else if depth == 0 {
            if is(token, "enum") || is(token, "=") {
                return false;
            }
            is_scope |= ["namespace", "class", "struct", "union"]
                .iter()
                .any(|key| is(token, key))
                || at + 2 == head.len()
                    && is(token, "extern")
                    && head[at + 1].2.first() == Some(&u16::from(b'"'));
            if is_word(token) && !AFTER_PARAMETERS.iter().any(|word| is(token, word)) {
                after_group = false;
            }
        }
    }
    is_scope && !after_group
}

/// Whether the token `at`, after a macro's call, starts a declaration of its own. A name that is declared right
/// there, `M(T) f(int);` and `M(T) x;`, has the macro for its type.
/// `class` is the head of the class around it: its constructor has its name ([class.ctor]), and may have an
/// initializer list, where any other name is an annotation of the constructor before it, `C(int a) M(a) : a_(a) {}`.
fn starts_another(tokens: &[Token<'_>], at: usize, class: &[Token<'_>]) -> bool {
    let token = |at: usize| tokens.get(at).map(|(_, _, token)| *token);
    let is_in_declarator =
        |word: &[u16]| is(word, "operator") || AFTER_PARAMETERS.iter().any(|k| is(word, k));
    let goes_on = |word: &[u16]| is_word(word) && !is_in_declarator(word);
    let Some(first) = token(at) else { return true };
    if !goes_on(first) {
        return is(first, "}");
    }
    if is_keyword(first, true) {
        return true;
    }
    let Some(second) = token(at + 1) else {
        return true;
    };
    if !is(second, "(") {
        return goes_on(second) || ["::", "<", "*", "&"].iter().any(|mark| is(second, mark));
    }
    let is_class = class.iter().any(|(_, _, word)| *word == first);
    // Another macro's call, a function's parameters, or a constructor's, which an initializer list follows.
    group_end(tokens, at + 1).is_some_and(|close| {
        token(close + 1)
            .is_none_or(|next| goes_on(next) || is(next, "}") || is(next, ":") && is_class)
    })
}

/// The words that may follow a function's parameters ([dcl.fct], [dcl.fct.def.general]).
pub(super) const AFTER_PARAMETERS: &[&str] = &[
    "const", "final", "noexcept", "override", "requires", "throw", "try", "volatile",
];

/// Where the group in parentheses that starts at the token `open` ends.
fn group_end(tokens: &[Token<'_>], open: usize) -> Option<usize> {
    let mut depth = 0;
    for (at, (_, _, token)) in tokens.iter().enumerate().skip(open) {
        if is(token, "(") {
            depth += 1;
        } else if is(token, ")") {
            depth -= 1;
        } else if depth == 0 || is(token, "{") || is(token, ";") {
            return None;
        }
        if depth == 0 {
            return Some(at);
        }
    }
    None
}

/// The spans the parser skipped in the tree of `root`, each outside the others, and the places where it made up
/// a token.
fn errors_of(root: Node<'_>) -> (Vec<Blank>, Vec<usize>) {
    let mut out = Vec::new();
    let mut made_up = Vec::new();
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        if n.is_missing() {
            made_up.push(start(n));
        } else if n.is_error() {
            out.push((start(n), end(n)));
        } else if n.has_error() {
            stack.extend(children(n));
        }
    }
    (out, made_up)
}
