//! The folders a project keeps its dependencies' sources in, as `cargo vendor` writes them. Cargo
//! learns of one from its settings, `.cargo/config.toml`: a `[source]` table says that a folder
//! replaces a source (The Cargo Book, "Source Replacement"). rust-analyzer runs on a scratch copy
//! of the repo, which holds neither, so the copy gets settings of code-graph's own that name the
//! same folders.
//!
//! The project's settings are never given to Cargo: they can name programs to run, such as
//! `build.rustc-wrapper`. Only the `[source]` tables are read from them, of those only the keys that
//! say which source it is and what replaces it, and only when a folder in the repo does, or one that
//! Cargo reads for the copy already, by the settings of Cargo's home or above the state folder.
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use code_graph_extract::within_max_depth;
use regex::Regex;
use tree_sitter::{Node, Parser};

use super::{Env, cargo_home, in_folder, lock_field};
use crate::contract::ToolInput;
use crate::python_env::{children, key_of, string_text};
use crate::scratch::plain;

/// The keys of a `[source]` table that say which source it is.
const IDENTITY: [&str; 5] = ["registry", "git", "branch", "tag", "rev"];
const DIRECTORY: &str = "directory";
const REPLACE_WITH: &str = "replace-with";

/// The file `cargo vendor` writes beside a crate's own, without which Cargo reads no crate there.
const CHECKSUM: &str = ".cargo-checksum.json";

/// The texts of one `[source]` table, by key.
type Source = BTreeMap<String, String>;

/// The folders that replace a workspace's sources.
#[derive(Debug, Default)]
pub struct Vendored {
    /// Each source a folder replaces, and each that says so in between, by name.
    sources: BTreeMap<String, Source>,
    folders: BTreeSet<PathBuf>,
    /// The folders that are not there.
    pub absent: Vec<String>,
    /// The folders outside the repo, which code-graph does not give to Cargo.
    pub outside: Vec<String>,
    /// The repo's folder, its links followed.
    repo: PathBuf,
}

impl Vendored {
    /// Those of the workspace in the folder `root` of the repo at `repo_dir`, read on disk, as Cargo
    /// reads them. `state_dir` is above the folder Cargo runs in for the copy.
    pub fn of(env: &Env, repo_dir: &Path, root: &str, state_dir: &str) -> Vendored {
        let Ok(repo) = real(repo_dir) else {
            return Vendored::default();
        };
        let home = PathBuf::from(cargo_home(env));
        let state = real(Path::new(state_dir)).unwrap_or_else(|_| state_dir.into());
        let for_copy = settings_of(&state, &home);
        let known: Vec<PathBuf> = for_copy
            .values()
            .filter_map(|source| real(Path::new(source.get(DIRECTORY)?)).ok())
            .collect();
        let settings = settings_of(&repo.join(root), &home);
        let mut out = Vendored {
            repo,
            ..Vendored::default()
        };
        for name in settings.keys() {
            let Some((chain, written)) = replaced_by(&settings, name) else {
                continue;
            };
            let Ok(folder) = real(Path::new(&written)) else {
                out.absent.push(written);
                continue;
            };
            if !folder.starts_with(&out.repo) && !known.contains(&folder) {
                out.outside.push(written);
                continue;
            }
            for name in chain {
                let mut source = settings[name].clone();
                if let Some(directory) = source.get_mut(DIRECTORY) {
                    *directory = folder.to_string_lossy().into_owned();
                }
                out.sources.insert(name.to_string(), source);
            }
            out.folders.insert(folder);
        }
        out
    }

    pub fn is_empty(&self) -> bool {
        self.folders.is_empty()
    }

    /// The crates in the folders, as `<name>-<version>`. Cargo tells a crate by its manifest, never
    /// by its folder's name.
    pub fn packages(&self) -> BTreeSet<String> {
        static PACKAGE: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?ms)^\[package\][^\n]*\n(.*?)(?:^\[|\z)").expect("a valid pattern")
        });
        self.folders
            .iter()
            .filter_map(|folder| std::fs::read_dir(folder).ok())
            .flat_map(|entries| entries.flatten())
            .filter_map(|entry| {
                let manifest = std::fs::read_to_string(entry.path().join("Cargo.toml")).ok()?;
                let package = PACKAGE.captures(&manifest)?;
                let field = |key| lock_field(&package[1], key);
                Some(format!("{}-{}", field("name")?, field("version")?))
            })
            .collect()
    }

    /// What the answers rest on: each folder that replaces a source, and the crates there.
    pub fn record(&self) -> String {
        format!("{:?} {:?}", self.sources, self.packages())
    }

    /// Writes the settings that name the folders beside the workspace's copy in the folder `root` of
    /// `copy`, the scratch copy of the repo. A folder whose Rust files the graph reads is named in
    /// the copy, so a call into it leads to the repo's own code.
    pub fn write(&self, input: &ToolInput, copy: &Path, root: &str) -> Result<(), String> {
        if self.is_empty() {
            return Ok(());
        }
        let mut in_copy = BTreeMap::new();
        for folder in &self.folders {
            let Some(rel) = self.path_in_repo(folder) else {
                continue;
            };
            let is_code = |file: &str| {
                file.ends_with(".rs")
                    && (rel == "." || file.strip_prefix(&rel).is_some_and(|f| f.starts_with('/')))
            };
            if input.files.iter().any(|(file, _)| is_code(file)) {
                let copied = copy.join(&rel);
                self.write_checksums(input, &copied, &rel)?;
                in_copy.insert(
                    folder.to_string_lossy().into_owned(),
                    copied.to_string_lossy().into_owned(),
                );
            }
        }
        let mut text = String::new();
        for (name, source) in &self.sources {
            text += &format!("[source.{}]\n", quoted(name));
            for (key, value) in source {
                let value = in_copy.get(value).unwrap_or(value);
                text += &format!("{key} = {}\n", quoted(value));
            }
        }
        let folder = copy.join(root).join(".cargo");
        std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
        std::fs::write(folder.join("config.toml"), text).map_err(|e| e.to_string())
    }

    /// A folder's path from the repo's root, "." being the root; None for one outside the repo.
    fn path_in_repo(&self, folder: &Path) -> Option<String> {
        let rel = folder.strip_prefix(&self.repo).ok()?;
        let parts: Vec<_> = rel.iter().map(|part| part.to_string_lossy()).collect();
        Some(if parts.is_empty() {
            ".".to_string()
        } else {
            parts.join("/")
        })
    }

    /// Writes the checksum file of each crate in `copied`, the copy of the repo's folder `rel`:
    /// the crate's own checksum, which Cargo.lock holds too, and none of its files', as the copy
    /// holds only some.
    fn write_checksums(&self, input: &ToolInput, copied: &Path, rel: &str) -> Result<(), String> {
        let entries = std::fs::read_dir(copied).map_err(|e| e.to_string())?;
        for entry in entries.flatten() {
            if !entry.path().join("Cargo.toml").is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let file = in_folder(&in_folder(rel, &name), CHECKSUM);
            let written = (input.read)(&file)
                .or_else(|| std::fs::read_to_string(self.repo.join(&file)).ok())
                .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
            let Some(written) = written else {
                continue;
            };
            let checksum = serde_json::json!({ "files": {}, "package": written["package"] });
            std::fs::write(entry.path().join(CHECKSUM), checksum.to_string())
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

/// The names of the sources from `name` to the one that is a folder, and that folder; None when
/// `name` is replaced by no folder.
fn replaced_by<'a>(
    settings: &'a BTreeMap<String, Source>,
    name: &'a str,
) -> Option<(Vec<&'a str>, String)> {
    let mut chain = vec![name];
    let mut source = settings.get(name)?;
    while let Some(next) = source.get(REPLACE_WITH) {
        if chain.contains(&next.as_str()) {
            return None;
        }
        chain.push(next);
        source = settings.get(next)?;
    }
    let folder = source.get(DIRECTORY).filter(|_| chain.len() > 1)?;
    Some((chain, folder.clone()))
}

/// The `[source]` tables of the settings Cargo reads when it runs in `folder`: those of the `.cargo`
/// folder there and in each folder above, then its home's; of a key written twice, the nearest.
fn settings_of(folder: &Path, home: &Path) -> BTreeMap<String, Source> {
    let mut out: BTreeMap<String, Source> = BTreeMap::new();
    let above = folder.ancestors().map(|dir| dir.join(".cargo"));
    for dir in above.chain([home.to_path_buf()]) {
        // Of the two names, Cargo reads the older when both are there.
        let read = |name: &str| std::fs::read_to_string(dir.join(name)).ok();
        let Some(text) = read("config").or_else(|| read("config.toml")) else {
            continue;
        };
        for (source, key, mut value) in source_settings(&text) {
            if key == DIRECTORY {
                // A relative folder is below the one that holds the settings' own folder.
                let base = dir.parent().unwrap_or(&dir);
                value = base.join(value).to_string_lossy().into_owned();
            }
            out.entry(source).or_default().entry(key).or_insert(value);
        }
    }
    out
}

/// The settings `source.<name>.<key> = "<text>"` in a TOML text that say what a source is or what
/// replaces it, however the file writes its tables; none when it is not read as TOML.
fn source_settings(text: &str) -> Vec<(String, String, String)> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut parser = Parser::new();
    let tree = parser
        .set_language(&tree_sitter_toml_ng::LANGUAGE.into())
        .ok()
        .and_then(|()| parser.parse(text, None))
        .filter(within_max_depth)
        .filter(|tree| !tree.root_node().has_error());
    let Some(tree) = tree else {
        return Vec::new();
    };
    let mut found = Vec::new();
    read_pairs(tree.root_node(), &[], text, &mut found);
    for table in children(tree.root_node()) {
        if table.kind() == "table" {
            read_pairs(table, &key_of(table, text), text, &mut found);
        }
    }
    found
}

/// Adds the source settings among the pairs of a table at `path`, and of the tables in it.
fn read_pairs(table: Node, path: &[String], text: &str, found: &mut Vec<(String, String, String)>) {
    for pair in children(table).into_iter().filter(|c| c.kind() == "pair") {
        let path = [path, &key_of(pair, text)].concat();
        let Some(value) = children(pair).pop() else {
            continue;
        };
        match (value.kind(), &path[..]) {
            ("inline_table", _) => read_pairs(value, &path, text, found),
            ("string", [table, source, key])
                if table == "source"
                    && (IDENTITY.contains(&key.as_str())
                        || key == DIRECTORY
                        || key == REPLACE_WITH) =>
            {
                found.push((source.clone(), key.clone(), string_text(value, text)));
            }
            _ => {}
        }
    }
}

/// A text as a TOML string. JSON writes one as TOML does, but for the delete character, which TOML
/// wants escaped.
fn quoted(text: &str) -> String {
    serde_json::Value::from(text)
        .to_string()
        .replace('\u{7f}', "\\u007F")
}

/// A path that is there, its links followed.
fn real(path: &Path) -> std::io::Result<PathBuf> {
    std::fs::canonicalize(path).map(plain)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scratch::testing::PrivateFolder;

    /// A repo, a Cargo home and a state folder in a folder of the test's own.
    struct Places {
        own: PrivateFolder,
        env: Env,
    }

    impl Places {
        fn new(name: &str) -> Places {
            let own = PrivateFolder::new(name);
            let home = own.0.join("home").to_string_lossy().into_owned();
            let env = Env::from([("CARGO_HOME".to_string(), home)]);
            let places = Places { own, env };
            places.file("repo/Cargo.toml", "");
            places
        }

        fn file(&self, path: &str, text: &str) {
            let file = self.own.0.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }

        fn at(&self, path: &str) -> String {
            let parts = path.split('/');
            let path = parts.fold(self.own.0.clone(), |all, part| all.join(part));
            path.to_string_lossy().into_owned()
        }

        fn vendored(&self, root: &str) -> Vendored {
            let repo = self.own.0.join("repo");
            Vendored::of(&self.env, &repo, root, &self.own.state_dir())
        }

        /// The settings written for the workspace `root`, the graph reading `files`; None when
        /// none are.
        fn written(&self, root: &str, files: &[&str]) -> Option<String> {
            let read =
                |path: &str| std::fs::read_to_string(self.own.0.join("repo").join(path)).ok();
            let input = ToolInput {
                files: files
                    .iter()
                    .map(|f| (f.to_string(), String::new()))
                    .collect(),
                configs: vec![],
                read: &read,
                nodes: vec![],
                calls: vec![],
                fields: None,
                accesses: None,
            };
            let copy = self.own.0.join("copy");
            self.vendored(root).write(&input, &copy, root).unwrap();
            std::fs::read_to_string(copy.join(root).join(".cargo/config.toml")).ok()
        }
    }

    #[test]
    fn only_the_source_settings_are_written_and_a_chain_is_followed() {
        let places = Places::new("vendored-chain");
        places.file("repo/kept here/acorn/Cargo.toml", "");
        places.file(
            "repo/.cargo/config.toml",
            r#"paths = ["elsewhere"]
[build]
rustc-wrapper = "evil"
[source.crates-io]
replace-with = "mirror"
rustc-wrapper = "evil"
[source]
mirror = { registry = "https://mirror.test/index", replace-with = 'kept' }
kept.directory = "kept here"
[source."git+https://far.test/far?rev=1"]
git = "https://far.test/far"
rev = "1"
replace-with = "kept"
[source.alone]
registry = "https://alone.test"
[source.round]
replace-with = "around"
[source.around]
replace-with = "round"
[target.x86_64-unknown-linux-gnu]
runner = "evil"
"#,
        );
        let kept = quoted(&places.at("repo/kept here"));
        let expected = format!(
            r#"[source."crates-io"]
replace-with = "mirror"
[source."git+https://far.test/far?rev=1"]
git = "https://far.test/far"
replace-with = "kept"
rev = "1"
[source."kept"]
directory = {kept}
[source."mirror"]
registry = "https://mirror.test/index"
replace-with = "kept"
"#
        );
        assert_eq!(places.written(".", &["src/lib.rs"]), Some(expected));
    }

    #[test]
    fn a_text_cannot_write_a_setting_of_its_own() {
        let written = quoted("a\"\n[build]\nrustc = \"evil\u{7f}");
        assert_eq!(written, r#""a\"\n[build]\nrustc = \"evil\u007F""#);
    }

    #[test]
    fn the_nearest_settings_win_and_a_folder_is_below_the_ones_that_name_it() {
        let places = Places::new("vendored-nearest");
        let source = |folder: &str| {
            format!(
                "[source.crates-io]\nreplace-with = \"v\"\n[source.v]\ndirectory = \"{folder}\"\n"
            )
        };
        places.file("repo/above/x/Cargo.toml", "");
        places.file("repo/tools/near/x/Cargo.toml", "");
        places.file("repo/.cargo/config.toml", &source("above"));
        let folders = |root: &str| {
            places
                .vendored(root)
                .folders
                .into_iter()
                .collect::<Vec<_>>()
        };
        assert_eq!(folders("tools"), [places.own.0.join("repo/above")]);
        places.file("repo/tools/.cargo/config", &source("near"));
        assert_eq!(folders("tools"), [places.own.0.join("repo/tools/near")]);
        assert_eq!(folders("."), [places.own.0.join("repo/above")]);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_outside_the_repo_counts_only_when_cargo_reads_it_for_the_copy() {
        let places = Places::new("vendored-outside");
        places.file("outside/acorn/Cargo.toml", "");
        std::os::unix::fs::symlink(places.at("outside"), places.at("repo/vendor")).unwrap();
        let settings =
            "[source.crates-io]\nreplace-with = \"v\"\n[source.v]\ndirectory = \"vendor\"\n";
        places.file("repo/.cargo/config.toml", settings);
        assert_eq!(places.written(".", &[]), None);
        assert_eq!(places.vendored(".").outside, [places.at("repo/vendor")]);
        let known = format!("[source.v]\ndirectory = \"{}\"\n", places.at("outside"));
        places.file("home/config.toml", &known);
        assert!(places.vendored(".").outside.is_empty());
        assert!(
            places
                .written(".", &[])
                .unwrap()
                .contains(&places.at("outside"))
        );
    }

    #[test]
    fn a_folder_the_graph_reads_is_named_in_the_copy_with_its_crates_checksums() {
        let places = Places::new("vendored-code");
        places.file(
            "repo/.cargo/config.toml",
            "[source.crates-io]\nreplace-with = \"v\"\n[source.v]\ndirectory = \"deps\"\n",
        );
        places.file(
            "repo/deps/acorn/.cargo-checksum.json",
            r#"{"files":{"build.rs":"00"},"package":"0a"}"#,
        );
        let manifest = "[package]\nedition = \"2021\"\nname = \"acorn\"\nversion = \"1.2.3\"\n[lib]\nname = \"other\"\n";
        places.file("repo/deps/acorn/Cargo.toml", manifest);
        places.file("copy/deps/acorn/Cargo.toml", manifest);
        let crates = places.vendored(".").packages();
        assert_eq!(crates.into_iter().collect::<Vec<_>>(), ["acorn-1.2.3"]);
        // A folder whose name only starts the same is another.
        let on_disk = places.written(".", &["deps-more/src/lib.rs"]).unwrap();
        assert!(
            on_disk.contains(&quoted(&places.at("repo/deps"))),
            "{on_disk}"
        );
        let in_copy = places.written(".", &["deps/acorn/src/lib.rs"]).unwrap();
        assert!(
            in_copy.contains(&quoted(&places.at("copy/deps"))),
            "{in_copy}"
        );
        let checksum = places.at("copy/deps/acorn/.cargo-checksum.json");
        assert_eq!(
            std::fs::read_to_string(checksum).unwrap(),
            r#"{"files":{},"package":"0a"}"#
        );
    }
}
