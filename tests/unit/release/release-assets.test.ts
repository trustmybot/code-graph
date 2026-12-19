import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assetNames, checkAssets, CHECKSUMS_FILE, main, platformTarballUrl, pointAtRelease, tarballName } from "../../../scripts/release-assets.ts";
import { setVersion } from "../../../scripts/set-version.ts";
import { PLATFORM_TARGETS } from "../../../src/native/platform.ts";
import { REPO_ROOT } from "../../lib/paths.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine.
setDefaultTimeout(30_000);

type Manifest = { name: string; version: string; optionalDependencies: Record<string, string> };

const DOWNLOAD = "https://github.com/trustmybot/code-graph/releases/download";

describe("platformTarballUrl", () => {
  test("is the platform tarball in the release tagged v<version>, for a dev, an rc and a stable version", () => {
    expect(platformTarballUrl("darwin-arm64", "0.1.0-dev.8.gh44")).toBe(`${DOWNLOAD}/v0.1.0-dev.8.gh44/trustmybot-code-graph-darwin-arm64-0.1.0-dev.8.gh44.tgz`);
    expect(platformTarballUrl("linux-x64-musl", "0.2.0-rc.1")).toBe(`${DOWNLOAD}/v0.2.0-rc.1/trustmybot-code-graph-linux-x64-musl-0.2.0-rc.1.tgz`);
    expect(platformTarballUrl("win32-x64-msvc", "1.0.0")).toBe(`${DOWNLOAD}/v1.0.0/trustmybot-code-graph-win32-x64-msvc-1.0.0.tgz`);
  });

  test("refuses a version that is not SemVer and a target with no platform package", () => {
    expect(() => platformTarballUrl("darwin-arm64", "v1.0.0")).toThrow(/version must be SemVer/);
    expect(() => platformTarballUrl("darwin-arm64", "")).toThrow(/version must be SemVer/);
    expect(() => platformTarballUrl("freebsd-x64", "1.0.0")).toThrow("no platform package named freebsd-x64");
  });
});

describe("assetNames", () => {
  test("are the six platform tarballs, the main tarball and SHA256SUMS, named as npm pack names them", () => {
    expect(tarballName("@trustmybot/code-graph", "1.0.0")).toBe("trustmybot-code-graph-1.0.0.tgz");
    expect(assetNames("0.2.0-rc.1")).toEqual([
      ...PLATFORM_TARGETS.map((t) => `trustmybot-code-graph-${t.target}-0.2.0-rc.1.tgz`),
      "trustmybot-code-graph-0.2.0-rc.1.tgz",
      "SHA256SUMS",
    ]);
    expect(CHECKSUMS_FILE).toBe("SHA256SUMS");
  });

  test("each platform tarball's name is the last part of its release URL", () => {
    for (const { target } of PLATFORM_TARGETS) expect(assetNames("1.0.0")).toContain(path.basename(platformTarballUrl(target, "1.0.0")));
  });
});

describe("pointAtRelease", () => {
  let root: string;
  const read = (): Manifest => JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as Manifest;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "code-graph-release-assets-"));
    cpSync(path.join(REPO_ROOT, "package.json"), path.join(root, "package.json"));
    for (const { target } of PLATFORM_TARGETS) {
      mkdirSync(path.join(root, "npm", target), { recursive: true });
      cpSync(path.join(REPO_ROOT, "npm", target, "package.json"), path.join(root, "npm", target, "package.json"));
    }
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  for (const version of ["0.1.0-dev.8.gh44", "0.2.0-rc.1", "0.2.0"]) {
    test(`after set-version ${version}, the optional dependencies are the six release URLs of ${version} and every other field is kept`, () => {
      setVersion(version, root);
      const before = read();
      pointAtRelease(version, root);
      const after = read();
      expect(after.optionalDependencies).toEqual(Object.fromEntries(PLATFORM_TARGETS.map((t) => [`@trustmybot/code-graph-${t.target}`, platformTarballUrl(t.target, version)])));
      expect({ ...after, optionalDependencies: before.optionalDependencies }).toEqual(before);
      expect(readFileSync(path.join(root, "package.json"), "utf8").endsWith("}\n")).toBe(true);
    });
  }

  test("refuses, writing nothing, a version other than the package's own: set-version runs first", () => {
    const before = readFileSync(path.join(root, "package.json"), "utf8");
    expect(() => pointAtRelease("9.9.9", root)).toThrow(`package.json is at ${read().version}, not 9.9.9: run bun scripts/set-version.ts 9.9.9 first`);
    expect(readFileSync(path.join(root, "package.json"), "utf8")).toBe(before);
  });

  test("refuses, writing nothing, when an optional dependency on a platform package is missing", () => {
    const manifest = read();
    delete manifest.optionalDependencies["@trustmybot/code-graph-darwin-x64"];
    writeFileSync(path.join(root, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const before = readFileSync(path.join(root, "package.json"), "utf8");
    expect(() => pointAtRelease(manifest.version, root)).toThrow("package.json's optionalDependencies must name @trustmybot/code-graph-darwin-x64");
    expect(readFileSync(path.join(root, "package.json"), "utf8")).toBe(before);
  });

  test("the point command exits 0 on success and 1 on a refusal", () => {
    const quiet = (fn: () => void): void => {
      const [log, error] = [console.log, console.error];
      console.log = console.error = () => {};
      try {
        fn();
      } finally {
        [console.log, console.error] = [log, error];
      }
    };
    quiet(() => {
      expect(main(["point", read().version], root)).toBe(0);
      expect(main(["point", "9.9.9"], root)).toBe(1);
      expect(main(["point"], root)).toBe(2);
    });
  });

  test("the checked-in package.json keeps npm-style versions: only the release job points it at URLs", () => {
    const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as Manifest;
    for (const spec of Object.values(manifest.optionalDependencies)) expect(spec).toBe(manifest.version);
  });
});

describe("checkAssets", () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "code-graph-assets-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  test("passes a folder holding exactly the release's assets", () => {
    for (const name of assetNames("1.0.0")) writeFileSync(path.join(folder, name), "");
    expect(checkAssets("1.0.0", folder)).toEqual({ missing: [], extra: [] });
  });

  test("names each missing asset and each file that is not one", () => {
    for (const name of assetNames("1.0.0").filter((name) => name !== "SHA256SUMS" && !name.includes("darwin-x64"))) writeFileSync(path.join(folder, name), "");
    writeFileSync(path.join(folder, "trustmybot-code-graph-0.9.0.tgz"), "");
    expect(checkAssets("1.0.0", folder)).toEqual({ missing: ["trustmybot-code-graph-darwin-x64-1.0.0.tgz", "SHA256SUMS"], extra: ["trustmybot-code-graph-0.9.0.tgz"] });
    const error = console.error;
    console.error = () => {};
    try {
      expect(main(["check", "1.0.0", folder])).toBe(1);
    } finally {
      console.error = error;
    }
  });
});
