//! Resolves a reference to its definition only on proof: the same file, a
//! resolved import, an explicit path, a declared receiver type, or the one definition of a script.
//! A bare name that matches a symbol elsewhere is never proof, so such a reference stays
//! unresolved rather than risk a wrong edge.
use std::cell::{OnceCell, RefCell};
use std::collections::{HashMap, HashSet};

use code_graph_extract::contract::{
    BY_GLOB, ExternalLookup, ExtractedEdge, ExtractedExport, GO_IMPORT, GO_PACKAGE, IMPLEMENTS,
    JavaFacts, JavaUse, LOADED, LOADED_VARIABLE, Meaning, ON_TYPE, RE_EXPORT, READS_FILE, RUNS,
    TYPE_USE, TYPE_USE_OF_VALUE, UNKNOWN_PATH, WHOLE_EXPORT, WHOLE_MODULE, WHOLE_READ, labels,
};
use code_graph_extract::rust::statement_macros::RESTS_ON_STANDARD;
use code_graph_extract::settings::keys::setting_name;
use serde::{Deserialize, Serialize};

use crate::builtins;
use crate::follow::{self, Answer, CYCLE_STEPS_MAX, NotKnown, Step};
use crate::go_packages::{GoPackages, is_go, is_go_package_edge};
use crate::import_config::{ImportConfig, ImportTarget, file_candidates};
use crate::posix;
use crate::rust_modules::{ModuleTree, RUST_FILE};

mod c_fields;
mod c_types;
mod java;
mod python_types;

/// The edges that read or write a field of a class (`FIELD_EDGES`).
pub const FIELD_EDGES: [&str; 2] = ["reads_field", "writes_field"];
/// Edges that name something no node of the graph is: they are never resolved (`NAME_ONLY_EDGES`).
pub const NAME_ONLY_EDGES: [&str; 1] = ["covers"];
/// A name read as a value, not called: an argument, a loop's iterable, an element access's object
/// (`references`). It ends at the variable, the function or the class it names.
pub const VALUE_REFERENCE: &str = "references";
/// Edges kept only on proof (`PROOF_ONLY_EDGES`): one the resolver cannot tie to a node is neither
/// stored nor counted as unresolved, but for an `IMPLEMENTS` edge and a run of an unknown script, which
/// are stored with no end.
pub const PROOF_ONLY_EDGES: [&str; 10] = [
    "reads_config",
    FIELD_EDGES[0],
    FIELD_EDGES[1],
    VALUE_REFERENCE,
    READS_FILE,
    TYPE_USE,
    RE_EXPORT,
    IMPLEMENTS,
    GO_PACKAGE,
    GO_IMPORT,
];

/// Whether an edge is kept only on proof: one of `PROOF_ONLY_EDGES`, a run of a script by its path,
/// or a base class written through a Python module's name, `class A(conf.Shop)`.
pub fn proof_only(edge: &ExtractedEdge) -> bool {
    PROOF_ONLY_EDGES.contains(&edge.kind.as_str())
        || edge.kind == RUNS && edge.hint.is_some()
        || is_module_base(edge)
}

/// Whether an edge written in `from` reads a member as a value, `x.f` with no call in TypeScript or
/// JavaScript and `x::f` in Java: it is proven as a call of that member written there is, by either
/// strategy.
pub fn reads_member(from: &str, edge: &ExtractedEdge) -> bool {
    edge.kind == VALUE_REFERENCE
        && (builtins::is_script(from) || from.ends_with(JAVA_FILE))
        && edge.hint.is_some()
        && match edge.bound.as_deref() {
            None | Some("self" | "value") => true,
            Some(LOADED) => edge.local.is_none(),
            Some(_) => false,
        }
}

/// Whether an edge is a class's base named through what may be a module: no other `instantiates`
/// edge that is no call has a key.
fn is_module_base(edge: &ExtractedEdge) -> bool {
    edge.kind == "instantiates" && edge.call != Some(1) && edge.key.is_some()
}

/// How the name of a Java file ends.
const JAVA_FILE: &str = ".java";
/// How the name of a file Python imports ends.
const PYTHON_FILE: &str = ".py";

/// Whether a symbol has one edge to the field it reads, at its first read, and not one for each line
/// that reads it: a constant of Java.
pub fn reads_field_once(kind: &str, field: Option<&JavaFacts>) -> bool {
    kind == FIELD_EDGES[0] && field.is_some_and(|facts| facts.through_type == Some(1))
}

/// The hint of the edge an import has to the definition a re-exporting file leads it to, beside its
/// edge to the file its statement names, whose hint is the specifier as written. No package name or
/// relative path is spelled so.
pub const RE_EXPORTED_IMPORT: &str = "<re-exported>";

/// A symbol an edge may end at (`Candidate`); `id` is the caller's own index for it. `reach` marks
/// a function nested in another (`nested`), or one bound as an object's key or an assignment's
/// target (`member`); `within` is a nested symbol's parent's lines.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Candidate {
    pub id: u64,
    pub path: String,
    pub kind: String,
    pub qualified_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reach: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub within: Option<[u32; 2]>,
    /// The `id` of the symbol that holds it, when one does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<u64>,
    /// The line it starts on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    /// 1 on a type its language calls a class.
    #[serde(
        default,
        rename = "makesObjects",
        skip_serializing_if = "Option::is_none"
    )]
    pub makes_objects: Option<u32>,
    /// A class's bases as its file names them; '' for one no lookup follows. In Python, a dotted
    /// one (`conf.Shop`) starts with a name the file binds once, by an import.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bases: Option<Vec<String>>,
    /// The names a class binds to anything but a method.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fields: Option<Vec<String>>,
    /// The members a TypeScript or JavaScript type declares that hold no function; in Python, the
    /// names of a class, none of them in `fields`, whose read, with no call, gives no plain method:
    /// an accessor, or a name a method binds on `self` or `cls`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Vec<String>>,
    /// 1 on the getter of an accessor that has a setter too; in Python, on the getter a read of its
    /// name on an object of its class runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub getter: Option<u32>,
    /// 1 on a TypeScript or JavaScript field of the type itself and not of its objects.
    #[serde(default, rename = "onType", skip_serializing_if = "Option::is_none")]
    pub on_type: Option<u32>,
    /// What a name written in another Java file asks of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub java: Option<Box<JavaFacts>>,
}

impl Candidate {
    /// A type its language calls a class: a construction names it, and its parents are looked in.
    fn is_class(&self) -> bool {
        self.kind == labels::TYPE && self.makes_objects == Some(1)
    }

    /// A function, a method or a class: what a call may name.
    fn callable(&self) -> bool {
        self.kind == labels::FUNCTION || self.kind == labels::METHOD || self.is_class()
    }

    /// Whether a reference may name it: a callable always, a global variable only from a call, a
    /// value reference or a JSX element.
    fn namable(&self, call: bool) -> bool {
        self.callable() || (call && self.kind == labels::GLOBAL_VARIABLE)
    }

    fn reach_is(&self, reach: &str) -> bool {
        self.reach.as_deref() == Some(reach)
    }

    /// Whether `line` is within its parent's lines.
    fn holds(&self, line: u32) -> bool {
        self.within
            .is_some_and(|[start, end]| line >= start && line <= end)
    }
}

/// How a reference found its target (`ResolvedTarget.how`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum How {
    /// On a proof that names the definition.
    Exact,
    /// On a receiver's declared type.
    Name,
}

/// Where a reference resolved to, and why (`ResolvedTarget`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct ResolvedTarget {
    pub dst: u64,
    pub how: How,
}

fn exact(dst: Option<u64>) -> Option<ResolvedTarget> {
    dst.map(|dst| ResolvedTarget {
        dst,
        how: How::Exact,
    })
}

/// The state of a call written in a function (`CallState`): resolved to a definition of the repo,
/// external (built-ins and packages), or unresolved.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CallState {
    Resolved,
    External,
    Unresolved,
}

/// A symbol's name as references use it: a method's own name, else its qualified name.
/// A selector's is its class or id without the mark, `card` of `.card`.
pub fn short_name(kind: &str, qualified_name: &str) -> String {
    if kind == labels::SELECTOR {
        return qualified_name
            .strip_prefix(['.', '#'])
            .unwrap_or(qualified_name)
            .to_string();
    }
    if kind == labels::METHOD {
        qualified_name
            .rsplit('.')
            .next()
            .unwrap_or(qualified_name)
            .to_string()
    } else {
        qualified_name.to_string()
    }
}

/// A relative import specifier resolved against the importing file, trying the TS forms of a `.js` specifier.
/// One whose last part is empty, `.` or `..` names a folder, so only the folder's index file.
pub fn resolve_import(
    from_file: &str,
    spec: Option<&str>,
    files: &HashSet<String>,
) -> Option<String> {
    let spec = spec.filter(|s| s.starts_with('.'))?;
    let mut base = posix::join(&[posix::dirname(from_file).as_str(), spec]);
    // Joining drops a last `.` or `..`, which says a folder as a slash does.
    if matches!(posix::basename(spec).as_str(), "." | "..") && !base.ends_with('/') {
        base.push('/');
    }
    file_candidates(&base)
        .into_iter()
        .find(|c| files.contains(c))
}

/// A Python dotted module resolved to `mod.py` or `mod/__init__.py`. Leading dots climb from the
/// importing file's package; an absolute module is tried from the repo root, then `src/`.
pub fn resolve_python_import(
    from_file: &str,
    spec: Option<&str>,
    files: &HashSet<String>,
) -> Option<String> {
    let spec = spec.filter(|s| !s.is_empty())?;
    let module = spec.trim_start_matches('.');
    let dots = spec.len() - module.len();
    let parts: Vec<&str> = module.split('.').filter(|p| !p.is_empty()).collect();
    let mut roots = vec![".".to_string(), "src".to_string()];
    if dots > 0 {
        let mut climb = vec![posix::dirname(from_file)];
        climb.extend(std::iter::repeat_n("..".to_string(), dots - 1));
        let pkg = posix::normalize(&posix::join(&climb));
        if pkg.starts_with("..") {
            return None;
        }
        roots = vec![pkg];
    }
    for root in &roots {
        let mut segments = vec![root.as_str()];
        segments.extend(&parts);
        let base = posix::join(&segments);
        let tries = if parts.is_empty() {
            vec![format!("{base}/__init__.py")]
        } else {
            vec![format!("{base}.py"), format!("{base}/__init__.py")]
        };
        for c in tries {
            let path = posix::normalize(&c);
            if files.contains(&path) {
                return Some(path);
            }
        }
    }
    None
}

/// Where a name a file exports comes from: a declaration, the one symbol of a function written in
/// place, or a whole module (`export * as ns from`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Origin {
    Declared { path: String, name: String },
    Symbol(u64),
    Namespace(String),
}

/// A name asked of a file, by the file's path and the name.
type Asked = (String, String);

/// What a name a file imports is bound to: the file the import names, None when it names none, and the name there.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ImportBinding {
    file: Option<String>,
    name: String,
    /// The module a Python `import` statement binds the name to, as the file writes it.
    module: Option<String>,
}

/// A Python module, as an import written in the file `from` names it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Module {
    from: String,
    spec: String,
}

impl Module {
    fn new(from: &str, spec: &str) -> Self {
        Self {
            from: from.to_string(),
            spec: spec.to_string(),
        }
    }

    /// The module `name` inside this one.
    fn child(&self, name: &str) -> Self {
        Self::new(&self.from, &submodule(&self.spec, name))
    }
}

/// The specifier of the module `name` inside the module `spec`, which may be dots alone.
fn submodule(spec: &str, name: &str) -> String {
    let dot = if spec.ends_with('.') { "" } else { "." };
    format!("{spec}{dot}{name}")
}

/// What a Python module holds under a name.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Held {
    /// A name some file declares at its top level.
    Declared {
        path: String,
        name: String,
    },
    Module(Module),
}

/// Binds `name` among a file's names; one bound to two things is bound by neither on proof.
fn bind(names: &mut HashMap<String, Option<ImportBinding>>, name: String, binding: ImportBinding) {
    let next = match names.get(&name) {
        None => Some(binding),
        Some(Some(known)) if *known == binding => Some(binding),
        Some(_) => None,
    };
    names.insert(name, next);
}

/// What a name a Python module's top binds to more than one thing is in the end: the one function or
/// class of its line on proof, else each thing it may be.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Settled {
    Is(Meaning),
    May(Vec<Meaning>),
}

/// A name of a module: the module's file, and the name.
type NameAt = (String, String);

/// Each file's names that are bound to more than one thing, as `Resolver::settled` holds them.
fn settled_names(
    exports: &HashMap<String, Vec<ExtractedExport>>,
) -> HashMap<String, HashMap<String, Settled>> {
    let mut settled: HashMap<String, HashMap<String, Settled>> = HashMap::new();
    for (path, list) in exports {
        for export in list {
            if let ExtractedExport::Settled { name, line, may } = export {
                let names = settled.entry(path.clone()).or_default();
                let is = match line {
                    Some(line) => Settled::Is(Meaning::Defined { line: *line }),
                    None => Settled::May(may.clone()),
                };
                names.insert(name.clone(), is);
            }
        }
    }
    settled
}

/// Whether a reference is of a name its file takes from a module it loads by a call.
fn is_loaded(edge: &ExtractedEdge) -> bool {
    matches!(edge.bound.as_deref(), Some(LOADED | LOADED_VARIABLE))
}

/// A lookup of a member through a class and its parents: none found, found, or no answer is proof.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Member {
    Absent,
    Found(u64),
    Unproven,
}

impl Member {
    fn id(self) -> Option<u64> {
        match self {
            Self::Found(id) => Some(id),
            _ => None,
        }
    }
}

/// Whether a class binds `name` to anything but a method.
fn binds(cls: &Candidate, name: &str) -> bool {
    cls.fields.iter().flatten().any(|n| n == name)
}

/// Whether a read of `name` on a Python class or its object may give anything but a plain method the
/// class defines.
fn reads_no_method(cls: &Candidate, name: &str) -> bool {
    binds(cls, name) || cls.data.iter().flatten().any(|n| n == name)
}

/// Whether Python rewrites an attribute's name for the class it is written in, as it does `__check`:
/// no other class has it.
fn is_mangled(name: &str) -> bool {
    name.starts_with("__") && !name.ends_with("__")
}

/// The one item of a list, else None: two that share a name prove neither.
fn sole<T: Copy>(list: &[T]) -> Option<T> {
    if list.len() == 1 { Some(list[0]) } else { None }
}

/// Whether a Python file is a package's own, whose folder holds its submodules.
fn is_package_file(path: &str) -> bool {
    posix::basename(path) == "__init__.py"
}

/// One reference as the build hands it to the resolver: the file it is written in and its edge.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Pending {
    pub from: String,
    pub edge: ExtractedEdge,
}

/// The resolver over one commit's candidates, references, import settings and exports.
pub struct Resolver {
    candidates: Vec<Candidate>,
    by_name: HashMap<String, Vec<usize>>,
    by_id: HashMap<u64, usize>,
    modules: HashMap<String, u64>,
    by_base: HashMap<String, Vec<usize>>,
    file_set: HashSet<String>,
    import_map: HashMap<String, HashMap<String, String>>,
    /// Each file's names bound by its own top-level imports, by the name the file uses.
    import_bindings: HashMap<String, HashMap<String, Option<ImportBinding>>>,
    /// The module each name of `import_bindings` a Python file's `from` import binds comes from, as
    /// the file first writes it.
    import_sources: HashMap<String, HashMap<String, String>>,
    /// Each script's names a load inside it takes from a module, by the name the file uses: they hold
    /// only in the code around the load, so only a class the extractor named by one is looked up here.
    loaded_names: HashMap<String, HashMap<String, Option<ImportBinding>>>,
    sourced: HashMap<String, Vec<String>>,
    /// The names each file declares at its top level.
    top_level: HashMap<String, HashSet<String>>,
    /// Each file's names bound by its own top-level imports of a package, not of the repo's code.
    package_names: HashMap<String, HashSet<String>>,
    followed: RefCell<HashMap<Asked, Answer<Origin>>>,
    /// The step limit of `follow::answer`, which a test may lower.
    cycle_steps_max: usize,
    /// Each settings file's keys: the id of each `setting` node by its name.
    settings: HashMap<String, HashMap<String, u64>>,
    packages: RefCell<HashMap<String, bool>>,
    /// The classes each Python class is a parent of, by the parent's id.
    python_below: OnceCell<HashMap<u64, Vec<u64>>>,
    config: ImportConfig,
    go: GoPackages,
    exports: HashMap<String, Vec<ExtractedExport>>,
    /// Each Python file's names its top binds to more than one thing, with what each is in the end
    /// (`ExtractedExport::Settled`).
    settled: HashMap<String, HashMap<String, Settled>>,
    /// What `possible` takes names of `settled` that are not proven to be, while it asks.
    taken: RefCell<HashMap<NameAt, Meaning>>,
    /// The first name not proven that a lookup came to, for `possible`.
    open: RefCell<Option<NameAt>>,
    java_packages: java::JavaPackages,
    java_lookups: java::JavaLookups,
    c_types: c_types::CTypes,
    rust_modules: ModuleTree,
    /// Imports that name the repo's own code and name no file of the commit (`unresolvedImports`).
    pub unresolved_imports: usize,
}

impl Resolver {
    /// `tree_files` is every file path of the commit, those left out by rule included; it moves only
    /// `unresolved_imports` and what a Go, a Java or a Rust name of another file is.
    pub fn new(
        candidates: Vec<Candidate>,
        pending: &[Pending],
        config: ImportConfig,
        exports: HashMap<String, Vec<ExtractedExport>>,
        tree_files: &HashSet<String>,
    ) -> Self {
        let go = GoPackages::new(&candidates, pending, config.go_modules(), tree_files);
        let mut resolver = Self {
            java_lookups: java::JavaLookups::default(),
            java_packages: java::JavaPackages::new(&candidates, tree_files),
            c_types: c_types::CTypes::new(&exports, tree_files),
            candidates,
            by_name: HashMap::new(),
            by_id: HashMap::new(),
            modules: HashMap::new(),
            by_base: HashMap::new(),
            file_set: HashSet::new(),
            import_map: HashMap::new(),
            import_bindings: HashMap::new(),
            import_sources: HashMap::new(),
            loaded_names: HashMap::new(),
            sourced: HashMap::new(),
            top_level: HashMap::new(),
            package_names: HashMap::new(),
            followed: RefCell::new(HashMap::new()),
            cycle_steps_max: CYCLE_STEPS_MAX,
            settings: HashMap::new(),
            packages: RefCell::new(HashMap::new()),
            python_below: OnceCell::new(),
            config,
            rust_modules: ModuleTree::default(),
            go,
            settled: settled_names(&exports),
            taken: RefCell::default(),
            open: RefCell::default(),
            exports,
            unresolved_imports: 0,
        };
        for (index, c) in resolver.candidates.iter().enumerate() {
            resolver.by_id.insert(c.id, index);
            if c.kind == labels::SETTING {
                resolver
                    .settings
                    .entry(c.path.clone())
                    .or_default()
                    .insert(c.qualified_name.clone(), c.id);
            } else if c.kind == labels::FILE {
                resolver.modules.insert(c.path.clone(), c.id);
                resolver.file_set.insert(c.path.clone());
                resolver
                    .by_base
                    .entry(posix::basename(&c.path))
                    .or_default()
                    .push(index);
            } else if c.kind == labels::SELECTOR {
                // No code names a stylesheet's class or id by a reference of its own.
                continue;
            } else {
                resolver
                    .by_name
                    .entry(short_name(&c.kind, &c.qualified_name))
                    .or_default()
                    .push(index);
                // A method or a field is a member of its type, never a name of its file's top level.
                if c.kind != labels::METHOD && c.kind != labels::FIELD && c.reach.is_none() {
                    resolver
                        .top_level
                        .entry(c.path.clone())
                        .or_default()
                        .insert(c.qualified_name.clone());
                }
            }
        }
        let files = resolver.file_set.union(tree_files).cloned();
        let manifests = resolver.config.cargo_manifests();
        resolver.rust_modules = ModuleTree::new(&resolver.exports, files, manifests);
        for Pending { from, edge } in pending {
            if edge.kind == "imports" {
                let ImportTarget {
                    file: target,
                    local,
                } = resolver.import_target(from, edge, None);
                let unknown = edge.hint.as_deref() == Some(UNKNOWN_PATH);
                if unknown
                    || target.is_none()
                        && local
                        && resolver
                            .import_target(from, edge, Some(tree_files))
                            .file
                            .is_none()
                {
                    resolver.unresolved_imports += 1;
                }
                // An import made inside a function holds only there: its calls carry it themselves.
                if edge.bound.is_none() {
                    if let Some(target) = target.as_ref().filter(|t| !t.is_empty()) {
                        resolver
                            .import_map
                            .entry(from.clone())
                            .or_default()
                            .insert(edge.dst_name.clone(), target.clone());
                    }
                    let bound_name = edge.local.clone().unwrap_or_else(|| edge.dst_name.clone());
                    if target.is_none() && !local {
                        resolver
                            .package_names
                            .entry(from.clone())
                            .or_default()
                            .insert(bound_name.clone());
                    }
                    if resolver.is_python(from)
                        && edge.key.is_none()
                        && let Some(source) = &edge.hint
                    {
                        resolver
                            .import_sources
                            .entry(from.clone())
                            .or_default()
                            .entry(bound_name.clone())
                            .or_insert_with(|| source.clone());
                    }
                    // `import a.b` binds `a` to the module `a`, whatever else it loads.
                    let module = edge.key.as_ref().and_then(|key| key.first()).cloned();
                    let (local, binding) = match module {
                        Some(module) => (
                            edge.local.clone().unwrap_or_else(|| module.clone()),
                            ImportBinding {
                                file: resolve_python_import(
                                    from,
                                    Some(&module),
                                    &resolver.file_set,
                                ),
                                name: module.clone(),
                                module: Some(module),
                            },
                        ),
                        None => (
                            bound_name,
                            ImportBinding {
                                file: target,
                                name: edge.dst_name.clone(),
                                module: None,
                            },
                        ),
                    };
                    let names = resolver.import_bindings.entry(from.clone()).or_default();
                    bind(names, local, binding);
                } else if builtins::is_script(from)
                    && let Some(name) = &edge.local
                {
                    let binding = ImportBinding {
                        file: target,
                        name: edge.dst_name.clone(),
                        module: None,
                    };
                    let names = resolver.loaded_names.entry(from.clone()).or_default();
                    bind(names, name.clone(), binding);
                }
            } else if edge.kind == "sources"
                && let Some((_, path)) = resolver.script_target(&edge.dst_name)
            {
                resolver.sourced.entry(from.clone()).or_default().push(path);
            }
        }
        resolver
    }

    /// Whether a file is Python: by its ending, or by its first line or its name.
    fn is_python(&self, file: &str) -> bool {
        file.ends_with(PYTHON_FILE) || self.config.python_files.contains(file)
    }

    fn named(&self, name: &str) -> impl Iterator<Item = &Candidate> {
        self.by_name
            .get(name)
            .into_iter()
            .flatten()
            .map(|&i| &self.candidates[i])
    }

    /// The script a `runs` or `sources` edge names: its repo path, or the one file with that basename.
    fn script_target(&self, name: &str) -> Option<(u64, String)> {
        if name.contains('/')
            && let Some(&id) = self.modules.get(name)
        {
            return Some((id, name.to_string()));
        }
        let cands = self.by_base.get(name)?;
        if cands.len() == 1 {
            let c = &self.candidates[cands[0]];
            Some((c.id, c.path.clone()))
        } else {
            None
        }
    }

    /// The file an `imports` edge names among `files` (the file nodes when None), and whether it
    /// names the repo's own code; in Python, `from pkg import x` names pkg/x.py when pkg defines no x.
    fn import_target(
        &self,
        from: &str,
        edge: &ExtractedEdge,
        files: Option<&HashSet<String>>,
    ) -> ImportTarget {
        let files = files.unwrap_or(&self.file_set);
        let hint = edge.hint.as_deref();
        if !self.is_python(from) {
            let Some(hint) = hint.filter(|h| !h.is_empty()) else {
                return ImportTarget {
                    file: None,
                    local: false,
                };
            };
            if hint.starts_with('.') {
                return ImportTarget {
                    file: resolve_import(from, Some(hint), files),
                    local: true,
                };
            }
            return self.config.resolve(from, hint, files);
        }
        let local = hint.is_some_and(|h| h.starts_with('.'));
        let module = resolve_python_import(from, hint, files);
        if let Some(module) = &module
            && self.declares(module, &edge.dst_name)
        {
            return ImportTarget {
                file: Some(module.clone()),
                local,
            };
        }
        let Some(hint) = hint.filter(|h| !h.is_empty() && *h != edge.dst_name) else {
            return ImportTarget {
                file: module,
                local,
            };
        };
        let submodule = submodule(hint, &edge.dst_name);
        ImportTarget {
            file: resolve_python_import(from, Some(&submodule), files).or(module),
            local,
        }
    }

    /// The repo file a module specifier written in `from` names, or None when it names none.
    pub(crate) fn module_file(&self, from: &str, spec: &str) -> Option<String> {
        if self.is_python(from) {
            return resolve_python_import(from, Some(spec), &self.file_set);
        }
        if from.ends_with(RUST_FILE) {
            return self.rust_modules.module_at(from, spec);
        }
        if spec.starts_with('.') {
            return resolve_import(from, Some(spec), &self.file_set);
        }
        self.config.resolve(from, spec, &self.file_set).file
    }

    fn declares(&self, path: &str, name: &str) -> bool {
        self.top_level
            .get(path)
            .is_some_and(|names| names.contains(name))
    }

    /// Where `name`, as `path` exports it, is declared: the file itself, or the end of its
    /// re-exports, followed step by step. None when a script does not export the name, when a step
    /// cannot be proven, when the chain comes back to a file under a name it had there, or when two
    /// stars give the name from two declarations. A caller leaves its own question not known when this
    /// one is, and takes nothing it would take only because no file gives the name.
    pub(crate) fn origin_of(&self, path: &str, name: &str) -> Answer<Origin> {
        let asked = (path.to_string(), name.to_string());
        let step = |(path, name): &Asked| self.export_step(path, name);
        let mut followed = self.followed.borrow_mut();
        follow::answer(asked, step, &mut followed, self.cycle_steps_max)
    }

    /// What the file `path` says of a name asked of it: where it is declared, or the files, each
    /// with the name there, that it is re-exported from.
    fn export_step(&self, path: &str, name: &str) -> Step<Asked, Origin> {
        let declared = |name: &str| {
            self.declares(path, name).then(|| Origin::Declared {
                path: path.to_string(),
                name: name.to_string(),
            })
        };
        let settled = self.settled(path, name);
        if let Some(Some(Meaning::Imported {
            name: original,
            module,
        })) = &settled
        {
            return match self.module_file(path, module) {
                Some(file) => Step::through((file, original.clone()), None),
                None => Step::end(None),
            };
        }
        // A script gives only what it exports: a name it declares may be private, or exported as
        // another while that name is given to something else.
        if !builtins::is_script(path)
            && let Some(own) = declared(name)
        {
            return Step::end(Some(own));
        }
        if settled.is_some() {
            return Step::end(None);
        }
        let entries: &[ExtractedExport] = self.exports.get(path).map_or(&[], Vec::as_slice);
        // A name the file exports by name wins over every star.
        let mut by_name = entries.iter().filter(|e| match e {
            ExtractedExport::Name { name: n, .. }
            | ExtractedExport::Held { name: n, .. }
            | ExtractedExport::Namespace { name: n, .. } => n == name,
            _ => false,
        });
        if let Some(export) = by_name.next() {
            // The signatures of an overloaded default export each export the one name.
            if by_name.any(|other| other != export) {
                return Step::end(None);
            }
            return match export {
                ExtractedExport::Namespace { source, .. } => {
                    Step::end(self.module_file(path, source).map(Origin::Namespace))
                }
                ExtractedExport::Held {
                    original, source, ..
                } => match self.module_file(path, source) {
                    Some(file) => {
                        Step::through((file, WHOLE_EXPORT.to_string()), declared(original))
                    }
                    None => Step::end(declared(original)),
                },
                ExtractedExport::Name {
                    target: Some(id), ..
                } => {
                    let id = *id as u64;
                    Step::end(self.by_id.contains_key(&id).then_some(Origin::Symbol(id)))
                }
                ExtractedExport::Name {
                    original,
                    source: Some(source),
                    ..
                } => match self.module_file(path, source) {
                    Some(file) => Step::through((file, original.clone()), None),
                    None => Step::end(None),
                },
                ExtractedExport::Name { original, .. } => Step::end(declared(original)),
                ExtractedExport::Star { .. }
                | ExtractedExport::All { .. }
                | ExtractedExport::Settled { .. }
                | ExtractedExport::Item { .. }
                | ExtractedExport::Placed { .. }
                | ExtractedExport::Loads { .. }
                | ExtractedExport::Macro { .. }
                | ExtractedExport::FromRoot { .. }
                | ExtractedExport::Included { .. }
                | ExtractedExport::Header(_) => {
                    unreachable!("none exports a name by name")
                }
            };
        }
        self.star_step(path, name, entries)
    }

    /// The files whose stars may give `name` to `path`, which does not export it by name.
    fn star_step(
        &self,
        path: &str,
        name: &str,
        entries: &[ExtractedExport],
    ) -> Step<Asked, Origin> {
        let python = self.is_python(path);
        // A star never gives a default export, nor a CommonJS module as a whole.
        if !python && matches!(name, "default" | WHOLE_EXPORT) {
            return Step::end(None);
        }
        let mut next = Vec::new();
        for star in entries {
            let ExtractedExport::Star { source } = star else {
                continue;
            };
            // A star that cannot be followed may give the name too: no star's answer is then proof.
            let Some(file) = self.module_file(path, source) else {
                return Step::end(None);
            };
            if python {
                // Python's star gives the names of `__all__`, else every name not starting with `_`.
                let all = self.exports.get(&file).and_then(|list| {
                    list.iter().find_map(|e| match e {
                        ExtractedExport::All { names } => Some(names),
                        _ => None,
                    })
                });
                match all {
                    Some(None) => return Step::end(None),
                    Some(Some(names)) if !names.iter().any(|n| n == name) => continue,
                    None if name.starts_with('_') => continue,
                    _ => {}
                }
            }
            next.push((file, name.to_string()));
        }
        Step {
            next,
            otherwise: None,
        }
    }

    /// The top-level symbol `name` declared in `origin` that a reference may name, when it is a
    /// declaration: a callable, or a global variable for a call. Never a class's method of that name.
    fn declaration_at(&self, origin: Option<Origin>, call: bool) -> Option<u64> {
        let (path, name) = match origin? {
            Origin::Declared { path, name } => (path, name),
            Origin::Symbol(id) => {
                return self.candidate(id).filter(|c| c.namable(call)).map(|c| c.id);
            }
            Origin::Namespace(_) => return None,
        };
        let ids: Vec<u64> = self
            .at_top(&path, &name)
            .filter(|c| c.kind != labels::METHOD && c.namable(call))
            .map(|c| c.id)
            .collect();
        sole(&ids)
    }

    /// The definition an import written in `from` reaches through the re-exports of the file it names,
    /// of any kind a file declares at its top level; None when that file declares the name itself, or
    /// when the name leads to no one declaration. TypeScript and JavaScript only.
    pub fn re_exported_definition(&self, from: &str, edge: &ExtractedEdge) -> Option<u64> {
        if edge.kind != "imports" || !builtins::is_script(from) {
            return None;
        }
        let file = self.import_target(from, edge, None).file?;
        let definition = self.exported_symbol(&file, &edge.dst_name).ok()??;
        // The file the import names declares the name itself.
        (!self.is_named(definition, &file, &edge.dst_name)).then_some(definition)
    }

    /// The symbol `file` exports as `name`, of any kind a file declares.
    fn exported_symbol(&self, file: &str, name: &str) -> Answer<u64> {
        Ok(match self.origin_of(file, name)? {
            Some(Origin::Declared { path, name }) => self.first_declared(&path, &name),
            Some(Origin::Symbol(id)) => Some(id),
            Some(Origin::Namespace(_)) | None => None,
        })
    }

    /// The file an import of `name` from `file` binds as a whole, when it binds a module.
    fn whole_module(&self, file: &str, name: &str) -> Answer<String> {
        if name == WHOLE_MODULE {
            return Ok(Some(file.to_string()));
        }
        Ok(match self.origin_of(file, name)? {
            Some(Origin::Namespace(module)) => Some(module),
            _ => None,
        })
    }

    /// What a read of a module as a whole (`WHOLE_READ`) written in `from` may use: each function,
    /// class and variable the module exports, once, in the order of the graph; none for another
    /// edge, for a name that is no module, and for a module that is no file of the repo.
    pub fn whole_read(&self, from: &str, edge: &ExtractedEdge) -> Vec<u64> {
        if edge.kind != WHOLE_READ {
            return Vec::new();
        }
        let file = edge
            .hint
            .as_deref()
            .and_then(|spec| self.module_file(from, spec));
        let module = file.and_then(|file| self.whole_module(&file, &edge.dst_name).ok()?);
        let Some(module) = module else {
            return Vec::new();
        };
        let mut given: Vec<u64> = self
            .exported_names(&module)
            .into_iter()
            .filter_map(|name| self.declaration_at(self.origin_of(&module, &name).ok()?, true))
            .collect();
        given.sort_unstable();
        given.dedup();
        given
    }

    /// Every name the script `file` exports, by name or by a star at any depth. A star may name one
    /// `origin_of` then finds no answer for, such as a default export.
    fn exported_names(&self, file: &str) -> HashSet<String> {
        let mut names = HashSet::new();
        let mut seen = HashSet::from([file.to_string()]);
        let mut ahead = vec![file.to_string()];
        while let Some(file) = ahead.pop() {
            for export in self.exports.get(&file).into_iter().flatten() {
                match export {
                    ExtractedExport::Name { name, .. }
                    | ExtractedExport::Held { name, .. }
                    | ExtractedExport::Namespace { name, .. } => {
                        names.insert(name.clone());
                    }
                    ExtractedExport::Star { source } => {
                        if let Some(given) = self.module_file(&file, source)
                            && seen.insert(given.clone())
                        {
                            ahead.push(given);
                        }
                    }
                    ExtractedExport::All { .. }
                    | ExtractedExport::Settled { .. }
                    | ExtractedExport::Item { .. }
                    | ExtractedExport::Placed { .. }
                    | ExtractedExport::Loads { .. }
                    | ExtractedExport::Macro { .. }
                    | ExtractedExport::FromRoot { .. }
                    | ExtractedExport::Included { .. }
                    | ExtractedExport::Header(_) => {}
                }
            }
        }
        names
    }

    /// What a use of a type written in `from` names through an import: its `key`, followed from the
    /// module it is imported from, through each whole module a name on the way is.
    fn type_target(&self, from: &str, edge: &ExtractedEdge) -> Answer<u64> {
        let of_value = edge.bound.as_deref() == Some(TYPE_USE_OF_VALUE);
        let spec = edge.hint.as_deref();
        if from.ends_with(RUST_FILE)
            && let (Some(module), Some([name])) = (spec, edge.key.as_deref())
        {
            let by_glob = edge.bound.as_deref() == Some(BY_GLOB);
            let found = if by_glob {
                self.rust_modules.type_within(from, module, name)
            } else {
                self.rust_modules.type_of(from, module, name)
            };
            if by_glob || found.is_some() {
                return Ok(found.filter(|id| self.candidate(*id).is_some()));
            }
        }
        let (Some(mut module), Some(path)) = (
            spec.and_then(|spec| self.module_file(from, spec)),
            edge.key.as_deref(),
        ) else {
            return Ok(None);
        };
        for (at, name) in path.iter().enumerate() {
            match self.origin_of(&module, name)? {
                Some(Origin::Namespace(next)) => module = next,
                Some(Origin::Symbol(id)) => {
                    let named = self.candidate(id).filter(|c| {
                        of_value || c.kind == labels::TYPE && self.leads_to(c, &path[at + 1..])
                    });
                    return Ok(named.map(|c| c.id));
                }
                Some(Origin::Declared { path: file, name }) => {
                    return Ok(if of_value {
                        self.value_at(&file, &name)
                    } else if from.ends_with(RUST_FILE)
                        && edge.heritage != Some(1)
                        && edge.kind == TYPE_USE
                    {
                        self.rust_type_at(&file, &name)
                    } else {
                        self.type_at(&file, &name, &path[at + 1..])
                    });
                }
                None => return Ok(None),
            }
        }
        Ok(None)
    }

    /// Whether the top of the Python file `path` binds `name` to more than one thing.
    fn is_several(&self, path: &str, name: &str) -> bool {
        self.settled
            .get(path)
            .is_some_and(|names| names.contains_key(name))
    }

    /// What a name the top of the Python file `path` binds to more than one thing is in the end: a
    /// function or a class, or what `possible` takes it to be, or nothing proven. None for any other
    /// name.
    fn settled(&self, path: &str, name: &str) -> Option<Option<Meaning>> {
        match self.settled.get(path)?.get(name)? {
            Settled::Is(one) => Some(Some(one.clone())),
            Settled::May(_) => {
                let at = (path.to_string(), name.to_string());
                let taken = self.taken.borrow().get(&at).cloned();
                if taken.is_none() {
                    self.open.borrow_mut().get_or_insert(at);
                }
                Some(taken)
            }
        }
    }

    /// The symbols a use of a name written in the Python file `from` may mean where no one is proven,
    /// because the name, or one it leads to in another module, is bound to more than one thing: the
    /// definition each of those things leads to, in the order of the graph. None when the use has a
    /// target on proof, or rests on no such name.
    pub fn possible(&self, from: &str, edge: &ExtractedEdge) -> Vec<u64> {
        let kind = edge.kind.as_str();
        let used = ["calls", "instantiates", "imports", VALUE_REFERENCE].contains(&kind);
        if !used || !self.is_python(from) || self.settled.is_empty() {
            return Vec::new();
        }
        let mut found = Vec::new();
        if let Some(several) = &edge.several {
            for meaning in several {
                match meaning {
                    Meaning::Value => found.extend(self.variable_at(from, &edge.dst_name)),
                    // No symbol of the repo is a module.
                    Meaning::Module { .. } => {}
                    Meaning::Defined { line } => {
                        found.extend(self.defined_at(from, &edge.dst_name, Some(&line.to_string())))
                    }
                    Meaning::Imported { name, module } => {
                        let imported = ExtractedEdge {
                            dst_name: name.clone(),
                            hint: Some(module.clone()),
                            bound: Some("import".to_string()),
                            several: None,
                            ..edge.clone()
                        };
                        let (proven, may) = self.ways(from, &imported);
                        found.extend(proven);
                        found.extend(may);
                    }
                }
            }
        } else if kind == "imports" {
            if edge.key.is_none() && edge.dst_name != WHOLE_MODULE {
                // The import takes what a read of the name in the module it names gives.
                let read = ExtractedEdge {
                    kind: VALUE_REFERENCE.to_string(),
                    bound: Some("import".to_string()),
                    ..edge.clone()
                };
                found = self.ways(from, &read).1;
            }
        } else {
            found = self.ways(from, edge).1;
        }
        found.sort_unstable();
        found.dedup();
        found
    }

    /// The target of `edge` on proof; and with none, those it has when each name with several
    /// bindings that its lookup comes to is taken to be each of them in turn.
    fn ways(&self, from: &str, edge: &ExtractedEdge) -> (Option<u64>, Vec<u64>) {
        let mut found = Vec::new();
        // Each name is opened once, since what it leads to does not depend on the way to it.
        let mut opened: HashSet<NameAt> = HashSet::new();
        let mut ahead: Vec<HashMap<NameAt, Meaning>> = vec![HashMap::new()];
        // An answer that rests on what is taken holds only while it is.
        let known = self.followed.take();
        while let Some(taken) = ahead.pop() {
            self.taken.replace(taken);
            self.open.take();
            self.followed.take();
            let target = self.resolve(from, edge).map(|t| t.dst);
            let taken = self.taken.take();
            if let Some(target) = target {
                if taken.is_empty() {
                    self.followed.replace(known);
                    return (Some(target), Vec::new());
                }
                found.push(target);
                continue;
            }
            let Some(at) = self.open.take() else {
                continue;
            };
            if !opened.insert(at.clone()) {
                continue;
            }
            if let Some(Settled::May(may)) = self.settled.get(&at.0).and_then(|n| n.get(&at.1)) {
                ahead.extend(may.iter().map(|meaning| {
                    let mut taken = taken.clone();
                    taken.insert(at.clone(), meaning.clone());
                    taken
                }));
            }
        }
        self.followed.replace(known);
        (None, found)
    }

    /// The global variable `name` at the top level of `path`.
    fn variable_at(&self, path: &str, name: &str) -> Option<u64> {
        let of_file = |c: &&Candidate| c.path == path && c.reach.is_none();
        self.named(name)
            .filter(of_file)
            .find(|c| c.kind == labels::GLOBAL_VARIABLE)
            .map(|c| c.id)
    }

    /// The symbols named `name` at the top level of `path`, one inside a function left out, and one
    /// that is not what the name is in the end.
    fn at_top<'a>(&'a self, path: &str, name: &str) -> impl Iterator<Item = &'a Candidate> {
        let settled = self.settled(path, name);
        self.named(name).filter(move |c| {
            c.path == path
                && settled.as_ref().is_none_or(|is| match is {
                    Some(Meaning::Defined { line }) => c.line == Some(*line),
                    Some(Meaning::Value) => c.kind == labels::GLOBAL_VARIABLE,
                    _ => false,
                })
                && c.reach.is_none()
                && c.parent
                    .and_then(|p| self.candidate(p))
                    .is_none_or(|p| p.kind == labels::FILE)
        })
    }

    /// The type `path` declares as `name`, of whose members a use names `members`: only an enum's
    /// member is a type, and its use is the enum's. Declarations of one name are one type to an
    /// import: the first stands for them.
    fn type_at(&self, path: &str, name: &str, members: &[String]) -> Option<u64> {
        self.at_top(path, name)
            .find(|c| c.kind == labels::TYPE)
            .filter(|c| self.leads_to(c, members))
            .map(|c| c.id)
    }

    /// Whether a use of `members` of the type `c`, as `Color.Red` is, is a use of the type itself.
    fn leads_to(&self, c: &Candidate, members: &[String]) -> bool {
        match members {
            [] => true,
            // A type of the file with the member's name may be one of a namespace merged with `c`.
            [member] => !c.is_class() && !self.declares(&c.path, member),
            _ => false,
        }
    }

    /// The one type the Rust file `path` declares as `name`. None when it declares two, or a `use` of
    /// it brings in the name too, each for some builds.
    fn rust_type_at(&self, path: &str, name: &str) -> Option<u64> {
        let mut exports = self.exports.get(path).into_iter().flatten();
        if exports.any(|e| matches!(e, ExtractedExport::Name { name: n, .. } if n == name)) {
            return None;
        }
        let types = self.at_top(path, name).filter(|c| c.kind == labels::TYPE);
        sole(&types.map(|c| c.id).collect::<Vec<u64>>())
    }

    /// The value `path` declares as `name`: its one function or variable, else its class or enum.
    fn value_at(&self, path: &str, name: &str) -> Option<u64> {
        let values: Vec<u64> = self
            .at_top(path, name)
            .filter(|c| [labels::FUNCTION, labels::GLOBAL_VARIABLE].contains(&c.kind.as_str()))
            .map(|c| c.id)
            .collect();
        if values.is_empty() {
            self.type_at(path, name, &[])
        } else {
            sole(&values)
        }
    }

    fn candidate(&self, id: u64) -> Option<&Candidate> {
        self.by_id.get(&id).map(|&i| &self.candidates[i])
    }

    /// Whether a symbol is one of `file` that the file calls `name`.
    fn is_named(&self, id: u64, file: &str, name: &str) -> bool {
        self.candidate(id)
            .is_some_and(|c| c.path == file && c.qualified_name == name)
    }

    /// The symbol `path` declares as `name` at its top level, of any kind. Declarations of one name
    /// in one file are one name to an import: the first stands for them.
    fn first_declared(&self, path: &str, name: &str) -> Option<u64> {
        self.at_top(path, name)
            .find(|c| c.kind != labels::METHOD && c.kind != labels::FIELD)
            .map(|c| c.id)
    }

    /// The symbol an import of `name` from `file` links to in that file itself, when it is the one
    /// the file declares and exports under that name.
    fn exported_there(&self, file: &str, name: &str) -> Option<u64> {
        self.exported_symbol(file, name)
            .ok()?
            .filter(|id| self.is_named(*id, file, name))
    }

    /// The classes named `name` that `path` declares and a lookup written on `line` of it sees.
    fn classes_at(&self, path: &str, name: &str, line: Option<u32>) -> Vec<&Candidate> {
        if line.is_none() && self.is_several(path, name) {
            return self.at_top(path, name).filter(|c| c.is_class()).collect();
        }
        let all: Vec<&Candidate> = self
            .named(name)
            .filter(|c| c.path == path && c.is_class())
            .collect();
        let local: Vec<&Candidate> = all
            .iter()
            .copied()
            .filter(|c| c.reach_is("nested") && line.is_some_and(|line| c.holds(line)))
            .collect();
        if local.is_empty() {
            return all.into_iter().filter(|c| c.reach.is_none()).collect();
        }
        let innermost = local
            .iter()
            .map(|c| c.within.expect("a local class has lines")[0])
            .max();
        local
            .into_iter()
            .filter(|c| c.within.map(|w| w[0]) == innermost)
            .collect()
    }

    /// The class named `name` as a lookup on `line` of `from` sees it: its own, or the one its
    /// import binding that name leads to. None when no one class is proven.
    fn class_of(&self, from: &str, name: &str, line: Option<u32>) -> Answer<&Candidate> {
        let own = self.classes_at(from, name, line);
        if !own.is_empty() {
            return Ok(sole(&own));
        }
        let bound_in = |names: &HashMap<String, HashMap<String, Option<ImportBinding>>>| {
            names.get(from).and_then(|n| n.get(name)).cloned()
        };
        let bound = bound_in(&self.import_bindings).or_else(|| bound_in(&self.loaded_names));
        // `import conf` binds a module, never a class of that name.
        let Some(Some(ImportBinding {
            file: Some(file),
            name: original,
            module: None,
        })) = bound
        else {
            return Ok(None);
        };
        let there = self.classes_at(&file, &original, None);
        if !there.is_empty() && !builtins::is_script(&file) {
            // `from pkg import conf` may bind the module pkg/conf.py, never a class `conf` in it.
            if let Some(spec) = self.import_sources.get(from).and_then(|s| s.get(name)) {
                let module = Module::new(from, spec);
                let held = self.held(&module, &original, &mut HashSet::new())?;
                if matches!(held, Some(Held::Module(_))) {
                    return Ok(None);
                }
            }
            return Ok(sole(&there));
        }
        Ok(match self.origin_of(&file, &original)? {
            Some(Origin::Declared { path, name }) => sole(&self.classes_at(&path, &name, None)),
            Some(Origin::Symbol(id)) => self.candidate(id).filter(|c| c.is_class()),
            _ => None,
        })
    }

    /// The methods the class `cls` declares under `name`, less those another type of that name holds.
    fn own_methods(&self, cls: &Candidate, name: &str) -> Vec<u64> {
        let qualified = format!("{}.{name}", cls.qualified_name);
        self.named(name)
            .filter(|c| {
                if c.kind != labels::METHOD || c.path != cls.path || c.qualified_name != qualified {
                    return false;
                }
                let holder = c
                    .parent
                    .and_then(|p| self.by_id.get(&p))
                    .map(|&i| &self.candidates[i]);
                holder.is_none_or(|h| h.kind != labels::TYPE || h.id == cls.id)
            })
            .map(|c| c.id)
            .collect()
    }

    /// The one method of a class's `own` of a name; of an accessor's getter and setter, the getter
    /// for a `read`.
    fn one_method(&self, own: &[u64], read: bool) -> Option<u64> {
        match own {
            [_, _] if read => own
                .iter()
                .copied()
                .find(|id| self.candidate(*id).is_some_and(|c| c.getter == Some(1))),
            _ => sole(own),
        }
    }

    /// The parents of `cls` as the lookups through them see them; None when one is not a class of the
    /// repo, or not known: either leaves a lookup through it unproven.
    fn parents_of(&self, cls: &Candidate) -> Vec<Option<&Candidate>> {
        cls.bases
            .iter()
            .flatten()
            .map(|base| {
                // A class's bases are looked up where the class is written.
                if base.is_empty() {
                    None
                } else if self.is_python(&cls.path) && base.contains('.') {
                    self.class_through_module(&cls.path, base).ok()?
                } else {
                    self.class_of(&cls.path, base, cls.line).ok()?
                }
            })
            .collect()
    }

    /// The class a dotted name at the top of the Python file `from` is, `conf.Shop`: one the module
    /// before its last dot holds. None when no one class is proven.
    fn class_through_module(&self, from: &str, dotted: &str) -> Answer<&Candidate> {
        let Some((path, name)) = self.path_through_module(from, dotted) else {
            return Ok(None);
        };
        let Some(Held::Module(module)) = self.reached(from, &path)? else {
            return Ok(None);
        };
        let held = self.attribute_of(&module, &name)?;
        Ok(held.and_then(|held| self.held_class(&held)))
    }

    /// The path of the module before the last dot of a dotted name at the top of the Python file
    /// `from`, starting with the module its import names, and the name after that dot.
    fn path_through_module(&self, from: &str, dotted: &str) -> Option<(Vec<String>, String)> {
        let mut names = dotted.split('.').map(str::to_string);
        let first = names.next()?;
        let bound = self.import_bindings.get(from)?.get(&first)?.as_ref()?;
        let mut path = match &bound.module {
            Some(module) => vec![module.clone()],
            None => vec![
                self.import_sources.get(from)?.get(&first)?.clone(),
                bound.name.clone(),
            ],
        };
        path.extend(names);
        let name = path.pop()?;
        Some((path, name))
    }

    /// The one class a name a Python module holds is, when it is one.
    fn held_class(&self, held: &Held) -> Option<&Candidate> {
        let Held::Declared { path, name } = held else {
            return None;
        };
        sole(&self.classes_at(path, name, None))
    }

    /// The method `name` of a class as the language finds it on the object itself: the class's own,
    /// else its parents'. The first class that has the name decides.
    fn method_of(&self, cls: &Candidate, name: &str, read: bool) -> Member {
        self.inherited(cls, |cls| {
            if binds(cls, name) {
                return Member::Unproven;
            }
            let own = self.own_methods(cls, name);
            if own.is_empty() {
                return Member::Absent;
            }
            self.one_method(&own, read)
                .map_or(Member::Unproven, Member::Found)
        })
    }

    /// The member `own` finds in the class `cls` itself, else the one its parents give, each by the
    /// same rule. Unproven when one class on the way is, when a parent is no class of the repo or
    /// inherits from itself, and when two parents give two members. Each class is looked in once,
    /// however many inherit from it, and nothing recurses, so a long chain needs no stack.
    fn inherited(&self, cls: &Candidate, own: impl Fn(&Candidate) -> Member) -> Member {
        let mut found = Member::Absent;
        // The classes looked in, true while their parents still are.
        let mut open: HashMap<u64, bool> = HashMap::new();
        let mut chain: Vec<(u64, std::vec::IntoIter<Option<&Candidate>>)> = Vec::new();
        let mut looking = Some(cls);
        loop {
            if let Some(cls) = looking.take() {
                match open.get(&cls.id) {
                    Some(true) => return Member::Unproven,
                    Some(false) => {}
                    None => {
                        let member = own(cls);
                        open.insert(cls.id, member == Member::Absent);
                        match member {
                            Member::Unproven => return Member::Unproven,
                            Member::Absent => {
                                chain.push((cls.id, self.parents_of(cls).into_iter()));
                            }
                            Member::Found(_) if ![Member::Absent, member].contains(&found) => {
                                return Member::Unproven;
                            }
                            Member::Found(_) => found = member,
                        }
                    }
                }
            }
            let Some((id, parents)) = chain.last_mut() else {
                return found;
            };
            match parents.next() {
                Some(None) => return Member::Unproven,
                Some(parent) => looking = parent,
                None => {
                    open.insert(*id, false);
                    chain.pop();
                }
            }
        }
    }

    /// Whether a member read written in `from` is settled by its receiver's type: the class, interface,
    /// type alias or enum the receiver is typed as, or names, declares the member as data, itself or
    /// through what it extends.
    pub fn reads_data(&self, from: &str, edge: &ExtractedEdge) -> bool {
        let Some(receiver) = edge.hint.as_deref() else {
            return false;
        };
        if !matches!(edge.bound.as_deref(), None | Some("self")) {
            return false;
        }
        let types = self.types_named(from, receiver, Some(edge.line));
        self.declares_data(types, &edge.dst_name)
    }

    /// The types a name written on `line` of the script `from` names: the one class, else every
    /// declaration of one other type, of the file or of the one its import leads to.
    fn types_named(&self, from: &str, name: &str, line: Option<u32>) -> Vec<&Candidate> {
        match self.class_of(from, name, line) {
            Ok(Some(cls)) => return vec![cls],
            Ok(None) => {}
            // The import may lead to a class, which would come before any other type.
            Err(NotKnown) => return Vec::new(),
        }
        let own = self.types_at(from, name);
        if !own.is_empty() {
            return own;
        }
        let origin = self
            .import_bindings
            .get(from)
            .and_then(|names| names.get(name)?.as_ref())
            .and_then(|bound| self.origin_of(bound.file.as_deref()?, &bound.name).ok()?);
        match origin {
            Some(Origin::Declared { path, name }) => self.types_at(&path, &name),
            Some(Origin::Symbol(id)) => {
                let named = self.candidate(id).filter(|c| c.kind == labels::TYPE);
                named.into_iter().collect()
            }
            _ => Vec::new(),
        }
    }

    /// The types `path` declares as `name` at its top; none when a value has that name too, which a
    /// receiver written so would be.
    fn types_at(&self, path: &str, name: &str) -> Vec<&Candidate> {
        let ids: Vec<u64> = self.at_top(path, name).map(|c| c.id).collect();
        let all: Vec<&Candidate> = ids.iter().filter_map(|id| self.candidate(*id)).collect();
        if all.iter().all(|c| c.kind == labels::TYPE) {
            all
        } else {
            Vec::new()
        }
    }

    /// Whether it is proven that the declarations of one type declare `name` as data, themselves or
    /// through the types they extend. A method of that name, an unknown base or a type met twice on
    /// the way leaves it unproven.
    fn declares_data(&self, types: Vec<&Candidate>, name: &str) -> bool {
        let lists = |list: &Option<Vec<String>>| list.iter().flatten().any(|n| n == name);
        let mut seen = HashSet::new();
        let mut found = false;
        let mut ahead = vec![types];
        while let Some(types) = ahead.pop() {
            if types.is_empty()
                || types
                    .iter()
                    .any(|t| !seen.insert(t.id) || !self.own_methods(t, name).is_empty())
            {
                return false;
            }
            if types.iter().any(|t| lists(&t.data)) {
                found = true;
                continue;
            }
            if types.iter().any(|t| lists(&t.fields)) {
                return false;
            }
            for t in types {
                let bases = t.bases.iter().flatten();
                ahead.extend(bases.map(|base| self.types_named(&t.path, base, t.line)));
            }
        }
        found
    }

    /// The field node the class `cls` itself holds under `name`, when it holds one.
    fn own_field(&self, cls: &Candidate, name: &str) -> Option<u64> {
        let ids: Vec<u64> = self
            .named(&format!("{}.{name}", cls.qualified_name))
            .filter(|c| c.kind == labels::FIELD && c.path == cls.path && c.parent == Some(cls.id))
            .map(|c| c.id)
            .collect();
        sole(&ids)
    }

    /// The field `name` of a class as an access on the object itself finds it, by the lookup
    /// method_of makes; a method or any other name the class binds stops it with no field.
    fn field_of(&self, cls: &Candidate, name: &str) -> Member {
        self.inherited(cls, |cls| {
            if let Some(id) = self.own_field(cls, name) {
                Member::Found(id)
            } else if binds(cls, name) || !self.own_methods(cls, name).is_empty() {
                Member::Unproven
            } else {
                Member::Absent
            }
        })
    }

    /// The field a read or a write of an attribute reaches, on the proof a method call on the same object needs.
    fn field_target(&self, from: &str, edge: &ExtractedEdge) -> Answer<u64> {
        if edge.bound.as_deref() == Some("value") {
            return Ok(None);
        }
        let name = edge.dst_name.as_str();
        if from.ends_with(RUST_FILE) {
            let of = self
                .rust_holder(from, edge)?
                .and_then(|id| self.candidate(id));
            return Ok(of.and_then(|of| self.own_field(of, name)));
        }
        if builtins::is_script(from) {
            return Ok(self.script_field(from, edge));
        }
        if let Some(held) = self.receiver(from, edge)? {
            // What a module holds under a name is no field, whatever class shares the module's name.
            let cls = self.held_class(&held);
            return Ok(cls.and_then(|cls| self.own_field(cls, name)));
        }
        let Some(hint) = edge.hint.as_deref() else {
            return Ok(None);
        };
        let Some(cls) = self.class_of(from, hint, Some(edge.line))? else {
            return Ok(None);
        };
        Ok(match edge.bound.as_deref() {
            Some("self") => self.field_of(cls, name).id(),
            None => self.own_field(cls, name),
            Some(_) => None,
        })
    }

    /// The type of another file that declares the field a Rust use names, found as a use of the type is.
    fn rust_holder(&self, from: &str, edge: &ExtractedEdge) -> Answer<u64> {
        let Some(name) = edge.key.as_ref().and_then(|path| path.last()) else {
            return Ok(None);
        };
        let of_type = ExtractedEdge {
            kind: TYPE_USE.to_string(),
            dst_name: name.clone(),
            ..edge.clone()
        };
        self.type_target(from, &of_type)
    }

    /// The type of each name a TypeScript or JavaScript file gives a type by: what its import, or the
    /// module it loads, brings under the name, else the one type its top declares. A type that only a
    /// scope below the top declares is none of them: the file's own lookup has settled those.
    fn script_types(&self, path: &str, name: &str) -> Vec<&Candidate> {
        let bound_in = |names: &HashMap<String, HashMap<String, Option<ImportBinding>>>| {
            names.get(path).and_then(|n| n.get(name)).cloned()
        };
        let bound = bound_in(&self.import_bindings).or_else(|| bound_in(&self.loaded_names));
        let Some(bound) = bound else {
            return self.type_at_top(path, name);
        };
        let Some(ImportBinding {
            file: Some(file),
            name,
            module: None,
        }) = bound
        else {
            return Vec::new();
        };
        match self.origin_of(&file, &name) {
            Ok(Some(Origin::Declared { path, name })) => self.type_at_top(&path, &name),
            Ok(Some(Origin::Symbol(id))) => self
                .candidate(id)
                .filter(|c| c.kind == labels::TYPE)
                .into_iter()
                .collect(),
            _ => Vec::new(),
        }
    }

    /// The type the top of the script `path` declares as `name`, none when that is not one. Where a
    /// scope below the top has a type of the name too, it is the one the file says it exports.
    fn type_at_top(&self, path: &str, name: &str) -> Vec<&Candidate> {
        let classes: Vec<&Candidate> = self.at_top(path, name).filter(|c| c.is_class()).collect();
        let types = if classes.len() == 1 && self.types_at(path, name).is_empty() {
            classes
        } else {
            self.types_at(path, name)
        };
        if types.len() < 2 {
            return types;
        }
        let exports = self.exports.get(path).into_iter().flatten();
        let exported = exports.filter_map(|e| match e {
            ExtractedExport::Name {
                original,
                source: None,
                target: Some(id),
                ..
            } if original == name => Some(*id as u64),
            _ => None,
        });
        let exported: HashSet<u64> = exported.collect();
        types
            .into_iter()
            .filter(|t| exported.contains(&t.id))
            .collect()
    }

    /// The field a TypeScript or JavaScript access reaches: the one the type of its object, or for
    /// `on_type` the type itself, declares under that name, or the nearest type it extends does. A
    /// method of the name, a parent that is not known, or two fields leave it unproven.
    fn script_field(&self, from: &str, edge: &ExtractedEdge) -> Option<u64> {
        let on_type = (edge.bound.as_deref() == Some(ON_TYPE)).then_some(1);
        let mut names = edge.hint.as_deref()?.split('.');
        let mut types = self.script_types(from, names.next()?);
        for name in names {
            types = types
                .iter()
                .flat_map(|t| self.held_in(t, name, labels::TYPE))
                .collect();
        }
        let name = edge.dst_name.as_str();
        let mut seen = HashSet::new();
        let mut found = None;
        let mut ahead = vec![types];
        while let Some(types) = ahead.pop() {
            if types.is_empty() || types.iter().any(|t| !self.own_methods(t, name).is_empty()) {
                return None;
            }
            let held = |t: &&Candidate| self.held_in(t, name, labels::FIELD);
            let own: Vec<u64> = types
                .iter()
                .flat_map(held)
                .filter(|c| c.on_type == on_type)
                .map(|c| c.id)
                .collect();
            match own[..] {
                [] => {}
                [one] if found.is_none_or(|f| f == one) => {
                    found = Some(one);
                    continue;
                }
                _ => return None,
            }
            for t in types {
                if seen.insert(t.id) {
                    let bases = t.bases.iter().flatten();
                    ahead.extend(bases.map(|base| self.script_types(&t.path, base)));
                }
            }
        }
        found
    }

    /// The symbols of a kind `holder` itself holds under `name`: its fields, or the namespaces written in it.
    fn held_in(&self, holder: &Candidate, name: &str, kind: &str) -> Vec<&Candidate> {
        self.named(&format!("{}.{name}", holder.qualified_name))
            .filter(|c| c.kind == kind && c.parent == Some(holder.id))
            .collect()
    }

    /// What a read of `name` on a Python class or its object finds in the class itself: its one plain
    /// method, or the getter of its property.
    fn own_read(&self, cls: &Candidate, name: &str) -> Member {
        let own = self.own_methods(cls, name);
        let getter = |id: &u64| self.candidate(*id).is_some_and(|c| c.getter == Some(1));
        if let Some(getter) = own.iter().copied().find(getter) {
            return Member::Found(getter);
        }
        if reads_no_method(cls, name) {
            return Member::Unproven;
        }
        match own[..] {
            [] => Member::Absent,
            [one] => Member::Found(one),
            _ => Member::Unproven,
        }
    }

    /// The method or the property's getter an attribute of a Python object read with no call gives,
    /// `self.handler`, on the proof a call of it needs: the first class in the lookup order that has
    /// the name decides.
    pub fn method_read(&self, from: &str, edge: &ExtractedEdge) -> Option<u64> {
        if !self.is_python(from)
            || edge.bound.as_deref() == Some("value")
            || edge.no_value.is_some()
        {
            return None;
        }
        let name = edge.dst_name.as_str();
        let own = |cls: &Candidate| self.own_read(cls, name);
        if let Some(held) = self.receiver(from, edge).ok()? {
            return own(self.held_class(&held)?).id();
        }
        let hint = edge.hint.as_deref()?;
        let cls = self.class_of(from, hint, Some(edge.line)).ok()??;
        match edge.bound.as_deref() {
            Some("self") if !is_mangled(name) => self.inherited(cls, own).id(),
            Some("self") | None => own(cls).id(),
            Some(_) => None,
        }
    }

    /// The overrides a read of the method or the property's getter `read` on `self` or `cls` may give
    /// instead: what each class of the repo below the one the read is in, at any depth, defines under
    /// the name itself.
    pub fn read_overrides(&self, from: &str, edge: &ExtractedEdge, read: u64) -> Vec<u64> {
        let on_self = edge.bound.as_deref() == Some("self") && self.is_python(from);
        if !on_self || is_mangled(&edge.dst_name) {
            return Vec::new();
        }
        let hint = edge.hint.as_deref();
        let cls = hint.and_then(|hint| self.class_of(from, hint, Some(edge.line)).ok()?);
        let Some(cls) = cls else {
            return Vec::new();
        };
        let below = self.python_below.get_or_init(|| {
            let mut below: HashMap<u64, Vec<u64>> = HashMap::new();
            let classes = self.candidates.iter().filter(|c| c.is_class());
            for class in classes.filter(|c| self.is_python(&c.path)) {
                for parent in self.parents_of(class).into_iter().flatten() {
                    below.entry(parent.id).or_default().push(class.id);
                }
            }
            below
        });
        let mut seen = HashSet::from([cls.id]);
        let mut ahead = vec![cls.id];
        let mut found = Vec::new();
        while let Some(id) = ahead.pop() {
            for &id in below.get(&id).into_iter().flatten() {
                if seen.insert(id) {
                    ahead.push(id);
                    let own = self.candidate(id).map(|c| self.own_read(c, &edge.dst_name));
                    // A tool may have proven the read to be one of a class below.
                    found.extend(own.and_then(Member::id).filter(|id| *id != read));
                }
            }
        }
        found.sort_unstable();
        found
    }

    /// Whether a member read with no call may be a method, or a property in Python, of the repo's code
    /// in the reader's language, for one nothing links: some type there has one of its name, and what
    /// the member is read on does not settle it.
    pub fn may_read_method(&self, from: &str, edge: &ExtractedEdge) -> bool {
        let has_method = |is_language: &dyn Fn(&str) -> bool| {
            self.named(&edge.dst_name)
                .any(|c| c.kind == labels::METHOD && is_language(&c.path))
        };
        if is_go(from) {
            return self.go.may_select_method(from, edge) && has_method(&is_go);
        }
        self.is_python(from)
            && edge.no_value.is_none()
            && has_method(&|path| self.is_python(path))
            && call_state(self, from, edge, None) == CallState::Unresolved
            && !self.settles_read(from, edge)
    }

    /// Whether what a Python attribute is read on is known to have it or not to: a module, the
    /// class of `self` or `cls`, or a class by its own name. A class above that is not of the repo leaves
    /// it open, and so does a class's own name where a class above has the attribute, which no read
    /// links.
    fn settles_read(&self, from: &str, edge: &ExtractedEdge) -> bool {
        let name = edge.dst_name.as_str();
        let on_self = edge.bound.as_deref() == Some("self");
        let cls = if edge.key.is_some() {
            match self.receiver(from, edge) {
                Ok(Some(Held::Module(_))) => return true,
                Ok(Some(held)) => self.held_class(&held),
                Ok(None) | Err(NotKnown) => None,
            }
        } else if edge.bound.is_none() || on_self {
            let named = edge.hint.as_deref();
            named.and_then(|cls| self.class_of(from, cls, Some(edge.line)).ok()?)
        } else {
            None
        };
        let has = |cls: &Candidate| {
            reads_no_method(cls, name)
                || self.own_field(cls, name).is_some()
                || !self.own_methods(cls, name).is_empty()
        };
        cls.is_some_and(|cls| {
            has(cls)
                || match self.inherited(cls, |cls| match has(cls) {
                    // Which class has it does not matter.
                    true => Member::Found(0),
                    false => Member::Absent,
                }) {
                    Member::Found(_) => on_self,
                    Member::Absent => true,
                    Member::Unproven => false,
                }
        })
    }

    /// Whether a symbol is a method its class gives a read of its name as a value.
    pub fn is_plain_method(&self, id: u64) -> bool {
        self.candidate(id)
            .filter(|c| c.kind == labels::METHOD)
            .and_then(|c| Some((c, self.candidate(c.parent?)?)))
            .is_some_and(|(method, cls)| {
                !reads_no_method(cls, &short_name(&method.kind, &method.qualified_name))
            })
    }

    /// Whether a symbol of the repo, a member or not, is named `name`.
    pub fn names(&self, name: &str) -> bool {
        self.by_name.contains_key(name)
    }

    /// Whether a function, a method or a class of the repo is named `name`.
    pub fn names_callable(&self, name: &str) -> bool {
        self.named(name).any(Candidate::callable)
    }

    /// Whether `receiver`, a call's receiver as written or typed, starts with a name `from` binds by
    /// an import of a package.
    pub fn of_package(&self, from: &str, receiver: &str) -> bool {
        let root = receiver
            .split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))
            .next()
            .unwrap_or("");
        !root.is_empty()
            && self
                .package_names
                .get(from)
                .is_some_and(|names| names.contains(root))
    }

    /// Whether a TypeScript or JavaScript call of `edge`'s member goes to a built-in type's method:
    /// its receiver is typed as that type, which the repo declares no top-level name of, or is a
    /// literal of it ([`builtins::type_of_receiver`]); never on a receiver bound by an import of a
    /// package. A receiver of no known type proves nothing, whatever the method's name: a class of
    /// the repo may hold a function of that name in a field, which no symbol names.
    fn calls_builtin(&self, from: &str, edge: &ExtractedEdge) -> bool {
        let Some(receiver) = edge.hint.as_deref() else {
            return false;
        };
        if edge.kind != "calls" || !builtins::is_script(from) || self.of_package(from, receiver) {
            return false;
        }
        builtins::type_of_receiver(receiver).is_some_and(|type_name| {
            builtins::has_method(type_name, &edge.dst_name) && !self.declares_at_top(type_name)
        })
    }

    /// Whether a file of the repo declares `name` at its top level.
    pub fn declares_at_top(&self, name: &str) -> bool {
        self.top_level.values().any(|names| names.contains(name))
    }

    /// Whether the module an import of `from` names is an external package: with `searched`, when
    /// no file of the repo is at one of those paths; without, when the import settings resolve it to
    /// no file and to none of the repo's own code.
    pub fn is_package(&self, from: &str, spec: &str, searched: Option<&[String]>) -> bool {
        let key = match searched {
            None => format!("{}\u{0}{spec}", posix::dirname(from)),
            Some(searched) => format!("\u{0}{}", searched.join("\u{0}")),
        };
        if let Some(&known) = self.packages.borrow().get(&key) {
            return known;
        }
        let external = match searched {
            Some(searched) => {
                let at: Vec<String> = searched.iter().map(|s| format!("/{s}")).collect();
                !self.file_set.iter().any(|f| {
                    let file = format!("/{f}");
                    at.iter().any(|s| {
                        if s.ends_with('/') {
                            file.contains(s.as_str())
                        } else {
                            file.ends_with(s.as_str())
                        }
                    })
                })
            }
            None => {
                let target = self.config.resolve(from, spec, &self.file_set);
                target.file.is_none() && !target.local
            }
        };
        self.packages.borrow_mut().insert(key, external);
        external
    }

    /// The key a read of a settings file names: the path's own node there, else the node of the
    /// longest leading part of the path that is one.
    fn setting_target(&self, from: &str, edge: &ExtractedEdge) -> Option<u64> {
        let hint = edge.hint.as_deref().filter(|h| !h.is_empty())?;
        let key = edge.key.as_ref()?;
        let file = if hint.starts_with('.') {
            resolve_import(from, Some(hint), &self.file_set)
        } else {
            self.config.resolve(from, hint, &self.file_set).file
        };
        let keys = self.settings.get(&file?)?;
        (1..=key.len())
            .rev()
            .find_map(|depth| keys.get(&setting_name(&key[..depth])).copied())
    }

    /// What the Python module `module` holds under `name` at its top level: what its file declares,
    /// else what its own imports bind it to, followed through each module on the way, else what a
    /// star gives, else the submodule of that name. A name some file on the way binds by an import
    /// and by a declaration too, or by two imports, is not proven. `seen` gets each file and name
    /// passed.
    fn held(
        &self,
        module: &Module,
        name: &str,
        seen: &mut HashSet<(String, String)>,
    ) -> Answer<Held> {
        let (mut module, mut name) = (module.clone(), name.to_string());
        loop {
            let child = module.child(&name);
            let Some(file) = self.module_file(&module.from, &module.spec) else {
                // A package with no `__init__.py`, or a module that is no file of the repo.
                return Ok(Some(Held::Module(child)));
            };
            let submodule = || {
                (is_package_file(&file) && self.module_file(&child.from, &child.spec).is_some())
                    .then_some(Held::Module(child.clone()))
            };
            // `from . import conf` in a package's own file asks that file for the name again: nothing in
            // it but the submodule can answer.
            if !seen.insert((file.clone(), name.clone())) {
                return Ok(submodule());
            }
            let import_of = |path: &str, name: &str| {
                self.import_bindings
                    .get(path)
                    .and_then(|names| names.get(name))
            };
            let declared = |path: &str, name: &str| Held::Declared {
                path: path.to_string(),
                name: name.to_string(),
            };
            match self.settled(&file, &name) {
                None => {}
                Some(Some(Meaning::Imported {
                    name: original,
                    module: source,
                })) => {
                    module = Module::new(&file, &source);
                    name = original;
                    continue;
                }
                Some(Some(Meaning::Module { module })) => {
                    return Ok(Some(Held::Module(Module::new(&file, &module))));
                }
                Some(is) => return Ok(is.map(|_| declared(&file, &name))),
            }
            let held = match (import_of(&file, &name), self.declares(&file, &name)) {
                (Some(_), true) | (Some(None), _) => None,
                (None, true) => Some(declared(&file, &name)),
                (
                    Some(Some(ImportBinding {
                        module: Some(m), ..
                    })),
                    false,
                ) => Some(Held::Module(Module::new(&file, m))),
                (Some(Some(_)), false) => {
                    let mut entries = self.exports.get(&file).into_iter().flatten();
                    let from_import = entries.find_map(|e| match e {
                        ExtractedExport::Name {
                            name: n,
                            original,
                            source: Some(source),
                            ..
                        } if *n == name => Some((original, source)),
                        _ => None,
                    });
                    let Some((original, source)) = from_import else {
                        return Ok(None);
                    };
                    module = Module::new(&file, source);
                    name.clone_from(original);
                    continue;
                }
                (None, false) => match self.origin_of(&file, &name)? {
                    // Given by a star, whose own end has to hold no import of it.
                    Some(Origin::Declared { path, name }) => {
                        seen.insert((path.clone(), name.clone()));
                        import_of(&path, &name)
                            .is_none()
                            .then(|| declared(&path, &name))
                    }
                    Some(Origin::Symbol(_) | Origin::Namespace(_)) => None,
                    None if self.stars_are_known(&file) => submodule(),
                    None => None,
                },
            };
            return Ok(held);
        }
    }

    /// Whether every name the stars of a Python file give is known: each star's module is a file of
    /// the repo whose `__all__`, when it has one, is a plain list, and so are the stars of that file.
    fn stars_are_known(&self, file: &str) -> bool {
        let mut seen = HashSet::from([file.to_string()]);
        let mut ahead = vec![file.to_string()];
        while let Some(file) = ahead.pop() {
            for export in self.exports.get(&file).into_iter().flatten() {
                let ExtractedExport::Star { source } = export else {
                    continue;
                };
                let Some(given) = self.module_file(&file, source) else {
                    return false;
                };
                let built = self.exports.get(&given).is_some_and(|list| {
                    list.iter()
                        .any(|e| matches!(e, ExtractedExport::All { names: None }))
                });
                if built {
                    return false;
                }
                if seen.insert(given.clone()) {
                    ahead.push(given);
                }
            }
        }
        true
    }

    /// Whether a Python import binds a module, never a name of that module's own: `import conf`, and
    /// `from pkg import conf` when `pkg` gives nothing else under that name.
    fn takes_module(&self, from: &str, edge: &ExtractedEdge) -> bool {
        if edge.key.is_some() {
            return true;
        }
        edge.hint.as_deref().is_some_and(|spec| {
            let held = self.held(
                &Module::new(from, spec),
                &edge.dst_name,
                &mut HashSet::new(),
            );
            matches!(held, Ok(Some(Held::Module(_))))
        })
    }

    /// What `module.name` is, as an attribute of the module: what the module holds under that name.
    /// Loading a submodule of that name sets the attribute too, at a time no file says, so a name
    /// that is both is not proven; unless the module got it through that submodule, which was then
    /// loaded before the name was bound.
    fn attribute_of(&self, module: &Module, name: &str) -> Answer<Held> {
        let mut seen = HashSet::new();
        let Some(held) = self.held(module, name, &mut seen)? else {
            return Ok(None);
        };
        let child = module.child(name);
        let submodule = self
            .module_file(&module.from, &module.spec)
            .filter(|file| is_package_file(file))
            .and_then(|_| self.module_file(&child.from, &child.spec));
        let Some(submodule) = submodule else {
            return Ok(Some(held));
        };
        let is_it = match &held {
            Held::Module(m) => self.module_file(&m.from, &m.spec).as_ref() == Some(&submodule),
            Held::Declared { .. } => seen.iter().any(|(path, _)| *path == submodule),
        };
        Ok(is_it.then_some(held))
    }

    /// What the dotted name a Python member is reached through is: a module, or a name a module
    /// declares. None when the edge names no import for it, or its lookup is not proven.
    fn receiver(&self, from: &str, edge: &ExtractedEdge) -> Answer<Held> {
        match &edge.key {
            Some(path) if self.is_python(from) => self.reached(from, path),
            _ => Ok(None),
        }
    }

    /// What a path is, written in `from` as the module an import names, then each name looked up
    /// from there.
    fn reached(&self, from: &str, path: &[String]) -> Answer<Held> {
        let Some((spec, names)) = path.split_first() else {
            return Ok(None);
        };
        let mut at = Module::new(from, spec);
        for (i, name) in names.iter().enumerate() {
            match self.attribute_of(&at, name)? {
                Some(Held::Module(module)) => at = module,
                held if i + 1 == names.len() => return Ok(held),
                Some(Held::Declared { .. }) | None => return Ok(None),
            }
        }
        Ok(Some(Held::Module(at)))
    }

    /// The one function or class named `name` that starts on `line` of `from`, for a name its file
    /// binds inside a function or a class: no member of an object literal, which no name reaches.
    fn defined_at(&self, from: &str, name: &str, line: Option<&str>) -> Option<u64> {
        let at: Vec<u64> = self
            .named(name)
            .filter(|c| {
                c.callable()
                    && c.path == from
                    && !c.reach_is("member")
                    && c.line.map(|l| l.to_string()).as_deref() == line
            })
            .map(|c| c.id)
            .collect();
        sole(&at)
    }

    /// The variable, function or class a Python value reference names: one the file declares, by its
    /// line when it is bound inside a function or a class (`defined_at`); with
    /// a module in its hint, one that module gives, through its own imports to where it is declared;
    /// or one reached through a module's name, `conf.RATE`. A submodule is none of these:
    /// `from pkg import part` may name pkg/part.py itself.
    fn python_value(&self, from: &str, edge: &ExtractedEdge) -> Answer<u64> {
        let name = edge.dst_name.as_str();
        if edge.bound.as_deref() == Some("function") {
            return Ok(self.defined_at(from, name, edge.hint.as_deref()));
        }
        let held = if edge.key.is_some() {
            let Some(Held::Module(module)) = self.receiver(from, edge)? else {
                return Ok(None);
            };
            self.attribute_of(&module, name)?
        } else if let Some(spec) = edge.hint.as_deref() {
            self.held(&Module::new(from, spec), name, &mut HashSet::new())?
        } else {
            Some(Held::Declared {
                path: from.to_string(),
                name: name.to_string(),
            })
        };
        Ok(held.and_then(|held| self.declared_symbol(held, true)))
    }

    /// The Rust files only a test build has, whose every symbol is test code.
    pub fn only_in_tests(&self) -> HashSet<String> {
        self.rust_modules.only_in_tests()
    }

    /// Whether what the file `from` writes is all that may give the name of `edge`: not so where
    /// that rests on no `include!` taking the file in, and one does, or on a macro being the standard
    /// library's, and it may be another.
    pub fn holds_every_name(&self, from: &str, edge: &ExtractedEdge) -> bool {
        let rests = edge.unless_included.unwrap_or(0);
        let on_standard = rests & RESTS_ON_STANDARD != 0;
        (rests & 1 == 0 || !self.rust_modules.is_included(from))
            && (!on_standard || self.rust_modules.has_standard_macros(from))
    }

    /// The symbol a Rust value read, or a call, of the module at the path `module` names, `name`
    /// there. A read in a macro's input is of no tuple struct, whose name is as often written there as a
    /// type, and a call is of no constant of an inline module, as within a file.
    fn rust_value(
        &self,
        from: &str,
        module: &str,
        name: &str,
        edge: &ExtractedEdge,
    ) -> Option<u64> {
        let id = self.rust_modules.value_of(from, module, name)?;
        let found = self.candidate(id)?;
        let is_other = if edge.call == Some(1) {
            found.kind == labels::FIELD
        } else {
            edge.in_macro == Some(1) && found.kind == labels::TYPE
        };
        (!is_other).then_some(found.id)
    }

    /// The symbol a name a module holds is, when it is one: a function or a class, or with `data`
    /// a global variable too.
    fn declared_symbol(&self, held: Held, data: bool) -> Option<u64> {
        let Held::Declared { path, name } = held else {
            return None;
        };
        self.declaration_at(Some(Origin::Declared { path, name }), data)
    }

    /// Whether a call resolved to `target` makes an object of a class reached through its module,
    /// `conf.Shop()`, which the file that calls it cannot tell from a function.
    pub fn constructs(&self, edge: &ExtractedEdge, target: ResolvedTarget) -> bool {
        edge.call == Some(1)
            && edge.key.is_some()
            && edge.java.is_none()
            && self
                .by_id
                .get(&target.dst)
                .is_some_and(|&i| self.candidates[i].is_class())
    }

    /// The definition a name taken from a loaded module reaches through that module, as an import of
    /// it does; None when the module gives none, and for any other reference. While it is not known,
    /// the name is not to be read as it is without the module (`without_load`).
    pub fn loaded_definition(&self, from: &str, edge: &ExtractedEdge) -> Answer<ResolvedTarget> {
        if !is_loaded(edge) {
            return Ok(None);
        }
        let imported = ExtractedEdge {
            bound: Some("import".to_string()),
            ..edge.clone()
        };
        self.definition(from, &imported)
    }

    /// The definition `edge`, written in `from`, names on proof, or None, which a name not known is too.
    pub fn resolve(&self, from: &str, edge: &ExtractedEdge) -> Option<ResolvedTarget> {
        self.definition(from, edge).unwrap_or(None)
    }

    /// The function, method or class of the repo that the holder a call calls holds by default, as
    /// the file `from` gives it: what the call may run when nothing says what it runs.
    pub fn held_default(&self, from: &str, edge: &ExtractedEdge) -> Option<u64> {
        let value = &edge.held.as_ref()?.value;
        let default = self.resolve(from, value)?.dst;
        self.candidate(default)
            .is_some_and(Candidate::callable)
            .then_some(default)
    }

    /// What `resolve` gives, told apart from a name that is not known.
    fn definition(&self, from: &str, edge: &ExtractedEdge) -> Answer<ResolvedTarget> {
        let kind = edge.kind.as_str();
        if NAME_ONLY_EDGES.contains(&kind)
            || edge.several.is_some()
            || !self.holds_every_name(from, edge)
        {
            return Ok(None);
        }
        if is_go_package_edge(edge) {
            return Ok(exact(self.go.target(from, edge)));
        }
        if kind == "reads_config" {
            return Ok(exact(self.setting_target(from, edge)));
        }
        if edge.java.is_some() {
            return Ok(exact(self.java_target(from, edge)));
        }
        if let Some(access) = edge.field.as_deref() {
            return Ok(exact(self.c_field(from, &edge.dst_name, access)));
        }
        if FIELD_EDGES.contains(&kind) {
            return Ok(exact(self.field_target(from, edge)?));
        }
        if let Some(written) = edge.c.as_deref() {
            return Ok(exact(self.c_type(from, written)));
        }
        if kind == TYPE_USE && self.is_python(from) {
            return Ok(exact(self.python_type(from, edge)?));
        }
        if [TYPE_USE, IMPLEMENTS].contains(&kind) {
            return Ok(exact(self.type_target(from, edge)?));
        }
        if kind == "imports" {
            let file = self.import_target(from, edge, None).file;
            let Some(target) = file.filter(|t| !t.is_empty()) else {
                return Ok(None);
            };
            let hit = if builtins::is_script(&target) {
                self.exported_there(&target, &edge.dst_name)
            } else if self.takes_module(from, edge) {
                None
            } else {
                self.first_declared(&target, &edge.dst_name)
            };
            return Ok(exact(hit.or_else(|| self.modules.get(&target).copied())));
        }
        if kind == RE_EXPORT {
            let module = edge.hint.as_deref().and_then(|m| self.module_file(from, m));
            let Some(file) = module else {
                return Ok(None);
            };
            return Ok(exact(if edge.dst_name == WHOLE_MODULE {
                self.modules.get(&file).copied()
            } else {
                self.exported_symbol(&file, &edge.dst_name)?
            }));
        }
        if kind == "bundles" {
            return Ok(exact(self.modules.get(&edge.dst_name).copied()));
        }
        if let Some(path) = &edge.hint
            && [RUNS, READS_FILE].contains(&kind)
        {
            // The one file at that path: a runtime adds no ending to it. A file's use of itself says
            // nothing of another.
            let file = posix::join(&[posix::dirname(from).as_str(), path]);
            return Ok(exact(
                self.modules.get(&file).copied().filter(|_| file != from),
            ));
        }
        if kind == RUNS || kind == "sources" {
            return Ok(exact(self.script_target(&edge.dst_name).map(|(id, _)| id)));
        }
        if kind == VALUE_REFERENCE && self.is_python(from) {
            return Ok(exact(self.python_value(from, edge)?));
        }
        if let Some(module) = edge.hint.as_deref()
            && kind == VALUE_REFERENCE
            && from.ends_with(RUST_FILE)
        {
            return Ok(exact(self.rust_value(from, module, &edge.dst_name, edge)));
        }
        if edge.call == Some(1)
            && from.ends_with(RUST_FILE)
            && let Some([module, name]) = edge.key.as_deref()
        {
            return Ok(exact(self.rust_value(from, module, name, edge)));
        }
        // A JSX element names its component, which a const may hold (`const Card = memo(...)`): an
        // `instantiates` edge that is no call. A class's `extends` clause makes the same edge.
        let component = kind == "instantiates" && edge.call != Some(1) && builtins::is_script(from);
        // A call, a value reference or a component may name a global variable; a callable name alone may not.
        let call = edge.call == Some(1) || kind == VALUE_REFERENCE || component;
        let name = edge.dst_name.as_str();
        // A bare or imported name is never a class's method of that name. A call of it may name a global variable too.
        let declared: Vec<&Candidate> = self
            .named(name)
            .filter(|c| c.namable(call) && c.reach.is_none() && c.kind != labels::METHOD)
            .collect();
        let ids = |list: &[&Candidate]| list.iter().map(|c| c.id).collect::<Vec<u64>>();
        // A name called on a module, or a base named through one, is what the module holds, and
        // nothing else.
        let receiver = self.receiver(from, edge)?;
        if let Some(Held::Module(module)) = &receiver {
            let held = self.attribute_of(module, name)?;
            return Ok(exact(held.and_then(|h| self.declared_symbol(h, false))));
        }
        if is_module_base(edge) {
            return Ok(None);
        }
        // A name bound around the reference is looked up there first, and only there.
        match edge.bound.as_deref() {
            Some("value") => return Ok(None),
            Some(LOADED | LOADED_VARIABLE) => {
                let loaded = self.loaded_definition(from, edge)?;
                return match without_load(edge).filter(|_| loaded.is_none()) {
                    Some(plain) => self.definition(from, &plain),
                    None => Ok(loaded),
                };
            }
            Some("self") => {
                let Some(hint) = edge.hint.as_deref() else {
                    return Ok(None);
                };
                let cls = self.class_of(from, hint, Some(edge.line))?;
                let method = |cls| self.method_of(cls, name, kind == VALUE_REFERENCE).id();
                return Ok(exact(cls.and_then(method)));
            }
            Some("import") => {
                let Some(file) = self.import_target(from, edge, None).file else {
                    return Ok(None);
                };
                if self.is_several(&file, name) {
                    return Ok(exact(
                        self.declaration_at(self.origin_of(&file, name)?, call),
                    ));
                }
                let there: Vec<&Candidate> = declared
                    .iter()
                    .copied()
                    .filter(|c| c.path == file)
                    .collect();
                return Ok(exact(if there.is_empty() || builtins::is_script(&file) {
                    self.declaration_at(self.origin_of(&file, name)?, call)
                } else {
                    sole(&ids(&there))
                }));
            }
            Some("function") => {
                return Ok(exact(self.defined_at(from, name, edge.hint.as_deref())));
            }
            _ => {}
        }
        // A call on `this` outside a class it can name has nothing to look in.
        if edge.hint.as_deref() == Some("this") {
            return Ok(None);
        }
        // A method called on a class through its module, `conf.Shop.make()`.
        if let Some(held) = &receiver {
            let cls = self.held_class(held);
            return Ok(exact(
                cls.and_then(|cls| sole(&self.own_methods(cls, name))),
            ));
        }
        if let Some(hint) = edge.hint.as_deref() {
            // `ns.f()` on a whole module: `import * as ns from`, or a name imported from a file that
            // exports it as `export * as ns from`.
            let imported = self
                .import_bindings
                .get(from)
                .and_then(|names| names.get(hint))
                .and_then(Option::as_ref);
            if let Some(bound) = imported
                && let Some(file) = bound.file.as_deref().filter(|f| !f.is_empty())
                && let Some(module) = self.whole_module(file, &bound.name)?
            {
                return Ok(exact(
                    self.declaration_at(self.origin_of(&module, name)?, call),
                ));
            }
            // A receiver's type is only a name: the call resolves only when that name is proven to be
            // a class of this repo, defined in this file or imported from a file of it.
            let cls = self.class_of(from, hint, Some(edge.line))?;
            let method =
                |cls| self.one_method(&self.own_methods(cls, name), kind == VALUE_REFERENCE);
            return Ok(exact(cls.and_then(method)));
        }
        // A name the file declares twice names neither on proof.
        let same: Vec<&Candidate> = declared
            .iter()
            .copied()
            .filter(|c| c.path == from)
            .collect();
        // Data the file binds by an import as well is bound twice: neither is proof.
        if same.iter().any(|c| c.kind == labels::GLOBAL_VARIABLE)
            && self
                .import_bindings
                .get(from)
                .is_some_and(|names| names.contains_key(name))
        {
            return Ok(None);
        }
        if !same.is_empty() {
            return Ok(exact(sole(&ids(&same))));
        }
        // A function nested in another is resolved by its bare name from inside its parent, and only
        // when no other nested function of that name is in reach there.
        let nested: Vec<u64> = self
            .named(name)
            .filter(|c| {
                c.callable() && c.reach_is("nested") && c.path == from && c.holds(edge.line)
            })
            .map(|c| c.id)
            .collect();
        if nested.len() == 1 {
            return Ok(exact(Some(nested[0])));
        }
        // A name a TypeScript or JavaScript file imports is the one its import binds there, whatever
        // the imported file calls it.
        if builtins::is_script(from) {
            let bound = self
                .import_bindings
                .get(from)
                .and_then(|names| names.get(name));
            if let Some(bound) = bound {
                let Some((file, original)) = bound
                    .as_ref()
                    .and_then(|b| Some((b.file.as_deref()?, &b.name)))
                else {
                    return Ok(None);
                };
                return Ok(exact(
                    self.declaration_at(self.origin_of(file, original)?, call),
                ));
            }
        } else if let Some(via_import) = self.import_map.get(from).and_then(|names| names.get(name))
        {
            let direct: Vec<&Candidate> = declared
                .iter()
                .copied()
                .filter(|c| c.path == *via_import)
                .collect();
            let again = self.is_several(via_import, name);
            // A name the imported file re-exports resolves to where it is declared.
            return Ok(exact(if direct.is_empty() || again {
                self.declaration_at(self.origin_of(via_import, name)?, call)
            } else {
                sole(&ids(&direct))
            }));
        }
        let via_source = self
            .sourced
            .get(from)
            .into_iter()
            .flatten()
            .find_map(|p| declared.iter().find(|c| c.path == *p));
        Ok(exact(via_source.map(|c| c.id)))
    }
}

/// A name taken from a loaded module as it is when the module gives no definition of the repo: the
/// name the code writes, the file's own variable when one holds it, else a value nothing proves. None
/// for any other reference.
pub fn without_load(edge: &ExtractedEdge) -> Option<ExtractedEdge> {
    is_loaded(edge).then(|| {
        let of_file = edge.bound.as_deref() == Some(LOADED_VARIABLE);
        ExtractedEdge {
            dst_name: edge.local.clone().unwrap_or_else(|| edge.dst_name.clone()),
            // A member keeps its module, as a member of an import does.
            hint: edge.hint.clone().filter(|_| edge.local.is_none()),
            bound: (!of_file).then(|| "value".to_string()),
            local: None,
            ..edge.clone()
        }
    })
}

/// Where a call goes when it is not resolved: external when the language's lookup ends at one of
/// its built-ins that no file of the repo declares at its top level, or at an import of a module
/// that names no file of the repo and none of its own code; else unresolved.
pub fn call_state(
    resolver: &Resolver,
    from: &str,
    edge: &ExtractedEdge,
    target: Option<ResolvedTarget>,
) -> CallState {
    if target.is_some() {
        return CallState::Resolved;
    }
    match &edge.external {
        None if resolver.calls_builtin(from, edge) => CallState::External,
        None => CallState::Unresolved,
        Some(ExternalLookup::Builtin { name }) => {
            if resolver.declares_at_top(name) {
                CallState::Unresolved
            } else {
                CallState::External
            }
        }
        Some(ExternalLookup::Import { module, searched }) => {
            if resolver.is_package(from, module, searched.as_deref()) {
                CallState::External
            } else {
                CallState::Unresolved
            }
        }
    }
}

/// Why name-based resolution leaves a call unresolved, where it can tell: `outside-produced` when
/// its receiver is a value of a package the file imports, `no-declaration` when no symbol of the
/// repo has the called name; else None, counted as `not-stated`.
pub fn unresolved_reason(
    resolver: &Resolver,
    from: &str,
    edge: &ExtractedEdge,
) -> Option<&'static str> {
    if let Some(receiver) = edge.hint.as_deref()
        && resolver.of_package(from, receiver)
    {
        return Some("outside-produced");
    }
    let name = edge.dst_name.as_str();
    let is_name = !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '$');
    (is_name && !resolver.names(name)).then_some("no-declaration")
}

#[cfg(test)]
mod by_every_path;

#[cfg(test)]
mod tests {
    use super::*;
    use code_graph_extract::contract::HeldDefault;

    fn candidate(id: u64, path: &str, kind: &str, name: &str) -> Candidate {
        Candidate {
            id,
            path: path.to_string(),
            kind: kind.to_string(),
            qualified_name: name.to_string(),
            reach: None,
            within: None,
            parent: None,
            line: Some(1),
            makes_objects: None,
            bases: None,
            fields: None,
            data: None,
            getter: None,
            on_type: None,
            java: None,
        }
    }

    fn call(name: &str, line: u32) -> ExtractedEdge {
        ExtractedEdge {
            kind: "calls".to_string(),
            dst_name: name.to_string(),
            line,
            call: Some(1),
            ..ExtractedEdge::default()
        }
    }

    fn import(name: &str, spec: &str) -> ExtractedEdge {
        ExtractedEdge {
            kind: "imports".to_string(),
            dst_name: name.to_string(),
            hint: Some(spec.to_string()),
            ..ExtractedEdge::default()
        }
    }

    /// A resolver over files that export each name they declare.
    fn resolver(candidates: Vec<Candidate>, pending: &[(&str, ExtractedEdge)]) -> Resolver {
        let pending: Vec<Pending> = pending
            .iter()
            .map(|(from, edge)| Pending {
                from: from.to_string(),
                edge: edge.clone(),
            })
            .collect();
        let mut exports: HashMap<String, Vec<ExtractedExport>> = HashMap::new();
        for c in candidates.iter().filter(|c| c.path.ends_with(".ts")) {
            let own = exported(&c.qualified_name, &c.qualified_name, None);
            exports.entry(c.path.clone()).or_default().push(own);
        }
        Resolver::new(
            candidates,
            &pending,
            ImportConfig::default(),
            exports,
            &HashSet::new(),
        )
    }

    fn files() -> Vec<Candidate> {
        vec![
            candidate(0, "a.ts", labels::FILE, "a.ts"),
            candidate(1, "a.ts", labels::FUNCTION, "main"),
            candidate(2, "b.ts", labels::FILE, "b.ts"),
            candidate(3, "b.ts", labels::FUNCTION, "helper"),
            candidate(4, "a.ts", labels::FUNCTION, "local"),
        ]
    }

    fn member_call(name: &str, receiver: &str) -> ExtractedEdge {
        ExtractedEdge {
            hint: Some(receiver.to_string()),
            ..call(name, 2)
        }
    }

    #[test]
    fn a_built_in_method_on_a_receiver_of_its_type_is_external_unless_the_repo_declares_the_type() {
        let r = resolver(files(), &[]);
        // A receiver typed as the built-in, or a literal of it, is the built-in's.
        let get = member_call("get", "Map");
        assert_eq!(call_state(&r, "a.ts", &get, None), CallState::External);
        assert_eq!(
            call_state(&r, "a.ts", &member_call("get", "Map<string, number>"), None),
            CallState::External
        );
        for (method, receiver) in [
            ("startsWith", "\"x\""),
            ("trim", "`a${b}`"),
            ("join", "[a, b]"),
            ("test", "/a+/g"),
            ("toFixed", "1.5"),
            ("padStart", "String(i)"),
        ] {
            let edge = member_call(method, receiver);
            assert_eq!(
                call_state(&r, "a.ts", &edge, None),
                CallState::External,
                "{receiver}.{method}"
            );
        }
        // Only TypeScript and JavaScript calls are a built-in's.
        assert_eq!(call_state(&r, "a.py", &get, None), CallState::Unresolved);
        // A method the type does not have, and a receiver of no known type, prove nothing.
        assert_eq!(
            call_state(&r, "a.ts", &member_call("push", "Map"), None),
            CallState::Unresolved
        );
        assert_eq!(
            call_state(&r, "a.ts", &member_call("get", "seen"), None),
            CallState::Unresolved
        );
        // A class of the repo named as the built-in is the repo's.
        let mut declared = files();
        declared.push(candidate(5, "b.ts", "class", "Map"));
        let r = resolver(declared, &[]);
        assert_eq!(call_state(&r, "a.ts", &get, None), CallState::Unresolved);
    }

    #[test]
    fn a_method_on_a_value_of_a_package_is_outside_produced() {
        let r = resolver(files(), &[("a.ts", import("Database", "bun:sqlite"))]);
        let query = member_call("query", "Database");
        assert_eq!(call_state(&r, "a.ts", &query, None), CallState::Unresolved);
        assert_eq!(
            unresolved_reason(&r, "a.ts", &query),
            Some("outside-produced")
        );
        // A name imported from a file of the repo is not a package's.
        let r = resolver(files(), &[("a.ts", import("helper", "./b"))]);
        assert_eq!(
            unresolved_reason(&r, "a.ts", &member_call("helper", "helper")),
            None
        );
    }

    #[test]
    fn a_holder_s_default_is_the_function_method_or_class_it_names() {
        let mut candidates = files();
        candidates.push(candidate(7, "a.ts", labels::FUNCTION, "send"));
        candidates.push(candidate(8, "a.ts", labels::GLOBAL_VARIABLE, "limit"));
        let r = resolver(candidates, &[]);
        let holding = |value: Option<&str>| ExtractedEdge {
            bound: Some("value".to_string()),
            held: value.map(|name| {
                Box::new(HeldDefault {
                    rule: "parameter".to_string(),
                    value: value_reference(name, 2),
                })
            }),
            ..call("run", 3)
        };
        assert_eq!(r.held_default("a.ts", &holding(Some("send"))), Some(7));
        // Data, a name of nothing, and no default.
        assert_eq!(r.held_default("a.ts", &holding(Some("limit"))), None);
        assert_eq!(r.held_default("a.ts", &holding(Some("gone"))), None);
        assert_eq!(r.held_default("a.ts", &holding(None)), None);
        // The call itself stays unresolved.
        assert_eq!(r.resolve("a.ts", &holding(Some("send"))), None);
    }

    #[test]
    fn a_name_no_symbol_of_the_repo_has_is_no_declaration() {
        let r = resolver(files(), &[]);
        assert_eq!(
            unresolved_reason(&r, "a.ts", &call("frobnicate", 2)),
            Some("no-declaration")
        );
        assert_eq!(
            unresolved_reason(&r, "a.py", &member_call("frobnicate", "x")),
            Some("no-declaration")
        );
        // A name the repo declares elsewhere, and a callee that is no name, state none.
        assert_eq!(unresolved_reason(&r, "a.ts", &call("helper", 2)), None);
        assert_eq!(unresolved_reason(&r, "a.ts", &call("(a || b)", 2)), None);
    }

    #[test]
    fn a_bare_name_defined_elsewhere_stays_unresolved() {
        let r = resolver(files(), &[]);
        assert_eq!(r.resolve("a.ts", &call("helper", 2)), None);
        assert_eq!(
            call_state(&r, "a.ts", &call("helper", 2), None),
            CallState::Unresolved
        );
    }

    #[test]
    fn the_same_file_and_an_import_are_proof() {
        let r = resolver(files(), &[("a.ts", import("helper", "./b"))]);
        assert_eq!(r.resolve("a.ts", &call("local", 2)), exact(Some(4)));
        assert_eq!(r.resolve("a.ts", &call("helper", 2)), exact(Some(3)));
        assert_eq!(r.resolve("a.ts", &import("helper", "./b")), exact(Some(3)));
        assert_eq!(r.unresolved_imports, 0);
    }

    #[test]
    fn an_import_never_reaches_a_name_inside_the_file_s_code() {
        // In m.py and m.ts, `outer` holds a class `Box` before the file's own, and `part` is a method.
        let file_of = |at: u64, path: &str| {
            let held = |id: u64, kind: &str, name: &str, parent: u64| Candidate {
                parent: Some(at + parent),
                ..candidate(at + id, path, kind, name)
            };
            vec![
                file(at, path),
                held(1, labels::FUNCTION, "outer", 0),
                held(2, labels::TYPE, "Box", 1),
                held(3, labels::TYPE, "Box", 0),
                held(4, labels::METHOD, "Box.part", 3),
            ]
        };
        let candidates = [file_of(0, "m.py"), file_of(10, "m.ts")].concat();
        let r = resolver(candidates, &[]);
        let of = |from, name, spec| r.resolve(from, &import(name, spec)).map(|t| t.dst);
        assert_eq!(of("a.py", "Box", "m"), Some(3));
        assert_eq!(of("a.py", "part", "m"), Some(0));
        assert_eq!(of("a.ts", "Box", "./m"), Some(13));
        assert_eq!(of("a.ts", "part", "./m"), Some(10));
    }

    fn exported(name: &str, original: &str, source: Option<&str>) -> ExtractedExport {
        ExtractedExport::Name {
            name: name.to_string(),
            original: original.to_string(),
            source: source.map(str::to_string),
            target: None,
        }
    }

    /// `main` of a.ts reads `Local`, a default import of `spec`: the ids its import and its use
    /// reach, over b.ts, which declares `helper`, and the files and exports given.
    fn default_import_of(
        spec: &str,
        more: Vec<Candidate>,
        exports: Vec<(&str, Vec<ExtractedExport>)>,
    ) -> (Option<u64>, Option<u64>, Option<u64>) {
        let edge = ExtractedEdge {
            local: Some("Local".to_string()),
            ..import("default", spec)
        };
        let mut candidates = files();
        candidates.extend(more);
        let r = Resolver::new(
            candidates,
            &[Pending {
                from: "a.ts".to_string(),
                edge: edge.clone(),
            }],
            ImportConfig::default(),
            exports
                .into_iter()
                .map(|(path, list)| (path.to_string(), list))
                .collect(),
            &HashSet::new(),
        );
        (
            r.resolve("a.ts", &edge).map(|t| t.dst),
            r.re_exported_definition("a.ts", &edge),
            r.resolve("a.ts", &call("Local", 2)).map(|t| t.dst),
        )
    }

    fn file(id: u64, path: &str) -> Candidate {
        candidate(id, path, labels::FILE, path)
    }

    #[test]
    fn a_default_import_reaches_the_symbol_the_default_export_names() {
        let direct = vec![("b.ts", vec![exported("default", "helper", None)])];
        assert_eq!(
            default_import_of("./b", vec![], direct),
            (Some(2), Some(3), Some(3))
        );
        // Through two files and two names, and past one file twice.
        let chain = vec![
            ("c.ts", vec![exported("default", "Named", Some("./d"))]),
            (
                "d.ts",
                vec![
                    exported("Named", "default", Some("./e")),
                    exported("inner", "helper", Some("./b")),
                ],
            ),
            ("e.ts", vec![exported("default", "inner", Some("./d"))]),
            ("b.ts", vec![exported("helper", "helper", None)]),
        ];
        let more = vec![file(5, "c.ts"), file(6, "d.ts"), file(7, "e.ts")];
        assert_eq!(
            default_import_of("./c", more, chain),
            (Some(5), Some(3), Some(3))
        );
        // The signatures of an overloaded function export the one name.
        let overloaded = vec![exported("default", "helper", None); 2];
        assert_eq!(
            default_import_of("./b", vec![], vec![("b.ts", overloaded)]),
            (Some(2), Some(3), Some(3))
        );
    }

    #[test]
    fn a_default_import_with_no_proof_reaches_the_file_alone() {
        // No name exported as the default, not even a key of an object named so.
        let key = Candidate {
            reach: Some("member".to_string()),
            ..candidate(5, "b.ts", labels::FUNCTION, "default")
        };
        assert_eq!(
            default_import_of("./b", vec![key], vec![]),
            (Some(2), None, None)
        );
        // A star never gives the default export.
        let star = vec![
            (
                "c.ts",
                vec![ExtractedExport::Star {
                    source: "./b".to_string(),
                }],
            ),
            ("b.ts", vec![exported("default", "helper", None)]),
        ];
        assert_eq!(
            default_import_of("./c", vec![file(5, "c.ts")], star),
            (Some(5), None, None)
        );
        // A cycle ends, and two names under one default give neither.
        let cycle = vec![
            ("c.ts", vec![exported("default", "default", Some("./d"))]),
            ("d.ts", vec![exported("default", "default", Some("./c"))]),
        ];
        assert_eq!(
            default_import_of("./c", vec![file(5, "c.ts"), file(6, "d.ts")], cycle),
            (Some(5), None, None)
        );
        let two = vec![(
            "b.ts",
            vec![
                exported("default", "helper", None),
                exported("default", "other", None),
            ],
        )];
        assert_eq!(
            default_import_of(
                "./b",
                vec![candidate(5, "b.ts", labels::FUNCTION, "other")],
                two
            ),
            (Some(2), None, None)
        );
    }

    fn value_reference(name: &str, line: u32) -> ExtractedEdge {
        ExtractedEdge {
            kind: VALUE_REFERENCE.to_string(),
            dst_name: name.to_string(),
            line,
            ..ExtractedEdge::default()
        }
    }

    #[test]
    fn a_value_reference_names_a_global_variable_a_bare_name_does_not() {
        let mut all = files();
        all.push(candidate(5, "b.ts", labels::GLOBAL_VARIABLE, "CHECKS"));
        all.push(candidate(6, "a.ts", labels::GLOBAL_VARIABLE, "LOCAL_TABLE"));
        let r = resolver(all, &[("a.ts", import("CHECKS", "./b"))]);
        assert_eq!(
            r.resolve("a.ts", &value_reference("CHECKS", 2)),
            exact(Some(5))
        );
        assert_eq!(
            r.resolve("a.ts", &value_reference("LOCAL_TABLE", 2)),
            exact(Some(6))
        );
        assert_eq!(
            r.resolve("a.ts", &value_reference("local", 2)),
            exact(Some(4))
        );
        // The same name written as no call and no value reference names no variable.
        let named = ExtractedEdge {
            kind: "calls".to_string(),
            ..value_reference("LOCAL_TABLE", 2)
        };
        assert_eq!(r.resolve("a.ts", &named), None);
        assert!(PROOF_ONLY_EDGES.contains(&VALUE_REFERENCE));
    }

    #[test]
    fn a_member_of_a_python_module_is_what_the_module_holds() {
        let import = |module: &str| ExtractedEdge {
            key: Some(vec![module.to_string()]),
            ..import(module, module)
        };
        let member = |name: &str, key: &[&str], call: bool| ExtractedEdge {
            kind: if call { "calls" } else { VALUE_REFERENCE }.to_string(),
            dst_name: name.to_string(),
            hint: Some("m".to_string()),
            call: call.then_some(1),
            key: Some(key.iter().map(|k| k.to_string()).collect()),
            ..Default::default()
        };
        let class = |id, path: &str, name: &str| Candidate {
            makes_objects: Some(1),
            ..candidate(id, path, labels::TYPE, name)
        };
        let resolver = resolver(
            vec![
                file(1, "a.py"),
                file(2, "shop/__init__.py"),
                file(3, "shop/conf.py"),
                candidate(4, "shop/conf.py", labels::GLOBAL_VARIABLE, "RATE"),
                candidate(5, "shop/conf.py", labels::FUNCTION, "total"),
                class(6, "shop/conf.py", "Shop"),
                class(7, "shop/conf.py", "conf"),
                candidate(8, "shop/conf.py", labels::METHOD, "conf.flag"),
                file(9, "shop/part.py"),
                candidate(10, "shop/__init__.py", labels::FUNCTION, "part"),
            ],
            &[("a.py", import("shop.conf"))],
        );
        let to = |edge: &ExtractedEdge| resolver.resolve("a.py", edge).map(|t| t.dst);
        for key in [&["shop.conf"][..], &["shop", "conf"]] {
            assert_eq!(to(&member("RATE", key, false)), Some(4));
            assert_eq!(to(&member("total", key, true)), Some(5));
            let shop = member("Shop", key, true);
            assert_eq!(to(&shop), Some(6));
            assert!(resolver.constructs(&shop, resolver.resolve("a.py", &shop).unwrap()));
            // A variable is read and not called, and the class `conf` is not the module.
            assert_eq!(to(&member("RATE", key, true)), None);
            assert_eq!(to(&member("flag", key, true)), None);
            assert_eq!(to(&member("missing", key, false)), None);
        }
        // A base is the class the module holds, and one that is none is kept nowhere.
        let base = |name: &str, key: &[&str]| ExtractedEdge {
            kind: "instantiates".to_string(),
            ..member(name, key, false)
        };
        assert_eq!(to(&base("Shop", &["shop.conf"])), Some(6));
        assert_eq!(to(&base("RATE", &["shop.conf"])), None);
        assert_eq!(to(&base("flag", &["shop.conf", "conf"])), None);
        assert!(proof_only(&base("Shop", &["shop.conf"])));
        assert!(!proof_only(&member("Shop", &["shop.conf"], true)));
        // A method called on a class the module holds is the class's own.
        assert_eq!(to(&member("flag", &["shop.conf", "conf"], true)), Some(8));
        assert_eq!(to(&member("flag", &["shop.conf", "Shop"], true)), None);
        assert_eq!(to(&member("flag", &["shop.conf", "RATE"], true)), None);
        // A submodule is no value, nor is a name that may be one.
        assert_eq!(to(&member("conf", &["shop"], false)), None);
        assert_eq!(to(&member("part", &["shop"], false)), None);
        assert_eq!(to(&member("part", &["shop"], true)), None);
    }

    #[test]
    fn a_jsx_element_names_a_component_a_const_holds() {
        let mut all = files();
        all.push(candidate(5, "b.ts", labels::GLOBAL_VARIABLE, "Card"));
        let r = resolver(all, &[("a.ts", import("Card", "./b"))]);
        let element = ExtractedEdge {
            kind: "instantiates".to_string(),
            ..value_reference("Card", 2)
        };
        assert_eq!(r.resolve("a.ts", &element), exact(Some(5)));
    }

    #[test]
    fn an_import_through_a_re_exporting_file_reaches_the_definition() {
        let by_name = |name: &str, original: &str, source: Option<&str>| ExtractedExport::Name {
            name: name.to_string(),
            original: original.to_string(),
            source: source.map(str::to_string),
            target: None,
        };
        let star = |source: &str| ExtractedExport::Star {
            source: source.to_string(),
        };
        let mut all = files();
        for (id, path, kind, name) in [
            (5, "b.ts", labels::TYPE, "Shape"),
            (6, "index.ts", labels::FILE, "index.ts"),
            (7, "c.ts", labels::FILE, "c.ts"),
            (8, "c.ts", labels::FUNCTION, "helper"),
            (9, "stars.ts", labels::FILE, "stars.ts"),
        ] {
            all.push(candidate(id, path, kind, name));
        }
        let exports = HashMap::from([
            (
                "index.ts".to_string(),
                vec![
                    by_name("Shape", "Shape", Some("./b")),
                    by_name("renamed", "helper", Some("./b")),
                ],
            ),
            ("stars.ts".to_string(), vec![star("./b"), star("./c")]),
            (
                "b.ts".to_string(),
                vec![
                    by_name("Shape", "Shape", None),
                    by_name("helper", "helper", None),
                ],
            ),
            ("c.ts".to_string(), vec![by_name("helper", "helper", None)]),
        ]);
        let r = Resolver::new(all, &[], ImportConfig::default(), exports, &HashSet::new());
        let through = |name, file| r.re_exported_definition("a.ts", &import(name, file));
        assert_eq!(through("Shape", "./index"), Some(5));
        assert_eq!(through("renamed", "./index"), Some(3));
        assert_eq!(through("Shape", "./stars"), Some(5));
        // Two stars give the name; the named file declares it itself; the name is nowhere.
        assert_eq!(through("helper", "./stars"), None);
        assert_eq!(through("helper", "./b"), None);
        assert_eq!(through("gone", "./index"), None);
        // The import still resolves to the file it names.
        assert_eq!(
            r.resolve("a.ts", &import("Shape", "./index")),
            exact(Some(6))
        );
    }

    #[test]
    fn a_member_of_a_namespace_import_is_the_module_s_export_and_a_re_export_ends_where_it_is_declared()
     {
        let mut all = files();
        for (id, path, kind, name) in [
            (5, "index.ts", labels::FILE, "index.ts"),
            (6, "b.ts", labels::FUNCTION, "own"),
        ] {
            all.push(candidate(id, path, kind, name));
        }
        let export = |name: &str, original: &str, source: Option<&str>| ExtractedExport::Name {
            name: name.to_string(),
            original: original.to_string(),
            source: source.map(str::to_string),
            target: None,
        };
        let star = ExtractedExport::Star {
            source: "./b".to_string(),
        };
        let exports = HashMap::from([
            (
                "index.ts".to_string(),
                vec![export("renamed", "helper", Some("./b")), star],
            ),
            ("b.ts".to_string(), vec![export("helper", "helper", None)]),
        ]);
        let whole = ExtractedEdge {
            local: Some("ns".to_string()),
            ..import(WHOLE_MODULE, "./index")
        };
        let pending = [Pending {
            from: "a.ts".to_string(),
            edge: whole.clone(),
        }];
        let config = ImportConfig::default();
        let r = Resolver::new(all, &pending, config, exports, &HashSet::new());
        let member = |name: &str| ExtractedEdge {
            hint: Some("ns".to_string()),
            ..call(name, 2)
        };
        assert_eq!(r.resolve("a.ts", &whole), exact(Some(5)));
        assert_eq!(r.resolve("a.ts", &member("helper")), exact(Some(3)));
        assert_eq!(r.resolve("a.ts", &member("renamed")), exact(Some(3)));
        // A name the module declares and does not export is no member of it.
        assert_eq!(r.resolve("a.ts", &member("own")), None);
        let given = |name: &str, module: &str| {
            let edge = ExtractedEdge {
                kind: RE_EXPORT.to_string(),
                ..import(name, module)
            };
            assert!(proof_only(&edge));
            r.resolve("a.ts", &edge)
        };
        assert_eq!(given(WHOLE_MODULE, "./index"), exact(Some(5)));
        assert_eq!(given("renamed", "./index"), exact(Some(3)));
        assert_eq!(given("gone", "./index"), None);
        assert_eq!(given("helper", "pkg"), None);
    }

    #[test]
    fn a_missing_relative_import_is_counted() {
        let r = resolver(files(), &[("a.ts", import("gone", "./missing"))]);
        assert_eq!(r.unresolved_imports, 1);
        assert_eq!(r.resolve("a.ts", &call("gone", 2)), None);
    }

    #[test]
    fn a_relative_import_of_a_folder_names_its_index_file() {
        let files: HashSet<String> = ["index.ts", "src.ts", "src/index.ts", "src/a.ts", "lib/b.ts"]
            .map(str::to_string)
            .into();
        for (from, spec, file) in [
            ("main.ts", "./", Some("index.ts")),
            ("main.ts", ".", Some("index.ts")),
            ("main.ts", "./src", Some("src.ts")),
            ("main.ts", "./src/", Some("src/index.ts")),
            ("main.ts", "./src/.", Some("src/index.ts")),
            ("src/a.ts", "./", Some("src/index.ts")),
            ("src/a.ts", ".", Some("src/index.ts")),
            ("src/a.ts", "../", Some("index.ts")),
            ("src/a.ts", "..", Some("index.ts")),
            ("src/x/c.ts", "..", Some("src/index.ts")),
            ("src/x/c.ts", "../../", Some("index.ts")),
            ("main.ts", "./lib/", None),
            ("lib/b.ts", ".", None),
            ("main.ts", "../", None),
            ("main.ts", "..", None),
            ("src/a.ts", "../../", None),
        ] {
            assert_eq!(
                resolve_import(from, Some(spec), &files).as_deref(),
                file,
                "{spec} in {from}"
            );
        }
    }

    #[test]
    fn a_nested_function_is_named_only_inside_its_parent() {
        let mut nested = candidate(5, "a.ts", labels::FUNCTION, "inner");
        nested.reach = Some("nested".to_string());
        nested.within = Some([10, 20]);
        let mut all = files();
        all.push(nested);
        let r = resolver(all, &[]);
        assert_eq!(r.resolve("a.ts", &call("inner", 15)), exact(Some(5)));
        assert_eq!(r.resolve("a.ts", &call("inner", 25)), None);
    }

    #[test]
    fn a_builtin_is_external_unless_a_file_declares_it() {
        let mut edge = call("print", 2);
        edge.external = Some(ExternalLookup::builtin("print"));
        let r = resolver(files(), &[]);
        assert_eq!(call_state(&r, "a.ts", &edge, None), CallState::External);
        edge.external = Some(ExternalLookup::builtin("helper"));
        assert_eq!(call_state(&r, "a.ts", &edge, None), CallState::Unresolved);
    }

    #[test]
    fn short_names_and_python_imports() {
        assert_eq!(short_name(labels::METHOD, "a.Box.open"), "open");
        assert_eq!(short_name(labels::FUNCTION, "a.b"), "a.b");
        assert_eq!(short_name(labels::SELECTOR, ".w-1.5"), "w-1.5");
        assert_eq!(short_name(labels::SELECTOR, "#main"), "main");
        let files: HashSet<String> = ["pkg/__init__.py", "pkg/util.py"]
            .iter()
            .map(|f| f.to_string())
            .collect();
        assert_eq!(
            resolve_python_import("pkg/x.py", Some(".util"), &files).as_deref(),
            Some("pkg/util.py")
        );
        assert_eq!(
            resolve_python_import("x.py", Some("pkg"), &files).as_deref(),
            Some("pkg/__init__.py")
        );
        assert_eq!(resolve_python_import("x.py", Some("..up"), &files), None);
    }

    fn loaded(name: &str, spec: &str, local: Option<&str>, bound: &str) -> ExtractedEdge {
        ExtractedEdge {
            hint: Some(spec.to_string()),
            bound: Some(bound.to_string()),
            local: local.map(str::to_string),
            ..call(name, 1)
        }
    }

    #[test]
    fn a_name_taken_from_a_loaded_module_is_that_modules() {
        let edge = loaded("helper", "./b", Some("h"), LOADED);
        let resolver = resolver(files(), &[("a.ts", edge.clone())]);
        let found = resolver.resolve("a.ts", &edge).expect("a target");
        assert_eq!(found.dst, 3);
        // The file's other code does not see the name.
        assert!(resolver.resolve("a.ts", &call("h", 2)).is_none());
    }

    #[test]
    fn a_loaded_name_no_file_gives_is_what_the_file_holds() {
        let own = loaded("other", "pkg", Some("main"), LOADED_VARIABLE);
        let inner = loaded("other", "pkg", Some("main"), LOADED);
        let resolver = resolver(files(), &[("a.ts", own.clone())]);
        let found = resolver.resolve("a.ts", &own).expect("the file's own");
        assert_eq!(found.dst, 1);
        assert_eq!(resolver.loaded_definition("a.ts", &own), Ok(None));
        assert!(resolver.resolve("a.ts", &inner).is_none());
    }

    #[test]
    fn a_load_of_an_unknown_path_is_an_unresolved_import() {
        let load = ExtractedEdge {
            bound: Some("import".to_string()),
            ..import("name", UNKNOWN_PATH)
        };
        assert_eq!(resolver(files(), &[("a.ts", load)]).unresolved_imports, 1);
    }

    #[test]
    fn a_name_reaches_what_the_module_exports_under_it() {
        // b.ts declares `helper` and `safe`, and c.ts gives every name of b.ts.
        let reached = |from_b: Vec<ExtractedExport>, spec: &str| {
            let mut candidates = files();
            candidates.push(candidate(5, "b.ts", labels::FUNCTION, "safe"));
            candidates.push(file(6, "c.ts"));
            let load = loaded("helper", spec, Some("helper"), LOADED);
            let named = import("helper", spec);
            let star = ExtractedExport::Star {
                source: "./b".to_string(),
            };
            let r = Resolver::new(
                candidates,
                &[Pending {
                    from: "a.ts".to_string(),
                    edge: named.clone(),
                }],
                ImportConfig::default(),
                HashMap::from([
                    ("b.ts".to_string(), from_b),
                    ("c.ts".to_string(), vec![star]),
                ]),
                &HashSet::new(),
            );
            let loaded = r.resolve("a.ts", &load).map(|t| t.dst);
            assert_eq!(r.resolve("a.ts", &call("helper", 2)).map(|t| t.dst), loaded);
            assert_eq!(r.re_exported_definition("a.ts", &named), loaded);
            loaded
        };
        for spec in ["./b", "./c"] {
            assert_eq!(
                reached(vec![exported("helper", "safe", None)], spec),
                Some(5)
            );
            assert_eq!(reached(vec![exported("safe", "safe", None)], spec), None);
            assert_eq!(reached(vec![], spec), None);
        }
    }

    #[test]
    fn a_function_written_in_place_is_the_one_an_import_reaches() {
        // b.ts declares `helper`, and exports another `helper` that no name of the file reaches.
        let mut candidates = files();
        let mut member = candidate(5, "b.ts", labels::FUNCTION, "helper");
        member.reach = Some("member".to_string());
        candidates.push(member);
        let named = import("helper", "./b");
        let reached = |target: usize| {
            let in_place = ExtractedExport::Name {
                name: "helper".to_string(),
                original: "helper".to_string(),
                source: None,
                target: Some(target),
            };
            let r = Resolver::new(
                candidates.clone(),
                &[Pending {
                    from: "a.ts".to_string(),
                    edge: named.clone(),
                }],
                ImportConfig::default(),
                HashMap::from([("b.ts".to_string(), vec![in_place])]),
                &HashSet::new(),
            );
            assert_eq!(r.re_exported_definition("a.ts", &named), None);
            let call = r.resolve("a.ts", &call("helper", 2)).map(|t| t.dst);
            (r.resolve("a.ts", &named).map(|t| t.dst), call)
        };
        assert_eq!(reached(5), (Some(5), Some(5)));
        // One that is no candidate leaves the import at the file.
        let (import, call) = reached(99);
        assert!(import.is_some_and(|id| {
            id != 5
                && candidates
                    .iter()
                    .any(|c| c.id == id && c.kind == labels::FILE)
        }));
        assert_eq!(call, None);
    }

    #[test]
    fn a_read_is_settled_by_a_type_that_declares_the_member_as_data() {
        let names = |names: &[&str]| Some(names.iter().map(|n| n.to_string()).collect());
        let typed = |id, path: &str, name: &str, data: &[&str], bases: &[&str]| Candidate {
            data: names(data),
            bases: names(bases),
            ..candidate(id, path, labels::TYPE, name)
        };
        let resolver = resolver(
            vec![
                file(1, "a.ts"),
                file(2, "b.ts"),
                typed(3, "a.ts", "Own", &["status"], &["Below"]),
                typed(4, "b.ts", "Below", &["code"], &[]),
                typed(5, "b.ts", "Package", &["size"], &["Missing"]),
                typed(6, "a.ts", "Circle", &[], &["Circle"]),
                typed(7, "a.ts", "Twice", &["one"], &[]),
                typed(8, "a.ts", "Twice", &["two"], &[]),
                typed(9, "a.ts", "Held", &["status"], &[]),
                candidate(10, "a.ts", labels::GLOBAL_VARIABLE, "Held"),
                Candidate {
                    makes_objects: Some(1),
                    fields: names(&["late"]),
                    ..typed(11, "a.ts", "Shop", &["open"], &["Own"])
                },
                Candidate {
                    parent: Some(11),
                    ..candidate(12, "a.ts", labels::METHOD, "Shop.status")
                },
            ],
            &[
                ("a.ts", import("Below", "./b")),
                ("a.ts", import("Package", "./b")),
            ],
        );
        for (receiver, member, settled) in [
            ("Own", "status", true),
            ("Own", "code", true),
            ("Own", "other", false),
            ("Below", "code", true),
            ("Package", "size", true),
            // A base outside the repo may declare it as a method.
            ("Package", "other", false),
            ("Circle", "status", false),
            ("Twice", "two", true),
            ("Shop", "open", true),
            ("Shop", "code", true),
            ("Shop", "status", false),
            ("Shop", "late", false),
            // A value of the type's name is what a receiver written so is.
            ("Held", "status", false),
            ("Unknown", "status", false),
        ] {
            let read = ExtractedEdge {
                hint: Some(receiver.to_string()),
                ..value_reference(member, 1)
            };
            assert_eq!(
                resolver.reads_data("a.ts", &read),
                settled,
                "{receiver}.{member}"
            );
            let untyped = ExtractedEdge {
                bound: Some("value".to_string()),
                ..read
            };
            assert!(!resolver.reads_data("a.ts", &untyped));
        }
    }

    #[test]
    fn a_name_that_holds_a_module_is_what_the_module_is_as_a_whole() {
        // b.ts gives `helper`, its variable that holds c.ts, whose own `whole` is private to it.
        let mut candidates = files();
        candidates.push(file(5, "c.ts"));
        candidates.push(candidate(6, "c.ts", labels::FUNCTION, "whole"));
        let named = import("helper", "./b");
        let reached = |from_c: Vec<ExtractedExport>| {
            let held = ExtractedExport::Held {
                name: "helper".to_string(),
                original: "helper".to_string(),
                source: "./c".to_string(),
            };
            let r = Resolver::new(
                candidates.clone(),
                &[Pending {
                    from: "a.ts".to_string(),
                    edge: named.clone(),
                }],
                ImportConfig::default(),
                HashMap::from([
                    ("b.ts".to_string(), vec![held]),
                    ("c.ts".to_string(), from_c),
                ]),
                &HashSet::new(),
            );
            r.resolve("a.ts", &call("helper", 2)).map(|t| t.dst)
        };
        assert_eq!(
            reached(vec![exported(WHOLE_EXPORT, "whole", None)]),
            Some(6)
        );
        // The variable itself, when the module names no one symbol, or gives it by a star.
        let star = ExtractedExport::Star {
            source: "./b".to_string(),
        };
        for from_c in [vec![], vec![exported("whole", "whole", None)], vec![star]] {
            assert_eq!(reached(from_c), Some(3));
        }
    }

    /// Runs `check` on a stack far smaller than the main thread's 8 MB.
    fn on_a_small_stack(check: impl FnOnce() + Send + 'static) {
        std::thread::Builder::new()
            .stack_size(256 * 1024)
            .spawn(check)
            .expect("a thread")
            .join()
            .expect("the check passes");
    }

    fn star(source: String) -> ExtractedExport {
        ExtractedExport::Star { source }
    }

    /// A resolver over `count` files that export what `exports` gives for each, where f0 declares `f`.
    fn exporting(
        count: usize,
        ending: &str,
        exports: impl Fn(usize) -> Vec<ExtractedExport>,
    ) -> Resolver {
        let path = |i: usize| format!("f{i}.{ending}");
        let mut candidates: Vec<Candidate> = (0..count).map(|i| file(i as u64, &path(i))).collect();
        candidates.push(candidate(count as u64, &path(0), labels::FUNCTION, "f"));
        Resolver::new(
            candidates,
            &[],
            ImportConfig::default(),
            (0..count).map(|i| (path(i), exports(i))).collect(),
            &HashSet::new(),
        )
    }

    fn declared_in(path: &str) -> Answer<Origin> {
        Ok(Some(Origin::Declared {
            path: path.to_string(),
            name: "f".to_string(),
        }))
    }

    #[test]
    fn files_that_each_export_every_other_one_are_followed_once() {
        let r = exporting(40, "ts", |i| {
            let others = (0..40).filter(|&j| j != i);
            let mut list: Vec<_> = others.map(|j| star(format!("./f{j}"))).collect();
            if i == 0 {
                list.push(exported("f", "f", None));
            }
            list
        });
        for i in 0..40 {
            assert_eq!(r.origin_of(&format!("f{i}.ts"), "f"), declared_in("f0.ts"));
            assert_eq!(r.origin_of(&format!("f{i}.ts"), "nobody"), Ok(None));
        }
    }

    /// A resolver over files that each have stars of the files listed; one with no star declares `a`.
    fn starring(files: &[(String, Vec<String>)], pending: &[Pending]) -> Resolver {
        let ending = |path: &str| path.rsplit_once('.').expect("an ending").1.to_string();
        let mut candidates = Vec::new();
        let mut exports = HashMap::new();
        for (path, stars) in files {
            candidates.push(file(candidates.len() as u64, path));
            if stars.is_empty() {
                let id = candidates.len() as u64;
                candidates.push(candidate(id, path, labels::FUNCTION, "a"));
                exports.insert(path.clone(), vec![exported("a", "a", None)]);
            } else {
                let dots = if ending(path) == "py" { "." } else { "./" };
                let of = |to: &String| star(format!("{dots}{to}"));
                exports.insert(path.clone(), stars.iter().map(of).collect());
            }
        }
        let config = ImportConfig::default();
        Resolver::new(candidates, pending, config, exports, &HashSet::new())
    }

    #[test]
    fn a_star_beside_a_cycle_too_large_to_settle_gives_no_answer() {
        // f0 to f9 each have a star of all the others, f1 one of x too, and f0 of y and z.
        let mut files: Vec<(String, Vec<String>)> = (0..10)
            .map(|i| {
                let others = (0..10).filter(|&j| j != i).map(|j| format!("f{j}"));
                let own: &[&str] = match i {
                    0 => &["y", "z"],
                    1 => &["x"],
                    _ => &[],
                };
                let own = own.iter().map(|name| name.to_string());
                (format!("f{i}.ts"), others.chain(own).collect())
            })
            .collect();
        files.push((
            "top.ts".to_string(),
            vec!["f1".to_string(), "w".to_string()],
        ));
        for end in ["w", "x", "y", "z"] {
            files.push((format!("{end}.ts"), vec![]));
        }
        let imported = Pending {
            from: "use.ts".to_string(),
            edge: import("a", "./top"),
        };
        let r = starring(&files, &[imported]);
        assert_eq!(r.resolve("use.ts", &call("a", 2)), None);
        // Two stars of f0 settle it with no path walked.
        assert_eq!(r.origin_of("f0.ts", "a"), Ok(None));
        for file in ["f1.ts", "f2.ts", "top.ts"] {
            assert_eq!(r.origin_of(file, "a"), Err(NotKnown), "{file}");
        }
    }

    /// `starring` over two files that have stars of each other, in which c1 gives `a` from x and c0
    /// gives none, with the files `more`; no step is left to follow them unless `steps` says so.
    fn cut(
        ending: &str,
        more: &[(&str, &[&str])],
        steps: usize,
        pending: &[(&str, ExtractedEdge)],
    ) -> Resolver {
        let cycle: [(&str, &[&str]); 5] = [
            ("c0", &["c1", "y", "z"]),
            ("c1", &["c0", "x"]),
            ("x", &[]),
            ("y", &[]),
            ("z", &[]),
        ];
        let files: Vec<(String, Vec<String>)> = cycle
            .iter()
            .chain(more)
            .map(|(name, stars)| {
                let stars = stars.iter().map(|star| star.to_string()).collect();
                (format!("{name}.{ending}"), stars)
            })
            .collect();
        let pending: Vec<Pending> = pending
            .iter()
            .map(|(from, edge)| Pending {
                from: from.to_string(),
                edge: edge.clone(),
            })
            .collect();
        let mut r = starring(&files, &pending);
        r.cycle_steps_max = steps;
        r
    }

    /// The path of what `edge` in `from` resolves to.
    fn path_of<'a>(r: &'a Resolver, from: &str, edge: &ExtractedEdge) -> Option<&'a str> {
        let target = r.resolve(from, edge)?;
        r.candidate(target.dst).map(|c| c.path.as_str())
    }

    #[test]
    fn a_script_s_name_that_is_not_known_takes_no_other_definition() {
        let top: &[(&str, &[&str])] = &[("top", &["c1", "w"]), ("w", &[]), ("use", &[])];
        let named = |name: &str, spec: &str| ("use.ts", import(name, spec));
        let load = |spec: &str| loaded("a", spec, Some("a"), LOADED_VARIABLE);
        for (steps, of_c1) in [(0, None), (CYCLE_STEPS_MAX, Some("x.ts"))] {
            // An import of the name, straight from the cycle and through a file with another star.
            for (spec, expected) in [("./c1", of_c1), ("./top", None)] {
                let imported = import("a", spec);
                let direct = cut("ts", top, steps, &[("other.ts", imported.clone())]);
                assert_eq!(path_of(&direct, "other.ts", &call("a", 2)), expected);
                let again = direct.re_exported_definition("other.ts", &imported);
                assert_eq!(again.is_some(), expected.is_some());
            }
            // use.ts has an `a` of its own, which a name loaded from a module that gives none is.
            let r = cut("ts", top, steps, &[named("a", "./c1")]);
            assert_eq!(path_of(&r, "use.ts", &load("./c1")), of_c1);
            let known = r.loaded_definition("use.ts", &load("./c1"));
            assert_eq!(known.is_ok(), of_c1.is_some());
        }
        let r = cut("ts", top, CYCLE_STEPS_MAX, &[]);
        assert_eq!(path_of(&r, "use.ts", &load("./c0")), Some("use.ts"));
    }

    #[test]
    fn a_python_name_that_is_not_known_takes_no_star_and_no_submodule() {
        // The package's stars give `a`, and it has a submodule pkg/a.py too.
        let more: &[(&str, &[&str])] = &[
            ("top", &["c1", "w"]),
            ("w", &[]),
            ("pkg/__init__", &[".c1"]),
            ("pkg/a", &[".w"]),
        ];
        let at = |steps| cut("py", more, steps, &[("use.py", import("a", ".top"))]);
        let held = |r: &Resolver, spec: &str| {
            r.held(&Module::new("use.py", spec), "a", &mut HashSet::new())
        };
        let value = |spec: &str| ExtractedEdge {
            hint: Some(spec.to_string()),
            ..value_reference("a", 2)
        };
        let r = at(0);
        assert_eq!(path_of(&r, "use.py", &call("a", 2)), None);
        for spec in [".c1", ".top", ".pkg"] {
            assert_eq!(held(&r, spec), Err(NotKnown), "{spec}");
            assert_eq!(path_of(&r, "use.py", &value(spec)), None, "{spec}");
        }
        let r = at(CYCLE_STEPS_MAX);
        assert_eq!(path_of(&r, "use.py", &value(".c1")), Some("x.py"));
        assert_eq!(path_of(&r, "use.py", &value(".pkg")), Some("x.py"));
        assert_eq!(held(&r, ".top"), Ok(None));
    }

    #[test]
    fn a_parent_class_that_is_not_known_leaves_the_member_unproven() {
        let names = |names: &[&str]| Some(names.iter().map(|n| n.to_string()).collect());
        let class = |id, path: &str, name: &str, bases: &[&str]| Candidate {
            makes_objects: Some(1),
            bases: names(bases),
            ..candidate(id, path, labels::TYPE, name)
        };
        let method = |id, parent, path: &str, name: &str| Candidate {
            parent: Some(parent),
            ..candidate(id, path, labels::METHOD, name)
        };
        // use.ts has `class Child extends a, Other`; x, y and z each declare a class `a`, and
        // use.ts an interface `a` of its own too.
        let at = |steps| {
            let base = cut("ts", &[], steps, &[("use.ts", import("a", "./c1"))]);
            let mut candidates = base.candidates.clone();
            for c in &mut candidates {
                if c.kind == labels::FUNCTION {
                    c.kind = labels::TYPE.to_string();
                    c.makes_objects = Some(1);
                }
            }
            candidates.extend([
                file(100, "use.ts"),
                class(101, "use.ts", "Child", &["a", "Other"]),
                class(102, "use.ts", "Other", &[]),
                method(103, 102, "use.ts", "Other.m"),
                Candidate {
                    data: names(&["d"]),
                    ..candidate(104, "use.ts", labels::TYPE, "a")
                },
            ]);
            let imported = Pending {
                from: "use.ts".to_string(),
                edge: import("a", "./c1"),
            };
            let config = ImportConfig::default();
            let exports = base.exports.clone();
            let mut r = Resolver::new(candidates, &[imported], config, exports, &HashSet::new());
            r.cycle_steps_max = steps;
            r
        };
        let on_this = ExtractedEdge {
            bound: Some("self".to_string()),
            ..member_call("m", "Child")
        };
        let read = ExtractedEdge {
            hint: Some("a".to_string()),
            ..value_reference("d", 2)
        };
        let r = at(0);
        assert_eq!(r.class_of("use.ts", "a", None), Err(NotKnown));
        assert_eq!(r.resolve("use.ts", &on_this), None);
        assert!(!r.reads_data("use.ts", &read));
        let r = at(CYCLE_STEPS_MAX);
        assert_eq!(path_of(&r, "use.ts", &on_this), Some("use.ts"));
        let parent = r.class_of("use.ts", "a", None);
        assert_eq!(parent.map(|c| c.map(|c| c.path.as_str())), Ok(Some("x.ts")));
        // The class of x is what the receiver is typed as, and it declares no such data.
        assert!(!r.reads_data("use.ts", &read));
    }

    #[test]
    fn a_chain_of_re_exports_of_any_length_reaches_the_definition() {
        on_a_small_stack(|| {
            const LAST: usize = 10_000;
            let by_name = |i: usize, before: String| match i {
                0 => exported("f", "f", None),
                _ => exported("f", "f", Some(&before)),
            };
            let starred = |i: usize, before: String| match i {
                0 => exported("f", "f", None),
                _ => star(before),
            };
            let before = |i: usize| format!("./f{}", i.saturating_sub(1));
            for r in [
                exporting(LAST + 1, "ts", |i| vec![by_name(i, before(i))]),
                exporting(LAST + 1, "ts", |i| vec![starred(i, before(i))]),
            ] {
                assert_eq!(
                    r.origin_of(&format!("f{LAST}.ts"), "f"),
                    declared_in("f0.ts")
                );
            }
            // In Python, by the lookup of what a module holds too.
            let module = Module::new("a.py", &format!(".f{LAST}"));
            let r = exporting(LAST + 1, "py", |i| match i {
                0 => vec![],
                _ => vec![star(format!(".f{}", i - 1))],
            });
            assert_eq!(
                r.origin_of(&format!("f{LAST}.py"), "f"),
                declared_in("f0.py")
            );
            assert_eq!(r.held(&module, "nobody", &mut HashSet::new()), Ok(None));
            let imports: Vec<Pending> = (1..=LAST)
                .map(|i| Pending {
                    from: format!("f{i}.py"),
                    edge: import("f", &format!(".f{}", i - 1)),
                })
                .collect();
            let mut r = Resolver::new(
                r.candidates,
                &imports,
                ImportConfig::default(),
                HashMap::new(),
                &HashSet::new(),
            );
            r.exports = (1..=LAST)
                .map(|i| {
                    (
                        format!("f{i}.py"),
                        vec![exported("f", "f", Some(&format!(".f{}", i - 1)))],
                    )
                })
                .collect();
            assert_eq!(
                r.held(&module, "f", &mut HashSet::new()),
                Ok(Some(Held::Declared {
                    path: "f0.py".to_string(),
                    name: "f".to_string()
                }))
            );
        });
    }

    /// Classes C0, C1 and so on of one file, each with the bases `bases` gives; C0 holds the method
    /// `m`, the field `x` and the data `d`.
    fn inheriting(count: usize, bases: impl Fn(usize) -> Vec<usize>) -> Resolver {
        let mut candidates: Vec<Candidate> = (0..count)
            .map(|i| Candidate {
                makes_objects: Some(1),
                bases: Some(bases(i).iter().map(|b| format!("C{b}")).collect()),
                data: (i == 0).then(|| vec!["d".to_string()]),
                ..candidate(i as u64, "a.ts", labels::TYPE, &format!("C{i}"))
            })
            .collect();
        for (id, kind, name) in [
            (count, labels::METHOD, "C0.m"),
            (count + 1, labels::FIELD, "C0.x"),
        ] {
            candidates.push(Candidate {
                parent: Some(0),
                ..candidate(id as u64, "a.ts", kind, name)
            });
        }
        resolver(candidates, &[])
    }

    #[test]
    fn a_chain_of_classes_of_any_length_gives_what_the_first_holds() {
        on_a_small_stack(|| {
            const LAST: usize = 10_000;
            let r = inheriting(LAST + 1, |i| i.checked_sub(1).into_iter().collect());
            let last = &r.candidates[LAST];
            assert_eq!(
                r.method_of(last, "m", false),
                Member::Found(LAST as u64 + 1)
            );
            assert_eq!(r.field_of(last, "x"), Member::Found(LAST as u64 + 2));
            assert_eq!(r.method_of(last, "nobody", false), Member::Absent);
            assert!(r.declares_data(vec![last], "d"));
        });
    }

    #[test]
    fn classes_that_share_their_parents_level_by_level_are_looked_in_once() {
        // Two classes a level, each with both of the level above.
        let r = inheriting(201, |i| match i {
            0 => vec![],
            1 | 2 => vec![0],
            _ => vec![(i - 1) / 2 * 2 - 1, (i - 1) / 2 * 2],
        });
        let last = &r.candidates[200];
        assert_eq!(r.method_of(last, "m", false), Member::Found(201));
        assert_eq!(r.field_of(last, "x"), Member::Found(202));
        assert_eq!(r.method_of(last, "nobody", false), Member::Absent);
    }

    #[test]
    fn a_python_method_read_as_a_value_is_the_one_a_call_there_runs() {
        let class = |id: u64, name: &str, bases: &[&str], data: &[&str]| Candidate {
            makes_objects: Some(1),
            bases: Some(bases.iter().map(|b| b.to_string()).collect()),
            data: Some(data.iter().map(|d| d.to_string()).collect()),
            ..candidate(id, "a.py", labels::TYPE, name)
        };
        let method = |id: u64, name: &str, parent: u64| Candidate {
            parent: Some(parent),
            ..candidate(id, "a.py", labels::METHOD, name)
        };
        let of = resolver(
            vec![
                class(0, "A", &[], &["total"]),
                method(1, "A.run", 0),
                method(2, "A.total", 0),
                class(3, "B", &["A"], &[]),
                class(4, "C", &["A"], &["run"]),
                class(5, "D", &["Outside"], &[]),
            ],
            &[],
        );
        let access =
            |name: &str, class: &str, bound: Option<&str>, no_value: Option<u32>| ExtractedEdge {
                kind: FIELD_EDGES[0].to_string(),
                dst_name: name.to_string(),
                line: 9,
                hint: Some(class.to_string()),
                bound: bound.map(str::to_string),
                no_value,
                ..ExtractedEdge::default()
            };
        let read = |name: &str, class: &str, bound: Option<&str>| {
            of.method_read("a.py", &access(name, class, bound, None))
        };
        let target = access("run", "A", None, Some(1));
        assert_eq!(of.method_read("a.py", &target), None);
        assert_eq!(read("run", "A", Some("self")), Some(1));
        assert_eq!(read("run", "B", Some("self")), Some(1));
        assert_eq!(read("run", "A", None), Some(1));
        assert_eq!(read("run", "B", None), None);
        assert_eq!(read("run", "C", Some("self")), None);
        assert_eq!(read("run", "D", Some("self")), None);
        assert_eq!(read("total", "B", Some("self")), None);
        assert_eq!(read("run", "A", Some("value")), None);
        assert!(of.is_plain_method(1) && !of.is_plain_method(2) && !of.is_plain_method(0));
    }
}
