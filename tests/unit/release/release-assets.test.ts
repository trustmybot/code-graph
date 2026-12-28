import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  archiveFolder,
  archiveName,
  assetNames,
  checkAssets,
  CHECKSUMS_FILE,
  INSTALL_POWERSHELL_SCRIPT,
  INSTALL_SCRIPT,
  main,
  packArchives,
  platformTarballUrl,
  pointAtRelease,
  tarballName,
} from "../../../scripts/release-assets.ts";
import { platformFiles } from "../../../scripts/build-package.ts";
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

describe("archiveName", () => {
  test("is code-graph-<target>.tar.gz for darwin and linux and code-graph-<target>.zip for Windows, with no version", () => {
    expect(PLATFORM_TARGETS.map((t) => archiveName(t.target))).toEqual([
      "code-graph-darwin-arm64.tar.gz",
      "code-graph-darwin-x64.tar.gz",
      "code-graph-linux-x64-gnu.tar.gz",
      "code-graph-linux-arm64-gnu.tar.gz",
      "code-graph-linux-x64-musl.tar.gz",
      "code-graph-win32-x64-msvc.zip",
    ]);
    expect(archiveFolder("linux-x64-gnu")).toBe("code-graph-linux-x64-gnu");
  });

  test("refuses a target with no platform package", () => {
    expect(() => archiveName("freebsd-x64")).toThrow("no platform package named freebsd-x64");
  });
});

describe("assetNames", () => {
  test("are the six platform tarballs, the main tarball, the six archives, install.sh, install.ps1 and SHA256SUMS", () => {
    expect(tarballName("@trustmybot/code-graph", "1.0.0")).toBe("trustmybot-code-graph-1.0.0.tgz");
    expect(assetNames("0.2.0-rc.1")).toEqual([
      ...PLATFORM_TARGETS.map((t) => `trustmybot-code-graph-${t.target}-0.2.0-rc.1.tgz`),
      "trustmybot-code-graph-0.2.0-rc.1.tgz",
      ...PLATFORM_TARGETS.map((t) => `code-graph-${t.target}${t.os === "win32" ? ".zip" : ".tar.gz"}`),
      "install.sh",
      "install.ps1",
      "SHA256SUMS",
    ]);
    expect(CHECKSUMS_FILE).toBe("SHA256SUMS");
    expect(INSTALL_SCRIPT).toBe("install.sh");
    expect(INSTALL_POWERSHELL_SCRIPT).toBe("install.ps1");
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
    expect(checkAssets("1.0.0", folder)).toEqual({
      missing: ["trustmybot-code-graph-darwin-x64-1.0.0.tgz", "code-graph-darwin-x64.tar.gz", "SHA256SUMS"],
      extra: ["trustmybot-code-graph-0.9.0.tgz"],
    });
    const error = console.error;
    console.error = () => {};
    try {
      expect(main(["check", "1.0.0", folder])).toBe(1);
    } finally {
      console.error = error;
    }
  });

  test("names install.sh when the folder lacks the installer", () => {
    for (const name of assetNames("1.0.0").filter((name) => name !== INSTALL_SCRIPT)) writeFileSync(path.join(folder, name), "");
    expect(checkAssets("1.0.0", folder)).toEqual({ missing: ["install.sh"], extra: [] });
  });

  test("names install.ps1 when the folder lacks the Windows installer", () => {
    for (const name of assetNames("1.0.0").filter((name) => name !== INSTALL_POWERSHELL_SCRIPT)) writeFileSync(path.join(folder, name), "");
    expect(checkAssets("1.0.0", folder)).toEqual({ missing: ["install.ps1"], extra: [] });
  });
});

describe("checkAssets on the archives", () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "code-graph-assets-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  test("names a missing archive and an archive that is not one", () => {
    for (const name of assetNames("1.0.0").filter((name) => name !== "code-graph-win32-x64-msvc.zip")) writeFileSync(path.join(folder, name), "");
    writeFileSync(path.join(folder, "code-graph-win32-x64-msvc.tar.gz"), "");
    expect(checkAssets("1.0.0", folder)).toEqual({ missing: ["code-graph-win32-x64-msvc.zip"], extra: ["code-graph-win32-x64-msvc.tar.gz"] });
  });
});

describe("packArchives", () => {
  let root: string;
  let assets: string;
  let unpacked: string;

  /** The wasm files a fixture package holds beside its script, one in a subfolder. */
  const WASM = ["tsc.wasm", path.join("wasm", "lib.wasm")];

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "code-graph-archive-root-"));
    assets = mkdtempSync(path.join(tmpdir(), "code-graph-archive-assets-"));
    unpacked = mkdtempSync(path.join(tmpdir(), "code-graph-archive-unpacked-"));
    for (const target of PLATFORM_TARGETS) {
      const dir = path.join(root, "npm", target.target);
      mkdirSync(path.join(dir, "wasm"), { recursive: true });
      const files = platformFiles(target);
      cpSync(path.join(REPO_ROOT, "npm", target.target, "package.json"), path.join(dir, "package.json"));
      for (const file of [files.addon, files.script, ...WASM]) writeFileSync(path.join(dir, file), file);
      writeFileSync(path.join(dir, files.binary), "#!/bin/sh\necho code-graph\n");
      chmodSync(path.join(dir, files.binary), 0o755);
    }
    cpSync(path.join(REPO_ROOT, "package.json"), path.join(root, "package.json"));
    setVersion("9.8.7-rc.2", root);
  });
  afterEach(() => {
    for (const dir of [root, assets, unpacked]) rmSync(dir, { recursive: true, force: true });
  });

  /** Every file under `dir`, relative to it, sorted. */
  const filesUnder = (dir: string): string[] => (readdirSync(dir, { recursive: true }) as string[]).filter((file) => statSync(path.join(dir, file)).isFile()).sort();

  const unpack = (archive: string): void => {
    const command = archive.endsWith(".zip") ? ["unzip", "-q", archive, "-d", unpacked] : ["tar", "-xzf", archive, "-C", unpacked];
    expect(Bun.spawnSync(command).exitCode).toBe(0);
  };

  test("writes one archive per target, named by archiveName, into the folder", () => {
    const written = packArchives(assets, root);
    expect(written).toEqual(PLATFORM_TARGETS.map((t) => path.join(assets, archiveName(t.target))));
    expect(readdirSync(assets).sort()).toEqual(PLATFORM_TARGETS.map((t) => archiveName(t.target)).sort());
  });

  for (const target of PLATFORM_TARGETS) {
    test(`${archiveName(target.target)} holds one top folder with the binary, the addon, the script, the wasm files and package.json at the set version`, () => {
      packArchives(assets, root);
      unpack(path.join(assets, archiveName(target.target)));
      expect(readdirSync(unpacked)).toEqual([`code-graph-${target.target}`]);
      const top = path.join(unpacked, `code-graph-${target.target}`);
      const files = platformFiles(target);
      expect(filesUnder(top)).toEqual([files.addon, files.binary, files.script, "package.json", ...WASM].sort());
      expect(JSON.parse(readFileSync(path.join(top, "package.json"), "utf8"))).toMatchObject({ name: `@trustmybot/code-graph-${target.target}`, version: "9.8.7-rc.2" });
      expect(readFileSync(path.join(top, files.addon), "utf8")).toBe(files.addon);
      if (target.os !== "win32") {
        expect(statSync(path.join(top, files.binary)).mode & 0o111).toBe(0o111);
        expect(Bun.spawnSync([path.join(top, files.binary)]).stdout.toString()).toBe("code-graph\n");
      }
    });
  }

  test("the archive command packs them and exits 0; it refuses, exiting 1, when a platform package's folder is missing", () => {
    const [log, error] = [console.log, console.error];
    console.log = console.error = () => {};
    try {
      expect(main(["archive", assets], root)).toBe(0);
      expect(readdirSync(assets)).toHaveLength(PLATFORM_TARGETS.length);
      rmSync(path.join(root, "npm", "linux-x64-musl"), { recursive: true });
      expect(() => packArchives(assets, root)).toThrow(`no platform package folder ${path.join(root, "npm", "linux-x64-musl")}`);
      expect(main(["archive", assets], root)).toBe(1);
      expect(main(["archive"], root)).toBe(2);
    } finally {
      [console.log, console.error] = [log, error];
    }
  });
});
