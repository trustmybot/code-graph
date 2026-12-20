//! A repo at one commit, read straight from git's objects, never from the
//! working folder. It runs the git command with the TypeScript's arguments, so both halves read
//! the same tree, the same bytes and the same answer to a ref, whatever git's version and config.
use std::collections::{BTreeSet, HashMap};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

/// One file of a commit's tree: its path, its blob and its size in bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TreeEntry {
    pub path: String,
    pub blob: String,
    pub size: u64,
}

/// git's output when it exits 0, else `None`.
fn git(repo_dir: &str, args: &[&str], input: Option<&[u8]>) -> Option<Vec<u8>> {
    let mut child = Command::new("git")
        .args(args)
        .current_dir(repo_dir)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    if let Some(input) = input {
        let mut stdin = child.stdin.take()?;
        // Written from a thread, so git's output never fills its pipe while the input is still going in.
        let input = input.to_vec();
        let writer = std::thread::spawn(move || stdin.write_all(&input));
        let output = child.wait_with_output().ok()?;
        writer.join().ok()?.ok()?;
        return output.status.success().then_some(output.stdout);
    }
    let output = child.wait_with_output().ok()?;
    output.status.success().then_some(output.stdout)
}

/// `resolveCommit`: the commit a ref names, or `None` when it names none.
pub fn resolve_commit(repo_dir: &str, reference: &str) -> Option<String> {
    let out = git(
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
pub fn has_no_commit(repo_dir: &str) -> bool {
    let Ok(output) = Command::new("git")
        .args(["rev-parse", "--verify", "--quiet", "HEAD"])
        .current_dir(repo_dir)
        .stdin(Stdio::null())
        .output()
    else {
        return false;
    };
    let stderr = String::from_utf8_lossy(&output.stderr);
    !output.status.success() && output.status.code().is_some() && stderr.trim().is_empty()
}

/// `isAncestor`: whether `ancestor` is reachable from `descendant`.
pub fn is_ancestor(repo_dir: &str, ancestor: &str, descendant: &str) -> bool {
    git(
        repo_dir,
        &["merge-base", "--is-ancestor", ancestor, descendant],
        None,
    )
    .is_some()
}

/// `baseCommit`: the newest commit of the base branch: the local branch or origin's copy of it,
/// whichever holds the other; the local branch when they have diverged. `None` when neither exists.
pub fn base_commit(repo_dir: &str, base_branch: &str) -> Option<String> {
    let local = resolve_commit(repo_dir, &format!("refs/heads/{base_branch}"));
    let remote = resolve_commit(repo_dir, &format!("refs/remotes/origin/{base_branch}"));
    match (local, remote) {
        (Some(local), Some(remote)) => {
            if local != remote && is_ancestor(repo_dir, &local, &remote) {
                Some(remote)
            } else {
                Some(local)
            }
        }
        (local, remote) => local.or(remote),
    }
}

/// `listTree`: every file of the commit's tree; submodules and links are left out.
pub fn list_tree(repo_dir: &str, commit: &str) -> Result<Vec<TreeEntry>, String> {
    let out = git(repo_dir, &["ls-tree", "-r", "-l", "-z", commit], None)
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
    repo_dir: &str,
    entries: &[TreeEntry],
) -> impl FnMut(&str) -> Result<Option<String>, String> + use<> {
    let repo_dir = repo_dir.to_string();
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
            Some(blob) => read_blobs(&repo_dir, &[blob])?.remove(blob),
            None => None,
        };
        read.insert(file.to_string(), text.clone());
        Ok(text)
    }
}

/// `readBlobs`: the text of each blob, read in one `git cat-file --batch`, each decoded as
/// JavaScript decodes UTF-8, with U+FFFD for each malformed sequence.
pub fn read_blobs(repo_dir: &str, blobs: &[&str]) -> Result<HashMap<String, String>, String> {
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
    let out = git(repo_dir, &["cat-file", "--batch"], Some(input.as_bytes()))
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

/// git's output when it exits 0, with `env` set for it; else what it wrote on stderr.
fn git_with_env(repo_dir: &str, args: &[&str], env: &[(&str, &str)]) -> Result<Vec<u8>, String> {
    let output = Command::new("git")
        .args(args)
        .envs(env.iter().copied())
        .current_dir(repo_dir)
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("git could not run: {error}"))?;
    if output.status.success() {
        Ok(output.stdout)
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

/// `mergeBase`: the merge base of `a` and `b` that `git diff a...b` compares against, or `None`
/// when they have none.
pub fn merge_base(repo_dir: &str, a: &str, b: &str) -> Option<String> {
    let out = git(repo_dir, &["merge-base", a, b], None)?;
    let sha = String::from_utf8_lossy(&out).trim().to_string();
    (!sha.is_empty()).then_some(sha)
}

/// A copy of the repo's index in the temp folder, removed when dropped, so git can write trees and
/// stage files into it without touching the index the user stages into.
struct TempIndex(PathBuf);

impl Drop for TempIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

static TEMP_INDEXES: AtomicUsize = AtomicUsize::new(0);

impl TempIndex {
    /// A copy of `repo_dir`'s index; HEAD's tree read into a new one when the repo has no index file.
    fn of(repo_dir: &str) -> Result<TempIndex, String> {
        let path = std::env::temp_dir().join(format!(
            "code-graph-index-{}-{}",
            std::process::id(),
            TEMP_INDEXES.fetch_add(1, Ordering::Relaxed)
        ));
        let temp = TempIndex(path);
        let out = git_with_env(repo_dir, &["rev-parse", "--git-path", "index"], &[])
            .map_err(|error| format!("git could not find the index of {repo_dir}: {error}"))?;
        let index = Path::new(repo_dir).join(String::from_utf8_lossy(&out).trim());
        if index.is_file() {
            std::fs::copy(&index, &temp.0)
                .map_err(|error| format!("could not copy the index of {repo_dir}: {error}"))?;
        } else {
            git_with_env(
                repo_dir,
                &["read-tree", "HEAD"],
                &[("GIT_INDEX_FILE", temp.file())],
            )
            .map_err(|error| format!("git could not read HEAD into an index: {error}"))?;
        }
        Ok(temp)
    }

    fn file(&self) -> &str {
        self.0.to_str().unwrap_or_default()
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
fn commit_of_tree(repo_dir: &str, tree: &str) -> Result<String, String> {
    let head = resolve_commit(repo_dir, "HEAD").ok_or_else(|| {
        format!("{repo_dir} has no commit yet; the index and the working folder are compared against HEAD, so commit first")
    })?;
    let object = git_with_env(repo_dir, &["cat-file", "commit", &head], &[])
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
    let env = [
        ("GIT_AUTHOR_NAME", author.as_str()),
        ("GIT_AUTHOR_EMAIL", author_email.as_str()),
        ("GIT_AUTHOR_DATE", author_date.as_str()),
        ("GIT_COMMITTER_NAME", committer.as_str()),
        ("GIT_COMMITTER_EMAIL", committer_email.as_str()),
        ("GIT_COMMITTER_DATE", committer_date.as_str()),
    ];
    let out = git_with_env(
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
        &env,
    )
    .map_err(|error| format!("git could not write a commit of tree {tree}: {error}"))?;
    Ok(String::from_utf8_lossy(&out).trim().to_string())
}

/// The tree of the index `index`, written by `git write-tree`.
fn write_tree(repo_dir: &str, index: &TempIndex, what: &str) -> Result<String, String> {
    let out = git_with_env(
        repo_dir,
        &["write-tree"],
        &[("GIT_INDEX_FILE", index.file())],
    )
    .map_err(|error| format!("git could not write {what} as a tree: {error}"))?;
    Ok(String::from_utf8_lossy(&out).trim().to_string())
}

/// `indexCommit`: a commit of what the index stages, as `git diff --cached` reads it. git writes
/// the tree from a copy of the index, so the user's index, HEAD, refs and files stay as they were.
pub fn index_commit(repo_dir: &str) -> Result<String, String> {
    let index = TempIndex::of(repo_dir)?;
    let tree = write_tree(repo_dir, &index, "the index")?;
    commit_of_tree(repo_dir, &tree)
}

/// `workingFolderCommit`: a commit of the working folder's tracked files, as `git diff` reads
/// them: untracked files are left out. git stages every tracked file (`git add -u`) into a copy
/// of the index, so the user's index, HEAD, refs and files stay as they were.
pub fn working_folder_commit(repo_dir: &str) -> Result<String, String> {
    let index = TempIndex::of(repo_dir)?;
    git_with_env(
        repo_dir,
        &["add", "-u", "--", ":/"],
        &[("GIT_INDEX_FILE", index.file())],
    )
    .map_err(|error| format!("git could not read the working folder: {error}"))?;
    let tree = write_tree(repo_dir, &index, "the working folder")?;
    commit_of_tree(repo_dir, &tree)
}

/// `changedPaths`: the files that differ between the commits `base` and `candidate` within
/// `pathspecs`, as `git diff --name-only base candidate -- <pathspecs>` run in `dir` lists them,
/// each relative to the repo's top folder. A pathspec is read as git reads it, relative to `dir`.
pub fn changed_paths(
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
    let out = git_with_env(dir, &args, &[])
        .map_err(|error| format!("git could not list the files the paths name: {error}"))?;
    Ok(String::from_utf8_lossy(&out)
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_string)
        .collect())
}
