// The build's file choice (docs/RUST_MIGRATION.md, "Step 2: the build, by name"), for the tests
// whose answers are frozen from the deleted TypeScript (the part of `planCommit` in src/build.ts that
// decided which files of a commit are read and as what): the shape of the native `fileChoice`'s
// answer, and the addon's exports for it.
import { createRequire } from "node:module";
import { nativeAddonPath } from "../../../src/native/index.ts";

/** One file of a commit, as the build chooses it. */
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

export type CommitChoice = { commit: string | null; files: FileChoice[] };

/** The addon's exports this step adds, each answering JSON text. */
type FileChoiceAddon = {
  fileChoice(repo: string, ref?: string): string;
  languageModules(): string;
  linguistLanguages(): string;
  fileLanguages(files: [string, string | null][], gitattributes: [string, string][]): string;
  linguistAttributes(gitattributes: [string, string][], paths: string[]): string;
  detectWith(languages: string, heuristics: string, generic: string, path: string, texts: string[]): string;
};

let addon: FileChoiceAddon | null = null;

/** The addon, loaded once; ensureNativeAddon builds it first. */
export function native(): FileChoiceAddon {
  addon ??= createRequire(import.meta.url)(nativeAddonPath()) as FileChoiceAddon;
  return addon;
}

/** The native file choice, parsed, or the error it was refused with. */
export function nativeFileChoice(repo: string, ref?: string): CommitChoice {
  return JSON.parse(ref === undefined ? native().fileChoice(repo) : native().fileChoice(repo, ref)) as CommitChoice;
}
