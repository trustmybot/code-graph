//! What runs a constructor. A construction, `new Cart()`, links to the class, so the reads of callers
//! and callees tie the two here: a constructor is run by what constructs its class, or a class below
//! it with no constructor of its own. A use of the class as a type and an `extends` clause construct
//! nothing. In Python the graph links a construction to the `__init__` it is proven to run, so
//! nothing is added there. In any other language too, a construction the graph links to a constructor
//! runs that one alone, and none of the class's others.
use crate::card::{TYPE_KIND, TYPE_USE_EDGE, json_ids};
use crate::dead_code::{IN_SCRIPT, extends_class};
use crate::find::{SYMBOL_ROW_COLUMNS, SymbolRow, symbol_row};
use crate::words::split_words;
use rusqlite::{Connection, params};
use std::collections::{HashMap, HashSet};

/// The rule of a possible call into one constructor of a class with several.
pub(crate) const SEVERAL_CONSTRUCTORS: &str = "several-constructors";
/// Whether the edge `e` into a class constructs it, or is a constructor's call of its parent's, and
/// the graph does not say which constructor that runs: an `extends` clause and a use as a type have no
/// call state, and a read of the class is no call. Where the language's tool names the constructor, the
/// call has a further edge to it.
pub(crate) const CONSTRUCTION: &str =
    "e.kind IN ('calls', 'instantiates') AND e.call_state = 'resolved' AND NOT EXISTS (
      SELECT 1 FROM edges n JOIN symbols c ON c.id = n.dst_id WHERE n.src_id = e.src_id AND n.pos = e.pos AND n.kind = e.kind AND c.constructs = 1)";
/// The hint of an edge to a constructor that runs with no call written: `IMPLICIT_RUN` in
/// rust/extract/src/java/mod.rs.
const IMPLICIT_RUN: &str = "<implicit>";
/// Whether the may edge `e` into a class may construct it.
pub(crate) const MAY_CONSTRUCTION: &str = "e.kind IN ('calls', 'instantiates')";
/// Whether the edge `e` constructs by one argument that may be an object of the class, which C++
/// then copies: `MAY_COPY` in rust/extract/src/c/family.rs.
pub(crate) const MAY_COPY: &str = "e.hint IS '<may-copy>'";
/// Whether the symbol `s` is of a language whose graph links constructions to constructors itself.
const LINKED_BY_THE_GRAPH: &str = "EXISTS (SELECT 1 FROM files f WHERE f.layer = s.layer AND f.path = s.path AND f.lang = 'python')";

/// A constructor that a construction of `class` runs, one of `of` it may run; `copied` when the class
/// has a copy constructor besides, which C++ gives a class that declares none; `all_known` when `of`
/// counts every constructor of the class.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Run {
    pub(crate) constructor: i64,
    pub(crate) class: i64,
    pub(crate) of: i64,
    pub(crate) copied: bool,
    pub(crate) all_known: bool,
}

impl Run {
    /// How many constructors this is one of for a construction that is a copy or not (`MAY_COPY`): one
    /// alone, which proves the construction runs it, only where all of them are known.
    pub(crate) fn one_of(&self, may_copy: bool) -> i64 {
        let of = self.of + i64::from(may_copy && self.copied);
        of.max(if self.all_known { 1 } else { 2 })
    }
}

/// The constructors of a class: those tied to it, and how many it has, with those it only may have.
/// In C++ more may exist than the graph holds: it has no symbol for one that is only declared, and
/// stores one defined under `using namespace` by another name.
#[derive(Default)]
struct Own {
    ids: Vec<i64>,
    count: i64,
    all_known: bool,
}

/// The constructors of each class that has one, and the classes that declare a copy or a move
/// constructor, a deleted one included: C++ gives such a class no copy constructor of its own that a
/// construction may run besides ([class.copy.ctor]).
#[derive(Default)]
struct Constructors {
    of: HashMap<i64, Own>,
    copy_declared: HashSet<i64>,
}

fn pairs(db: &Connection, sql: &str, ids: &[i64]) -> rusqlite::Result<Vec<(i64, i64)>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    db.prepare_cached(sql)?
        .query_map([json_ids(ids)], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect()
}

/// The class of each constructor of `ids`: the one it is written in or, in C++, for one defined apart
/// from its class, the one class of the layer its qualified name gives. None when several have it.
pub(crate) fn classes_of_constructors(
    db: &Connection,
    ids: &[i64],
) -> rusqlite::Result<HashMap<i64, i64>> {
    let mut found: HashMap<i64, i64> = pairs(
        db,
        &format!(
            "SELECT s.id, p.id FROM symbols s JOIN symbols p ON p.id = s.parent_id
            WHERE s.id IN (SELECT value FROM json_each(?)) AND s.constructs = 1 AND p.kind = '{TYPE_KIND}' AND p.makes_objects = 1"
        ),
        ids,
    )?
    .into_iter()
    .collect();
    let apart: Vec<i64> = ids
        .iter()
        .copied()
        .filter(|id| !found.contains_key(id))
        .collect();
    let mut named: HashMap<i64, Vec<i64>> = HashMap::new();
    // Such a constructor's name says its class's twice: `n.Cart.Cart` is of `n.Cart`.
    let class_name = "substr(s.qualified_name, 1, length(s.qualified_name) - length(s.name) - 1)";
    for (constructor, class) in pairs(
        db,
        &format!(
            "SELECT s.id, k.id FROM symbols s CROSS JOIN symbols k ON k.layer = s.layer AND k.qualified_name = {class_name} COLLATE NOCASE
            WHERE s.id IN (SELECT value FROM json_each(?)) AND s.constructs = 1 AND k.qualified_name = {class_name}
              AND substr('.' || k.qualified_name, -length(s.name) - 1) = '.' || s.name AND k.kind = '{TYPE_KIND}' AND k.makes_objects = 1"
        ),
        &apart,
    )? {
        named.entry(constructor).or_default().push(class);
    }
    for (constructor, classes) in named {
        if let [class] = classes[..] {
            found.insert(constructor, class);
        }
    }
    Ok(found)
}

/// The full name of the class a constructor named after it is of, as its own full name gives it:
/// `n.Cart` of `n.Cart.Cart`. None for a name that does not say its class's twice.
pub(crate) fn class_named_twice(row: &SymbolRow) -> Option<&str> {
    let class = row
        .qualified_name
        .strip_suffix(row.name.as_str())?
        .strip_suffix('.')?;
    (class.rsplit('.').next() == Some(row.name.as_str())).then_some(class)
}

/// The types a lookup of a short name means by the constructors it finds.
#[derive(Default)]
pub(crate) struct TypesOfName {
    /// The class of each constructor that has its class's short name: the one it is written in or, for
    /// one defined apart from its class, each class of the layer its full name gives.
    pub(crate) of_constructor: HashMap<i64, Vec<SymbolRow>>,
    /// Every type whose full name ends in that short name, when such a constructor is found.
    pub(crate) below: Vec<SymbolRow>,
}

/// The types of the constructors among `rows` that `name` finds by their short name, and the further
/// types whose full name ends in it, unless a row is a type of that very name. One query, and none when
/// no row is named as such a constructor is.
pub(crate) fn types_of_name(
    db: &Connection,
    rows: &[SymbolRow],
    name: &str,
) -> rusqlite::Result<TypesOfName> {
    let named: Vec<&SymbolRow> = rows
        .iter()
        .filter(|row| {
            class_named_twice(row).is_some() && !row.qualified_name.eq_ignore_ascii_case(name)
        })
        .collect();
    let mut found = TypesOfName::default();
    let Some(first) = named.first() else {
        return Ok(found);
    };
    let ids: Vec<i64> = named.iter().map(|row| row.id).collect();
    let in_full = rows
        .iter()
        .any(|row| row.kind == TYPE_KIND && row.qualified_name.eq_ignore_ascii_case(name));
    // A type's search terms are the words of its full name, then its kind, so this phrase finds the
    // full names that end in the words of the short one without reading every symbol.
    let words = format!("terms : \"{} {TYPE_KIND}\"", split_words(&first.name));
    let class_name = "substr(c.qualified_name, 1, length(c.qualified_name) - length(c.name) - 1)";
    let mut statement = db.prepare_cached(&format!(
        "WITH named AS MATERIALIZED (
           SELECT c.id, c.layer, {class_name} AS class_name, p.id AS class_id
           FROM symbols c LEFT JOIN symbols p ON p.id = c.parent_id AND p.kind = '{TYPE_KIND}' AND p.makes_objects = 1
           WHERE c.id IN (SELECT value FROM json_each(?1)) AND c.constructs = 1)
         SELECT {SYMBOL_ROW_COLUMNS}, n.id FROM named n CROSS JOIN symbols s ON s.id = n.class_id
         UNION ALL
         SELECT {SYMBOL_ROW_COLUMNS}, n.id FROM named n CROSS JOIN symbols s ON s.layer = n.layer AND s.qualified_name = n.class_name COLLATE NOCASE
           WHERE n.class_id IS NULL AND s.qualified_name = n.class_name AND s.kind = '{TYPE_KIND}' AND s.makes_objects = 1
         UNION ALL
         SELECT {SYMBOL_ROW_COLUMNS}, NULL FROM (SELECT layer FROM named LIMIT 1) n CROSS JOIN symbols_fts f CROSS JOIN symbols s ON s.id = f.symbol_id
           WHERE ?3 AND f.symbols_fts MATCH ?2 AND s.layer = n.layer AND s.kind = '{TYPE_KIND}' AND s.unnamed = 0
             AND substr(s.qualified_name, -length(?4) - 1) = '.' || ?4 COLLATE NOCASE"
    ))?;
    let types = statement.query_map(params![json_ids(&ids), words, !in_full, name], |row| {
        Ok((row.get::<_, Option<i64>>(10)?, symbol_row(row)?))
    })?;
    for of in types {
        match of? {
            (Some(constructor), class) => found
                .of_constructor
                .entry(constructor)
                .or_default()
                .push(class),
            (None, below) => found.below.push(below),
        }
    }
    Ok(found)
}

/// Whether a constructor of the class `name` takes one of its objects first, by the text of its signature.
fn copies(signature: &str, name: &str) -> bool {
    let Some((_, parameters)) = signature.split_once('(') else {
        return false;
    };
    let Some((written, _)) = parameters.split_once('&') else {
        return false;
    };
    let mut words = written
        .split_whitespace()
        .filter(|word| !["const", "volatile"].contains(word));
    let class = words.next().unwrap_or("");
    let class = class.split('<').next().unwrap_or(class);
    class.rsplit("::").next() == Some(name) && !written.contains(',')
}

/// Whether a Java record's constructor is the one its header declares (JLS 8.10.4), by the text of
/// both signatures; the record has that one too when it writes none.
fn is_canonical(constructor: &str, record: &str) -> bool {
    let parameters = |signature: &str| -> Option<String> {
        let from = signature.find('(')?;
        let mut depth = 0;
        let to = signature[from..].find(|c| {
            depth += match c {
                '(' => 1,
                ')' => -1,
                _ => 0,
            };
            depth == 0
        })?;
        Some(signature[from..from + to].split_whitespace().collect())
    };
    let own = parameters(constructor);
    !constructor.contains('(') || own.is_some() && own == parameters(record)
}

/// The constructor of a class above that the graph says each class of `classes` with none of its own runs.
fn runs_named(db: &Connection, classes: &[i64]) -> rusqlite::Result<HashMap<i64, i64>> {
    let named = pairs(
        db,
        &format!(
            "SELECT e.src_id, e.dst_id FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols c ON c.id = e.dst_id
            WHERE e.src_id IN (SELECT value FROM json_each(?)) AND e.hint = '{IMPLICIT_RUN}' AND s.kind = '{TYPE_KIND}' AND c.constructs = 1 AND c.parent_id IS NOT s.id"
        ),
        classes,
    )?;
    Ok(named.into_iter().collect())
}

/// Those of `constructors`, each with its class, that are used on their own and not with their class:
/// its overloads, where the graph names the constructor of every construction of the class. One that no
/// edge reaches is then run by nothing the graph knows of. An unresolved construction, `this(…)` or
/// `super(…)` may run any.
pub(crate) fn used_alone(
    db: &Connection,
    layer: &str,
    constructors: &HashMap<i64, i64>,
) -> rusqlite::Result<HashSet<i64>> {
    let mut of: HashMap<i64, Vec<i64>> = HashMap::new();
    for (constructor, class) in constructors {
        of.entry(*class).or_default().push(*constructor);
    }
    of.retain(|_, own| own.len() > 1);
    let overloads: Vec<i64> = of.values().flatten().copied().collect();
    let named: HashSet<i64> = pairs(
        db,
        &format!(
            "SELECT DISTINCT s.parent_id, 0 FROM edges e JOIN symbols s ON s.id = e.dst_id
            WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND NOT {LINKED_BY_THE_GRAPH}"
        ),
        &overloads,
    )?
    .into_iter()
    .map(|(class, _)| class)
    .collect();
    of.retain(|class, _| named.contains(class));
    let classes: Vec<i64> = of.keys().copied().collect();
    let may_run: Vec<(i64, i64)> = pairs(
        db,
        &format!(
            "SELECT e.dst_id, 0 FROM edges e WHERE e.dst_id IN (SELECT value FROM json_each(?1)) AND {CONSTRUCTION}
            UNION SELECT e.dst_id, 0 FROM may_edges e WHERE e.dst_id IN (SELECT value FROM json_each(?1)) AND {MAY_CONSTRUCTION}"
        ),
        &classes,
    )?;
    for (class, _) in may_run {
        of.remove(&class);
    }
    let mut unproven = db.prepare_cached(&format!(
        "SELECT k.id FROM symbols k WHERE k.id IN (SELECT value FROM json_each(?1)) AND (
          EXISTS (SELECT 1 FROM edges e JOIN symbols c ON c.parent_id = k.id AND c.constructs = 1
            WHERE e.layer = ?2 AND e.dst_name = c.name AND e.dst_id IS NULL AND (e.call_state = 'unresolved' OR e.kind = 'references'))
          OR EXISTS (SELECT 1 FROM edges e JOIN symbols c ON c.id = e.src_id WHERE c.parent_id = k.id AND c.constructs = 1
            AND e.dst_name = 'this' AND e.call_state = 'unresolved')
          OR EXISTS (SELECT 1 FROM edges h JOIN symbols c ON c.parent_id = h.src_id AND c.constructs = 1 JOIN edges e ON e.src_id = c.id
            WHERE h.dst_id = k.id AND h.kind = '{TYPE_USE_EDGE}' AND e.dst_name = 'super' AND e.call_state = 'unresolved'))"
    ))?;
    let ids: Vec<i64> = of.keys().copied().collect();
    let doubtful: Vec<i64> = unproven
        .query_map((json_ids(&ids), layer), |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for class in doubtful {
        of.remove(&class);
    }
    Ok(of.into_values().flatten().collect())
}

/// The constructors of each class of `classes` that has one, leaving out one C++ deletes, which
/// nothing runs.
fn own_constructors(db: &Connection, classes: &[i64]) -> rusqlite::Result<Constructors> {
    if classes.is_empty() {
        return Ok(Constructors::default());
    }
    let asked: Vec<(i64, String, String, Option<String>, bool)> = db
        .prepare_cached(
            // The signature of a Java record, whose canonical constructor may not be written.
            "SELECT id, layer, qualified_name, iif(path LIKE '%.java' AND ' ' || signature LIKE '% record %', signature, NULL),
              NOT EXISTS (SELECT 1 FROM files f WHERE f.layer = symbols.layer AND f.path = symbols.path AND f.lang IN ('c', 'cpp'))
            FROM symbols WHERE id IN (SELECT value FROM json_each(?))",
        )?
        .query_map([json_ids(classes)], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let named: Vec<(i64, &str, String)> = asked
        .iter()
        .map(|(id, layer, name, ..)| {
            let own = name.rsplit('.').next().unwrap_or(name);
            (*id, layer.as_str(), format!("{name}.{own}"))
        })
        .collect();
    let named = serde_json::to_string(&named)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    let mut of_classes: Vec<(i64, i64, String, String)> = db
        .prepare_cached(&format!(
            "SELECT s.parent_id, s.id, s.signature, s.name FROM symbols s WHERE s.parent_id IN (SELECT value FROM json_each(?1)) AND s.constructs = 1
            UNION ALL SELECT k.value ->> 0, s.id, s.signature, s.name FROM json_each(?2) k
              CROSS JOIN symbols s ON s.layer = k.value ->> 1 AND s.qualified_name = k.value ->> 2 COLLATE NOCASE
              LEFT JOIN symbols p ON p.id = s.parent_id
              WHERE s.constructs = 1 AND s.qualified_name = k.value ->> 2 AND (p.id IS NULL OR p.kind <> '{TYPE_KIND}' OR p.makes_objects = 0)"
        ))?
        .query_map([json_ids(classes), named], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    of_classes.sort_unstable();
    let all_known: HashSet<i64> = asked
        .iter()
        .filter_map(|(id, .., all_known)| all_known.then_some(*id))
        .collect();
    let records: HashMap<i64, String> = asked
        .into_iter()
        .filter_map(|(id, _, _, record, _)| Some((id, record?)))
        .collect();
    let ids: Vec<i64> = of_classes.iter().map(|(_, id, ..)| *id).collect();
    let tied = classes_of_constructors(db, &ids)?;
    let mut own: HashMap<i64, Own> = HashMap::new();
    let mut implicit: HashMap<i64, bool> = HashMap::new();
    let mut copy_declared = HashSet::new();
    for (class, id, signature, name) in of_classes {
        if copies(&signature, &name) {
            copy_declared.insert(class);
        }
        let end = signature.trim_end().trim_end_matches(';').trim_end();
        if end
            .strip_suffix("delete")
            .is_some_and(|head| head.trim_end().ends_with('='))
        {
            continue;
        }
        let of = own.entry(class).or_default();
        of.count += 1;
        if tied.get(&id) == Some(&class) {
            of.ids.push(id);
        }
        if let Some(record) = records.get(&class) {
            *implicit.entry(class).or_insert(true) &= !is_canonical(&signature, record);
        }
    }
    for (class, _) in implicit.into_iter().filter(|(_, implicit)| *implicit) {
        own.entry(class).or_default().count += 1;
    }
    for (class, own) in &mut own {
        own.all_known = all_known.contains(class);
    }
    Ok(Constructors {
        of: own,
        copy_declared,
    })
}

/// The `extends` clauses of one end's classes, each as the class below and the class above.
fn extends(db: &Connection, end: &str, classes: &[i64]) -> rusqlite::Result<Vec<(i64, i64)>> {
    pairs(
        db,
        // In TypeScript a class can implement a class, which runs none of its constructors.
        &format!(
            "SELECT DISTINCT e.src_id, e.dst_id FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
            WHERE e.{end} IN (SELECT value FROM json_each(?)) AND {} AND (e.kind = 'instantiates' OR NOT {IN_SCRIPT})
              AND s.kind = '{TYPE_KIND}' AND d.kind = '{TYPE_KIND}' AND s.makes_objects = 1 AND d.makes_objects = 1
            ORDER BY e.src_id, e.dst_id",
            extends_class()
        ),
        classes,
    )
}

/// For the constructors among `ids`, the classes a construction of which runs them.
pub(crate) fn run_by(db: &Connection, ids: &[i64]) -> rusqlite::Result<Vec<Run>> {
    let constructors: Vec<i64> = db
        .prepare_cached(&format!(
            "SELECT s.id FROM symbols s WHERE s.id IN (SELECT value FROM json_each(?)) AND s.constructs = 1 AND NOT {LINKED_BY_THE_GRAPH}"
        ))?
        .query_map([json_ids(ids)], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    if constructors.is_empty() {
        return Ok(Vec::new());
    }
    let class_of = classes_of_constructors(db, &constructors)?;
    let roots: Vec<i64> = class_of
        .values()
        .copied()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let Constructors {
        of: own,
        mut copy_declared,
    } = own_constructors(db, &roots)?;
    // The classes a construction of which runs a constructor of each root, the root first.
    let mut constructed: HashMap<i64, Vec<i64>> = roots.iter().map(|id| (*id, vec![*id])).collect();
    let mut seen: HashSet<(i64, i64)> = roots.iter().map(|id| (*id, *id)).collect();
    let mut level: HashMap<i64, Vec<i64>> = constructed.clone();
    // The constructor of a root that a class below is known to run, by the root and the class.
    let mut known: HashMap<(i64, i64), i64> = HashMap::new();
    while !level.is_empty() {
        let above: Vec<i64> = level.keys().copied().collect();
        let clauses = extends(db, "dst_id", &above)?;
        let below: Vec<i64> = clauses.iter().map(|(below, _)| *below).collect();
        let with_own = own_constructors(db, &below)?;
        copy_declared.extend(&with_own.copy_declared);
        let named = runs_named(db, &below)?;
        let mut next: HashMap<i64, Vec<i64>> = HashMap::new();
        for (below, above) in clauses {
            if with_own.of.contains_key(&below) {
                continue;
            }
            for &root in &level[&above] {
                if seen.insert((root, below)) {
                    let runs = if above == root {
                        named.get(&below)
                    } else {
                        known.get(&(root, above))
                    };
                    if let Some(runs) = runs.copied() {
                        known.insert((root, below), runs);
                    }
                    constructed.entry(root).or_default().push(below);
                    next.entry(below).or_default().push(root);
                }
            }
        }
        level = next;
    }
    let mut runs = Vec::new();
    for constructor in constructors {
        let Some(root) = class_of.get(&constructor) else {
            continue;
        };
        let Some(own) = own.get(root).filter(|own| own.ids.contains(&constructor)) else {
            continue;
        };
        for &class in &constructed[root] {
            let named = known.get(&(*root, class)).filter(|c| own.ids.contains(c));
            if named.is_some_and(|named| *named != constructor) {
                continue;
            }
            runs.push(Run {
                constructor,
                class,
                of: named.map_or(own.count, |_| 1),
                copied: !copy_declared.contains(&class),
                all_known: own.all_known,
            });
        }
    }
    Ok(runs)
}

/// The constructors a construction of each class of `ids` runs: its own, else those of the nearest
/// classes above it that have some.
pub(crate) fn run_in(db: &Connection, ids: &[i64]) -> rusqlite::Result<Vec<Run>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let classes: Vec<i64> = db
        .prepare_cached(&format!(
            "SELECT s.id FROM symbols s WHERE s.id IN (SELECT value FROM json_each(?)) AND s.kind = '{TYPE_KIND}' AND s.makes_objects = 1 AND NOT {LINKED_BY_THE_GRAPH}"
        ))?
        .query_map([json_ids(ids)], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut runs = Vec::new();
    let mut copy_declared = HashSet::<i64>::new();
    let mut seen: HashSet<(i64, i64)> = classes.iter().map(|id| (*id, *id)).collect();
    // Each class looked at, with the classes constructed that reach it.
    let mut level: HashMap<i64, Vec<i64>> = classes.iter().map(|id| (*id, vec![*id])).collect();
    // The constructor that each class constructed is known to run of the class it has reached.
    let mut known: HashMap<i64, i64> = HashMap::new();
    while !level.is_empty() {
        let at: Vec<i64> = level.keys().copied().collect();
        let found = own_constructors(db, &at)?;
        copy_declared.extend(&found.copy_declared);
        let own = found.of;
        for (holder, own) in &own {
            for &class in &level[holder] {
                let named = known.get(&class).filter(|c| own.ids.contains(c));
                let run = own.ids.iter().filter(|c| named.is_none_or(|n| n == *c));
                runs.extend(run.map(|&constructor| Run {
                    constructor,
                    class,
                    of: named.map_or(own.count, |_| 1),
                    // Each class is looked at itself first, before any above it.
                    copied: !copy_declared.contains(&class),
                    all_known: own.all_known,
                }));
            }
        }
        let without: Vec<i64> = at.into_iter().filter(|id| !own.contains_key(id)).collect();
        let mut next: HashMap<i64, Vec<i64>> = HashMap::new();
        let named = runs_named(db, &without)?;
        for (below, above) in extends(db, "src_id", &without)? {
            for &class in &level[&below] {
                if let Some(runs) = named.get(&below) {
                    known.insert(class, *runs);
                }
                if seen.insert((class, above)) {
                    next.entry(above).or_default().push(class);
                }
            }
        }
        level = next;
    }
    runs.sort_unstable_by_key(|run| (run.class, run.constructor));
    Ok(runs)
}

/// The runs by the class constructed, each class once.
pub(crate) fn by_class(runs: &[Run]) -> HashMap<i64, Vec<Run>> {
    let mut classes: HashMap<i64, Vec<Run>> = HashMap::new();
    for run in runs {
        classes.entry(run.class).or_default().push(*run);
    }
    classes
}

#[cfg(test)]
mod tests {
    use super::{Run, copies, is_canonical, run_by, run_in};
    use rusqlite::Connection;

    struct Edge {
        from: i64,
        to: i64,
        kind: &'static str,
        hint: Option<&'static str>,
        call_state: Option<&'static str>,
    }

    /// A graph of the symbols, each `(id, file, qualified name, parent, signature)`, a class when it
    /// has no parent, and of the edges.
    fn graph(lang: &str, symbols: &[(i64, &str, Option<i64>, &str)], edges: &[Edge]) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE files (layer TEXT, path TEXT, lang TEXT);
            CREATE TABLE symbols (id INTEGER PRIMARY KEY, layer TEXT, path TEXT, kind TEXT, qualified_name TEXT, name TEXT, signature TEXT, parent_id INTEGER, makes_objects INTEGER, constructs INTEGER);
            CREATE TABLE edges (src_id INTEGER, dst_id INTEGER, kind TEXT, hint TEXT, call_state TEXT, pos INTEGER);",
        )
        .unwrap();
        let path = format!("a.{lang}");
        db.execute("INSERT INTO files VALUES ('base', ?, ?)", [&path, lang])
            .unwrap();
        for (id, name, parent, signature) in symbols {
            let class = parent.is_none();
            // The build keeps a class's qualified name as its name.
            let short = if class {
                name
            } else {
                name.rsplit('.').next().unwrap()
            };
            db.execute(
                "INSERT INTO symbols VALUES (?, 'base', ?, ?, ?, ?, ?, ?, ?, ?)",
                rusqlite::params![
                    id,
                    path,
                    if class { "type" } else { "method" },
                    name,
                    short,
                    signature,
                    parent,
                    class,
                    !class
                ],
            )
            .unwrap();
        }
        for edge in edges {
            db.execute(
                "INSERT INTO edges VALUES (?, ?, ?, ?, ?, NULL)",
                rusqlite::params![edge.from, edge.to, edge.kind, edge.hint, edge.call_state],
            )
            .unwrap();
        }
        db
    }

    fn run(constructor: i64, class: i64, of: i64) -> Run {
        Run {
            constructor,
            class,
            of,
            copied: true,
            all_known: true,
        }
    }

    fn extends(from: i64, to: i64) -> Edge {
        Edge {
            from,
            to,
            kind: "instantiates",
            hint: None,
            call_state: None,
        }
    }

    fn heritage(from: i64, to: i64) -> Edge {
        Edge {
            from,
            to,
            kind: "uses_type",
            hint: Some("<heritage>"),
            call_state: None,
        }
    }

    fn sorted(mut runs: Vec<Run>) -> Vec<(i64, i64, i64)> {
        runs.sort_by_key(|run| (run.constructor, run.class));
        runs.iter()
            .map(|run| (run.constructor, run.class, run.of))
            .collect()
    }

    #[test]
    fn a_cpp_class_that_declares_a_copy_or_a_move_constructor_has_no_other_copy() {
        for (signature, copy) in [
            ("Own(const Own&) = delete;", true),
            ("Own(const n::Own<T> &other)", true),
            ("Own(Own&& other) noexcept", true),
            ("Own(const Other& other)", false),
            ("Own(int n, const Own& other)", false),
            ("Own(int n)", false),
        ] {
            assert_eq!(copies(signature, "Own"), copy, "{signature}");
        }
        let db = graph(
            "cpp",
            &[
                (1, "A", None, "class A"),
                (2, "A.A", Some(1), "A(int n)"),
                (3, "B", None, "class B : public A"),
                (4, "B.B", Some(3), "B(const B&) = delete;"),
            ],
            &[heritage(3, 1)],
        );
        let mut runs = run_by(&db, &[2]).unwrap();
        runs.sort_by_key(|run| run.class);
        let own = Run {
            all_known: false,
            ..run(2, 1, 1)
        };
        assert_eq!(runs[0], own);
        let below = Run {
            copied: false,
            all_known: false,
            ..run(2, 3, 1)
        };
        assert_eq!(runs[1], below);
        assert_eq!(run_in(&db, &[3]).unwrap(), [below]);
        // The one constructor known is never the one a C++ construction is proven to run.
        assert_eq!((runs[0].one_of(true), runs[1].one_of(true)), (2, 2));
        assert_eq!((runs[0].one_of(false), run(2, 1, 1).one_of(false)), (2, 1));
        let several = Run { of: 2, ..own };
        assert_eq!((several.one_of(false), several.one_of(true)), (2, 3));
    }

    #[test]
    fn a_constructor_runs_for_its_class_and_those_below_with_none_of_their_own_through_a_cycle() {
        // 3 and 4 extend 1, 4 with a constructor; 5 extends 3 and 3 extends 5 again; 6 extends 4.
        let db = graph(
            "typescript",
            &[
                (1, "A", None, ""),
                (2, "A.constructor", Some(1), "constructor()"),
                (3, "B", None, ""),
                (4, "C", None, ""),
                (5, "D", None, ""),
                (6, "E", None, ""),
                (7, "C.constructor", Some(4), "constructor()"),
            ],
            &[
                extends(3, 1),
                extends(4, 1),
                extends(5, 3),
                extends(3, 5),
                extends(6, 4),
            ],
        );
        assert_eq!(
            sorted(run_by(&db, &[1, 2, 7]).unwrap()),
            [(2, 1, 1), (2, 3, 1), (2, 5, 1), (7, 4, 1), (7, 6, 1)]
        );
        assert_eq!(run_in(&db, &[5]).unwrap(), [run(2, 5, 1)]);
        assert_eq!(run_in(&db, &[6, 1]).unwrap(), [run(2, 1, 1), run(7, 6, 1)]);
        assert_eq!(run_by(&db, &[]).unwrap(), []);
        assert_eq!(run_in(&db, &[]).unwrap(), []);
    }

    #[test]
    fn each_of_several_constructors_is_one_of_them() {
        let db = graph(
            "java",
            &[
                (1, "A", None, "class A"),
                (2, "A.A", Some(1), "A()"),
                (3, "A.A", Some(1), "A(int n)"),
                (4, "B", None, "class B extends A"),
            ],
            &[heritage(4, 1)],
        );
        assert_eq!(sorted(run_by(&db, &[2]).unwrap()), [(2, 1, 2), (2, 4, 2)]);
        assert_eq!(run_in(&db, &[4]).unwrap(), [run(2, 4, 2), run(3, 4, 2)]);
    }

    #[test]
    fn a_class_known_to_run_one_of_several_constructors_runs_that_one_alone() {
        // 5 extends 4, which extends 1 and has no constructor, and is known to run 3.
        let run_with_none = Edge {
            from: 4,
            to: 3,
            kind: "references",
            hint: Some(super::IMPLICIT_RUN),
            call_state: None,
        };
        let db = graph(
            "java",
            &[
                (1, "A", None, "class A"),
                (2, "A.A", Some(1), "A(int n)"),
                (3, "A.A", Some(1), "A()"),
                (4, "B", None, "class B extends A"),
                (5, "C", None, "class C extends B"),
            ],
            &[heritage(4, 1), heritage(5, 4), run_with_none],
        );
        assert_eq!(sorted(run_by(&db, &[2]).unwrap()), [(2, 1, 2)]);
        assert_eq!(
            sorted(run_by(&db, &[3]).unwrap()),
            [(3, 1, 2), (3, 4, 1), (3, 5, 1)]
        );
        assert_eq!(run_in(&db, &[5]).unwrap(), [run(3, 5, 1)]);
    }

    #[test]
    fn a_class_a_typescript_class_implements_gives_it_no_constructor() {
        let db = graph(
            "typescript",
            &[
                (1, "A", None, ""),
                (2, "A.constructor", Some(1), "constructor()"),
                (3, "B", None, ""),
            ],
            &[heritage(3, 1)],
        );
        assert_eq!(run_by(&db, &[2]).unwrap(), [run(2, 1, 1)]);
        assert_eq!(run_in(&db, &[3]).unwrap(), []);
    }

    #[test]
    fn python_is_left_to_the_edges_of_the_graph() {
        let db = graph(
            "python",
            &[
                (1, "A", None, ""),
                (2, "A.__init__", Some(1), "def __init__(self)"),
            ],
            &[],
        );
        assert_eq!(run_by(&db, &[2]).unwrap(), []);
        assert_eq!(run_in(&db, &[1]).unwrap(), []);
    }

    #[test]
    fn a_constructor_defined_apart_has_the_one_class_of_its_name_and_a_deleted_one_never_runs() {
        // 9 is the file the constructors 2 and 5 stand in; two classes are named n.B.
        let db = graph(
            "cpp",
            &[
                (7, "xn.A", None, "class A"),
                (1, "n.A", None, "class A"),
                (2, "n.A.A", Some(9), "A::A(int n)"),
                (3, "n.A.A", Some(1), "A(const A&) = delete;"),
                (4, "n.B", None, "class B"),
                (5, "n.B.B", Some(9), "B::B()"),
                (6, "n.B", None, "class B"),
            ],
            &[],
        );
        let sole = Run {
            copied: false,
            all_known: false,
            ..run(2, 1, 1)
        };
        assert_eq!(run_by(&db, &[2, 3, 5]).unwrap(), [sole]);
        assert_eq!(run_in(&db, &[1, 4]).unwrap(), [sole]);
    }

    #[test]
    fn a_record_has_its_canonical_constructor_beside_another() {
        let db = graph(
            "java",
            &[
                (1, "R", None, "public record R(int a, List<String> b)"),
                (2, "R.R", Some(1), "R()"),
                (3, "S", None, "record S(int a)"),
                (4, "S.S", Some(3), "S"),
            ],
            &[],
        );
        assert_eq!(
            sorted(run_by(&db, &[2, 4]).unwrap()),
            [(2, 1, 2), (4, 3, 1)]
        );
        assert!(is_canonical(
            "R(int a,  List<String> b)",
            "record R(int a, List<String> b)"
        ));
        assert!(!is_canonical("R(long a)", "record R(int a)"));
    }
}
