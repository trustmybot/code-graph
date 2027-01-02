//! What a name read as a value, called or named as a type in a Go file names when another file declares it:
//! a package-level `var`, `const`, function or type of the file's own package, or an exported one of a package of the same
//! module that the file imports (https://go.dev/ref/spec, "Packages" and "Declarations and scope"); and
//! the field a struct type so named has or promotes ("Selectors").
//! Which files form a package and which folder an import path names are the go command's rules
//! (https://go.dev/ref/mod, "Module paths and packages"; go/build). Nothing is guessed: a name more
//! than one file of the package may declare names none of them.
use std::collections::{HashMap, HashSet};

use code_graph_extract::contract::{
    ExtractedEdge, GO_IMPORT, GO_PACKAGE, PACKAGE_ELEMENT, PACKAGE_NAME, PACKAGE_OPERAND,
    PACKAGE_UNPROVEN, TYPE_USE, labels,
};
use code_graph_extract::go::builtins::BUILTINS;
use code_graph_extract::go::exported_name;

use crate::posix;
use crate::resolver::{Candidate, FIELD_EDGES, Pending, VALUE_REFERENCE};

/// How the name of a Go file ends, and that of a package's test file.
const GO_FILE: &str = ".go";
const TEST_FILE: &str = "_test.go";
/// The file that makes its folder the root of a module.
pub const MODULE_FILE: &str = "go.mod";
/// The clause of a program, a package only its own tests import.
const PROGRAM: &str = "main";
/// The import path of cgo, which makes its file one only some builds hold.
const CGO: &str = "C";
/// The systems and architectures a file's name may end in to be built for that one alone: go/build's
/// `KnownOS` and `KnownArch` (internal/syslist).
const SYSTEMS: [&str; 18] = [
    "aix",
    "android",
    "darwin",
    "dragonfly",
    "freebsd",
    "hurd",
    "illumos",
    "ios",
    "js",
    "linux",
    "nacl",
    "netbsd",
    "openbsd",
    "plan9",
    "solaris",
    "wasip1",
    "windows",
    "zos",
];
const ARCHITECTURES: [&str; 24] = [
    "386",
    "amd64",
    "amd64p32",
    "arm",
    "armbe",
    "arm64",
    "arm64be",
    "loong64",
    "mips",
    "mipsle",
    "mips64",
    "mips64le",
    "mips64p32",
    "mips64p32le",
    "ppc",
    "ppc64",
    "ppc64le",
    "riscv",
    "riscv64",
    "s390",
    "s390x",
    "sparc",
    "sparc64",
    "wasm",
];

/// Whether a file is Go.
pub fn is_go(path: &str) -> bool {
    path.ends_with(GO_FILE)
}

/// Whether an edge is one this module alone answers.
pub fn is_go_package_edge(edge: &ExtractedEdge) -> bool {
    [GO_PACKAGE, GO_IMPORT].contains(&edge.kind.as_str())
        || matches!(
            edge.bound.as_deref(),
            Some(PACKAGE_NAME | PACKAGE_OPERAND | PACKAGE_ELEMENT | PACKAGE_UNPROVEN)
        )
}

/// Whether an edge is a read or a use of a type that Go's type checker is asked about too: its answer
/// stands before this module's, which has none for a name declared once per build constraint.
pub fn is_go_checked(edge: &ExtractedEdge) -> bool {
    [VALUE_REFERENCE, TYPE_USE].contains(&edge.kind.as_str()) && is_go_package_edge(edge)
}

/// The module path a go.mod's `module` directive states, on one line or in parentheses.
fn module_path(text: &str) -> Option<String> {
    let mut lines = text
        .lines()
        .map(|line| line.split("//").next().unwrap_or("").trim())
        .filter(|line| !line.is_empty());
    let stated = lines.find_map(|line| {
        line.strip_prefix("module")
            .filter(|rest| rest.starts_with([' ', '\t', '(', '"', '`']))
    })?;
    let stated = match stated.trim() {
        "(" => lines.next()?,
        one => one,
    };
    let path = stated.trim_matches(['"', '`']);
    (!path.is_empty() && !path.contains(char::is_whitespace)).then(|| path.to_string())
}

/// Whether a file's name makes it one of some systems or architectures alone, as `x_linux.go` and
/// `x_windows_arm64.go` (go/build, `goodOSArchFile`).
fn named_for_a_system(path: &str) -> bool {
    let base = posix::basename(path);
    let stem = base.split('.').next().unwrap_or("");
    // What precedes the first `_` is no constraint: `linux.go` is built everywhere.
    let mut parts = stem.split('_').skip(1).collect::<Vec<_>>();
    if parts.last() == Some(&"test") {
        parts.pop();
    }
    parts
        .last()
        .is_some_and(|last| SYSTEMS.contains(last) || ARCHITECTURES.contains(last))
}

/// Whether the go command leaves a file out of every package by its name.
fn is_ignored(path: &str) -> bool {
    posix::basename(path).starts_with(['_', '.'])
}

fn is_test(path: &str) -> bool {
    path.ends_with(TEST_FILE)
}

/// Whether code in `reader` is built with `path`, a file of the package it names something of: a
/// test file is part of its package only in the tests of its own folder.
fn is_seen(reader: &str, path: &str) -> bool {
    !is_test(path) || is_test(reader) && posix::dirname(reader) == posix::dirname(path)
}

/// One import of a file: its path, and the name it is given there.
struct Import {
    path: String,
    alias: Option<String>,
}

/// The name an import binds in its file.
enum Bound {
    To(String),
    /// The package is not of the repo's module, and its clause is not read.
    NotKnown,
}

#[derive(Default)]
struct File {
    clause: String,
    /// Whether only some builds hold it.
    constrained: bool,
    imports: Vec<Import>,
}

/// A name a file declares at package level.
struct Declaration {
    id: u64,
    name: String,
    path: String,
    kind: String,
}

#[derive(Default)]
struct Folder {
    files: Vec<String>,
    declared: HashMap<String, Vec<Declaration>>,
    /// Its Go files the graph does not read, which may declare any name.
    unread: Vec<String>,
    /// The fields and the methods of its types, by their qualified name, `T.x`.
    members: HashMap<String, Vec<Member>>,
}

/// A field, with the type that holds it, or a method.
struct Member {
    field_of: Option<(u64, u64)>,
}

/// The Go packages of one commit.
#[derive(Default)]
pub struct GoPackages {
    files: HashMap<String, File>,
    folders: HashMap<String, Folder>,
    /// The module path of each folder that holds a go.mod; None when its text states none.
    modules: HashMap<String, Option<String>>,
    /// The types each type promotes the fields of, as its file names them (`Candidate::bases`).
    embedded: HashMap<u64, Vec<String>>,
}

impl GoPackages {
    /// `configs` holds the text of each go.mod read, among other settings files, and `tree_files`
    /// every path of the commit, those the graph leaves out included.
    pub fn new(
        candidates: &[Candidate],
        pending: &[Pending],
        module_files: &HashMap<String, String>,
        tree_files: &HashSet<String>,
    ) -> Self {
        let mut packages = Self::default();
        for Pending { from, edge } in pending {
            if edge.kind == GO_PACKAGE {
                let file = packages.files.entry(from.clone()).or_default();
                file.clause = edge.dst_name.clone();
                file.constrained |= edge.hint.is_some() || named_for_a_system(from);
                if !is_ignored(from) {
                    let folder = packages.folders.entry(posix::dirname(from)).or_default();
                    folder.files.push(from.clone());
                }
            } else if edge.kind == GO_IMPORT {
                let file = packages.files.entry(from.clone()).or_default();
                file.constrained |= edge.dst_name == CGO;
                file.imports.push(Import {
                    path: edge.dst_name.clone(),
                    alias: edge.local.clone(),
                });
            }
        }
        if packages.files.is_empty() {
            return packages;
        }
        for c in candidates {
            if [labels::FIELD, labels::METHOD].contains(&c.kind.as_str())
                && !is_ignored(&c.path)
                && packages.files.contains_key(&c.path)
            {
                let folder = packages.folders.entry(posix::dirname(&c.path)).or_default();
                let is_field = c.kind == labels::FIELD;
                let members = folder.members.entry(c.qualified_name.clone()).or_default();
                members.push(Member {
                    field_of: c.parent.filter(|_| is_field).map(|holder| (c.id, holder)),
                });
            }
            let of_package = [labels::TYPE, labels::FUNCTION, labels::GLOBAL_VARIABLE]
                .contains(&c.kind.as_str());
            // A type declared in a function is seen only there.
            if !of_package
                || c.reach.is_some()
                || is_ignored(&c.path)
                || !packages.files.contains_key(&c.path)
            {
                continue;
            }
            if let Some(embedded) = &c.bases {
                packages.embedded.insert(c.id, embedded.clone());
            }
            let folder = packages.folders.entry(posix::dirname(&c.path)).or_default();
            folder
                .declared
                .entry(c.qualified_name.clone())
                .or_default()
                .push(Declaration {
                    id: c.id,
                    name: c.qualified_name.clone(),
                    path: c.path.clone(),
                    kind: c.kind.clone(),
                });
        }
        for path in tree_files {
            if posix::basename(path) == MODULE_FILE {
                let stated = module_files.get(path).and_then(|text| module_path(text));
                packages.modules.insert(posix::dirname(path), stated);
            } else if is_go(path)
                && !is_ignored(path)
                && !packages.files.contains_key(path)
                && let Some(folder) = packages.folders.get_mut(&posix::dirname(path))
            {
                folder.unread.push(path.clone());
            }
        }
        packages
    }

    /// The declaration the read, the call or the use of a type `edge`, written in `from`, names on
    /// proof, or the field an access names of the type its `key` names. A call of a type is a
    /// conversion, which is not answered here.
    pub fn target(&self, from: &str, edge: &ExtractedEdge) -> Option<u64> {
        let bound = edge.bound.as_deref().filter(|b| *b != PACKAGE_UNPROVEN)?;
        if FIELD_EDGES.contains(&edge.kind.as_str()) {
            let of = edge.key.as_ref()?.first()?;
            let holder = self.named(from, edge.hint.as_deref(), of, bound)?;
            return self.field(from, holder, &edge.dst_name);
        }
        let found = self.named(from, edge.hint.as_deref(), &edge.dst_name, bound)?;
        // `f[x]()` calls the generic function `f`, or reads the variable `f` an element of which
        // it calls.
        let named = match found.kind.as_str() {
            labels::TYPE => edge.kind == TYPE_USE,
            _ if edge.kind == TYPE_USE => false,
            labels::GLOBAL_VARIABLE => bound != PACKAGE_ELEMENT || edge.kind == VALUE_REFERENCE,
            labels::FUNCTION => bound != PACKAGE_ELEMENT || edge.kind != VALUE_REFERENCE,
            _ => false,
        };
        named.then_some(found.id)
    }

    /// Whether `x.name`, a read written in `from` that nothing links, may select a method: each read
    /// of a field may, and so may what is written as a name of an imported package where another
    /// file of the package declares `x`, which no import of the file may then be named
    /// ("Declarations and scope").
    pub fn may_select_method(&self, from: &str, edge: &ExtractedEdge) -> bool {
        if edge.kind == FIELD_EDGES[0] {
            return true;
        }
        let qualified = edge.kind == VALUE_REFERENCE
            && matches!(edge.bound.as_deref(), Some(PACKAGE_NAME | PACKAGE_ELEMENT));
        let Some(qualifier) = edge.hint.as_deref().filter(|_| qualified) else {
            return false;
        };
        let (Some(reader), Some(folder)) = (
            self.files.get(from),
            self.folders.get(&posix::dirname(from)),
        ) else {
            return false;
        };
        let declared = folder.declared.get(qualifier).into_iter().flatten();
        declared
            .filter(|d| self.files[&d.path].clause == reader.clause)
            .any(|d| is_seen(from, &d.path))
    }

    /// The field `v.name`, written in `from`, selects where `v` is of the type `holder` ("Selectors"):
    /// the one at the shallowest depth, `holder`'s own or one of a struct embedded in it. None when a
    /// method is as shallow or shallower, when two are as shallow as each other, and when what is there
    /// is not known: a type of another module or a predeclared one may have any exported name, and
    /// nothing more, since a name that is not exported is its own package's alone ("Uniqueness of
    /// identifiers").
    fn field(&self, from: &str, holder: &Declaration, name: &str) -> Option<u64> {
        let exported = exported_name(name) == 1;
        let package = |path: &str| (posix::dirname(path), self.files[path].clause.as_str());
        let own = package(from);
        let mut seen = HashSet::new();
        let mut level = vec![holder];
        while !level.is_empty() {
            let mut found = Vec::new();
            let mut below = Vec::new();
            let mut is_known = true;
            for at in &level {
                let folder = self.folders.get(&posix::dirname(&at.path))?;
                let members = folder.members.get(&format!("{}.{name}", at.name));
                let fields = members.into_iter().flatten().filter_map(|m| m.field_of);
                let fields: Vec<u64> = fields
                    .filter(|(_, holder)| *holder == at.id)
                    .map(|(field, _)| field)
                    .collect();
                if !fields.is_empty() {
                    found.extend(fields);
                    continue;
                }
                // A method of the name is as shallow, and a file not read may declare one.
                if members.is_some() || !folder.unread.is_empty() {
                    return None;
                }
                for written in self.embedded.get(&at.id).into_iter().flatten() {
                    let (qualifier, of) = match written.rsplit_once('.') {
                        Some((qualifier, of)) => (Some(qualifier), of),
                        None => (None, written.as_str()),
                    };
                    match self.named(&at.path, qualifier, of, PACKAGE_NAME) {
                        Some(next) if next.kind != labels::TYPE => is_known = false,
                        Some(next) if exported || package(&next.path) == own => below.push(next),
                        Some(_) => {}
                        None if qualifier.is_some() || BUILTINS.contains(of) => {
                            is_known &= !exported;
                        }
                        None => is_known = false,
                    }
                }
            }
            match found[..] {
                [] => {}
                [one] => return Some(one),
                _ => return None,
            }
            if !is_known {
                return None;
            }
            seen.extend(level.iter().map(|at| at.id));
            below.retain(|next| !seen.contains(&next.id));
            level = below;
        }
        None
    }

    /// The one declaration at package level that `name`, or `qualifier.name`, written in `from` means.
    fn named(
        &self,
        from: &str,
        qualifier: Option<&str>,
        name: &str,
        bound: &str,
    ) -> Option<&Declaration> {
        let reader = self.files.get(from).filter(|_| !is_ignored(from))?;
        Some(match qualifier {
            Some(qualifier) => {
                let mut named = reader
                    .imports
                    .iter()
                    .filter(|i| matches!(self.bound_name(from, i), Bound::To(n) if n == qualifier));
                let (import, None) = (named.next()?, named.next()) else {
                    return None;
                };
                let folder = self.import_folder(from, &import.path)?;
                let clause = self.clause_of(from, &folder)?;
                self.declaration(from, &folder, clause, name)?
            }
            None => {
                let found = self.declaration(from, &posix::dirname(from), &reader.clause, name)?;
                // A package's own name and an import or a predeclared name are told apart by
                // the compiler, which refuses the first beside an import of its name, only
                // in files that are always built together.
                let mut hidden = BUILTINS.contains(name);
                if bound == PACKAGE_OPERAND {
                    for import in &reader.imports {
                        match self.bound_name(from, import) {
                            Bound::To(n) if n == name => return None,
                            Bound::To(_) => {}
                            Bound::NotKnown => hidden = true,
                        }
                    }
                }
                if hidden && (reader.constrained || self.files[&found.path].constrained) {
                    return None;
                }
                found
            }
        })
    }

    /// The one declaration of `name` in the package `clause` of `folder`, as code in `from` sees it.
    fn declaration(
        &self,
        from: &str,
        folder: &str,
        clause: &str,
        name: &str,
    ) -> Option<&Declaration> {
        let folder = self.folders.get(folder)?;
        let mut all = folder
            .declared
            .get(name)?
            .iter()
            .filter(|d| is_seen(from, &d.path) && self.files[&d.path].clause == clause);
        let (one, None) = (all.next()?, all.next()) else {
            return None;
        };
        // Beside a declaration only some builds hold, a file not read may hold the other one.
        let may_be_another = self.files[&one.path].constrained
            && folder.unread.iter().any(|path| is_seen(from, path));
        (!may_be_another).then_some(one)
    }

    /// The name of the package `folder` holds for code in `from` that imports it. A program there is
    /// one beside the package, such as a generator, and only its own tests import it.
    fn clause_of(&self, from: &str, folder: &str) -> Option<&str> {
        let own_test = is_test(from) && posix::dirname(from) == folder;
        let clauses: HashSet<&str> = self
            .folders
            .get(folder)?
            .files
            .iter()
            .filter(|path| !is_test(path))
            .map(|path| self.files[path].clause.as_str())
            .collect();
        let several = clauses.len() > 1;
        let mut packages = clauses
            .into_iter()
            .filter(|clause| *clause != PROGRAM || own_test && !several);
        packages.next().filter(|_| packages.next().is_none())
    }

    fn bound_name(&self, from: &str, import: &Import) -> Bound {
        if let Some(alias) = &import.alias {
            return Bound::To(alias.clone());
        }
        if self.is_of_module(from, &import.path) {
            let clause = self
                .import_folder(from, &import.path)
                .and_then(|folder| self.clause_of(from, &folder).map(str::to_string));
            return clause.map_or(Bound::NotKnown, Bound::To);
        }
        // A path whose first element has no dot is the standard library's, whose packages are named
        // by their path's last element, before the major version of `math/rand/v2`.
        let mut parts = import.path.split('/');
        if parts.next().is_none_or(|first| first.contains('.')) {
            return Bound::NotKnown;
        }
        let is_version = |part: &&str| {
            part.strip_prefix('v')
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        };
        let last = import.path.split('/').rev().find(|part| !is_version(part));
        last.map_or(Bound::NotKnown, |name| Bound::To(name.to_string()))
    }

    /// The root of the module a path is in: the nearest folder above it with a go.mod.
    fn module_root(&self, path: &str) -> Option<String> {
        let mut folder = posix::dirname(path);
        loop {
            if self.modules.contains_key(&folder) {
                return Some(folder);
            }
            if folder == "." {
                return None;
            }
            folder = posix::dirname(&folder);
        }
    }

    /// The module of the file `from`: its root and its path.
    fn module_of(&self, from: &str) -> Option<(String, &str)> {
        let root = self.module_root(from)?;
        let path = self.modules[&root].as_deref()?;
        Some((root, path))
    }

    /// Whether an import path is the module's own or below it.
    fn is_of_module(&self, from: &str, import: &str) -> bool {
        self.module_of(from)
            .is_some_and(|(_, module)| below(module, import).is_some())
    }

    /// The folder an import path written in `from` names, when it is one of the same module.
    fn import_folder(&self, from: &str, import: &str) -> Option<String> {
        let (root, module) = self.module_of(from)?;
        let folder = posix::join(&[root.as_str(), below(module, import)?]);
        let held = self.folders.get(&folder)?.files.first()?;
        (self.module_root(held)? == root).then_some(folder)
    }
}

/// The path of an import inside the module `module`, `` for its root; None when it is not in it.
fn below<'a>(module: &str, import: &'a str) -> Option<&'a str> {
    let rest = import.strip_prefix(module)?;
    if rest.is_empty() {
        return Some(rest);
    }
    rest.strip_prefix('/')
}

#[cfg(test)]
mod tests {
    use super::*;
    use code_graph_extract::go::extract_go;

    const MODULE: (&str, &str) = ("go.mod", "module ex.com/m\n");

    /// Each edge of `kind` of the Go files that names a declaration of another file, as
    /// `its file: name -> file`, sorted. A file whose text is `None` is one the graph does not read.
    fn proven(kind: &str, files: &[(&str, Option<&str>)]) -> Vec<String> {
        let mut candidates: Vec<Candidate> = Vec::new();
        let mut pending: Vec<Pending> = Vec::new();
        for (path, text) in files {
            let Some(text) = text.filter(|_| path.ends_with(GO_FILE)) else {
                continue;
            };
            let extraction = extract_go(path, text).expect("the file parses");
            let first = candidates.len();
            for s in &extraction.symbols {
                candidates.push(Candidate {
                    id: candidates.len() as u64,
                    path: path.to_string(),
                    kind: s.kind.clone(),
                    qualified_name: s.qualified_name.clone(),
                    reach: None,
                    within: None,
                    parent: s.parent.map(|row| (first + row) as u64),
                    line: None,
                    makes_objects: None,
                    bases: s.bases.clone(),
                    fields: None,
                    data: None,
                    getter: None,
                    on_type: None,
                    java: None,
                });
            }
            pending.extend(extraction.edges.into_iter().map(|edge| Pending {
                from: path.to_string(),
                edge,
            }));
        }
        let modules = files
            .iter()
            .filter(|(path, _)| posix::basename(path) == MODULE_FILE)
            .filter_map(|(path, text)| Some((path.to_string(), text.as_ref()?.to_string())))
            .collect();
        let tree = files.iter().map(|(path, _)| path.to_string()).collect();
        let packages = GoPackages::new(&candidates, &pending, &modules, &tree);
        let mut out: Vec<String> = pending
            .iter()
            .filter(|p| p.edge.kind == kind && is_go_package_edge(&p.edge))
            .filter_map(|p| {
                let to = &candidates[packages.target(&p.from, &p.edge)? as usize];
                if to.kind == labels::FIELD {
                    return Some(format!("{} -> {}", p.edge.dst_name, to.qualified_name));
                }
                Some(format!("{}: {} -> {}", p.from, p.edge.dst_name, to.path))
            })
            .collect();
        out.sort();
        out
    }

    /// The value reads of the files.
    fn reads_of(files: &[(&str, Option<&str>)]) -> Vec<String> {
        proven(VALUE_REFERENCE, files)
    }

    /// Files that all are read, beside a go.mod at the top.
    fn in_module<'a>(files: &[(&'a str, &'a str)]) -> Vec<(&'a str, Option<&'a str>)> {
        let mut all = vec![(MODULE.0, Some(MODULE.1))];
        all.extend(files.iter().map(|(path, text)| (*path, Some(*text))));
        all
    }

    fn reads(files: &[(&str, &str)]) -> Vec<String> {
        reads_of(&in_module(files))
    }

    fn calls(files: &[(&str, &str)]) -> Vec<String> {
        proven("calls", &in_module(files))
    }

    #[test]
    fn a_name_another_file_of_the_package_declares() {
        assert_eq!(
            reads(&[
                (
                    "p/a.go",
                    "package p\nconst Rate = 3\nfunc helper() {}\ntype T int\nvar cfg struct{ N int }\nvar hooks []func()\nfunc gen[X any]() {}"
                ),
                (
                    "p/b.go",
                    "package p\nfunc F() { apply(helper); _ = Rate; _ = T.String; _ = cfg.N; hooks[0](); gen[int]() }"
                ),
                ("q/c.go", "package q\nfunc G() { _ = Rate }"),
            ]),
            [
                "p/b.go: Rate -> p/a.go",
                "p/b.go: cfg -> p/a.go",
                "p/b.go: helper -> p/a.go",
                "p/b.go: hooks -> p/a.go",
            ]
        );
    }

    /// The fields of `T` that `t.X` and `t.y` in a method of it read, beside other files.
    fn fields_of(shape: &str, others: &[(&str, &str)]) -> Vec<String> {
        let own = format!("package p\nimport \"ex.com/m/q\"\nvar _ q.Q\ntype T {shape}");
        let reads = "package p\nfunc (t *T) F() { _ = t.X; _ = (*t).y }";
        let mut files = vec![("p/a.go", own.as_str()), ("p/b.go", reads)];
        files.extend_from_slice(others);
        proven(FIELD_EDGES[0], &in_module(&files))
    }

    #[test]
    fn a_field_a_type_has_or_an_embedded_struct_promotes() {
        let q = ("q/q.go", "package q\ntype Q struct { X, y int }");
        let e = (
            "p/e.go",
            "package p\ntype E struct { X, y int }\ntype D struct { E }",
        );
        for (shape, others, expected) in [
            ("struct { X, y int }", vec![], vec!["X -> T.X", "y -> T.y"]),
            ("struct { X int; E }", vec![e], vec!["X -> T.X", "y -> E.y"]),
            ("struct { *D }", vec![e], vec!["X -> E.X", "y -> E.y"]),
            // A name that is not exported is its own package's.
            ("struct { q.Q }", vec![q], vec!["X -> Q.X"]),
            (
                "struct { q.Q; D }",
                vec![q, e],
                vec!["X -> Q.X", "y -> E.y"],
            ),
            // What another module's type has is not known.
            ("struct { q.Far; E }", vec![q, e], vec!["y -> E.y"]),
            ("struct { error; E }", vec![e], vec!["y -> E.y"]),
            ("struct { X int; q.Far }", vec![q], vec!["X -> T.X"]),
            // Two as shallow as each other, one embedded twice, and a type that is another.
            ("struct { q.Q; E }", vec![q, e], vec!["y -> E.y"]),
            ("E", vec![e], vec![]),
            ("struct { Missing }", vec![], vec![]),
        ] {
            assert_eq!(fields_of(shape, &others), expected, "{shape}");
        }
    }

    #[test]
    fn a_method_of_the_name_stops_the_lookup_of_a_field() {
        let e = (
            "p/e.go",
            "package p\ntype E struct { X int }\ntype M struct { E }\nfunc (M) X() {}",
        );
        assert_eq!(fields_of("struct { M }", &[e]), [] as [&str; 0]);
    }

    const RATE: &str = "package p\nconst Rate = 3\nconst rate = 4\nfunc Open() {}\ntype T int\n";

    /// The reads of `text` in b.go beside the package `p` that `RATE` declares.
    fn reads_beside(text: &str) -> Vec<String> {
        reads(&[("p/a.go", RATE), ("b/b.go", text)])
    }

    #[test]
    fn an_exported_name_of_an_imported_package() {
        for (import, on) in [
            ("import \"ex.com/m/p\"", "p"),
            ("import q \"ex.com/m/p\"", "q"),
            ("import (\n\"fmt\"\nq `ex.com/m/p`\n)", "q"),
        ] {
            let text = format!(
                "package b\n{import}\nfunc F() any {{ {on}.Open(); _ = {on}.Rate; return {on}.Open }}"
            );
            assert_eq!(
                reads_beside(&text),
                ["b/b.go: Open -> p/a.go", "b/b.go: Rate -> p/a.go"],
                "{import}"
            );
        }
        for text in [
            "import \"ex.com/m/p\"\nfunc F() { _ = p.rate }",
            "import \"ex.com/m/p\"\nfunc F() { _ = p.T(1); p.Open() }",
            "import \"ex.com/m/p\"\nfunc F() { _ = p.T.String }",
            "import \"ex.com/m/p\"\nfunc F(p struct{ Rate int }) { _ = p.Rate }",
            "import \"ex.com/m/p\"\nfunc F() { p := g(); _ = p.Rate }",
            "import q \"ex.com/m/p\"\nfunc F() { _ = p.Rate }",
            "import _ \"ex.com/m/p\"\nfunc F() { _ = p.Rate }",
            "import . \"ex.com/m/p\"\nfunc F() { _ = Rate }",
            "import \"ex.com/other/p\"\nfunc F() { _ = p.Rate }",
            "import \"ex.com/mm/p\"\nfunc F() { _ = p.Rate }",
        ] {
            assert!(
                reads_beside(&format!("package b\n{text}")).is_empty(),
                "{text}"
            );
        }
    }

    #[test]
    fn a_package_is_named_by_its_clause_and_not_its_folder() {
        let use_of =
            |on: &str| format!("package b\nimport \"ex.com/m/go-p\"\nfunc F() {{ _ = {on}.Rate }}");
        let files = |on| {
            [
                ("go-p/a.go", RATE.to_string()),
                (
                    "go-p/gen.go",
                    "//go:build ignore\n\npackage main\nconst Rate = 1\n".to_string(),
                ),
                ("b/b.go", use_of(on)),
            ]
        };
        let ask = |on| {
            reads(
                &files(on)
                    .each_ref()
                    .map(|(path, text)| (*path, text.as_str())),
            )
        };
        assert_eq!(ask("p"), ["b/b.go: Rate -> go-p/a.go"]);
        assert!(ask("main").is_empty());
        // Two packages in one folder name neither.
        assert!(
            reads(&[
                ("go-p/a.go", RATE),
                ("go-p/c.go", "package other"),
                ("b/b.go", &use_of("p"))
            ])
            .is_empty()
        );
    }

    #[test]
    fn a_module_ends_where_another_begins() {
        let reader =
            |import: &str| format!("package b\nimport \"{import}\"\nfunc F() {{ _ = p.Rate }}");
        let own = reader("ex.com/m/sub/p");
        let nested = (
            "sub/go.mod",
            Some("// the nested one\nmodule (\n\t\"ex.com/n\" // here\n)\n"),
        );
        let rate = ("sub/p/a.go", Some(RATE));
        let top = (MODULE.0, Some(MODULE.1));
        assert_eq!(
            reads_of(&[top, rate, ("b/b.go", Some(&own))]),
            ["b/b.go: Rate -> sub/p/a.go"]
        );
        for file in ["b/b.go", "sub/b/b.go"] {
            assert!(
                reads_of(&[top, nested, rate, (file, Some(&own))]).is_empty(),
                "{file}"
            );
        }
        let in_nested = reader("ex.com/n/p");
        assert_eq!(
            reads_of(&[top, nested, rate, ("sub/b/b.go", Some(&in_nested))]),
            ["sub/b/b.go: Rate -> sub/p/a.go"]
        );
        // One module of the repo reads another only through a `replace` or a go.work, not read.
        assert!(reads_of(&[top, nested, rate, ("b/b.go", Some(&in_nested))]).is_empty());
        // A go.mod the graph could not read still ends the module above it, and names none.
        for import in [&own, &in_nested] {
            assert!(
                reads_of(&[
                    top,
                    ("sub/go.mod", None),
                    rate,
                    ("sub/b/b.go", Some(import))
                ])
                .is_empty()
            );
        }
        assert!(reads_of(&[rate, ("b/b.go", Some(&own))]).is_empty());
    }

    #[test]
    fn a_test_file_is_seen_by_its_own_folder_s_tests_alone() {
        let used = "\nfunc F() { _ = Fake }";
        let fake = ("p/a_test.go", "package p\nvar Fake = 1");
        let of = |path, text: &str| reads(&[("p/a.go", RATE), fake, (path, text)]);
        assert!(of("p/b.go", &format!("package p{used}")).is_empty());
        assert_eq!(
            of("p/b_test.go", &format!("package p{used}")),
            ["p/b_test.go: Fake -> p/a_test.go"]
        );
        // The external test package is another one, and sees the package by an import.
        assert!(of("p/b_test.go", &format!("package p_test{used}")).is_empty());
        let import = "import \"ex.com/m/p\"\nfunc F() { _, _ = p.Fake, p.Rate }";
        assert_eq!(
            of("p/b_test.go", &format!("package p_test\n{import}")),
            [
                "p/b_test.go: Fake -> p/a_test.go",
                "p/b_test.go: Rate -> p/a.go"
            ]
        );
        assert_eq!(
            of("q/b_test.go", &format!("package q\n{import}")),
            ["q/b_test.go: Rate -> p/a.go"]
        );
    }

    #[test]
    fn a_name_two_files_may_declare_names_neither() {
        let reader = ("p/b.go", "package p\nfunc F() { _ = Rate }");
        let importer = (
            "b/b.go",
            "package b\nimport \"ex.com/m/p\"\nfunc F() { _ = p.Rate }",
        );
        for other in ["const Rate = 5", "type Rate int", "func Rate() {}"] {
            let other = format!("package p\n{other}");
            assert!(
                reads(&[
                    ("p/a_linux.go", RATE),
                    ("p/a_windows.go", &other),
                    reader,
                    importer
                ])
                .is_empty()
            );
        }
        // A file the go command leaves out by its name declares nothing.
        assert_eq!(
            reads(&[("p/a.go", RATE), ("p/_old.go", RATE), reader]),
            ["p/b.go: Rate -> p/a.go"]
        );
    }

    #[test]
    fn a_file_not_read_may_declare_what_a_constrained_one_does() {
        let reader = ("p/b.go", Some("package p\nfunc F() { _ = Rate }"));
        let with = |declaring, unread| {
            reads_of(&[(declaring, Some(RATE)), (unread, None), reader]).is_empty()
        };
        assert!(with("p/a_linux.go", "p/big.go"));
        assert!(!with("p/a_linux.go", "p/big_test.go"));
        assert!(!with("p/a_linux.go", "q/big.go"));
        assert!(!with("p/a.go", "p/big.go"));
        // The file's own system is what follows an `_`, and its comment counts as its name does.
        assert!(!with("p/linux.go", "p/big.go"));
        let tagged = format!("//go:build linux\n\n{RATE}");
        assert!(reads_of(&[("p/a.go", Some(&tagged)), ("p/big.go", None), reader]).is_empty());
    }

    #[test]
    fn a_name_an_import_or_the_language_may_give_is_the_package_s_only_when_built_together() {
        let config = "package p\nvar yaml struct{ N int }\nfunc max() {}";
        let reader = "package p\nimport \"ex.org/go-yaml\"\nfunc F() { _ = yaml.N; g(max) }";
        assert_eq!(
            reads(&[("p/a.go", config), ("p/b.go", reader)]),
            ["p/b.go: max -> p/a.go", "p/b.go: yaml -> p/a.go"]
        );
        let ignored = format!("//go:build ignore\n\n{reader}");
        assert!(reads(&[("p/a.go", config), ("p/b.go", &ignored)]).is_empty());
        assert!(reads(&[("p/a_linux.go", config), ("p/b.go", reader)]).is_empty());
        // An import whose name is known hides that name, and no other.
        for import in ["\"yaml\"", "\"text/yaml/v2\"", "yaml \"ex.org/x\""] {
            let hidden = format!("package p\nimport {import}\nfunc F() {{ _ = yaml.N }}");
            assert!(
                reads(&[("p/a.go", config), ("p/b.go", &hidden)]).is_empty(),
                "{import}"
            );
        }
    }

    #[test]
    fn a_dot_import_may_give_any_exported_name_and_no_other() {
        assert_eq!(
            reads(&[
                ("p/a.go", RATE),
                (
                    "p/b.go",
                    "package p\nimport . \"ex.org/x\"\nfunc F() { _, _ = Rate, rate }"
                )
            ]),
            ["p/b.go: rate -> p/a.go"]
        );
    }

    const FUNCTIONS: &str = "package p\nfunc helper() {}\nfunc Open() {}\nfunc low() {}\nfunc Gen[X any](x X) {}\nvar Hook = func() {}\nvar Run func()\nvar Hooks []func()\ntype T int\ntype P[X any] struct{}\nfunc (t T) Name() {}\n";

    #[test]
    fn a_call_of_a_function_another_file_of_the_package_declares() {
        let calls_in = |body: &str| {
            let text = format!("package p\n{body}\n");
            calls(&[("p/a.go", FUNCTIONS), ("p/b.go", &text)])
        };
        assert_eq!(
            calls_in(
                "func F() { helper(); (Open)(); Gen(1); Gen[int](2); Hook(); Run() }\nvar v = low()"
            ),
            [
                "p/b.go: Gen -> p/a.go",
                "p/b.go: Gen -> p/a.go",
                "p/b.go: Hook -> p/a.go",
                "p/b.go: Open -> p/a.go",
                "p/b.go: Run -> p/a.go",
                "p/b.go: helper -> p/a.go",
                "p/b.go: low -> p/a.go",
            ]
        );
        for none in [
            // Shadowed, by each place a declaration binds a name.
            "func F(helper func()) { helper() }",
            "func F() { helper := g; helper() }",
            "func F() { if helper := g; true { helper() } }",
            "func F[Open any](x int) { _ = Open(x) }",
            // A conversion, an element, a method and a call through a value.
            "func F(x int) { _ = T(x); _ = P[int](y); _ = (T)(x) }",
            "func F() { Hooks[0]() }",
            "func F(t T) { t.Name(); t.Open(); Run.Open(); g().Open() }",
            // An import that may give the name, and a declaration that cannot be read whole.
            "import . \"ex.org/x\"\nfunc F() { Open() }",
            "func F() { helper() ] ) }",
        ] {
            assert!(calls_in(none).is_empty(), "{none}: {:?}", calls_in(none));
        }
        // Another package, in its folder or not.
        let text = "func F() { helper(); Open() }";
        for (path, clause) in [
            ("q/b.go", "p"),
            ("p/b_test.go", "p_test"),
            ("p/b.go", "main"),
        ] {
            let text = format!("package {clause}\n{text}");
            assert!(
                calls(&[("p/a.go", FUNCTIONS), (path, &text)]).is_empty(),
                "{path} {clause}"
            );
        }
    }

    #[test]
    fn a_call_of_an_exported_function_of_an_imported_package() {
        let calls_in = |text: &str| {
            let text = format!("package b\n{text}\n");
            calls(&[("p/a.go", FUNCTIONS), ("b/b.go", &text)])
        };
        for (import, on) in [("import", "p"), ("import q", "q")] {
            assert_eq!(
                calls_in(&format!(
                    "{import} \"ex.com/m/p\"\nfunc F() {{ {on}.Open(); {on}.Gen[int](1); {on}.Hook() }}"
                )),
                [
                    "b/b.go: Gen -> p/a.go",
                    "b/b.go: Hook -> p/a.go",
                    "b/b.go: Open -> p/a.go",
                ],
                "{import}"
            );
        }
        for none in [
            "import \"ex.com/m/p\"\nfunc F() { p.low(); _ = p.T(1); _ = p.P[int](x); p.Hooks[0](); p.T.Name(1) }",
            "import \"ex.com/m/p\"\nfunc F(p T) { p.Open() }",
            "import \"ex.com/m/p\"\nfunc F() { p := g(); p.Open() }",
            "import q \"ex.com/m/p\"\nfunc F() { p.Open() }",
            "import . \"ex.com/m/p\"\nfunc F() { Open() }",
            "import \"ex.com/other/p\"\nfunc F() { p.Open() }",
            "func F() { p.Open() }",
        ] {
            assert!(calls_in(none).is_empty(), "{none}: {:?}", calls_in(none));
        }
    }

    #[test]
    fn a_call_of_a_function_two_files_may_declare_names_neither() {
        let own = ("p/b.go", "package p\nfunc F() { Open() }");
        let importer = (
            "b/b.go",
            "package b\nimport \"ex.com/m/p\"\nfunc F() { p.Open() }",
        );
        let open = "package p\nfunc Open() {}";
        for (first, second) in [("p/a_linux.go", "p/a_windows.go"), ("p/a.go", "p/c.go")] {
            assert!(calls(&[(first, open), (second, open), own, importer]).is_empty());
        }
        // One only tests hold is no product code's, and one some builds hold may have another
        // beside it in a file that is not read.
        assert!(calls(&[("p/a_test.go", open), own, importer]).is_empty());
        let files = |declaring| {
            let mut files = in_module(&[(declaring, open), own, importer]);
            files.push(("p/big.go", None));
            proven("calls", &files)
        };
        assert!(files("p/a_linux.go").is_empty());
        assert_eq!(
            files("p/a.go"),
            ["b/b.go: Open -> p/a.go", "p/b.go: Open -> p/a.go"]
        );
    }

    #[test]
    fn a_call_of_a_predeclared_name_is_the_package_s_only_when_built_together() {
        let max = "package p\nfunc max() {}";
        let caller = "package p\nfunc F() { max(); len(x) }";
        assert_eq!(
            calls(&[("p/a.go", max), ("p/b.go", caller)]),
            ["p/b.go: max -> p/a.go"]
        );
        assert!(calls(&[("p/a_linux.go", max), ("p/b.go", caller)]).is_empty());
        assert!(calls(&[("p/a.go", max), ("p/b_linux.go", caller)]).is_empty());
    }

    #[test]
    fn a_module_path_is_read_as_go_mod_writes_it() {
        let read = |text| module_path(text);
        assert_eq!(
            read("module ex.com/m // c\ngo 1.22\n").as_deref(),
            Some("ex.com/m")
        );
        assert_eq!(
            read("// module no\r\nmodule\t\"ex.com/m\"\r\n").as_deref(),
            Some("ex.com/m")
        );
        assert_eq!(read("module (\n ex.com/m\n)").as_deref(), Some("ex.com/m"));
        assert_eq!(read("modules ex.com/m\ngo 1.22"), None);
        assert_eq!(read(""), None);
    }
}
