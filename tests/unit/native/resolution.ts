// What the parity tests of the Rust resolver share (docs/RUST_MIGRATION.md, "Step 2: the build, by
// name"): the resolver's inputs built from a repo's files as src/build.ts builds them, and the
// answers of both resolvers to the same inputs, the TypeScript `Resolver` of src/resolve.ts and the
// Rust one of rust/resolve through the addon.
import { createRequire } from "node:module";
import { languageOf } from "../../../src/extract.ts";
import { ImportConfig, isImportConfigPath } from "../../../src/import-config.ts";
import type { ExtractedEdge, ExtractedExport, Extraction } from "../../../src/languages/contract.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";
import { extractFileNative } from "../../../src/native/index.ts";
import { type Candidate, type CallState, callState, type ResolvedTarget, Resolver } from "../../../src/resolve.ts";

/** One reference as the build hands it to the resolver: the file it is written in and its edge. */
export type Reference = { from: string; edge: ExtractedEdge };

/** Everything `new Resolver(...)` is given, and the references each asked of it in turn. */
export type ResolveInput = {
  candidates: Candidate[];
  pending: Reference[];
  configs: [string, string][];
  exports: [string, ExtractedExport[]][];
  treeFiles: string[];
  references: Reference[];
};

/** One reference's answer: its target, and a call's state (null on any other reference). */
export type Answer = { target: ResolvedTarget | null; state: CallState | null };
export type ResolveAnswer = { answers: Answer[]; unresolvedImports: number };

/** The resolver's exports of the addon. */
export type ResolveAddon = {
  resolveReferences(input: string): string;
  importConfigResolve(configs: string, queries: string): string;
  fileCandidates(base: string): string[];
  isImportConfigPath(relPath: string): boolean;
  parseJsonc(text: string): string | null;
  shortName(kind: string, qualifiedName: string): string;
  resolveImport(fromFile: string, spec: string | null, files: string[]): string | null;
  resolvePythonImport(fromFile: string, spec: string | null, files: string[]): string | null;
  settingName(path: string[]): string;
  resolveEdgeSets(): string;
};

export const addon = (): ResolveAddon => createRequire(import.meta.url)(nativeAddonPath()) as ResolveAddon;

/** The TypeScript resolver's answers: each reference resolved, then a call's state, in order. */
export function typeScriptAnswers(input: ResolveInput): ResolveAnswer {
  const resolver = new Resolver(input.candidates, input.pending, new ImportConfig(new Map(input.configs)), new Map(input.exports), new Set(input.treeFiles));
  const answers = input.references.map(({ from, edge }) => {
    const target = resolver.resolve(from, edge);
    return { target, state: edge.call === 1 ? callState(resolver, from, edge, target) : null };
  });
  return { answers, unresolvedImports: resolver.unresolvedImports };
}

/** The Rust resolver's answers to the same input. */
export const nativeAnswers = (input: ResolveInput): ResolveAnswer => JSON.parse(addon().resolveReferences(JSON.stringify(input))) as ResolveAnswer;

/** The repo's files with the extraction the Rust build gives each, as the build plans them. */
export type Planned = { path: string; extraction: Extraction | null };

/** The extraction of each file in a language rust/extract ports; null for any other file. */
export function planFiles(files: ReadonlyMap<string, string>): Planned[] {
  return [...files].map(([path, text]) => {
    const language = languageOf(path, () => text);
    if (language === null) return { path, extraction: null };
    try {
      return { path, extraction: extractFileNative(language, path, text) };
    } catch {
      // A language the Rust build does not port yet: the file has no extraction in either half.
      return { path, extraction: null };
    }
  });
}

/**
 * The resolver's input as buildLayer in src/build.ts makes it: a candidate for each named symbol
 * a reference may end at, every reference but a macro's as pending, the config files and each
 * file's exports. The references asked are all of them, in the files' order.
 */
export function resolveInput(files: ReadonlyMap<string, string>, planned: Planned[] = planFiles(files)): ResolveInput {
  const candidates: Candidate[] = [];
  const pending: Reference[] = [];
  const references: Reference[] = [];
  const exports: [string, ExtractedExport[]][] = [];
  let offset = 0;
  for (const { path: file, extraction } of planned) {
    if (extraction === null) continue;
    if (extraction.exports) exports.push([file, extraction.exports]);
    extraction.symbols.forEach((s, index) => {
      if (s.unnamed !== 1 && s.reach !== "none") {
        const parent = s.reach === "nested" && s.parent !== undefined ? extraction.symbols[s.parent] : undefined;
        candidates.push({
          id: offset + index,
          path: file,
          kind: s.kind,
          qualified_name: s.qualified_name,
          line: s.start_line,
          ...(s.reach ? { reach: s.reach } : {}),
          ...(parent ? { within: [parent.start_line, parent.end_line] as [number, number] } : {}),
          ...(s.parent !== undefined ? { parent: offset + s.parent } : {}),
          ...(s.makesObjects === 1 ? { makesObjects: 1 as const } : {}),
          ...(s.bases ? { bases: s.bases } : {}),
          ...(s.fields ? { fields: s.fields } : {}),
        });
      }
    });
    offset += extraction.symbols.length;
    for (const edge of extraction.edges) {
      references.push({ from: file, edge });
      if (edge.inMacro !== 1) pending.push({ from: file, edge });
    }
  }
  const configs = [...files].filter(([path]) => isImportConfigPath(path));
  return { candidates, pending, configs, exports, treeFiles: [...files.keys()], references };
}

/** The candidate a target names, by its id. */
export const candidateOf = (input: ResolveInput, target: ResolvedTarget | null): Candidate | undefined =>
  target === null ? undefined : input.candidates.find((c) => c.id === target.dst);

/**
 * Where each reference named `name` written in `from` resolved, as `path:qualified_name` (or null),
 * with its call state: what a test asserts to show its case is present.
 */
export function answersFor(input: ResolveInput, answer: ResolveAnswer, from: string, name: string): { to: string | null; state: CallState | null }[] {
  return input.references.flatMap(({ from: file, edge }, i) => {
    if (file !== from || edge.dst_name !== name) return [];
    const target = candidateOf(input, answer.answers[i]!.target);
    return [{ to: target ? `${target.path}:${target.qualified_name}` : null, state: answer.answers[i]!.state }];
  });
}
