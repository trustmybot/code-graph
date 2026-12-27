//! The build's choice of files: which files of a commit are read and as what: every file of the
//! commit's tree, the rule that leaves it out, the languages Linguist's rules name it, the language
//! module that reads it, and why none does.
pub mod database;
pub mod git_source;
pub mod id;
pub mod languages;
pub mod layer;
mod selector_links;
pub mod summary;
pub mod tool_edges;

use code_graph_linguist::{
    AttributeValue, Attributes, GITATTRIBUTES, GitAttributes, HEURISTICS_CONSIDER, attribute_flag,
    linguist, utf16_prefix,
};
use code_graph_tools::ProcessEnv;
use git_source::{TreeEntry, has_no_commit, list_tree, read_blobs, resolve_commit};
use languages::{file_languages, module_of_languages, reading_module, unread_language};
use regex::Regex;
use serde::Serialize;
use std::collections::HashSet;
use std::sync::LazyLock;

/// A file larger than this keeps its language but is not parsed.
pub const MAX_PARSE_BYTES: u64 = 1_000_000;

/// Why a file over MAX_PARSE_BYTES has no symbols.
pub const TOO_LARGE: &str = "larger than 1000000 bytes; not parsed";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Vendored,
    Generated,
}

/// The rules that leave a path out of the graph, by name and kind.
static LEFT_OUT: LazyLock<Vec<(&'static str, Kind, Regex)>> = LazyLock::new(|| {
    let rule = |name, kind, pattern: &str| (name, kind, Regex::new(pattern).expect("a rule"));
    vec![
        rule("dist/", Kind::Vendored, r"(?:^|/)dist/"),
        rule("node_modules/", Kind::Vendored, r"(?:^|/)node_modules/"),
        rule("vendor/", Kind::Vendored, r"(?:^|/)vendor/"),
        rule("source maps", Kind::Generated, r"\.map$"),
        rule("minified", Kind::Vendored, r"(?:\.|-)min\.(?:js|css)$"),
        rule("lockfiles", Kind::Generated, r"(?:^|/)package-lock\.json$"),
        rule("lockfiles", Kind::Generated, r"\.lockb?$"),
        rule("lockfiles", Kind::Generated, r"(?:^|/)pnpm-lock\.yaml$"),
        rule(
            "lockfiles",
            Kind::Generated,
            r"(?:^|/)npm-shrinkwrap\.json$",
        ),
        rule("lockfiles", Kind::Generated, r"(?:^|/)apm\.lock\.yaml$"),
        rule(
            "lockfiles",
            Kind::Generated,
            r"(?:^|/)\.terraform\.lock\.hcl$",
        ),
    ]
});

/// `leftOutRule`: the rule that leaves a path out of the graph, or `None` when the graph reads it.
/// A `.gitattributes` file's `linguist-vendored` or `linguist-generated` decides for its kind.
pub fn left_out_rule(rel_path: &str, attributes: &Attributes) -> Option<&'static str> {
    let vendored = attribute_flag(attributes.get("linguist-vendored"));
    let generated = attribute_flag(attributes.get("linguist-generated"));
    if vendored == Some(true) {
        return Some("linguist-vendored");
    }
    if generated == Some(true) {
        return Some("linguist-generated");
    }
    LEFT_OUT
        .iter()
        .find(|(_, kind, re)| {
            let marked = match kind {
                Kind::Vendored => vendored,
                Kind::Generated => generated,
            };
            marked.is_none() && re.is_match(rel_path)
        })
        .map(|(name, _, _)| *name)
}

/// Whether a path counts as one kind, by its rules and its `.gitattributes` alone: the other
/// kind's attribute is set false, which turns that kind's rules off.
fn is_kind(rel_path: &str, attributes: &Attributes, kind: Kind) -> bool {
    let (own, other) = match kind {
        Kind::Vendored => ("linguist-vendored", "linguist-generated"),
        Kind::Generated => ("linguist-generated", "linguist-vendored"),
    };
    let mut only: Attributes = Attributes::new();
    if let Some(value) = attributes.get(own) {
        only.insert(own, value.clone());
    }
    only.insert(other, AttributeValue::Flag(false));
    left_out_rule(rel_path, &only).is_some()
}

/// One file of a commit, as the build chooses it.
#[derive(Debug, Serialize, PartialEq)]
pub struct FileChoice {
    pub path: String,
    pub size: u64,
    /// The languages Linguist's rules name it, or a `.gitattributes` file names; none when left out.
    pub languages: Vec<String>,
    /// The language module that reads it, or `None`.
    pub module: Option<&'static str>,
    /// Why no module reads it, or why its module reads no symbols from it; `None` when one does.
    pub reason: Option<String>,
    /// Whether its rules or its `.gitattributes` count it vendored.
    pub vendored: bool,
    /// Whether its rules or its `.gitattributes` count it generated.
    pub generated: bool,
    /// The rule that leaves it out of the graph, or `None`.
    #[serde(rename = "leftOut")]
    pub left_out: Option<&'static str>,
}

/// The files of one commit, as the build chooses them; `commit` is `None` for a repository with no
/// commit yet, asked for with no ref.
#[derive(Debug, Serialize, PartialEq)]
pub struct CommitChoice {
    pub commit: Option<String>,
    pub files: Vec<FileChoice>,
}

/// Why no module reads a file whose languages are known, or `None` when one does.
fn reason_of(
    rel_path: &str,
    size: u64,
    languages: &[String],
    module: Option<&str>,
) -> Result<Option<String>, String> {
    if module.is_some() {
        return Ok((size > MAX_PARSE_BYTES).then(|| TOO_LARGE.to_string()));
    }
    if reading_module(rel_path, languages).is_some() {
        return Ok(Some("declarations only".to_string()));
    }
    if let Some(name) = unread_language(linguist()?, languages, rel_path) {
        return Ok(Some(format!("language not read: {name}")));
    }
    Ok(Some(
        if languages.is_empty() {
            "no language"
        } else {
            "not code"
        }
        .to_string(),
    ))
}

/// `commitAttributes`: the Linguist attributes the `.gitattributes` files of a commit's tree give.
pub(crate) fn commit_attributes(
    env: &ProcessEnv,
    repo_dir: &str,
    tree: &[TreeEntry],
) -> Result<GitAttributes, String> {
    let files: Vec<&TreeEntry> = tree
        .iter()
        .filter(|e| e.path == GITATTRIBUTES || e.path.ends_with(&format!("/{GITATTRIBUTES}")))
        .collect();
    if files.is_empty() {
        return GitAttributes::new(&[]);
    }
    let blobs: Vec<&str> = files.iter().map(|e| e.blob.as_str()).collect();
    let texts = read_blobs(env, repo_dir, &blobs)?;
    let found: Vec<(String, String)> = files
        .iter()
        .filter_map(|e| texts.get(&e.blob).map(|t| (e.path.clone(), t.clone())))
        .collect();
    GitAttributes::new(&found)
}

/// The files of `reference` (HEAD when `None`) in the repository at `repo_dir`, in the tree's
/// order, as the build chooses them. Refused when the ref names no commit, except for HEAD in a
/// repository with no commit yet, which has no files. git runs with the environment `env`.
pub fn file_choice(
    env: &ProcessEnv,
    repo_dir: &str,
    reference: Option<&str>,
) -> Result<CommitChoice, String> {
    let table = linguist()?;
    let commit = match resolve_commit(env, repo_dir, reference.unwrap_or("HEAD")) {
        Some(commit) => commit,
        None if reference.is_none() && has_no_commit(env, repo_dir) => {
            return Ok(CommitChoice {
                commit: None,
                files: Vec::new(),
            });
        }
        None => {
            return Err(format!(
                "{} names no commit in {repo_dir}",
                reference.unwrap_or("HEAD")
            ));
        }
    };
    let tree = list_tree(env, repo_dir, &commit)?;
    let attributes = commit_attributes(env, repo_dir, &tree)?;

    // A file whose name does not decide its language waits for its text, read for all at once.
    let mut waiting: HashSet<&str> = HashSet::new();
    let mut first: Vec<Option<Vec<String>>> = Vec::new();
    for entry in &tree {
        let attrs = attributes.of(&entry.path);
        if left_out_rule(&entry.path, &attrs).is_some() {
            first.push(None);
            continue;
        }
        let mut headless = false;
        let mut ask = || {
            headless = true;
            String::new()
        };
        let languages = file_languages(table, &entry.path, Some(&mut ask), &attrs);
        if headless {
            waiting.insert(entry.blob.as_str());
            first.push(None);
        } else {
            first.push(Some(languages));
        }
    }
    let blobs: Vec<&str> = waiting.iter().copied().collect();
    let texts = read_blobs(env, repo_dir, &blobs)?;

    let mut files = Vec::new();
    for (entry, known) in tree.iter().zip(first) {
        let attrs = attributes.of(&entry.path);
        let vendored = is_kind(&entry.path, &attrs, Kind::Vendored);
        let generated = is_kind(&entry.path, &attrs, Kind::Generated);
        if let Some(rule) = left_out_rule(&entry.path, &attrs) {
            files.push(FileChoice {
                path: entry.path.clone(),
                size: entry.size,
                languages: Vec::new(),
                module: None,
                reason: Some(format!("left out: {rule}")),
                vendored,
                generated,
                left_out: Some(rule),
            });
            continue;
        }
        let languages = match known {
            Some(languages) => languages,
            None => {
                // A file too large to parse still has its language: Linguist reads its start.
                let text = texts.get(&entry.blob).map(|t| {
                    if entry.size <= MAX_PARSE_BYTES {
                        t.clone()
                    } else {
                        utf16_prefix(t, HEURISTICS_CONSIDER).into_owned()
                    }
                });
                match text {
                    Some(text) => {
                        let mut ask = || text.clone();
                        file_languages(table, &entry.path, Some(&mut ask), &attrs)
                    }
                    None => file_languages(table, &entry.path, None, &attrs),
                }
            }
        };
        let module = module_of_languages(&entry.path, &languages);
        let reason = reason_of(&entry.path, entry.size, &languages, module)?;
        files.push(FileChoice {
            path: entry.path.clone(),
            size: entry.size,
            languages,
            module,
            reason,
            vendored,
            generated,
            left_out: None,
        });
    }
    Ok(CommitChoice {
        commit: Some(commit),
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::{ProcessEnv, file_choice, left_out_rule};
    use code_graph_linguist::{AttributeValue, Attributes};
    use std::process::Command;

    #[test]
    fn rules_leave_out_what_the_typescript_does() {
        let none = Attributes::new();
        assert_eq!(left_out_rule("web/dist/app.js", &none), Some("dist/"));
        assert_eq!(left_out_rule("a/b.min.js", &none), Some("minified"));
        assert_eq!(left_out_rule("Cargo.lock", &none), Some("lockfiles"));
        assert_eq!(left_out_rule("src/main.rs", &none), None);
        let mut kept = Attributes::new();
        kept.insert("linguist-vendored", AttributeValue::Flag(false));
        assert_eq!(left_out_rule("web/dist/app.js", &kept), None);
        let mut marked = Attributes::new();
        marked.insert("linguist-generated", AttributeValue::Flag(true));
        assert_eq!(
            left_out_rule("src/main.rs", &marked),
            Some("linguist-generated")
        );
    }

    fn git(dir: &std::path::Path, args: &[&str]) {
        let status = Command::new("git")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(status.status.success(), "{status:?}");
    }

    #[test]
    fn a_commit_lists_its_files_and_a_bad_ref_is_refused() {
        let dir = std::env::temp_dir().join(format!("code-graph-build-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        git(&dir, &["init", "-q"]);
        let repo = dir.to_str().unwrap();
        let empty = file_choice(&ProcessEnv::now(), repo, None).unwrap();
        assert_eq!(empty.commit, None);
        std::fs::write(dir.join("src/main.rs"), "fn main() {}\n").unwrap();
        std::fs::write(dir.join("run"), "#!/usr/bin/env python3\nprint(1)\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-q", "-m", "c"]);
        let choice = file_choice(&ProcessEnv::now(), repo, None).unwrap();
        let modules: Vec<_> = choice
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.module))
            .collect();
        assert_eq!(
            modules,
            [("run", Some("python")), ("src/main.rs", Some("rust"))]
        );
        let error = file_choice(&ProcessEnv::now(), repo, Some("nope"))
            .err()
            .unwrap();
        assert_eq!(error, format!("nope names no commit in {repo}"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
