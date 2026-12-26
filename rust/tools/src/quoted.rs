//! A tool's own words as a layer's note quotes them, for every language's tool: without the paths of
//! code-graph's scratch copies, which are gone by the time the note is read, and cut at a length that
//! the paths in them do not use up, so a long folder never pushes the tool's reason out.
use crate::kit::CopyPlaces;
use crate::lsp::file_uri;
use crate::scratch::ScratchPlace;

/// The folder in a scratch folder that holds the repo's files, for every tool.
const COPY: &str = "repo";

/// How much of a cut text's length one path uses at most, in UTF-16 units.
const PATH_UNITS: usize = 20;

/// The most bytes a path takes: a longer text is not one.
const PATH_MAX: usize = 4096;

fn is_separator(c: char) -> bool {
    c == '/' || c == '\\'
}

/// Where code-graph makes the scratch folders of a build, in each way a tool may write it.
pub struct ScratchFolders {
    bases: Vec<String>,
}

impl ScratchFolders {
    pub fn of(places: &CopyPlaces) -> ScratchFolders {
        let mut bases: Vec<String> = Vec::new();
        for base in ScratchPlace::bases(places) {
            let path = base.to_string_lossy().into_owned();
            // As a URI first: it holds the path.
            for written in [file_uri(&path), path.replace('\\', "/"), path] {
                if !bases.contains(&written) {
                    bases.push(written);
                }
            }
        }
        // The longest first, so that no base is taken for a part of another.
        bases.sort_by_key(|base| std::cmp::Reverse(base.len()));
        ScratchFolders { bases }
    }

    /// What a tool said, with each path in a scratch folder as its path in the repo, or in the
    /// scratch folder for a file that is no copy of the repo's. The folder scratch folders are made
    /// in keeps its path: a user may have to move it.
    pub fn leave_out(&self, said: &str) -> String {
        let mut said = said.to_string();
        for base in &self.bases {
            let mut out = String::with_capacity(said.len());
            let mut rest = said.as_str();
            while let Some(at) = rest.find(base.as_str()) {
                let (before, after) = (&rest[..at], &rest[at + base.len()..]);
                out.push_str(before);
                match in_scratch_folder(after) {
                    Some(inside) => rest = in_copy(inside, &mut out),
                    None => {
                        out.push_str(base);
                        rest = after;
                    }
                }
            }
            out.push_str(rest);
            said = out;
        }
        said
    }
}

/// The text after a scratch folder's name, `/<name>`, that `text` starts with.
fn in_scratch_folder(text: &str) -> Option<&str> {
    let name = text.strip_prefix(is_separator)?;
    let end = name
        .find(|c: char| !c.is_ascii_hexdigit() && c != '-')
        .unwrap_or(name.len());
    (end > 0).then(|| &name[end..])
}

/// Writes what stands for a scratch folder at the start of `inside`, the text after its name, and
/// gives the text to go on from.
fn in_copy<'a>(inside: &'a str, out: &mut String) -> &'a str {
    let Some(file) = inside.strip_prefix(is_separator) else {
        out.push_str("the scratch folder");
        return inside;
    };
    match file.strip_prefix(COPY) {
        Some(rest) if rest.starts_with(is_separator) => {
            let rel = &rest[1..];
            if !rel.starts_with(|c: char| !c.is_whitespace() && !"`'\":,;)]".contains(c)) {
                out.push('.');
            }
            rel
        }
        Some(rest) if !rest.starts_with(|c: char| c.is_alphanumeric() || "._-".contains(c)) => {
            out.push('.');
            rest
        }
        _ => file,
    }
}

/// Whether a path from a root begins at `text`: `/x`, `~/x`, `C:\x` or a URI's `file:/`.
fn begins_path(text: &str) -> bool {
    let mut chars = text.chars();
    match (chars.next(), chars.next(), chars.next()) {
        (Some('/'), Some(c), _) => !c.is_whitespace(),
        (Some('~'), Some('/'), _) => true,
        (Some(drive), Some(':'), Some(c)) => drive.is_ascii_alphabetic() && is_separator(c),
        _ => text.starts_with("file:/"),
    }
}

/// The start of a word's text past the quotes and brackets it may open with.
fn past_quotes(word: &str) -> &str {
    word.trim_start_matches(['`', '\'', '"', '(', '[', '<', '{'])
}

/// The bytes of the path `text`, which starts at a word, begins with; 0 when it begins with none. A
/// path from a root may hold spaces, so it goes on to the last later word of its line that holds a
/// separator, up to where the next path from a root begins.
fn path_at(text: &str) -> usize {
    let line = &text[..text.find('\n').unwrap_or(text.len())];
    let word_end = |from: usize| {
        line[from..]
            .find(char::is_whitespace)
            .map_or(line.len(), |at| from + at)
    };
    let first = word_end(0);
    if !line[..first].contains(is_separator) || first > PATH_MAX {
        return 0;
    }
    if !begins_path(past_quotes(&line[..first])) {
        return first;
    }
    let mut end = first;
    let mut at = first;
    while at < line.len() {
        let start = at + line[at..].chars().next().map_or(1, char::len_utf8);
        at = word_end(start);
        let word = &line[start..at];
        if at > PATH_MAX || begins_path(past_quotes(word)) {
            break;
        }
        if word.contains(is_separator) {
            end = at;
        }
    }
    end
}

/// The start of a text, `max` UTF-16 units of it, where a path is kept whole and counts for
/// [`PATH_UNITS`] at most.
pub fn cut(text: &str, max: usize) -> &str {
    let mut used = 0;
    let mut at = 0;
    let mut starts_word = true;
    while let Some(c) = text[at..].chars().next() {
        let path = if starts_word { path_at(&text[at..]) } else { 0 };
        let (bytes, units) = if path > 0 {
            let units = text[at..at + path].encode_utf16().count();
            (path, units.min(PATH_UNITS))
        } else {
            (c.len_utf8(), c.len_utf16())
        };
        if used + units > max {
            break;
        }
        used += units;
        at += bytes;
        starts_word = c.is_whitespace() && path == 0;
    }
    &text[..at]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folders(base: &str) -> ScratchFolders {
        ScratchFolders {
            bases: vec![file_uri(base), base.to_string()],
        }
    }

    #[test]
    fn a_file_of_the_scratch_copy_is_named_by_its_path_in_the_repo() {
        let base = "/Users/me/Library/Application Support/code-graph/scratch";
        let said = |text: &str| folders(base).leave_out(&text.replace("BASE", base));
        assert_eq!(said("BASE/1a-2b-0/repo/src/a.py: no"), "src/a.py: no");
        assert_eq!(said("in `BASE/1a-2b-0/repo`: no"), "in `.`: no");
        assert_eq!(said("matched `BASE/1a-2b-0/repo/*`"), "matched `*`");
        assert_eq!(said("BASE/1a-2b-0/classes/A.class"), "classes/A.class");
        assert_eq!(said("BASE/1a-2b-0/repo.txt"), "repo.txt");
        assert_eq!(
            said("cannot enter BASE/1a-2b-0"),
            "cannot enter the scratch folder"
        );
        assert_eq!(
            said("BASE/1a-2b-0/repo/a.c and BASE/1a-2b-1/repo/b.c"),
            "a.c and b.c"
        );
        assert_eq!(
            folders(base).leave_out(&format!("{}/1a-2b-0/repo/a.py", file_uri(base))),
            "a.py"
        );
        let kept = format!("no scratch folder can be made in {base}: no space");
        assert_eq!(folders(base).leave_out(&kept), kept);
        assert_eq!(said(""), "");
    }

    #[test]
    fn a_path_of_any_length_leaves_the_reason_in_a_cut_text() {
        for name in ["d", "a folder", "ünï 😀"] {
            for length in [1, 200, 900] {
                let mut path = "/Users/me".to_string();
                while path.len() + name.len() < length {
                    path.push('/');
                    path.push_str(name);
                }
                path.push_str("/a.py");
                let said = format!("could not read `{path}` (as asked): the reason");
                assert_eq!(cut(&said, 200), said, "{name} {length}");
                assert_eq!(cut(&said, 80), said, "{name} {length}");
            }
        }
        let relative = format!("{}a.py: the reason", "folder/".repeat(100));
        assert_eq!(cut(&relative, 40), relative);
        let windows = format!("C:\\{}a.py: the reason", "my folder\\".repeat(50));
        assert_eq!(cut(&windows, 40), windows);
    }

    #[test]
    fn a_text_is_cut_at_its_length_where_it_names_no_path() {
        assert_eq!(cut("abcdef", 6), "abcdef");
        assert_eq!(cut("abcdef", 5), "abcde");
        assert_eq!(cut("a😀b", 2), "a");
        assert_eq!(cut("a😀b", 3), "a😀");
        assert_eq!(cut("", 5), "");
        assert_eq!(cut("abc", 0), "");
        // A word longer than any path is none, and many paths use the length up.
        let long = "x/".repeat(PATH_MAX);
        assert_eq!(cut(&long, 200).len(), 200);
        let many = "/a/long/enough/folder/to/count ".repeat(100);
        assert!(cut(&many, 200).len() < 400);
    }
}
