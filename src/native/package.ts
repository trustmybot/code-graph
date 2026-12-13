// The package's exports answered by the Rust core (docs/RUST_MIGRATION.md, "Step 4: the rest, and the
// switch"): each function under its TypeScript name and with its TypeScript type, calling its Rust twin
// in src/native/index.ts. A function given an open graph passes the twin the graph's file, which the
// addon opens itself. src/index.ts re-exports these, so tmb's imports and types do not change.
//
// What crosses differently:
// - an area filter (areaFilter, symbolAreaFilter) remembers the areas it was made from, and a lookup
//   given one passes those areas to Rust, which filters by them itself;
// - an error the Rust core throws in the words of an error class is thrown as that class (errors.ts);
// - the open graph openGraphDb answers is bun:sqlite's Database on Bun and node:sqlite's on Node,
//   made or upgraded by Rust first;
// - a language module (LANGUAGES, languageNamed) holds its data and its tool's facts, not functions;
//   installTool installs a copy they give, downloading with Rust's own client.
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { GRAPH_SCHEMA_VERSION, PROGRAM_NAME, READ_ONLY_BUSY_TIMEOUT_MS } from "./constants.ts";
import { classifying } from "./errors.ts";
import * as native from "./index.ts";
import { typescriptProcessScript } from "./typescript-process-path.ts";

type Database = import("bun:sqlite").Database;
type Build = typeof import("../types.ts");
type Db = typeof import("../types.ts");
type Knowledge = typeof import("../types.ts");
type Lookups = typeof import("../types.ts");
type Impact = typeof import("../types.ts");
type NotRead = typeof import("../types.ts");
type Diagrams = typeof import("../types.ts");
type Git = typeof import("../types.ts");
type Languages = typeof import("../types.ts");
type Program = typeof import("../program.ts");
type Tooling = typeof import("../types.ts");
type AreaEdgesModule = typeof import("../types.ts");
type Unresolved = typeof import("../types.ts");
type Duplicates = typeof import("../types.ts");
type DeadCode = typeof import("../types.ts");
type AreaFilters = import("../types.ts").AreaFilters;
type AreaOptions = native.AreaOptions;

/** The addon's methods these exports call that src/native/index.ts does not wrap. */
const addon = native.nativeAddon as unknown as () => {
  graphDbOpen(file: string, program?: string): string;
  graphDbDropLayer(file: string, layer: string): void;
  graphDbLayerRow(file: string, layer: string): string;
  layerNoteText(column: string | null): string | null;
  buildLayer(file: string, repoDir: string, commit: string, layer: string, options?: string): string;
  testFilesOf(file: string, paths: string[]): string[];
  callsOf(file: string, layer: string): string;
  countsOf(rows: string): string;
  anchorsOf(markdown: string): string[];
  slugify(heading: string): string;
  languageModules(): string;
  languageTool(language: string): string | null;
  toolsInstallNamed(tool: string, places: string, platform?: string): string;
  toolsMissing(languages: string[], places: string): string;
  toolsRows(languages: string[], places: string): string;
  toolsLine(row: string): string;
  toolsBaseLanguages(file: string): string[];
  toolsMachinePlaces(env: string, program: string): string;
  planUpsertArea(file: string, rows: string, actor: string, input: string, commit: string): string;
  planRemoveArea(file: string, rows: string, name: string): string;
  planUpsertConcept(file: string, rows: string, actor: string, input: string, repoDir: string, commit: string): string;
  planUpsertDatabase(file: string, rows: string, actor: string, input: string): string;
  planRemoveDatabase(file: string, rows: string, name: string): string;
};

/** The file of an open graph, which the addon opens itself. */
function fileOf(db: Database): string {
  const file = (db as { filename?: string }).filename;
  if (typeof file !== "string" || file === "" || file === ":memory:") throw new Error("the code graph's lookups read a graph file: open it with openGraphDb or openGraphFileReadOnly");
  return file;
}

// ---- the open graph

type Handle = { exec(sql: string): unknown; close(): void };

/** One pragma's value on an open handle, bun:sqlite's or node:sqlite's. */
function pragma(db: Handle, name: string): unknown {
  const reader = db as unknown as { query?(sql: string): { get(): unknown }; prepare(sql: string): { get(): unknown } };
  const row = (reader.query ? reader.query(`PRAGMA ${name}`) : reader.prepare(`PRAGMA ${name}`)).get() as Record<string, unknown>;
  return Object.values(row)[0];
}

/** A handle on the graph file: bun:sqlite's Database on Bun, node:sqlite's DatabaseSync (with its `filename`) on Node. */
function openHandle(file: string, readOnly: boolean): Database {
  const require = createRequire(import.meta.url);
  if (process.versions.bun !== undefined) {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    return readOnly ? new Database(file, { readwrite: true, create: false, strict: true }) : new Database(file, { create: true, strict: true });
  }
  const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (file: string) => Handle };
  const db = new DatabaseSync(file);
  Object.defineProperty(db, "filename", { value: file, enumerable: true });
  return db as unknown as Database;
}

/** How long a write waits on another writer, as the TypeScript's openGraphDb sets it. */
const BUSY_TIMEOUT_MS = 30_000;

export const graphDbPath: Db["graphDbPath"] = (projectDir, repo = null, dataDir) => native.graphDbPathNative(projectDir, repo, dataDir);

export const openGraphDb: Db["openGraphDb"] = (projectDir, repo = null, files = {}) => {
  const file = graphDbPath(projectDir, repo, files.dataDir);
  mkdirSync(path.dirname(file), { recursive: true });
  classifying(() => addon().graphDbOpen(file, files.program));
  const db = openHandle(file, false);
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
};

export const openGraphFileReadOnly: Db["openGraphFileReadOnly"] = (file, program = PROGRAM_NAME) => {
  if (!existsSync(file)) throw new Error(`no code graph at ${file}`);
  const db = openHandle(file, true);
  try {
    db.exec("PRAGMA query_only = ON");
    db.exec(`PRAGMA busy_timeout = ${READ_ONLY_BUSY_TIMEOUT_MS}`);
    const version = pragma(db, "user_version");
    if (version !== GRAPH_SCHEMA_VERSION) {
      throw new Error(`the code graph at ${file} has schema ${version}, not ${GRAPH_SCHEMA_VERSION}; an ordinary open upgrades an older one, and a newer one needs a newer ${program}`);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
};

export const openGraphDbReadOnly: Db["openGraphDbReadOnly"] = (projectDir, repo = null, files = {}) => openGraphFileReadOnly(graphDbPath(projectDir, repo, files.dataDir), files.program);
export const dropLayer: Db["dropLayer"] = (db, layer) => addon().graphDbDropLayer(fileOf(db), layer);
export const layerRow: Db["layerRow"] = (db, layer) => JSON.parse(addon().graphDbLayerRow(fileOf(db), layer));
export const layerNoteText: Db["layerNoteText"] = (column) => addon().layerNoteText(column);
export const layerNoteParts: Db["layerNoteParts"] = (column) => native.layerNotePartsNative(column);
export const layerInformationalNoteParts: Db["layerInformationalNoteParts"] = (layer) => native.layerInformationalNotePartsNative(layer);
export const newerGraphRefusal: Db["newerGraphRefusal"] = (file, version, program) => native.newerGraphRefusalNative(file, version, program);
export const taskLayer: Db["taskLayer"] = (taskId) => native.taskLayerNative(taskId);
export const featureLayer: Db["featureLayer"] = (featureId) => native.featureLayerNative(featureId);

// ---- the build

/** The TypeScript compiler's process script the build runs, found as typescript-process-path.ts says. */
export const typescriptScript = (): string | undefined => typescriptProcessScript();

export const buildLayer: Build["buildLayer"] = async (db, repoDir, commit, layer, options = {}) => {
  // The machine's places as JavaScript sees its environment, as the TypeScript build reads them when none are given.
  const places = options.places ?? machinePlaces();
  const json = JSON.stringify({ ...options, places, program: places.program, typescriptScript: typescriptScript() });
  return JSON.parse(classifying(() => addon().buildLayer(fileOf(db), repoDir, commit, layer, json)));
};
export const callsOf: Build["callsOf"] = (db, layer) => JSON.parse(addon().callsOf(fileOf(db), layer));
export const unresolvedCallsOf: Build["unresolvedCallsOf"] = (db, layer) => native.unresolvedCallsOfNative(fileOf(db), layer);
export const stillBuiltWith: Build["stillBuiltWith"] = (repoDir, recorded, places) => native.stillBuiltWithNative(repoDir, recorded, places);

// ---- areas and concepts

// The knowledge writes run on the caller's connection (rust/knowledge/src/plan.rs): tmb calls them
// inside a transaction it holds on the graph, whose write lock a connection of the addon's own would
// wait on until it failed as "database is locked". Rust is given the rows of the tables a write
// changes, read here inside the caller's transaction so it sees the caller's uncommitted rows, and
// answers the write's answer with the statements that make its change, which run here on `db`.
// Other tables, such as the base layer's files and symbols, Rust reads as committed: they are
// written by builds, which run on the addon's own connection and so never inside a caller's
// transaction.

const AREA_TABLES = ["areas", "area_placements"] as const;
const CONCEPT_TABLES = ["concepts", "concept_anchors"] as const;
const DATABASE_TABLES = ["databases"] as const;

type Statement = { sql: string; params: (string | number | null)[] };
type Prepared = { all(...params: unknown[]): unknown[]; run(...params: unknown[]): unknown };
const prepare = (db: Database, sql: string): Prepared => (db as unknown as { prepare(sql: string): Prepared }).prepare(sql);

/** Whether `db` is inside a transaction: bun:sqlite says it as `inTransaction`, node:sqlite as `isTransaction`; undefined when neither does. */
function inTransaction(db: Database): boolean | undefined {
  const handle = db as unknown as { inTransaction?: boolean; isTransaction?: boolean };
  return handle.inTransaction ?? handle.isTransaction;
}

/**
 * Runs a knowledge write planned by `plan` on `db`: inside the caller's transaction when one is open,
 * as a savepoint that rolls back with it, else in a transaction of its own that holds the write lock
 * from the first read, as the write ran before.
 */
function onCaller<T>(db: Database, tables: readonly string[], plan: (rows: string) => string): T {
  const own = inTransaction(db) === false;
  db.exec(own ? "BEGIN IMMEDIATE" : "SAVEPOINT code_graph_knowledge_write");
  try {
    const rows = Object.fromEntries(tables.map((table) => [table, prepare(db, `SELECT * FROM "${table}"`).all()]));
    const planned = JSON.parse(plan(JSON.stringify(rows))) as { answer: T; plan: Statement[] };
    for (const { sql, params } of planned.plan) prepare(db, sql).run(...params);
    db.exec(own ? "COMMIT" : "RELEASE code_graph_knowledge_write");
    return planned.answer;
  } catch (error) {
    db.exec(own ? "ROLLBACK" : "ROLLBACK TO code_graph_knowledge_write; RELEASE code_graph_knowledge_write");
    throw error;
  }
}

/** The areas each filter areaFilter and symbolAreaFilter made was made from. */
const FILTER_AREAS = new WeakMap<object, AreaOptions>();

/** The areas a lookup passes Rust for a filter: none for no filter; one made elsewhere is refused, as Rust filters by areas alone. */
function filterAreas(filter: AreaFilters | null | undefined): AreaOptions | undefined {
  if (filter === null || filter === undefined) return undefined;
  const areas = FILTER_AREAS.get(filter.path) ?? FILTER_AREAS.get(filter.symbol);
  if (areas === undefined) throw new Error("an area filter must be one areaFilter and symbolAreaFilter make: the code graph filters by its areas");
  return areas;
}

function remembered<F extends object>(filter: F | null, areas: AreaOptions): F | null {
  if (filter !== null) FILTER_AREAS.set(filter, { area: areas.area, skip: areas.skip });
  return filter;
}

export const areaFilter: Knowledge["areaFilter"] = (db, layer, options) => remembered(classifying(() => native.areaFilterNative(fileOf(db), layer, options)), options);
export const symbolAreaFilter: Knowledge["symbolAreaFilter"] = (db, layer, options) => remembered(classifying(() => native.symbolAreaFilterNative(fileOf(db), layer, options)), options);
export const areaFlags: Knowledge["areaFlags"] = (db, layer) => native.areaFlagsNative(fileOf(db), layer);
export const areasOf: Knowledge["areasOf"] = (db, paths) => native.areasOfNative(fileOf(db), paths);
export const listAreas: Knowledge["listAreas"] = (db) => native.listAreasNative(fileOf(db));
export const mainAreasOfPaths: Knowledge["mainAreasOfPaths"] = (db, paths) => native.mainAreasOfPathsNative(fileOf(db), paths);
export const removeArea: Knowledge["removeArea"] = (db, name) => onCaller(db, AREA_TABLES, (rows) => addon().planRemoveArea(fileOf(db), rows, name));
export const testFilesOf: Knowledge["testFilesOf"] = (db, paths) => new Set(addon().testFilesOf(fileOf(db), [...paths]));
export const unplacedFiles: Knowledge["unplacedFiles"] = (db, layer, limit = 50) => native.unplacedFilesNative(fileOf(db), layer, limit);
export const upsertArea: Knowledge["upsertArea"] = (db, actor, input, commit) =>
  onCaller(db, AREA_TABLES, (rows) => classifying(() => addon().planUpsertArea(fileOf(db), rows, JSON.stringify(actor), JSON.stringify(input), commit)));
export const languageCounts: Knowledge["languageCounts"] = (db, layer) => native.languageCountsNative(fileOf(db), layer);
export const laneOf: Knowledge["laneOf"] = (filePath) => native.laneOfNative(filePath);
export const anchorsOf: Knowledge["anchorsOf"] = (markdown) => new Set(addon().anchorsOf(markdown));
export const proseLines: Knowledge["proseLines"] = (markdown) => native.proseLinesNative(markdown);
export const slugify: Knowledge["slugify"] = (heading) => addon().slugify(heading);
export const areasOfSymbols: Knowledge["areasOfSymbols"] = (db, layer, symbols) => native.areasOfSymbolsNative(fileOf(db), layer, symbols);
export const lanesOfSymbols: Knowledge["lanesOfSymbols"] = (db, layer, symbols) => native.lanesOfSymbolsNative(fileOf(db), layer, symbols);
export const getConcept: Knowledge["getConcept"] = (db, idOrName) => native.getConceptNative(fileOf(db), idOrName);
export const listConcepts: Knowledge["listConcepts"] = (db, query) => native.listConceptsNative(fileOf(db), query);
export const parseAnchor: Knowledge["parseAnchor"] = (text) => native.parseAnchorNative(text);
export const upsertConcept: Knowledge["upsertConcept"] = (db, actor, input, at) =>
  onCaller(db, CONCEPT_TABLES, (rows) => classifying(() => addon().planUpsertConcept(fileOf(db), rows, JSON.stringify(actor), JSON.stringify(input), at.repoDir, at.commit)));
export const getDatabase: Knowledge["getDatabase"] = (db, idOrName) => native.getDatabaseNative(fileOf(db), idOrName);
export const listDatabases: Knowledge["listDatabases"] = (db) => native.listDatabasesNative(fileOf(db));
export const removeDatabase: Knowledge["removeDatabase"] = (db, name) => onCaller(db, DATABASE_TABLES, (rows) => addon().planRemoveDatabase(fileOf(db), rows, name));
export const upsertDatabase: Knowledge["upsertDatabase"] = (db, actor, input) =>
  onCaller(db, DATABASE_TABLES, (rows) => classifying(() => addon().planUpsertDatabase(fileOf(db), rows, JSON.stringify(actor), JSON.stringify(input))));
export const databaseDiagram: Diagrams["databaseDiagram"] = (db, layer, database) => classifying(() => native.databaseDiagramNative(fileOf(db), layer, database));
export const databaseOverview: Diagrams["databaseOverview"] = (db, layer) => native.databaseOverviewNative(fileOf(db), layer);
export const diagramMermaid: Diagrams["diagramMermaid"] = (diagram) => native.diagramMermaidNative(diagram);

// ---- git

export const baseCommit: Git["baseCommit"] = (repoDir, baseBranch) => native.baseCommitNative(repoDir, baseBranch);
export const hasNoCommit: Git["hasNoCommit"] = (repoDir) => native.hasNoCommitNative(repoDir);
export const resolveCommit: Git["resolveCommit"] = (repoDir, ref) => native.resolveCommitNative(repoDir, ref);

// ---- languages and their tools

type LanguageModule = NonNullable<ReturnType<Languages["languageNamed"]>>;
/** A tool's copy as Rust describes it: `tool` names it for toolsInstallNamed. */
type DescribedCopy = { tool: string };

/** A language's tool as Rust describes it, or undefined for a language with none. */
function toolOf(language: string): LanguageModule["tool"] {
  const described = addon().languageTool(language);
  return described === null ? undefined : (JSON.parse(described) as LanguageModule["tool"]);
}

/** A language module from Rust's fields, with its tool's facts. */
function moduleOf(fields: { name: string }): LanguageModule {
  const tool = toolOf(fields.name);
  return (tool === undefined ? fields : { ...fields, tool }) as LanguageModule;
}

export const LANGUAGES: Languages["LANGUAGES"] = (JSON.parse(addon().languageModules()) as { name: string }[]).map(moduleOf);
export const languageNamed: Languages["languageNamed"] = (name) => {
  const fields = native.languageNamedNative(name);
  return fields === null ? null : moduleOf(fields);
};
export const machinePlaces: Languages["machinePlaces"] = (env = process.env, program = PROGRAM_NAME) => JSON.parse(addon().toolsMachinePlaces(JSON.stringify(env), program));
export const programStateDir: Program["programStateDir"] = (name, env = process.env, platform) => native.programStateDirNative(name, env, platform);

export const baseLanguages: Tooling["baseLanguages"] = (db) => addon().toolsBaseLanguages(fileOf(db));
export const installsOff: Tooling["installsOff"] = (stateDir) => native.installsOffNative(stateDir);
export const toolLine: Tooling["toolLine"] = (row) => addon().toolsLine(JSON.stringify(row));
export const toolRows: Tooling["toolRows"] = (languages, places = machinePlaces()) => JSON.parse(addon().toolsRows([...languages], JSON.stringify(places)));
export const missingTools: Tooling["missingTools"] = (languages, places) => {
  const { offers, notes } = JSON.parse(addon().toolsMissing([...languages], JSON.stringify(places))) as { offers: { tool: string; languages: string[]; why: string }[]; notes: string[] };
  return { offers: offers.map((offer) => ({ ...offer, copy: toolOf(offer.languages[0]!)!.copy as never })), notes };
};
/** Installs a copy languageNamed or missingTools gave; Rust downloads it, so `fetch` and `releaseOf` are not used. */
export const installTool: Tooling["installTool"] = async (copy, options) => {
  const tool = (copy as unknown as Partial<DescribedCopy>).tool;
  if (typeof tool !== "string") throw new Error("installTool installs a tool's copy as languageNamed or missingTools give it");
  return JSON.parse(addon().toolsInstallNamed(tool, JSON.stringify(options.places), options.platform));
};

// ---- lookups

export const callerFilesOf: Lookups["callerFilesOf"] = (db, layer, ids, excluded) => native.callerFilesOfNative(fileOf(db), layer, ids, excluded);
export const countsOf: Lookups["countsOf"] = (rows) => JSON.parse(addon().countsOf(JSON.stringify(rows)));
export const find: Lookups["find"] = (db, layer, query, k = 10, filter = null) => classifying(() => native.findNative(fileOf(db), layer, query, k, filterAreas(filter)));
export const lookupSymbol: Lookups["lookupSymbol"] = (db, layer, name, filePath) => classifying(() => native.lookupSymbolNative(fileOf(db), layer, name, filePath));
export const nearestNames: Lookups["nearestNames"] = (db, layer, query, filter = null) => classifying(() => native.nearestNamesNative(fileOf(db), layer, query, filterAreas(filter)));
export const projectMap: Lookups["projectMap"] = (db, layer, options) => native.projectMapNative(fileOf(db), layer, options);
export const recordMiss: Lookups["recordMiss"] = (db, actor, lookup, query, detail = "") => native.recordMissNative(fileOf(db), actor, lookup, query, detail);
export const scope: Lookups["scope"] = (db, layer, input) => {
  const { filter, ...rest } = input;
  return classifying(() => native.scopeNative(fileOf(db), layer, { ...rest, ...filterAreas(filter) }));
};
export const symbolCard: Lookups["symbolCard"] = (db, layer, row) => native.symbolCardNative(fileOf(db), layer, row);
export const symbolsInFile: Lookups["symbolsInFile"] = (db, layer, filePath) => native.symbolsInFileNative(fileOf(db), layer, filePath);
export const callPaths: Impact["callPaths"] = (db, layer, from, to, maxDepth) => classifying(() => native.callPathsNative(fileOf(db), layer, from, to, maxDepth));
export const impact: Impact["impact"] = (db, layer, name, options = {}) => classifying(() => native.impactNative(fileOf(db), layer, name, options));
export const testsFor: Impact["testsFor"] = (db, layer, names) => classifying(() => native.testsForNative(fileOf(db), layer, names));
export const layerNotRead: NotRead["layerNotRead"] = (db, layer) => native.layerNotReadNative(fileOf(db), layer);
export const notReadNote: NotRead["notReadNote"] = (db, layer, asked) => native.notReadNoteNative(fileOf(db), layer, asked);
export const notReadLines: NotRead["notReadLines"] = (note) => native.notReadLinesNative(note);
export const notReadSummary: NotRead["notReadSummary"] = (notRead) => native.notReadSummaryNative(notRead);

// ---- the audits

export const areaEdges: AreaEdgesModule["areaEdges"] = (db, layer, options = {}) => classifying(() => native.areaEdgesNative(fileOf(db), layer, options));
export const isUnresolvedCallReason: Unresolved["isUnresolvedCallReason"] = (reason): reason is import("../types.ts").UnresolvedCallReason => native.isUnresolvedCallReasonNative(reason);
export const unresolvedCalls: Unresolved["unresolvedCalls"] = (db, layer, options = {}) => classifying(() => native.unresolvedCallsNative(fileOf(db), layer, options));
export const duplicates: Duplicates["duplicates"] = (db, layer, options = {}) => classifying(() => native.duplicatesNative(fileOf(db), layer, options));
export const normalizeSignature: Duplicates["normalizeSignature"] = (signature, lang = "") => native.normalizeSignatureNative(signature, lang);
export const deadCode: DeadCode["deadCode"] = (db, layer, options = {}) => {
  const { filter, ...rest } = options;
  return classifying(() => native.deadCodeNative(fileOf(db), layer, { ...rest, ...filterAreas(filter) }));
};
