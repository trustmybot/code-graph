// The TypeScript side of the build's file choice (docs/RUST_MIGRATION.md, "Step 2: the build, by
// name"), for the parity tests: the part of `planCommit` in src/build.ts that decides which files of
// a commit are read and as what, built from the same functions, with the answer the native
// `fileChoice` gives, and the addon's exports for it.
import { createRequire } from "node:module";
import { commitAttributes, MAX_PARSE_BYTES, TOO_LARGE } from "../../../src/build.ts";
import { leftOutRule, moduleOfLanguages } from "../../../src/extract.ts";
import { hasNoCommit, listTree, readBlobs, resolveCommit } from "../../../src/git-source.ts";
import { fileLanguages, readingModule } from "../../../src/languages/registry.ts";
import { unreadLanguage } from "../../../src/languages/unread.ts";
import type { Attributes } from "../../../src/linguist/gitattributes.ts";
import { HEURISTICS_CONSIDER } from "../../../src/linguist/index.ts";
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

/** Whether a path counts as one kind by its rules and its `.gitattributes` alone: the other kind is turned off. */
function isKind(relPath: string, attributes: Attributes, kind: "vendored" | "generated"): boolean {
  const own = kind === "vendored" ? "linguist-vendored" : "linguist-generated";
  const other = kind === "vendored" ? "linguist-generated" : "linguist-vendored";
  const only: Attributes = {};
  if (attributes[own] !== undefined) only[own] = attributes[own];
  only[other] = false;
  return leftOutRule(relPath, only) !== null;
}

function reasonOf(relPath: string, size: number, languages: string[], module: string | null): string | null {
  if (module !== null) return size > MAX_PARSE_BYTES ? TOO_LARGE : null;
  if (readingModule(relPath, languages) !== null) return "declarations only";
  const unread = unreadLanguage(languages, relPath);
  if (unread !== null) return `language not read: ${unread}`;
  return languages.length === 0 ? "no language" : "not code";
}

/** The files of `ref` (HEAD when undefined) in the repository at `repo`, as `planCommit` chooses them. */
export function typeScriptFileChoice(repo: string, ref?: string): CommitChoice {
  const commit = resolveCommit(repo, ref ?? "HEAD");
  if (commit === null) {
    if (ref === undefined && hasNoCommit(repo)) return { commit: null, files: [] };
    throw new Error(`${ref ?? "HEAD"} names no commit in ${repo}`);
  }
  const tree = listTree(repo, commit);
  const attributes = commitAttributes(repo, tree);
  const first = tree.map((entry) => {
    if (leftOutRule(entry.path, attributes.of(entry.path)) !== null) return { entry, languages: null, headless: false };
    let headless = false;
    const languages = fileLanguages(
      entry.path,
      () => {
        headless = true;
        return "";
      },
      attributes.of(entry.path),
    );
    return { entry, languages: headless ? null : languages, headless };
  });
  const waiting = first.filter((f) => f.headless);
  const texts = readBlobs(repo, waiting.filter((f) => f.entry.size <= MAX_PARSE_BYTES).map((f) => f.entry.blob));
  const starts = readBlobs(repo, waiting.filter((f) => f.entry.size > MAX_PARSE_BYTES).map((f) => f.entry.blob));
  const files = first.map(({ entry, languages: known }): FileChoice => {
    const attrs = attributes.of(entry.path);
    const vendored = isKind(entry.path, attrs, "vendored");
    const generated = isKind(entry.path, attrs, "generated");
    const rule = leftOutRule(entry.path, attrs);
    if (rule !== null) {
      return { path: entry.path, size: entry.size, languages: [], module: null, reason: `left out: ${rule}`, vendored, generated, leftOut: rule };
    }
    let languages = known;
    if (languages === null) {
      const text = texts.get(entry.blob) ?? starts.get(entry.blob)?.slice(0, HEURISTICS_CONSIDER) ?? null;
      languages = fileLanguages(entry.path, text === null ? null : () => text, attrs);
    }
    const module = moduleOfLanguages(entry.path, languages);
    return {
      path: entry.path,
      size: entry.size,
      languages,
      module,
      reason: reasonOf(entry.path, entry.size, languages, module),
      vendored,
      generated,
      leftOut: null,
    };
  });
  return { commit, files };
}

/** The native file choice, parsed, or the error it was refused with. */
export function nativeFileChoice(repo: string, ref?: string): CommitChoice {
  return JSON.parse(ref === undefined ? native().fileChoice(repo) : native().fileChoice(repo, ref)) as CommitChoice;
}
