//! The packages a project keeps in its `vendor` folders, as `go mod vendor` and `go work vendor`
//! write them (Go Modules Reference, "Vendoring"). The go command runs on a scratch copy of the
//! repo. A vendored file the graph does not read is not in it: another file stands in for its path,
//! through the go command's `-overlay` flag, whose file names for a path the file to read instead
//! ("go help build"). So a declaration there lies outside the copy, and a call of it is external.
//!
//! The commit's Go files stand in with their text there. What the commit does not hold, such as a
//! folder git ignores or a file a package embeds, is read on disk, only inside the repo, each link
//! followed first.
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use super::{settings_folders, sha256_hex};
use crate::contract::ToolInput;
use crate::scratch::plain;

/// The folder the go command reads vendored packages from, beside a go.mod or a go.work.
const VENDOR: &str = "vendor";

/// The file in it that lists its modules and packages, without which the go command reads none.
const MODULES: &str = "modules.txt";

/// How a folder that may hold a `vendor` folder is named among the places the tool read.
const PLACE: &str = "vendored:";

/// A path of the repo below the folder `dir`, "." being the root.
fn below(dir: &str, name: &str) -> String {
    if dir == "." {
        name.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

/// The folders, of those that may hold settings files, whose `vendor` folder the go command may read:
/// each with a go.work, and each with a go.mod that requires a module. A module of a workspace reads
/// its own only when the workspace cannot be loaded, which only the go command tells.
fn vendoring_folders(folders: Vec<String>, read: &dyn Fn(&str) -> Option<String>) -> Vec<String> {
    let requires = |text: String| text.contains("require");
    folders
        .into_iter()
        .filter(|dir| {
            read(&below(dir, "go.work")).is_some()
                || read(&below(dir, "go.mod")).is_some_and(requires)
        })
        .collect()
}

/// The places of the folders that may vendor packages, for the layer's record.
pub(super) fn places(folders: Vec<String>, read: &dyn Fn(&str) -> Option<String>) -> Vec<String> {
    vendoring_folders(folders, read)
        .into_iter()
        .map(|dir| format!("{PLACE}{dir}"))
        .collect()
}

/// What the answers rest on at a place `places` gives: the list of the vendored modules on disk, and
/// the listed packages whose folder is not there. None for another kind of place.
pub(super) fn record(repo_dir: &Path, place: &str) -> Option<String> {
    let dir = place.strip_prefix(PLACE)?;
    let Some(folder) = Folder::of(repo_dir, dir) else {
        return Some(format!("{place}: none"));
    };
    let absent: Vec<&str> = folder
        .modules
        .lines()
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter(|package| folder.inside(&folder.path.join(package)).is_none())
        .collect();
    Some(format!(
        "{place}: {}, absent: {}",
        sha256_hex(&folder.modules),
        absent.join(" ")
    ))
}

/// The vendored packages laid out for the go command.
#[derive(Debug, Default)]
pub(super) struct LaidOut {
    /// The files that stand in for paths of the copy, by path; None when the copy has no list of
    /// vendored modules, so the go command looks in the module cache.
    pub stand_ins: Option<BTreeMap<String, String>>,
    /// The commit's files that stand in, which are not to be written in the copy.
    pub set_aside: HashSet<String>,
}

/// Writes the lists of the vendored modules in `scratch/repo`, the copy of the repo at `repo_dir`,
/// and finds the file that stands in for each vendored one. The commit's own list wins, as it fits
/// the commit's go.mod, and so do its Go files: a folder it holds some of takes none from disk,
/// where another version may be. A file the graph has nodes or calls of is the repo's own code: it
/// stays in the copy.
pub(super) fn lay_out(
    repo_dir: &Path,
    scratch: &Path,
    input: &ToolInput,
) -> Result<LaidOut, String> {
    let io = |error: std::io::Error| error.to_string();
    let copy = scratch.join("repo");
    let mut out = LaidOut::default();
    let in_graph: HashSet<&str> = input
        .nodes
        .iter()
        .map(|node| node.path.as_str())
        .chain(input.calls.iter().map(|call| call.path.as_str()))
        .collect();
    for dir in vendoring_folders(settings_folders(input), input.read) {
        let vendor = below(&dir, VENDOR);
        let folder = Folder::of(repo_dir, &dir);
        let committed: Vec<&(String, String)> = input
            .files
            .iter()
            .filter(|(rel, _)| {
                rel.strip_prefix(&vendor)
                    .is_some_and(|f| f.starts_with('/'))
            })
            .collect();
        if folder.is_none() && committed.is_empty() {
            continue;
        }
        let list = below(&vendor, MODULES);
        let Some(modules) =
            (input.read)(&list).or_else(|| folder.as_ref().map(|f| f.modules.clone()))
        else {
            continue;
        };
        write(&under(&copy, &list), &modules).map_err(io)?;
        let stand_ins = out.stand_ins.get_or_insert_with(BTreeMap::new);
        let mut stands = |rel: &str, file: String| {
            stand_ins.insert(under(&copy, rel).to_string_lossy().into_owned(), file);
        };
        let mut packages = HashSet::new();
        for (rel, text) in committed {
            packages.insert(parent(rel));
            if !in_graph.contains(rel.as_str()) {
                let file = under(&scratch.join("vendored"), rel);
                write(&file, text).map_err(io)?;
                stands(rel, file.to_string_lossy().into_owned());
                out.set_aside.insert(rel.clone());
            }
        }
        for (rel, file) in folder.iter().flat_map(Folder::files) {
            let rel = below(&vendor, &rel);
            let of_commit = rel.ends_with(".go") && packages.contains(parent(&rel));
            if rel != list && !of_commit {
                stands(&rel, file);
            }
        }
    }
    Ok(out)
}

/// The path `rel` of the repo below the folder `base`.
fn under(base: &Path, rel: &str) -> PathBuf {
    rel.split('/')
        .fold(base.to_path_buf(), |p, part| p.join(part))
}

/// The folder of a path of the repo that is in one.
fn parent(rel: &str) -> &str {
    rel.rsplit_once('/').map_or("", |(dir, _)| dir)
}

/// Writes a file, making its folders.
fn write(file: &Path, text: &str) -> std::io::Result<()> {
    if let Some(folder) = file.parent() {
        std::fs::create_dir_all(folder)?;
    }
    std::fs::write(file, text)
}

/// Each file at `path`, a file, a folder or a link to one: its path below it, empty for a file, and
/// where it is with its links followed. `repo` is a real path, and nothing outside it is given.
pub(crate) fn files_inside(repo: &Path, path: &Path) -> Vec<(String, String)> {
    let folder = Folder {
        repo: repo.to_path_buf(),
        path: PathBuf::new(),
        modules: String::new(),
    };
    match folder.inside(path) {
        Some(file) if file.is_file() => {
            vec![(String::new(), file.to_string_lossy().into_owned())]
        }
        Some(path) => Folder { path, ..folder }.files(),
        None => Vec::new(),
    }
}

/// A `vendor` folder on disk, inside the repo, with its list of modules.
struct Folder {
    /// The repo's folder and this one, their links followed.
    repo: PathBuf,
    path: PathBuf,
    modules: String,
}

impl Folder {
    /// The one in the folder `dir` of the repo; None when there is none the go command would read,
    /// or it lies outside the repo.
    fn of(repo_dir: &Path, dir: &str) -> Option<Folder> {
        let repo = real(repo_dir)?;
        let mut folder = Folder {
            path: real(&repo.join(dir).join(VENDOR))?,
            repo,
            modules: String::new(),
        };
        folder.inside(&folder.path)?;
        let list = folder.inside(&folder.path.join(MODULES))?;
        folder.modules = std::fs::read_to_string(list).ok()?;
        Some(folder)
    }

    /// The path, its links followed, when something is there and it is inside the repo.
    fn inside(&self, path: &Path) -> Option<PathBuf> {
        real(path).filter(|real| real.starts_with(&self.repo))
    }

    /// Each file of the folder: its path below it, and where it is with its links followed.
    fn files(&self) -> Vec<(String, String)> {
        let mut out = Vec::new();
        self.collect("", &self.path, &mut Vec::new(), &mut out);
        out
    }

    /// Adds the files of the real folder `dir`, at `rel` below this one. `above` are the folders
    /// that lead to it: a link back to one of them is not followed.
    fn collect(
        &self,
        rel: &str,
        dir: &Path,
        above: &mut Vec<PathBuf>,
        out: &mut Vec<(String, String)>,
    ) {
        if above.iter().any(|folder| folder == dir) {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        above.push(dir.to_path_buf());
        for entry in entries.flatten() {
            let (Ok(kind), Ok(name)) = (entry.file_type(), entry.file_name().into_string()) else {
                continue;
            };
            if name == ".git" {
                continue;
            }
            let path = if kind.is_symlink() {
                match self.inside(&entry.path()) {
                    Some(path) => path,
                    None => continue,
                }
            } else {
                entry.path()
            };
            let rel = if rel.is_empty() {
                name
            } else {
                format!("{rel}/{name}")
            };
            if path.is_dir() {
                self.collect(&rel, &path, above, out);
            } else if path.is_file() {
                out.push((rel, path.to_string_lossy().into_owned()));
            }
        }
        above.pop();
    }
}

/// A path that is there, its links followed.
fn real(path: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(path).map(plain).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scratch::testing::PrivateFolder;

    const GO_MOD: &str = "module a.test/m\nrequire a.test/b v1.0.0\n";
    const LIST: &str = "# a.test/b v1.0.0\n## explicit\na.test/b\n";

    /// A repo on disk and a copy, in a folder of the test's own.
    struct Places(PrivateFolder);

    impl Places {
        fn new(name: &str) -> Places {
            let places = Places(PrivateFolder::new(name));
            places.file("repo/go.mod", GO_MOD);
            places
        }

        fn at(&self, path: &str) -> PathBuf {
            path.split('/')
                .fold(self.0.0.clone(), |all, part| all.join(part))
        }

        fn file(&self, path: &str, text: &str) {
            let file = self.at(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }

        /// The files that stand in, by their path in the copy, each with its path below the test's
        /// folder; `commit` is what the commit holds, and the graph has a node in each `kept/` file.
        fn laid_out(&self, commit: &[(&str, &str)]) -> Vec<(String, String)> {
            let files: Vec<(String, String)> = commit
                .iter()
                .filter(|(path, _)| path.ends_with(".go"))
                .map(|(path, text)| (path.to_string(), text.to_string()))
                .collect();
            let read = |path: &str| {
                let found = commit.iter().find(|(file, _)| *file == path)?;
                Some(found.1.to_string())
            };
            let nodes = files.iter().filter(|(path, _)| path.contains("kept/"));
            let node = |path: &str| crate::contract::ToolNode {
                path: path.to_string(),
                name: "Kept".to_string(),
                start: 1,
                end: 1,
            };
            let input = ToolInput {
                nodes: nodes.map(|(path, _)| node(path)).collect(),
                files,
                configs: vec![],
                read: &read,
                calls: vec![],
                fields: None,
                accesses: None,
            };
            let copy = self.at("scratch/repo");
            let short = |path: &str, base: &Path| {
                let rel = Path::new(path).strip_prefix(base).unwrap();
                rel.to_string_lossy().replace('\\', "/")
            };
            let out = lay_out(&self.at("repo"), &self.at("scratch"), &input).unwrap();
            out.stand_ins
                .iter()
                .flatten()
                .map(|(to, from)| (short(to, &copy), short(from, &self.0.0)))
                .collect()
        }

        fn list(&self) -> Option<String> {
            std::fs::read_to_string(self.at("scratch/repo/vendor/modules.txt")).ok()
        }
    }

    fn pairs(of: &[(&str, &str)]) -> Vec<(String, String)> {
        of.iter()
            .map(|(a, b)| (a.to_string(), b.to_string()))
            .collect()
    }

    #[test]
    fn go_vendored_files_stand_in_and_the_commits_win() {
        let places = Places::new("go-vendored");
        places.file("repo/vendor/modules.txt", "on disk");
        places.file("repo/vendor/a.test/b/b.go", "");
        places.file("repo/vendor/a.test/b/c.go", "");
        places.file("repo/vendor/a.test/b/label.txt", "");
        places.file("repo/vendor/a.test/d/d.go", "");
        places.file("repo/vendor/a.test/d/.git/kept", "");
        let commit = [("go.mod", GO_MOD), ("m.go", "")];
        let b = ("vendor/a.test/b/b.go", "repo/vendor/a.test/b/b.go");
        let c = ("vendor/a.test/b/c.go", "repo/vendor/a.test/b/c.go");
        let label = (
            "vendor/a.test/b/label.txt",
            "repo/vendor/a.test/b/label.txt",
        );
        let d = ("vendor/a.test/d/d.go", "repo/vendor/a.test/d/d.go");
        assert_eq!(places.laid_out(&commit), pairs(&[b, c, label, d]));
        assert_eq!(places.list().as_deref(), Some("on disk"));
        // Of a package the commit holds, no other Go file on disk is taken.
        let more = [("vendor/modules.txt", LIST), ("vendor/a.test/b/c.go", "c")];
        let commit = [&commit[..], &more[..]].concat();
        let c = (c.0, "scratch/vendored/vendor/a.test/b/c.go");
        assert_eq!(places.laid_out(&commit), pairs(&[c, label, d]));
        assert_eq!(std::fs::read_to_string(places.at(c.1)).unwrap(), "c");
        assert_eq!(places.list().as_deref(), Some(LIST));
    }

    #[test]
    fn go_without_a_vendor_folder_no_list_is_written() {
        let places = Places::new("go-vendored-none");
        let commit = [
            ("go.mod", GO_MOD),
            ("m.go", ""),
            ("vendor/modules.txt", LIST),
        ];
        assert_eq!(places.laid_out(&commit), []);
        assert_eq!(places.list(), None);
        // The commit's own files under it are enough, and one the graph reads stays in the copy.
        let more = [("vendor/a.test/b/b.go", ""), ("vendor/kept/k.go", "")];
        assert_eq!(
            places.laid_out(&[&commit[..], &more[..]].concat()),
            pairs(&[(more[0].0, "scratch/vendored/vendor/a.test/b/b.go")])
        );
        assert_eq!(places.list().as_deref(), Some(LIST));
    }

    #[cfg(unix)]
    #[test]
    fn go_vendored_links_are_followed_only_inside_the_repo() {
        use std::os::unix::fs::symlink;
        let places = Places::new("go-vendored-links");
        places.file("repo/kept/b.go", "");
        places.file("repo/vendor/modules.txt", LIST);
        places.file("outside/o.go", "");
        let link = |to: &str, from: &str| symlink(places.at(to), places.at(from)).unwrap();
        link("repo/kept", "repo/vendor/in");
        link("repo/vendor", "repo/kept/back");
        link("outside", "repo/vendor/out");
        link("outside/o.go", "repo/vendor/o.go");
        let commit = [("go.mod", GO_MOD), ("m.go", "")];
        assert_eq!(
            places.laid_out(&commit),
            pairs(&[("vendor/in/b.go", "repo/kept/b.go")])
        );
        // The whole folder outside the repo is none.
        std::fs::remove_dir_all(places.at("repo/vendor")).unwrap();
        places.file("outside/modules.txt", LIST);
        link("outside", "repo/vendor");
        assert_eq!(places.laid_out(&commit), []);
        assert_eq!(
            record(&places.at("repo"), "vendored:.").unwrap(),
            "vendored:.: none"
        );
    }

    #[test]
    fn go_places_are_the_modules_that_require_one_and_the_workspaces() {
        let folders = [".", "a", "b/c", "b"].map(str::to_string);
        let of = |held: &[(&str, &str)]| {
            let held = pairs(held);
            places(folders.to_vec(), &|path| {
                Some(held.iter().find(|(file, _)| file == path)?.1.clone())
            })
        };
        let modules = [("go.mod", "module m\n"), ("b/go.mod", GO_MOD)];
        assert_eq!(of(&modules), ["vendored:b"]);
        assert_eq!(
            of(&[&modules[..], &[("go.work", "")]].concat()),
            ["vendored:.", "vendored:b"]
        );
    }

    #[test]
    fn go_record_changes_with_the_list_and_with_a_package_that_goes() {
        let places = Places::new("go-vendored-record");
        let now = || record(&places.at("repo"), "vendored:.").unwrap();
        assert_eq!(record(&places.at("repo"), "a.test/b@v1.0.0"), None);
        assert_eq!(now(), "vendored:.: none");
        places.file("repo/vendor/modules.txt", LIST);
        let absent = now();
        assert!(absent.ends_with(", absent: a.test/b"), "{absent}");
        places.file("repo/vendor/a.test/b/b.go", "");
        let held = now();
        assert!(held.ends_with(", absent: "), "{held}");
        places.file("repo/vendor/modules.txt", &format!("{LIST}\n"));
        assert_ne!(now(), held);
    }
}
