//! The file a module of a Rust crate is written in (items/modules.html#module-source-filenames of
//! the Rust Reference), read off the commit's files and their `mod` lines. Where a line looks for
//! its file depends on whether the file it is in is a crate's root or a module, and Cargo.toml,
//! which may name any file a root, is read for the crates of the repo (`crates`) and not for that.
//! So each file has a `Standing`, worked out once from every line that may declare it, and every
//! question on roots, parents and children is read off it. It is worked out twice: from the lines that are written, for a name given again and the trait
//! of an implementation, which fall back on a file's place where the lines prove nothing; and with
//! the lines a macro may write besides, for a read of a value, which then has no edge.
mod crates;
mod macros;
mod types;

use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap, HashSet};

use code_graph_extract::contract::{ExtractedExport, ModuleItem};

use crate::posix;
use crates::Crates;

/// How the name of a Rust file ends.
pub const RUST_FILE: &str = ".rs";
/// The names of the files that are a crate's root, by Cargo's layout.
const LIBRARY: &str = "lib.rs";
const BINARY: &str = "main.rs";
/// The file a module is that names its folder.
const FOLDER_MODULE: &str = "mod.rs";
/// The folder of a package's code, and those whose files and whose folders with a `main.rs` are each
/// a crate, the binaries' one in the former (The Cargo Book, "Package Layout").
const SOURCES: &str = "src";
const BINARIES: &str = "bin";
const EXAMPLES: &str = "examples";
const TESTS: [&str; 2] = ["tests", "benches"];
/// The function a binary starts at (crates-and-source-files.html#main-functions).
const MAIN: &str = "main";
/// The file that makes its folder a package's.
pub const MANIFEST: &str = "Cargo.toml";
/// The name a path gives the module it is written in.
const OWN_MODULE: &str = "self";
/// What stands before a crate's name in the path of a module of another crate, `::serde::de`.
const ANOTHER_CRATE: &str = "";

/// The two paths the module whose child modules are in `children` may be written at, when it is no
/// crate's root.
fn module_paths(children: &str) -> [String; 2] {
    [
        format!("{children}{RUST_FILE}"),
        posix::join(&[children, FOLDER_MODULE]),
    ]
}

/// The name of the folder of `path`.
fn folder_name(path: &str) -> String {
    posix::basename(&posix::dirname(path))
}

/// The folder a file named for its module, `a.rs`, keeps its child modules in, `a`.
fn stem_folder(file: &str) -> String {
    file.strip_suffix(RUST_FILE).unwrap_or(file).to_string()
}

/// How Cargo builds a file with nothing written in `Cargo.toml`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Layout {
    /// As a crate's root, whatever it holds: the library, a test or a benchmark.
    Crate,
    /// The same when it has a `main`: a binary or an example.
    Program,
    /// Not at all: it is a crate's root by its name alone.
    Name,
}

/// What makes `file`, a path from its package's folder, a crate's root where no `mod` line declares
/// it, None when nothing does.
fn layout_of(file: &str) -> Option<Layout> {
    let name = posix::basename(file);
    let folder = posix::dirname(file);
    // `tests/a.rs`, and `tests/a/main.rs`. Among a package's code a folder of that name is a module's.
    let in_folder = |names: &[&str]| {
        let own = (name == BINARY).then_some(folder.as_str());
        let mut paths = [Some(file), own].into_iter().flatten();
        paths.any(|path| {
            let holder = posix::dirname(path);
            let is_named = names.contains(&posix::basename(&holder).as_str());
            is_named && !holder.split('/').any(|part| part == SOURCES)
        })
    };
    let in_binaries =
        |path: &str| folder_name(path) == BINARIES && folder_name(&posix::dirname(path)) == SOURCES;
    let in_sources = folder_name(file) == SOURCES;
    if (in_sources && name == LIBRARY) || in_folder(&TESTS) {
        return Some(Layout::Crate);
    }
    if (name == BINARY && (in_sources || in_binaries(&folder)))
        || in_binaries(file)
        || in_folder(&[EXAMPLES])
    {
        return Some(Layout::Program);
    }
    is_named_root(file).then_some(Layout::Name)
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
    /// Whether the next name may be the first one written, which a crate may have too: the path
    /// started at the file's own module and has not left the file.
    may_be_first: bool,
}

/// A module: its file, and the path of the inline ones there, outermost first.
type Place = (String, Vec<String>);

/// Where one step of a path leads.
enum Reached {
    Value(u64),
    /// The paths left to follow, one for each module that has the file.
    On(Vec<Asked>),
}

/// A line `mod name;`: the file it is written in, and the inline modules around it there.
struct Line {
    file: String,
    inline: Vec<String>,
    name: String,
}

/// A line `mod name;` as `ExtractedExport::Loads` gives it: a place its file may be at, from the
/// file `from`.
struct Load {
    from: String,
    path: String,
    by_path: bool,
    beside: bool,
    in_test: bool,
}

/// A line that may be the one of a file.
struct Declaration<'a> {
    line: &'a Line,
    /// The folder the file keeps its child modules in when the line is its own.
    children: String,
    /// Whether the line can place no other file.
    only: bool,
}

/// A module that calls a macro in an item's place, which may write a `mod` line of any name.
struct MacroCaller {
    file: String,
    /// The inline modules around the call, or the folders a `#[path]` attribute gives in their place.
    inline: Vec<String>,
    by_path: bool,
}

/// What a file is proven to be, by every line that may declare it.
#[derive(Clone)]
struct Standing {
    /// Whether it is a crate's root.
    root: bool,
    /// The modules that declare it, each proven; None when another may, or when nothing says what
    /// the file is.
    parents: Option<Vec<Place>>,
    /// The folders its own lines may look for their files in: two when it is not known which.
    folders: Vec<String>,
}

/// What each file is; none for one of a circle of files that may declare each other.
type Standings = HashMap<String, Standing>;

/// What the commit's files write of their modules.
#[derive(Default)]
struct Written {
    files: HashSet<String>,
    /// Each file's entries, by the module's path in the file and the name.
    items: HashMap<String, HashMap<(String, String), Vec<ModuleItem>>>,
    lines: Vec<Line>,
    /// Of them, the ones that declare each file in some reading of the files they are in.
    lines_to: HashMap<String, Vec<usize>>,
    /// The files a `#[path]` attribute or a macro's input may make a module of, wherever it is, and
    /// those an `include!` takes in.
    placed: HashSet<String>,
    /// Of them, those that something else than a `mod` line may make one: `loads` has no line of it.
    placed_by_macros: HashSet<String>,
    loads: Vec<Load>,
    /// Of the files that are read, those an `include!` takes in: the module that does may hold more
    /// names than the file writes.
    included: HashSet<String>,
    /// The files the graph does not read, whose lines are not known, by the folder of their package.
    unread: HashMap<String, Vec<String>>,
    /// The folders of the packages.
    packages: HashSet<String>,
    crates: Crates,
    /// What a module's path in a file is before the 2018 edition, where a `use` there starts at a name
    /// of its scope (`ExtractedExport::FromRoot`).
    from_root: HashMap<String, Vec<(String, Option<String>)>>,
    macro_callers: Vec<MacroCaller>,
}

/// The files that a line which is not among those written may declare.
struct Doubts {
    /// By a line `mod name;`, which places a file as any other does.
    by_name: HashSet<String>,
    /// By a `#[path]` attribute, which makes the file's own folder the one of its child modules.
    by_path: HashSet<String>,
}

/// The modules of the commit's crates by what each has under a name.
#[derive(Default)]
pub(crate) struct ModuleTree {
    written: Written,
    /// What each file is by the lines that are written.
    by_lines: Standings,
    /// The same where no macro and no file that is not read may hold another line for it.
    proven: Standings,
    /// The files that a macro, or a file that is not read, may declare besides.
    doubted: HashSet<String>,
    /// The files in which a macro they take for the standard library's may be another.
    own_macros: HashSet<String>,
}

impl ModuleTree {
    /// `files` is every path of the commit, those the graph does not read included, and `manifests`
    /// the text of each Cargo.toml by its path.
    pub fn new(
        exports: &HashMap<String, Vec<ExtractedExport>>,
        files: impl IntoIterator<Item = String>,
        manifests: &HashMap<String, String>,
    ) -> Self {
        let mut written = Written::new(exports, files);
        written.crates = Crates::new(manifests);
        let mut doubts = Doubts {
            by_name: HashSet::new(),
            by_path: written.placed.clone(),
        };
        let by_lines = written.settled(&doubts);
        let by_unread = written.named_by_unread();
        doubts.by_path.extend(by_unread.iter().cloned());
        // A file that is no longer proven may look for its own modules in two folders, and so may a
        // macro in it.
        let mut proven = written.settled(&doubts);
        loop {
            let found = written.under(&proven).declared_by_macros();
            if found.is_subset(&doubts.by_name) {
                break;
            }
            doubts.by_name.extend(found);
            proven = written.settled(&doubts);
        }
        let own_macros = written.under(&proven).with_own_macros(exports);
        Self {
            written,
            by_lines,
            proven,
            own_macros,
            doubted: by_unread.into_iter().chain(doubts.by_name).collect(),
        }
    }

    /// The files only a test build has: each `mod` line that may load one is under a condition that
    /// holds only there, or in a file that is one too. None is a crate's root, taken in by an
    /// `include!`, or a file that a line which cannot be read may load.
    pub fn only_in_tests(&self) -> HashSet<String> {
        let reading = self.written.under(&self.proven);
        // The lines that may load each file, and the files whose own line is certain.
        let mut loads_of: HashMap<String, Vec<&Load>> = HashMap::new();
        let mut loaded: HashSet<String> = HashSet::new();
        for load in &self.written.loads {
            let files = reading.loaded_by(load);
            if files.len() == 1 {
                loaded.extend(files.iter().cloned());
            }
            for file in files {
                loads_of.entry(file).or_default().push(load);
            }
        }
        loads_of.retain(|file, _| {
            loaded.contains(file)
                && !self.doubted.contains(file)
                && !self.written.placed_by_macros.contains(file)
                && !self.written.included.contains(file)
                && !reading.is_built(file)
        });
        let mut found: HashSet<String> = HashSet::new();
        loop {
            let more: Vec<String> = loads_of
                .iter()
                .filter(|(file, _)| !found.contains(*file))
                .filter(|(_, loads)| loads.iter().all(|l| l.in_test || found.contains(&l.from)))
                .map(|(file, _)| file.clone())
                .collect();
            if more.is_empty() {
                return found;
            }
            found.extend(more);
        }
    }

    /// The file of the module at `path`, written in `from` as `crate::a`, `self::a` or
    /// `self::super::a`, for the names a `use` gives again and the trait of an implementation: None
    /// when no file, or no one file, is that module. Where the lines written do not prove a root or
    /// a parent, it is the one the file's place gives.
    pub fn module_at(&self, from: &str, path: &str) -> Option<String> {
        let path = self.written.path_in(from, path)?;
        self.written.under(&self.by_lines).module_at(from, &path)
    }

    /// The type `name` of the module at `path`, written in `from`, by its candidate's id; `path` may
    /// start at another crate, `::a::b`. None when a step is not proven, and when a glob or a macro
    /// of the module may give another.
    pub fn type_of(&self, from: &str, path: &str, name: &str) -> Option<u64> {
        self.written.under(&self.proven).type_of(from, path, name)
    }

    /// The same of a name written in the module `path` of `from` itself, `self` and its inline ones.
    pub fn type_within(&self, from: &str, path: &str, name: &str) -> Option<u64> {
        let reading = self.written.under(&self.proven);
        reading.type_within(from, path, name)
    }

    /// The one function, tuple struct, `const` or `static` that `name` is in the module at `path`,
    /// written in `from` as `crate::a` or `self::a`, by its candidate's id. None when a step is not
    /// proven, a macro that may write a `mod` line included.
    pub fn value_of(&self, from: &str, path: &str, name: &str) -> Option<u64> {
        self.written.under(&self.proven).value_of(from, path, name)
    }

    /// Whether an `include!` takes `file` in.
    pub fn is_included(&self, file: &str) -> bool {
        self.written.included.contains(file)
    }

    /// Whether each macro `file` takes for the standard library's is that one.
    pub fn has_standard_macros(&self, file: &str) -> bool {
        !self.own_macros.contains(file)
    }
}

impl Written {
    fn new(
        exports: &HashMap<String, Vec<ExtractedExport>>,
        files: impl IntoIterator<Item = String>,
    ) -> Self {
        let mut written = Self::default();
        for file in files {
            if file.ends_with(RUST_FILE) {
                written.files.insert(file);
            } else if posix::basename(&file) == MANIFEST {
                written.packages.insert(posix::dirname(&file));
            }
        }
        for (file, given) in exports {
            for export in given {
                match export {
                    ExtractedExport::Item { module, name, is } => {
                        let of_file = written.items.entry(file.clone()).or_default();
                        let key = (module.clone(), name.clone());
                        let held = of_file.entry(key).or_default();
                        if *is == ModuleItem::File && !held.contains(is) {
                            written.lines.push(Line {
                                file: file.clone(),
                                inline: names_in(module),
                                name: name.clone(),
                            });
                        }
                        held.push(is.clone());
                    }
                    // Which folder the path starts at depends on what the file is: each counts.
                    ExtractedExport::Placed {
                        module,
                        path,
                        in_macro,
                    } => {
                        for folder in both_folders(file) {
                            for inline in ["", module.replace("::", "/").as_str()] {
                                let at = posix::join(&[folder.as_str(), inline, path]);
                                if written.files.contains(&at) {
                                    if *in_macro {
                                        written.placed_by_macros.insert(at.clone());
                                    }
                                    written.placed.insert(at);
                                }
                            }
                        }
                    }
                    ExtractedExport::Loads {
                        path,
                        by_path,
                        beside,
                        in_test,
                    } => written.loads.push(Load {
                        from: file.clone(),
                        path: path.clone(),
                        by_path: *by_path,
                        beside: *beside,
                        in_test: *in_test,
                    }),
                    // What a file of the commit that is read writes there is known, and its lines
                    // look for their files as those of one a `#[path]` attribute names.
                    ExtractedExport::Macro {
                        includes: Some(path),
                        ..
                    } if exports.contains_key(&included_by(file, path)) => {
                        written.placed.insert(included_by(file, path));
                    }
                    ExtractedExport::FromRoot { path, root } => {
                        let of_file = written.from_root.entry(file.clone()).or_default();
                        of_file.push((path.clone(), root.clone()));
                    }
                    ExtractedExport::Included { path } => {
                        written.included.insert(included_by(file, path));
                    }
                    ExtractedExport::Macro {
                        module, by_path, ..
                    } => {
                        written.macro_callers.push(MacroCaller {
                            file: file.clone(),
                            inline: names_in(module),
                            by_path: *by_path,
                        });
                    }
                    _ => {}
                }
            }
        }
        for (index, line) in written.lines.iter().enumerate() {
            let places =
                written
                    .under(&Standings::new())
                    .placed_by(&line.file, &line.inline, &line.name);
            for (path, _) in places {
                written.lines_to.entry(path).or_default().push(index);
            }
        }
        let files = written.files.iter();
        let mut unread: HashMap<String, Vec<String>> = HashMap::new();
        for file in files.filter(|f| !written.items.contains_key(*f)) {
            let package = written.package_of(file);
            unread.entry(package).or_default().push(file.clone());
        }
        written.unread = unread;
        written
    }

    /// The folder of the package `file` is in: the nearest around it that has a manifest, else the top.
    fn package_of(&self, file: &str) -> String {
        let mut folder = posix::dirname(file);
        loop {
            let above = posix::dirname(&folder);
            if above == folder || self.packages.contains(&folder) {
                return folder;
            }
            folder = above;
        }
    }

    /// The module path `path` of the file `from` in the edition of its package. Before 2018 a `use`
    /// path starts at the crate's root, not at a name of its scope (The Edition Guide, "Path and
    /// module system changes"). None when the file writes the path in ways that differ then.
    fn path_in<'p>(&self, from: &str, path: &'p str) -> Option<Cow<'p, str>> {
        let given = self.from_root.get(from).into_iter().flatten();
        let mut found: BTreeSet<Option<String>> = BTreeSet::new();
        for (module, root) in given {
            let rest = path.strip_prefix(module.as_str());
            if let Some(rest) = rest.filter(|r| r.is_empty() || r.starts_with("::")) {
                found.insert(root.as_ref().map(|root| format!("{root}{rest}")));
            }
        }
        if found.is_empty() || !self.crates.starts_at_root(&self.package_of(from)) {
            return Some(Cow::Borrowed(path));
        }
        let mut found = found.into_iter();
        let one = found.next().filter(|_| found.next().is_none())?;
        one.map(Cow::Owned)
    }

    /// How Cargo builds `file` by its place in its package.
    fn layout(&self, file: &str) -> Option<Layout> {
        let package = self.package_of(file);
        let inside = file
            .strip_prefix(&package)
            .and_then(|f| f.strip_prefix('/'));
        layout_of(inside.unwrap_or(file))
    }

    /// The files that one of their package that is not read may declare: any but the one that declares
    /// it, as a `#[path]` of its may name a file in any folder.
    fn named_by_unread(&self) -> HashSet<String> {
        if self.unread.is_empty() {
            return HashSet::new();
        }
        let unknown = Standings::new();
        let anywhere = self.under(&unknown);
        let may_be_named = |file: &&String| {
            let unread = self.unread.get(&self.package_of(file));
            let mut unread = unread.into_iter().flatten();
            unread.any(|f| f != *file && !anywhere.holds(file, f))
        };
        self.files.iter().filter(may_be_named).cloned().collect()
    }

    fn under<'a>(&'a self, standings: &'a Standings) -> Reading<'a> {
        Reading {
            written: self,
            standings,
        }
    }

    /// What each file is, worked out after the files that may declare it, whose own standing says
    /// where their lines look. Files that may declare each other in a circle prove nothing, and
    /// neither do those of `doubts`.
    fn settled(&self, doubts: &Doubts) -> Standings {
        let mut left: Vec<String> = self.files.iter().cloned().collect();
        left.sort();
        let mut standings = Standings::new();
        let mut settled: HashSet<String> = HashSet::new();
        loop {
            let before = (left.len(), standings.len());
            left.retain(|file| {
                let now = self.under(&standings);
                let ready = now.declarers(file).all(|f| settled.contains(&f));
                // A proven line makes a file a module before the others that may declare it are
                // known, so they are then looked for in fewer places.
                if ready || (!standings.contains_key(file) && now.is_module(file, &settled, doubts))
                {
                    let standing = now.standing_of(file, ready, doubts);
                    standings.insert(file.clone(), standing);
                }
                if ready {
                    settled.insert(file.clone());
                }
                !ready
            });
            if (left.len(), standings.len()) == before {
                return standings;
            }
        }
    }
}

/// The files read with what each is known to be.
#[derive(Clone, Copy)]
struct Reading<'a> {
    written: &'a Written,
    standings: &'a Standings,
}

impl<'a> Reading<'a> {
    /// Whether a line of a settled file declares `file` and Cargo builds it as nothing else.
    fn is_module(&self, file: &str, settled: &HashSet<String>, doubts: &Doubts) -> bool {
        !doubts.by_path.contains(file)
            && !self.is_built(file)
            && self
                .declarations(file)
                .any(|d| d.only && settled.contains(&d.line.file))
    }

    /// The answer to who may declare `file`, and so what it is. With `all` false some files that may
    /// declare it are not settled; then, and for one of `doubts`, only where its own lines look is
    /// known.
    fn standing_of(&self, file: &str, all: bool, doubts: &Doubts) -> Standing {
        let mut found: Vec<Declaration<'_>> = self.declarations(file).collect();
        let is_placed = doubts.by_path.contains(file);
        let is_open = !all || is_placed || doubts.by_name.contains(file);
        let is_built = self.is_built(file);
        if found.is_empty() && !is_open && self.written.layout(file).is_some() {
            return Standing {
                root: true,
                parents: Some(Vec::new()),
                folders: vec![posix::dirname(file)],
            };
        }
        let is_module = found.iter().any(|d| d.only) && !is_placed && !is_built;
        let is_proven = !found.is_empty() && !is_open && found.iter().all(|d| d.only);
        if !all {
            found.retain(|d| d.only);
        }
        let mut folders: BTreeSet<String> = found.iter().map(|d| d.children.clone()).collect();
        if !is_module {
            folders.extend(if is_proven {
                vec![posix::dirname(file)]
            } else {
                both_folders(file).to_vec()
            });
        }
        let parents = found
            .iter()
            .map(|d| (d.line.file.clone(), d.line.inline.clone()));
        Standing {
            root: is_proven && is_built,
            parents: is_proven.then(|| parents.collect()),
            folders: folders.into_iter().collect(),
        }
    }

    /// Whether Cargo may build `file` as a crate too where a `mod` line declares it: by its place, or
    /// named in `Cargo.toml` as a program, which has a `main` written in it, or as the library a
    /// program beside it declares by mistake, `mod lib;`.
    fn is_built(&self, file: &str) -> bool {
        let main = self.held(file, &[], MAIN);
        match self.written.layout(file) {
            Some(Layout::Crate) => true,
            Some(Layout::Program) => main.contains(&ModuleItem::Entry),
            _ => {
                let is_written = main.iter().any(|item| matches!(item, ModuleItem::Value(_)));
                is_written || (posix::basename(file) == LIBRARY && self.is_declared_beside(file))
            }
        }
    }

    /// Whether a file of the same folder that is no `mod.rs` may declare `file`.
    fn is_declared_beside(&self, file: &str) -> bool {
        self.declarations(file).any(|d| {
            posix::dirname(&d.line.file) == posix::dirname(file)
                && posix::basename(&d.line.file) != FOLDER_MODULE
        })
    }

    /// The files whose `mod` line a macro may write: its call is in another file, in a module whose
    /// folder holds the file at any depth, `mod a { mod b; }` included. A module already declared
    /// beside the call is not the macro's.
    fn declared_by_macros(&self) -> HashSet<String> {
        let mut callers: HashMap<String, Vec<&MacroCaller>> = HashMap::new();
        for caller in &self.written.macro_callers {
            let mut folders = self.folders(&caller.file);
            if caller.by_path {
                folders = both_folders(&caller.file).to_vec();
            }
            for folder in folders {
                let inside = posix::join(&[folder.as_str(), &caller.inline.join("/")]);
                callers.entry(inside).or_default().push(caller);
            }
        }
        // A line of the file that declares the caller does so whatever the file is: what it is taken
        // for here is not yet proven.
        let unknown = Standings::new();
        let anywhere = self.written.under(&unknown);
        let may_declare = |file: &String| {
            module_folders(file).iter().any(|module| {
                let mut below = module.clone();
                loop {
                    let folder = posix::dirname(&below);
                    if folder == below {
                        return false;
                    }
                    let name = posix::basename(&below);
                    let mut around = callers.get(&folder).into_iter().flatten();
                    if around.any(|c| {
                        c.file != *file
                            && !anywhere.holds(file, &c.file)
                            && !self.declares_beside(c, &name)
                    }) {
                        return true;
                    }
                    below = folder;
                }
            })
        };
        let files = self.written.files.iter();
        files.filter(|f| may_declare(f)).cloned().collect()
    }

    /// Whether the module of the call `caller` declares `name` itself: by a line, or with a body that
    /// no build leaves out, beside which the macro may write the line.
    fn declares_beside(&self, caller: &MacroCaller, name: &str) -> bool {
        let held = self.held(&caller.file, &caller.inline, name);
        let has = |item| held.contains(&item);
        let is_sure = has(ModuleItem::Inline) && !has(ModuleItem::Unproven);
        !caller.by_path && (has(ModuleItem::File) || is_sure)
    }

    /// Whether a line of `file` declares `other` and no other file: `other` then has no line that
    /// declares `file`, as no crate holds a circle.
    fn holds(&self, file: &str, other: &str) -> bool {
        let lines = self.written.lines_to.get(other).into_iter().flatten();
        let mut own = lines
            .map(|i| &self.written.lines[*i])
            .filter(|l| l.file == file);
        own.any(|l| {
            let places = self.placed_by(&l.file, &l.inline, &l.name);
            matches!(places.as_slice(), [(only, _)] if only == other)
        })
    }

    /// The lines that may declare `file`, by what is known of the files they are in.
    fn declarations(&self, file: &str) -> impl Iterator<Item = Declaration<'_>> {
        let lines = self.written.lines_to.get(file).into_iter().flatten();
        lines.filter_map(move |index| {
            let line = &self.written.lines[*index];
            let places = self.placed_by(&line.file, &line.inline, &line.name);
            let only = places.len() == 1;
            let (_, children) = places.into_iter().find(|(path, _)| path == file)?;
            if self.holds(file, &line.file) {
                return None;
            }
            Some(Declaration {
                line,
                children,
                only,
            })
        })
    }

    /// The files with a line that may declare `file`.
    fn declarers(&self, file: &str) -> impl Iterator<Item = String> {
        self.declarations(file).map(|d| d.line.file.clone())
    }

    /// The folders the lines of `file` may look for their files in.
    fn folders(&self, file: &str) -> Vec<String> {
        let standing = self.standings.get(file);
        standing.map_or_else(|| both_folders(file).to_vec(), |s| s.folders.clone())
    }

    /// The files the line `load` may load: more than one where it is not known what its own file is.
    fn loaded_by(&self, load: &Load) -> BTreeSet<String> {
        let folders = if load.beside {
            vec![posix::dirname(&load.from)]
        } else {
            self.folders(&load.from)
        };
        let places = folders
            .iter()
            .map(|folder| posix::join(&[folder.as_str(), &load.path]));
        let files = places.flat_map(|at| {
            if load.by_path {
                vec![at]
            } else {
                module_paths(&at).to_vec()
            }
        });
        files.filter(|f| self.written.files.contains(f)).collect()
    }

    /// The files the line `mod name;` in the inline modules `inline` of `file` may place, each with
    /// the folder it then keeps its child modules in.
    fn placed_by(&self, file: &str, inline: &[String], name: &str) -> Vec<(String, String)> {
        let below = [inline, &[name.to_string()]].concat().join("/");
        let folders = self.folders(file).into_iter();
        let children = folders.map(|folder| posix::join(&[folder.as_str(), &below]));
        children
            .flat_map(|children| module_paths(&children).map(|path| (path, children.clone())))
            .filter(|(path, _)| path != file && self.written.files.contains(path))
            .collect()
    }

    fn parents(&self, file: &str) -> Option<&[Place]> {
        self.standings.get(file)?.parents.as_deref()
    }

    /// The roots of the crates `file` is in, found from module to parent: None when one of them is
    /// not proven.
    fn roots(&self, file: &str) -> Option<BTreeSet<String>> {
        let mut roots = BTreeSet::new();
        let mut seen = HashSet::new();
        let mut asked = vec![file.to_string()];
        while let Some(file) = asked.pop() {
            if !seen.insert(file.clone()) {
                continue;
            }
            asked.extend(
                self.parents(&file)?
                    .iter()
                    .map(|(parent, _)| parent.clone()),
            );
            if self.standings[&file].root {
                roots.insert(file);
            }
        }
        (!roots.is_empty()).then_some(roots)
    }

    /// The file of the module at `path`, as `ModuleTree::module_at` gives it. Below the module the
    /// path starts at it is found by its place alone, whether a `mod` line on the way is there or not.
    fn module_at(&self, from: &str, path: &str) -> Option<String> {
        // Each module it may be, with the folders of its child modules, the likeliest first.
        let with_folders = |places: Vec<Place>| -> Vec<(Place, Vec<String>)> {
            let folders = |(file, inline): &Place| {
                let mut own = self.folders(file);
                own.sort_by_key(|folder| *folder != folder_by_place(file));
                let inline = inline.join("/");
                let below = own.iter();
                below
                    .map(|folder| posix::join(&[folder.as_str(), &inline]))
                    .collect()
            };
            let each = places.into_iter();
            each.map(|place| (folders(&place), place))
                .map(|(folders, place)| (place, folders))
                .collect()
        };
        let of_files = |files: Vec<String>| files.into_iter().map(|f| (f, Vec::new())).collect();
        let mut names = path.split("::");
        let mut at = with_folders(match names.next()? {
            "crate" => of_files(match self.roots(from) {
                Some(roots) => roots.into_iter().collect(),
                None => self.roots_by_place(from),
            }),
            OWN_MODULE => vec![(from.to_string(), Vec::new())],
            _ => return None,
        });
        for name in names {
            at = if name == "super" {
                let mut around = Vec::new();
                for ((file, mut inline), _) in at {
                    if inline.pop().is_some() {
                        around.push((file, inline));
                        continue;
                    }
                    around.extend(match self.parents(&file) {
                        Some(parents) => parents.to_vec(),
                        None => of_files(self.parents_by_place(&file)?),
                    });
                }
                with_folders(around)
            } else {
                at.into_iter()
                    .flat_map(|(place, folders)| {
                        let mut below = folders
                            .iter()
                            .map(|folder| self.modules_at(place.clone(), folder, name));
                        below.find(|found| !found.is_empty()).unwrap_or_default()
                    })
                    .map(|(place, folder)| (place, vec![folder]))
                    .collect()
            };
        }
        let mut files = BTreeSet::new();
        for ((file, inline), folders) in at {
            if inline.is_empty() {
                files.insert(file);
                continue;
            }
            // An inline module is no file. When a `#[path]` line names the file of its place, as in
            // `#[path = "a.rs"] mod all; mod a { pub use super::all::X; }`, that file has its names.
            let mut by_place = folders.iter().flat_map(|folder| self.module_files(folder));
            files.insert(by_place.find(|f| self.written.placed.contains(f))?);
        }
        sole(files)
    }

    /// The modules `name` of the module `place`, whose child modules are in `folder`, may be by their
    /// place, each with the folder of its own.
    fn modules_at(&self, place: Place, folder: &str, name: &str) -> Vec<(Place, String)> {
        let children = posix::join(&[folder, name]);
        let (file, mut inline) = place;
        let held = self.held(&file, &inline, name);
        let is_inline = held.contains(&ModuleItem::Inline);
        if held.contains(&ModuleItem::File) || !(is_inline || held.contains(&ModuleItem::Unproven))
        {
            let files = self.module_files(&children).into_iter();
            return files.map(|f| ((f, Vec::new()), children.clone())).collect();
        }
        inline.push(name.to_string());
        let is_inline = held.contains(&ModuleItem::Inline);
        is_inline
            .then_some(((file, inline), children))
            .into_iter()
            .collect()
    }

    /// The files that may be the root of the crate of `file` by their names: itself, or the nearest
    /// in a folder around it.
    fn roots_by_place(&self, file: &str) -> Vec<String> {
        if is_named_root(file) && !self.is_only_module(file) {
            return vec![file.to_string()];
        }
        let mut folder = posix::dirname(file);
        loop {
            let roots = self.roots_in(&folder);
            let above = posix::dirname(&folder);
            if !roots.is_empty() || above == folder {
                return roots;
            }
            folder = above;
        }
    }

    /// The files that may be the module around `file` by its place: None for one named as a root,
    /// and where there is none.
    fn parents_by_place(&self, file: &str) -> Option<Vec<String>> {
        if is_named_root(file) {
            return None;
        }
        let mut folder = posix::dirname(file);
        if posix::basename(file) == FOLDER_MODULE {
            folder = posix::dirname(&folder);
        }
        let mut files = self.module_files(&folder);
        files.extend(self.roots_in(&folder));
        (!files.is_empty()).then_some(files)
    }

    /// The files there are of `module_paths`.
    fn module_files(&self, children: &str) -> Vec<String> {
        let paths = module_paths(children).into_iter();
        paths.filter(|f| self.written.files.contains(f)).collect()
    }

    fn roots_in(&self, folder: &str) -> Vec<String> {
        let names = [LIBRARY, BINARY].map(|name| posix::join(&[folder, name]));
        let is_root = |f: &String| self.written.files.contains(f) && !self.is_only_module(f);
        names.into_iter().filter(is_root).collect()
    }

    /// Whether `file` is proven a module and no crate's root.
    fn is_only_module(&self, file: &str) -> bool {
        let standing = self.standings.get(file);
        standing.is_some_and(|s| !s.root && s.parents.is_some())
    }

    fn held(&self, file: &str, module: &[String], name: &str) -> &[ModuleItem] {
        self.written
            .items
            .get(file)
            .and_then(|of_file| of_file.get(&(module.join("::"), name.to_string())))
            .map_or(&[], Vec::as_slice)
    }

    /// The one function, tuple struct, `const` or `static` that `name` is in the module at `path`,
    /// written in `from` as `crate::a` or `self::a`, by its candidate's id. Each module on the way is
    /// one its parent declares, or one a `use` there brings in, and `name` an item of the last one or
    /// what a `use` of it brings in. None when a step is not proven, and when a file that is in two
    /// crates reaches two values. A module some builds leave out is proven where `from` is in it:
    /// no build has the one without the other.
    fn value_of(&self, from: &str, path: &str, name: &str) -> Option<u64> {
        let path = self.written.path_in(from, path)?;
        let names = path.split("::").chain([name]).map(str::to_string);
        let mut ahead: Vec<String> = names.collect();
        ahead.reverse();
        let mut asked = vec![Asked {
            file: from.to_string(),
            module: Vec::new(),
            ahead,
            may_be_first: false,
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
        asked.may_be_first |= name == OWN_MODULE;
        let around: Vec<Place> = match name.as_str() {
            OWN_MODULE => return Some(Reached::On(vec![asked])),
            "super" if asked.module.pop().is_some() => return Some(Reached::On(vec![asked])),
            "super" => self.parents(&asked.file)?.to_vec(),
            "crate" => {
                let roots = self.roots(&asked.file)?.into_iter();
                roots.map(|root| (root, Vec::new())).collect()
            }
            ANOTHER_CRATE => {
                let name = asked.ahead.pop()?;
                vec![(self.library(&asked.file, &name)?, Vec::new())]
            }
            _ => return self.item_step(asked, name, there),
        };
        let paths: Vec<Asked> = around
            .into_iter()
            .map(|(file, module)| Asked {
                file,
                module,
                ahead: asked.ahead.clone(),
                may_be_first: false,
            })
            .collect();
        (!paths.is_empty()).then_some(Reached::On(paths))
    }

    /// The root of the library that the crates of `file` name `name`.
    fn library(&self, file: &str, name: &str) -> Option<String> {
        let roots = self.roots(file)?;
        let packages = roots.iter().map(|root| self.written.package_of(root));
        let package = sole(packages.collect())?;
        let written = self.written;
        // Before the 2018 edition a `use` finds a crate only by a name of the root's.
        if written.crates.starts_at_root(&package) {
            return None;
        }
        written.crates.library(&package, name, &written.files)
    }

    /// The step to the item `name` of the module `asked` is at.
    fn item_step(&self, mut asked: Asked, name: String, there: &HashSet<Place>) -> Option<Reached> {
        let is_value = asked.ahead.is_empty();
        let held = self.held(&asked.file, &asked.module, &name);
        // The module that takes the file in may give the name in the builds that leave it out here.
        let is_included = asked.module.is_empty() && self.written.included.contains(&asked.file);
        let is_unsure = is_included && held.contains(&ModuleItem::Conditional);
        if is_unsure && is_value {
            return None;
        }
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
        if (is_unsure || held.contains(&ModuleItem::Unproven)) && !is_value {
            (asked.file, asked.module) = places.flatten().find(|place| there.contains(place))?;
        } else if let Some(place) = places.next() {
            let place = place?;
            // The file itself may say that some builds leave it out: what else may give its name
            // then is as for a line under `cfg`.
            let of_file = place.1.is_empty();
            let is_left_out = of_file
                && self
                    .held(&place.0, &[], OWN_MODULE)
                    .contains(&ModuleItem::Unproven);
            let around = self.held(&asked.file, &asked.module, OWN_MODULE);
            let is_sure =
                !asked.may_be_first && !is_included && !around.contains(&ModuleItem::Open);
            if is_left_out && !is_sure && !there.contains(&place) {
                return None;
            }
            asked.may_be_first &= !of_file;
            (asked.file, asked.module) = place;
        } else {
            let (source, original) = held.iter().find_map(|i| match i {
                ModuleItem::Used { source, original } => Some((source, original)),
                _ => None,
            })?;
            let source = self.written.path_in(&asked.file, source)?;
            asked.module.clear();
            asked.ahead.push(original.clone());
            asked.ahead.extend(source.rsplit("::").map(str::to_string));
            asked.may_be_first = false;
        }
        Some(Reached::On(vec![asked]))
    }

    /// Where the module `name` of the one `asked` is at is written, `item` its entry there: None
    /// when no file, or no one file, is it.
    fn place_below(&self, asked: &Asked, name: &str, item: &ModuleItem) -> Option<Place> {
        if *item == ModuleItem::Inline {
            let module = [asked.module.as_slice(), &[name.to_string()]].concat();
            return Some((asked.file.clone(), module));
        }
        let places = self.placed_by(&asked.file, &asked.module, name).into_iter();
        Some((sole(places.map(|(file, _)| file).collect())?, Vec::new()))
    }

    /// The modules the file `from` is in, its own included: each is there in every build that has
    /// `from`. None from a file on whose parents are not proven.
    fn around(&self, from: &str) -> HashSet<Place> {
        let mut found = HashSet::new();
        let mut asked: Vec<Place> = vec![(from.to_string(), Vec::new())];
        while let Some((file, inline)) = asked.pop() {
            if !found.insert((file.clone(), inline.clone())) {
                continue;
            }
            match inline.split_last() {
                Some((_, outer)) => asked.push((file, outer.to_vec())),
                None => asked.extend(self.parents(&file).unwrap_or_default().to_vec()),
            }
        }
        found
    }
}

/// The file `include!` of `path` takes in, written in `file`.
fn included_by(file: &str, path: &str) -> String {
    posix::join(&[posix::dirname(file).as_str(), path])
}

/// The folders `file` may keep its child modules in: its own as a root does, or the one of its stem.
fn both_folders(file: &str) -> [String; 2] {
    [posix::dirname(file), stem_folder(file)]
}

/// Whether the name of `file` is a crate's root's, or its folder's one of binaries.
fn is_named_root(file: &str) -> bool {
    [LIBRARY, BINARY].contains(&posix::basename(file).as_str()) || folder_name(file) == BINARIES
}

/// The one of `both_folders` that the name of `file` tells.
fn folder_by_place(file: &str) -> String {
    let [own, stem] = both_folders(file);
    if is_named_root(file) || posix::basename(file) == FOLDER_MODULE {
        own
    } else {
        stem
    }
}

/// The folders of the child modules of `file` as a module: `a` for `a.rs` and for `a/mod.rs`, which
/// may also be the module `mod` of `a`.
fn module_folders(file: &str) -> Vec<String> {
    let mut folders = vec![stem_folder(file)];
    if posix::basename(file) == FOLDER_MODULE {
        folders.push(posix::dirname(file));
    }
    folders
}

/// The one file of the list, given once or more.
fn sole(files: BTreeSet<String>) -> Option<String> {
    let mut files = files.into_iter();
    files.next().filter(|_| files.next().is_none())
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use code_graph_extract::contract::ModuleItem::{self, File, Inline, Value};
    use code_graph_extract::contract::{ExtractedExport, Extraction};

    use code_graph_extract::rust::extract_rust;

    use super::{MANIFEST, ModuleTree};

    #[test]
    fn a_module_is_found_by_its_place_in_the_crate() {
        let tree = tree(&[
            (
                "src/lib.rs",
                &[("a", File), ("c", File), ("in", Inline), ("in::d", File)],
            ),
            ("src/main.rs", &[("a", File), ("c", File)]),
            ("src/a.rs", &[("b", File)]),
            ("src/a/b.rs", &[]),
            ("src/a/unnamed.rs", &[]),
            ("src/c/mod.rs", &[("d", File)]),
            ("src/c/d.rs", &[]),
            ("src/in/d.rs", &[]),
            ("src/bin/tool.rs", &[("helper", File)]),
            ("src/bin/helper.rs", &[]),
            ("src/bin/other.rs", &[]),
            ("one/main.rs", &[("x", File)]),
            ("one/x.rs", &[]),
        ]);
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
        assert_eq!(at("src/lib.rs", "self::in::d"), some("src/in/d.rs"));
        assert_eq!(at("src/lib.rs", "self::in"), None);
        // Where no line is written, the file's place tells.
        assert_eq!(
            at("src/lib.rs", "self::a::unnamed"),
            some("src/a/unnamed.rs")
        );
        assert_eq!(at("src/a/unnamed.rs", "crate"), None);
        assert_eq!(at("src/a/unnamed.rs", "self::super"), some("src/a.rs"));
        assert_eq!(at("src/bin/other.rs", "crate"), some("src/bin/other.rs"));
        assert_eq!(at("src/lib.rs", "serde"), None);
    }

    /// The tree of the files with these texts.
    fn tree_of(files: &[(&str, &str)]) -> ModuleTree {
        let exports = files.iter().map(|(file, text)| {
            let given = extract_rust(file, text).expect("a Rust file").exports;
            (file.to_string(), given)
        });
        let names = files.iter().map(|(file, _)| file.to_string());
        ModuleTree::new(&exports.collect(), names, &HashMap::new())
    }

    /// The files of the texts that only a test build has, by their path.
    fn only_in_tests(files: &[(&str, &str)]) -> Vec<String> {
        let mut found: Vec<String> = tree_of(files).only_in_tests().into_iter().collect();
        found.sort();
        found
    }

    #[test]
    fn a_file_a_test_only_line_loads_is_test_code_by_each_way_to_name_it() {
        for (from, text, file) in [
            ("src/lib.rs", "#[cfg(test)] mod util;", "src/util.rs"),
            (
                "src/lib.rs",
                "#[cfg(test)] pub(crate) mod util;",
                "src/util/mod.rs",
            ),
            (
                "src/lib.rs",
                "#[cfg(all(test, unix))] mod r#type;",
                "src/type.rs",
            ),
            ("src/lib.rs", "#![cfg(test)] mod util;", "src/util.rs"),
            (
                "src/lib.rs",
                "#[cfg(test)] mod a { mod util; }",
                "src/a/util.rs",
            ),
            (
                "src/lib.rs",
                "mod a { #![cfg(test)] mod b { mod util; } }",
                "src/a/b/util.rs",
            ),
            (
                "src/lib.rs",
                "#[cfg(test)] #[path = \"odd/x.rs\"] mod util;",
                "src/odd/x.rs",
            ),
            (
                "src/lib.rs",
                "#[path = \"../t/x.rs\"] #[cfg(test)] mod util;",
                "t/x.rs",
            ),
            (
                "src/lib.rs",
                "#[cfg(test)] #[path = \"t\"] mod a { mod util; }",
                "src/t/util.rs",
            ),
            (
                "src/lib.rs",
                "mod a { #[cfg(test)] #[path = \"x.rs\"] mod b; }",
                "src/a/x.rs",
            ),
            (
                "src/lib.rs",
                "#[cfg_attr(test, path = \"fake.rs\")] mod real;",
                "src/fake.rs",
            ),
        ] {
            assert_eq!(only_in_tests(&[(from, text), (file, "")]), [file], "{text}");
        }
        // In a file that is no root, a line looks in the folder of its stem, and a `#[path]` outside
        // any inline module in the file's own.
        for (text, file) in [
            ("#[cfg(test)] mod util;", "src/a/util.rs"),
            (
                "#[cfg(test)] #[path = \"a_tests.rs\"] mod tests;",
                "src/a_tests.rs",
            ),
            (
                "#[cfg(test)] mod b { #[path = \"x.rs\"] mod c; }",
                "src/a/b/x.rs",
            ),
            (
                "#[cfg(test)] #[path = \"b\"] mod b { mod c; }",
                "src/b/c.rs",
            ),
        ] {
            let files = [("src/lib.rs", "mod a;"), ("src/a.rs", text), (file, "")];
            assert_eq!(only_in_tests(&files), [file], "{text}");
        }
    }

    #[test]
    fn a_file_that_only_a_test_only_file_loads_is_test_code() {
        assert_eq!(
            only_in_tests(&[
                (
                    "src/lib.rs",
                    "mod a; #[cfg(test)] #[path = \"t/x.rs\"] mod util;"
                ),
                ("src/a.rs", ""),
                ("src/t/x.rs", "mod deep; mod shared;"),
                ("src/t/deep.rs", "mod down;"),
                ("src/t/deep/down.rs", ""),
                ("src/t/shared.rs", ""),
            ]),
            [
                "src/t/deep.rs",
                "src/t/deep/down.rs",
                "src/t/shared.rs",
                "src/t/x.rs"
            ]
        );
    }

    #[test]
    fn a_file_that_may_be_loaded_outside_tests_is_no_test_code() {
        for text in [
            "mod util;",
            "#[cfg(any(test, feature = \"x\"))] mod util;",
            "#[cfg(not(test))] mod util;",
            "#[cfg(test)] mod util; #[cfg(not(test))] mod util;",
            "#[cfg(test)] mod util; #[path = \"util.rs\"] mod other;",
            "#[cfg(test)] mod util; #[cfg_attr(unix, path = \"util.rs\")] mod other;",
            "#[cfg(test)] #[path = \"util.rs\"] mod other; each! { mod util; }",
            "#[cfg(test)] #[path = \"util.rs\"] mod other; line!(util);",
            "#[cfg(test)] mod util; include!(\"util.rs\");",
            "#[cfg(test)] mod util; mod a { fn f() { include!(\"util.rs\"); } }",
            "#[cfg_attr(test, path = \"fake.rs\")] mod util;",
            "mod tests { mod x; } #[doc = \"cfg(test)\"] mod util;",
        ] {
            let files = [("src/lib.rs", text), ("src/util.rs", "")];
            assert_eq!(only_in_tests(&files), [""; 0], "{text}");
        }
        // The second line is in another file, in another crate of the package, or in a file the
        // test-only one loads too.
        for (file, text) in [
            ("src/a.rs", "#[path = \"util.rs\"] mod b;"),
            ("src/main.rs", "mod util;"),
            ("examples/e.rs", "#[path = \"../src/util.rs\"] mod util;"),
        ] {
            let files = [
                ("src/lib.rs", "mod a; #[cfg(test)] mod util;"),
                (file, text),
                ("src/util.rs", "mod deep;"),
                ("src/util/deep.rs", ""),
            ];
            assert_eq!(only_in_tests(&files), [""; 0], "{file}");
        }
    }

    #[test]
    fn a_root_and_a_file_no_certain_line_loads_are_no_test_code() {
        assert_eq!(
            only_in_tests(&[
                (
                    "src/lib.rs",
                    "#[cfg(test)] mod tool; #[cfg(test)] mod gone;"
                ),
                // A `main` makes it a program `Cargo.toml` may name.
                ("src/tool.rs", "fn main() {}"),
                ("src/loose.rs", ""),
                // Nothing says what the file is, so its line may load either.
                ("odd/x.rs", "#[cfg(test)] mod y;"),
                ("odd/y.rs", ""),
                ("odd/x/y.rs", ""),
                // Two files that load each other are in no crate.
                ("ring/a.rs", "#[path = \"b.rs\"] mod b;"),
                ("ring/b.rs", "#[path = \"a.rs\"] mod a;"),
            ]),
            [""; 0]
        );
    }

    #[test]
    fn a_file_that_is_not_read_may_load_any_file_of_its_package() {
        let exports = [("src/lib.rs", "#[cfg(test)] mod util; mod big;")].map(|(file, text)| {
            let given = extract_rust(file, text).expect("a Rust file").exports;
            (file.to_string(), given)
        });
        let names = ["src/lib.rs", "src/util.rs", "src/big.rs"].map(str::to_string);
        let tree = ModuleTree::new(&exports.into_iter().collect(), names, &HashMap::new());
        assert!(tree.only_in_tests().is_empty());
    }

    #[test]
    fn a_name_given_again_is_looked_up_by_place_where_no_line_proves_the_module() {
        for text in [
            "mod a; each! { mod b; }",
            "mod a; line!(b);",
            "mod a; #[path = \"b.rs\"] mod other;",
            "mod a;",
        ] {
            let tree = tree_of(&[("src/lib.rs", text), ("src/a.rs", ""), ("src/b.rs", "")]);
            let at = |path: &str| tree.module_at("src/b.rs", path);
            assert_eq!(at("crate::a").as_deref(), Some("src/a.rs"), "{text}");
            assert_eq!(at("self::super::a").as_deref(), Some("src/a.rs"), "{text}");
        }
    }

    #[test]
    fn a_name_given_again_in_a_file_a_path_names_is_looked_up_by_its_place() {
        let tree = tree_of(&[
            (
                "src/lib.rs",
                r#"pub mod sys; pub mod crypto; #[path = "marker.rs"] mod all; pub mod marker { pub use super::all::X; } pub mod plain {}"#,
            ),
            ("src/marker.rs", "pub trait X {}"),
            ("src/plain.rs", ""),
            (
                "src/sys/mod.rs",
                r#"#[cfg(unix)] #[path = "unix_impl.rs"] pub mod imp; #[cfg(windows)] #[path = "windows_impl.rs"] pub mod imp;"#,
            ),
            ("src/sys/unix_impl.rs", ""),
            ("src/sys/windows_impl.rs", ""),
            (
                "src/crypto/mod.rs",
                "pub mod hash; pub mod ring; pub mod aws;",
            ),
            ("src/crypto/hash.rs", ""),
            ("src/crypto/ring/mod.rs", "pub mod hash;"),
            ("src/crypto/ring/hash.rs", ""),
            (
                "src/crypto/aws/mod.rs",
                r#"#[path = "../ring/hash.rs"] pub mod hash;"#,
            ),
        ]);
        let at = |from: &str, path: &str| tree.module_at(from, path);
        let some = |file: &str| Some(file.to_string());
        for file in ["src/sys/unix_impl.rs", "src/sys/windows_impl.rs"] {
            assert_eq!(at(file, "self::super"), some("src/sys/mod.rs"));
            assert_eq!(at(file, "crate::sys"), some("src/sys/mod.rs"));
        }
        let hash = "src/crypto/ring/hash.rs";
        assert_eq!(at(hash, "crate::crypto::hash"), some("src/crypto/hash.rs"));
        // The names of an inline module that gives those of the file of its place again.
        assert_eq!(at("src/lib.rs", "self::marker"), some("src/marker.rs"));
        assert_eq!(at("src/lib.rs", "self::plain"), None);
    }

    #[test]
    fn a_name_given_again_never_takes_a_module_for_the_root_by_its_name() {
        let tree = tree_of(&[
            ("src/lib.rs", "pub mod cmd; pub mod a;"),
            ("src/a.rs", ""),
            ("src/cmd/mod.rs", "pub mod main;"),
            ("src/cmd/main.rs", ""),
            ("src/cmd/loose.rs", ""),
        ]);
        let found = tree.module_at("src/cmd/loose.rs", "crate::a");
        assert_eq!(found.as_deref(), Some("src/a.rs"));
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
        ModuleTree::new(&exports.collect(), names, &HashMap::new())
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

    #[test]
    fn a_use_path_of_the_2015_edition_starts_at_the_crates_root() {
        let manifest = |edition: &str| format!("[package]\nname = \"p\"\n{edition}");
        let (first, later) = (manifest(""), manifest("edition = \"2018\"\n"));
        let read = |manifest: &str, text: &str| {
            read_by_f(&[
                ("Cargo.toml", manifest),
                ("src/lib.rs", "mod rates; mod a; mod b;"),
                ("src/rates.rs", "pub const K: u8 = 1;"),
                ("src/a/mod.rs", text),
                ("src/a/rates.rs", "pub const K: u8 = 2;"),
                ("src/b.rs", "pub const K: u8 = 3;"),
            ])
        };
        let (root, own) = (Some("src/rates.rs"), Some("src/a/rates.rs"));
        for (text, in_2015, since) in [
            ("mod rates; use rates::K; fn f() -> u8 { K }", root, own),
            (
                "mod rates; use rates as r; fn f() -> u8 { r::K }",
                root,
                own,
            ),
            // A path written out, and one that is no `use`, are the same in each edition.
            (
                "mod rates; use self::rates::K; fn f() -> u8 { K }",
                own,
                own,
            ),
            ("mod rates; fn f() -> u8 { rates::K }", own, own),
            // Both ways in one file: which one a read goes by is not told.
            (
                "mod rates; use self::rates as own; use rates::K; fn f() -> u8 { K + own::K }",
                None,
                own,
            ),
            // The root has no module of the name.
            (
                "mod own { pub const K: u8 = 4; } use own::K; fn f() -> u8 { K }",
                None,
                Some("src/a/mod.rs"),
            ),
        ] {
            assert_eq!(read(&first, text).as_deref(), in_2015, "2015: {text}");
            assert_eq!(read(&later, text).as_deref(), since, "2018: {text}");
        }
        // With no manifest, and with one that has no package, the edition is not known.
        let text = "mod rates; use rates::K; fn f() -> u8 { K }";
        assert_eq!(read("[workspace]\n", text).as_deref(), own);
    }

    /// What `f` reads by its one edge, as the file of its target, in a project of these files: what
    /// the extractor proves in the file, or the module tree through the others.
    fn read_by_f(files: &[(&str, &str)]) -> Option<String> {
        read_by_f_beside(files, &[])
    }

    /// The same beside the files `unread`, which are there and not read. A call of a function in the
    /// constant's place goes to the same file.
    fn read_by_f_beside(files: &[(&str, &str)], unread: &[&str]) -> Option<String> {
        let read = used_by_f(files, unread, "references");
        let with_calls = files.iter().map(|(file, text)| (*file, calling(text)));
        let with_calls: Vec<(&str, String)> = with_calls.collect();
        let of_calls: Vec<(&str, &str)> =
            with_calls.iter().map(|(f, t)| (*f, t.as_str())).collect();
        let called = used_by_f(&of_calls, unread, "calls");
        assert_eq!(called, read, "a call and a read in {files:?}");
        read
    }

    /// The text with each constant made a function that `f` calls.
    fn calling(text: &str) -> String {
        let mut text = text.to_string();
        for name in ["K", "MAX"] {
            text = text
                .replace(&format!("{name} }}"), &format!("{name}() }}"))
                .replace(
                    &format!("const {name}: u8 = "),
                    &format!("const fn {name}() -> u8 {{ 0 + "),
                );
        }
        let mut parts = text.split("{ 0 + ");
        let first = parts.next().unwrap_or_default().to_string();
        parts.fold(first, |whole, part| {
            whole + "{ " + &part.replacen(';', " }", 1)
        })
    }

    /// The file of what `f` uses by its one edge of the kind `kind`.
    fn used_by_f(files: &[(&str, &str)], unread: &[&str], kind: &str) -> Option<String> {
        let mut exports = HashMap::new();
        let mut targets = HashMap::new();
        let mut read = Vec::new();
        let (manifests, files): (Vec<_>, Vec<_>) =
            files.iter().partition(|(file, _)| file.ends_with(MANIFEST));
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
                .filter(|e| e.kind == kind && symbols[e.src].qualified_name.ends_with('f'));
            read.extend(of_f.map(|e| {
                let alone = e.unless_included == Some(1);
                let (module, name) = match e.key.as_deref() {
                    Some([module, name]) => (Some(module.clone()), name.clone()),
                    _ => (e.hint.filter(|_| kind == "references"), e.dst_name),
                };
                (file, alone, e.target.map(id), module, name)
            }));
        }
        let of_packages = manifests.iter().map(|(file, _)| file);
        let paths = files.iter().map(|(file, _)| file).chain(unread);
        let tree = ModuleTree::new(
            &exports,
            paths.chain(of_packages).map(|file| file.to_string()),
            &manifests
                .iter()
                .map(|(file, text)| (file.to_string(), text.to_string()))
                .collect(),
        );
        let mut found = read
            .into_iter()
            .filter(|(file, alone, ..)| !(*alone && tree.is_included(file)))
            .filter_map(|(file, _, target, module, name)| {
                target.or_else(|| {
                    let id = tree.value_of(file, &module?, &name)?;
                    Some(id as usize)
                })
            });
        let target = found.next();
        assert_eq!(found.next(), None, "one use by f");
        target.map(|id| targets[&id].to_string())
    }

    #[test]
    fn a_file_that_is_not_read_may_declare_any_file_of_its_package_or_be_a_module() {
        let own = "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }";
        let up = "pub const fn f() -> u8 { crate::K }";
        let root = ("src/lib.rs", "pub const K: u8 = 1; pub mod a;");
        let main = [("core/main.rs", own)];
        assert_eq!(read_by_f(&main).as_deref(), Some("core/main.rs"));
        // One of any name may be a root that `Cargo.toml` names, and a path in it goes to any folder.
        for unread in ["core.rs", "core/x.rs", "core/x/y.rs", "two/lib.rs"] {
            assert_eq!(read_by_f_beside(&main, &[unread]), None, "{unread}");
        }
        let in_package = read_by_f_beside(&main, &["Cargo.toml", "tests/big.rs"]);
        assert_eq!(in_package, None);
        for manifests in [
            ["two/Cargo.toml", "two/lib.rs"],
            ["core/Cargo.toml", "big.rs"],
        ] {
            let elsewhere = read_by_f_beside(&main, &manifests);
            assert_eq!(elsewhere.as_deref(), Some("core/main.rs"), "{manifests:?}");
        }
        // A binary that is not read may have the module too, and with it another root.
        let two = [root, ("src/a.rs", up)];
        assert_eq!(read_by_f(&two).as_deref(), Some("src/lib.rs"));
        assert_eq!(read_by_f_beside(&two, &["src/main.rs"]), None);
        // The module's file is one of two, and one of them is not read.
        let named = [
            ("app/t.rs", "mod x; pub const fn f() -> u8 { x::K }"),
            ("app/t/x.rs", "pub const K: u8 = 2;"),
        ];
        assert_eq!(read_by_f(&named).as_deref(), Some("app/t/x.rs"));
        assert_eq!(read_by_f_beside(&named, &["app/x.rs"]), None);
        // The file that declares it is not in its crate twice.
        let big = [(
            "src/lib.rs",
            "pub const K: u8 = 1; mod big; pub const fn f() -> u8 { crate::K }",
        )];
        let beside = read_by_f_beside(&big, &["src/big.rs"]);
        assert_eq!(beside.as_deref(), Some("src/lib.rs"));
    }

    #[test]
    fn a_package_below_a_folder_src_has_the_layout_of_its_own_folder() {
        // Cargo builds `benches/mod.rs` too, and there its `mod main;` is `benches/main/mod.rs`.
        let both = [
            ("src/p/benches/bin.rs", "pub mod r#mod;"),
            (
                "src/p/benches/mod.rs",
                "mod main; pub const fn f() -> u8 { self::main::K }",
            ),
            ("src/p/benches/mod/main.rs", "pub const K: u8 = 1;"),
            ("src/p/benches/main/mod.rs", "pub const K: u8 = 2;"),
        ];
        assert_eq!(read_by_f_beside(&both, &["src/p/Cargo.toml"]), None);
        // With no manifest there, `benches` is a folder of modules.
        let module = read_by_f_beside(&both, &["Cargo.toml"]);
        assert_eq!(module.as_deref(), Some("src/p/benches/mod/main.rs"));
        let bench = [(
            "src/p/benches/speed.rs",
            "const K: u8 = 1; pub const fn f() -> u8 { crate::K }",
        )];
        let root = read_by_f_beside(&bench, &["src/p/Cargo.toml"]);
        assert_eq!(root.as_deref(), Some("src/p/benches/speed.rs"));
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
            Some("tests/x.rs"),
        ),
        (
            "a root of a name of its own declares a main.rs",
            &[
                (
                    "app/start.rs",
                    "pub const K: u8 = 1; mod main; mod x; fn main() {}",
                ),
                (
                    "app/main.rs",
                    "pub const K: u8 = 2; mod x; pub const fn f() -> u8 { crate::K }",
                ),
                ("app/x.rs", "pub const K: u8 = 3;"),
                ("app/main/x.rs", "pub const K: u8 = 4;"),
            ],
            None,
        ),
        (
            "and the children of that main.rs",
            &[
                ("app/start.rs", "mod main; mod x; fn main() {}"),
                ("app/main.rs", "mod x; pub const fn f() -> u8 { x::K }"),
                ("app/x.rs", "pub const K: u8 = 1;"),
                ("app/main/x.rs", "pub const K: u8 = 2;"),
            ],
            Some("app/main/x.rs"),
        ),
        (
            "and its parent",
            &[
                (
                    "app/start.rs",
                    "pub const K: u8 = 1; mod main; fn main() {}",
                ),
                ("app/main.rs", "pub const fn f() -> u8 { super::K }"),
            ],
            Some("app/start.rs"),
        ),
        (
            "a program declares the library beside it, which is a crate too",
            &[
                ("app/main.rs", "pub const K: u8 = 1; mod lib; fn main() {}"),
                (
                    "app/lib.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            None,
        ),
        (
            "a module with a main, which Cargo.toml may name a program",
            &[
                ("app/lib.rs", "pub const K: u8 = 1; mod x;"),
                (
                    "app/x.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K } fn main() {}",
                ),
            ],
            None,
        ),
        (
            "a benchmark in a folder src, which another declares",
            &[
                (
                    "benches/all.rs",
                    "pub const K: u8 = 1; mod src { mod main; }",
                ),
                (
                    "benches/src/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            None,
        ),
        (
            "a test declares a main.rs, which Cargo builds too",
            &[
                ("tests/it.rs", "pub const K: u8 = 1; mod main;"),
                (
                    "tests/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            None,
        ),
        (
            "an example declares a lib.rs, which has no main",
            &[
                (
                    "examples/demo.rs",
                    "pub const K: u8 = 1; mod lib; fn main() {}",
                ),
                (
                    "examples/lib.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            Some("examples/demo.rs"),
        ),
        (
            "a test declares a module folder bin",
            &[
                (
                    "tests/it.rs",
                    "pub const K: u8 = 1; mod bin { pub mod helper; }",
                ),
                (
                    "tests/bin/helper.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            Some("tests/it.rs"),
        ),
        (
            "the children of a test another test declares",
            &[
                ("tests/it.rs", "mod y;"),
                ("tests/y.rs", "mod x; pub const fn f() -> u8 { x::K }"),
                ("tests/x.rs", "pub const K: u8 = 1;"),
                ("tests/y/x.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "a line that may place either of two files",
            &[
                (
                    "app/start.rs",
                    "mod x; pub const fn f() -> u8 { x::K } fn main() {}",
                ),
                ("app/x.rs", "pub const K: u8 = 1;"),
                ("app/start/x.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "the file such a line does not place",
            &[
                (
                    "app/start.rs",
                    "pub const K: u8 = 1; mod main; fn main() {}",
                ),
                (
                    "app/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
                ("app/start/main.rs", ""),
            ],
            None,
        ),
        (
            "a module two roots declare, one of a name of its own",
            &[
                ("src/lib.rs", "pub const K: u8 = 1; mod x;"),
                ("src/start.rs", "pub const K: u8 = 2; mod x; fn main() {}"),
                ("src/x.rs", "pub const fn f() -> u8 { crate::K }"),
            ],
            None,
        ),
        (
            "a library and a module of the name lib",
            &[
                ("src/lib.rs", "pub const K: u8 = 1; mod x;"),
                ("src/x.rs", "mod lib;"),
                (
                    "src/x/lib.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            Some("src/lib.rs"),
        ),
        (
            "a module of the name mod",
            &[
                ("src/lib.rs", "mod a; mod r#mod;"),
                ("src/mod.rs", "mod x; pub const fn f() -> u8 { x::K }"),
                ("src/a.rs", ""),
                ("src/x.rs", "pub const K: u8 = 1;"),
                ("src/mod/x.rs", "pub const K: u8 = 2;"),
            ],
            Some("src/mod/x.rs"),
        ),
        (
            "a module in a folder a path moves",
            &[
                (
                    "src/lib.rs",
                    r#"pub const K: u8 = 1; #[path = "cmd"] mod a { pub mod main; }"#,
                ),
                (
                    "src/cmd/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            None,
        ),
        (
            "a module of a file a path places",
            &[
                (
                    "src/lib.rs",
                    r#"pub const K: u8 = 1; #[path = "odd/a.rs"] mod a;"#,
                ),
                ("src/odd/a.rs", "mod main;"),
                (
                    "src/odd/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
                ("src/odd/a/main.rs", ""),
            ],
            None,
        ),
        (
            "a module of a folder a path moves in a macro's input",
            &[
                (
                    "src/lib.rs",
                    r#"macro_rules! m { ($($t:tt)*) => { $($t)* } } pub const K: u8 = 1; m! { #[path = "../plat"] /* c */ pub(crate) mod sys { pub mod main; } }"#,
                ),
                (
                    "plat/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            None,
        ),
        (
            "a module of a build script that takes a source file in",
            &[
                ("build.rs", r#"include!("src/cli.rs"); fn main() {}"#),
                ("src/lib.rs", "pub const K: u8 = 1; pub mod cli; pub mod r;"),
                ("src/cli.rs", "pub const K: u8 = 2;"),
                ("src/r.rs", "pub const fn f() -> u8 { crate::K }"),
            ],
            Some("src/lib.rs"),
        ),
        (
            "a file taken in by two crates",
            &[
                (
                    "build.rs",
                    r#"include!("src/cli.rs"); pub const K: u8 = 3; fn main() {}"#,
                ),
                ("src/lib.rs", "pub const K: u8 = 1; pub mod cli;"),
                ("src/cli.rs", "pub const fn f() -> u8 { crate::K }"),
            ],
            None,
        ),
        (
            "a module of a file that is taken in",
            &[
                (
                    "src/lib.rs",
                    r#"pub const K: u8 = 1; include!("gen/mods.rs");"#,
                ),
                ("src/gen/mods.rs", "pub mod main;"),
                (
                    "src/gen/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
            ],
            None,
        ),
        (
            "a module of a file taken in that is not read",
            &[
                ("src/lib.rs", r#"pub const K: u8 = 1; include!("mods.in");"#),
                (
                    "src/cmd/main.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }",
                ),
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

    /// A macro called in an item's place, which may write the line of any file in its folder or below.
    const MACROS: &[Project] = &[
        (
            "in an inline module",
            &[
                (
                    "src/lib.rs",
                    r#"macro_rules! d { ($i:ident) => { pub mod $i; } } pub const K: u8 = 1; pub mod cmd { d!(main); }"#,
                ),
                (
                    "src/cmd/main.rs",
                    r#"pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }"#,
                ),
            ],
            None,
        ),
        (
            "in an inline module, its children",
            &[
                (
                    "src/lib.rs",
                    r#"macro_rules! d { ($i:ident) => { pub mod $i; } } pub mod cmd { d!(main); }"#,
                ),
                (
                    "src/cmd/main.rs",
                    r#"pub mod x; pub const fn f() -> u8 { x::K }"#,
                ),
                ("src/cmd/x.rs", r#"pub const K: u8 = 5;"#),
                ("src/cmd/main/x.rs", r#"pub const K: u8 = 6;"#),
            ],
            None,
        ),
        (
            "in an inline module bin",
            &[
                (
                    "src/lib.rs",
                    r#"macro_rules! d { ($i:ident) => { pub mod $i; } } pub const K: u8 = 1; pub mod bin { d!(run); }"#,
                ),
                (
                    "src/bin/run.rs",
                    r#"pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }"#,
                ),
            ],
            None,
        ),
        (
            "in an inline module of a module",
            &[
                (
                    "src/lib.rs",
                    r#"macro_rules! d { ($i:ident) => { pub mod $i; } } pub const K: u8 = 1; pub mod cmd;"#,
                ),
                ("src/cmd.rs", r#"pub mod sub { d!(lib); }"#),
                (
                    "src/cmd/sub/lib.rs",
                    r#"pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }"#,
                ),
            ],
            None,
        ),
        (
            "in a nested inline module",
            &[
                (
                    "src/lib.rs",
                    r#"macro_rules! d { ($i:ident) => { pub mod $i; } } pub const K: u8 = 1; pub mod a { pub mod b { d!(main); } }"#,
                ),
                (
                    "src/a/b/main.rs",
                    r#"pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }"#,
                ),
            ],
            None,
        ),
        (
            "in an inline module a path moves",
            &[
                (
                    "src/lib.rs",
                    r#"macro_rules! d { ($i:ident) => { pub mod $i; } } pub const K: u8 = 1; #[path = "cmd"] pub mod a { d!(main); }"#,
                ),
                (
                    "src/cmd/main.rs",
                    r#"pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }"#,
                ),
            ],
            None,
        ),
        (
            "that writes the module around too",
            &[
                (
                    "src/lib.rs",
                    r#"macro_rules! all { () => { pub mod cmd { pub mod main; } } } pub const K: u8 = 1; all!();"#,
                ),
                (
                    "src/cmd/main.rs",
                    r#"pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }"#,
                ),
            ],
            None,
        ),
        (
            "whose input holds the module around too",
            &[
                (
                    "src/lib.rs",
                    r#"macro_rules! m { ($($t:tt)*) => { $($t)* } } pub const K: u8 = 1; m! { pub mod cmd { pub mod main; } }"#,
                ),
                (
                    "src/cmd/main.rs",
                    r#"pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }"#,
                ),
            ],
            None,
        ),
        (
            "in a folder module a macro declares",
            &[
                (
                    "src/lib.rs",
                    r#"macro_rules! d { ($i:ident) => { pub mod $i; } } pub const K: u8 = 1; d!(cmd);"#,
                ),
                ("src/cmd/mod.rs", r#"d!(main);"#),
                (
                    "src/cmd/main.rs",
                    r#"pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }"#,
                ),
            ],
            None,
        ),
        (
            "in a root of a name of its own",
            &[
                (
                    "app/start.rs",
                    r#"macro_rules! d { ($i:ident) => { pub mod $i; } } pub const K: u8 = 1; d!(main); d!(x); fn main() {}"#,
                ),
                (
                    "app/main.rs",
                    r#"pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }"#,
                ),
            ],
            None,
        ),
        (
            "in a root of a name of its own, a child",
            &[
                (
                    "app/start.rs",
                    r#"macro_rules! d { ($i:ident) => { pub mod $i; } } pub const K: u8 = 1; d!(main); d!(x); fn main() {}"#,
                ),
                ("app/main.rs", r#"pub const K: u8 = 2;"#),
                ("app/x.rs", r#"pub const fn f() -> u8 { super::K }"#),
            ],
            None,
        ),
        (
            "in a second root, of a module the first declares",
            &[
                ("src/lib.rs", r#"pub const K: u8 = 1; pub mod a;"#),
                (
                    "src/main.rs",
                    r#"macro_rules! d { ($i:ident) => { pub mod $i; } } pub const K: u8 = 2; d!(a); fn main() {}"#,
                ),
                ("src/a.rs", r#"pub const fn f() -> u8 { crate::K }"#),
            ],
            None,
        ),
        (
            "in a file the module would declare were it a root",
            &[
                (
                    "src/bin/main.rs",
                    "macro_rules! d { ($i:ident) => { pub mod $i; } } pub const K: u8 = 1; d!(y); fn main() {}",
                ),
                (
                    "src/bin/y.rs",
                    "pub mod main; pub const fn f() -> u8 { main::K }",
                ),
                ("src/bin/y/main/mod.rs", "pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "beside the line of the module",
            &[
                (
                    "src/lib.rs",
                    r#"macro_rules! d { ($i:ident) => { pub mod $i; } } pub const K: u8 = 1; d!(a); pub mod cmd;"#,
                ),
                ("src/a.rs", r#""#),
                ("src/cmd/mod.rs", r#"pub mod main;"#),
                (
                    "src/cmd/main.rs",
                    r#"pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }"#,
                ),
            ],
            Some("src/lib.rs"),
        ),
        (
            "below the root it reads",
            &[
                ("src/lib.rs", r#"pub const K: u8 = 1; pub mod a;"#),
                (
                    "src/a.rs",
                    r#"macro_rules! d { ($i:ident) => { pub mod $i; } } d!(b); pub const fn f() -> u8 { crate::K }"#,
                ),
                ("src/a/b.rs", r#""#),
            ],
            Some("src/lib.rs"),
        ),
        (
            "in another folder",
            &[
                ("src/lib.rs", r#"pub mod a;"#),
                (
                    "src/a.rs",
                    r#"macro_rules! d { ($i:ident) => { pub mod $i; } } d!(b);"#,
                ),
                ("src/a/b.rs", r#""#),
                (
                    "src/bin/run.rs",
                    r#"pub const K: u8 = 2; pub const fn f() -> u8 { crate::K }"#,
                ),
            ],
            Some("src/bin/run.rs"),
        ),
    ];

    #[test]
    fn a_macro_may_write_the_line_of_a_file_in_its_folder() {
        for (name, files, want) in MACROS {
            assert_eq!(read_by_f(files).as_deref(), *want, "a macro {name}");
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
            "the same under the cfg of the use",
            &[
                (
                    "src/lib.rs",
                    "pub mod a; pub mod b; use crate::a::*; #[cfg(w)] use crate::b::K; #[cfg(w)] pub const fn f() -> u8 { K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
            ],
            Some("src/b.rs"),
        ),
        (
            "a first name under the cfg of the read",
            &[
                (
                    "src/lib.rs",
                    "#[cfg(w)] mod os; #[cfg(all(w, not(v)))] pub const fn f() -> u8 { os::K }",
                ),
                ("src/os.rs", "pub const K: u8 = 1;"),
            ],
            Some("src/os.rs"),
        ),
        (
            "an item under cfg beside a glob, from another file",
            &[
                (
                    "src/lib.rs",
                    "mod a; mod b; pub const fn f() -> u8 { b::K }",
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                (
                    "src/b.rs",
                    "pub use crate::a::*; #[cfg(w)] pub const K: u8 = 2;",
                ),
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
        (
            "a file under cfg as a whole, from the root",
            &[
                ("src/lib.rs", "mod os; mod r;"),
                ("src/os.rs", "#![cfg(w)] pub const K: u8 = 2;"),
                ("src/r.rs", "pub const fn f() -> u8 { crate::os::K }"),
            ],
            Some("src/os.rs"),
        ),
        (
            "a file under cfg as a whole beside a macro",
            &[
                (
                    "src/lib.rs",
                    "macro_rules! m { () => { #[cfg(not(w))] mod g { pub mod os { pub const K: u8 = 1; } } #[cfg(not(w))] use g::*; } } m!(); mod os; mod r;",
                ),
                ("src/os.rs", "#![cfg(w)] pub const K: u8 = 2;"),
                ("src/r.rs", "pub const fn f() -> u8 { crate::os::K }"),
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

    /// A file an `include!` takes in, beside the module that does.
    const INCLUDED: &[Project] = &[
        (
            "a name under cfg",
            &[
                (
                    "src/lib.rs",
                    r#"include!("p.rs"); #[cfg(not(w))] pub const K: u8 = 1;"#,
                ),
                (
                    "src/p.rs",
                    "#[cfg(w)] pub const K: u8 = 2; pub const fn f() -> u8 { K }",
                ),
            ],
            None,
        ),
        (
            "a name under the cfg of the read",
            &[
                (
                    "src/lib.rs",
                    r#"include!("p.rs"); #[cfg(not(w))] pub const K: u8 = 1;"#,
                ),
                (
                    "src/p.rs",
                    "#[cfg(w)] pub const K: u8 = 2; #[cfg(w)] pub const fn f() -> u8 { K }",
                ),
            ],
            Some("src/p.rs"),
        ),
        (
            "a name that is always there",
            &[
                ("src/lib.rs", r#"include!("p.rs");"#),
                (
                    "src/p.rs",
                    "pub const K: u8 = 2; pub const fn f() -> u8 { K }",
                ),
            ],
            Some("src/p.rs"),
        ),
        (
            "a name of an inline module there, which writes all it holds",
            &[
                ("src/lib.rs", r#"include!("p.rs");"#),
                (
                    "src/p.rs",
                    "pub mod m { #[cfg(w)] pub const K: u8 = 2; pub const fn f() -> u8 { K } }",
                ),
            ],
            Some("src/p.rs"),
        ),
        (
            "a use under cfg",
            &[
                (
                    "src/lib.rs",
                    r#"mod a; mod b; include!("p.rs"); #[cfg(not(w))] use a::K;"#,
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
                (
                    "src/p.rs",
                    "#[cfg(w)] use crate::b::K; pub const fn f() -> u8 { K }",
                ),
            ],
            None,
        ),
        (
            "a path to a name under cfg",
            &[
                (
                    "src/lib.rs",
                    r#"include!("p.rs"); #[cfg(not(w))] pub const K: u8 = 1;"#,
                ),
                (
                    "src/p.rs",
                    "#[cfg(w)] pub const K: u8 = 2; pub const fn f() -> u8 { self::K }",
                ),
            ],
            None,
        ),
        (
            "a path from an inline module",
            &[
                (
                    "src/lib.rs",
                    r#"include!("p.rs"); #[cfg(not(w))] pub const K: u8 = 1;"#,
                ),
                (
                    "src/p.rs",
                    "#[cfg(w)] pub const K: u8 = 2; mod m { pub const fn f() -> u8 { super::K } }",
                ),
            ],
            None,
        ),
        (
            "a path from an inline module to a use under cfg",
            &[
                (
                    "src/lib.rs",
                    r#"mod a; mod b; include!("p.rs"); #[cfg(not(w))] use a::K;"#,
                ),
                ("src/a.rs", "pub const K: u8 = 1;"),
                ("src/b.rs", "pub const K: u8 = 2;"),
                (
                    "src/p.rs",
                    "#[cfg(w)] use crate::b::K; mod m { pub const fn f() -> u8 { super::K } }",
                ),
            ],
            None,
        ),
        (
            "a path through a module under cfg",
            &[
                (
                    "src/lib.rs",
                    r#"include!("p.rs"); #[cfg(not(w))] mod os { pub const K: u8 = 1; }"#,
                ),
                (
                    "src/p.rs",
                    "#[cfg(w)] mod os { pub const K: u8 = 2; } pub const fn f() -> u8 { self::os::K }",
                ),
            ],
            None,
        ),
        (
            "a path through a module whose file is under cfg as a whole",
            &[
                (
                    "src/lib.rs",
                    r#"include!("gen/p.rs"); #[cfg(not(w))] mod g { pub mod os { pub const K: u8 = 1; } } #[cfg(not(w))] use g::*;"#,
                ),
                (
                    "src/gen/p.rs",
                    "mod os; pub const fn f() -> u8 { self::os::K }",
                ),
                ("src/gen/os.rs", "#![cfg(w)] pub const K: u8 = 2;"),
            ],
            None,
        ),
        (
            "a name under cfg of the parent of a module's file",
            &[
                (
                    "src/lib.rs",
                    r#"include!("gen/p.rs"); #[cfg(not(w))] pub const K: u8 = 1;"#,
                ),
                ("src/gen/p.rs", "#[cfg(w)] pub const K: u8 = 2; mod c;"),
                ("src/gen/c.rs", "pub const fn f() -> u8 { super::K }"),
            ],
            None,
        ),
        (
            "a block taken in as an expression",
            &[
                (
                    "src/lib.rs",
                    r#"pub const fn g() -> u8 { #[cfg(not(w))] const K: u8 = 1; include!("p.rs") }"#,
                ),
                (
                    "src/p.rs",
                    "{ #[cfg(w)] const K: u8 = 2; const fn f() -> u8 { K } f() }",
                ),
            ],
            None,
        ),
        (
            "an include in a macro's input",
            &[
                (
                    "src/lib.rs",
                    r#"macro_rules! m { ($($t:tt)*) => { $($t)* } } m! { include!("p.rs"); #[cfg(not(w))] pub const K: u8 = 1; }"#,
                ),
                (
                    "src/p.rs",
                    "#[cfg(w)] pub const K: u8 = 2; pub const fn f() -> u8 { K }",
                ),
            ],
            None,
        ),
        (
            "a name under cfg in the file beside the one taken in",
            &[
                ("src/lib.rs", r#"mod a; include!("p.rs");"#),
                ("src/p.rs", "pub const J: u8 = 1;"),
                (
                    "src/a.rs",
                    "#[cfg(w)] pub const K: u8 = 2; pub const fn f() -> u8 { K }",
                ),
            ],
            Some("src/a.rs"),
        ),
    ];

    #[test]
    fn an_item_under_cfg_of_an_included_file_proves_nothing_by_itself() {
        for (name, files, want) in INCLUDED {
            assert_eq!(read_by_f(files).as_deref(), *want, "{name}");
        }
    }
}
