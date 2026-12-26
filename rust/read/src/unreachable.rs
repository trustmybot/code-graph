//! What the removal of one symbol leaves unreachable, as a garbage collector finds what a freed
//! object alone kept alive: the symbols whose every production user is the symbol itself or another
//! on the list, followed to the end and through cycles, and the tests that reach nothing else. It
//! reads the uses `dead_code` judges by, so it never lists a symbol that listing would call used
//! once these are gone, but for a cycle, which that listing takes for used.
use crate::area_edges::RE_EXPORTED_IMPORT;
use crate::card::{Judged, NAMED_SOURCE, TYPE_KIND, TestCode, TestJudge, json_ids, placeholders};
use crate::dead_code::{
    DeadCodeError, HOLDER_READ_EDGES, Reachability, RefInto, class_of, distinct_lines, judged,
    read_uses, refuse_older_extractor, unresolved_uses_of,
};
use crate::find::{FILE_KIND, SymbolRow};
use crate::impact::{FILE_READ_EDGE, Reaches, test_edges, test_name};
use crate::js_text::locale_compare;
use rusqlite::{Connection, params, params_from_iter};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};

/// The name an import of a module as a whole carries: `WHOLE_MODULE` of rust/extract.
const WHOLE_MODULE: &str = "*";
/// The files whose imports name what they take, in TypeScript and JavaScript.
const SCRIPT_EXTENSIONS: [&str; 8] = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];

/// The removed symbol that used a row last.
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LastUser {
    pub qualified_name: String,
    pub path: String,
}

/// A symbol the removal leaves with no user.
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UnreachableSymbol {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub line: Option<i64>,
    /// The lines it takes with what it contains.
    pub line_count: i64,
    /// `test-only` when test code still uses it, else `unused`.
    reachability: Reachability,
    pub last_user: LastUser,
}

/// A test that reaches production code only in what goes.
#[derive(serde::Serialize, Clone)]
pub struct UnreachableTest {
    pub test: String,
    pub reaches: Reaches,
}

/// What a removal leaves unreachable, each list whole.
pub(crate) struct Unreachable {
    /// Nearest to the removed symbol first.
    pub symbols: Vec<UnreachableSymbol>,
    /// The lines they take together.
    pub line_count: i64,
    /// The symbols a possible use alone keeps off the list, themselves or through a user of theirs.
    pub possible: usize,
    pub tests: Vec<UnreachableTest>,
    /// The tests a possible use alone keeps off the list.
    pub possible_tests: usize,
}

/// What holds each symbol, and what each holds: the symbol it is declared in, and the variable or
/// field whose value it is written in. What is held goes with its holder.
#[derive(Default)]
struct Containment {
    around: HashMap<i64, Vec<i64>>,
    inside: HashMap<i64, Vec<i64>>,
}

impl Containment {
    fn read(
        db: &Connection,
        layer: &str,
        holders: &HashMap<i64, i64>,
    ) -> rusqlite::Result<Containment> {
        let mut found = Containment::default();
        let mut parents = db.prepare_cached(
            "SELECT id, parent_id FROM symbols WHERE layer = ? AND parent_id IS NOT NULL",
        )?;
        let mut rows = parents.query(params![layer])?;
        while let Some(row) = rows.next()? {
            found.add(row.get(0)?, row.get(1)?);
        }
        for (held, holder) in holders {
            found.add(*held, *holder);
        }
        Ok(found)
    }

    fn add(&mut self, held: i64, holder: i64) {
        self.around.entry(held).or_default().push(holder);
        self.inside.entry(holder).or_default().push(held);
    }

    /// `ids` and all they hold.
    fn with_held(&self, ids: impl IntoIterator<Item = i64>) -> HashSet<i64> {
        closure(ids, &self.inside)
    }

    /// `id` and all that holds it.
    fn holders_of(&self, id: i64) -> HashSet<i64> {
        closure([id], &self.around)
    }

    fn is_in(&self, id: i64, set: &HashSet<i64>) -> bool {
        set.contains(&id)
            || self
                .holders_of(id)
                .iter()
                .any(|holder| set.contains(holder))
    }
}

/// `from` and all that `next` leads to from it.
fn closure(from: impl IntoIterator<Item = i64>, next: &HashMap<i64, Vec<i64>>) -> HashSet<i64> {
    let mut frontier: Vec<i64> = from.into_iter().collect();
    let mut found: HashSet<i64> = frontier.iter().copied().collect();
    while let Some(id) = frontier.pop() {
        let more = next.get(&id).into_iter().flatten();
        frontier.extend(more.filter(|id| found.insert(**id)));
    }
    found
}

/// What keeps a symbol: the ids of its users outside itself, and whether code outside the repo may
/// use it, as a base class or through a re-export.
#[derive(Default, Clone)]
struct Keepers {
    proven: Vec<i64>,
    possible: Vec<i64>,
    outside: bool,
}

impl Keepers {
    fn users(&self) -> impl Iterator<Item = i64> + '_ {
        self.proven.iter().chain(&self.possible).copied()
    }
}

/// The largest part of `candidates` whose every keeper is in `removed` or in the part: a cycle that
/// nothing outside uses stays whole. Possible uses keep a symbol only when `possible` is set.
fn without_outside_users(
    candidates: &HashMap<i64, Keepers>,
    removed: &HashSet<i64>,
    containment: &Containment,
    possible: bool,
) -> HashSet<i64> {
    let counted = |keepers: &Keepers| -> Vec<i64> {
        let more = keepers.possible.iter().filter(|_| possible);
        keepers.proven.iter().chain(more).copied().collect()
    };
    let mut gone: HashSet<i64> = removed.iter().chain(candidates.keys()).copied().collect();
    let mut used: HashMap<i64, Vec<i64>> = HashMap::new();
    let mut asked: Vec<i64> = Vec::new();
    for (&id, keepers) in candidates {
        for user in counted(keepers) {
            for holder in containment.holders_of(user) {
                used.entry(holder).or_default().push(id);
            }
        }
        asked.push(id);
    }
    while let Some(id) = asked.pop() {
        if !gone.contains(&id) {
            continue;
        }
        let keepers = &candidates[&id];
        let kept = possible && keepers.outside
            || counted(keepers)
                .into_iter()
                .any(|user| !containment.is_in(user, &gone));
        if kept {
            gone.remove(&id);
            asked.extend(used.get(&id).into_iter().flatten());
        }
    }
    gone.retain(|id| candidates.contains_key(id));
    gone
}

/// The order the symbols of `users`, each with its users, lose their last one: for each its step,
/// from 1, and that user. The symbols of a cycle go in one step; one that no symbol outside its
/// cycle uses has a user within it. A user that is no key of `users` went at step 0.
fn removal_order(
    users: &HashMap<i64, Vec<i64>>,
    by_place: &impl Fn(i64, i64) -> Ordering,
) -> HashMap<i64, (usize, i64)> {
    let mut uses: HashMap<i64, Vec<i64>> = HashMap::new();
    for (&id, users) in users {
        for &user in users {
            uses.entry(user).or_default().push(id);
        }
    }
    // Kosaraju's algorithm: the reverse of the order a walk along the uses leaves the symbols in has
    // a cycle's users before the cycle.
    let mut left = Vec::new();
    let mut seen = HashSet::new();
    for &start in users.keys() {
        let mut stack = vec![(start, false)];
        while let Some((id, done)) = stack.pop() {
            if done {
                left.push(id);
            } else if seen.insert(id) {
                stack.push((id, true));
                stack.extend(uses.get(&id).into_iter().flatten().map(|id| (*id, false)));
            }
        }
    }
    let mut order: HashMap<i64, (usize, i64)> = HashMap::new();
    for &start in left.iter().rev() {
        if order.contains_key(&start) {
            continue;
        }
        let mut cycle = HashSet::from([start]);
        let mut frontier = vec![start];
        while let Some(id) = frontier.pop() {
            for &user in &users[&id] {
                if users.contains_key(&user) && !order.contains_key(&user) && cycle.insert(user) {
                    frontier.push(user);
                }
            }
        }
        let step_of = |id: &i64| order.get(id).map_or(0, |(step, _)| *step);
        let last: Vec<(i64, usize, i64)> = cycle
            .iter()
            .filter_map(|&id| {
                let last = users[&id].iter().copied().max_by(|a, b| {
                    let outside = |id| !cycle.contains(id);
                    outside(a)
                        .cmp(&outside(b))
                        .then_with(|| step_of(a).cmp(&step_of(b)))
                        .then_with(|| by_place(*b, *a))
                })?;
                Some((id, step_of(&last), last))
            })
            .collect();
        let step = 1 + last.iter().map(|(_, step, _)| *step).max().unwrap_or(0);
        order.extend(last.into_iter().map(|(id, _, last)| (id, (step, last))));
    }
    order
}

/// Where a symbol is, and what it is.
struct Place {
    qualified_name: String,
    kind: String,
    path: String,
    start: Option<i64>,
    end: Option<i64>,
}

impl Place {
    fn judged(&self, id: i64) -> Judged<'_> {
        Judged {
            id,
            path: &self.path,
            qualified_name: &self.qualified_name,
            kind: &self.kind,
        }
    }

    fn cmp(&self, other: &Place) -> Ordering {
        locale_compare(&self.path, &other.path)
            .then_with(|| self.start.cmp(&other.start))
            .then_with(|| locale_compare(&self.qualified_name, &other.qualified_name))
    }
}

fn places(
    db: &Connection,
    ids: impl IntoIterator<Item = i64>,
) -> rusqlite::Result<HashMap<i64, Place>> {
    let ids: Vec<i64> = ids.into_iter().collect();
    db.prepare_cached(
        "SELECT id, qualified_name, kind, path, start_line, end_line FROM symbols WHERE id IN (SELECT value FROM json_each(?))",
    )?
    .query_map([json_ids(&ids)], |row| {
        Ok((
            row.get(0)?,
            Place {
                qualified_name: row.get(1)?,
                kind: row.get(2)?,
                path: row.get(3)?,
                start: row.get(4)?,
                end: row.get(5)?,
            },
        ))
    })?
    .collect()
}

/// The proven uses of what each symbol of `ids` holds, as the user and what it uses: a class goes
/// only when nothing outside it uses a member.
fn uses_of_held(db: &Connection, ids: &[i64]) -> rusqlite::Result<Vec<(RefInto, i64)>> {
    let sql = format!(
        "SELECT DISTINCT s.id, s.qualified_name, s.kind, s.path, e.dst_id FROM edges e {NAMED_SOURCE}
        WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN ({})",
        placeholders(HOLDER_READ_EDGES.len())
    );
    let values = std::iter::once(json_ids(ids)).chain(HOLDER_READ_EDGES.map(str::to_string));
    db.prepare_cached(&sql)?
        .query_map(params_from_iter(values), |row| {
            let target = row.get(4)?;
            let user = RefInto {
                id: row.get(0)?,
                qualified_name: row.get(1)?,
                kind: row.get(2)?,
                path: row.get(3)?,
                target,
            };
            Ok((user, target))
        })?
        .collect()
}

/// What the removal of `row` from `layer`, with all it holds, leaves unreachable.
pub(crate) fn unreachable(
    db: &Connection,
    layer: &str,
    row: &SymbolRow,
) -> Result<Unreachable, DeadCodeError> {
    refuse_older_extractor(db, layer)?;
    let mut judge = TestJudge::new(db)?;
    let read = read_uses(db, layer, &mut judge)?;
    let containment = Containment::read(db, layer, &read.holders)?;
    let asked = if row.kind == FILE_KIND {
        db.prepare_cached("SELECT id FROM symbols WHERE layer = ? AND path = ?")?
            .query_map(params![layer, row.path], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<i64>>>()?
    } else {
        vec![row.id]
    };
    let removed = containment.with_held(asked);
    // Test code keeps no production code, unless what goes is itself a test.
    let of_row = Judged {
        id: row.id,
        path: &row.path,
        qualified_name: &row.qualified_name,
        kind: &row.kind,
    };
    let from_test = judge.verdicts(db, layer, &[of_row])?[0].is_some();
    let uses = read.uses();
    let mut used_by: HashMap<i64, Vec<usize>> = HashMap::new();
    for (at, of) in uses.iter().enumerate() {
        // A constructor, or a member under a computed name, goes with its class.
        if class_of(of.symbol).is_some() || removed.contains(&of.symbol.row.id) {
            continue;
        }
        let importing = of
            .importing
            .iter()
            .filter(|(_, only_exports)| !only_exports);
        let users = of.calling.iter().chain(&of.mays).chain(&of.by_name);
        for user in users.chain(importing.map(|(user, _)| user)) {
            used_by.entry(user.id).or_default().push(at);
        }
    }
    // What a chain of uses reaches from what is removed.
    let mut reached: HashMap<i64, usize> = HashMap::new();
    let mut frontier: Vec<i64> = removed.iter().copied().collect();
    while let Some(id) = frontier.pop() {
        for &at in used_by.get(&id).into_iter().flatten() {
            let used = uses[at].symbol.row.id;
            if reached.insert(used, at).is_none() {
                frontier.extend(containment.with_held([used]));
            }
        }
    }
    let ids: Vec<i64> = reached.keys().copied().collect();
    let held = containment.with_held(ids.iter().copied());
    let mut into_held: HashMap<i64, Vec<RefInto>> = HashMap::new();
    for (user, target) in uses_of_held(db, &held.iter().copied().collect::<Vec<_>>())? {
        for holder in containment.holders_of(target) {
            if holder != target && reached.contains_key(&holder) {
                into_held.entry(holder).or_default().push(user.to(target));
            }
        }
    }
    let named: Vec<(i64, String)> = reached
        .iter()
        .map(|(id, at)| (*id, uses[*at].symbol.row.name.clone()))
        .collect();
    let mut by_name: HashMap<i64, Vec<RefInto>> = HashMap::new();
    for user in unresolved_uses_of(db, layer, &named)? {
        by_name.entry(user.target).or_default().push(user);
    }
    let every_user: Vec<Judged> = into_held
        .values()
        .chain(by_name.values())
        .flatten()
        .map(judged)
        .collect();
    judge.verdicts(db, layer, &every_user)?;
    let mut candidates: HashMap<i64, Keepers> = HashMap::new();
    let mut tested: HashSet<i64> = HashSet::new();
    for (&id, &at) in &reached {
        let of = &uses[at];
        let mut keepers = Keepers {
            outside: read.re_exported.contains(&id) || read.from_outside.contains(&id),
            ..Keepers::default()
        };
        let itself = HashSet::from([id]);
        // The files that use it by more than an import, which goes with those uses.
        let mut using: HashSet<&str> = HashSet::new();
        let held_users = into_held.get(&id).into_iter().flatten();
        let proven: Vec<&RefInto> = of.calling.iter().copied().chain(held_users).collect();
        let named = by_name.get(&id).into_iter().flatten();
        let mays = of.mays.iter().chain(&of.by_name).copied();
        let possible: Vec<&RefInto> = mays.chain(named).collect();
        for (users, kept) in [
            (proven, &mut keepers.proven),
            (possible, &mut keepers.possible),
        ] {
            let refs: Vec<Judged> = users.iter().map(|user| judged(user)).collect();
            let verdicts = judge.verdicts(db, layer, &refs)?;
            for (user, verdict) in users.into_iter().zip(verdicts) {
                if containment.is_in(user.id, &itself) {
                    continue;
                }
                using.insert(&user.path);
                if verdict.is_some() && !removed.contains(&user.id) {
                    tested.insert(id);
                }
                if verdict.is_none() || from_test {
                    kept.push(user.id);
                }
            }
        }
        // An import whose file has no other use of it: something the graph did not prove may use it there.
        let imports = of
            .importing
            .iter()
            .filter(|(user, only_exports)| !only_exports && !using.contains(user.path.as_str()));
        keepers.possible.extend(imports.map(|(user, _)| user.id));
        for kept in [&mut keepers.proven, &mut keepers.possible] {
            kept.sort_unstable();
            kept.dedup();
        }
        candidates.insert(id, keepers);
    }
    let listed = without_outside_users(&candidates, &removed, &containment, true);
    let unproven = without_outside_users(&candidates, &removed, &containment, false);
    // What goes with a holder that is on the list, or was asked about, is no row of its own.
    let outermost = |set: &HashSet<i64>| -> HashSet<i64> {
        let alone = |id: &&i64| {
            containment
                .holders_of(**id)
                .iter()
                .all(|holder| holder == *id || !set.contains(holder))
        };
        set.iter().filter(alone).copied().collect()
    };
    let left_out: HashSet<i64> = unproven.difference(&listed).copied().collect();
    let possible = outermost(&left_out).len();
    let rows = outermost(&listed);
    let gone = containment.with_held(removed.iter().chain(&rows).copied());
    let user_ids = rows.iter().flat_map(|id| candidates[id].users());
    let place_of = places(db, gone.iter().copied().chain(user_ids))?;
    let by_place = |a: i64, b: i64| place_of[&a].cmp(&place_of[&b]);
    let row_of = |id: i64| {
        let holders = containment.holders_of(id);
        holders.into_iter().find(|holder| rows.contains(holder))
    };
    let users_of_rows: HashMap<i64, Vec<i64>> = rows
        .iter()
        .map(|&id| {
            let users = candidates[&id].users();
            (id, users.map(|user| row_of(user).unwrap_or(user)).collect())
        })
        .collect();
    let order = removal_order(&users_of_rows, &by_place);
    let spans = |ids: &HashSet<i64>| {
        distinct_lines(
            ids.iter()
                .map(|id| &place_of[id])
                .filter_map(|p| Some((p.path.as_str(), p.start?, p.end? + 1)))
                .collect(),
        )
    };
    let mut sorted: Vec<i64> = order.keys().copied().collect();
    sorted.sort_by(|a, b| order[a].0.cmp(&order[b].0).then_with(|| by_place(*a, *b)));
    let symbols = sorted
        .iter()
        .map(|id| {
            let place = &place_of[id];
            // The user itself, which may be a method of the class that is the row.
            let last = candidates[id]
                .users()
                .filter(|user| row_of(*user).unwrap_or(*user) == order[id].1)
                .min_by(|a, b| by_place(*a, *b))
                .unwrap_or(order[id].1);
            let last = &place_of[&last];
            UnreachableSymbol {
                qualified_name: place.qualified_name.clone(),
                kind: place.kind.clone(),
                path: place.path.clone(),
                line: place.start,
                line_count: spans(&containment.with_held([*id])),
                reachability: if tested.contains(id) {
                    Reachability::TestOnly
                } else {
                    Reachability::Unused
                },
                last_user: LastUser {
                    qualified_name: last.qualified_name.clone(),
                    path: last.path.clone(),
                },
            }
        })
        .collect();
    let (tests, possible_tests) = tests_of(db, layer, &gone, &place_of, &mut judge)?;
    Ok(Unreachable {
        symbols,
        line_count: spans(&containment.with_held(rows.iter().copied())),
        possible,
        tests,
        possible_tests,
    })
}

/// What one symbol of test code reaches.
#[derive(Default)]
struct Reach {
    /// Production code that stays, by a proven use, and by a possible one.
    kept: bool,
    possible: bool,
    /// The files it imports as wholes, and those it uses a symbol that goes of.
    files: HashSet<String>,
    going: HashSet<String>,
    /// The test code it uses.
    tests: Vec<i64>,
}

/// The tests that reach the symbols `gone`, as `impact` names them, and no other production code,
/// through the test code they use too, by test; and how many only a possible use of other
/// production code keeps out.
fn tests_of(
    db: &Connection,
    layer: &str,
    gone: &HashSet<i64>,
    place_of: &HashMap<i64, Place>,
    judge: &mut TestJudge,
) -> rusqlite::Result<(Vec<UnreachableTest>, usize)> {
    let kinds = test_edges();
    let ids: Vec<i64> = gone.iter().copied().collect();
    let users: Vec<(i64, Place, i64)> = db
        .prepare_cached(&format!(
            "SELECT DISTINCT s.id, s.qualified_name, s.kind, s.path, s.start_line, s.end_line, e.dst_id FROM edges e {NAMED_SOURCE}
            WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN ({})",
            placeholders(kinds.len())
        ))?
        .query_map(
            params_from_iter(std::iter::once(json_ids(&ids)).chain(kinds.iter().map(|k| k.to_string()))),
            |row| {
                let place = Place {
                    qualified_name: row.get(1)?,
                    kind: row.get(2)?,
                    path: row.get(3)?,
                    start: row.get(4)?,
                    end: row.get(5)?,
                };
                Ok((row.get(0)?, place, row.get(6)?))
            },
        )?
        .collect::<rusqlite::Result<_>>()?;
    let sources: Vec<Judged> = users
        .iter()
        .map(|(id, place, _)| place.judged(*id))
        .collect();
    let verdicts = judge.verdicts(db, layer, &sources)?;
    // Each test with the code it is and the first symbol that goes it reaches.
    let mut tests: BTreeMap<String, (Vec<i64>, i64)> = BTreeMap::new();
    for ((id, place, target), verdict) in users.iter().zip(verdicts) {
        let Some(verdict) = verdict.filter(|_| !gone.contains(id)) else {
            continue;
        };
        let test = test_name(verdict, &place.path, &place.qualified_name);
        let code = match verdict {
            TestCode::Symbol => vec![*id],
            TestCode::File if tests.contains_key(&test) => Vec::new(),
            TestCode::File => db
                .prepare_cached(
                    "SELECT id FROM symbols WHERE layer = ? AND path = ? AND named_id IS NULL",
                )?
                .query_map(params![layer, place.path], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?,
        };
        let (_, reaches) = tests.entry(test).or_insert((code, *target));
        if place_of[target].cmp(&place_of[&*reaches]).is_lt() {
            *reaches = *target;
        }
    }
    let mut reach: HashMap<i64, Reach> = HashMap::new();
    let mut frontier: HashSet<i64> = tests.values().flat_map(|(code, _)| code).copied().collect();
    while !frontier.is_empty() {
        let asked: Vec<i64> = frontier.drain().collect();
        let found = reach_of(db, layer, &asked, gone, judge)?;
        frontier.extend(found.values().flat_map(|of| of.tests.iter().copied()));
        reach.extend(found);
        frontier.retain(|id| !reach.contains_key(id));
    }
    let next: HashMap<i64, Vec<i64>> = reach
        .iter()
        .map(|(id, of)| (*id, of.tests.clone()))
        .collect();
    let mut found = Vec::new();
    let mut possible = 0;
    for (test, (code, reaches)) in tests {
        let all: Vec<&Reach> = closure(code, &next).iter().map(|id| &reach[id]).collect();
        let going = |file| all.iter().any(|of| of.going.contains(file));
        // A file imported as a whole is there for the symbols the test uses of it.
        if all.iter().any(|of| of.kept || !of.files.iter().all(going)) {
            continue;
        }
        if all.iter().any(|of| of.possible) {
            possible += 1;
            continue;
        }
        let place = &place_of[&reaches];
        found.push(UnreachableTest {
            test,
            reaches: Reaches {
                qualified_name: place.qualified_name.clone(),
                path: place.path.clone(),
            },
        });
    }
    found.sort_by(|a, b| locale_compare(&a.test, &b.test));
    Ok((found, possible))
}

/// Whether an import of `name` from the module `hint` that ends at the file `path` takes the file as a
/// whole, and no name of it that the graph did not find: `import * as m`, and in Python `import m` or
/// `from pkg import m` of a module. In other languages than these an import names no such thing.
fn takes_file(name: &str, hint: Option<&str>, path: &str) -> bool {
    if name == WHOLE_MODULE {
        return true;
    }
    let Some(module) = path.strip_suffix(".py") else {
        let extension = path.rsplit('.').next().unwrap_or("");
        return !SCRIPT_EXTENSIONS.contains(&extension);
    };
    let module = module.strip_suffix("/__init__").unwrap_or(module);
    let hint = hint.unwrap_or("").trim_start_matches('.');
    let taken = match hint {
        "" => name.to_string(),
        _ if hint == name => name.to_string(),
        _ => format!("{hint}.{name}"),
    };
    format!("/{module}").ends_with(&format!("/{}", taken.replace('.', "/")))
}

/// What each symbol of `code`, test code, reaches in one step, with its unnamed functions. An import
/// of a type alone is left out: it runs nothing.
fn reach_of(
    db: &Connection,
    layer: &str,
    code: &[i64],
    gone: &HashSet<i64>,
    judge: &mut TestJudge,
) -> rusqlite::Result<HashMap<i64, Reach>> {
    let mut found: HashMap<i64, Reach> = code.iter().map(|id| (*id, Reach::default())).collect();
    let owned = "WITH code(id, owner) AS (SELECT value, value FROM json_each(?1) UNION ALL
        SELECT s.id, s.named_id FROM symbols s WHERE s.named_id IN (SELECT value FROM json_each(?1)))";
    let kinds: Vec<String> = test_edges()
        .into_iter()
        .chain([FILE_READ_EDGE])
        .map(|kind| format!("'{kind}'"))
        .collect();
    let kinds = kinds.join(", ");
    // An import that ends at a file, where no edge beside it says what the name it takes is or may be.
    let names_no_target = format!(
        "e.kind = 'imports' AND d.kind = '{FILE_KIND}'
            AND NOT EXISTS (SELECT 1 FROM edges o WHERE o.src_id = e.src_id AND o.kind = 'imports' AND o.line = e.line AND o.dst_name = e.dst_name AND o.hint = '{RE_EXPORTED_IMPORT}')
            AND NOT EXISTS (SELECT 1 FROM may_edges o JOIN symbols m ON m.id = o.dst_id WHERE o.src_id = e.src_id AND o.kind = 'imports' AND o.line = e.line AND m.name = e.dst_name)"
    );
    let mut targets = db.prepare_cached(&format!(
        "{owned} SELECT DISTINCT c.owner, d.id, d.qualified_name, d.kind, d.path, e.kind = 'imports', 0,
            CASE WHEN {names_no_target} THEN e.dst_name END, e.hint
          FROM code c JOIN edges e ON e.src_id = c.id JOIN symbols d ON d.id = e.dst_id WHERE e.kind IN ({kinds})
            AND NOT (e.kind = 'imports' AND (e.type_only = 1 OR d.kind = '{TYPE_KIND}' AND d.makes_objects = 0))
        UNION SELECT c.owner, d.id, d.qualified_name, d.kind, d.path, 0, 1, NULL, NULL
          FROM code c JOIN may_edges e ON e.src_id = c.id JOIN symbols d ON d.id = e.dst_id WHERE e.kind IN ({kinds})
        UNION SELECT c.owner, d.id, d.qualified_name, d.kind, d.path, 0, 1, NULL, NULL
          FROM code c JOIN edges e ON e.src_id = c.id JOIN symbols d ON d.layer = ?2 AND d.name = e.dst_name COLLATE NOCASE AND d.name = e.dst_name
          WHERE (e.call_state = 'unresolved' OR (e.kind = 'references' AND e.dst_id IS NULL)) AND d.unnamed = 0 AND d.kind IN ('function', 'method', 'type')"
    ))?;
    let rows: Vec<(i64, i64, Place, bool, bool)> = targets
        .query_map(params![json_ids(code), layer], |row| {
            let place = Place {
                qualified_name: row.get(2)?,
                kind: row.get(3)?,
                path: row.get(4)?,
                start: None,
                end: None,
            };
            let name: Option<String> = row.get(7)?;
            let hint: Option<String> = row.get(8)?;
            let unsaid = name.is_some_and(|name| !takes_file(&name, hint.as_deref(), &place.path));
            let possible = unsaid || row.get(6)?;
            Ok((row.get(0)?, row.get(1)?, place, row.get(5)?, possible))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let judged: Vec<Judged> = rows
        .iter()
        .map(|(_, id, place, ..)| place.judged(*id))
        .collect();
    let verdicts = judge.verdicts(db, layer, &judged)?;
    for ((owner, id, place, import, possible), verdict) in rows.into_iter().zip(verdicts) {
        let Some(of) = found.get_mut(&owner) else {
            continue;
        };
        if gone.contains(&id) {
            of.going.insert(place.path);
        } else if verdict.is_some() {
            // A use the graph did not prove leads nowhere sure.
            if !possible {
                of.tests.push(id);
            }
        } else if possible {
            of.possible = true;
        } else if import && place.kind == FILE_KIND {
            of.files.insert(place.path);
        } else {
            of.kept = true;
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::{Containment, Keepers, removal_order, without_outside_users};
    use std::collections::{HashMap, HashSet};

    /// The symbol asked about, and one that stays.
    const REMOVED: i64 = 0;
    const STAYS: i64 = 9;
    const CANDIDATES: [i64; 3] = [1, 2, 3];

    fn subset(of: &[i64], bits: usize) -> Vec<i64> {
        let chosen = |(at, id): (usize, &i64)| (bits >> at & 1 == 1).then_some(*id);
        of.iter().enumerate().filter_map(chosen).collect()
    }

    #[test]
    fn every_way_three_symbols_use_each_other_leaves_the_largest_list_with_no_outside_user() {
        let removed = HashSet::from([REMOVED]);
        for case in 0..16_usize.pow(3) {
            let users: HashMap<i64, Vec<i64>> = CANDIDATES
                .iter()
                .enumerate()
                .map(|(at, &id)| {
                    let mut others = vec![REMOVED, STAYS];
                    others.extend(CANDIDATES.iter().filter(|other| **other != id));
                    (id, subset(&others, case / 16_usize.pow(at as u32) % 16))
                })
                .collect();
            let largest = (0..8)
                .map(|bits| subset(&CANDIDATES, bits))
                .filter(|list| {
                    let goes = |user: &i64| *user == REMOVED || list.contains(user);
                    list.iter().all(|id| users[id].iter().all(goes))
                })
                .max_by_key(Vec::len)
                .unwrap();
            let keepers = |possible: bool| {
                let of = |users: &Vec<i64>| match possible {
                    true => (Vec::new(), users.clone()),
                    false => (users.clone(), Vec::new()),
                };
                users
                    .iter()
                    .map(|(id, users)| {
                        let (proven, possible) = of(users);
                        let keepers = Keepers {
                            proven,
                            possible,
                            outside: false,
                        };
                        (*id, keepers)
                    })
                    .collect::<HashMap<_, _>>()
            };
            let none = Containment::default();
            let listed = without_outside_users(&keepers(false), &removed, &none, true);
            assert_eq!(listed, largest.iter().copied().collect(), "{users:?}");
            let by_possible =
                |counted| without_outside_users(&keepers(true), &removed, &none, counted).len();
            assert_eq!((by_possible(true), by_possible(false)), (listed.len(), 3));

            let of_listed: HashMap<i64, Vec<i64>> = users
                .into_iter()
                .filter(|(id, users)| listed.contains(id) && !users.is_empty())
                .collect();
            let order = removal_order(&of_listed, &|a, b| a.cmp(&b));
            for (id, users) in &of_listed {
                let (step, last) = order[id];
                assert!(users.contains(&last));
                for user in users {
                    let of_user = order.get(user).map_or(0, |(step, _)| *step);
                    assert!(of_user <= step, "{of_listed:?}");
                }
            }
        }
    }

    #[test]
    fn the_last_user_is_the_one_that_goes_last_and_a_cycle_goes_at_once() {
        // 0 uses 1, 2 and 4; 1 uses 2; 2 and 3 use each other; 4 is used by 3 too.
        let users = HashMap::from([
            (1, vec![0]),
            (2, vec![0, 1, 3]),
            (3, vec![2]),
            (4, vec![0, 3]),
        ]);
        let order = removal_order(&users, &|a, b| a.cmp(&b));
        let expected = [(1, (1, 0)), (2, (2, 1)), (3, (2, 2)), (4, (3, 3))];
        assert_eq!(order, HashMap::from(expected));
    }

    #[test]
    fn what_a_symbol_holds_goes_and_stays_with_it() {
        // 1 holds 10, which uses 2.
        let mut containment = Containment::default();
        containment.add(10, 1);
        let used_by = |users: &[i64]| Keepers {
            proven: users.to_vec(),
            ..Keepers::default()
        };
        let removed = HashSet::from([REMOVED]);
        let gone = HashMap::from([(1, used_by(&[REMOVED])), (2, used_by(&[10]))]);
        let all = without_outside_users(&gone, &removed, &containment, true);
        assert_eq!(all, HashSet::from([1, 2]));
        let kept = HashMap::from([(1, used_by(&[STAYS])), (2, used_by(&[10]))]);
        let none = without_outside_users(&kept, &removed, &containment, true);
        assert_eq!(none, HashSet::new());
    }
}
