//! The paths of TypeScript and JavaScript code that constants of other files give a part of: the
//! extractor stores what each is made of (`code_graph_extract::typescript::paths`), and here, with
//! every file of the commit at hand, each becomes the path it is, or one that cannot be known.
use std::cell::RefCell;
use std::collections::HashMap;

use code_graph_extract::contract::{
    ExtractedEdge, ExtractedExport, LOADED, LOADED_VARIABLE, PathConstant, READS_FILE, RUNS,
    UNKNOWN_PATH,
};
use code_graph_extract::typescript::outside_module;
use code_graph_extract::typescript::paths::{By, Value, is_made, make, relative};

use crate::posix;
use crate::resolver::{Origin, Resolver, VALUE_REFERENCE, without_load};

/// The most constants a path is followed through, each in another file and one the value of the last.
/// The re-exports on the way to each are not counted.
const STEPS_MAX: usize = 8;

/// Whether another file may give a part of a path an edge needs.
fn needs_a_file(edge: &ExtractedEdge) -> bool {
    edge.hint.as_deref().is_some_and(is_made) || made_of(edge).is_some()
}

/// What the path of a load that is unknown until other files are read is made of.
fn made_of(edge: &ExtractedEdge) -> Option<&str> {
    let unknown = edge.hint.as_deref() == Some(UNKNOWN_PATH);
    let made = edge.key.as_ref().filter(|_| unknown)?.first()?;
    is_made(made).then_some(made)
}

fn holds_a_made_path(export: &ExtractedExport) -> bool {
    matches!(export, ExtractedExport::Held { source, .. } if is_made(source))
}

/// Whether a file's extraction has a path to settle.
pub fn has_paths_to_settle(edges: &[ExtractedEdge], exports: &[ExtractedExport]) -> bool {
    edges.iter().any(needs_a_file) || exports.iter().any(holds_a_made_path)
}

/// A constant of a file and how many more may be followed from it, with its value.
type Known = HashMap<(String, String, usize), Option<Value>>;

/// Puts together the paths of a commit's files.
pub struct Paths<'a> {
    resolver: &'a Resolver,
    constants: HashMap<&'a str, HashMap<&'a str, &'a Value>>,
    known: RefCell<Known>,
}

impl<'a> Paths<'a> {
    /// `constants` is each file with the constants it exports.
    pub fn new(
        resolver: &'a Resolver,
        constants: impl Iterator<Item = (&'a str, &'a [PathConstant])>,
    ) -> Self {
        let constants = constants
            .map(|(file, list)| {
                let by_name = list.iter().map(|c| (c.name.as_str(), &c.value)).collect();
                (file, by_name)
            })
            .collect();
        Self {
            resolver,
            constants,
            known: RefCell::default(),
        }
    }

    /// The edges and the exports of the file `from`, each path that needed another file now as the
    /// file itself would write it. One that stays unknown leaves what an unknown path does: an
    /// import of it that names none, and uses of names nothing gives.
    pub fn settle(
        &self,
        from: &str,
        edges: Vec<ExtractedEdge>,
        exports: &mut [ExtractedExport],
    ) -> Vec<ExtractedEdge> {
        for export in exports {
            if let ExtractedExport::Held { source, .. } = export
                && is_made(source)
            {
                *source = self
                    .specifier(from, source)
                    .unwrap_or_else(|| UNKNOWN_PATH.to_string());
            }
        }
        edges
            .into_iter()
            .filter_map(|edge| self.settled(from, edge))
            .collect()
    }

    fn settled(&self, from: &str, mut edge: ExtractedEdge) -> Option<ExtractedEdge> {
        if let Some(made) = made_of(&edge) {
            if self.specifier(from, made).is_some() {
                return None;
            }
            edge.key = None;
            return Some(edge);
        }
        let Some(made) = edge.hint.as_deref().filter(|hint| is_made(hint)) else {
            return Some(edge);
        };
        let Some(path) = self.specifier(from, made) else {
            // Another edge says that the path of the load is unknown.
            return without_load(&edge).map(|edge| ExtractedEdge {
                hint: edge.hint.map(|_| UNKNOWN_PATH.to_string()),
                ..edge
            });
        };
        if [RUNS, READS_FILE].contains(&edge.kind.as_str()) {
            edge.dst_name = posix::basename(&path);
        }
        let used = matches!(edge.bound.as_deref(), Some(LOADED | LOADED_VARIABLE));
        let member_read = edge.kind == VALUE_REFERENCE && edge.local.is_none();
        if used && (edge.call == Some(1) || member_read) {
            edge.external = outside_module(&path);
        }
        edge.hint = Some(path);
        Some(edge)
    }

    /// The path the text of a made path gives, as an import statement of `from` writes it; `None`
    /// when it is not known.
    fn specifier(&self, from: &str, made: &str) -> Option<String> {
        match self.value(from, &Value::of_hint(made)?, STEPS_MAX)? {
            Value::Text(text) => (!text.is_empty()).then_some(text),
            Value::Path(path) | Value::Url(path) => from_folder_of(from, &path),
            _ => None,
        }
    }

    /// A value written in `file`, its paths from the repo's root, when at most `steps` constants
    /// lead to it. A cycle never ends, so it runs out of steps.
    fn value(&self, file: &str, value: &Value, steps: usize) -> Option<Value> {
        match value {
            Value::Made { by, of } => {
                let parts: Option<Vec<Value>> =
                    of.iter().map(|v| self.value(file, v, steps)).collect();
                make(*by, parts?)
            }
            Value::Named { module, names } => {
                let mut module = self.resolver.module_file(file, module)?;
                for (at, name) in names.iter().enumerate() {
                    match self.resolver.origin_of(&module, name)? {
                        Origin::Namespace(next) => module = next,
                        Origin::Symbol(_) => return None,
                        Origin::Declared { path, name } => {
                            let constant = self.constant(path, name, steps.checked_sub(1)?)?;
                            return names[at + 1..].iter().try_fold(constant, |value, member| {
                                make(By::member(member)?, vec![value])
                            });
                        }
                    }
                }
                None
            }
            written => Some(written.from_root(file)),
        }
    }

    fn constant(&self, file: String, name: String, steps: usize) -> Option<Value> {
        let value = *self.constants.get(file.as_str())?.get(name.as_str())?;
        let key = (file, name, steps);
        if let Some(known) = self.known.borrow().get(&key) {
            return known.clone();
        }
        let found = self.value(&key.0, value, steps);
        self.known.borrow_mut().insert(key, found.clone());
        found
    }
}

/// A path from the repo's root as an import statement of the file `from` writes it.
fn from_folder_of(from: &str, path: &str) -> Option<String> {
    let path = relative(path)?;
    let path = path.strip_prefix("./").unwrap_or(&path);
    let folder = posix::dirname(from);
    let folders: Vec<&str> = folder.split('/').filter(|f| *f != ".").collect();
    let parts: Vec<&str> = path.split('/').collect();
    // The last part stays, so a path to the folder itself is named from the one above.
    let shared = folders
        .iter()
        .zip(&parts[..parts.len() - 1])
        .take_while(|(a, b)| a == b)
        .count();
    let up = "../".repeat(folders.len() - shared);
    let dots = if up.is_empty() && parts[0] != ".." {
        "./"
    } else {
        &up
    };
    Some(format!("{dots}{}", parts[shared..].join("/")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_from_the_root_is_written_from_a_file_s_folder() {
        for (from, path, written) in [
            ("tests/a.ts", "tests/lib/../../src/cli.ts", "../src/cli.ts"),
            ("tests/unit/a.ts", "./src/cli.ts", "../../src/cli.ts"),
            ("tests/a.ts", "tests/lib/x.ts", "./lib/x.ts"),
            ("tests/lib/a.ts", "tests/b.ts", "../b.ts"),
            ("a.ts", "./src/cli.ts", "./src/cli.ts"),
            ("src/a.ts", "src", "../src"),
            ("src/a.ts", "./src/", "./"),
            ("src/a.ts", "tests/..", "../"),
            ("a.ts", ".", "./"),
            ("src/a.ts", "lib/../../other/b.ts", "../../other/b.ts"),
            ("a.ts", "../other/b.ts", "../other/b.ts"),
        ] {
            assert_eq!(
                from_folder_of(from, path).as_deref(),
                Some(written),
                "{path} in {from}"
            );
        }
    }
}
