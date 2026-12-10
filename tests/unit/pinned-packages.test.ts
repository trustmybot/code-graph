// The test setup takes the TypeScript compiler and pyright from development dependencies instead of
// downloading them (tests/lib/pinned-tools.ts). That is the same copy only while bun.lock pins each
// dependency to the version and the sha512 code-graph's own pin carries, which `bun install` checks.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../lib/paths.ts";
import { PINNED_PACKAGES } from "../lib/pinned-tools.ts";

setDefaultTimeout(30_000);

/** bun.lock's entry for a dependency: the package it resolves to and its integrity. */
function lockEntry(dependency: string): { resolved: string; integrity: string } {
  const text = readFileSync(path.join(REPO_ROOT, "bun.lock"), "utf8");
  const match = new RegExp(`^ {4}"${dependency}": \\["([^"]+)",.*"(sha512-[^"]+)"\\],?$`, "m").exec(text);
  if (match === null) throw new Error(`bun.lock has no entry for ${dependency}`);
  return { resolved: match[1]!, integrity: match[2]! };
}

describe("the pinned tools the tests install", () => {
  for (const { copy, dependency } of PINNED_PACKAGES) {
    test(`${dependency} in bun.lock is ${copy.what} at code-graph's pin, with the pin's sha512`, () => {
      const release = copy.release!;
      const asset = release.everyMachine!;
      const entry = lockEntry(dependency);
      expect(entry.resolved).toBe(`${"library" in copy ? copy.library : copy.program}@${release.version}`);
      expect("sha512" in asset && `sha512-${asset.sha512}`).toBe(entry.integrity);
    });
  }
});
