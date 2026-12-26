//! What of another Java file a name means: the type `new Type()` or a heritage clause names, and the
//! member of a type that `Type.NAME`, `Type::name`, `Type.name()` or a statically imported `NAME` or
//! `name()` names, on the proof of the Java Language Specification, Java SE 21: the type by its canonical
//! name, and a member by what the type itself declares. The reader's file has said what its own text
//! shows (`JavaUse`); what other files declare is looked up here. At each scope a lookup finds one type,
//! none, or that it is not known (`Answer`): only none goes on to the next scope.
use super::*;
use code_graph_extract::contract::JavaName;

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
    /// of its name, a constant or a method, that a type itself declares.
    pub(super) fn java_target(&self, from: &str, edge: &ExtractedEdge) -> Option<u64> {
        let used = edge.java.as_deref()?;
        // What a type around the name inherits by it is nearer than any import (6.4.1, 15.12.1).
        let nearer: &[&str] = match used.is {
            JavaName::Value => &[labels::FIELD, labels::TYPE],
            JavaName::Type => &[labels::TYPE],
            JavaName::Method => &[labels::METHOD],
        };
        let file = *self.modules.get(from)?;
        if !used
            .within
            .iter()
            .all(|&row| self.supertypes_lack(file + row as u64, &used.name, nearer))
        {
            return None;
        }
        let named = self
            .java_type_used(from, edge.key.as_deref()?, used)
            .ok()??;
        if used.is == JavaName::Type {
            return Some(named);
        }
        let holder = self.candidate(named)?;
        let called = edge.call == Some(1);
        let id = if called || edge.kind == VALUE_REFERENCE {
            sole(&self.own_methods(holder, &edge.dst_name))
        } else {
            self.own_field(holder, &edge.dst_name)
        }?;
        let facts = self.candidate(id)?.java.as_ref()?;
        // A type's name calls no method but a static one (15.12.3).
        (facts.through_type == Some(1) && (!called || facts.is_static == Some(1))).then_some(id)
    }

    /// The type a use names by its first name and the names of member types written after it.
    fn java_type_used(&self, from: &str, names: &[String], used: &JavaUse) -> Answer<u64> {
        let Some((mut at, members)) = self.java_first_type(from, names, used)? else {
            return Ok(None);
        };
        for member in members {
            // In an expression `Outer.Inner` is a field of the name before it is a member type (6.5.2).
            let field_first = used.is == JavaName::Value;
            let outer = self.candidate(at).ok_or(NotKnown)?;
            if field_first
                && (self
                    .java_members(outer, member, labels::FIELD)
                    .next()
                    .is_some()
                    || !self.supertypes_lack(at, member, &[labels::FIELD, labels::TYPE]))
            {
                return Err(NotKnown);
            }
            at = self.java_member_type(outer, member).ok_or(NotKnown)?;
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
    /// (6.4.1): the first when a type has it, else the one the on-demand imports give, which must be
    /// public (7.5.2). None when no type of the repo has any of them. An import of the member types of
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
            if self.only_inherits(from, name) {
                may_be_inherited = true;
                continue;
            }
            let Some(found) = self.java_type_at(from, name)? else {
                continue;
            };
            if !self.is_public(found) || given.is_some_and(|known| known != found) {
                return Err(NotKnown);
            }
            given = Some(found);
        }
        if given.is_none() && may_be_inherited {
            return Err(NotKnown);
        }
        Ok(given)
    }

    /// Whether the canonical name `name` is written as a member type of a type of the repo that
    /// declares none of that name, so that it has one only by inheritance.
    fn only_inherits(&self, from: &str, name: &str) -> bool {
        let Some((holder, member)) = name.rsplit_once('.') else {
            return false;
        };
        let holder = self.java_type_at(from, holder).ok().flatten();
        holder.and_then(|id| self.candidate(id)).is_some_and(|c| {
            c.java.as_ref().is_none_or(|facts| facts.broken != Some(1))
                && self.java_members(c, member, labels::TYPE).next().is_none()
        })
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

    /// Whether a type and every type around it are public.
    fn is_public(&self, id: u64) -> bool {
        let mut at = self.candidate(id);
        while let Some(c) = at.filter(|c| c.kind == labels::TYPE) {
            if c.java.as_ref().and_then(|facts| facts.public) != Some(1) {
                return false;
            }
            at = c.parent.and_then(|p| self.candidate(p));
        }
        true
    }

    /// Whether it is proven that the type `id` inherits no member named `name` of the `kinds`: each
    /// type above it is one of the repo, none declares the name, and no syntax error hides what they,
    /// or the type itself, may declare.
    fn supertypes_lack(&self, id: u64, name: &str, kinds: &[&str]) -> bool {
        let mut seen = HashSet::from([id]);
        let mut ahead = vec![id];
        while let Some(at) = ahead.pop() {
            let Some(cls) = self.candidate(at) else {
                return false;
            };
            let facts = cls.java.as_ref();
            if facts.is_some_and(|facts| facts.broken == Some(1)) {
                return false;
            }
            for (names, used) in facts.into_iter().flat_map(|facts| &facts.supertypes) {
                let above = self.java_type_used(&cls.path, names, used);
                let Some(above) = above.ok().flatten().and_then(|id| self.candidate(id)) else {
                    return false;
                };
                let declares = |kind: &&str| match *kind {
                    labels::METHOD => !self.own_methods(above, name).is_empty(),
                    kind => self.java_members(above, name, kind).next().is_some(),
                };
                if kinds.iter().any(declares) {
                    return false;
                }
                if seen.insert(above.id) {
                    ahead.push(above.id);
                }
            }
        }
        true
    }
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
                within: within.to_vec(),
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
        // Types that are below one another, which no program compiles, end the lookup.
        assert_eq!(target(&["a.Low"], true), Some(4));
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
