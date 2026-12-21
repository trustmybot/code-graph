//! A layer's note columns read into parts: its notes and its informational notes.

const NOTE_SEPARATOR: &str = "; ";
/// How a note part of a language resolved by name ends: `NAME_BASED_FALLBACK` in
/// rust/build/src/tool_edges.rs.
pub const NAME_BASED_FALLBACK: &str = ", so name-based resolution";
/// How the note part of the languages with no tool ends.
pub const NO_LANGUAGE_TOOL: &str = ": no language tool, so name-based resolution";

/// The parts of a note column (`strategy_note` or `actionable_note`): the JSON array of strings a
/// build writes, or, for a note an older build wrote as prose, the whole note as one part.
pub fn note_parts(column: Option<&str>) -> Vec<String> {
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
/// "; "-separated segments, and what is left is one part.
pub fn informational_note_parts(
    strategy_note: Option<&str>,
    actionable_note: Option<&str>,
) -> Vec<String> {
    let actionable = note_parts(actionable_note);
    let Some(strategy_note) = strategy_note else {
        return Vec::new();
    };
    if let Some(parts) = json_note_parts(strategy_note) {
        return parts
            .into_iter()
            .filter(|part| !actionable.contains(part))
            .collect();
    }
    let rest = actionable
        .iter()
        .fold(strategy_note.to_string(), |prose, part| {
            without_segments(prose, part)
        });
    if rest.is_empty() {
        Vec::new()
    } else {
        vec![rest]
    }
}

#[cfg(test)]
mod tests {
    use super::{informational_note_parts, note_parts};

    fn strings(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|part| part.to_string()).collect()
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
}
