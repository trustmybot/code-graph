// The Node-API addon of the Rust core (rust/, docs/RUST_MIGRATION.md, "Step 1: the read side"),
// built by `bun run build:native`. Each export is the Rust twin of a TypeScript lookup and sits
// beside it until a later step switches the package's export to it.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { LanguageCount } from "../knowledge/index.ts";
import type { Hit, NearName } from "../lookups.ts";
import type { statsOf } from "../read/index.ts";

/** What `statsOf` answers for a layer. */
export type Stats = ReturnType<typeof statsOf>;

type NativeAddon = {
  languageCounts(dbFile: string, layer: string): LanguageCount[];
  stats(dbFile: string, layer: string): Stats;
  find(dbFile: string, layer: string, query: string, k?: number): Hit[];
  nearestNames(dbFile: string, layer: string, query: string): NearName[];
};

/** Where the addon for this platform and architecture lies: src/native/code-graph.<platform>-<arch>.node. */
export function nativeAddonPath(platform: string = process.platform, arch: string = process.arch): string {
  return path.join(import.meta.dir, `code-graph.${platform}-${arch}.node`);
}

let addon: NativeAddon | null = null;

function loadAddon(): NativeAddon {
  if (addon) return addon;
  const file = nativeAddonPath();
  if (!existsSync(file)) {
    throw new Error(`the code graph's native addon is not built for ${process.platform}-${process.arch} (${file}); run \`bun run build:native\``);
  }
  addon = createRequire(import.meta.url)(file) as NativeAddon;
  return addon;
}

/** The layer's files per language from graph.db at `dbFile`, opened read-only: the Rust twin of languageCounts. */
export function languageCountsNative(dbFile: string, layer: string): LanguageCount[] {
  return loadAddon().languageCounts(dbFile, layer);
}

/**
 * What `layer` of graph.db at `dbFile` holds, opened read-only: the Rust twin of statsOf. A layer the
 * graph lacks and a graph of another schema throw in the words of the TypeScript read.
 */
export function statsNative(dbFile: string, layer: string): Stats {
  return loadAddon().stats(dbFile, layer);
}

/**
 * Where `query` lives in `layer` of graph.db at `dbFile`, opened read-only: the Rust twin of `find`
 * with no area filter. `k` (10 when absent) is clamped to 1..FIND_MAX and must be a whole number.
 */
export function findNative(dbFile: string, layer: string, query: string, k?: number): Hit[] {
  return loadAddon().find(dbFile, layer, query, k);
}

/** Up to five symbols of `layer` whose names are nearest `query`: the Rust twin of `nearestNames` with no area filter. */
export function nearestNamesNative(dbFile: string, layer: string, query: string): NearName[] {
  return loadAddon().nearestNames(dbFile, layer, query);
}
