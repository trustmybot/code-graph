// Run by build-types.test.ts in a process of its own, whose environment the test sets: the tools'
// adapters read the process's environment (rust-analyzer finds cargo on its PATH, the find order
// Cargo's home), and the addon reads it from the process itself, never from Bun's process.env. So
// the addon's `buildLayer` runs here, in that environment, into its graph, and its answer is printed
// as JSON; build-types.test.ts holds it to the deleted TypeScript build's frozen answer.
import { createRequire } from "node:module";
import type { BuildStats, CopyPlaces } from "../../../src/index.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";

/** One build: the repo, the commit and layer, the machine's places, and where the graph is. */
export type BuildRun = {
  repoDir: string;
  commit: string;
  layer: string;
  force: boolean;
  strategy: "type-based" | "name-based";
  places: CopyPlaces;
  /** The Rust graph's file. */
  native: string;
  /** The TypeScript compiler's process script, which the Rust build's adapter runs. */
  typescriptScript: string;
};

type Addon = { buildLayer(dbFile: string, repoDir: string, commit: string, layer: string, options?: string): Promise<string> };

const run = JSON.parse(process.argv[2]!) as BuildRun;

const addon = createRequire(import.meta.url)(nativeAddonPath()) as Addon;
const native = JSON.parse(await addon.buildLayer(run.native, run.repoDir, run.commit, run.layer, JSON.stringify({ force: run.force, strategy: run.strategy, places: run.places, typescriptScript: run.typescriptScript }))) as BuildStats;
console.log(JSON.stringify({ native }));
