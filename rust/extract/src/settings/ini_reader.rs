//! The one reader of INI files (Linguist's "INI"), as src/languages/settings/ini-reader.ts reads them
//! by the rules of pytest's iniconfig: `[name]` opens a section, `key = value` or `key: value` sets a
//! key at whichever of `=` and `:` comes first, an indented line continues the last key's value on a
//! new line, and a line whose first character past its indent is `#` or `;` is a comment. A key
//! before any section is at the file's top.

/// A section's head: its name, or None when the line opens with `[` and does not close it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IniSection {
    pub name: Option<String>,
    pub line: u32,
}

/// A key: the index in `IniFile::sections` of the section it is under (None at the file's top), its
/// name, its value and its line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IniKey {
    pub section: Option<usize>,
    pub key: String,
    pub value: String,
    pub line: u32,
}

/// An INI file's sections and keys, each in the order the file writes them, lines counted from 1.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct IniFile {
    pub sections: Vec<IniSection>,
    pub keys: Vec<IniKey>,
}

/// Whether JavaScript's `trim` and `\s` take `c` for white space: Unicode's White_Space but U+0085,
/// and the byte order mark.
fn is_js_space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

/// The file's lines as `text.split(/\r?\n/)` gives them.
fn lines(text: &str) -> Vec<&str> {
    let mut lines: Vec<&str> = text.split('\n').collect();
    let last = lines.len() - 1;
    for line in &mut lines[..last] {
        *line = line.strip_suffix('\r').unwrap_or(line);
    }
    lines
}

pub fn read_ini(text: &str) -> IniFile {
    let mut ini = IniFile::default();
    let mut current: Option<usize> = None;
    let mut last: Option<usize> = None;
    for (index, raw) in lines(text).into_iter().enumerate() {
        let line_number = u32::try_from(index + 1).unwrap_or(u32::MAX);
        match raw.trim_start_matches(is_js_space).chars().next() {
            None | Some('#' | ';') => continue,
            Some(_) => {}
        }
        let line = raw.trim_end_matches(is_js_space);
        if line.starts_with('[') {
            let head = line
                .split(['#', ';'])
                .next()
                .unwrap_or("")
                .trim_end_matches(is_js_space);
            let name = (head.len() > 1 && head.ends_with(']'))
                .then(|| head[1..head.len() - 1].to_string());
            ini.sections.push(IniSection {
                name,
                line: line_number,
            });
            current = Some(ini.sections.len() - 1);
            last = None;
        } else if line.starts_with(is_js_space) {
            if let Some(last) = last {
                let value = &mut ini.keys[last].value;
                value.push('\n');
                value.push_str(line.trim_matches(is_js_space));
            }
        } else {
            let eq = line.find('=').filter(|&eq| !line[..eq].contains(':'));
            // A line with neither is no key, and the key above keeps its continuation lines.
            let Some(split) = eq.or_else(|| line.find(':')) else {
                continue;
            };
            ini.keys.push(IniKey {
                section: current,
                key: line[..split].trim_matches(is_js_space).to_string(),
                value: line[split + 1..].trim_matches(is_js_space).to_string(),
                line: line_number,
            });
            last = Some(ini.keys.len() - 1);
        }
    }
    ini
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gives_sections_keys_and_lines_as_pytests_iniconfig_reads_them() {
        let text = "top = 1\n[pytest]\naddopts = -q\n  -x\n; note\npython_files: check_*.py\n[broken\nk = v\n[tool:pytest] # c\na = b\n";
        let ini = read_ini(text);
        let sections: Vec<_> = ini
            .sections
            .iter()
            .map(|s| (s.name.as_deref(), s.line))
            .collect();
        assert_eq!(
            sections,
            vec![(Some("pytest"), 2), (None, 7), (Some("tool:pytest"), 9)]
        );
        let keys: Vec<_> = ini
            .keys
            .iter()
            .map(|k| (k.section, k.key.as_str(), k.value.as_str(), k.line))
            .collect();
        assert_eq!(
            keys,
            vec![
                (None, "top", "1", 1),
                (Some(0), "addopts", "-q\n-x", 3),
                (Some(0), "python_files", "check_*.py", 6),
                (Some(1), "k", "v", 8),
                (Some(2), "a", "b", 10),
            ]
        );
    }

    #[test]
    fn splits_lines_as_javascript_does_and_trims_its_white_space() {
        assert_eq!(lines("a\r\nb\r"), vec!["a", "b\r"]);
        let ini = read_ini("\u{feff}; bom comment\n\u{85}k = v\n");
        assert_eq!(ini.keys.len(), 1);
        assert_eq!(ini.keys[0].key, "\u{85}k");
    }
}
