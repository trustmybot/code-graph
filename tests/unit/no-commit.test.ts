// A repo with no commit yet (trustmybot/tmb#464): the check, and `code-graph index` skipping such a repo
// while it indexes the others, then building it once it has its first commit. Runs against real git.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { graphDbPath, hasNoCommit, openProjectStore, writeSetting } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const HUMAN = { kind: "human" } as const;
let scratch: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-no-commit-")));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A repo at `dir` on main, with one committed file unless `commit` is false. */
function repo(dir: string, commit: boolean): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "user.email", "t@example.com");
  writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
  if (commit) {
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "first");
  }
}

/** Runs `code-graph index` in `dir`; returns its exit code and its lines. */

describe("hasNoCommit", () => {
  test("is true in a repo with no commit, and false once it has one", () => {
    const dir = path.join(scratch, "r");
    repo(dir, false);
    expect(hasNoCommit(dir)).toBe(true);
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "first");
    expect(hasNoCommit(dir)).toBe(false);
  });

  test("is false in a folder that is no repo, which keeps its own refusal", () => {
    const dir = path.join(scratch, "plain");
    mkdirSync(dir);
    expect(hasNoCommit(dir)).toBe(false);
  });
});

