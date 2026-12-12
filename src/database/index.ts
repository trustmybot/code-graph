// The entry point to the code graph's database: its SQLite schema and layers, opening it, and the
// resolution strategies it stores. Files outside database/ import it only through this file.
export { BASE_LAYER, dropLayer, ensureTestsArea, featureLayer, GRAPH_SCHEMA_VERSION, type GraphFiles, graphDbPath, type LayerRow, layerInformationalNoteParts, layerNoteColumn, layerNoteParts, layerNoteText, layerRow, type MayEdgeRule, newerGraphRefusal, openGraphDb, openGraphDbReadOnly, openGraphFileReadOnly, READ_ONLY_BUSY_TIMEOUT_MS, TESTS_AREA, taskLayer } from "./db.ts";
export { DEFAULT_RESOLUTION_STRATEGY, NAME_BASED, RESOLUTION_STRATEGIES, type ResolutionStrategy, TYPE_BASED } from "./strategies.ts";
