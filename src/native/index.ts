// The Node-API addon of the Rust core (rust/, docs/RUST_MIGRATION.md, "Step 1: the read side"),
// built by `bun run build:native`. Each export is the Rust twin of a TypeScript lookup and sits
// beside it until a later step switches the package's export to it.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { LanguageCount } from "../knowledge/index.ts";

type NativeAddon = {
  languageCounts(dbFile: string, layer: string): LanguageCount[];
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
