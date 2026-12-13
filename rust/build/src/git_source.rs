//! src/git-source.ts: a repo at one commit, read straight from git's objects, never from the
//! working folder. It runs the git command with the TypeScript's arguments, so both halves read
//! the same tree, the same bytes and the same answer to a ref, whatever git's version and config.
use std::collections::HashMap;
use std::io::Write;
use std::process::{Command, Stdio};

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
