// `bun scripts/smoke-package.ts <target>`: proves a platform package that build-package.ts built
// in npm/<target>/ works on this machine, as the build jobs of build-packages.yml run it
// (docs/RELEASE.md, section 3a, which names the packages it does not run on). The binary indexes a tiny git repo it makes, through the package's
// own typescript-process.js; then Node loads the package's addon, not Bun, the way the published
// package is loaded, and answers a lookup from the graph the binary built. Only this machine's target
// can run: an addon and a binary run only on their own os and cpu.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { missingPlatformFiles, platformFiles, platformFolder } from "./build-package.ts";
import { PLATFORM_TARGETS, platformTarget, type PlatformTarget } from "../src/native/platform.ts";

/** The fixture repo's one file: the lookup asks for `tax`, which `total` calls. */
export const FIXTURE_FILE = "src/shop.ts";
export const FIXTURE_SOURCE = [
  "export function total(prices: number[]): number {",
  "  return prices.reduce((a, b) => a + b, 0) + tax(prices.length);",
  "}",
  "",
  "export function tax(items: number): number {",
  "  return items * 2;",
  "}",
  "",
].join("\n");

/** The name the lookup asks for. */
export const LOOKUP_NAME = "tax";

/**
 * What Node runs: it requires the package folder (its package.json's `main` names the addon) and
 * prints the hits of `find` for the name in the graph's main checkout layer as JSON. Paths come in as
 * arguments, never inside the code, so a Windows path needs no escaping.
 */
export const NODE_LOOKUP = [
  "const [folder, dbFile, name] = process.argv.slice(1);",
  "const addon = require(folder);",
  'if (typeof addon.find !== "function") throw new Error(`the addon at ${folder} has no find: its exports are ${Object.keys(addon).join(", ")}`);',
  'process.stdout.write(JSON.stringify(addon.find(dbFile, "checkout:main", name, 5)));',
].join("\n");

/** The reason a lookup's answer does not show the fixture's `tax`, or null when it does. */
export function lookupProblem(answer: unknown): string | null {
  if (!Array.isArray(answer)) return `the lookup answered ${JSON.stringify(answer)}, not a list of hits`;
  const found = answer.some((hit) => hit?.kind === "symbol" && hit.name === LOOKUP_NAME && hit.path === FIXTURE_FILE);
  return found ? null : `the lookup of ${LOOKUP_NAME} did not find it in ${FIXTURE_FILE}; it answered ${JSON.stringify(answer)}`;
}

/** Runs a command, throwing with its output when it fails; returns its stdout. */
function run(command: string[], cwd: string): string {
  const done = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
  if (done.exitCode !== 0) {
    throw new Error(`\`${command.join(" ")}\` failed with exit code ${done.exitCode}:\n${done.stdout.toString()}${done.stderr.toString()}`);
  }
  return done.stdout.toString();
}

/** Makes a git repo of one commit holding the fixture file in `folder`. */
function makeFixture(folder: string): void {
  mkdirSync(path.join(folder, "src"), { recursive: true });
  writeFileSync(path.join(folder, FIXTURE_FILE), FIXTURE_SOURCE);
  const git = (...args: string[]) => run(["git", "-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", "-c", "commit.gpgsign=false", ...args], folder);
  git("init", "--quiet");
  git("add", "-A");
  git("commit", "--quiet", "-m", "fixture");
}

/** Smoke-tests `target`'s package in `folder` (npm/<target> when absent); throws what failed. */
export function smokePackage(target: PlatformTarget, folder: string = platformFolder(target)): string[] {
  const missing = missingPlatformFiles(target, folder);
  if (missing.length > 0) throw new Error(`${folder} lacks ${missing.join(", ")}: run \`bun scripts/build-package.ts ${target.target}\` first`);
  // The real path: macOS's temporary folder is a link, and Windows may give a short 8.3 name.
  const fixture = realpathSync.native(mkdtempSync(path.join(tmpdir(), "code-graph-smoke-")));
  try {
    makeFixture(fixture);
    const binary = path.join(folder, platformFiles(target).binary);
    run([binary, "index", "--repo", fixture], fixture);
    const dbFile = path.join(fixture, ".code-graph", "graph.db");
    const answer = run(["node", "-e", NODE_LOOKUP, path.resolve(folder), dbFile, LOOKUP_NAME], fixture);
    const problem = lookupProblem(JSON.parse(answer) as unknown);
    if (problem !== null) throw new Error(problem);
    return [`${binary} indexed ${fixture}`, `node loaded ${folder} and found ${LOOKUP_NAME} in ${FIXTURE_FILE}`];
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const asked = process.argv[2];
  const here = platformTarget();
  const target = asked === undefined ? here : (PLATFORM_TARGETS.find((t) => t.target === asked) ?? null);
  if (target === null) {
    console.error(asked === undefined ? `no platform package for ${process.platform}-${process.arch}` : `no platform package named ${asked}; the targets are ${PLATFORM_TARGETS.map((t) => t.target).join(", ")}`);
    process.exit(1);
  }
  if (here === null || target.target !== here.target) {
    console.error(`npm/${target.target} runs only on its own machine: this one is ${here?.target ?? "no target"}`);
    process.exit(1);
  }
  try {
    for (const line of smokePackage(target)) console.log(line);
  } catch (error) {
    console.error(`npm/${target.target} failed its smoke test: ${(error as Error).message}`);
    process.exit(1);
  }
}
