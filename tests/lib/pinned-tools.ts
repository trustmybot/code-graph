// The test setup's copy of the TypeScript compiler, the tool type-based resolution loads from
// code-graph's tools folder (CODE_GRAPH.md, "Where a language's tool comes from"), at code-graph's
// pin. It is a development dependency at the pinned version (typescript5 in package.json), so
// `bun install` has already checked it against the same sha512 the pin carries (bun.lock holds it;
// pinned-packages.test.ts checks the two agree). The setup links the installed package into the
// state folder the tests run with (isolate-state.ts sets it), the one the find order reads, and the
// Rust build's own find order (the addon's toolsFindCopy) checks it there. A test run downloads
// nothing.
//
// pyright is no tool of code-graph's since Python's type-based layer moved to Pyrefly; it stays the
// benchmark's judge of Python's edges, read from its development dependency (pyrightFolder).
//
// The benchmark's second judge of Python's edges, Jedi (trustmybot/tmb#427), and its second parser
// for SQL, sqlglot (trustmybot/tmb#141), are no tools of code-graph's: `bun run fetch` downloads them
// from Python's package registry at a pinned version into a folder of kept downloads, each file
// checked against the digest written below. A test unpacks them from there with Python's own
// `zipfile`, and skips, naming `bun run fetch`, when they were not fetched.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { type CopyPlaces, languageNamed, machinePlaces } from "../../src/index.ts";
import { nativeAddonPath } from "../../src/native/index.ts";
import { REPO_ROOT } from "./paths.ts";

/**
 * A pinned copy as the tests check it: the package, how a reader names it, and its release. The
 * TypeScript compiler's is rust/tools/src/typescript.rs's TYPESCRIPT_PACKAGE, TYPESCRIPT_VERSION and
 * TYPESCRIPT_SHA512, which the addon does not export.
 */
type PinnedRelease = { version: string; everyMachine: { sha512: string } };
export type PinnedCopy = { library: string; what: string; release: PinnedRelease } | { program: string; what: string; release: PinnedRelease };

/** Each tool code-graph installs that type-based resolution loads from its tools folder, with the development dependency that holds it. */
export const PINNED_PACKAGES: readonly { copy: PinnedCopy; dependency: string; language: string }[] = [
  {
    copy: { library: "typescript", what: "the TypeScript compiler", release: { version: "5.9.3", everyMachine: { sha512: "jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw==" } } },
    dependency: "typescript5",
    language: "typescript",
  },
];

/** The folder of an installed development dependency. */
export const dependencyFolder = (dependency: string): string => path.join(REPO_ROOT, "node_modules", dependency);

/** The folder of pyright, the benchmark's judge of Python's edges: its development dependency, at the version package.json pins. */
export const pyrightFolder = (): string => dependencyFolder("pyright");

/** The addon's tool lookups the package does not export (rust/core/src/tools.rs). */
type ToolsAddon = {
  toolsFindCopy(copy: string, places: string): string;
  toolsFolders(stateDir: string, name: string): string[];
};

let tools: ToolsAddon | undefined;
const toolsAddon = (): ToolsAddon => (tools ??= createRequire(import.meta.url)(nativeAddonPath()) as ToolsAddon);

/** What the Rust build's find order finds for a language's tool: its copy, or why it is missing. */
export function findToolCopy(language: string, places: CopyPlaces = machinePlaces()): { path: string; version: string } | { missing: string } {
  const copy = languageNamed(language)?.tool?.copy;
  if (copy === undefined) throw new Error(`code-graph has no tool for ${language}`);
  return JSON.parse(toolsAddon().toolsFindCopy(JSON.stringify(copy), JSON.stringify(places))) as { path: string; version: string } | { missing: string };
}

/** Where `bun run fetch` keeps its downloads: CODE_GRAPH_TOOL_DOWNLOADS, else code-graph's cache folder, beside the pinned repos. */
export const downloads = (): string => process.env.CODE_GRAPH_TOOL_DOWNLOADS ?? path.join(homedir(), ".cache", "code-graph", "downloads");

/** The kept download of a URL. */
const keptFile = (url: string): string => path.join(downloads(), path.basename(new URL(url).pathname));

/** Downloads a URL into the kept downloads, unless it is there; `bun run fetch` alone calls it. */
export async function keepDownload(url: string): Promise<string> {
  const file = keptFile(url);
  if (existsSync(file)) return file;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  mkdirSync(downloads(), { recursive: true });
  const partial = `${file}.${process.pid}.partial`;
  writeFileSync(partial, bytes);
  renameSync(partial, file);
  return file;
}

let installing: Promise<void> | undefined;

/**
 * Links each pinned tool the find order does not find yet from its installed development dependency;
 * throws when the dependency is missing or at another version.
 */
export function installPinnedTools(): Promise<void> {
  installing ??= (async () => {
    const places = machinePlaces();
    for (const { copy, dependency, language } of PINNED_PACKAGES) {
      if (!("missing" in findToolCopy(language, places))) continue;
      const from = dependencyFolder(dependency);
      const version = existsSync(path.join(from, "package.json")) ? (JSON.parse(readFileSync(path.join(from, "package.json"), "utf8")) as { version?: string }).version : undefined;
      const pin = copy.release.version;
      if (version !== pin) throw new Error(`the test setup needs ${dependency} ${pin} in ${from}, and found ${version ?? "none"}; run \`bun install\``);
      const folder = toolsAddon().toolsFolders(places.stateDir, "library" in copy ? copy.library : copy.program)[1]!;
      mkdirSync(path.dirname(folder), { recursive: true });
      rmSync(folder, { recursive: true, force: true });
      symlinkSync(from, folder, "dir");
      const found = findToolCopy(language, places);
      if ("missing" in found) throw new Error(`the test setup could not link ${dependency}: ${found.missing}`);
    }
  })();
  return installing;
}

/** A file of Python's package registry, pinned by its digest. */
type Wheel = { url: string; sha256: string };

/**
 * Jedi, the benchmark's second judge of Python's edges, and parso, the parser it reads with: pure
 * Python wheels at pinned versions. Jedi 0.20 runs on Python 3.10 and later.
 */
export const JEDI = {
  version: "0.20.1",
  python: { major: 3, minor: 10 },
  wheels: [
    { url: "https://files.pythonhosted.org/packages/be/c7/71eb0d51cdcbb63b857c931aa4e9218b078b5d9f8ecd383b234f28fe7b0f/jedi-0.20.1-py2.py3-none-any.whl", sha256: "0fb16d86c4a4c73c37ba518c77419975e30fcc620658a8d14fbb5720cdd34142" },
    { url: "https://files.pythonhosted.org/packages/99/5d/8268b644392ee874ee82a635cd0df1773de230bde356c38de28e298392cc/parso-0.8.7-py2.py3-none-any.whl", sha256: "a8926eb2a1b915486941fdbd31e86a4baf88fe8c210f25f2f35ecec5b574ca1c" },
  ] satisfies Wheel[],
} as const;

/**
 * sqlglot, the benchmark's second parser for SQL (trustmybot/tmb#141): a pure Python wheel at a pinned
 * version, with no dependency it needs at run time. It runs on Python 3.9 and later.
 */
export const SQLGLOT = {
  version: "30.35.0",
  python: { major: 3, minor: 9 },
  wheels: [
    { url: "https://files.pythonhosted.org/packages/13/4e/71e145862b2925aea5020d19fcf47a4a2683cf6a3ff5cdd1e296aad7e552/sqlglot-30.35.0-py3-none-any.whl", sha256: "136757a9845f4225f25613b26fc4e778e679c7a40b15bcc9b84e61bfc50c6dd8" },
  ] satisfies Wheel[],
} as const;

/** The file in an unpacked folder that says every wheel was checked and unpacked into it. */
const UNPACKED = ".unpacked";

/** Each pinned folder's install, by its name, so a run downloads and unpacks it once. */
const unpacking = new Map<string, Promise<string>>();

/** Why a pin's wheels cannot be unpacked here, naming `bun run fetch`, or null when every wheel is kept. */
function wheelsMissing(name: string, pin: { version: string; wheels: readonly Wheel[] }): string | null {
  const lacking = pin.wheels.filter((wheel) => !existsSync(keptFile(wheel.url)));
  if (lacking.length === 0) return null;
  return `${name} ${pin.version} is not fetched: ${downloads()} holds no ${lacking.map((w) => path.basename(new URL(w.url).pathname)).join(", ")}; run \`bun run fetch\``;
}

/** Why Jedi cannot be unpacked here, or null. */
export const jediMissing = (): string | null => wheelsMissing("Jedi", JEDI);

/** Why sqlglot cannot be unpacked here, or null. */
export const sqlglotMissing = (): string | null => wheelsMissing("sqlglot", SQLGLOT);

/** Downloads every pinned wheel into the kept downloads, each checked against its digest; `bun run fetch` alone calls it. */
export async function fetchWheels(): Promise<string[]> {
  const kept: string[] = [];
  for (const pin of [JEDI, SQLGLOT]) {
    for (const wheel of pin.wheels) {
      const file = await keepDownload(wheel.url);
      const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
      if (actual !== wheel.sha256) {
        rmSync(file, { force: true });
        throw new Error(`${wheel.url} has digest ${actual}, not ${wheel.sha256}`);
      }
      kept.push(file);
    }
  }
  return kept;
}

/**
 * The folder `<name>-<version>` of the kept downloads that holds the pin's wheels, for `python` to
 * import: each wheel `bun run fetch` kept, checked against its digest, and unpacked by
 * `python -I -m zipfile`. Throws when a wheel was not fetched or its digest differs.
 */
function installWheels(name: string, pin: { version: string; wheels: readonly Wheel[] }, python: string): Promise<string> {
  const key = `${name}-${pin.version}`;
  let install = unpacking.get(key);
  if (install === undefined) {
    install = (async () => {
      const folder = path.join(downloads(), key);
      if (existsSync(path.join(folder, UNPACKED))) return folder;
      const missing = wheelsMissing(name, pin);
      if (missing !== null) throw new Error(missing);
      rmSync(folder, { recursive: true, force: true });
      mkdirSync(folder, { recursive: true });
      for (const wheel of pin.wheels) {
        const file = keptFile(wheel.url);
        const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
        if (actual !== wheel.sha256) throw new Error(`${file} has digest ${actual}, not ${wheel.sha256}; delete it and run \`bun run fetch\``);
        const unpack = spawnSync(python, ["-I", "-m", "zipfile", "-e", file, folder], { encoding: "utf8" });
        if (unpack.error !== undefined || unpack.status !== 0) throw new Error(`${python} could not unpack ${file}: ${unpack.error?.message ?? unpack.stderr}`);
      }
      writeFileSync(path.join(folder, UNPACKED), pin.version);
      return folder;
    })();
    unpacking.set(key, install);
  }
  return install;
}

/** The folder that holds Jedi and parso, for `python` to import (installWheels). */
export function installJedi(python: string): Promise<string> {
  return installWheels("jedi", JEDI, python);
}

/** The folder that holds sqlglot, for `python` to import (installWheels). */
export function installSqlglot(python: string): Promise<string> {
  return installWheels("sqlglot", SQLGLOT, python);
}
