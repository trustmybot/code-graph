// The saved answers the parity tests compare the Rust core with: one file per test file, in
// tests/fixtures/expected/<test file's path below tests/>.json, such as unit/native/find.json, one
// entry per named case. They began as the answers of the TypeScript twins, frozen before the
// TypeScript was deleted (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch").
//
// A run with CODE_GRAPH_FREEZE=1 refreezes them: each `expect` saves the answer the Rust core gives
// for its case in place of the saved one, and passes; `git diff tests/fixtures/expected` then names
// the cases whose answer moved. Any other run reads the saved answer and compares. A `value`, a saved
// fact no code gives anymore, is only ever read. An answer longer than DIGEST_OVER characters of
// JSON is saved as its SHA-256 digest and length, which keeps the files small; a mismatch then names
// no difference.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Where the frozen answers live, one file per test file. */
export const EXPECTED_DIR = path.resolve(import.meta.dir, "..", "fixtures", "expected");

/** Whether this run saves the Rust core's answers instead of comparing with the saved ones. */
export const FREEZING = process.env.CODE_GRAPH_FREEZE === "1";

/** Answers longer than this, as JSON text, are saved as their digest. */
export const DIGEST_OVER = 4_000;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** An answer as JSON, keeping what JSON alone would lose: a Map's entries, a Set's members and an error's name and message. */
export function asJson(value: unknown): Json {
  return JSON.parse(
    JSON.stringify(value, function (this: unknown, _key, v: unknown) {
      if (v instanceof Map) return { $map: [...v.entries()] };
      if (v instanceof Set) return { $set: [...v.values()] };
      if (v instanceof Error) return { $error: v.name, message: v.message };
      if (typeof v === "bigint") return { $bigint: v.toString() };
      if (typeof v === "number" && !Number.isFinite(v)) return { $number: String(v) };
      return v;
    }) ?? "null",
  ) as Json;
}

/** The answers of one test file, read once and, when freezing, written after each new one. */
class Answers {
  private readonly saved: Record<string, Json>;
  private readonly frozenNow = new Set<string>();

  constructor(private readonly file: string) {
    this.saved = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, Json>) : {};
  }

  /** The saved answer of case `name`. */
  get(name: string): Json {
    if (!(name in this.saved)) throw new Error(`no frozen answer for case ${JSON.stringify(name)} in ${this.file}`);
    return this.saved[name]!;
  }

  /** Saves `answer` as case `name`'s answer and rewrites the file. */
  freeze(name: string, answer: Json): void {
    if (this.frozenNow.has(name) && JSON.stringify(this.saved[name]) !== JSON.stringify(answer)) {
      throw new Error(`case ${JSON.stringify(name)} of ${this.file} was frozen twice with different answers: give each case its own name`);
    }
    this.frozenNow.add(name);
    this.saved[name] = answer;
    const sorted = Object.fromEntries(Object.keys(this.saved).sort().map((key) => [key, this.saved[key]!]));
    mkdirSync(path.dirname(this.file), { recursive: true });
    // One case a line, so a refreeze's diff names the cases that changed.
    const body = Object.entries(sorted).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
    writeFileSync(this.file, `{\n${body.join(",\n")}\n}\n`);
  }
}

/** An answer as it is saved: itself, or its digest and length when its JSON is long. */
function saved(answer: Json): Json {
  const text = JSON.stringify(answer);
  if (text.length <= DIGEST_OVER) return answer;
  return { $sha256: createHash("sha256").update(text).digest("hex"), $length: text.length };
}

const byFile = new Map<string, Answers>();

/**
 * The frozen answers of the test file at `testFile` (its import.meta.path), read once per file.
 * `expectedDir` and `freezing` default to EXPECTED_DIR and FREEZING; a test of this module gives its
 * own, and a given `expectedDir` is read anew on each call, as a later run would read it.
 */
export function frozenAnswers(
  testFile: string,
  { expectedDir, freezing = FREEZING }: { expectedDir?: string; freezing?: boolean } = {},
): {
  /** Asserts that `actual` is the frozen answer of case `name`, down to its JSON key order, and returns `actual`; when freezing, saves it as that answer. */
  expect<T>(name: string, actual: T): T;
  /** The frozen answer of case `name`, as JSON. */
  value<T = Json>(name: string): T;
} {
  const below = path.relative(path.resolve(import.meta.dir, ".."), testFile);
  if (below.startsWith("..")) throw new Error(`${testFile} is not a file under tests/`);
  const file = path.join(expectedDir ?? EXPECTED_DIR, `${below.replace(/\.test\.ts$|\.ts$/, "")}.json`);
  let answers = expectedDir === undefined ? byFile.get(file) : undefined;
  if (!answers) {
    answers = new Answers(file);
    if (expectedDir === undefined) byFile.set(file, answers);
  }
  const own = answers;
  return {
    expect<T>(name: string, actual: T): T {
      const got = asJson(actual);
      if (freezing) {
        own.freeze(name, saved(got));
        return actual;
      }
      const expected = own.get(name);
      if (isDigest(expected)) {
        expect(saved(got)).toEqual(expected);
        return actual;
      }
      expect(got).toEqual(expected);
      // The MCP tools answer with JSON.stringify of these objects, so key order is part of the answer.
      expect(JSON.stringify(got, null, 1)).toBe(JSON.stringify(expected, null, 1));
      return actual;
    },
    value<T = Json>(name: string): T {
      const value = own.get(name);
      if (isDigest(value)) throw new Error(`case ${JSON.stringify(name)} was saved as a digest, too long to read back as a value`);
      return value as T;
    },
  };
}

function isDigest(value: Json): value is { $sha256: string; $length: number } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && typeof value.$sha256 === "string";
}

/**
 * Where the commits whose files some cases read are frozen, one git bundle per commit: the commit
 * with its history, so a clone that lacks it (a shallow clone, or one where a squash merge left the
 * commit unreachable) still runs those cases.
 */
export const FROZEN_COMMITS_DIR = path.resolve(import.meta.dir, "..", "fixtures", "frozen-commits");

/** The ref a commit's bundle holds it under. */
const BUNDLE_REF = "refs/heads/frozen";

/** The bundle file of `commit`. */
export function commitBundlePath(commit: string, dir: string = FROZEN_COMMITS_DIR): string {
  return path.join(dir, `${commit}.bundle`);
}

/** Runs git in `cwd`, failing loudly with git's error. */
function gitIn(cwd: string, args: string[]): string {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} in ${cwd} failed: ${run.stderr}`);
  return run.stdout;
}

/** Whether the repo at `repo` holds `commit`. */
export function hasCommit(repo: string, commit: string): boolean {
  return spawnSync("git", ["cat-file", "-e", `${commit}^{commit}`], { cwd: repo }).status === 0;
}

/** Writes the bundle of `commit` and its history from the repo at `repo`, through a scratch repo so `repo` gains no ref; returns its path. */
export function writeCommitBundle(repo: string, commit: string, dir: string = FROZEN_COMMITS_DIR): string {
  const scratch = mkdtempSync(path.join(tmpdir(), "code-graph-bundle-"));
  try {
    gitIn(scratch, ["init", "-q", "--bare"]);
    gitIn(scratch, ["fetch", "-q", repo, `${commit}:${BUNDLE_REF}`]);
    mkdirSync(dir, { recursive: true });
    const file = commitBundlePath(commit, dir);
    gitIn(scratch, ["bundle", "create", "-q", file, BUNDLE_REF]);
    return file;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A repo that holds `commit`: `repo` itself when it does; otherwise a new repo in `scratch`, with no
 * work tree checked out, fetched from the commit's frozen bundle. Null when `repo` lacks the commit
 * and no bundle of it is frozen. When freezing, the bundle is written from `repo` first.
 */
export function repoWithCommit(repo: string, commit: string, scratch: string, dir: string = FROZEN_COMMITS_DIR): string | null {
  const bundle = commitBundlePath(commit, dir);
  if (hasCommit(repo, commit)) {
    if (FREEZING && !existsSync(bundle)) writeCommitBundle(repo, commit, dir);
    return repo;
  }
  if (!existsSync(bundle)) return null;
  const clone = path.join(scratch, commit);
  if (!hasCommit(clone, commit)) {
    mkdirSync(clone, { recursive: true });
    gitIn(clone, ["init", "-q"]);
    gitIn(clone, ["fetch", "-q", bundle, `${BUNDLE_REF}:${BUNDLE_REF}`]);
  }
  return clone;
}
