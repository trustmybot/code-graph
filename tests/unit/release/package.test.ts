import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import pkg from "../../../package.json" with { type: "json" };
import { REPO_ROOT } from "../../lib/paths.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

describe("package.json for npm", () => {
  test("names the public package and where its code, page and issues are", () => {
    expect(pkg.name).toBe("@trustmybot/code-graph");
    expect(pkg.publishConfig).toEqual({ access: "public" });
    expect(pkg.repository).toEqual({ type: "git", url: "git+https://github.com/trustmybot/code-graph.git" });
    expect(pkg.homepage).toBe("https://github.com/trustmybot/code-graph#readme");
    expect(pkg.bugs).toEqual({ url: "https://github.com/trustmybot/code-graph/issues" });
  });

  test("ships the source, the docs, the license and the readme, and no tests or scripts", () => {
    expect(pkg.files).toEqual(["src", "docs", "LICENSE.md", "README.md"]);
    for (const entry of pkg.files) expect(existsSync(path.join(REPO_ROOT, entry))).toBe(true);
  });

  test("the bin and the entry point are inside the shipped files", () => {
    for (const target of [pkg.bin["code-graph"], pkg.exports["."]]) {
      const relative = path.normalize(target);
      expect(pkg.files.some((entry) => relative === entry || relative.startsWith(`${entry}/`))).toBe(true);
      expect(existsSync(path.join(REPO_ROOT, relative))).toBe(true);
    }
  });

  test("no bin path starts with ./, which npm 11 drops from the published package", () => {
    // npm 11 removes such a bin at publish ("script name ... was invalid and removed"), leaving no code-graph command.
    const bins: Record<string, string> = pkg.bin;
    expect(Object.keys(bins).length).toBeGreaterThan(0);
    for (const [name, target] of Object.entries(bins)) expect({ name, target, startsWithDotSlash: target.startsWith("./") }).toEqual({ name, target, startsWithDotSlash: false });
  });
});
