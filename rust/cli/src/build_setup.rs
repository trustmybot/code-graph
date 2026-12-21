//! What the commands that build a layer share: the resolution strategy they are asked for, the
//! TypeScript compiler's process script, the install of the tools a type-based build misses, and
//! the graph folder that ignores itself.
use crate::commands::Fail;
use code_graph_build::git_source::list_tree;
use code_graph_build::languages::LANGUAGES;
use code_graph_build::tool_edges::tool_in;
use code_graph_tools::{CopyPlaces, Fetched, InstallResult, install_missing};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// The environment variable that names the TypeScript compiler's process script, as the addon's
/// caller names it with the `typescriptScript` option.
pub const TYPESCRIPT_SCRIPT_ENV: &str = "CODE_GRAPH_TYPESCRIPT_SCRIPT";

/// The process script's path inside a package: src/languages/typescript/process.ts.
const PROCESS_SCRIPT: [&str; 4] = ["src", "languages", "typescript", "process.ts"];

/// The script a package ships beside the binary.
const SHIPPED_SCRIPT: &str = "typescript-process.js";

/// The TypeScript compiler's process script: the one `CODE_GRAPH_TYPESCRIPT_SCRIPT` names, else
/// the one beside the binary (`typescript-process.js` in its folder, or process.ts of the package
/// the binary was built in); `None` when there is none.
pub fn typescript_script(env: &HashMap<String, String>) -> Option<String> {
    if let Some(script) = env.get(TYPESCRIPT_SCRIPT_ENV).filter(|s| !s.is_empty()) {
        return Some(script.clone());
    }
    let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
    let shipped = exe.parent()?.join(SHIPPED_SCRIPT);
    if shipped.is_file() {
        return Some(shipped.to_string_lossy().into_owned());
    }
    exe.ancestors().find_map(|dir| {
        let script: PathBuf = PROCESS_SCRIPT
            .iter()
            .fold(dir.to_path_buf(), |p, part| p.join(part));
        (script.is_file() && dir.join("package.json").is_file())
            .then(|| script.to_string_lossy().into_owned())
    })
}

pub const NAME_BASED: &str = "name-based";
pub const TYPE_BASED: &str = "type-based";

/// `strategyOf`: the strategy --strategy names, type-based when absent.
pub fn strategy_of(value: Option<&str>) -> Result<String, Fail> {
    match value {
        None => Ok(TYPE_BASED.to_string()),
        Some(name) if name == NAME_BASED || name == TYPE_BASED => Ok(name.to_string()),
        Some(name) => Err(Fail::Usage(format!(
            "--strategy must be {NAME_BASED} or {TYPE_BASED}, got {name}"
        ))),
    }
}

/// Writes the graph folder's own .gitignore when it has none, so `git add .` never stages the graph
/// and the repo's own .gitignore is left alone; `file` is the graph file in that folder.
pub fn ignore_graph_folder(file: &str) -> Result<(), String> {
    let ignore = Path::new(file).with_file_name(".gitignore");
    if !ignore.exists() {
        std::fs::write(&ignore, "*\n").map_err(|error| format!("{}: {error}", ignore.display()))?;
    }
    Ok(())
}

/// Downloads an address for an install, as `code-graph tools install` and a build do.
pub fn download(url: &str) -> Fetched {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .build()
        .into();
    match agent.get(url).call() {
        Ok(mut response) => {
            let status = response.status().as_u16();
            match response
                .body_mut()
                .with_config()
                .limit(u64::MAX)
                .read_to_vec()
            {
                Ok(body) => Fetched::Response { status, body },
                Err(error) => Fetched::Failed(error.to_string()),
            }
        }
        Err(error) => Fetched::Failed(error.to_string()),
    }
}

/// The languages of the commit's files, by the endings each language module names as its own, in
/// the order LANGUAGES lists them; none when git cannot list the tree.
pub fn commit_languages(repo: &str, commit: &str) -> Vec<String> {
    let paths: Vec<String> = list_tree(repo, commit)
        .unwrap_or_default()
        .into_iter()
        .map(|entry| entry.path.to_lowercase())
        .collect();
    LANGUAGES
        .iter()
        .filter(|module| {
            paths
                .iter()
                .any(|path| module.endings.iter().any(|ending| path.ends_with(ending)))
        })
        .map(|module| module.name.to_string())
        .collect()
}

/// A type-based build's install, before it resolves (CODE_GRAPH.md, "Where a language's tool comes
/// from"): the pinned tool of each language of the commit that the find order finds no copy of,
/// downloaded with `fetch`. Answers a line for each tool installed and one for each that was not;
/// a failure never fails the build, whose note then says why and names `tools install`.
pub fn install_build_tools(
    repo: &str,
    commit: &str,
    places: &CopyPlaces,
    fetch: &dyn Fn(&str) -> Fetched,
) -> (Vec<String>, Vec<String>) {
    let languages = commit_languages(repo, commit);
    let repo_path = Path::new(repo);
    let tool_of = |language: &str| tool_in(language, places, Some(repo_path));
    let mut installed = Vec::new();
    let mut failed = Vec::new();
    for done in install_missing(&languages, &tool_of, places, fetch) {
        match done.result {
            InstallResult::Installed(path) => installed.push(format!(
                "Installed {} for {} at {path}",
                done.offer.tool,
                done.offer.languages.join(", ")
            )),
            InstallResult::Failed(reason) => failed.push(format!(
                "{} was not installed: {reason}; name-based resolution makes the edges of {}",
                done.offer.tool,
                done.offer.languages.join(", ")
            )),
        }
    }
    (installed, failed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::process::Command;

    /// A git repo of one commit holding the files given, in a folder removed when dropped.
    struct Repo(PathBuf);
    impl Repo {
        fn new(name: &str, files: &[(&str, &str)]) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "code-graph-build-setup-{name}-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            for (path, text) in files {
                let file = dir.join(path);
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                std::fs::write(file, text).unwrap();
            }
            for args in [
                &["init", "-q"][..],
                &["add", "."],
                &["commit", "-qm", "first"],
            ] {
                let status = Command::new("git")
                    .args(["-c", "user.name=test", "-c", "user.email=test@example.com"])
                    .args(args)
                    .current_dir(&dir)
                    .status()
                    .expect("git runs");
                assert!(status.success(), "git {args:?} failed");
            }
            Repo(dir)
        }
        fn path(&self) -> String {
            self.0.to_string_lossy().into_owned()
        }
        fn places(&self) -> CopyPlaces {
            CopyPlaces {
                search_path: self.0.join("no-programs").to_string_lossy().into_owned(),
                state_dir: self.0.join(".state").to_string_lossy().into_owned(),
                program: None,
                home: None,
            }
        }
    }
    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn the_commit_languages_are_its_files_by_ending() {
        let repo = Repo::new(
            "languages",
            &[
                ("src/a.ts", "export const a = 1;\n"),
                ("b.GO", "package b\n"),
                ("README.md", "#\n"),
            ],
        );
        assert_eq!(commit_languages(&repo.path(), "HEAD"), ["typescript", "go"]);
        assert!(commit_languages(&repo.path(), "no-such-commit").is_empty());
    }

    #[test]
    fn a_build_of_typescript_installs_the_pinned_compiler_and_a_failure_names_tools_install() {
        let repo = Repo::new("typescript", &[("src/a.ts", "export const a = 1;\n")]);
        let places = repo.places();
        let asked = RefCell::new(Vec::new());
        let fetch = |url: &str| {
            asked.borrow_mut().push(url.to_string());
            Fetched::Failed("offline".into())
        };
        let (installed, failed) = install_build_tools(&repo.path(), "HEAD", &places, &fetch);
        assert_eq!(
            asked.borrow().as_slice(),
            ["https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz"]
        );
        assert!(installed.is_empty());
        assert_eq!(failed.len(), 1);
        assert!(failed[0].starts_with("the TypeScript compiler was not installed: "));
        assert!(failed[0].contains("(offline)"));
        assert!(
            !Path::new(&places.state_dir)
                .join("tools")
                .join("typescript")
                .exists()
        );
    }

    #[test]
    fn a_build_never_installs_a_language_and_with_installs_off_installs_nothing() {
        let go = Repo::new("go", &[("main.go", "package main\n")]);
        let fetch = |url: &str| -> Fetched { panic!("{url} was fetched") };
        assert_eq!(
            install_build_tools(&go.path(), "HEAD", &go.places(), &fetch),
            (Vec::new(), Vec::new())
        );
        let ts = Repo::new("installs-off", &[("a.ts", "export const a = 1;\n")]);
        let places = ts.places();
        std::fs::create_dir_all(&places.state_dir).unwrap();
        std::fs::write(
            Path::new(&places.state_dir).join("tools.json"),
            r#"{"install":false}"#,
        )
        .unwrap();
        assert_eq!(
            install_build_tools(&ts.path(), "HEAD", &places, &fetch),
            (Vec::new(), Vec::new())
        );
    }
}
