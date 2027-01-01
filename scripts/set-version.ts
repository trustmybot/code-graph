// Sets one version across the package and its platform packages, before a release packs them
// (docs/RELEASE.md): package.json's version, its optionalDependencies on every platform package,
// the version of each npm/<target>/package.json, and bun.lock's copy of the optional dependencies.
// The main package pins each platform package at exactly its own version, so all seven must move
// together, and the lockfile with them.
//   bun scripts/set-version.ts <version>
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PLATFORM_PACKAGE_PREFIX, PLATFORM_TARGETS } from "../src/native/platform.ts";

/** This repo's root folder. */
const ROOT = path.resolve(import.meta.dir, "..");

/** A SemVer 2.0.0 version, with an optional prerelease and build: 1.2.3, 1.2.3-dev.4.gh5, 1.2.3-rc.1, 1.2.3-rc.1.dev.4.gh5. */
export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

type Manifest = { name: string; version: string; optionalDependencies?: Record<string, string> };

function readManifest(file: string): Manifest {
  return JSON.parse(readFileSync(file, "utf8")) as Manifest;
}

/** Writes a manifest as npm does: two-space indent and a final newline. */
function writeManifest(file: string, manifest: Manifest): void {
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** The text of a bun.lock with each platform package's optional dependency at `version`; throws when it names one not exactly once. */
function lockAt(version: string, lock: string): string {
  return PLATFORM_TARGETS.reduce((text, { target }) => {
    const name = `${PLATFORM_PACKAGE_PREFIX}${target}`;
    const parts = text.split(new RegExp(`(?<="${name}": )"[^"]*"`));
    if (parts.length !== 2) throw new Error(`bun.lock must name ${name} once, as an optional dependency: run bun install`);
    return parts.join(JSON.stringify(version));
  }, lock);
}

/**
 * Sets `version` as the version of the main package at `root`, of each platform package in
 * root/npm/<target>, and of the main package's optional dependency on each, there and in
 * root/bun.lock when there is one; returns the files written.
 * Throws, writing nothing, when the version is not SemVer, or a platform package's folder or optional
 * dependency is missing or misnamed, there or in bun.lock.
 */
export function setVersion(version: string, root: string = ROOT): string[] {
  if (!SEMVER.test(version)) throw new Error(`version must be SemVer such as 1.2.3 or 1.2.3-rc.1, got ${JSON.stringify(version)}`);
  const mainFile = path.join(root, "package.json");
  const main = readManifest(mainFile);
  const platforms = PLATFORM_TARGETS.map((target) => {
    const file = path.join(root, "npm", target.target, "package.json");
    const manifest = readManifest(file);
    const name = `${PLATFORM_PACKAGE_PREFIX}${target.target}`;
    if (manifest.name !== name) throw new Error(`${path.relative(root, file)} names ${manifest.name}, not ${name}`);
    if (main.optionalDependencies?.[name] === undefined) throw new Error(`package.json's optionalDependencies must name ${name}`);
    return { file, manifest };
  });
  const lockFile = path.join(root, "bun.lock");
  const lock = existsSync(lockFile) ? lockAt(version, readFileSync(lockFile, "utf8")) : null;
  main.version = version;
  for (const { manifest } of platforms) {
    manifest.version = version;
    main.optionalDependencies![manifest.name] = version;
  }
  writeManifest(mainFile, main);
  for (const { file, manifest } of platforms) writeManifest(file, manifest);
  if (lock !== null) writeFileSync(lockFile, lock);
  return [mainFile, ...platforms.map(({ file }) => file), ...(lock === null ? [] : [lockFile])];
}

if (import.meta.main) {
  const version = process.argv[2];
  if (version === undefined) {
    console.error("usage: bun scripts/set-version.ts <version>");
    process.exit(1);
  }
  try {
    for (const file of setVersion(version)) console.log(`${path.relative(ROOT, file)}: ${version}`);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
