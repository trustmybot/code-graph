//! What the paths of a Rust file name in other files (paths.html, names/name-resolution.html): the
//! names its `use` declarations bring in and give again, and the trait each implementation is of.
//! A path is written out from the file's own module, `self`, `super` or the crate's root, `crate`;
//! the resolver finds the file that module is. A path into another crate is left out.
use std::collections::{BTreeMap, BTreeSet};
use std::iter;

use tree_sitter::Node;

use super::conditions::{
    files_included, files_of, files_placed, is_conditional, is_of_line, is_placed,
    modules_written_around, paths_of, places_of,
};
use super::{
    BLOCK, Binding, IMPL_ITEM, MOD_ITEM, RustFile, Space, UNNAMED, field_text, is_module_scope,
    scope_of, sole,
};
use crate::contract::{
    ExtractedEdge, ExtractedExport, IMPLEMENTS, ModuleItem, RE_EXPORT, Seen, TYPE_USE, TypeItem,
    WHOLE_MODULE,
};
use crate::tree16::{self, Source16, ancestors, named, start, start_line};

/// The most `use` declarations a path is followed through in its file.
const STEPS_MAX: usize = 8;
/// The path of the file's own module.
pub(super) const OWN_MODULE: &str = "self";
/// The module around a module.
pub(super) const PARENT_MODULE: &str = "super";
/// The names a path may start with that are no item's (paths.html#path-qualifiers).
const KEYWORDS_OF_PATHS: [&str; 3] = ["crate", OWN_MODULE, PARENT_MODULE];
/// The crates of the standard library.
const STANDARD: [&str; 5] = ["std", "core", "alloc", "proc_macro", "test"];
/// The visibility that gives an item to no other module (visibility-and-privacy.html).
const PRIVATE: &str = "pub(self)";
/// The function a binary starts at (crates-and-source-files.html#main-functions).
const MAIN: &str = "main";

/// One name a `use` declaration brings in (items/use-declarations.html): the name it has here, and
/// the path it is written as; a glob's path is its module, and it has no name.
pub(super) struct Used {
    pub name: Option<String>,
    pub path: Vec<String>,
}

/// An identifier as it is looked up: `r#type` is `type` (identifiers.html#raw-identifiers).
pub(super) fn plain(name: &str) -> String {
    name.strip_prefix("r#").unwrap_or(name).to_string()
}

/// The names of a path, in order; None for one with type arguments, and for one from the names of
/// other crates, `::serde::Serialize`.
pub(super) fn names_of(path: Node<'_>, src: &Source16) -> Option<Vec<String>> {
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

/// The modules that may name the item or what the `use` brings in (visibility-and-privacy.html).
pub(super) fn seen_by(item: Node<'_>, src: &Source16) -> Seen {
    let written = named(item)
        .into_iter()
        .find(|c| c.kind() == "visibility_modifier");
    let Some(written) = written else {
        return Seen::Inside;
    };
    let text: String = src.text(written).split_whitespace().collect();
    match text.as_str() {
        "pub" => Seen::Everywhere,
        "pub(crate)" | "crate" => Seen::InCrate,
        "pub(super)" => Seen::Around,
        PRIVATE => Seen::Inside,
        _ => Seen::Unproven,
    }
}

/// The folders the inline modules around `node` may stand for, as `modules_around` writes them, with
/// each path a `#[path]` attribute gives one of them in place of its name, or beside it when a
/// `cfg_attr` writes it.
fn folders_around(node: Node<'_>, src: &Source16) -> Vec<String> {
    let mut around: Vec<Node<'_>> = ancestors(node).filter(|n| n.kind() == MOD_ITEM).collect();
    around.reverse();
    let given = around.into_iter().map(|module| {
        let mut given = paths_of(module, src);
        given.extend(field_text(module, "name", src).map(|name| plain(&name)));
        given
    });
    given.fold(vec![String::new()], |folders, given| {
        folders_below(&folders, &given)
    })
}

/// Each folder that a module of one of the names `given` may stand for in one of `folders`.
fn folders_below(folders: &[String], given: &[String]) -> Vec<String> {
    let below = folders.iter().flat_map(|outer| {
        let given = given.iter();
        given.map(move |own| match outer.as_str() {
            "" => own.clone(),
            _ => format!("{outer}::{own}"),
        })
    });
    below.collect()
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

/// The one item of a name among the types and the modules of a scope. With `past_uses`, a module is
/// it beside any `use` whose path goes through that module, as in `mod rate; use rate::rate;`: what
/// such a `use` brings in is no second module, since no scope holds two.
fn module_among<'t>(
    bindings: &[Binding<'t>],
    name: &str,
    past_uses: bool,
    src: &Source16,
) -> Option<Binding<'t>> {
    let goes_through = |declaration: Node<'_>| {
        used(declaration, src)
            .into_iter()
            .filter(|u| u.name.as_deref().map(plain).as_deref() == Some(name))
            .all(|u| u.path.first().map(String::as_str) == Some(name))
    };
    let mut others = bindings.iter().filter(|b| match b {
        Binding::Used(declaration) => !(past_uses && goes_through(*declaration)),
        _ => true,
    });
    match (others.next(), others.next()) {
        (Some(module @ Binding::Module(_)), None) => Some(*module),
        _ => sole(bindings),
    }
}

impl<'t> RustFile<'_, 't> {
    /// Where a name read as a value, called or named as a type at `at`, which no item of its scopes
    /// declares, may be declared: the module and the name there. A name alone is what a `use` brings
    /// in, `RATE`, unless a generic parameter or, of a value, a local variable hides it; a longer path
    /// starts at a module, which no local variable hides, `rates::RATE`. `past_open` as `lookup` reads it, and with the name whether it
    /// is proven `unless_included`.
    pub(super) fn used_from(
        &mut self,
        at: Node<'t>,
        past_open: bool,
        space: Space,
    ) -> Option<((String, String), bool)> {
        let written = names_of(at, self.src)?;
        self.used_along(at, &written, past_open, space)
    }

    /// `used_from` for a path of the names `written`, which a macro's input holds as tokens and not
    /// as one node: `at` is then its last name.
    pub(super) fn used_along(
        &mut self,
        at: Node<'t>,
        written: &[String],
        past_open: bool,
        space: Space,
    ) -> Option<((String, String), bool)> {
        let mut unless_included = false;
        let mut path = match written {
            [_] => {
                let name = self.text(at);
                let is_local = matches!(space, Space::Values) && self.bound_locally(at, &name);
                if is_local || self.generic_around(at, &name) {
                    return None;
                }
                let found = self.lookup_given(at, &name, space, past_open)?;
                let (Binding::Used(declaration), alone) = found else {
                    return None;
                };
                unless_included = alone;
                let brought = used(declaration, self.src)
                    .into_iter()
                    .find(|u| u.name.as_ref() == Some(&name))?;
                self.used_path(declaration, &brought.path, true)?
            }
            [first, ..] => {
                if self.generic_around(at, first) {
                    return None;
                }
                self.full_path(at, written, true)?
            }
            [] => return None,
        };
        let name = path.pop()?;
        // `use a::{self}` brings in a module, which is no value.
        (!path.is_empty() && name != OWN_MODULE).then(|| ((path.join("::"), name), unless_included))
    }

    /// The files the attribute or the token tree `node` may make modules, for the resolver, or the
    /// `mod` line `node` when a `#[path]` of an inline module around it moves the folder it looks in.
    pub(super) fn files_named(&mut self, node: Node<'t>) {
        let src = self.src;
        let mut folders = folders_around(node, src);
        let paths = if node.kind() == MOD_ITEM {
            let is_moved = folders != [modules_around(node, src).join("::")];
            let name = field_text(node, "name", src)
                .filter(|_| is_moved && node.child_by_field_name("body").is_none());
            name.map_or(Vec::new(), |name| files_of(&name).to_vec())
        } else {
            for given in modules_written_around(node, src) {
                folders = folders_below(&folders, &given);
            }
            files_placed(node, src)
        };
        let in_macro = !paths.is_empty() && !is_of_line(node, src);
        for path in paths {
            for module in &folders {
                self.out.export(ExtractedExport::Placed {
                    module: module.clone(),
                    path: path.clone(),
                    in_macro,
                });
            }
        }
    }

    /// The places the file of the line `mod name;` may be at, for the resolver; `in_test` when the
    /// line is test code. The outermost `#[path]` counts from the file's own folder when no inline
    /// module stands around what it is on, and from that module's folder otherwise
    /// (items/modules.html#the-path-attribute).
    pub(super) fn file_loaded(&mut self, line: Node<'t>, in_test: bool) {
        let src = self.src;
        let mut around: Vec<Node<'t>> = iter::once(line)
            .chain(ancestors(line).filter(|n| n.kind() == MOD_ITEM))
            .collect();
        around.reverse();
        let mut places = vec![(String::new(), false, false, in_test)];
        for (depth, module) in around.into_iter().enumerate() {
            let (given, by_name) = places_of(module, src);
            let name = field_text(module, "name", src).filter(|_| by_name);
            let steps: Vec<(String, bool, bool)> = given
                .into_iter()
                .map(|(path, only)| (path, true, only))
                .chain(name.map(|name| (plain(&name), false, false)))
                .collect();
            places = places
                .iter()
                .flat_map(|(outer, _, beside, only)| {
                    steps.iter().map(move |(step, by_path, only_here)| {
                        let path = match outer.as_str() {
                            "" => step.clone(),
                            _ => format!("{outer}/{step}"),
                        };
                        let beside = *beside || (depth == 0 && *by_path);
                        (path, *by_path, beside, *only || *only_here)
                    })
                })
                .collect();
        }
        for (path, by_path, beside, in_test) in places {
            self.out.export(ExtractedExport::Loads {
                path,
                by_path,
                beside,
                in_test,
            });
        }
    }

    /// The files the macro invocation or the token tree `node` takes in, for the resolver.
    pub(super) fn files_taken_in(&mut self, node: Node<'t>) {
        for path in files_included(node, self.src) {
            self.out.export(ExtractedExport::Included { path });
        }
    }

    /// The folders the lines a macro writes in the module `holder`, the file or a `mod` body, may look
    /// for their files in, for the resolver, when it calls one in an item's place.
    pub(super) fn macros_called(&mut self, holder: Node<'t>) {
        let src = self.src;
        let scope = self
            .scopes
            .entry(holder.id())
            .or_insert_with(|| scope_of(holder, src, &self.macros));
        let called: BTreeSet<Option<String>> = scope.macros.iter().cloned().collect();
        if called.is_empty() {
            return;
        }
        let own = modules_around(holder, src).join("::");
        for module in folders_around(holder, src) {
            for includes in &called {
                self.out.export(ExtractedExport::Macro {
                    by_path: module != own,
                    module: module.clone(),
                    includes: includes.clone(),
                });
            }
        }
    }

    /// What the file `root` says of itself and has under each name, for the reads other modules write.
    pub(super) fn file_given(&mut self, root: Node<'t>) {
        let src = self.src;
        let scope = self
            .scopes
            .entry(root.id())
            .or_insert_with(|| scope_of(root, src, &self.macros));
        let entry = scope.open || !scope.named(MAIN, Space::Values).is_empty();
        let own = |name: &str, is: ModuleItem| ExtractedExport::Item {
            module: String::new(),
            name: name.to_string(),
            is,
        };
        // Every file says that it was read: what one that was not read declares is not known.
        self.out.export(own(OWN_MODULE, ModuleItem::Inline));
        if is_conditional(root, src) {
            self.out.export(own(OWN_MODULE, ModuleItem::Unproven));
        }
        if entry {
            self.out.export(own(MAIN, ModuleItem::Entry));
        }
        self.items_given(root, &[], true);
    }

    /// What the module whose items `holder` holds has under each name, and each inline module in it;
    /// `around` is the path of the module. A value is given on proof alone, and none when two
    /// modules of the path are written, `proven` false. An item some builds leave out is no proof
    /// beside a glob or a macro, which may give the name then.
    fn items_given(&mut self, holder: Node<'t>, around: &[String], proven: bool) {
        let src = self.src;
        let scope = self
            .scopes
            .entry(holder.id())
            .or_insert_with(|| scope_of(holder, src, &self.macros));
        let names: BTreeSet<&String> = scope.values.keys().chain(scope.types.keys()).collect();
        let is_proof = |b: &Binding<'_>| !(scope.open && b.is_conditional(src));
        let held: Vec<_> = names
            .into_iter()
            .filter(|name| *name != UNNAMED)
            .map(|name| {
                let types = scope.named(name, Space::Types);
                let only_used = matches!(types, [Binding::Used(_)]);
                let module = module_among(types, &plain(name), true, src);
                let value =
                    sole(scope.named(name, Space::Values)).filter(|v| proven && is_proof(v));
                let lines: Vec<Node<'t>> = types
                    .iter()
                    .filter_map(|b| match b {
                        Binding::Module(item) if !is_placed(*item, src) => Some(*item),
                        _ => None,
                    })
                    .collect();
                let is_module = matches!(module, Some(Binding::Module(_)));
                let one = is_module && proven;
                let sure = one && module.is_some_and(|m| is_proof(&m));
                let elsewhere = types
                    .iter()
                    .any(|b| matches!(b, Binding::Module(item) if is_placed(*item, src)));
                (
                    name.clone(),
                    value,
                    lines,
                    only_used || is_module,
                    one,
                    sure && !elsewhere,
                    elsewhere,
                    [value, module]
                        .into_iter()
                        .flatten()
                        // A module gives other files a value or a module here, and no other type.
                        .filter(|b| !matches!(b, Binding::Type(_)))
                        .any(|b| b.is_conditional(src)),
                )
            })
            .collect();
        let open = scope.open;
        self.types_given(holder, around, proven);
        // Another file may give a name of the file's own module alone, by an `include!` of this one.
        let of_file = around.is_empty() && !open;
        let has_line = |lines: &[Node<'_>]| {
            let mut files = lines.iter();
            files.any(|item| item.child_by_field_name("body").is_none())
        };
        if open && held.iter().any(|(_, _, lines, ..)| has_line(lines)) {
            self.out.export(ExtractedExport::Item {
                module: around.join("::"),
                name: OWN_MODULE.to_string(),
                is: ModuleItem::Open,
            });
        }
        for (name, value, lines, use_is_one, one, sure, elsewhere, conditional) in held {
            let name = plain(&name);
            let given = |is: ModuleItem| ExtractedExport::Item {
                module: around.join("::"),
                name: name.clone(),
                is,
            };
            if of_file && conditional {
                self.out.export(given(ModuleItem::Conditional));
            }
            match value {
                Some(
                    Binding::Function(item) | Binding::TupleStruct(item) | Binding::Data(item),
                ) => {
                    let own = self.node_of.get(&item.id());
                    if let Some(&row) = own.or_else(|| self.data_fields.get(&item.id())) {
                        self.out.export(given(ModuleItem::Value(row)));
                    }
                }
                // A `use` brings in whatever has the name, of either namespace.
                Some(Binding::Used(declaration)) if use_is_one => {
                    let brought = used(declaration, src)
                        .into_iter()
                        .find(|u| u.name.as_deref().map(plain).as_ref() == Some(&name));
                    let path = brought.and_then(|u| self.used_path(declaration, &u.path, true));
                    if let Some((original, source)) = path.as_deref().and_then(<[_]>::split_last)
                        && !source.is_empty()
                    {
                        self.out.export(given(ModuleItem::Used {
                            source: source.join("::"),
                            original: original.clone(),
                        }));
                    }
                }
                _ => {}
            }
            // A `mod` line is there where the module's file is, whatever else has its name.
            for item in &lines {
                let body = item.child_by_field_name("body");
                self.out.export(given(match body {
                    Some(_) => ModuleItem::Inline,
                    None => ModuleItem::File,
                }));
                if let Some(body) = body {
                    self.items_given(body, &[around, std::slice::from_ref(&name)].concat(), one);
                }
            }
            if elsewhere || (!lines.is_empty() && !sure) {
                self.out.export(given(ModuleItem::Unproven));
            }
        }
    }

    /// What the module whose items `holder` holds has under each name among types, and the globs that may
    /// give it more; `around` and `proven` as in `items_given`.
    fn types_given(&mut self, holder: Node<'t>, around: &[String], proven: bool) {
        let src = self.src;
        let scope = &self.scopes[&holder.id()];
        let mut names: Vec<(String, Vec<Binding<'t>>)> = scope
            .types
            .iter()
            .filter(|(name, _)| *name != UNNAMED)
            .map(|(name, bindings)| (name.clone(), bindings.clone()))
            .collect();
        names.sort_by(|a, b| a.0.cmp(&b.0));
        let calls_macro = !scope.macros.is_empty();
        let own = |name: &str, is: ModuleItem| ExtractedExport::Item {
            module: around.join("::"),
            name: name.to_string(),
            is,
        };
        for (written, bindings) in names {
            let name = plain(&written);
            let found = module_among(&bindings, &name, true, src).filter(|_| proven);
            let is = match found {
                Some(Binding::Module(_)) => TypeItem::Module,
                Some(Binding::Enum(item) | Binding::Trait(item) | Binding::Type(item)) => {
                    let row = self.node_of.get(&item.id());
                    row.map_or(TypeItem::Unproven, |row| TypeItem::Declared(*row))
                }
                Some(Binding::Used(declaration)) => self.type_brought(declaration, &name),
                _ => TypeItem::Unproven,
            };
            let item = found.and_then(Binding::item);
            self.out.export(own(
                &name,
                ModuleItem::Type {
                    is,
                    seen: item.map_or(Seen::Unproven, |item| seen_by(item, src)),
                    some_builds: item.is_some_and(|item| is_conditional(item, src)),
                },
            ));
        }
        let mut globs = Vec::new();
        for declaration in named(holder) {
            if declaration.kind() != "use_declaration" {
                continue;
            }
            for glob in used(declaration, src) {
                if glob.name.is_none() {
                    let path = self
                        .path_brought(declaration, &glob.path)
                        .filter(|_| proven);
                    globs.push(ModuleItem::Glob {
                        source: path.map(|path| path.join("::")),
                        seen: seen_by(declaration, src),
                        some_builds: is_conditional(declaration, src),
                    });
                }
            }
        }
        if calls_macro {
            globs.push(ModuleItem::Glob {
                source: None,
                seen: Seen::Everywhere,
                some_builds: false,
            });
        }
        for glob in globs {
            self.out.export(own(OWN_MODULE, glob));
        }
    }

    /// What the `use` `declaration` brings in as `name`.
    fn type_brought(&mut self, declaration: Node<'t>, name: &str) -> TypeItem {
        let brought = used(declaration, self.src)
            .into_iter()
            .find(|u| u.name.as_deref().map(plain).as_deref() == Some(name));
        let path = brought.and_then(|u| self.path_brought(declaration, &u.path));
        match path.as_deref().and_then(<[_]>::split_last) {
            Some((original, _)) if original == OWN_MODULE => TypeItem::Module,
            Some((original, source)) if !source.is_empty() => TypeItem::Used {
                source: source.join("::"),
                original: original.clone(),
            },
            _ => TypeItem::Unproven,
        }
    }

    /// `used_path`, or the path from another crate where the first name is one's.
    fn path_brought(&mut self, declaration: Node<'t>, path: &[String]) -> Option<Vec<String>> {
        self.used_path(declaration, path, true)
            .or_else(|| self.path_from_crate(declaration, path, 0))
    }

    /// The path written at `node` whose first name no scope declares and none may hold unwritten, so
    /// that it is a crate's (names/preludes.html#extern-prelude): it then starts with an empty name.
    /// In a `use`, a glob or a macro that gave the name too would make it ambiguous, an error.
    pub(super) fn path_from_crate(
        &mut self,
        node: Node<'t>,
        path: &[String],
        steps: usize,
    ) -> Option<Vec<String>> {
        let first = path.first()?;
        let is_no_crate_of_a_package =
            KEYWORDS_OF_PATHS.contains(&first.as_str()) || STANDARD.contains(&first.as_str());
        if is_no_crate_of_a_package || steps > STEPS_MAX {
            return None;
        }
        let src = self.src;
        let is_use = node.kind() == "use_declaration";
        for holder in ancestors(node) {
            let is_module = is_module_scope(holder);
            if holder.kind() != BLOCK && !is_module {
                continue;
            }
            let scope = self
                .scopes
                .entry(holder.id())
                .or_insert_with(|| scope_of(holder, src, &self.macros));
            // What a `use` brings in is not what its own path starts from.
            let mut others = scope
                .named(first, Space::Types)
                .iter()
                .filter(|b| !matches!(b, Binding::Used(d) if d.id() == node.id()));
            match (others.next().copied(), others.next()) {
                (None, _) if scope.open && !is_use => return None,
                (None, _) => self.assumed_here.extend(&scope.standard),
                (Some(found @ Binding::Used(declaration)), None)
                    if !found.may_be_missing(node, src) =>
                {
                    let brought = used(declaration, src)
                        .into_iter()
                        .find(|u| u.name.as_deref().map(plain).as_ref() == Some(first))?;
                    let own = match brought.path.split_last() {
                        Some((last, module)) if last == OWN_MODULE => module,
                        _ => brought.path.as_slice(),
                    };
                    let whole = [own, &path[1..]].concat();
                    return self.path_from_crate(declaration, &whole, steps + 1);
                }
                _ => return None,
            }
            if is_module {
                break;
            }
        }
        Some(
            iter::once(String::new())
                .chain(path.iter().cloned())
                .collect(),
        )
    }

    /// The path of the module `node` is in, when a glob import there may give a name that no scope
    /// around `node` declares and nothing nearer may hold.
    pub(super) fn module_with_globs(&mut self, node: Node<'t>, name: &str) -> Option<String> {
        let holder = self.glob_holder(node, name, Space::Types)?;
        let is_local = ancestors(holder).any(|n| n.kind() == BLOCK);
        (!is_local).then(|| {
            let around = modules_around(holder, self.src);
            iter::once(OWN_MODULE.to_string())
                .chain(around)
                .collect::<Vec<_>>()
                .join("::")
        })
    }

    /// `followed` with what it says of the paths of an edition before 2018 written down.
    fn full_path(
        &mut self,
        node: Node<'t>,
        path: &[String],
        past_uses: bool,
    ) -> Option<Vec<String>> {
        let mut from_root = None;
        let found = self.followed(node, path, past_uses, 0, &mut from_root)?;
        match from_root {
            Some((first, rest)) if rest < found.len() => {
                let module = found[..found.len() - rest].join("::");
                self.from_root.push((module, format!("crate::{first}")));
            }
            _ => self.not_from_root.push(found.join("::")),
        }
        Some(found)
    }

    /// The modules that a `use` of the file, before the 2018 edition, starts at the crate's root for.
    pub(super) fn roots_given(&mut self) {
        let mut roots: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for (path, root) in std::mem::take(&mut self.from_root) {
            roots.entry(path).or_default().insert(root);
        }
        let others = std::mem::take(&mut self.not_from_root);
        for (path, given) in roots {
            let below = format!("{path}::");
            let is_other = others.iter().any(|o| *o == path || o.starts_with(&below));
            let mut given = given.into_iter();
            let root = given.next().filter(|_| !is_other && given.next().is_none());
            self.out.export(ExtractedExport::FromRoot { path, root });
        }
    }

    /// A path written at `node`, from the file's own module or the crate's root. Its first name is
    /// looked up as a type's is: a module declared beside it, or what a `use` brings in. None when
    /// the scopes prove neither; `past_uses` as `module_among` reads it, which a value read alone asks,
    /// and which leaves out a first name that some builds do not declare. `from_root` is then the
    /// first name of the first `use` path on the way that starts at a name of its scope, with how many
    /// names follow it, if one does: before the 2018 edition that name is one of the crate's root
    /// (items/use-declarations.html#use-paths).
    fn followed(
        &mut self,
        node: Node<'t>,
        path: &[String],
        past_uses: bool,
        steps: usize,
        from_root: &mut Option<(String, usize)>,
    ) -> Option<Vec<String>> {
        let first = path.first()?;
        if KEYWORDS_OF_PATHS.contains(&first.as_str()) {
            return Some(from_own_module(path, modules_around(node, self.src)));
        }
        if node.kind() == "use_declaration" {
            from_root.get_or_insert_with(|| (first.clone(), path.len() - 1));
        }
        let src = self.src;
        let bindings = self.bindings(node, first, Space::Types, false);
        // A `use` under `pub` and a trait an implementation is of are proven by the names their
        // scopes write alone.
        let found = if bindings.is_empty() && past_uses && node.kind() != "use_declaration" {
            self.given_by_glob(node, first, Space::Types)?.0
        } else {
            module_among(bindings, first, past_uses, src)?
        };
        // In a build without the item, a crate may have the name of a path's first
        // (names/preludes.html#extern-prelude), whatever the scopes hold.
        if past_uses && found.may_be_missing(node, src) {
            return None;
        }
        match found {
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
                self.followed(declaration, &whole, past_uses, steps + 1, from_root)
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
            let Some(mut path) = self.used_path(declaration, &path, false) else {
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
    fn used_path(
        &mut self,
        declaration: Node<'t>,
        path: &[String],
        past_uses: bool,
    ) -> Option<Vec<String>> {
        let first = path.first()?;
        let found = self.lookup(declaration, first, Space::Types, false);
        let itself = matches!(found, Some(Binding::Used(d)) if d.id() == declaration.id());
        if itself {
            return None;
        }
        self.full_path(declaration, path, past_uses)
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
        self.assumed_here.clear();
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
                unless_included: self.rests_on(false),
                ..edge
            });
        }
        path = self.full_path(item, &path, false)?;
        let name = path.pop()?;
        Some(ExtractedEdge {
            dst_name: name.clone(),
            hint: Some(path.join("::")).filter(|m| !m.is_empty()),
            key: Some(vec![name]),
            unless_included: self.rests_on(false),
            ..edge
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::extract_rust;
    use crate::contract::{
        ExtractedEdge, ExtractedExport, Extraction, IMPLEMENTS, ModuleItem, RE_EXPORT, TypeItem,
    };

    #[test]
    fn a_module_has_an_entry_for_each_name_one_item_declares_and_each_module() {
        let text = "mod a;\nuse a::{One as Uno, self as whole};\nuse serde::Far;\nuse a::*;\nconst RATE: u8 = 1;\nconst _: () = ();\nstruct Coin(u8);\nstruct Unit;\nstruct Named { n: u8 }\nextern \"C\" { fn far(); }\nfn twice() {}\n#[cfg(test)]\nfn twice() {}\nfn color() {}\nmod color { pub static RED: u8 = 1; mod deep; }\nmod shade;\nuse shade::shade;\n#[path = \"odd.rs\"]\nmod placed;\n#[cfg_attr(unix, path = \"unix.rs\")]\nmod by_system;\n#[doc = \"path\"]\nmod plain;\nmod either;\n#[cfg(test)]\nuse a::either;\nfn f() { fn nested() {} }\n";
        let Extraction {
            exports, symbols, ..
        } = extract_rust("src/lib.rs", text).expect("parsed");
        let items: Vec<String> = exports
            .iter()
            .filter_map(|e| match e {
                ExtractedExport::Item {
                    is: ModuleItem::Type { .. } | ModuleItem::Glob { .. },
                    ..
                } => None,
                ExtractedExport::Item { module, name, is } => Some(match is {
                    ModuleItem::Value(row) => {
                        format!("{module}/{name} = {}", symbols[*row].qualified_name)
                    }
                    ModuleItem::Used { source, original } => {
                        format!("{module}/{name} = {source} {original}")
                    }
                    other => format!("{module}/{name} {other:?}"),
                }),
                _ => None,
            })
            .collect();
        assert_eq!(
            items,
            [
                "/self Inline",
                "/main Entry",
                "/self Open",
                "/Coin = Coin",
                "/RATE = RATE",
                "/Uno = self::a One",
                "/a File",
                "/by_system Unproven",
                "/color = color",
                "/color Inline",
                "color/RED = color.RED",
                "color/deep File",
                "/either File",
                "/either Unproven",
                "/f = f",
                "/placed Unproven",
                "/plain File",
                "/shade = self::shade shade",
                "/shade File",
                "/whole = self::a self",
            ]
        );
    }

    #[test]
    fn a_module_has_one_entry_for_each_name_among_types_and_one_for_each_glob() {
        let text = "mod a;\npub use a::One as Uno;\nuse a::{self as whole};\npub(crate) use a::*;\nuse serde::{de::*, Far};\nuse std::fmt::*;\nstruct Coin(u8);\n#[cfg(unix)]\npub(super) enum Os {}\n#[cfg(unix)]\npub struct Two;\n#[cfg(windows)]\npub struct Two;\npub trait Held {}\nmod color { pub(in crate::a) type Red = u8; fn far() {} make!(); }\nfn f() { struct Local; }\n";
        let Extraction {
            exports, symbols, ..
        } = extract_rust("src/lib.rs", text).expect("parsed");
        let items: Vec<String> = exports
            .iter()
            .filter_map(|e| {
                let ExtractedExport::Item { module, name, is } = e else {
                    return None;
                };
                let (is, seen, some_builds) = match is {
                    ModuleItem::Type {
                        is,
                        seen,
                        some_builds,
                    } => {
                        let is = match is {
                            TypeItem::Declared(row) => symbols[*row].qualified_name.clone(),
                            TypeItem::Used { source, original } => format!("{source} {original}"),
                            other => format!("{other:?}"),
                        };
                        (is, seen, some_builds)
                    }
                    ModuleItem::Glob {
                        source,
                        seen,
                        some_builds,
                    } => (
                        format!("{} *", source.as_deref().unwrap_or("?")),
                        seen,
                        some_builds,
                    ),
                    _ => return None,
                };
                let some = if *some_builds { " in some builds" } else { "" };
                Some(format!("{module}/{name} = {is}, {seen:?}{some}"))
            })
            .collect();
        assert_eq!(
            items,
            [
                "/Coin = Coin, Inside",
                "/Far = ::serde Far, Inside",
                "/Held = Held, Everywhere",
                "/Os = Os, Around in some builds",
                "/Two = Unproven, Unproven",
                "/Uno = self::a One, Everywhere",
                "/a = Module, Inside",
                "/color = Module, Inside",
                "/whole = Module, Inside",
                "/self = self::a *, InCrate",
                "/self = ::serde::de *, Inside",
                "/self = ? *, Inside",
                "color/Red = color.Red, Unproven",
                "color/self = ? *, Everywhere",
            ]
        );
    }

    #[test]
    fn self_is_the_type_of_its_implementation_or_none() {
        let text = "#[cfg(unix)]\nstruct S(u8);\n#[cfg(not(unix))]\nstruct S(u16);\n#[cfg(unix)]\nimpl S { fn one() -> Self { Self(1) } }\n#[cfg(not(unix))]\nimpl S { fn two() -> Self { Self(1) } }\nimpl S { fn either() -> Self { Self(1) } }\n#[cfg(unix)]\nenum E { V(u8) }\n#[cfg(windows)]\nenum E { V(u8) }\n#[cfg(windows)]\nimpl E { fn three() -> Self { Self::V(1) } }\n";
        let extraction = extract_rust("src/lib.rs", text).expect("parsed");
        let calls = extraction.edges.iter().filter(|e| e.call == Some(1));
        let made: Vec<(&str, Option<i64>)> = calls
            .map(|e| {
                let line = e
                    .target
                    .map(|row| extraction.symbols[row].start_line.into());
                (extraction.symbols[e.src].qualified_name.as_str(), line)
            })
            .collect();
        assert_eq!(
            made,
            [
                ("S.one", Some(1)),
                ("S.two", Some(3)),
                ("S.either", None),
                ("E.three", Some(12)),
            ]
        );
    }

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

    /// What each call the file does not prove may be, as its module and its name there.
    fn called(body: &str) -> Vec<String> {
        let text = format!(
            "mod rates;\nmod shade;\nuse rates::{{self as r, helper, sub::{{self}}, stack as pile}};\nuse shade::shade;\n#[cfg(windows)]\nmod os;\nfn own() {{}}\nmod till {{ use super::own; fn pay() {{ {body} }} }}\nfn pay() {{ {body} }}\n"
        );
        let extraction = extract_rust("src/lib.rs", &text).expect("parsed");
        let calls = extraction.edges.iter().filter(|e| e.call == Some(1));
        let through = calls.filter_map(|e| e.key.as_ref().map(|key| key.join(" ")));
        through.collect()
    }

    #[test]
    fn a_call_names_the_module_and_the_function_there_as_a_read_does() {
        for (body, of_till, of_file) in [
            ("own();", "self own", ""),
            ("helper(1);", "", "self::rates helper"),
            ("helper::<u8>(1);", "", "self::rates helper"),
            ("(helper)(1);", "", "self::rates helper"),
            ("pile(1);", "", "self::rates stack"),
            ("shade(1);", "", "self::shade shade"),
            ("rates::helper(1);", "", "self::rates helper"),
            ("r::sub::helper(1);", "", "self::rates::sub helper"),
            ("sub::helper(1);", "", "self::rates::sub helper"),
            ("self::own();", "self::till own", "self own"),
            ("super::own();", "self own", "self::super own"),
            ("crate::own();", "crate own", "crate own"),
            // A crate may have the name in the builds without the module.
            ("os::sep();", "", ""),
            ("#[cfg(windows)] os::sep();", "", "self::os sep"),
            // A local variable hides the function and no module.
            ("let helper = 1; helper(1);", "", ""),
            ("let rates = 1; rates::helper(1);", "", "self::rates helper"),
            // A method, another crate's, a glob's and a block's own.
            (
                "rates.helper(1); serde::helper(1); ::rates::helper(1);",
                "",
                "",
            ),
            ("use rates::*; stack(1);", "", ""),
            ("fn helper(n: u8) {} helper(1);", "", ""),
            ("log!(1); helper(1);", "", ""),
            // What the input of a macro calls is what it calls as code.
            ("dbg!(helper(1));", "", "self::rates helper"),
        ] {
            let want: Vec<&str> = [of_till, of_file]
                .into_iter()
                .filter(|w| !w.is_empty())
                .collect();
            assert_eq!(called(body), want, "{body}");
        }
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
