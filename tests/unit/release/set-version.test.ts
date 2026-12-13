import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setVersion } from "../../../scripts/set-version.ts";
import { PLATFORM_TARGETS } from "../../../src/native/platform.ts";
import { REPO_ROOT } from "../../lib/paths.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

type Manifest = { name: string; version: string; optionalDependencies: Record<string, string> };

describe("setVersion", () => {
  let root: string;
  const read = (file: string): Manifest => JSON.parse(readFileSync(path.join(root, file), "utf8")) as Manifest;
  const raw = (): string[] => ["package.json", ...PLATFORM_TARGETS.map((t) => `npm/${t.target}/package.json`)].map((file) => readFileSync(path.join(root, file), "utf8"));

  // A copy of this repo's manifests: the main package and the six platform packages.
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "code-graph-set-version-"));
    cpSync(path.join(REPO_ROOT, "package.json"), path.join(root, "package.json"));
    for (const { target } of PLATFORM_TARGETS) {
      mkdirSync(path.join(root, "npm", target), { recursive: true });
      cpSync(path.join(REPO_ROOT, "npm", target, "package.json"), path.join(root, "npm", target, "package.json"));
    }
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("sets the main package, every platform package and every optional dependency on one to the same version", () => {
    const written = setVersion("1.2.3-dev.45.gh67", root);
    expect(written.length).toBe(1 + PLATFORM_TARGETS.length);
    const main = read("package.json");
    expect(main.version).toBe("1.2.3-dev.45.gh67");
    for (const { target } of PLATFORM_TARGETS) {
      const name = `@trustmybot/code-graph-${target}`;
      expect(read(`npm/${target}/package.json`)).toMatchObject({ name, version: "1.2.3-dev.45.gh67" });
      expect(main.optionalDependencies[name]).toBe("1.2.3-dev.45.gh67");
    }
    expect(Object.keys(main.optionalDependencies).length).toBe(PLATFORM_TARGETS.length);
  });

  test("keeps every other field and writes as npm does, two-space indent and a final newline", () => {
    const before = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as Manifest;
    setVersion("2.0.0", root);
    const text = readFileSync(path.join(root, "package.json"), "utf8");
    expect(text).toBe(`${JSON.stringify({ ...before, version: "2.0.0", optionalDependencies: Object.fromEntries(Object.keys(before.optionalDependencies).map((name) => [name, "2.0.0"])) }, null, 2)}\n`);
  });

  test("setting the version the files hold changes nothing", () => {
    const before = raw();
    setVersion(read("package.json").version, root);
    expect(raw()).toEqual(before);
  });

  for (const bad of ["", "v1.2.3", "1.2", "1.2.3-", "01.2.3", "latest"]) {
    test(`refuses ${JSON.stringify(bad)}, which is not SemVer, and writes nothing`, () => {
      const before = raw();
      expect(() => setVersion(bad, root)).toThrow(/version must be SemVer/);
      expect(raw()).toEqual(before);
    });
  }

  test("refuses, writing nothing, when the main package names no optional dependency on a platform package", () => {
    const main = read("package.json");
    delete main.optionalDependencies["@trustmybot/code-graph-linux-x64-musl"];
    writeFileSync(path.join(root, "package.json"), `${JSON.stringify(main, null, 2)}\n`);
    const before = raw();
    expect(() => setVersion("1.0.0", root)).toThrow("package.json's optionalDependencies must name @trustmybot/code-graph-linux-x64-musl");
    expect(raw()).toEqual(before);
  });

  test("refuses when a platform package's folder holds another package", () => {
    const file = path.join(root, "npm", "darwin-x64", "package.json");
    writeFileSync(file, readFileSync(file, "utf8").replace("code-graph-darwin-x64", "code-graph-darwin-x86"));
    expect(() => setVersion("1.0.0", root)).toThrow("npm/darwin-x64/package.json names @trustmybot/code-graph-darwin-x86, not @trustmybot/code-graph-darwin-x64");
  });

  test("this repo's own manifests already agree on one version", () => {
    const main = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as Manifest;
    for (const { target } of PLATFORM_TARGETS) {
      const platform = JSON.parse(readFileSync(path.join(REPO_ROOT, "npm", target, "package.json"), "utf8")) as Manifest;
      expect(platform.version).toBe(main.version);
      expect(main.optionalDependencies[platform.name]).toBe(main.version);
    }
  });
});
