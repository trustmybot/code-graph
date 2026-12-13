// The frozen commit's bundle (frozen-commit.ts): the cases that read this repo at that commit run
// from it in a clone that lacks the commit, as CI's shallow clone does and every clone will once a
// squash merge leaves the commit unreachable.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { commitBundlePath, hasCommit, repoWithCommit } from "../../lib/frozen.ts";
import { git } from "../../lib/git.ts";
import { FROZEN_COMMIT, FROZEN_COMMIT_SKIP } from "./frozen-commit.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

describe("the frozen commit", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "code-graph-frozen-commit-test-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  test("is frozen as a bundle in tests/fixtures/frozen-commits, so its cases never skip", () => {
    expect(existsSync(commitBundlePath(FROZEN_COMMIT))).toBe(true);
    expect(FROZEN_COMMIT_SKIP).toBeNull();
  });

  test("a repo without the commit reads it, and its parent, from the bundle", () => {
    const empty = path.join(scratch, "empty");
    mkdirSync(empty);
    git(empty, "init", "-q");
    expect(hasCommit(empty, FROZEN_COMMIT)).toBe(false);
    const repo = repoWithCommit(empty, FROZEN_COMMIT, path.join(scratch, "made"))!;
    expect(repo).not.toBe(empty);
    expect(hasCommit(repo, FROZEN_COMMIT)).toBe(true);
    expect(hasCommit(repo, `${FROZEN_COMMIT}~1`)).toBe(true);
    const readme = spawnSync("git", ["show", `${FROZEN_COMMIT}:README.md`], { cwd: repo, encoding: "utf8" });
    expect(readme.status).toBe(0);
    expect(readme.stdout.length).toBeGreaterThan(0);
    // A second call reuses the repo it made.
    expect(repoWithCommit(empty, FROZEN_COMMIT, path.join(scratch, "made"))).toBe(repo);
  });

  test("a repo without the commit and no bundle of it has none", () => {
    const empty = path.join(scratch, "no-bundle");
    mkdirSync(empty);
    git(empty, "init", "-q");
    expect(repoWithCommit(empty, FROZEN_COMMIT, path.join(scratch, "none"), path.join(scratch, "no-bundles-here"))).toBeNull();
  });
});
