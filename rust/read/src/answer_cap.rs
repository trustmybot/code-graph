//! The cap on each tool's answer. An answer over the cap is cut at an item or line boundary, with a
//! note that says what was left out and how to get the rest. The rows of a list whose name starts
//! with `possible` go first, then those of the other lists, the large ones cut to the same length and the
//! short ones left whole; a row that alone passes the cap has its own lists cut, then its texts. A
//! JSON object is answered as one whatever it holds. Lengths count UTF-16 code units and
//! JSON text is `JSON.stringify`'s, so an answer is cut where a JavaScript reader would measure it.
use crate::js_json::{number_text, parse, stringify, stringify_len};
use crate::js_text::utf16_len;
use serde_json::{Map, Number, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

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
        root: &root,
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

/// Every value in the answer with its path, in the order the TypeScript's walk yields them.
fn walk<'a>(value: &'a Value, path: &mut Vec<Step>, found: &mut Vec<(Vec<Step>, &'a Value)>) {
    found.push((path.clone(), value));
    match value {
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                path.push(Step::Index(index));
                walk(item, path, found);
                path.pop();
            }
        }
        Value::Object(object) => {
            for (key, child) in object {
                path.push(Step::Key(key.clone()));
                walk(child, path, found);
                path.pop();
            }
        }
        _ => {}
    }
}

fn values_of(value: &Value) -> Vec<(Vec<Step>, &Value)> {
    let mut found = Vec::new();
    walk(value, &mut Vec::new(), &mut found);
    found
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

/// A list of the answer that holds rows.
#[derive(Clone)]
struct List<'a> {
    path: Vec<Step>,
    items: &'a [Value],
    /// The length of the rows up to each one, it included.
    ends: Vec<usize>,
}

impl<'a> List<'a> {
    fn new(path: &[Step], items: &'a [Value]) -> List<'a> {
        let mut length = 0;
        let ends = items.iter().map(|item| {
            length += stringify_len(item) + 1;
            length
        });
        List {
            path: path.to_vec(),
            items,
            ends: ends.collect(),
        }
    }

    /// How many of the first rows take up to `length` characters, `least` of them if there are as many.
    fn rows_in(&self, length: usize, least: usize) -> usize {
        let rows = self.ends.partition_point(|end| *end <= length);
        rows.max(least).min(self.items.len())
    }
}

/// The lists of `value` at `path`: into `sure`, those in no other list, and into `possible`, those
/// that hold possible rows, wherever they are.
fn lists_of<'a>(
    value: &'a Value,
    path: &mut Vec<Step>,
    in_list: bool,
    in_possible: bool,
    sure: &mut Vec<List<'a>>,
    possible: &mut Vec<List<'a>>,
) {
    match value {
        Value::Array(items) if !items.is_empty() => {
            let list = List::new(path, items);
            if in_possible {
                possible.push(list);
                return;
            }
            if !in_list {
                sure.push(list);
            }
            for (index, item) in items.iter().enumerate() {
                path.push(Step::Index(index));
                lists_of(item, path, true, false, sure, possible);
                path.pop();
            }
        }
        Value::Object(object) => {
            for (key, child) in object {
                path.push(Step::Key(key.clone()));
                let in_possible = in_possible || key.starts_with(POSSIBLE);
                lists_of(child, path, in_list, in_possible, sure, possible);
                path.pop();
            }
        }
        _ => {}
    }
}

/// The sure lists in the first row of `list`.
fn first_row_lists<'a>(list: &List<'a>) -> Vec<List<'a>> {
    let (mut path, mut sure) = (list.path.clone(), Vec::new());
    path.push(Step::Index(0));
    lists_of(
        &list.items[0],
        &mut path,
        false,
        false,
        &mut sure,
        &mut Vec::new(),
    );
    sure
}

/// What a cut keeps: the first rows of each list named, and the first code units of each text.
#[derive(Clone, Default)]
struct Kept {
    rows: HashMap<Vec<Step>, usize>,
    texts: HashMap<Vec<Step>, usize>,
}

impl Kept {
    /// This and, of each list, the rows `rows_in` gives.
    fn with(&self, lists: &[List], length: usize, least: usize) -> Kept {
        let mut kept = self.clone();
        for list in lists {
            let rows = list.rows_in(length, least);
            if rows < list.items.len() {
                kept.rows.insert(list.path.clone(), rows);
            }
        }
        kept
    }

    fn of(&self, value: &Value, path: &mut Vec<Step>) -> Value {
        match value {
            Value::Array(items) => {
                let rows = self.rows.get(path.as_slice()).copied();
                let shown = items.iter().take(rows.unwrap_or(items.len()));
                let mut kept = Vec::new();
                for (index, item) in shown.enumerate() {
                    path.push(Step::Index(index));
                    kept.push(self.of(item, path));
                    path.pop();
                }
                Value::Array(kept)
            }
            Value::Object(object) => {
                let mut kept = Map::new();
                for (key, child) in object {
                    path.push(Step::Key(key.clone()));
                    kept.insert(key.clone(), self.of(child, path));
                    path.pop();
                }
                Value::Object(kept)
            }
            Value::String(text) => match self.texts.get(path.as_slice()) {
                Some(end) => {
                    let units: Vec<u16> = text.encode_utf16().collect();
                    Value::String(prefix(&units, safe_end(&units, (*end).min(units.len()))))
                }
                None => value.clone(),
            },
            other => other.clone(),
        }
    }

    /// True when what is at `path` is in a row the cut keeps.
    fn shows(&self, path: &[Step]) -> bool {
        path.iter().enumerate().all(|(at, step)| match step {
            Step::Index(index) => self.rows.get(&path[..at]).is_none_or(|rows| index < rows),
            Step::Key(_) => true,
        })
    }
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
    root: &'a Value,
    how_to_rest: &'a str,
    /// The offset the page was asked at, when the tool pages.
    page_offset: Option<f64>,
    takes_limit: bool,
    cap: usize,
}

impl Answer<'_> {
    /// The answer cut to fit; None when no cut of its lists and texts fits.
    fn cut(&self) -> Option<String> {
        let (mut sure, mut possible) = (Vec::new(), Vec::new());
        lists_of(
            self.root,
            &mut Vec::new(),
            false,
            false,
            &mut sure,
            &mut possible,
        );
        let whole = Kept::default();
        if let Some(kept) = [1, 0]
            .into_iter()
            .find_map(|least| self.shorten(&whole, &possible, least))
        {
            return Some(self.render(&kept));
        }
        let sure_only = whole.with(&possible, 0, 0);
        let first_rows = match self.cut_sure(&sure_only, &sure) {
            Ok(kept) => return Some(self.render(&kept)),
            Err(first_rows) => first_rows,
        };
        self.cut_text_outside_lists(&sure)
            .or_else(|| self.cut_texts(&first_rows))
            .or_else(|| {
                let kept = self.shorten(&sure_only, &sure, 0)?;
                Some(self.render(&kept))
            })
    }

    fn fits(&self, kept: &Kept) -> bool {
        utf16_len(&self.render(kept)) <= self.cap
    }

    /// Cuts each of `lists` to the greatest length at which the answer fits, the same for all, so a short
    /// list stays whole, and to `least` rows or more; None when even that many of each do not fit.
    fn shorten(&self, base: &Kept, lists: &[List], least: usize) -> Option<Kept> {
        let longest = lists.iter().filter_map(|list| list.ends.last()).max();
        let length = largest_fitting(longest.map_or(0, |end| *end as i64), |length| {
            self.fits(&base.with(lists, length as usize, least))
        });
        (length >= 0).then(|| base.with(lists, length as usize, least))
    }

    /// Cuts the sure lists, each to one row or more. While that does not fit, the list with the largest
    /// first row keeps that row alone, and the row's own lists are cut in its place. The error is the
    /// smallest cut reached so: each list at its first row, and so on down.
    fn cut_sure(&self, base: &Kept, lists: &[List]) -> Result<Kept, Kept> {
        let mut base = base.clone();
        let mut lists = lists.to_vec();
        loop {
            if let Some(kept) = self.shorten(&base, &lists, 1) {
                return Ok(kept);
            }
            let Some((at, inner)) = lists
                .iter()
                .enumerate()
                .map(|(at, list)| (at, first_row_lists(list)))
                .filter(|(_, inner)| !inner.is_empty())
                .max_by_key(|(at, _)| lists[*at].ends[0])
            else {
                return Err(base.with(&lists, 0, 1));
            };
            let row = lists.remove(at);
            base.rows.insert(row.path, 1);
            lists.extend(inner);
        }
    }

    /// Cuts the longest text when no list holds it, the lists left whole.
    fn cut_text_outside_lists(&self, lists: &[List]) -> Option<String> {
        let (path, text) = longest_string(self.root)?;
        let in_list = lists.iter().any(|list| path.starts_with(&list.path));
        (!in_list).then(|| self.cut_text(&Kept::default(), &path, text))?
    }

    /// Cuts the longest text `first_rows` keeps; when that is not enough, as few of the longest as it
    /// takes, to the same length.
    fn cut_texts(&self, first_rows: &Kept) -> Option<String> {
        let mut texts: Vec<(Vec<Step>, &str, usize)> = values_of(self.root)
            .into_iter()
            .filter(|(path, _)| first_rows.shows(path))
            .filter_map(|(path, value)| {
                let text = value.as_str().filter(|text| !text.is_empty())?;
                Some((path, text, utf16_len(text)))
            })
            .collect();
        texts.sort_by_key(|(_, _, length)| std::cmp::Reverse(*length));
        let (path, text, longest) = texts.first()?;
        if let Some(cut) = self.cut_text(first_rows, path, text) {
            return Some(cut);
        }
        let with = |count: usize, end: usize| {
            let mut kept = first_rows.clone();
            for (path, _, length) in &texts[..count] {
                if *length > end {
                    kept.texts.insert(path.clone(), end);
                }
            }
            kept
        };
        if !self.fits(&with(texts.len(), 0)) {
            return None;
        }
        let too_few = largest_fitting(texts.len() as i64 - 1, |count| {
            !self.fits(&with(count as usize, 0))
        });
        let count = (too_few + 1) as usize;
        let end = largest_fitting(*longest as i64, |end| self.fits(&with(count, end as usize)));
        Some(self.render(&with(count, end.max(0) as usize)))
    }

    /// Cuts the text at `path` at a line boundary until the answer fits; None when no cut of it does.
    fn cut_text(&self, base: &Kept, path: &[Step], text: &str) -> Option<String> {
        let units: Vec<u16> = text.encode_utf16().collect();
        let with = |end: usize| {
            let mut kept = base.clone();
            kept.texts.insert(path.to_vec(), end);
            kept
        };
        let end = cut_point(&units, |end| self.fits(&with(end)))?;
        Some(self.render(&with(end)))
    }

    /// The answer with what `kept` keeps, its counts corrected and the note added: a field of an object
    /// answer, else a trailing line.
    fn render(&self, kept: &Kept) -> String {
        let mut shown = kept.of(self.root, &mut Vec::new());
        let mut paths: Vec<&Vec<Step>> = kept.rows.keys().filter(|path| kept.shows(path)).collect();
        paths.sort_by_cached_key(|path| field_name(path));
        let mut pages: Vec<(&Vec<Step>, usize)> = Vec::new();
        let mut left_out: BTreeMap<String, LeftOut> = BTreeMap::new();
        let mut in_rows = false;
        for path in paths {
            let items = at_path(self.root, path)
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let rows = kept.rows[path].min(items);
            let is_page = path.len() < 2 && (path.is_empty() || self.root.is_object());
            if is_page {
                pages.push((path, rows));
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
        let next = self.next_offset(kept, &pages);
        let left_out: Vec<LeftOut> = left_out.into_values().collect();
        let note = self.note(kept, &left_out, &pages, next, in_rows);
        if let (Value::Object(page), Some(next)) = (&mut shown, next) {
            page.insert(NEXT_OFFSET_FIELD.to_string(), number_value(next));
            correct_more(page, next);
        }
        match shown {
            Value::Object(mut object) => {
                object.insert(ANSWER_CUT_FIELD.to_string(), Value::String(note));
                stringify(&Value::Object(object))
            }
            other => format!("{}\n{note}", stringify(&other)),
        }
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
    fn next_offset(&self, kept: &Kept, pages: &[(&Vec<Step>, usize)]) -> Option<f64> {
        let offset = self.page_offset?;
        let shown = pages.iter().map(|(_, rows)| *rows).filter(|rows| *rows > 0);
        let row_cut = kept.texts.keys().any(|path| {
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
        let texts: Vec<_> = kept.texts.iter().collect();
        if let [(path, end)] = texts.as_slice() {
            let units: Vec<u16> = at_path(self.root, path)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .encode_utf16()
                .collect();
            let end = safe_end(&units, (**end).min(units.len()));
            let whole = units.len();
            let name = field_name(path);
            let lost = match next {
                Some(_) => format!("{} characters", whole - end),
                None => format!(
                    "{} of {} lines",
                    lines_left(&units, end),
                    line_count(&units)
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

/// The longest string in `value` by UTF-16 length, with its path from `value`; the first in walk order on a tie.
fn longest_string(value: &Value) -> Option<(Vec<Step>, &str)> {
    let mut longest: Option<(Vec<Step>, &str, usize)> = None;
    for (path, found) in values_of(value) {
        let Value::String(text) = found else { continue };
        let length = utf16_len(text);
        if longest.as_ref().is_none_or(|(_, _, best)| length > *best) {
            longest = Some((path, text, length));
        }
    }
    longest.map(|(path, text, _)| (path, text))
}

/// How many lines the cut at `end` leaves out: a line cut part way counts as left out.
fn lines_left(units: &[u16], end: usize) -> usize {
    let partial = usize::from(end > 0 && units[end - 1] != u16::from(b'\n'));
    line_count(units) - line_count(&units[..end]) + partial
}

/// A plain-text answer cut at a line boundary, with the note as its last line.
fn cut_plain_text(text: &str, how_to_rest: &str, cap: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    let attempt = |end: usize| -> String {
        let kept = prefix(&units, end);
        let note = format!(
            "{} left out the last {} of {} lines ({} characters). {how_to_rest}",
            header(cap),
            lines_left(&units, end),
            line_count(&units),
            units.len() - end
        );
        if kept.ends_with('\n') || kept.is_empty() {
            format!("{kept}{note}")
        } else {
            format!("{kept}\n{note}")
        }
    };
    let end = cut_point(&units, |end| utf16_len(&attempt(end)) <= cap).unwrap_or(0);
    attempt(end)
}

/// `text.slice(0, end)`; `end` is never inside a surrogate pair, as cut_point picks it.
fn prefix(units: &[u16], end: usize) -> String {
    String::from_utf16_lossy(&units[..end])
}

fn line_count(units: &[u16]) -> usize {
    if units.is_empty() {
        return 0;
    }
    let newline = u16::from(b'\n');
    let breaks = units.iter().filter(|u| **u == newline).count();
    breaks + 1 - usize::from(units.last() == Some(&newline))
}

/// The longest prefix length of the text that fits: just after a line break when one fits, else at
/// a character (never inside a surrogate pair) when even the first line does not; None when nothing fits.
fn cut_point(units: &[u16], fits: impl Fn(usize) -> bool) -> Option<usize> {
    let newline = u16::from(b'\n');
    let breaks: Vec<usize> = units
        .iter()
        .enumerate()
        .filter(|(_, u)| **u == newline)
        .map(|(index, _)| index + 1)
        .collect();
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
    use serde_json::{Value, json};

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
}
