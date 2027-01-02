// The Node-API addon of the Rust core (rust/, docs/RUST_MIGRATION.md), built by `bun run
// build:native`. Each export is the Rust twin of a TypeScript lookup; the package's exports
// (src/native/package.ts) call them under the TypeScript names. The lookups live in the plain crate
// rust/read; the addon keeps each graph.db open across calls and opens it again once the indexer has
// replaced or rewritten the file. The addon is loaded from the file CODE_GRAPH_ADDON names first (a host
// compiled into one binary, which resolves no package names on disk), then from a local build
// (development), then from this platform's package (npm/<target>), the way @swc/core ships its binaries. Each platform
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
import { ADDON_ENV, SERVER_VERSION, TOOL_ANSWER_CAP } from "./constants.ts";
import { AddonMissingError } from "./errors.ts";
import type { notReadLines, notReadSummary } from "../types.ts";
import { platformPackage, platformTarget, type PlatformTarget } from "./platform.ts";

/**
 * The graph a twin reads or writes: the addon's own connection a graph database handle holds
 * (src/native/graph-database.ts), on which the twin runs inside whatever transaction the handle
 * holds, or the path of a graph file, which the addon opens itself.
 */
export type GraphArg = string | GraphHandle;

declare const HANDLE: unique symbol;

/**
 * A value the addon hands out and takes back, opaque to JavaScript (rust/core/src/handle.rs, `Held`):
 * an open graph, an area filter, a database owner or an MCP session. The addon checks each is one
 * of the kind it takes.
 */
export type NativeHandle<Kind extends string> = { readonly [HANDLE]: Kind };

/** The addon's handle on one open graph file. */
export type GraphHandle = NativeHandle<"graph">;

/** A value bound to a statement's parameter, as the addon takes it. */
export type NativeParam = number | string | Uint8Array | bigint | null;

/** A value of a row, as the addon answers it. */
export type NativeCell = number | string | Uint8Array | null;

type NativeChanges = { changes: number; lastInsertRowid: number };
type NativeRows = { columns: string[]; rows: NativeCell[][] };
type NativeShape = { parameters: (string | null)[]; columns: string[]; readonly: boolean };

/** The addon's exports on an open graph's handle (rust/core/src/handle.rs). */
type ConnectionAddon = {
  connectionFilename(handle: GraphHandle): string;
  connectionInTransaction(handle: GraphHandle): boolean;
  connectionIsOpen(handle: GraphHandle): boolean;
  connectionExec(handle: GraphHandle, sql: string): NativeChanges;
  connectionRun(handle: GraphHandle, sql: string, params: NativeParam[]): NativeChanges;
  connectionQuery(handle: GraphHandle, sql: string, params: NativeParam[], first?: boolean): NativeRows;
  connectionShape(handle: GraphHandle, sql: string): NativeShape;
  connectionClose(handle: GraphHandle): void;
};

// Each statement a `GraphDatabase` runs calls these, so they skip the environment `loadAddon` gives the addon.
const connectionAddon = (): ConnectionAddon => loadAddonOnce() as unknown as ConnectionAddon;

/** The addon's connection to one graph file, held by its handle, which a `GraphDatabase` wraps. */
export class NativeGraphConnection {
  constructor(readonly handle: GraphHandle) {}

  get filename(): string {
    return connectionAddon().connectionFilename(this.handle);
  }

  get inTransaction(): boolean {
    return connectionAddon().connectionInTransaction(this.handle);
  }

  get isOpen(): boolean {
    return connectionAddon().connectionIsOpen(this.handle);
  }

  exec(sql: string): NativeChanges {
    return connectionAddon().connectionExec(this.handle, sql);
  }

  run(sql: string, params: NativeParam[]): NativeChanges {
    return connectionAddon().connectionRun(this.handle, sql, params);
  }

  query(sql: string, params: NativeParam[], first?: boolean): NativeRows {
    return connectionAddon().connectionQuery(this.handle, sql, params, first);
  }

  shape(sql: string): NativeShape {
    return connectionAddon().connectionShape(this.handle, sql);
  }

  close(): void {
    connectionAddon().connectionClose(this.handle);
  }
}

/** The areas a search looks in (`area`, with the areas nested in it) and leaves out (`skip`), as tmb's tools give them. */
export type AreaOptions = { area?: string; skip?: string[] };

/** What a map is asked: the dir it starts at (the root when absent) and how many levels it shows (2 when absent). */
export type MapOptions = { path?: string; depth?: number };

/** What a scope is asked: the objective, the anchors, the file of the symbols among them (`path`), the search's `k` (8 when absent), and the areas to look in and leave out. */
export type ScopeOptions = { objective: string; anchors: string[]; path?: string; k?: number } & AreaOptions;

/** What an impact is asked besides the name, as `impact` takes it. */
export type ImpactOptions = { path?: string; maxDepth?: number; includePossible?: boolean; unreachable?: boolean; limit?: number; offset?: number };

/** What `lookupSymbol` answers: cards, or the calls to an undefined name, or the nearest names, which may also come beside those calls. */
export type SymbolLookup = ReturnType<typeof lookupSymbol>;

/** What `statsOf` answers for a layer. */
export type Stats = ReturnType<typeof statsOf>;

/** What a dead-code listing is asked: `DeadCodeOptions` with the areas its filter is built from in place of the filter. */
export type DeadCodeNativeOptions = Omit<DeadCodeOptions, "filter"> & AreaOptions;

type NativeAddon = {
  languageCounts(db: GraphArg, layer: string): LanguageCount[];
  stats(db: GraphArg, layer: string): Stats;
  find(db: GraphArg, layer: string, query: string, k?: number, areas?: AreaOptions): Hit[];
  nearestNames(db: GraphArg, layer: string, query: string, areas?: AreaOptions): NearName[];
  lookupSymbol(db: GraphArg, layer: string, name: string, path?: string): SymbolLookup;
  projectMap(db: GraphArg, layer: string, options: MapOptions): MapResult;
  scope(db: GraphArg, layer: string, options: ScopeOptions): ScopeResult;
  impact(db: GraphArg, layer: string, name: string, options?: ImpactOptions): ImpactAnswer;
  testsFor(db: GraphArg, layer: string, names: string[], path?: string, limit?: number): TestsForAnswer;
  callPaths(db: GraphArg, layer: string, from: string, to: string, maxDepth?: number, path?: string): PathAnswer;
  unresolvedCalls(db: GraphArg, layer: string, options?: UnresolvedOptions): UnresolvedCalls;
  deadCode(db: GraphArg, layer: string, options?: DeadCodeNativeOptions): DeadCodeAnswer;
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
  addon = findAddon() as NativeAddon;
  return addon;
}

/** What the addon's loader reads, each the running process's own when absent; tests give their own. */
export type AddonPlaces = {
  env?: Record<string, string | undefined>;
  /** The folder a local build is looked for beside (see addonCandidates). */
  here?: string;
  platform?: string;
  arch?: string;
  /** This machine's target, or null when the package ships no build for it. */
  target?: PlatformTarget | null;
  requireFile?: (file: string) => unknown;
  requirePackage?: (target: PlatformTarget["target"]) => unknown;
};

const ADDON_ADVICE = `set ${ADDON_ENV} to the addon file (code-graph.<target>.node) in the code graph's install folder, reinstall @trustmybot/code-graph with its optional dependencies, or run \`bun run build:native\` in a checkout`;

/**
 * The addon, from the first of: the file ADDON_ENV names, a local build (addonCandidates), this
 * platform's package. A file ADDON_ENV names that is not there or does not load throws at once,
 * never falling back to another addon; every way of finding none throws AddonMissingError.
 */
export function findAddon(places: AddonPlaces = {}): unknown {
  const requireFile = places.requireFile ?? createRequire(import.meta.url);
  const named = (places.env ?? process.env)[ADDON_ENV];
  if (named !== undefined && named !== "") {
    const file = path.resolve(named);
    if (!existsSync(file)) {
      throw new AddonMissingError(`the code graph's native addon is not there: ${ADDON_ENV} names ${file}, which is no file; set ${ADDON_ENV} to the addon file (code-graph.<target>.node) in the code graph's install folder, or unset it`);
    }
    try {
      return requireFile(file);
    } catch (error) {
      throw new AddonMissingError(`the code graph's native addon did not load: ${ADDON_ENV} names ${file}, which failed (${(error as Error).message}); set ${ADDON_ENV} to the addon built for ${process.platform}-${process.arch}, or unset it`);
    }
  }
  const platform = places.platform ?? process.platform;
  const arch = places.arch ?? process.arch;
  const { local } = addonCandidates(places.here ?? HERE, platform, arch);
  const built = local.find((file) => existsSync(file));
  if (built !== undefined) return requireFile(built);
  const target = places.target === undefined ? platformTarget(platform, arch) : places.target;
  if (target === null) {
    throw new AddonMissingError(`the code graph has no native build for ${platform}-${arch}; build it from source with \`bun run build:native\`, and set ${ADDON_ENV} to the addon it builds when the host is compiled into one binary`);
  }
  try {
    return (places.requirePackage ?? requirePlatformPackage)(target.target);
  } catch (error) {
    throw new AddonMissingError(`the code graph's native addon for ${platform}-${arch} is not installed: @trustmybot/code-graph-${target.target} did not load (${(error as Error).message}); ${ADDON_ADVICE}`);
  }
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
 * environment the process started with; on Node, `process.env` writes through by itself. On both, a
 * call copies the environment as it starts, so a write made while an async build runs reaches the
 * next call and not the build.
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

/** The layer's files per language from the graph `db`, opened read-only: the Rust twin of languageCounts. */
export function languageCountsNative(db: GraphArg, layer: string): LanguageCount[] {
  return loadAddon().languageCounts(db, layer);
}

/**
 * What `layer` of the graph `db` holds, opened read-only: the Rust twin of statsOf. A layer the
 * graph lacks and a graph of another schema throw in the words of the TypeScript read.
 */
export function statsNative(db: GraphArg, layer: string): Stats {
  return loadAddon().stats(db, layer);
}

/**
 * Where `query` lives in `layer` of the graph `db`, opened read-only: the Rust twin of `find`
 * with the filter areaFilter and symbolAreaFilter build from `areas`, none when it is absent.
 * `k` (10 when absent) is clamped to 1..FIND_MAX and must be a whole number; an area the graph
 * lacks throws in the words of UnknownAreaError.
 */
export function findNative(db: GraphArg, layer: string, query: string, k?: number, areas?: AreaOptions): Hit[] {
  return loadAddon().find(db, layer, query, k, areas);
}

/**
 * Up to five symbols of `layer` whose names are nearest `query`: the Rust twin of `nearestNames`
 * with the filter of `areas`, none when it is absent; an area the graph lacks throws as findNative does.
 */
export function nearestNamesNative(db: GraphArg, layer: string, query: string, areas?: AreaOptions): NearName[] {
  return loadAddon().nearestNames(db, layer, query, areas);
}

/**
 * Cards for every symbol of `layer` named `name` (or the file at that path), at most ten, from graph.db
 * `db` opened read-only: the Rust twin of `lookupSymbol`. The calls to a name no symbol has in full as
 * `callsTo`, and with no card the nearest names as `nearest`, beside `callsTo` only when `name` has a file or code
 * has it but for letter case; a graph of another schema throws as statsNative does.
 */
export function lookupSymbolNative(db: GraphArg, layer: string, name: string, path?: string): SymbolLookup {
  return loadAddon().lookupSymbol(db, layer, name, path);
}

/**
 * The dirs and files of `layer` under `options.path`, `options.depth` levels deep, from graph.db at
 * `db` opened read-only: the Rust twin of `projectMap`, cut at MAP_MAX_NODES as it cuts.
 */
export function projectMapNative(db: GraphArg, layer: string, options: MapOptions = {}): MapResult {
  return loadAddon().projectMap(db, layer, options);
}

/**
 * The files in scope for a task in `layer` of the graph `db`, opened read-only: the Rust twin of
 * `scope` with the filter src/mcp/tools.ts builds from `area` and `skip`, none when neither is given.
 * An area the graph lacks throws as findNative does; `k` must be a whole number.
 */
export function scopeNative(db: GraphArg, layer: string, options: ScopeOptions): ScopeResult {
  return loadAddon().scope(db, layer, options);
}

/**
 * The callers of the symbol `name` in `layer` of the graph `db`, opened read-only, at every depth,
 * a page of them by `offset` and `limit`, and the tests that cover it: the Rust twin of `impact`. With
 * `includePossible`, the callers reached only through possible, unproven calls come apart; a name that resolves to no single
 * symbol answers its miss.
 */
export function impactNative(db: GraphArg, layer: string, name: string, options: ImpactOptions = {}): ImpactAnswer {
  return loadAddon().impact(db, layer, name, options);
}

/**
 * The tests to run for a change to the symbols `names` in `layer` of the graph `db`, opened
 * read-only: the Rust twin of `testsFor`, the names that resolve to no single symbol as misses.
 */
export function testsForNative(db: GraphArg, layer: string, names: readonly string[], path?: string, limit?: number): TestsForAnswer {
  return loadAddon().testsFor(db, layer, [...names], path, limit);
}

/**
 * The call paths in `layer` of the graph `db`, opened read-only, from `from` to `to`, shortest
 * first, at most `maxDepth` calls long (PATH_MAX_DEPTH when absent): the Rust twin of `callPaths`.
 */
export function callPathsNative(db: GraphArg, layer: string, from: string, to: string, maxDepth?: number, path?: string): PathAnswer {
  return loadAddon().callPaths(db, layer, from, to, maxDepth, path);
}

/** What `unplacedFiles` answers: how many files of a layer are in no area, and the first of them. */
export type UnplacedFiles = { count: number; files: string[] };

/** What a page of concepts is asked, in any of its shapes. */
export type ConceptPageNativeOptions = import("../types.ts").ConceptPageOptions & { namesOnly?: boolean; gaps?: "files" | "anchors" };

/** The addon's lookups of code_graph_area_list and code_graph_concept_list. */
type KnowledgeAddon = {
  listAreas(db: GraphArg): Area[];
  unplacedFiles(db: GraphArg, layer: string, limit?: number): UnplacedFiles;
  listConcepts(db: GraphArg, query?: string): Concept[];
  getConcept(db: GraphArg, idOrName: string): Concept | null;
  conceptPage(db: GraphArg, layer: string, options?: ConceptPageNativeOptions): unknown;
};

function knowledgeAddon(): KnowledgeAddon {
  return loadAddon() as NativeAddon & KnowledgeAddon;
}

/** Every area of the graph `db`, opened read-only, the built-in one first, then by name: the Rust twin of listAreas. */
export function listAreasNative(db: GraphArg): Area[] {
  return knowledgeAddon().listAreas(db);
}

/**
 * The files of `layer` of the graph `db`, opened read-only, that no area holds by pattern or
 * by one of its symbols, and how many there are, at most `limit` listed (50 when absent): the Rust twin of unplacedFiles.
 */
export function unplacedFilesNative(db: GraphArg, layer: string, limit?: number): UnplacedFiles {
  return knowledgeAddon().unplacedFiles(db, layer, limit);
}

/** Every concept of the graph `db`, opened read-only, or those holding each word of `query`, broken ones first: the Rust twin of listConcepts. */
export function listConceptsNative(db: GraphArg, query?: string): Concept[] {
  return knowledgeAddon().listConcepts(db, query);
}

/** A page of the concepts of the graph `db`, opened read-only, or what they leave out in a place of `layer`: `conceptPage`. */
export function conceptPageNative(db: GraphArg, layer: string, options: ConceptPageNativeOptions = {}): unknown {
  return knowledgeAddon().conceptPage(db, layer, options);
}

/** The concept of the graph `db`, opened read-only, whose id or name is `idOrName`, or null: the Rust twin of getConcept. */
export function getConceptNative(db: GraphArg, idOrName: string): Concept | null {
  return knowledgeAddon().getConcept(db, idOrName);
}

// The audits' lookups: their addon methods are typed here, apart from NativeAddon, so lookups added
// beside them merge without touching the same lines.
type AuditsAddon = {
  duplicates(db: GraphArg, layer: string, options?: import("../types.ts").DuplicatesOptions): import("../types.ts").DuplicatesResult;
  areaEdges(db: GraphArg, layer: string, options?: import("../types.ts").AreaEdgesOptions): import("../types.ts").AreaEdges;
};

const auditsAddon = (): NativeAddon & AuditsAddon => loadAddon() as NativeAddon & AuditsAddon;

/**
 * Groups of named symbols in `layer` of the graph `db`, opened read-only, that look like copies:
 * the Rust twin of `duplicates`. An unknown kind or area throws in the words of UnknownKindError and
 * UnknownAreaError.
 */
export function duplicatesNative(
  db: GraphArg,
  layer: string,
  options: import("../types.ts").DuplicatesOptions = {},
): import("../types.ts").DuplicatesResult {
  return auditsAddon().duplicates(db, layer, options);
}

/**
 * The resolved calls and imports in `layer` of the graph `db`, opened read-only, from one area
 * into another: the Rust twin of `areaEdges`. An unknown area throws in the words of UnknownAreaError,
 * a limit or offset out of range in the words of its RangeError.
 */
export function areaEdgesNative(
  db: GraphArg,
  layer: string,
  options: import("../types.ts").AreaEdgesOptions = {},
): import("../types.ts").AreaEdges {
  return auditsAddon().areaEdges(db, layer, options);
}

/**
 * The unresolved calls of `layer` of the graph `db`, opened read-only, grouped by reason or
 * called name and paged: the Rust twin of `unresolvedCalls`. An unknown reason throws in the words
 * of UnknownReasonError, then an unknown area in those of UnknownAreaError.
 */
export function unresolvedCallsNative(db: GraphArg, layer: string, options: UnresolvedOptions = {}): UnresolvedCalls {
  return loadAddon().unresolvedCalls(db, layer, options);
}

/**
 * The dead code of `layer` of the graph `db`, opened read-only: the Rust twin of `deadCode` with
 * the filter code_graph_dead builds from `area` and `skip`, none when neither is given. An unknown
 * area throws in the words of UnknownAreaError, then a layer built by an older extractor in those of
 * OlderExtractorError.
 */
export function deadCodeNative(db: GraphArg, layer: string, options: DeadCodeNativeOptions = {}): DeadCodeAnswer {
  return loadAddon().deadCode(db, layer, options);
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
// wrapper stringifies and parses, and a write runs in one transaction on the graph `db`.
type KnowledgeWritesAddon = {
  upsertArea(db: GraphArg, actor: string, input: string, commit: string): string;
  removeArea(db: GraphArg, name: string): string;
  areasOf(db: GraphArg, paths: string[]): string;
  mainAreasOfPaths(db: GraphArg, paths: string[]): string[];
  areaFlags(db: GraphArg, layer: string): string;
  listDatabases(db: GraphArg): string;
  getDatabase(db: GraphArg, idOrName: string): string;
  upsertDatabase(db: GraphArg, actor: string, input: string): string;
  removeDatabase(db: GraphArg, name: string): string;
  removeConcept(db: GraphArg, name: string): string;
  parseAnchor(text: string): string;
  proseLines(markdown: string): string;
};

type Knowledge = typeof import("../types.ts");

function knowledgeWritesAddon(): KnowledgeWritesAddon {
  return loadAddon() as NativeAddon & KnowledgeWritesAddon;
}

/** Writes an area on the graph `db`, replacing the one of the same name and the symbols it holds by name: the Rust twin of upsertArea. */
export function upsertAreaNative(db: GraphArg, actor: import("../types.ts").Actor, input: Parameters<Knowledge["upsertArea"]>[2], commit: string): ReturnType<Knowledge["upsertArea"]> {
  return JSON.parse(knowledgeWritesAddon().upsertArea(db, JSON.stringify(actor), JSON.stringify(input), commit));
}

/** Removes an area of the graph `db` by id or name: the Rust twin of removeArea. */
export function removeAreaNative(db: GraphArg, name: string): ReturnType<Knowledge["removeArea"]> {
  return JSON.parse(knowledgeWritesAddon().removeArea(db, name));
}

/** The areas of each path of the graph `db`, its main area first: the Rust twin of areasOf. */
export function areasOfNative(db: GraphArg, paths: readonly string[]): Map<string, string[]> {
  return new Map(JSON.parse(knowledgeWritesAddon().areasOf(db, [...paths])) as [string, string[]][]);
}

/** The main area of each base-layer file at or under the paths, each once: the Rust twin of mainAreasOfPaths. */
export function mainAreasOfPathsNative(db: GraphArg, paths: readonly string[]): string[] {
  return knowledgeWritesAddon().mainAreasOfPaths(db, [...paths]);
}

/** How many files of `layer` are in no area, and the areas broken or for review: the Rust twin of areaFlags. */
export function areaFlagsNative(db: GraphArg, layer: string): ReturnType<Knowledge["areaFlags"]> {
  return JSON.parse(knowledgeWritesAddon().areaFlags(db, layer));
}

/** The named databases of the graph `db`, by name: the Rust twin of listDatabases. */
export function listDatabasesNative(db: GraphArg): ReturnType<Knowledge["listDatabases"]> {
  return JSON.parse(knowledgeWritesAddon().listDatabases(db));
}

/** The named database of the graph `db` whose id or name is `idOrName`, or null: the Rust twin of getDatabase. */
export function getDatabaseNative(db: GraphArg, idOrName: string): ReturnType<Knowledge["getDatabase"]> {
  return JSON.parse(knowledgeWritesAddon().getDatabase(db, idOrName));
}

/** Writes a named database on the graph `db`, replacing the one of the same name: the Rust twin of upsertDatabase. */
export function upsertDatabaseNative(db: GraphArg, actor: import("../types.ts").Actor, input: Parameters<Knowledge["upsertDatabase"]>[2]): ReturnType<Knowledge["upsertDatabase"]> {
  return JSON.parse(knowledgeWritesAddon().upsertDatabase(db, JSON.stringify(actor), JSON.stringify(input)));
}

/** Removes a named database of the graph `db` by name or id: the Rust twin of removeDatabase. */
export function removeDatabaseNative(db: GraphArg, name: string): ReturnType<Knowledge["removeDatabase"]> {
  return JSON.parse(knowledgeWritesAddon().removeDatabase(db, name));
}

/** `path` or `path#QualifiedName`, both trimmed: the Rust twin of parseAnchor. */
export function parseAnchorNative(text: string): ReturnType<Knowledge["parseAnchor"]> {
  return JSON.parse(knowledgeWritesAddon().parseAnchor(text));
}

/** The lines of markdown outside fenced code blocks, with their 1-based numbers: the Rust twin of proseLines. */
export function proseLinesNative(markdown: string): ReturnType<Knowledge["proseLines"]> {
  return JSON.parse(knowledgeWritesAddon().proseLines(markdown));
}

/** Writes a concept on the graph `db` when its anchors and design page are found at `at`: the Rust twin of upsertConcept. */
export function upsertConceptNative(db: GraphArg, actor: import("../types.ts").Actor, input: Parameters<Knowledge["upsertConcept"]>[2], at: { repoDir: string; commit: string }): ReturnType<Knowledge["upsertConcept"]> {
  return JSON.parse((loadAddon() as unknown as { upsertConcept(db: GraphArg, actor: string, input: string, repoDir: string, commit: string): string }).upsertConcept(db, JSON.stringify(actor), JSON.stringify(input), at.repoDir, at.commit));
}

/** Removes a concept of the graph `db` by name or id, with its anchors. */
export function removeConceptNative(db: GraphArg, name: string): ReturnType<Knowledge["removeConcept"]> {
  return JSON.parse(knowledgeWritesAddon().removeConcept(db, name));
}

type KnowledgeTransferAddon = {
  exportKnowledge(db: GraphArg): string;
  importKnowledge(db: GraphArg, actor: string, text: string, repoDir: string): string;
};

const knowledgeTransferAddon = (): KnowledgeTransferAddon => loadAddon() as unknown as KnowledgeTransferAddon;

/** The text of everything declared in the graph `db`: exportKnowledge. */
export function exportKnowledgeNative(db: GraphArg): string {
  return knowledgeTransferAddon().exportKnowledge(db);
}

/** Reads an export's text into the graph `db`: importKnowledge. */
export function importKnowledgeNative(db: GraphArg, actor: import("../types.ts").Actor, text: string, repoDir: string): ReturnType<Knowledge["importKnowledge"]> {
  return JSON.parse(knowledgeTransferAddon().importKnowledge(db, JSON.stringify(actor), text, repoDir));
}

type LanesAddon = {
  laneOf(path: string): import("../types.ts").CodeType;
  areasOfSymbols(db: GraphArg, layer: string, symbols: string): string[][];
  lanesOfSymbols(db: GraphArg, layer: string, symbols: string): import("../types.ts").CodeType[];
};

const lanesAddon = (): LanesAddon => loadAddon() as unknown as LanesAddon;

/** "test" or "product" for a path by the test rule alone: the Rust twin of laneOf. */
export function laneOfNative(path: string): import("../types.ts").CodeType {
  return lanesAddon().laneOf(path);
}

/** The areas of each symbol of `layer` of the graph `db`, in the order given, its main area first: the Rust twin of areasOfSymbols. */
export function areasOfSymbolsNative(db: GraphArg, layer: string, symbols: readonly import("../types.ts").Placement[]): string[][] {
  return lanesAddon().areasOfSymbols(db, layer, JSON.stringify(symbols));
}

/** The lane of each symbol of `layer` of the graph `db`, in the order given: the Rust twin of lanesOfSymbols. */
export function lanesOfSymbolsNative(db: GraphArg, layer: string, symbols: readonly import("../types.ts").Placement[]): import("../types.ts").CodeType[] {
  return lanesAddon().lanesOfSymbols(db, layer, JSON.stringify(symbols));
}

// The rest of src/index.ts's knowledge, tooling and git exports (docs/RUST_MIGRATION.md, "Step 4:
// the rest, and the switch"): an object crosses as JSON text, and a filter TypeScript gives as a
// function is a handle in the addon whose method the returned function calls.
type RestAddon = {
  areaFilter(db: GraphArg, layer: string, area?: string, skip?: string[]): NativeHandle<"area filter"> | null;
  areaFilterKeepsPath(filter: NativeHandle<"area filter">, path: string): boolean;
  areaFilterKeepsSymbol(filter: NativeHandle<"area filter">, path: string, qualifiedName: string): boolean;
  placementText(path: string, qualifiedName: string): string;
  conceptsOn(db: GraphArg, paths: string[]): string;
  getArea(db: GraphArg, idOrName: string): string;
  databaseOfPath(databases: string): NativeHandle<"database owner">;
  databaseOwnerOf(owner: NativeHandle<"database owner">, path: string): string | null;
  databaseDiagram(db: GraphArg, layer: string, database?: string): string;
  databaseOverview(db: GraphArg, layer: string): string;
  diagramMermaid(diagram: string): string;
  resolveCommit(repoDir: string, ref: string): string | null;
  hasNoCommit(repoDir: string): boolean;
  baseCommit(repoDir: string, baseBranch: string): string | null;
  stillBuiltWith(repoDir: string, recorded: string | null, places?: string, env?: string, typescriptScript?: string): boolean;
  installsOff(stateDir: string): boolean;
  programStateDir(name?: string, env?: string, platform?: string): string;
  isUnresolvedCallReason(reason: string): boolean;
  normalizeSignature(signature: string, lang?: string): string | null;
  languageNamed(name: string): string;
};

const restAddon = (): RestAddon => loadAddon() as unknown as RestAddon;

type Placement = import("../types.ts").Placement;
type Diagrams = typeof import("../types.ts");

/** A filter over the paths of `layer` of the graph `db`: only the files in `area` (with its nested areas), none in `skip`; null when neither is asked: the Rust twin of areaFilter. */
export function areaFilterNative(db: GraphArg, layer: string, options: AreaOptions): ((path: string) => boolean) | null {
  const filter = restAddon().areaFilter(db, layer, options.area, options.skip);
  return filter === null ? null : (path) => restAddon().areaFilterKeepsPath(filter, path);
}

/** A filter over the symbols of `layer` of the graph `db` by their own areas; null when neither `area` nor `skip` is asked: the Rust twin of symbolAreaFilter. */
export function symbolAreaFilterNative(db: GraphArg, layer: string, options: AreaOptions): ((symbol: Placement) => boolean) | null {
  const filter = restAddon().areaFilter(db, layer, options.area, options.skip);
  return filter === null ? null : (symbol) => restAddon().areaFilterKeepsSymbol(filter, symbol.path, symbol.qualifiedName);
}

/** `path#QualifiedName`: the Rust twin of placementText. */
export function placementTextNative(placement: Placement): string {
  return restAddon().placementText(placement.path, placement.qualifiedName);
}

/** The concepts of the graph `db` anchored to any of `paths`, by name: the Rust twin of conceptsOn. */
export function conceptsOnNative(db: GraphArg, paths: readonly string[]): Concept[] {
  return JSON.parse(restAddon().conceptsOn(db, [...paths]));
}

/** The area of the graph `db` whose id or name is `idOrName`, or null: the Rust twin of getArea. */
export function getAreaNative(db: GraphArg, idOrName: string): Area | null {
  return JSON.parse(restAddon().getArea(db, idOrName));
}

/** The database each path's statements belong to, or null: the Rust twin of databaseOfPath. */
export function databaseOfPathNative(databases: readonly import("../types.ts").NamedDatabase[]): (path: string) => string | null {
  const owner = restAddon().databaseOfPath(JSON.stringify(databases));
  return (path) => restAddon().databaseOwnerOf(owner, path);
}

/** The diagram of `layer`'s tables of the graph `db` in the named database, or in none: the Rust twin of databaseDiagram. */
export function databaseDiagramNative(db: GraphArg, layer: string, database?: string): ReturnType<Diagrams["databaseDiagram"]> {
  return JSON.parse(restAddon().databaseDiagram(db, layer, database));
}

/** The named databases of the graph `db` with their tables at `layer`, and the tables in none: the Rust twin of databaseOverview. */
export function databaseOverviewNative(db: GraphArg, layer: string): ReturnType<Diagrams["databaseOverview"]> {
  return JSON.parse(restAddon().databaseOverview(db, layer));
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
 * it when none are given; `typescriptScript` is the script the build is given (BuildOptions of the
 * addon). Python's tool is Pyrefly here, where the TypeScript's is pyright, so a
 * record of either answers false on the other side.
 */
export function stillBuiltWithNative(repoDir: string, recorded: string | null, places?: import("../types.ts").CopyPlaces, typescriptScript?: string): boolean {
  return places === undefined
    ? restAddon().stillBuiltWith(repoDir, recorded, undefined, JSON.stringify(process.env), typescriptScript)
    : restAddon().stillBuiltWith(repoDir, recorded, JSON.stringify(places), undefined, typescriptScript);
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
  openGraphSession(repo: string, source?: { db?: string; layer?: string }, version?: string): NativeGraphSession;
  graphSessionListTools(session: NativeGraphSession): string;
  graphSessionCall(session: NativeGraphSession, name: string, args?: string, freshness?: boolean): string;
  graphSessionHandle(session: NativeGraphSession, line: string): string | null;
  toolsJson(): string;
  serveStdio(repo: string, version?: string): Promise<void>;
  unresolvedCallsOf(db: GraphArg, layer: string): import("../types.ts").UnresolvedCallCount[];
  callerFilesOf(db: GraphArg, layer: string, ids: number[], excluded: string[]): [number, import("../types.ts").CallerFile[]][];
  symbolCard(db: GraphArg, layer: string, row: string): import("../types.ts").SymbolCard;
  symbolsInFile(db: GraphArg, layer: string, path: string): import("../types.ts").SpanSymbol[];
  recordMiss(db: GraphArg, actor: string, lookup: string, query: string, detail?: string): void;
  layerNotRead(db: GraphArg, layer: string): import("../types.ts").NotRead;
  notReadNote(db: GraphArg, layer: string, asked?: string): import("../types.ts").NotReadNote;
  layerNoteParts(column: string | null): string[];
  layerInformationalNoteParts(strategyNote: string | null, actionableNote: string | null): string[];
  newerGraphRefusal(file: string, version: number, program?: string): string;
  graphDbPath(projectDir: string, repo?: string | null, dataDir?: string): string;
  taskLayer(taskId: string): string;
  featureLayer(featureId: string): string;
};

/** The addon's handle on a GraphSession: tools listed and answered as JSON text, and one JSON-RPC line answered as the server answers it. */
type NativeGraphSession = NativeHandle<"graph session">;

const mcpAddon = (): McpAddon => loadAddon() as unknown as McpAddon;

type Tool = import("../types.ts").Tool;
type CallToolResult = import("@modelcontextprotocol/sdk/types.js").CallToolResult;
type Transport = import("@modelcontextprotocol/sdk/shared/transport.js").Transport;
type JSONRPCMessage = Parameters<Transport["send"]>[0];
type GraphSource = import("../types.ts").GraphSource;
type CallOptions = import("../types.ts").CallOptions;

/** The name bun:sqlite gives a database in memory. */
const IN_MEMORY = ":memory:";

/**
 * The file of the graph database a host gave, which the session answers from: a path as it is, an
 * open database by the file it says it has, `filename` in bun:sqlite and `location()` in node:sqlite.
 * One that names no file is refused, as the session would answer from another graph; undefined, no
 * database given, stays undefined.
 */
function databaseFileOf(db: unknown): string | undefined {
  if (db === undefined) return undefined;
  const open = Object(db) as { filename?: unknown; location?: unknown };
  const file = typeof db === "string" ? db : typeof open.filename === "string" ? open.filename : typeof open.location === "function" ? open.location() : undefined;
  if (typeof file === "string" && file !== "" && file !== IN_MEMORY) return file;
  throw new TypeError("the graph database given names no file, so the session cannot answer from it: give the path of a graph file, or a bun:sqlite or node:sqlite database open on one, not one in memory or a temporary one");
}

/**
 * `GraphSession` of src/mcp/server.ts in Rust: the tools of one repo, from its own graph at the
 * checkout's layer or `base`, chosen on each call, unless `source` names another graph database (open, or by path) and the layer to answer from. The
 * session keeps each graph file open across calls, and opens it again once it is rebuilt.
 */
export class GraphSessionNative {
  private readonly session: NativeGraphSession;

  constructor(
    readonly repo: string,
    readonly source: GraphSource = {},
  ) {
    this.session = mcpAddon().openGraphSession(repo, { db: databaseFileOf(source.db), layer: source.layer }, SERVER_VERSION);
  }

  /** The tools to list now, ordered by group, as `GraphSession.listTools` lists them. */
  listTools(): Tool[] {
    return JSON.parse(mcpAddon().graphSessionListTools(this.session));
  }

  /** The answer of the tool `name` to `args`, as `GraphSession.call` answers; `options.freshness` false leaves out the freshness lines. */
  async call(name: string, args: Record<string, unknown> | undefined, options?: CallOptions): Promise<CallToolResult> {
    return JSON.parse(mcpAddon().graphSessionCall(this.session, name, args === undefined ? undefined : JSON.stringify(args), options?.freshness));
  }

  /** The response to one JSON-RPC message, as the server sends it; null for a message it leaves unanswered. */
  handle(message: JSONRPCMessage): JSONRPCMessage | null {
    const response = mcpAddon().graphSessionHandle(this.session, JSON.stringify(message));
    return response === null ? null : JSON.parse(response);
  }
}

/** `TOOLS` of src/mcp/tools.ts as Rust holds them: each tool by name with its title, group, description and input schema. */
export type NativeTools = typeof import("../types.ts").TOOLS;

/** `TOOLS` of src/mcp/tools.ts, from Rust: the same tools, names, titles, groups, descriptions and input schemas, in the same order. */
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
  if (transport === undefined) return mcpAddon().serveStdio(repo, SERVER_VERSION);
  const server = createServerNative(repo);
  const closed = new Promise<void>((resolve) => {
    server.onclose = resolve;
  });
  await server.connect(transport);
  await closed;
}

/** `unresolvedCallsOf(db, layer)` in Rust, on the graph `db`. */
export function unresolvedCallsOfNative(db: GraphArg, layer: string): import("../types.ts").UnresolvedCallCount[] {
  return mcpAddon().unresolvedCallsOf(db, layer);
}

/** `callerFilesOf(db, layer, ids, excluded)` in Rust, on the graph `db`. */
export function callerFilesOfNative(db: GraphArg, layer: string, ids: readonly number[], excluded: ReadonlySet<string>): Map<number, import("../types.ts").CallerFile[]> {
  return new Map(mcpAddon().callerFilesOf(db, layer, [...ids], [...excluded]));
}

/** `symbolCard(db, layer, row)` in Rust, on the graph `db`. */
export function symbolCardNative(db: GraphArg, layer: string, row: Parameters<typeof import("../types.ts").symbolCard>[2]): import("../types.ts").SymbolCard {
  return mcpAddon().symbolCard(db, layer, JSON.stringify(row));
}

/** `symbolsInFile(db, layer, path)` in Rust, on the graph `db`. */
export function symbolsInFileNative(db: GraphArg, layer: string, path: string): import("../types.ts").SpanSymbol[] {
  return mcpAddon().symbolsInFile(db, layer, path);
}

/** `recordMiss(db, actor, lookup, query, detail)` in Rust, on the graph `db`. */
export function recordMissNative(db: GraphArg, actor: import("../types.ts").Actor, lookup: string, query: string, detail = ""): void {
  mcpAddon().recordMiss(db, JSON.stringify(actor), lookup, query, detail);
}

/** `layerNotRead(db, layer)` in Rust, on the graph `db`. */
export function layerNotReadNative(db: GraphArg, layer: string): import("../types.ts").NotRead {
  return mcpAddon().layerNotRead(db, layer);
}

/** `notReadNote(db, layer, asked)` in Rust, on the graph `db`. */
export function notReadNoteNative(db: GraphArg, layer: string, asked?: string): import("../types.ts").NotReadNote {
  return mcpAddon().notReadNote(db, layer, asked);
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
