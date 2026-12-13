import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REPO_ROOT } from "../../lib/paths.ts";
import { FIXTURE_FILE, LOOKUP_NAME, lookupProblem, smokePackage } from "../../../scripts/smoke-package.ts";
import { PLATFORM_TARGETS, platformTarget } from "../../../src/native/platform.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

const hit = (name: string, file: string) => ({ kind: "symbol", name, qualifiedName: name, symbolKind: "function", path: file, line: 5, signature: "", doc: "" });

describe("lookupProblem", () => {
  test("accepts an answer that finds the fixture's symbol in its file", () => {
    expect(lookupProblem([hit("total", FIXTURE_FILE), hit(LOOKUP_NAME, FIXTURE_FILE)])).toBeNull();
  });

  test("names the miss when the answer is empty, finds another symbol, or finds it in another file", () => {
    expect(lookupProblem([])).toContain(`did not find it in ${FIXTURE_FILE}`);
    expect(lookupProblem([hit("total", FIXTURE_FILE)])).toContain("did not find it");
    expect(lookupProblem([hit(LOOKUP_NAME, "src/other.ts")])).toContain("did not find it");
  });

  test("names an answer that is not a list of hits", () => {
    expect(lookupProblem({ error: "no graph" })).toContain("not a list of hits");
    expect(lookupProblem(null)).toContain("not a list of hits");
  });
});

describe("smokePackage", () => {
  test("refuses a package folder that lacks its addon, binary or script, naming the build to run", () => {
    const target = PLATFORM_TARGETS[0]!;
    const folder = mkdtempSync(path.join(tmpdir(), "code-graph-smoke-test-"));
    try {
      expect(() => smokePackage(target, folder)).toThrow(`run \`bun scripts/build-package.ts ${target.target}\` first`);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("bun scripts/smoke-package.ts", () => {
  const script = path.join(REPO_ROOT, "scripts", "smoke-package.ts");
  const run = (...args: string[]) => Bun.spawnSync(["bun", script, ...args], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });

  test("refuses another machine's target: its addon and binary cannot run here", () => {
    const other = PLATFORM_TARGETS.find((t) => t.target !== platformTarget()?.target)!;
    const done = run(other.target);
    expect(done.exitCode).toBe(1);
    expect(done.stderr.toString()).toContain(`npm/${other.target} runs only on its own machine`);
  });

  test("refuses a target that does not exist, listing the six", () => {
    const done = run("plan9-mips");
    expect(done.exitCode).toBe(1);
    expect(done.stderr.toString()).toContain("no platform package named plan9-mips");
  });
});
