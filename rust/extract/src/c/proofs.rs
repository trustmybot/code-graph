//! What proves which word of a declaration is its name, where a macro and a name look alike: `T m MACRO;` and
//! `MACRO T m;`, `class N MACRO : B {` and `class MACRO N : B {`. The words that are then macros are blanked
//! before the file is parsed again; with no proof nothing is, and the name stays the grammar's.
//!
//! The proofs are the file's own text, the surest first, and never how a word is spelled:
//! 1. the class declares a constructor or a destructor of the name ([class.ctor], [class.dtor]);
//! 2. a `#define` of a word with no parameters makes it a macro (C11 6.10.3);
//! 3. a word two declarations of one scope share is the name of neither: a class holds no two fields and a
//!    namespace no two classes of one name ([class.mem], [basic.scope.declarative]);
//! 4. a built-in type: a word before it is a macro. Of two words after it nothing tells which is the name, as
//!    `int FAR total;` and `int total LOCKED;` are written the same way;
//! 5. a use of a word as a type elsewhere in the file: a class is that word, and in `M T m;` the macro is the
//!    word before it. `T m M;` stays as it is, as `T M m;` is written the same way.
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use super::parse::{Blank, OUTSIDE_CLASSES, end_of_logical_line, kind_of};
use super::tokens::{Tokens, is, is_builtin_type, is_keyword, is_word};
use crate::tree16::{Source16, children, end, start};

/// What stands before the words of a declaration that may be its name.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum TypeBefore {
    /// The key of a class: each word may be the class.
    Class,
    /// A type, `int`, `T *` or `struct S`.
    Whole,
    /// None: the type is one of the words.
    None,
}

/// A declaration with more words than a type and a name need.
pub(super) struct Doubt<'s> {
    pub at: usize,
    /// The node around it, when the parser read that whole.
    pub scope: Option<usize>,
    pub words: Vec<(Blank, &'s [u16])>,
    /// The words before a built-in type, which are no types and no names: `M int a;`.
    pub before: Vec<Blank>,
    pub ty: TypeBefore,
    /// The word a constructor or a destructor proves the class to be.
    pub declared: Option<usize>,
    /// The word the grammar reads as the class, where it reads the class as a function: a wrong scope for its members
    /// either way, until the other words are blanked.
    pub read: Option<usize>,
}

/// The place of the node around a declaration, which tells one scope from another, and one group of a
/// conditional from the next.
pub(super) fn scope_of(node: Node<'_>) -> Option<usize> {
    node.parent().filter(|p| !p.is_error()).map(|p| p.id())
}

/// The words of a field or a variable, outside every function, with a word too many before its `;`.
pub(super) fn variable_doubt<'s>(node: Node<'_>, src: &'s Source16) -> Option<Doubt<'s>> {
    let is_read_whole =
        !node.has_error() && kind_of(node.child_by_field_name("type")) != "sized_type_specifier";
    if !matches!(node.kind(), "declaration" | "field_declaration") || is_read_whole {
        return None;
    }
    let around = kind_of(node.parent());
    if around != "field_declaration_list" && !OUTSIDE_CLASSES.contains(&around) {
        return None;
    }
    let mut words: Vec<(Blank, &[u16])> = Vec::new();
    let mut before = Vec::new();
    let mut ty = TypeBefore::None;
    let mut is_shared = false;
    let mut is_tag = false;
    for (from, to, token) in Tokens::outside_directives(&src.units, start(node)) {
        if is_builtin_type(token) {
            ty = TypeBefore::Whole;
            before.extend(words.drain(..).map(|(span, _)| span));
        } else if ["struct", "union", "enum", "class"]
            .iter()
            .any(|key| is(token, key))
        {
            is_tag = true;
        } else if is(token, "extern") {
            // Another declaration may declare the same variable.
            is_shared = true;
        } else if is(token, "typedef") {
            return None;
        } else if is(token, "*") || is(token, "&") {
            ty = TypeBefore::Whole;
            words.clear();
        } else if is_keyword(token, true) {
            if !words.is_empty() {
                return None;
            }
        } else if is_word(token) {
            if is_tag {
                ty = TypeBefore::Whole;
                is_tag = false;
            } else {
                words.push(((from, to), token));
            }
        } else if [";", "=", ",", ":"].iter().any(|mark| is(token, mark)) {
            break;
        } else {
            return None;
        }
    }
    let needed = 1 + usize::from(ty == TypeBefore::None);
    (words.len() > needed || words.len() == needed && !before.is_empty()).then(|| Doubt {
        at: start(node),
        scope: scope_of(node).filter(|_| !is_shared),
        words,
        before,
        ty,
        declared: None,
        read: None,
    })
}

/// What the file proves of its words.
struct Proofs<'s> {
    defined: HashSet<&'s [u16]>,
    types: HashSet<&'s [u16]>,
    /// The declarations of each scope that may be named by a word.
    named: HashMap<(usize, &'s [u16]), HashSet<usize>>,
}

/// The spans of the words of `doubts` the file proves to be macros.
pub(super) fn proven_macros(root: Node<'_>, src: &Source16, doubts: &[Doubt<'_>]) -> Vec<Blank> {
    if doubts.is_empty() {
        return Vec::new();
    }
    let mut named: HashMap<_, HashSet<usize>> = HashMap::new();
    for doubt in doubts {
        let first = usize::from(doubt.ty == TypeBefore::None);
        for (_, word) in &doubt.words[first..] {
            if let Some(scope) = doubt.scope {
                named.entry((scope, *word)).or_default().insert(doubt.at);
            }
        }
    }
    let proofs = Proofs {
        defined: defined(&src.units),
        types: types_used(root, src),
        named,
    };
    doubts
        .iter()
        .flat_map(|doubt| proofs.macros(doubt))
        .collect()
}

impl Proofs<'_> {
    fn is_shared(&self, doubt: &Doubt<'_>, word: &[u16]) -> bool {
        let all = doubt.scope.and_then(|scope| self.named.get(&(scope, word)));
        all.is_some_and(|places| places.len() > 1)
    }

    /// The one word of `words` for which `may` holds.
    fn only(words: &[(Blank, &[u16])], may: impl Fn(&[u16]) -> bool) -> Option<usize> {
        let mut left = words.iter().enumerate().filter(|(_, (_, word))| may(word));
        let (at, _) = left.next()?;
        left.next().is_none().then_some(at)
    }

    /// The spans of the macros among the words of `doubt`.
    fn macros(&self, doubt: &Doubt<'_>) -> Vec<Blank> {
        let words = &doubt.words[..];
        let is_class = doubt.ty == TypeBefore::Class;
        // The place of the type among the words, after the macros before it.
        let mut ty = 0;
        if doubt.ty == TypeBefore::None {
            let defined = words
                .iter()
                .take_while(|(_, word)| self.defined.contains(word));
            ty = defined.count().min(words.len() - 2);
            let is_type = |word: &[u16]| self.types.contains(word);
            if ty == 0
                && let Some(at) = Self::only(&words[..words.len() - 1], is_type)
            {
                ty = at;
            }
        }
        let first = ty + usize::from(doubt.ty == TypeBefore::None);
        let rest = &words[first..];
        let name = doubt
            .declared
            .or_else(|| Self::only(rest, |word| !self.defined.contains(word)))
            .or_else(|| {
                Self::only(rest, |word| {
                    !self.defined.contains(word) && !self.is_shared(doubt, word)
                })
            })
            .or_else(|| {
                let is_type = |word: &[u16]| is_class && self.types.contains(word);
                Self::only(rest, is_type)
            })
            .or(doubt.read);
        let mut macros = doubt.before.clone();
        macros.extend(words[..ty].iter().map(|(span, _)| *span));
        if let Some(name) = name {
            // Of `A B m`, where `m` is the name, `A` stays the type, as the grammar reads it.
            let others = rest.iter().enumerate().filter(|(at, _)| *at != name);
            macros.extend(others.map(|(_, (span, _))| *span));
        }
        macros
    }
}

/// The words `#define` makes macros with no parameters. One defined as another name, `#define total lib_total`, or as
/// itself may be that name.
fn defined(units: &[u16]) -> HashSet<&[u16]> {
    let mut out = HashSet::new();
    let is_hash = |at: &usize| units[*at] == u16::from(b'#');
    for at in (0..units.len()).filter(is_hash) {
        let mut tokens = Tokens::new(units, at + 1);
        let Some((_, _, define)) = tokens.next() else {
            continue;
        };
        let Some((_, to, word)) = tokens.next().filter(|_| is(define, "define")) else {
            continue;
        };
        let has_parameters = units.get(to) == Some(&u16::from(b'('));
        // One name alone on the line.
        let line = end_of_logical_line(units, to);
        let mut body = Tokens::new(&units[..line], to).map(|(_, _, token)| token);
        let first = body.next();
        let is_name = first.is_some_and(may_be_declared) && body.next().is_none();
        if is_word(word) && !has_parameters && !is_name {
            out.insert(word);
        }
    }
    out
}

/// Whether a program may declare `word`: no keyword, no specifier `final` or `override`, and no name reserved to the
/// compiler, `__forceinline` (C11 7.1.3; [lex.name] p3).
fn may_be_declared(word: &[u16]) -> bool {
    let is_reserved = word.starts_with(&[u16::from(b'_'), u16::from(b'_')]);
    let is_specifier = is(word, "final") || is(word, "override");
    is_word(word) && !is_keyword(word, true) && !is_reserved && !is_specifier
}

/// The words the file uses as a type where no macro can stand: in a parameter, a template's arguments, a
/// cast and a class's bases, before the `::` of a function's name, and before the one name of a field or a variable.
fn types_used<'s>(root: Node<'_>, src: &'s Source16) -> HashSet<&'s [u16]> {
    const USERS: &[&str] = &[
        "parameter_declaration",
        "optional_parameter_declaration",
        "type_descriptor",
        "base_class_clause",
        "new_expression",
    ];
    // A macro's argument is read as a parameter with no name: `M(T, EXPORT)`.
    let is_user = |node: Node<'_>| {
        USERS.contains(&node.kind())
            && (node.kind() != "parameter_declaration"
                || node.child_by_field_name("declarator").is_some())
    };
    let mut out = HashSet::new();
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        let is_whole = !node.has_error();
        for child in children(node) {
            let is_use = match child.kind() {
                "type_identifier" => is_user(node) || is_variable(node),
                "namespace_identifier" => {
                    kind_of(node.parent()) == "function_declarator"
                        && node.child_by_field_name("scope") == Some(child)
                }
                _ => false,
            };
            if is_use && is_whole {
                out.insert(src.slice(start(child), end(child)));
            }
            if child.child_count() > 0 {
                stack.push(child);
            }
        }
    }
    out
}

/// Whether `node` declares one field or variable and no function: `EXPORT f(int a);` has a macro before its name.
fn is_variable(node: Node<'_>) -> bool {
    let mut declarator = node.child_by_field_name("declarator");
    while let Some(inner) = declarator.and_then(|d| d.child_by_field_name("declarator")) {
        declarator = Some(inner);
    }
    let holder = declarator.and_then(|d| d.parent());
    matches!(node.kind(), "declaration" | "field_declaration")
        && declarator.is_some()
        && kind_of(holder) != "function_declarator"
}
