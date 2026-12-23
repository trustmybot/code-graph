//! The modules a TypeScript or JavaScript file loads by a call, `import(p)` or `require(p)`: the
//! path of each when the file itself gives it, and the names the file takes from the module. The same
//! reading of paths serves the files it runs and reads (files.rs).
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use super::scope::{Binder, ReceiverTypes, pattern_names};
use super::strings::unescaped;
use super::{FileNames, VALUE_WRAPPERS, field, import_type, is_plus, key_text, named, text};
use crate::contract::UNKNOWN_PATH;
use crate::js::{clip, one_line};
use crate::tree16::{Source16, children, descendants_of_type};

/// The name an import edge to a module as a whole carries: no declaration has it, so the edge ends
/// at the module's file.
pub const WHOLE_MODULE: &str = "*";
/// The longest a path is followed, in characters.
const PATH_MAX: usize = 4096;
/// The longest the text of a path that cannot be known is kept.
const UNKNOWN_TEXT_MAX: usize = 80;
/// The file's own name in a path from its folder: an extraction is kept by a file's text, so it does
/// not know the name.
const OWN_FILE: &str = "\0";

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

/// One load: its module as an import statement would write it, or `Err` with the text of a path
/// that cannot be known, and the names it takes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Load {
    /// Whether it is an `import()`, which gives a promise of its module.
    import: bool,
    pub module: Result<String, String>,
    pub names: Vec<LoadedName>,
}

impl Load {
    /// The hint of the load's import edges.
    pub fn hint(&self) -> &str {
        self.module.as_deref().unwrap_or(UNKNOWN_PATH)
    }
}

/// A value a path is made of: a text, a path from the file's own folder, or a file URL, as the path
/// it names from that folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Value {
    Text(String),
    Path(String),
    Url(String),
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

/// A path from the file's folder as an import statement writes it; `None` for the file itself, whose
/// name is not known here.
pub(super) fn relative(path: &str) -> Option<String> {
    let folder = path.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|p| *p != "..") => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    if parts.iter().any(|p| p.contains(OWN_FILE)) {
        return None;
    }
    let dots = if parts.first() == Some(&"..") {
        ""
    } else {
        "./"
    };
    let slash = if folder && !parts.is_empty() { "/" } else { "" };
    Some(format!("{dots}{}{slash}", parts.join("/")))
}

/// The folder of a text path, as `dirname` gives it.
fn folder_of(path: &str) -> String {
    match path.trim_end_matches('/').rsplit_once('/') {
        Some(("", _)) => "/".to_string(),
        Some((folder, _)) => folder.to_string(),
        None => ".".to_string(),
    }
}

/// Two parts written one after the other, by a `+` or in a template.
fn joined(left: Value, right: Value) -> Option<Value> {
    let value = match (left, right) {
        (Value::Text(a), Value::Text(b)) => Value::Text(a + &b),
        (Value::Text(a), other) if a.is_empty() => other,
        (Value::Text(a), Value::Path(b)) if a == "file://" => Value::Url(b),
        (Value::Path(a), Value::Text(b)) => {
            // After `.` or `..` more text would extend a folder's name, which is not known.
            let folder = matches!(a.rsplit('/').next(), Some("." | ".."));
            if folder && !b.is_empty() && !b.starts_with('/') {
                return None;
            }
            Value::Path(a + &b)
        }
        (Value::Url(a), Value::Text(b)) if b.is_empty() => Value::Url(a),
        _ => return None,
    };
    let (Value::Text(t) | Value::Path(t) | Value::Url(t)) = &value;
    (t.len() <= PATH_MAX).then_some(value)
}

/// `new URL(written, base)` for a file URL `base`.
fn url_from(base: &str, written: &str) -> Option<Value> {
    let path = written.split(['?', '#']).next().unwrap_or("");
    if path.contains(['%', '\\']) {
        return None;
    }
    // An absolute path or another scheme's URL names no file from here.
    let scheme = path.split('/').next().is_some_and(|p| p.contains(':'));
    if path.starts_with('/') || scheme {
        return Some(Value::Text(written.to_string()));
    }
    if path.is_empty() {
        return Some(Value::Url(base.to_string()));
    }
    let folder = base.rfind('/').map_or("", |slash| &base[..=slash]);
    let ends_in_dots = matches!(path.rsplit('/').next(), Some("." | ".."));
    let slash = if ends_in_dots { "/" } else { "" };
    Some(Value::Url(format!("{folder}{path}{slash}")))
}

/// `join` of `path`.
fn path_join(parts: Vec<Value>) -> Option<Value> {
    let mut parts = parts
        .into_iter()
        .filter(|p| *p != Value::Text(String::new()));
    let mut whole = parts.next()?;
    for part in parts {
        let Value::Text(part) = part else {
            return None;
        };
        match &mut whole {
            Value::Text(t) | Value::Path(t) => {
                t.push('/');
                t.push_str(&part);
            }
            Value::Url(_) => return None,
        }
    }
    match whole {
        // Joined text loses its leading `./`, as Node's does, so it names a package and no file.
        Value::Text(t) if !t.starts_with('/') => {
            let plain = relative(&t)?;
            let plain = plain.strip_prefix("./").unwrap_or(&plain);
            Some(Value::Text(plain.to_string()))
        }
        Value::Url(_) => None,
        other => Some(other),
    }
}

/// `resolve` of `path`: the last absolute part and what follows it. One with none starts at the
/// working folder, which the file does not give.
fn path_resolve(parts: Vec<Value>) -> Option<Value> {
    let mut whole: Option<Value> = None;
    for part in parts {
        whole = match (whole, part) {
            (_, Value::Url(_)) => return None,
            (_, Value::Path(p)) => Some(Value::Path(p)),
            (_, Value::Text(t)) if t.starts_with('/') => Some(Value::Text(t)),
            (None, Value::Text(_)) => None,
            (Some(Value::Path(p)), Value::Text(t)) => Some(Value::Path(format!("{p}/{t}"))),
            (Some(Value::Text(p) | Value::Url(p)), Value::Text(t)) => {
                Some(Value::Text(format!("{p}/{t}")))
            }
        };
    }
    whole
}

/// The loads of one file and the names it holds of them.
pub struct Loads<'t, 's> {
    src: &'s Source16,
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
    /// The value of each constant already read; none while it is being read.
    constants: RefCell<HashMap<usize, Option<Value>>>,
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
            by_call: HashMap::new(),
            held: HashMap::new(),
            names: HashSet::new(),
            written: written_names(src, root),
            imported: imported.clone(),
            modules: file.imports.clone(),
            constants: RefCell::default(),
        };
        let calls: Vec<(Node<'t>, Node<'t>, bool)> =
            descendants_of_type(root, &["call_expression"])
                .into_iter()
                .filter_map(|call| {
                    let function = field(call, "function")?;
                    let import = function.kind() == "import";
                    let loads = if import {
                        !in_a_type(src, call, typed)
                    } else {
                        function.kind() == "identifier"
                            && text(src, function) == "require"
                            && loads.is_free(function, "require", types)
                    };
                    let path = arguments_of(call).into_iter().next().filter(|_| loads)?;
                    Some((call, path, import))
                })
                .collect();
        // A literal's module first: a path may be made with a `join` that `require("path")` gives.
        let (plain, made): (Vec<_>, Vec<_>) = calls
            .into_iter()
            .partition(|(_, path, _)| bare(*path).kind() == "string");
        for (call, path, import) in plain.into_iter().chain(made) {
            loads.add(call, path, import, types);
        }
        loads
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
        load.module.clone().ok().filter(|_| !load.import)
    }

    fn add(&mut self, call: Node<'t>, path: Node<'t>, import: bool, types: &ReceiverTypes<'t, 's>) {
        let Some(module) = self.value(path, types).and_then(|v| match v {
            Value::Text(t) => (!t.is_empty()).then_some(t),
            Value::Path(p) | Value::Url(p) => relative(&p),
        }) else {
            let written = clip(&one_line(&text(self.src, path)), UNKNOWN_TEXT_MAX);
            let load = Load {
                import,
                module: Err(written),
                names: Vec::new(),
            };
            self.by_call.insert(call, load);
            return;
        };
        let names = self.take(call, import, &module, types);
        self.by_call.insert(
            call,
            Load {
                import,
                module: Ok(module),
                names,
            },
        );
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

    /// The load a call makes, when it makes one.
    pub fn of_call(&self, call: Node<'t>) -> Option<&Load> {
        self.by_call.get(&call)
    }

    /// Each declarator or parameter with the name it holds of a module's export.
    pub fn held_names(&self) -> HashSet<(usize, String)> {
        self.held
            .iter()
            .filter(|(_, taken)| matches!(taken, Taken::Name { .. }))
            .map(|(key, _)| key.clone())
            .collect()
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
        if !is_const(self.src, binder) && self.written.contains(&name) {
            return None;
        }
        self.held.get(&(binder.id(), name))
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
        load.module.as_deref().ok()
    }

    /// The value of an expression a path is made of, when the file itself gives it.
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
                    whole = joined(whole, next)?;
                }
                Some(whole)
            }
            "binary_expression" if is_plus(Some(node)) => joined(
                self.value(field(node, "left")?, types)?,
                self.value(field(node, "right")?, types)?,
            ),
            "identifier" => self.value_of_name(node, types),
            "member_expression" => {
                let object = bare(field(node, "object")?);
                let property = text(src, field(node, "property")?);
                if object.kind() == "meta_property" {
                    return match property.as_str() {
                        "url" => Some(Value::Url(OWN_FILE.to_string())),
                        "dir" | "dirname" => Some(Value::Path(".".to_string())),
                        "filename" => Some(Value::Path(OWN_FILE.to_string())),
                        _ => None,
                    };
                }
                match (property.as_str(), self.value(object, types)?) {
                    ("href", Value::Url(url)) => Some(Value::Url(url)),
                    ("pathname", Value::Url(url)) => Some(Value::Path(url)),
                    _ => None,
                }
            }
            "new_expression" => {
                let constructor = field(node, "constructor")?;
                let url = constructor.kind() == "identifier"
                    && text(src, constructor) == "URL"
                    && self.is_free(constructor, "URL", types)
                    || self.library_name(constructor, "url", types).as_deref() == Some("URL");
                let [written, base] = arguments_of(node).try_into().ok().filter(|_| url)?;
                match (self.value(written, types)?, self.value(base, types)?) {
                    (Value::Text(written), Value::Url(base)) => url_from(&base, &written),
                    _ => None,
                }
            }
            "call_expression" => self.value_of_call(node, types),
            _ => None,
        }
    }

    fn value_of_name(&self, node: Node<'t>, types: &ReceiverTypes<'t, 's>) -> Option<Value> {
        let name = text(self.src, node);
        match types.binder(node, &name) {
            _ if self.modules.contains_key(&name) => None,
            Binder::Free => match name.as_str() {
                "__dirname" => Some(Value::Path(".".to_string())),
                "__filename" => Some(Value::Path(OWN_FILE.to_string())),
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

    fn value_of_call(&self, call: Node<'t>, types: &ReceiverTypes<'t, 's>) -> Option<Value> {
        let callee = bare(field(call, "function")?);
        let arguments = || -> Option<Vec<Value>> {
            arguments_of(call)
                .into_iter()
                .map(|a| self.value(a, types))
                .collect()
        };
        if let Some(name) = self.library_name(callee, "path", types) {
            return match name.as_str() {
                "join" => path_join(arguments()?),
                "resolve" => path_resolve(arguments()?),
                "dirname" => match arguments()?.into_iter().next()? {
                    Value::Text(t) => Some(Value::Text(folder_of(&t))),
                    Value::Path(p) => Some(Value::Path(format!("{p}/.."))),
                    Value::Url(_) => None,
                },
                _ => None,
            };
        }
        if self.library_name(callee, "url", types)? != "fileURLToPath" {
            return None;
        }
        match arguments()?.into_iter().next()? {
            Value::Url(url) => Some(Value::Path(url)),
            _ => None,
        }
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
