// What the tests of the Rust resolver share (docs/RUST_MIGRATION.md, "Step 2: the build, by name"),
// whose answers are frozen from the deleted TypeScript `Resolver` of src/resolve.ts: the resolver's
// inputs built from a repo's files as the build builds them, each file read by the language module
// the native `fileChoice` names, and the Rust resolver's answers through the addon.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CallState } from "../../../src/index.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";

/** A file's extraction, as the addon gives it. */
export type Extraction = ReturnType<typeof extractFileNative>;
export type ExtractedEdge = Extraction["edges"][number];
export type ExtractedExport = NonNullable<Extraction["exports"]>[number];

/** A symbol a reference may end at, as the resolver takes it (src/resolve.ts's Candidate, deleted). */
export type Candidate = {
  id: number;
  path: string;
  kind: string;
  qualified_name: string;
  reach?: "nested" | "member";
  within?: [number, number];
  parent?: number;
  line?: number;
  makesObjects?: 1;
  bases?: readonly string[];
  fields?: readonly string[];
};

/** Where a reference resolved to, and why (src/resolve.ts's ResolvedTarget, deleted). */
export type ResolvedTarget = { dst: number; how: "exact" | "name" };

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
  fileChoice(repo: string, ref?: string): string;
};

export const addon = (): ResolveAddon => createRequire(import.meta.url)(nativeAddonPath()) as ResolveAddon;


/** The Rust resolver's answers to the same input. */
export const nativeAnswers = (input: ResolveInput): ResolveAnswer => JSON.parse(addon().resolveReferences(JSON.stringify(input))) as ResolveAnswer;

/** The repo's files with the extraction the Rust build gives each, as the build plans them. */
export type Planned = { path: string; extraction: Extraction | null };

/** The language module the native `fileChoice` names for each file of a repo holding `files` in one commit. */
export function modulesOf(files: ReadonlyMap<string, string>): Map<string, string | null> {
  const dir = mkdtempSync(path.join(tmpdir(), "resolve-modules-"));
  try {
    const git = (...args: string[]): void => {
      const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
      if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    };
    git("init", "-q", "-b", "main");
    for (const [file, text] of files) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "files");
    const choice = JSON.parse(addon().fileChoice(dir)) as { files: { path: string; module: string | null }[] };
    return new Map(choice.files.map((f) => [f.path, f.module]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The extraction of each file in a language rust/extract ports, by the module `modules` names; null for any other file. */
export function planFiles(files: ReadonlyMap<string, string>, modules: ReadonlyMap<string, string | null> = modulesOf(files)): Planned[] {
  return [...files].map(([path, text]) => {
    const language = modules.get(path) ?? null;
    if (language === null) return { path, extraction: null };
    try {
      return { path, extraction: extractFileNative(language, path, text) };
    } catch {
      // A language the Rust build does not port yet: the file has no extraction.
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
    // The value of a Rust module's item is a row of its file, and its candidate's id here.
    const of = offset;
    const placed = (e: ExtractedExport): ExtractedExport => (e.kind === "item" && typeof e.is === "object" && "value" in e.is ? { ...e, is: { value: of + e.is.value } } : e);
    if (extraction.exports) exports.push([file, extraction.exports.map(placed)]);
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
  const configs = [...files].filter(([path]) => addon().isImportConfigPath(path));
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
