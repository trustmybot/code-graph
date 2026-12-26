//! The cap on each tool's answer. An answer over the cap is cut at an item or line boundary, with a
//! note that says what was left out and how to get the rest. Lengths count UTF-16 code units and
//! JSON text is `JSON.stringify`'s, so an answer is cut where a JavaScript reader would measure it.
use crate::js_json::{number_text, parse, stringify, stringify_len};
use crate::js_text::utf16_len;
use serde_json::{Number, Value};

/// The most characters (JavaScript string length) a tool's answer may hold, its note included.
pub const TOOL_ANSWER_CAP: usize = 20_000;

/// The field a cut JSON object answer carries its note in.
pub const ANSWER_CUT_FIELD: &str = "answer_cut";

/// Input fields that let an agent page through a tool's answer or ask for fewer items.
const PAGING_FIELDS: [&str; 3] = ["offset", "limit", "k"];

/// The answer fields a paged handler writes for the next page: its offset, and its hint that more are left.
const NEXT_OFFSET_FIELD: &str = "nextOffset";
const MORE_FIELD: &str = "more";
/// The count field of each page list that has one of its own beside `more`: an impact's.
const LIST_MORE_FIELDS: [(&str, &str); 5] = [
    ("possibleCallers", "possibleMore"),
    ("tests", "testMore"),
    ("possibleTests", "possibleTestMore"),
    ("unreachable", "unreachableMore"),
    ("unreachableTests", "unreachableTestMore"),
];

#[derive(Clone, Debug)]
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
    cut_array(&root, &how_to_rest, page_offset, cap)
        .or_else(|| cut_string(&root, &how_to_rest, cap))
        .unwrap_or_else(|| cut_plain_text(text, &how_to_rest, cap))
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

/// The answer with `value` at `path` and the note added: a field of an object answer, else a trailing line.
fn render(root: &Value, path: &[Step], value: Value, note: &str) -> String {
    match replace_at(root, path, value) {
        Value::Object(mut object) => {
            object.insert(
                ANSWER_CUT_FIELD.to_string(),
                Value::String(note.to_string()),
            );
            stringify(&Value::Object(object))
        }
        replaced => format!("{}\n{note}", stringify(&replaced)),
    }
}

fn replace_at(root: &Value, path: &[Step], value: Value) -> Value {
    let Some((step, rest)) = path.split_first() else {
        return value;
    };
    let mut copy = root.clone();
    match (step, &mut copy) {
        (Step::Index(index), Value::Array(items)) => {
            items[*index] = replace_at(&root[*index], rest, value);
        }
        (Step::Key(key), Value::Object(object)) => {
            let replaced = replace_at(&root[key.as_str()], rest, value);
            object.insert(key.clone(), replaced);
        }
        _ => unreachable!("a path from walk follows the answer's own arrays and objects"),
    }
    copy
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

/// True when the array at `path` is the answer's page: the answer itself, or a top-level field of an object answer.
fn is_page_list(root: &Value, path: &[Step]) -> bool {
    path.is_empty() || (path.len() == 1 && root.is_object())
}

fn number_value(n: f64) -> Value {
    Number::from_f64(n).map_or(Value::Null, Value::Number)
}

/// The object answer's paging fields corrected for a page that now ends at `next`, with the last
/// `dropped` items of the list at `path` left out: nextOffset is set, a count of the items after that
/// list grows by those dropped, a boolean more becomes true, and a string more names the new offset
/// and, with a total, the count left.
fn correct_paging(root: &Value, path: &[Step], next: f64, dropped: usize) -> Value {
    let Value::Object(object) = root else {
        return root.clone();
    };
    let mut corrected = object.clone();
    corrected.insert(NEXT_OFFSET_FIELD.to_string(), number_value(next));
    let list = match path.first() {
        Some(Step::Key(key)) => key.as_str(),
        _ => "",
    };
    let counted = LIST_MORE_FIELDS
        .iter()
        .find(|(name, _)| *name == list)
        .map_or(MORE_FIELD, |(_, field)| field);
    if let Some(more) = object.get(counted).and_then(Value::as_f64) {
        corrected.insert(counted.to_string(), number_value(more + dropped as f64));
    }
    match object.get(MORE_FIELD) {
        Some(Value::Bool(_)) => {
            corrected.insert(MORE_FIELD.to_string(), Value::Bool(true));
        }
        Some(Value::String(more)) => {
            let counted = match object.get("total").and_then(Value::as_f64) {
                Some(total) => replace_leading_count(more, &number_text(total - next)),
                None => more.clone(),
            };
            let offset = replace_offsets(&counted, &number_text(next));
            corrected.insert(MORE_FIELD.to_string(), Value::String(offset));
        }
        _ => {}
    }
    Value::Object(corrected)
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

/// Drops items from the end of the answer's largest array until it fits; None when no cut of it fits.
fn cut_array(
    root: &Value,
    how_to_rest: &str,
    page_offset: Option<f64>,
    cap: usize,
) -> Option<String> {
    let mut largest: Option<(Vec<Step>, &Vec<Value>, usize)> = None;
    for (path, value) in values_of(root) {
        let Value::Array(items) = value else { continue };
        if items.is_empty() {
            continue;
        }
        let size = stringify_len(value);
        if largest.as_ref().is_none_or(|(_, _, best)| size > *best) {
            largest = Some((path, items, size));
        }
    }
    let (path, items, _) = largest?;
    let paged = page_offset.filter(|_| is_page_list(root, &path));
    let attempt = |kept: usize| -> String {
        let next = paged.map_or(0.0, |offset| offset + kept as f64);
        let rest = match paged {
            Some(_) => format!(
                "Ask again with offset {} to read the rest, or narrow the query.",
                number_text(next)
            ),
            None => how_to_rest.to_string(),
        };
        let note = format!(
            "{} left out the last {} of {} items of {}. {rest}",
            header(cap),
            items.len() - kept,
            items.len(),
            field_name(&path)
        );
        let base = match paged {
            Some(_) => correct_paging(root, &path, next, items.len() - kept),
            None => root.clone(),
        };
        render(&base, &path, Value::Array(items[..kept].to_vec()), &note)
    };
    let kept = largest_fitting(items.len() as i64 - 1, |count| {
        utf16_len(&attempt(count as usize)) <= cap
    });
    if let (0, Some(offset)) = (kept, paged) {
        return cut_first_item(root, &path, items, offset, cap);
    }
    (kept >= 0).then(|| attempt(kept as usize))
}

/// A page whose first item alone passes the cap: that item is kept with its longest string cut, so
/// the next offset still moves past it and a pager never asks for the same page again. When even
/// that cut does not fit, the page is answered empty with the item skipped; None when not even that fits.
fn cut_first_item(
    root: &Value,
    path: &[Step],
    items: &[Value],
    page_offset: f64,
    cap: usize,
) -> Option<String> {
    let first = &items[0];
    let Some((longest_path, text)) = longest_string(first) else {
        return skip_first_item(root, path, items, page_offset, cap);
    };
    let units: Vec<u16> = text.encode_utf16().collect();
    let next = page_offset + 1.0;
    let page = replace_at(
        &correct_paging(root, path, next, items.len() - 1),
        path,
        Value::Array(vec![first.clone()]),
    );
    let mut string_path = path.to_vec();
    string_path.push(Step::Index(0));
    string_path.extend(longest_path);
    let left_items = items.len() - 1;
    let items_cut = if left_items > 0 {
        format!(
            "left out the last {left_items} of {} items of {}, and ",
            items.len(),
            field_name(path)
        )
    } else {
        String::new()
    };
    let attempt = |end: usize| -> String {
        let note = format!(
            "{} {items_cut}cut {} after {end} of {} characters, leaving out {} characters. Read the cut text by narrowing the query or by reading that item on its own; ask again with offset {} to read the next items.",
            header(cap),
            field_name(&string_path),
            units.len(),
            units.len() - end,
            number_text(next)
        );
        render(
            &page,
            &string_path,
            Value::String(prefix(&units, end)),
            &note,
        )
    };
    match cut_point(&units, |end| utf16_len(&attempt(end)) <= cap) {
        Some(end) => Some(attempt(end)),
        None => skip_first_item(root, path, items, page_offset, cap),
    }
}

/// An empty page whose next offset moves past the first item, which passes the cap however it is cut; None when it does not fit.
fn skip_first_item(
    root: &Value,
    path: &[Step],
    items: &[Value],
    page_offset: f64,
    cap: usize,
) -> Option<String> {
    let next = page_offset + 1.0;
    let note = format!(
        "{} left out the last {} of {} items of {}: the item at offset {} alone passes the cap. Read that item by narrowing the query or by reading it with its own tool; ask again with offset {} to read the next items.",
        header(cap),
        items.len(),
        items.len(),
        field_name(path),
        number_text(page_offset),
        number_text(next)
    );
    let answer = render(
        &correct_paging(root, path, next, items.len() - 1),
        path,
        Value::Array(Vec::new()),
        &note,
    );
    (utf16_len(&answer) <= cap).then_some(answer)
}

/// Cuts the answer's longest string at a line boundary until it fits; None when no cut of it fits.
fn cut_string(root: &Value, how_to_rest: &str, cap: usize) -> Option<String> {
    let (path, text) = longest_string(root)?;
    let units: Vec<u16> = text.encode_utf16().collect();
    let attempt = |end: usize| -> String {
        render(
            root,
            &path,
            Value::String(prefix(&units, end)),
            &string_note(&units, end, &path, how_to_rest, cap),
        )
    };
    cut_point(&units, |end| utf16_len(&attempt(end)) <= cap).map(attempt)
}

/// The longest string in `value` by UTF-16 length, with its path from `value`; the first in walk order on a tie.
fn longest_string(value: &Value) -> Option<(Vec<Step>, String)> {
    let mut longest: Option<(Vec<Step>, &str, usize)> = None;
    for (path, found) in values_of(value) {
        let Value::String(text) = found else { continue };
        let length = utf16_len(text);
        if longest.as_ref().is_none_or(|(_, _, best)| length > *best) {
            longest = Some((path, text, length));
        }
    }
    longest.map(|(path, text, _)| (path, text.to_string()))
}

/// How many lines the cut at `end` leaves out: a line cut part way counts as left out.
fn lines_left(units: &[u16], end: usize) -> usize {
    let partial = usize::from(end > 0 && units[end - 1] != u16::from(b'\n'));
    line_count(units) - line_count(&units[..end]) + partial
}

fn string_note(units: &[u16], end: usize, path: &[Step], how_to_rest: &str, cap: usize) -> String {
    format!(
        "{} cut {} after {end} of {} characters, leaving out {} of {} lines. {how_to_rest}",
        header(cap),
        field_name(path),
        units.len(),
        lines_left(units, end),
        line_count(units)
    )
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

    #[test]
    fn plain_text_is_cut_at_a_line() {
        let text = format!("{}{}", "one\ntwo\nthree\n".repeat(4), "x".repeat(100));
        assert_eq!(
            cap_answer(&text, &[], 139, None),
            "one\ntwo\nthree\none\nAnswer cut to fit 139 characters: left out the last 9 of 13 lines (138 characters). Narrow the query to read the rest."
        );
    }
}
