// Run by build-types.test.ts in a process of its own, whose environment the test sets: the tools'
// adapters read the process's environment (rust-analyzer finds cargo on its PATH, the find order
// Cargo's home), and the addon reads it from the process itself, never from Bun's process.env. So
// both builds run here, in one environment: the TypeScript `buildLayer`, with Pyrefly as Python's
// tool (the Rust build's one designed difference, docs/RUST_MIGRATION.md "Step 3"), then the addon's
// `buildLayer`, each into its own graph. Prints both answers as JSON.
import { createRequire } from "node:module";
import { type BuildStats, buildLayer } from "../../../src/build.ts";
import { openGraphDb } from "../../../src/database/index.ts";
import type { LanguageTool } from "../../../src/languages/contract.ts";
import { languageNamed } from "../../../src/languages/registry.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";
import type { CopyPlaces } from "../../../src/tooling/tool-copy.ts";
import { pyreflyLanguageTool } from "./pyrefly-tool.ts";

/** One build of both graphs: the repo, the commit and layer, and where each graph is. */
export type BuildRun = {
  repoDir: string;
  commit: string;
  layer: string;
  force: boolean;
  strategy: "type-based" | "name-based";
  places: CopyPlaces;
  /** The TypeScript graph's home, its data in its `ts` folder, as build.test.ts keeps it. */
  home: string;
  /** The Rust graph's file. */
  native: string;
  /** The TypeScript compiler's process script, which the Rust build's adapter runs. */
  typescriptScript: string;
  /** Builds the Rust graph alone, as the benchmark gate scores it. */
  nativeOnly?: boolean;
};

type Addon = { buildLayer(dbFile: string, repoDir: string, commit: string, layer: string, options?: string): string };

const run = JSON.parse(process.argv[2]!) as BuildRun;
const python = languageNamed("python")! as { tool?: LanguageTool };
python.tool = pyreflyLanguageTool({ userPlaces: false });
let typeScript: BuildStats | null = null;
if (run.nativeOnly !== true) {
  const db = openGraphDb(run.home, null, { dataDir: "ts" });
  try {
    typeScript = await buildLayer(db, run.repoDir, run.commit, run.layer, { force: run.force, strategy: run.strategy, places: run.places });
  } finally {
    db.close();
  }
}
const addon = createRequire(import.meta.url)(nativeAddonPath()) as Addon;
const native = JSON.parse(addon.buildLayer(run.native, run.repoDir, run.commit, run.layer, JSON.stringify({ force: run.force, strategy: run.strategy, places: run.places, typescriptScript: run.typescriptScript }))) as BuildStats;
console.log(JSON.stringify({ typeScript, native }));
