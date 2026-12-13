// This repo at the commit the TypeScript twins' answers were frozen at (tests/lib/frozen.ts): the
// parity tests that read this repo's own files as cases read them at that commit, so the cases stay
// the ones whose answers were frozen when the files change or go. The commit is frozen too, as a git
// bundle in tests/fixtures/frozen-commits: a clone without it, shallow or after a squash merge,
// reads it from there.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { commitBundlePath, repoWithCommit } from "../../lib/frozen.ts";
import { ROOT } from "./parity.ts";

/** The commit of this repo the frozen answers were taken at: the switch to Rust. */
export const FROZEN_COMMIT = "fcc6f0f83269329e546b99bcd08bf0abe40135ec";

/** Where a repo made from the frozen bundle lies, removed when the test run ends. */
const scratch = mkdtempSync(path.join(tmpdir(), "code-graph-frozen-commit-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

/** A repo that holds the frozen commit: this repo when it does, else one made from its frozen bundle; null when neither. */
export const FROZEN_REPO: string | null = repoWithCommit(ROOT, FROZEN_COMMIT, scratch);

/** Why a test of the frozen commit's files is skipped, or null when it runs: only when the bundle is gone too. */
export const FROZEN_COMMIT_SKIP =
  FROZEN_REPO !== null ? null : `commit ${FROZEN_COMMIT} is not in this clone and ${path.relative(ROOT, commitBundlePath(FROZEN_COMMIT))} is missing`;

/** The repo that holds the frozen commit; throws when there is none, which FROZEN_COMMIT_SKIP reports first. */
export function frozenRepo(): string {
  if (FROZEN_REPO === null) throw new Error(FROZEN_COMMIT_SKIP!);
  return FROZEN_REPO;
}

/** The files of the frozen commit with one of the endings, as `git ls-files` lists them. */
export function filesAtFrozenCommit(...endings: string[]): string[] {
  const run = spawnSync("git", ["ls-tree", "-r", "-z", "--name-only", FROZEN_COMMIT], { cwd: frozenRepo(), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`git ls-tree ${FROZEN_COMMIT} failed: ${run.stderr}`);
  return run.stdout
    .split("\0")
    .filter((file) => file !== "" && endings.some((ending) => file.endsWith(ending)))
    .sort();
}

/** The text of `file` at the frozen commit. */
export function textAtFrozenCommit(file: string): string {
  const run = spawnSync("git", ["show", `${FROZEN_COMMIT}:${file}`], { cwd: frozenRepo(), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`git show ${FROZEN_COMMIT}:${file} failed: ${run.stderr}`);
  return run.stdout;
}
