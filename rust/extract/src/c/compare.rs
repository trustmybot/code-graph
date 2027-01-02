//! Two parses of one C or C++ file compared, so that the one with more macros blanked never answers worse. Each
//! declaration of the first is looked up in the other by its place in the text: it must be there with the same name,
//! with the same owner or one the text proves, in no function it was not in, and with its body whole. One may be missing
//! only where the text proves it false.
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use super::family::Answer;
use super::parse::{Blank, Cut, Reading};
use super::scopes::Scopes;
use super::tokens::{Tokens, is, is_word_unit};
use crate::tree16::{Source16, children, end, start};

/// What a declaration declares.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Kind {
    /// A namespace, a class, a structure, a union or an enumeration.
    Type,
    Function,
    /// A field or a variable.
    Data,
}

/// A declaration of one parse.
pub(super) struct Declared {
    pub kind: Kind,
    /// Where the last part of its name starts.
    pub place: usize,
    /// From where it starts to its body, or its end.
    pub head: Blank,
    pub body: Option<Blank>,
    /// The last part of its name.
    pub own: String,
    /// Its name with its owner's.
    pub path: String,
    /// The namespaces and classes the parse has around it.
    pub around: Vec<String>,
    /// Whether it is in a function.
    pub is_local: bool,
    /// Whether it is a variable in what the parser reads as a function and the text does not. Another parse may lose
    /// it: an initializer there, `: size_(n)`, is read as one too.
    pub is_misread: bool,
}

/// A first parse's declarations, and a reading that may replace it.
pub(super) struct Comparison<'a> {
    pub first: &'a [Declared],
    pub found: &'a Answer,
    pub reading: &'a Reading,
    pub scopes: &'a Scopes<'a>,
    /// The file's text with nothing blanked.
    pub whole: &'a Source16,
}

impl Comparison<'_> {
    /// The declarations of the first parse the reading answers worse.
    pub fn worse(&self) -> Vec<&Declared> {
        let mut by_place: HashMap<(Kind, usize), Vec<&Declared>> = HashMap::new();
        for one in &self.found.declared {
            by_place.entry((one.kind, one.place)).or_default().push(one);
        }
        let parts = OnceCell::new();
        let is_part = |place: usize| {
            let parts = parts.get_or_init(|| parts_of_others(self.reading.tree.root_node()));
            parts.contains(&place)
        };
        let is_kept = |old: &&Declared| {
            // `class M N : B {` and `typedef struct {…} N;` after a macro may be read as a variable `N`.
            let mut now = [old.kind, Kind::Type]
                .into_iter()
                .filter_map(|kind| by_place.get(&(kind, old.place)))
                .flatten();
            now.any(|new| self.keeps(old, new))
                || old.is_misread
                || self.is_false(old)
                || is_part(old.place)
        };
        self.first.iter().filter(|old| !is_kept(old)).collect()
    }

    fn keeps(&self, old: &Declared, new: &Declared) -> bool {
        let is_proven = |one: &Declared| {
            let units = |name: &String| name.encode_utf16().collect();
            let around: Vec<Vec<u16>> = one.around.iter().map(units).collect();
            self.scopes.are_around(one.place, &around)
        };
        let is_longer = || {
            let rest = new.path.strip_suffix(&old.path);
            rest.is_some_and(|rest| rest.ends_with('.'))
        };
        let is_body_whole = match (old.body, new.body) {
            (Some((_, old_end)), Some((open, new_end))) => {
                new_end >= old_end || self.scopes.end_of(open) == Some(new_end)
            }
            (Some(_), None) => false,
            (None, _) => true,
        };
        // A head that starts sooner goes on from no other declaration's end.
        let sooner = self.whole.slice(new.head.0, old.head.0.max(new.head.0));
        let is_head_whole = || {
            let mut tokens = Tokens::outside_directives(sooner, 0);
            !tokens.any(|(_, _, token)| [";", "{", "}"].iter().any(|mark| is(token, mark)))
        };
        old.own == new.own
            && is_head_whole()
            && (old.path == new.path || is_proven(new) || is_longer() && !is_proven(old))
            && (old.is_local || !new.is_local || self.scopes.is_in_function(old.place))
            && is_body_whole
    }

    /// Whether the text proves that the first parse's declaration is none: its name is a macro's, the text around it
    /// rules the name out ([`names`](super::names)), or it stands in a function's body, where only a class has a node.
    fn is_false(&self, old: &Declared) -> bool {
        // A constructor has the name of the class around it, which is no macro's.
        let own: Vec<u16> = old.own.encode_utf16().collect();
        let is_constructor =
            || old.kind == Kind::Function && self.scopes.is_in_class(old.place, &own);
        let is_cut = self.reading.cuts.iter().any(|cut| {
            cut.conditional.is_none() && cut.spans.iter().any(|span| holds(*span, old.place))
        });
        is_cut && !is_constructor()
            || self.found.false_names.contains(&old.place)
            || old.kind == Kind::Data && self.is_after_typedef(old)
            || old.kind != Kind::Type && !old.is_local && self.scopes.is_in_function(old.place)
    }

    /// Whether the parser cut a declaration after its `typedef`, so that the name it gives a type reads as a variable.
    fn is_after_typedef(&self, old: &Declared) -> bool {
        let units = self.whole.slice(0, old.head.0);
        let is_space =
            |unit: &u16| char::from_u32(u32::from(*unit)).is_some_and(char::is_whitespace);
        let end = units.len() - units.iter().rev().take_while(|unit| is_space(unit)).count();
        let word = units[..end].rsplit(|unit| !is_word_unit(*unit)).next();
        word.is_some_and(|word| is(word, "typedef"))
    }
}

/// The places of the words of a tree that are a type, a scope or a parameter in a declaration read with no error.
fn parts_of_others(root: Node<'_>) -> HashSet<usize> {
    const PARTS: &[&str] = &[
        "parameter_declaration",
        "optional_parameter_declaration",
        "variadic_parameter_declaration",
        "template_parameter_list",
        "template_argument_list",
        "base_class_clause",
        "type_descriptor",
    ];
    const DECLARATIONS: &[&str] = &["declaration", "field_declaration", "function_definition"];
    let mut out = HashSet::new();
    let mut stack = vec![(root, false)];
    while let Some((node, is_part)) = stack.pop() {
        let all = children(node);
        if all.is_empty() && is_part {
            out.insert(start(node));
        }
        let ty = node
            .child_by_field_name("type")
            .filter(|_| DECLARATIONS.contains(&node.kind()));
        let declarator = node.child_by_field_name("declarator");
        for child in all {
            let is_part = if node.is_error() {
                false
            } else if PARTS.contains(&child.kind()) || child.kind() == "namespace_identifier" {
                !child.has_error()
            } else if DECLARATIONS.contains(&node.kind()) {
                ty == Some(child)
                    && child.child_by_field_name("body").is_none()
                    && !child.has_error()
                    && declarator.is_some_and(|d| !d.has_error() && start(d) >= end(child))
            } else {
                is_part
            };
            stack.push((child, is_part));
        }
    }
    out
}

/// Whether a span holds a place.
fn holds((from, to): Blank, place: usize) -> bool {
    (from..to).contains(&place)
}

/// Which of the cuts only one of two readings makes are made.
pub(super) struct Choice<'c> {
    /// The cuts both make.
    shared: Vec<&'c Cut>,
    /// The cuts one makes, in the order of the text, and whether that is the first reading.
    other: Vec<(&'c Cut, bool)>,
    /// The places in `other` where the file stays as the first reading has it.
    left: HashSet<usize>,
    tries: usize,
}

impl<'c> Choice<'c> {
    pub fn of(first: &'c [Cut], corrected: &'c [Cut]) -> Self {
        let spans = |cuts: &'c [Cut]| -> HashSet<&'c [Blank]> {
            cuts.iter().map(|cut| &cut.spans[..]).collect()
        };
        let (in_first, in_corrected) = (spans(first), spans(corrected));
        let is_in = |all: &HashSet<&[Blank]>, cut: &Cut| all.contains(&cut.spans[..]);
        let shared = first.iter().filter(|cut| is_in(&in_corrected, cut));
        let only_first = first.iter().filter(|cut| !is_in(&in_corrected, cut));
        let only_corrected = corrected.iter().filter(|cut| !is_in(&in_first, cut));
        let mut other: Vec<(&Cut, bool)> = only_first
            .map(|cut| (cut, true))
            .chain(only_corrected.map(|cut| (cut, false)))
            .collect();
        other.sort_by_key(|(cut, _)| cut.spans[0]);
        Self {
            shared: shared.collect(),
            other,
            left: HashSet::new(),
            tries: 0,
        }
    }

    /// Whether both readings make the same cuts.
    pub fn is_same(&self) -> bool {
        self.other.is_empty()
    }

    /// Leaves the file around each of `worse` as the first reading has it: what is cut in its head and the nearest
    /// cut before it, and more on each side with each try. False when nothing else is left to cut.
    pub fn leave_around(&mut self, worse: &[&Declared]) -> bool {
        let reach = if self.tries == 0 { 1 } else { 8 };
        self.tries += 1;
        for one in worse {
            let at = |place: usize| {
                self.other
                    .partition_point(|(cut, _)| cut.spans[0].0 < place)
            };
            let from = at(one.head.0).saturating_sub(reach);
            let to = (at(one.head.1) + reach - 1).min(self.other.len());
            self.left.extend(from..to);
        }
        let corrected = self
            .other
            .iter()
            .enumerate()
            .filter(|(_, (_, is_first))| !is_first);
        let mut cut = corrected.filter(|(at, _)| !self.left.contains(at));
        cut.next().is_some()
    }

    /// The cuts to make: those of the first reading where the file is left, and the other's elsewhere.
    pub fn cuts(&self) -> Vec<Cut> {
        let other = self.other.iter().enumerate();
        let chosen = other.filter(|(at, (_, is_first))| self.left.contains(at) == *is_first);
        let all = self
            .shared
            .iter()
            .copied()
            .chain(chosen.map(|(_, (cut, _))| *cut));
        all.cloned().collect()
    }
}
