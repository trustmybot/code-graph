// The entry point to the project's areas, concepts and named databases, which the planner writes and the graph stores,
// and the test-path rule that places test files. Files outside knowledge/ import it only
// through this file.
export { type Area, type AreaFlags, areaFilter, areaFlags, areasOf, listAreas, mainAreasOfPaths, recheckAreas, removeArea, TESTS_AREA, testFilesOf, UnknownAreaError, unplacedFiles, upsertArea } from "./areas.ts";
export { areasOfSymbols, laneOfSymbolAreas, lanesOfSymbols, symbolAreaFilter } from "./area-symbols.ts";
export { type Placement, placementText } from "./area-placements.ts";
export { type Concept, CONCEPT_KINDS, type ConceptKind, conceptsOn, getConcept, listConcepts, parseAnchor, recheckConcepts, upsertConcept } from "./concepts.ts";
export { type LanguageCount, languageCounts } from "./language-counts.ts";
export { type Lane, laneOf } from "./test-paths.ts";
export { databaseOfPath, type DatabaseRefusal, getDatabase, listDatabases, type NamedDatabase, removeDatabase, UnknownDatabaseError, upsertDatabase } from "./databases.ts";
export { anchorsOf, proseLines, slugify } from "./markdown-headings.ts";
