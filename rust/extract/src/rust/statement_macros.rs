//! What a macro invocation written as a statement may add to its block (macros.html#macro-invocation):
//! an item, which hides an outer one of its name, or a local variable. Items a macro writes are found
//! by their names from outside it, and its local variables are not, unless their names come from its
//! input (macros-by-example.html#hygiene). A macro is found as the Reference finds one: first a
//! `macro_rules!` by its textual scope, then the standard library's (macros-by-example.html#scoping-exporting-and-importing).
use std::collections::{BTreeSet, HashMap, HashSet};

use tree_sitter::Node;

use super::conditions::{is_conditional, is_there_with, is_under_macro_use};
use super::keywords::is_name_token;
use super::paths::{plain, used};
use super::{MACRO_INVOCATION, MOD_ITEM, TOKEN_TREE, is_comment};
use crate::contract::{ExtractedExport, ModuleItem};
use crate::tree16::{Source16, children, end, named, start};

/// A `macro_rules!` macro (macros-by-example.html), one of its arms, and the parts of an arm.
pub(super) const MACRO_DEFINITION: &str = "macro_definition";
const MACRO_RULE: &str = "macro_rule";
const BINDING: &str = "token_binding_pattern";
const METAVARIABLE: &str = "metavariable";
const REPETITION: &str = "token_repetition";

/// The macros every module has from the standard library (names/preludes.html#macro_use-prelude and
/// the modules `std::prelude`) that expand to an expression, whatever their input: each is valid where
/// only an expression is, so none declares an item. Left out: `include` and `thread_local`, which
/// write items, `cfg_select`, which writes what its input does, and the unstable ones. `compile_error`
/// writes no code at all.
pub const STANDARD_EXPRESSIONS: &[&str] = &[
    "assert",
    "assert_eq",
    "assert_ne",
    "cfg",
    "column",
    "compile_error",
    "concat",
    "dbg",
    "debug_assert",
    "debug_assert_eq",
    "debug_assert_ne",
    "env",
    "eprint",
    "eprintln",
    "file",
    "format",
    "format_args",
    "include_bytes",
    "include_str",
    "line",
    "matches",
    "module_path",
    "option_env",
    "panic",
    "print",
    "println",
    "stringify",
    "todo",
    "unimplemented",
    "unreachable",
    "vec",
    "write",
    "writeln",
];
/// The words that start an item, or come right before its name (items.html); `macro_rules` and `macro`
/// declare a macro, which may replace one the rules here have read.
const ITEM_WORDS: &[&str] = &[
    "fn",
    "struct",
    "enum",
    "union",
    "type",
    "trait",
    "impl",
    "mod",
    "const",
    "static",
    "use",
    "extern",
    "macro_rules",
    "macro",
];
/// The fragments that may be a whole item (macros-by-example.html#metavariables).
const ITEM_FRAGMENTS: &[&str] = &["item", "stmt", "tt"];
/// The fragments of an expression: a macro invocation is one, and written as a statement it may
/// expand to an item.
const EXPRESSION_FRAGMENTS: &[&str] = &["expr", "expr_2021"];
/// The fragment that may be a keyword, `fn` included.
const IDENTIFIER_FRAGMENT: &str = "ident";
/// The words that may follow an identifier in an expression or a pattern.
const AFTER_IDENTIFIER: &[&str] = &["as", "in", "else"];
/// The key names in `ExtractedExport::Item` a file's macros are given to the resolver under, where a
/// module's path would be: no module has such a name.
pub const DEFINES: &str = "!defines";
/// The modules under a `#[macro_use]`, whose macros the code after them has; with no name, a crate's.
pub const MACRO_USE: &str = "!macro_use";
/// The standard library's macros that an edge of the file `RESTS_ON_STANDARD` rests on.
pub const ASSUMES: &str = "!assumes";
/// The bit of `ExtractedEdge::unless_included` of an edge that is proven only while the macros the
/// file assumes to be the standard library's are; the first bit is the one of an `include!`.
pub const RESTS_ON_STANDARD: u32 = 2;

/// What a statement may add to the names of its block.
#[derive(Default)]
pub(super) struct Added {
    /// Whether it may declare an item.
    pub items: bool,
    /// The names it may bind as local variables: those of its input.
    pub locals: HashSet<String>,
    /// The standard library's macros this rests on.
    pub standard: BTreeSet<&'static str>,
}

/// What the arms of a macro may do besides, whatever its input is.
#[derive(Default, Clone)]
struct Effect {
    items: bool,
    /// It writes an expression of its input as a statement.
    writes_expression: bool,
    /// It binds a local variable with a pattern its input gives.
    binds: bool,
    standard: BTreeSet<&'static str>,
}

impl Effect {
    fn add(&mut self, other: Effect) {
        self.items |= other.items;
        self.writes_expression |= other.writes_expression;
        self.binds |= other.binds;
        self.standard.extend(other.standard);
    }
}

/// The macros a file writes, and the imports that may give it others.
#[derive(Default)]
pub(super) struct Macros<'t> {
    definitions: Vec<Node<'t>>,
    /// The names the file's `use` declarations bring in, wherever they are.
    imported: HashSet<String>,
    /// The `#[macro_use]` lines that take in another file's or crate's macros, each with its module's
    /// name, none for a crate's.
    taken_in: Vec<(Node<'t>, String)>,
    /// The names of the macros that the tokens of another macro define, which no rule here reads.
    made: BTreeSet<String>,
}

/// The effect of each macro read for one statement, by its definition; None while it is being read.
type Effects = HashMap<usize, Option<Effect>>;

/// A token of an arm's body, those of a repetition among them.
#[derive(Clone, Copy)]
enum Token<'t> {
    One(Node<'t>),
    /// Where a repetition starts or ends: its tokens may come after themselves, or not at all.
    Edge,
}

fn flat<'t>(tree: Node<'t>, into: &mut Vec<Token<'t>>) {
    let tokens = children(tree);
    // Within the delimiters; a repetition is `$(…)`, then its separator and its operator.
    let open = usize::from(tree.kind() == REPETITION) + 1;
    let close = tokens
        .iter()
        .rposition(|t| matches!(t.kind(), ")" | "]" | "}"))
        .unwrap_or(tokens.len());
    for &token in tokens.get(open..close).unwrap_or_default() {
        if token.kind() == REPETITION {
            into.push(Token::Edge);
            flat(token, into);
            into.push(Token::Edge);
        } else if !is_comment(token) {
            into.push(Token::One(token));
        }
    }
}

/// Whether the tokens of `tree`, at any depth, hold a macro invocation.
fn calls_macro(tree: Node<'_>, src: &Source16) -> bool {
    let tokens = children(tree);
    let calls = tokens
        .windows(3)
        .any(|t| is_name_token(t[0], src) && t[1].kind() == "!" && t[2].kind() == TOKEN_TREE);
    calls
        || tokens
            .iter()
            .any(|t| t.child_count() > 0 && calls_macro(*t, src))
}

/// Every identifier of a token tree.
fn identifiers(tree: Node<'_>, src: &Source16, into: &mut HashSet<String>) {
    for token in children(tree) {
        if token.child_count() > 0 {
            identifiers(token, src, into);
        } else if is_name_token(token, src) {
            into.insert(src.text(token));
        }
    }
}

impl<'t> Macros<'t> {
    /// Keeps what `node`, a node of the file, says of the macros there are.
    pub fn read(&mut self, node: Node<'t>, src: &Source16) {
        match node.kind() {
            MACRO_DEFINITION => self.definitions.push(node),
            "use_declaration" => {
                let names = used(node, src).into_iter().filter_map(|u| u.name);
                self.imported.extend(names.map(|name| plain(&name)));
            }
            MOD_ITEM if node.child_by_field_name("body").is_none() => {
                if is_under_macro_use(node, src) {
                    let name = node.child_by_field_name("name").map(|n| src.text(n));
                    self.taken_in.push((node, plain(&name.unwrap_or_default())));
                }
            }
            "extern_crate_declaration" if is_under_macro_use(node, src) => {
                let name = node.child_by_field_name("name").map(|n| src.text(n));
                if !matches!(name.as_deref(), Some("std" | "core" | "alloc")) {
                    self.taken_in.push((node, String::new()));
                }
            }
            TOKEN_TREE => {
                let tokens = children(node);
                let made = tokens.windows(3).filter(|t| {
                    t[1].kind() == "!"
                        && is_name_token(t[2], src)
                        && src.text(t[0]) == "macro_rules"
                });
                self.made.extend(made.map(|t| plain(&src.text(t[2]))));
            }
            _ => {}
        }
    }

    /// What the file's macros say to the other files, and which of theirs it rests on.
    pub fn given(&self, assumed: &BTreeSet<&'static str>, src: &Source16) -> Vec<ExtractedExport> {
        let defined: BTreeSet<String> = self
            .definitions
            .iter()
            .filter(|d| d.parent().is_some_and(super::is_module_scope))
            .filter_map(|d| d.child_by_field_name("name").map(|n| plain(&src.text(n))))
            .chain(self.made.iter().cloned())
            .filter(|name| STANDARD_EXPRESSIONS.contains(&name.as_str()))
            .collect();
        let taken: BTreeSet<String> = self.taken_in.iter().map(|(_, n)| n.clone()).collect();
        let under = |module: &str, name: String| ExtractedExport::Item {
            module: module.to_string(),
            name,
            is: ModuleItem::Open,
        };
        let defined = defined.into_iter().map(|name| under(DEFINES, name));
        let taken = taken.into_iter().map(|name| under(MACRO_USE, name));
        let assumed = assumed.iter().map(|name| under(ASSUMES, name.to_string()));
        defined.chain(taken).chain(assumed).collect()
    }

    /// What the macro invocation `call`, a statement, may add to its block.
    pub fn added_by(&self, call: Node<'t>, src: &Source16) -> Added {
        let open = Added {
            items: true,
            ..Added::default()
        };
        let input = named(call).into_iter().find(|c| c.kind() == TOKEN_TREE);
        let (Some(name), Some(input)) = (call.child_by_field_name("macro"), input) else {
            return open;
        };
        debug_assert_eq!(call.kind(), MACRO_INVOCATION);
        if name.kind() != "identifier" {
            return open;
        }
        let effect = self.effect_of(&plain(&src.text(name)), call, src, &mut Effects::new());
        if effect.items || (effect.writes_expression && calls_macro(input, src)) {
            return open;
        }
        let mut locals = HashSet::new();
        if effect.binds {
            identifiers(input, src, &mut locals);
        }
        Added {
            items: false,
            locals,
            standard: effect.standard,
        }
    }

    /// What the macro `name` may do where `at` calls it. The names a macro writes, those of other
    /// macros included, are looked up where it is called (macros-by-example.html#hygiene). One
    /// that calls itself adds nothing by that, but what the input of that call may expand to.
    fn effect_of(&self, name: &str, at: Node<'t>, src: &Source16, read: &mut Effects) -> Effect {
        let any = Effect {
            items: true,
            ..Effect::default()
        };
        let Some(found) = self.in_scope(name, at, src) else {
            return any;
        };
        if found.is_empty() {
            let standard = STANDARD_EXPRESSIONS.iter().find(|n| **n == name);
            return match standard.filter(|_| !self.imported.contains(name)) {
                Some(name) => Effect {
                    standard: BTreeSet::from([*name]),
                    ..Effect::default()
                },
                None => any,
            };
        }
        let mut whole = Effect::default();
        for definition in found {
            let effect = match read.get(&definition.id()) {
                Some(Some(effect)) => effect.clone(),
                Some(None) => Effect {
                    writes_expression: true,
                    ..Effect::default()
                },
                None => {
                    read.insert(definition.id(), None);
                    let mut effect = Effect {
                        items: definition.has_error(),
                        ..Effect::default()
                    };
                    for rule in named(definition) {
                        if rule.kind() == MACRO_RULE {
                            effect.add(self.effect_of_arm(rule, at, src, read));
                        }
                    }
                    read.insert(definition.id(), Some(effect.clone()));
                    effect
                }
            };
            whole.add(effect);
        }
        whole
    }

    /// The `macro_rules!` of the file that `name` may be at `at`, the nearest first, up to one that
    /// every build has; none when the file has none there. None where another file may hold a nearer
    /// one, or the one of some build.
    fn in_scope(&self, name: &str, at: Node<'t>, src: &Source16) -> Option<Vec<Node<'t>>> {
        // The place a definition is in scope from, and the node it is in scope to the end of.
        let reach = |item: Node<'t>| -> Option<(Node<'t>, Node<'t>)> {
            let (mut item, mut holder) = (item, item.parent()?);
            // Past the module that holds it, when that is under `#[macro_use]`.
            while let Some(module) = holder.parent().filter(|m| m.kind() == MOD_ITEM) {
                if !is_under_macro_use(module, src) {
                    break;
                }
                (item, holder) = (module, module.parent()?);
            }
            Some((item, holder))
        };
        let covers = |item: Node<'t>| {
            reach(item).is_some_and(|(item, holder)| {
                end(item) <= start(at) && start(at) < end(holder) && start(holder) <= start(at)
            })
        };
        let mut found: Vec<Node<'t>> = self
            .definitions
            .iter()
            .copied()
            .filter(|d| {
                let written = d.child_by_field_name("name");
                written.is_some_and(|n| plain(&src.text(n)) == name) && covers(*d)
            })
            .collect();
        found.sort_by_key(|d| std::cmp::Reverse(start(*d)));
        if self.made.contains(name) {
            return None;
        }
        let Some(nearest) = found.first() else {
            return Some(found);
        };
        let hides =
            |(line, _): &(Node<'t>, String)| start(*line) > start(*nearest) && covers(*line);
        if self.taken_in.iter().any(hides) {
            return None;
        }
        let in_every_build = |definition: Node<'t>| {
            let modules = reach(definition).map(|(item, _)| item);
            [Some(definition), modules]
                .into_iter()
                .flatten()
                .all(|item| !is_conditional(item, src) || is_there_with(item, at, src))
        };
        let last = found.iter().position(|d| in_every_build(*d))?;
        found.truncate(last + 1);
        Some(found)
    }

    /// What one arm may do. Only its outermost tokens are statements of the block: what is written in
    /// braces is a block of its own, and in parentheses or brackets an expression.
    fn effect_of_arm(
        &self,
        rule: Node<'t>,
        at: Node<'t>,
        src: &Source16,
        read: &mut Effects,
    ) -> Effect {
        let mut effect = Effect::default();
        let (Some(pattern), Some(body)) = (
            rule.child_by_field_name("left"),
            rule.child_by_field_name("right"),
        ) else {
            effect.items = true;
            return effect;
        };
        let mut fragments = HashMap::new();
        fragments_of(pattern, src, &mut fragments);
        let mut tokens = Vec::new();
        flat(body, &mut tokens);
        let node = |i: usize| match tokens.get(i) {
            Some(Token::One(node)) => Some(*node),
            _ => None,
        };
        let text = |i: usize| {
            node(i)
                .filter(|n| n.kind() != TOKEN_TREE)
                .map(|n| src.text(n))
        };
        let is_braced = |n: Node<'_>| n.child(0).is_some_and(|open| open.kind() == "{");
        // Whether a statement may start at a token, by the one before it.
        let starts = |i: usize| {
            let Some(before) = i.checked_sub(1) else {
                return true;
            };
            let Some(token) = node(before) else {
                return true;
            };
            match token.kind() {
                ";" | METAVARIABLE => true,
                // A block, or an attribute.
                TOKEN_TREE => {
                    let mark = before.checked_sub(1).and_then(text);
                    is_braced(token) || mark.as_deref() == Some("#")
                }
                _ => false,
            }
        };
        for i in 0..tokens.len() {
            let Some(token) = node(i) else { continue };
            if token.kind() == TOKEN_TREE {
                continue;
            }
            let word = src.text(token);
            if ITEM_WORDS.contains(&word.as_str()) {
                effect.items = true;
            }
            if word == "let" {
                let pattern = (i + 1..tokens.len())
                    .take_while(|j| !matches!(text(*j).as_deref(), Some("=" | ":" | ";")));
                effect.binds |= pattern
                    .filter_map(node)
                    .any(|part| src.text(part).contains('$'));
            }
            if token.kind() == METAVARIABLE {
                let fragment = fragments.get(&word).map(String::as_str);
                if fragment.is_some_and(|f| ITEM_FRAGMENTS.contains(&f)) {
                    effect.items = true;
                }
                if fragment.is_some_and(|f| EXPRESSION_FRAGMENTS.contains(&f)) && starts(i) {
                    effect.writes_expression = true;
                }
                // `$word $name(…) { … }` is a function when `$word` is `fn`.
                if fragment == Some(IDENTIFIER_FRAGMENT) {
                    effect.items |= match tokens.get(i + 1) {
                        Some(Token::Edge) => true,
                        Some(Token::One(next)) if next.kind() == TOKEN_TREE => {
                            starts(i) && is_braced(*next)
                        }
                        Some(Token::One(next)) => {
                            let after = src.text(*next);
                            next.kind() == METAVARIABLE
                                || next.kind().ends_with("_literal")
                                || (is_name_token(*next, src)
                                    && !AFTER_IDENTIFIER.contains(&after.as_str()))
                        }
                        None => false,
                    };
                }
            }
            let input = node(i + 2).filter(|n| n.kind() == TOKEN_TREE);
            let Some(input) = input.filter(|_| text(i + 1).as_deref() == Some("!")) else {
                continue;
            };
            // The path of the macro starts at its first name.
            let mut first = i;
            while first >= 2 && text(first - 1).as_deref() == Some("::") {
                first -= 2;
            }
            let is_path = first != i || (i > 0 && text(i - 1).as_deref() == Some("::"));
            if !starts(first) {
                continue;
            }
            if is_path || !is_name_token(token, src) {
                effect.items = true;
                continue;
            }
            let inner = self.effect_of(&plain(&word), at, src, read);
            effect.items |= inner.writes_expression && calls_macro(input, src);
            effect.add(inner);
        }
        effect
    }
}

/// The fragment each metavariable of an arm's pattern takes, `$x` of `$x:expr`.
fn fragments_of(pattern: Node<'_>, src: &Source16, into: &mut HashMap<String, String>) {
    for part in children(pattern) {
        if part.kind() == BINDING {
            let field = |name: &str| part.child_by_field_name(name).map(|n| src.text(n));
            if let (Some(name), Some(fragment)) = (field("name"), field("type")) {
                into.insert(name, fragment);
            }
        } else if part.child_count() > 0 {
            fragments_of(part, src, into);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::extract_rust;
    use super::{ASSUMES, DEFINES, MACRO_USE, RESTS_ON_STANDARD};
    use crate::contract::{ExtractedExport, Extraction};

    const OUTER: &str = "fn helper() -> u8 { 1 }\n";

    /// What a call of `helper`, an item of the file, after the statements `written` is proven by:
    /// None when it is not, else what it rests on.
    fn proof(macros: &str, written: &str) -> Option<u32> {
        let text = format!("{OUTER}{macros}\nfn f() {{\n{written}\nhelper();\n}}\n");
        let Extraction { edges, symbols, .. } = extract_rust("src/lib.rs", &text).expect("parsed");
        let mut calls = edges.iter().filter(|e| {
            e.kind == "calls"
                && e.in_macro.is_none()
                && e.dst_name == "helper"
                && symbols[e.src].qualified_name == "f"
        });
        let call = calls.next_back().expect("the call");
        call.target.map(|_| call.unless_included.unwrap_or(0))
    }

    #[test]
    fn a_standard_macro_that_writes_an_expression_hides_no_item() {
        for written in [
            "println!(\"x\");",
            "assert_eq!(1, 1);",
            "debug_assert!(true);",
            "write!(w, \"x\").unwrap();\nwriteln!(w);",
            "panic!();",
            "vec![1];",
            "println! { \"x\" }",
            "{ println!(); }\nprintln!();",
        ] {
            assert_eq!(proof("", written), Some(RESTS_ON_STANDARD), "{written}");
        }
        assert_eq!(proof("", ""), Some(0));
    }

    #[test]
    fn a_macro_that_may_declare_an_item_hides_each_name_the_block_does_not_declare() {
        for written in [
            "info!(\"x\");",
            "log::info!(\"x\");",
            "thread_local! { static A: u8 = 1; }",
            "include!(\"a.rs\");",
            "cfg_select! { _ => { fn helper() {} } }",
        ] {
            assert_eq!(proof("", written), None, "{written}");
        }
        assert_eq!(proof("", "info!(\"x\");\nfn helper() {}"), Some(0));
    }

    #[test]
    fn a_standard_name_the_file_defines_or_imports_is_read_as_that_macro() {
        let own = |body: &str| format!("macro_rules! println {{ () => {{ {body} }} }}");
        assert_eq!(proof(&own("fn helper() -> u8 { 2 }"), "println!();"), None);
        assert_eq!(proof(&own("1;"), "println!();"), Some(0));
        assert_eq!(proof("use other::println;", "println!();"), None);
        assert_eq!(proof("use other::say as println;", "println!();"), None);
        assert_eq!(
            proof(
                "make! { macro_rules! println { () => { fn helper() {} } } }",
                "println!();"
            ),
            None
        );
    }

    #[test]
    fn a_macro_of_the_file_hides_nothing_when_no_arm_may_write_an_item() {
        let of = |arms: &str| format!("macro_rules! m {{ {arms} }}");
        for (arms, call) in [
            ("() => { 1; }", "m!();"),
            ("() => {{ fn helper() {} helper() }}", "m!();"),
            ("() => { if x { fn helper() {} } }", "m!();"),
            ("($e:expr) => { let x = $e; }", "m!(it!());"),
            ("($e:expr) => { $e; }", "m!(1 != 2);"),
            ("($($e:expr),*) => { $( $e; )* }", "m!(1, !a);"),
            ("($($t:tt)*) => { f($($t)*); }", "m!(fn helper() {});"),
            ("($i:item) => {{ $i }}", "m!(fn helper() {});"),
            ("($x:ident) => { $x += 1; for $x in y {} }", "m!(a);"),
            ("($x:ident) => { $x as u8; $x.y(); }", "m!(a);"),
            ("() => { let x = other!(); }", "m!();"),
            ("(a) => { m!(); }; () => { 1 }", "m!(a);"),
        ] {
            assert_eq!(proof(&of(arms), call), Some(0), "{arms}");
        }
        // A macro it writes as a statement is read in its turn.
        assert_eq!(
            proof(&of("() => { println!(); }"), "m!();"),
            Some(RESTS_ON_STANDARD)
        );
    }

    #[test]
    fn a_macro_of_the_file_with_an_arm_that_may_write_an_item_hides_the_names() {
        let of = |arms: &str| format!("macro_rules! m {{ {arms} }}");
        for (arms, call) in [
            ("() => { fn helper() {} }", "m!();"),
            ("() => { 1; }; (a) => { const helper: u8 = 1; }", "m!();"),
            ("() => { use other::helper; }", "m!();"),
            ("($i:item) => { $i }", "m!(fn helper() {});"),
            ("($s:stmt) => { $s; }", "m!(fn helper() {});"),
            ("($($t:tt)*) => { $($t)* }", "m!(fn helper() {});"),
            ("($k:ident $n:ident) => { $k $n() {} }", "m!(fn helper);"),
            ("($e:expr) => { $e; }", "m!(it!());"),
            ("($e:expr) => { 1; $e }", "m!({ it!() });"),
            ("() => { unknown!(); }", "m!();"),
            ("() => { { 1 } $crate::unknown!(); }", "m!();"),
            ("($m:ident) => { $m!(); }", "m!(it);"),
            ("() => { #[a] unknown! {} }", "m!();"),
            ("() => { macro_rules! println { () => {} } }", "m!();"),
        ] {
            assert_eq!(proof(&of(arms), call), None, "{arms}");
        }
    }

    #[test]
    fn a_macro_of_the_file_is_found_by_its_textual_scope() {
        let m = "macro_rules! m { () => { 1; } }";
        let item = "macro_rules! m { () => { fn helper() {} } }";
        assert_eq!(proof("", &format!("m!();\n{m}")), None);
        assert_eq!(proof("", &format!("{{ {m} }}\nm!();")), None);
        assert_eq!(proof(&format!("mod a {{ {m} }}"), "m!();"), None);
        assert_eq!(
            proof(&format!("#[macro_use]\nmod a {{ {m} }}"), "m!();"),
            Some(0)
        );
        assert_eq!(proof(&format!("{item}\n{m}"), "m!();"), Some(0));
        assert_eq!(proof(&format!("{m}\n{item}"), "m!();"), None);
        assert_eq!(proof(item, &format!("{m}\nm!();")), Some(0));
        assert_eq!(proof(&format!("{m}\n#[macro_use]\nmod a;"), "m!();"), None);
        assert_eq!(
            proof(&format!("#[macro_use]\nmod a;\n{m}"), "m!();"),
            Some(0)
        );
        // Some build has another macro of the name, or none.
        assert_eq!(proof(&format!("#[cfg(unix)]\n{m}"), "m!();"), None);
        assert_eq!(proof(&format!("{item}\n#[cfg(unix)]\n{m}"), "m!();"), None);
        assert_eq!(proof(&format!("{m}\n#[cfg(unix)]\n{m}"), "m!();"), Some(0));
    }

    #[test]
    fn a_local_variable_a_macro_names_from_its_input_hides_the_item_of_that_name_alone() {
        let bind = "macro_rules! bind { ($x:ident) => { let $x = 1; } }";
        assert_eq!(proof(bind, "bind!(helper);"), None);
        assert_eq!(proof(bind, "bind!(other);"), Some(0));
        let own = "macro_rules! own { ($e:expr) => { let helper = $e; } }";
        assert_eq!(proof(own, "own!(helper);"), Some(0));
        let through = format!("{bind}\nmacro_rules! m {{ ($y:ident) => {{ bind!($y); }} }}");
        assert_eq!(proof(&through, "m!(helper);"), None);
    }

    #[test]
    fn a_file_gives_the_standard_names_it_defines_and_those_it_rests_on() {
        let given = |text: &str| -> Vec<String> {
            let Extraction { exports, .. } = extract_rust("src/lib.rs", text).expect("parsed");
            let of_macros = exports.iter().filter_map(|e| match e {
                ExtractedExport::Item { module, name, .. }
                    if [ASSUMES, DEFINES, MACRO_USE].contains(&module.as_str()) =>
                {
                    Some(format!("{module} {name}"))
                }
                _ => None,
            });
            of_macros.collect()
        };
        let text = "#[macro_use] extern crate log;\n#[macro_use] extern crate std;\n#[macro_use] mod own;\nmod other;\nmacro_rules! vec { () => {} }\nmacro_rules! mine { () => {} }\nfn g() {}\nfn f() { println!(); g(); { assert!(x); } todo!(); }\nfn h() { dbg!(); nothing(); }\n";
        assert_eq!(
            given(text),
            [
                "!defines vec",
                "!macro_use ",
                "!macro_use own",
                "!assumes println",
                "!assumes todo"
            ]
        );
        assert_eq!(given("fn f() { println!(); }\n"), [""; 0]);
    }
}
