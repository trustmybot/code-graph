//! The languages GitHub Linguist names for a path by its name alone, through code-graph-linguist
//! (../linguist), which reads the data files in src/linguist/data once for the workspace. With no
//! text to read, the interpreter and heuristic strategies leave nothing, so only the file name and
//! the extension decide, as they do in the TypeScript.
use std::collections::HashSet;

/// `oneOf`: how a file Linguist's rules leave several languages is named.
fn one_of(languages: &[String]) -> String {
    format!("one of {}", languages.join(", "))
}

/// `unreadLanguageOf(relPath, counted)` of src/languages/unread.ts: the language not read that the
/// path is in by its name alone, among those a layer counted as not read; `None` when it counted
/// none of them. Refused when Linguist's data cannot be read.
pub fn unread_language_of(
    rel_path: &str,
    counted: &HashSet<String>,
) -> Result<Option<String>, String> {
    let languages = code_graph_linguist::linguist()?.detect(rel_path, None);
    if languages.len() > 1 && counted.contains(&one_of(&languages)) {
        return Ok(Some(one_of(&languages)));
    }
    Ok(languages.into_iter().find(|name| counted.contains(name)))
}

#[cfg(test)]
mod tests {
    use super::unread_language_of;
    use std::collections::HashSet;

    #[test]
    fn the_counted_language_is_the_answer() {
        let counted: HashSet<String> = ["Ruby".to_string()].into();
        assert_eq!(
            unread_language_of("scripts/tool.rb", &counted).unwrap(),
            Some("Ruby".to_string())
        );
        assert_eq!(unread_language_of("src/a.ts", &counted).unwrap(), None);
    }

    #[test]
    fn a_name_left_several_languages_is_counted_as_one_of_them() {
        let counted: HashSet<String> = ["one of ECL, ECLiPSe".to_string()].into();
        assert_eq!(
            unread_language_of("lib/facts.ecl", &counted).unwrap(),
            Some("one of ECL, ECLiPSe".to_string())
        );
    }
}
