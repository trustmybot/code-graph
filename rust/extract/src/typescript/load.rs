//! The modules a TypeScript or JavaScript file loads by a call, `import(p)` or `require(p)`: the
//! path of each when the file itself gives it or names the constants of other files it is made of
//! (paths.rs), and the names the file takes from the module. A `require` that Node's `createRequire`
//! makes for the file itself counts as the module system's. The same reading of paths serves the
//! files it runs and reads (files.rs).
use std::cell::{OnceCell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use tree_sitter::Node;

use super::paths::{By, Value, is_made, make, relative};
use super::scope::{Binder, LoadedNames, ReceiverTypes, pattern_names};
use super::strings::unescaped;
use super::{FileNames, VALUE_WRAPPERS, field, import_type, is_plus, key_text, named, text};
use crate::contract::WHOLE_MODULE;
use crate::js::{clip, one_line};
use crate::tree16::{Source16, children, descendants_of_type};

/// The longest the text of a path that cannot be known is kept.
pub(super) const UNKNOWN_TEXT_MAX: usize = 80;
/// What a name of the file holds of a module it loads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Taken {
    /// The module itself, as `m` in `const m = await import(p)`.
    Module { module: String },
    /// The module's export `name`; `of_file` when a variable of the file itself holds it.
    Name {
        module: String,
        name: String,
        of_file: bool,
    },
}

/// A name a load imports, and the plain name of the file that holds it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadedName {
    pub name: String,
    pub local: Option<String>,
}

/// One load: its module as an import statement would write it, or as the text of what the path is
/// made of when another file gives a part (`Value::as_hint`), or none when the path cannot be known;
/// the path as the code writes it; and the names the load takes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Load {
    /// Whether it is an `import()`, which gives a promise of its module.
    pub(super) import: bool,
    pub module: Option<String>,
    pub written: String,
    pub names: Vec<LoadedName>,
}

/// How the walk reads the code around loads whose paths other files give a part of: as if each path
/// were known, and once more as if one were not.
#[derive(Debug, Default)]
pub struct Unfinished {
    /// The path read as unknown.
    unknown: RefCell<Option<String>>,
    /// The paths something asked about, each once.
    asked: RefCell<Vec<String>>,
}

impl Unfinished {
    /// Whether the load of `module` is read as one of an unknown path.
    pub fn is_unknown(&self, module: &str) -> bool {
        if !is_made(module) {
            return false;
        }
        if self.unknown.borrow().as_deref() == Some(module) {
            return true;
        }
        self.ask(module);
        false
    }

    /// Notes that what is written now rests on `path`.
    pub fn ask(&self, path: &str) {
        let mut asked = self.asked.borrow_mut();
        if !asked.iter().any(|a| a == path) {
            asked.push(path.to_string());
        }
    }

    /// The paths asked about since the last call.
    pub fn take_asked(&self) -> Vec<String> {
        self.asked.take()
    }

    /// The path read as unknown now.
    pub fn unknown(&self) -> Option<String> {
        self.unknown.borrow().clone()
    }

    pub fn set_unknown(&self, path: Option<String>) {
        *self.unknown.borrow_mut() = path;
    }
}

/// A node through the parentheses and type assertions around it.
pub(super) fn bare(node: Node<'_>) -> Node<'_> {
    let mut at = node;
    while VALUE_WRAPPERS.contains(&at.kind()) {
        let mut parts = named(at).into_iter().filter(|c| c.kind() != "comment");
        let inner = if at.kind() == "type_assertion" {
            parts.next_back()
        } else {
            parts.next()
        };
        match inner {
            Some(inner) => at = inner,
            None => break,
        }
    }
    at
}

/// The outermost of the parentheses and type assertions around a node, else the node.
pub(super) fn wrapped_whole(node: Node<'_>) -> Node<'_> {
    let mut at = node;
    while let Some(up) = at
        .parent()
        .filter(|up| VALUE_WRAPPERS.contains(&up.kind()) && bare(*up).id() == bare(at).id())
    {
        at = up;
    }
    at
}

/// Whether the statement of a declarator exports what it declares.
pub(super) fn is_exported(declarator: Node<'_>) -> bool {
    declarator
        .parent()
        .and_then(|statement| statement.parent())
        .is_some_and(|p| p.kind() == "export_statement")
}

/// The arguments of a call or a `new`, past comments.
pub(super) fn arguments_of(call: Node<'_>) -> Vec<Node<'_>> {
    field(call, "arguments")
        .filter(|a| a.kind() == "arguments")
        .map(|a| {
            named(a)
                .into_iter()
                .filter(|c| c.kind() != "comment")
                .collect()
        })
        .unwrap_or_default()
}

/// The loads of one file and the names it holds of them.
pub struct Loads<'t, 's> {
    src: &'s Source16,
    root: Node<'t>,
    /// Each load, by its call.
    by_call: HashMap<Node<'t>, Load>,
    /// What each name holds, by the declarator or the parameter that binds it.
    held: HashMap<(usize, String), Taken>,
    names: HashSet<String>,
    /// The names an assignment, an update or a loop writes, wherever in the file.
    written: HashSet<String>,
    /// The module each import statement's name comes from, and its name there.
    imported: HashMap<String, (String, String)>,
    modules: HashMap<String, String>,
    /// The names of `modules` that hold the whole module, `m` in `import * as m from`.
    namespaces: HashSet<String>,
    pub unfinished: Rc<Unfinished>,
    /// The value of each constant already read; none while it is being read.
    constants: RefCell<HashMap<usize, Option<Value>>>,
    /// Whether the array each constant holds, by its declarator, stays as it is written (files.rs).
    pub(super) unchanged: RefCell<HashMap<usize, bool>>,
    /// The nodes that write each name, read once.
    uses: OnceCell<HashMap<String, Vec<Node<'t>>>>,
}

impl<'t, 's> Loads<'t, 's> {
    pub fn new(
        src: &'s Source16,
        root: Node<'t>,
        types: &ReceiverTypes<'t, 's>,
        file: &FileNames,
        imported: &HashMap<String, (String, String)>,
        typed: bool,
    ) -> Self {
        let mut loads = Self {
            src,
            root,
            by_call: HashMap::new(),
            held: HashMap::new(),
            names: HashSet::new(),
            written: written_names(src, root),
            imported: imported.clone(),
            modules: file.imports.clone(),
            namespaces: descendants_of_type(root, &["namespace_import"])
                .into_iter()
                .flat_map(named)
                .filter(|n| n.kind() == "identifier")
                .map(|n| text(src, n))
                .collect(),
            unfinished: Rc::default(),
            constants: RefCell::default(),
            unchanged: RefCell::default(),
            uses: OnceCell::new(),
        };
        let all = descendants_of_type(root, &["call_expression"]);
        let mut calls = Vec::new();
        for call in &all {
            let Some(function) = field(*call, "function") else {
                continue;
            };
            let import = function.kind() == "import";
            let loading = if import {
                !in_a_type(src, *call, typed)
            } else {
                function.kind() == "identifier"
                    && text(src, function) == "require"
                    && loads.is_free(function, "require", types)
            };
            if let Some(path) = arguments_of(*call).first().filter(|_| loading) {
                calls.push((*call, *path, import));
            }
        }
        // A literal's module first: a path may be made with a `join` that `require("path")` gives,
        // and a `require` with the `createRequire` that `require("module")` gives.
        let is_plain = |(_, path, _): &(Node<'t>, Node<'t>, bool)| bare(*path).kind() == "string";
        let (plain, mut made): (Vec<_>, Vec<_>) = calls.into_iter().partition(is_plain);
        loads.add_all(plain, types);
        let (plain, more): (Vec<_>, Vec<_>) = loads
            .calls_of_created(&all, types)
            .into_iter()
            .partition(is_plain);
        if !plain.is_empty() {
            loads.add_all(plain, types);
        }
        made.extend(more);
        // A path may be made of a name a pattern takes from a module, so what holds one is read before.
        loads.add_all(made, types);
        loads
    }

    /// Records each of these loads, its call, its path and whether it is an `import()`; then what the
    /// names given a module hold, those of a namespace import too, which needs no load.
    fn add_all(&mut self, calls: Vec<(Node<'t>, Node<'t>, bool)>, types: &ReceiverTypes<'t, 's>) {
        for (call, path, import) in calls {
            self.add(call, path, import, types);
        }
        self.hold_again(self.root, types);
    }

    /// The calls among `calls` of a `require` that Node's `createRequire` makes for this file, which
    /// is the module system's: of a variable that holds one for good, or of the one just made.
    fn calls_of_created(
        &self,
        calls: &[Node<'t>],
        types: &ReceiverTypes<'t, 's>,
    ) -> Vec<(Node<'t>, Node<'t>, bool)> {
        let created: HashSet<Node<'t>> = calls
            .iter()
            .copied()
            .filter(|call| self.creates_own_require(*call, types))
            .collect();
        if created.is_empty() {
            return Vec::new();
        }
        let is_created = |function: Node<'t>| {
            if function.kind() != "identifier" {
                return created.contains(&bare(function));
            }
            let name = text(self.src, function);
            let Binder::Node(declarator) = types.binder(function, &name) else {
                return false;
            };
            // A parameter's default is no proof of what it holds.
            declarator.kind() == "variable_declarator"
                && field(declarator, "name").is_some_and(|n| n.kind() == "identifier")
                && self.keeps_value(declarator, &name)
                && field(declarator, "value").is_some_and(|v| created.contains(&bare(v)))
        };
        calls
            .iter()
            .filter(|call| field(**call, "function").is_some_and(is_created))
            .filter_map(|call| Some((*call, *arguments_of(*call).first()?, false)))
            .collect()
    }

    /// Whether `call` is one of Node's `createRequire` for this file, by `import.meta.url`,
    /// `import.meta.filename` or `__filename`.
    fn creates_own_require(&self, call: Node<'t>, types: &ReceiverTypes<'t, 's>) -> bool {
        let creates = field(call, "function")
            .and_then(|callee| self.library_name(bare(callee), "module", types))
            .is_some_and(|name| name == "createRequire");
        let Some(file) = arguments_of(call).first().map(|f| bare(*f)) else {
            return false;
        };
        let named = match file.kind() {
            "identifier" => text(self.src, file) == "__filename",
            "member_expression" => {
                field(file, "object").is_some_and(|o| bare(o).kind() == "meta_property")
            }
            _ => false,
        };
        creates
            && named
            && self
                .value(file, types)
                .is_some_and(|v| v == Value::own_url() || v == Value::own_file())
    }

    /// Records what each declarator holds that is given a name which holds a module already, as
    /// `const { a } = m` and `const n = m` are.
    fn hold_again(&mut self, root: Node<'t>, types: &ReceiverTypes<'t, 's>) {
        if self.namespaces.is_empty() && self.names.is_empty() {
            return;
        }
        for declarator in descendants_of_type(root, &["variable_declarator"]) {
            if let Some(value) = field(declarator, "value").map(bare)
                && value.kind() == "identifier"
                && let Some(pattern) = field(declarator, "name")
                && let Some(module) = self.whole_module(value, types)
            {
                self.hold(declarator, pattern, &module, of_file(declarator));
            }
        }
    }

    /// The module the name at `node` holds as a whole: a namespace import, or a variable given one.
    pub(super) fn whole_module(
        &self,
        node: Node<'t>,
        types: &ReceiverTypes<'t, 's>,
    ) -> Option<String> {
        let name = text(self.src, node);
        if self.namespaces.contains(&name) {
            let module = self.modules.get(&name)?;
            return self.is_import(node, types).then(|| module.clone());
        }
        match self.held_by(node, types)? {
            Taken::Module { module } => Some(module.clone()),
            Taken::Name { .. } => None,
        }
    }

    /// Whether the name at `node` is the one an import statement binds, which nothing nearer hides.
    pub(super) fn is_import(&self, node: Node<'t>, types: &ReceiverTypes<'t, 's>) -> bool {
        let name = text(self.src, node);
        self.modules.contains_key(&name) && types.binder(node, &name) == Binder::Free
    }

    /// Whether what a declarator is given is followed through the plain name it binds: a module that
    /// name holds for good, in this file alone.
    pub(super) fn follows(&self, declarator: Node<'t>, types: &ReceiverTypes<'t, 's>) -> bool {
        field(declarator, "name").is_some_and(|name| {
            !is_exported(declarator)
                && name.kind() == "identifier"
                && self.whole_module(name, types).is_some()
        })
    }

    /// Whether an import statement binds `name` to a whole module.
    pub(super) fn is_namespace(&self, name: &str) -> bool {
        self.namespaces.contains(name)
    }

    /// Whether nothing in the file binds `name` where `node` reads it.
    pub(super) fn is_free(
        &self,
        node: Node<'t>,
        name: &str,
        types: &ReceiverTypes<'t, 's>,
    ) -> bool {
        !self.modules.contains_key(name) && types.binder(node, name) == Binder::Free
    }

    /// The module `value` is as a whole, when it is a `require(p)` of a path that is known.
    pub(super) fn required(&self, value: Node<'_>) -> Option<String> {
        let load = self.by_call.get(&value)?;
        load.module.clone().filter(|_| !load.import)
    }

    fn add(&mut self, call: Node<'t>, path: Node<'t>, import: bool, types: &ReceiverTypes<'t, 's>) {
        let written = clip(&one_line(&text(self.src, path)), UNKNOWN_TEXT_MAX);
        let module = self.value(path, types).and_then(|v| match v {
            Value::Text(t) => (!t.is_empty()).then_some(t),
            Value::Path(p) | Value::Url(p) => relative(&p),
            made => Some(made.as_hint()),
        });
        let names = module
            .as_deref()
            .map_or_else(Vec::new, |m| self.take(call, import, m, types));
        let load = Load {
            import,
            module,
            written,
            names,
        };
        self.by_call.insert(call, load);
    }

    /// Records what the code around a load holds of its module, and gives the names it imports: the
    /// module as a whole unless the load is only taken apart.
    fn take(
        &mut self,
        call: Node<'t>,
        import: bool,
        module: &str,
        types: &ReceiverTypes<'t, 's>,
    ) -> Vec<LoadedName> {
        let whole = vec![LoadedName {
            name: WHOLE_MODULE.to_string(),
            local: None,
        }];
        let mut at = wrapped_whole(call);
        if import {
            match at.parent() {
                Some(up) if up.kind() == "await_expression" => at = wrapped_whole(up),
                Some(up) if up.kind() == "array" => {
                    return self.take_of_all(at, up, module, types).unwrap_or(whole);
                }
                Some(up) => {
                    let Some(binder) = then_parameter(self.src, at, up) else {
                        return whole;
                    };
                    let pattern = field(binder, "pattern").unwrap_or(binder);
                    return self.hold(binder, pattern, module, false).unwrap_or(whole);
                }
                None => return whole,
            }
        }
        let Some(up) = at.parent() else {
            return whole;
        };
        if up.kind() == "variable_declarator" && field(up, "value") == Some(at) {
            let pattern = field(up, "name");
            return pattern
                .and_then(|p| self.hold(up, p, module, of_file(up)))
                .unwrap_or(whole);
        }
        let Some(name) = member_name(self.src, up).filter(|_| field(up, "object") == Some(at))
        else {
            return whole;
        };
        let member = wrapped_whole(up);
        let held_by = member
            .parent()
            .filter(|d| d.kind() == "variable_declarator" && field(*d, "value") == Some(member))
            .and_then(|d| Some((d, field(d, "name").filter(|n| n.kind() == "identifier")?)));
        let local = held_by.map(|(declarator, local)| {
            let local = text(self.src, local);
            self.hold_name(declarator, &local, module, &name, of_file(declarator));
            local
        });
        vec![LoadedName { name, local }]
    }

    /// The names `const [{ a }, m] = await Promise.all([import(p), import(q)])` takes from the load
    /// `at`, an element of the array `list`: those of the pattern at its place.
    fn take_of_all(
        &mut self,
        at: Node<'t>,
        list: Node<'t>,
        module: &str,
        types: &ReceiverTypes<'t, 's>,
    ) -> Option<Vec<LoadedName>> {
        let call = wrapped_whole(list).parent()?.parent()?;
        let callee = field(call, "function").filter(|_| call.kind() == "call_expression")?;
        let object = field(callee, "object").filter(|o| o.kind() == "identifier")?;
        let all = member_name(self.src, callee)? == "all"
            && text(self.src, object) == "Promise"
            && self.is_free(object, "Promise", types)
            && arguments_of(call).first().copied().map(bare) == Some(list);
        let awaited = wrapped_whole(call)
            .parent()
            .filter(|up| all && up.kind() == "await_expression")?;
        let held = wrapped_whole(awaited);
        let declarator = held
            .parent()
            .filter(|d| d.kind() == "variable_declarator" && field(*d, "value") == Some(held))?;
        let places = field(declarator, "name").filter(|n| n.kind() == "array_pattern")?;
        let place = elements_of(list).iter().position(|e| *e == Some(at))?;
        let pattern = elements_of(places).into_iter().nth(place)??;
        self.hold(declarator, pattern, module, of_file(declarator))
    }

    fn hold_name(
        &mut self,
        binder: Node<'t>,
        local: &str,
        module: &str,
        name: &str,
        of_file: bool,
    ) {
        self.names.insert(local.to_string());
        self.held.insert(
            (binder.id(), local.to_string()),
            Taken::Name {
                module: module.to_string(),
                name: name.to_string(),
                of_file,
            },
        );
    }

    /// Records what `pattern`, bound by `binder` to a module, holds of it. The names it takes, when
    /// it takes only names. A name with a default may hold the default, so it is imported and
    /// holds nothing.
    fn hold(
        &mut self,
        binder: Node<'t>,
        pattern: Node<'t>,
        module: &str,
        of_file: bool,
    ) -> Option<Vec<LoadedName>> {
        if pattern.kind() == "identifier" {
            let name = text(self.src, pattern);
            self.names.insert(name.clone());
            let module = module.to_string();
            self.held
                .insert((binder.id(), name), Taken::Module { module });
            return None;
        }
        if pattern.kind() != "object_pattern" {
            return None;
        }
        let mut names = Vec::new();
        let mut only_names = true;
        for part in named(pattern) {
            let (name, local) = match part.kind() {
                "comment" => continue,
                "shorthand_property_identifier_pattern" => {
                    let name = text(self.src, part);
                    (name.clone(), Some(name))
                }
                "object_assignment_pattern" => match field(part, "left") {
                    Some(left) => (text(self.src, left), None),
                    None => continue,
                },
                "pair_pattern" => {
                    let Some(key) = field(part, "key")
                        .filter(|k| ["property_identifier", "string"].contains(&k.kind()))
                    else {
                        only_names = false;
                        continue;
                    };
                    let local = field(part, "value")
                        .filter(|v| v.kind() == "identifier")
                        .map(|v| text(self.src, v));
                    (key_text(self.src, key), local)
                }
                _ => {
                    only_names = false;
                    continue;
                }
            };
            if let Some(local) = &local {
                self.hold_name(binder, local, module, &name, of_file);
            }
            names.push(LoadedName { name, local });
        }
        if !only_names {
            names.push(LoadedName {
                name: WHOLE_MODULE.to_string(),
                local: None,
            });
        }
        (!names.is_empty()).then_some(names)
    }

    /// The source of the file.
    pub(super) fn src(&self) -> &'s Source16 {
        self.src
    }

    /// The nodes of the file that write `name` as a value.
    pub(super) fn uses_of(&self, name: &str) -> &[Node<'t>] {
        let uses = self.uses.get_or_init(|| {
            let mut uses: HashMap<String, Vec<Node<'t>>> = HashMap::new();
            for node in
                descendants_of_type(self.root, &["identifier", "shorthand_property_identifier"])
            {
                uses.entry(text(self.src, node)).or_default().push(node);
            }
            uses
        });
        uses.get(name).map_or(&[], Vec::as_slice)
    }

    /// The load a call makes, when it makes one.
    pub fn of_call(&self, call: Node<'t>) -> Option<&Load> {
        self.by_call.get(&call)
    }

    /// Each declarator or parameter with the name it holds of a module's export.
    pub fn held_names(&self) -> LoadedNames {
        let names = self.held.iter().filter_map(|(key, taken)| match taken {
            Taken::Name { module, .. } => Some((key.clone(), module.clone())),
            Taken::Module { .. } => None,
        });
        LoadedNames::new(names.collect(), Rc::clone(&self.unfinished))
    }

    /// What the name `node` reads holds of a loaded module, by the one binding its scope proves.
    pub fn held_by(&self, node: Node<'t>, types: &ReceiverTypes<'t, 's>) -> Option<&Taken> {
        if self.names.is_empty() {
            return None;
        }
        let name = text(self.src, node);
        if !self.names.contains(&name) || self.modules.contains_key(&name) {
            return None;
        }
        let Binder::Node(binder) = types.binder(node, &name) else {
            return None;
        };
        if !self.keeps_value(binder, &name) {
            return None;
        }
        self.held.get(&(binder.id(), name)).filter(|taken| {
            let (Taken::Name { module, .. } | Taken::Module { module }) = taken;
            !self.unfinished.is_unknown(module)
        })
    }

    /// Whether the variable `name`, bound by `binder`, holds for good what it is declared with.
    pub(super) fn keeps_value(&self, binder: Node<'_>, name: &str) -> bool {
        is_const(self.src, binder) || !self.written.contains(name)
    }

    /// The module an expression is: a name that holds one, or a load itself, an `import()` awaited.
    pub fn module_of(&self, node: Node<'t>, types: &ReceiverTypes<'t, 's>) -> Option<&str> {
        let mut at = bare(node);
        if at.kind() == "identifier" {
            return match self.held_by(at, types)? {
                Taken::Module { module } => Some(module),
                Taken::Name { .. } => None,
            };
        }
        let awaited = at.kind() == "await_expression";
        if awaited {
            at = bare(at.named_child(0)?);
        }
        let load = self.by_call.get(&at)?;
        if load.import && !awaited {
            return None;
        }
        load.module
            .as_deref()
            .filter(|module| !self.unfinished.is_unknown(module))
    }

    /// The value of an expression a path is made of, when the file itself gives it or names the
    /// constants of other files that do.
    pub(super) fn value(&self, node: Node<'t>, types: &ReceiverTypes<'t, 's>) -> Option<Value> {
        let node = bare(node);
        let src = self.src;
        match node.kind() {
            "string" | "template_string" => {
                let mut whole = Value::Text(String::new());
                for part in named(node) {
                    let next = match part.kind() {
                        "escape_sequence" => Value::Text(unescaped(&text(src, part))),
                        "template_substitution" => self.value(part.named_child(0)?, types)?,
                        _ => Value::Text(text(src, part)),
                    };
                    whole = make(By::Sum, vec![whole, next])?;
                }
                Some(whole)
            }
            "binary_expression" if is_plus(Some(node)) => make(
                By::Sum,
                vec![
                    self.value(field(node, "left")?, types)?,
                    self.value(field(node, "right")?, types)?,
                ],
            ),
            "identifier" => self.value_of_name(node, types),
            "member_expression" => {
                let object = bare(field(node, "object")?);
                let property = text(src, field(node, "property")?);
                if object.kind() == "meta_property" {
                    return match property.as_str() {
                        "url" => Some(Value::own_url()),
                        "dir" | "dirname" => Some(Value::own_folder()),
                        "filename" => Some(Value::own_file()),
                        _ => None,
                    };
                }
                if let Some(module) = self.other_module(object, types) {
                    let names = vec![property];
                    return Some(Value::Named { module, names });
                }
                match self.value(object, types)? {
                    Value::Named { module, mut names } => {
                        names.push(property);
                        Some(Value::Named { module, names })
                    }
                    url => make(By::member(&property)?, vec![url]),
                }
            }
            "new_expression" => {
                let constructor = field(node, "constructor")?;
                let url = constructor.kind() == "identifier"
                    && text(src, constructor) == "URL"
                    && self.is_free(constructor, "URL", types)
                    || self.library_name(constructor, "url", types).as_deref() == Some("URL");
                let [written, base] = arguments_of(node).try_into().ok().filter(|_| url)?;
                make(
                    By::Url,
                    vec![self.value(written, types)?, self.value(base, types)?],
                )
            }
            "call_expression" => self.value_of_call(node, types),
            _ => None,
        }
    }

    /// The module of another file an expression is as a whole: a namespace import, or what a load of
    /// a path the file itself gives makes.
    fn other_module(&self, node: Node<'t>, types: &ReceiverTypes<'t, 's>) -> Option<String> {
        if node.kind() == "identifier" {
            let name = text(self.src, node);
            if let Some(module) = self.modules.get(&name) {
                let whole =
                    self.namespaces.contains(&name) && types.binder(node, &name) == Binder::Free;
                return whole.then(|| module.clone());
            }
        }
        self.module_of(node, types)
            .filter(|module| !is_made(module))
            .map(str::to_string)
    }

    fn value_of_name(&self, node: Node<'t>, types: &ReceiverTypes<'t, 's>) -> Option<Value> {
        let name = text(self.src, node);
        let binder = types.binder(node, &name);
        if self.modules.contains_key(&name) {
            let (export, module) = self.imported.get(&name)?;
            return (binder == Binder::Free).then(|| Value::Named {
                module: module.clone(),
                names: vec![export.clone()],
            });
        }
        if let Some(Taken::Name { module, name, .. }) = self.held_by(node, types) {
            return (!is_made(module)).then(|| Value::Named {
                module: module.clone(),
                names: vec![name.clone()],
            });
        }
        match binder {
            Binder::Free => match name.as_str() {
                "__dirname" => Some(Value::own_folder()),
                "__filename" => Some(Value::own_file()),
                _ => None,
            },
            Binder::Node(declarator) if is_const(self.src, declarator) => {
                field(declarator, "name").filter(|n| n.kind() == "identifier")?;
                if let Some(known) = self.constants.borrow().get(&declarator.id()) {
                    return known.clone();
                }
                self.constants.borrow_mut().insert(declarator.id(), None);
                let value = field(declarator, "value").and_then(|v| self.value(v, types));
                self.constants
                    .borrow_mut()
                    .insert(declarator.id(), value.clone());
                value
            }
            _ => None,
        }
    }

    /// The declarator of the `const` of the file the name at `node` reads, and the value it is given.
    pub(super) fn constant(
        &self,
        node: Node<'t>,
        types: &ReceiverTypes<'t, 's>,
    ) -> Option<(Node<'t>, Node<'t>)> {
        if !matches!(node.kind(), "identifier" | "shorthand_property_identifier") {
            return None;
        }
        let name = text(self.src, node);
        match types.binder(node, &name) {
            Binder::Node(declarator)
                if is_const(self.src, declarator) && !self.modules.contains_key(&name) =>
            {
                field(declarator, "name").filter(|n| n.kind() == "identifier")?;
                Some((declarator, bare(field(declarator, "value")?)))
            }
            _ => None,
        }
    }

    fn value_of_call(&self, call: Node<'t>, types: &ReceiverTypes<'t, 's>) -> Option<Value> {
        let callee = bare(field(call, "function")?);
        let arguments = || -> Option<Vec<Value>> {
            arguments_of(call)
                .into_iter()
                .map(|a| self.value(a, types))
                .collect()
        };
        if let Some(name) = self.library_name(callee, "path", types) {
            let by = match name.as_str() {
                "join" => By::Join,
                "resolve" => By::Resolve,
                "dirname" => By::Dirname,
                _ => return None,
            };
            return make(by, arguments()?);
        }
        if self.library_name(callee, "url", types)? != "fileURLToPath" {
            return None;
        }
        make(By::ToPath, arguments()?)
    }

    /// The value of each `const` at the file's top level that may be, or be a part of, a path.
    pub fn constants(&self, root: Node<'t>, types: &ReceiverTypes<'t, 's>) -> Vec<(String, Value)> {
        let statements = named(root).into_iter().filter_map(|statement| {
            if statement.kind() == "export_statement" {
                field(statement, "declaration")
            } else {
                Some(statement)
            }
        });
        statements
            .filter(|s| s.kind() == "lexical_declaration")
            .flat_map(named)
            .filter(|d| is_const(self.src, *d))
            .filter_map(|d| {
                let name = field(d, "name").filter(|n| n.kind() == "identifier")?;
                let value = self.value_of_name(name, types)?;
                value.may_be_a_path().then(|| (text(self.src, name), value))
            })
            .collect()
    }

    /// The export of Node's `library` a callee names: a name imported or required from it, or a
    /// member of the module itself.
    pub(super) fn library_name(
        &self,
        callee: Node<'t>,
        library: &str,
        types: &ReceiverTypes<'t, 's>,
    ) -> Option<String> {
        let is_library = |module: &str| module.strip_prefix("node:").unwrap_or(module) == library;
        let statement = |node: Node<'t>| -> Option<Option<String>> {
            let name = text(self.src, node);
            self.modules.get(&name).filter(|m| is_library(m))?;
            (types.binder(node, &name) == Binder::Free)
                .then(|| self.imported.get(&name).map(|(export, _)| export.clone()))
        };
        if callee.kind() == "identifier" {
            if let Some(export) = statement(callee) {
                return export.filter(|e| e != super::DEFAULT);
            }
            return match self.held_by(callee, types)? {
                Taken::Name { module, name, .. } if is_library(module) => Some(name.clone()),
                _ => None,
            };
        }
        let member = member_name(self.src, callee)?;
        let object = bare(field(callee, "object")?);
        let whole = if object.kind() == "identifier"
            && let Some(export) = statement(object)
        {
            // A default import or a namespace; `import { posix }` is another object.
            export.is_none_or(|e| e == super::DEFAULT)
        } else {
            self.module_of(object, types).is_some_and(is_library)
        };
        whole.then_some(member)
    }
}

/// The elements of an array or of an array pattern by their place, none where one is left out, up to
/// a spread or a rest element, after which no place is known.
fn elements_of(list: Node<'_>) -> Vec<Option<Node<'_>>> {
    let mut elements = vec![None];
    for part in children(list) {
        match part.kind() {
            "," => elements.push(None),
            "[" | "]" | "comment" => {}
            "spread_element" | "rest_pattern" => break,
            _ => {
                elements.pop();
                elements.push(Some(part));
            }
        }
    }
    elements
}

/// Whether an `import()` is written in a type. The grammar reads some types as broken code, such as
/// `import("m").T[]`, so a member no promise has says it too.
fn in_a_type(src: &Source16, call: Node<'_>, typed: bool) -> bool {
    let promised = |name: String| ["then", "catch", "finally"].contains(&name.as_str());
    import_type(call, typed)
        || call.parent().is_some_and(|up| {
            up.kind() == "ERROR" || member_name(src, up).is_some_and(|name| !promised(name))
        })
}

/// The plain name a member expression reads.
pub(super) fn member_name(src: &Source16, node: Node<'_>) -> Option<String> {
    (node.kind() == "member_expression")
        .then(|| field(node, "property"))
        .flatten()
        .filter(|p| p.kind() == "property_identifier")
        .map(|p| text(src, p))
}

/// The first parameter of the function `import(p).then(f)` hands its module to; `up` is the parent
/// of the load `at`.
fn then_parameter<'t>(src: &Source16, at: Node<'t>, up: Node<'t>) -> Option<Node<'t>> {
    member_name(src, up).filter(|n| n == "then" && field(up, "object") == Some(at))?;
    let call = up
        .parent()
        .filter(|c| c.kind() == "call_expression" && field(*c, "function") == Some(up))?;
    let function = bare(arguments_of(call).into_iter().next()?);
    if !["arrow_function", "function_expression", "function"].contains(&function.kind()) {
        return None;
    }
    if let Some(single) = field(function, "parameter") {
        return Some(single);
    }
    let first = named(field(function, "parameters")?)
        .into_iter()
        .find(|p| p.kind() != "comment")?;
    // A parameter with a default is never given one here, but it is no plain binding either.
    field(first, "value").is_none().then_some(first)
}

/// Whether a declarator is one of a statement of the file itself, whose names are its variables.
fn of_file(declarator: Node<'_>) -> bool {
    let holder = declarator
        .parent()
        .and_then(|statement| statement.parent())
        .map(|p| match p.kind() {
            "export_statement" => p.parent().unwrap_or(p),
            _ => p,
        });
    holder.is_some_and(|h| h.kind() == "program")
}

/// Whether a binding is a `const` declarator, which nothing can write again.
fn is_const(src: &Source16, binder: Node<'_>) -> bool {
    binder.kind() == "variable_declarator"
        && binder
            .parent()
            .and_then(|statement| field(statement, "kind"))
            .is_some_and(|k| text(src, k) == "const")
}

/// Every name the file writes after its declaration, in whatever scope.
fn written_names(src: &Source16, root: Node<'_>) -> HashSet<String> {
    const WRITES: &[&str] = &[
        "assignment_expression",
        "augmented_assignment_expression",
        "update_expression",
        "for_in_statement",
    ];
    descendants_of_type(root, WRITES)
        .into_iter()
        .filter_map(|write| field(write, "left").or_else(|| field(write, "argument")))
        .flat_map(|target| pattern_names(src, Some(bare(target))))
        .collect()
}
