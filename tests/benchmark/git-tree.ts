// A repo at one commit, read straight from git's objects as the build reads it (rust/build's
// list_tree and read_blobs): the benchmark's judges read the same files the graph was built from.
import { spawnSync } from "node:child_process";

const GIT_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 1024 * 1024 * 1024;

/** One file of a commit's tree: its path, its blob and its size in bytes. */
export type TreeEntry = { path: string; blob: string; size: number };

function git(repoDir: string, args: string[], input?: Buffer): Buffer | null {
  const result = spawnSync("git", args, { cwd: repoDir, input, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER });
  if (result.error || result.status !== 0) return null;
  return result.stdout;
}

/** The files of a commit's tree: each blob, but symbolic links. */
export function listTree(repoDir: string, commit: string): TreeEntry[] {
  const out = git(repoDir, ["ls-tree", "-r", "-l", "-z", commit]);
  if (out === null) throw new Error(`git could not list the tree of ${commit}`);
  const entries: TreeEntry[] = [];
  for (const record of out.toString("utf8").split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    const [mode, type, blob, size] = record.slice(0, tab).split(/\s+/);
    if (type !== "blob" || mode === "120000" || blob === undefined) continue;
    entries.push({ path: record.slice(tab + 1), blob, size: Number(size) });
  }
  return entries;
}

/** A reader of the commit's files by path, each read once; undefined for a path the commit has no file at. */
export function commitReader(repoDir: string, entries: readonly TreeEntry[]): (path: string) => string | undefined {
  const blobOf = new Map(entries.map((e) => [e.path, e.blob]));
  const read = new Map<string, string | undefined>();
  return (file) => {
    if (read.has(file)) return read.get(file);
    const blob = blobOf.get(file);
    const text = blob === undefined ? undefined : readBlobs(repoDir, [blob]).get(blob);
    read.set(file, text);
    return text;
  };
}

/** The text of each blob, read in one `git cat-file --batch`. */
export function readBlobs(repoDir: string, blobs: readonly string[]): Map<string, string> {
  const texts = new Map<string, string>();
  const wanted = [...new Set(blobs)];
  if (wanted.length === 0) return texts;
  const out = git(repoDir, ["cat-file", "--batch"], Buffer.from(`${wanted.join("\n")}\n`));
  if (out === null) throw new Error("git could not read the files' contents");
  let at = 0;
  while (at < out.length) {
    const lineEnd = out.indexOf(0x0a, at);
    if (lineEnd < 0) break;
    const [sha, type, size] = out.subarray(at, lineEnd).toString("utf8").split(" ");
    at = lineEnd + 1;
    if (type === "missing" || sha === undefined) continue;
    const length = Number(size);
    texts.set(sha, out.subarray(at, at + length).toString("utf8"));
    at += length + 1;
  }
  return texts;
}
