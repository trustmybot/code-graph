// The entry point to the code graph. Other engine folders import this folder only through this file.
// Every function and class here is answered by the Rust core (src/native/package.ts, docs/RUST_MIGRATION.md,
// "Step 4: the rest, and the switch"); the constants are the data Rust uses too (src/native/constants.ts).
// The types still come from the TypeScript modules, so the package's names and types do not change.
export type { Area, AreaFlags } from "./types.ts";
export { areaFilter, areaFlags, areasOf, listAreas, mainAreasOfPaths, removeArea, testFilesOf, unplacedFiles, upsertArea } from "./native/package.ts";
export { TESTS_AREA } from "./native/constants.ts";
export { UnknownAreaError } from "./native/errors.ts";
export type { BuildOptions, BuildStats, UnresolvedCallCount } from "./types.ts";
export { buildLayer, callsOf, stillBuiltWith, unresolvedCallsOf } from "./native/package.ts";
export { EXTRACTOR_VERSION, FUNCTION_KINDS, MINIFIED, TOO_DEEP, TOO_LARGE } from "./native/constants.ts";
export type { CodeType, Lane, LanguageCount } from "./types.ts";
export { languageCounts, laneOf } from "./native/package.ts";
export { anchorsOf, proseLines, slugify } from "./native/package.ts";
export type { Placement } from "./types.ts";
export { areasOfSymbols, lanesOfSymbols, symbolAreaFilter } from "./native/package.ts";
export type { Concept, ConceptKind, ConceptName, ConceptPageOptions, ConceptPaging, UncalledAnchor, UncalledAnchors } from "./types.ts";
export { conceptPage, getConcept, listConcepts, parseAnchor, removeConcept, upsertConcept } from "./native/package.ts";
export { CONCEPT_KINDS } from "./native/constants.ts";
export type { GraphDatabase, GraphFiles, LayerRow } from "./types.ts";
export { dropLayer, featureLayer, graphDbPath, layerInformationalNoteParts, layerNoteParts, layerNoteText, layerRow, newerGraphRefusal, openGraphDb, openGraphDbReadOnly, openGraphFileReadOnly, taskLayer } from "./native/package.ts";
export { BASE_LAYER, GRAPH_SCHEMA_VERSION, READ_ONLY_BUSY_TIMEOUT_MS } from "./native/constants.ts";
export type { DatabaseDiagram, DatabaseOverview, DatabaseSummary, DiagramColumn, DiagramLink, DiagramMark, DiagramTable } from "./types.ts";
export { databaseDiagram, databaseOverview, diagramMermaid } from "./native/package.ts";
export { DIAGRAM_MARKS } from "./native/constants.ts";
export type { DatabaseRefusal, NamedDatabase } from "./types.ts";
export { getDatabase, listDatabases, removeDatabase, upsertDatabase } from "./native/package.ts";
export type { KnowledgeImported, KnowledgeRefusal } from "./types.ts";
export { exportKnowledge, importKnowledge } from "./native/package.ts";
export { UnknownDatabaseError } from "./native/errors.ts";
export { baseCommit, hasNoCommit, resolveCommit } from "./native/package.ts";
export type { Actor } from "./types.ts";
export type { CopyPlaces } from "./types.ts";
export { LANGUAGES, languageNamed, machinePlaces } from "./native/package.ts";
export { NODE_LABELS } from "./native/constants.ts";
export { programStateDir, STATE_FOLDER_NAMES } from "./native/package.ts";
export { PROGRAM_NAME, STATE_DIR_ENV } from "./native/constants.ts";
export { ADDON_ENV } from "./native/constants.ts";
export { AddonMissingError } from "./native/errors.ts";
export type { AreaFilters, CalleeRow, CallCounts, CallerFile, CallsTo, CallsToState, Hit, MapResult, MayEdgeRow, NearName, PathFilter, ProductFileTest, RefRow, ScopeResult, SpanSymbol, SymbolCard } from "./types.ts";
export { callerFilesOf, countsOf, find, lookupSymbol, nearestNames, projectMap, recordMiss, scope, symbolCard, symbolsInFile } from "./native/package.ts";
export { CALL_EDGES, FIND_MAX } from "./native/constants.ts";
export type { CallPath, CoveringTest, ImpactAnswer, ImpactCaller, ImpactNode, MayImpactCaller, NameMiss, NotFollowed, PathAnswer, PathStep, TestsForAnswer, UnreachableSymbol, UnreachableTest } from "./types.ts";
export { callPaths, impact, testsFor } from "./native/package.ts";
export { IMPACT_LIMIT, IMPACT_LIMIT_MAX, PATH_MAX_DEPTH, PATH_MAX_DEPTH_CAP, PATHS_MAX } from "./native/constants.ts";
export type { NotReadNote } from "./types.ts";
export { layerNotRead, notReadLines, notReadNote, notReadSummary } from "./native/package.ts";
export type { CallState } from "./types.ts";
export { UNTRUSTED_NOTE } from "./native/constants.ts";
export type { AreaEdgeCount, AreaEdgeKind, AreaEdges, AreaEdgeSample, AreaEdgesOptions, AreaFilePair, AreaPairCount, ImportUse } from "./types.ts";
export { areaEdges } from "./native/package.ts";
export { AREA_EDGE_KINDS, AREA_EDGE_SAMPLES, AREA_EDGES_LIMIT, AREA_EDGES_LIMIT_MAX } from "./native/constants.ts";
export type { InstallOptions, ToolRow } from "./types.ts";
export { baseLanguages, installsOff, installTool, missingTools, toolLine, toolRows } from "./native/package.ts";
export type { ResolutionStrategy } from "./types.ts";
export { DEFAULT_RESOLUTION_STRATEGY, RESOLUTION_STRATEGIES, TYPE_BASED } from "./native/constants.ts";
export type {
  UnresolvedCallReason,
  UnresolvedCalls,
  UnresolvedCallSite,
  UnresolvedGrouping,
  UnresolvedNameCount,
  UnresolvedNameGroup,
  UnresolvedOptions,
  UnresolvedReasonCount,
  UnresolvedReasonGroup,
} from "./types.ts";
export { isUnresolvedCallReason, unresolvedCalls } from "./native/package.ts";
export { UNRESOLVED_CALL_REASONS, UNRESOLVED_GROUPINGS, UNRESOLVED_LIMIT_DEFAULT, UNRESOLVED_LIMIT_MAX, UNRESOLVED_SITES_DEFAULT, UNRESOLVED_SITES_MAX } from "./native/constants.ts";
export { UnknownReasonError } from "./native/errors.ts";
export type { DuplicateBy, DuplicateGroup, DuplicateMember, DuplicatesOptions, DuplicatesResult } from "./types.ts";
export { duplicates, normalizeSignature } from "./native/package.ts";
export { DUPLICATE_BY, DUPLICATE_KINDS, DUPLICATE_MEMBERS_MAX, DUPLICATES_LIMIT, DUPLICATES_LIMIT_MAX } from "./native/constants.ts";
export { UnknownKindError } from "./native/errors.ts";
export type { DeadCodeAnswer, DeadCodeCategory, DeadCodeKind, DeadCodeOptions, DeadCodeReachability, DeadCodeRow } from "./types.ts";
export { deadCode } from "./native/package.ts";
export { DEAD_CODE_CATEGORIES, DEAD_CODE_KINDS, DEAD_CODE_LIMIT, DEAD_CODE_LIMIT_MAX } from "./native/constants.ts";
export { OlderExtractorError } from "./native/errors.ts";
