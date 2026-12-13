// The git source and tooling exports from the Rust addon (docs/RUST_MIGRATION.md, "Step 4: the rest,
// and the switch"): resolveCommit, hasNoCommit and baseCommit on repositories with local and
// origin branches, diverged ones and none; stillBuiltWith; installsOff; and programStateDir. Each
// answer is the one the deleted TypeScript gave, frozen in
// tests/fixtures/expected/unit/native/rest-tooling.json (tests/lib/frozen.ts; commits named by
// stable-answer.ts), but where it hangs on this machine: the tools a built-with record names, and the
// state folder of this process's own environment. Those are checked on the Rust side alone: a record
// the Rust build wrote is still built with, and the defaults are this process's environment and
// platform. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, buildLayer, openGraphDb, PROGRAM_NAME, STATE_DIR_ENV } from "../../../src/index.ts";
import { baseCommitNative, hasNoCommitNative, installsOffNative, programStateDirNative, resolveCommitNative, stillBuiltWithNative } from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { git } from "../../lib/git.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { ensureNativeAddon } from "./parity.ts";
import { stableFrozen } from "./stable-answer.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

/** The file of a state folder that holds the tool settings: TOOL_PATHS_FILE of the deleted src/tooling/tool-copy.ts. */
const TOOL_PATHS_FILE = "tools.json";
/** The name the TypeScript compiler's entry has in a built-with record. */
const TYPESCRIPT_COMPILER = "the TypeScript compiler";
const frozen = frozenAnswers(import.meta.path);
const same = stableFrozen(import.meta.path);

let scratch: string;

beforeAll(() => {
  ensureNativeAddon();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-rest-tooling-")));
});
afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** A new git repository in the scratch folder, with `commits` commits on main. */
function newRepo(name: string, commits: number): string {
  const repo = path.join(scratch, name);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  for (let i = 0; i < commits; i++) {
    writeFileSync(path.join(repo, "a.txt"), `${name} ${i}\n`);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", `commit ${i}`);
  }
  return repo;
}

describe("the git source", () => {
  test("resolveCommitNative, hasNoCommitNative and baseCommitNative answer as the TypeScript did", () => {
    const empty = newRepo("empty", 0);
    const notRepo = path.join(scratch, "not-a-repo");
    mkdirSync(notRepo, { recursive: true });
    const origin = newRepo("origin", 2);
    const clone = path.join(scratch, "clone");
    git(scratch, "clone", "-q", origin, clone);
    // Branches of each kind: origin's ahead (behind), local ahead, diverged, local only, origin only.
    git(origin, "branch", "ahead");
    git(origin, "branch", "diverged");
    git(origin, "branch", "remote-only");
    git(clone, "fetch", "-q", "origin");
    git(clone, "branch", "behind", "origin/main");
    git(origin, "checkout", "-q", "main");
    writeFileSync(path.join(origin, "a.txt"), "origin moved\n");
    git(origin, "commit", "-q", "-am", "origin moved");
    git(origin, "checkout", "-q", "diverged");
    writeFileSync(path.join(origin, "b.txt"), "origin's diverged\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "origin's diverged");
    git(clone, "fetch", "-q", "origin");
    git(clone, "branch", "ahead", "origin/ahead");
    git(clone, "checkout", "-q", "ahead");
    writeFileSync(path.join(clone, "c.txt"), "local ahead\n");
    git(clone, "add", "-A");
    git(clone, "commit", "-q", "-m", "local ahead");
    git(clone, "checkout", "-q", "-b", "diverged-local", "origin/ahead");
    git(clone, "branch", "-f", "diverged", "HEAD");
    writeFileSync(path.join(clone, "d.txt"), "local diverged\n");
    git(clone, "add", "-A");
    git(clone, "commit", "-q", "-m", "local diverged");
    git(clone, "branch", "-f", "diverged", "HEAD");
    git(clone, "branch", "local-only");
    git(clone, "checkout", "-q", "main");

    const repos: Record<string, string> = { empty, "not a repo": notRepo, origin, clone, gone: path.join(scratch, "gone") };
    const refs = ["HEAD", "main", "origin/main", "refs/heads/diverged", "HEAD~1", "nope", "", "a.txt", "HEAD:a.txt"];
    const branches = ["main", "behind", "ahead", "diverged", "local-only", "remote-only", "nope"];
    /** Every answer of the three on every repo, ref and branch, keyed by the repo's label. */
    const answers = (source: { hasNoCommit: (repo: string) => boolean; resolveCommit: (repo: string, ref: string) => string | null; baseCommit: (repo: string, branch: string) => string | null }) =>
      Object.fromEntries(
        Object.entries(repos).map(([label, repo]) => [
          label,
          {
            hasNoCommit: source.hasNoCommit(repo),
            resolveCommit: Object.fromEntries(refs.map((ref) => [ref, source.resolveCommit(repo, ref)])),
            baseCommit: Object.fromEntries(branches.map((branch) => [branch, source.baseCommit(repo, branch)])),
          },
        ]),
      );
    same("the git source", answers({ hasNoCommit: hasNoCommitNative, resolveCommit: resolveCommitNative, baseCommit: baseCommitNative }));
    // The cases are present: a repo with no commit, and each way the base branch is chosen.
    expect([hasNoCommitNative(empty), hasNoCommitNative(notRepo), hasNoCommitNative(clone)]).toEqual([true, false, false]);
    expect(baseCommitNative(clone, "main")).toBe(resolveCommitNative(clone, "origin/main"));
    expect(baseCommitNative(clone, "ahead")).toBe(resolveCommitNative(clone, "ahead"));
    expect(baseCommitNative(clone, "diverged")).toBe(resolveCommitNative(clone, "diverged"));
    expect(resolveCommitNative(clone, "diverged")).not.toBe(resolveCommitNative(clone, "origin/diverged"));
    expect(baseCommitNative(clone, "remote-only")).toBe(resolveCommitNative(clone, "origin/remote-only"));
    expect(baseCommitNative(clone, "nope")).toBeNull();
  });
});

describe("stillBuiltWithNative", () => {
  /** The built-with record a type-based Rust build of a TypeScript and Python repo writes, with the copies the find order finds now. */
  async function builtRecord(repo: string): Promise<Record<string, Record<string, unknown>>> {
    writeFileSync(path.join(repo, "a.ts"), "export function f(): number { return 1; }\n");
    writeFileSync(path.join(repo, "b.py"), "def g():\n    return 1\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "typed");
    const db = openGraphDb(repo);
    try {
      await buildLayer(db, repo, git(repo, "rev-parse", "HEAD"), BASE_LAYER, { force: true, strategy: "type-based" });
      const row = db.query("SELECT built_with FROM layers WHERE layer = ?").get(BASE_LAYER) as { built_with: string | null };
      return JSON.parse(row.built_with ?? "{}") as Record<string, Record<string, unknown>>;
    } finally {
      db.close();
    }
  }

  test("a record the Rust build wrote is still built with, each tool's entry alone and all at once", async () => {
    // The TypeScript compiler comes from code-graph's tools folder, so every machine's record names it.
    await installPinnedTools();
    const repo = newRepo("built", 1);
    const record = await builtRecord(repo);
    expect(Object.keys(record)).toContain(TYPESCRIPT_COMPILER);
    for (const [tool, entry] of Object.entries(record)) {
      expect({ tool, still: stillBuiltWithNative(repo, JSON.stringify({ [tool]: entry })) }).toEqual({ tool, still: true });
    }
    expect(stillBuiltWithNative(repo, JSON.stringify(record))).toBe(true);
  });

  test("answers as stillBuiltWith did for no record, one not JSON, a tool code-graph has not, and a changed entry", async () => {
    await installPinnedTools();
    const repo = newRepo("stale", 1);
    const entry = (await builtRecord(repo))[TYPESCRIPT_COMPILER]!;
    const records: [string, string | null][] = [
      ["no record", null],
      ["empty", ""],
      ["not json", "not json"],
      ["no tool", "{}"],
      ["the entry", JSON.stringify({ [TYPESCRIPT_COMPILER]: entry })],
      ["a tool code-graph has not", JSON.stringify({ nope: entry })],
      ["other packages", JSON.stringify({ [TYPESCRIPT_COMPILER]: { ...entry, packages: "0" } })],
      ["the user's copy", JSON.stringify({ [TYPESCRIPT_COMPILER]: { ...entry, whose: "user" } })],
      ["another version", JSON.stringify({ [TYPESCRIPT_COMPILER]: { ...entry, tool: "other" } })],
      ["a helper", JSON.stringify({ [TYPESCRIPT_COMPILER]: { ...entry, helper: { key: "k", source: "s", builtBy: "b" } } })],
    ];
    for (const [label, recorded] of records) frozen.expect(`stillBuiltWith ${label}`, stillBuiltWithNative(repo, recorded));
    expect(stillBuiltWithNative(repo, "{}")).toBe(true);
    expect(stillBuiltWithNative(repo, null)).toBe(false);
  });

  test("with no places given, finds the copies at the machine's places as stillBuiltWith did", () => {
    const repo = newRepo("machine", 1);
    for (const recorded of [null, "{}", JSON.stringify({ nope: {} })]) frozen.expect(`stillBuiltWith at the machine's places ${JSON.stringify(recorded)}`, stillBuiltWithNative(repo, recorded));
  });
});

describe("installsOffNative and programStateDirNative", () => {
  test("installsOffNative reads the tool settings as installsOff did", () => {
    const settings: (string | null)[] = [null, "", "not json", "null", "[]", "{}", '{"install":false}', '{"install":true}', '{"install":"false"}', '{"install":0}', '{"paths":{},"install":false}'];
    settings.forEach((text, i) => {
      const stateDir = path.join(scratch, `settings-${i}`);
      mkdirSync(stateDir, { recursive: true });
      if (text !== null) writeFileSync(path.join(stateDir, TOOL_PATHS_FILE), text);
      frozen.expect(`installsOff ${JSON.stringify(text)}`, installsOffNative(stateDir));
    });
    frozen.expect("installsOff of no folder", installsOffNative(path.join(scratch, "no-such-folder")));
  });

  test("programStateDirNative answers as programStateDir did, with its defaults", () => {
    const envs: Record<string, string | undefined>[] = [
      {},
      { HOME: "/h" },
      { HOME: "", USERPROFILE: "C:\\u" },
      { HOME: "/h", XDG_STATE_HOME: "/x" },
      { HOME: "/h", XDG_STATE_HOME: "" },
      { HOME: "/h", LOCALAPPDATA: "C:\\L" },
      { HOME: "/h", [STATE_DIR_ENV]: "/named" },
      { HOME: "/h", [STATE_DIR_ENV]: "" },
      { HOME: "/h", [STATE_DIR_ENV]: undefined },
    ];
    /** A folder under this machine's home, which an environment with no HOME falls back to, as <home>/…. */
    const home = (dir: string): string => (dir.startsWith(homedir()) ? `<home>${dir.slice(homedir().length)}` : dir);
    envs.forEach((env, i) => {
      for (const name of [PROGRAM_NAME, "tmb"]) {
        for (const platform of ["darwin", "linux", "win32"]) {
          frozen.expect(`programStateDir env ${i} ${name} ${platform}`, home(programStateDirNative(name, env, platform)));
        }
      }
    });
    // The defaults hang on this process's environment and platform, so they are checked against them.
    expect(programStateDirNative()).toBe(programStateDirNative(PROGRAM_NAME, process.env, process.platform));
    expect(programStateDirNative("tmb")).toBe(programStateDirNative("tmb", process.env, process.platform));
  });
});
