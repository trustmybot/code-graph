// This repo at the commit the TypeScript twins' answers were frozen at (tests/lib/frozen.ts): the
// parity tests that read this repo's own files as cases read them at that commit, so the cases stay
// the ones whose answers were frozen when the files change or go.
import { spawnSync } from "node:child_process";
import { ROOT } from "./parity.ts";

/** The commit of this repo the frozen answers were taken at: the switch to Rust. */
export const FROZEN_COMMIT = "fcc6f0f83269329e546b99bcd08bf0abe40135ec";

/** Whether this clone holds the frozen commit; a shallow clone may not. */
export const HAS_FROZEN_COMMIT = spawnSync("git", ["cat-file", "-e", `${FROZEN_COMMIT}^{commit}`], { cwd: ROOT }).status === 0;

/** Why a test of the frozen commit's files is skipped in this clone, or null when it runs. */
export const FROZEN_COMMIT_SKIP = HAS_FROZEN_COMMIT ? null : `commit ${FROZEN_COMMIT} is not in this clone; fetch it with \`git fetch --unshallow\``;

/** The files of the frozen commit with one of the endings, as `git ls-files` lists them. */
export function filesAtFrozenCommit(...endings: string[]): string[] {
  const run = spawnSync("git", ["ls-tree", "-r", "-z", "--name-only", FROZEN_COMMIT], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`git ls-tree ${FROZEN_COMMIT} failed: ${run.stderr}`);
  return run.stdout
    .split("\0")
    .filter((file) => file !== "" && endings.some((ending) => file.endsWith(ending)))
    .sort();
}

/** The text of `file` at the frozen commit. */
export function textAtFrozenCommit(file: string): string {
  const run = spawnSync("git", ["show", `${FROZEN_COMMIT}:${file}`], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`git show ${FROZEN_COMMIT}:${file} failed: ${run.stderr}`);
  return run.stdout;
}
