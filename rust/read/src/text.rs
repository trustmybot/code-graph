//! The text `code-graph` prints for the graph's answers: the lines of each answer, the indexed
//! line, the stats lines and their count texts, and the lines and summary of what a layer does not
//! read. Each takes the answer as JSON and writes a missing field as `undefined`.
use crate::js_json::{display, join, number_text, truthy};
use crate::js_text::utf16_len;
use serde_json::Value;

/// The kinds of node `cardLines` treats apart, as NODE_LABELS in src/languages/contract.ts names
/// them.
const FILE_LABEL: &str = "file";
const SETTING_LABEL: &str = "setting";
const SELECTOR_LABEL: &str = "selector";

/// The dead-code lists in the order their totals are written.
const DEAD_CODE_CATEGORIES: [&str; 4] = ["unused", "test-only", "file-local", "unwritten-table"];

const NO_ROWS: &[Value] = &[];

/// `String(value[key])`.
fn text(value: &Value, key: &str) -> String {
    display(value.get(key))
}

/// `String(value[key] ?? "?")`.
fn or_unknown(value: &Value, key: &str) -> String {
    match value.get(key) {
        None | Some(Value::Null) => "?".to_string(),
        some => display(some),
    }
}

/// `value[key]` as a list; empty when it is not one.
fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map_or(NO_ROWS, Vec::as_slice)
}

/// `value[key]` as a number; NaN when it is not one, so every comparison with it is false as with `undefined`.
fn number(value: &Value, key: &str) -> f64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(f64::NAN)
}

fn is(value: &Value, key: &str, wanted: &str) -> bool {
    value.get(key).and_then(Value::as_str) == Some(wanted)
}

/// `one` when `n === 1`, else `many`.
fn plural(n: f64, one: &'static str, many: &'static str) -> &'static str {
    if n == 1.0 { one } else { many }
}

/// `String(value[key]).padEnd(width)`, by UTF-16 length as JavaScript pads.
fn pad_end(text: String, width: usize) -> String {
    let length = utf16_len(&text);
    if length >= width {
        text
    } else {
        format!("{text}{}", " ".repeat(width - length))
    }
}

fn pad_start(text: String, width: usize) -> String {
    let length = utf16_len(&text);
    if length >= width {
        text
    } else {
        format!("{}{text}", " ".repeat(width - length))
    }
}

/// "calls written: 5 (3 resolved, 1 external, 1 unresolved)"; `detail` follows the unresolved count inside the brackets.
pub fn call_counts_text(calls: &Value, detail: &str) -> String {
    let total = number(calls, "resolved") + number(calls, "external") + number(calls, "unresolved");
    format!(
        "calls written: {} ({} resolved, {} external, {} unresolved{detail})",
        number_text(total),
        text(calls, "resolved"),
        text(calls, "external"),
        text(calls, "unresolved")
    )
}

/// "; unresolved calls by reason: indirect 12, not-stated 3"; "" when there are none.
pub fn unresolved_calls_text(counts: &[Value]) -> String {
    if counts.is_empty() {
        return String::new();
    }
    let parts: Vec<String> = counts
        .iter()
        .map(|c| format!("{} {}", text(c, "reason"), text(c, "calls")))
        .collect();
    format!("; unresolved calls by reason: {}", parts.join(", "))
}

/// "not read: Go 49 files; left out: dist/ 12 files; statements not parsed: 3", or "" when the graph reads everything.
pub fn not_read_summary(not_read: &Value) -> String {
    let count = |row: &Value| {
        format!(
            "{} {}",
            text(row, "files"),
            plural(number(row, "files"), "file", "files")
        )
    };
    let mut parts = Vec::new();
    let languages = list(not_read, "languages");
    if !languages.is_empty() {
        let named: Vec<String> = languages
            .iter()
            .map(|l| format!("{} {}", text(l, "name"), count(l)))
            .collect();
        parts.push(format!("not read: {}", named.join(", ")));
    }
    let left_out = list(not_read, "leftOut");
    if !left_out.is_empty() {
        let rules: Vec<String> = left_out
            .iter()
            .map(|l| format!("{} {}", text(l, "rule"), count(l)))
            .collect();
        parts.push(format!("left out: {}", rules.join(", ")));
    }
    if truthy(not_read.get("statements")) {
        parts.push(format!(
            "statements not parsed: {}",
            text(not_read, "statements")
        ));
    }
    parts.join("; ")
}

/// The lines for a lookup's note of what the graph does not read.
pub fn not_read_lines(note: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    let file = note.get("unreadFile");
    if let Some(file) = file.filter(|f| truthy(Some(f))) {
        lines.push(format!(
            "{} is in the graph, but the code graph does not read {}, so it has no symbols.",
            text(file, "path"),
            text(file, "language")
        ));
    }
    let languages = list(note, "unreadLanguages");
    if !languages.is_empty() && !truthy(file) {
        let named: Vec<String> = languages
            .iter()
            .map(|l| {
                format!(
                    "{} ({} {})",
                    text(l, "name"),
                    text(l, "files"),
                    plural(number(l, "files"), "file", "files")
                )
            })
            .collect();
        lines.push(format!(
            "The code graph does not read {}; what is there is not searched.",
            named.join(", ")
        ));
    }
    lines
}

/// The headline of an index: what was built from which commit, with its counts.
pub fn indexed_line(reference: &str, stats: &Value) -> String {
    let not_read = not_read_summary(stats.get("notRead").unwrap_or(&Value::Null));
    let commit: String = match stats.get("commit") {
        Some(Value::String(commit)) => {
            String::from_utf16_lossy(&commit.encode_utf16().take(12).collect::<Vec<_>>())
        }
        other => display(other),
    };
    let unresolved_imports = number(stats, "unresolvedImports");
    let not_parsed = number(stats, "notParsed");
    format!(
        "Indexed {reference} at {commit}: {} files, {} symbols, {} functions, {} references, {}, {} {} of the repo's own code not resolved to a file; parsed {}, reused {}; {} {} not parsed{}.",
        text(stats, "files"),
        text(stats, "symbols"),
        text(stats, "functions"),
        text(stats, "edges"),
        call_counts_text(
            stats.get("calls").unwrap_or(&Value::Null),
            &unresolved_calls_text(list(stats, "unresolvedCalls"))
        ),
        text(stats, "unresolvedImports"),
        plural(unresolved_imports, "import", "imports"),
        text(stats, "parsed"),
        text(stats, "reused"),
        text(stats, "notParsed"),
        plural(not_parsed, "file", "files"),
        if not_read.is_empty() {
            String::new()
        } else {
            format!("; {not_read}")
        }
    )
}

/// What a layer holds, as `code-graph stats` prints it.
pub fn stats_lines(stats: &Value) -> Vec<String> {
    let not_read = not_read_summary(stats.get("notRead").unwrap_or(&Value::Null));
    let unresolved_imports = number(stats, "unresolvedImports");
    let not_parsed = number(stats, "notParsed");
    let mut lines = vec![
        format!(
            "Built from {} at {}, by {} resolution.",
            text(stats, "commit"),
            text(stats, "builtAt"),
            text(stats, "strategy")
        ),
        format!(
            "{} files, {} symbols, {} functions, {} references; {} {} of the repo's own code not resolved to a file; {} {} not parsed.",
            text(stats, "files"),
            text(stats, "symbols"),
            text(stats, "functions"),
            text(stats, "references"),
            text(stats, "unresolvedImports"),
            plural(unresolved_imports, "import", "imports"),
            text(stats, "notParsed"),
            plural(not_parsed, "file", "files")
        ),
        format!(
            "{}.",
            call_counts_text(
                stats.get("calls").unwrap_or(&Value::Null),
                &unresolved_calls_text(list(stats, "unresolvedCalls"))
            )
        ),
    ];
    let languages: Vec<String> = list(stats, "languages")
        .iter()
        .map(|l| {
            let language = match l.get("language") {
                None | Some(Value::Null) => "no language".to_string(),
                some => display(some),
            };
            format!("{language} {}", text(l, "files"))
        })
        .collect();
    let languages = languages.join(", ");
    lines.push(format!(
        "Languages: {}.",
        if languages.is_empty() {
            "none"
        } else {
            &languages
        }
    ));
    if !not_read.is_empty() {
        let mut chars = not_read.chars();
        let first = chars.next().map(|c| c.to_uppercase().collect::<String>());
        lines.push(format!("{}{}.", first.unwrap_or_default(), chars.as_str()));
    }
    let notes = stats.get("notes").unwrap_or(&Value::Null);
    for note in list(notes, "actionable") {
        lines.push(format!("Note (actionable): {}", display(Some(note))));
    }
    for note in list(notes, "informational") {
        lines.push(format!("Note (informational): {}", display(Some(note))));
    }
    lines
}

pub fn map_lines(answer: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    let dirs = list(answer, "dirs");
    if dirs.is_empty() {
        lines.push(format!(
            "No directory {} in the graph.",
            text(answer, "root")
        ));
    }
    for dir in dirs {
        let summary = if truthy(dir.get("summary")) {
            format!("  {}", text(dir, "summary"))
        } else {
            String::new()
        };
        lines.push(format!(
            "{}/  ({} files){summary}",
            text(dir, "path"),
            text(dir, "fileCount")
        ));
        for file in list(dir, "files") {
            let symbols = if truthy(file.get("symbols")) {
                format!("  [{} symbols]", text(file, "symbols"))
            } else {
                String::new()
            };
            let summary = if truthy(file.get("summary")) {
                format!("  {}", text(file, "summary"))
            } else {
                String::new()
            };
            lines.push(format!("  {}{symbols}{summary}", text(file, "path")));
        }
    }
    if truthy(answer.get("truncated")) {
        lines.push("…cut short; pass a directory or a smaller --depth.".to_string());
    }
    lines
}

fn areas_tag(areas: Option<&Value>) -> String {
    match areas.and_then(Value::as_array) {
        Some(areas) if !areas.is_empty() => format!("  [{}]", join(areas, ", ")),
        _ => String::new(),
    }
}

fn hit_line(hit: &Value) -> String {
    let kind = text(hit, "kind");
    if kind == "symbol" {
        let signature = if truthy(hit.get("signature")) {
            format!("\n  {}", text(hit, "signature"))
        } else {
            String::new()
        };
        return format!(
            "{} {}  {}:{}{}{signature}",
            pad_end(text(hit, "symbolKind"), 9),
            text(hit, "qualifiedName"),
            text(hit, "path"),
            or_unknown(hit, "line"),
            areas_tag(hit.get("areas"))
        );
    }
    let summary = if truthy(hit.get("summary")) {
        format!("  {}", text(hit, "summary"))
    } else {
        String::new()
    };
    let areas = if kind == "file" {
        areas_tag(hit.get("areas"))
    } else {
        String::new()
    };
    format!("{} {}{areas}{summary}", pad_end(kind, 9), text(hit, "path"))
}

pub fn find_lines(answer: &Value) -> Vec<String> {
    let hits = list(answer, "hits");
    if hits.is_empty() {
        let mut lines = vec!["No matches.".to_string()];
        lines.extend(not_read_lines(answer));
        return lines;
    }
    let mut lines: Vec<String> = hits.iter().map(hit_line).collect();
    let common = list(answer, "onlyCommonWords");
    if !common.is_empty() {
        lines.push(format!(
            "Each of these hits matches just one word of the query, and one that much of the repo holds ({}): search again with a name or a rarer word.",
            join(common, ", ")
        ));
    }
    lines
}

/// A row's lines, `12, 15, 20 (+30 more)`, or `?` when none is known.
fn lines_text(row: &Value) -> String {
    let lines = list(row, "lines");
    if lines.is_empty() {
        return "?".to_string();
    }
    let more = if number(row, "moreLines") > 0.0 {
        format!(" (+{} more)", text(row, "moreLines"))
    } else {
        String::new()
    };
    format!("{}{more}", join(lines, ", "))
}

/// A titled list of rows, each made by `line`, with how many were left out past the cap.
fn list_lines(
    title: &str,
    rows: &[Value],
    more: f64,
    line: impl Fn(&Value) -> String,
) -> Vec<String> {
    if rows.is_empty() {
        return Vec::new();
    }
    let mut lines = vec![format!("  {title}:")];
    lines.extend(rows.iter().map(|row| format!("    {}", line(row))));
    if more > 0.0 {
        lines.push(format!("    …and {} more", number_text(more)));
    }
    lines
}

/// Where a listed call goes: its definition's file, external, or unresolved.
fn callee_where(callee: &Value) -> String {
    match callee.get("target") {
        Some(target) if truthy(Some(target)) => text(target, "path"),
        _ if is(callee, "state", "external") => "external".to_string(),
        _ => "unresolved".to_string(),
    }
}

fn reference(row: &Value) -> String {
    format!(
        "{}  {}:{}{}",
        text(row, "qualifiedName"),
        text(row, "path"),
        lines_text(row),
        through(row)
    )
}

/// The run of a script, or the read of a file as text, a row goes through; nothing when it has none.
fn through(row: &Value) -> String {
    if row.get("through").is_some() {
        format!("  ({})", text(row, "through"))
    } else {
        String::new()
    }
}

/// What a listed reference does to a file, when it is no call.
fn file_use(callee: &Value) -> &'static str {
    match callee.get("edge").and_then(Value::as_str) {
        Some("runs") => "  (runs it)",
        Some("reads_file") => "  (reads it as text)",
        _ => "",
    }
}

/// The test files whose load of a module, or start of a process, could not be followed.
fn not_followed_lines(answer: &Value, tested: &str) -> Vec<String> {
    let Some(not_followed) = answer.get("notFollowed") else {
        return Vec::new();
    };
    let more = number(not_followed, "more");
    let mut lines = vec![format!(
        "These test files load a module or start a process by a path the graph could not follow, so they may test {tested}:"
    )];
    lines.extend(
        list(not_followed, "files")
            .iter()
            .map(|f| format!("  {}:{}", text(f, "path"), or_unknown(f, "line"))),
    );
    if more > 0.0 {
        lines.push(format!("  …and {} more.", text(not_followed, "more")));
    }
    lines
}

fn setting_reader_lines(card: &Value, more: &Value) -> Vec<String> {
    let readers = list(card, "settingReaders");
    if readers.is_empty() {
        return vec!["  read by: no read of it or of a key below it is proven; code may still read it in a way the graph does not prove.".to_string()];
    }
    list_lines("read by", readers, number(more, "settingReaders"), |r| {
        format!(
            "{}  {}:{}  key {}",
            text(r, "qualifiedName"),
            text(r, "path"),
            lines_text(r),
            text(r, "key")
        )
    })
}

/// Who uses a selector: the markup that names it by a must edge, then, apart, the markup that may
/// mean it or another stylesheet's selector of its name. With neither, that the graph links none.
fn selector_user_lines(card: &Value, more: &Value) -> Vec<String> {
    let users = list(card, "callers");
    let may_users = list(card, "possibleCallers");
    if users.is_empty() && may_users.is_empty() {
        return vec!["  used by: the graph links no markup or code to a selector; search the files for its name.".to_string()];
    }
    let mut lines = list_lines("used by", users, number(more, "callers"), reference);
    lines.extend(list_lines(
        "possible users",
        may_users,
        number(more, "possibleCallers"),
        |r| {
            format!(
                "{}  {} ({})",
                reference(r),
                text(r, "label"),
                text(r, "rule")
            )
        },
    ));
    lines
}

pub fn card_lines(card: &Value) -> Vec<String> {
    let symbol = card.get("symbol").unwrap_or(&Value::Null);
    let more = card.get("more").unwrap_or(&Value::Null);
    let mut lines = vec![format!(
        "{} {}  {}:{}-{}",
        text(symbol, "kind"),
        text(symbol, "qualifiedName"),
        text(symbol, "path"),
        or_unknown(symbol, "startLine"),
        or_unknown(symbol, "endLine")
    )];
    if truthy(symbol.get("signature")) && !is(symbol, "kind", FILE_LABEL) {
        lines.push(format!("  {}", text(symbol, "signature")));
    }
    let areas = list(card, "areas");
    if !areas.is_empty() {
        lines.push(format!("  areas: {}", join(areas, ", ")));
    }
    if is(symbol, "kind", SETTING_LABEL) {
        // A key is no call's or import's target and calls nothing: its readers stand in those sections' place.
        lines.extend(setting_reader_lines(card, more));
    } else if is(symbol, "kind", SELECTOR_LABEL) {
        lines.extend(selector_user_lines(card, more));
    } else {
        lines.extend(list_lines(
            "called by",
            list(card, "callers"),
            number(more, "callers"),
            reference,
        ));
        lines.extend(list_lines(
            "members called by",
            list(card, "memberCallers"),
            number(more, "memberCallers"),
            |r| {
                let rest = if number(r, "moreMembers") > 0.0 {
                    format!(" (+{} more)", text(r, "moreMembers"))
                } else {
                    String::new()
                };
                format!(
                    "{}  calls {}{rest}",
                    reference(r),
                    join(list(r, "members"), ", ")
                )
            },
        ));
        lines.extend(list_lines(
            "used as a type by",
            list(card, "typeUsers"),
            number(more, "typeUsers"),
            reference,
        ));
        lines.extend(list_lines(
            "imported by",
            list(card, "importers"),
            number(more, "importers"),
            |r| format!("{}{}", reference(r), type_only_text(r)),
        ));
        let calls: Vec<&Value> = list(card, "callees")
            .iter()
            .filter(|c| !is(c, "edge", "imports"))
            .collect();
        if !calls.is_empty() {
            lines.push("  calls:".to_string());
            lines.extend(calls.iter().map(|c| {
                format!(
                    "    {}  {}  at {}{}",
                    text(c, "name"),
                    callee_where(c),
                    lines_text(c),
                    file_use(c)
                )
            }));
        }
        if number(more, "callees") > 0.0 {
            lines.push(format!("    …and {} more", text(more, "callees")));
        }
        lines.extend(list_lines(
            "possible callers",
            list(card, "possibleCallers"),
            number(more, "possibleCallers"),
            |r| {
                format!(
                    "{}  {} ({})",
                    reference(r),
                    text(r, "label"),
                    text(r, "rule")
                )
            },
        ));
        lines.extend(list_lines(
            "possible callees",
            list(card, "possibleCallees"),
            number(more, "possibleCallees"),
            |r| {
                format!(
                    "{}  {}  at {}  {} ({})",
                    text(r, "qualifiedName"),
                    text(r, "path"),
                    lines_text(r),
                    text(r, "label"),
                    text(r, "rule")
                )
            },
        ));
        // A settings file's card lists the readers of its keys; any other file or symbol has none.
        if !list(card, "settingReaders").is_empty() {
            lines.extend(setting_reader_lines(card, more));
        }
    }
    lines.extend(list_lines(
        "tables it writes are read by",
        list(card, "tableReaders"),
        number(more, "tableReaders"),
        |r| format!("{}  table {}", reference(r), text(r, "table")),
    ));
    lines.extend(list_lines(
        "settings it reads",
        list(card, "settingsRead"),
        number(more, "settingsRead"),
        |r| {
            format!(
                "{}  {}:{}  read at {}",
                text(r, "name"),
                text(r, "path"),
                or_unknown(r, "line"),
                lines_text(r)
            )
        },
    ));
    let calls = card.get("calls").unwrap_or(&Value::Null);
    if number(calls, "resolved") + number(calls, "external") + number(calls, "unresolved") > 0.0 {
        lines.push(format!("  {}", call_counts_text(calls, "")));
    }
    if truthy(card.get("callsNote")) {
        lines.push(format!("  {}", text(card, "callsNote")));
    }
    let tests = list(card, "tests");
    if !tests.is_empty() {
        lines.push("  tests:".to_string());
        let ways = list(card, "testsThrough");
        lines.extend(tests.iter().map(|t| {
            let way = ways.iter().find(|way| way.get("test") == Some(t));
            format!(
                "    {}{}",
                display(Some(t)),
                way.map(through).unwrap_or_default()
            )
        }));
    }
    lines.extend(
        not_followed_lines(card, "it")
            .iter()
            .map(|line| format!("  {line}")),
    );
    let unresolved = card.get("unresolved").unwrap_or(&Value::Null);
    if number(unresolved, "count") > 0.0 {
        lines.push(format!(
            "  {} unresolved references name it but are not proven to mean it.",
            text(unresolved, "count")
        ));
    }
    let concepts = list(card, "concepts");
    if !concepts.is_empty() {
        lines.push(format!("  concepts: {}", concepts_text(concepts)));
    }
    lines
}

fn concepts_text(concepts: &[Value]) -> String {
    concepts
        .iter()
        .map(|c| format!("{} ({})", text(c, "name"), text(c, "status")))
        .collect::<Vec<_>>()
        .join(", ")
}

/// The calls to a name that lead to no code of the project, by call state, each state's callers capped;
/// `beside_cards` when code that has the name only nested or in another case is given before them.
fn calls_to_lines(calls: &Value, beside_cards: bool) -> Vec<String> {
    let states = list(calls, "states");
    let counts: Vec<String> = states
        .iter()
        .map(|s| format!("{} {}", text(s, "state"), text(s, "count")))
        .collect();
    let name = text(calls, "name");
    let times = format!(
        "{} {}",
        text(calls, "total"),
        plural(number(calls, "total"), "time", "times")
    );
    let counts = counts.join(", ");
    let mut lines = vec![if beside_cards {
        format!(
            "The project also calls {name} {times} where the graph finds no code for the call ({counts}):"
        )
    } else {
        format!("No symbol {name} is defined; the project calls it {times} ({counts}):")
    }];
    for state in states {
        lines.extend(list_lines(
            &format!("{} ({})", text(state, "state"), text(state, "count")),
            list(state, "callers"),
            number(state, "more"),
            reference,
        ));
    }
    lines
}

pub fn symbol_lines(answer: &Value) -> Vec<String> {
    let cards = list(answer, "cards");
    let calls = answer.get("callsTo").filter(|c| truthy(Some(c)));
    let mut lines = if !cards.is_empty() {
        cards.iter().flat_map(card_lines).collect()
    } else if let Some(calls) = calls {
        calls_to_lines(calls, false)
    } else {
        let mut lines = vec![if truthy(answer.get("unreadFile")) {
            "No symbols.".to_string()
        } else {
            "No such symbol or file.".to_string()
        }];
        lines.extend(not_read_lines(answer));
        lines
    };
    if number(answer, "more") > 0.0 {
        lines.push(format!(
            "…and {} more with that name; pass --path.",
            text(answer, "more")
        ));
    }
    for named in list(answer, "constructors") {
        lines.push(format!(
            "Left out {} {} of that name; look up {} to see {}.",
            text(named, "count"),
            plural(number(named, "count"), "constructor", "constructors"),
            text(named, "qualifiedName"),
            plural(number(named, "count"), "it", "them")
        ));
    }
    let left_out = number(answer, "leftOut");
    if left_out > 0.0 {
        lines.push(format!(
            "Left out {} {} of that name; pass --path <file> or write path#name to see one, and code-graph find to list them.",
            text(answer, "leftOut"),
            plural(
                left_out,
                "selector or settings key",
                "selectors and settings keys"
            )
        ));
    }
    if let Some(calls) = calls
        && !cards.is_empty()
    {
        lines.extend(calls_to_lines(calls, true));
    }
    lines.extend(nearest_lines(answer));
    lines
}

pub fn scope_lines(answer: &Value) -> Vec<String> {
    let file_line = |f: &Value| {
        format!(
            "  {}  ({}){}",
            text(f, "path"),
            join(list(f, "via"), ", "),
            areas_tag(f.get("areas"))
        )
    };
    let files = list(answer, "files");
    let tests = list(answer, "tests");
    let mut lines = vec![if files.is_empty() {
        "No files in scope.".to_string()
    } else {
        "Files:".to_string()
    }];
    lines.extend(files.iter().map(file_line));
    if !tests.is_empty() {
        lines.push("Tests:".to_string());
        lines.extend(tests.iter().map(file_line));
    }
    let in_product_files = list(answer, "productFileTests");
    if !in_product_files.is_empty() {
        lines.push("Tests in product files:".to_string());
        lines.extend(in_product_files.iter().map(|t| {
            format!(
                "  {}  ({}){}",
                text(t, "test"),
                join(list(t, "via"), ", "),
                areas_tag(t.get("areas"))
            )
        }));
    }
    if files.is_empty() && tests.is_empty() {
        lines.extend(not_read_lines(answer));
    }
    let anchors = list(answer, "unresolvedAnchors");
    if !anchors.is_empty() {
        lines.push(format!("Not found: {}", join(anchors, ", ")));
        for suggestion in list(answer, "anchorSuggestions") {
            lines.push(format!("  {}, nearest:", text(suggestion, "anchor")));
            lines.extend(list(suggestion, "nearest").iter().map(|n| {
                let name = text(n, "qualifiedName");
                let path = text(n, "path");
                let at = if path == name {
                    String::new()
                } else {
                    format!("  {path}")
                };
                format!("    {} {name}{at}", pad_end(text(n, "kind"), 9))
            }));
        }
    }
    let not_widened = number(answer, "folderFilesNotWidened");
    if not_widened > 0.0 {
        lines.push(format!(
            "Not widened: {} {} of the anchored folders, listed without {} callers, importers and tests; anchor one to widen it.",
            text(answer, "folderFilesNotWidened"),
            plural(not_widened, "file", "files"),
            plural(not_widened, "its", "their")
        ));
    }
    let concepts = list(answer, "concepts");
    if !concepts.is_empty() {
        lines.push(format!("Concepts: {}", concepts_text(concepts)));
    }
    lines
}

/// The edges between areas: the file pairs with their sample edges, or the counts by area, with the page and the totals,
/// then the answer's note when no area is declared.
pub fn area_edges_lines(answer: &Value) -> Vec<String> {
    let mut lines = area_edge_counts_lines(answer);
    if let Some(note) = answer.get("note") {
        lines.push(display(Some(note)));
    }
    lines
}

/// The mark of an import that takes a type alone; nothing for any other row.
fn type_only_text(row: &Value) -> &'static str {
    if truthy(row.get("typeOnly")) {
        "  type-only"
    } else {
        ""
    }
}

/// The files of one side of the edges between areas, named with the type of code asked of them.
fn code_type_text(answer: &Value, key: &str) -> String {
    match answer.get(key) {
        None => String::new(),
        code_type => format!(" ({} files)", display(code_type)),
    }
}

fn area_edge_counts_lines(answer: &Value) -> Vec<String> {
    let kinds = match (answer.get("imports"), answer.get("kind")) {
        (Some(imports), _) => format!("{} imports", display(Some(imports))),
        (None, Some(Value::Null)) => "calls and imports".to_string(),
        (None, kind) => format!("{}s", display(kind)),
    };
    let from_code_type = code_type_text(answer, "fromCodeType");
    let to_code_type = code_type_text(answer, "toCodeType");
    let edges = format!(
        "{} {}",
        text(answer, "edges"),
        plural(number(answer, "edges"), "edge", "edges")
    );
    let view = text(answer, "view");
    let pairs = list(answer, "pairs");
    let rows = list(answer, "rows");
    let shown = if view == "pairs" {
        pairs.len()
    } else {
        rows.len()
    };
    let total = number(answer, "total");
    let offset = number(answer, "offset");
    let page = if total > shown as f64 {
        let showing = if shown == 0 {
            "none".to_string()
        } else {
            format!(
                "{}-{}",
                number_text(offset + 1.0),
                number_text(offset + shown as f64)
            )
        };
        format!(
            "; showing {showing} of {} (--offset, --limit)",
            text(answer, "total")
        )
    } else {
        String::new()
    };
    if view == "pairs" {
        let mut lines = vec![format!(
            "{kinds} from {}{from_code_type} to {}{to_code_type}: {edges} in {} file {}{page}",
            text(answer, "from"),
            text(answer, "to"),
            text(answer, "total"),
            plural(total, "pair", "pairs")
        )];
        for pair in pairs {
            lines.push(format!(
                "  {} -> {}  ({})",
                text(pair, "source"),
                text(pair, "target"),
                text(pair, "count")
            ));
            lines.extend(list(pair, "samples").iter().map(|e| {
                format!(
                    "    {} {} -> {}  line {}{}",
                    pad_end(text(e, "kind"), 6),
                    text(e, "caller"),
                    text(e, "callee"),
                    or_unknown(e, "line"),
                    type_only_text(e)
                )
            }));
            if number(pair, "more") > 0.0 {
                lines.push(format!("    …and {} more", text(pair, "more")));
            }
        }
        return lines;
    }
    if view == "matrix" {
        let code_types: String = [("from", "fromCodeType"), ("to", "toCodeType")]
            .iter()
            .filter_map(|(end, key)| {
                Some(format!(", {end} {} files", display(Some(answer.get(key)?))))
            })
            .collect();
        if total == 0.0 {
            return vec![format!("No {kinds} between areas{code_types}.")];
        }
        let mut lines = vec![format!("{kinds} between areas{code_types}: {edges}{page}")];
        lines.extend(rows.iter().map(|row| {
            format!(
                "  {} -> {}  {}",
                text(row, "from"),
                text(row, "to"),
                text(row, "count")
            )
        }));
        return lines;
    }
    let from = view == "from";
    let mut lines = vec![if from {
        format!(
            "{kinds} from {}{from_code_type} to other areas{to_code_type}: {edges}{page}",
            text(answer, "from")
        )
    } else {
        format!(
            "{kinds} into {}{to_code_type} from other areas{from_code_type}: {edges}{page}",
            text(answer, "to")
        )
    }];
    lines.extend(rows.iter().map(|row| {
        let area = match row.get("area") {
            None | Some(Value::Null) => "(no area)".to_string(),
            area => display(area),
        };
        format!(
            "  {} {area}  {}",
            if from { "to" } else { "from" },
            text(row, "count")
        )
    }));
    lines
}

/// The unresolved calls of one page: a headline with the totals, then each group with its names or reasons and its call sites.
pub fn unresolved_lines(answer: &Value) -> Vec<String> {
    if number(answer, "totalCalls") == 0.0 {
        return vec!["No unresolved calls.".to_string()];
    }
    let groups = list(answer, "groups");
    let offset = number(answer, "offset");
    let shown = if groups.is_empty() {
        "none on this page".to_string()
    } else {
        format!(
            "{} to {}",
            number_text(offset + 1.0),
            number_text(offset + groups.len() as f64)
        )
    };
    let mut lines = vec![format!(
        "Unresolved calls: {} in {} {} by {}; showing {shown}.",
        text(answer, "totalCalls"),
        text(answer, "totalGroups"),
        plural(number(answer, "totalGroups"), "group", "groups"),
        text(answer, "by")
    )];
    let site = |s: &Value| {
        format!(
            "{}  {}:{}{}",
            text(s, "caller"),
            text(s, "path"),
            or_unknown(s, "line"),
            if s.get("kind").is_some() {
                " (read, not a call)"
            } else {
                ""
            }
        )
    };
    let by_reason = is(answer, "by", "reason");
    for group in groups {
        let head = if by_reason { "reason" } else { "name" };
        lines.push(format!(
            "{}  {} {}",
            text(group, head),
            text(group, "calls"),
            plural(number(group, "calls"), "call", "calls")
        ));
        if by_reason {
            let names: Vec<String> = list(group, "names")
                .iter()
                .map(|n| format!("{} {}", text(n, "name"), text(n, "calls")))
                .collect();
            let more = if number(group, "moreNames") > 0.0 {
                format!(" (+{} more)", text(group, "moreNames"))
            } else {
                String::new()
            };
            lines.push(format!("  names: {}{more}", names.join(", ")));
        } else {
            let reasons: Vec<String> = list(group, "reasons")
                .iter()
                .map(|r| format!("{} {}", text(r, "reason"), text(r, "calls")))
                .collect();
            lines.push(format!("  reasons: {}", reasons.join(", ")));
        }
        lines.extend(list_lines(
            "called at",
            list(group, "sites"),
            number(group, "more"),
            site,
        ));
    }
    if answer.get("nextOffset").is_some() {
        lines.push(format!(
            "…more groups; pass --offset {}.",
            text(answer, "nextOffset")
        ));
    }
    lines
}

/// Each group under its key and count, its members by qualified name, kind and place, and how many groups are past this page.
pub fn duplicates_lines(answer: &Value) -> Vec<String> {
    let groups = list(answer, "groups");
    if groups.is_empty() {
        return vec![if number(answer, "total") == 0.0 {
            "No duplicates.".to_string()
        } else {
            format!(
                "No groups past {}; there are {}.",
                text(answer, "offset"),
                text(answer, "total")
            )
        }];
    }
    let mut lines = Vec::new();
    for group in groups {
        let what = if is(group, "by", "name") {
            format!("name {} ({})", text(group, "key"), text(group, "family"))
        } else {
            format!("signature {}", text(group, "key"))
        };
        let same = if number(group, "sameBody") > 0.0 {
            format!(
                ", {} sharing a body of {} line{}",
                text(group, "sameBody"),
                text(group, "bodyLines"),
                if number(group, "bodyLines") == 1.0 {
                    ""
                } else {
                    "s"
                }
            )
        } else {
            String::new()
        };
        lines.push(format!("{what}: {}{same}", text(group, "count")));
        for m in list(group, "members") {
            lines.push(format!(
                "  {} {}  {}:{}-{}",
                pad_end(text(m, "kind"), 9),
                text(m, "qualifiedName"),
                text(m, "path"),
                or_unknown(m, "startLine"),
                or_unknown(m, "endLine")
            ));
        }
        if number(group, "more") > 0.0 {
            lines.push(format!("  …and {} more", text(group, "more")));
        }
    }
    if number(answer, "more") > 0.0 {
        lines.push(format!(
            "…{} more groups; pass --offset {}.",
            text(answer, "more"),
            number_text(number(answer, "offset") + groups.len() as f64)
        ));
    }
    lines
}

/// The dead-code listing: the totals per list, how many symbols test-only leaves out, then this page's rows under their list, each with the unresolved calls of its name.
pub fn dead_lines(answer: &Value) -> Vec<String> {
    let totals = answer.get("totals").unwrap_or(&Value::Null);
    let counts: Vec<String> = DEAD_CODE_CATEGORIES
        .iter()
        .map(|category| format!("{category} {}", text(totals, category)))
        .collect();
    let mut lines = vec![
        format!("Totals: {}", counts.join(", ")),
        format!(
            "Left out of test-only: {} (an unresolved use in production code may name them or a caller of them)",
            text(answer, "testOnlyLeftOut")
        ),
        format!(
            "Lines of code: {} (every page)",
            text(answer, "totalLineCount")
        ),
    ];
    if number(answer, "unusedLeftOut") > 0.0 {
        lines.push(format!(
            "Left out of unused: {} (methods an unresolved use may call through an interface or an abstract class)",
            text(answer, "unusedLeftOut")
        ));
    }
    if number(answer, "outsideBaseLeftOut") > 0.0 {
        lines.push(format!(
            "Left out for a base outside the repo: {} (methods the base class may call)",
            text(answer, "outsideBaseLeftOut")
        ));
    }
    if number(answer, "unwrittenTablesHeldBack") > 0.0 {
        lines.push(format!(
            "Held back from unwritten-table: {} (production code writes a table whose name it makes at run time)",
            text(answer, "unwrittenTablesHeldBack")
        ));
    }
    let rows = list(answer, "rows");
    if rows.is_empty() {
        lines.push("No rows.".to_string());
    }
    let mut heading = String::new();
    for row in rows {
        let category = text(row, "category");
        if category != heading {
            lines.push(format!("{category}:"));
            heading = category;
        }
        let place = format!("  {}:{}", text(row, "path"), or_unknown(row, "line"));
        let same_name = number(row, "unresolvedSameName");
        let unresolved = if same_name == 0.0 {
            String::new()
        } else {
            format!(
                "  ({} unresolved {} its name)",
                text(row, "unresolvedSameName"),
                plural(same_name, "use shares", "uses share")
            )
        };
        let line_count = number(row, "lineCount");
        let size = if line_count > 0.0 {
            format!(
                "  {} {}",
                text(row, "lineCount"),
                plural(line_count, "line", "lines")
            )
        } else {
            String::new()
        };
        // The list says every other class but production's, which is no news.
        let class = if is(row, "reachability", "test-only-chain") {
            "  test-only chain"
        } else if is(row, "reachability", "re-export-only") {
            "  re-export only"
        } else {
            ""
        };
        lines.push(format!(
            "  {} {}{place}{unresolved}{size}{class}",
            pad_end(text(row, "kind"), 11),
            text(row, "qualifiedName")
        ));
    }
    if number(answer, "more") > 0.0 {
        lines.push(format!(
            "…and {} more; pass --offset {}.",
            text(answer, "more"),
            number_text(number(answer, "offset") + rows.len() as f64)
        ));
    }
    lines
}

/// The lines after a page's rows: how many follow, and the offset of the next page.
fn next_page_line(answer: &Value) -> Option<String> {
    (number(answer, "more") > 0.0).then(|| {
        format!(
            "…and {} more of {}; pass --offset {}.",
            text(answer, "more"),
            text(answer, "total"),
            text(answer, "nextOffset")
        )
    })
}

/// The concepts, whole or by name alone, the files none is anchored in, or the anchors no product
/// code calls, by the list the answer has.
pub fn concept_list_lines(answer: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    if answer.get("files").is_some() {
        let files = list(answer, "files");
        lines.push(format!("Files with no concept: {}", text(answer, "total")));
        if truthy(answer.get("note")) {
            lines.push(text(answer, "note"));
        }
        lines.extend(
            files
                .iter()
                .map(|file| format!("  {}", display(Some(file)))),
        );
    } else if answer.get("anchors").is_some() {
        lines.push(format!(
            "Anchors with no product caller: {}",
            text(answer, "total")
        ));
        for row in list(answer, "anchors") {
            lines.push(format!(
                "  {}  {}  {}:{}  {} unresolved of its name  concepts: {}",
                pad_end(text(row, "reachability"), 15),
                text(row, "qualifiedName"),
                text(row, "path"),
                or_unknown(row, "line"),
                text(row, "unresolvedSameName"),
                join(list(row, "concepts"), ", ")
            ));
        }
        let not_judged = answer.get("notJudged").unwrap_or(&Value::Null);
        lines.push(format!(
            "Not judged: {} on a file, {} gone, {} in test code or no function, method or class, {} an unproven use may reach",
            text(not_judged, "files"),
            text(not_judged, "gone"),
            text(not_judged, "otherKinds"),
            text(not_judged, "unproven")
        ));
        lines.push(text(answer, "note"));
    } else {
        let concepts = list(answer, "concepts");
        if truthy(answer.get("note")) {
            lines.push(text(answer, "note"));
        } else if concepts.is_empty() {
            lines.push("No concepts.".to_string());
        }
        for concept in concepts {
            let anchors = list(concept, "anchors");
            let count = concept
                .get("anchorCount")
                .and_then(Value::as_f64)
                .unwrap_or(anchors.len() as f64);
            lines.push(format!(
                "{}  ({}, {}, {} {})",
                text(concept, "name"),
                text(concept, "kind"),
                text(concept, "status"),
                number_text(count),
                plural(count, "anchor", "anchors")
            ));
            if concept.get("body").is_none() {
                continue;
            }
            lines.extend(
                text(concept, "body")
                    .lines()
                    .map(|line| format!("  {line}")),
            );
            for anchor in anchors {
                let name = text(anchor, "qualifiedName");
                let symbol = if name.is_empty() {
                    name
                } else {
                    format!("#{name}")
                };
                let gone = if truthy(anchor.get("present")) {
                    ""
                } else {
                    "  gone"
                };
                lines.push(format!("  - {}{symbol}{gone}", text(anchor, "path")));
            }
            if truthy(concept.get("designPage")) {
                lines.push(format!("  design: {}", text(concept, "designPage")));
            }
        }
    }
    lines.extend(next_page_line(answer));
    lines
}

/// A row's purpose and the patterns that say what it holds, each kind on its own line.
fn purpose_lines(row: &Value) -> Vec<String> {
    let mut lines = vec![format!("  {}", text(row, "purpose"))];
    for key in ["include", "exclude"] {
        let patterns = list(row, key);
        if !patterns.is_empty() {
            lines.push(format!("  {key}: {}", join(patterns, ", ")));
        }
    }
    lines
}

/// Each area with its rule, the symbols it holds by name and whether it still matches, then the files in none.
pub fn area_list_lines(answer: &Value) -> Vec<String> {
    let areas = list(answer, "areas");
    let mut lines = Vec::new();
    for area in areas {
        let files = number(area, "files");
        lines.push(format!(
            "{}  ({}{}, {} {})",
            text(area, "name"),
            if truthy(area.get("builtin")) {
                "built in, "
            } else {
                ""
            },
            text(area, "status"),
            number_text(files),
            plural(files, "file", "files")
        ));
        if truthy(area.get("statusReason")) {
            lines.push(format!("  status: {}", text(area, "statusReason")));
        }
        lines.extend(purpose_lines(area));
        if truthy(area.get("parent")) {
            lines.push(format!("  parent: {}", text(area, "parent")));
        }
        for symbol in list(area, "symbols") {
            let gone = if truthy(symbol.get("gone")) {
                "  gone"
            } else {
                ""
            };
            lines.push(format!(
                "  - {}#{}{gone}",
                text(symbol, "path"),
                text(symbol, "name")
            ));
        }
    }
    if truthy(answer.get("note")) {
        lines.push(text(answer, "note"));
    }
    let unplaced = answer.get("unplaced").unwrap_or(&Value::Null);
    let files = list(unplaced, "files");
    lines.push(format!("Files in no area: {}", text(unplaced, "count")));
    lines.extend(
        files
            .iter()
            .map(|file| format!("  {}", display(Some(file)))),
    );
    let more = number(unplaced, "count") - files.len() as f64;
    if more > 0.0 {
        lines.push(format!("  …and {} more", number_text(more)));
    }
    lines
}

/// Each named database with the files whose statements create its tables.
pub fn database_list_lines(answer: &Value) -> Vec<String> {
    let databases = list(answer, "databases");
    if databases.is_empty() {
        return vec![
            "No named database is declared; add one with `code-graph database set <name> --purpose <text> --include <glob>`."
                .to_string(),
        ];
    }
    databases
        .iter()
        .flat_map(|database| {
            let mut lines = vec![text(database, "name")];
            lines.extend(purpose_lines(database));
            lines
        })
        .collect()
}

fn node_text(node: &Value) -> String {
    format!(
        "{}  {}:{}",
        text(node, "qualifiedName"),
        text(node, "path"),
        or_unknown(node, "line")
    )
}

/// A name that resolved to no single symbol: its candidates, or the nearest names.
fn miss_lines(miss: &Value) -> Vec<String> {
    if let Some(candidates) = miss.get("candidates") {
        let candidates = candidates.as_array().map_or(NO_ROWS, Vec::as_slice);
        let mut lines = vec![format!(
            "{} names {} symbols; pick one with --path <file> or path#name:",
            text(miss, "name"),
            candidates.len()
        )];
        lines.extend(
            candidates
                .iter()
                .map(|c| format!("  {} {}", pad_end(text(c, "kind"), 9), node_text(c))),
        );
        return lines;
    }
    let mut lines = vec![format!(
        "No symbol or file {} in the graph.",
        text(miss, "name")
    )];
    lines.extend(nearest_lines(miss));
    lines
}

/// The nearest names of an answer that has them.
fn nearest_lines(answer: &Value) -> Vec<String> {
    if answer.get("nearest").is_none() {
        return Vec::new();
    }
    let names = list(answer, "nearest").iter().map(|n| {
        format!(
            "  {} {}  {}",
            pad_end(text(n, "kind"), 9),
            text(n, "qualifiedName"),
            text(n, "path")
        )
    });
    std::iter::once("Nearest names:".to_string())
        .chain(names)
        .collect()
}

fn test_line(test: &Value) -> String {
    let reaches = test.get("reaches").unwrap_or(&Value::Null);
    format!(
        "  {}  depth {}, reaches {}  {}{}",
        text(test, "test"),
        text(test, "depth"),
        text(reaches, "qualifiedName"),
        text(reaches, "path"),
        through(test)
    )
}

pub fn impact_lines(answer: &Value) -> Vec<String> {
    let symbol = match answer.get("symbol") {
        None | Some(Value::Null) => {
            return miss_lines(answer.get("miss").unwrap_or(&Value::Null));
        }
        Some(symbol) => symbol,
    };
    let caller_line = |c: &Value| {
        // A run of a script is no call, nor is a use of a type or of data.
        let data_use = text(c, "dataUse");
        let (verb, rest) = if c.get("through").is_some() {
            ("runs", "")
        } else if c.get("dataUse").is_some() {
            let verb = data_use
                .strip_prefix(&format!("{} ", text(c, "qualifiedName")))
                .and_then(|rest| rest.strip_suffix(&format!(" {}", text(c, "calls"))));
            (verb.unwrap_or("uses"), "")
        } else if c.get("typeUse").is_some() {
            ("uses", " as a type")
        } else {
            ("calls", "")
        };
        format!(
            "  {}  {}  {}:{}  {verb} {}{rest}",
            pad_start(text(c, "depth"), 2),
            text(c, "qualifiedName"),
            text(c, "path"),
            or_unknown(c, "callLine"),
            text(c, "calls")
        )
    };
    let depth = match answer.get("depth") {
        Some(Value::Null) => String::new(),
        depth => format!(", to depth {}", display(depth)),
    };
    let offset = number(answer, "offset");
    let mut lines = vec![
        format!(
            "Impact of {} {}{depth}:",
            text(symbol, "kind"),
            node_text(symbol)
        ),
        format!("Callers ({}):", text(answer, "total")),
    ];
    if number(answer, "total") == 0.0 {
        lines.push("  none proven".to_string());
    }
    let callers = list(answer, "callers");
    lines.extend(callers.iter().map(caller_line));
    if number(answer, "more") > 0.0 {
        lines.push(format!(
            "  …and {} more; pass --offset {}.",
            text(answer, "more"),
            number_text(offset + callers.len() as f64)
        ));
    }
    if answer.get("possibleCallers").is_some() {
        let may_callers = list(answer, "possibleCallers");
        lines.push(format!(
            "Possible callers, reached only through a possible, unproven call ({}):",
            text(answer, "possibleTotal")
        ));
        lines.extend(
            may_callers
                .iter()
                .map(|c| format!("{}  [{}]", caller_line(c), text(c, "label"))),
        );
        let may_more = match answer.get("possibleMore") {
            None | Some(Value::Null) => 0.0,
            Some(more) => more.as_f64().unwrap_or(f64::NAN),
        };
        if may_more > 0.0 {
            lines.push(format!(
                "  …and {} more; pass --offset {}.",
                text(answer, "possibleMore"),
                number_text(offset + may_callers.len() as f64)
            ));
        }
    }
    let tests = list(answer, "tests");
    let more_tests = |field: &str, shown: usize| {
        let more = answer.get(field).and_then(Value::as_f64).unwrap_or(0.0);
        (more > 0.0).then(|| {
            format!(
                "  …and {} more; pass --offset {}.",
                number_text(more),
                number_text(offset + shown as f64)
            )
        })
    };
    lines.push(format!("Tests ({}):", text(answer, "testTotal")));
    if number(answer, "testTotal") == 0.0 {
        lines.push("  none found".to_string());
    }
    lines.extend(tests.iter().map(test_line));
    lines.extend(more_tests("testMore", tests.len()));
    let may_test_total = answer.get("possibleTestTotal").and_then(Value::as_f64);
    if may_test_total.is_some_and(|total| total > 0.0) {
        let may_tests = list(answer, "possibleTests");
        lines.push(format!(
            "Possible tests ({}):",
            text(answer, "possibleTestTotal")
        ));
        lines.extend(may_tests.iter().map(test_line));
        lines.extend(more_tests("possibleTestMore", may_tests.len()));
    }
    if answer.get("unreachable").is_some() {
        lines.extend(unreachable_lines(answer, &more_tests));
    }
    lines
}

/// What the symbol's removal leaves without a use; `more` gives the line on what follows a page.
fn unreachable_lines(answer: &Value, more: &dyn Fn(&str, usize) -> Option<String>) -> Vec<String> {
    let section = |rows: Vec<String>, more_field: &str| {
        let shown = rows.len();
        let none = (shown == 0 && more(more_field, 0).is_none()).then(|| "  none".to_string());
        rows.into_iter().chain(none).chain(more(more_field, shown))
    };
    let symbol = |row: &Value| {
        let last = row.get("lastUser").unwrap_or(&Value::Null);
        let tested = match row.get("reachability").and_then(Value::as_str) {
            Some("test-only") => ", tests still use it",
            _ => "",
        };
        format!(
            "  {}  {} lines, last used by {}  {}{tested}",
            node_text(row),
            text(row, "lineCount"),
            text(last, "qualifiedName"),
            text(last, "path")
        )
    };
    let test = |row: &Value| {
        let reaches = row.get("reaches").unwrap_or(&Value::Null);
        format!("  {}  reaches {}", text(row, "test"), node_name(reaches))
    };
    let left_out = |field: &str, what: &str| {
        (number(answer, field) > 0.0).then(|| {
            format!(
                "  Left out, since only a possible use keeps them: {} {what}.",
                text(answer, field)
            )
        })
    };
    let mut lines = vec![format!(
        "Without a use once it is removed ({}, {} lines):",
        text(answer, "unreachableTotal"),
        text(answer, "unreachableLineCount")
    )];
    let rows = list(answer, "unreachable").iter().map(symbol).collect();
    lines.extend(section(rows, "unreachableMore"));
    lines.extend(left_out("unreachableLeftOut", "symbols"));
    lines.push(format!(
        "Tests that reach nothing else ({}):",
        text(answer, "unreachableTestTotal")
    ));
    let tests = list(answer, "unreachableTests").iter().map(test).collect();
    lines.extend(section(tests, "unreachableTestMore"));
    lines.extend(left_out("unreachableTestsLeftOut", "tests"));
    lines
}

fn node_name(node: &Value) -> String {
    format!("{}  {}", text(node, "qualifiedName"), text(node, "path"))
}

pub fn tests_for_lines(answer: &Value) -> Vec<String> {
    let mut lines: Vec<String> = list(answer, "misses").iter().flat_map(miss_lines).collect();
    let symbols = list(answer, "symbols");
    if symbols.is_empty() {
        return lines;
    }
    let names: Vec<String> = symbols.iter().map(|s| text(s, "qualifiedName")).collect();
    let tests = list(answer, "tests");
    lines.push(format!("Tests for {} ({}):", names.join(", "), tests.len()));
    if tests.is_empty() {
        lines.push("  none found".to_string());
    }
    let line = |t: &Value| format!("{}, for {}", test_line(t), text(t, "symbol"));
    lines.extend(tests.iter().map(line));
    let possible = list(answer, "possibleTests");
    if !possible.is_empty() {
        let more = number(answer, "possibleTestMore");
        let more = if more > 0.0 { more } else { 0.0 };
        lines.push(format!(
            "Possible tests ({}):",
            number_text(possible.len() as f64 + more)
        ));
        lines.extend(possible.iter().map(line));
        if more > 0.0 {
            lines.push(format!(
                "  …and {} more; pass a higher --limit.",
                number_text(more)
            ));
        }
    }
    lines.extend(not_followed_lines(answer, "a symbol with no test above"));
    lines
}

pub fn path_lines(answer: &Value) -> Vec<String> {
    if answer.get("misses").is_some() {
        return list(answer, "misses").iter().flat_map(miss_lines).collect();
    }
    let paths = list(answer, "paths");
    if paths.is_empty() {
        return vec![match answer.get("note") {
            None | Some(Value::Null) => {
                format!("No call path within {} calls.", text(answer, "maxDepth"))
            }
            note => display(note),
        }];
    }
    let mut lines = Vec::new();
    for (index, path) in paths.iter().enumerate() {
        lines.push(format!(
            "Path {} ({} {}):",
            index + 1,
            text(path, "length"),
            plural(number(path, "length"), "call", "calls")
        ));
        for step in list(path, "steps") {
            lines.push(if step.get("callLine").is_none() {
                format!("  {}", node_text(step))
            } else {
                format!(
                    "  → {}  {}:{}  (called at line {})",
                    text(step, "qualifiedName"),
                    text(step, "path"),
                    or_unknown(step, "line"),
                    or_unknown(step, "callLine")
                )
            });
        }
    }
    if truthy(answer.get("cut")) {
        lines.push(format!("…cut at {} paths.", paths.len()));
    }
    lines
}

/// The answer's JSON text, as the JavaScript wrapper sends it, read into a value.
pub fn answer_of(json: &str) -> Result<Value, crate::LookupError> {
    serde_json::from_str(json).map_err(|error| {
        crate::LookupError::invalid(format!(
            "the answer to format is not JSON ({error}); pass JSON.stringify of a lookup's answer"
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::{call_counts_text, dead_lines, not_read_summary, pad_end, scope_lines};
    use serde_json::json;

    #[test]
    fn an_unresolved_anchor_lists_its_suggestions_under_it() {
        let answer = json!({
            "files": [], "tests": [], "concepts": [],
            "unresolvedAnchors": ["src/dashboard/queries.ts", "loadRecrds", "zzz"],
            "anchorSuggestions": [
                {"anchor": "src/dashboard/queries.ts", "nearest": [
                    {"qualifiedName": "src/dashboard/record/queries.ts", "kind": "file", "path": "src/dashboard/record/queries.ts"}
                ]},
                {"anchor": "loadRecrds", "nearest": [
                    {"qualifiedName": "loadRecords", "kind": "function", "path": "src/dashboard/record/queries.ts"}
                ]}
            ]
        });
        assert_eq!(
            scope_lines(&answer),
            vec![
                "No files in scope.",
                "Not found: src/dashboard/queries.ts, loadRecrds, zzz",
                "  src/dashboard/queries.ts, nearest:",
                "    file      src/dashboard/record/queries.ts",
                "  loadRecrds, nearest:",
                "    function  loadRecords  src/dashboard/record/queries.ts",
            ]
        );
    }

    #[test]
    fn a_scope_lists_the_tests_in_product_files_by_name() {
        let answer = json!({
            "files": [{"path": "src/rate.rs", "via": ["anchor"], "areas": []}],
            "tests": [], "unresolvedAnchors": [], "concepts": [],
            "productFileTests": [{
                "test": "src/tax.rs#tests.adds", "path": "src/tax.rs",
                "qualifiedName": "tests.adds", "via": ["test:rate"], "areas": ["tax"]
            }]
        });
        assert_eq!(
            scope_lines(&answer),
            [
                "Files:",
                "  src/rate.rs  (anchor)",
                "Tests in product files:",
                "  src/tax.rs#tests.adds  (test:rate)  [tax]",
            ]
        );
    }

    #[test]
    fn a_scope_says_how_many_files_of_its_folders_were_not_widened() {
        let lines_of = |count: usize| {
            scope_lines(&json!({
                "files": [{"path": "parts/a.ts", "via": ["anchor"], "areas": []}],
                "tests": [], "unresolvedAnchors": [], "concepts": [],
                "folderFilesNotWidened": count
            }))
        };
        assert_eq!(
            lines_of(12)[2],
            "Not widened: 12 files of the anchored folders, listed without their callers, importers and tests; anchor one to widen it."
        );
        assert_eq!(
            lines_of(1)[2],
            "Not widened: 1 file of the anchored folders, listed without its callers, importers and tests; anchor one to widen it."
        );
    }

    #[test]
    fn counts_and_plurals_read_as_the_typescript_writes_them() {
        assert_eq!(
            call_counts_text(
                &json!({"resolved": 3, "external": 1, "unresolved": 1}),
                "; x"
            ),
            "calls written: 5 (3 resolved, 1 external, 1 unresolved; x)"
        );
        assert_eq!(
            not_read_summary(
                &json!({"languages": [{"name": "Go", "files": 1}], "leftOut": [{"rule": "dist/", "files": 2}], "statements": 3})
            ),
            "not read: Go 1 file; left out: dist/ 2 files; statements not parsed: 3"
        );
        assert_eq!(
            not_read_summary(&json!({"languages": [], "leftOut": []})),
            ""
        );
    }

    #[test]
    fn padding_counts_utf16_units() {
        assert_eq!(pad_end("ab".to_string(), 4), "ab  ");
        assert_eq!(pad_end("😀".to_string(), 3), "😀 ");
        assert_eq!(pad_end("abcdef".to_string(), 4), "abcdef");
    }

    #[test]
    fn dead_rows_come_under_their_list() {
        let answer = json!({
            "totals": {"unused": 2, "test-only": 0, "file-local": 1, "unwritten-table": 0},
            "testOnlyLeftOut": 2,
            "unusedLeftOut": 4,
            "unwrittenTablesHeldBack": 3,
            "totalLineCount": 5,
            "rows": [
                {"category": "unused", "kind": "function", "qualifiedName": "a", "path": "a.ts", "line": 2, "unresolvedSameName": 1, "reachability": "unused", "lineCount": 1},
                {"category": "unused", "kind": "function", "qualifiedName": "c", "path": "c.ts", "line": 1, "unresolvedSameName": 0, "reachability": "re-export-only", "lineCount": 2},
                {"category": "file-local", "kind": "function", "qualifiedName": "b", "path": "b.ts", "line": 3, "unresolvedSameName": 0, "reachability": "production", "lineCount": 4}
            ],
            "more": 0, "offset": 0
        });
        assert_eq!(
            dead_lines(&answer),
            vec![
                "Totals: unused 2, test-only 0, file-local 1, unwritten-table 0",
                "Left out of test-only: 2 (an unresolved use in production code may name them or a caller of them)",
                "Lines of code: 5 (every page)",
                "Left out of unused: 4 (methods an unresolved use may call through an interface or an abstract class)",
                "Held back from unwritten-table: 3 (production code writes a table whose name it makes at run time)",
                "unused:",
                "  function    a  a.ts:2  (1 unresolved use shares its name)  1 line",
                "  function    c  c.ts:1  2 lines  re-export only",
                "file-local:",
                "  function    b  b.ts:3  4 lines",
            ]
        );
    }
}
