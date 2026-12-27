//! A repo at one commit, read straight from git's objects, never from the
//! working folder. It runs the git command with the TypeScript's arguments, so both halves read
//! the same tree, the same bytes and the same answer to a ref, whatever git's version and config.
//! Each function runs git with the environment `env` it is given.
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use code_graph_tools::ProcessEnv;
use code_graph_tools::running::{output_given, output_of};

/// One file of a commit's tree: its path, its blob and its size in bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TreeEntry {
    pub path: String,
    pub blob: String,
    pub size: u64,
}

/// git's output when it exits 0, else `None`.
fn git(env: &ProcessEnv, repo_dir: &str, args: &[&str], input: Option<&[u8]>) -> Option<Vec<u8>> {
    let mut command = env.command("git");
    command.args(args).current_dir(repo_dir);
    let output = match input {
        Some(input) => output_given(&mut command, input),
        None => output_of(&mut command),
    }
    .ok()?;
    output.status.success().then_some(output.stdout)
}

/// `resolveCommit`: the commit a ref names, or `None` when it names none.
pub fn resolve_commit(env: &ProcessEnv, repo_dir: &str, reference: &str) -> Option<String> {
    let out = git(
        env,
        repo_dir,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{reference}^{{commit}}"),
        ],
        None,
    )?;
    let sha = String::from_utf8_lossy(&out).trim().to_string();
    (!sha.is_empty()).then_some(sha)
}

/// `hasNoCommit`: whether the git repository at `repo_dir` has no commit yet: HEAD names none and
/// git says nothing of it. False for a folder that is no git repository, where git says so.
pub fn has_no_commit(env: &ProcessEnv, repo_dir: &str) -> bool {
    let Ok(output) = output_of(
        env.command("git")
            .args(["rev-parse", "--verify", "--quiet", "HEAD"])
            .current_dir(repo_dir),
    ) else {
        return false;
    };
    let stderr = String::from_utf8_lossy(&output.stderr);
    !output.status.success() && output.status.code().is_some() && stderr.trim().is_empty()
}

/// `isAncestor`: whether `ancestor` is reachable from `descendant`.
pub fn is_ancestor(env: &ProcessEnv, repo_dir: &str, ancestor: &str, descendant: &str) -> bool {
    git(
        env,
        repo_dir,
        &["merge-base", "--is-ancestor", ancestor, descendant],
        None,
    )
    .is_some()
}

/// `baseCommit`: the newest commit of the base branch: the local branch or origin's copy of it,
/// whichever holds the other; the local branch when they have diverged. `None` when neither exists.
pub fn base_commit(env: &ProcessEnv, repo_dir: &str, base_branch: &str) -> Option<String> {
    let local = resolve_commit(env, repo_dir, &format!("refs/heads/{base_branch}"));
    let remote = resolve_commit(env, repo_dir, &format!("refs/remotes/origin/{base_branch}"));
    match (local, remote) {
        (Some(local), Some(remote)) => {
            if local != remote && is_ancestor(env, repo_dir, &local, &remote) {
                Some(remote)
            } else {
                Some(local)
            }
        }
        (local, remote) => local.or(remote),
    }
}

/// `listTree`: every file of the commit's tree; submodules and links are left out.
pub fn list_tree(env: &ProcessEnv, repo_dir: &str, commit: &str) -> Result<Vec<TreeEntry>, String> {
    let out = git(env, repo_dir, &["ls-tree", "-r", "-l", "-z", commit], None)
        .ok_or_else(|| format!("git could not list the tree of {commit}"))?;
    let text = String::from_utf8_lossy(&out);
    let mut entries = Vec::new();
    for record in text.split('\0') {
        let Some((head, path)) = record.split_once('\t') else {
            continue;
        };
        let fields: Vec<&str> = head.split_whitespace().collect();
        let (Some(mode), Some(kind), Some(blob)) = (fields.first(), fields.get(1), fields.get(2))
        else {
            continue;
        };
        if *kind != "blob" || *mode == "120000" {
            continue;
        }
        entries.push(TreeEntry {
            path: path.to_string(),
            blob: blob.to_string(),
            size: fields.get(3).and_then(|s| s.parse().ok()).unwrap_or(0),
        });
    }
    Ok(entries)
}

/// `commitReader`: a reader of the files of a commit by path, from its tree's entries; each file is
/// read from git once, and a path the tree lacks is `None`.
pub fn commit_reader(
    env: &ProcessEnv,
    repo_dir: &str,
    entries: &[TreeEntry],
) -> impl FnMut(&str) -> Result<Option<String>, String> + use<> {
    let (env, repo_dir) = (env.clone(), repo_dir.to_string());
    let blob_of: HashMap<String, String> = entries
        .iter()
        .map(|e| (e.path.clone(), e.blob.clone()))
        .collect();
    let mut read: HashMap<String, Option<String>> = HashMap::new();
    move |file| {
        if let Some(text) = read.get(file) {
            return Ok(text.clone());
        }
        let text = match blob_of.get(file) {
            Some(blob) => read_blobs(&env, &repo_dir, &[blob])?.remove(blob),
            None => None,
        };
        read.insert(file.to_string(), text.clone());
        Ok(text)
    }
}

/// The `commit_reader` of `commit`, its tree listed when the first file is asked for: a re-check that
/// reads no file never runs git.
pub fn lazy_commit_reader(
    env: &ProcessEnv,
    repo_dir: &str,
    commit: &str,
) -> impl FnMut(&str) -> Result<Option<String>, String> + use<> {
    let (env, repo_dir, commit) = (env.clone(), repo_dir.to_string(), commit.to_string());
    let mut reader = None;
    move |path| {
        let read = match &mut reader {
            Some(read) => read,
            None => reader.insert(commit_reader(
                &env,
                &repo_dir,
                &list_tree(&env, &repo_dir, &commit)?,
            )),
        };
        read(path)
    }
}

/// `readBlobs`: the text of each blob, read in one `git cat-file --batch`, each decoded as
/// JavaScript decodes UTF-8, with U+FFFD for each malformed sequence.
pub fn read_blobs(
    env: &ProcessEnv,
    repo_dir: &str,
    blobs: &[&str],
) -> Result<HashMap<String, String>, String> {
    let mut texts = HashMap::new();
    let mut wanted: Vec<&str> = Vec::new();
    for blob in blobs {
        if !wanted.contains(blob) {
            wanted.push(blob);
        }
    }
    if wanted.is_empty() {
        return Ok(texts);
    }
    let input = format!("{}\n", wanted.join("\n"));
    let out = git(
        env,
        repo_dir,
        &["cat-file", "--batch"],
        Some(input.as_bytes()),
    )
    .ok_or_else(|| "git could not read the files' contents".to_string())?;
    let mut at = 0;
    while at < out.len() {
        let Some(line_end) = out[at..].iter().position(|b| *b == b'\n').map(|p| at + p) else {
            break;
        };
        let header = String::from_utf8_lossy(&out[at..line_end]).into_owned();
        at = line_end + 1;
        let fields: Vec<&str> = header.split(' ').collect();
        if fields.get(1) == Some(&"missing") {
            continue;
        }
        let length: usize = fields.get(2).and_then(|s| s.parse().ok()).unwrap_or(0);
        let end = (at + length).min(out.len());
        texts.insert(
            fields[0].to_string(),
            String::from_utf8_lossy(&out[at..end]).into_owned(),
        );
        at += length + 1;
    }
    Ok(texts)
}

/// git's output when it exits 0, with `more` set for it; else what it wrote on stderr.
fn git_with_env(
    env: &ProcessEnv,
    repo_dir: &str,
    args: &[&str],
    more: &[(&str, &str)],
) -> Result<Vec<u8>, String> {
    let output = output_of(
        env.command("git")
            .args(args)
            .envs(more.iter().copied())
            .current_dir(repo_dir),
    )
    .map_err(|error| format!("git could not run: {error}"))?;
    if output.status.success() {
        Ok(output.stdout)
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

/// `mergeBase`: the merge base of `a` and `b` that `git diff a...b` compares against, or `None`
/// when they have none.
pub fn merge_base(env: &ProcessEnv, repo_dir: &str, a: &str, b: &str) -> Option<String> {
    let out = git(env, repo_dir, &["merge-base", a, b], None)?;
    let sha = String::from_utf8_lossy(&out).trim().to_string();
    (!sha.is_empty()).then_some(sha)
}

/// A copy of the repo's index in a private folder of its own in the temp folder, removed with the
/// folder when dropped, so git can write trees and stage files into it without touching the index
/// the user stages into. The folder also holds an empty hooks folder: every git call made with the
/// copy names it as `core.hooksPath`, so no hook of the repo, such as `post-index-change`, runs.
struct TempIndex {
    folder: PathBuf,
    index: String,
    hooks: String,
    env: ProcessEnv,
}

impl Drop for TempIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

static TEMP_INDEXES: AtomicUsize = AtomicUsize::new(0);

/// A new folder in the temp folder `temp` only this user can open. Its name is predictable, so one that
/// already exists there (a folder, a file or a link someone planted) is never used: the next name
/// is tried instead.
fn private_temp_folder(temp: &Path) -> Result<PathBuf, String> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    for _ in 0..1000 {
        let folder = temp.join(format!(
            "code-graph-index-{}-{}",
            std::process::id(),
            TEMP_INDEXES.fetch_add(1, Ordering::Relaxed)
        ));
        match builder.create(&folder) {
            Ok(()) => return Ok(folder),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!(
                    "could not make a folder for a copy of the index in {}: {error}",
                    temp.display()
                ));
            }
        }
    }
    Err(format!(
        "could not make a folder for a copy of the index in {}: every name tried was taken",
        temp.display()
    ))
}

impl TempIndex {
    /// A copy of `repo_dir`'s index; HEAD's tree read into a new one when the repo has no index file.
    fn of(env: &ProcessEnv, repo_dir: &str) -> Result<TempIndex, String> {
        let folder = private_temp_folder(env.temp_dir())?;
        let path_text = |path: PathBuf| {
            path.to_str().map(str::to_string).ok_or_else(|| {
                format!(
                    "the temp folder's path {} is not UTF-8, which git's options need",
                    path.display()
                )
            })
        };
        let temp = TempIndex {
            index: path_text(folder.join("index"))?,
            hooks: path_text(folder.join("hooks"))?,
            folder,
            env: env.clone(),
        };
        std::fs::create_dir(&temp.hooks)
            .map_err(|error| format!("could not make an empty hooks folder: {error}"))?;
        let out = git_with_env(env, repo_dir, &["rev-parse", "--git-path", "index"], &[])
            .map_err(|error| format!("git could not find the index of {repo_dir}: {error}"))?;
        let index = Path::new(repo_dir).join(String::from_utf8_lossy(&out).trim());
        if index.is_file() {
            let copy = || -> std::io::Result<()> {
                let mut from = std::fs::File::open(&index)?;
                let modified = from.metadata()?.modified()?;
                let mut to = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&temp.index)?;
                std::io::copy(&mut from, &mut to)?;
                // git reads a file again when its entry is no older than the index: a copy with a
                // newer time would hide an edit made right after the file was staged.
                to.set_modified(modified)
            };
            copy().map_err(|error| format!("could not copy the index of {repo_dir}: {error}"))?;
        } else {
            temp.git(repo_dir, &["read-tree", "HEAD"], &[])
                .map_err(|error| format!("git could not read HEAD into an index: {error}"))?;
        }
        Ok(temp)
    }

    /// git's output for `args` run on this copy of the index with no repo hook, `more` set too;
    /// else what it wrote on stderr.
    fn git(&self, repo_dir: &str, args: &[&str], more: &[(&str, &str)]) -> Result<Vec<u8>, String> {
        let hooks = format!("core.hooksPath={}", self.hooks);
        let mut all = vec!["-c", hooks.as_str()];
        all.extend_from_slice(args);
        let mut with_index = vec![("GIT_INDEX_FILE", self.index.as_str())];
        with_index.extend_from_slice(more);
        git_with_env(&self.env, repo_dir, &all, &with_index)
    }
}

/// The name, email and date of one `author` or `committer` line of a commit object, as git's
/// `GIT_AUTHOR_*` and `GIT_COMMITTER_*` variables take them.
fn identity(line: &str) -> Option<(String, String, String)> {
    let (person, date) = line.rsplit_once('>')?;
    let (name, email) = person.split_once('<')?;
    Some((
        name.trim().to_string(),
        email.trim().to_string(),
        date.trim().to_string(),
    ))
}

/// A commit object of `tree` whose parent is HEAD, written with HEAD's author, committer and
/// dates, so the same tree on the same HEAD is always the same commit. Like `git stash create`'s,
/// it is referenced by no ref, and git's gc removes it.
fn commit_of_tree(repo_dir: &str, index: &TempIndex, tree: &str) -> Result<String, String> {
    let head = resolve_commit(&index.env, repo_dir, "HEAD").ok_or_else(|| {
        format!("{repo_dir} has no commit yet; the index and the working folder are compared against HEAD, so commit first")
    })?;
    let object = git_with_env(&index.env, repo_dir, &["cat-file", "commit", &head], &[])
        .map_err(|error| format!("git could not read HEAD's commit: {error}"))?;
    let object = String::from_utf8_lossy(&object);
    let header = |key: &str| {
        object
            .lines()
            .take_while(|line| !line.is_empty())
            .find_map(|line| line.strip_prefix(&format!("{key} ")[..]))
            .and_then(identity)
            .ok_or_else(|| format!("HEAD's commit has no {key} line git can read"))
    };
    let (author, author_email, author_date) = header("author")?;
    let (committer, committer_email, committer_date) = header("committer")?;
    let more = [
        ("GIT_AUTHOR_NAME", author.as_str()),
        ("GIT_AUTHOR_EMAIL", author_email.as_str()),
        ("GIT_AUTHOR_DATE", author_date.as_str()),
        ("GIT_COMMITTER_NAME", committer.as_str()),
        ("GIT_COMMITTER_EMAIL", committer_email.as_str()),
        ("GIT_COMMITTER_DATE", committer_date.as_str()),
    ];
    let out = index
        .git(
            repo_dir,
            &[
                "commit-tree",
                "--no-gpg-sign",
                "-p",
                &head,
                "-m",
                "code-graph diff",
                tree,
            ],
            &more,
        )
        .map_err(|error| format!("git could not write a commit of tree {tree}: {error}"))?;
    Ok(String::from_utf8_lossy(&out).trim().to_string())
}

/// The tree of the index `index`, written by `git write-tree`.
fn write_tree(repo_dir: &str, index: &TempIndex, what: &str) -> Result<String, String> {
    let out = index
        .git(repo_dir, &["write-tree"], &[])
        .map_err(|error| format!("git could not write {what} as a tree: {error}"))?;
    Ok(String::from_utf8_lossy(&out).trim().to_string())
}

/// `indexCommit`: a commit of what the index stages, as `git diff --cached` reads it. git writes
/// the tree from a copy of the index, so the user's index, HEAD, refs and files stay as they were.
pub fn index_commit(env: &ProcessEnv, repo_dir: &str) -> Result<String, String> {
    let index = TempIndex::of(env, repo_dir)?;
    let tree = write_tree(repo_dir, &index, "the index")?;
    commit_of_tree(repo_dir, &index, &tree)
}

/// `workingFolderCommit`: a commit of the working folder's tracked files, as `git diff` reads
/// them: untracked files are left out. git stages every tracked file (`git add -u`) into a copy
/// of the index, so the user's index, HEAD, refs and files stay as they were. During a merge
/// conflict `git add -u` stages each unmerged path as its working-folder file, conflict markers
/// included, so the copy has no unmerged entries left when git writes it as a tree.
pub fn working_folder_commit(env: &ProcessEnv, repo_dir: &str) -> Result<String, String> {
    let index = TempIndex::of(env, repo_dir)?;
    index
        .git(repo_dir, &["add", "-u", "--", ":/"], &[])
        .map_err(|error| format!("git could not read the working folder: {error}"))?;
    let tree = write_tree(repo_dir, &index, "the working folder")?;
    commit_of_tree(repo_dir, &index, &tree)
}

/// `changedPaths`: the files that differ between the commits `base` and `candidate` within
/// `pathspecs`, as `git diff --name-only base candidate -- <pathspecs>` run in `dir` lists them,
/// each relative to the repo's top folder. A pathspec is read as git reads it, relative to `dir`.
pub fn changed_paths(
    env: &ProcessEnv,
    dir: &str,
    base: &str,
    candidate: &str,
    pathspecs: &[String],
) -> Result<BTreeSet<String>, String> {
    let mut args = vec![
        "-c",
        "diff.relative=false",
        "diff",
        "--name-only",
        "--no-renames",
        "--no-ext-diff",
        "-z",
        base,
        candidate,
        "--",
    ];
    args.extend(pathspecs.iter().map(String::as_str));
    let out = git_with_env(env, dir, &args, &[])
        .map_err(|error| format!("git could not list the files the paths name: {error}"))?;
    Ok(String::from_utf8_lossy(&out)
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_string)
        .collect())
}

/// `unmergedPaths`: the paths the index holds unmerged, as during a merge conflict, each once in
/// git's order, relative to the repo's top folder. git cannot write such an index as a tree.
pub fn unmerged_paths(env: &ProcessEnv, repo_dir: &str) -> Result<Vec<String>, String> {
    let out = git_with_env(
        env,
        repo_dir,
        &["ls-files", "--unmerged", "-z", "--", ":/"],
        &[],
    )
    .map_err(|error| format!("git could not list the index's unmerged paths: {error}"))?;
    let mut paths: Vec<String> = Vec::new();
    for record in String::from_utf8_lossy(&out).split('\0') {
        if let Some((_, path)) = record.split_once('\t')
            && paths.last().map(String::as_str) != Some(path)
        {
            paths.push(path.to_string());
        }
    }
    Ok(paths)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use std::sync::Mutex;
    use std::time::{Duration, SystemTime};

    /// Held by each test that takes temp index names, so one test's names are never another's.
    static TEMP_INDEX_NAMES: Mutex<()> = Mutex::new(());

    /// Runs git with a fixed author and committer, so a commit or merge never depends on the
    /// machine's git identity: CI runners have none, and git there refuses to commit or merge.
    fn git_output(repo: &Path, args: &[&str]) -> std::process::Output {
        Command::new("git")
            .args(args)
            .current_dir(repo)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .unwrap()
    }

    fn git(repo: &Path, args: &[&str]) -> String {
        let output = git_output(repo, args);
        assert!(output.status.success(), "git {args:?}: {output:?}");
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    /// Merges `branch` into the checked-out branch, which must stop on a conflict; a merge that
    /// succeeds or fails for any other reason fails the test with git's output.
    fn merge_with_conflict(repo: &Path, branch: &str) {
        let merge = git_output(repo, &["merge", "--no-gpg-sign", branch]);
        let stdout = String::from_utf8_lossy(&merge.stdout);
        assert!(
            !merge.status.success() && stdout.contains("CONFLICT"),
            "git merge {branch} did not stop on a conflict: status {}, stdout {stdout}, stderr {}",
            merge.status,
            String::from_utf8_lossy(&merge.stderr)
        );
    }

    /// A throwaway folder in the temp folder, removed when dropped.
    struct Scratch(PathBuf);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn repo(name: &str) -> (Scratch, PathBuf) {
        let scratch = Scratch(std::env::temp_dir().join(format!(
            "code-graph-git-source-{name}-{}",
            std::process::id()
        )));
        let _ = std::fs::remove_dir_all(&scratch.0);
        let repo = scratch.0.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.py"), "def a():\n    return 1\n").unwrap();
        git(&repo, &["add", "a.py"]);
        git(&repo, &["commit", "-q", "--no-gpg-sign", "-m", "first"]);
        (scratch, repo)
    }

    #[cfg(unix)]
    #[test]
    fn the_temp_index_never_writes_through_a_file_or_link_planted_at_its_predictable_path() {
        let _names = TEMP_INDEX_NAMES.lock().unwrap_or_else(|e| e.into_inner());
        let (scratch, repo) = repo("planted");
        let target = scratch.0.join("target");
        std::fs::write(&target, "keep me").unwrap();
        // Plant a link to the target and a plain file at the next names the temp index would take.
        let next = TEMP_INDEXES.load(Ordering::Relaxed);
        let planted: Vec<PathBuf> = (next..next + 4)
            .map(|n| {
                std::env::temp_dir().join(format!("code-graph-index-{}-{n}", std::process::id()))
            })
            .collect();
        for (i, path) in planted.iter().enumerate() {
            if i % 2 == 0 {
                std::os::unix::fs::symlink(&target, path).unwrap();
            } else {
                std::fs::write(path, "planted").unwrap();
            }
        }
        std::fs::write(repo.join("a.py"), "def a():\n    return 2\n").unwrap();
        let commit = working_folder_commit(&ProcessEnv::now(), repo.to_str().unwrap());
        let left: Vec<String> = planted
            .iter()
            .map(|path| std::fs::read_to_string(path).unwrap())
            .collect();
        for path in &planted {
            let _ = std::fs::remove_file(path);
        }
        let commit = commit.unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "keep me");
        assert_eq!(left, ["keep me", "planted", "keep me", "planted"]);
        let tree = git(&repo, &["rev-parse", &format!("{commit}^{{tree}}")]);
        let blob = git(&repo, &["rev-parse", &format!("{tree}:a.py")]);
        assert_eq!(
            git(&repo, &["cat-file", "-p", &blob]),
            "def a():\n    return 2"
        );
    }

    #[test]
    fn the_temp_index_and_its_folder_are_removed_when_dropped() {
        let _names = TEMP_INDEX_NAMES.lock().unwrap_or_else(|e| e.into_inner());
        let (_scratch, repo) = repo("dropped");
        let temp = TempIndex::of(&ProcessEnv::now(), repo.to_str().unwrap()).unwrap();
        let folder = temp.folder.clone();
        assert!(Path::new(&temp.index).is_file());
        assert!(Path::new(&temp.hooks).is_dir());
        drop(temp);
        assert!(!folder.exists());
    }

    fn set_modified(path: &Path, time: SystemTime) {
        let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        file.set_modified(time).unwrap();
    }

    #[test]
    fn the_temp_index_keeps_the_modification_time_of_the_index() {
        let _names = TEMP_INDEX_NAMES.lock().unwrap_or_else(|e| e.into_inner());
        let (_scratch, repo) = repo("index-time");
        let index = repo.join(".git").join("index");
        set_modified(
            &index,
            SystemTime::UNIX_EPOCH + Duration::new(1_600_000_000, 123_456_789),
        );
        let temp = TempIndex::of(&ProcessEnv::now(), repo.to_str().unwrap()).unwrap();
        let modified = |path: &Path| std::fs::metadata(path).unwrap().modified().unwrap();
        assert_eq!(modified(Path::new(&temp.index)), modified(&index));
    }

    #[test]
    fn working_folder_commit_holds_a_same_size_edit_made_in_the_second_its_file_was_staged() {
        let _names = TEMP_INDEX_NAMES.lock().unwrap_or_else(|e| e.into_inner());
        let (_scratch, repo) = repo("same-second");
        // A file's change time cannot be set, so git must not compare it: only the modification
        // times set here decide what git sees, however slowly the test runs.
        git(&repo, &["config", "core.trustctime", "false"]);
        let file = repo.join("a.py");
        let staged_at = SystemTime::UNIX_EPOCH + Duration::from_secs(1_600_000_000);
        std::fs::write(&file, "def a():\n    return 2\n").unwrap();
        set_modified(&file, staged_at);
        git(&repo, &["add", "a.py"]);
        set_modified(&repo.join(".git").join("index"), staged_at);
        std::fs::write(&file, "def a():\n    return 3\n").unwrap();
        set_modified(&file, staged_at);
        let commit = working_folder_commit(&ProcessEnv::now(), repo.to_str().unwrap()).unwrap();
        assert_eq!(
            git(&repo, &["cat-file", "-p", &format!("{commit}:a.py")]),
            "def a():\n    return 3"
        );
    }

    #[test]
    fn unmerged_paths_names_each_conflicted_path_once() {
        let (_scratch, repo) = repo("unmerged");
        assert!(
            unmerged_paths(&ProcessEnv::now(), repo.to_str().unwrap())
                .unwrap()
                .is_empty()
        );
        git(&repo, &["checkout", "-q", "-b", "side"]);
        std::fs::write(repo.join("a.py"), "def a():\n    return 2\n").unwrap();
        git(&repo, &["commit", "-q", "--no-gpg-sign", "-am", "side"]);
        git(&repo, &["checkout", "-q", "main"]);
        std::fs::write(repo.join("a.py"), "def a():\n    return 3\n").unwrap();
        git(&repo, &["commit", "-q", "--no-gpg-sign", "-am", "main"]);
        merge_with_conflict(&repo, "side");
        assert_eq!(
            unmerged_paths(&ProcessEnv::now(), repo.to_str().unwrap()).unwrap(),
            ["a.py"]
        );
    }

    #[test]
    fn working_folder_commit_during_a_merge_conflict_holds_the_conflicted_file_and_leaves_the_index()
     {
        let _names = TEMP_INDEX_NAMES.lock().unwrap_or_else(|e| e.into_inner());
        let (_scratch, repo) = repo("conflicted");
        git(&repo, &["checkout", "-q", "-b", "side"]);
        std::fs::write(repo.join("a.py"), "def a():\n    return 2\n").unwrap();
        git(&repo, &["commit", "-q", "--no-gpg-sign", "-am", "side"]);
        git(&repo, &["checkout", "-q", "main"]);
        std::fs::write(repo.join("a.py"), "def a():\n    return 3\n").unwrap();
        git(&repo, &["commit", "-q", "--no-gpg-sign", "-am", "main"]);
        merge_with_conflict(&repo, "side");
        let index_before = std::fs::read(repo.join(".git").join("index")).unwrap();
        let on_disk = std::fs::read_to_string(repo.join("a.py")).unwrap();
        assert!(on_disk.contains("<<<<<<<"));
        let commit = working_folder_commit(&ProcessEnv::now(), repo.to_str().unwrap()).unwrap();
        let tree = git(&repo, &["rev-parse", &format!("{commit}^{{tree}}")]);
        let blob = git(&repo, &["rev-parse", &format!("{tree}:a.py")]);
        assert_eq!(git(&repo, &["cat-file", "-p", &blob]), on_disk.trim_end());
        assert_eq!(
            std::fs::read(repo.join(".git").join("index")).unwrap(),
            index_before
        );
        assert_eq!(
            unmerged_paths(&ProcessEnv::now(), repo.to_str().unwrap()).unwrap(),
            ["a.py"]
        );
    }
}
