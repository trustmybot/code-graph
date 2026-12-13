// The Rust addon's raw exports the benchmark reads that the package does not export (src/index.ts):
// the build's file choice, the languages Linguist's rules name a file, and whether a path is an
// import settings file. Each answers as the build itself decides.
import { createRequire } from "node:module";
import { nativeAddonPath } from "../../src/native/index.ts";

/** One file of a commit, as the build chooses it (rust/build's FileChoice). */
export type FileChoice = {
  path: string;
  size: number;
  /** The languages Linguist's rules name it, or a `.gitattributes` file names; none when left out. */
  languages: string[];
  /** The language module that reads it, or null. */
  module: string | null;
  /** Why no module reads it, or why its module reads no symbols from it; null when one does. */
  reason: string | null;
  vendored: boolean;
  generated: boolean;
  /** The rule that leaves it out of the graph, or null. */
  leftOut: string | null;
};

type Addon = {
  fileChoice(repo: string, ref?: string): string;
  isImportConfigPath(path: string): boolean;
  fileLanguages(files: [string, string | null][], gitattributes: [string, string][]): string;
};

let loaded: Addon | null = null;

const addon = (): Addon => (loaded ??= createRequire(import.meta.url)(nativeAddonPath()) as Addon);

/** How the build chooses each file of the commit `ref` names. */
export function fileChoice(repo: string, ref: string): { commit: string | null; files: FileChoice[] } {
  return JSON.parse(addon().fileChoice(repo, ref)) as { commit: string | null; files: FileChoice[] };
}

/** Whether the build reads the file at `path` as an import settings file (tsconfig.json, jsconfig.json, …). */
export function isImportConfigPath(path: string): boolean {
  return addon().isImportConfigPath(path);
}

/** The languages Linguist's rules name each `[path, text]` file, by its name alone when its text is null, with no `.gitattributes`. */
export function fileLanguages(files: [string, string | null][]): string[][] {
  return JSON.parse(addon().fileLanguages(files, [])) as string[][];
}
