//! src/linguist/gitattributes.ts: a project's own `.gitattributes` wins over Linguist's rules, as it
//! does on GitHub. Patterns and precedence are git's, as the TypeScript reads them: a pattern with no
//! slash matches a name at any depth below its file's folder, one with a slash the path from that
//! folder; a deeper file wins over a shallower one, and a later line over an earlier one.
use crate::text::{JS_SPACE_CLASS, is_js_space};
use regex::Regex;
use serde::ser::SerializeMap;
use serde::{Serialize, Serializer};

/// The Linguist attributes code-graph reads (Linguist's LazyBlob::GIT_ATTR).
pub const LINGUIST_ATTRIBUTES: [&str; 3] = [
    "linguist-language",
    "linguist-vendored",
    "linguist-generated",
];

/// The name of the files git reads attributes from.
pub const GITATTRIBUTES: &str = ".gitattributes";

/// An attribute's state for a path: set (`true`), unset (`false`), or a value.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum AttributeValue {
    Flag(bool),
    Value(String),
}

/// A path's Linguist attributes, by name; an attribute no line names is absent. Kept in the order a
/// JavaScript object keeps its keys: the order they were first set, an attribute made unspecified
/// and set again going last.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Attributes(Vec<(&'static str, AttributeValue)>);

impl Attributes {
    pub fn new() -> Attributes {
        Attributes::default()
    }

    /// The value of the attribute `name`, or `None` when it is unspecified.
    pub fn get(&self, name: &str) -> Option<&AttributeValue> {
        self.0.iter().find(|(n, _)| *n == name).map(|(_, v)| v)
    }

    /// Sets the attribute `name`, in its place when it is set already.
    pub fn insert(&mut self, name: &'static str, value: AttributeValue) {
        match self.0.iter_mut().find(|(n, _)| *n == name) {
            Some(slot) => slot.1 = value,
            None => self.0.push((name, value)),
        }
    }

    /// Whether no attribute is set.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Makes the attribute `name` unspecified.
    pub fn remove(&mut self, name: &str) {
        self.0.retain(|(n, _)| *n != name);
    }
}

impl Serialize for Attributes {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (name, value) in &self.0 {
            map.serialize_entry(name, value)?;
        }
        map.end()
    }
}

struct Line {
    dir: String,
    pattern: Regex,
    /// Each attribute the line names, with `None` for `!name`, which makes it unspecified again.
    attributes: Vec<(&'static str, Option<AttributeValue>)>,
}

/// A glob of gitattributes as a pattern over the path relative to the file's folder, as
/// `globToRegExp` writes it; `None` when JavaScript would refuse the pattern it writes.
fn glob_pattern(glob: &str) -> Option<Regex> {
    let anchored = glob.contains('/');
    let body: Vec<char> = glob.strip_prefix('/').unwrap_or(glob).chars().collect();
    let space = format!("[{JS_SPACE_CLASS}]");
    // JavaScript's `.` stops at its line terminators, which a path may hold.
    let any = r"[^\n\r\x{2028}\x{2029}]*";
    let mut out = String::new();
    let mut i = 0;
    while i < body.len() {
        let c = body[i];
        if c == '*' && body.get(i + 1) == Some(&'*') {
            let before = i == 0 || body[i - 1] == '/';
            let after = body.get(i + 2) == Some(&'/') || i + 2 == body.len();
            if before && after {
                if body.get(i + 2) == Some(&'/') {
                    out.push_str(&format!("(?:{any}/)?"));
                    i += 3;
                } else {
                    out.push_str(any);
                    i += 2;
                }
                continue;
            }
            out.push_str("[^/]*");
            i += 2;
        } else if c == '*' {
            out.push_str("[^/]*");
            i += 1;
        } else if c == '?' {
            out.push_str("[^/]");
            i += 1;
        } else if c == '[' {
            let close = (i + 2..body.len()).find(|&at| body[at] == ']');
            match close {
                None => {
                    out.push_str(r"\[");
                    i += 1;
                }
                Some(close) => {
                    out.push_str(&glob_class(&body[i + 1..close])?);
                    i = close + 1;
                }
            }
        } else if c == '\\' && i + 1 < body.len() {
            let next = body[i + 1];
            out.push_str(&match next {
                'd' => "[0-9]".to_string(),
                'D' => "[^0-9]".to_string(),
                'w' => "[0-9A-Za-z_]".to_string(),
                'W' => "[^0-9A-Za-z_]".to_string(),
                's' => space.clone(),
                'S' => format!("[^{JS_SPACE_CLASS}]"),
                'b' => r"(?-u:\b)".to_string(),
                'B' => r"(?-u:\B)".to_string(),
                'n' => r"\n".to_string(),
                'r' => r"\r".to_string(),
                't' => r"\t".to_string(),
                'f' => r"\x0C".to_string(),
                'v' => r"\x0B".to_string(),
                other => regex::escape(&other.to_string()),
            });
            i += 2;
        } else {
            out.push_str(&regex::escape(&c.to_string()));
            i += 1;
        }
    }
    let full = if anchored {
        format!(r"\A{out}\z")
    } else {
        format!(r"(?:\A|/){out}\z")
    };
    Regex::new(&full).ok()
}

/// A glob's bracket expression as `globToRegExp` writes it into a JavaScript class: a leading `!`
/// negates, each backslash is a literal backslash, and `-` between two characters is a range.
fn glob_class(inner: &[char]) -> Option<String> {
    let mut chars: Vec<char> = inner.to_vec();
    let negated = matches!(chars.first(), Some('!' | '^'));
    if negated {
        chars.remove(0);
    }
    if chars.is_empty() {
        // `[^]`: any character.
        return Some(r"[\x{0}-\x{10FFFF}]".to_string());
    }
    let mut out = String::from(if negated { "[^" } else { "[" });
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if i + 2 < chars.len() && chars[i + 1] == '-' {
            if chars[i + 2] < c {
                return None;
            }
            out.push_str(&format!(
                "{}-{}",
                regex::escape(&c.to_string()),
                regex::escape(&chars[i + 2].to_string())
            ));
            i += 3;
        } else {
            out.push_str(&class_literal(c));
            i += 1;
        }
    }
    out.push(']');
    Some(out)
}

fn class_literal(c: char) -> String {
    if c.is_ascii_alphanumeric() {
        c.to_string()
    } else {
        format!(r"\x{{{:X}}}", c as u32)
    }
}

/// The lines of one `.gitattributes` file at `dir` ("" for the repo's root) that set a Linguist
/// attribute; `None` when a pattern is one JavaScript refuses, which fails the TypeScript.
fn parse_gitattributes(dir: &str, text: &str) -> Option<Vec<Line>> {
    let mut lines = Vec::new();
    for raw in text.split('\n') {
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        let line = raw.trim_matches(is_js_space);
        if line.is_empty() || line.starts_with('#') || line.starts_with("[attr]") {
            continue;
        }
        let mut words = line.split(is_js_space).filter(|w| !w.is_empty());
        let Some(pattern) = words.next() else {
            continue;
        };
        if pattern.starts_with('!') {
            continue;
        }
        let mut attributes = Vec::new();
        for word in words {
            let (prefix, rest) = match word.chars().next() {
                Some(p @ ('-' | '!')) if word.len() > 1 && !word[1..].starts_with('=') => {
                    (Some(p), &word[1..])
                }
                _ => (None, word),
            };
            let (name, value) = match rest.split_once('=') {
                Some((name, value)) => (name, Some(value)),
                None => (rest, None),
            };
            let Some(name) = LINGUIST_ATTRIBUTES.iter().find(|a| **a == name) else {
                continue;
            };
            let state = match prefix {
                Some('-') => Some(AttributeValue::Flag(false)),
                Some(_) => None,
                None => Some(value.map_or(AttributeValue::Flag(true), |v| {
                    AttributeValue::Value(v.to_string())
                })),
            };
            attributes.push((*name, state));
        }
        if !attributes.is_empty() && !pattern.ends_with('/') {
            lines.push(Line {
                dir: dir.to_string(),
                pattern: glob_pattern(pattern)?,
                attributes,
            });
        }
    }
    Some(lines)
}

/// The Linguist attributes of each path, from every `.gitattributes` file of a tree.
#[derive(Default)]
pub struct GitAttributes {
    lines: Vec<Line>,
}

impl GitAttributes {
    /// `files` holds each `.gitattributes` file's path and text, in the tree's order. Refused, as
    /// the TypeScript throws, when a line's pattern is one JavaScript cannot compile.
    pub fn new(files: &[(String, String)]) -> Result<GitAttributes, String> {
        let mut parsed = Vec::new();
        for (path, text) in files {
            let dir = path.rsplit_once('/').map_or("", |(dir, _)| dir);
            let depth = if dir.is_empty() {
                0
            } else {
                dir.split('/').count()
            };
            let lines = parse_gitattributes(dir, text)
                .ok_or_else(|| format!("{path} holds a pattern that cannot be read"))?;
            parsed.push((depth, lines));
        }
        // Shallower files first, so a deeper file's line, read later, wins.
        parsed.sort_by_key(|(depth, _)| *depth);
        Ok(GitAttributes {
            lines: parsed.into_iter().flat_map(|(_, lines)| lines).collect(),
        })
    }

    /// Whether any file sets a Linguist attribute.
    pub fn is_empty(&self) -> bool {
        self.lines.is_empty()
    }

    /// The Linguist attributes of a path; an attribute no line names is absent.
    pub fn of(&self, rel_path: &str) -> Attributes {
        let mut out = Attributes::new();
        for line in &self.lines {
            let rel = if line.dir.is_empty() {
                rel_path
            } else {
                match rel_path
                    .strip_prefix(line.dir.as_str())
                    .and_then(|r| r.strip_prefix('/'))
                {
                    Some(rel) => rel,
                    None => continue,
                }
            };
            if !line.pattern.is_match(rel) {
                continue;
            }
            for (name, value) in &line.attributes {
                match value {
                    None => {
                        out.remove(name);
                    }
                    Some(value) => {
                        out.insert(name, value.clone());
                    }
                }
            }
        }
        out
    }
}

/// `attributeFlag`: a boolean attribute's meaning, as Linguist's boolean_attribute: anything but
/// unset or `false` is true; `None` when unspecified.
pub fn attribute_flag(value: Option<&AttributeValue>) -> Option<bool> {
    value.map(|v| {
        !matches!(v, AttributeValue::Flag(false)) && *v != AttributeValue::Value("false".into())
    })
}

#[cfg(test)]
mod tests {
    use super::{AttributeValue, GitAttributes, attribute_flag};

    fn attributes(files: &[(&str, &str)]) -> GitAttributes {
        let files: Vec<(String, String)> = files
            .iter()
            .map(|(p, t)| (p.to_string(), t.to_string()))
            .collect();
        GitAttributes::new(&files).unwrap()
    }

    fn language(attributes: &GitAttributes, path: &str) -> Option<AttributeValue> {
        attributes.of(path).get("linguist-language").cloned()
    }

    #[test]
    fn a_deeper_file_and_a_later_line_win() {
        let deeper = attributes(&[
            (
                ".gitattributes",
                "*.inc linguist-language=C\n*.inc linguist-language=Perl\n",
            ),
            ("sub/.gitattributes", "*.inc linguist-language=Python\n"),
        ]);
        assert_eq!(
            language(&deeper, "a.inc"),
            Some(AttributeValue::Value("Perl".into()))
        );
        assert_eq!(
            language(&deeper, "sub/b.inc"),
            Some(AttributeValue::Value("Python".into()))
        );
    }

    #[test]
    fn globs_follow_git() {
        let set = attributes(&[(
            ".gitattributes",
            "third_party/** linguist-vendored\ndist/ linguist-vendored\n/top.js linguist-generated\n**/gen/*.c linguist-generated\nx?.[ch] -linguist-vendored\n",
        )]);
        assert_eq!(
            set.of("third_party/a/b.c").get("linguist-vendored"),
            Some(&AttributeValue::Flag(true))
        );
        assert!(set.of("dist/a.js").is_empty());
        assert!(set.of("top.js").get("linguist-generated").is_some());
        assert!(set.of("a/top.js").get("linguist-generated").is_none());
        assert!(set.of("a/b/gen/x.c").get("linguist-generated").is_some());
        assert!(set.of("gen/x.c").get("linguist-generated").is_some());
        assert_eq!(
            set.of("d/xa.h").get("linguist-vendored"),
            Some(&AttributeValue::Flag(false))
        );
    }

    #[test]
    fn an_unset_mark_and_a_macro_line() {
        let set = attributes(&[(
            ".gitattributes",
            "# c\n[attr]bin -diff\n!neg linguist-vendored\n*.js linguist-vendored\nlib/*.js !linguist-vendored\n",
        )]);
        assert!(set.of("a.js").get("linguist-vendored").is_some());
        assert!(
            set.of("lib/a.js").get("linguist-vendored").is_none()
                && set.of("dist/a.js").get("linguist-generated").is_none()
        );
    }

    #[test]
    fn a_flag_means_what_linguist_reads() {
        assert_eq!(attribute_flag(None), None);
        assert_eq!(
            attribute_flag(Some(&AttributeValue::Flag(false))),
            Some(false)
        );
        assert_eq!(
            attribute_flag(Some(&AttributeValue::Value("false".into()))),
            Some(false)
        );
        assert_eq!(
            attribute_flag(Some(&AttributeValue::Value("yes".into()))),
            Some(true)
        );
    }
}
