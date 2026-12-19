// The assets of a GitHub release of trustmybot/code-graph (docs/RELEASE.md, "The release assets"):
// the `npm pack` tarball of each of the six platform packages, the main package's tarball, and
// SHA256SUMS over the seven. No npm registry holds them, so before the main package is packed its
// optionalDependencies name the platform tarballs' release URLs instead of npm versions. Only the
// release job rewrites package.json; the checked-in one keeps its npm-style versions.
//   bun scripts/release-assets.ts point <version>
//       points package.json's optionalDependencies at the release URLs of <version>, which must be
//       the version scripts/set-version.ts already set
//   bun scripts/release-assets.ts check <version> <folder>
//       fails unless <folder> holds exactly the release's assets: the seven tarballs and SHA256SUMS
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PLATFORM_PACKAGE_PREFIX, PLATFORM_TARGETS } from "../src/native/platform.ts";
import { SEMVER } from "./set-version.ts";

/** This repo's root folder. */
const ROOT = path.resolve(import.meta.dir, "..");

/** The repo whose releases hold the assets. */
export const RELEASE_REPO = "trustmybot/code-graph";

/** The main package, whose tarball names the six platform tarballs. */
export const MAIN_PACKAGE = "@trustmybot/code-graph";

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
  if (!PLATFORM_TARGETS.some((t) => t.target === target)) {
    throw new Error(`no platform package named ${target}; the targets are ${PLATFORM_TARGETS.map((t) => t.target).join(", ")}`);
  }
  return `https://github.com/${RELEASE_REPO}/releases/download/v${version}/${tarballName(`${PLATFORM_PACKAGE_PREFIX}${target}`, version)}`;
}

/** Every asset of the release of `version`: the six platform tarballs, the main tarball and the checksum file. */
export function assetNames(version: string): string[] {
  checkVersion(version);
  return [...PLATFORM_TARGETS.map((t) => tarballName(`${PLATFORM_PACKAGE_PREFIX}${t.target}`, version)), tarballName(MAIN_PACKAGE, version), CHECKSUMS_FILE];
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

const USAGE = "usage: release-assets.ts point <version> | check <version> <folder>";

export function main(argv: readonly string[], root: string = ROOT): number {
  const [command, ...rest] = argv;
  try {
    if (command === "point" && rest.length === 1) {
      const file = pointAtRelease(rest[0]!, root);
      console.log(`${path.relative(root, file)}: optionalDependencies point at the release v${rest[0]}`);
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
