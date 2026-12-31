// The package's exports answered by the Rust core (docs/RUST_MIGRATION.md, "Step 4: the rest, and the
// switch"): each function under its TypeScript name and with its TypeScript type, calling its Rust twin
// in src/native/index.ts. A function given an open graph passes the twin the addon's own connection
// the graph holds, so the twin runs on that connection, inside whatever transaction the host holds on
// it. src/index.ts re-exports these, so tmb's imports and types do not change.
//
// What crosses differently:
// - an area filter (areaFilter, symbolAreaFilter) remembers the areas it was made from, and a lookup
//   given one passes those areas to Rust, which filters by them itself;
// - an error the Rust core throws in the words of an error class is thrown as that class (errors.ts);
// - the open graph openGraphDb answers is a GraphDatabase (graph-database.ts): bun:sqlite's Database
//   API over the addon's own connection, so graph.db is opened by one SQLite library in the process
//   (docs/RUST_MIGRATION.md, "One SQLite library per process");
// - an answer with a renamed field also carries it under its old name, which no JSON of it shows (old-answer-fields.ts);
// - a language module (LANGUAGES, languageNamed) holds its data and its tool's facts, not functions;
//   installTool installs a copy they give, downloading with Rust's own client.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DATA_DIR_NAME, GRAPH_SCHEMA_VERSION, PROGRAM_NAME, READ_ONLY_BUSY_TIMEOUT_MS } from "./constants.ts";
import { classified, classifying } from "./errors.ts";
import { connectionOf, GraphDatabase } from "./graph-database.ts";
import * as native from "./index.ts";
import { withOldFields, withoutAnswered } from "./old-answer-fields.ts";
import { typescriptProcessScript } from "./typescript-process-path.ts";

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

type GraphArg = native.GraphArg;
type GraphHandle = native.GraphHandle;

/** The addon's methods these exports call that src/native/index.ts does not wrap. */
const addon = native.nativeAddon as unknown as () => {
  openGraphConnection(file: string, program?: string, readOnly?: boolean, busyTimeoutMs?: number, repoDir?: string): GraphHandle;
  graphDbDropLayer(db: GraphArg, layer: string): void;
  graphDbLayerRow(db: GraphArg, layer: string): string;
  layerNoteText(column: string | null): string | null;
  buildLayer(db: GraphArg, repoDir: string, commit: string, layer: string, options?: string): Promise<string>;
  testFilesOf(db: GraphArg, paths: string[]): string[];
  callsOf(db: GraphArg, layer: string): string;
  countsOf(rows: string): string;
  anchorsOf(markdown: string): string[];
  slugify(heading: string): string;
  languageModules(): string;
  stateFolderNames(): string[];
  languageTool(language: string, places?: string, repo?: string): string | null;
  toolNamed(tool: string): string | null;
  toolsInstallNamed(tool: string, places: string, platform?: string): Promise<string>;
  toolsMissing(languages: string[], places: string, repo?: string): string;
  toolsRows(languages: string[], places: string, repo?: string): string;
  toolsLine(row: string): string;
  toolsBaseLanguages(db: GraphArg): string[];
  toolsMachinePlaces(env: string, program: string): string;
  newOptionNames(given: string[]): string[];
};

/** The addon's handle of an open graph, on whose connection its twin runs; a graph another SQLite library opened is refused. */
const on = (db: unknown): GraphHandle => connectionOf(db).handle;

/** The options given, each old name replaced by its new one (rust/cli/src/old_names.rs); an option given by both is refused. */
function withNewNames<T extends object>(options: T): T {
  if (options === null) return options;
  const given = Object.entries(options).filter(([, value]) => value !== undefined);
  const names = classifying(() => addon().newOptionNames(given.map(([name]) => name)));
  return Object.fromEntries(given.map(([, value], at) => [names[at], value])) as T;
}

// ---- the open graph

export const graphDbPath: Db["graphDbPath"] = (projectDir, repo = null, dataDir) => native.graphDbPathNative(projectDir, repo, dataDir);

export const openGraphDb: Db["openGraphDb"] = (projectDir, repo = null, files = {}) => {
  const file = graphDbPath(projectDir, repo, files.dataDir);
  mkdirSync(path.dirname(file), { recursive: true });
  // The repo whose commits the graph's layers hold: a host's open may read `base`'s commit from it.
  const repoDir = repo === null ? projectDir : path.join(projectDir, repo);
  const db = new GraphDatabase(new native.NativeGraphConnection(classifying(() => addon().openGraphConnection(file, files.program, undefined, undefined, repoDir))));
  try {
    // The project's graph lies in its data folder, a linked worktree's in its main checkout's; a workspace's in folders below it.
    ignoreGraphFolder(repo === null ? path.dirname(file) : path.join(projectDir, files.dataDir ?? DATA_DIR_NAME));
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
};

/** Writes the .gitignore of a data folder named .code-graph when it has none, as `code-graph index` does (rust/cli/src/build_setup.rs); a folder of another name is its host's to ignore. */
function ignoreGraphFolder(folder: string): void {
  const ignore = path.join(folder, ".gitignore");
  if (path.basename(folder) === DATA_DIR_NAME && !existsSync(ignore)) writeFileSync(ignore, "*\n");
}

export const openGraphFileReadOnly: Db["openGraphFileReadOnly"] = (file, program = PROGRAM_NAME) => {
  if (!existsSync(file)) throw new Error(`no code graph at ${file}`);
  const db = new GraphDatabase(new native.NativeGraphConnection(classifying(() => addon().openGraphConnection(file, program, true, READ_ONLY_BUSY_TIMEOUT_MS))));
  try {
    const version = Object.values(db.query("PRAGMA user_version").get() as Record<string, unknown>)[0];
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
export const dropLayer: Db["dropLayer"] = (db, layer) => addon().graphDbDropLayer(on(db), layer);
export const layerRow: Db["layerRow"] = (db, layer) => JSON.parse(addon().graphDbLayerRow(on(db), layer));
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
  // The addon builds on libuv's thread pool, so the caller's event loop runs meanwhile; its
  // rejection is thrown as the class its words name, as a synchronous refusal is.
  try {
    return JSON.parse(await addon().buildLayer(on(db), repoDir, commit, layer, json));
  } catch (error) {
    throw classified(error);
  }
};
export const callsOf: Build["callsOf"] = (db, layer) => JSON.parse(addon().callsOf(on(db), layer));
export const unresolvedCallsOf: Build["unresolvedCallsOf"] = (db, layer) => native.unresolvedCallsOfNative(on(db), layer);
export const stillBuiltWith: Build["stillBuiltWith"] = (repoDir, recorded, places) => native.stillBuiltWithNative(repoDir, recorded, places, typescriptScript());

// ---- areas and concepts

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

export const areaFilter: Knowledge["areaFilter"] = (db, layer, options) => remembered(classifying(() => native.areaFilterNative(on(db), layer, options)), options);
export const symbolAreaFilter: Knowledge["symbolAreaFilter"] = (db, layer, options) => remembered(classifying(() => native.symbolAreaFilterNative(on(db), layer, options)), options);
export const areaFlags: Knowledge["areaFlags"] = (db, layer) => native.areaFlagsNative(on(db), layer);
export const areasOf: Knowledge["areasOf"] = (db, paths) => native.areasOfNative(on(db), paths);
export const listAreas: Knowledge["listAreas"] = (db) => withOldFields("listAreas", native.listAreasNative(on(db)));
export const mainAreasOfPaths: Knowledge["mainAreasOfPaths"] = (db, paths) => native.mainAreasOfPathsNative(on(db), paths);
export const removeArea: Knowledge["removeArea"] = (db, name) => native.removeAreaNative(on(db), name);
export const testFilesOf: Knowledge["testFilesOf"] = (db, paths) => new Set(addon().testFilesOf(on(db), [...paths]));
export const unplacedFiles: Knowledge["unplacedFiles"] = (db, layer, limit = 50) => native.unplacedFilesNative(on(db), layer, limit);
export const upsertArea: Knowledge["upsertArea"] = (db, actor, input, commit) => withOldFields("upsertArea", classifying(() => native.upsertAreaNative(on(db), actor, withNewNames(withoutAnswered(input)), commit)));
export const languageCounts: Knowledge["languageCounts"] = (db, layer) => native.languageCountsNative(on(db), layer);
export const laneOf: Knowledge["laneOf"] = (filePath) => native.laneOfNative(filePath);
export const anchorsOf: Knowledge["anchorsOf"] = (markdown) => new Set(addon().anchorsOf(markdown));
export const proseLines: Knowledge["proseLines"] = (markdown) => native.proseLinesNative(markdown);
export const slugify: Knowledge["slugify"] = (heading) => addon().slugify(heading);
export const areasOfSymbols: Knowledge["areasOfSymbols"] = (db, layer, symbols) => native.areasOfSymbolsNative(on(db), layer, symbols);
export const lanesOfSymbols: Knowledge["lanesOfSymbols"] = (db, layer, symbols) => native.lanesOfSymbolsNative(on(db), layer, symbols);
export const getConcept: Knowledge["getConcept"] = (db, idOrName) => native.getConceptNative(on(db), idOrName);
export const listConcepts: Knowledge["listConcepts"] = (db, query) => native.listConceptsNative(on(db), query);
export const conceptPage = ((db, layer, options) => classifying(() => native.conceptPageNative(on(db), layer, options))) as Knowledge["conceptPage"];
export const parseAnchor: Knowledge["parseAnchor"] = (text) => native.parseAnchorNative(text);
export const upsertConcept: Knowledge["upsertConcept"] = (db, actor, input, at) => classifying(() => native.upsertConceptNative(on(db), actor, input, at));
export const removeConcept: Knowledge["removeConcept"] = (db, name) => native.removeConceptNative(on(db), name);
export const getDatabase: Knowledge["getDatabase"] = (db, idOrName) => native.getDatabaseNative(on(db), idOrName);
export const listDatabases: Knowledge["listDatabases"] = (db) => native.listDatabasesNative(on(db));
export const removeDatabase: Knowledge["removeDatabase"] = (db, name) => native.removeDatabaseNative(on(db), name);
export const upsertDatabase: Knowledge["upsertDatabase"] = (db, actor, input) => classifying(() => native.upsertDatabaseNative(on(db), actor, input));
export const exportKnowledge: Knowledge["exportKnowledge"] = (db) => native.exportKnowledgeNative(on(db));
export const importKnowledge: Knowledge["importKnowledge"] = (db, actor, text, repoDir) => native.importKnowledgeNative(on(db), actor, text, repoDir);
export const databaseDiagram: Diagrams["databaseDiagram"] = (db, layer, database) => classifying(() => native.databaseDiagramNative(on(db), layer, database));
export const databaseOverview: Diagrams["databaseOverview"] = (db, layer) => native.databaseOverviewNative(on(db), layer);
export const diagramMermaid: Diagrams["diagramMermaid"] = (diagram) => native.diagramMermaidNative(diagram);

// ---- git

export const baseCommit: Git["baseCommit"] = (repoDir, baseBranch) => native.baseCommitNative(repoDir, baseBranch);
export const hasNoCommit: Git["hasNoCommit"] = (repoDir) => native.hasNoCommitNative(repoDir);
export const resolveCommit: Git["resolveCommit"] = (repoDir, ref) => native.resolveCommitNative(repoDir, ref);

// ---- languages and their tools

type LanguageModule = NonNullable<ReturnType<Languages["languageNamed"]>>;
/** A tool's copy as Rust describes it: `tool` names it for toolsInstallNamed. */
type DescribedCopy = { tool: string };

/** A language's tool as Rust describes it, chosen as the build chooses it for the machine's places and the working folder's repo, or undefined for a language with none. */
function toolOf(language: string): LanguageModule["tool"] {
  const described = addon().languageTool(language);
  return described === null ? undefined : (JSON.parse(described) as LanguageModule["tool"]);
}

/** The copy of the tool a name from Rust names, as Rust describes it. */
function copyOfTool(tool: string): import("../types.ts").Offer["copy"] {
  const described = addon().toolNamed(tool);
  if (described === null) throw new Error(`code-graph-tools has no tool named ${tool}`);
  return (JSON.parse(described) as { copy: import("../types.ts").Offer["copy"] }).copy;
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
export const STATE_FOLDER_NAMES: Tooling["STATE_FOLDER_NAMES"] = addon().stateFolderNames();

export const baseLanguages: Tooling["baseLanguages"] = (db) => addon().toolsBaseLanguages(on(db));
export const installsOff: Tooling["installsOff"] = (stateDir) => native.installsOffNative(stateDir);
export const toolLine: Tooling["toolLine"] = (row) => addon().toolsLine(JSON.stringify(row));
export const toolRows: Tooling["toolRows"] = (languages, places = machinePlaces(), repo) => JSON.parse(addon().toolsRows([...languages], JSON.stringify(places), repo));
export const missingTools: Tooling["missingTools"] = (languages, places, repo) => {
  const { offers, notes } = JSON.parse(addon().toolsMissing([...languages], JSON.stringify(places), repo)) as { offers: { tool: string; languages: string[]; why: string }[]; notes: string[] };
  // Each offer's copy is the tool it names, so what is installed is what was offered.
  return { offers: offers.map((offer) => ({ ...offer, copy: copyOfTool(offer.tool) })), notes };
};
/** Installs a copy languageNamed or missingTools gave; Rust downloads it, so `fetch` and `releaseOf` are not used. */
export const installTool: Tooling["installTool"] = async (copy, options) => {
  const tool = (copy as unknown as Partial<DescribedCopy>).tool;
  if (typeof tool !== "string") throw new Error("installTool installs a tool's copy as languageNamed or missingTools give it");
  // The addon downloads on libuv's thread pool, so the caller's event loop runs meanwhile.
  return JSON.parse(await addon().toolsInstallNamed(tool, JSON.stringify(options.places), options.platform));
};

// ---- lookups

export const callerFilesOf: Lookups["callerFilesOf"] = (db, layer, ids, excluded) => native.callerFilesOfNative(on(db), layer, ids, excluded);
export const countsOf: Lookups["countsOf"] = (rows) => JSON.parse(addon().countsOf(JSON.stringify(rows)));
export const find: Lookups["find"] = (db, layer, query, k = 10, filter = null) => withOldFields("find", classifying(() => native.findNative(on(db), layer, query, k, filterAreas(filter))));
export const lookupSymbol: Lookups["lookupSymbol"] = (db, layer, name, filePath) => withOldFields("lookupSymbol", classifying(() => native.lookupSymbolNative(on(db), layer, name, filePath)));
export const nearestNames: Lookups["nearestNames"] = (db, layer, query, filter = null) => classifying(() => native.nearestNamesNative(on(db), layer, query, filterAreas(filter)));
export const projectMap: Lookups["projectMap"] = (db, layer, options) => withOldFields("projectMap", native.projectMapNative(on(db), layer, options));
export const recordMiss: Lookups["recordMiss"] = (db, actor, lookup, query, detail = "") => native.recordMissNative(on(db), actor, lookup, query, detail);
export const scope: Lookups["scope"] = (db, layer, input) => {
  const { filter, ...rest } = input;
  return withOldFields("scope", classifying(() => native.scopeNative(on(db), layer, { ...rest, ...filterAreas(filter) })));
};
export const symbolCard: Lookups["symbolCard"] = (db, layer, row) => withOldFields("symbolCard", native.symbolCardNative(on(db), layer, row));
export const symbolsInFile: Lookups["symbolsInFile"] = (db, layer, filePath) => native.symbolsInFileNative(on(db), layer, filePath);
export const callPaths: Impact["callPaths"] = (db, layer, from, to, maxDepth, filePath) => classifying(() => native.callPathsNative(on(db), layer, from, to, maxDepth, filePath));
export const impact: Impact["impact"] = (db, layer, name, options = {}) => withOldFields("impact", classifying(() => native.impactNative(on(db), layer, name, withNewNames(options))));
export const testsFor: Impact["testsFor"] = (db, layer, names, filePath, limit) => classifying(() => native.testsForNative(on(db), layer, names, filePath, limit));
export const layerNotRead: NotRead["layerNotRead"] = (db, layer) => native.layerNotReadNative(on(db), layer);
export const notReadNote: NotRead["notReadNote"] = (db, layer, asked) => native.notReadNoteNative(on(db), layer, asked);
export const notReadLines: NotRead["notReadLines"] = (note) => native.notReadLinesNative(note);
export const notReadSummary: NotRead["notReadSummary"] = (notRead) => native.notReadSummaryNative(notRead);

// ---- the audits

export const areaEdges: AreaEdgesModule["areaEdges"] = (db, layer, options = {}) => withOldFields("areaEdges", classifying(() => native.areaEdgesNative(on(db), layer, withNewNames(options))));
export const isUnresolvedCallReason: Unresolved["isUnresolvedCallReason"] = (reason): reason is import("../types.ts").UnresolvedCallReason => native.isUnresolvedCallReasonNative(reason);
export const unresolvedCalls: Unresolved["unresolvedCalls"] = (db, layer, options = {}) => classifying(() => native.unresolvedCallsNative(on(db), layer, options));
export const duplicates: Duplicates["duplicates"] = (db, layer, options = {}) => classifying(() => native.duplicatesNative(on(db), layer, options));
export const normalizeSignature: Duplicates["normalizeSignature"] = (signature, lang = "") => native.normalizeSignatureNative(signature, lang);
export const deadCode: DeadCode["deadCode"] = (db, layer, options = {}) => {
  const { filter, ...rest } = options;
  return classifying(() => native.deadCodeNative(on(db), layer, { ...rest, ...filterAreas(filter) }));
};
