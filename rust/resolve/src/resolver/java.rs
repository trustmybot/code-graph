//! The member of a type of another Java file that `Type.NAME`, `Type::name` or a statically imported
//! `NAME` means, on the proof of the Java Language Specification, Java SE 21: the type by its canonical
//! name, and the member by what the type itself declares. The reader's file has said what its own text
//! shows (`JavaUse`); what other files declare is looked up here.
use super::*;

/// The types of the repo's packages: each top-level type (7.6) by its package and name, whichever
/// file of the package declares it.
#[derive(Default)]
pub(super) struct JavaPackages(HashMap<(String, String), Vec<u64>>);

impl JavaPackages {
    pub(super) fn new(candidates: &[Candidate]) -> Self {
        let packages: HashMap<&str, &str> = candidates
            .iter()
            .filter(|c| c.kind == labels::FILE)
            .filter_map(|c| Some((c.path.as_str(), c.java.as_ref()?.package.as_deref()?)))
            .collect();
        let mut types: HashMap<(String, String), Vec<u64>> = HashMap::new();
        for c in candidates {
            if let Some(package) = packages.get(c.path.as_str())
                && c.kind == labels::TYPE
                && c.reach.is_none()
                && !c.qualified_name.contains('.')
            {
                types
                    .entry((package.to_string(), c.qualified_name.clone()))
                    .or_default()
                    .push(c.id);
            }
        }
        Self(types)
    }
}

impl Resolver {
    /// The constant or the method `edge`, written in the Java file `from`, names in another file: the
    /// one member of its name the type itself declares.
    pub(super) fn java_member(&self, from: &str, edge: &ExtractedEdge) -> Option<u64> {
        let used = edge.java.as_deref()?;
        // A field or a member type that a type around the name inherits is nearer than any import.
        let file = *self.modules.get(from)?;
        if !used
            .within
            .iter()
            .all(|&row| self.supertypes_lack(file + row as u64, &used.name))
        {
            return None;
        }
        let (mut at, members) = self.java_type_used(from, edge.key.as_deref()?, used)?;
        for member in members {
            let outer = self.candidate(at)?;
            // `Outer.Inner` is a field of the name before it is a member type (6.5.2).
            if self
                .java_members(outer, member, labels::FIELD)
                .next()
                .is_some()
                || !self.supertypes_lack(at, member)
            {
                return None;
            }
            at = self.java_member_type(outer, member)?;
        }
        let holder = self.candidate(at)?;
        let id = if edge.kind == VALUE_REFERENCE {
            sole(&self.own_methods(holder, &edge.dst_name))
        } else {
            self.own_field(holder, &edge.dst_name)
        }?;
        let facts = self.candidate(id)?.java.as_ref()?;
        (facts.through_type == Some(1)).then_some(id)
    }

    /// The type the first name of a use means, and the names of member types written after it: a type
    /// in scope, or, when none has the name, a package's, whose name goes on through the names after.
    fn java_type_used<'a>(
        &self,
        from: &str,
        names: &[String],
        used: &'a JavaUse,
    ) -> Option<(u64, &'a [String])> {
        if let Some(found) = self.java_type_in_scope(from, names) {
            return found.map(|id| (id, used.members.as_slice()));
        }
        if used.package != Some(1) {
            return None;
        }
        let mut package = used.name.clone();
        for (at, name) in used.members.iter().enumerate() {
            if let Some(found) = self.java_top_type(from, &package, name) {
                return found.map(|id| (id, &used.members[at + 1..]));
            }
            package = format!("{package}.{name}");
        }
        None
    }

    /// The type a name means by the canonical names it may have, in the order they are looked up
    /// (6.4.1): the first when a type has it, else the one the on-demand imports give, which must be
    /// public (7.5.2). None when no type of the repo has any of them, Some(None) when none is proven.
    fn java_type_in_scope(&self, from: &str, names: &[String]) -> Option<Option<u64>> {
        let (first, on_demand) = names.split_first()?;
        if let Some(found) = self.java_type_at(from, first) {
            return Some(found);
        }
        let mut given = Vec::new();
        for found in on_demand.iter().filter_map(|n| self.java_type_at(from, n)) {
            match found.filter(|&id| self.is_public(id)) {
                Some(id) if given.contains(&id) => {}
                Some(id) => given.push(id),
                None => return Some(None),
            }
        }
        (!given.is_empty()).then(|| sole(&given))
    }

    /// The type with the canonical name `name`, as `java_type_in_scope` says it.
    fn java_type_at(&self, from: &str, name: &str) -> Option<Option<u64>> {
        let parts: Vec<&str> = name.split('.').collect();
        (0..parts.len()).rev().find_map(|outermost| {
            let package = parts[..outermost].join(".");
            let top = self.java_top_type(from, &package, parts[outermost])?;
            Some(parts[outermost + 1..].iter().try_fold(top?, |at, member| {
                self.java_member_type(self.candidate(at)?, member)
            }))
        })
    }

    /// The top-level type `name` of `package`; of several, as two source roots may hold, the one
    /// beside `from`.
    fn java_top_type(&self, from: &str, package: &str, name: &str) -> Option<Option<u64>> {
        let key = (package.to_string(), name.to_string());
        let declared = self.java_packages.0.get(&key)?;
        if declared.len() == 1 {
            return Some(sole(declared));
        }
        let folder = posix::dirname(from);
        let beside: Vec<u64> = declared
            .iter()
            .copied()
            .filter(|&id| {
                self.candidate(id)
                    .is_some_and(|c| posix::dirname(&c.path) == folder)
            })
            .collect();
        Some(sole(&beside))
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

    /// Whether it is proven that the type `id` inherits no field and no member type named `name`:
    /// each type above it is one of the repo, and none declares the name.
    fn supertypes_lack(&self, id: u64, name: &str) -> bool {
        let mut seen = HashSet::from([id]);
        let mut ahead = vec![id];
        while let Some(cls) = ahead.pop().and_then(|id| self.candidate(id)) {
            let facts = cls.java.as_ref();
            for names in facts.into_iter().flat_map(|facts| &facts.supertypes) {
                let above = self.java_type_in_scope(&cls.path, names).flatten();
                let Some(above) = above.and_then(|id| self.candidate(id)) else {
                    return false;
                };
                let declares = |kind| self.java_members(above, name, kind).next().is_some();
                if declares(labels::FIELD) || declares(labels::TYPE) {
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

    /// A repo of `package a` with the type `Up` in Up.java, its field `NAME` a constant or not, and
    /// the reader `Use` in Use.java, below `above`.
    fn target(above: &[&str], constant: bool) -> Option<u64> {
        let candidate = |id, path: &str, kind: &str, name: &str, java| Candidate {
            id,
            path: path.to_string(),
            kind: kind.to_string(),
            qualified_name: name.to_string(),
            reach: None,
            within: None,
            parent: Some(if kind == labels::FIELD { id - 1 } else { 0 }),
            line: None,
            makes_objects: None,
            bases: None,
            fields: None,
            data: None,
            getter: None,
            java: Some(Box::new(java)),
        };
        let file = || JavaFacts {
            package: Some("a".to_string()),
            ..JavaFacts::default()
        };
        let below = |names: &[&str]| JavaFacts {
            supertypes: names.iter().map(|n| vec![n.to_string()]).collect(),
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
        let read = ExtractedEdge {
            kind: FIELD_EDGES[0].to_string(),
            dst_name: "NAME".to_string(),
            key: Some(vec!["a.Up".to_string()]),
            java: Some(Box::new(JavaUse {
                name: "NAME".to_string(),
                within: vec![1],
                ..JavaUse::default()
            })),
            ..ExtractedEdge::default()
        };
        let resolver = Resolver::new(
            candidates,
            &[],
            ImportConfig::default(),
            HashMap::new(),
            &HashSet::new(),
        );
        resolver.resolve("a/Use.java", &read).map(|found| found.dst)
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
}
