import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkStable,
  fallbackNote,
  inheritChecks,
  main,
  moveMain,
  previousTag,
  parseTag,
  releaseNotes,
  RELEASE_CHECKS,
  SOURCE_REPO,
  tagChannel,
  type RunResult,
  type Runner,
  type TagPush,
} from "../../../scripts/release-rules.ts";
import { PLATFORM_TARGETS } from "../../../src/native/platform.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const TAG_OBJECT = "c".repeat(40);

type Call = { program: string; args: readonly string[] };

/** A stub for git and gh: each call is answered by the first handler that returns a result. */
function stub(handlers: ((call: Call) => RunResult | undefined)[]): { run: Runner; calls: Call[] } {
  const calls: Call[] = [];
  const run: Runner = (program, args) => {
    const call = { program, args };
    calls.push(call);
    for (const handler of handlers) {
      const result = handler(call);
      if (result) return result;
    }
    return { status: 1, stdout: "", stderr: `unexpected ${program} ${args.join(" ")}` };
  };
  return { run, calls };
}

/** `text` matched literally in a regular expression: every character special to one escaped, the backslash too. */
const escapeRegExp = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

const ok = (stdout = ""): RunResult => ({ status: 0, stdout, stderr: "" });
const fail = (stderr: string, status = 1): RunResult => ({ status, stdout: "", stderr });

/** A repo with tags pointing at commits, and the prereleases published in the release repo. */
function repo(tags: Record<string, string>, published: string[]): ((call: Call) => RunResult | undefined)[] {
  return [
    ({ program, args }) => {
      if (program !== "git" || args[0] !== "tag" || args[1] !== "--list") return undefined;
      const pattern = new RegExp(`^${args[2]!.split("*").map(escapeRegExp).join(".*")}$`);
      return ok(Object.keys(tags).filter((t) => pattern.test(t)).join("\n") + "\n");
    },
    ({ program, args }) => {
      if (program !== "git" || args[0] !== "rev-list") return undefined;
      const commit = tags[args[3]!];
      return commit ? ok(`${commit}\n`) : fail(`unknown revision ${args[3]}`, 128);
    },
    ({ program, args }) => {
      if (program !== "gh" || args[0] !== "release" || args[1] !== "view") return undefined;
      expect(args).toContain(SOURCE_REPO);
      return published.includes(args[2]!) ? ok("true\n") : fail("release not found");
    },
  ];
}

describe("check-stable", () => {
  test("a dev build's tag on the commit is no rc of the version", () => {
    const { run } = stub(repo({ "v1.2.0-rc.1": OTHER, "v1.2.0-rc.1.dev.9.gh4": SHA }, ["v1.2.0-rc.1", "v1.2.0-rc.1.dev.9.gh4"]));
    expect(checkStable("v1.2.0", SHA, run).ok).toBe(false);
  });

  test("passes a stable tag whose commit an rc of the same version passed", () => {
    const { run } = stub(repo({ "v1.2.0-rc.1": OTHER, "v1.2.0-rc.2": SHA }, ["v1.2.0-rc.1", "v1.2.0-rc.2"]));
    const verdict = checkStable("v1.2.0", SHA, run);
    expect(verdict).toEqual({ ok: true, message: `v1.2.0 on ${SHA} passed as v1.2.0-rc.2` });
  });

  test("refuses a stable tag with no rc of its version", () => {
    const { run } = stub(repo({ "v1.1.0-rc.1": SHA }, ["v1.1.0-rc.1"]));
    const verdict = checkStable("v1.2.0", SHA, run);
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain("no rc tag v1.2.0-rc.N exists");
  });

  test("refuses a stable tag when the rc of the same version is on another commit", () => {
    const { run } = stub(repo({ "v1.2.0-rc.1": OTHER }, ["v1.2.0-rc.1"]));
    const verdict = checkStable("v1.2.0", SHA, run);
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain(`no rc tag of v1.2.0 points at ${SHA}`);
    expect(verdict.message).toContain("v1.2.0-rc.1");
  });

  test("refuses a stable tag whose rc on the same commit has no published prerelease", () => {
    const { run } = stub(repo({ "v1.2.0-rc.1": SHA }, []));
    const verdict = checkStable("v1.2.0", SHA, run);
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain(`has no published prerelease in ${SOURCE_REPO}`);
  });

  test("does not take an rc of another version on the same commit", () => {
    const { run } = stub(repo({ "v1.2.1-rc.1": SHA, "v1.2.0-rc.1": OTHER }, ["v1.2.1-rc.1", "v1.2.0-rc.1"]));
    expect(checkStable("v1.2.0", SHA, run).ok).toBe(false);
  });

  test("always passes an rc tag, without asking git or gh", () => {
    const { run, calls } = stub([]);
    expect(checkStable("v1.2.0-rc.3", SHA, run).ok).toBe(true);
    expect(calls).toEqual([]);
  });

  test("refuses a tag of any other shape", () => {
    const { run } = stub([]);
    expect(checkStable("v1.2", SHA, run)).toEqual({ ok: false, message: "v1.2 is neither vX.Y.Z nor vX.Y.Z-rc.N" });
  });

  test("the command exits non-zero on a refusal and zero on a pass", () => {
    const refused = stub(repo({}, []));
    expect(main(["check-stable", "v1.2.0", SHA], refused.run)).toBe(1);
    const passed = stub(repo({ "v1.2.0-rc.1": SHA }, ["v1.2.0-rc.1"]));
    expect(main(["check-stable", "v1.2.0", SHA], passed.run)).toBe(0);
  });
});

describe("previousTag", () => {
  const tags = ["v1.0.0", "v1.0.0-rc.1", "v1.1.0-rc.1", "v1.1.0-rc.2", "v1.1.0", "v1.2.0-rc.1", "v0.9.0", "not-a-tag", "v1.10.0-rc.1"];

  test("a stable tag's previous tag is the newest earlier stable tag", () => {
    expect(previousTag("v1.2.0", tags)).toBe("v1.1.0");
    expect(previousTag("v1.1.0", tags)).toBe("v1.0.0");
  });

  test("an rc tag's previous tag is the newest earlier rc tag, of any version", () => {
    expect(previousTag("v1.2.0-rc.2", tags)).toBe("v1.2.0-rc.1");
    expect(previousTag("v1.2.0-rc.1", tags)).toBe("v1.1.0-rc.2");
  });

  test("versions compare by number, not by text", () => {
    expect(previousTag("v1.10.0-rc.2", tags)).toBe("v1.10.0-rc.1");
    expect(previousTag("v1.9.0-rc.1", tags)).toBe("v1.2.0-rc.1");
  });

  test("the first tag of its kind has none", () => {
    expect(previousTag("v0.9.0", tags)).toBeUndefined();
    expect(previousTag("v1.0.0-rc.1", tags)).toBeUndefined();
  });
});

describe("notes", () => {
  const tags = { "v1.1.0": OTHER, "v1.2.0-rc.1": SHA, "v1.2.0": SHA };

  test("asks GitHub for the notes since the previous tag of the same kind", () => {
    const { run, calls } = stub([
      ...repo(tags, []),
      ({ program, args }) => (program === "gh" && args[0] === "api" ? ok("## What's Changed\n* a change\n") : undefined),
    ]);
    expect(releaseNotes("v1.2.0", SHA, run)).toEqual({ notes: "## What's Changed\n* a change", generated: true });
    const api = calls.find((c) => c.program === "gh")!;
    expect(api.args).toEqual([
      "api",
      "repos/trustmybot/code-graph/releases/generate-notes",
      "-f",
      "tag_name=v1.2.0",
      "-f",
      "previous_tag_name=v1.1.0",
      "-q",
      ".body",
    ]);
  });

  test("leaves the previous tag out when there is none", () => {
    const { run, calls } = stub([...repo({ "v1.2.0-rc.1": SHA }, []), ({ program }) => (program === "gh" ? ok("notes") : undefined)]);
    releaseNotes("v1.2.0-rc.1", SHA, run);
    expect(calls.find((c) => c.program === "gh")!.args.some((a) => a.startsWith("previous_tag_name="))).toBe(false);
  });

  test("falls back to the one-line note when the API fails", () => {
    const { run } = stub([...repo(tags, []), ({ program }) => (program === "gh" ? fail("HTTP 403") : undefined)]);
    const result = releaseNotes("v1.2.0", SHA, run);
    expect(result.generated).toBe(false);
    expect(result.notes).toBe(`code-graph 1.2.0 (stable) from trustmybot/code-graph@${SHA}.`);
    expect(result.warning).toContain("HTTP 403");
  });

  test("falls back when the API returns no notes", () => {
    const { run } = stub([...repo(tags, []), ({ program }) => (program === "gh" ? ok("\n") : undefined)]);
    expect(releaseNotes("v1.2.0-rc.1", SHA, run).notes).toBe(fallbackNote("v1.2.0-rc.1", SHA));
    expect(fallbackNote("v1.2.0-rc.1", SHA)).toBe(`code-graph 1.2.0-rc.1 (rc) from trustmybot/code-graph@${SHA}.`);
  });

  test("the command puts a bypass above the notes, GitHub's or the fallback's", () => {
    const bypass = "Release checks bypassed by octo-admin: urgent";
    const { log, error } = console;
    try {
      for (const [answer, notes] of [[ok("## What's Changed"), "## What's Changed"], [fail("down"), fallbackNote("v1.2.0-rc.1", SHA)]] as const) {
        const { run } = stub([...repo(tags, []), ({ program }) => (program === "gh" ? answer : undefined)]);
        const out: string[] = [];
        console.log = (line: string) => out.push(line);
        console.error = () => {};
        expect(main(["notes", "v1.2.0-rc.1"], run, { GITHUB_SHA: SHA, BYPASS: bypass })).toBe(0);
        expect(out.join("\n")).toBe(`**${bypass}**\n\n${notes}`);
      }
    } finally {
      Object.assign(console, { log, error });
    }
  });

  test("the command prints the notes and exits zero even on the fallback", () => {
    const { run } = stub([...repo(tags, []), ({ program }) => (program === "gh" ? fail("down") : undefined)]);
    expect(main(["notes", "v1.2.0"], run, { GITHUB_SHA: SHA })).toBe(0);
  });
});

type Job = { name: string; status: string; conclusion: string | null };
type WorkflowRun = {
  id: number;
  jobs: Job[];
  /** The jobs of the attempts before the latest one. */
  earlierJobs?: Job[];
  packages?: { name: string; expired: boolean }[];
  head_sha?: string;
  head_branch?: string;
  event?: string;
};

const RC = "v1.2.0-rc.1";
const TARGETS = PLATFORM_TARGETS.map((t) => t.target as string);
const PACKAGES = TARGETS.map((name) => ({ name, expired: false }));
const done = (name: string, conclusion = "success"): Job => ({ name, status: "completed", conclusion });
/** The jobs GitHub lists for a run by hand that passed. */
const PASSED = [...RELEASE_CHECKS.map((name) => done(name)), done("native-macos / macos-latest"), done("publish", "skipped"), done("move-main", "skipped")];
const withJob = (job: Job): Job[] => PASSED.map((passed) => (passed.name === job.name ? job : passed));

type GitHub = {
  runs?: WorkflowRun[];
  /** The checkout's tags and their commits. */
  tags?: Record<string, string>;
  /** The message of the annotated tag; a lightweight tag when left out. */
  message?: string;
  tagCommit?: string;
  /** The object the tag's ref holds. */
  tagObject?: string;
  permission?: string;
  /** The accounts whose permission is not `permission`. */
  permissions?: Record<string, string>;
  /** Answers that replace GitHub's, by a part of the path asked for. */
  answers?: Record<string, RunResult>;
  pageSize?: number;
};

/** GitHub's API as the rules read it, each list cut into pages as `gh api --paginate --slurp` gives them. */
function github({ runs = [], tags = { [RC]: SHA }, message, tagCommit = SHA, tagObject = message === undefined ? tagCommit : TAG_OBJECT, permission = "admin", permissions = {}, answers = {}, pageSize = 100 }: GitHub) {
  const list = (key: string, all: readonly unknown[]): RunResult => {
    const pages: unknown[] = [];
    for (let at = 0; at === 0 || at < all.length; at += pageSize) pages.push({ total_count: all.length, [key]: all.slice(at, at + pageSize) });
    return ok(JSON.stringify(pages));
  };
  return stub([
    ...repo(tags, []),
    ({ program, args }) => {
      if (program !== "gh" || args[0] !== "api") return undefined;
      const asked = args.at(-1)!;
      for (const [part, answer] of Object.entries(answers)) if (asked.includes(part)) return answer;
      const at = asked.replace(`repos/${SOURCE_REPO}/`, "");
      if (at.startsWith("git/ref/tags/")) return ok(JSON.stringify({ object: { type: message === undefined ? "commit" : "tag", sha: tagObject } }));
      if (at === `git/tags/${tagObject}`) return ok(JSON.stringify({ message, object: { type: "commit", sha: tagCommit } }));
      const account = /^collaborators\/(.+)\/permission$/.exec(at)?.[1];
      if (account) return ok(JSON.stringify({ permission: permissions[account] ?? permission }));
      if (!args.includes("--paginate") || !args.includes("--slurp")) return undefined;
      if (at.startsWith("actions/workflows/release.yml/runs?")) return list("workflow_runs", runs.map(({ id, head_sha = SHA, head_branch = "dev", event = "workflow_dispatch" }) => ({ id, head_sha, head_branch, event })));
      const [, id, key] = /^actions\/runs\/(\d+)\/(jobs|artifacts)\?/.exec(at) ?? [];
      const found = runs.find((run) => String(run.id) === id);
      if (!found) return undefined;
      if (key === "artifacts") return list("artifacts", found.packages ?? PACKAGES);
      return list("jobs", at.includes("filter=all") ? [...found.jobs, ...(found.earlierJobs ?? [])] : found.jobs);
    },
  ]);
}
/** An admin's push of an annotated tag, in its first attempt. */
const PUSH: TagPush = { object: TAG_OBJECT, actor: "octo-admin", triggeringActor: "octo-admin" };
const inherit = (state: GitHub, tag = RC, push: Partial<TagPush> = {}) => inheritChecks(tag, SHA, { ...PUSH, ...push }, github(state).run);

describe("inherit: an rc's tag", () => {
  test("takes the packages of the run by hand that passed on its commit", () => {
    expect(inherit({ runs: [{ id: 7, jobs: PASSED }] })).toMatchObject({ ok: true, packagesRun: 7, bypass: null });
  });

  test("an annotated tag without a bypass line is no different", () => {
    expect(inherit({ runs: [{ id: 7, jobs: PASSED }], message: "the first rc" })).toMatchObject({ ok: true, packagesRun: 7, bypass: null });
    expect(inherit({ message: "no Bypass-checks: here" }).ok).toBe(false);
  });

  test("is refused without a run by hand on its commit, saying how to run the checks", () => {
    for (const runs of [[], [{ id: 7, jobs: PASSED, head_sha: OTHER }], [{ id: 7, jobs: PASSED, event: "push" }]]) {
      const verdict = inherit({ runs });
      expect(verdict.ok).toBe(false);
      expect(verdict.message).toContain(SHA);
      expect(verdict.message).toContain(`gh workflow run release.yml --ref ${RC}`);
    }
  });

  for (const name of RELEASE_CHECKS) {
    test(`is refused when ${name} failed, was cancelled or skipped, still runs or waits, or is missing`, () => {
      const endings: Job[][] = [...["failure", "cancelled", "skipped", "timed_out"].map((conclusion) => withJob(done(name, conclusion))), ...["in_progress", "queued"].map((status) => withJob({ name, status, conclusion: null })), PASSED.filter((job) => job.name !== name)];
      for (const jobs of endings) {
        const verdict = inherit({ runs: [{ id: 7, jobs }] });
        expect(verdict.ok).toBe(false);
        expect(verdict.message).toContain(name);
      }
    });
  }

  test("is refused when a job the rules do not know failed", () => {
    expect(inherit({ runs: [{ id: 7, jobs: [...PASSED, done("new-check", "failure")] }] }).ok).toBe(false);
  });

  test("passes whatever native-macos did, but not without that job", () => {
    const others = PASSED.filter((job) => !job.name.startsWith("native-macos"));
    for (const macos of [done("native-macos / macos-latest", "failure"), done("native-macos", "cancelled"), { name: "native-macos / macos-latest", status: "queued", conclusion: null }]) {
      expect(inherit({ runs: [{ id: 7, jobs: [...others, macos] }] })).toMatchObject({ ok: true, packagesRun: 7 });
    }
    expect(inherit({ runs: [{ id: 7, jobs: others }] }).ok).toBe(false);
  });

  test("takes the newest passed run of several, past a newer one that failed", () => {
    const failed = withJob(done("test", "failure"));
    expect(inherit({ runs: [{ id: 7, jobs: PASSED }, { id: 9, jobs: PASSED }, { id: 8, jobs: PASSED }, { id: 10, jobs: failed }] })).toMatchObject({ ok: true, packagesRun: 9 });
  });

  test("reads every page: of the runs, of a run's jobs and of its packages", () => {
    const runs = [{ id: 10, jobs: [...PASSED, done("late", "failure")] }, { id: 7, jobs: PASSED }];
    expect(inherit({ runs, pageSize: 1 })).toMatchObject({ ok: true, packagesRun: 7 });
  });

  test("is built anew when a package of the passed run expired or is gone", () => {
    for (const packages of [PACKAGES.map((p, at) => ({ ...p, expired: at === 0 })), PACKAGES.slice(1), []]) {
      expect(inherit({ runs: [{ id: 7, jobs: PASSED, packages }] })).toMatchObject({ ok: true, packagesRun: null, bypass: null });
    }
  });

  test("is refused when any answer of GitHub fails or cannot be read", () => {
    const runs = [{ id: 7, jobs: PASSED }];
    const short = ok(JSON.stringify([{ total_count: 2, workflow_runs: [], jobs: [], artifacts: [] }]));
    for (const part of ["git/ref/tags/", "/runs?", "/jobs?", "/artifacts?"]) {
      for (const answer of [fail("HTTP 502"), ok(""), ok("<html>"), ok("null"), ok("{}"), ok("[]"), ok("[{}]"), short]) {
        expect({ part, answer, ok: inherit({ runs, answers: { [part]: answer } }).ok }).toEqual({ part, answer, ok: false });
      }
    }
    expect(inherit({ runs, answers: { "/jobs?": fail("HTTP 502") } }).message).toContain("HTTP 502");
  });

  test("is refused when the tag moved to another commit since the push", () => {
    const runs = [{ id: 7, jobs: PASSED }];
    expect(inherit({ runs, tagCommit: OTHER }).ok).toBe(false);
    expect(inherit({ tagCommit: OTHER, message: "Bypass-checks: urgent" }).ok).toBe(false);
  });
});

describe("inherit: the bypass", () => {
  const message = "v1.2.0-rc.1\n\nBypass-checks: GitHub has no Windows machine\n";

  test("an admin's reason lets an rc's tag through without a passed run, and names who and why", () => {
    const verdict = inherit({ message });
    expect(verdict).toMatchObject({ ok: true, packagesRun: null, bypass: "Release checks bypassed by octo-admin: GitHub has no Windows machine" });
  });

  test("asks GitHub about the account that pushed the tag", () => {
    const { run, calls } = github({ message });
    inheritChecks(RC, SHA, PUSH, run);
    expect(calls.map((call) => call.args.at(-1))).toContain(`repos/${SOURCE_REPO}/collaborators/octo-admin/permission`);
  });

  test("anyone else's is refused, even with a passed run", () => {
    for (const permission of ["maintain", "write", "read", "none", "Admin "]) {
      const verdict = inherit({ message, permission, runs: [{ id: 7, jobs: PASSED }] });
      expect(verdict.ok).toBe(false);
      expect(verdict.message).toContain("octo-admin");
    }
    expect(inherit({ message }, RC, { actor: "" }).ok).toBe(false);
  });

  test("an admin's refused tag, replaced on its commit by a writer's that asks for a bypass, is refused when the admin's run is re-run", () => {
    const pushedByAdmin = { object: TAG_OBJECT, actor: "octo-admin" };
    expect(inherit({ message: "v1.2.0-rc.1" }, RC, pushedByAdmin).ok).toBe(false);
    const replaced = { message, tagObject: "d".repeat(40), permissions: { "octo-writer": "write" } };
    expect(inherit(replaced, RC, { object: replaced.tagObject, actor: "octo-writer", triggeringActor: "octo-writer" }).ok).toBe(false);
    for (const triggeringActor of ["octo-writer", "octo-admin"]) {
      const verdict = inherit(replaced, RC, { ...pushedByAdmin, triggeringActor });
      expect(verdict.ok).toBe(false);
      expect(verdict.message).toContain("push it again");
      expect(verdict.message).toContain("new rc number");
    }
  });

  test("a lightweight tag replaced by an annotated one that asks for a bypass is refused, and inherits a passed run as it is", () => {
    const lightweight = { object: SHA };
    expect(inherit({ message }, RC, lightweight).ok).toBe(false);
    expect(inherit({}, RC, lightweight).ok).toBe(false);
    expect(inherit({ runs: [{ id: 7, jobs: PASSED }] }, RC, lightweight)).toMatchObject({ ok: true, packagesRun: 7, bypass: null });
  });

  test("is refused when nothing says which tag object was pushed, or who started the attempt", () => {
    for (const missing of [{ object: "" }, { object: " " }, { triggeringActor: "" }]) expect({ missing, ok: inherit({ message }, RC, missing).ok }).toEqual({ missing, ok: false });
    expect(inherit({ message }, RC, { object: "" }).message).toContain("push it again");
  });

  test("a re-run counts only when an admin started it, and still names the account that pushed", () => {
    const permissions = { "octo-writer": "write" };
    const byWriter = inherit({ message, permissions }, RC, { triggeringActor: "octo-writer" });
    expect(byWriter.ok).toBe(false);
    expect(byWriter.message).toContain("octo-writer");
    expect(inherit({ message, permissions }, RC, { actor: "octo-writer" }).ok).toBe(false);
    expect(inherit({ message, permissions }, RC, { triggeringActor: "other-admin" })).toMatchObject({ ok: true, bypass: "Release checks bypassed by octo-admin: GitHub has no Windows machine" });
  });

  test("is refused when GitHub does not say who is an admin", () => {
    for (const answer of [fail("HTTP 404"), ok(""), ok("{}"), ok("null")]) expect(inherit({ message, answers: { "collaborators/": answer } }).ok).toBe(false);
  });

  test("an empty reason is refused, even an admin's", () => {
    for (const empty of ["Bypass-checks:", "rc\n\nBypass-checks:   \r\n", "Bypass-checks:\nnot the reason"]) {
      const verdict = inherit({ message: empty });
      expect(verdict.ok).toBe(false);
      expect(verdict.message).toContain("reason");
    }
  });

  test("a stable tag takes none: its message is not read, and check-stable still wants an rc", () => {
    const { run, calls } = github({ message });
    expect(inheritChecks("v1.2.0", SHA, PUSH, run).ok).toBe(false);
    expect(calls.some((call) => call.args.at(-1)!.includes("/git/"))).toBe(false);
    expect(checkStable("v1.2.0", SHA, stub([...repo({}, [])]).run).ok).toBe(false);
  });
});

describe("inherit: a stable tag", () => {
  test("takes the packages of the passed run, and builds only when there are none left", () => {
    expect(inherit({ runs: [{ id: 7, jobs: PASSED }] }, "v1.2.0")).toMatchObject({ ok: true, packagesRun: 7, bypass: null });
    expect(inherit({ runs: [{ id: 7, jobs: PASSED, packages: [] }] }, "v1.2.0")).toMatchObject({ ok: true, packagesRun: null });
  });

  /** The run a push of the rc's tag started: no check ran in it, as the tag inherits them. */
  const rcRun = (publish: Job[] = [done("publish")], more: Partial<WorkflowRun> = {}): WorkflowRun => ({ id: 20, event: "push", head_branch: RC, jobs: [done("version"), done("test", "skipped"), ...publish, done("move-main", "skipped")], ...more });

  test("passes on the commit of an rc whose own run published, a bypassed one included, and is built anew", () => {
    expect(inherit({ runs: [rcRun()] }, "v1.2.0")).toMatchObject({ ok: true, packagesRun: null, bypass: null });
  });

  test("passes when a later attempt of the rc's run failed because the release was already there", () => {
    expect(inherit({ runs: [rcRun([done("publish", "failure")], { earlierJobs: [done("publish")] })] }, "v1.2.0").ok).toBe(true);
  });

  test("is refused on a moved rc tag or a prerelease made by hand, naming the rc tags there and how to go on", () => {
    const tags = { [RC]: SHA, "v1.2.0-rc.2": SHA, "v1.2.0-rc.3": OTHER, "v1.3.0-rc.1": SHA };
    expect(checkStable("v1.2.0", SHA, stub(repo(tags, [RC])).run).ok).toBe(true);
    for (const runs of [[], [rcRun([done("publish")], { head_sha: OTHER })]]) {
      const verdict = inherit({ runs, tags }, "v1.2.0");
      expect(verdict.ok).toBe(false);
      expect(verdict.message).toContain(`v1.2.0-rc.2, ${RC}`);
      expect(verdict.message).not.toContain("v1.2.0-rc.3");
      expect(verdict.message).not.toContain("v1.3.0-rc.1");
      expect(verdict.message).toContain("gh workflow run release.yml --ref v1.2.0");
    }
  });

  test("is refused when the rc's run did not publish", () => {
    const unpublished: Job[][] = [...["failure", "cancelled", "skipped"].map((conclusion) => [done("publish", conclusion)]), [{ name: "publish", status: "in_progress", conclusion: null }], [], [done("other / publish")]];
    for (const publish of unpublished) expect(inherit({ runs: [rcRun(publish)] }, "v1.2.0").ok).toBe(false);
  });

  test("takes only a run started by the push of an rc tag of its own version", () => {
    for (const more of [{ event: "workflow_dispatch" }, ...["v1.3.0-rc.1", "v1.2.0", "dev", "v1.2.0-dev.3"].map((head_branch) => ({ head_branch }))]) {
      expect({ more, ok: inherit({ runs: [rcRun([done("publish")], more)] }, "v1.2.0").ok }).toEqual({ more, ok: false });
    }
  });

  test("finds the rc's run and its publish job on a later page, past an rc that did not publish", () => {
    const runs = [rcRun([done("publish", "failure")], { id: 30, head_branch: "v1.2.0-rc.2" }), rcRun()];
    expect(inherit({ runs, pageSize: 1 }, "v1.2.0").ok).toBe(true);
  });

  test("is refused when any answer of GitHub or git fails or cannot be read", () => {
    const short = ok(JSON.stringify([{ total_count: 9, workflow_runs: [], jobs: [] }]));
    for (const part of ["event=workflow_dispatch", "event=push", "/jobs?"]) {
      for (const answer of [fail("HTTP 502"), ok(""), ok("<html>"), ok("null"), ok("[]"), ok("[{}]"), short]) {
        expect({ part, answer, ok: inherit({ runs: [rcRun()], answers: { [part]: answer } }, "v1.2.0").ok }).toEqual({ part, answer, ok: false });
      }
    }
    expect(inherit({ runs: [rcRun()], answers: { "event=push": fail("HTTP 502") } }, "v1.2.0").message).toContain("HTTP 502");
    const { run } = github({});
    const withoutGit: Runner = (program, args) => (program === "git" ? fail("not a git repository") : run(program, args));
    expect(inheritChecks("v1.2.0", SHA, PUSH, withoutGit)).toMatchObject({ ok: false, message: expect.stringContaining("not a git repository") });
  });

  test("any other tag is refused", () => {
    expect(inherit({ runs: [{ id: 7, jobs: PASSED }] }, "v1.2").ok).toBe(false);
  });
});

describe("the inherit command", () => {
  let folder = "";
  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "release-rules-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  function command(state: GitHub, env: NodeJS.ProcessEnv = {}, tag = RC, actedOn: readonly string[] = []): { code: number; out: string; error: string } {
    const { log, error } = console;
    const out: string[] = [];
    const errors: string[] = [];
    console.log = (line: string) => out.push(line);
    console.error = (line: string) => errors.push(line);
    try {
      const code = main(["inherit", tag, SHA, ...actedOn], github(state).run, { PUSHED_OBJECT: TAG_OBJECT, GITHUB_ACTOR: "octo-admin", TRIGGERING_ACTOR: "octo-admin", GITHUB_STEP_SUMMARY: path.join(folder, "summary.md"), ...env });
      return { code, out: out.join("\n"), error: errors.join("\n") };
    } finally {
      Object.assign(console, { log, error });
    }
  }

  test("prints the outputs alone, and nothing on a refusal", () => {
    expect(command({ runs: [{ id: 7, jobs: PASSED }] })).toMatchObject({ code: 0, out: "packages-run=7\nbypass=" });
    const refused = command({});
    expect(refused).toMatchObject({ code: 1, out: "" });
    expect(refused.error).toContain("is refused");
  });

  test("refuses a bypass when the environment lacks a value or holds another tag object", () => {
    for (const env of [{ PUSHED_OBJECT: undefined }, { PUSHED_OBJECT: OTHER }, { GITHUB_ACTOR: undefined }, { TRIGGERING_ACTOR: undefined }]) {
      expect(command({ message: "Bypass-checks: urgent" }, env)).toMatchObject({ code: 1, out: "" });
    }
  });

  test("writes a bypass to the run's summary", () => {
    const line = "Release checks bypassed by octo-admin: urgent";
    expect(command({ message: "Bypass-checks: urgent" })).toMatchObject({ code: 0, out: `packages-run=\nbypass=${line}` });
    expect(readFileSync(path.join(folder, "summary.md"), "utf8")).toContain(line);
  });

  describe("asked again with the answer the release was made from", () => {
    const message = "Bypass-checks: urgent";
    const bypass = "Release checks bypassed by octo-admin: urgent";
    const again = (state: GitHub, packagesRun: string, bypassed = "", tag = RC, env: NodeJS.ProcessEnv = {}) => command(state, env, tag, [packagesRun, bypassed]);
    const passed = { id: 7, jobs: PASSED };
    const expired = { ...passed, packages: PACKAGES.map((p) => ({ ...p, expired: true })) };
    const publishedRcRun = { id: 20, event: "push", head_branch: RC, jobs: [done("publish")] };

    test("passes on the same answer, for an rc, a bypassed rc and a stable tag", () => {
      expect(again({ runs: [passed] }, "7").code).toBe(0);
      expect(again({ runs: [expired] }, "").code).toBe(0);
      expect(again({ message }, "", bypass).code).toBe(0);
      expect(again({ runs: [passed] }, "7", "", "v1.2.0").code).toBe(0);
      expect(again({ runs: [publishedRcRun] }, "", "", "v1.2.0").code).toBe(0);
    });

    test("passes when the packages expired after the download", () => {
      for (const tag of [RC, "v1.2.0"]) expect(again({ runs: [expired] }, "7", "", tag).code).toBe(0);
    });

    test("is refused when the tag is", () => {
      expect(again({ runs: [] }, "7").code).toBe(1);
      expect(again({ message }, "", bypass, RC, { TRIGGERING_ACTOR: "octo-writer" }).code).toBe(0);
      expect(again({ message, permissions: { "octo-writer": "write" } }, "", bypass, RC, { TRIGGERING_ACTOR: "octo-writer" }).code).toBe(1);
      expect(again({ message, tagObject: OTHER }, "", bypass).code).toBe(1);
    });

    test("is refused when the bypass is another, new or gone", () => {
      for (const [state, before] of [[{ message }, `${bypass} fix`], [{ message }, ""], [{ runs: [expired] }, bypass]] as const) {
        const verdict = again({ ...state, runs: "runs" in state ? [...state.runs] : [] }, "", before);
        expect(verdict).toMatchObject({ code: 1, out: "" });
        expect(verdict.error).toContain("bypass");
        expect(verdict.error).toContain("Re-run all jobs");
      }
    });

    test("is refused when the packages are another run's, or their run no longer passes", () => {
      const failed = { id: 7, jobs: withJob(done("test", "failure")) };
      for (const [runs, before] of [[[passed, { id: 9, jobs: PASSED }], "7"], [[passed], ""], [[failed, { ...expired, id: 6 }], "7"]] as const) {
        const verdict = again({ runs: [...runs] }, before);
        expect(verdict).toMatchObject({ code: 1, out: "" });
        expect(verdict.error).toContain("Re-run all jobs");
      }
      expect(again({ runs: [failed, publishedRcRun] }, "7", "", "v1.2.0").code).toBe(1);
    });

    test("needs both parts of the answer", () => {
      expect(command({ runs: [passed] }, {}, RC, ["7"]).code).toBe(2);
    });
  });
});

describe("move-main", () => {
  function gitRepo(ancestor: RunResult, push: RunResult = ok()) {
    return stub([
      ({ program, args }) => (program === "git" && args[0] === "fetch" ? ok() : undefined),
      ({ program, args }) => (program === "git" && args[0] === "merge-base" ? ancestor : undefined),
      ({ program, args }) => (program === "git" && args[0] === "push" ? push : undefined),
    ]);
  }

  test("fast-forwards main to the tag's commit", () => {
    const { run, calls } = gitRepo(ok());
    expect(moveMain(SHA, run)).toEqual({ ok: true, message: `main moved to ${SHA}` });
    expect(calls.map((c) => [c.program, ...c.args].join(" "))).toEqual([
      "git fetch origin main",
      `git merge-base --is-ancestor FETCH_HEAD ${SHA}`,
      `git push origin ${SHA}:refs/heads/main`,
    ]);
  });

  test("refuses, and pushes nothing, when main is not an ancestor of the commit", () => {
    const { run, calls } = gitRepo({ status: 1, stdout: "", stderr: "" });
    const verdict = moveMain(SHA, run);
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain(`main cannot fast-forward to ${SHA}`);
    expect(calls.some((c) => c.args[0] === "push")).toBe(false);
    expect(main(["move-main", SHA], run)).toBe(1);
  });

  test("fails with git's message when the push fails for another reason", () => {
    const { run } = gitRepo(ok(), fail("fatal: unable to access 'https://github.com/x/y/': Could not resolve host"));
    const verdict = moveMain(SHA, run);
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toBe(
      `pushing ${SHA} to main failed: fatal: unable to access 'https://github.com/x/y/': Could not resolve host`,
    );
  });

  test("says main is protected, that nothing was pushed and what to do, when GitHub refuses a protected main", () => {
    for (const stderr of [
      "remote: error: GH006: Protected branch update failed for refs/heads/main.\n ! [remote rejected] main (protected branch hook declined)",
      "protected branch hook declined",
      "remote: error: GH013: Repository rule violations found for refs/heads/main.",
    ]) {
      const { run } = gitRepo(ok(), fail(stderr));
      const verdict = moveMain(SHA, run);
      expect(verdict.ok).toBe(false);
      expect(verdict.message).toContain("main is protected");
      expect(verdict.message).toContain("workflow's token cannot push to a protected main");
      expect(verdict.message).toContain("Nothing was pushed and the release stays published");
      expect(verdict.message).toContain("settle main by hand");
      expect(verdict.message).not.toContain(stderr);
      expect(main(["move-main", SHA], run)).toBe(1);
    }
  });

  test("gives the moved-main message when main moved between the fetch and the push", () => {
    const moved = moveMain(SHA, gitRepo({ status: 1, stdout: "", stderr: "" }).run);
    for (const stderr of [
      " ! [rejected]        aaaa -> main (non-fast-forward)",
      " ! [rejected]        aaaa -> main (fetch first)\nerror: failed to push some refs",
    ]) {
      const verdict = moveMain(SHA, gitRepo(ok(), fail(stderr)).run);
      expect(verdict).toEqual({ ok: false, message: moved.message });
      expect(verdict.message).toContain("Nothing was pushed and the release stays published");
    }
  });
});

describe("tagChannel", () => {
  test("a tag vX.Y.Z-rc.N is the rc channel", () => {
    expect(tagChannel("v1.2.0-rc.3")).toEqual({ ok: true, version: "1.2.0-rc.3", channel: "rc" });
  });

  test("a tag vX.Y.Z is the stable channel", () => {
    expect(tagChannel("v1.2.0")).toEqual({ ok: true, version: "1.2.0", channel: "stable" });
    expect(tagChannel("v0.10.12")).toEqual({ ok: true, version: "0.10.12", channel: "stable" });
  });

  test("a dev prerelease's tag is refused, so it releases nothing and is no previous tag of an rc or stable release", () => {
    for (const tag of ["v0.1.0-dev.8.gh44", "v0.1.0-dev.8", "v0.1.0-rc.2.dev.60.gh217", "v0.1.0-rc.2.dev.60"]) {
      expect(parseTag(tag)).toBeNull();
      expect(tagChannel(tag)).toEqual({ ok: false, message: expect.stringContaining("is neither vX.Y.Z nor vX.Y.Z-rc.N") });
    }
    expect(previousTag("v0.2.0", ["v0.1.0", "v0.1.1-dev.3.gh9", "v0.2.0-dev.12"])).toBe("v0.1.0");
    expect(previousTag("v0.2.0-rc.2", ["v0.2.0-rc.1", "v0.2.0-dev.12.gh40", "v0.2.0-rc.1.dev.13.gh41"])).toBe("v0.2.0-rc.1");
  });

  test("any other tag is refused, naming the two shapes", () => {
    for (const tag of ["v1.2", "1.2.0", "v1.2.0-beta.1", "v1.2.0-rc", "v1.2.0-rc.1.1", "v01.2.0", "v1.2.0-rc.01", "dev", "v1.2.0x"]) {
      expect(tagChannel(tag)).toEqual({ ok: false, message: expect.stringContaining("is neither vX.Y.Z nor vX.Y.Z-rc.N") });
    }
  });

  test("parseTag reads the numbers of a tag", () => {
    expect(parseTag("v1.10.0-rc.2")).toEqual({ tag: "v1.10.0-rc.2", core: [1, 10, 0], rc: 2 });
    expect(parseTag("v2.0.0")).toEqual({ tag: "v2.0.0", core: [2, 0, 0], rc: null });
  });

  test("the channel command prints the outputs a workflow step reads, the version and the channel only, and exits 1 on any other tag", () => {
    const logged: string[] = [];
    const original = console.log;
    console.log = (line: string) => logged.push(line);
    try {
      expect(main(["channel", "v1.2.0-rc.1"], stub([]).run)).toBe(0);
    } finally {
      console.log = original;
    }
    expect(logged.join("\n")).toBe("version=1.2.0-rc.1\nchannel=rc");
    const originalError = console.error;
    console.error = () => {};
    try {
      expect(main(["channel", "release-1"], stub([]).run)).toBe(1);
      expect(main(["channel"], stub([]).run)).toBe(2);
    } finally {
      console.error = originalError;
    }
  });
});
