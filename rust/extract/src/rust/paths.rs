//! What the paths of a Rust file name in other files (paths.html, names/name-resolution.html): the
//! names its `use` declarations bring in and give again, and the trait each implementation is of.
//! A path is written out from the file's own module, `self`, `super` or the crate's root, `crate`;
//! the resolver finds the file that module is. A path into another crate is left out.
use std::iter;

use tree_sitter::Node;

use super::{Binding, IMPL_ITEM, MOD_ITEM, RustFile, Space, field_text, is_module_scope};
use crate::contract::{
    ExtractedEdge, ExtractedExport, IMPLEMENTS, RE_EXPORT, TYPE_USE, WHOLE_MODULE,
};
use crate::tree16::{self, Source16, ancestors, named, start, start_line};

/// The most `use` declarations a path is followed through in its file.
const STEPS_MAX: usize = 8;
/// The path of the file's own module.
const OWN_MODULE: &str = "self";
/// The module around a module.
const PARENT_MODULE: &str = "super";
/// The visibility that gives an item to no other module (visibility-and-privacy.html).
const PRIVATE: &str = "pub(self)";

/// One name a `use` declaration brings in (items/use-declarations.html): the name it has here, and
/// the path it is written as; a glob's path is its module, and it has no name.
pub(super) struct Used {
    pub name: Option<String>,
    pub path: Vec<String>,
}

/// An identifier as it is looked up: `r#type` is `type` (identifiers.html#raw-identifiers).
fn plain(name: &str) -> String {
    name.strip_prefix("r#").unwrap_or(name).to_string()
}

/// The names of a path, in order; None for one with type arguments, and for one from the names of
/// other crates, `::serde::Serialize`.
fn names_of(path: Node<'_>, src: &Source16) -> Option<Vec<String>> {
    match path.kind() {
        "identifier" | "type_identifier" | "self" | "super" | "crate" => {
            Some(vec![plain(&src.text(path))])
        }
        "scoped_identifier" | "scoped_type_identifier" => {
            let mut names = names_of(path.child_by_field_name("path")?, src)?;
            names.push(plain(&field_text(path, "name", src)?));
            Some(names)
        }
        _ => None,
    }
}

/// Every name a `use` declaration brings in, its globs included.
pub(super) fn used(use_decl: Node<'_>, src: &Source16) -> Vec<Used> {
    fn walk(n: Node<'_>, around: &[String], src: &Source16, out: &mut Vec<Used>) {
        let below = |path: Option<Node<'_>>| {
            let own = path.map_or(Some(Vec::new()), |p| names_of(p, src));
            own.map(|own| [around, &own].concat()).unwrap_or_default()
        };
        match n.kind() {
            "use_wildcard" => out.push(Used {
                name: None,
                path: below(named(n).first().copied()),
            }),
            "use_as_clause" => out.push(Used {
                name: field_text(n, "alias", src),
                path: below(n.child_by_field_name("path")),
            }),
            "scoped_use_list" => {
                let inside = below(n.child_by_field_name("path"));
                if let Some(list) = n.child_by_field_name("list") {
                    walk(list, &inside, src, out);
                }
            }
            "use_list" => {
                for c in named(n) {
                    walk(c, around, src, out);
                }
            }
            "scoped_identifier" => out.push(Used {
                name: field_text(n, "name", src),
                path: below(Some(n)),
            }),
            // `a::{self}` brings in the module `a`, by its name.
            "self" if !around.is_empty() => out.push(Used {
                name: around.last().cloned(),
                path: below(Some(n)),
            }),
            "identifier" | "self" | "crate" | "super" => out.push(Used {
                name: Some(src.text(n)),
                path: below(Some(n)),
            }),
            _ => {}
        }
    }
    let mut out = Vec::new();
    if let Some(argument) = use_decl.child_by_field_name("argument") {
        walk(argument, &[], src, &mut out);
    }
    out
}

/// The inline modules around a node, outermost first.
fn modules_around(node: Node<'_>, src: &Source16) -> Vec<String> {
    let mut names: Vec<String> = ancestors(node)
        .filter(|n| n.kind() == MOD_ITEM)
        .filter_map(|n| field_text(n, "name", src))
        .map(|name| plain(&name))
        .collect();
    names.reverse();
    names
}

/// The path, written inside the modules `around`, that starts at one of them or outside: from the
/// file's own module.
fn from_own_module(path: &[String], mut around: Vec<String>) -> Vec<String> {
    let up = path
        .iter()
        .take_while(|name| *name == PARENT_MODULE)
        .count();
    let rest = match path.first().map(String::as_str) {
        Some("crate") => return path.to_vec(),
        Some(OWN_MODULE) => &path[1..],
        _ => &path[up..],
    };
    let out = up.saturating_sub(around.len());
    around.truncate(around.len().saturating_sub(up));
    iter::once(OWN_MODULE.to_string())
        .chain(iter::repeat_n(PARENT_MODULE.to_string(), out))
        .chain(around)
        .chain(rest.iter().cloned())
        .collect()
}

impl<'t> RustFile<'_, 't> {
    /// A path written at `node`, from the file's own module or the crate's root. Its first name is
    /// looked up as a type's is: a module declared beside it, or what a `use` brings in. None when
    /// the scopes prove neither.
    fn full_path(&mut self, node: Node<'t>, path: &[String], steps: usize) -> Option<Vec<String>> {
        let first = path.first()?;
        if ["crate", OWN_MODULE, PARENT_MODULE].contains(&first.as_str()) {
            return Some(from_own_module(path, modules_around(node, self.src)));
        }
        match self.lookup(node, first, Space::Types, false)? {
            Binding::Module(module) if module.parent().is_some_and(is_module_scope) => {
                let around = modules_around(module, self.src);
                let own: Vec<String> = iter::once(OWN_MODULE.to_string())
                    .chain(path.iter().cloned())
                    .collect();
                Some(from_own_module(&own, around))
            }
            Binding::Used(declaration) if steps < STEPS_MAX => {
                let brought = used(declaration, self.src)
                    .into_iter()
                    .find(|u| u.name.as_deref().map(plain).as_ref() == Some(first))?;
                // The path of `a::{self}` is that of `a`.
                let own = match brought.path.split_last() {
                    Some((last, module)) if last == OWN_MODULE && !module.is_empty() => module,
                    _ => brought.path.as_slice(),
                };
                let whole = [own, &path[1..]].concat();
                // `use a::a` names the module `a` of a scope further out, never itself.
                if brought.path.first() == Some(first) {
                    return None;
                }
                self.full_path(declaration, &whole, steps + 1)
            }
            _ => None,
        }
    }

    /// What a `use` declaration of a module gives: each name to the other modules that may name it
    /// through this one, for the resolver, and, when it is public, a `re_exports` edge, as an
    /// `export … from` makes.
    pub(super) fn use_given(&mut self, declaration: Node<'t>) {
        if !declaration.parent().is_some_and(is_module_scope) {
            return;
        }
        let of_file = modules_around(declaration, self.src).is_empty();
        let public = named(declaration)
            .into_iter()
            .find(|c| c.kind() == "visibility_modifier")
            .is_some_and(|v| self.text(v).split_whitespace().collect::<String>() != PRIVATE);
        for Used { name, path } in used(declaration, self.src) {
            let glob = name.is_none();
            let Some(mut path) = self.used_path(declaration, &path) else {
                continue;
            };
            let original = if glob {
                WHOLE_MODULE.to_string()
            } else {
                path.pop().unwrap_or_default()
            };
            // `use a::{self}` brings in the module `a`, which is no symbol of it.
            if path.is_empty() || original == OWN_MODULE {
                continue;
            }
            let source = path.join("::");
            if of_file {
                self.out.export(match name {
                    None => ExtractedExport::Star {
                        source: source.clone(),
                    },
                    Some(name) => ExtractedExport::Name {
                        name: plain(&name),
                        original: original.clone(),
                        source: Some(source.clone()),
                        target: None,
                    },
                });
            }
            if public {
                self.out.push_edge(ExtractedEdge {
                    src: 0,
                    kind: RE_EXPORT.to_string(),
                    dst_name: original,
                    line: start_line(declaration),
                    hint: Some(source),
                    ..Default::default()
                });
            }
        }
    }

    /// `full_path` of what a `use` brings in: the name it brings in is not the one its own path
    /// starts from.
    fn used_path(&mut self, declaration: Node<'t>, path: &[String]) -> Option<Vec<String>> {
        let first = path.first()?;
        let found = self.lookup(declaration, first, Space::Types, false);
        let itself = matches!(found, Some(Binding::Used(d)) if d.id() == declaration.id());
        if itself {
            return None;
        }
        self.full_path(declaration, path, 0)
    }

    /// What the implementation `item` of a trait for the type `of` gives: an edge from the type to
    /// the trait, and one from each method written in it. A method's is made for a trait nothing
    /// proves too, with neither a target nor a module.
    pub(super) fn implementation(&mut self, item: Node<'t>, of: usize) {
        let Some(written) = item.child_by_field_name("trait") else {
            return;
        };
        let proven = self.trait_of(item, of);
        let edge = proven.clone().unwrap_or_else(|| ExtractedEdge {
            dst_name: self.text(written),
            ..Default::default()
        });
        if let Some(proven) = proven {
            self.out.push_edge(proven);
        }
        let body = item.child_by_field_name("body");
        for function in body.into_iter().flat_map(named) {
            if let Some(&method) = self.node_of.get(&function.id()) {
                self.out.push_edge(ExtractedEdge {
                    src: method,
                    kind: IMPLEMENTS.to_string(),
                    line: start_line(written),
                    pos: None,
                    heritage: None,
                    ..edge.clone()
                });
            }
        }
    }

    /// The edge from the type `of`, which the implementation `item` is for, to the trait it
    /// implements: a trait of the file by its row, any other by the module it is in.
    fn trait_of(&mut self, item: Node<'t>, of: usize) -> Option<ExtractedEdge> {
        debug_assert_eq!(item.kind(), IMPL_ITEM);
        // `impl !Send for T` implements nothing.
        if tree16::children(item).iter().any(|c| c.kind() == "!") {
            return None;
        }
        let mut written = item.child_by_field_name("trait")?;
        if written.kind() == "generic_type" {
            written = written.child_by_field_name("type")?;
        }
        let mut path = names_of(written, self.src)?;
        let edge = ExtractedEdge {
            src: of,
            kind: TYPE_USE.to_string(),
            dst_name: path.last()?.clone(),
            line: start_line(written),
            pos: Some(start(written)),
            heritage: Some(1),
            ..Default::default()
        };
        if let [name] = path.as_slice()
            && let Some(Binding::Trait(declared)) = self.lookup(item, name, Space::Types, false)
        {
            return Some(ExtractedEdge {
                target: Some(*self.node_of.get(&declared.id())?),
                ..edge
            });
        }
        path = self.full_path(item, &path, 0)?;
        let name = path.pop()?;
        Some(ExtractedEdge {
            dst_name: name.clone(),
            hint: Some(path.join("::")).filter(|m| !m.is_empty()),
            key: Some(vec![name]),
            ..edge
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::extract_rust;
    use crate::contract::{ExtractedEdge, Extraction, IMPLEMENTS, RE_EXPORT};

    fn edges(text: &str, wanted: fn(&ExtractedEdge) -> bool) -> Vec<String> {
        let Extraction { edges, symbols, .. } = extract_rust("src/lib.rs", text).expect("parsed");
        let written = |e: &ExtractedEdge| {
            let module = e.hint.as_deref().unwrap_or("-");
            let target = e.target.map(|t| symbols[t].qualified_name.as_str());
            format!("{} {module}", target.unwrap_or(&e.dst_name))
        };
        edges.iter().filter(|e| wanted(e)).map(written).collect()
    }

    #[test]
    fn a_public_use_gives_each_name_again_by_its_module() {
        let text = "mod a;\nuse a as b;\npub use a::{One, sub::Two as Three, self as whole, more::*};\npub use b::Four;\npub(self) use a::Five;\nuse a::Six;\npub(crate) use r#a::Seven;\npub use serde::Eight;\nmod inner {\n    pub use super::a::Nine;\n    pub use self::deep::Ten;\n    mod deep {}\n}\nfn f() { pub use a::Eleven; }\n";
        assert_eq!(
            edges(text, |e| e.kind == RE_EXPORT),
            [
                "One self::a",
                "Two self::a::sub",
                "* self::a::more",
                "Four self::a",
                "Seven self::a",
                "Nine self::a",
                "Ten self::inner::deep",
            ]
        );
    }

    #[test]
    fn an_implementation_is_of_the_trait_its_path_names() {
        let text = "mod a;\nuse a::Far as Near;\nuse a::{self as b, part::{self}};\ntrait Own<T> {}\nstruct S;\nimpl Own<i32> for S {}\nimpl Near for S {}\nimpl b::deep::Deep for S {}\nimpl crate::a::Whole for S {}\nimpl part::Piece for S {}\nimpl !Send for S {}\nimpl std::fmt::Debug for S {}\nimpl S {}\n";
        assert_eq!(
            edges(text, |e| e.heritage == Some(1)),
            [
                "Own -",
                "Far self::a",
                "Deep self::a::deep",
                "Whole crate::a",
                "Piece self::a::part"
            ]
        );
    }

    #[test]
    fn a_method_of_an_implementation_block_implements_its_trait_and_an_inherent_one_none() {
        let text = "mod a;\nuse a::Far as Near;\nuse a::*;\ntrait Own<T> { fn hit(&self); }\nstruct S;\nimpl Own<i32> for S { const N: u8 = 1; fn hit(&self) {} }\nimpl Near for S { fn hit(&self) {} fn other(&self) {} }\nimpl Starred for S { fn hit(&self) {} }\nimpl std::fmt::Debug for S { fn fmt(&self) {} }\nimpl S { fn hit(&self) { fn nested() {} } }\n";
        assert_eq!(
            edges(text, |e| e.kind == IMPLEMENTS),
            [
                "Own -",
                "Far self::a",
                "Far self::a",
                "Starred -",
                "std::fmt::Debug -"
            ]
        );
    }
}
