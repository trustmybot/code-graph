//! The languages GitHub Linguist names for a path by its name alone: the twin of
//! `linguist().detect(relPath, null)` in src/linguist/table.ts, read from the same unedited data
//! files in src/linguist/data, which the build puts into the binary. With no text to read, the
//! interpreter and heuristic strategies leave nothing, so only the file name and the extension
//! decide, as they do in the TypeScript.
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

const LANGUAGES_YML: &str = include_str!("../../../src/linguist/data/languages.yml");
const GENERIC_YML: &str = include_str!("../../../src/linguist/data/generic.yml");

/// The parts of Linguist's list a detection by name reads.
#[derive(Debug, Default)]
struct Table {
    by_filename: HashMap<String, Vec<String>>,
    by_extension: HashMap<String, Vec<String>>,
    order: HashMap<String, usize>,
    generic: Vec<String>,
}

static TABLE: LazyLock<Result<Table, String>> = LazyLock::new(|| table(LANGUAGES_YML, GENERIC_YML));

/// A list item of extensions or filenames: a double-quoted name with no escape in it, or a plain
/// one of letters, digits and `_.+-`, the two forms Linguist's list writes them in. Any other form
/// is refused, never guessed at.
fn scalar(item: &str) -> Option<String> {
    if let Some(inner) = item
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
    {
        return (!inner.contains(['"', '\\'])).then(|| inner.to_string());
    }
    let plain = !item.is_empty()
        && !item.starts_with(['-', '+'])
        && item
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '+' | '-'));
    plain.then(|| item.to_string())
}

fn refusal(file: &str, line: &str) -> String {
    format!(
        "Linguist's {file} could not be read: the line {line:?} is not in a form code-graph reads"
    )
}

/// Reads languages.yml's names, file names and extensions, and generic.yml's extensions.
fn table(languages: &str, generic: &str) -> Result<Table, String> {
    let mut table = Table::default();
    let mut current: Option<String> = None;
    let mut list: Option<&'static str> = None;
    for line in languages.lines() {
        if line.is_empty() || line.starts_with('#') || line == "---" {
            continue;
        }
        if !line.starts_with(' ') {
            let name = line
                .strip_suffix(':')
                .ok_or_else(|| refusal("languages.yml", line))?;
            let name = name
                .strip_prefix('"')
                .and_then(|n| n.strip_suffix('"'))
                .unwrap_or(name);
            let index = table.order.len();
            table.order.entry(name.to_string()).or_insert(index);
            current = Some(name.to_string());
            list = None;
            continue;
        }
        if let Some(item) = line.strip_prefix("  - ") {
            let (Some(key), Some(name)) = (list, current.as_ref()) else {
                continue;
            };
            let value = scalar(item).ok_or_else(|| refusal("languages.yml", line))?;
            if key == "filenames" {
                table
                    .by_filename
                    .entry(value)
                    .or_default()
                    .push(name.clone());
            } else {
                let entries = table.by_extension.entry(value.to_lowercase()).or_default();
                if !entries.contains(name) {
                    entries.push(name.clone());
                }
            }
            continue;
        }
        if let Some(field) = line.strip_prefix("  ").filter(|f| !f.starts_with(' ')) {
            list = match field {
                "extensions:" => Some("extensions"),
                "filenames:" => Some("filenames"),
                _ if field.starts_with("extensions:") || field.starts_with("filenames:") => {
                    return Err(refusal("languages.yml", line));
                }
                _ => None,
            };
        }
    }
    if table.order.is_empty() {
        return Err("Linguist's languages.yml could not be read: it holds no languages".into());
    }
    for line in generic.lines() {
        if let Some(item) = line.strip_prefix("- ") {
            let value = scalar(item).ok_or_else(|| refusal("generic.yml", line))?;
            table.generic.push(value.to_lowercase());
        }
    }
    Ok(table)
}

/// `extensionsOf`: the base name's extensions, longest first: `a.d.ts` gives `.d.ts` and `.ts`.
fn extensions_of(base: &str) -> Vec<String> {
    let lower = base.to_lowercase();
    let segments: Vec<&str> = lower.split('.').skip(1).collect();
    (0..segments.len())
        .map(|at| format!(".{}", segments[at..].join(".")))
        .collect()
}

/// Of `found`, those in `candidates` when there are candidates.
fn narrow(candidates: &[String], found: &[String]) -> Vec<String> {
    if candidates.is_empty() {
        found.to_vec()
    } else {
        candidates
            .iter()
            .filter(|name| found.contains(name))
            .cloned()
            .collect()
    }
}

impl Table {
    /// Names in Linguist's list order, each once.
    fn sorted(&self, names: Vec<String>) -> Vec<String> {
        let mut seen = HashSet::new();
        let mut unique: Vec<String> = names
            .into_iter()
            .filter(|name| seen.insert(name.clone()))
            .collect();
        unique.sort_by_key(|name| self.order.get(name).copied().unwrap_or(0));
        unique
    }

    fn detect(&self, rel_path: &str) -> Vec<String> {
        let base = rel_path.rsplit(['/', '\\']).next().unwrap_or("");
        let lower = base.to_lowercase();
        let mut left: Vec<String> = Vec::new();
        let by_name = narrow(
            &left,
            self.by_filename.get(base).map_or(&[][..], Vec::as_slice),
        );
        if by_name.len() == 1 {
            return by_name;
        }
        if by_name.len() > 1 {
            left = self.sorted(by_name);
        }
        let by_extension = if self.generic.iter().any(|e| lower.ends_with(e.as_str())) {
            left.clone()
        } else {
            let known = extensions_of(base)
                .into_iter()
                .find_map(|e| self.by_extension.get(&e));
            narrow(&left, known.map_or(&[][..], Vec::as_slice))
        };
        if by_extension.len() == 1 {
            return by_extension;
        }
        if by_extension.len() > 1 {
            left = self.sorted(by_extension);
        }
        left
    }
}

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
    let table = TABLE.as_ref().map_err(Clone::clone)?;
    let languages = table.detect(rel_path);
    if languages.len() > 1 && counted.contains(&one_of(&languages)) {
        return Ok(Some(one_of(&languages)));
    }
    Ok(languages.into_iter().find(|name| counted.contains(name)))
}

#[cfg(test)]
mod tests {
    use super::{TABLE, table, unread_language_of};
    use std::collections::HashSet;

    fn detect(path: &str) -> Vec<String> {
        TABLE.as_ref().unwrap().detect(path)
    }

    #[test]
    fn the_carried_data_is_read() {
        assert!(TABLE.as_ref().unwrap().order.len() > 500);
    }

    #[test]
    fn a_file_name_decides_before_the_extension() {
        assert_eq!(detect("a/Gemfile"), ["Ruby"]);
        assert_eq!(detect("lib/tool.rb"), ["Ruby"]);
        assert_eq!(detect("x/Y.GO"), ["Go"]);
    }

    #[test]
    fn an_extension_several_languages_list_stays_several() {
        let found = detect("a.h");
        assert!(found.len() > 1, "{found:?}");
    }

    #[test]
    fn a_generic_extension_decides_nothing_by_itself() {
        assert_eq!(detect("notes.1"), Vec::<String>::new());
        assert_eq!(detect("README"), Vec::<String>::new());
    }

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
    fn a_form_the_reader_does_not_know_is_refused() {
        let error = table("Ruby:\n  extensions:\n  - '.rb'\n", "").unwrap_err();
        assert!(error.contains("languages.yml could not be read"), "{error}");
        assert!(table("", "").is_err());
    }
}
