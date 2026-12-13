// The git source and tooling exports from the Rust addon (docs/RUST_MIGRATION.md, "Step 4: the rest,
// and the switch"): resolveCommit, hasNoCommit and baseCommit on repositories with local and
// origin branches, diverged ones and none; stillBuiltWith, the same as the TypeScript's for every
// tool but Python's, which is Pyrefly on the Rust side and pyright on the TypeScript one; installsOff;
// and programStateDir. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// The TypeScript side is each export's own module: the package's exports are the Rust core's since the switch.
import { stillBuiltWith } from "../../../src/build.ts";
import { baseCommit, hasNoCommit, resolveCommit } from "../../../src/git-source.ts";
import { LANGUAGES } from "../../../src/languages/index.ts";
import { PROGRAM_NAME, programStateDir, STATE_DIR_ENV } from "../../../src/program.ts";
import { installsOff } from "../../../src/tooling/index.ts";
import type { LanguageTool } from "../../../src/languages/contract.ts";
import { baseCommitNative, hasNoCommitNative, installsOffNative, programStateDirNative, resolveCommitNative, stillBuiltWithNative } from "../../../src/native/index.ts";
import { findCopy } from "../../../src/tooling/index.ts";
import { type CopyPlaces, TOOL_PATHS_FILE } from "../../../src/tooling/tool-copy.ts";
import { git } from "../../lib/git.ts";
import { ensureNativeAddon } from "./parity.ts";
import { pyreflyLanguageTool, realPyrefly } from "./pyrefly-tool.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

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
  test("resolveCommitNative, hasNoCommitNative and baseCommitNative answer as the TypeScript does", () => {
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

    for (const repo of [empty, notRepo, origin, clone, path.join(scratch, "gone")]) {
      expect(hasNoCommitNative(repo)).toBe(hasNoCommit(repo));
      for (const ref of ["HEAD", "main", "origin/main", "refs/heads/diverged", "HEAD~1", "nope", "", "a.txt", "HEAD:a.txt"]) {
        expect(resolveCommitNative(repo, ref)).toBe(resolveCommit(repo, ref));
      }
      for (const branch of ["main", "behind", "ahead", "diverged", "local-only", "remote-only", "nope"]) {
        expect(baseCommitNative(repo, branch)).toBe(baseCommit(repo, branch));
      }
    }
    // The cases are present: a repo with no commit, and each way the base branch is chosen.
    expect([hasNoCommit(empty), hasNoCommit(notRepo), hasNoCommit(clone)]).toEqual([true, false, false]);
    expect(baseCommit(clone, "main")).toBe(resolveCommit(clone, "origin/main"));
    expect(baseCommit(clone, "ahead")).toBe(resolveCommit(clone, "ahead"));
    expect(baseCommit(clone, "diverged")).toBe(resolveCommit(clone, "diverged"));
    expect(resolveCommit(clone, "diverged")).not.toBe(resolveCommit(clone, "origin/diverged"));
    expect(baseCommit(clone, "remote-only")).toBe(resolveCommit(clone, "origin/remote-only"));
    expect(baseCommit(clone, "nope")).toBeNull();
  });
});

describe("stillBuiltWithNative", () => {
  /** A tool's entry of a built-with record, as the build makes it with the copy the find order finds now. */
  function entryOf(tool: LanguageTool, repoDir: string, places: CopyPlaces): Record<string, unknown> {
    const found = findCopy(tool.copy, places);
    const copy = "missing" in found ? { whose: "missing", path: null, tool: `missing: ${found.missing}` } : { whose: found.whose, path: found.path, tool: found.version };
    const packages = "missing" in found ? "" : tool.builtWith(repoDir, [], found, places).packages;
    const helper = "missing" in found ? null : (tool.helper?.(found, places.stateDir) ?? null);
    return {
      ...copy,
      packages: createHash("sha256").update(packages).digest("hex"),
      places: [],
      ...(helper === null ? {} : { helper: { key: helper.key, source: helper.source, builtBy: helper.builtBy } }),
    };
  }

  const tools = [...new Map(LANGUAGES.flatMap((language) => (language.tool ? [[language.tool.name, language.tool] as const] : []))).values()];

  test("answers as stillBuiltWith for every tool but Python's, whose record each side reads as stale", () => {
    const repo = newRepo("built", 1);
    const stateDir = path.join(scratch, "state");
    mkdirSync(stateDir, { recursive: true });
    const places: CopyPlaces = { searchPath: "", stateDir };
    expect(tools.map((tool) => tool.name)).toContain("pyright");
    for (const tool of tools) {
      const record = JSON.stringify({ [tool.name]: entryOf(tool, repo, places) });
      // The record is the one the TypeScript build makes now.
      expect({ tool: tool.name, still: stillBuiltWith(repo, record, places) }).toEqual({ tool: tool.name, still: true });
      // The one designed difference: the Rust build has no pyright, so its record of pyright is stale there.
      expect({ tool: tool.name, still: stillBuiltWithNative(repo, record, places) }).toEqual({ tool: tool.name, still: tool.name !== "pyright" });
    }
    // Every tool at once but pyright: the same answer on both sides.
    const all = Object.fromEntries(tools.filter((tool) => tool.name !== "pyright").map((tool) => [tool.name, entryOf(tool, repo, places)]));
    expect(stillBuiltWithNative(repo, JSON.stringify(all), places)).toBe(true);
    expect(stillBuiltWith(repo, JSON.stringify(all), places)).toBe(true);
    // The Rust build's record of Python's tool: Pyrefly, which the TypeScript build has not.
    const pyreflyPlaces: CopyPlaces[] = [places, ...(realPyrefly === "" ? [] : [{ searchPath: path.dirname(realPyrefly), stateDir }])];
    for (const where of pyreflyPlaces) {
      const record = JSON.stringify({ Pyrefly: entryOf(pyreflyLanguageTool({ userPlaces: false }), repo, where) });
      expect(stillBuiltWithNative(repo, record, where)).toBe(true);
      expect(stillBuiltWith(repo, record, where)).toBe(false);
    }
  });

  test("answers as stillBuiltWith for no record, one not JSON, a tool code-graph has not, and a changed entry", () => {
    const repo = newRepo("stale", 1);
    const stateDir = path.join(scratch, "state-stale");
    mkdirSync(stateDir, { recursive: true });
    const places: CopyPlaces = { searchPath: "", stateDir };
    const go = tools.find((tool) => tool.name !== "pyright")!;
    const entry = entryOf(go, repo, places);
    const records: (string | null)[] = [
      null,
      "",
      "not json",
      "{}",
      JSON.stringify({ nope: entry }),
      JSON.stringify({ [go.name]: { ...entry, packages: "0" } }),
      JSON.stringify({ [go.name]: { ...entry, whose: "user" } }),
      JSON.stringify({ [go.name]: { ...entry, tool: "other" } }),
      JSON.stringify({ [go.name]: { ...entry, helper: { key: "k", source: "s", builtBy: "b" } } }),
    ];
    for (const recorded of records) expect({ recorded, still: stillBuiltWithNative(repo, recorded, places) }).toEqual({ recorded, still: stillBuiltWith(repo, recorded, places) });
    expect(stillBuiltWith(repo, "{}", places)).toBe(true);
    expect(stillBuiltWith(repo, null, places)).toBe(false);
  });

  test("with no places given, finds the copies at the machine's places as stillBuiltWith does", () => {
    const repo = newRepo("machine", 1);
    for (const recorded of [null, "{}", JSON.stringify({ nope: {} })]) expect(stillBuiltWithNative(repo, recorded)).toBe(stillBuiltWith(repo, recorded));
  });
});

describe("installsOffNative and programStateDirNative", () => {
  test("installsOffNative reads the tool settings as installsOff does", () => {
    const settings: (string | null)[] = [null, "", "not json", "null", "[]", "{}", '{"install":false}', '{"install":true}', '{"install":"false"}', '{"install":0}', '{"paths":{},"install":false}'];
    settings.forEach((text, i) => {
      const stateDir = path.join(scratch, `settings-${i}`);
      mkdirSync(stateDir, { recursive: true });
      if (text !== null) writeFileSync(path.join(stateDir, TOOL_PATHS_FILE), text);
      expect({ text, off: installsOffNative(stateDir) }).toEqual({ text, off: installsOff(stateDir) });
    });
    expect(installsOffNative(path.join(scratch, "no-such-folder"))).toBe(installsOff(path.join(scratch, "no-such-folder")));
  });

  test("programStateDirNative answers as programStateDir, with its defaults", () => {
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
    for (const env of envs) {
      for (const name of [PROGRAM_NAME, "tmb"]) {
        for (const platform of ["darwin", "linux", "win32"]) {
          expect(programStateDirNative(name, env, platform)).toBe(programStateDir(name, env, platform));
        }
      }
    }
    expect(programStateDirNative()).toBe(programStateDir());
    expect(programStateDirNative("tmb")).toBe(programStateDir("tmb"));
  });
});
