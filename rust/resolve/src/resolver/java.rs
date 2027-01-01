//! What of another Java file a name means: the type `new Type()` or a heritage clause names, and the
//! member of a type that `Type.name`, `this.name`, `Type::name`, `Type.name()` or a statically imported `NAME` or
//! `name()` names, on the proof of the Java Language Specification, Java SE 21: the type by its canonical
//! name, and a member by what the type itself declares. The reader's file has said what its own text
//! shows (`JavaUse`); what other files declare is looked up here. At each scope a lookup finds one type,
//! none, or that it is not known (`Answer`): only none goes on to the next scope.
use super::*;
use code_graph_extract::contract::{JavaName, JavaScope};
use code_graph_extract::java::builtins::{BUILTINS, Inherited};
use std::cell::Cell;
use std::hash::Hash;
use std::iter;
use std::rc::Rc;

/// The types outside the repo whose members the language's own rules give, each with the kind of
/// declaration that has them (`BUILTINS`): the class above every class (4.3.2), the two interfaces above
/// every array type (10.8), whose members the language lists whole and which names none of theirs
/// (10.7), and the interface above every annotation interface (9.6). What any other type outside the
/// repo passes on is not known.
const KNOWN_OUTSIDE: [(&str, &str); 4] = [
    ("java.lang.Object", "class"),
    ("java.lang.Cloneable", "interface"),
    ("java.io.Serializable", "interface"),
    ("java.lang.annotation.Annotation", "annotation"),
];

/// How many lookups may wait on one another: what a type is below may rest on what the type around it
/// is below, and so on. Real code goes a few deep.
const MAX_WAITING: usize = 64;

/// A type that has types above it: one of the repo, or an anonymous class by its file and its place there.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Below {
    Type(u64),
    Anonymous(u64, usize),
}

/// The types right above one type: those of the repo, and what those the language knows pass on.
#[derive(Default)]
struct Above {
    types: Vec<u64>,
    given: Vec<&'static Inherited>,
}

/// A lookup of a member: the type, the member's name and what the name is.
type Asked = (u64, String, JavaName);

/// What the lookups through the types above a type found, each kept: many types share those above them.
#[derive(Default)]
pub(super) struct JavaLookups {
    above: RefCell<HashMap<Below, Option<Rc<Above>>>>,
    known: RefCell<HashMap<u64, bool>>,
    members: RefCell<HashMap<Asked, Answer<u64>>>,
    waiting: Cell<usize>,
}

/// Answers `asked` after everything it rests on, which `next` gives, with no recursion, so that a chain
/// of any length is walked. `answer` is given what is known of each; one that rests on itself is `cut`.
fn in_order<K: Copy + Eq + Hash, V: Clone>(
    asked: K,
    cut: V,
    known: impl Fn(K) -> Option<V>,
    next: impl Fn(K) -> Vec<K>,
    answer: impl Fn(K) -> V,
    keep: impl Fn(K, V),
) -> V {
    let mut open = HashSet::new();
    let mut ahead = vec![(asked, false)];
    while let Some((at, ready)) = ahead.pop() {
        if known(at).is_some() {
            continue;
        }
        if ready {
            keep(at, answer(at));
        } else if open.insert(at) {
            ahead.push((at, true));
            ahead.extend(next(at).into_iter().map(|k| (k, false)));
        } else {
            keep(at, cut.clone());
        }
    }
    known(asked).unwrap_or(cut)
}

/// The types of the repo's packages: each top-level type (7.6) by its package and name, whichever
/// file of the package declares it.
#[derive(Default)]
pub(super) struct JavaPackages {
    types: HashMap<(String, String), Vec<u64>>,
    /// The packages those types are in.
    names: HashSet<String>,
    /// The folders of the files with a syntax error, by the package and the name of each type that such
    /// a file may declare and that was not read at its top level.
    unsure: HashMap<(String, String), Vec<String>>,
    /// The folders of the Java files the graph does not read, by the type each is named for: such a
    /// file declares that type in the package its folders end in, as far as its path tells.
    unread: HashMap<String, Vec<String>>,
    /// Every name a type of the repo declares a member type or a field by.
    members: HashSet<String>,
}

impl JavaPackages {
    /// `tree_files` is every path of the commit, those the graph leaves out included.
    pub(super) fn new(candidates: &[Candidate], tree_files: &HashSet<String>) -> Self {
        let files = candidates.iter().filter(|c| c.kind == labels::FILE);
        let read: HashMap<&str, (&str, &JavaFacts)> = files
            .filter_map(|c| {
                let facts = c.java.as_deref()?;
                Some((c.path.as_str(), (facts.package.as_deref()?, facts)))
            })
            .collect();
        let mut packages = Self::default();
        if read.is_empty() {
            return packages;
        }
        for (path, (package, facts)) in &read {
            for name in &facts.unsure {
                let key = (package.to_string(), name.clone());
                let folders = packages.unsure.entry(key).or_default();
                folders.push(posix::dirname(path));
            }
        }
        for c in candidates {
            if read.contains_key(c.path.as_str())
                && [labels::TYPE, labels::FIELD].contains(&c.kind.as_str())
                && let Some((_, name)) = c.qualified_name.rsplit_once('.')
            {
                packages.members.insert(name.to_string());
            }
            if let Some((package, _)) = read.get(c.path.as_str())
                && c.kind == labels::TYPE
                && c.reach.is_none()
                && !c.qualified_name.contains('.')
            {
                packages.names.insert(package.to_string());
                packages
                    .types
                    .entry((package.to_string(), c.qualified_name.clone()))
                    .or_default()
                    .push(c.id);
            }
        }
        for path in tree_files {
            if !read.contains_key(path.as_str())
                && let Some(name) = posix::basename(path).strip_suffix(JAVA_FILE)
            {
                let folders = packages.unread.entry(name.to_string()).or_default();
                folders.push(posix::dirname(path));
            }
        }
        packages
    }

    /// The folders of the files not read that may declare the type `name` of `package`.
    fn unread<'a>(&'a self, package: &str, name: &str) -> impl Iterator<Item = &'a String> {
        let place = package.replace('.', "/");
        let folders = self.unread.get(name).into_iter().flatten();
        folders.filter(move |folder| {
            folder
                .strip_suffix(place.as_str())
                .is_some_and(|root| place.is_empty() || root.is_empty() || root.ends_with('/'))
        })
    }
}

impl Resolver {
    /// What `edge`, written in the Java file `from`, names in another file: a type, or the one member
    /// of its name, a field or a method, that a type itself declares.
    pub(super) fn java_target(&self, from: &str, edge: &ExtractedEdge) -> Option<u64> {
        let used = edge.java.as_deref()?;
        let names = edge.key.as_deref()?;
        let id = match used.is {
            JavaName::Type => return self.java_type_used(from, names, used).ok()?,
            // `this.x` and `super.x`, which have what is before the dot, name no import's.
            JavaName::Constant => {
                let field = self.java_field(from, names, used, edge.hint.is_none());
                return field.ok()?;
            }
            JavaName::Value | JavaName::Method => {
                let holder = self.java_type_used(from, names, used).ok()??;
                // The name before a dot is a use of the type itself.
                if edge.kind == TYPE_USE {
                    return Some(holder);
                }
                if edge.call == Some(1) || edge.kind == VALUE_REFERENCE {
                    sole(&self.own_methods(self.candidate(holder)?, &edge.dst_name))?
                } else {
                    let field = self.java_member(holder, &edge.dst_name, JavaName::Constant);
                    field.ok()??
                }
            }
        };
        let called = edge.call == Some(1);
        let facts = self.candidate(id)?.java.as_ref()?;
        // A type's name calls no method but a static one (15.12.3), and names no field but one
        // (6.5.6.2), as a constant is.
        let is_static = facts.is_static == Some(1);
        let is_proven = match edge.kind.as_str() {
            kind if FIELD_EDGES.contains(&kind) => is_static || facts.through_type == Some(1),
            _ => facts.through_type == Some(1) && (!called || is_static),
        };
        is_proven.then_some(id)
    }

    /// Whether a field is `static`, which alone a type's name or a static import names.
    fn java_is_static(&self, field: u64) -> bool {
        let facts = self.candidate(field).and_then(|c| c.java.as_deref());
        facts.is_some_and(|f| f.through_type == Some(1) || f.is_static == Some(1))
    }

    /// The field a simple expression name means (6.4.1, 6.5.6.1): one the nearest type around that
    /// has the name inherits, else the one of the type `names` gives, which declares it in this file or
    /// which a single static import names, else one an on-demand static import gives, when `imported`.
    /// A name two of the last give would be an error (6.5.6.1), so one that does give it gives the one
    /// meant.
    fn java_field(
        &self,
        from: &str,
        names: &[String],
        used: &JavaUse,
        imported: bool,
    ) -> Answer<u64> {
        let file = *self.modules.get(from).ok_or(NotKnown)?;
        for scope in &used.within {
            if let Some(id) = self.java_inherited(file, *scope, &used.name, used.is)? {
                return Ok(Some(id));
            }
        }
        for name in names {
            let holder = self.java_type_at(from, name)?.ok_or(NotKnown)?;
            if let Some(id) = self.java_member(holder, &used.name, used.is)? {
                let is_here = self.candidate(id).is_some_and(|field| field.path == from);
                return if is_here || self.java_is_static(id) {
                    Ok(Some(id))
                } else {
                    Err(NotKnown)
                };
            }
        }
        let mut given = None;
        let on_demand = self.java_static_imports(from).iter();
        for name in on_demand.filter(|_| imported) {
            let holder = self.java_type_at(from, name).unwrap_or(None);
            let found = holder.map(|holder| self.java_member(holder, &used.name, used.is));
            if let Some(Ok(Some(id))) = found
                && self.java_is_static(id)
                && self.java_reaches(from, id)? == Some(true)
            {
                if given.is_some_and(|known| known != id) {
                    return Err(NotKnown);
                }
                given = Some(id);
            }
        }
        Ok(given)
    }

    /// The canonical name of each type whose static members the file imports on demand.
    fn java_static_imports(&self, from: &str) -> &[String] {
        let file = self.modules.get(from).and_then(|&id| self.candidate(id));
        let facts = file.and_then(|file| file.java.as_deref());
        facts.map_or(&[], |facts| &facts.static_imports)
    }

    /// Whether a Java file the graph does not read, which no tool is given either, may declare a type
    /// that the first name of `edge` means.
    pub fn may_mean_unread(&self, edge: &ExtractedEdge) -> bool {
        edge.java.is_some()
            && edge.key.iter().flatten().any(|name| {
                let (package, name) = name.rsplit_once('.').unwrap_or(("", name));
                self.java_packages.unread(package, name).next().is_some()
            })
    }

    /// The type a use names by its first name and the names of member types written after it. What a
    /// type around the name inherits by it is nearer than any import (6.4.1, 15.12.1), and a variable of
    /// the name comes before any type (6.4.2), wherever it is declared.
    fn java_type_used(&self, from: &str, names: &[String], used: &JavaUse) -> Answer<u64> {
        let file = *self.modules.get(from).ok_or(NotKnown)?;
        let lack = |is: JavaName| -> Result<(), NotKnown> {
            for scope in &used.within {
                if self.java_inherited(file, *scope, &used.name, is)?.is_some() {
                    return Err(NotKnown);
                }
            }
            Ok(())
        };
        let mut inherited = None;
        match used.is {
            JavaName::Method => lack(JavaName::Method)?,
            JavaName::Constant => return Err(NotKnown),
            JavaName::Value => {
                lack(JavaName::Constant)?;
                for name in self.java_static_imports(from) {
                    let holder = self.java_type_at(from, name)?.ok_or(NotKnown)?;
                    if self
                        .java_member(holder, &used.name, JavaName::Constant)?
                        .is_some()
                    {
                        return Err(NotKnown);
                    }
                }
            }
            JavaName::Type => {}
        }
        if used.is != JavaName::Method {
            for scope in &used.within {
                inherited = self.java_inherited(file, *scope, &used.name, JavaName::Type)?;
                if inherited.is_some() {
                    break;
                }
            }
        }
        let first = match inherited {
            Some(id) => Some((id, used.members.as_slice())),
            None => self.java_first_type(from, names, used)?,
        };
        let Some((mut at, members)) = first else {
            return Ok(None);
        };
        // A type around the name that declares the type, or one around that, may inherit a variable of
        // the name, which comes first (6.4.2). One that only a type outside the repo may have is let
        // be: a type beside a field of its name is rare, and a type that implements one is not.
        if used.is == JavaName::Value && inherited.is_none() {
            let holder = |id: u64| self.candidate(self.candidate(id)?.parent?);
            let mut around = iter::successors(holder(at), |c| holder(c.id));
            let has_variable = |c: &Candidate| {
                let field = self.java_member(c.id, &used.name, JavaName::Constant);
                matches!(field, Ok(Some(_)))
            };
            let in_file = |c: &&Candidate| c.path == from && c.kind == labels::TYPE;
            if around.by_ref().take_while(in_file).any(has_variable) {
                return Err(NotKnown);
            }
        }
        for member in members {
            // In an expression `Outer.Inner` is a field of the name before it is a member type (6.5.2).
            if used.is == JavaName::Value
                && self.java_member(at, member, JavaName::Constant)?.is_some()
            {
                return Err(NotKnown);
            }
            let found = self.java_member(at, member, JavaName::Type)?;
            at = found.ok_or(NotKnown)?;
        }
        Ok(Some(at))
    }

    /// The type the first name of a use means, and the names of member types written after it: a type
    /// in scope, or, when none has the name, a package's, whose name goes on through the names after.
    fn java_first_type<'a>(
        &self,
        from: &str,
        names: &[String],
        used: &'a JavaUse,
    ) -> Answer<(u64, &'a [String])> {
        if let Some(id) = self.java_type_in_scope(from, names)? {
            return Ok(Some((id, used.members.as_slice())));
        }
        // An on-demand import of what is not in the repo may give a type of the name, which obscures the
        // package (6.4.2). By convention only a package's name starts in lower case (6.1), so such a
        // name raises no doubt.
        let named_as_package = used.name.starts_with(char::is_lowercase);
        let known = |name: &String| {
            let holder = name.rsplit_once('.').map_or("", |(holder, _)| holder);
            self.java_packages.names.contains(holder)
        };
        if used.package != Some(1) || !(named_as_package || names.iter().skip(1).all(known)) {
            return Ok(None);
        }
        let mut package = used.name.clone();
        for (at, name) in used.members.iter().enumerate() {
            if let Some(id) = self.java_top_type(from, &package, name)? {
                return Ok(Some((id, &used.members[at + 1..])));
            }
            package = format!("{package}.{name}");
        }
        Ok(None)
    }

    /// The type a name means by the canonical names it may have, in the order they are looked up
    /// (6.4.1): the first when a type has it, else the one the on-demand imports give, of those the
    /// file may use (7.5.2, 7.5.4). None when no type of the repo has any of them. An import of the member types of
    /// a type may give one that type inherits; but a name two of them give would be an error (6.5.5.1),
    /// so another that does give a type of the name gives the one meant.
    fn java_type_in_scope(&self, from: &str, names: &[String]) -> Answer<u64> {
        let Some((first, on_demand)) = names.split_first() else {
            return Ok(None);
        };
        if let Some(found) = self.java_type_at(from, first)? {
            return Ok(Some(found));
        }
        let mut given = None;
        let mut may_be_inherited = false;
        for name in on_demand {
            let found = match self.only_inherits(from, name) {
                Some(holder) => {
                    let member = name.rsplit_once('.').map_or("", |(_, member)| member);
                    self.java_member(holder, member, JavaName::Type)
                }
                None => Ok(self.java_type_at(from, name)?),
            };
            let Ok(found) = found else {
                may_be_inherited = true;
                continue;
            };
            let Some(found) = found else {
                continue;
            };
            // A static import gives no inner class (7.5.4).
            let holder = name.rsplit_once('.').map_or("", |(holder, _)| holder);
            let is_static = |c: &Candidate| c.java.as_ref().is_some_and(|f| f.is_static == Some(1));
            let imports_static = self.java_static_imports(from).iter().any(|t| t == holder);
            match self.java_reaches(from, found)? {
                Some(true) => {}
                Some(false) => continue,
                None => return Err(NotKnown),
            }
            if imports_static && !self.candidate(found).is_some_and(is_static)
                || given.is_some_and(|known| known != found)
            {
                return Err(NotKnown);
            }
            given = Some(found);
        }
        if given.is_none() && may_be_inherited {
            return Err(NotKnown);
        }
        Ok(given)
    }

    /// The type of the repo that the canonical name `name` is written as a member type of, when that
    /// type declares none of that name, so that it has one only by inheritance.
    fn only_inherits(&self, from: &str, name: &str) -> Option<u64> {
        let (holder, member) = name.rsplit_once('.')?;
        let holder = self.candidate(self.java_type_at(from, holder).ok().flatten()?)?;
        let is_broken = holder.java.as_ref().is_some_and(|f| f.broken == Some(1));
        let declares = self.java_members(holder, member, labels::TYPE).next();
        (!is_broken && declares.is_none()).then_some(holder.id)
    }

    /// The type with the canonical name `name`. A member type that its outer type does not declare
    /// itself, once, is not known: it may be inherited.
    fn java_type_at(&self, from: &str, name: &str) -> Answer<u64> {
        let parts: Vec<&str> = name.split('.').collect();
        for outermost in (0..parts.len()).rev() {
            let package = parts[..outermost].join(".");
            if let Some(top) = self.java_top_type(from, &package, parts[outermost])? {
                return parts[outermost + 1..]
                    .iter()
                    .try_fold(top, |at, member| {
                        self.java_member_type(self.candidate(at)?, member)
                    })
                    .map(Some)
                    .ok_or(NotKnown);
            }
        }
        Ok(None)
    }

    /// The top-level type `name` of `package`; of several, as two source roots may hold, the one
    /// beside `from`. It is not known which when none or several are beside it, nor what a file that
    /// is not read declares, nor what a syntax error hides. Only a file of the unnamed package sees its
    /// types (7.4.2, 7.5).
    fn java_top_type(&self, from: &str, package: &str, name: &str) -> Answer<u64> {
        if package.is_empty() && self.java_package_of(from) != Some("") {
            return Ok(None);
        }
        let key = (package.to_string(), name.to_string());
        let types = self.java_packages.types.get(&key).into_iter().flatten();
        let read =
            types.filter_map(|&id| Some((posix::dirname(&self.candidate(id)?.path), Some(id))));
        let unsure = self.java_packages.unsure.get(&key).into_iter().flatten();
        let unread = self.java_packages.unread(package, name).chain(unsure);
        let mut declared: Vec<(String, Option<u64>)> = read
            .chain(unread.map(|folder| (folder.clone(), None)))
            .collect();
        if declared.is_empty() {
            return Ok(None);
        }
        if declared.len() > 1 {
            let folder = posix::dirname(from);
            declared.retain(|(at, _)| *at == folder);
        }
        match declared[..] {
            [(_, Some(id))] => Ok(Some(id)),
            _ => Err(NotKnown),
        }
    }

    fn java_package_of(&self, path: &str) -> Option<&str> {
        let file = self.candidate(*self.modules.get(path)?)?;
        file.java.as_ref()?.package.as_deref()
    }

    /// The members of one kind, fields or types, that the type `outer` itself declares by `name`.
    fn java_members<'a>(
        &'a self,
        outer: &'a Candidate,
        name: &str,
        kind: &'a str,
    ) -> impl Iterator<Item = u64> + 'a {
        let qualified = format!("{}.{name}", outer.qualified_name);
        let found = self.by_name.get(&qualified).into_iter().flatten();
        found
            .map(|&i| &self.candidates[i])
            .filter(move |c| c.kind == kind && c.path == outer.path && c.parent == Some(outer.id))
            .map(|c| c.id)
    }

    fn java_member_type(&self, outer: &Candidate, name: &str) -> Option<u64> {
        let types: Vec<u64> = self.java_members(outer, name, labels::TYPE).collect();
        sole(&types)
    }

    /// Whether code of the file `from` may use a declaration that no type around that code passes on,
    /// by the access of the declaration and of every type around it (6.6.1). None for a protected one of
    /// another package, which only a type below its own may use.
    fn java_reaches(&self, from: &str, id: u64) -> Answer<bool> {
        let mut at = self.candidate(id);
        while let Some(c) = at.filter(|c| c.kind != labels::FILE) {
            let is_marked =
                |mark: fn(&JavaFacts) -> Option<u32>| c.java.as_deref().and_then(mark) == Some(1);
            let is_in_package = || self.java_package_of(&c.path) == self.java_package_of(from);
            if !is_marked(|f| f.public) && (is_marked(|f| f.private) || !is_in_package()) {
                return Ok((!is_marked(|f| f.protected)).then_some(false));
            }
            at = c.parent.and_then(|p| self.candidate(p));
        }
        Ok(Some(true))
    }

    /// The types right above a type; None when one of them is outside the repo and not known, or is not
    /// proven, or a syntax error may hide one. One that rests on itself, which no program compiles, is
    /// not known either.
    fn java_above(&self, below: Below) -> Option<Rc<Above>> {
        if let Some(found) = self.java_lookups.above.borrow().get(&below) {
            return found.clone();
        }
        let keep = |found: Option<Rc<Above>>| {
            let mut above = self.java_lookups.above.borrow_mut();
            above.insert(below, found.clone());
            found
        };
        keep(None);
        let waiting = &self.java_lookups.waiting;
        if waiting.get() == MAX_WAITING {
            return None;
        }
        waiting.set(waiting.get() + 1);
        let found = self.find_above(below);
        waiting.set(waiting.get() - 1);
        keep(found.map(Rc::new))
    }

    fn find_above(&self, below: Below) -> Option<Above> {
        let mut out = Above::default();
        let (path, supertypes) = match below {
            Below::Type(id) => {
                let cls = self.candidate(id)?;
                let facts = cls.java.as_deref();
                if facts.is_some_and(|facts| facts.broken == Some(1)) {
                    return None;
                }
                (&cls.path, facts.map_or(&[][..], |facts| &facts.supertypes))
            }
            Below::Anonymous(file, place) => {
                let file = self.candidate(file)?;
                let written = file.java.as_deref()?.anonymous.get(place)?;
                (&file.path, std::slice::from_ref(written))
            }
        };
        for (names, used) in supertypes {
            match self.java_type_used(path, names, used).ok()? {
                Some(id) => out.types.push(id),
                None => out.given.push(known_outside(names, used)?),
            }
        }
        Some(out)
    }

    /// Whether every type above the type `id`, at any depth, is known.
    fn java_knows_above(&self, id: u64) -> bool {
        let known = &self.java_lookups.known;
        in_order(
            id,
            false,
            |at| known.borrow().get(&at).copied(),
            |at| {
                self.java_above(Below::Type(at))
                    .map_or(Vec::new(), |a| a.types.clone())
            },
            |at| {
                self.java_above(Below::Type(at)).is_some_and(|above| {
                    let known = known.borrow();
                    above.types.iter().all(|t| known.get(t) == Some(&true))
                })
            },
            |at, value| {
                known.borrow_mut().insert(at, value);
            },
        )
    }

    /// The member `name` of the type `id`, declared or inherited (8.2): `JavaName` says whether a type,
    /// a field or a method is looked for. A name declared twice and a method are not told apart: what
    /// they are is not known.
    fn java_member(&self, id: u64, name: &str, is: JavaName) -> Answer<u64> {
        if let Some(own) = self.java_own(id, name, is) {
            return own;
        }
        // Most names are no member's anywhere in the repo: then only what is above the type matters.
        if is != JavaName::Method && !self.java_packages.members.contains(name) {
            let above = self.java_knows_above(id);
            return if above { Ok(None) } else { Err(NotKnown) };
        }
        let members = &self.java_lookups.members;
        let key = |at: u64| (at, name.to_string(), is);
        in_order(
            id,
            Err(NotKnown),
            |at| members.borrow().get(&key(at)).copied(),
            |at| match self.java_own(at, name, is) {
                Some(_) => Vec::new(),
                None => self
                    .java_above(Below::Type(at))
                    .map_or(Vec::new(), |a| a.types.clone()),
            },
            |at| {
                self.java_own(at, name, is).unwrap_or_else(|| {
                    self.java_passed_on(Below::Type(at), name, is, |above| {
                        let known = members.borrow().get(&key(above)).copied();
                        known.unwrap_or(Err(NotKnown))
                    })
                })
            },
            |at, value| {
                members.borrow_mut().insert(key(at), value);
            },
        )
    }

    /// What a type itself declares by a name; None when it declares none.
    fn java_own(&self, id: u64, name: &str, is: JavaName) -> Option<Answer<u64>> {
        let Some(cls) = self.candidate(id) else {
            return Some(Err(NotKnown));
        };
        let found: Vec<u64> = match is {
            JavaName::Method => self.own_methods(cls, name),
            JavaName::Type => self.java_members(cls, name, labels::TYPE).collect(),
            _ => self.java_members(cls, name, labels::FIELD).collect(),
        };
        match found[..] {
            [] => None,
            [one] if is != JavaName::Method => Some(Ok(Some(one))),
            _ => Some(Err(NotKnown)),
        }
    }

    /// The member `name` that a type gets from those right above it, of each of which `member` says what
    /// it has: one its access lets the type inherit (8.2, 8.3, 8.5), and the same one from each that has
    /// one.
    fn java_passed_on(
        &self,
        below: Below,
        name: &str,
        is: JavaName,
        member: impl Fn(u64) -> Answer<u64>,
    ) -> Answer<u64> {
        let above = self.java_above(below).ok_or(NotKnown)?;
        if above.given.iter().any(|given| given.has(name, is)) {
            return Err(NotKnown);
        }
        let (Below::Type(id) | Below::Anonymous(id, _)) = below;
        let package = self
            .candidate(id)
            .and_then(|c| self.java_package_of(&c.path));
        let mut passed = None;
        for &type_above in &above.types {
            let Some(id) = member(type_above)? else {
                continue;
            };
            let found = self.candidate(id).ok_or(NotKnown)?;
            let facts = found.java.as_deref();
            let is_marked = |mark: fn(&JavaFacts) -> Option<u32>| facts.and_then(mark) == Some(1);
            if is_marked(|f| f.private)
                || !is_marked(|f| f.public)
                    && !is_marked(|f| f.protected)
                    && self.java_package_of(&found.path) != package
            {
                continue;
            }
            if passed.is_some_and(|known| known != id) {
                return Err(NotKnown);
            }
            passed = Some(id);
        }
        Ok(passed)
    }

    /// The member `name` that a type around a name, `scope` in the file `file`, inherits.
    fn java_inherited(&self, file: u64, scope: JavaScope, name: &str, is: JavaName) -> Answer<u64> {
        let below = match scope {
            JavaScope::Type(row) => Below::Type(file + row as u64),
            JavaScope::Anonymous { anonymous } => Below::Anonymous(file, anonymous),
        };
        self.java_passed_on(below, name, is, |above| self.java_member(above, name, is))
    }
}

/// What a type outside the repo that the file names passes on, when the language's own rules give it
/// (`KNOWN_OUTSIDE`): `names` and `used` are how the file names it, and none of the repo is meant.
fn known_outside(names: &[String], used: &JavaUse) -> Option<&'static Inherited> {
    let first = match names {
        _ if used.java_lang == Some(1) => format!("java.lang.{}", used.name),
        _ if used.package == Some(1) => used.name.clone(),
        [imported] => imported.clone(),
        _ => return None,
    };
    let name = [vec![first], used.members.clone()].concat().join(".");
    let known = KNOWN_OUTSIDE.iter().find(|(known, _)| *known == name)?;
    BUILTINS.inherited.get(known.1)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A symbol of a Java file: a field's row follows its type's, and a type's follows its file's.
    fn candidate(id: u64, path: &str, kind: &str, name: &str, java: JavaFacts) -> Candidate {
        Candidate {
            id,
            path: path.to_string(),
            kind: kind.to_string(),
            qualified_name: name.to_string(),
            reach: None,
            within: None,
            parent: Some(id.saturating_sub(1)),
            line: None,
            makes_objects: None,
            bases: None,
            fields: None,
            data: None,
            getter: None,
            on_type: None,
            java: Some(Box::new(java)),
        }
    }

    fn in_package(package: &str) -> JavaFacts {
        JavaFacts {
            package: Some(package.to_string()),
            ..JavaFacts::default()
        }
    }

    /// The symbol the read in `from` of `NAME`, of the type its first name's canonical `names` give,
    /// goes to.
    fn read(
        candidates: Vec<Candidate>,
        tree_files: &[&str],
        from: &str,
        names: &[&str],
        within: &[usize],
    ) -> Option<u64> {
        let read = ExtractedEdge {
            kind: FIELD_EDGES[0].to_string(),
            dst_name: "NAME".to_string(),
            key: Some(names.iter().map(|n| n.to_string()).collect()),
            java: Some(Box::new(JavaUse {
                name: "NAME".to_string(),
                within: within.iter().map(|&row| JavaScope::Type(row)).collect(),
                ..JavaUse::default()
            })),
            ..ExtractedEdge::default()
        };
        let resolver = Resolver::new(
            candidates,
            &[],
            ImportConfig::default(),
            HashMap::new(),
            &tree_files.iter().map(|path| path.to_string()).collect(),
        );
        resolver.resolve(from, &read).map(|found| found.dst)
    }

    /// A repo of `package a` with the type `Up` in Up.java, its field `NAME` a constant or not, and
    /// the reader `Use` in Use.java, below `above`.
    fn target(above: &[&str], constant: bool) -> Option<u64> {
        let file = || in_package("a");
        let below = |names: &[&str]| JavaFacts {
            supertypes: names
                .iter()
                .map(|n| (vec![n.to_string()], JavaUse::default()))
                .collect(),
            ..JavaFacts::default()
        };
        let member = JavaFacts {
            through_type: constant.then_some(1),
            ..JavaFacts::default()
        };
        let candidates = vec![
            candidate(0, "a/Use.java", labels::FILE, "a/Use.java", file()),
            candidate(1, "a/Use.java", labels::TYPE, "Use", below(above)),
            candidate(2, "a/Up.java", labels::FILE, "a/Up.java", file()),
            candidate(3, "a/Up.java", labels::TYPE, "Up", below(&[])),
            candidate(4, "a/Up.java", labels::FIELD, "Up.NAME", member),
            candidate(5, "a/Low.java", labels::FILE, "a/Low.java", file()),
            candidate(6, "a/Low.java", labels::TYPE, "Low", below(&["a.Use"])),
        ];
        read(candidates, &[], "a/Use.java", &["a.Up"], &[1])
    }

    #[test]
    fn a_constant_is_read_unless_a_type_around_the_name_may_inherit_another() {
        assert_eq!(target(&[], true), Some(4));
        assert_eq!(target(&[], false), None);
        assert_eq!(target(&["a.Up"], true), None);
        assert_eq!(target(&["lib.Far"], true), None);
        // Of types that are below one another, which no program compiles, nothing is known.
        assert_eq!(target(&["a.Low"], true), None);
        // The language says what its own class above every class has.
        assert_eq!(target(&["java.lang.Object"], true), Some(4));
    }

    /// The file whose `Two.NAME` is read in package `a`, which imports the types of `y` on demand:
    /// `y.Two` is declared, and so is `a.Two` in each of `roots`.
    fn two(from: &str, roots: &[&str], tree_files: &[&str]) -> Option<String> {
        let mut candidates = Vec::new();
        let mut declare = |path: &str, package: &str| {
            let at = candidates.len() as u64;
            let open = JavaFacts {
                public: Some(1),
                ..JavaFacts::default()
            };
            let constant = JavaFacts {
                through_type: Some(1),
                ..JavaFacts::default()
            };
            candidates.extend([
                candidate(at, path, labels::FILE, path, in_package(package)),
                candidate(at + 1, path, labels::TYPE, "Two", open),
                candidate(at + 2, path, labels::FIELD, "Two.NAME", constant),
            ]);
        };
        declare("y/Two.java", "y");
        for root in roots {
            declare(&format!("{root}/a/Two.java"), "a");
        }
        let at = candidates.len() as u64;
        candidates.push(candidate(at, from, labels::FILE, from, in_package("a")));
        let paths: Vec<String> = candidates.iter().map(|c| c.path.clone()).collect();
        let found = read(candidates, tree_files, from, &["a.Two", "y.Two"], &[]);
        found.map(|id| paths[id as usize].clone())
    }

    #[test]
    fn a_type_that_is_not_known_ends_the_lookup_and_only_one_that_is_not_there_goes_on() {
        let of = |path: &str| Some(path.to_string());
        let from = "m3/a/Use.java";
        assert_eq!(two(from, &[], &[]), of("y/Two.java"));
        assert_eq!(two(from, &["m1"], &[]), of("m1/a/Two.java"));
        assert_eq!(two(from, &["m1", "m2"], &[]), None);
        assert_eq!(two(from, &["m1", "m3"], &[]), of("m3/a/Two.java"));
    }

    #[test]
    fn a_type_a_syntax_error_may_hide_ends_the_lookup() {
        let broken = JavaFacts {
            unsure: vec!["Two".to_string()],
            ..in_package("a")
        };
        let open = JavaFacts {
            public: Some(1),
            ..JavaFacts::default()
        };
        let constant = JavaFacts {
            through_type: Some(1),
            ..JavaFacts::default()
        };
        let file = |id, path, facts| candidate(id, path, labels::FILE, path, facts);
        let target = |other: JavaFacts| {
            let candidates = vec![
                file(0, "y/Two.java", in_package("y")),
                candidate(1, "y/Two.java", labels::TYPE, "Two", open.clone()),
                candidate(2, "y/Two.java", labels::FIELD, "Two.NAME", constant.clone()),
                file(3, "a/Use.java", in_package("a")),
                file(4, "a/Many.java", other),
            ];
            read(candidates, &[], "a/Use.java", &["a.Two", "y.Two"], &[])
        };
        assert_eq!(target(in_package("a")), Some(2));
        assert_eq!(target(broken), None);
    }

    #[test]
    fn a_file_that_is_not_read_may_declare_the_type_it_is_named_for() {
        let of = |path: &str| Some(path.to_string());
        let from = "m3/a/Use.java";
        assert_eq!(two(from, &[], &["m1/a/Two.java"]), None);
        assert_eq!(two(from, &[], &["a/Two.java"]), None);
        assert_eq!(two(from, &["m1"], &["m2/a/Two.java"]), None);
        assert_eq!(two(from, &["m3"], &["m2/a/Two.java"]), of("m3/a/Two.java"));
        let others = ["m1/b/Two.java", "ma/Two.java", "m1/a/Two.kt", "y/Two.java"];
        assert_eq!(two(from, &[], &others), of("y/Two.java"));
    }
}
