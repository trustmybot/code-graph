//! A layer's note columns read into parts: its notes and its informational notes.
use regex::Regex;
use std::sync::LazyLock;

const NOTE_SEPARATOR: &str = "; ";
/// How a note part of a language resolved by name ends: `NAME_BASED_FALLBACK` in
/// rust/build/src/tool_edges.rs.
pub const NAME_BASED_FALLBACK: &str = ", so name-based resolution";
/// How the note part of the languages with no tool ends.
pub const NO_LANGUAGE_TOOL: &str = ": no language tool, so name-based resolution";
/// What the note part of languages whose tool answered nothing says of the tool, before the reason.
const TOOL_ANSWERED_NOTHING: [&str; 2] = [" cannot run (", " failed ("];

/// The languages a note part says were resolved by name alone, as `files.lang` names them: those
/// with no tool, and those whose tool could not run or failed. Empty for any other part, as one on
/// a few files a tool was not given.
pub fn languages_by_name(part: &str) -> Vec<&str> {
    let Some((languages, said)) = part.split_once(": ") else {
        return Vec::new();
    };
    let by_name = part.ends_with(NO_LANGUAGE_TOOL)
        || part.ends_with(NAME_BASED_FALLBACK)
            && TOOL_ANSWERED_NOTHING
                .iter()
                .any(|words| said.contains(words));
    if by_name {
        languages.split(", ").collect()
    } else {
        Vec::new()
    }
}

/// A terminal escape sequence (ECMA-48), whole: a control sequence such as `ESC[31m`, a control
/// string such as a title or a link up to its terminator, or a shorter one such as `ESC(B`. A note
/// may quote an error cut inside a sequence: only what is surely the sequence's then matches, never
/// the note's own words after the cut.
static ESCAPE_SEQUENCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?:\x1b\[|\x{9b})[0-?]*(?:[ -/]?[@-~])?",
        r"|(?:\x1b[\]PX^_]|[\x{9d}\x{90}\x{98}\x{9e}\x{9f}])[^\x07\x1b\x{9c}]*(?:\x07|\x1b\\|\x{9c})",
        r"|\x1b(?:[ -/]?[0-~])?",
    ))
    .expect("the pattern is a regex")
});

/// A note's part as one line of plain text: its terminal escape sequences and other control
/// characters taken out, then each run of white space, line breaks included, as one space, with
/// none at either end.
pub fn one_line(part: &str) -> String {
    ESCAPE_SEQUENCE
        .replace_all(part, "")
        .replace(|c: char| c.is_control() && !c.is_whitespace(), "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// The parts of a note column (`strategy_note` or `actionable_note`), each as one line: the JSON
/// array of strings a build writes, or, for a note an older build wrote as prose, the whole note as
/// one part.
pub fn note_parts(column: Option<&str>) -> Vec<String> {
    lines_of(stored_parts(column))
}

fn lines_of(parts: Vec<String>) -> Vec<String> {
    parts.iter().map(|part| one_line(part)).collect()
}

/// The parts of a note column as they are stored; an older build's may hold line breaks.
fn stored_parts(column: Option<&str>) -> Vec<String> {
    match column {
        None => Vec::new(),
        Some(text) => json_note_parts(text).unwrap_or_else(|| vec![text.to_string()]),
    }
}

/// The parts of a column a build wrote as a JSON array of strings; `None` for prose, even prose that
/// opens with a bracket.
fn json_note_parts(column: &str) -> Option<Vec<String>> {
    if !column.starts_with('[') {
        return None;
    }
    serde_json::from_str(column).ok()
}

/// `prose` without `part` where `part` is a whole run of its "; "-separated segments; `prose` as it
/// is when it holds no such run.
fn without_segments(prose: String, part: &str) -> String {
    if prose == part {
        return String::new();
    }
    if let Some(rest) = prose
        .strip_prefix(part)
        .and_then(|rest| rest.strip_prefix(NOTE_SEPARATOR))
    {
        return rest.to_string();
    }
    if let Some(rest) = prose
        .strip_suffix(part)
        .and_then(|rest| rest.strip_suffix(NOTE_SEPARATOR))
    {
        return rest.to_string();
    }
    let run = format!("{NOTE_SEPARATOR}{part}{NOTE_SEPARATOR}");
    match prose.find(&run) {
        None => prose,
        Some(at) => format!(
            "{}{}",
            &prose[..at],
            &prose[at + NOTE_SEPARATOR.len() + part.len()..]
        ),
    }
}

/// The parts of a layer's note the user cannot act on: `strategy_note` without the parts of
/// `actionable_note`. Prose an older build wrote loses each actionable part only as a whole run of
/// "; "-separated segments, and what is left is one part. Parts are compared as stored, and given as
/// one line each.
pub fn informational_note_parts(
    strategy_note: Option<&str>,
    actionable_note: Option<&str>,
) -> Vec<String> {
    let actionable = stored_parts(actionable_note);
    let Some(strategy_note) = strategy_note else {
        return Vec::new();
    };
    if let Some(parts) = json_note_parts(strategy_note) {
        return lines_of(
            parts
                .into_iter()
                .filter(|part| !actionable.contains(part))
                .collect(),
        );
    }
    let rest = actionable
        .iter()
        .fold(strategy_note.to_string(), |prose, part| {
            without_segments(prose, part)
        });
    if rest.is_empty() {
        Vec::new()
    } else {
        vec![one_line(&rest)]
    }
}

#[cfg(test)]
mod tests {
    use super::{informational_note_parts, languages_by_name, note_parts, one_line};

    fn strings(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|part| part.to_string()).collect()
    }

    #[test]
    fn a_part_names_the_languages_resolved_by_name_alone() {
        let languages = |part| languages_by_name(part).join(" ");
        assert_eq!(
            languages("bash, perl: no language tool, so name-based resolution"),
            "bash perl"
        );
        assert_eq!(
            languages(
                "typescript, tsx: the TypeScript compiler cannot run (it is missing: x), so name-based resolution"
            ),
            "typescript tsx"
        );
        assert_eq!(
            languages("python: Pyrefly (found) failed (it crashed), so name-based resolution"),
            "python"
        );
        for part in [
            "python: 1 script with no .py ending, such as serve, is beside a module of the same name, so name-based resolution",
            "python: the user's own Pyrefly, so type-based resolution",
            "an older build's prose",
        ] {
            assert_eq!(languages(part), "");
        }
    }

    #[test]
    fn no_column_has_no_parts() {
        assert_eq!(note_parts(None), Vec::<String>::new());
        assert_eq!(
            informational_note_parts(None, Some("a")),
            Vec::<String>::new()
        );
    }

    #[test]
    fn a_json_array_gives_each_part_whole_separator_included() {
        assert_eq!(
            note_parts(Some(r#"["one; two","three"]"#)),
            strings(&["one; two", "three"])
        );
    }

    #[test]
    fn prose_is_one_part_never_split() {
        assert_eq!(note_parts(Some("one; two")), strings(&["one; two"]));
    }

    #[test]
    fn prose_opening_with_a_bracket_or_a_non_string_array_is_prose() {
        assert_eq!(
            note_parts(Some("[draft] a note")),
            strings(&["[draft] a note"])
        );
        assert_eq!(note_parts(Some("[1, 2]")), strings(&["[1, 2]"]));
        assert_eq!(note_parts(Some("[\"a\", 2]")), strings(&["[\"a\", 2]"]));
    }

    #[test]
    fn json_informational_parts_leave_out_the_actionable_ones() {
        assert_eq!(
            informational_note_parts(Some(r#"["a","b","c"]"#), Some(r#"["b"]"#)),
            strings(&["a", "c"])
        );
        assert_eq!(
            informational_note_parts(Some(r#"["a"]"#), Some(r#"["a"]"#)),
            Vec::<String>::new()
        );
    }

    #[test]
    fn prose_loses_an_actionable_part_at_its_start_end_or_middle() {
        assert_eq!(
            informational_note_parts(Some("act; info"), Some("act")),
            strings(&["info"])
        );
        assert_eq!(
            informational_note_parts(Some("info; act"), Some("act")),
            strings(&["info"])
        );
        assert_eq!(
            informational_note_parts(Some("one; act; two"), Some("act")),
            strings(&["one; two"])
        );
        assert_eq!(
            informational_note_parts(Some("act"), Some("act")),
            Vec::<String>::new()
        );
    }

    #[test]
    fn prose_is_never_split_inside_a_segment() {
        // "act" is inside the segment "react now", not a whole run, so nothing is taken out.
        assert_eq!(
            informational_note_parts(Some("info; react now"), Some("act")),
            strings(&["info; react now"])
        );
        assert_eq!(
            informational_note_parts(Some("info;act"), Some("act")),
            strings(&["info;act"])
        );
    }

    #[test]
    fn prose_loses_each_actionable_part_in_turn() {
        assert_eq!(
            informational_note_parts(Some("a; x; b; y"), Some(r#"["a","b"]"#)),
            strings(&["x; y"])
        );
    }
    #[test]
    fn a_note_with_no_control_character_is_unchanged() {
        let note = "java: javac cannot run (`java [31m` at /a/b; é ✓), so name-based resolution";
        assert_eq!(one_line(note), note);
        assert_eq!(one_line(""), "");
    }

    #[test]
    fn white_space_is_joined_and_control_characters_go() {
        assert_eq!(one_line("a\r\n\t b\u{2028}c\u{85}d\n"), "a b c d");
        assert_eq!(one_line("a\0b \u{7} c\u{7f}"), "ab c");
    }

    #[test]
    fn an_escape_sequence_goes_whole() {
        assert_eq!(
            one_line("\u{1b}[1;31mred\u{1b}[0m \u{9b}4mc1\u{1b}[K"),
            "red c1"
        );
        assert_eq!(
            one_line("\u{1b}[2 qcursor\u{1b}(B set\u{1b}7"),
            "cursor set"
        );
        assert_eq!(
            one_line("\u{1b}]8;;http://a.b\u{1b}\\link\u{1b}]8;;\u{7} \u{1b}]0;title\u{7}end"),
            "link end"
        );
    }

    #[test]
    fn an_escape_sequence_an_error_was_cut_in_takes_none_of_the_notes_own_words() {
        for cut in ["\u{1b}", "\u{1b}[", "\u{1b}[3", "\u{1b}[38;5", "\u{1b}]"] {
            assert_eq!(
                one_line(&format!("go: failed (bad{cut}), so name-based resolution")),
                "go: failed (bad), so name-based resolution"
            );
        }
    }

    #[test]
    fn a_stored_line_break_is_read_as_one_space_and_the_actionable_part_still_comes_out() {
        let act = "act\n \u{1b}[31mnow\u{1b}[0m\n";
        assert_eq!(note_parts(Some(act)), strings(&["act now"]));
        assert_eq!(
            informational_note_parts(Some(&format!("{act}; in\nfo")), Some(act)),
            strings(&["in fo"])
        );
        let json = |parts: &[&str]| serde_json::to_string(parts).unwrap();
        assert_eq!(
            informational_note_parts(Some(&json(&["in\nfo", act])), Some(&json(&[act]))),
            strings(&["in fo"])
        );
    }
}
