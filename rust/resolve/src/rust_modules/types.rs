//! What a name is among the types of a Rust module (names/namespaces.html): an item of it, what a
//! `use` there brings in, or, where it holds none, what a glob import there gives
//! (items/use-declarations.html#glob-imports). A name is a type here only when one source gives it
//! and nothing else may.
use std::collections::{BTreeSet, HashSet};

use code_graph_extract::contract::{ModuleItem, Seen, TypeItem};
use code_graph_extract::rust::is_prelude_type;

use super::{Asked, OWN_MODULE, Place, Reached, Reading, STEPS_MAX, names_in};

/// What a module gives under a name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Given {
    /// The type of the candidate's id.
    Is(u64),
    Not,
    /// It may give one that is not known.
    Unknown,
}

/// A lookup under way: the modules it is in, and how many it has asked.
#[derive(Default)]
struct Lookup {
    within: HashSet<Place>,
    steps: usize,
}

impl Reading<'_> {
    /// The type `name` of the module at `path`, written in `from`, by its candidate's id.
    pub(super) fn type_of(&self, from: &str, path: &str, name: &str) -> Option<u64> {
        let found = self.type_through(from, path, name, &mut Lookup::default());
        match found {
            Given::Is(id) => Some(id),
            Given::Not | Given::Unknown => None,
        }
    }

    /// The type `name` that the module `path` of the file `from`, `self` and the inline modules to it,
    /// has for its own code.
    pub(super) fn type_within(&self, from: &str, path: &str, name: &str) -> Option<u64> {
        let inline = path.strip_prefix(OWN_MODULE)?;
        let place = (from.to_string(), names_in(inline));
        match self.type_in(&place, name, &[], &mut Lookup::default()) {
            Given::Is(id) => Some(id),
            Given::Not | Given::Unknown => None,
        }
    }

    /// The modules at `path`, written in `from`: more than one when the file is in two crates. None
    /// when a step to one is not proven.
    fn modules_of(&self, from: &str, path: &str) -> Option<BTreeSet<Place>> {
        let path = self.written.path_in(from, path)?;
        // The last name is the module's own, so that each one before it is looked up as a module.
        let names = path.split("::").chain([OWN_MODULE]).map(str::to_string);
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
        let mut places = BTreeSet::new();
        while let Some(next) = asked.pop() {
            if next.ahead.is_empty() {
                places.insert((next.file, next.module));
                continue;
            }
            if !seen.insert(next.clone()) {
                continue;
            }
            if seen.len() > STEPS_MAX {
                return None;
            }
            match self.step(next, &there)? {
                Reached::On(paths) => asked.extend(paths),
                Reached::Value(_) => return None,
            }
        }
        (!places.is_empty()).then_some(places)
    }

    /// What `name` is in the module at `path`, written in `from`: a type when each module it may be
    /// has the same one.
    fn type_through(&self, from: &str, path: &str, name: &str, lookup: &mut Lookup) -> Given {
        let Some(places) = self.modules_of(from, path) else {
            return Given::Unknown;
        };
        let given: Vec<Given> = places
            .iter()
            .map(|place| self.type_in(place, name, &[], lookup))
            .collect();
        match given.as_slice() {
            [first, others @ ..] if others.iter().all(|other| other == first) => *first,
            _ => Given::Unknown,
        }
    }

    /// What the module `place` gives as `name` to each of the modules `importers`, whose globs lead
    /// to it one after the other, or with none to a path that names it.
    fn type_in(
        &self,
        place: &Place,
        name: &str,
        importers: &[Place],
        lookup: &mut Lookup,
    ) -> Given {
        lookup.steps += 1;
        if lookup.steps > STEPS_MAX || self.held(&place.0, &[], OWN_MODULE).is_empty() {
            return Given::Unknown;
        }
        // A glob that leads back to its own module gives it nothing more.
        if !lookup.within.insert(place.clone()) {
            return Given::Not;
        }
        let given = self.type_among(place, name, importers, lookup);
        lookup.within.remove(place);
        given
    }

    fn type_among(
        &self,
        place: &Place,
        name: &str,
        importers: &[Place],
        lookup: &mut Lookup,
    ) -> Given {
        let (file, module) = place;
        // The module that takes the file in may have the name.
        let is_included = module.is_empty() && self.written.included.contains(file);
        let mut held = self.held(file, module, name).iter();
        let own = held.find_map(|item| match item {
            ModuleItem::Type {
                is,
                seen,
                some_builds,
            } => Some((is, *seen, *some_builds)),
            _ => None,
        });
        let Some((is, seen, some_builds)) = own else {
            if is_included {
                return Given::Unknown;
            }
            return self.type_by_globs(place, name, importers, lookup);
        };
        match self.is_seen(place, seen, importers) {
            Some(true) => {}
            Some(false) => return Given::Not,
            None => return Given::Unknown,
        }
        // In the builds without the item, another source may give the name.
        if some_builds
            && (is_included
                || is_prelude_type(name)
                || self.type_by_globs(place, name, importers, lookup) != Given::Not)
        {
            return Given::Unknown;
        }
        match is {
            TypeItem::Declared(id) => Given::Is(*id as u64),
            TypeItem::Used { source, original } => {
                match self.type_through(file, source, original, lookup) {
                    Given::Is(id) => Given::Is(id),
                    // It brings in a value, and a glob may give the type.
                    Given::Not | Given::Unknown => Given::Unknown,
                }
            }
            TypeItem::Module | TypeItem::Unproven => Given::Unknown,
        }
    }

    /// What the globs of the module `place` give as `name`: a type when one source has it.
    fn type_by_globs(
        &self,
        place: &Place,
        name: &str,
        importers: &[Place],
        lookup: &mut Lookup,
    ) -> Given {
        let (file, module) = place;
        let mut found = Given::Not;
        for item in self.held(file, module, OWN_MODULE) {
            let ModuleItem::Glob {
                source,
                seen,
                some_builds,
            } = item
            else {
                continue;
            };
            match self.is_seen(place, *seen, importers) {
                Some(true) => {}
                Some(false) => continue,
                None => return Given::Unknown,
            }
            let places = source
                .as_deref()
                .and_then(|source| self.modules_of(file, source));
            let Some(places) = places else {
                return Given::Unknown;
            };
            let importers = [importers, std::slice::from_ref(place)].concat();
            for source in places {
                match self.type_in(&source, name, &importers, lookup) {
                    Given::Not => {}
                    // The prelude gives the name in the builds without the glob.
                    Given::Is(_) if *some_builds && is_prelude_type(name) => {
                        return Given::Unknown;
                    }
                    given if found == Given::Not || given == found => found = given,
                    _ => return Given::Unknown,
                }
                if found == Given::Unknown {
                    return found;
                }
            }
        }
        found
    }

    /// Whether each of `modules` may name what the module `place` has with the visibility `seen`;
    /// None when it is not known.
    fn is_seen(&self, place: &Place, seen: Seen, modules: &[Place]) -> Option<bool> {
        for by in modules {
            let holders = match seen {
                Seen::Everywhere => return Some(true),
                Seen::Unproven => return None,
                Seen::InCrate => {
                    if self.roots(&place.0)? != self.roots(&by.0)? {
                        return Some(false);
                    }
                    continue;
                }
                Seen::Inside => vec![place.clone()],
                Seen::Around => match place.1.split_last() {
                    Some((_, outer)) => vec![(place.0.clone(), outer.to_vec())],
                    None => self.parents(&place.0)?.to_vec(),
                },
            };
            if !self.is_within(by, &holders)? {
                return Some(false);
            }
        }
        Some(true)
    }

    /// Whether the module `place` is one of `holders` or in one; None when what it is in is not known.
    fn is_within(&self, place: &Place, holders: &[Place]) -> Option<bool> {
        let mut asked = vec![place.clone()];
        let mut seen = HashSet::new();
        let mut is_known = true;
        while let Some(at) = asked.pop() {
            if holders.contains(&at) {
                return Some(true);
            }
            if !seen.insert(at.clone()) {
                continue;
            }
            match at.1.split_last() {
                Some((_, outer)) => asked.push((at.0, outer.to_vec())),
                None => match self.parents(&at.0) {
                    Some(parents) => asked.extend(parents.to_vec()),
                    None => is_known = false,
                },
            }
        }
        is_known.then_some(false)
    }
}
