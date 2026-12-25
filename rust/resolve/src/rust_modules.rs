//! The file a module of a Rust crate is written in (items/modules.html#module-source-filenames of
//! the Rust Reference), read off the names of the commit's files. A crate's root is the nearest
//! `lib.rs` or `main.rs` above a file, or the file itself in Cargo's `src/bin`; a `#[path]`
//! attribute and a root of another name are not read.
use std::collections::{BTreeSet, HashMap, HashSet};

use code_graph_extract::contract::{ExtractedExport, ModuleItem};

use crate::posix;

/// How the name of a Rust file ends.
pub const RUST_FILE: &str = ".rs";
/// The names of the files that are a crate's root, by Cargo's layout.
const ROOTS: [&str; 2] = ["lib.rs", "main.rs"];
/// The file a module is that names its folder.
const FOLDER_MODULE: &str = "mod.rs";
/// The folder of a package's binaries, each file or folder of it a crate of its own.
const BINARIES: &str = "bin";

/// A module: the folder of its child modules, and the files that may be it, two for the root of a
/// package that holds a library and a binary.
struct Module {
    children: String,
    files: Vec<String>,
}

fn those_of(files: &HashSet<String>, asked: impl IntoIterator<Item = String>) -> Vec<String> {
    asked.into_iter().filter(|f| files.contains(f)).collect()
}

/// The files that may be the module whose child modules are in `children`, no crate's root.
fn module_files(children: &str, files: &HashSet<String>) -> Vec<String> {
    those_of(
        files,
        [
            format!("{children}{RUST_FILE}"),
            posix::join(&[children, FOLDER_MODULE]),
        ],
    )
}

/// The roots of a crate in `folder`.
fn roots_in(folder: &str, files: &HashSet<String>) -> Vec<String> {
    those_of(files, ROOTS.map(|root| posix::join(&[folder, root])))
}

/// Whether `file` is a crate's root.
fn is_root(file: &str) -> bool {
    ROOTS.contains(&posix::basename(file).as_str())
        || posix::basename(&posix::dirname(file)) == BINARIES
}

/// The module the file `file` is.
fn module_of(file: &str) -> Module {
    let folder = posix::dirname(file);
    let own_folder = is_root(file) || posix::basename(file) == FOLDER_MODULE;
    let stem = posix::basename(file)
        .trim_end_matches(RUST_FILE)
        .to_string();
    Module {
        children: if own_folder {
            folder
        } else {
            posix::join(&[folder, stem])
        },
        files: vec![file.to_string()],
    }
}

/// The root of the crate `file` is in.
fn root_of(file: &str, files: &HashSet<String>) -> Option<Module> {
    if is_root(file) {
        return Some(module_of(file));
    }
    let mut folder = posix::dirname(file);
    loop {
        let roots = roots_in(&folder, files);
        if !roots.is_empty() {
            return Some(Module {
                children: folder,
                files: roots,
            });
        }
        let above = posix::dirname(&folder);
        if above == folder {
            return None;
        }
        folder = above;
    }
}

/// The module around the one whose child modules are in `children`.
fn parent_of(module: &Module, files: &HashSet<String>) -> Option<Module> {
    if module.files.iter().any(|file| is_root(file)) {
        return None;
    }
    let children = posix::dirname(&module.children);
    let mut found = roots_in(&children, files);
    found.extend(module_files(&children, files));
    Some(Module {
        children,
        files: found,
    })
}

/// The file of the module at `path`, written in `from` as `crate::a`, `self::a` or `self::super::a`:
/// None when no file, or no one file, is that module.
pub fn module_at(from: &str, path: &str, files: &HashSet<String>) -> Option<String> {
    let mut names = path.split("::");
    let mut at = match names.next()? {
        "crate" => root_of(from, files)?,
        "self" => module_of(from),
        _ => return None,
    };
    for name in names {
        at = if name == "super" {
            parent_of(&at, files)?
        } else {
            let children = posix::join(&[at.children.as_str(), name]);
            Module {
                files: module_files(&children, files),
                children,
            }
        };
        if at.files.is_empty() {
            return None;
        }
    }
    match &mut at.files[..] {
        [one] => Some(std::mem::take(one)),
        _ => None,
    }
}

/// The most steps from module to module a path is followed, `use` declarations included: one that
/// leads back to itself may grow at each step.
const STEPS_MAX: usize = 1000;

/// A path still to follow: from the module `module`, the inline ones around it outermost first, of
/// `file`, the names of `ahead`, the next one last.
#[derive(Clone, PartialEq, Eq, Hash)]
struct Asked {
    file: String,
    module: Vec<String>,
    ahead: Vec<String>,
}

/// Where one step of a path leads.
enum Reached {
    Value(u64),
    /// The paths left to follow, two when a file is in the package's library and its binary.
    On(Vec<Asked>),
}

/// The modules of the commit's crates by what each has under a name, so that a module is found only
/// where its parent declares it.
pub(crate) struct ModuleTree {
    /// Each file's entries, by the module's path in the file and the name.
    items: HashMap<String, HashMap<(String, String), Vec<ModuleItem>>>,
}

impl ModuleTree {
    pub fn new(exports: &HashMap<String, Vec<ExtractedExport>>) -> Self {
        let mut items: HashMap<String, HashMap<_, Vec<ModuleItem>>> = HashMap::new();
        for (file, given) in exports {
            for export in given {
                if let ExtractedExport::Item { module, name, is } = export {
                    let of_file = items.entry(file.clone()).or_default();
                    let key = (module.clone(), name.clone());
                    of_file.entry(key).or_default().push(is.clone());
                }
            }
        }
        Self { items }
    }

    fn held(&self, file: &str, module: &[String], name: &str) -> &[ModuleItem] {
        self.items
            .get(file)
            .and_then(|of_file| of_file.get(&(module.join("::"), name.to_string())))
            .map_or(&[], Vec::as_slice)
    }

    /// The modules around the module written in the file `file`: each one that declares it, by its
    /// file and the path of inline modules there, `mod a { mod b; }` for `a/b.rs`.
    fn parents(&self, file: &str, files: &HashSet<String>) -> Vec<(String, Vec<String>)> {
        let mut found = Vec::new();
        if is_root(file) {
            return found;
        }
        let own = module_of(file).children;
        let name = posix::basename(&own);
        let mut inline: Vec<String> = Vec::new();
        let mut folder = posix::dirname(&own);
        loop {
            let mut around = roots_in(&folder, files);
            around.extend(module_files(&folder, files));
            around.retain(|f| self.held(f, &inline, &name).contains(&ModuleItem::File));
            found.extend(around.into_iter().map(|f| (f, inline.clone())));
            let above = posix::dirname(&folder);
            if above == folder {
                return found;
            }
            inline.insert(0, posix::basename(&folder));
            folder = above;
        }
    }

    /// The roots of the crates `file` is in, found from module to parent.
    fn roots(&self, file: &str, files: &HashSet<String>) -> BTreeSet<String> {
        let mut roots = BTreeSet::new();
        let mut level = BTreeSet::from([file.to_string()]);
        while !level.is_empty() {
            let (ended, inner): (BTreeSet<_>, BTreeSet<_>) =
                level.into_iter().partition(|file| is_root(file));
            roots.extend(ended);
            let parents = inner.iter().flat_map(|f| self.parents(f, files));
            level = parents.map(|(parent, _)| parent).collect();
        }
        roots
    }

    /// The one function, tuple struct, `const` or `static` that `name` is in the module at `path`,
    /// written in `from` as `crate::a` or `self::a`, by its candidate's id. Each module on the way is
    /// one its parent declares, or one a `use` there brings in, and `name` an item of the last one or
    /// what a `use` of it brings in. None when a step is not proven, and when a file that is in two
    /// crates reaches two values.
    pub fn value_of(
        &self,
        from: &str,
        path: &str,
        name: &str,
        files: &HashSet<String>,
    ) -> Option<u64> {
        let names = path.split("::").chain([name]).map(str::to_string);
        let mut ahead: Vec<String> = names.collect();
        ahead.reverse();
        let mut asked = vec![Asked {
            file: from.to_string(),
            module: Vec::new(),
            ahead,
        }];
        let mut seen = HashSet::new();
        let mut value = None;
        while let Some(next) = asked.pop() {
            if !seen.insert(next.clone()) {
                continue;
            }
            if seen.len() > STEPS_MAX {
                return None;
            }
            match self.step(next, files)? {
                Reached::Value(id) if value.is_some_and(|other| other != id) => return None,
                Reached::Value(id) => value = Some(id),
                Reached::On(paths) => asked.extend(paths),
            }
        }
        value
    }

    fn step(&self, mut asked: Asked, files: &HashSet<String>) -> Option<Reached> {
        let name = asked.ahead.pop()?;
        let around = match name.as_str() {
            "self" => return Some(Reached::On(vec![asked])),
            "super" if asked.module.pop().is_some() => return Some(Reached::On(vec![asked])),
            "super" => self.parents(&asked.file, files),
            "crate" => {
                let roots = self.roots(&asked.file, files).into_iter();
                roots.map(|root| (root, Vec::new())).collect()
            }
            _ => return self.item_step(asked, name, files),
        };
        let paths: Vec<Asked> = around
            .into_iter()
            .map(|(file, module)| Asked {
                file,
                module,
                ahead: asked.ahead.clone(),
            })
            .collect();
        (!paths.is_empty()).then_some(Reached::On(paths))
    }

    /// The step to the item `name` of the module `asked` is at.
    fn item_step(
        &self,
        mut asked: Asked,
        name: String,
        files: &HashSet<String>,
    ) -> Option<Reached> {
        let is_value = asked.ahead.is_empty();
        let held = self.held(&asked.file, &asked.module, &name);
        let declared = held.iter().find(|item| match item {
            ModuleItem::Value(_) => is_value,
            ModuleItem::File | ModuleItem::Inline => !is_value,
            ModuleItem::Used { .. } => false,
        });
        // What the module declares comes first: `mod rate; use rate::rate;` brings in a value.
        let used = || held.iter().find(|i| matches!(i, ModuleItem::Used { .. }));
        let item = declared.or_else(used)?;
        match item {
            ModuleItem::Value(id) => return Some(Reached::Value(*id as u64)),
            ModuleItem::Inline => asked.module.push(name),
            ModuleItem::File => {
                let mut folder = vec![module_of(&asked.file).children];
                folder.append(&mut asked.module);
                folder.push(name);
                asked.file = file_of(&posix::join(&folder), files)?;
            }
            ModuleItem::Used { source, original } => {
                asked.module.clear();
                asked.ahead.push(original.clone());
                asked.ahead.extend(source.rsplit("::").map(str::to_string));
            }
        }
        Some(Reached::On(vec![asked]))
    }
}

/// The one file the module whose child modules are in `children` is written in.
fn file_of(children: &str, files: &HashSet<String>) -> Option<String> {
    match &mut module_files(children, files)[..] {
        [one] => Some(std::mem::take(one)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use code_graph_extract::contract::ExtractedExport;
    use code_graph_extract::contract::ModuleItem::{self, File, Inline, Value};

    use super::{ModuleTree, module_at};

    #[test]
    fn a_module_is_found_by_its_place_in_the_crate() {
        let files = [
            "src/lib.rs",
            "src/main.rs",
            "src/a.rs",
            "src/a/b.rs",
            "src/c/mod.rs",
            "src/c/d.rs",
            "src/bin/tool.rs",
            "src/bin/helper.rs",
            "one/main.rs",
            "one/x.rs",
        ]
        .map(str::to_string)
        .into();
        let at = |from: &str, path: &str| module_at(from, path, &files);
        let some = |file: &str| Some(file.to_string());
        assert_eq!(at("src/lib.rs", "self::a"), some("src/a.rs"));
        assert_eq!(at("src/lib.rs", "crate"), some("src/lib.rs"));
        assert_eq!(at("src/a/b.rs", "crate::c::d"), some("src/c/d.rs"));
        assert_eq!(at("src/a/b.rs", "self::super"), some("src/a.rs"));
        assert_eq!(at("src/c/d.rs", "self::super"), some("src/c/mod.rs"));
        assert_eq!(at("src/c/d.rs", "self::super::super::a"), some("src/a.rs"));
        assert_eq!(at("src/a.rs", "self::b"), some("src/a/b.rs"));
        assert_eq!(at("one/x.rs", "crate"), some("one/main.rs"));
        // The library and the binary of one package are both the root of `src/a.rs`.
        assert_eq!(at("src/a.rs", "crate"), None);
        assert_eq!(
            at("src/bin/tool.rs", "crate::helper"),
            some("src/bin/helper.rs")
        );
        assert_eq!(at("src/lib.rs", "self::missing"), None);
        assert_eq!(at("src/lib.rs", "serde"), None);
    }

    /// The tree of files with these entries, `module::name` each, a value's id its place in the list.
    fn tree(files: &[(&str, &[(&str, ModuleItem)])]) -> (ModuleTree, HashSet<String>) {
        let exports = files.iter().map(|(file, items)| {
            let given = items.iter().map(|(path, is)| {
                let (module, name) = path.rsplit_once("::").unwrap_or(("", path));
                ExtractedExport::Item {
                    module: module.to_string(),
                    name: name.to_string(),
                    is: is.clone(),
                }
            });
            (file.to_string(), given.collect())
        });
        let names = files.iter().map(|(file, _)| file.to_string()).collect();
        (ModuleTree::new(&exports.collect()), names)
    }

    fn used(source: &str, original: &str) -> ModuleItem {
        ModuleItem::Used {
            source: source.to_string(),
            original: original.to_string(),
        }
    }

    #[test]
    fn a_value_is_found_where_each_module_on_the_way_is_declared() {
        let (tree, files) = tree(&[
            (
                "src/lib.rs",
                &[
                    ("a", File),
                    ("c", File),
                    ("TOP", Value(1)),
                    ("in", Inline),
                    ("in::d", File),
                    ("in::X", Value(9)),
                ],
            ),
            ("src/a.rs", &[("b", File), ("X", Value(2))]),
            ("src/a/b.rs", &[("X", Value(3))]),
            ("src/a/stray.rs", &[("X", Value(4))]),
            (
                "src/c/mod.rs",
                &[("X", used("crate::a::b", "X")), ("m", used("crate", "a"))],
            ),
            ("src/in/d.rs", &[("X", Value(5))]),
        ]);
        let at = |from: &str, path: &str, name: &str| tree.value_of(from, path, name, &files);
        assert_eq!(at("src/a/b.rs", "crate", "TOP"), Some(1));
        assert_eq!(at("src/a/b.rs", "self::super", "X"), Some(2));
        assert_eq!(at("src/lib.rs", "self::a::b", "X"), Some(3));
        // Through a `use` that gives a name again, and one that gives a module again.
        assert_eq!(at("src/a.rs", "crate::c", "X"), Some(3));
        assert_eq!(at("src/lib.rs", "self::c::m::b", "X"), Some(3));
        assert_eq!(at("src/lib.rs", "self::in", "X"), Some(9));
        assert_eq!(at("src/a.rs", "crate::in::d", "X"), Some(5));
        assert_eq!(at("src/in/d.rs", "self::super", "X"), Some(9));
        assert_eq!(at("src/in/d.rs", "self::super::super", "TOP"), Some(1));
        // A file no module declares is in no crate, and its items in no module.
        assert_eq!(at("src/lib.rs", "self::a::stray", "X"), None);
        assert_eq!(at("src/a/stray.rs", "self::super", "X"), None);
        assert_eq!(at("src/a/stray.rs", "crate", "TOP"), None);
        assert_eq!(at("src/lib.rs", "self::super", "TOP"), None);
        assert_eq!(at("src/lib.rs", "self", "a"), None);
    }

    #[test]
    fn a_file_in_two_crates_reaches_only_what_both_give() {
        let root = |id| {
            [
                ("a", File),
                ("SAME", used("self::a", "X")),
                ("OWN", Value(id)),
            ]
        };
        let (tree, files) = tree(&[
            ("src/lib.rs", &root(1)),
            ("src/main.rs", &root(2)),
            ("src/a.rs", &[("X", Value(3)), ("of_lib", File)]),
            ("src/a/of_lib.rs", &[]),
            ("two/lib.rs", &[("a", File), ("X", Value(4))]),
            ("two/main.rs", &[("X", Value(5))]),
            ("two/a.rs", &[]),
        ]);
        let at = |from: &str, path: &str, name: &str| tree.value_of(from, path, name, &files);
        assert_eq!(at("src/a.rs", "crate", "SAME"), Some(3));
        assert_eq!(at("src/a.rs", "crate", "OWN"), None);
        assert_eq!(at("src/a/of_lib.rs", "crate::a", "X"), Some(3));
        // The library alone declares the module, so its root is the one.
        assert_eq!(at("two/a.rs", "crate", "X"), Some(4));
    }

    #[test]
    fn uses_that_lead_back_to_themselves_give_nothing() {
        let (tree, files) = tree(&[
            (
                "src/lib.rs",
                &[
                    ("a", File),
                    ("X", used("self::a", "X")),
                    ("m", used("self::m", "m")),
                ],
            ),
            ("src/a.rs", &[("X", used("crate", "X"))]),
        ]);
        let at = |path: &str| tree.value_of("src/lib.rs", path, "X", &files);
        assert_eq!(at("self"), None);
        assert_eq!(at("self::m"), None);
    }
}
