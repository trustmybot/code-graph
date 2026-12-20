// Where the TypeScript compiler's process script lies (docs/RUST_MIGRATION.md, "A host compiled into
// one binary"): the build passes its path to Rust, which runs it on Node or Bun. The package looks in
// the order the `code-graph` binary does (rust/cli/src/build_commands.rs), so a host compiled with
// `bun build --compile`, which has no platform package folder, supplies the script as the binary's
// users do: CODE_GRAPH_TYPESCRIPT_SCRIPT, typescript-process.js beside the addon CODE_GRAPH_ADDON names,
// or typescript-process.js beside its executable.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ADDON_ENV } from "./constants.ts";
import { platformPackage } from "./platform.ts";

/** The environment variable that names the process script, read by the package and the binary alike. */
export const TYPESCRIPT_SCRIPT_ENV = "CODE_GRAPH_TYPESCRIPT_SCRIPT";

/** The bundled process script a platform package ships, with the wasm files it loads beside it. */
export const SHIPPED_TYPESCRIPT_SCRIPT = "typescript-process.js";

/** What the lookup reads, each the running process's own when absent; tests give their own. */
export type ScriptPlaces = {
  env?: Record<string, string | undefined>;
  /** The folder of this platform's package, or null when it is not installed. */
  packageFolder?: string | null;
  /** The running executable: Node, Bun, or the host `bun build --compile` made. */
  execPath?: string;
  /** This module's folder, from which a checkout's src/languages/typescript/process.ts is found. */
  here?: string;
};

/** The folder of this platform's package, or null when none is installed where this module resolves from. */
function installedPackageFolder(): string | null {
  const packageName = platformPackage();
  if (packageName === null) return null;
  try {
    return path.dirname(createRequire(import.meta.url).resolve(`${packageName}/package.json`));
  } catch {
    return null;
  }
}

/**
 * The TypeScript compiler's process script, the first of: the file CODE_GRAPH_TYPESCRIPT_SCRIPT
 * names; typescript-process.js beside the addon CODE_GRAPH_ADDON names, as the platform package ships
 * it; typescript-process.js of this platform's package; typescript-process.js beside the running
 * executable; src/languages/typescript/process.ts of a checkout. Undefined when none is there, and
 * TypeScript and JavaScript keep their name-based edges.
 */
export function typescriptProcessScript(places: ScriptPlaces = {}): string | undefined {
  const env = places.env ?? process.env;
  const named = env[TYPESCRIPT_SCRIPT_ENV];
  if (named !== undefined && named !== "") return named;
  const addon = env[ADDON_ENV];
  const packageFolder = places.packageFolder === undefined ? installedPackageFolder() : places.packageFolder;
  const here = places.here ?? path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    ...(addon === undefined || addon === "" ? [] : [path.join(path.dirname(path.resolve(addon)), SHIPPED_TYPESCRIPT_SCRIPT)]),
    ...(packageFolder === null ? [] : [path.join(packageFolder, SHIPPED_TYPESCRIPT_SCRIPT)]),
    path.join(path.dirname(places.execPath ?? process.execPath), SHIPPED_TYPESCRIPT_SCRIPT),
    path.join(here, "..", "languages", "typescript", "process.ts"),
    path.join(here, "..", "src", "languages", "typescript", "process.ts"),
  ];
  return candidates.find((file) => existsSync(file));
}
