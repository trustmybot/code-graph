//! The file a module of a Rust crate is written in (items/modules.html#module-source-filenames of
//! the Rust Reference), read off the commit's files and their `mod` lines. A crate's root is a file
//! of Cargo's layout or the nearest `lib.rs` or `main.rs` above a file, unless a `mod` line makes it
//! a module; what a `#[path]` attribute or a macro places is in no crate the lookup can prove, and
//! a root of another name is not read.
use std::collections::{BTreeSet, HashMap, HashSet};

use code_graph_extract::contract::{ExtractedExport, ModuleItem};

use crate::posix;

/// How the name of a Rust file ends.
pub const RUST_FILE: &str = ".rs";
/// The names of the files that are a crate's root, by Cargo's layout.
const LIBRARY: &str = "lib.rs";
const BINARY: &str = "main.rs";
const ROOTS: [&str; 2] = [LIBRARY, BINARY];
/// The file a module is that names its folder.
const FOLDER_MODULE: &str = "mod.rs";
/// The folder of a package's code, and the one there of its binaries, each file or folder of it a
/// crate of its own (The Cargo Book, "Package Layout").
const SOURCES: &str = "src";
const BINARIES: &str = "bin";
/// The function a binary starts at (crates-and-source-files.html#main-functions).
const MAIN: &str = "main";
/// The name a path gives the module it is written in.
const OWN_MODULE: &str = "self";

/// A module: the folders its child modules may be in, and the files that may be it, two for the
/// root of a package that holds a library and a binary.
struct Module {
    children: Vec<String>,
    files: Vec<String>,
}

/// The two paths the module whose child modules are in `children` may be written at, when it is no
/// crate's root.
fn module_paths(children: &str) -> [String; 2] {
    [
        format!("{children}{RUST_FILE}"),
        posix::join(&[children, FOLDER_MODULE]),
    ]
}

/// The name of the folder `folder` is in, or of a file's.
fn folder_name(path: &str) -> String {
    posix::basename(&posix::dirname(path))
}

/// Whether the name or the folder of `file` is one a crate's root has.
fn may_be_root(file: &str) -> bool {
    ROOTS.contains(&posix::basename(file).as_str()) || folder_name(file) == BINARIES
}

/// Whether Cargo takes `file` for a crate's root with nothing written in `Cargo.toml`.
fn is_in_layout(file: &str) -> bool {
    let folder = posix::dirname(file);
    let in_binaries =
        |path: &str| folder_name(path) == BINARIES && folder_name(&posix::dirname(path)) == SOURCES;
    let name = posix::basename(file);
    (ROOTS.contains(&name.as_str()) && folder_name(file) == SOURCES)
        || in_binaries(file)
        || (name == BINARY && in_binaries(&folder))
}

/// The folder a file named for its module, `a.rs`, keeps its child modules in, `a`.
fn stem_folder(file: &str) -> String {
    file.strip_suffix(RUST_FILE).unwrap_or(file).to_string()
}

/// The names of the path of an inline module in its file, none for the file's own module.
fn names_in(module: &str) -> Vec<String> {
    let names = module.split("::").filter(|name| !name.is_empty());
    names.map(str::to_string).collect()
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

/// A module: its file, and the path of the inline ones there, outermost first.
type Place = (String, Vec<String>);

/// Where one step of a path leads.
enum Reached {
    Value(u64),
    /// The paths left to follow, two when a file is in the package's library and its binary.
    On(Vec<Asked>),
}

/// A `mod` line that may be the one of a file: the file it is written in, the inline modules around
/// it there, and whether it is so when that file keeps its child modules in its own folder, as a
/// root does, or in the one of its stem.
struct Line {
    file: String,
    inline: Vec<String>,
    own_folder: bool,
}

/// The modules of the commit's crates by what each has under a name, so that a module is found only
/// where its parent declares it.
#[derive(Default)]
pub(crate) struct ModuleTree {
    files: HashSet<String>,
    /// Of them, the ones the graph does not read, whose `mod` lines are not known.
    unread: HashSet<String>,
    /// Each file's entries, by the module's path in the file and the name.
    items: HashMap<String, HashMap<(String, String), Vec<ModuleItem>>>,
    /// The `mod` lines that may be each file's.
    lines: HashMap<String, Vec<Line>>,
    /// The files a `#[path]` attribute or a macro's input may make a module of, wherever it is.
    placed: HashSet<String>,
    /// Of the files that may be a root by their name, whether a `mod` line declares each.
    declared: HashMap<String, bool>,
}

impl ModuleTree {
    /// `files` is every path of the commit, those the graph does not read included.
    pub fn new(
        exports: &HashMap<String, Vec<ExtractedExport>>,
        files: impl IntoIterator<Item = String>,
    ) -> Self {
        let mut tree = Self {
            files: files
                .into_iter()
                .filter(|f| f.ends_with(RUST_FILE))
                .collect(),
            ..Self::default()
        };
        for (file, given) in exports {
            let folders = [posix::dirname(file), stem_folder(file)];
            for export in given {
                match export {
                    ExtractedExport::Item { module, name, is } => {
                        let of_file = tree.items.entry(file.clone()).or_default();
                        let key = (module.clone(), name.clone());
                        of_file.entry(key).or_default().push(is.clone());
                    }
                    // Which folder the path starts at depends on what the file is: each counts.
                    ExtractedExport::Placed { module, path } => {
                        for folder in &folders {
                            for inline in ["", module.replace("::", "/").as_str()] {
                                let at = posix::join(&[folder.as_str(), inline, path]);
                                if tree.files.contains(&at) {
                                    tree.placed.insert(at);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        let unread = tree.files.iter().filter(|f| !tree.items.contains_key(*f));
        tree.unread = unread.cloned().collect();
        for (file, of_file) in &tree.items {
            for ((module, name), held) in of_file {
                if !held.contains(&ModuleItem::File) {
                    continue;
                }
                let inline = names_in(module);
                for (folder, own_folder) in
                    [(posix::dirname(file), true), (stem_folder(file), false)]
                {
                    let children =
                        [&[folder], inline.as_slice(), std::slice::from_ref(name)].concat();
                    for path in tree.those_of(module_paths(&posix::join(&children))) {
                        tree.lines.entry(path).or_default().push(Line {
                            file: file.clone(),
                            inline: inline.clone(),
                            own_folder,
                        });
                    }
                }
            }
        }
        let mut asked: Vec<String> = tree
            .files
            .iter()
            .filter(|f| may_be_root(f))
            .cloned()
            .collect();
        asked.sort();
        for file in asked {
            tree.settle(&file);
        }
        tree
    }

    /// Works out whether a `mod` line declares `file`, after the same of the files with those
    /// lines: where theirs are depends on it. Two that declare each other compile in no crate.
    fn settle(&mut self, file: &str) {
        if !may_be_root(file) || self.declared.contains_key(file) {
            return;
        }
        self.declared.insert(file.to_string(), false);
        let around: BTreeSet<String> = self
            .lines
            .get(file)
            .into_iter()
            .flatten()
            .map(|line| line.file.clone())
            .collect();
        for parent in around {
            self.settle(&parent);
        }
        let is = self.lines_of(file).next().is_some();
        self.declared.insert(file.to_string(), is);
    }

    /// The `mod` lines that declare `file`.
    fn lines_of(&self, file: &str) -> impl Iterator<Item = &Line> {
        self.lines.get(file).into_iter().flatten().filter(|line| {
            let (own, stem) = self.keeps_children(&line.file);
            if line.own_folder { own } else { stem }
        })
    }

    fn is_declared(&self, file: &str) -> bool {
        self.declared.get(file) == Some(&true)
    }

    /// Whether `file` is a crate's root. One a `mod` line declares is a module, and a root beside
    /// that only where Cargo builds it too: the package's library, or a binary, which has a `main`.
    /// One no line is found for, outside Cargo's layout, is a root by its name alone, unless its
    /// folder is a module's: a macro may write the line.
    fn is_root(&self, file: &str) -> bool {
        if !may_be_root(file) {
            return false;
        }
        if self.is_declared(file) {
            return is_in_layout(file)
                && ((posix::basename(file) == LIBRARY && folder_name(file) == SOURCES)
                    || self.held(file, &[], MAIN).contains(&ModuleItem::Entry));
        }
        is_in_layout(file)
            || !self.placed.contains(file)
                && self
                    .those_of(module_paths(&posix::dirname(file)))
                    .is_empty()
    }

    /// Whether `file` may keep its child modules in its own folder, and whether in the one of its
    /// stem; both when what the file is leaves it open.
    fn keeps_children(&self, file: &str) -> (bool, bool) {
        if posix::basename(file) == FOLDER_MODULE {
            return (true, false);
        }
        let root = self.is_root(file);
        let declared = self.is_declared(file);
        let own = root || self.placed.contains(file) || (may_be_root(file) && !declared);
        (own, !root || declared)
    }

    /// The folders `file` may keep its child modules in, the one of its stem last.
    fn folders(&self, file: &str) -> Vec<String> {
        let (own, stem) = self.keeps_children(file);
        let own = own.then(|| posix::dirname(file));
        own.into_iter()
            .chain(stem.then(|| stem_folder(file)))
            .collect()
    }

    fn those_of(&self, asked: impl IntoIterator<Item = String>) -> Vec<String> {
        let files = asked.into_iter().filter(|f| self.files.contains(f));
        files.collect()
    }

    /// The roots named `lib.rs` and `main.rs` in `folder`.
    fn roots_in(&self, folder: &str) -> Vec<String> {
        let mut roots = self.those_of(ROOTS.map(|root| posix::join(&[folder, root])));
        roots.retain(|root| self.is_root(root));
        roots
    }

    /// The root of the crate `file` is in: by the `mod` lines from the file up, else the nearest
    /// above it.
    fn root_of(&self, file: &str) -> Option<Module> {
        let roots = self.roots(file);
        let folders: BTreeSet<String> = roots.iter().map(|root| posix::dirname(root)).collect();
        if let Some(folder) = folders.first() {
            let mut files = roots.clone();
            if !roots.contains(file) || roots.len() > 1 {
                files.extend(self.roots_in(folder));
            }
            return (folders.len() == 1).then(|| Module {
                children: vec![folder.clone()],
                files: files.into_iter().collect(),
            });
        }
        let mut folder = posix::dirname(file);
        if self.is_root(file) {
            return Some(Module {
                children: vec![folder],
                files: vec![file.to_string()],
            });
        }
        loop {
            let files = self.roots_in(&folder);
            let above = posix::dirname(&folder);
            if !files.is_empty() {
                return Some(Module {
                    children: vec![folder],
                    files,
                });
            }
            if above == folder {
                return None;
            }
            folder = above;
        }
    }

    /// The module around `module`.
    fn parent_of(&self, module: &Module) -> Option<Module> {
        if module.files.iter().any(|file| self.is_root(file)) {
            return None;
        }
        let children = posix::dirname(module.children.last()?);
        let mut files = self.roots_in(&children);
        files.extend(self.those_of(module_paths(&children)));
        Some(Module {
            children: vec![children],
            files,
        })
    }

    /// The file of the module at `path`, written in `from` as `crate::a`, `self::a` or
    /// `self::super::a`, for the names a `use` gives again and the trait of an implementation: None
    /// when no file, or no one file, is that module. It is found by its place alone, whether a
    /// `mod` line on the way is there or not.
    pub fn module_at(&self, from: &str, path: &str) -> Option<String> {
        let mut names = path.split("::");
        let mut at = match names.next()? {
            "crate" => self.root_of(from)?,
            OWN_MODULE => Module {
                children: self.folders(from),
                files: vec![from.to_string()],
            },
            _ => return None,
        };
        for name in names {
            at = if name == "super" {
                self.parent_of(&at)?
            } else {
                let below = at.children.iter();
                let children: Vec<String> = below
                    .map(|folder| posix::join(&[folder.as_str(), name]))
                    .collect();
                Module {
                    files: self.those_of(children.iter().flat_map(|c| module_paths(c))),
                    children,
                }
            };
            if at.files.is_empty() {
                return None;
            }
        }
        sole(at.files)
    }

    fn held(&self, file: &str, module: &[String], name: &str) -> &[ModuleItem] {
        self.items
            .get(file)
            .and_then(|of_file| of_file.get(&(module.join("::"), name.to_string())))
            .map_or(&[], Vec::as_slice)
    }

    /// The modules around the module written in the file `file`: each one that declares it, by its
    /// file and the path of inline modules there, `mod a { mod b; }` for `a/b.rs`. None for a file
    /// that may have another place too, which is not read.
    fn parents(&self, file: &str) -> Vec<Place> {
        if self.may_be_elsewhere(file) {
            return Vec::new();
        }
        self.lines_of(file)
            .map(|line| (line.file.clone(), line.inline.clone()))
            .collect()
    }

    /// Whether `file` may be a module of a file that is not found: placed there, or declared by one
    /// the graph does not read.
    fn may_be_elsewhere(&self, file: &str) -> bool {
        if self.placed.contains(file) {
            return true;
        }
        if self.unread.is_empty() {
            return false;
        }
        let mut folder = posix::dirname(file);
        if posix::basename(file) == FOLDER_MODULE {
            folder = posix::dirname(&folder);
        }
        if posix::basename(&folder) == BINARIES
            && self.unread.iter().any(|f| posix::dirname(f) == folder)
        {
            return true;
        }
        loop {
            let [library, binary] = ROOTS.map(|root| posix::join(&[folder.as_str(), root]));
            let [named, inside] = module_paths(&folder);
            let around = [library, binary, named, inside];
            if around.iter().any(|f| self.unread.contains(f)) {
                return true;
            }
            let above = posix::dirname(&folder);
            if above == folder {
                return false;
            }
            folder = above;
        }
    }

    /// The roots of the crates `file` is in, found from module to parent: none when a module on
    /// the way may be in a crate that is not found.
    fn roots(&self, file: &str) -> BTreeSet<String> {
        let mut roots = BTreeSet::new();
        let mut seen = HashSet::new();
        let mut asked = vec![file.to_string()];
        while let Some(file) = asked.pop() {
            if !seen.insert(file.clone()) {
                continue;
            }
            if self.may_be_elsewhere(&file) {
                return BTreeSet::new();
            }
            asked.extend(self.parents(&file).into_iter().map(|(parent, _)| parent));
            if self.is_root(&file) {
                roots.insert(file);
            }
        }
        roots
    }

    /// The one function, tuple struct, `const` or `static` that `name` is in the module at `path`,
    /// written in `from` as `crate::a` or `self::a`, by its candidate's id. Each module on the way is
    /// one its parent declares, or one a `use` there brings in, and `name` an item of the last one or
    /// what a `use` of it brings in. None when a step is not proven, and when a file that is in two
    /// crates reaches two values. A module some builds leave out is proven where `from` is in it:
    /// no build has the one without the other.
    pub fn value_of(&self, from: &str, path: &str, name: &str) -> Option<u64> {
        let names = path.split("::").chain([name]).map(str::to_string);
        let mut ahead: Vec<String> = names.collect();
        ahead.reverse();
        let mut asked = vec![Asked {
            file: from.to_string(),
            module: Vec::new(),
            ahead,
        }];
        let there = self.around(from);
        let mut seen = HashSet::new();
        let mut value = None;
        while let Some(next) = asked.pop() {
            if !seen.insert(next.clone()) {
                continue;
            }
            if seen.len() > STEPS_MAX {
                return None;
            }
            match self.step(next, &there)? {
                Reached::Value(id) if value.is_some_and(|other| other != id) => return None,
                Reached::Value(id) => value = Some(id),
                Reached::On(paths) => asked.extend(paths),
            }
        }
        value
    }

    fn step(&self, mut asked: Asked, there: &HashSet<Place>) -> Option<Reached> {
        let name = asked.ahead.pop()?;
        let around: Vec<Place> = match name.as_str() {
            "self" => return Some(Reached::On(vec![asked])),
            "super" if asked.module.pop().is_some() => return Some(Reached::On(vec![asked])),
            "super" => self.parents(&asked.file),
            "crate" => {
                let roots = self.roots(&asked.file).into_iter();
                roots.map(|root| (root, Vec::new())).collect()
            }
            _ => return self.item_step(asked, name, there),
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
    fn item_step(&self, mut asked: Asked, name: String, there: &HashSet<Place>) -> Option<Reached> {
        let is_value = asked.ahead.is_empty();
        let held = self.held(&asked.file, &asked.module, &name);
        if is_value
            && let Some(ModuleItem::Value(id)) =
                held.iter().find(|i| matches!(i, ModuleItem::Value(_)))
        {
            return Some(Reached::Value(*id as u64));
        }
        // What the module declares comes first: `mod rate; use rate::rate;` brings in a value.
        let modules = held
            .iter()
            .filter(|i| !is_value && matches!(i, ModuleItem::File | ModuleItem::Inline));
        let mut places = modules.map(|item| self.place_below(&asked, &name, item));
        if held.contains(&ModuleItem::Unproven) && !is_value {
            (asked.file, asked.module) = places.flatten().find(|place| there.contains(place))?;
        } else if let Some(place) = places.next() {
            let place = place?;
            // The file itself may say that some builds leave it out.
            let own = self.held(&place.0, &[], OWN_MODULE);
            let is_sure = !place.1.is_empty() || !own.contains(&ModuleItem::Unproven);
            (asked.file, asked.module) = Some(place).filter(|p| is_sure || there.contains(p))?;
        } else {
            let (source, original) = held.iter().find_map(|i| match i {
                ModuleItem::Used { source, original } => Some((source, original)),
                _ => None,
            })?;
            asked.module.clear();
            asked.ahead.push(original.clone());
            asked.ahead.extend(source.rsplit("::").map(str::to_string));
        }
        Some(Reached::On(vec![asked]))
    }

    /// Where the module `name` of the one `asked` is at is written, `item` its entry there: None
    /// when no file, or no one file, is it.
    fn place_below(&self, asked: &Asked, name: &str, item: &ModuleItem) -> Option<Place> {
        let module = [asked.module.as_slice(), &[name.to_string()]].concat();
        if *item == ModuleItem::Inline {
            return Some((asked.file.clone(), module));
        }
        let mut folders = self.folders(&asked.file);
        // A file no line declares may be the root of a crate Cargo has no name for, a test's.
        if self.lines_of(&asked.file).next().is_none() {
            folders.push(posix::dirname(&asked.file));
        }
        let below = module.join("/");
        let paths = folders
            .iter()
            .flat_map(|folder| module_paths(&posix::join(&[folder.as_str(), &below])));
        let paths: BTreeSet<String> = paths.collect();
        Some((sole(self.those_of(paths))?, Vec::new()))
    }

    /// The modules the file `from` is in, its own included: each is there in every build that has
    /// `from`. None from a file on that may have another place too.
    fn around(&self, from: &str) -> HashSet<Place> {
        let mut found = HashSet::new();
        let mut asked: Vec<Place> = vec![(from.to_string(), Vec::new())];
        while let Some((file, inline)) = asked.pop() {
            if self.may_be_elsewhere(&file) || !found.insert((file.clone(), inline.clone())) {
                continue;
            }
            match inline.split_last() {
                Some((_, outer)) => asked.push((file, outer.to_vec())),
                None => asked.extend(self.parents(&file)),
            }
        }
        found
    }
}

fn sole(mut files: Vec<String>) -> Option<String> {
    if files.len() == 1 { files.pop() } else { None }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use code_graph_extract::contract::ModuleItem::{self, File, Inline, Value};
    use code_graph_extract::contract::{ExtractedExport, Extraction};

    use code_graph_extract::rust::extract_rust;

    use super::ModuleTree;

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
        .map(str::to_string);
        let tree = ModuleTree::new(&HashMap::new(), files);
        let at = |from: &str, path: &str| tree.module_at(from, path);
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

    #[test]
    fn a_name_given_again_is_looked_up_from_the_root_the_mod_lines_lead_to() {
        let tree = tree(&[
            ("src/lib.rs", &[("cmd", File), ("a", File)]),
            ("src/a.rs", &[]),
            ("src/cmd/mod.rs", &[("main", File), ("y", File)]),
            ("src/cmd/main.rs", &[("x", File)]),
            ("src/cmd/main/x.rs", &[]),
            ("src/cmd/x.rs", &[]),
            ("src/cmd/y.rs", &[]),
            (
                "src/bin/tool.rs",
                &[("args", File), ("deep", Inline), ("deep::er", File)],
            ),
            ("src/bin/args.rs", &[]),
            ("src/bin/deep/er.rs", &[]),
        ]);
        let at = |from: &str, path: &str| tree.module_at(from, path);
        let some = |file: &str| Some(file.to_string());
        assert_eq!(at("src/cmd/main.rs", "crate::a"), some("src/a.rs"));
        assert_eq!(at("src/cmd/main.rs", "crate"), some("src/lib.rs"));
        assert_eq!(at("src/cmd/main.rs", "self::x"), some("src/cmd/main/x.rs"));
        assert_eq!(at("src/cmd/main.rs", "self::super"), some("src/cmd/mod.rs"));
        assert_eq!(
            at("src/cmd/main/x.rs", "self::super"),
            some("src/cmd/main.rs")
        );
        assert_eq!(at("src/cmd/y.rs", "crate::a"), some("src/a.rs"));
        assert_eq!(at("src/cmd/y.rs", "self::super"), some("src/cmd/mod.rs"));
        assert_eq!(at("src/bin/args.rs", "crate"), some("src/bin/tool.rs"));
        assert_eq!(
            at("src/bin/deep/er.rs", "crate::args"),
            some("src/bin/args.rs")
        );
    }

    /// The tree of files with these entries, `module::name` each, a value's id its place in the list.
    fn tree(files: &[(&str, &[(&str, ModuleItem)])]) -> ModuleTree {
        let exports = files.iter().map(|(file, items)| {
            let given = items.iter().map(|(path, is)| {
                let (module, name) = path.rsplit_once("::").unwrap_or(("", path));
                ExtractedExport::Item {
                    module: module.to_string(),
                    name: name.to_string(),
                    is: is.clone(),
                }
            });
            let own = ExtractedExport::Item {
                module: String::new(),
                name: "self".to_string(),
                is: Inline,
            };
            (file.to_string(), given.chain([own]).collect())
        });
        let names = files.iter().map(|(file, _)| file.to_string());
        ModuleTree::new(&exports.collect(), names)
    }

    fn used(source: &str, original: &str) -> ModuleItem {
        ModuleItem::Used {
            source: source.to_string(),
            original: original.to_string(),
        }
    }

    #[test]
    fn a_value_is_found_where_each_module_on_the_way_is_declared() {
        let tree = tree(&[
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
        let at = |from: &str, path: &str, name: &str| tree.value_of(from, path, name);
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
        let tree = tree(&[
            ("src/lib.rs", &root(1)),
            ("src/main.rs", &root(2)),
            ("src/a.rs", &[("X", Value(3)), ("of_lib", File)]),
            ("src/a/of_lib.rs", &[]),
            ("two/lib.rs", &[("a", File), ("X", Value(4))]),
            ("two/main.rs", &[("X", Value(5))]),
            ("two/a.rs", &[]),
        ]);
        let at = |from: &str, path: &str, name: &str| tree.value_of(from, path, name);
        assert_eq!(at("src/a.rs", "crate", "SAME"), Some(3));
        assert_eq!(at("src/a.rs", "crate", "OWN"), None);
        assert_eq!(at("src/a/of_lib.rs", "crate::a", "X"), Some(3));
        // The library alone declares the module, so its root is the one.
        assert_eq!(at("two/a.rs", "crate", "X"), Some(4));
    }

    #[test]
    fn uses_that_lead_back_to_themselves_give_nothing() {
        let tree = tree(&[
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
        let at = |path: &str| tree.value_of("src/lib.rs", path, "X");
        assert_eq!(at("self"), None);
        assert_eq!(at("self::m"), None);
    }

    /// What `f` reads by its one edge, as the file of its target, in a project of these files: what
    /// the extractor proves in the file, or the module tree through the others.
    fn read_by_f(files: &[(&str, &str)]) -> Option<String> {
        read_by_f_beside(files, &[])
    }

    /// The same beside the files `unread`, which are there and not read.
    fn read_by_f_beside(files: &[(&str, &str)], unread: &[&str]) -> Option<String> {
        let mut exports = HashMap::new();
        let mut targets = HashMap::new();
        let mut read = Vec::new();
        for (index, &(file, text)) in files.iter().enumerate() {
            let id = |row: usize| index * 1000 + row;
            let Extraction {
                symbols,
                edges,
                exports: given,
                ..
            } = extract_rust(file, text).expect("a Rust file");
            targets.extend((0..symbols.len()).map(|row| (id(row), file)));
            let with_ids = given.into_iter().map(|export| match export {
                ExtractedExport::Item {
                    module,
                    name,
                    is: Value(row),
                } => ExtractedExport::Item {
                    module,
                    name,
                    is: Value(id(row)),
                },
                other => other,
            });
            exports.insert(file.to_string(), with_ids.collect());
            let of_f = edges
                .into_iter()
                .filter(|e| e.kind == "references" && symbols[e.src].qualified_name.ends_with('f'));
            read.extend(of_f.map(|e| (file, e.target.map(id), e.hint, e.dst_name)));
        }
        let paths = files.iter().map(|(file, _)| file).chain(unread);
        let tree = ModuleTree::new(&exports, paths.map(|file| file.to_string()));
        let mut found = read.into_iter().filter_map(|(file, target, module, name)| {
            target.or_else(|| {
                let id = tree.value_of(file, &module?, &name)?;
                Some(id as usize)
            })
        });
        let target = found.next();
        assert_eq!(found.next(), None, "one read of f");
        target.map(|id| targets[&id].to_string())
    }

    #[test]
    fn a_file_that_is_not_read_may_declare_the_module_or_be_it() {
        let own = "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }";
        let up = "pub const fn f() -> u8 { crate::K }";
        let root = ("src/lib.rs", "pub const K: u8 = 1; pub mod a;");
        let main = [("core/main.rs", own)];
        assert_eq!(read_by_f(&main).as_deref(), Some("core/main.rs"));
        for unread in ["core/mod.rs", "core.rs", "core/lib.rs", "lib.rs"] {
            assert_eq!(read_by_f_beside(&main, &[unread]), None, "{unread}");
        }
        let elsewhere = read_by_f_beside(&main, &["core/x.rs", "two/lib.rs"]);
        assert_eq!(elsewhere.as_deref(), Some("core/main.rs"));
        // A binary that is not read may have the module too, and with it another root.
        let two = [root, ("src/a.rs", up)];
        assert_eq!(read_by_f(&two).as_deref(), Some("src/lib.rs"));
        assert_eq!(read_by_f_beside(&two, &["src/main.rs"]), None);
        let tool = [("src/bin/tool.rs", own)];
        assert_eq!(read_by_f(&tool).as_deref(), Some("src/bin/tool.rs"));
        assert_eq!(read_by_f_beside(&tool, &["src/bin/other.rs"]), None);
        // The module's file is one of two, and one of them is not read.
        let test = [
            ("tests/t.rs", "mod x; pub const fn f() -> u8 { x::K }"),
            ("tests/t/x.rs", "pub const K: u8 = 2;"),
        ];
        assert_eq!(read_by_f(&test).as_deref(), Some("tests/t/x.rs"));
        assert_eq!(read_by_f_beside(&test, &["tests/x.rs"]), None);
    }

    /// A project's files, and the file that declares what `f` reads: None when the builds of the
    /// project read two declarations, or when no edge is proven. rustc gives the same declaration
    /// in every build, with `--cfg w` and without, that reads one.
    type Project = (
        &'static str,
        &'static [(&'static str, &'static str)],
        Option<&'static str>,
    );

    /// The files that are a crate's root, and those a `mod` line makes a module.
    const ROOTS: &[Project] = &[
        (
            "a declared main.rs is a module",
            &[
                ("src/lib.rs", "pub const K: u8 = 1; pub mod cmd;"),
                ("src/cmd/mod.rs", "pub mod main;"),
                (
                    "src/cmd/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            Some("src/lib.rs"),
        ),
        (
            "and a declared lib.rs",
            &[
                ("src/lib.rs", "pub const K: u8 = 1; pub mod cmd;"),
                ("src/cmd.rs", "pub mod lib;"),
                (
                    "src/cmd/lib.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            Some("src/lib.rs"),
        ),
        (
            "its parent is the module that declares it",
            &[
                ("src/lib.rs", "pub const K: u8 = 1; pub mod cmd;"),
                ("src/cmd/mod.rs", "pub const K: u8 = 3; pub mod main;"),
                ("src/cmd/main.rs", "pub const fn f() -> u8 { super::K }"),
            ],
            Some("src/cmd/mod.rs"),
        ),
        (
            "its children are in the folder of its stem",
            &[
                ("src/lib.rs", "pub mod cmd;"),
                ("src/cmd/mod.rs", "pub mod main;"),
                ("src/cmd/main.rs", "mod x; pub const fn f() -> u8 { x::K }"),
                ("src/cmd/x.rs", "pub const K: u8 = 1;"),
                ("src/cmd/main/x.rs", "pub const K: u8 = 2;"),
            ],
            Some("src/cmd/main/x.rs"),
        ),
        (
            "a module beside it has the crate's root",
            &[
                ("src/lib.rs", "pub const K: u8 = 1; pub mod cmd;"),
                ("src/cmd/mod.rs", "pub mod main; pub mod y;"),
                ("src/cmd/main.rs", "pub const K: u8 = 2;"),
                ("src/cmd/y.rs", "pub const fn f() -> u8 { crate::K }"),
            ],
            Some("src/lib.rs"),
        ),
        (
            "one an inline module declares",
            &[
                (
                    "src/lib.rs",
                    "pub const K: u8 = 1; pub mod cmd { pub mod main; }",
                ),
                (
                    "src/cmd/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            Some("src/lib.rs"),
        ),
        (
            "one under cfg",
            &[
                (
                    "src/lib.rs",
                    "pub const K: u8 = 1; #[cfg(w)] pub mod cmd { pub mod main; }",
                ),
                (
                    "src/cmd/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            Some("src/lib.rs"),
        ),
        (
            "one two lines declare",
            &[
                (
                    "src/lib.rs",
                    "pub const K: u8 = 1; pub mod cmd { #[cfg(w)] pub mod main; #[cfg(not(w))] pub(crate) mod main; }",
                ),
                (
                    "src/cmd/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            Some("src/lib.rs"),
        ),
        (
            "a module folder src/bin",
            &[
                ("src/lib.rs", "pub const K: u8 = 1; pub mod bin;"),
                ("src/bin/mod.rs", "pub mod tool;"),
                (
                    "src/bin/tool.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            Some("src/lib.rs"),
        ),
        (
            "a module folder src/bin, its children",
            &[
                ("src/lib.rs", "pub mod bin;"),
                ("src/bin/mod.rs", "pub mod tool;"),
                ("src/bin/tool.rs", "mod x; pub const fn f() -> u8 { x::K }"),
                ("src/bin/x.rs", "pub const K: u8 = 1;"),
                ("src/bin/tool/x.rs", "pub const K: u8 = 2;"),
            ],
            Some("src/bin/tool/x.rs"),
        ),
        (
            "a module folder src/bin, its parent",
            &[
                ("src/lib.rs", "pub const K: u8 = 1; pub mod bin;"),
                ("src/bin/mod.rs", "pub const fn f() -> u8 { super::K }"),
            ],
            Some("src/lib.rs"),
        ),
        (
            "a module of a binary in src/bin",
            &[
                ("src/lib.rs", "pub const K: u8 = 1;"),
                (
                    "src/bin/tool.rs",
                    "pub const K: u8 = 2; mod args; fn main() {}",
                ),
                (
                    "src/bin/args.rs",
                    "pub const K: u8 = 3; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            Some("src/bin/tool.rs"),
        ),
        (
            "a binary with a folder",
            &[
                ("src/lib.rs", "pub const K: u8 = 1;"),
                (
                    "src/bin/tool/main.rs",
                    "pub const K: u8 = 2; mod args; fn main() {}",
                ),
                (
                    "src/bin/tool/args.rs",
                    "pub const K: u8 = 3; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            Some("src/bin/tool/main.rs"),
        ),
        (
            "a root no line declares",
            &[
                ("src/lib.rs", "pub const K: u8 = 1;"),
                (
                    "src/main.rs",
                    "pub const K: u8 = 2; const fn f() -> u8 { crate::K } fn main() {}",
                ),
            ],
            Some("src/main.rs"),
        ),
        (
            "a root outside src",
            &[
                ("core/main.rs", "pub const K: u8 = 2; mod x; fn main() {}"),
                ("core/x.rs", "pub const fn f() -> u8 { crate::K }"),
            ],
            Some("core/main.rs"),
        ),
        (
            "a binary the library declares too",
            &[
                ("src/lib.rs", "pub const K: u8 = 1; mod main;"),
                (
                    "src/main.rs",
                    "pub const K: u8 = 2; const fn f() -> u8 { crate::K } fn main() {}",
                ),
            ],
            None,
        ),
        (
            "a library the binary declares too",
            &[
                ("src/main.rs", "pub const K: u8 = 1; mod lib; fn main() {}"),
                (
                    "src/lib.rs",
                    "pub const K: u8 = 2; const fn f() -> u8 { crate::K }",
                ),
            ],
            None,
        ),
        (
            "a binary whose main a macro writes",
            &[
                ("src/lib.rs", "pub const K: u8 = 1; mod main;"),
                (
                    "src/main.rs",
                    "macro_rules! start { () => { fn main() {} } } pub const K: u8 = 2; const fn f() -> u8 { crate::K } start!();",
                ),
            ],
            None,
        ),
        (
            "a module a path places",
            &[
                (
                    "src/lib.rs",
                    r#"pub const K: u8 = 1; #[path = "cmd/main.rs"] mod entry;"#,
                ),
                (
                    "src/cmd/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            None,
        ),
        (
            "the children of a module a path places",
            &[
                ("src/lib.rs", r#"#[path = "cmd/main.rs"] mod entry;"#),
                ("src/cmd/main.rs", "mod x; pub const fn f() -> u8 { x::K }"),
                ("src/cmd/x.rs", "pub const K: u8 = 1;"),
                ("src/cmd/main/x.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "a file two crates hold",
            &[
                ("src/lib.rs", "pub const K: u8 = 1; mod a;"),
                ("src/a.rs", "pub const fn f() -> u8 { crate::K }"),
                (
                    "tests/t.rs",
                    r#"pub const K: u8 = 2; #[path = "../src/a.rs"] mod a;"#,
                ),
            ],
            None,
        ),
        (
            "a module of a file two crates hold",
            &[
                ("src/lib.rs", "pub const K: u8 = 1; mod a;"),
                ("src/a/mod.rs", "mod c;"),
                ("src/a/c.rs", "pub const fn f() -> u8 { crate::K }"),
                (
                    "tests/t.rs",
                    r#"pub const K: u8 = 2; #[path = "../src/a/mod.rs"] mod a;"#,
                ),
            ],
            None,
        ),
        (
            "a module a macro declares",
            &[
                (
                    "src/lib.rs",
                    "pub const K: u8 = 1; macro_rules! m { ($($t:tt)*) => { $($t)* } } mod cmd { m! { pub mod main; } }",
                ),
                (
                    "src/cmd/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            None,
        ),
        (
            "a module a macro of a module's folder may declare",
            &[
                (
                    "src/lib.rs",
                    "pub const K: u8 = 1; #[macro_use] mod m { #[macro_export] macro_rules! line { ($i:ident) => { mod $i; } } } mod cmd;",
                ),
                ("src/cmd/mod.rs", "line!(main);"),
                (
                    "src/cmd/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            None,
        ),
        (
            "the children of a test's root",
            &[
                ("tests/t.rs", "mod x; pub const fn f() -> u8 { x::K }"),
                ("tests/x.rs", "pub const K: u8 = 1;"),
                ("tests/t/x.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
    ];

    #[test]
    fn a_file_a_mod_line_declares_is_a_module_whatever_its_name() {
        for (name, files, want) in ROOTS {
            assert_eq!(read_by_f(files).as_deref(), *want, "{name}");
        }
    }

    /// A declaration that some builds leave out hides nothing.
    const CONDITIONS: &[Project] = &[
        (
            "a use under cfg beside a glob",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; use crate::a::*; #[cfg(w)] use crate::b::K; pub const fn f() -> u8 { K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "a use under cfg in a block",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; use a::K; const fn f() -> u8 { #[cfg(w)] use b::K; K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "a use under cfg in a block, a glob outside",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; use a::*; const fn f() -> u8 { #[cfg(w)] use b::K; K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "a use under cfg beside a macro",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; macro_rules! m { () => { #[cfg(not(w))] use a::K; } } m!(); #[cfg(w)] use b::K; pub const fn f() -> u8 { K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "a use under cfg, a glob in its block",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; const fn f() -> u8 { use a::*; #[cfg(w)] use b::K; K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "a use under cfg, a glob in the block between",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; const fn f() -> u8 { use a::*; { #[cfg(w)] use b::K; K } }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "a use under cfg and nothing else",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; #[cfg(w)] use crate::b::K; pub const fn f() -> u8 { K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            Some("src/b.rs"),
        ),
        (
            "a use under cfg in a block and nothing else",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; pub const fn f() -> u8 { #[cfg(w)] use crate::b::K; K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            Some("src/b.rs"),
        ),
        (
            "a use with a comment after its cfg",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; use a::*;\n#[cfg(w)] // note\nuse b::K; pub const fn f() -> u8 { K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "a use under a cfg an attribute writes",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; use a::*; #[cfg_attr(not(w), cfg(w))] use b::K; pub const fn f() -> u8 { K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "a use always there beside a glob",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; use a::*; #[allow(unused)] use b::K; pub const fn f() -> u8 { K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            Some("src/b.rs"),
        ),
        (
            "an item under cfg beside a glob",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; use a::*; #[cfg(w)] const K: u8 = 3; pub const fn f() -> u8 { K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "an item under cfg in a block",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; use a::K; const fn f() -> u8 { #[cfg(w)] const K: u8 = 3; K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "an item under cfg and nothing else",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; #[cfg(w)] const K: u8 = 3; pub const fn f() -> u8 { K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            Some("src/lib.rs"),
        ),
        (
            "a mod line under cfg beside a glob",
            &[
                (
                    "src/lib.rs",
                    "mod a; use a::*; #[cfg(w)] mod os; pub const fn f() -> u8 { os::K }",
                ),
                ("src/a.rs", "pub mod os { pub const K: u8 = 1; }"),
                ("src/os.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "a mod line under cfg of a crate's name",
            &[
                (
                    "src/lib.rs",
                    "#[cfg(w)] mod std; pub const fn f() -> u8 { std::u8::MAX }",
                ),
                ("src/std.rs", "pub mod u8 { pub const MAX: u8 = 2; }"),
            ],
            None,
        ),
        (
            "a mod line under cfg, from the root",
            &[
                ("src/lib.rs", "#[cfg(w)] mod os; mod r;"),
                ("src/os.rs", "pub const K: u8 = 2;"),
                ("src/r.rs", "pub const fn f() -> u8 { crate::os::K }"),
            ],
            Some("src/os.rs"),
        ),
        (
            "a mod line under cfg beside a glob, from another file",
            &[
                ("src/lib.rs", "mod a; use a::*; #[cfg(w)] mod os; mod r;"),
                ("src/a.rs", "pub mod os { pub const K: u8 = 1; }"),
                ("src/os.rs", "pub const K: u8 = 2;"),
                ("src/r.rs", "pub const fn f() -> u8 { crate::os::K }"),
            ],
            None,
        ),
        (
            "an inline module under cfg beside a glob",
            &[
                (
                    "src/lib.rs",
                    "mod a; use a::*; #[cfg(w)] mod os { pub const K: u8 = 2; } mod r;",
                ),
                ("src/a.rs", "pub mod os { pub const K: u8 = 1; }"),
                ("src/r.rs", "pub const fn f() -> u8 { crate::os::K }"),
            ],
            None,
        ),
        (
            "a file under cfg as a whole",
            &[
                ("src/lib.rs", "mod a; use a::*; mod os; mod r;"),
                ("src/a.rs", "pub mod os { pub const K: u8 = 1; }"),
                ("src/os.rs", "#![cfg(w)] pub const K: u8 = 2;"),
                ("src/r.rs", "pub const fn f() -> u8 { crate::os::K }"),
            ],
            None,
        ),
        (
            "an inline module under a cfg of its own",
            &[
                (
                    "src/lib.rs",
                    "mod a; use a::*; mod os { #![cfg(w)] pub const K: u8 = 2; } mod r;",
                ),
                ("src/a.rs", "pub mod os { pub const K: u8 = 1; }"),
                ("src/r.rs", "pub const fn f() -> u8 { crate::os::K }"),
            ],
            None,
        ),
        (
            "a re-export under cfg beside a glob",
            &[
                ("src/lib.rs", "pub mod a; pub mod b; mod face; mod r;"),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
                (
                    "src/face.rs",
                    "pub use crate::a::*; #[cfg(w)] pub use crate::b::K;",
                ),
                ("src/r.rs", "pub const fn f() -> u8 { crate::face::K }"),
            ],
            None,
        ),
        (
            "a use of a re-export under cfg",
            &[
                ("src/lib.rs", "pub mod a; pub mod b; mod face; mod r;"),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
                (
                    "src/face.rs",
                    "pub use crate::a::*; #[cfg(w)] pub use crate::b::K;",
                ),
                (
                    "src/r.rs",
                    "use crate::face::K; pub const fn f() -> u8 { K }",
                ),
            ],
            None,
        ),
        (
            "a re-export under cfg and nothing else",
            &[
                ("src/lib.rs", "pub mod a; pub mod b; mod face; mod r;"),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
                ("src/face.rs", "#[cfg(w)] pub use crate::b::K;"),
                ("src/r.rs", "pub const fn f() -> u8 { crate::face::K }"),
            ],
            Some("src/b.rs"),
        ),
        (
            "a value under cfg beside a glob, from another file",
            &[
                ("src/lib.rs", "pub mod a; pub mod b; mod face; mod r;"),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
                (
                    "src/face.rs",
                    "pub use crate::a::*; #[cfg(w)] pub const K: u8 = 3;",
                ),
                ("src/r.rs", "pub const fn f() -> u8 { crate::face::K }"),
            ],
            None,
        ),
        (
            "a module's name a use under cfg gives",
            &[
                ("src/lib.rs", "pub mod a; pub mod b; mod face; mod r;"),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
                (
                    "src/face.rs",
                    "mod g { pub use crate::a as m; } pub use g::*; #[cfg(w)] pub use crate::b as m;",
                ),
                ("src/r.rs", "pub const fn f() -> u8 { crate::face::m::K }"),
            ],
            None,
        ),
        (
            "a path's first name a use under cfg gives",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; mod g { pub use crate::a as m; } use g::*; #[cfg(w)] use b as m; pub const fn f() -> u8 { m::K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "a path's first name a use under cfg gives in a block",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; use a as m; pub const fn f() -> u8 { #[cfg(w)] use crate::b as m; m::K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "the parent of a file two lines declare",
            &[
                (
                    "src/lib.rs",
                    "pub const K: u8 = 1; #[cfg(w)] mod os; #[cfg(not(w))] mod os { pub const K: u8 = 2; }",
                ),
                ("src/os.rs", "pub const fn f() -> u8 { super::K }"),
            ],
            Some("src/lib.rs"),
        ),
        (
            "the parent of a file one of two inline modules declares",
            &[
                (
                    "src/lib.rs",
                    "mod a; #[cfg(w)] mod n { pub const K: u8 = 2; } #[cfg(not(w))] mod n { use crate::a::*; mod c; }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/n/c.rs", "pub const fn f() -> u8 { super::K }"),
            ],
            None,
        ),
        (
            "a module under cfg the reader is in, beside a glob",
            &[
                ("src/lib.rs", "mod a; use a::*; #[cfg(w)] mod os;"),
                ("src/a.rs", "pub mod os { pub const K: u8 = 1; }"),
                ("src/os.rs", "pub const K: u8 = 2; mod r;"),
                ("src/os/r.rs", "pub const fn f() -> u8 { crate::os::K }"),
            ],
            Some("src/os.rs"),
        ),
        (
            "the one of two modules under cfg the reader is in",
            &[
                (
                    "src/lib.rs",
                    "#[cfg(not(w))] mod os { pub const K: u8 = 1; } #[cfg(w)] mod os;",
                ),
                ("src/os.rs", "pub const K: u8 = 2; mod r;"),
                ("src/os/r.rs", "pub const fn f() -> u8 { crate::os::K }"),
            ],
            Some("src/os.rs"),
        ),
        (
            "a file under cfg as a whole the reader is in",
            &[
                ("src/lib.rs", "mod a; use a::*; mod os;"),
                ("src/a.rs", "pub mod os { pub const K: u8 = 1; }"),
                ("src/os.rs", "#![cfg(w)] pub const K: u8 = 2; mod r;"),
                ("src/os/r.rs", "pub const fn f() -> u8 { crate::os::K }"),
            ],
            Some("src/os.rs"),
        ),
        (
            "a value under cfg of a module the reader is in",
            &[
                ("src/lib.rs", "mod a; mod os;"),
                ("src/a.rs", "pub const K: u8 = 1;"),
                (
                    "src/os.rs",
                    "use crate::a::*; #[cfg(w)] pub const K: u8 = 2; mod r;",
                ),
                ("src/os/r.rs", "pub const fn f() -> u8 { crate::os::K }"),
            ],
            None,
        ),
        (
            "a module under cfg beside the reader's",
            &[
                ("src/lib.rs", "mod a; use a::*; #[cfg(w)] mod os; mod r;"),
                ("src/a.rs", "pub mod os { pub const K: u8 = 1; }"),
                ("src/os.rs", "pub const K: u8 = 2;"),
                (
                    "src/r.rs",
                    "pub mod os; pub const fn f() -> u8 { crate::os::K }",
                ),
                ("src/r/os.rs", ""),
            ],
            None,
        ),
    ];

    #[test]
    fn a_declaration_under_cfg_is_the_one_only_where_nothing_else_may_give_the_name() {
        for (name, files, want) in CONDITIONS {
            assert_eq!(read_by_f(files).as_deref(), *want, "{name}");
        }
    }
}
