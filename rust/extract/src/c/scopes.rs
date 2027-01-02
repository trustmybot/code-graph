//! The bodies of a C or C++ file, found in its text alone: each `{` with its `}`, and what its head says it is.
//! Where two parses of one file differ, the text tells which namespaces and classes are around a place, and whether
//! it is in a function's body.
use std::iter::Peekable;

use super::head_macros::AFTER_PARAMETERS;
use super::parse::conditional_groups;
use super::tokens::{Token, Tokens, is, is_keyword, is_word};

/// What a body belongs to.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Body {
    /// A namespace or a class: one of the words of its head is its name.
    Named,
    /// A linkage specification, or a namespace or a class with no name.
    Unnamed,
    Function,
    /// An enumeration, an initializer, a block, or what the head does not tell.
    Other,
}

struct Scope<'s> {
    open: usize,
    close: usize,
    body: Body,
    /// The words of the head before a class's bases, and whether each follows a `::`.
    words: Vec<(&'s [u16], bool)>,
    parent: Option<usize>,
}

/// The bodies of a text, in the order they open.
pub(super) struct Scopes<'s> {
    all: Vec<Scope<'s>>,
    /// From each place on, until the next, the innermost body around the text.
    from: Vec<(usize, Option<usize>)>,
}

impl<'s> Scopes<'s> {
    pub fn of(text: &'s [u16]) -> Self {
        let mut all: Vec<Scope<'s>> = Vec::new();
        // Each group of a conditional starts in the bodies its first group does, and the first group's go on after it.
        let mut groups = conditional_groups(text).into_iter().peekable();
        let mut outer: Vec<Option<usize>> = Vec::new();
        let mut first_ends: Vec<Option<Option<usize>>> = Vec::new();
        let mut around: Option<usize> = None;
        let mut head: Vec<Token<'s>> = Vec::new();
        let mut places = Vec::new();
        for (from, to, token) in Tokens::outside_directives(text, 0) {
            while let Some((_, mark)) = groups.next_if(|(at, _)| *at <= from) {
                match mark {
                    GroupMark::Opens => {
                        outer.push(around);
                        first_ends.push(None);
                    }
                    GroupMark::Next => {
                        if let (Some(before), Some(end)) = (outer.last(), first_ends.last_mut()) {
                            end.get_or_insert(around);
                            around = *before;
                        }
                    }
                    GroupMark::Closes => {
                        outer.pop();
                        if let Some(Some(end)) = first_ends.pop() {
                            around = end;
                        }
                    }
                }
            }
            if is(token, "{") {
                let (body, words) = body_of(&head);
                all.push(Scope {
                    open: from,
                    close: text.len(),
                    body,
                    words,
                    parent: around,
                });
                around = Some(all.len() - 1);
                head.clear();
            } else if is(token, "}") {
                if let Some(at) = around {
                    all[at].close = to;
                    around = all[at].parent;
                }
                head.clear();
            } else if is(token, ";") || is(token, ":") && head.len() == 1 && is_access(head[0].2) {
                head.clear();
            } else {
                head.push((from, to, token));
            }
            if places.last().is_none_or(|(_, last)| *last != around) {
                places.push((from, around));
            }
        }
        Self { all, from: places }
    }

    /// The bodies around a place, innermost first.
    fn around(&self, place: usize) -> impl Iterator<Item = &Scope<'s>> {
        let after = self.from.partition_point(|(from, _)| *from <= place);
        let mut at = after.checked_sub(1).and_then(|last| self.from[last].1);
        std::iter::from_fn(move || {
            let scope = &self.all[at?];
            at = scope.parent;
            Some(scope)
        })
    }

    /// Whether a place is in the body of a function.
    pub fn is_in_function(&self, place: usize) -> bool {
        self.around(place).any(|scope| scope.body == Body::Function)
    }

    /// Where the body that opens at `open` ends, after its `}`.
    pub fn end_of(&self, open: usize) -> Option<usize> {
        let at = self.all.binary_search_by_key(&open, |scope| scope.open);
        at.ok().map(|at| self.all[at].close)
    }

    /// Whether the namespaces and classes around a place, outside every function, are those of `names`, outermost
    /// first: each is a word of its own head, and the text has no other.
    pub fn are_around(&self, place: usize, names: &[Vec<u16>]) -> bool {
        let mut left = names.iter().rev();
        for scope in self.around(place) {
            match scope.body {
                Body::Unnamed => {}
                Body::Named => {
                    let Some(name) = left.next() else {
                        return false;
                    };
                    let words = &scope.words;
                    let Some(mut at) = words.iter().rposition(|(word, _)| *word == &name[..])
                    else {
                        return false;
                    };
                    // The head of `class A::B {` names both.
                    while words[at].1 && at > 0 {
                        at -= 1;
                        if left.next().is_none_or(|name| words[at].0 != &name[..]) {
                            return false;
                        }
                    }
                }
                Body::Function | Body::Other => return false,
            }
        }
        left.next().is_none()
    }

    /// Whether a class around a place has the word `name` in its head.
    pub fn is_in_class(&self, place: usize, name: &[u16]) -> bool {
        self.around(place).any(|scope| {
            scope.body == Body::Named
                && scope.words.iter().any(|(word, _)| *word == name)
                && !scope.words.iter().any(|(word, _)| is(word, "namespace"))
        })
    }
}

/// A directive of a conditional.
#[derive(Clone, Copy)]
pub(super) enum GroupMark {
    Opens,
    Next,
    Closes,
}

/// Whether `word` is an access specifier ([class.access.spec]).
fn is_access(word: &[u16]) -> bool {
    ["public", "protected", "private"]
        .iter()
        .any(|k| is(word, k))
}

/// What the body after `head` is, and the words that may name it.
fn body_of<'s>(head: &[Token<'s>]) -> (Body, Vec<(&'s [u16], bool)>) {
    const KEYS: &[&str] = &["namespace", "class", "struct", "union"];
    let is_key = |token: &[u16]| KEYS.iter().any(|key| is(token, key));
    let mut words: Vec<(&'s [u16], bool)> = Vec::new();
    // The marks that are open, `(`, `[` or `<`.
    let mut open: Vec<&'s [u16]> = Vec::new();
    let (mut is_scope, mut in_bases, mut is_value) = (false, false, false);
    let (mut is_after_group, mut has_result, mut is_after_scope) = (false, false, false);
    let mut tokens = head.iter().map(|(_, _, token)| *token).peekable();
    while let Some(token) = tokens.next() {
        let next_is = |tokens: &mut Peekable<_>, mark: &str| {
            let next: Option<&&'s [u16]> = tokens.peek();
            next.is_some_and(|next| is(next, mark))
        };
        let follows_scope = std::mem::replace(&mut is_after_scope, is(token, "::"));
        if is(token, "operator") {
            // `operator<` and `operator()` hold marks that open nothing.
            while tokens
                .next_if(|mark| !is_word(mark) && !is(mark, "("))
                .is_some()
            {}
            if let Some(group) = tokens.next_if(|mark| is(mark, "("))
                && tokens.next_if(|mark| is(mark, ")")).is_none()
            {
                open.push(group);
            }
            is_scope = false;
        } else if is(token, "-") && next_is(&mut tokens, ">") {
            // `f() -> T {`.
            has_result |= is_after_group;
            tokens.next();
        } else if is(token, "<") && next_is(&mut tokens, "<") {
            tokens.next();
        } else if is(token, "<") || is(token, "(") || is(token, "[") {
            open.push(token);
        } else if is(token, ">") {
            open.pop_if(|mark| is(mark, "<"));
        } else if is(token, ")") || is(token, "]") {
            // A `<` in a group that is over compared two values.
            while open.pop_if(|mark| is(mark, "<")).is_some() {}
            open.pop();
            is_after_group |= open.is_empty() && is(token, ")");
        } else if !open.is_empty() {
            // `M(class) N {` has the key in a macro's argument.
            is_scope |= is_key(token) && next_is(&mut tokens, ")") && !in_bases;
        } else if is(token, "enum") {
            return (Body::Other, Vec::new());
        } else if is(token, "=") {
            is_value = true;
        } else if is(token, ":") {
            // A class's bases, or a constructor's initializers.
            if is_after_group && !in_bases {
                return (Body::Function, Vec::new());
            }
            in_bases |= is_scope;
        } else if is_key(token) {
            is_scope |= !in_bases;
            if is(token, "namespace") || words.is_empty() {
                words.push((token, false));
            }
        } else if is(token, "extern") {
            let linkage = tokens
                .next_if(|mark| mark.first() == Some(&u16::from(b'"')))
                .is_some();
            if linkage && tokens.peek().is_none() {
                return (Body::Unnamed, Vec::new());
            }
        } else if is_word(token) && !AFTER_PARAMETERS.iter().any(|word| is(token, word)) {
            is_after_group = false;
            if !in_bases && !is_keyword(token, true) {
                words.push((token, follows_scope));
            }
        }
    }
    // Nothing but a function's body follows its parameters, also after a value with no `;`, as an include gives.
    if is_after_group && !in_bases || has_result {
        return (Body::Function, Vec::new());
    }
    if !is_scope || is_value {
        return (Body::Other, Vec::new());
    }
    let is_named = words.iter().any(|(word, _)| !is_keyword(word, true));
    (if is_named { Body::Named } else { Body::Unnamed }, words)
}

#[cfg(test)]
mod tests {
    use super::Scopes;

    fn place_of(text: &str, word: &str) -> usize {
        text.find(word).expect("the text has the word")
    }

    #[test]
    fn a_text_tells_the_classes_around_a_place_and_the_bodies_of_functions() {
        let text = "namespace a { class M N FINAL : public B<int> { X x1; void f() const { y1; } \
                    N() : p(1) { y2; } bool operator<(int o) { y3; } }; enum E { e1 }; extern \"C\" { z1; } struct Q::R<int> { q1; }; }";
        let units: Vec<u16> = text.encode_utf16().collect();
        let scopes = Scopes::of(&units);
        let names = |all: &[&str]| -> Vec<Vec<u16>> {
            all.iter().map(|n| n.encode_utf16().collect()).collect()
        };
        for in_function in ["y1", "y2", "y3"] {
            assert!(
                scopes.is_in_function(place_of(text, in_function)),
                "{in_function}"
            );
        }
        let x = place_of(text, "x1");
        assert!(!scopes.is_in_function(x));
        assert!(scopes.are_around(x, &names(&["a", "N"])));
        assert!(!scopes.are_around(x, &names(&["N"])) && !scopes.are_around(x, &names(&["a"])));
        assert!(scopes.are_around(place_of(text, "z1"), &names(&["a"])));
        assert!(!scopes.are_around(place_of(text, "e1"), &names(&["a"])));
        assert!(scopes.are_around(place_of(text, "q1"), &names(&["a", "Q", "R"])));
    }

    #[test]
    fn a_body_is_told_apart_from_what_looks_like_it() {
        let text = "A(class)\nN\n{ m1; }; T t[1 << 4] =\n#include \"t\"\nvoid f() { y1; } \
                    auto g() -> T { y2; } class M : public B<sizeof(int)> { m2; }; T v = { 1, v1 };";
        let units: Vec<u16> = text.encode_utf16().collect();
        let scopes = Scopes::of(&units);
        let own = |name: &str| vec![name.encode_utf16().collect::<Vec<u16>>()];
        assert!(scopes.are_around(place_of(text, "m1"), &own("N")));
        assert!(scopes.are_around(place_of(text, "m2"), &own("M")));
        assert!(scopes.is_in_function(place_of(text, "y1")));
        assert!(scopes.is_in_function(place_of(text, "y2")));
        assert!(!scopes.is_in_function(place_of(text, "v1")));
    }

    #[test]
    fn each_group_of_a_conditional_starts_in_the_same_bodies() {
        let text = "#if A\nclass N : P {\n#else\nclass N : Q {\n#endif\nint x1;\n};\nint x2;\n";
        let units: Vec<u16> = text.encode_utf16().collect();
        let scopes = Scopes::of(&units);
        let own: Vec<Vec<u16>> = vec!["N".encode_utf16().collect()];
        assert!(scopes.are_around(place_of(text, "x1"), &own));
        assert!(scopes.are_around(place_of(text, "x2"), &[]));
    }
}
