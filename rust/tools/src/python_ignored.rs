//! The folders of packages a repo's settings name that git ignores, such as `libs` filled by
//! `pip install --target libs`. Pyrefly and ty run on a scratch copy of the commit, which holds none
//! of such a folder, so its Python files are read from disk and written in the copy where the settings
//! name them. Only what git ignores is taken: an untracked file git does not ignore is work not
//! committed yet. A folder the copy holds is the commit's and stays as it is. Nothing is read outside
//! the repo, each link followed first.
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::environment::ProcessEnv;
use crate::go::files_inside;
use crate::kit::{normalize_as, root_of};
use crate::lsp::{HERE, PathStyle};
use crate::python_env::package_folders;
use crate::running::output_of;
use crate::scratch::plain;
use crate::spawn::command_in;

/// The file that marks a package whose types a checker reads.
const TYPED: &str = "py.typed";

/// What was written in the copy.
#[derive(Debug, Default)]
pub(crate) struct Ignored {
    /// Each file written, by its path in the repo: the file on disk it was read from.
    pub files: HashMap<String, PathBuf>,
    /// The folders on disk the answers rest on, one that is not there yet among them.
    pub places: Vec<String>,
}

/// Whether a type checker reads a file of a package.
fn is_read(name: &str) -> bool {
    let name = name.rsplit('/').next().unwrap_or(name);
    name.ends_with(".py") || name.ends_with(".pyi") || name == TYPED
}

/// Whether a name starts with a drive, as `C:libs`, which Windows reads from that drive's own current
/// folder and never from the folder it is joined to.
fn names_a_drive(style: PathStyle, name: &str) -> bool {
    let bytes = name.as_bytes();
    style == PathStyle::Windows
        && bytes.first().is_some_and(u8::is_ascii_alphabetic)
        && bytes.get(1) == Some(&b':')
}

/// The repo's folders the settings files (`configs`, each with its text) name for packages, each once.
/// The repo's top is none: the copy is made of it. A name is read in this path style and given as the
/// graph names the repo's files.
fn folders_named(style: PathStyle, configs: &[(String, String)]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (rel, text) in configs {
        let dir = rel.rsplit_once('/').map_or(".", |(dir, _)| dir);
        for folder in package_folders(rel, text) {
            let is_elsewhere = !root_of(style, &folder).0.is_empty()
                || names_a_drive(style, &folder)
                || folder.starts_with('~');
            if is_elsewhere {
                continue;
            }
            let folder = style.slashed(&normalize_as(style, &format!("{dir}/{folder}")));
            // Taking back `.` and `..` may leave a drive first, as in `./C:libs`.
            let is_below = folder != "."
                && folder != ".."
                && !folder.starts_with("../")
                && !names_a_drive(style, &folder);
            if is_below && !out.contains(&folder) {
                out.push(folder);
            }
        }
    }
    out
}

/// The files git ignores in a folder of the repo, by their paths in the repo, links and repos inside it
/// as one path each; none when git does not say.
fn ignored_in(env: &ProcessEnv, repo_dir: &Path, folder: &str) -> Vec<String> {
    let mut git = command_in(env, "git", repo_dir);
    git.args(["--literal-pathspecs", "ls-files", "-z", "--others"])
        .args(["--ignored", "--exclude-standard", "--", folder]);
    let Some(said) = output_of(&mut git).ok().filter(|o| o.status.success()) else {
        return Vec::new();
    };
    said.stdout
        .split(|byte| *byte == 0)
        .filter_map(|name| std::str::from_utf8(name).ok())
        .map(|name| name.trim_end_matches('/').to_string())
        .filter(|name| !name.is_empty())
        .collect()
}

/// Writes in `copy`, the scratch copy of the repo at `repo_dir`, the Python files of each folder the
/// settings files name that git ignores. `installed` are the environment's packages, which a tool is
/// given where they are.
pub(crate) fn lay_out(
    env: &ProcessEnv,
    repo_dir: &Path,
    copy: &Path,
    configs: &[(String, String)],
    installed: &[String],
) -> Result<Ignored, String> {
    let mut out = Ignored::default();
    let named = folders_named(HERE, configs);
    if named.is_empty() {
        return Ok(out);
    }
    let real = |path: &Path| std::fs::canonicalize(path).map(plain).ok();
    let Some(repo) = real(repo_dir) else {
        return Ok(out);
    };
    let installed: Vec<PathBuf> = installed
        .iter()
        .filter_map(|folder| real(Path::new(folder)))
        .collect();
    let absent: Vec<String> = named
        .into_iter()
        .filter(|folder| !copy.join(folder).exists())
        .collect();
    for folder in absent {
        let on_disk = repo.join(&folder);
        if real(&on_disk).is_some_and(|found| installed.contains(&found)) {
            continue;
        }
        let mut files: Vec<(String, PathBuf)> = Vec::new();
        for rel in ignored_in(env, &repo, &folder) {
            let path = repo.join(&rel);
            let is_plain = std::fs::symlink_metadata(&path).is_ok_and(|facts| facts.is_file());
            if is_plain {
                files.push((rel, path));
                continue;
            }
            // A link, or a repo of its own: git lists nothing in either.
            for (below, file) in files_inside(&repo, &path) {
                let rel = match below.as_str() {
                    "" => rel.clone(),
                    _ => format!("{rel}/{below}"),
                };
                files.push((rel, PathBuf::from(file)));
            }
        }
        files.retain(|(rel, _)| is_read(rel));
        for (rel, file) in &files {
            write(file, &copy.join(rel))
                .map_err(|error| format!("{rel}, which git ignores, cannot be read: {error}"))?;
        }
        if !files.is_empty() || !on_disk.exists() {
            out.places.push(on_disk.to_string_lossy().into_owned());
        }
        out.files.extend(files);
    }
    Ok(out)
}

/// Writes a file of the repo at its place in the copy.
fn write(file: &Path, to: &Path) -> std::io::Result<()> {
    if let Some(folder) = to.parent() {
        std::fs::create_dir_all(folder)?;
    }
    std::fs::write(to, std::fs::read(file)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scratch::testing::PrivateFolder;

    const STYLES: [PathStyle; 2] = [PathStyle::Posix, PathStyle::Windows];

    fn named(style: PathStyle, file: &str, text: &str) -> Vec<String> {
        folders_named(style, &[(file.to_string(), text.to_string())])
    }

    #[test]
    fn each_settings_file_names_its_folders_from_its_own() {
        for (file, text, folders) in [
            (
                "pyrefly.toml",
                "site-package-path = [\"libs\"]\nsearch_path = [\"./src/\"]\n",
                vec!["libs", "src"],
            ),
            (
                "one/pyproject.toml",
                "[tool.pyrefly]\nsite-package-path = [\"../libs\", \"own\"]\n",
                vec!["libs", "one/own"],
            ),
            (
                "mypy.ini",
                "[mypy]\nmypy_path = $MYPY_CONFIG_FILE_DIR/libs:more, last\n",
                vec!["libs", "more", "last"],
            ),
            (
                "pyproject.toml",
                "[tool.mypy]\nmypy_path = [\"libs\", \"more\"]\n",
                vec!["libs", "more"],
            ),
            (
                "pyrightconfig.json",
                "{\"stubPath\": \"stubs\", \"extraPaths\": [\"libs\"]} // both",
                vec!["stubs", "libs"],
            ),
            (
                "pyproject.toml",
                "[tool.basedpyright]\nstubPath = \"stubs\"\nextraPaths = [\"libs\"]\n",
                vec!["stubs", "libs"],
            ),
            (
                "ty.toml",
                "[environment]\nextra-paths = [\"libs\"]\nroot = [\".\", \"src\"]\n",
                vec!["libs", "src"],
            ),
            (
                "pyproject.toml",
                "[tool.ty.environment]\nextra-paths = [\"libs\"]\n",
                vec!["libs"],
            ),
        ] {
            for style in STYLES {
                assert_eq!(
                    named(style, file, text),
                    folders,
                    "{style:?} {file}: {text}"
                );
            }
        }
    }

    #[test]
    fn a_backslash_separates_folders_only_on_windows() {
        let text = r"site-package-path = ['..\libs', '../libs', 'own\deep', 'own/deep']";
        let named = |style| {
            let text = format!("[tool.pyrefly]\n{text}\n");
            named(style, "one/pyproject.toml", &text)
        };
        assert_eq!(named(PathStyle::Windows), ["libs", "one/own/deep"]);
        assert_eq!(
            named(PathStyle::Posix),
            [r"one/..\libs", "libs", r"one/own\deep", "one/own/deep"]
        );
    }

    #[test]
    fn a_folder_that_is_not_below_the_repos_top_is_none() {
        let text = "extra = 1\nsite-package-path = [\".\", \"\", \"..\", \"../up\", \"a/../..\", \"/abs\", \"~/home\"]\n";
        for style in STYLES {
            for text in [text, "not toml ["] {
                let folders = named(style, "pyrefly.toml", text);
                assert_eq!(folders, Vec::<String>::new(), "{style:?} {text}");
            }
        }
        let of_a_drive = ["C:libs", "c:", r"C:..\libs", "./C:libs", "a/../C:libs"];
        let absolute = [r"C:\libs", "C:/libs", r"\\server\share\libs", r"..\up"];
        for folder in of_a_drive.into_iter().chain(absolute) {
            let text = format!("[environment]\nextra-paths = ['{folder}']\n");
            let folders = named(PathStyle::Windows, "ty.toml", &text);
            assert_eq!(folders, Vec::<String>::new(), "{folder}");
        }
        let text = "[environment]\nextra-paths = ['C:libs', './D:more', 'é:x']\n";
        let folders = |style| named(style, "ty.toml", text);
        assert_eq!(folders(PathStyle::Posix), ["C:libs", "D:more", "é:x"]);
        assert_eq!(folders(PathStyle::Windows), ["é:x"]);
    }

    #[cfg(unix)]
    #[test]
    fn what_git_ignores_is_read_only_inside_the_repo() {
        let place = PrivateFolder::new("python-ignored");
        let at = |rel: &str| place.0.join(rel);
        let file = |rel: &str| {
            std::fs::create_dir_all(at(rel).parent().unwrap()).unwrap();
            std::fs::write(at(rel), rel).unwrap();
        };
        for rel in [
            "repo/libs/a/__init__.py",
            "repo/libs/a/more.pyi",
            "repo/libs/a/py.typed",
            "repo/libs/a/data.json",
            "repo/kept/own.py",
            "repo/made/new.py",
            "repo/inner/linked/__init__.py",
            "outside/far/__init__.py",
        ] {
            file(rel);
        }
        std::fs::write(at("repo/.gitignore"), "libs/*\nkept/\n").unwrap();
        let link = |to: &str, from: &str| std::os::unix::fs::symlink(at(to), at(from)).unwrap();
        link("repo/inner/linked", "repo/libs/linked");
        link("outside/far", "repo/libs/far");
        link("outside/far/__init__.py", "repo/libs/far.py");
        link("repo/libs", "repo/libs/round");
        let env = ProcessEnv::now();
        let git = |args: &[&str]| {
            let done = output_of(command_in(&env, "git", &at("repo")).args(args)).unwrap();
            assert!(done.status.success(), "{done:?}");
        };
        git(&["init", "-q", "--template="]);
        file("copy/kept/of_commit.py");
        let settings = "site-package-path = [\"libs\", \"kept\", \"made\", \"gone\"]\n";
        let configs = [("pyrefly.toml".to_string(), settings.to_string())];
        let laid = lay_out(&env, &at("repo"), &at("copy"), &configs, &[]).unwrap();
        let mut found: Vec<&str> = laid.files.keys().map(String::as_str).collect();
        found.sort_unstable();
        let expected = [
            "libs/a/__init__.py",
            "libs/a/more.pyi",
            "libs/a/py.typed",
            "libs/linked/__init__.py",
        ];
        // The link back to the folder itself is followed once, and what it leads to is the same.
        found.retain(|rel| !rel.starts_with("libs/round/"));
        assert_eq!(found, expected);
        assert!(!laid.files.values().any(|f| f.starts_with(at("outside"))));
        assert!(at("copy/libs/linked/__init__.py").is_file());
        assert!(!at("copy/made").exists() && !at("copy/kept/own.py").exists());
        let on_disk = |rel: &str| at(rel).to_string_lossy().into_owned();
        assert_eq!(laid.places, [on_disk("repo/libs"), on_disk("repo/gone")]);
        // The environment's own folder is given to a tool where it is.
        let installed = [on_disk("repo/libs")];
        let again = lay_out(&env, &at("repo"), &at("other"), &configs[..], &installed).unwrap();
        assert!(again.files.keys().all(|rel| rel.starts_with("kept/")));
    }
}
