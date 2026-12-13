// The switch (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch"): the package's two entry
// points keep the names they had, and each function and class behind them is the Rust core's. The
// constants are data both sides hold, so they stay TypeScript, with the same values as the modules
// that held them; the errors a caller checks with instanceof keep their classes.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as root from "../../src/index.ts";
import * as mcp from "../../src/mcp/index.ts";
import * as mcpServer from "../../src/mcp/server.ts";
import * as mcpTools from "../../src/mcp/tools.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

/** Each value src/index.ts exported before the switch, by the module that held it. */
const BEFORE: [string, string[]][] = [
  ["../../src/knowledge/index.ts", ["areaFilter", "areaFlags", "areasOf", "listAreas", "mainAreasOfPaths", "removeArea", "TESTS_AREA", "testFilesOf", "UnknownAreaError", "unplacedFiles", "upsertArea", "languageCounts", "laneOf", "anchorsOf", "proseLines", "slugify", "areasOfSymbols", "lanesOfSymbols", "symbolAreaFilter", "CONCEPT_KINDS", "getConcept", "listConcepts", "parseAnchor", "upsertConcept", "getDatabase", "listDatabases", "removeDatabase", "UnknownDatabaseError", "upsertDatabase"]],
  ["../../src/build.ts", ["buildLayer", "callsOf", "EXTRACTOR_VERSION", "FUNCTION_KINDS", "MINIFIED", "stillBuiltWith", "TOO_LARGE", "unresolvedCallsOf"]],
  ["../../src/database/index.ts", ["BASE_LAYER", "dropLayer", "featureLayer", "GRAPH_SCHEMA_VERSION", "graphDbPath", "layerInformationalNoteParts", "layerNoteParts", "layerNoteText", "layerRow", "newerGraphRefusal", "openGraphDb", "openGraphDbReadOnly", "openGraphFileReadOnly", "READ_ONLY_BUSY_TIMEOUT_MS", "taskLayer", "DEFAULT_RESOLUTION_STRATEGY", "RESOLUTION_STRATEGIES", "TYPE_BASED"]],
  ["../../src/diagrams.ts", ["databaseDiagram", "databaseOverview", "DIAGRAM_MARKS", "diagramMermaid"]],
  ["../../src/git-source.ts", ["baseCommit", "hasNoCommit", "resolveCommit"]],
  ["../../src/languages/index.ts", ["LANGUAGES", "languageNamed", "machinePlaces", "NODE_LABELS"]],
  ["../../src/program.ts", ["PROGRAM_NAME", "programStateDir", "STATE_DIR_ENV"]],
  ["../../src/lookups.ts", ["CALL_EDGES", "callerFilesOf", "countsOf", "find", "FIND_MAX", "lookupSymbol", "nearestNames", "projectMap", "recordMiss", "scope", "symbolCard", "symbolsInFile"]],
  ["../../src/impact.ts", ["callPaths", "impact", "IMPACT_LIMIT", "IMPACT_LIMIT_MAX", "PATH_MAX_DEPTH", "PATH_MAX_DEPTH_CAP", "PATHS_MAX", "testsFor"]],
  ["../../src/not-read.ts", ["layerNotRead", "notReadLines", "notReadNote", "notReadSummary"]],
  ["../../src/summary.ts", ["UNTRUSTED_NOTE"]],
  ["../../src/audits/area-edges.ts", ["AREA_EDGE_KINDS", "AREA_EDGE_SAMPLES", "areaEdges", "AREA_EDGES_LIMIT", "AREA_EDGES_LIMIT_MAX"]],
  ["../../src/tooling/index.ts", ["baseLanguages", "installsOff", "installTool", "missingTools", "toolLine", "toolRows"]],
  ["../../src/audits/unresolved.ts", ["isUnresolvedCallReason", "UNRESOLVED_CALL_REASONS", "UNRESOLVED_GROUPINGS", "UNRESOLVED_LIMIT_DEFAULT", "UNRESOLVED_LIMIT_MAX", "unresolvedCalls", "UnknownReasonError"]],
  ["../../src/audits/duplicates.ts", ["DUPLICATE_BY", "DUPLICATE_KINDS", "DUPLICATE_MEMBERS_MAX", "duplicates", "DUPLICATES_LIMIT", "DUPLICATES_LIMIT_MAX", "normalizeSignature", "UnknownKindError"]],
  ["../../src/audits/dead-code.ts", ["DEAD_CODE_CATEGORIES", "DEAD_CODE_KINDS", "DEAD_CODE_LIMIT", "DEAD_CODE_LIMIT_MAX", "deadCode", "OlderExtractorError"]],
];

/** A constant as comparable data: a Set by its members. */
const data = (value: unknown): unknown => (value instanceof Set ? [...value] : value);

test("src/index.ts exports the names it did before the switch, and no other", () => {
  expect(Object.keys(root).sort()).toEqual(BEFORE.flatMap(([, names]) => names).sort());
});

test("each function and class is no longer its TypeScript module's, and each constant has that module's value", async () => {
  const exported = root as unknown as Record<string, unknown>;
  for (const [module, names] of BEFORE) {
    const twin = (await import(module)) as Record<string, unknown>;
    for (const name of names) {
      if (typeof twin[name] === "function") {
        expect(typeof exported[name], name).toBe("function");
        expect(exported[name] === twin[name], name).toBe(false);
      } else if (name !== "LANGUAGES") {
        expect(data(exported[name]), name).toEqual(data(twin[name]));
      }
    }
  }
});

test("LANGUAGES names the languages the Rust core reads, and Python's tool is Pyrefly, as the Rust build asks it", async () => {
  const twin = (await import("../../src/languages/index.ts")).LANGUAGES;
  expect(root.LANGUAGES.map((language) => language.name)).toEqual(twin.map((language) => language.name));
  expect(root.languageNamed("python")?.tool?.name).toBe("Pyrefly");
});

test("src/mcp/index.ts exports the names it did, its constants hold the TypeScript values, and the session is the Rust core's", () => {
  expect(Object.keys(mcp).sort()).toEqual(["GraphSession", "SERVER_NAME", "SERVER_VERSION", "TOOLS", "TOOL_GROUPS", "TOOL_GROUP_KEY", "createServer", "serveTools"]);
  expect(mcp.SERVER_NAME).toBe(mcpServer.SERVER_NAME);
  expect(mcp.SERVER_VERSION).toBe(mcpServer.SERVER_VERSION);
  expect(mcp.TOOL_GROUP_KEY).toBe(mcpTools.TOOL_GROUP_KEY);
  expect(mcp.TOOL_GROUPS).toEqual(mcpTools.TOOL_GROUPS);
  expect(Object.keys(mcp.TOOLS)).toEqual(Object.keys(mcpTools.TOOLS));
  expect(mcp.GraphSession === (mcpServer.GraphSession as unknown)).toBe(false);
  expect(mcp.createServer === (mcpServer.createServer as unknown)).toBe(false);
});

let project: string;
beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-switch-")));
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

test("a refusal of the Rust core is thrown as the TypeScript error class a caller checks with instanceof", () => {
  const db = root.openGraphDb(project, null);
  try {
    expect(() => root.areaFilter(db, root.BASE_LAYER, { area: "nowhere" })).toThrow(root.UnknownAreaError);
    expect(() => root.duplicates(db, root.BASE_LAYER, { kind: "galaxy" as never })).toThrow(root.UnknownKindError);
    root.upsertDatabase(db, { kind: "human" }, { name: "shop", purpose: "the shop", include: ["db/**"] });
    expect(() => root.databaseDiagram(db, root.BASE_LAYER, "nowhere")).toThrow(root.UnknownDatabaseError);
  } finally {
    db.close();
  }
});
