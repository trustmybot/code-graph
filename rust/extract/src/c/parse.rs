//! A C or C++ file parsed, then each span the grammar
//! cannot read blanked, keeping every line and column, and the file parsed again. The spans are the
//! macros around a function's head and alone in any head, and the
//! conditionals the grammar cannot place, read with their first group.
use std::collections::HashSet;
use std::iter;

use tree_sitter::{Node, Parser, Tree};

use super::head_macros::{macros_among_declarations, macros_in_head};
use super::proofs::{proven_macros, variable_doubt};
use super::scopes::GroupMark;
use crate::cpp::CLASS_KEYS;
use crate::js::{is_space_unit, is_word};
use crate::tree16::{self, Source16, ancestors, children, descendants_of_type, end, named, start};

/// A span of the text to blank: start and end offsets, in UTF-16 code units.
pub type Blank = (usize, usize);

/// What the rules read of a conditional the grammar cannot place: the spans kept of its first
/// group, and the macros the groups it drops define (`ConditionalReading`).
#[derive(Clone, Debug, Default)]
pub struct ConditionalReading {
    pub kept: Vec<Blank>,
    /// The directive that opens each kept group which is no include guard, `#ifdef X`.
    pub opened_by: Vec<(Blank, String)>,
    pub dropped: HashSet<String>,
}

/// The containers a function definition at file or namespace level sits in: not a class's body.
pub const OUTSIDE_CLASSES: &[&str] = &[
    "translation_unit",
    "declaration_list",
    "preproc_if",
    "preproc_ifdef",
    "preproc_else",
    "preproc_elif",
    "preproc_elifdef",
    "linkage_specification",
];

/// The directives that open a conditional, start another group, and close it (C11 6.10.1; C++ [cpp.cond]).
const OPENING_DIRECTIVES: &[&str] = &["if", "ifdef", "ifndef"];
const GROUP_DIRECTIVES: &[&str] = &["elif", "elifdef", "elifndef", "else"];
const CLOSING_DIRECTIVE: &str = "endif";

/// The grammar's nodes for a conditional, and for each group after its first.
const CONDITIONAL_OPENERS: &[&str] = &["preproc_if", "preproc_ifdef"];
const CONDITIONAL_ALTERNATIVES: &[&str] = &["preproc_elif", "preproc_elifdef", "preproc_else"];

/// How many times the macros around heads are blanked, each pass finding what the last one's blanks uncovered.
const MACRO_PASSES: usize = 8;

const NL: u16 = b'\n' as u16;
const CR: u16 = b'\r' as u16;

/// What is blanked as one: a macro, or a conditional's directives with the groups that are not read.
#[derive(Clone)]
pub(super) struct Cut {
    pub spans: Vec<Blank>,
    /// What is read of a conditional; none for a macro.
    pub conditional: Option<ConditionalReading>,
}

/// Which macros are blanked.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Rules {
    /// The macros the grammar's own reading shows. Its parse is the one no other may answer worse than.
    First,
    /// Those and the ones the text proves ([`head_macros`](super::head_macros), [`proofs`](super::proofs)).
    Corrected,
}

/// A parse of a file: the text with its cuts blanked, and the tree of that.
pub(super) struct Reading {
    pub tree: Tree,
    pub src: Source16,
    pub cuts: Vec<Cut>,
}

/// Parses texts of one file, whose tree with nothing blanked every reading starts from.
pub(super) struct FileParser<'p> {
    pub parser: &'p mut Parser,
    pub rel_path: &'p str,
    pub cpp: bool,
}

impl FileParser<'_> {
    /// The file with nothing blanked.
    pub fn whole(&mut self, text: &str) -> Result<Reading, String> {
        self.parsed(Source16::new(text), Vec::new())
    }

    fn parsed(&mut self, src: Source16, cuts: Vec<Cut>) -> Result<Reading, String> {
        let tree = tree16::parse(self.parser, self.rel_path, &src, &[])?;
        Ok(Reading { tree, src, cuts })
    }

    /// The file with `cuts` blanked.
    pub fn with_cuts(&mut self, whole: &[u16], cuts: Vec<Cut>) -> Result<Reading, String> {
        let mut units = whole.to_vec();
        for span in cuts.iter().flat_map(|cut| &cut.spans) {
            blank(&mut units, *span);
        }
        self.parsed(Source16 { units }, cuts)
    }

    /// `parseFamily`: blanks the macros `rules` find and parses the text again until none is left (at most
    /// `MACRO_PASSES` times); then, the same way, reads each conditional the grammar cannot place with its first
    /// group.
    pub fn read(&mut self, whole: &Reading, rules: Rules) -> Result<Reading, String> {
        let mut at = Reading {
            tree: whole.tree.clone(),
            src: Source16 {
                units: whole.src.units.clone(),
            },
            cuts: Vec::new(),
        };
        let mut macro_passes = 0;
        loop {
            let root = at.tree.root_node();
            let mut found = Vec::new();
            if macro_passes < MACRO_PASSES {
                found = macros_around_heads(root, &at.src, self.cpp, rules);
                macro_passes += usize::from(!found.is_empty());
            }
            if found.is_empty() {
                found = conditionals_cut(root, &at.src.units);
            }
            if found.is_empty() {
                return Ok(at);
            }
            for span in found.iter().flat_map(|cut| &cut.spans) {
                blank(&mut at.src.units, *span);
            }
            at.cuts.extend(found);
            at = self.parsed(at.src, at.cuts)?;
        }
    }
}

impl Reading {
    /// What is read of the conditionals that are cut.
    pub fn conditionals(&self) -> ConditionalReading {
        let mut all = ConditionalReading::default();
        for one in self.cuts.iter().filter_map(|cut| cut.conditional.clone()) {
            all.kept.extend(one.kept);
            all.opened_by.extend(one.opened_by);
            all.dropped.extend(one.dropped);
        }
        all
    }
}

/// The directives of a text's conditionals but their lines' content: where each starts, and what it does.
pub(super) fn conditional_groups(text: &[u16]) -> Vec<(usize, GroupMark)> {
    let mut out = Vec::new();
    for conditional in conditionals_of(text) {
        let last = conditional.len() - 1;
        out.extend(conditional.iter().enumerate().map(|(at, directive)| {
            let mark = match at {
                0 => GroupMark::Opens,
                _ if at == last => GroupMark::Closes,
                _ => GroupMark::Next,
            };
            (directive.start, mark)
        }));
    }
    out.sort_unstable_by_key(|(at, _)| *at);
    out
}

/// Blanks a span, keeping its line breaks, so every line and column stays where it is.
fn blank(units: &mut [u16], (from, to): Blank) {
    let to = to.min(units.len());
    for unit in units.iter_mut().take(to).skip(from) {
        if *unit != CR && *unit != NL {
            *unit = b' ' as u16;
        }
    }
}

/// A node's `(` and its last child, a `)`.
fn parens(n: Node<'_>) -> Option<(Node<'_>, Node<'_>)> {
    let all = children(n);
    let open = all.iter().find(|c| c.kind() == "(")?;
    let close = all.last().filter(|c| c.kind() == ")")?;
    Some((*open, *close))
}

/// Whether `units` ends with `)` and blanks after it (`/\)\s*$/`).
fn ends_with_paren(units: &[u16]) -> bool {
    let trimmed = units.iter().rposition(|&u| !is_space_unit(u));
    trimmed.is_some_and(|i| units[i] == b')' as u16)
}

/// A node's type, or `''` for none.
pub fn kind_of<'t>(n: Option<Node<'t>>) -> &'t str {
    n.map_or("", |n| n.kind())
}

/// `macrosAroundHeads`: the macro calls around a function's head the grammar cannot read, and C++'s
/// annotation macros between a declarator and a body.
fn macros_around_heads(root: Node<'_>, src: &Source16, cpp: bool, rules: Rules) -> Vec<Cut> {
    let is_corrected = rules == Rules::Corrected;
    let mut blanks = match (cpp, is_corrected) {
        (true, true) => macros_among_declarations(root, src),
        (true, false) => class_head_macros(root),
        (false, _) => Vec::new(),
    };
    let mut doubts = Vec::new();
    // Asking a node of a long list for its parent walks the list, so that each is kept with its node.
    let mut stack = vec![(root, "")];
    while let Some((n, around)) = stack.pop() {
        if is_corrected {
            blanks.extend(macros_in_head(n, src, cpp, &mut doubts));
            doubts.extend(variable_doubt(n, src));
        }
        let outside = OUTSIDE_CLASSES.contains(&around);
        if !cpp
            && n.kind() == "macro_type_specifier"
            && kind_of(n.next_named_sibling()) == "compound_statement"
            && outside
            && let (Some(name), Some((open, close))) = (n.child_by_field_name("name"), parens(n))
            && ends_with_paren(src.slice(start(n), start(close)))
        {
            blanks.push((start(name), end(open)));
            blanks.push((start(close), end(close)));
        }
        if cpp && n.kind() == "function_definition" && n.child_by_field_name("type").is_none() {
            let declarator = n.child_by_field_name("declarator");
            let name = declarator
                .filter(|d| d.kind() == "function_declarator")
                .and_then(|d| d.child_by_field_name("declarator"));
            if outside {
                let params = declarator.and_then(|d| d.child_by_field_name("parameters"));
                let only = params.map(named).unwrap_or_default();
                if kind_of(name) == "identifier"
                    && let Some((open, close)) = params.and_then(parens)
                    && only.len() == 1
                    && only[0].kind() == "parameter_declaration"
                    && !descendants_of_type(only[0], &["function_declarator"]).is_empty()
                {
                    let name = name.expect("checked above");
                    blanks.push((start(name), end(open)));
                    blanks.push((start(close), end(close)));
                }
            }
            // `int f(int a) M(x) { … }`: a word after a declarator and before a body, as an
            // annotation macro writes it; a declaration ends with `;` ([dcl.dcl]), so `M(x)` is blanked.
            // A constructor has a specifier before it, or an initializer list, `= default` or `= delete` after
            // it. A macro's call has one of these only after the constructor, which has the class's name
            // ([class.ctor]); and no constructor is virtual, so that one before `= 0` is a macro's.
            let before = n.prev_sibling();
            let last = before.and_then(|b| b.child(b.child_count().saturating_sub(1)));
            let follows = before.and_then(|b| b.child_by_field_name("declarator"));
            let is_alone = !is_corrected
                || children(n).iter().all(|c| match c.kind() {
                    "function_declarator"
                    | "compound_statement"
                    | "pure_virtual_clause"
                    | "comment" => true,
                    "field_initializer_list" | "default_method_clause" | "delete_method_clause" => {
                        follows.is_some_and(|f| is_constructor(f, src))
                    }
                    _ => false,
                });
            if let Some(declarator) = declarator
                && is_alone
                && matches!(kind_of(name), "identifier" | "field_identifier")
                && matches!(kind_of(before), "declaration" | "field_declaration")
                && last.is_some_and(|e| e.kind() == ";" && e.is_missing())
                && kind_of(follows) == "function_declarator"
            {
                blanks.push((start(declarator), end(declarator)));
            }
        }
        stack.extend(named(n).into_iter().rev().map(|inner| (inner, n.kind())));
    }
    blanks.extend(proven_macros(root, src, &doubts));
    blanks.sort_unstable();
    blanks.dedup();
    let cut = |span| Cut {
        spans: vec![span],
        conditional: None,
    };
    blanks.into_iter().map(cut).collect()
}

/// `classHeadMacros`: a class head names one class ([class.pre] p1), so in `class M N {` the word
/// `M`, as an export macro writes it, is one too many. The grammar reads it as a function `N` of
/// type `class M`, whose declarator declares no function; each such word is blanked.
fn class_head_macros(root: Node<'_>) -> Vec<Blank> {
    let mut words = Vec::new();
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        if n.kind() == "function_definition" {
            let ty = n.child_by_field_name("type");
            let declarator = n.child_by_field_name("declarator");
            let name = ty
                .filter(|t| {
                    CLASS_KEYS.contains(&t.kind()) && t.child_by_field_name("body").is_none()
                })
                .and_then(|t| t.child_by_field_name("name"));
            if let Some(name) = name.filter(|n| n.kind() == "type_identifier")
                && declarator.is_some_and(|d| matches!(d.kind(), "identifier" | "field_identifier"))
            {
                words.push((start(name), end(name)));
            }
        }
        stack.extend(named(n).into_iter().rev());
    }
    words
}

/// Whether the function of `declarator` has the name of the class around it.
fn is_constructor(declarator: Node<'_>, src: &Source16) -> bool {
    let mut around = declarator.parent();
    while let Some(node) = around {
        if matches!(
            node.kind(),
            "class_specifier" | "struct_specifier" | "union_specifier"
        ) {
            let class = node.child_by_field_name("name");
            let class = class.and_then(|c| c.child_by_field_name("name")).or(class);
            let own = declarator.child_by_field_name("declarator");
            return class.zip(own).is_some_and(|(class, own)| {
                src.slice(start(class), end(class)) == src.slice(start(own), end(own))
            });
        }
        around = node.parent();
    }
    false
}

/// One directive line: the word after its `#`, where the `#` is, where its line starts, and where
/// it ends, with the lines a backslash continues it onto.
struct Directive {
    word: String,
    hash: usize,
    start: usize,
    end: usize,
}

/// `conditionalsOf`: the conditionals of a file from its text, each directive from the one that
/// opens it to its `#endif`; one the text does not close is left out.
fn conditionals_of(text: &[u16]) -> Vec<Vec<Directive>> {
    let mut out: Vec<Vec<Directive>> = Vec::new();
    let mut open: Vec<Vec<Directive>> = Vec::new();
    let mut i = 0;
    let mut line_start = true;
    let is = |at: usize, c: u8| text.get(at) == Some(&u16::from(c));
    while i < text.len() {
        let ch = text[i];
        if ch == NL {
            line_start = true;
            i += 1;
            continue;
        }
        if [b' ', b'\t', b'\r', 0x0C, 0x0B]
            .iter()
            .any(|&c| ch == u16::from(c))
        {
            i += 1;
            continue;
        }
        if ch == u16::from(b'/') && is(i + 1, b'*') {
            i = index_of(text, &[u16::from(b'*'), u16::from(b'/')], i + 2)
                .map_or(text.len(), |c| c + 2);
            continue;
        }
        if ch == u16::from(b'/') && is(i + 1, b'/') {
            i = end_of_logical_line(text, i);
            continue;
        }
        if ch == u16::from(b'#') && line_start {
            let line = if i == 0 {
                None
            } else {
                text[..i].iter().rposition(|&u| u == NL)
            };
            let start = line.map_or(0, |p| p + 1);
            let end = end_of_logical_line(text, i);
            let d = Directive {
                word: directive_word(&text[i..end]),
                hash: i,
                start,
                end,
            };
            if OPENING_DIRECTIVES.contains(&d.word.as_str()) {
                open.push(vec![d]);
            } else if GROUP_DIRECTIVES.contains(&d.word.as_str()) {
                if let Some(c) = open.last_mut() {
                    c.push(d);
                }
            } else if d.word == CLOSING_DIRECTIVE
                && let Some(mut c) = open.pop()
            {
                c.push(d);
                out.push(c);
            }
            i = end;
            continue;
        }
        line_start = false;
        if ch == u16::from(b'"') || ch == u16::from(b'\'') {
            // A literal ends at its unescaped quote, and never past its line.
            let mut j = i + 1;
            while j < text.len() && text[j] != ch && text[j] != NL {
                j += if text[j] == u16::from(b'\\') { 2 } else { 1 };
            }
            i = j + 1;
            continue;
        }
        i += 1;
    }
    out
}

/// `/^#\s*([A-Za-z_]+)/`'s word, or `''`.
fn directive_word(line: &[u16]) -> String {
    let rest = &line[1..];
    let lead = rest.iter().take_while(|&&u| is_space_unit(u)).count();
    let word: Vec<u16> = rest[lead..]
        .iter()
        .copied()
        .take_while(|&u| {
            u < 128 && (u8::try_from(u).is_ok_and(|b| b.is_ascii_alphabetic() || b == b'_'))
        })
        .collect();
    String::from_utf16_lossy(&word)
}

/// `text.indexOf(needle, from)`.
fn index_of(text: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if from > text.len() {
        return None;
    }
    text[from..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|p| p + from)
}

/// `endOfLogicalLine`: before the newline after `i` that no backslash escapes.
pub(super) fn end_of_logical_line(text: &[u16], i: usize) -> usize {
    let mut at = i;
    loop {
        let Some(nl) = index_of(text, &[NL], at) else {
            return text.len();
        };
        let line = &text[at..nl];
        let line = line.strip_suffix(&[CR]).unwrap_or(line);
        if line.last() != Some(&u16::from(b'\\')) {
            return nl;
        }
        at = nl + 1;
    }
}

/// `readAsWritten`: whether the grammar read the conditional as the text writes it.
fn read_as_written(root: Node<'_>, c: &[Directive]) -> bool {
    let first = &c[0];
    let last = &c[c.len() - 1];
    let opens = |n: &Node<'_>| CONDITIONAL_OPENERS.contains(&n.kind()) && start(*n) == first.hash;
    let Some(node) = root
        .descendant_for_byte_range(first.hash * 2, first.hash * 2)
        .and_then(|at| iter::once(at).chain(ancestors(at)).find(opens))
    else {
        return false;
    };
    let mut groups: Vec<usize> = Vec::new();
    let mut n = Some(node);
    while let Some(at) = n {
        let next = children(at)
            .into_iter()
            .find(|ch| CONDITIONAL_ALTERNATIVES.contains(&ch.kind()));
        if let Some(next) = next {
            groups.push(start(next));
        }
        n = next;
    }
    let middle: Vec<usize> = c[1..c.len() - 1].iter().map(|d| d.hash).collect();
    let endif = children(node).into_iter().find(|ch| ch.kind() == "#endif");
    endif.is_some_and(|e| start(e) == last.hash) && groups == middle
}

/// `conditionalsCut`: the conditionals the grammar cannot place, innermost first, each read with its
/// first group: the spans to blank, and what is read of them.
fn conditionals_cut(root: Node<'_>, text: &[u16]) -> Vec<Cut> {
    let all = conditionals_of(text);
    let cut: Vec<&Vec<Directive>> = all.iter().filter(|c| !read_as_written(root, c)).collect();
    let inside = |a: &Vec<Directive>, b: &Vec<Directive>| {
        !std::ptr::eq(a, b) && a[0].start > b[0].start && a[a.len() - 1].end < b[b.len() - 1].end
    };
    let innermost = cut.iter().filter(|c| !cut.iter().any(|d| inside(d, c)));
    let read = innermost.map(|c| {
        let mut reading = ConditionalReading::default();
        let (first, second, last) = (&c[0], &c[1], &c[c.len() - 1]);
        let kept = (first.end, second.start);
        reading.kept.push(kept);
        let directive = String::from_utf16_lossy(&text[first.hash..first.end]);
        if c.len() > 2 || !is_guard(&directive, &text[first.end..second.start]) {
            reading.opened_by.push((kept, directive));
        }
        reading
            .dropped
            .extend(defines(&text[second.start..last.end]));
        Cut {
            spans: vec![(first.start, first.end), (second.start, last.end)],
            conditional: Some(reading),
        }
    });
    read.collect()
}

/// Whether a conditional is an include guard: `#ifndef X`, and first in it `#define X`.
fn is_guard(directive: &str, group: &[u16]) -> bool {
    let words = |text: &str| -> Vec<String> {
        let spaced = text.replacen('#', "# ", 1);
        spaced.split_whitespace().map(str::to_string).collect()
    };
    let group = String::from_utf16_lossy(group);
    let first = group.lines().find(|line| !line.trim().is_empty());
    let (opened, defined) = (words(directive), words(first.unwrap_or_default()));
    matches!((&opened[..], &defined[..]), ([_, ifndef, x, ..], [_, define, y, ..])
        if ifndef == "ifndef" && define == "define" && x == y)
}

/// The names `/^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)/gm` finds: a line starts the text and
/// follows each line terminator.
fn defines(text: &[u16]) -> Vec<String> {
    let blank = |u: &u16| *u == u16::from(b' ') || *u == u16::from(b'\t');
    let is_terminator = |u: u16| u == NL || u == CR || u == 0x2028 || u == 0x2029;
    let mut out = Vec::new();
    for at in 0..text.len() {
        if at > 0 && !is_terminator(text[at - 1]) {
            continue;
        }
        let mut i = at + text[at..].iter().take_while(|u| blank(u)).count();
        if text.get(i) != Some(&u16::from(b'#')) {
            continue;
        }
        i += 1;
        i += text[i..].iter().take_while(|u| blank(u)).count();
        let define: Vec<u16> = "define".encode_utf16().collect();
        if !text[i..].starts_with(&define) {
            continue;
        }
        i += define.len();
        let gap = text[i..].iter().take_while(|u| blank(u)).count();
        if gap == 0 {
            continue;
        }
        i += gap;
        let word_unit = |u: &u16| char::from_u32(u32::from(*u)).is_some_and(is_word);
        let first = text.get(i).and_then(|&u| char::from_u32(u32::from(u)));
        if !first.is_some_and(|c| c.is_ascii_alphabetic() || c == '_') {
            continue;
        }
        let len = text[i..].iter().take_while(|u| word_unit(u)).count();
        out.push(String::from_utf16_lossy(&text[i..i + len]));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{conditionals_of, defines, end_of_logical_line};

    fn units(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn a_conditional_runs_from_its_opening_directive_to_its_endif() {
        let text = units("#if A\nx\n#elif B\ny\n#else\nz\n#endif\n#ifdef OPEN\n");
        let found = conditionals_of(&text);
        assert_eq!(found.len(), 1);
        let words: Vec<&str> = found[0].iter().map(|d| d.word.as_str()).collect();
        assert_eq!(words, ["if", "elif", "else", "endif"]);
    }

    #[test]
    fn a_directive_in_a_comment_or_after_code_is_none() {
        let text = units("/* #if A */ x; // #if B\n\"#if\" #if C\n#endif\n");
        assert!(conditionals_of(&text).is_empty());
    }

    #[test]
    fn a_backslash_continues_a_logical_line() {
        let text = units("#if A \\\r\n  && B\nx");
        assert_eq!(end_of_logical_line(&text, 0), 15);
    }

    #[test]
    fn the_defines_of_a_dropped_group_are_read_line_by_line() {
        assert_eq!(
            defines(&units("#else\n  # define TWO 2\n#define\tX(a)\n#defineY\n")),
            ["TWO", "X"]
        );
    }
}
