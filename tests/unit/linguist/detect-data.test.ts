// Linguist's data (trustmybot/tmb#154): the vendored files are the pinned release's. The Rust build
// compiles them in (rust/linguist); the build failing on a missing file is tests/unit/native/build-native.test.ts.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SRC } from "../../lib/paths.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const DATA = path.join(SRC, "linguist", "data");

/** The release scripts/linguist.ts recorded when it copied the data files. */
const RELEASE = JSON.parse(readFileSync(path.join(DATA, "RELEASE.json"), "utf8")) as { repo: string; tag: string; commit: string; licence: string; files: Record<string, string> };

describe("Linguist's data", () => {
  test("is a pinned MIT release, and each file is the one the release names", () => {
    expect(RELEASE.repo).toBe("github-linguist/linguist");
    expect(RELEASE.tag).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(RELEASE.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(RELEASE.licence).toBe("MIT");
    for (const [name, sha] of Object.entries(RELEASE.files)) {
      expect(createHash("sha256").update(readFileSync(path.join(DATA, name))).digest("hex")).toBe(sha);
    }
  });
});
