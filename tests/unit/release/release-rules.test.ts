import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  checkStable,
  fallbackNote,
  main,
  moveMain,
  previousTag,
  parseTag,
  releaseNotes,
  SOURCE_REPO,
  tagChannel,
  type RunResult,
  type Runner,
} from "../../../scripts/release-rules.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);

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

  test("the command prints the notes and exits zero even on the fallback", () => {
    const { run } = stub([...repo(tags, []), ({ program }) => (program === "gh" ? fail("down") : undefined)]);
    expect(main(["notes", "v1.2.0"], run, { GITHUB_SHA: SHA })).toBe(0);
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
    for (const tag of ["v0.1.0-dev.8.gh44", "v0.1.0-dev.8"]) {
      expect(parseTag(tag)).toBeNull();
      expect(tagChannel(tag)).toEqual({ ok: false, message: expect.stringContaining("is neither vX.Y.Z nor vX.Y.Z-rc.N") });
    }
    expect(previousTag("v0.2.0", ["v0.1.0", "v0.1.1-dev.3.gh9", "v0.2.0-dev.12"])).toBe("v0.1.0");
    expect(previousTag("v0.2.0-rc.2", ["v0.2.0-rc.1", "v0.2.0-dev.12.gh40"])).toBe("v0.2.0-rc.1");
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
