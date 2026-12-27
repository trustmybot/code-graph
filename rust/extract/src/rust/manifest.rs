//! A package's Cargo.toml (The Cargo Book, "The Manifest Format"), read through tree-sitter's TOML
//! grammar for what a path of its code rests on: the edition, the library's name and file, and the
//! crates it depends on that are in a folder, with what a workspace gives its members of these.
use std::collections::BTreeSet;

use tree_sitter::Node;

use crate::settings::quoted::unquoted;
use crate::tree::{named, parse, text};

/// The tables that name the crates a package's code may use, `[target.'cfg(…)'.dependencies]` too
/// (The Cargo Book, "Specifying Dependencies").
const DEPENDENCIES: [&str; 5] = [
    "dependencies",
    "dev-dependencies",
    "dev_dependencies",
    "build-dependencies",
    "build_dependencies",
];
/// The edition of a package that names none.
const FIRST_EDITION: &str = "2015";

/// One value a manifest writes: the keys to it, and its text when it is a string or a boolean.
type Written = (Vec<String>, Option<String>);

/// What a manifest writes, each value by its keys. What an array of tables holds is left out.
#[derive(Debug, Default)]
pub struct Manifest {
    values: Vec<Written>,
    tables: BTreeSet<Vec<String>>,
}

/// A crate a package depends on, under the name `key`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Dependency {
    pub key: String,
    /// The name of the package it is, where the key is another name for it.
    pub package: Option<String>,
    /// Its folder, from the manifest's.
    pub path: Option<String>,
    /// Whether the workspace of the package says what it is.
    pub inherited: bool,
}

/// The parts of a key, one for a bare or a quoted one.
fn parts_of(key: Node<'_>, src: &str) -> Vec<String> {
    match key.kind() {
        "dotted_key" => named(key)
            .into_iter()
            .flat_map(|part| parts_of(part, src))
            .collect(),
        "quoted_key" => vec![unquoted(text(key, src))],
        "bare_key" => vec![text(key, src).to_string()],
        _ => Vec::new(),
    }
}

fn head_of(node: Node<'_>, src: &str) -> Vec<String> {
    let key = named(node).into_iter().next();
    key.map_or(Vec::new(), |key| parts_of(key, src))
}

impl Manifest {
    /// None when `src` is no TOML the grammar reads whole.
    pub fn read(rel_path: &str, src: &str) -> Option<Self> {
        let tree = parse(tree_sitter_toml_ng::LANGUAGE.into(), rel_path, src).ok()?;
        if tree.root_node().has_error() {
            return None;
        }
        let mut manifest = Self::default();
        for child in named(tree.root_node()) {
            match child.kind() {
                "pair" => manifest.pair(child, &[], src),
                "table" => {
                    let head = head_of(child, src);
                    for pair in named(child).into_iter().filter(|c| c.kind() == "pair") {
                        manifest.pair(pair, &head, src);
                    }
                    manifest.tables.insert(head);
                }
                _ => {}
            }
        }
        Some(manifest)
    }

    fn pair(&mut self, pair: Node<'_>, above: &[String], src: &str) {
        let path = [above, &head_of(pair, src)].concat();
        let Some(value) = named(pair).pop() else {
            return;
        };
        if value.kind() == "inline_table" {
            for inner in named(value).into_iter().filter(|c| c.kind() == "pair") {
                self.pair(inner, &path, src);
            }
            self.tables.insert(path);
            return;
        }
        let written = match value.kind() {
            "string" => Some(unquoted(text(value, src))),
            "boolean" => Some(text(value, src).to_string()),
            _ => None,
        };
        self.values.push((path, written));
    }

    fn at(&self, path: &[&str]) -> Option<&str> {
        let mut values = self.values.iter();
        let (_, value) = values.find(|(keys, _)| keys == path)?;
        value.as_deref()
    }

    fn has_table(&self, name: &str) -> bool {
        let mut tables = self.tables.iter();
        tables.any(|t| t.first().is_some_and(|first| first == name))
    }

    pub fn is_workspace(&self) -> bool {
        self.has_table("workspace")
    }

    /// The name of its package, None for a manifest that is a workspace's alone.
    pub fn package(&self) -> Option<&str> {
        self.at(&["package", "name"])
    }

    /// The edition its package is written in, by its own text or that of its workspace's manifest;
    /// None when it has no package, or takes the edition of a workspace that names none.
    pub fn edition<'a>(&'a self, workspace: Option<&'a Self>) -> Option<&'a str> {
        self.package()?;
        if self.at(&["package", "edition", "workspace"]) == Some("true") {
            return workspace?.at(&["workspace", "package", "edition"]);
        }
        Some(self.at(&["package", "edition"]).unwrap_or(FIRST_EDITION))
    }

    /// Whether a path of a `use` starts at the root of the crate in `edition`, as before 2018 (The
    /// Edition Guide, "Path and module system changes").
    pub fn starts_at_root(edition: &str) -> bool {
        edition == FIRST_EDITION
    }

    /// The name the library is written by in the code of other crates.
    pub fn library(&self) -> Option<String> {
        let name = self.at(&["lib", "name"]).or_else(|| self.package())?;
        Some(crate_name(name))
    }

    /// The file `[lib]` names as the library's root.
    pub fn library_file(&self) -> Option<&str> {
        self.at(&["lib", "path"])
    }

    /// The crates the package's tables name.
    pub fn dependencies(&self) -> Vec<Dependency> {
        self.named_under(|above| match above {
            [table] => DEPENDENCIES.contains(&table.as_str()),
            [target, _, table] => target == "target" && DEPENDENCIES.contains(&table.as_str()),
            _ => false,
        })
    }

    /// The crates a workspace names for its members.
    pub fn shared(&self) -> Vec<Dependency> {
        self.named_under(|above| matches!(above, [a, b] if a == "workspace" && b == "dependencies"))
    }

    /// The crates of each table whose own keys `is_table` takes.
    fn named_under(&self, is_table: impl Fn(&[String]) -> bool) -> Vec<Dependency> {
        let mut found: BTreeSet<Vec<String>> = BTreeSet::new();
        for path in self.values.iter().map(|(path, _)| path).chain(&self.tables) {
            for end in 1..path.len() {
                if is_table(&path[..end]) {
                    found.insert(path[..=end].to_vec());
                    break;
                }
            }
        }
        let read = |at: Vec<String>| {
            let given = |name: &str| {
                let mut keys: Vec<&str> = at.iter().map(String::as_str).collect();
                keys.push(name);
                self.at(&keys).map(str::to_string)
            };
            Dependency {
                package: given("package"),
                path: given("path"),
                inherited: given("workspace").as_deref() == Some("true"),
                key: at.last().cloned().unwrap_or_default(),
            }
        };
        found.into_iter().map(read).collect()
    }
}

/// The name of a package or of a dependency as code writes it: `-` is no part of a name there.
pub fn crate_name(name: &str) -> String {
    name.replace('-', "_")
}

#[cfg(test)]
mod tests {
    use super::{Dependency, Manifest};

    fn read(text: &str) -> Manifest {
        Manifest::read("Cargo.toml", text).expect("a manifest")
    }

    #[test]
    fn the_edition_is_the_packages_the_workspaces_or_the_first() {
        let shared = read("[workspace.package]\nedition = \"2021\"\n");
        for (text, edition) in [
            ("[package]\nname = \"a\"\n", Some("2015")),
            ("[package]\nname = \"a\"\nedition = '2018'\n", Some("2018")),
            (
                "[package]\nname = \"a\"\nedition.workspace = true\n",
                Some("2021"),
            ),
            (
                "[package]\nname = \"a\"\nedition = { workspace = true }\n",
                Some("2021"),
            ),
            ("[workspace]\nmembers = [\"a\"]\n", None),
        ] {
            assert_eq!(read(text).edition(Some(&shared)), edition, "{text}");
        }
        assert!(shared.is_workspace());
        assert!(Manifest::read("Cargo.toml", "[package\nname = 1").is_none());
    }

    #[test]
    fn a_dependency_is_read_in_each_way_to_write_it() {
        let manifest = read(
            "[package]\nname = \"the-app\"\n[lib]\npath = \"lib/a.rs\"\n[dependencies]\none = \"1\"\ntwo = { path = \"../two\", version = \"1\" }\nthree.workspace = true\n[dependencies.four]\npackage = \"real-four\"\npath = \"../four\"\n[target.'cfg(unix)'.dev-dependencies]\nfive = { path = \"five\" }\n[[bin]]\nname = \"b\"\n[features]\nx = [\"one\"]\n",
        );
        let of = |key: &str, package: Option<&str>, path: Option<&str>, inherited| Dependency {
            key: key.to_string(),
            package: package.map(str::to_string),
            path: path.map(str::to_string),
            inherited,
        };
        assert_eq!(
            manifest.dependencies(),
            [
                of("four", Some("real-four"), Some("../four"), false),
                of("one", None, None, false),
                of("three", None, None, true),
                of("two", None, Some("../two"), false),
                of("five", None, Some("five"), false),
            ]
        );
        assert_eq!(manifest.library().as_deref(), Some("the_app"));
        assert_eq!(manifest.library_file(), Some("lib/a.rs"));
        let shared = read("[workspace.dependencies]\nthree = { path = \"three\" }\n");
        assert_eq!(shared.shared(), [of("three", None, Some("three"), false)]);
    }
}
