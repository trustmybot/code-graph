// Linguist's data (trustmybot/tmb#154): the vendored files are the pinned release's, and the build fails when they cannot be read.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Linguist, LINGUIST_RELEASE } from "../../../src/linguist/index.ts";
import { SRC } from "../../lib/paths.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const LINGUIST_DIR = path.join(SRC, "linguist");

describe("Linguist's data", () => {
  test("is a pinned MIT release, and each file is the one the release names", () => {
    expect(LINGUIST_RELEASE.repo).toBe("github-linguist/linguist");
    expect(LINGUIST_RELEASE.tag).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(LINGUIST_RELEASE.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(LINGUIST_RELEASE.licence).toBe("MIT");
    for (const [name, sha] of Object.entries(LINGUIST_RELEASE.files)) {
      expect(createHash("sha256").update(readFileSync(path.join(LINGUIST_DIR, "data", name))).digest("hex")).toBe(sha);
    }
  });

  test("a rule JavaScript cannot run as Ruby does gives no answer, and no later rule answers in its place", () => {
    const languages = "Alpha:\n  type: programming\n  extensions: [\".zq\"]\nBeta:\n  type: programming\n  extensions: [\".zq\"]\n";
    const heuristics = "disambiguations:\n- extensions: ['.zq']\n  rules:\n  - language: Alpha\n    pattern: '[[:alpha:]]+;'\n  - language: Beta\n";
    const table = new Linguist({ languages, heuristics, generic: "extensions: []\n" });
    expect(table.detect("x.zq", () => "abc;\n").languages).toEqual(["Alpha", "Beta"]);
  });

  test("a list that cannot be read stops code-graph with Linguist's file named", () => {
    expect(() => new Linguist({ languages: "Gauge: [", heuristics: "disambiguations: []\n", generic: "{}\n" })).toThrow(/languages\.yml/);
  });

  test("the build fails when a data file is missing", async () => {
    const copy = mkdtempSync(path.join(tmpdir(), "code-graph-linguist-build-"));
    try {
      cpSync(LINGUIST_DIR, copy, { recursive: true });
      rmSync(path.join(copy, "data", "languages.yml"));
      const built = await Bun.build({ entrypoints: [path.join(copy, "index.ts")], target: "bun", throw: false });
      expect(built.success).toBe(false);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});
