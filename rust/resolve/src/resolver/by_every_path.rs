//! The lookups through re-exports and parent classes as they were written before they visited each
//! file and class once: every path is tried, each with its own list of what it passed. They define
//! the answers, and the tests here compare the resolver's with them on small random repos.
use super::*;

struct Followed {
    origin: Option<Origin>,
    cut: bool,
}

struct ByEveryPath<'a>(&'a Resolver, RefCell<HashMap<Asked, Option<Origin>>>);

impl ByEveryPath<'_> {
    /// `seen` holds each file and name the chain has passed: a file may come twice under two names.
    fn follow(&self, path: &str, name: &str, seen: &HashSet<(String, String)>) -> Followed {
        // A script gives only what it exports: a name it declares may be private, or exported as
        // another while that name is given to something else.
        if !builtins::is_script(path) && self.0.declares(path, name) {
            return Followed {
                origin: Some(Origin::Declared {
                    path: path.to_string(),
                    name: name.to_string(),
                }),
                cut: false,
            };
        }
        let key = (path.to_string(), name.to_string());
        if seen.contains(&key) {
            return Followed {
                origin: None,
                cut: true,
            };
        }
        if let Some(known) = self.1.borrow().get(&key) {
            return Followed {
                origin: known.clone(),
                cut: false,
            };
        }
        let mut deeper = seen.clone();
        deeper.insert(key.clone());
        let result = self.follow_exports(path, name, &deeper);
        // An answer cut short by a cycle holds only for the chain that asked.
        if !result.cut {
            self.1.borrow_mut().insert(key, result.origin.clone());
        }
        result
    }

    fn follow_exports(&self, path: &str, name: &str, seen: &HashSet<(String, String)>) -> Followed {
        let none = |cut| Followed { origin: None, cut };
        let entries: &[ExtractedExport] = self.0.exports.get(path).map_or(&[], Vec::as_slice);
        // A name the file exports by name wins over every star.
        let by_name: Vec<&ExtractedExport> = entries
            .iter()
            .filter(|e| match e {
                ExtractedExport::Name { name: n, .. }
                | ExtractedExport::Held { name: n, .. }
                | ExtractedExport::Namespace { name: n, .. } => n == name,
                _ => false,
            })
            .collect();
        // The signatures of an overloaded default export each export the one name.
        if by_name.iter().any(|e| e != &by_name[0]) {
            return none(false);
        }
        match by_name.first() {
            Some(ExtractedExport::Namespace { source, .. }) => {
                return Followed {
                    origin: self.0.module_file(path, source).map(Origin::Namespace),
                    cut: false,
                };
            }
            Some(ExtractedExport::Held {
                original, source, ..
            }) => {
                let whole = self
                    .0
                    .module_file(path, source)
                    .map_or(none(false), |file| self.follow(&file, WHOLE_EXPORT, seen));
                let variable = || {
                    self.0.declares(path, original).then(|| Origin::Declared {
                        path: path.to_string(),
                        name: original.clone(),
                    })
                };
                return Followed {
                    origin: whole.origin.or_else(variable),
                    cut: whole.cut,
                };
            }
            Some(ExtractedExport::Name {
                original,
                source,
                target,
                ..
            }) => {
                if let Some(id) = target {
                    let id = *id as u64;
                    let known = self.0.by_id.contains_key(&id);
                    return Followed {
                        origin: known.then_some(Origin::Symbol(id)),
                        cut: false,
                    };
                }
                let Some(source) = source else {
                    let origin = self.0.declares(path, original).then(|| Origin::Declared {
                        path: path.to_string(),
                        name: original.clone(),
                    });
                    return Followed { origin, cut: false };
                };
                return match self.0.module_file(path, source) {
                    None => none(false),
                    Some(file) => self.follow(&file, original, seen),
                };
            }
            _ => {}
        }
        let python = self.0.is_python(path);
        // A star never gives a default export, nor a CommonJS module as a whole.
        if !python && matches!(name, "default" | WHOLE_EXPORT) {
            return none(false);
        }
        let mut origin: Option<Origin> = None;
        let mut cut = false;
        let mut unproven = false;
        for star in entries {
            let ExtractedExport::Star { source } = star else {
                continue;
            };
            let Some(file) = self.0.module_file(path, source) else {
                unproven = true;
                continue;
            };
            if python {
                // Python's star gives the names of `__all__`, else every name not starting with `_`.
                let all = self.0.exports.get(&file).and_then(|list| {
                    list.iter().find_map(|e| match e {
                        ExtractedExport::All { names } => Some(names),
                        _ => None,
                    })
                });
                match all {
                    Some(None) => {
                        unproven = true;
                        continue;
                    }
                    Some(Some(names)) if !names.iter().any(|n| n == name) => continue,
                    None if name.starts_with('_') => continue,
                    _ => {}
                }
            }
            let step = self.follow(&file, name, seen);
            cut = cut || step.cut;
            let Some(found) = step.origin else {
                continue;
            };
            if origin.as_ref().is_some_and(|o| *o != found) {
                return none(cut);
            }
            origin = Some(found);
        }
        // A star that cannot be followed may give the name too: no star's answer is then proof.
        Followed {
            origin: if unproven { None } else { origin },
            cut,
        }
    }

    /// The method `name` of a class as the language finds it on the object itself: the class's own,
    /// else its parents'. The first class that has the name decides.
    fn method_of(&self, cls: &Candidate, name: &str, read: bool, seen: &HashSet<u64>) -> Member {
        if seen.contains(&cls.id)
            || cls
                .fields
                .as_ref()
                .is_some_and(|f| f.iter().any(|n| n == name))
        {
            return Member::Unproven;
        }
        let own = self.0.own_methods(cls, name);
        if !own.is_empty() {
            return self
                .0
                .one_method(&own, read)
                .map_or(Member::Unproven, Member::Found);
        }
        self.through_parents(cls, seen, |parent, seen| {
            self.method_of(parent, name, read, seen)
        })
    }

    /// The answer of `lookup` through each parent of `cls`, in order: one member found, none, or unproven.
    fn through_parents(
        &self,
        cls: &Candidate,
        seen: &HashSet<u64>,
        lookup: impl Fn(&Candidate, &HashSet<u64>) -> Member,
    ) -> Member {
        let mut found: Vec<u64> = Vec::new();
        let mut deeper = seen.clone();
        deeper.insert(cls.id);
        // Every lookup is a pure answer, so looking each parent up first answers as the TypeScript loop does.
        for parent in self.0.parents_of(cls) {
            let Some(parent) = parent else {
                return Member::Unproven;
            };
            match lookup(parent, &deeper) {
                Member::Unproven => return Member::Unproven,
                Member::Found(id) if !found.contains(&id) => found.push(id),
                _ => {}
            }
        }
        if found.len() > 1 {
            Member::Unproven
        } else {
            found
                .first()
                .map_or(Member::Absent, |&id| Member::Found(id))
        }
    }

    /// Whether the declarations of one type declare `name` as data, themselves or through the types
    /// they extend; None when that is not proven, as with a method of that name or an unknown base.
    fn declares_data(
        &self,
        types: &[&Candidate],
        name: &str,
        seen: &mut HashSet<u64>,
    ) -> Option<bool> {
        let lists = |list: &Option<Vec<String>>| list.iter().flatten().any(|n| n == name);
        if types.is_empty()
            || types
                .iter()
                .any(|t| !seen.insert(t.id) || !self.0.own_methods(t, name).is_empty())
        {
            return None;
        }
        if types.iter().any(|t| lists(&t.data)) {
            return Some(true);
        }
        if types.iter().any(|t| lists(&t.fields)) {
            return None;
        }
        let mut found = false;
        for t in types {
            for base in t.bases.iter().flatten() {
                let bases = self.0.types_named(&t.path, base, t.line);
                found |= self.declares_data(&bases, name, seen)?;
            }
        }
        Some(found)
    }

    /// The field `name` of a class as an access on the object itself finds it, by the lookup
    /// method_of makes; a method or any other name the class binds stops it with no field.
    fn field_of(&self, cls: &Candidate, name: &str, seen: &HashSet<u64>) -> Member {
        if seen.contains(&cls.id) {
            return Member::Unproven;
        }
        if let Some(id) = self.0.own_field(cls, name) {
            return Member::Found(id);
        }
        if !self.0.own_methods(cls, name).is_empty()
            || cls
                .fields
                .as_ref()
                .is_some_and(|f| f.iter().any(|n| n == name))
        {
            return Member::Unproven;
        }
        self.through_parents(cls, seen, |parent, seen| self.field_of(parent, name, seen))
    }
}

/// A random number generator with a fixed start, so each run makes the same repos.
struct Random(u64);

impl Random {
    fn below(&mut self, end: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) as usize % end
    }

    fn one_of<T: Copy>(&mut self, list: &[T]) -> T {
        list[self.below(list.len())]
    }
}

fn candidate(id: u64, path: &str, kind: &str, name: &str) -> Candidate {
    serde_json::from_value(serde_json::json!({
        "id": id, "path": path, "kind": kind, "qualifiedName": name, "qualified_name": name,
    }))
    .expect("a candidate")
}

fn resolver(
    candidates: &[Candidate],
    pending: &[Pending],
    exports: &HashMap<String, Vec<ExtractedExport>>,
) -> Resolver {
    Resolver::new(
        candidates.to_vec(),
        pending,
        ImportConfig::default(),
        exports.clone(),
        &HashSet::new(),
    )
}

const NAMES: [&str; 3] = ["a", "b", "_c"];

fn random_export(random: &mut Random, python: bool, files: usize) -> ExtractedExport {
    // One more than there are: a module that is no file of the repo.
    let to = random.below(files * 8 + 1) / 8;
    let source = if python {
        format!(".f{to}")
    } else {
        format!("./f{to}")
    };
    let name = random.one_of(&NAMES).to_string();
    let original = random.one_of(&NAMES).to_string();
    match (random.below(20), python) {
        (0..12, _) => ExtractedExport::Star { source },
        (12, true) => ExtractedExport::All {
            names: Some(vec![name, original]),
        },
        (13, true) if random.below(4) == 0 => ExtractedExport::All { names: None },
        (12, false) => ExtractedExport::Namespace { name, source },
        (13, false) => ExtractedExport::Held {
            name,
            original,
            source,
        },
        (14, false) => ExtractedExport::Held {
            name: WHOLE_EXPORT.to_string(),
            original,
            source,
        },
        (15, false) => ExtractedExport::Name {
            name: WHOLE_EXPORT.to_string(),
            original,
            source: Some(source),
            target: None,
        },
        (16, false) => ExtractedExport::Name {
            name,
            original,
            source: None,
            target: Some(random.below(30)),
        },
        (17, false) => ExtractedExport::Name {
            name,
            original,
            source: None,
            target: None,
        },
        _ => ExtractedExport::Name {
            name,
            original,
            source: Some(source),
            target: None,
        },
    }
}

/// A resolver over a few random files, and every name to ask of each. A file has `stars` stars
/// besides its other exports, which make cycles common.
fn random_repo(random: &mut Random, python: bool, stars: usize) -> (Resolver, Vec<Asked>) {
    let ending = if python { "py" } else { "ts" };
    let files = 2 + random.below(5);
    let mut candidates = Vec::new();
    let mut exports: HashMap<String, Vec<ExtractedExport>> = HashMap::new();
    let mut asked: Vec<Asked> = Vec::new();
    for f in 0..files {
        let path = format!("f{f}.{ending}");
        candidates.push(candidate(
            candidates.len() as u64,
            &path,
            labels::FILE,
            &path,
        ));
        for name in NAMES {
            if random.below(5) == 0 {
                candidates.push(candidate(
                    candidates.len() as u64,
                    &path,
                    labels::FUNCTION,
                    name,
                ));
                if !python && random.below(3) > 0 {
                    exports
                        .entry(path.clone())
                        .or_default()
                        .push(ExtractedExport::Name {
                            name: name.to_string(),
                            original: name.to_string(),
                            source: None,
                            target: None,
                        });
                }
            }
            asked.push((path.clone(), name.to_string()));
        }
        asked.push((path.clone(), WHOLE_EXPORT.to_string()));
        let list = exports.entry(path).or_default();
        for _ in 0..random.below(4) {
            list.push(random_export(random, python, files));
        }
        for _ in 0..stars {
            let dots = if python { "." } else { "./" };
            let source = format!("{dots}f{}", random.below(files));
            list.push(ExtractedExport::Star { source });
        }
    }
    (resolver(&candidates, &[], &exports), asked)
}

#[test]
fn names_followed_through_random_exports_end_where_every_path_does() {
    let mut random = Random(1);
    let (mut found, mut unproven) = (0, 0);
    for round in 0..30_000 {
        let (resolver, mut asked) = random_repo(&mut random, round % 3 == 0, 0);
        let defined = ByEveryPath(&resolver, RefCell::default());
        // In a random order, each answer kept for the next.
        while !asked.is_empty() {
            let (path, name) = asked.swap_remove(random.below(asked.len()));
            let expected = defined.follow(&path, &name, &HashSet::new()).origin;
            if expected.is_some() {
                found += 1
            } else {
                unproven += 1
            }
            assert_eq!(
                resolver.origin_of(&path, &name),
                Ok(expected),
                "round {round}: {name} of {path} in {:#?}",
                resolver.exports
            );
        }
    }
    assert!(
        found > 50_000 && unproven > 50_000,
        "{found} found, {unproven} not"
    );
}

/// Whether a question leads back to itself.
fn in_a_cycle(resolver: &Resolver, question: &Asked) -> bool {
    let mut seen = HashSet::new();
    let mut ahead = vec![question.clone()];
    while let Some((path, name)) = ahead.pop() {
        for next in resolver.export_step(&path, &name).next {
            if next == *question {
                return true;
            }
            if seen.insert(next.clone()) {
                ahead.push(next);
            }
        }
    }
    false
}

#[test]
fn an_answer_whose_search_is_cut_is_the_one_every_path_gives_or_not_known() {
    let mut random = Random(3);
    // The questions left not known outside every cycle, then those in one: all, and those of them
    // that every path gives an answer.
    let mut cut = [[0; 2]; 2];
    let (mut found, mut none) = (0, 0);
    for round in 0..15_000 {
        let stars = 1 + round % 2;
        let (mut resolver, mut asked) = random_repo(&mut random, round % 3 == 0, stars);
        resolver.cycle_steps_max = random.below(12);
        let defined = ByEveryPath(&resolver, RefCell::default());
        while !asked.is_empty() {
            let question = asked.swap_remove(random.below(asked.len()));
            let (path, name) = &question;
            let expected = defined.follow(path, name, &HashSet::new()).origin;
            let Ok(answer) = resolver.origin_of(path, name) else {
                let [all, answered] = &mut cut[usize::from(in_a_cycle(&resolver, &question))];
                *all += 1;
                *answered += usize::from(expected.is_some());
                continue;
            };
            if answer.is_some() {
                found += 1
            } else {
                none += 1
            }
            assert_eq!(
                answer, expected,
                "round {round}: {name} of {path} in {:#?}",
                resolver.exports
            );
        }
    }
    println!("not known outside a cycle and in one, [all, answered by every path]: {cut:?}");
    println!("{found} found, {none} not");
    assert!(
        cut.into_iter().flatten().all(|count| count > 100) && found > 50_000 && none > 50_000,
        "{cut:?} not known, {found} found, {none} not"
    );
}

#[test]
fn members_looked_up_through_random_parents_are_those_every_path_finds() {
    let mut random = Random(2);
    let mut counts = [0; 5];
    for round in 0..30_000 {
        let classes = 1 + random.below(6);
        let mut candidates = Vec::new();
        for c in 0..classes {
            let id = candidates.len() as u64;
            let name = format!("C{c}");
            let mut class = candidate(id, "a.ts", labels::TYPE, &name);
            class.makes_objects = Some(1);
            // Mostly of the classes before it, so that most repos have no cycle.
            let bases = (0..random.below(4)).map(|_| match random.below(30) {
                0 => "Outside".to_string(),
                1 => format!("C{}", random.below(classes)),
                _ => format!("C{}", random.below(c.max(1))),
            });
            class.bases = Some(
                bases
                    .filter(|base| *base != name || round % 10 == 0)
                    .collect(),
            );
            class.fields = (random.below(12) == 0).then(|| vec!["m".to_string()]);
            class.data = (random.below(4) == 0).then(|| vec!["m".to_string()]);
            candidates.push(class);
            for kind in [labels::METHOD, labels::FIELD] {
                if random.below(5) == 0 {
                    let mut member =
                        candidate(candidates.len() as u64, "a.ts", kind, &format!("{name}.m"));
                    member.parent = Some(id);
                    candidates.push(member);
                }
            }
        }
        let resolver = resolver(&candidates, &[], &HashMap::new());
        let defined = ByEveryPath(&resolver, RefCell::default());
        for cls in resolver.candidates.iter().filter(|c| c.is_class()) {
            let method = defined.method_of(cls, "m", false, &HashSet::new());
            let field = defined.field_of(cls, "m", &HashSet::new());
            let data = defined.declares_data(&[cls], "m", &mut HashSet::new()) == Some(true);
            for (count, seen) in counts.iter_mut().zip([
                method.id().is_some(),
                method == Member::Unproven,
                field.id().is_some(),
                field == Member::Unproven,
                data,
            ]) {
                *count += usize::from(seen);
            }
            assert_eq!(
                resolver.method_of(cls, "m", false),
                method,
                "round {round}: {candidates:#?}"
            );
            assert_eq!(
                resolver.field_of(cls, "m"),
                field,
                "round {round}: {candidates:#?}"
            );
            assert_eq!(
                resolver.declares_data(vec![cls], "m"),
                data,
                "round {round}: {candidates:#?}"
            );
        }
    }
    assert!(counts.iter().all(|&count| count > 5_000), "{counts:?}");
}
