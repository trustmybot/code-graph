//! What a path in TypeScript or JavaScript code is made of, and the path that gives. An extraction is
//! kept by the file's own text, so a part another file gives stays the name of an import here, and
//! the resolver puts the path together by the same rules once it has every file
//! (docs/CODE_GRAPH.md, "How a name is looked up").
use serde::{Deserialize, Serialize};

/// The longest a path is followed, in characters.
const PATH_MAX: usize = 4096;
/// The most parts a path with a name of another file is made of.
const PARTS_MAX: usize = 32;
/// The longest text of a constant kept for other files; a longer one, or one of several lines, is no
/// path.
const CONSTANT_MAX: usize = 1024;
/// The file's own name in a path from its folder: an extraction does not know the name.
const OWN_FILE: &str = "\0";
/// What the text of a path that needs another file's constant starts with; no package name or
/// relative path is spelled so.
const MADE_PATH: &str = "<path of> ";

/// A value a path is made of.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Value {
    Text(String),
    /// A path from the file's own folder.
    Path(String),
    /// A file URL, as the path it names from the file's own folder.
    Url(String),
    /// What `names` lead to from `module`, as the file imports it: an export, then its members.
    Named {
        module: String,
        names: Vec<String>,
    },
    /// What `by` makes of values of which one at least needs another file.
    Made {
        by: By,
        of: Vec<Value>,
    },
}

/// How values make another.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum By {
    /// Two parts written one after the other, by a `+` or in a template.
    Sum,
    /// `join`, `resolve` and `dirname` of `path`.
    Join,
    Resolve,
    Dirname,
    /// `fileURLToPath` of `url`.
    ToPath,
    /// `new URL(written, base)`.
    Url,
    /// The `href` and the `pathname` of a URL.
    Href,
    Pathname,
    /// A path, and no text or URL: what a process takes as a file among its arguments.
    Argument,
    /// A path or a file URL, and no text, which starts at the process's working folder.
    File,
}

impl By {
    /// How a member of a URL is made.
    pub fn member(name: &str) -> Option<Self> {
        match name {
            "href" => Some(Self::Href),
            "pathname" => Some(Self::Pathname),
            _ => None,
        }
    }
}

impl Value {
    pub fn own_folder() -> Self {
        Self::Path(".".to_string())
    }

    pub fn own_file() -> Self {
        Self::Path(OWN_FILE.to_string())
    }

    pub fn own_url() -> Self {
        Self::Url(OWN_FILE.to_string())
    }

    /// Whether another file gives a part of it.
    pub fn needs_a_file(&self) -> bool {
        matches!(self, Self::Named { .. } | Self::Made { .. })
    }

    fn parts(&self) -> usize {
        match self {
            Self::Made { of, .. } => 1 + of.iter().map(Self::parts).sum::<usize>(),
            Self::Named { names, .. } => names.len(),
            _ => 1,
        }
    }

    fn is_short(&self) -> bool {
        match self {
            Self::Text(t) | Self::Path(t) | Self::Url(t) => t.len() <= PATH_MAX,
            _ => self.parts() <= PARTS_MAX,
        }
    }

    /// Whether it is worth keeping for the files that import it.
    pub fn may_be_a_path(&self) -> bool {
        match self {
            Self::Text(t) => t.len() <= CONSTANT_MAX && !t.contains('\n'),
            _ => true,
        }
    }

    /// The same value with its paths from the repo's root, when `file` is where it is written.
    pub fn from_root(&self, file: &str) -> Self {
        let (folder, name) = file.rsplit_once('/').unwrap_or((".", file));
        let rooted = |path: &str| format!("{folder}/{}", path.replace(OWN_FILE, name));
        match self {
            Self::Path(path) => Self::Path(rooted(path)),
            Self::Url(path) => Self::Url(rooted(path)),
            other => other.clone(),
        }
    }

    /// The text an edge carries for a value another file gives a part of.
    pub fn as_hint(&self) -> String {
        let json = serde_json::to_string(self).expect("a Value holds only strings");
        format!("{MADE_PATH}{json}")
    }

    /// The value `as_hint` wrote.
    pub fn of_hint(hint: &str) -> Option<Self> {
        serde_json::from_str(hint.strip_prefix(MADE_PATH)?).ok()
    }
}

/// Whether a hint is the text of a path that needs another file's constant.
pub fn is_made(hint: &str) -> bool {
    hint.starts_with(MADE_PATH)
}

/// The value `by` makes of `parts`, `None` when that is no known value.
pub fn make(by: By, parts: Vec<Value>) -> Option<Value> {
    let empty = Value::Text(String::new());
    let value = if by == By::Sum && parts.first() == Some(&empty) {
        parts.into_iter().nth(1)?
    } else if parts.iter().any(Value::needs_a_file) {
        Value::Made { by, of: parts }
    } else {
        match by {
            By::Sum => {
                let [left, right] = parts.try_into().ok()?;
                joined(left, right)?
            }
            By::Join => path_join(parts)?,
            By::Resolve => path_resolve(parts)?,
            By::Url => match <[Value; 2]>::try_from(parts).ok()? {
                [Value::Text(written), Value::Url(base)] => url_from(&base, &written)?,
                _ => return None,
            },
            By::Dirname => match parts.into_iter().next()? {
                Value::Text(t) => Value::Text(folder_of(&t)),
                Value::Path(p) => Value::Path(format!("{p}/..")),
                _ => return None,
            },
            By::ToPath | By::Pathname => match parts.into_iter().next()? {
                Value::Url(url) => Value::Path(url),
                _ => return None,
            },
            By::Href => parts
                .into_iter()
                .next()
                .filter(|v| matches!(v, Value::Url(_)))?,
            By::Argument => parts
                .into_iter()
                .next()
                .filter(|v| matches!(v, Value::Path(_)))?,
            By::File => parts
                .into_iter()
                .next()
                .filter(|v| matches!(v, Value::Path(_) | Value::Url(_)))?,
        }
    };
    value.is_short().then_some(value)
}

/// A path from the file's folder as an import statement writes it; `None` for the file itself, whose
/// name is not known here.
pub fn relative(path: &str) -> Option<String> {
    let folder = path.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|p| *p != "..") => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    if parts.iter().any(|p| p.contains(OWN_FILE)) {
        return None;
    }
    let dots = if parts.first() == Some(&"..") {
        ""
    } else {
        "./"
    };
    let slash = if folder && !parts.is_empty() { "/" } else { "" };
    Some(format!("{dots}{}{slash}", parts.join("/")))
}

/// The folder of a text path, as `dirname` gives it.
fn folder_of(path: &str) -> String {
    match path.trim_end_matches('/').rsplit_once('/') {
        Some(("", _)) => "/".to_string(),
        Some((folder, _)) => folder.to_string(),
        None => ".".to_string(),
    }
}

/// Two parts written one after the other, by a `+` or in a template.
fn joined(left: Value, right: Value) -> Option<Value> {
    Some(match (left, right) {
        (Value::Text(a), Value::Text(b)) => Value::Text(a + &b),
        (Value::Text(a), other) if a.is_empty() => other,
        (Value::Text(a), Value::Path(b)) if a == "file://" => Value::Url(b),
        (Value::Path(a), Value::Text(b)) => {
            // After `.` or `..` more text would extend a folder's name, which is not known.
            let folder = matches!(a.rsplit('/').next(), Some("." | ".."));
            if folder && !b.is_empty() && !b.starts_with('/') {
                return None;
            }
            Value::Path(a + &b)
        }
        (Value::Url(a), Value::Text(b)) if b.is_empty() => Value::Url(a),
        _ => return None,
    })
}

/// `new URL(written, base)` for a file URL `base`.
fn url_from(base: &str, written: &str) -> Option<Value> {
    let path = written.split(['?', '#']).next().unwrap_or("");
    if path.contains(['%', '\\']) {
        return None;
    }
    // An absolute path or another scheme's URL names no file from here.
    let scheme = path.split('/').next().is_some_and(|p| p.contains(':'));
    if path.starts_with('/') || scheme {
        return Some(Value::Text(written.to_string()));
    }
    if path.is_empty() {
        return Some(Value::Url(base.to_string()));
    }
    let folder = base.rfind('/').map_or("", |slash| &base[..=slash]);
    let ends_in_dots = matches!(path.rsplit('/').next(), Some("." | ".."));
    let slash = if ends_in_dots { "/" } else { "" };
    Some(Value::Url(format!("{folder}{path}{slash}")))
}

/// `join` of `path`.
fn path_join(parts: Vec<Value>) -> Option<Value> {
    let mut parts = parts
        .into_iter()
        .filter(|p| *p != Value::Text(String::new()));
    let mut whole = parts.next()?;
    for part in parts {
        let Value::Text(part) = part else {
            return None;
        };
        match &mut whole {
            Value::Text(t) | Value::Path(t) => {
                t.push('/');
                t.push_str(&part);
            }
            _ => return None,
        }
    }
    match whole {
        // Joined text loses its leading `./`, as Node's does, so it names a package and no file.
        Value::Text(t) if !t.starts_with('/') => {
            let plain = relative(&t)?;
            let plain = plain.strip_prefix("./").unwrap_or(&plain);
            Some(Value::Text(plain.to_string()))
        }
        Value::Url(_) => None,
        other => Some(other),
    }
}

/// `resolve` of `path`: the last absolute part and what follows it. One with none starts at the
/// working folder, which the file does not give.
fn path_resolve(parts: Vec<Value>) -> Option<Value> {
    let mut whole: Option<Value> = None;
    for part in parts {
        whole = match (whole, part) {
            (_, Value::Path(p)) => Some(Value::Path(p)),
            (_, Value::Text(t)) if t.starts_with('/') => Some(Value::Text(t)),
            (None, Value::Text(_)) => None,
            (Some(Value::Path(p)), Value::Text(t)) => Some(Value::Path(format!("{p}/{t}"))),
            (Some(Value::Text(p)), Value::Text(t)) => Some(Value::Text(format!("{p}/{t}"))),
            _ => return None,
        };
    }
    whole
}
