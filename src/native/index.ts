// The Node-API addon of the Rust core (rust/, docs/RUST_MIGRATION.md), built by `bun run
// build:native`. Each export is the Rust twin of a TypeScript lookup; the package's exports
// (src/native/package.ts) call them under the TypeScript names. The lookups live in the plain crate
// rust/read; the addon keeps each graph.db open across calls and opens it again once the indexer has
// replaced or rewritten the file. The addon is loaded from a local build first (development), then
// from this platform's package (npm/<target>), the way @swc/core ships its binaries. Each platform
// package is required by its name written out, as napi-rs's generated loader does, so a bundler
// follows it: `bun build --compile` embeds the addon of the target it compiles for.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DeadCodeAnswer, DeadCodeOptions } from "../types.ts";
import type { UnresolvedCalls, UnresolvedOptions } from "../types.ts";
import type { ImpactAnswer, PathAnswer, TestsForAnswer } from "../types.ts";
import type { LanguageCount } from "../types.ts";
import type { Hit, lookupSymbol, MapResult, NearName, ScopeResult } from "../types.ts";
import type { statsLines, statsOf } from "../types.ts";
import type { Area, Concept } from "../types.ts";
import type * as format from "../types.ts";
import { TOOL_ANSWER_CAP } from "./constants.ts";
import type { notReadLines, notReadSummary } from "../types.ts";
import { platformPackage, platformTarget, type PlatformTarget } from "./platform.ts";

/** The areas a search looks in (`area`, with the areas nested in it) and leaves out (`skip`), as tmb's tools give them. */
export type AreaOptions = { area?: string; skip?: string[] };

/** What a map is asked: the dir it starts at (the root when absent) and how many levels it shows (2 when absent). */
export type MapOptions = { path?: string; depth?: number };

/** What a scope is asked: the objective, the anchors, the search's `k` (8 when absent), and the areas to look in and leave out. */
export type ScopeOptions = { objective: string; anchors: string[]; k?: number } & AreaOptions;

/** What an impact is asked besides the name, as `impact` takes it. */
export type ImpactOptions = { path?: string; maxDepth?: number; may?: boolean; limit?: number; offset?: number };

/** What `lookupSymbol` answers: cards, or the calls to an undefined name, or the nearest names. */
export type SymbolLookup = ReturnType<typeof lookupSymbol>;

/** What `statsOf` answers for a layer. */
export type Stats = ReturnType<typeof statsOf>;

/** What a dead-code listing is asked: `DeadCodeOptions` with the areas its filter is built from in place of the filter. */
export type DeadCodeNativeOptions = Omit<DeadCodeOptions, "filter"> & AreaOptions;

type NativeAddon = {
  languageCounts(dbFile: string, layer: string): LanguageCount[];
  stats(dbFile: string, layer: string): Stats;
  find(dbFile: string, layer: string, query: string, k?: number, areas?: AreaOptions): Hit[];
  nearestNames(dbFile: string, layer: string, query: string, areas?: AreaOptions): NearName[];
  lookupSymbol(dbFile: string, layer: string, name: string, path?: string): SymbolLookup;
  projectMap(dbFile: string, layer: string, options: MapOptions): MapResult;
  scope(dbFile: string, layer: string, options: ScopeOptions): ScopeResult;
  impact(dbFile: string, layer: string, name: string, options?: ImpactOptions): ImpactAnswer;
  testsFor(dbFile: string, layer: string, names: string[]): TestsForAnswer;
  callPaths(dbFile: string, layer: string, from: string, to: string, maxDepth?: number): PathAnswer;
  unresolvedCalls(dbFile: string, layer: string, options?: UnresolvedOptions): UnresolvedCalls;
  deadCode(dbFile: string, layer: string, options?: DeadCodeNativeOptions): DeadCodeAnswer;
};

/** This module's folder: src/native, or the folder the package's bundle lies in. */
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Where a local build of the addon for this platform and architecture lies: src/native/code-graph.<platform>-<arch>.node. */
export function nativeAddonPath(platform: string = process.platform, arch: string = process.arch): string {
  return path.join(HERE, `code-graph.${platform}-${arch}.node`);
}

/**
 * The places the addon is looked for, in order: a local build beside this module, or beside
 * src/native/index.ts when this module is the package's bundle in dist/; then this platform's package.
 */
export function addonCandidates(here: string = HERE, platform: string = process.platform, arch: string = process.arch): { local: string[]; packageName: string | null } {
  const name = `code-graph.${platform}-${arch}.node`;
  return { local: [path.join(here, name), path.join(here, "..", "src", "native", name)], packageName: platformPackage(platform, arch) };
}

let addon: NativeAddon | null = null;

/** The addon, loaded once, with JavaScript's environment given to it before each call. */
function loadAddon(): NativeAddon {
  const loaded = loadAddonOnce();
  syncEnvironment(loaded);
  return loaded;
}

function loadAddonOnce(): NativeAddon {
  if (addon) return addon;
  const { local } = addonCandidates();
  const built = local.find((file) => existsSync(file));
  if (built !== undefined) {
    addon = createRequire(import.meta.url)(built) as NativeAddon;
    return addon;
  }
  const target = platformTarget();
  if (target === null) {
    throw new Error(`the code graph has no native build for ${process.platform}-${process.arch}; build it from source with \`bun run build:native\``);
  }
  try {
    addon = requirePlatformPackage(target.target) as NativeAddon;
  } catch (error) {
    throw new Error(`the code graph's native addon for ${process.platform}-${process.arch} is not installed: @trustmybot/code-graph-${target.target} did not load (${(error as Error).message}); reinstall @trustmybot/code-graph with its optional dependencies, or run \`bun run build:native\` in a checkout`);
  }
  return addon;
}

/**
 * The platform package of `target`, each required by its literal name so a bundler sees the require
 * and embeds the package's addon (tests/unit/native/packaging.test.ts holds the list to PLATFORM_TARGETS).
 * The requires sit in a try so a bundler leaves the other targets' packages, not installed, to run time.
 */
export function requirePlatformPackage(target: PlatformTarget["target"]): unknown {
  try {
    switch (target) {
      case "darwin-arm64":
        return require("@trustmybot/code-graph-darwin-arm64");
      case "darwin-x64":
        return require("@trustmybot/code-graph-darwin-x64");
      case "linux-x64-gnu":
        return require("@trustmybot/code-graph-linux-x64-gnu");
      case "linux-arm64-gnu":
        return require("@trustmybot/code-graph-linux-arm64-gnu");
      case "linux-x64-musl":
        return require("@trustmybot/code-graph-linux-x64-musl");
      case "win32-x64-msvc":
        return require("@trustmybot/code-graph-win32-x64-msvc");
    }
  } catch (error) {
    throw error;
  }
}

/** The environment the addon was last given, as JSON; null until the first call. */
let environmentGiven: string | null = null;

/**
 * Gives the addon JavaScript's environment when it changed since the last call. On Bun,
 * `process.env` is a copy the C environment never sees, so the Rust code would read the
 * environment the process started with; on Node, `process.env` writes through by itself.
 */
function syncEnvironment(loaded: NativeAddon): void {
  if (process.versions.bun === undefined) return;
  const environment = JSON.stringify(process.env);
  if (environment === environmentGiven) return;
  (loaded as unknown as { syncEnvironment(environment: Record<string, string>): void }).syncEnvironment(JSON.parse(environment) as Record<string, string>);
  environmentGiven = environment;
}

/** The addon itself, loaded once, for the package's exports that call its methods by their own names. */
export function nativeAddon(): Record<string, (...args: never[]) => unknown> {
  return loadAddon() as unknown as Record<string, (...args: never[]) => unknown>;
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
 * with the filter areaFilter and symbolAreaFilter build from `areas`, none when it is absent.
 * `k` (10 when absent) is clamped to 1..FIND_MAX and must be a whole number; an area the graph
 * lacks throws in the words of UnknownAreaError.
 */
export function findNative(dbFile: string, layer: string, query: string, k?: number, areas?: AreaOptions): Hit[] {
  return loadAddon().find(dbFile, layer, query, k, areas);
}

/**
 * Up to five symbols of `layer` whose names are nearest `query`: the Rust twin of `nearestNames`
 * with the filter of `areas`, none when it is absent; an area the graph lacks throws as findNative does.
 */
export function nearestNamesNative(dbFile: string, layer: string, query: string, areas?: AreaOptions): NearName[] {
  return loadAddon().nearestNames(dbFile, layer, query, areas);
}

/**
 * Cards for every symbol of `layer` named `name` (or the file at that path), at most ten, from graph.db
 * at `dbFile` opened read-only: the Rust twin of `lookupSymbol`. With none, the calls to that name as
 * `callsTo`, else the nearest names as `nearest`; a graph of another schema throws as statsNative does.
 */
export function lookupSymbolNative(dbFile: string, layer: string, name: string, path?: string): SymbolLookup {
  return loadAddon().lookupSymbol(dbFile, layer, name, path);
}

/**
 * The dirs and files of `layer` under `options.path`, `options.depth` levels deep, from graph.db at
 * `dbFile` opened read-only: the Rust twin of `projectMap`, cut at MAP_MAX_NODES as it cuts.
 */
export function projectMapNative(dbFile: string, layer: string, options: MapOptions = {}): MapResult {
  return loadAddon().projectMap(dbFile, layer, options);
}

/**
 * The files in scope for a task in `layer` of graph.db at `dbFile`, opened read-only: the Rust twin of
 * `scope` with the filter src/mcp/tools.ts builds from `area` and `skip`, none when neither is given.
 * An area the graph lacks throws as findNative does; `k` must be a whole number.
 */
export function scopeNative(dbFile: string, layer: string, options: ScopeOptions): ScopeResult {
  return loadAddon().scope(dbFile, layer, options);
}

/**
 * The callers of the symbol `name` in `layer` of graph.db at `dbFile`, opened read-only, at every depth,
 * a page of them by `offset` and `limit`, and the tests that cover it: the Rust twin of `impact`. With
 * `may`, the callers reached only through may edges come apart; a name that resolves to no single
 * symbol answers its miss.
 */
export function impactNative(dbFile: string, layer: string, name: string, options: ImpactOptions = {}): ImpactAnswer {
  return loadAddon().impact(dbFile, layer, name, options);
}

/**
 * The tests to run for a change to the symbols `names` in `layer` of graph.db at `dbFile`, opened
 * read-only: the Rust twin of `testsFor`, the names that resolve to no single symbol as misses.
 */
export function testsForNative(dbFile: string, layer: string, names: readonly string[]): TestsForAnswer {
  return loadAddon().testsFor(dbFile, layer, [...names]);
}

/**
 * The call paths in `layer` of graph.db at `dbFile`, opened read-only, from `from` to `to`, shortest
 * first, at most `maxDepth` calls long (PATH_MAX_DEPTH when absent): the Rust twin of `callPaths`.
 */
export function callPathsNative(dbFile: string, layer: string, from: string, to: string, maxDepth?: number): PathAnswer {
  return loadAddon().callPaths(dbFile, layer, from, to, maxDepth);
}

/** What `unplacedFiles` answers: how many files of a layer are in no area, and the first of them. */
export type UnplacedFiles = { count: number; files: string[] };

/** The addon's lookups of code_graph_area_list and code_graph_concept_list. */
type KnowledgeAddon = {
  listAreas(dbFile: string): Area[];
  unplacedFiles(dbFile: string, layer: string, limit?: number): UnplacedFiles;
  listConcepts(dbFile: string, query?: string): Concept[];
  getConcept(dbFile: string, idOrName: string): Concept | null;
};

function knowledgeAddon(): KnowledgeAddon {
  return loadAddon() as NativeAddon & KnowledgeAddon;
}

/** Every area of graph.db at `dbFile`, opened read-only, the built-in one first, then by name: the Rust twin of listAreas. */
export function listAreasNative(dbFile: string): Area[] {
  return knowledgeAddon().listAreas(dbFile);
}

/**
 * The files of `layer` of graph.db at `dbFile`, opened read-only, that no area holds by pattern or
 * placement, and how many there are, at most `limit` listed (50 when absent): the Rust twin of unplacedFiles.
 */
export function unplacedFilesNative(dbFile: string, layer: string, limit?: number): UnplacedFiles {
  return knowledgeAddon().unplacedFiles(dbFile, layer, limit);
}

/** Every concept of graph.db at `dbFile`, opened read-only, or those holding each word of `query`, broken ones first: the Rust twin of listConcepts. */
export function listConceptsNative(dbFile: string, query?: string): Concept[] {
  return knowledgeAddon().listConcepts(dbFile, query);
}

/** The concept of graph.db at `dbFile`, opened read-only, whose id or name is `idOrName`, or null: the Rust twin of getConcept. */
export function getConceptNative(dbFile: string, idOrName: string): Concept | null {
  return knowledgeAddon().getConcept(dbFile, idOrName);
}

// The audits' lookups: their addon methods are typed here, apart from NativeAddon, so lookups added
// beside them merge without touching the same lines.
type AuditsAddon = {
  duplicates(dbFile: string, layer: string, options?: import("../types.ts").DuplicatesOptions): import("../types.ts").DuplicatesResult;
  areaEdges(dbFile: string, layer: string, options?: import("../types.ts").AreaEdgesOptions): import("../types.ts").AreaEdges;
};

const auditsAddon = (): NativeAddon & AuditsAddon => loadAddon() as NativeAddon & AuditsAddon;

/**
 * Groups of named symbols in `layer` of graph.db at `dbFile`, opened read-only, that look like copies:
 * the Rust twin of `duplicates`. An unknown kind or area throws in the words of UnknownKindError and
 * UnknownAreaError.
 */
export function duplicatesNative(
  dbFile: string,
  layer: string,
  options: import("../types.ts").DuplicatesOptions = {},
): import("../types.ts").DuplicatesResult {
  return auditsAddon().duplicates(dbFile, layer, options);
}

/**
 * The resolved calls and imports in `layer` of graph.db at `dbFile`, opened read-only, from one area
 * into another: the Rust twin of `areaEdges`. An unknown area throws in the words of UnknownAreaError,
 * a limit or offset out of range in the words of its RangeError.
 */
export function areaEdgesNative(
  dbFile: string,
  layer: string,
  options: import("../types.ts").AreaEdgesOptions = {},
): import("../types.ts").AreaEdges {
  return auditsAddon().areaEdges(dbFile, layer, options);
}

/**
 * The unresolved calls of `layer` of graph.db at `dbFile`, opened read-only, grouped by reason or
 * called name and paged: the Rust twin of `unresolvedCalls`. An unknown reason throws in the words
 * of UnknownReasonError, then an unknown area in those of UnknownAreaError.
 */
export function unresolvedCallsNative(dbFile: string, layer: string, options: UnresolvedOptions = {}): UnresolvedCalls {
  return loadAddon().unresolvedCalls(dbFile, layer, options);
}

/**
 * The dead code of `layer` of graph.db at `dbFile`, opened read-only: the Rust twin of `deadCode` with
 * the filter code_graph_dead builds from `area` and `skip`, none when neither is given. An unknown
 * area throws in the words of UnknownAreaError, then a layer built by an older extractor in those of
 * OlderExtractorError.
 */
export function deadCodeNative(dbFile: string, layer: string, options: DeadCodeNativeOptions = {}): DeadCodeAnswer {
  return loadAddon().deadCode(dbFile, layer, options);
}

type SettingsAddon = { extractSettings(language: string, path: string, text: string): string };

/**
 * The extraction of the settings file at `path` with text `text`, read as the settings format named
 * `language` (dotenv, ini, json, toml or yaml) by the Rust build (docs/RUST_MIGRATION.md, "Step 2:
 * the build, by name"): the Rust twin of `extractFile` for that format. An unknown format throws naming the formats.
 */
export function extractSettingsNative(language: string, path: string, text: string): import("../languages/contract.ts").Extraction {
  return JSON.parse((loadAddon() as NativeAddon & SettingsAddon).extractSettings(language, path, text));
}

/** The addon's text answers (src/cli/format.ts and the count lines it uses) and the answer cap (src/mcp/answer-cap.ts); each formatter takes the answer's JSON text. */
type TextAddon = {
  indexedLine(ref: string, stats: string): string;
  notReadSummary(notRead: string): string;
  capAnswer(text: string, inputFields: string[], cap?: number, offset?: number): string;
} & Record<
  "mapLines" | "findLines" | "cardLines" | "symbolLines" | "scopeLines" | "areaEdgesLines" | "unresolvedLines" | "duplicatesLines" | "deadLines" | "impactLines" | "testsForLines" | "pathLines" | "statsLines" | "notReadLines",
  (answer: string) => string[]
>;

function textAddon(): TextAddon {
  return loadAddon() as NativeAddon & TextAddon;
}

type Answer<F extends (...args: never[]) => unknown> = Parameters<F>[0];

/** The Rust twin of indexedLine: the headline of an index. */
export function indexedLineNative(ref: string, stats: Parameters<typeof format.indexedLine>[1]): string {
  return textAddon().indexedLine(ref, JSON.stringify(stats));
}

/** The Rust twin of notReadSummary. */
export function notReadSummaryNative(notRead: Answer<typeof notReadSummary>): string {
  return textAddon().notReadSummary(JSON.stringify(notRead));
}

/** The Rust twin of notReadLines. */
export function notReadLinesNative(note: Answer<typeof notReadLines>): string[] {
  return textAddon().notReadLines(JSON.stringify(note));
}

/** The Rust twin of statsLines. */
export function statsLinesNative(stats: Answer<typeof statsLines>): string[] {
  return textAddon().statsLines(JSON.stringify(stats));
}

/** The Rust twin of mapLines. */
export function mapLinesNative(answer: Answer<typeof format.mapLines>): string[] {
  return textAddon().mapLines(JSON.stringify(answer));
}

/** The Rust twin of findLines. */
export function findLinesNative(answer: Answer<typeof format.findLines>): string[] {
  return textAddon().findLines(JSON.stringify(answer));
}

/** The Rust twin of cardLines. */
export function cardLinesNative(card: Answer<typeof format.cardLines>): string[] {
  return textAddon().cardLines(JSON.stringify(card));
}

/** The Rust twin of symbolLines. */
export function symbolLinesNative(answer: Answer<typeof format.symbolLines>): string[] {
  return textAddon().symbolLines(JSON.stringify(answer));
}

/** The Rust twin of scopeLines. */
export function scopeLinesNative(answer: Answer<typeof format.scopeLines>): string[] {
  return textAddon().scopeLines(JSON.stringify(answer));
}

/** The Rust twin of areaEdgesLines. */
export function areaEdgesLinesNative(answer: Answer<typeof format.areaEdgesLines>): string[] {
  return textAddon().areaEdgesLines(JSON.stringify(answer));
}

/** The Rust twin of unresolvedLines. */
export function unresolvedLinesNative(answer: Answer<typeof format.unresolvedLines>): string[] {
  return textAddon().unresolvedLines(JSON.stringify(answer));
}

/** The Rust twin of duplicatesLines. */
export function duplicatesLinesNative(answer: Answer<typeof format.duplicatesLines>): string[] {
  return textAddon().duplicatesLines(JSON.stringify(answer));
}

/** The Rust twin of deadLines. */
export function deadLinesNative(answer: Answer<typeof format.deadLines>): string[] {
  return textAddon().deadLines(JSON.stringify(answer));
}

/** The Rust twin of impactLines. */
export function impactLinesNative(answer: Answer<typeof format.impactLines>): string[] {
  return textAddon().impactLines(JSON.stringify(answer));
}

/** The Rust twin of testsForLines. */
export function testsForLinesNative(answer: Answer<typeof format.testsForLines>): string[] {
  return textAddon().testsForLines(JSON.stringify(answer));
}

/** The Rust twin of pathLines. */
export function pathLinesNative(answer: Answer<typeof format.pathLines>): string[] {
  return textAddon().pathLines(JSON.stringify(answer));
}

/**
 * The Rust twin of capAnswer: `text` unchanged at or under `cap`, else cut to fit it with a note.
 * Of `input`, only a numeric `offset` shapes the answer, so only that crosses to Rust.
 */
export function capAnswerNative(text: string, inputFields: readonly string[] = [], cap: number = TOOL_ANSWER_CAP, input: Readonly<Record<string, unknown>> = {}): string {
  return textAddon().capAnswer(text, [...inputFields], cap, typeof input.offset === "number" ? input.offset : undefined);
}

type ExtractAddon = { extractFile(language: string, path: string, text: string): string };

/**
 * The extraction of the file at `path` with text `text`, read as the language named `language` by the
 * Rust build (docs/RUST_MIGRATION.md, "Step 2: the build, by name"): the Rust twin of `extractFile`
 * for the languages rust/extract ports (bash, perl, sql and the settings formats). Another language, or a
 * file the port cannot read yet, throws saying so.
 */
export function extractFileNative(language: string, path: string, text: string): import("../languages/contract.ts").Extraction {
  return JSON.parse((loadAddon() as NativeAddon & ExtractAddon).extractFile(language, path, text));
}

type SqlAddon = { extractSql(path: string, text: string): string };

/**
 * The extraction of the .sql file at `path` with text `text` by the Rust build (docs/RUST_MIGRATION.md,
 * "Step 2: the build, by name"): the Rust twin of `extractFile` for SQL.
 */
export function extractSqlNative(path: string, text: string): import("../languages/contract.ts").Extraction {
  return JSON.parse((loadAddon() as NativeAddon & SqlAddon).extractSql(path, text));
}

// The knowledge writes and reads of the planner's tools (docs/RUST_MIGRATION.md, "Step 4: the rest,
// and the switch"): the addon takes the actor and input as JSON text and answers JSON text, so each
// wrapper stringifies and parses, and a write runs in one transaction on graph.db at `dbFile`.
type KnowledgeWritesAddon = {
  upsertArea(dbFile: string, actor: string, input: string, commit: string): string;
  removeArea(dbFile: string, name: string): string;
  areasOf(dbFile: string, paths: string[]): string;
  mainAreasOfPaths(dbFile: string, paths: string[]): string[];
  areaFlags(dbFile: string, layer: string): string;
  listDatabases(dbFile: string): string;
  getDatabase(dbFile: string, idOrName: string): string;
  upsertDatabase(dbFile: string, actor: string, input: string): string;
  removeDatabase(dbFile: string, name: string): string;
  parseAnchor(text: string): string;
  proseLines(markdown: string): string;
};

type Knowledge = typeof import("../types.ts");

function knowledgeWritesAddon(): KnowledgeWritesAddon {
  return loadAddon() as NativeAddon & KnowledgeWritesAddon;
}

/** Writes an area on graph.db at `dbFile`, replacing the one of the same name and its placements: the Rust twin of upsertArea. */
export function upsertAreaNative(dbFile: string, actor: import("../types.ts").Actor, input: Parameters<Knowledge["upsertArea"]>[2], commit: string): ReturnType<Knowledge["upsertArea"]> {
  return JSON.parse(knowledgeWritesAddon().upsertArea(dbFile, JSON.stringify(actor), JSON.stringify(input), commit));
}

/** Removes an area of graph.db at `dbFile` by id or name: the Rust twin of removeArea. */
export function removeAreaNative(dbFile: string, name: string): ReturnType<Knowledge["removeArea"]> {
  return JSON.parse(knowledgeWritesAddon().removeArea(dbFile, name));
}

/** The areas of each path of graph.db at `dbFile`, its main area first: the Rust twin of areasOf. */
export function areasOfNative(dbFile: string, paths: readonly string[]): Map<string, string[]> {
  return new Map(JSON.parse(knowledgeWritesAddon().areasOf(dbFile, [...paths])) as [string, string[]][]);
}

/** The main area of each base-layer file at or under the paths, each once: the Rust twin of mainAreasOfPaths. */
export function mainAreasOfPathsNative(dbFile: string, paths: readonly string[]): string[] {
  return knowledgeWritesAddon().mainAreasOfPaths(dbFile, [...paths]);
}

/** How many files of `layer` are in no area, and the areas broken or for review: the Rust twin of areaFlags. */
export function areaFlagsNative(dbFile: string, layer: string): ReturnType<Knowledge["areaFlags"]> {
  return JSON.parse(knowledgeWritesAddon().areaFlags(dbFile, layer));
}

/** The named databases of graph.db at `dbFile`, by name: the Rust twin of listDatabases. */
export function listDatabasesNative(dbFile: string): ReturnType<Knowledge["listDatabases"]> {
  return JSON.parse(knowledgeWritesAddon().listDatabases(dbFile));
}

/** The named database of graph.db at `dbFile` whose id or name is `idOrName`, or null: the Rust twin of getDatabase. */
export function getDatabaseNative(dbFile: string, idOrName: string): ReturnType<Knowledge["getDatabase"]> {
  return JSON.parse(knowledgeWritesAddon().getDatabase(dbFile, idOrName));
}

/** Writes a named database on graph.db at `dbFile`, replacing the one of the same name: the Rust twin of upsertDatabase. */
export function upsertDatabaseNative(dbFile: string, actor: import("../types.ts").Actor, input: Parameters<Knowledge["upsertDatabase"]>[2]): ReturnType<Knowledge["upsertDatabase"]> {
  return JSON.parse(knowledgeWritesAddon().upsertDatabase(dbFile, JSON.stringify(actor), JSON.stringify(input)));
}

/** Removes a named database of graph.db at `dbFile` by name or id: the Rust twin of removeDatabase. */
export function removeDatabaseNative(dbFile: string, name: string): ReturnType<Knowledge["removeDatabase"]> {
  return JSON.parse(knowledgeWritesAddon().removeDatabase(dbFile, name));
}

/** `path` or `path#QualifiedName`, both trimmed: the Rust twin of parseAnchor. */
export function parseAnchorNative(text: string): ReturnType<Knowledge["parseAnchor"]> {
  return JSON.parse(knowledgeWritesAddon().parseAnchor(text));
}

/** The lines of markdown outside fenced code blocks, with their 1-based numbers: the Rust twin of proseLines. */
export function proseLinesNative(markdown: string): ReturnType<Knowledge["proseLines"]> {
  return JSON.parse(knowledgeWritesAddon().proseLines(markdown));
}

/** Writes a concept on graph.db at `dbFile` when its anchors and design page are found at `at`: the Rust twin of upsertConcept. */
export function upsertConceptNative(dbFile: string, actor: import("../types.ts").Actor, input: Parameters<Knowledge["upsertConcept"]>[2], at: { repoDir: string; commit: string }): ReturnType<Knowledge["upsertConcept"]> {
  return JSON.parse((loadAddon() as unknown as { upsertConcept(dbFile: string, actor: string, input: string, repoDir: string, commit: string): string }).upsertConcept(dbFile, JSON.stringify(actor), JSON.stringify(input), at.repoDir, at.commit));
}

type LanesAddon = {
  laneOf(path: string): import("../types.ts").Lane;
  areasOfSymbols(dbFile: string, layer: string, symbols: string): string[][];
  lanesOfSymbols(dbFile: string, layer: string, symbols: string): import("../types.ts").Lane[];
};

const lanesAddon = (): LanesAddon => loadAddon() as unknown as LanesAddon;

/** "test" or "product" for a path by the test rule alone: the Rust twin of laneOf. */
export function laneOfNative(path: string): import("../types.ts").Lane {
  return lanesAddon().laneOf(path);
}

/** The areas of each symbol of `layer` of graph.db at `dbFile`, in the order given, its main area first: the Rust twin of areasOfSymbols. */
export function areasOfSymbolsNative(dbFile: string, layer: string, symbols: readonly import("../types.ts").Placement[]): string[][] {
  return lanesAddon().areasOfSymbols(dbFile, layer, JSON.stringify(symbols));
}

/** The lane of each symbol of `layer` of graph.db at `dbFile`, in the order given: the Rust twin of lanesOfSymbols. */
export function lanesOfSymbolsNative(dbFile: string, layer: string, symbols: readonly import("../types.ts").Placement[]): import("../types.ts").Lane[] {
  return lanesAddon().lanesOfSymbols(dbFile, layer, JSON.stringify(symbols));
}

// The rest of src/index.ts's knowledge, tooling and git exports (docs/RUST_MIGRATION.md, "Step 4:
// the rest, and the switch"): an object crosses as JSON text, and a filter TypeScript gives as a
// function is a handle in the addon whose method the returned function calls.
type RestAddon = {
  areaFilter(dbFile: string, layer: string, area?: string, skip?: string[]): { keepsPath(path: string): boolean; keepsSymbol(path: string, qualifiedName: string): boolean } | null;
  placementText(path: string, qualifiedName: string): string;
  conceptsOn(dbFile: string, paths: string[]): string;
  getArea(dbFile: string, idOrName: string): string;
  databaseOfPath(databases: string): { ownerOf(path: string): string | null };
  databaseDiagram(dbFile: string, layer: string, database?: string): string;
  databaseOverview(dbFile: string, layer: string): string;
  diagramMermaid(diagram: string): string;
  resolveCommit(repoDir: string, ref: string): string | null;
  hasNoCommit(repoDir: string): boolean;
  baseCommit(repoDir: string, baseBranch: string): string | null;
  stillBuiltWith(repoDir: string, recorded: string | null, places?: string, env?: string): boolean;
  installsOff(stateDir: string): boolean;
  programStateDir(name?: string, env?: string, platform?: string): string;
  isUnresolvedCallReason(reason: string): boolean;
  normalizeSignature(signature: string, lang?: string): string | null;
  languageNamed(name: string): string;
};

const restAddon = (): RestAddon => loadAddon() as unknown as RestAddon;

type Placement = import("../types.ts").Placement;
type Diagrams = typeof import("../types.ts");

/** A filter over the paths of `layer` of graph.db at `dbFile`: only the files in `area` (with its nested areas), none in `skip`; null when neither is asked: the Rust twin of areaFilter. */
export function areaFilterNative(dbFile: string, layer: string, options: AreaOptions): ((path: string) => boolean) | null {
  const filter = restAddon().areaFilter(dbFile, layer, options.area, options.skip);
  return filter === null ? null : (path) => filter.keepsPath(path);
}

/** A filter over the symbols of `layer` of graph.db at `dbFile` by their own areas; null when neither `area` nor `skip` is asked: the Rust twin of symbolAreaFilter. */
export function symbolAreaFilterNative(dbFile: string, layer: string, options: AreaOptions): ((symbol: Placement) => boolean) | null {
  const filter = restAddon().areaFilter(dbFile, layer, options.area, options.skip);
  return filter === null ? null : (symbol) => filter.keepsSymbol(symbol.path, symbol.qualifiedName);
}

/** `path#QualifiedName`: the Rust twin of placementText. */
export function placementTextNative(placement: Placement): string {
  return restAddon().placementText(placement.path, placement.qualifiedName);
}

/** The concepts of graph.db at `dbFile` anchored to any of `paths`, by name: the Rust twin of conceptsOn. */
export function conceptsOnNative(dbFile: string, paths: readonly string[]): Concept[] {
  return JSON.parse(restAddon().conceptsOn(dbFile, [...paths]));
}

/** The area of graph.db at `dbFile` whose id or name is `idOrName`, or null: the Rust twin of getArea. */
export function getAreaNative(dbFile: string, idOrName: string): Area | null {
  return JSON.parse(restAddon().getArea(dbFile, idOrName));
}

/** The database each path's statements belong to, or null: the Rust twin of databaseOfPath. */
export function databaseOfPathNative(databases: readonly import("../types.ts").NamedDatabase[]): (path: string) => string | null {
  const owner = restAddon().databaseOfPath(JSON.stringify(databases));
  return (path) => owner.ownerOf(path);
}

/** The diagram of `layer`'s tables of graph.db at `dbFile` in the named database, or in none: the Rust twin of databaseDiagram. */
export function databaseDiagramNative(dbFile: string, layer: string, database?: string): ReturnType<Diagrams["databaseDiagram"]> {
  return JSON.parse(restAddon().databaseDiagram(dbFile, layer, database));
}

/** The named databases of graph.db at `dbFile` with their tables at `layer`, and the tables in none: the Rust twin of databaseOverview. */
export function databaseOverviewNative(dbFile: string, layer: string): ReturnType<Diagrams["databaseOverview"]> {
  return JSON.parse(restAddon().databaseOverview(dbFile, layer));
}

/** A diagram as Mermaid `erDiagram` text: the Rust twin of diagramMermaid. */
export function diagramMermaidNative(diagram: Parameters<Diagrams["diagramMermaid"]>[0]): string {
  return restAddon().diagramMermaid(JSON.stringify(diagram));
}

/** The commit a ref names in the repo at `repoDir`, or null: the Rust twin of resolveCommit. */
export function resolveCommitNative(repoDir: string, ref: string): string | null {
  return restAddon().resolveCommit(repoDir, ref);
}

/** Whether the git repository at `repoDir` has no commit yet: the Rust twin of hasNoCommit. */
export function hasNoCommitNative(repoDir: string): boolean {
  return restAddon().hasNoCommit(repoDir);
}

/** The newest commit of the base branch, local or origin's, or null: the Rust twin of baseCommit. */
export function baseCommitNative(repoDir: string, baseBranch: string): string | null {
  return restAddon().baseCommit(repoDir, baseBranch);
}

/**
 * Whether what a type-based layer was built with is what it would be built with now: the Rust twin
 * of stillBuiltWith, the machine's places read from this process's environment as JavaScript sees
 * it when none are given. Python's tool is Pyrefly here, where the TypeScript's is pyright, so a
 * record of either answers false on the other side.
 */
export function stillBuiltWithNative(repoDir: string, recorded: string | null, places?: import("../types.ts").CopyPlaces): boolean {
  return places === undefined ? restAddon().stillBuiltWith(repoDir, recorded, undefined, JSON.stringify(process.env)) : restAddon().stillBuiltWith(repoDir, recorded, JSON.stringify(places));
}

/** Whether the machine's tool settings in `stateDir` turn installs off: the Rust twin of installsOff. */
export function installsOffNative(stateDir: string): boolean {
  return restAddon().installsOff(stateDir);
}

/** Where a program keeps its machine-wide state: the Rust twin of programStateDir, with the same defaults (the environment as JavaScript sees it). */
export function programStateDirNative(name?: string, env: NodeJS.ProcessEnv = process.env, platform?: string): string {
  return restAddon().programStateDir(name, JSON.stringify(env), platform);
}

/** Whether an unresolved call can have this reason: the Rust twin of isUnresolvedCallReason. */
export function isUnresolvedCallReasonNative(reason: string): boolean {
  return restAddon().isUnresolvedCallReason(reason);
}

/** The signature with its head and parameter names set aside, or null: the Rust twin of normalizeSignature. */
export function normalizeSignatureNative(signature: string, lang?: string): string | null {
  return restAddon().normalizeSignature(signature, lang);
}

/** The language module named `name` by the fields that choose its files (`name`, `linguist`, `endings`, `dialects`), or null: the Rust twin of languageNamed. */
export function languageNamedNative(name: string): { name: string; linguist: string[]; endings: string[]; dialects?: string[] } | null {
  return JSON.parse(restAddon().languageNamed(name));
}

// The MCP library and the symbol, call and layer reads (docs/RUST_MIGRATION.md, "Step 4: the rest,
// and the switch"): the tools answer from the MCP server of rust/cli, the one the standalone binary serves.

/** The addon's exports for the MCP library and the reads of this section, their answers JSON text or plain objects. */
type McpAddon = {
  GraphSession: new (repo: string, source?: { db?: string; layer?: string }) => NativeGraphSession;
  toolsJson(): string;
  serveStdio(repo: string): Promise<void>;
  unresolvedCallsOf(dbFile: string, layer: string): import("../types.ts").UnresolvedCallCount[];
  callerFilesOf(dbFile: string, layer: string, ids: number[], excluded: string[]): [number, import("../types.ts").CallerFile[]][];
  symbolCard(dbFile: string, layer: string, row: string): import("../types.ts").SymbolCard;
  symbolsInFile(dbFile: string, layer: string, path: string): import("../types.ts").SpanSymbol[];
  recordMiss(dbFile: string, actor: string, lookup: string, query: string, detail?: string): void;
  layerNotRead(dbFile: string, layer: string): import("../types.ts").NotRead;
  notReadNote(dbFile: string, layer: string, asked?: string): import("../types.ts").NotReadNote;
  layerNoteParts(column: string | null): string[];
  layerInformationalNoteParts(strategyNote: string | null, actionableNote: string | null): string[];
  newerGraphRefusal(file: string, version: number, program?: string): string;
  graphDbPath(projectDir: string, repo?: string | null, dataDir?: string): string;
  taskLayer(taskId: string): string;
  featureLayer(featureId: string): string;
};

/** The addon's GraphSession: tools listed and answered as JSON text, and one JSON-RPC line answered as the server answers it. */
type NativeGraphSession = { listTools(): string; call(name: string, args?: string): string; handle(line: string): string | null };

const mcpAddon = (): McpAddon => loadAddon() as unknown as McpAddon;

type Tool = import("@modelcontextprotocol/sdk/types.js").Tool;
type CallToolResult = import("@modelcontextprotocol/sdk/types.js").CallToolResult;
type Transport = import("@modelcontextprotocol/sdk/shared/transport.js").Transport;
type JSONRPCMessage = Parameters<Transport["send"]>[0];
type GraphSource = import("../types.ts").GraphSource;

/**
 * `GraphSession` of src/mcp/server.ts in Rust: the tools of one repo, from its own graph at the base layer
 * unless `source` names another graph database (open, or by path) and the layer to answer from. The
 * session keeps each graph file open across calls, and opens it again once it is rebuilt.
 */
export class GraphSessionNative {
  private readonly session: NativeGraphSession;

  constructor(
    readonly repo: string,
    readonly source: GraphSource = {},
  ) {
    const db = source.db === undefined ? undefined : typeof source.db === "string" ? source.db : source.db.filename;
    this.session = new (mcpAddon().GraphSession)(repo, { db, layer: source.layer });
  }

  /** The tools to list now, ordered by group, as `GraphSession.listTools` lists them. */
  listTools(): Tool[] {
    return JSON.parse(this.session.listTools());
  }

  /** The answer of the tool `name` to `args`, as `GraphSession.call` answers. */
  async call(name: string, args: Record<string, unknown> | undefined): Promise<CallToolResult> {
    return JSON.parse(this.session.call(name, args === undefined ? undefined : JSON.stringify(args)));
  }

  /** The response to one JSON-RPC message, as the server sends it; null for a message it leaves unanswered. */
  handle(message: JSONRPCMessage): JSONRPCMessage | null {
    const response = this.session.handle(JSON.stringify(message));
    return response === null ? null : JSON.parse(response);
  }
}

/** `TOOLS` of src/mcp/tools.ts as Rust holds them: each tool by name with its group, description and input schema. */
export type NativeTools = Record<string, { group: import("../types.ts").ToolGroup; description: string; inputSchema: import("../types.ts").ReadTool["inputSchema"] }>;

/** `TOOLS` of src/mcp/tools.ts, from Rust: the same tools, names, groups, descriptions and input schemas, in the same order. */
export function toolsNative(): NativeTools {
  return JSON.parse(mcpAddon().toolsJson());
}

/** The server `createServerNative` makes: connected to one transport, it answers each message there until either side closes it. */
export type NativeServer = {
  connect(transport: Transport): Promise<void>;
  close(): Promise<void>;
  onclose?: () => void;
};

/** `createServer(repo)` in Rust: the server for one repo's tools, not yet connected to a transport. */
export function createServerNative(repo: string): NativeServer {
  const session = new GraphSessionNative(repo);
  let connected: Transport | undefined;
  const server: NativeServer = {
    async connect(transport: Transport): Promise<void> {
      connected = transport;
      transport.onmessage = (message) => {
        const response = session.handle(message);
        if (response !== null) void transport.send(response);
      };
      transport.onclose = () => {
        connected = undefined;
        server.onclose?.();
      };
      await transport.start();
    },
    async close(): Promise<void> {
      await connected?.close();
    },
  };
  return server;
}

/** `serveTools(repo, transport)` in Rust: serves the repo's tools on `transport`, on stdin and stdout from Rust unless given, until it closes. */
export async function serveToolsNative(repo: string, transport?: Transport): Promise<void> {
  if (transport === undefined) return mcpAddon().serveStdio(repo);
  const server = createServerNative(repo);
  const closed = new Promise<void>((resolve) => {
    server.onclose = resolve;
  });
  await server.connect(transport);
  await closed;
}

/** `unresolvedCallsOf(db, layer)` in Rust, on the graph at `dbFile`. */
export function unresolvedCallsOfNative(dbFile: string, layer: string): import("../types.ts").UnresolvedCallCount[] {
  return mcpAddon().unresolvedCallsOf(dbFile, layer);
}

/** `callerFilesOf(db, layer, ids, excluded)` in Rust, on the graph at `dbFile`. */
export function callerFilesOfNative(dbFile: string, layer: string, ids: readonly number[], excluded: ReadonlySet<string>): Map<number, import("../types.ts").CallerFile[]> {
  return new Map(mcpAddon().callerFilesOf(dbFile, layer, [...ids], [...excluded]));
}

/** `symbolCard(db, layer, row)` in Rust, on the graph at `dbFile`. */
export function symbolCardNative(dbFile: string, layer: string, row: Parameters<typeof import("../types.ts").symbolCard>[2]): import("../types.ts").SymbolCard {
  return mcpAddon().symbolCard(dbFile, layer, JSON.stringify(row));
}

/** `symbolsInFile(db, layer, path)` in Rust, on the graph at `dbFile`. */
export function symbolsInFileNative(dbFile: string, layer: string, path: string): import("../types.ts").SpanSymbol[] {
  return mcpAddon().symbolsInFile(dbFile, layer, path);
}

/** `recordMiss(db, actor, lookup, query, detail)` in Rust, on the graph at `dbFile`. */
export function recordMissNative(dbFile: string, actor: import("../types.ts").Actor, lookup: string, query: string, detail = ""): void {
  mcpAddon().recordMiss(dbFile, JSON.stringify(actor), lookup, query, detail);
}

/** `layerNotRead(db, layer)` in Rust, on the graph at `dbFile`. */
export function layerNotReadNative(dbFile: string, layer: string): import("../types.ts").NotRead {
  return mcpAddon().layerNotRead(dbFile, layer);
}

/** `notReadNote(db, layer, asked)` in Rust, on the graph at `dbFile`. */
export function notReadNoteNative(dbFile: string, layer: string, asked?: string): import("../types.ts").NotReadNote {
  return mcpAddon().notReadNote(dbFile, layer, asked);
}

/** `layerNoteParts(column)` in Rust. */
export function layerNotePartsNative(column: string | null): string[] {
  return mcpAddon().layerNoteParts(column);
}

/** `layerInformationalNoteParts(layer)` in Rust. */
export function layerInformationalNotePartsNative(layer: { strategy_note: string | null; actionable_note: string | null }): string[] {
  return mcpAddon().layerInformationalNoteParts(layer.strategy_note, layer.actionable_note);
}

/** `newerGraphRefusal(file, version, program)` in Rust. */
export function newerGraphRefusalNative(file: string, version: number, program?: string): string {
  return mcpAddon().newerGraphRefusal(file, version, program);
}

/** `graphDbPath(projectDir, repo, dataDir)` in Rust. */
export function graphDbPathNative(projectDir: string, repo: string | null = null, dataDir?: string): string {
  return mcpAddon().graphDbPath(projectDir, repo, dataDir);
}

/** `taskLayer(taskId)` in Rust. */
export function taskLayerNative(taskId: string): string {
  return mcpAddon().taskLayer(taskId);
}

/** `featureLayer(featureId)` in Rust. */
export function featureLayerNative(featureId: string): string {
  return mcpAddon().featureLayer(featureId);
}
