//! Follows a question from step to step, as a name through the files that re-export it from one
//! another, whatever the length of the chain and the cycles on it.
//!
//! What a question answers is defined over the chain that asks it: a step the chain has passed
//! already gives nothing. So inside a cycle an answer may depend on where the chain began, and one
//! found on the way is no answer to keep. Tarjan's algorithm finds the strongly connected components,
//! the questions that lead to one another, and answers each component as a whole, after every
//! question it leads to: each question is then opened once, and what is kept is final.
//! Nothing here recurses, so a long chain needs no stack.
use std::collections::{HashMap, HashSet};
use std::hash::Hash;

/// The most steps from node to node taken in one component that can reach two different answers, shared
/// evenly among its questions; the answer of one that needs more is not known. Only there does an
/// answer depend on the paths, whose number can grow with the factorial of the component's size.
pub(crate) const CYCLE_STEPS_MAX: usize = 1_000_000;

/// The state of a question whose search was cut before it ended: it may have an answer, so nothing
/// that holds only when there is none may be concluded from it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NotKnown;

/// What a question has: an answer, none, or a search that was cut.
pub type Answer<T> = Result<Option<T>, NotKnown>;

/// What one question says by itself: it is answered as the questions of `next` are when all that
/// have an answer have the same one, and by `otherwise` when none has one. Two different answers are
/// none; short of those, one question of `next` that is not known leaves this one not known.
pub(crate) struct Step<K, V> {
    pub next: Vec<K>,
    pub otherwise: Option<V>,
}

impl<K, V> Step<K, V> {
    /// A question that leads to no other.
    pub fn end(answer: Option<V>) -> Self {
        Self {
            next: Vec::new(),
            otherwise: answer,
        }
    }

    /// A question answered as `next` is, and by `otherwise` when that has no answer.
    pub fn through(next: K, otherwise: Option<V>) -> Self {
        Self {
            next: vec![next],
            otherwise,
        }
    }
}

struct Node<K, V> {
    /// The questions it leads to that are not opened yet, the last first.
    unopened: Vec<K>,
    /// The nodes it leads to, as they are opened.
    next: Vec<usize>,
    otherwise: Option<V>,
    /// The first node of its component seen so far (Tarjan's low link).
    low: usize,
    /// None until its component is answered.
    answer: Option<Answer<V>>,
}

/// The answer to `question`, where `step` says what each question leads to. `known` holds the final
/// answers of earlier questions, and gets those of every question on the way, a not-known one too.
/// `steps_max` is [`CYCLE_STEPS_MAX`], or less in a test.
pub(crate) fn answer<K: Clone + Eq + Hash, V: Clone + Eq>(
    question: K,
    step: impl Fn(&K) -> Step<K, V>,
    known: &mut HashMap<K, Answer<V>>,
    steps_max: usize,
) -> Answer<V> {
    if let Some(answer) = known.get(&question) {
        return answer.clone();
    }
    // In the order they are opened, so a node's place is its Tarjan index.
    let mut nodes: Vec<Node<K, V>> = Vec::new();
    let mut places: HashMap<K, usize> = HashMap::new();
    let mut chain: Vec<usize> = Vec::new();
    // Every node whose component is not answered yet.
    let mut unanswered: Vec<usize> = Vec::new();
    let mut opening = Some(question.clone());
    loop {
        if let Some(key) = opening.take() {
            let at = nodes.len();
            let answer = known.get(&key).cloned();
            let Step { next, otherwise } = match answer {
                Some(_) => Step::end(None),
                None => step(&key),
            };
            if answer.is_none() {
                chain.push(at);
                unanswered.push(at);
            }
            nodes.push(Node {
                unopened: next.into_iter().rev().collect(),
                next: Vec::new(),
                otherwise,
                low: at,
                answer,
            });
            places.insert(key, at);
        }
        let Some(&at) = chain.last() else {
            break;
        };
        if let Some(key) = nodes[at].unopened.pop() {
            let place = places.get(&key).copied();
            let to = place.unwrap_or(nodes.len());
            nodes[at].next.push(to);
            match place {
                None => opening = Some(key),
                Some(_) if nodes[to].answer.is_none() => {
                    nodes[at].low = nodes[at].low.min(to);
                }
                Some(_) => {}
            }
            continue;
        }
        chain.pop();
        let low = nodes[at].low;
        if let Some(&before) = chain.last() {
            nodes[before].low = nodes[before].low.min(low);
        }
        if low == at {
            let first = unanswered.partition_point(|&node| node < at);
            answer_component(&mut nodes, &unanswered.split_off(first), steps_max);
        }
    }
    for (key, at) in places {
        let answer = nodes[at].answer.take();
        known.insert(key, answer.expect("every component is answered"));
    }
    known[&question].clone()
}

/// Answers the nodes of one component, the only ones without an answer that they lead to.
fn answer_component<K, V: Clone + Eq>(
    nodes: &mut [Node<K, V>],
    component: &[usize],
    steps_max: usize,
) {
    let mut one = None;
    let mut two = false;
    let mut cut = false;
    for &at in component {
        let node = &nodes[at];
        let outside = || node.next.iter().filter_map(|&to| nodes[to].answer.as_ref());
        cut |= outside().any(Result::is_err);
        for given in outside().flatten().flatten().chain(&node.otherwise) {
            two |= *one.get_or_insert(given) != given;
        }
    }
    let answers: Vec<Answer<V>> = if two {
        // The answers there are come first: two that differ settle a node before any path is walked.
        for &at in component {
            let mut next = std::mem::take(&mut nodes[at].next);
            next.sort_by_key(|&to| nodes[to].answer.is_none());
            nodes[at].next = next;
        }
        let steps = steps_max / component.len();
        component
            .iter()
            .map(|&at| by_every_path(nodes, at, steps).map(Option::<&V>::cloned))
            .collect()
    } else {
        // Each reaches all that is given, so the one answer there is, and a question that is not known.
        let answer = if cut { Err(NotKnown) } else { Ok(one.cloned()) };
        vec![answer; component.len()]
    };
    for (&at, answer) in component.iter().zip(answers) {
        nodes[at].answer = Some(answer);
    }
}

/// A node on the path being walked.
struct Visit<'a, V> {
    at: usize,
    /// How many of its `next` are behind.
    behind: usize,
    found: Option<&'a V>,
    /// Whether one of them is not known.
    cut: bool,
}

/// The answer of one node of a component by its definition: every path from it that passes no node
/// twice. Not known when that takes more than `steps`.
fn by_every_path<K, V: Eq>(nodes: &[Node<K, V>], start: usize, mut steps: usize) -> Answer<&V> {
    let visit = |at| Visit {
        at,
        behind: 0,
        found: None,
        cut: false,
    };
    let mut path = vec![visit(start)];
    let mut passed = HashSet::from([start]);
    while let Some(last) = path.last_mut() {
        let node = &nodes[last.at];
        let answer = match node.next.get(last.behind) {
            Some(&to) => {
                last.behind += 1;
                steps = steps.checked_sub(1).ok_or(NotKnown)?;
                match &nodes[to].answer {
                    Some(answer) => answer.as_ref().map(Option::as_ref).map_err(|&cut| cut),
                    None if passed.contains(&to) => Ok(None),
                    None => {
                        passed.insert(to);
                        path.push(visit(to));
                        continue;
                    }
                }
            }
            None => {
                let answer = if last.cut {
                    Err(NotKnown)
                } else {
                    Ok(last.found.or(node.otherwise.as_ref()))
                };
                passed.remove(&last.at);
                path.pop();
                answer
            }
        };
        // What the last node of the path is given, by an answered node or by the one just left.
        let Some(last) = path.last_mut() else {
            return answer;
        };
        match (last.found, answer) {
            (Some(found), Ok(Some(other))) if found != other => {
                // Two answers are none: it is left at once.
                passed.remove(&last.at);
                path.pop();
            }
            (None, Ok(given @ Some(_))) => last.found = given,
            (_, Err(NotKnown)) => last.cut = true,
            _ => {}
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// The answers to `asked`, in turn, over questions that each lead to those listed and have an
    /// answer of their own when they lead to none; each question may be opened once.
    fn answers(questions: &[(&[usize], Option<char>)], asked: &[usize]) -> Vec<Option<char>> {
        let opened = RefCell::new(HashSet::new());
        let mut known = HashMap::new();
        let step = |&at: &usize| {
            assert!(opened.borrow_mut().insert(at), "{at} is opened twice");
            let (next, otherwise) = questions[at];
            Step {
                next: next.to_vec(),
                otherwise,
            }
        };
        asked
            .iter()
            .map(|&question| answer(question, step, &mut known, CYCLE_STEPS_MAX).expect("no cut"))
            .collect()
    }

    #[test]
    fn an_answer_in_a_cycle_is_the_same_whichever_question_comes_first() {
        // 0 and 1 lead to each other, and 1 to the one answer.
        let one: &[(&[usize], _)] = &[(&[1], None), (&[0, 2], None), (&[], Some('x'))];
        assert_eq!(answers(one, &[0, 1]), [Some('x'); 2]);
        assert_eq!(answers(one, &[1, 0]), [Some('x'); 2]);
        let none: &[(&[usize], _)] = &[(&[1], None), (&[0, 1], None)];
        assert_eq!(answers(none, &[0, 1]), [None; 2]);
    }

    #[test]
    fn two_answers_reached_through_a_cycle_are_none() {
        let two: &[(&[usize], _)] = &[
            (&[1, 2], None),
            (&[0, 3], None),
            (&[], Some('x')),
            (&[], Some('y')),
        ];
        assert_eq!(answers(two, &[0, 1]), [None; 2]);
        assert_eq!(answers(two, &[1, 0]), [None; 2]);
    }

    #[test]
    fn what_a_cycle_falls_back_on_depends_on_where_it_is_entered() {
        // Each is answered as the other is; the chain that comes back ends at the other's own.
        let own: &[(&[usize], _)] = &[(&[1], Some('x')), (&[0], Some('y'))];
        assert_eq!(answers(own, &[0, 1]), [Some('y'), Some('x')]);
        assert_eq!(answers(own, &[1, 0]), [Some('x'), Some('y')]);
    }

    #[test]
    fn a_large_cycle_that_reaches_two_answers_ends_with_no_answer() {
        // 60 questions in a ring, each leading to the next six, and two of them to an answer each.
        let mut known = HashMap::new();
        let step = |&at: &usize| match at {
            60 => Step::end(Some('x')),
            61 => Step::end(Some('y')),
            _ => Step {
                next: (1..=6)
                    .map(|by| (at + by) % 60)
                    .chain((at % 30 == 0).then_some(60 + at / 30))
                    .collect(),
                otherwise: None,
            },
        };
        for at in 0..60 {
            let answer = answer(at, step, &mut known, CYCLE_STEPS_MAX);
            assert!(
                matches!(answer, Ok(None) | Err(NotKnown)),
                "{at}: {answer:?}"
            );
        }
    }

    #[test]
    fn a_question_that_leads_to_a_cut_one_is_not_known_unless_two_answers_settle_it() {
        // 0 and 1 lead to each other and to an answer each, and no step is left to follow them.
        let step = |&at: &usize| {
            let (next, otherwise): (&[usize], _) = match at {
                0 => (&[1, 10], None),
                1 => (&[0, 11], None),
                2 => (&[0], Some('x')),
                3 => (&[2, 10], None),
                4 => (&[10, 0, 11], None),
                5 => (&[6, 3], None),
                6 => (&[5], None),
                7 => (&[10], None),
                _ => (&[], char::from_digit(at as u32, 36)),
            };
            Step {
                next: next.to_vec(),
                otherwise,
            }
        };
        let cut = Err(NotKnown);
        let answers = [cut, cut, cut, cut, Ok(None), cut, cut, Ok(Some('a'))];
        // Question 4 takes three steps to read its two answers, too few for the cycle to end.
        for (at, expected) in answers.into_iter().enumerate() {
            let steps_max = if at == 4 { 3 } else { 0 };
            assert_eq!(
                answer(at, step, &mut HashMap::new(), steps_max),
                expected,
                "{at}"
            );
        }
        // One kept for later questions is not known to them either.
        let mut known = HashMap::new();
        assert_eq!(answer(0, step, &mut known, 0), cut);
        for at in [1, 2, 3, 5, 6] {
            assert_eq!(answer(at, step, &mut known, CYCLE_STEPS_MAX), cut, "{at}");
        }
        assert_eq!(answer(4, step, &mut known, CYCLE_STEPS_MAX), Ok(None));
    }
}
