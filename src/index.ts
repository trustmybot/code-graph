// The entry point to the code graph. Other engine folders import this folder only through this file.
export { type Area, type AreaFlags, areaFilter, areaFlags, areasOf, listAreas, mainAreasOfPaths, removeArea, TESTS_AREA, testFilesOf, UnknownAreaError, unplacedFiles, upsertArea } from "./knowledge/index.ts";
export { type BuildOptions, buildLayer, type BuildStats, callsOf, EXTRACTOR_VERSION, FUNCTION_KINDS, MINIFIED, stillBuiltWith, TOO_LARGE, type UnresolvedCallCount, unresolvedCallsOf } from "./build.ts";
export { type Lane, type LanguageCount, languageCounts, laneOf } from "./knowledge/index.ts";
export { anchorsOf, proseLines, slugify } from "./knowledge/index.ts";
export { areasOfSymbols, lanesOfSymbols, type Placement, symbolAreaFilter } from "./knowledge/index.ts";
export { type Concept, CONCEPT_KINDS, type ConceptKind, getConcept, listConcepts, parseAnchor, upsertConcept } from "./knowledge/index.ts";
export { BASE_LAYER, dropLayer, featureLayer, GRAPH_SCHEMA_VERSION, type GraphFiles, graphDbPath, type LayerRow, layerInformationalNoteParts, layerNoteParts, layerNoteText, layerRow, newerGraphRefusal, openGraphDb, openGraphDbReadOnly, openGraphFileReadOnly, READ_ONLY_BUSY_TIMEOUT_MS, taskLayer } from "./database/index.ts";
export {
  type DatabaseDiagram,
  databaseDiagram,
  type DatabaseOverview,
  databaseOverview,
  type DatabaseSummary,
  type DiagramColumn,
  type DiagramLink,
  type DiagramMark,
  DIAGRAM_MARKS,
  diagramMermaid,
  type DiagramTable,
} from "./diagrams.ts";
export { type DatabaseRefusal, getDatabase, listDatabases, type NamedDatabase, removeDatabase, UnknownDatabaseError, upsertDatabase } from "./knowledge/index.ts";
export { baseCommit, hasNoCommit, resolveCommit } from "./git-source.ts";
export type { Actor } from "./actor.ts";
export { type CopyPlaces, LANGUAGES, languageNamed, machinePlaces, NODE_LABELS } from "./languages/index.ts";
export { PROGRAM_NAME, programStateDir, STATE_DIR_ENV } from "./program.ts";
export { CALL_EDGES, type CalleeRow, type CallCounts, type CallsTo, type CallsToState, type CallerFile, callerFilesOf, countsOf, find, FIND_MAX, type Hit, lookupSymbol, type MapResult, type MayEdgeRow, type NearName, nearestNames, type AreaFilters, type PathFilter, projectMap, recordMiss, type RefRow, scope, type ScopeResult, type SpanSymbol, type SymbolCard, symbolCard, symbolsInFile } from "./lookups.ts";
export { type CallPath, callPaths, type CoveringTest, impact, type ImpactAnswer, type ImpactCaller, IMPACT_LIMIT, IMPACT_LIMIT_MAX, type ImpactNode, type MayImpactCaller, type NameMiss, type PathAnswer, PATH_MAX_DEPTH, PATH_MAX_DEPTH_CAP, PATHS_MAX, type PathStep, testsFor, type TestsForAnswer } from "./impact.ts";
export { layerNotRead, notReadLines, notReadNote, type NotReadNote, notReadSummary } from "./not-read.ts";
export type { CallState } from "./resolve.ts";
export { UNTRUSTED_NOTE } from "./summary.ts";
export {
  AREA_EDGE_KINDS,
  AREA_EDGE_SAMPLES,
  type AreaEdgeCount,
  type AreaEdgeKind,
  type AreaEdges,
  areaEdges,
  AREA_EDGES_LIMIT,
  AREA_EDGES_LIMIT_MAX,
  type AreaEdgeSample,
  type AreaEdgesOptions,
  type AreaFilePair,
  type AreaPairCount,
} from "./audits/area-edges.ts";
export { baseLanguages, type InstallOptions, installsOff, installTool, missingTools, toolLine, type ToolRow, toolRows } from "./tooling/index.ts";
export { DEFAULT_RESOLUTION_STRATEGY, RESOLUTION_STRATEGIES, type ResolutionStrategy, TYPE_BASED } from "./database/index.ts";
export {
  isUnresolvedCallReason,
  UNRESOLVED_CALL_REASONS,
  UNRESOLVED_GROUPINGS,
  UNRESOLVED_LIMIT_DEFAULT,
  UNRESOLVED_LIMIT_MAX,
  type UnresolvedCallReason,
  type UnresolvedCalls,
  unresolvedCalls,
  type UnresolvedCallSite,
  type UnresolvedGrouping,
  type UnresolvedNameCount,
  type UnresolvedNameGroup,
  type UnresolvedOptions,
  type UnresolvedReasonCount,
  type UnresolvedReasonGroup,
  UnknownReasonError,
} from "./audits/unresolved.ts";
export { DUPLICATE_BY, DUPLICATE_KINDS, DUPLICATE_MEMBERS_MAX, type DuplicateBy, type DuplicateGroup, type DuplicateMember, duplicates, DUPLICATES_LIMIT, DUPLICATES_LIMIT_MAX, type DuplicatesOptions, type DuplicatesResult, normalizeSignature, UnknownKindError } from "./audits/duplicates.ts";
export { DEAD_CODE_CATEGORIES, DEAD_CODE_KINDS, DEAD_CODE_LIMIT, DEAD_CODE_LIMIT_MAX, deadCode, type DeadCodeAnswer, type DeadCodeCategory, type DeadCodeKind, type DeadCodeOptions, type DeadCodeRow, OlderExtractorError } from "./audits/dead-code.ts";
