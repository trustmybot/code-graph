// The assets of a GitHub release of trustmybot/code-graph (docs/RELEASE.md, "The release assets"):
// the `npm pack` tarball of each of the six platform packages, the main package's tarball, an
// archive of each platform package's files for installing the `code-graph` command without npm,
// install/install.sh, which installs that command from an archive on macOS and Linux, its Windows
// twin install/install.ps1, and SHA256SUMS over the tarballs, the archives and both installers. No npm registry holds them, so before the main package is packed its
// optionalDependencies name the platform tarballs' release URLs instead of npm versions. Only the
// release job rewrites package.json; the checked-in one keeps its npm-style versions.
//   bun scripts/release-assets.ts point <version>
//       points package.json's optionalDependencies at the release URLs of <version>, which must be
//       the version scripts/set-version.ts already set
//   bun scripts/release-assets.ts archive <folder>
//       packs each npm/<target>/ into <folder> as code-graph-<target>.tar.gz (.zip for Windows),
//       whose one top folder code-graph-<target>/ holds the package's files, its package.json among them
//   bun scripts/release-assets.ts check <version> <folder>
//       fails unless <folder> holds exactly the release's assets: the seven tarballs, the six
//       archives, install.sh, install.ps1 and SHA256SUMS
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PLATFORM_PACKAGE_PREFIX, PLATFORM_TARGETS, type PlatformTarget } from "../src/native/platform.ts";
import { SEMVER } from "./set-version.ts";

/** This repo's root folder. */
const ROOT = path.resolve(import.meta.dir, "..");

/** The repo whose releases hold the assets. */
export const RELEASE_REPO = "trustmybot/code-graph";

/** The main package, whose tarball names the six platform tarballs. */
export const MAIN_PACKAGE = "@trustmybot/code-graph";

/** The POSIX sh installer, install/install.sh in this repo, attached to every release under this name. */
export const INSTALL_SCRIPT = "install.sh";

/** The PowerShell installer for Windows, install/install.ps1 in this repo, attached to every release under this name. */
export const INSTALL_POWERSHELL_SCRIPT = "install.ps1";

/** The checksum file, in `sha256sum` format, as trustmybot/tmb's releases name it. */
export const CHECKSUMS_FILE = "SHA256SUMS";

function checkVersion(version: string): void {
  if (!SEMVER.test(version)) throw new Error(`version must be SemVer such as 1.2.3 or 1.2.3-rc.1, got ${JSON.stringify(version)}`);
}

/** The file `npm pack` makes of a package: the scope's `@` dropped and its `/` made a `-`, then the version. */
export function tarballName(packageName: string, version: string): string {
  return `${packageName.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
}

/** The release URL of a platform package's tarball: the release tagged v<version>, which holds it. */
export function platformTarballUrl(target: string, version: string): string {
  checkVersion(version);
  platform(target);
  return `https://github.com/${RELEASE_REPO}/releases/download/v${version}/${tarballName(`${PLATFORM_PACKAGE_PREFIX}${target}`, version)}`;
}

function platform(target: string): PlatformTarget {
  const found = PLATFORM_TARGETS.find((t) => t.target === target);
  if (found === undefined) throw new Error(`no platform package named ${target}; the targets are ${PLATFORM_TARGETS.map((t) => t.target).join(", ")}`);
  return found;
}

/** The folder an archive of a target unpacks to. */
export function archiveFolder(target: string): string {
  return `code-graph-${platform(target).target}`;
}

/**
 * The archive of a target's files: a .zip for Windows, a .tar.gz elsewhere. The name carries no
 * version, so `releases/download/<tag>/<archive>` is the same pattern for every release.
 */
export function archiveName(target: string): string {
  return `${archiveFolder(target)}${platform(target).os === "win32" ? ".zip" : ".tar.gz"}`;
}

/** Every asset of the release of `version`: the six platform tarballs, the main tarball, the six archives, the two installers and the checksum file. */
export function assetNames(version: string): string[] {
  checkVersion(version);
  return [
    ...PLATFORM_TARGETS.map((t) => tarballName(`${PLATFORM_PACKAGE_PREFIX}${t.target}`, version)),
    tarballName(MAIN_PACKAGE, version),
    ...PLATFORM_TARGETS.map((t) => archiveName(t.target)),
    INSTALL_SCRIPT,
    INSTALL_POWERSHELL_SCRIPT,
    CHECKSUMS_FILE,
  ];
}

function run(command: string, args: string[], cwd: string): void {
  const result = Bun.spawnSync([command, ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.exitCode}: ${result.stderr.toString().trim()}`);
}

/**
 * Packs each platform package's folder, `npm/<target>/` under `root`, into `folder` as its archive
 * (archiveName): one top folder, archiveFolder, holding every file of the package, with each
 * file's mode kept, so a Unix binary stays executable. Its package.json is where the binary reads
 * the version it prints for --version (rust/cli/src/version.rs). Returns the archives' paths. Throws when a platform package's folder is missing, or tar or zip fails.
 */
export function packArchives(folder: string, root: string = ROOT): string[] {
  const missing = PLATFORM_TARGETS.map((t) => path.join(root, "npm", t.target)).filter((dir) => !existsSync(dir));
  if (missing.length > 0) throw new Error(`no platform package folder ${missing.join(", ")}: download or build the six packages first`);
  mkdirSync(folder, { recursive: true });
  const destination = path.resolve(folder);
  const staging = mkdtempSync(path.join(tmpdir(), "code-graph-archives-"));
  try {
    return PLATFORM_TARGETS.map(({ target, os }) => {
      const source = path.join(root, "npm", target);
      const top = archiveFolder(target);
      cpSync(source, path.join(staging, top), { recursive: true });
      const archive = path.join(destination, archiveName(target));
      rmSync(archive, { force: true });
      if (os === "win32") run("zip", ["-q", "-r", "-X", archive, top], staging);
      else run("tar", ["-czf", archive, top], staging);
      return archive;
    });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

type Manifest = { name: string; version: string; optionalDependencies?: Record<string, string> };

/**
 * Points the main package's optional dependency on each platform package at its tarball's release
 * URL for `version`; returns the file written. Throws, writing nothing, when the version is not
 * SemVer, is not the package's own version, or an optional dependency is missing.
 */
export function pointAtRelease(version: string, root: string = ROOT): string {
  checkVersion(version);
  const file = path.join(root, "package.json");
  const main = JSON.parse(readFileSync(file, "utf8")) as Manifest;
  if (main.version !== version) {
    throw new Error(`package.json is at ${main.version}, not ${version}: run bun scripts/set-version.ts ${version} first`);
  }
  for (const { target } of PLATFORM_TARGETS) {
    const name = `${PLATFORM_PACKAGE_PREFIX}${target}`;
    if (main.optionalDependencies?.[name] === undefined) throw new Error(`package.json's optionalDependencies must name ${name}`);
  }
  for (const { target } of PLATFORM_TARGETS) main.optionalDependencies![`${PLATFORM_PACKAGE_PREFIX}${target}`] = platformTarballUrl(target, version);
  writeFileSync(file, `${JSON.stringify(main, null, 2)}\n`);
  return file;
}

/** What `folder` lacks of the release's assets, and what it holds beyond them. */
export function checkAssets(version: string, folder: string): { missing: string[]; extra: string[] } {
  const expected = assetNames(version);
  const present = readdirSync(folder);
  return { missing: expected.filter((name) => !present.includes(name)), extra: present.filter((name) => !expected.includes(name)).sort() };
}

const USAGE = "usage: release-assets.ts point <version> | archive <folder> | check <version> <folder>";

export function main(argv: readonly string[], root: string = ROOT): number {
  const [command, ...rest] = argv;
  try {
    if (command === "point" && rest.length === 1) {
      const file = pointAtRelease(rest[0]!, root);
      console.log(`${path.relative(root, file)}: optionalDependencies point at the release v${rest[0]}`);
      return 0;
    }
    if (command === "archive" && rest.length === 1) {
      for (const archive of packArchives(rest[0]!, root)) console.log(path.relative(process.cwd(), archive));
      return 0;
    }
    if (command === "check" && rest.length === 2) {
      const { missing, extra } = checkAssets(rest[0]!, rest[1]!);
      if (missing.length === 0 && extra.length === 0) {
        console.log(`${rest[1]}: ${assetNames(rest[0]!).join(", ")}`);
        return 0;
      }
      const parts = [missing.length > 0 ? `missing ${missing.join(", ")}` : "", extra.length > 0 ? `not an asset: ${extra.join(", ")}` : ""].filter(Boolean);
      console.error(`${rest[1]} is not the release's assets: ${parts.join("; ")}`);
      return 1;
    }
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }
  console.error(USAGE);
  return 2;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
