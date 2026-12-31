//! The cap on each tool's answer. An answer over the cap is cut at an item or line boundary, with a
//! note that says what was left out and how to get the rest. The rows of a list whose name starts
//! with `possible` go first, then those of the other lists, the large ones cut to the same length and the
//! short ones left whole; a row that alone passes the cap has its own lists cut, then its texts. A
//! JSON object is answered as one whatever it holds. Lengths count UTF-16 code units and
//! JSON text is `JSON.stringify`'s, so an answer is cut where a JavaScript reader would measure it.
use crate::js_json::{number_text, parse, stringify, stringify_len};
use crate::js_text::utf16_len;
use serde_json::{Map, Number, Value};
use std::collections::{BTreeMap, BinaryHeap, HashMap, HashSet};

/// The most characters (JavaScript string length) a tool's answer may hold, its note included.
pub const TOOL_ANSWER_CAP: usize = 20_000;

/// The field a cut JSON object answer carries its note in.
pub const ANSWER_CUT_FIELD: &str = "answer_cut";

/// Input fields that let an agent page through a tool's answer or ask for fewer items.
const PAGING_FIELDS: [&str; 3] = ["offset", "limit", "k"];

/// The answer fields a paged handler writes for the next page: its offset, and its hint that more are left.
const NEXT_OFFSET_FIELD: &str = "nextOffset";
const MORE_FIELD: &str = "more";
/// The start of the name of each list whose rows are possible, not sure.
const POSSIBLE: &str = "possible";
/// The count field of each top-level list that has one of its own beside `more`: an impact's.
const LIST_MORE_FIELDS: [(&str, &str); 5] = [
    ("possibleCallers", "possibleMore"),
    ("tests", "testMore"),
    ("possibleTests", "possibleTestMore"),
    ("unreachable", "unreachableMore"),
    ("unreachableTests", "unreachableTestMore"),
];

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Step {
    Key(String),
    Index(usize),
}

/// The answer as the agent receives it: unchanged at or under the cap, else cut to fit it with a
/// note. `input_fields` are the tool's input field names, so the note can point at its paging or
/// limit field; `offset` is the call's `input.offset` when it is a number, so a cut page's next
/// offset follows from the offset it was asked at.
pub fn cap_answer(text: &str, input_fields: &[String], cap: usize, offset: Option<f64>) -> String {
    if utf16_len(text) <= cap {
        return text.to_string();
    }
    let how_to_rest = rest_advice(input_fields);
    let page_offset = input_fields
        .iter()
        .any(|field| field == "offset")
        .then(|| offset.unwrap_or(0.0));
    let Some(root) = parse(text) else {
        return cut_plain_text(text, &how_to_rest, cap);
    };
    let answer = Answer {
        tree: Tree::new(&root),
        how_to_rest: &how_to_rest,
        page_offset,
        takes_limit: input_fields.iter().any(|field| field == "limit"),
        cap,
    };
    answer.cut().unwrap_or_else(|| {
        if root.is_object() {
            note_alone(&how_to_rest, cap)
        } else {
            cut_plain_text(text, &how_to_rest, cap)
        }
    })
}

fn rest_advice(input_fields: &[String]) -> String {
    let paging: Vec<&str> = PAGING_FIELDS
        .into_iter()
        .filter(|field| input_fields.iter().any(|f| f == field))
        .collect();
    if paging.contains(&"offset") {
        return "Ask again with a higher offset to read the rest, or narrow the query.".to_string();
    }
    match paging.first() {
        Some(field) => format!("Narrow the query, or lower {field}, to read the rest."),
        None => "Narrow the query to read the rest.".to_string(),
    }
}

/// `cap.toLocaleString("en-US")` for a whole number: its digits in groups of three.
fn grouped(cap: usize) -> String {
    let digits = cap.to_string();
    let mut out = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

fn header(cap: usize) -> String {
    format!("Answer cut to fit {} characters:", grouped(cap))
}

fn field_name(path: &[Step]) -> String {
    if path.is_empty() {
        return "the answer".to_string();
    }
    let name: String = path
        .iter()
        .enumerate()
        .map(|(index, step)| match step {
            Step::Index(i) => format!("[{i}]"),
            Step::Key(key) if index == 0 => key.clone(),
            Step::Key(key) => format!(".{key}"),
        })
        .collect();
    format!("\"{name}\"")
}

/// The largest count in [0, high] for which `fits` holds, given it holds for every smaller count; -1 when none.
fn largest_fitting(high: i64, fits: impl Fn(i64) -> bool) -> i64 {
    let (mut low, mut high, mut best) = (0, high, -1);
    while low <= high {
        let middle = (low + high).div_euclid(2);
        if fits(middle) {
            best = middle;
            low = middle + 1;
        } else {
            high = middle - 1;
        }
    }
    best
}

/// The cut of the largest count in [0, high] for which `cut` gives one, as `largest_fitting` finds it.
fn largest_cut(high: i64, cut: impl Fn(i64) -> Option<String>) -> Option<String> {
    let mut best = None;
    let (mut low, mut high) = (0, high);
    while low <= high {
        let middle = (low + high).div_euclid(2);
        match cut(middle) {
            Some(text) => {
                best = Some(text);
                low = middle + 1;
            }
            None => high = middle - 1,
        }
    }
    best
}

fn number_value(n: f64) -> Value {
    Number::from_f64(n).map_or(Value::Null, Value::Number)
}

/// The field of `parent`, or of its object `more`, that counts what the list `list` of it leaves
/// out: named for the list, else a plain `more` when no other list of `parent` could be meant.
fn count_of<'a>(parent: &'a mut Map<String, Value>, list: &str) -> Option<&'a mut Value> {
    let own = |object: &Map<String, Value>, list: &str| -> Option<String> {
        let listed = LIST_MORE_FIELDS
            .iter()
            .find(|(name, _)| *name == list)
            .map(|(_, field)| (*field).to_string());
        let mut chars = list.chars();
        let named = chars.next().map(|first| {
            format!(
                "{MORE_FIELD}{}{}",
                first.to_ascii_uppercase(),
                chars.as_str()
            )
        });
        [listed, named]
            .into_iter()
            .flatten()
            .find(|field| object.get(field).is_some_and(Value::is_number))
    };
    if let Some(field) = own(parent, list) {
        return parent.get_mut(&field);
    }
    let sharing = parent
        .iter()
        .filter(|(key, value)| value.is_array() && own(parent, key).is_none())
        .take(2)
        .count();
    match parent.get_mut(MORE_FIELD)? {
        Value::Object(counts) => counts.get_mut(list).filter(|count| count.is_number()),
        count if count.is_number() && sharing == 1 => Some(count),
        _ => None,
    }
}

/// The page's `more` when it is no count: a boolean becomes true, and a string names the new offset
/// and, with a total, the count left.
fn correct_more(page: &mut Map<String, Value>, next: f64) {
    let corrected = match page.get(MORE_FIELD) {
        Some(Value::Bool(_)) => Value::Bool(true),
        Some(Value::String(more)) => {
            let counted = match page.get("total").and_then(Value::as_f64) {
                Some(total) => replace_leading_count(more, &number_text(total - next)),
                None => more.clone(),
            };
            Value::String(replace_offsets(&counted, &number_text(next)))
        }
        _ => return,
    };
    page.insert(MORE_FIELD.to_string(), corrected);
}

/// A word character to a JavaScript `\b` with no `u` flag.
fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `more.replace(/^\d+(?= more\b)/, count)`.
fn replace_leading_count(more: &str, count: &str) -> String {
    let digits = more.len() - more.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let rest = &more[digits..];
    let followed = rest
        .strip_prefix(" more")
        .is_some_and(|after| !after.chars().next().is_some_and(is_word));
    if digits == 0 || !followed {
        return more.to_string();
    }
    format!("{count}{rest}")
}

/// `text.replace(/\boffset \d+/g, `offset ${next}`)`.
fn replace_offsets(text: &str, next: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    let mut previous: Option<char> = None;
    while let Some(at) = rest.find("offset ") {
        let before = rest[..at].chars().next_back().or(previous);
        let after = &rest[at + "offset ".len()..];
        let digits = after.len() - after.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        if digits > 0 && !before.is_some_and(is_word) {
            out.push_str(&rest[..at]);
            out.push_str("offset ");
            out.push_str(next);
            previous = after[..digits].chars().next_back();
            rest = &after[digits..];
        } else {
            out.push_str(&rest[..at + 1]);
            previous = Some('o');
            rest = &rest[at + 1..];
        }
    }
    out.push_str(rest);
    out
}

/// What a cut does with one list.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Cut {
    /// It keeps every row.
    Whole,
    /// It keeps its first row alone.
    FirstRow,
    /// It keeps no row.
    Emptied,
    /// It keeps the rows that take up to `Kept::length` characters.
    ToLength,
}

/// Which of the answer's lists a value is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Listed {
    No,
    /// A list with rows that is in no other list.
    Sure,
    /// A list of possible rows, wherever it is.
    Possible,
}

/// One value of the answer. Its descendants follow it, up to `end`, so its next sibling is at `end`.
struct Node<'a> {
    value: &'a Value,
    parent: usize,
    at: At<'a>,
    end: usize,
    /// The length of its `JSON.stringify` text.
    length: usize,
    /// The least length it can have in a cut that empties the possible lists and cuts nothing else.
    sure_least: usize,
    /// Where the lengths of its rows start in `Tree::row_ends`, for a list.
    rows: usize,
    listed: Listed,
}

/// Where a value stands to the lists around it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Place {
    /// In no list and under no field of possible rows.
    Outside,
    InList,
    /// Under a field of possible rows, so the next list down holds them.
    UnderPossible,
    /// In a possible list: what it holds is cut with it, never on its own.
    InPossibleList,
}

/// What a value is called in its parent.
#[derive(Clone, Copy)]
enum At<'a> {
    Root,
    Key(&'a str),
    Index(usize),
}

/// The answer's values in walk order, each measured once, so a cut can be tried by reading only what it
/// shows.
struct Tree<'a> {
    nodes: Vec<Node<'a>>,
    /// Of each list, the length of its rows up to each one, it included.
    row_ends: Vec<usize>,
}

impl<'a> Tree<'a> {
    fn new(root: &'a Value) -> Tree<'a> {
        let mut tree = Tree {
            nodes: Vec::new(),
            row_ends: Vec::new(),
        };
        tree.add(root, 0, At::Root, Place::Outside);
        tree
    }

    fn add(&mut self, value: &'a Value, parent: usize, at: At<'a>, place: Place) {
        let id = self.nodes.len();
        let listed = match place {
            _ if !has_rows(value) => Listed::No,
            Place::Outside => Listed::Sure,
            Place::UnderPossible => Listed::Possible,
            Place::InList | Place::InPossibleList => Listed::No,
        };
        self.nodes.push(Node {
            value,
            parent,
            at,
            end: id + 1,
            length: 0,
            sure_least: 0,
            rows: self.row_ends.len(),
            listed,
        });
        let (mut length, mut sure_least) = (2, 2);
        match value {
            Value::Array(items) => {
                let rows = self.row_ends.len();
                self.row_ends.resize(rows + items.len(), 0);
                let in_row = match place {
                    Place::Outside | Place::InList => Place::InList,
                    Place::UnderPossible | Place::InPossibleList => Place::InPossibleList,
                };
                let mut end = 0;
                for (index, item) in items.iter().enumerate() {
                    let child = self.nodes.len();
                    self.add(item, id, At::Index(index), in_row);
                    end += self.nodes[child].length + 1;
                    self.row_ends[rows + index] = end;
                    sure_least += self.nodes[child].sure_least + usize::from(index > 0);
                }
                length += end.saturating_sub(1);
                if listed == Listed::Possible {
                    sure_least = 2;
                }
            }
            Value::Object(object) => {
                for (index, (key, item)) in object.iter().enumerate() {
                    let child = self.nodes.len();
                    let under = match place {
                        Place::Outside | Place::InList if key.starts_with(POSSIBLE) => {
                            Place::UnderPossible
                        }
                        _ => place,
                    };
                    self.add(item, id, At::Key(key), under);
                    let before = key_length(key, index);
                    length += before + self.nodes[child].length;
                    sure_least += before + self.nodes[child].sure_least;
                }
            }
            _ => {
                length = stringify_len(value);
                sure_least = self.least_of_scalar(id, length);
            }
        }
        let end = self.nodes.len();
        let node = &mut self.nodes[id];
        (node.end, node.length, node.sure_least) = (end, length, sure_least);
    }

    /// The least length of a number or text, which the render may write anew when it is a count, an
    /// offset or the note.
    fn least_of_scalar(&self, id: usize, length: usize) -> usize {
        let node = &self.nodes[id];
        let rewritten = node.parent == 0
            && matches!(
                node.at,
                At::Key(NEXT_OFFSET_FIELD | MORE_FIELD | ANSWER_CUT_FIELD)
            );
        match node.value {
            _ if rewritten => 0,
            Value::Number(_) => 1,
            _ => length,
        }
    }

    /// The lists in the first row of `list` that are in no other list of that row, the possible ones left out.
    fn first_row_lists(&self, list: usize) -> Vec<usize> {
        let row = list + 1;
        let (mut id, mut found) = (row, Vec::new());
        while id < self.nodes[row].end {
            let node = &self.nodes[id];
            let is_list = has_rows(node.value);
            if is_list && node.listed != Listed::Possible {
                found.push(id);
            }
            id = if is_list { node.end } else { id + 1 };
        }
        found
    }

    fn row_ends(&self, list: usize) -> &[usize] {
        let node = &self.nodes[list];
        let rows = node.value.as_array().map_or(0, Vec::len);
        &self.row_ends[node.rows..node.rows + rows]
    }

    /// The rows of a list or the members of an object, in order.
    fn children(&self, id: usize) -> impl Iterator<Item = usize> + '_ {
        let end = self.nodes[id].end;
        let first = Some(id + 1).filter(|first| *first < end);
        std::iter::successors(first, move |child| {
            Some(self.nodes[*child].end).filter(|next| *next < end)
        })
    }

    /// How much shorter `list` is in a cut with its first row alone.
    fn past_first_row(&self, list: usize) -> usize {
        self.nodes[list].sure_least - 2 - self.nodes[list + 1].sure_least
    }

    fn path(&self, mut id: usize) -> Vec<Step> {
        let mut path = Vec::new();
        loop {
            match self.nodes[id].at {
                At::Root => break,
                At::Key(key) => path.push(Step::Key(key.to_string())),
                At::Index(index) => path.push(Step::Index(index)),
            }
            id = self.nodes[id].parent;
        }
        path.reverse();
        path
    }

    /// True when `id` is in a sure list, or is one.
    fn in_sure_list(&self, mut id: usize) -> bool {
        while id > 0 && self.nodes[id].listed != Listed::Sure {
            id = self.nodes[id].parent;
        }
        self.nodes[id].listed == Listed::Sure
    }

    fn listed(&self, listed: Listed) -> Vec<usize> {
        let ids = 0..self.nodes.len();
        ids.filter(|id| self.nodes[*id].listed == listed).collect()
    }
}

fn has_rows(value: &Value) -> bool {
    value.as_array().is_some_and(|items| !items.is_empty())
}

/// The length of `key` as the member at `index` of an object, its colon and the comma before it included.
fn key_length(key: &str, index: usize) -> usize {
    stringify_len(&Value::String(key.to_string())) + 1 + usize::from(index > 0)
}

/// `cuts`, the cut of each value by its node, with `cut` for each of `lists`.
fn with_cut(mut cuts: Vec<Cut>, lists: &[usize], cut: Cut) -> Vec<Cut> {
    for list in lists {
        cuts[*list] = cut;
    }
    cuts
}

/// A text a cut may shorten: its node, its code units and the ends of its lines.
struct Text {
    node: usize,
    units: Vec<u16>,
    breaks: Vec<usize>,
}

impl Text {
    fn new(node: usize, text: &str) -> Text {
        let units: Vec<u16> = text.encode_utf16().collect();
        let breaks = line_breaks(&units);
        Text {
            node,
            units,
            breaks,
        }
    }
}

/// The texts a cut shortens to `end` code units.
#[derive(Clone, Copy)]
enum Texts<'t> {
    None,
    One(&'t Text, usize),
    /// Those of the first `count` places in `places` that are longer than `end`.
    Longest {
        places: &'t HashMap<usize, (usize, usize)>,
        count: usize,
        end: usize,
    },
}

impl Texts<'_> {
    /// Where the text at `node` is cut, when it is.
    fn end_of(&self, node: usize) -> Option<usize> {
        match self {
            Texts::None => None,
            Texts::One(text, end) => (text.node == node).then_some(*end),
            Texts::Longest { places, count, end } => places
                .get(&node)
                .is_some_and(|(place, length)| place < count && length > end)
                .then_some(*end),
        }
    }
}

/// What a cut keeps: the first rows of each list, and the first code units of each text.
#[derive(Clone, Copy)]
struct Kept<'t> {
    cuts: &'t [Cut],
    /// The length the lists of `Cut::ToLength` are cut to, and the fewest rows each keeps if it has as many.
    length: usize,
    least: usize,
    texts: Texts<'t>,
}

impl Kept<'_> {
    /// How many rows the list at `list` keeps; None when the cut leaves it alone.
    fn rows(&self, tree: &Tree, list: usize) -> Option<usize> {
        match self.cuts[list] {
            Cut::Whole => None,
            Cut::FirstRow => Some(1),
            Cut::Emptied => Some(0),
            Cut::ToLength => {
                let ends = tree.row_ends(list);
                let rows = ends.partition_point(|end| *end <= self.length);
                Some(rows.max(self.least)).filter(|rows| *rows < ends.len())
            }
        }
    }
}

/// What a cut shows of the answer, before its counts are corrected and its note is added.
#[derive(Default)]
struct Shown {
    /// The least length the answer can have with what is shown so far.
    least: usize,
    /// The lists shown that the cut names, each with the rows it keeps.
    lists: Vec<(usize, usize)>,
    /// The texts shown cut, each with where.
    texts: Vec<(usize, usize)>,
}

/// The rows a cut left out of one list, or of the same list of several rows.
struct LeftOut {
    name: String,
    lists: usize,
    dropped: usize,
    items: usize,
}

impl LeftOut {
    fn text(&self) -> String {
        let LeftOut {
            name,
            lists,
            dropped,
            items,
        } = self;
        let last = if *lists == 1 { "the last " } else { "" };
        format!("{last}{dropped} of {items} items of {name}")
    }
}

/// `path` with every index left open, to name the same field of several rows once.
fn open_name(path: &[Step]) -> String {
    let open: Vec<String> = path
        .iter()
        .map(|step| match step {
            Step::Index(_) => "[]".to_string(),
            Step::Key(key) => format!(".{key}"),
        })
        .collect();
    format!("\"{}\"", open.concat().trim_start_matches('.'))
}

fn joined(parts: &[String]) -> String {
    match parts {
        [] => String::new(),
        [one] => one.clone(),
        [first @ .., last] => format!("{} and {last}", first.join(", ")),
    }
}

/// A JSON answer over the cap, with what its cut needs to know of the call.
struct Answer<'a> {
    tree: Tree<'a>,
    how_to_rest: &'a str,
    /// The offset the page was asked at, when the tool pages.
    page_offset: Option<f64>,
    takes_limit: bool,
    cap: usize,
}

impl Answer<'_> {
    /// The answer cut to fit; None when no cut of its lists and texts fits. A cut is tried by reading no more
    /// than the cap of what it shows, so the time follows the answer's size, not that times the tries.
    fn cut(&self) -> Option<String> {
        let sure = self.tree.listed(Listed::Sure);
        let possible = self.tree.listed(Listed::Possible);
        let whole = vec![Cut::Whole; self.tree.nodes.len()];
        let possible_cut = with_cut(whole.clone(), &possible, Cut::ToLength);
        if let Some(cut) = [1, 0]
            .into_iter()
            .find_map(|least| self.shorten(&possible_cut, &possible, least))
        {
            return Some(cut);
        }
        let sure_cut = with_cut(
            with_cut(whole.clone(), &possible, Cut::Emptied),
            &sure,
            Cut::ToLength,
        );
        let first_rows = match self.cut_sure(sure_cut.clone(), &sure) {
            Ok(cut) => return Some(cut),
            Err(first_rows) => first_rows,
        };
        self.cut_text_outside_lists(&whole)
            .or_else(|| self.cut_texts(&first_rows))
            .or_else(|| self.shorten(&sure_cut, &sure, 0))
    }

    /// Cuts each of `lists`, those `cuts` cuts to a length, to the greatest at which the answer fits, the same
    /// for all, so a short list stays whole, and to `least` rows or more; None when even that many of each
    /// do not fit.
    fn shorten(&self, cuts: &[Cut], lists: &[usize], least: usize) -> Option<String> {
        let ends = lists
            .iter()
            .filter_map(|list| self.tree.row_ends(*list).last());
        let longest = ends.max().map_or(0, |end| *end as i64);
        largest_cut(longest, |length| {
            self.render(&Kept {
                cuts,
                length: length as usize,
                least,
                texts: Texts::None,
            })
        })
    }

    /// Cuts the sure lists, each to one row or more. While that does not fit, the list with the largest
    /// first row keeps that row alone, and the row's own lists are cut in its place. The error is the
    /// smallest cut reached so: each list at its first row, and so on down.
    fn cut_sure(&self, mut cuts: Vec<Cut>, sure: &[usize]) -> Result<String, Vec<Cut>> {
        let tree = &self.tree;
        let mut lists = sure.to_vec();
        // The largest first row, the last such list on a tie.
        let mut largest: BinaryHeap<(usize, usize)> = BinaryHeap::new();
        let mut added = 0;
        // The least length of the answer with each list at its first row.
        let mut least = tree.nodes[0].sure_least;
        loop {
            for (place, list) in lists.iter().enumerate().skip(added) {
                largest.push((tree.row_ends(*list)[0], place));
                least -= tree.past_first_row(*list);
            }
            added = lists.len();
            if least <= self.cap {
                let mut to_length = lists.clone();
                to_length.retain(|list| cuts[*list] == Cut::ToLength);
                if let Some(cut) = self.shorten(&cuts, &to_length, 1) {
                    return Ok(cut);
                }
            }
            let next = std::iter::from_fn(|| largest.pop())
                .map(|(_, place)| (lists[place], tree.first_row_lists(lists[place])))
                .find(|(_, inner)| !inner.is_empty());
            let Some((row, inner)) = next else {
                return Err(cuts);
            };
            cuts[row] = Cut::FirstRow;
            for list in &inner {
                cuts[*list] = Cut::ToLength;
            }
            lists.extend(inner);
        }
    }

    /// Cuts the longest text when no list holds it, the lists left whole.
    fn cut_text_outside_lists(&self, whole: &[Cut]) -> Option<String> {
        let mut longest: Option<(usize, &str, usize)> = None;
        for (id, node) in self.tree.nodes.iter().enumerate() {
            let Value::String(text) = node.value else {
                continue;
            };
            let length = utf16_len(text);
            // The first on a tie.
            if longest.is_none_or(|(_, _, best)| length > best) {
                longest = Some((id, text, length));
            }
        }
        let (id, text, _) = longest?;
        (!self.tree.in_sure_list(id)).then(|| self.cut_text(whole, id, text))?
    }

    /// Cuts the longest text `first_rows` keeps; when that is not enough, as few of the longest as it
    /// takes, to the same length.
    fn cut_texts(&self, first_rows: &[Cut]) -> Option<String> {
        let kept = |texts| Kept {
            cuts: first_rows,
            length: 0,
            least: 1,
            texts,
        };
        let mut texts = Vec::new();
        self.texts_in(&kept(Texts::None), 0, &mut texts);
        texts.sort_by_key(|(_, _, length)| std::cmp::Reverse(*length));
        let (id, text, longest) = *texts.first()?;
        if let Some(cut) = self.cut_text(first_rows, id, text) {
            return Some(cut);
        }
        let places: HashMap<usize, (usize, usize)> = texts
            .iter()
            .enumerate()
            .map(|(place, (id, _, length))| (*id, (place, *length)))
            .collect();
        let with = |count: usize, end: usize| {
            self.render(&kept(Texts::Longest {
                places: &places,
                count,
                end,
            }))
        };
        with(texts.len(), 0)?;
        let too_few = largest_fitting(texts.len() as i64 - 1, |count| {
            with(count as usize, 0).is_none()
        });
        let count = (too_few + 1) as usize;
        largest_cut(longest as i64, |end| with(count, end as usize))
    }

    /// The texts that hold anything in what `kept` keeps of the value at `id`, each with its length.
    fn texts_in<'s>(&'s self, kept: &Kept, id: usize, texts: &mut Vec<(usize, &'s str, usize)>) {
        let node = &self.tree.nodes[id];
        if let Value::String(text) = node.value {
            if !text.is_empty() {
                texts.push((id, text, utf16_len(text)));
            }
            return;
        }
        let rows = kept.rows(&self.tree, id).unwrap_or(usize::MAX);
        for child in self.tree.children(id).take(rows) {
            self.texts_in(kept, child, texts);
        }
    }

    /// Cuts the text at `id` at a line boundary until the answer fits; None when no cut of it does.
    fn cut_text(&self, cuts: &[Cut], id: usize, text: &str) -> Option<String> {
        let text = Text::new(id, text);
        let with = |end: usize| {
            self.render(&Kept {
                cuts,
                length: 0,
                least: 1,
                texts: Texts::One(&text, end),
            })
        };
        let end = cut_point(&text.units, &text.breaks, |end| with(end).is_some())?;
        with(end)
    }

    /// What `kept` shows of the value at `id`, its lists and texts noted in `shown`; None as soon as what is
    /// shown is sure to pass the cap.
    fn show(&self, kept: &Kept, id: usize, shown: &mut Shown) -> Option<Value> {
        let node = &self.tree.nodes[id];
        let mut add = |length: usize| {
            shown.least += length;
            (shown.least <= self.cap).then_some(())
        };
        match node.value {
            Value::Array(items) => {
                add(2)?;
                let rows = kept.rows(&self.tree, id);
                if let Some(rows) = rows {
                    shown.lists.push((id, rows));
                }
                let mut array = Vec::new();
                let rows = rows.unwrap_or(items.len());
                for (index, child) in self.tree.children(id).take(rows).enumerate() {
                    shown.least += usize::from(index > 0);
                    array.push(self.show(kept, child, shown)?);
                }
                Some(Value::Array(array))
            }
            Value::Object(object) => {
                add(2)?;
                let mut members = Map::new();
                for (index, (key, child)) in object.keys().zip(self.tree.children(id)).enumerate() {
                    shown.least += key_length(key, index);
                    members.insert(key.clone(), self.show(kept, child, shown)?);
                }
                Some(Value::Object(members))
            }
            Value::String(text) => match kept.texts.end_of(id) {
                Some(end) => {
                    let length = text.len().min(end);
                    // A code unit takes up to three bytes, and half of a pair is left out.
                    add(length.div_ceil(3).saturating_sub(1))?;
                    shown.texts.push((id, end));
                    let units: Vec<u16> = text.encode_utf16().take(end).collect();
                    let end = safe_end(&units, end.min(units.len()));
                    Some(Value::String(prefix(&units, end)))
                }
                None => {
                    add(node.sure_least)?;
                    Some(node.value.clone())
                }
            },
            other => {
                add(node.sure_least)?;
                Some(other.clone())
            }
        }
    }

    /// The answer with what `kept` keeps, its counts corrected and the note added: a field of an object
    /// answer, else a trailing line. None when it passes the cap.
    fn render(&self, kept: &Kept) -> Option<String> {
        let mut found = Shown::default();
        let mut shown = self.show(kept, 0, &mut found)?;
        let root = self.tree.nodes[0].value;
        let mut lists: Vec<(Vec<Step>, usize, usize)> = found
            .lists
            .iter()
            .map(|(id, rows)| (self.tree.path(*id), *rows, self.tree.row_ends(*id).len()))
            .collect();
        lists.sort_by_cached_key(|(path, _, _)| field_name(path));
        let mut pages: Vec<(&Vec<Step>, usize)> = Vec::new();
        let mut left_out: BTreeMap<String, LeftOut> = BTreeMap::new();
        let mut in_rows = false;
        for (path, rows, items) in &lists {
            let is_page = path.len() < 2 && (path.is_empty() || root.is_object());
            if is_page {
                pages.push((path, *rows));
            }
            let dropped = items - rows;
            if dropped == 0 {
                continue;
            }
            in_rows |= path.iter().any(|step| matches!(step, Step::Index(_)));
            self.count_dropped(&mut shown, path, dropped);
            let same = left_out.entry(open_name(path)).or_insert_with(|| LeftOut {
                name: field_name(path),
                lists: 0,
                dropped: 0,
                items: 0,
            });
            same.lists += 1;
            same.dropped += dropped;
            same.items += items;
            if same.lists == 2 {
                same.name = open_name(path);
            }
        }
        let texts: Vec<(Vec<Step>, usize)> = found
            .texts
            .iter()
            .map(|(id, end)| (self.tree.path(*id), *end))
            .collect();
        let next = self.next_offset(&texts, &pages);
        let left_out: Vec<LeftOut> = left_out.into_values().collect();
        let note = self.note(kept, &texts, &left_out, &pages, next, in_rows);
        if let (Value::Object(page), Some(next)) = (&mut shown, next) {
            page.insert(NEXT_OFFSET_FIELD.to_string(), number_value(next));
            correct_more(page, next);
        }
        let text = match shown {
            Value::Object(mut object) => {
                object.insert(ANSWER_CUT_FIELD.to_string(), Value::String(note));
                stringify(&Value::Object(object))
            }
            other => format!("{}\n{note}", stringify(&other)),
        };
        (utf16_len(&text) <= self.cap).then_some(text)
    }

    /// Adds the `dropped` last rows of the list at `path` to the count its object has of the rest; a
    /// top-level list whose count is left out while it is 0 gets it.
    fn count_dropped(&self, shown: &mut Value, path: &[Step], dropped: usize) {
        let Some((Step::Key(list), above)) = path.split_last() else {
            return;
        };
        let Some(Value::Object(parent)) = at_path_mut(shown, above) else {
            return;
        };
        if let Some(count) = count_of(parent, list) {
            let before = count.as_f64().unwrap_or(0.0);
            *count = number_value(before + dropped as f64);
        } else if let Some((_, field)) = LIST_MORE_FIELDS
            .iter()
            .find(|(name, _)| above.is_empty() && name == list)
        {
            parent.insert((*field).to_string(), number_value(dropped as f64));
        }
    }

    /// Where the next page starts, so that it misses no row this one leaves out of a list it shows: after
    /// the fewest rows kept. A first row that is shown cut, or that no cut makes fit, is moved past, so a
    /// pager never asks for the same page again. None when no page list is cut, or only possible ones and
    /// to nothing.
    fn next_offset(
        &self,
        texts: &[(Vec<Step>, usize)],
        pages: &[(&Vec<Step>, usize)],
    ) -> Option<f64> {
        let offset = self.page_offset?;
        let shown = pages.iter().map(|(_, rows)| *rows).filter(|rows| *rows > 0);
        let row_cut = texts.iter().any(|(path, _)| {
            matches!(
                path.as_slice(),
                [Step::Index(0), ..] | [Step::Key(_), Step::Index(0), ..]
            )
        });
        let skipped = pages
            .iter()
            .any(|(path, rows)| *rows == 0 && !is_possible(path));
        let past = shown.chain((row_cut || skipped).then_some(1)).min()?;
        Some(offset + past as f64)
    }

    fn note(
        &self,
        kept: &Kept,
        texts: &[(Vec<Step>, usize)],
        left_out: &[LeftOut],
        pages: &[(&Vec<Step>, usize)],
        next: Option<f64>,
        in_rows: bool,
    ) -> String {
        let rows: Vec<String> = left_out.iter().map(LeftOut::text).collect();
        let mut said = Vec::new();
        if !rows.is_empty() {
            said.push(format!("left out {}", joined(&rows)));
        }
        if let [(path, end)] = texts {
            let long;
            let text = match kept.texts {
                Texts::One(text, _) => text,
                _ => {
                    let text = at_path(self.tree.nodes[0].value, path).and_then(Value::as_str);
                    long = Text::new(0, text.unwrap_or_default());
                    &long
                }
            };
            let Text { units, breaks, .. } = text;
            let end = safe_end(units, (*end).min(units.len()));
            let whole = units.len();
            let name = field_name(path);
            let lost = match next {
                Some(_) => format!("{} characters", whole - end),
                None => format!(
                    "{} of {} lines",
                    lines_left(units, breaks, end),
                    line_count(units, breaks, units.len())
                ),
            };
            said.push(format!(
                "cut {name} after {end} of {whole} characters, leaving out {lost}"
            ));
        } else if let Some((_, end)) = texts.first() {
            let names: HashSet<String> = texts.iter().map(|(path, _)| open_name(path)).collect();
            let mut names: Vec<String> = names.into_iter().collect();
            names.sort();
            said.push(format!(
                "cut {} texts after {end} characters, in {}",
                texts.len(),
                joined(&names)
            ));
        }
        let emptied: Vec<String> = pages
            .iter()
            .filter(|(path, rows)| *rows == 0 && is_possible(path))
            .map(|(path, _)| field_name(path))
            .collect();
        let skipped = pages
            .iter()
            .any(|(path, rows)| *rows == 0 && !is_possible(path));
        let mut rest = match (next, self.page_offset) {
            (Some(next), Some(offset)) if skipped => {
                said.push(format!(
                    "the item at offset {} alone passes the cap",
                    number_text(offset)
                ));
                format!(
                    "Read that item by narrowing the query or by reading it with its own tool; ask again with offset {} to read the next items.",
                    number_text(next)
                )
            }
            (Some(next), _) if in_rows || !texts.is_empty() => format!(
                "Read the cut {} by narrowing the query or by reading that item on its own; ask again with offset {} to read the next items.",
                if in_rows { "item" } else { "text" },
                number_text(next)
            ),
            (Some(next), _) => format!(
                "Ask again with offset {} to read the rest, or narrow the query.",
                number_text(next)
            ),
            (None, _) => self.how_to_rest.to_string(),
        };
        if !emptied.is_empty() && self.page_offset.is_some() && self.takes_limit {
            let lower = format!(
                "The rows of {} on this page need a lower limit.",
                joined(&emptied)
            );
            rest = match next {
                Some(_) => format!("{rest} {lower}"),
                None => lower,
            };
        }
        let said = match said.as_slice() {
            // Of a page answered empty, why comes after what.
            [first, why] if skipped => format!("{first}: {why}"),
            other => other.join(", and "),
        };
        format!("{} {said}. {rest}", header(self.cap))
    }
}

fn is_possible(path: &[Step]) -> bool {
    path.iter()
        .any(|step| matches!(step, Step::Key(key) if key.starts_with(POSSIBLE)))
}

fn at_path<'a>(value: &'a Value, path: &[Step]) -> Option<&'a Value> {
    path.iter().try_fold(value, |at, step| match step {
        Step::Key(key) => at.get(key.as_str()),
        Step::Index(index) => at.get(*index),
    })
}

fn at_path_mut<'a>(value: &'a mut Value, path: &[Step]) -> Option<&'a mut Value> {
    path.iter().try_fold(value, |at, step| match step {
        Step::Key(key) => at.get_mut(key.as_str()),
        Step::Index(index) => at.get_mut(*index),
    })
}

/// The answer to an object no cut of which fits: its note alone, itself cut when even that does not.
fn note_alone(how_to_rest: &str, cap: usize) -> String {
    let note = format!("{} no part of it fits. {how_to_rest}", header(cap));
    let units: Vec<u16> = note.encode_utf16().collect();
    let answer = |end: usize| {
        let mut object = Map::new();
        object.insert(
            ANSWER_CUT_FIELD.to_string(),
            Value::String(prefix(&units, end)),
        );
        stringify(&Value::Object(object))
    };
    let end = largest_fitting(units.len() as i64, |end| {
        utf16_len(&answer(end as usize)) <= cap
    });
    answer(end.max(0) as usize)
}

/// How many lines the cut at `end` leaves out: a line cut part way counts as left out.
fn lines_left(units: &[u16], breaks: &[usize], end: usize) -> usize {
    let partial = usize::from(end > 0 && units[end - 1] != u16::from(b'\n'));
    line_count(units, breaks, units.len()) - line_count(units, breaks, end) + partial
}

/// A plain-text answer cut at a line boundary, with the note as its last line.
fn cut_plain_text(text: &str, how_to_rest: &str, cap: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    let breaks = line_breaks(&units);
    let attempt = |end: usize| -> String {
        let kept = prefix(&units, end);
        let note = format!(
            "{} left out the last {} of {} lines ({} characters). {how_to_rest}",
            header(cap),
            lines_left(&units, &breaks, end),
            line_count(&units, &breaks, units.len()),
            units.len() - end
        );
        if kept.ends_with('\n') || kept.is_empty() {
            format!("{kept}{note}")
        } else {
            format!("{kept}\n{note}")
        }
    };
    let end = cut_point(&units, &breaks, |end| {
        end <= cap && utf16_len(&attempt(end)) <= cap
    })
    .unwrap_or(0);
    attempt(end)
}

/// `text.slice(0, end)`; `end` is never inside a surrogate pair, as cut_point picks it.
fn prefix(units: &[u16], end: usize) -> String {
    String::from_utf16_lossy(&units[..end])
}

/// Where each line of `units` ends, its line break included.
fn line_breaks(units: &[u16]) -> Vec<usize> {
    let newline = u16::from(b'\n');
    let breaks = units.iter().enumerate().filter(|(_, u)| **u == newline);
    breaks.map(|(index, _)| index + 1).collect()
}

/// How many lines the first `end` of `units` hold, the last one whole or not.
fn line_count(units: &[u16], breaks: &[usize], end: usize) -> usize {
    let whole = breaks.partition_point(|at| *at <= end);
    whole + usize::from(end > 0 && units[end - 1] != u16::from(b'\n'))
}

/// The longest prefix length of the text that fits: just after a line break when one fits, else at
/// a character (never inside a surrogate pair) when even the first line does not; None when nothing fits.
fn cut_point(units: &[u16], breaks: &[usize], fits: impl Fn(usize) -> bool) -> Option<usize> {
    let at_line = largest_fitting(breaks.len() as i64 - 1, |count| {
        fits(breaks[count as usize])
    });
    if at_line >= 0 {
        return Some(breaks[at_line as usize]);
    }
    let at_character = largest_fitting(units.len() as i64, |end| {
        fits(safe_end(units, end as usize))
    });
    (at_character >= 0).then(|| safe_end(units, at_character as usize))
}

fn safe_end(units: &[u16], end: usize) -> usize {
    if end > 0 && (0xd800..=0xdbff).contains(&units[end - 1]) {
        end - 1
    } else {
        end
    }
}

#[cfg(test)]
mod tests {
    use super::{cap_answer, grouped, replace_leading_count, replace_offsets};
    use serde_json::{Map, Value, json};

    #[test]
    fn an_answer_at_the_cap_is_unchanged() {
        assert_eq!(cap_answer("abc", &[], 3, None), "abc");
    }

    #[test]
    fn the_cap_is_written_with_grouped_digits() {
        assert_eq!(grouped(20_000), "20,000");
        assert_eq!(grouped(1_234_567), "1,234,567");
        assert_eq!(grouped(999), "999");
    }

    #[test]
    fn the_more_text_names_the_new_count_and_offset() {
        assert_eq!(
            replace_leading_count("12 more; pass offset 3", "7"),
            "7 more; pass offset 3"
        );
        assert_eq!(replace_leading_count("12 mores", "7"), "12 mores");
        assert_eq!(
            replace_offsets("pass offset 3, not xoffset 4 or offset x", "9"),
            "pass offset 9, not xoffset 4 or offset x"
        );
        assert_eq!(
            replace_offsets("offset 1 offset 22", "5"),
            "offset 5 offset 5"
        );
    }

    #[test]
    fn a_count_of_the_items_left_grows_by_those_a_cut_drops() {
        let fields = ["offset".to_string()];
        for (list, count, other) in [
            ("rows", "more", "testMore"),
            ("callers", "more", "testMore"),
            ("tests", "testMore", "more"),
            ("possibleCallers", "possibleMore", "more"),
            ("possibleTests", "possibleTestMore", "more"),
        ] {
            let items: Vec<String> = (0..40).map(|n| format!("item number {n}")).collect();
            let text = json!({ list: items, count: 7, other: 3 }).to_string();
            let cut: Value =
                serde_json::from_str(&cap_answer(&text, &fields, 500, Some(10.0))).unwrap();
            let shown = cut[list].as_array().unwrap().len();
            assert!(shown < 40, "{list}");
            assert_eq!(cut[count].as_f64(), Some((40 - shown + 7) as f64), "{list}");
            assert_eq!(cut[other].as_f64(), Some(3.0), "{list}");
            assert_eq!(cut["nextOffset"].as_f64(), Some((10 + shown) as f64));
        }
        // A first item that alone passes the cap is shown cut: only the others follow.
        let text = json!({ "rows": ["x".repeat(900), "b", "c"], "more": 2 }).to_string();
        let cut: Value = serde_json::from_str(&cap_answer(&text, &fields, 500, None)).unwrap();
        assert_eq!(cut["more"].as_f64(), Some(4.0));
    }

    /// `count` rows, each about 100 characters long.
    fn rows(name: &str, count: usize) -> Vec<Value> {
        (0..count)
            .map(|n| json!({ "test": format!("{name} {n} {}", "x".repeat(80)) }))
            .collect()
    }

    fn cut(answer: &Value, fields: &[&str], cap: usize) -> Value {
        let fields: Vec<String> = fields.iter().map(|f| (*f).to_string()).collect();
        let text = cap_answer(&answer.to_string(), &fields, cap, None);
        assert!(text.len() <= cap, "{} characters", text.len());
        serde_json::from_str(&text).unwrap_or_else(|e| panic!("{e}: {text}"))
    }

    #[test]
    fn possible_rows_go_before_sure_ones_and_both_are_counted() {
        for (count, shown) in [(130, true), (280, false)] {
            let answer =
                json!({ "tests": rows("sure", count), "possibleTests": rows("maybe", count) });
            let cut = cut(&answer, &["limit"], 20_000);
            let tests = cut["tests"].as_array().unwrap().len();
            let possible = cut["possibleTests"].as_array().unwrap().len();
            assert_eq!(tests == count, shown);
            assert_eq!(possible > 0, shown);
            assert_eq!(cut["possibleTestMore"], json!(count - possible));
            assert_eq!(cut.get("testMore").is_some(), !shown);
            let note = cut["answer_cut"].as_str().unwrap();
            assert!(note.contains("\"possibleTests\""), "{note}");
            assert_eq!(note.contains("\"tests\""), !shown, "{note}");
        }
    }

    #[test]
    fn an_answer_of_many_lists_is_cut_in_as_many_as_it_takes() {
        let mut answer = json!({});
        for n in 0..12 {
            answer[format!("list{n}")] = json!(rows("row", 60));
        }
        let cut = cut(&answer, &[], 20_000);
        for n in 0..12 {
            assert!(
                !cut[format!("list{n}")].as_array().unwrap().is_empty(),
                "{n}"
            );
        }
    }

    #[test]
    fn a_row_too_large_alone_keeps_its_place_with_its_own_lists_cut() {
        let card = json!({
            "symbol": "total", "callers": rows("sure", 200), "possibleCallers": rows("maybe", 50),
            "importers": rows("importer", 3), "more": { "callers": 5, "possibleCallers": 0 },
        });
        let cut = cut(&json!({ "cards": [card], "more": 0 }), &["name"], 20_000);
        let card = &cut["cards"][0];
        let callers = card["callers"].as_array().unwrap().len();
        assert!(callers > 100, "{callers}");
        assert_eq!(card["more"]["callers"], json!(205 - callers));
        assert_eq!(card["possibleCallers"], json!([]));
        assert_eq!(card["more"]["possibleCallers"], json!(50));
        assert_eq!(card["importers"].as_array().unwrap().len(), 3);
        assert_eq!(cut["more"], json!(0));
    }

    #[test]
    fn possible_lists_of_many_rows_are_named_once() {
        let row = json!({ "callers": rows("sure", 1), "possibleCallers": { "total": 30, "items": rows("maybe", 30) } });
        let cut = cut(
            &json!({ "changed": { "total": 40, "items": vec![row; 40] } }),
            &[],
            20_000,
        );
        assert_eq!(cut["changed"]["items"].as_array().unwrap().len(), 40);
        let note = cut["answer_cut"].as_str().unwrap();
        assert_eq!(note.matches("possibleCallers").count(), 1, "{note}");
        assert!(
            note.contains(" of 1200 items of \"changed.items[].possibleCallers.items\""),
            "{note}"
        );
    }

    #[test]
    fn a_page_goes_on_from_the_shortest_list_it_shows() {
        let answer = json!({
            "callers": rows("caller", 200), "more": 0, "tests": rows("test", 150), "testMore": 0,
            "possibleCallers": rows("maybe", 100), "possibleMore": 0, "offset": 0,
        });
        let cut = cut(&answer, &["limit", "offset"], 20_000);
        let callers = cut["callers"].as_array().unwrap().len();
        let tests = cut["tests"].as_array().unwrap().len();
        assert_eq!(cut["nextOffset"], json!(callers.min(tests)));
        assert_eq!(cut["more"], json!(200 - callers));
        assert_eq!(cut["possibleMore"], json!(100));
        let note = cut["answer_cut"].as_str().unwrap();
        assert!(
            note.ends_with("The rows of \"possibleCallers\" on this page need a lower limit."),
            "{note}"
        );
    }

    #[test]
    fn many_long_texts_and_a_cap_no_row_fits_still_give_json() {
        let texts: Vec<Value> = (0..3)
            .map(|_| json!({ "a": "x".repeat(900), "b": "y\n".repeat(400) }))
            .collect();
        let both = json!({ "a": "x".repeat(900), "b": "y\n".repeat(400) });
        for answer in [
            json!({ "rows": texts }),
            both,
            json!({ "numbers": (0..400).map(f64::from).collect::<Vec<_>>() }),
        ] {
            for cap in [700, 400, 120] {
                for fields in [&["offset", "limit"][..], &[]] {
                    assert!(cut(&answer, fields, cap)["answer_cut"].is_string());
                }
            }
        }
    }

    #[test]
    fn plain_text_is_cut_at_a_line() {
        let text = format!("{}{}", "one\ntwo\nthree\n".repeat(4), "x".repeat(100));
        assert_eq!(
            cap_answer(&text, &[], 139, None),
            "one\ntwo\nthree\none\nAnswer cut to fit 139 characters: left out the last 9 of 13 lines (138 characters). Narrow the query to read the rest."
        );
    }

    /// A small random generator, so the answers it makes are the same on every run.
    struct Random {
        state: u64,
        /// How many more values the answer it makes may hold.
        left: usize,
    }

    impl Random {
        fn below(&mut self, count: u64) -> u64 {
            self.state ^= self.state << 13;
            self.state ^= self.state >> 7;
            self.state ^= self.state << 17;
            (self.state >> 11) % count
        }

        fn text(&mut self) -> Value {
            let part =
                ["word ", "a\nline\n", "\u{1f600}", "\"q\" ", "\u{e9}"][self.below(5) as usize];
            let most = [4, 12, 400][self.below(3) as usize];
            json!(part.repeat(self.below(most) as usize))
        }

        fn value(&mut self, depth: u64) -> Value {
            self.left = self.left.saturating_sub(1);
            let kinds = if depth == 0 || self.left == 0 { 3 } else { 9 };
            match self.below(kinds) {
                0 => self.text(),
                1 => json!(self.below(100_000) as f64 / 4.0),
                2 => json!(self.below(2) == 0),
                3..=5 => {
                    let most = [3, 9, 60][self.below(3) as usize];
                    let row = self.value(depth - 1);
                    let alike = self.below(2) == 0 && depth < 3;
                    let rows = 0..self.below(most);
                    rows.map(|_| {
                        if alike {
                            row.clone()
                        } else {
                            self.value(depth - 1)
                        }
                    })
                    .collect()
                }
                _ => self.object(depth),
            }
        }

        fn object(&mut self, depth: u64) -> Value {
            const NAMES: [&str; 14] = [
                "callers",
                "possibleCallers",
                "tests",
                "possibleTests",
                "items",
                "rows",
                "7",
                "possible",
                "name",
                "doc",
                "unreachable",
                "Callers",
                "importers",
                "text",
            ];
            const COUNTS: [&str; 6] = [
                "more",
                "possibleMore",
                "testMore",
                "moreItems",
                "nextOffset",
                "total",
            ];
            let mut object = Map::new();
            for _ in 0..self.below(7) {
                let name = NAMES[self.below(14) as usize].to_string();
                object.insert(name, self.value(depth - 1));
            }
            for _ in 0..self.below(3) {
                let count = match self.below(6) {
                    0 => json!({ "callers": 5, "items": 0, "possibleCallers": 1 }),
                    1 => json!("12 more; pass offset 3"),
                    2 => json!(true),
                    _ => json!(self.below(2000)),
                };
                object.insert(COUNTS[self.below(6) as usize].to_string(), count);
            }
            Value::Object(object)
        }
    }

    impl Random {
        /// A generated answer, with the most it may hold, the fields its tool narrows by and its offset.
        fn case(&mut self) -> (String, usize, Vec<String>, Option<f64>) {
            self.left = 1500;
            let answer = if self.below(4) == 0 {
                self.value(5)
            } else {
                self.object(5)
            };
            let cap = [150, 300, 700, 2000, 6000][self.below(5) as usize];
            let fields: &[&str] =
                [&["offset", "limit"][..], &["limit"], &["offset"], &[]][self.below(4) as usize];
            let fields = fields.iter().map(|f| (*f).to_string()).collect();
            let offset = (self.below(2) == 0).then_some(20.0);
            (answer.to_string(), cap, fields, offset)
        }
    }

    const SEED: u64 = 0x9e37_79b9_7f4a_7c15;

    /// FNV-1a over `text`, going on from `hash`.
    fn digest(hash: u64, text: &str) -> u64 {
        text.bytes().fold(hash, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        })
    }

    /// Large answers of the shapes a cut took longest on: cards with many long lists, a diff of many
    /// symbols, and one long list.
    fn large() -> [(&'static str, Value); 3] {
        let row = |n: usize| json!({ "name": format!("symbol{n}"), "path": format!("src/some/file{n}.ts"), "line": n });
        let list = |count: usize| (0..count).map(row).collect::<Vec<_>>();
        let mut card = json!({ "symbol": "total", "more": 0, "possibleCallers": list(150) });
        for n in 0..40 {
            card[format!("list{n}")] = json!(list(150));
        }
        let changed: Vec<Value> = (0..250)
            .map(|n| {
                json!({
                    "name": format!("f{n}"),
                    "callers": { "total": 20, "items": list(8) },
                    "possibleCallers": { "total": 30, "items": list(12) },
                    "tests": list(8),
                })
            })
            .collect();
        [
            ("cards", json!({ "cards": vec![card; 5], "more": 0 })),
            (
                "diff",
                json!({ "added": { "items": list(100) }, "changed": { "total": 1000, "items": changed } }),
            ),
            ("one list", json!({ "rows": list(5000), "more": 0 })),
        ]
    }

    /// The digests are those of the answers the cut gave that weighed the whole answer at each size it
    /// tried, which 60,000 such answers were compared with before it was removed.
    #[test]
    fn what_is_kept_of_generated_and_of_large_answers_is_what_it_was() {
        let mut random = Random {
            state: SEED,
            left: 0,
        };
        let mut hash = 0;
        for _ in 0..400 {
            let (text, cap, fields, offset) = random.case();
            hash = digest(hash, &cap_answer(&text, &fields, cap, offset));
        }
        assert_eq!(hash, 0x1725_0797_eb88_db86, "generated");
        for ((name, answer), kept) in large().into_iter().zip([
            0xec1f_dcda_8ccd_385f,
            0x2e3d_03fd_fec3_40c3,
            0x7733_bb15_aa5d_3ae4,
        ]) {
            let text = cap_answer(&answer.to_string(), &["name".to_string()], 20_000, None);
            assert_eq!(digest(0, &text), kept, "{name}");
        }
    }
}
