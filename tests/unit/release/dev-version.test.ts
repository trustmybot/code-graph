import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../../lib/git.ts";
import { devVersion, formatDevVersion, highestStableTag, prNumberFromSubject } from "../../../scripts/dev-version.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

describe("highestStableTag", () => {
  test("compares by SemVer, not by string", () => {
    expect(highestStableTag(["v0.9.0", "v0.10.0", "v0.2.5"])).toBe("v0.10.0");
    expect(highestStableTag(["v1.0.0", "v0.99.99"])).toBe("v1.0.0");
  });

  test("ignores prerelease and other tags", () => {
    expect(highestStableTag(["v0.1.0", "v0.2.0-rc.1", "dev", "0.3.0"])).toBe("v0.1.0");
  });

  test("ignores the tags of dev prereleases, so a dev release never resets the count", () => {
    expect(highestStableTag(["v0.1.0", "v0.2.0-dev.8.gh44", "v0.2.0-dev.9"])).toBe("v0.1.0");
    expect(highestStableTag(["v0.1.0-dev.1"])).toBeUndefined();
  });

  test("returns undefined with no stable tag", () => {
    expect(highestStableTag(["v0.1.0-rc.1", "dev", ""])).toBeUndefined();
    expect(highestStableTag([])).toBeUndefined();
  });
});

describe("prNumberFromSubject", () => {
  test("reads a merge commit subject", () => {
    expect(prNumberFromSubject("Merge pull request #26 from trustmybot/feat/mvp-cold-start")).toBe(26);
  });

  test("reads a squash commit subject", () => {
    expect(prNumberFromSubject("⚡ feat(install): put code-graph on PATH (#28)")).toBe(28);
  });

  test("returns undefined with no PR number", () => {
    expect(prNumberFromSubject("⚡ feat(install): put code-graph on PATH with no manual step")).toBeUndefined();
    expect(prNumberFromSubject("fix #12 in the middle")).toBeUndefined();
  });
});

describe("formatDevVersion", () => {
  test("adds the PR when known", () => {
    expect(formatDevVersion("0.1.0", 17, 28)).toBe("0.1.0-dev.17.gh28");
  });

  test("omits the PR when unknown", () => {
    expect(formatDevVersion("0.1.0", 17)).toBe("0.1.0-dev.17");
  });

  test("names the candidate the build comes after", () => {
    expect(formatDevVersion("0.1.0", 60, 217, 2)).toBe("0.1.0-rc.2.dev.60.gh217");
    expect(formatDevVersion("0.1.0", 60, undefined, 2)).toBe("0.1.0-rc.2.dev.60");
  });
});

// SemVer 2.0.0's own pattern (semver.org): npm refuses a version that does not match it.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

describe("the dev version", () => {
  test("is valid SemVer, with or without the PR", () => {
    for (const version of [formatDevVersion("0.1.0", 0), formatDevVersion("0.1.0", 17, 28), formatDevVersion("1.10.3", 120, 4501), formatDevVersion("0.1.0", 60, 217, 2), formatDevVersion("0.1.0", 60, undefined, 0)]) {
      expect(version).toMatch(SEMVER);
    }
  });

  test("sorts below the stable release of the same version, and newer dev builds sort higher", () => {
    expect(Bun.semver.order(formatDevVersion("0.2.0", 5, 9), "0.2.0")).toBe(-1);
    expect(Bun.semver.order(formatDevVersion("0.2.0", 5, 9), formatDevVersion("0.2.0", 12))).toBe(-1);
  });
});

describe("in a repo", () => {
  let repo: string;
  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), "code-graph-dev-version-"));
    git(repo, "init", "-q", "-b", "dev");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  const commit = (subject: string): string => git(repo, "commit", "-q", "--allow-empty", "-m", subject);
  /** Commits, names the build and tags it, as a push to dev does. */
  function build(subject: string, base = "0.1.0"): string {
    commit(subject);
    const version = devVersion(repo, base);
    git(repo, "tag", `v${version}`);
    return version;
  }

  test("builds sort above each candidate in their history and below the next one and the stable release", () => {
    const order = [build("one (#1)")];
    for (const rc of [1, 2, 10]) {
      git(repo, "tag", `v0.1.0-rc.${rc}`);
      order.push(`0.1.0-rc.${rc}`, build(`after ${rc} (#${rc + 20})`), build("no number"));
    }
    order.push("0.1.0");
    expect(order).toEqual([
      "0.1.0-dev.1.gh1",
      "0.1.0-rc.1", "0.1.0-rc.1.dev.2.gh21", "0.1.0-rc.1.dev.3",
      "0.1.0-rc.2", "0.1.0-rc.2.dev.4.gh22", "0.1.0-rc.2.dev.5",
      "0.1.0-rc.10", "0.1.0-rc.10.dev.6.gh30", "0.1.0-rc.10.dev.7",
      "0.1.0",
    ]);
    for (let i = 1; i < order.length; i++) expect(Bun.semver.order(order[i - 1]!, order[i]!), `${order[i - 1]} < ${order[i]}`).toBe(-1);
  });

  test("with no candidate, or only one of an earlier version, the name has none", () => {
    commit("one");
    expect(devVersion(repo, "0.2.0")).toBe("0.2.0-dev.1");
    git(repo, "tag", "v0.1.0-rc.3");
    commit("two (#2)");
    expect(devVersion(repo, "0.2.0")).toBe("0.2.0-dev.2.gh2");
  });

  test("a tag outside HEAD's history does not count", () => {
    commit("one");
    git(repo, "checkout", "-q", "-b", "side");
    commit("side");
    for (const tag of ["v0.1.0-rc.5", "v0.1.0", "v3.0.0"]) git(repo, "tag", tag);
    git(repo, "checkout", "-q", "dev");
    commit("two");
    expect(devVersion(repo, "0.1.0")).toBe("0.1.0-dev.2");
  });

  test.each(["v0.1.0", "v0.1.1", "v1.0.0", "v0.2.0-rc.1"])("fails after %s, which no build of 0.1.0 sorts above", (tag) => {
    commit("one");
    git(repo, "tag", "v0.1.0-rc.1");
    git(repo, "tag", tag);
    commit("two");
    expect(() => devVersion(repo, "0.1.0")).toThrow(`package.json is at 0.1.0 but ${tag} is already released: move package.json to the next version`);
  });

  test("after a stable release, the next version counts from it", () => {
    commit("one");
    git(repo, "tag", "-a", "v0.1.0", "-m", "v0.1.0");
    commit("two");
    expect(devVersion(repo, "0.2.0")).toBe("0.2.0-dev.1");
  });

  test("the count keeps growing when a stable tag is set on an earlier commit between two builds", () => {
    for (const subject of ["one", "two", "three"]) commit(subject);
    git(repo, "tag", "v0.2.0-rc.1");
    expect(build("four", "0.2.0")).toBe("0.2.0-rc.1.dev.4");
    git(repo, "tag", "v0.1.0", "HEAD~2");
    expect(build("five", "0.2.0")).toBe("0.2.0-rc.1.dev.5");
    expect(build("six", "0.2.0")).toBe("0.2.0-rc.1.dev.6");
    // A second run on one commit names the same version, whose release already exists.
    expect(devVersion(repo, "0.2.0")).toBe("0.2.0-rc.1.dev.6");
  });
});
