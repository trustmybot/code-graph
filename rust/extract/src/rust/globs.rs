//! What the glob imports of a module give under a name that no scope around the name declares, where
//! they lead to a module of the same file, as `use super::*;` in an inline module does
//! (items/use-declarations.html#glob-imports). It is the rule the resolver follows for a type from
//! file to file (rust/resolve/src/rust_modules/types.rs): one source alone gives the name, and
//! nothing else there may.
use tree_sitter::Node;

use super::conditions::{is_conditional, is_placed, is_there_with};
use super::paths::{OWN_MODULE, PARENT_MODULE, plain, seen_by, used};
use super::{
    BLOCK, Binding, MOD_ITEM, PRELUDE_TYPES, PRELUDE_VALUES, RustFile, Space, field_text,
    is_module_scope, scope_of, sole,
};
use crate::contract::Seen;
use crate::tree16::{ancestors, end, named, start};

/// What a module gives under a name.
#[derive(Clone, Copy)]
enum Given<'t> {
    /// The item, and whether it is proven `unless_included`.
    Is(Binding<'t>, bool),
    Not,
    /// It may give one that is not known.
    Unknown,
}

/// What a glob takes its names from.
enum Source<'t> {
    /// A module of the file, by the node that holds its items.
    Module(Node<'t>),
    Enum(Node<'t>),
}

/// The module around the one whose items `holder` holds; None for the file's own.
fn module_around(holder: Node<'_>) -> Option<Node<'_>> {
    ancestors(holder).find(|n| is_module_scope(*n))
}

fn is_in(node: Node<'_>, holder: Node<'_>) -> bool {
    start(holder) <= start(node) && end(node) <= end(holder)
}

/// Whether each of the modules `importers` may name what the module `holder` has with the visibility
/// `seen` (visibility-and-privacy.html); None when it is not known. Each is of this file.
fn is_seen(seen: Seen, holder: Node<'_>, importers: &[Node<'_>]) -> Option<bool> {
    let within = match seen {
        Seen::Everywhere | Seen::InCrate => return Some(true),
        Seen::Unproven => return None,
        Seen::Inside => holder,
        Seen::Around => match module_around(holder) {
            Some(outer) => outer,
            None => return Some(true),
        },
    };
    Some(importers.iter().all(|by| is_in(*by, within)))
}

impl<'t> RustFile<'_, 't> {
    /// The module whose globs may give `name`, read at `node`: no scope from there to it declares the
    /// name, and none nearer may hold it.
    pub(super) fn glob_holder(
        &mut self,
        node: Node<'t>,
        name: &str,
        space: Space,
    ) -> Option<Node<'t>> {
        let src = self.src;
        for holder in ancestors(node) {
            let is_module = is_module_scope(holder);
            if holder.kind() != BLOCK && !is_module {
                continue;
            }
            let scope = self
                .scopes
                .entry(holder.id())
                .or_insert_with(|| scope_of(holder, src, &self.macros));
            let may_hold = scope.may_hold(name, space);
            if !scope.named(name, space).is_empty() || (may_hold && !is_module) {
                return None;
            }
            if is_module {
                return (!scope.globs.is_empty()).then_some(holder);
            }
            self.assumed_here.extend(&scope.standard);
        }
        None
    }

    /// The item of this file that a glob import of the module around `node` gives as `name` there,
    /// and whether it is proven `unless_included`; None when another source may give the name.
    pub(super) fn given_by_glob(
        &mut self,
        node: Node<'t>,
        name: &str,
        space: Space,
    ) -> Option<(Binding<'t>, bool)> {
        let holder = self.glob_holder(node, name, space)?;
        match self.globs_of(holder, node, name, space, &[]) {
            Given::Is(item, alone) => Some((item, alone)),
            Given::Not | Given::Unknown => None,
        }
    }

    /// What the globs of the module `holder` give to each of `importers`, the modules whose globs led
    /// to it, or with none to the code at `at`.
    fn globs_of(
        &mut self,
        holder: Node<'t>,
        at: Node<'t>,
        name: &str,
        space: Space,
        importers: &[Node<'t>],
    ) -> Given<'t> {
        let scope = &self.scopes[&holder.id()];
        // A macro in an item's place may declare the name.
        if !scope.macros.is_empty() {
            return Given::Unknown;
        }
        let src = self.src;
        let prelude = match space {
            Space::Values => PRELUDE_VALUES,
            Space::Types => PRELUDE_TYPES,
        };
        let mut found = Given::Not;
        for declaration in scope.globs.clone() {
            match is_seen(seen_by(declaration, src), holder, importers) {
                Some(true) => {}
                Some(false) => continue,
                None => return Given::Unknown,
            }
            let some_builds =
                is_conditional(declaration, src) && !is_there_with(declaration, at, src);
            let globs = used(declaration, src).into_iter();
            for glob in globs.filter(|u| u.name.is_none()) {
                let given = match self.glob_source(holder, &glob.path, at) {
                    Some(Source::Module(source)) => {
                        let importers = [importers, &[holder]].concat();
                        self.module_gives(source, at, name, space, &importers)
                    }
                    Some(Source::Enum(item)) if !self.has_variant(item, name) => Given::Not,
                    _ => Given::Unknown,
                };
                found = match (given, found) {
                    (Given::Not, _) => found,
                    (Given::Is(..), Given::Not) if some_builds && prelude.contains(&name) => {
                        Given::Unknown
                    }
                    (Given::Is(..), Given::Not) => given,
                    (Given::Is(one, _), Given::Is(other, _))
                        if one.item().is_some()
                            && one.item().map(|n| n.id()) == other.item().map(|n| n.id()) =>
                    {
                        found
                    }
                    _ => return Given::Unknown,
                };
            }
        }
        found
    }

    /// What the module whose items `holder` holds gives to each of `importers`.
    fn module_gives(
        &mut self,
        holder: Node<'t>,
        at: Node<'t>,
        name: &str,
        space: Space,
        importers: &[Node<'t>],
    ) -> Given<'t> {
        // A glob that leads back to a module on the way gives it nothing more.
        if importers.iter().any(|by| by.id() == holder.id()) {
            return Given::Not;
        }
        let src = self.src;
        let scope = self
            .scopes
            .entry(holder.id())
            .or_insert_with(|| scope_of(holder, src, &self.macros));
        let one = match scope.named(name, space) {
            [] => return self.globs_of(holder, at, name, space, importers),
            items => match sole(items) {
                Some(one) => one,
                None => return Given::Unknown,
            },
        };
        let Some(item) = one.item() else {
            return Given::Unknown;
        };
        match is_seen(seen_by(item, src), holder, importers) {
            Some(true) => {}
            Some(false) => return Given::Not,
            None => return Given::Unknown,
        }
        if !one.may_be_missing(at, src) {
            return Given::Is(one, false);
        }
        // In the builds without the item, another source may give the name.
        let in_prelude = match space {
            Space::Values => PRELUDE_VALUES.contains(&name),
            Space::Types => PRELUDE_TYPES.contains(&name),
        };
        if scope.open || in_prelude {
            return Given::Unknown;
        }
        Given::Is(one, holder.kind() == "source_file")
    }

    /// The module or the enum of this file that a glob's path, written in the module `holder`, names:
    /// one that starts at `self` or `super`, whatever the edition (items/use-declarations.html#use-paths).
    fn glob_source(
        &mut self,
        holder: Node<'t>,
        path: &[String],
        at: Node<'t>,
    ) -> Option<Source<'t>> {
        let src = self.src;
        let mut module = holder;
        let mut names = path.iter().peekable();
        if names.peek().is_some_and(|name| *name == OWN_MODULE) {
            names.next();
        } else if names.peek().is_none_or(|name| *name != PARENT_MODULE) {
            return None;
        }
        while names.next_if(|name| *name == PARENT_MODULE).is_some() {
            module = module_around(module)?;
        }
        while let Some(name) = names.next() {
            let scope = self
                .scopes
                .entry(module.id())
                .or_insert_with(|| scope_of(module, src, &self.macros));
            let found = sole(scope.named(name, Space::Types))?;
            if found.may_be_missing(at, src) {
                return None;
            }
            match found {
                Binding::Module(item) if !is_placed(item, src) => {
                    debug_assert_eq!(item.kind(), MOD_ITEM);
                    module = item.child_by_field_name("body")?;
                }
                Binding::Enum(item) if names.peek().is_none() => return Some(Source::Enum(item)),
                _ => return None,
            }
        }
        Some(Source::Module(module))
    }

    /// Whether the enum `item` has a variant of the name.
    fn has_variant(&self, item: Node<'t>, name: &str) -> bool {
        let body = item.child_by_field_name("body").unwrap_or(item);
        let mut variants = named(body).into_iter();
        variants
            .any(|v| field_text(v, "name", self.src).is_some_and(|own| plain(&own) == plain(name)))
    }
}

#[cfg(test)]
mod tests {
    use super::super::extract_rust;
    use crate::contract::Extraction;

    /// What the call `written` in `f` of the inline module `m` of `text`, where `@` stands for that
    /// function, names: the symbol of the file, or the module and the name in it.
    fn named_by(text: &str, written: &str) -> String {
        let text = text.replace('@', &format!("fn f() {{ {written}; }}"));
        let Extraction { edges, symbols, .. } = extract_rust("src/lib.rs", &text).expect("parsed");
        let call = edges.iter().find(|e| {
            matches!(e.kind.as_str(), "calls" | "references")
                && symbols[e.src].qualified_name.ends_with("m.f")
        });
        let Some(call) = call else {
            return String::new();
        };
        match (call.target, call.key.as_ref(), call.hint.as_ref()) {
            (Some(row), ..) => format!(
                "{}:{}",
                symbols[row].qualified_name, symbols[row].start_line
            ),
            (None, Some(path), _) => path.join(" "),
            (None, None, Some(module)) if call.kind == "references" => {
                format!("{module} {}", call.dst_name)
            }
            _ => String::new(),
        }
    }

    #[test]
    fn a_glob_of_the_module_around_gives_its_items_and_its_imports() {
        let within = |outer: &str| format!("{outer}\nmod m {{ use super::*; @ }}\n");
        assert_eq!(named_by(&within("fn a() {}"), "a()"), "a:1");
        assert_eq!(named_by(&within("const A: u8 = 1;"), "A"), "A:1");
        assert_eq!(named_by(&within("struct A(u8);"), "A(1)"), "A:1");
        assert_eq!(named_by(&within("enum E { A(u8) }"), "E::A(1)"), "E:1");
        assert_eq!(named_by(&within("use crate::b::a;"), "a()"), "crate::b a");
        assert_eq!(named_by(&within("mod b;"), "b::a()"), "self::b a");
        assert_eq!(named_by(&within("use other::a;"), "a()"), "");
        assert_eq!(named_by(&within(""), "a()"), "");
        // The prelude's name is hidden by a glob's.
        assert_eq!(named_by(&within("fn drop() {}"), "drop()"), "drop:1");
    }

    #[test]
    fn a_nearer_name_comes_before_a_globs() {
        let text = "fn a() {}\nmod m {\nuse super::*;\nfn a() {}\n@ }\n";
        assert_eq!(named_by(text, "a()"), "m.a:4");
        assert_eq!(named_by(text, "fn a() {} a()"), "a:5");
        assert_eq!(named_by(text, "let a = 1; a()"), "");
        let text = "fn a() {}\nmod m { use super::*; use crate::b::a; @ }\n";
        assert_eq!(named_by(text, "a()"), "crate::b a");
    }

    #[test]
    fn another_source_that_may_give_the_name_leaves_it_unproven() {
        let beside = |more: &str| format!("fn a() {{}}\nmod m {{ use super::*; @ {more} }}\n");
        for more in [
            "use std::io::prelude::*;",
            "use crate::b::*;",
            "make!();",
            "use super::n::*; }\nmod n { pub fn a() {} ",
        ] {
            assert_eq!(named_by(&beside(more), "a()"), "", "{more}");
        }
        for more in [
            "use self::E::*; enum E { B(u8) }",
            "use super::n::*; }\nmod n { fn a() {} pub fn b() {} ",
        ] {
            assert_eq!(named_by(&beside(more), "a()"), "a:1", "{more}");
        }
        assert_eq!(
            named_by(&beside("use self::E::*; enum E { a(u8) }"), "a()"),
            ""
        );
        assert_eq!(named_by(&beside(""), "info!(); a()"), "");
        assert_eq!(named_by(&beside(""), "println!(); a()"), "a:1");
        // A name the module around does not write, beside a macro or a glob there.
        let around = |more: &str| format!("{more}\nmod m {{ use super::*; @ }}\n");
        assert_eq!(named_by(&around("make!();"), "a()"), "");
        assert_eq!(named_by(&around("use crate::b::*;"), "a()"), "");
        assert_eq!(named_by(&around("make!();\nfn a() {}"), "a()"), "a:2");
    }

    #[test]
    fn a_glob_is_followed_through_the_modules_of_the_file() {
        let text = "fn a() {}\nmod n { use super::*; mod m { use super::*; @ } }\n";
        assert_eq!(named_by(text, "a()"), "a:1");
        let text = "mod n { pub fn a() {} }\nmod m { use super::n::*; @ }\n";
        assert_eq!(named_by(text, "a()"), "n.a:1");
        let text = "mod n { fn a() {} }\nmod m { use super::n::*; @ }\n";
        assert_eq!(named_by(text, "a()"), "");
        let text = "mod m { use self::n::*; @ mod n { pub(super) fn a() {} } }\n";
        assert_eq!(named_by(text, "a()"), "m.n.a:1");
        // The parent's own glob of a module that leads back.
        let text = "use self::m::*;\nfn a() {}\nmod m { use super::*; @ }\n";
        assert_eq!(named_by(text, "a()"), "a:2");
        // Out of the file, and a path an edition before 2018 starts elsewhere.
        assert_eq!(named_by("mod m { use super::super::*; @ }\n", "a()"), "");
        let text = "mod m { use n::*; @ mod n { pub fn a() {} } }\n";
        assert_eq!(named_by(text, "a()"), "");
    }

    #[test]
    fn an_item_some_builds_leave_out_is_given_where_nothing_else_may_be() {
        let within = |outer: &str| format!("{outer}\n#[cfg(test)]\nmod m {{ use super::*; @ }}\n");
        let test_only = "#[cfg(test)] fn a() {}";
        assert_eq!(named_by(&within(test_only), "a()"), "a:1");
        let of_unix = "#[cfg(unix)] fn a() {}";
        assert_eq!(named_by(&within(of_unix), "a()"), "a:1");
        let beside = format!("use crate::b::*; {of_unix}");
        assert_eq!(named_by(&within(&beside), "a()"), "");
        let pair = format!("{of_unix} #[cfg(windows)] fn a() {{}}");
        assert_eq!(named_by(&within(&pair), "a()"), "");
        assert_eq!(named_by(&within("#[cfg(unix)] fn drop() {}"), "drop()"), "");
    }
}
