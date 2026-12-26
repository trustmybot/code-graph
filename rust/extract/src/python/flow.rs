//! Which bindings of a module's name may hold where the name is used: reaching definitions, the
//! data-flow analysis of compilers, over the module's own statements (The Python Language Reference,
//! 4.2.2). Only a name bound to more than one thing is followed.
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::rc::Rc;

use tree_sitter::Node;

use super::evaluated_outside;
use super::scopes::{Binding, Found, is_scope, walk_node, walk_scope};
use crate::contract::Meaning;
use crate::tree16::{Source16, ancestors, descendants_of_type, field_children, named, start};

/// What a use of a module's name is of.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Use {
    /// The one thing the module binds the name to, or nothing it binds.
    Only,
    /// Of the several things the module binds the name to, the one that holds there.
    Of(Binding),
    /// No one binding holds there on proof: each that may.
    Unproven(Vec<Meaning>),
}

/// The bindings that may hold at a point, each by its name's place and its own in `Several::all`.
type Live = BTreeSet<(usize, usize)>;

/// The names a module binds to more than one thing, and what they are along its statements. All
/// assigned values count as one thing, and so do `@overload` stubs with the function they describe.
#[derive(Default)]
pub struct Several {
    places: HashMap<String, usize>,
    /// The bindings of each name, in the order written.
    all: Vec<Vec<Binding>>,
    /// Each name's live bindings from a position on, in the order of the positions.
    changes: Vec<Vec<(usize, Vec<usize>)>>,
    /// The names a function gives another value through `global`, at a time no place shows.
    rebound: HashSet<usize>,
    /// What holds once the module has run, by the arm of a statement known to be taken.
    ends: RefCell<HashMap<Option<usize>, Rc<Live>>>,
    /// The names each statement with arms binds, by the statement, as they are asked for.
    bound: RefCell<HashMap<usize, Rc<HashSet<usize>>>>,
    /// What holds once another file has imported the module.
    imported: Live,
}

/// What a walk takes for granted.
enum Taking {
    /// Nothing: it writes `Several::changes`.
    Nothing,
    /// That these arms are taken.
    Arms(HashSet<usize>),
    /// That another file imports the module, so what `if __name__ == "__main__":` holds never runs.
    Import,
}

impl Several {
    /// Reads the module `root`. `rebound` holds the names a function binds through `global`.
    pub fn of(
        root: Node<'_>,
        src: &Source16,
        is_stub: &dyn Fn(Node<'_>) -> bool,
        rebound: &HashSet<String>,
    ) -> Several {
        let mut found = Found::default();
        walk_scope(root, src, is_stub, &mut found);
        let mut several = Several::default();
        for (name, written) in &found.names {
            let stub = |b: &&Binding| matches!(b, Binding::Stub { .. });
            let mut all: Vec<Binding> = Vec::new();
            for binding in written.iter().filter(|b| !stub(b)) {
                if !all.contains(binding) {
                    all.push(binding.clone());
                }
            }
            if let (true, Some(Binding::Stub { line })) = (all.is_empty(), written.first()) {
                all.push(Binding::Function { line: *line });
            }
            let again = rebound.contains(name);
            if again && !all.contains(&Binding::Value) {
                all.push(Binding::Value);
            }
            if all.len() > 1 {
                let place = several.all.len();
                several.places.insert(name.clone(), place);
                several.all.push(all);
                if again {
                    several.rebound.insert(place);
                }
            }
        }
        if !several.all.is_empty() {
            several.changes = vec![Vec::new(); several.all.len()];
            let mut walk = Walk::new(&several, src, is_stub, Taking::Nothing);
            let end = walk.module(root);
            let changes = walk.changes;
            let guarded = descendants_of_type(root, &["if_statement"]);
            let imported = if guarded.into_iter().any(|n| is_main_guard(n, src)) {
                Walk::new(&several, src, is_stub, Taking::Import).module(root)
            } else {
                end.clone()
            };
            several.imported = imported;
            several.changes = changes;
            several.ends.borrow_mut().insert(None, Rc::new(end));
        }
        several
    }

    /// What the use of the module's `name` at `node` is of.
    pub fn at(
        &self,
        node: Node<'_>,
        name: &str,
        src: &Source16,
        is_stub: &dyn Fn(Node<'_>) -> bool,
    ) -> Use {
        match self.live_at(node, name, src, is_stub).as_deref() {
            None => Use::Only,
            Some([one]) if **one != Binding::Value => Use::Of((*one).clone()),
            Some(live) => Use::Unproven(meanings(live)),
        }
    }

    /// Each thing the module's `name` may be at `node`; None for a name it binds to one thing or none.
    pub fn may_be(
        &self,
        node: Node<'_>,
        name: &str,
        src: &Source16,
        is_stub: &dyn Fn(Node<'_>) -> bool,
    ) -> Option<Vec<Meaning>> {
        let live = self.live_at(node, name, src, is_stub)?;
        Some(meanings(&live))
    }

    /// The bindings of the module's `name` that may hold at `node`, of a name with several. Code of a
    /// function or a lambda runs later, once the module has run; other code runs where it is written.
    fn live_at(
        &self,
        node: Node<'_>,
        name: &str,
        src: &Source16,
        is_stub: &dyn Fn(Node<'_>) -> bool,
    ) -> Option<Vec<&Binding>> {
        let place = *self.places.get(name)?;
        let (mut later, mut generator) = (None, false);
        let (mut child, mut grandchild) = (node, None);
        for scope in ancestors(node) {
            if is_scope(scope.kind()) && !evaluated_outside(scope, child, grandchild) {
                match scope.kind() {
                    "function_definition" | "lambda" => later = Some(scope),
                    "generator_expression" => generator = true,
                    _ => {}
                }
            }
            grandchild = Some(child);
            child = scope;
        }
        let mut live: BTreeSet<usize> = BTreeSet::new();
        if later.is_none() {
            let changes = &self.changes[place];
            let after = changes.partition_point(|(from, _)| *from <= start(node));
            let here = after.checked_sub(1).map(|i| &changes[i].1);
            live.extend(here.into_iter().flatten());
        }
        if later.is_some() || generator {
            let end = self.end(place, child, later.unwrap_or(node), src, is_stub);
            live.extend(of_name(&end, place));
        }
        let all = &self.all[place];
        if self.rebound.contains(&place) {
            live.extend(all.iter().position(|b| *b == Binding::Value));
        }
        Some(live.into_iter().map(|one| &all[one]).collect())
    }

    /// Whether the module defines `name` as a function or a class, among other things.
    pub fn defines(&self, name: &str) -> bool {
        self.places.get(name).is_some_and(|&place| {
            self.all[place]
                .iter()
                .any(|b| matches!(b, Binding::Function { .. } | Binding::Class { .. }))
        })
    }

    /// Each name the module binds to more than one thing, with the line of the function or class it
    /// is once another file has imported the module; when it is no one of them on proof, each thing it
    /// may be.
    pub fn settled(&self) -> Vec<(String, Result<u32, Vec<Meaning>>)> {
        let mut names: Vec<(&String, usize)> = self
            .places
            .iter()
            .map(|(name, &place)| (name, place))
            .collect();
        names.sort_by_key(|(_, place)| *place);
        let line_of = |place: usize| {
            let mut live: BTreeSet<usize> = of_name(&self.imported, place).collect();
            let all = &self.all[place];
            if self.rebound.contains(&place) {
                live.extend(all.iter().position(|b| *b == Binding::Value));
            }
            let live: Vec<&Binding> = live.into_iter().map(|one| &all[one]).collect();
            match live[..] {
                [Binding::Function { line } | Binding::Class { line }] => Ok(*line),
                _ => Err(meanings(&live)),
            }
        };
        names
            .into_iter()
            .map(|(name, place)| (name.clone(), line_of(place)))
            .collect()
    }

    /// Whether the statement an arm is of binds the name at `place`.
    fn binds(
        &self,
        arm: Node<'_>,
        place: usize,
        src: &Source16,
        is_stub: &dyn Fn(Node<'_>) -> bool,
    ) -> bool {
        let Some(statement) = arm.parent() else {
            return false;
        };
        let known = self.bound.borrow().get(&statement.id()).cloned();
        let bound = known.unwrap_or_else(|| {
            let walk = Walk::new(self, src, is_stub, Taking::Import);
            let bound = Rc::new(walk.made(&[statement]).into_keys().collect());
            let mut known = self.bound.borrow_mut();
            known.insert(statement.id(), Rc::clone(&bound));
            bound
        });
        bound.contains(&place)
    }

    /// What the name at `place` may be once the module has run, for code defined at `definition`: an
    /// arm around it was taken, so its sibling arms were not.
    fn end(
        &self,
        place: usize,
        root: Node<'_>,
        definition: Node<'_>,
        src: &Source16,
        is_stub: &dyn Fn(Node<'_>) -> bool,
    ) -> Rc<Live> {
        let arm = ancestors(definition).find(|n| is_arm(*n) && self.binds(*n, place, src, is_stub));
        let key = arm.map(|n| n.id());
        if let Some(known) = self.ends.borrow().get(&key) {
            return known.clone();
        }
        let taken = arm.into_iter().flat_map(|n| {
            std::iter::once(n)
                .chain(ancestors(n))
                .filter(|n| is_arm(*n))
                .map(|n| n.id())
        });
        let mut walk = Walk::new(self, src, is_stub, Taking::Arms(taken.collect()));
        let end = Rc::new(walk.module(root));
        self.ends.borrow_mut().insert(key, end.clone());
        end
    }
}

/// What each of `bindings` says a name is.
fn meanings(bindings: &[&Binding]) -> Vec<Meaning> {
    let meaning = |binding: &&Binding| match binding {
        Binding::Function { line } | Binding::Class { line } | Binding::Stub { line } => {
            Meaning::Defined { line: *line }
        }
        Binding::Import { name, module } => Meaning::Imported {
            name: name.clone(),
            module: module.clone(),
        },
        Binding::Module { module } => Meaning::Module {
            module: module.clone(),
        },
        Binding::Value | Binding::Global => Meaning::Value,
    };
    bindings.iter().map(meaning).collect()
}

/// The live bindings of the name at `place`.
fn of_name(live: &Live, place: usize) -> impl Iterator<Item = usize> + '_ {
    live.range((place, 0)..(place + 1, 0)).map(|(_, one)| *one)
}

/// Whether a node is an arm that runs only when its siblings do not: one of an `if` or a `match`, an
/// `except`, or the `else` of an `if` or a `try`.
fn is_arm(node: Node<'_>) -> bool {
    let of_if = || node.parent().is_some_and(|p| p.kind() == "if_statement");
    match node.kind() {
        "elif_clause" | "except_clause" | "except_group_clause" | "case_clause" => true,
        "else_clause" => of_if() || node.parent().is_some_and(|p| p.kind() == "try_statement"),
        "block" => of_if(),
        _ => false,
    }
}

/// Whether an `if` asks whether the file is run as a program: `if __name__ == "__main__":`.
fn is_main_guard(statement: Node<'_>, src: &Source16) -> bool {
    let condition = statement
        .child_by_field_name("condition")
        .filter(|c| c.kind() == "comparison_operator");
    condition.is_some_and(|c| {
        let text: String = src
            .text(c)
            .chars()
            .filter(|c| !c.is_whitespace())
            .map(|c| if c == '\'' { '"' } else { c })
            .collect();
        text == "__name__==\"__main__\"" || text == "\"__main__\"==__name__"
    })
}

/// The `name` of a statement `name = g(name)`, or `name = g(h(name))`, each call given that alone but
/// for keywords.
fn wrapped_name(statement: Node<'_>, src: &Source16) -> Option<String> {
    let assignment = named(statement).into_iter().next()?;
    if statement.kind() != "expression_statement" || assignment.kind() != "assignment" {
        return None;
    }
    let name = assignment
        .child_by_field_name("left")
        .filter(|left| left.kind() == "identifier")?;
    let mut value = assignment
        .child_by_field_name("right")
        .filter(|right| right.kind() == "call")?;
    while value.kind() == "call" {
        let given = value.child_by_field_name("arguments")?;
        let mut given = named(given)
            .into_iter()
            .filter(|a| !["comment", "keyword_argument", "dictionary_splat"].contains(&a.kind()));
        value = given.next().filter(|_| given.next().is_none())?;
    }
    let name = src.text(name);
    (value.kind() == "identifier" && src.text(value) == name).then_some(name)
}

/// Whether a `:=` in a statement binds a name of the scope the statement is in.
fn binds_inside(statement: Node<'_>) -> bool {
    let own = |n: &Node<'_>| {
        let kind = n.kind();
        ["function_definition", "class_definition", "lambda"].contains(&kind)
    };
    descendants_of_type(statement, &["named_expression"])
        .into_iter()
        .any(|n| {
            let around = ancestors(n).take_while(|p| *p != statement);
            !own(&statement) && !around.into_iter().any(|p| own(&p))
        })
}

/// One walk of a module's statements in the order written.
struct Walk<'a> {
    several: &'a Several,
    src: &'a Source16,
    is_stub: &'a dyn Fn(Node<'_>) -> bool,
    taking: Taking,
    changes: Vec<Vec<(usize, Vec<usize>)>>,
    /// The state `changes` ends with.
    written: Live,
    /// What held at each `raise`.
    raised: Live,
}

/// The state after a statement: None when nothing runs after it.
type After = Option<Live>;

fn either(a: After, b: After) -> After {
    match (a, b) {
        (Some(mut a), Some(mut b)) => {
            a.append(&mut b);
            Some(a)
        }
        (a, b) => a.or(b),
    }
}

impl<'a> Walk<'a> {
    fn new(
        several: &'a Several,
        src: &'a Source16,
        is_stub: &'a dyn Fn(Node<'_>) -> bool,
        taking: Taking,
    ) -> Self {
        Self {
            several,
            src,
            is_stub,
            changes: several.changes.clone(),
            taking,
            written: Live::new(),
            raised: Live::new(),
        }
    }

    /// The state once the module has run, or where it stops with a `raise`.
    fn module(&mut self, root: Node<'_>) -> Live {
        let mut live = Live::new();
        for statement in named(root) {
            match self.statement(statement, live) {
                Some(after) => live = after,
                None => return std::mem::take(&mut self.raised),
            }
        }
        live
    }

    fn block(&mut self, block: Node<'_>, live: Live) -> After {
        named(block)
            .into_iter()
            .try_fold(live, |live, statement| self.statement(statement, live))
    }

    /// Writes down that `live` holds from the start of `node` on.
    fn note(&mut self, node: Node<'_>, live: &Live) {
        if !matches!(self.taking, Taking::Nothing) || self.written == *live {
            return;
        }
        let changed: BTreeSet<usize> = self
            .written
            .symmetric_difference(live)
            .map(|(place, _)| *place)
            .collect();
        for place in changed {
            self.changes[place].push((start(node), of_name(live, place).collect()));
        }
        self.written.clone_from(live);
    }

    /// The bindings `nodes` make, by name, each name's in order; none for a name they only delete.
    fn made(&self, nodes: &[Node<'_>]) -> BTreeMap<usize, Vec<usize>> {
        let mut found = Found::default();
        for node in nodes {
            walk_node(*node, self.src, self.is_stub, &mut found);
        }
        let mut made: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        for name in &found.deleted {
            if let Some(&place) = self.several.places.get(name) {
                made.entry(place).or_default();
            }
        }
        for (name, bindings) in &found.names {
            let Some(&place) = self.several.places.get(name) else {
                continue;
            };
            let all = &self.several.all[place];
            for binding in bindings {
                // A stub is the function it describes, or the one node its like make together.
                let one = match binding {
                    Binding::Stub { .. } if all.len() > 1 => continue,
                    Binding::Stub { .. } => Some(0),
                    _ => all.iter().position(|b| b == binding),
                };
                made.entry(place).or_default().extend(one);
            }
        }
        made
    }

    /// `live` with what `nodes` may bind.
    fn may(&self, mut live: Live, nodes: &[Node<'_>]) -> Live {
        for (place, bindings) in self.made(nodes) {
            live.extend(bindings.into_iter().map(|one| (place, one)));
        }
        live
    }

    /// `live` once `nodes` have run, each binding or deletion in place of what the name was.
    fn must(&self, mut live: Live, nodes: &[Node<'_>]) -> Live {
        for (place, bindings) in self.made(nodes) {
            let before: Vec<usize> = of_name(&live, place).collect();
            for one in before {
                live.remove(&(place, one));
            }
            live.extend(bindings.last().map(|one| (place, *one)));
        }
        live
    }

    /// Of a statement's arms, each with the state after it, the one known to be taken, else all.
    fn arms(&self, arms: Vec<(Node<'_>, After)>, otherwise: After) -> After {
        if let Taking::Arms(taken) = &self.taking
            && let Some(at) = arms.iter().position(|(arm, _)| taken.contains(&arm.id()))
        {
            return arms.into_iter().nth(at).and_then(|(_, after)| after);
        }
        arms.into_iter()
            .fold(otherwise, |all, (_, after)| either(all, after))
    }

    fn statement(&mut self, node: Node<'_>, live: Live) -> After {
        match node.kind() {
            "comment" => Some(live),
            "if_statement" => self.if_statement(node, live),
            "try_statement" => self.try_statement(node, &live),
            "for_statement" | "while_statement" => {
                // The body may run any number of times, and end at any of its statements.
                let live = self.may(live, &[node]);
                self.note(node, &live);
                for field in ["body", "alternative"] {
                    if let Some(part) = node.child_by_field_name(field) {
                        let block = part.child_by_field_name("body").unwrap_or(part);
                        self.block(block, live.clone());
                    }
                }
                Some(live)
            }
            "with_statement" => {
                self.note(node, &live);
                let body = node.child_by_field_name("body");
                let header: Vec<Node<'_>> = named(node)
                    .into_iter()
                    .filter(|c| Some(*c) != body)
                    .collect();
                let live = self.must(live, &header);
                let Some(body) = body else {
                    return Some(live);
                };
                // A context manager may end the body at any error and go on after it.
                let ended = self.may(live.clone(), &[body]);
                either(self.block(body, live), Some(ended))
            }
            "match_statement" => {
                self.note(node, &live);
                let clauses = descendants_of_type(node, &["case_clause"]);
                let mut arms = Vec::new();
                for clause in clauses {
                    let nearest = ancestors(clause).find(|p| p.kind() == "match_statement");
                    if nearest != Some(node) {
                        continue;
                    }
                    let body = clause.child_by_field_name("consequence");
                    let bound = self.may(live.clone(), &[clause]);
                    self.note(clause, &bound);
                    arms.push((
                        clause,
                        body.map_or(Some(live.clone()), |b| self.block(b, bound)),
                    ));
                }
                self.arms(arms, Some(live))
            }
            "raise_statement" | "break_statement" | "continue_statement" => {
                self.note(node, &live);
                if node.kind() == "raise_statement" {
                    self.raised.extend(live);
                }
                None
            }
            _ if self.wraps_definition(node, &live) => {
                self.note(node, &live);
                Some(live)
            }
            _ => {
                // A `:=` binds inside its statement, and may not run.
                if !binds_inside(node) {
                    self.note(node, &live);
                    Some(self.must(live, &[node]))
                } else {
                    let live = self.may(live, &[node]);
                    self.note(node, &live);
                    Some(live)
                }
            }
        }
    }

    /// Whether a statement only wraps what the name holds, a function or a class of the module, as a
    /// decorator on its definition does: `run = cached(run)` is `@cached` (The Python Language
    /// Reference, 8.7), and the name stays that definition's.
    fn wraps_definition(&self, statement: Node<'_>, live: &Live) -> bool {
        let Some(name) = wrapped_name(statement, self.src) else {
            return false;
        };
        self.several.places.get(&name).is_some_and(|&place| {
            let all = &self.several.all[place];
            let mut held = of_name(live, place).peekable();
            held.peek().is_some()
                && held
                    .all(|one| matches!(all[one], Binding::Function { .. } | Binding::Class { .. }))
        })
    }

    /// The state in which the arms after a condition run: its own `:=` may have bound a name.
    fn condition(&mut self, of: Node<'_>, live: Live) -> Live {
        let condition = of.child_by_field_name("condition");
        let live = self.may(live, condition.as_slice());
        self.note(of, &live);
        live
    }

    fn if_statement(&mut self, node: Node<'_>, live: Live) -> After {
        let mut live = self.condition(node, live);
        let mut arms = Vec::new();
        if let Some(body) = node.child_by_field_name("consequence") {
            let after = self.block(body, live.clone());
            let skipped = matches!(self.taking, Taking::Import) && is_main_guard(node, self.src);
            arms.push((body, after.filter(|_| !skipped)));
        }
        for arm in field_children(node, "alternative") {
            let is_else = arm.kind() == "else_clause";
            if !is_else {
                live = self.condition(arm, live);
            }
            let body = arm.child_by_field_name(if is_else { "body" } else { "consequence" });
            let after = body.map_or(Some(live.clone()), |b| self.block(b, live.clone()));
            arms.push((arm, after));
            if is_else {
                return self.arms(arms, None);
            }
        }
        self.arms(arms, Some(live))
    }

    fn try_statement(&mut self, node: Node<'_>, live: &Live) -> After {
        let Some(body) = node.child_by_field_name("body") else {
            return Some(live.clone());
        };
        self.note(node, live);
        // An error may end the body after any of its statements.
        let failed = self.may(live.clone(), &[body]);
        let mut done = self.block(body, live.clone());
        let mut arms = Vec::new();
        let mut last = None;
        for clause in named(node) {
            match clause.kind() {
                "except_clause" | "except_group_clause" => {
                    let (blocks, header): (Vec<_>, Vec<_>) =
                        named(clause).into_iter().partition(|c| c.kind() == "block");
                    let caught = self.must(failed.clone(), &header);
                    self.note(clause, &caught);
                    let mut after = Some(caught);
                    for block in blocks {
                        after = after.and_then(|live| self.block(block, live));
                    }
                    // `except E as name` deletes the name at its end.
                    if let Some(after) = &mut after {
                        let given = self.made(&header);
                        after.retain(|(place, _)| !given.contains_key(place));
                    }
                    arms.push((clause, after));
                }
                "else_clause" => {
                    if let (Some(after), Some(body)) =
                        (done.take(), clause.child_by_field_name("body"))
                    {
                        arms.push((clause, self.block(body, after)));
                    }
                }
                "finally_clause" => last = Some(clause),
                _ => {}
            }
        }
        let after = self.arms(arms, done);
        let Some(last) = last else {
            return after;
        };
        // It runs after an error too, with whatever was bound by then.
        let any = self.may(live.clone(), &[node]);
        self.note(last, &any);
        let mut ended = Some(any);
        for block in named(last).into_iter().filter(|c| c.kind() == "block") {
            ended = ended.and_then(|live| self.block(block, live));
        }
        if self.made(&[last]).is_empty() {
            return after.filter(|_| ended.is_some());
        }
        after.and(ended)
    }
}
