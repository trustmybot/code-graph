//! The paths of TypeScript and JavaScript code that constants of other files give a part of: the
//! extractor stores what each is made of (`code_graph_extract::typescript::paths`), and here, with
//! every file of the commit at hand, each becomes the path it is, or one that cannot be known.
use std::cell::RefCell;
use std::collections::HashMap;

use code_graph_extract::contract::{
    EdgeChange, ExtractedEdge, ExtractedExport, LOADED, LOADED_VARIABLE, PathConstant, READS_FILE,
    RUNS, UNKNOWN_PATH, UnfinishedPath,
};
use code_graph_extract::typescript::outside_module;
use code_graph_extract::typescript::paths::{By, Value, is_made, make, relative};

use crate::posix;
use crate::resolver::{Origin, Resolver, VALUE_REFERENCE};

/// The most constants a path is followed through, each in another file and one the value of the last.
/// The re-exports on the way to each are not counted.
const STEPS_MAX: usize = 8;

/// Whether another file may give a part of a path an edge needs.
fn needs_a_file(edge: &ExtractedEdge) -> bool {
    edge.hint.as_deref().is_some_and(is_made)
}

fn holds_a_made_path(export: &ExtractedExport) -> bool {
    matches!(export, ExtractedExport::Held { source, .. } if is_made(source))
}

/// Whether a file's extraction has a path to settle.
pub fn has_paths_to_settle(
    edges: &[ExtractedEdge],
    unfinished: &[UnfinishedPath],
    exports: &[ExtractedExport],
) -> bool {
    !unfinished.is_empty()
        || edges.iter().any(needs_a_file)
        || exports.iter().any(holds_a_made_path)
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
    /// file itself would write it. For one that stays unknown, the edges are those the extractor kept
    /// beside it: what they are when the file itself shows that the path is unknown.
    pub fn settle(
        &self,
        from: &str,
        edges: Vec<ExtractedEdge>,
        unfinished: Vec<UnfinishedPath>,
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
        let unknown = unfinished
            .into_iter()
            .filter(|u| self.specifier(from, &u.path).is_none())
            .flat_map(|u| u.changes)
            .collect();
        changed(edges, unknown)
            .into_iter()
            .filter_map(|edge| self.settled(from, edge))
            .collect()
    }

    fn settled(&self, from: &str, mut edge: ExtractedEdge) -> Option<ExtractedEdge> {
        let Some(made) = edge.hint.as_deref().filter(|hint| is_made(hint)) else {
            return Some(edge);
        };
        // A file run or read by an unknown path has no edge; what a load's leave is in `changed`.
        let path = self.specifier(from, made)?;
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
                    // A name whose search was cut leaves the path not known.
                    match self.resolver.origin_of(&module, name).ok()?? {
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

/// The edges of a file with those of each change in place of the ones it replaces. Where one use rests
/// on two unknown paths, the change of the first stands.
fn changed(edges: Vec<ExtractedEdge>, mut changes: Vec<EdgeChange>) -> Vec<ExtractedEdge> {
    // A use that wrote no edge starts where the next one does.
    changes.sort_by_key(|change| (change.at, change.count));
    let mut out = Vec::with_capacity(edges.len());
    let mut edges = edges.into_iter();
    let mut next = 0;
    for change in changes {
        if change.at < next {
            continue;
        }
        out.extend(edges.by_ref().take(change.at - next));
        out.extend(change.edges);
        next = change.at + change.count;
        edges.by_ref().take(change.count).for_each(drop);
    }
    out.extend(edges);
    out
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
    fn a_change_gives_way_to_the_edges_it_replaces_alone() {
        let named = |names: &str| -> Vec<ExtractedEdge> {
            let edge = |name: char| ExtractedEdge {
                dst_name: name.to_string(),
                ..Default::default()
            };
            names.chars().map(edge).collect()
        };
        let change = |at, count, names| EdgeChange {
            at,
            count,
            edges: named(names),
        };
        for (changes, left) in [
            (vec![], "abcd"),
            (vec![change(1, 2, "x")], "axd"),
            (vec![change(3, 1, ""), change(0, 0, "x")], "xabc"),
            // Nothing written, then a use at the same place.
            (vec![change(1, 1, "y"), change(1, 0, "x")], "axycd"),
            // One use of two unknown paths.
            (vec![change(1, 1, ""), change(1, 1, "")], "acd"),
            (vec![change(4, 0, "x")], "abcdx"),
        ] {
            assert_eq!(changed(named("abcd"), changes), named(left));
        }
    }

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
