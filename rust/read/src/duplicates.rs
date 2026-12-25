//! The duplicates listing, read as graph.db stores it and never written. Named symbols
//! that share a short name across files, or a signature once parameter names are set aside.
use crate::areas::AreaFilter;
use crate::find::FILE_KIND;
use crate::js_order::to_js_in_order;
use crate::js_text::{is_js_space, js_trim, locale_compare};
use regex::Regex;
use rusqlite::{Connection, params};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// The ways the listing groups: `DUPLICATE_BY`.
pub const DUPLICATE_BY: [&str; 2] = [BY_NAME, BY_SIGNATURE];
const BY_NAME: &str = "name";
const BY_SIGNATURE: &str = "signature";
/// The symbol kinds the `kind` option takes, every kind but a file: `DUPLICATE_KINDS`.
pub const DUPLICATE_KINDS: [&str; 8] = [
    "type",
    "function",
    "method",
    "field",
    "global_variable",
    "data_source",
    "setting",
    "selector",
];
/// The groups a page lists when not asked: `DUPLICATES_LIMIT`.
const DUPLICATES_LIMIT: f64 = 20.0;
/// The most groups a page lists: `DUPLICATES_LIMIT_MAX`.
pub const DUPLICATES_LIMIT_MAX: f64 = 100.0;
/// The most members a group lists; the rest are counted in `more`: `DUPLICATE_MEMBERS_MAX`.
const DUPLICATE_MEMBERS_MAX: usize = 20;
/// The fewest lines of a shared body that rank its group first: a shorter one is as often a
/// one-line accessor as a copy.
const COPY_LINES_MIN: i64 = 3;

const FUNCTION_KIND: &str = "function";
const METHOD_KIND: &str = "method";

/// What the listing is asked: `DuplicatesOptions`.
#[derive(Clone, Debug, Default)]
pub struct DuplicatesOptions {
    pub by: Option<String>,
    pub kind: Option<String>,
    pub min: Option<f64>,
    pub area: Option<String>,
    pub skip_areas: Option<Vec<String>>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
}

/// One member of a group: `DuplicateMember`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateMember {
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub start_line: Option<i64>,
    pub end_line: Option<i64>,
}

/// One group of copies: `DuplicateGroup`; `family` only on a name group. `same_body` counts the
/// members that share one body across files, listed first when the group ranks by them, and
/// `body_lines` is that body's length; both 0 with none.
pub struct DuplicateGroup {
    by: &'static str,
    key: String,
    family: Option<String>,
    count: f64,
    same_body: i64,
    body_lines: i64,
    members: Vec<DuplicateMember>,
    more: f64,
}

to_js_in_order!(DuplicateGroup {
    by: "by",
    key: "key",
    family: "family" present,
    count: "count",
    same_body: "sameBody",
    body_lines: "bodyLines",
    members: "members",
    more: "more",
});

/// A page of groups: `DuplicatesResult`.
pub struct DuplicatesResult {
    groups: Vec<DuplicateGroup>,
    total: f64,
    offset: f64,
    more: f64,
}

to_js_in_order!(DuplicatesResult {
    groups: "groups",
    total: "total",
    offset: "offset",
    more: "more",
});

/// Why the listing could not answer.
#[derive(Debug)]
pub enum DuplicatesError {
    /// A kind the listing does not know, in the words of `UnknownKindError`.
    UnknownKind(String),
}

/// A named symbol with its language: its own, or its file's when it stores none.
struct SymbolRow {
    qualified_name: String,
    kind: String,
    path: String,
    start_line: Option<i64>,
    end_line: Option<i64>,
    name: String,
    signature: String,
    lang: String,
    body_hash: Option<String>,
}

/// The refusal of a kind the listing does not know, or none.
pub fn check_kind(kind: Option<&str>) -> Result<(), DuplicatesError> {
    match kind {
        Some(kind) if !DUPLICATE_KINDS.contains(&kind) => {
            Err(DuplicatesError::UnknownKind(format!(
                "no symbol kind {kind}; pass one of {}",
                DUPLICATE_KINDS.join(", ")
            )))
        }
        _ => Ok(()),
    }
}

const OPENERS: &[char] = &['(', '[', '{', '<'];
const CLOSERS: &[char] = &[')', ']', '}', '>'];

static IDENTIFIER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_$][A-Za-z0-9_$]*$").expect("a valid regex"));
static BARE_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(\.\.\.|\*\*|\*)?([A-Za-z_$][A-Za-z0-9_$]*)$").expect("a valid regex")
});
static SPREAD_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\.\.\.|\*\*|\*)").expect("a valid regex"));
static POINTER_MARKS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([*&]*)(.*)$").expect("a valid regex"));
// The text is collapsed to single spaces before these run, so JavaScript's `\s` is a space there.
static PREDICATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^: *(asserts +)?([A-Za-z_$][A-Za-z0-9_$]*)( +is +.+)?$").expect("a valid regex")
});
static RECEIVER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^ *[A-Za-z_$][A-Za-z0-9_$]* *\(").expect("a valid regex"));

fn slice(text: &[char], from: usize, to: usize) -> String {
    text[from..to].iter().collect()
}

/// `isArrowEnd`: whether the `>` at `i` ends an arrow (`=>`, `->`) rather than a bracket.
fn is_arrow_end(text: &[char], i: usize) -> bool {
    text[i] == '>' && i > 0 && (text[i - 1] == '=' || text[i - 1] == '-')
}

/// `splitTopLevel`: the text split at the commas outside any bracket, each part trimmed, empty ones dropped.
pub(crate) fn split_top_level(text: &[char]) -> Vec<String> {
    let mut parts = Vec::new();
    let mut depth = 0usize;
    let mut start = 0;
    for (i, &c) in text.iter().enumerate() {
        if OPENERS.contains(&c) {
            depth += 1;
        } else if CLOSERS.contains(&c) && !is_arrow_end(text, i) {
            depth = depth.saturating_sub(1);
        } else if c == ',' && depth == 0 {
            parts.push(slice(text, start, i));
            start = i + 1;
        }
    }
    parts.push(slice(text, start, text.len()));
    parts
        .iter()
        .map(|part| js_trim(part).to_string())
        .filter(|part| !part.is_empty())
        .collect()
}

/// `topLevelIndex`: the index of the first `char` outside any bracket; the `=` of `=>`, `==`, `<=`
/// and the like does not count, nor one at the start, as `"=!<>".includes("")` holds.
fn top_level_index(text: &[char], char: char) -> Option<usize> {
    let mut depth = 0usize;
    for (i, &c) in text.iter().enumerate() {
        if OPENERS.contains(&c) {
            depth += 1;
        } else if CLOSERS.contains(&c) && !is_arrow_end(text, i) {
            depth = depth.saturating_sub(1);
        } else if c == char && depth == 0 {
            if char == '='
                && (matches!(text.get(i + 1), Some('>' | '='))
                    || i == 0
                    || matches!(text[i - 1], '=' | '!' | '<' | '>'))
            {
                continue;
            }
            return Some(i);
        }
    }
    None
}

/// `closingParen`: the index of the `)` closing the `(` at `open`, counting parentheses only.
fn closing_paren(text: &[char], open: usize) -> Option<usize> {
    let mut depth = 0i64;
    for (i, &c) in text.iter().enumerate().skip(open) {
        if c == '(' {
            depth += 1;
        } else if c == ')' {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
    }
    None
}

/// `normalizeParameter`: one parameter with its name set aside, and whether it had a type.
fn normalize_parameter(parameter: &str, lang: &str) -> (String, bool) {
    let chars: Vec<char> = parameter.chars().collect();
    let before_default = match top_level_index(&chars, '=') {
        Some(equals) => slice(&chars, 0, equals),
        None => parameter.to_string(),
    };
    let declared = js_trim(&before_default);
    let declared_chars: Vec<char> = declared.chars().collect();
    if let Some(colon) = top_level_index(&declared_chars, ':') {
        let name_part = slice(&declared_chars, 0, colon);
        let name_part = js_trim(&name_part);
        let prefix = SPREAD_PREFIX
            .captures(name_part)
            .map_or("", |c| c.get(1).map_or("", |m| m.as_str()));
        let optional = if name_part.ends_with('?') { "?" } else { "" };
        let type_part = slice(&declared_chars, colon + 1, declared_chars.len());
        return (format!("{prefix}{optional}{}", js_trim(&type_part)), true);
    }
    let tokens: Vec<&str> = declared.split(' ').collect();
    if tokens.len() == 1 {
        // A bare name is untyped; anything else, such as `&self` or a lone `*`, is kept as written.
        return match BARE_NAME.captures(declared) {
            None => (declared.to_string(), false),
            Some(bare) => (
                format!("{}_", bare.get(1).map_or("", |m| m.as_str())),
                false,
            ),
        };
    }
    if lang == "go" {
        return (tokens[1..].join(" "), true);
    }
    // `int count` or `const char *name`: the last word is the name; its pointer or reference marks stay with the type.
    let last = POINTER_MARKS
        .captures(tokens[tokens.len() - 1])
        .expect("the pattern matches any word");
    let marks = last.get(1).map_or("", |m| m.as_str());
    let name = last.get(2).map_or("", |m| m.as_str());
    if !IDENTIFIER.is_match(name) {
        return (declared.to_string(), true);
    }
    (
        format!("{}{marks}", tokens[..tokens.len() - 1].join(" ")),
        true,
    )
}

/// The text without one trailing `=>`, `{`, `:` or `;` and the white space before it, trimmed.
fn strip_body_opener(text: &str) -> String {
    let stripped = ["=>", "{", ":", ";"]
        .iter()
        .find_map(|opener| text.strip_suffix(opener))
        .map_or(text, |rest| rest.trim_end_matches(is_js_space));
    js_trim(stripped).to_string()
}

/// `normalizeReturn`: the return part without what opens a body, a type predicate's parameter named `_`.
fn normalize_return(rest: &str) -> String {
    let mut text = js_trim(rest).to_string();
    loop {
        let next = strip_body_opener(&text);
        if next == text {
            break;
        }
        text = next;
    }
    if let Some(predicate) = PREDICATE.captures(&text) {
        let asserts = predicate.get(1).map(|m| m.as_str());
        let is = predicate.get(3).map(|m| m.as_str());
        if (asserts.is_some() || is.is_some()) && &predicate[2] != "this" {
            return format!(": {}_{}", asserts.unwrap_or(""), is.unwrap_or(""));
        }
    }
    text
}

/// White space collapsed to one space each, as `replace(/\s+/gu, " ")`, then trimmed.
fn collapse_space(signature: &str) -> String {
    let mut out = String::with_capacity(signature.len());
    let mut in_space = false;
    for c in signature.chars() {
        if is_js_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    js_trim(&out).to_string()
}

/// `normalizeSignature`: the signature with its declaration head and parameter names set aside,
/// keeping parameter types and the return part; none with no parameter list or no type at all.
pub fn normalize_signature(signature: &str, lang: &str) -> Option<String> {
    let text = collapse_space(signature);
    let chars: Vec<char> = text.chars().collect();
    let mut open = chars.iter().position(|&c| c == '(')?;
    let Some(mut close) = closing_paren(&chars, open) else {
        return Some(text);
    };
    // A group followed by a name and another group is a receiver, as Go's `func (r *R) Name(x int)`.
    let after = slice(&chars, close + 1, chars.len());
    if let Some(receiver) = RECEIVER.find(&after) {
        open = close + receiver.as_str().chars().count();
        match closing_paren(&chars, open) {
            Some(next) => close = next,
            None => return Some(text),
        }
    }
    let parameters: Vec<(String, bool)> = split_top_level(&chars[open + 1..close])
        .iter()
        .map(|parameter| normalize_parameter(parameter, lang))
        .collect();
    let returned = normalize_return(&slice(&chars, close + 1, chars.len()));
    if returned.is_empty() && !parameters.iter().any(|(_, typed)| *typed) {
        return None;
    }
    let list = format!(
        "({})",
        parameters
            .iter()
            .map(|(text, _)| text.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    );
    Some(if returned.is_empty() {
        list
    } else if returned.starts_with(':') {
        format!("{list}{returned}")
    } else {
        format!("{list} {returned}")
    })
}

/// `familyOf`: functions and methods are one family; any other kind is its own.
fn family_of(kind: &str) -> &str {
    if kind == METHOD_KIND {
        FUNCTION_KIND
    } else {
        kind
    }
}

/// `namedSymbols`: the layer's named symbols but files, of one kind when asked.
fn named_symbols(
    db: &Connection,
    layer: &str,
    kind: Option<&str>,
) -> rusqlite::Result<Vec<SymbolRow>> {
    let by_kind = if kind.is_some() {
        " AND s.kind = ?"
    } else {
        ""
    };
    let sql = format!(
        "SELECT s.qualified_name, s.kind, s.path, s.start_line, s.end_line, s.name, s.signature,
                CASE WHEN s.lang <> '' THEN s.lang ELSE coalesce(f.lang, '') END,
                s.body_hash
           FROM symbols s LEFT JOIN files f ON f.layer = s.layer AND f.path = s.path
          WHERE s.layer = ? AND s.kind <> '{FILE_KIND}' AND s.unnamed = 0{by_kind}
          ORDER BY s.path, s.start_line, s.qualified_name"
    );
    let mut statement = db.prepare(&sql)?;
    let read = |row: &rusqlite::Row| {
        Ok(SymbolRow {
            qualified_name: row.get(0)?,
            kind: row.get(1)?,
            path: row.get(2)?,
            start_line: row.get(3)?,
            end_line: row.get(4)?,
            name: row.get(5)?,
            signature: row.get(6)?,
            lang: row.get(7)?,
            body_hash: row.get(8)?,
        })
    };
    match kind {
        Some(kind) => statement.query_map(params![layer, kind], read)?.collect(),
        None => statement.query_map(params![layer], read)?.collect(),
    }
}

/// `bucket`: the rows by key in the order first seen, a row with no key left out.
fn bucket<'a, K: Eq + std::hash::Hash + Clone>(
    rows: impl IntoIterator<Item = &'a SymbolRow>,
    key_of: impl Fn(&'a SymbolRow) -> Option<K>,
) -> Vec<(K, Vec<&'a SymbolRow>)> {
    let mut buckets: Vec<(K, Vec<&SymbolRow>)> = Vec::new();
    let mut index: HashMap<K, usize> = HashMap::new();
    for row in rows {
        let Some(key) = key_of(row) else { continue };
        match index.get(&key) {
            Some(&at) => buckets[at].1.push(row),
            None => {
                index.insert(key.clone(), buckets.len());
                buckets.push((key, vec![row]));
            }
        }
    }
    buckets
}

fn in_files(members: &[&SymbolRow]) -> usize {
    members
        .iter()
        .map(|row| row.path.as_str())
        .collect::<HashSet<_>>()
        .len()
}

/// The members of a group that share one body, and the body's length.
struct SharedBody<'a> {
    hash: &'a str,
    members: i64,
    lines: i64,
}

impl SharedBody<'_> {
    fn is_long(&self) -> bool {
        self.lines >= COPY_LINES_MIN
    }
}

/// The body most of a group's lines repeat, among those two files or more hold: a long one before a
/// short one, then the most duplicated lines, then the first seen. Copies laid out on different
/// numbers of lines count as the shortest.
fn shared_body<'a>(members: &[&'a SymbolRow]) -> Option<SharedBody<'a>> {
    let mut best: Option<SharedBody> = None;
    for (hash, copies) in bucket(members.iter().copied(), |row| row.body_hash.as_deref()) {
        if in_files(&copies) < 2 {
            continue;
        }
        let lines = copies
            .iter()
            .filter_map(|row| Some(row.end_line? - row.start_line? + 1))
            .min()
            .unwrap_or(0);
        let shared = SharedBody {
            hash,
            members: copies.len() as i64,
            lines,
        };
        let rank = |body: &SharedBody| (body.is_long(), body.lines * body.members);
        if best.as_ref().is_none_or(|held| rank(&shared) > rank(held)) {
            best = Some(shared);
        }
    }
    best
}

fn group(
    by: &'static str,
    key: String,
    members: &[&SymbolRow],
    family: Option<String>,
) -> DuplicateGroup {
    let shared = shared_body(members);
    let mut listed = members.to_vec();
    if let Some(body) = shared.as_ref().filter(|body| body.is_long()) {
        listed.sort_by_key(|row| row.body_hash.as_deref() != Some(body.hash));
    }
    DuplicateGroup {
        by,
        key,
        family,
        count: members.len() as f64,
        same_body: shared.as_ref().map_or(0, |body| body.members),
        body_lines: shared.as_ref().map_or(0, |body| body.lines),
        members: listed
            .iter()
            .take(DUPLICATE_MEMBERS_MAX)
            .map(|row| DuplicateMember {
                qualified_name: row.qualified_name.clone(),
                kind: row.kind.clone(),
                path: row.path.clone(),
                start_line: row.start_line,
                end_line: row.end_line,
            })
            .collect(),
        more: members.len().saturating_sub(DUPLICATE_MEMBERS_MAX) as f64,
    }
}

/// Groups that share a long body first, the most duplicated lines first; the rest, and equals among
/// the first, by count, most first, then by key, then by family.
fn sort_copies_first(groups: &mut [DuplicateGroup]) {
    let copied_lines = |group: &DuplicateGroup| {
        if group.body_lines >= COPY_LINES_MIN {
            group.body_lines * group.same_body
        } else {
            0
        }
    };
    groups.sort_by(|a, b| {
        copied_lines(b)
            .cmp(&copied_lines(a))
            .then_with(|| b.count.total_cmp(&a.count))
            .then_with(|| locale_compare(&a.key, &b.key))
            .then_with(|| {
                locale_compare(
                    a.family.as_deref().unwrap_or(""),
                    b.family.as_deref().unwrap_or(""),
                )
            })
    });
}

/// The members the area filter keeps. It reads each symbol's areas, so it runs only on the members
/// of a would-be group.
fn kept<'a>(
    db: &Connection,
    layer: &str,
    filter: Option<&AreaFilter>,
    members: &[&'a SymbolRow],
) -> rusqlite::Result<Vec<&'a SymbolRow>> {
    let Some(filter) = filter else {
        return Ok(members.to_vec());
    };
    let mut out = Vec::new();
    for row in members {
        if filter.keeps_symbol(db, layer, &row.path, &row.qualified_name)? {
            out.push(*row);
        }
    }
    Ok(out)
}

/// The index `Array.prototype.slice` takes `at` as in an array of `len`: whole, within 0..=len.
fn slice_index(at: f64, len: usize) -> usize {
    if at.is_nan() || at <= 0.0 {
        0
    } else {
        (at.trunc() as usize).min(len)
    }
}

/// `duplicates`: groups of named symbols that look like copies, name groups first, each way's
/// identical bodies first and the rest by count, most first, a page of them by `offset` and `limit`. The kind is checked by the caller with
/// `check_kind`, and the area filter built from `area` and `skipAreas` before this runs.
pub fn duplicates(
    db: &Connection,
    layer: &str,
    options: &DuplicatesOptions,
    filter: Option<&AreaFilter>,
) -> rusqlite::Result<DuplicatesResult> {
    let min = options.min.unwrap_or(2.0).max(2.0);
    let limit = options
        .limit
        .unwrap_or(DUPLICATES_LIMIT)
        .clamp(1.0, DUPLICATES_LIMIT_MAX);
    let offset = options.offset.unwrap_or(0.0).max(0.0) + 0.0;
    let rows = named_symbols(db, layer, options.kind.as_deref())?;
    let too_few = |members: &[&SymbolRow]| (members.len() as f64) < min;
    let by = options.by.as_deref();
    let mut groups: Vec<DuplicateGroup> = Vec::new();
    if by != Some(BY_SIGNATURE) {
        let mut named = Vec::new();
        let buckets = bucket(&rows, |row| {
            Some((family_of(&row.kind).to_string(), row.name.clone()))
        });
        for ((family, name), candidates) in buckets {
            if too_few(&candidates) || in_files(&candidates) < 2 {
                continue;
            }
            let members = kept(db, layer, filter, &candidates)?;
            if too_few(&members) || in_files(&members) < 2 {
                continue;
            }
            named.push(group(BY_NAME, name, &members, Some(family)));
        }
        sort_copies_first(&mut named);
        groups.extend(named);
    }
    if by != Some(BY_NAME) {
        let mut signed = Vec::new();
        // Only functions and methods have a parameter list; a type alias's parentheses are not one.
        let callable = rows
            .iter()
            .filter(|row| row.kind == FUNCTION_KIND || row.kind == METHOD_KIND);
        for (key, candidates) in bucket(callable, |row| {
            normalize_signature(&row.signature, &row.lang)
        }) {
            if too_few(&candidates) {
                continue;
            }
            let members = kept(db, layer, filter, &candidates)?;
            if !too_few(&members) {
                signed.push(group(BY_SIGNATURE, key, &members, None));
            }
        }
        sort_copies_first(&mut signed);
        groups.extend(signed);
    }
    let total = groups.len();
    let start = slice_index(offset, total);
    let end = slice_index(offset + limit, total).max(start);
    let page: Vec<DuplicateGroup> = groups.drain(start..end).collect();
    let more = (total as f64 - offset - page.len() as f64).max(0.0);
    Ok(DuplicatesResult {
        groups: page,
        total: total as f64,
        offset,
        more,
    })
}

/// Groups of named symbols in `layer` that look like copies, as `duplicates(db, layer, options)`
/// answers them; an unknown kind or area is refused in the words of `UnknownKindError` and
/// `UnknownAreaError`.
pub fn duplicates_of(
    graph: &crate::Graph,
    layer: &str,
    options: &DuplicatesOptions,
) -> Result<DuplicatesResult, crate::LookupError> {
    check_kind(options.kind.as_deref())
        .map_err(|DuplicatesError::UnknownKind(message)| crate::LookupError::invalid(message))?;
    graph.read(|db| {
        let areas = crate::AreaOptions {
            area: options.area.clone(),
            skip: options.skip_areas.clone(),
        };
        let filter = crate::area_filter(db, graph.file(), layer, Some(&areas))?;
        duplicates(db, layer, options, filter.as_ref())
            .map_err(|error| crate::LookupError::read(graph.file(), error))
    })
}

#[cfg(test)]
mod tests {
    use super::{DuplicateGroup, DuplicatesOptions, check_kind, duplicates, normalize_signature};
    use rusqlite::{Connection, params};

    /// The groups, by one way, of functions given as name, file, lines and body hash.
    fn groups_of(by: &str, rows: &[(&str, &str, i64, Option<&str>)]) -> Vec<DuplicateGroup> {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE files (layer TEXT, path TEXT, lang TEXT);
             CREATE TABLE symbols (layer TEXT, path TEXT, kind TEXT, qualified_name TEXT, name TEXT, signature TEXT,
               start_line INTEGER, end_line INTEGER, unnamed INTEGER DEFAULT 0, lang TEXT DEFAULT '', body_hash TEXT);",
        )
        .unwrap();
        for (name, path, lines, hash) in rows {
            db.execute(
                "INSERT INTO symbols (layer, path, kind, qualified_name, name, signature, start_line, end_line, body_hash)
                 VALUES ('main', ?, 'function', ?, ?, 'f(n: number): number', 1, ?, ?)",
                params![path, name, name, lines, hash],
            )
            .unwrap();
        }
        let options = DuplicatesOptions {
            by: Some(by.to_string()),
            ..Default::default()
        };
        duplicates(&db, "main", &options, None).unwrap().groups
    }

    fn ranked(groups: &[DuplicateGroup]) -> Vec<(&str, i64, i64)> {
        groups
            .iter()
            .map(|g| (g.key.as_str(), g.same_body, g.body_lines))
            .collect()
    }

    #[test]
    fn long_shared_bodies_rank_by_duplicated_lines_and_the_rest_by_count() {
        let rows = [
            ("many", "a", 9, Some("m1")),
            ("many", "b", 9, Some("m2")),
            ("many", "c", 9, None),
            ("many", "d", 9, None),
            ("short", "a", 2, Some("s")),
            ("short", "b", 2, Some("s")),
            ("short", "c", 2, Some("s")),
            ("three", "a", 3, Some("t")),
            ("three", "b", 3, Some("t")),
            ("long", "a", 30, Some("l")),
            ("long", "b", 30, Some("l")),
        ];
        assert_eq!(
            ranked(&groups_of("name", &rows)),
            [
                ("long", 2, 30),
                ("three", 2, 3),
                ("many", 0, 0),
                ("short", 3, 2)
            ]
        );
    }

    #[test]
    fn a_body_repeated_in_one_file_alone_is_not_shared() {
        let rows = [
            ("f", "a", 5, Some("x")),
            ("f", "a", 5, Some("x")),
            ("f", "b", 5, Some("y")),
        ];
        assert_eq!(ranked(&groups_of("name", &rows)), [("f", 0, 0)]);
    }

    #[test]
    fn the_members_of_the_ranked_body_are_listed_first() {
        let rows = [
            ("f", "a", 50, Some("other")),
            ("f", "b", 4, Some("small")),
            ("f", "c", 4, Some("small")),
            ("f", "d", 9, Some("big")),
            ("f", "e", 7, Some("big")),
        ];
        for by in ["name", "signature"] {
            let groups = groups_of(by, &rows);
            assert_eq!((groups[0].same_body, groups[0].body_lines), (2, 7));
            let paths: Vec<&str> = groups[0].members.iter().map(|m| m.path.as_str()).collect();
            assert_eq!(paths, ["d", "e", "a", "b", "c"]);
        }
    }

    fn normal(signature: &str) -> Option<String> {
        normalize_signature(signature, "")
    }

    #[test]
    fn a_guard_and_an_arrow_guard_normalize_alike() {
        let expected = Some("(unknown): _ is Record<string, unknown>".to_string());
        assert_eq!(
            normal("function isRecord(v: unknown): v is Record<string, unknown>"),
            expected
        );
        assert_eq!(
            normal("const asTable = (x: unknown): x is Record<string, unknown> =>"),
            expected
        );
    }

    #[test]
    fn untyped_and_listless_signatures_are_none() {
        assert_eq!(normal("class A"), None);
        assert_eq!(normal("function f()"), None);
        assert_eq!(normal("function f(a, b)"), None);
    }

    #[test]
    fn defaults_spreads_and_optionals_keep_their_marks() {
        assert_eq!(
            normal("function f(a: number = 1, ...rest: string[], b?: boolean): void {"),
            Some("(number, ...string[], ?boolean): void".to_string())
        );
        // Untyped names, spread or not, give no type to group by.
        assert_eq!(normal("def f(self, *args, **kw)"), None);
        assert_eq!(
            normal("def f(self, *args, **kw) -> int:"),
            Some("(_, *_, **_) -> int".to_string())
        );
    }

    #[test]
    fn c_and_go_parameters_drop_the_name() {
        assert_eq!(
            normal("int copy(const char *name, int count)"),
            Some("(const char*, int)".to_string())
        );
        assert_eq!(
            normalize_signature("func (r *R) Name(x int, y string) error", "go"),
            Some("(int, string) error".to_string())
        );
    }

    #[test]
    fn an_unclosed_list_is_kept_as_written() {
        assert_eq!(normal("f(a: (b"), Some("f(a: (b".to_string()));
    }

    #[test]
    fn an_unknown_kind_names_the_kinds() {
        assert!(check_kind(Some("function")).is_ok());
        assert!(check_kind(None).is_ok());
        let super::DuplicatesError::UnknownKind(message) = check_kind(Some("file")).unwrap_err();
        assert_eq!(
            message,
            "no symbol kind file; pass one of type, function, method, field, global_variable, data_source, setting, selector"
        );
    }
}
