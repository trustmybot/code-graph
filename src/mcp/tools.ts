// The server's tools: each reads one layer of one repo's graph, the base layer unless the host names another, and answers in tmb's terms
// (tmb 2ac0641, src/engine/tools/handlers/graph.ts, graph-view.ts, graph-areas.ts and
// graph-concepts.ts): the same names, input fields and answers, without tmb's task, feature and
// role fields, its record, or its misses. No tool builds or writes the graph.
import type { Database } from "bun:sqlite";
import { type GraphRead, statsLines, statsOf } from "../read/index.ts";
import {
  type Area,
  AREA_EDGE_KINDS,
  areaEdges,
  AREA_EDGES_LIMIT_MAX,
  type AreaEdgeKind,
  areaFilter,
  type AreaFilters,
  callPaths,
  type Concept,
  DEAD_CODE_CATEGORIES,
  DEAD_CODE_KINDS,
  DEAD_CODE_LIMIT_MAX,
  deadCode,
  type DeadCodeCategory,
  type DeadCodeKind,
  DUPLICATE_BY,
  DUPLICATE_KINDS,
  duplicates,
  DUPLICATES_LIMIT_MAX,
  type DuplicatesOptions,
  FIND_MAX,
  find,
  getConcept,
  impact,
  IMPACT_LIMIT_MAX,
  listAreas,
  listConcepts,
  lookupSymbol,
  nearestNames,
  notReadNote,
  projectMap,
  scope,
  symbolAreaFilter,
  TESTS_AREA,
  OlderExtractorError,
  PATH_MAX_DEPTH,
  PATH_MAX_DEPTH_CAP,
  testsFor,
  UnknownAreaError,
  unplacedFiles,
  UNRESOLVED_CALL_REASONS,
  UNRESOLVED_GROUPINGS,
  UNRESOLVED_LIMIT_MAX,
  unresolvedCalls,
  type UnresolvedGrouping,
} from "../index.ts";
import { type FieldSchema, InputError, type InputSchema, NOT_BLANK, validateInput } from "./input.ts";

/** How a tool answers: an object turned to JSON, or text as the command line prints it. */
export type ToolAnswer = { json: object } | { text: string[] };

/** The jobs the tools serve, in the order they are listed: planning a change, coding it, then debugging or reviewing it. */
export const TOOL_GROUPS = ["planning", "coding", "debugging-review"] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number];

/** The MCP Tool has no group field and the spec keeps `_meta` for extensions, so a tool's group goes there under this key. */
export const TOOL_GROUP_KEY = "trustmybot/group";

export type ReadTool = {
  group: ToolGroup;
  description: string;
  inputSchema: InputSchema;
  /** Listed only when this holds of the graph, such as a graph that holds concepts; always listed when absent. */
  listedWhen?: (db: Database) => boolean;
  /** Answers from the graph `read`, inside one read transaction, for the checked input. */
  answer(read: GraphRead, input: Record<string, unknown>): ToolAnswer;
};

const AREA: FieldSchema = { type: "string", description: "Only this area and those nested in it.", pattern: NOT_BLANK };
const SKIP_AREAS: FieldSchema = { type: "array", description: `Leave out these areas, such as ["${TESTS_AREA}"].`, items: { type: "string", pattern: NOT_BLANK } };

/** The filters the area fields ask for, or null; an area the graph does not have is refused with the names it has. */
function filterFor(db: Database, layer: string, area: string | undefined, skip: string[] | undefined): AreaFilters | null {
  try {
    const path = areaFilter(db, layer, { area, skip });
    const symbol = symbolAreaFilter(db, layer, { area, skip });
    return path === null || symbol === null ? null : { path, symbol };
  } catch (error) {
    if (error instanceof UnknownAreaError) throw new InputError(error.message);
    throw error;
  }
}

/** An area as tmb's area tools answer it: each placement by path and name, marked gone when its symbol was not found, and how many it places. */
function areaAnswer(area: Area) {
  const placements = area.placements.map((p) => ({ path: p.path, name: p.qualifiedName, ...(p.present ? {} : { gone: true as const }) }));
  return { ...area, placements, placed: placements.length };
}

const mapSchema: InputSchema = {
  type: "object",
  properties: {
    path: { type: "string", description: "Where to start; the whole project when left out." },
    depth: { type: "integer", description: "Directory levels to show, the start included.", minimum: 1, maximum: 20 },
  },
  required: [],
  additionalProperties: false,
};

const findSchema: InputSchema = {
  type: "object",
  properties: {
    query: { type: "string", description: "A symbol's name, a path, or words.", pattern: NOT_BLANK },
    k: { type: "integer", description: "How many hits to return.", minimum: 1, maximum: FIND_MAX },
    area: AREA,
    skip_areas: SKIP_AREAS,
  },
  required: ["query"],
  additionalProperties: false,
};

const symbolSchema: InputSchema = {
  type: "object",
  properties: {
    name: { type: "string", description: "A symbol's name or Class.method, or a file's path.", pattern: NOT_BLANK },
    path: { type: "string", description: "The symbol's file, when several share the name." },
  },
  required: ["name"],
  additionalProperties: false,
};

const scopeSchema: InputSchema = {
  type: "object",
  properties: {
    objective: { type: "string", description: "What the change should achieve; may be empty given anchors." },
    anchors: { type: "array", description: "Symbols (name, Class.method or path#name) or file paths it is about.", items: { type: "string", pattern: NOT_BLANK } },
    k: { type: "integer", description: "How many search hits to seed from.", minimum: 1, maximum: FIND_MAX },
    area: { ...AREA, description: "Only this area and those nested in it; your anchors stay." },
    skip_areas: { ...SKIP_AREAS, description: `Leave out these areas, such as ["${TESTS_AREA}"]; your anchors stay.` },
  },
  required: [],
  additionalProperties: false,
};

const deadSchema: InputSchema = {
  type: "object",
  properties: {
    category: { type: "string", description: "Only this list: unused, test-only, file-local or unwritten-table.", enum: DEAD_CODE_CATEGORIES },
    kind: { type: "string", description: "Only symbols of this kind; a class is a type, a table a data_source.", enum: DEAD_CODE_KINDS },
    area: AREA,
    skip_areas: SKIP_AREAS,
    limit: { type: "integer", description: "Rows per page.", minimum: 1, maximum: DEAD_CODE_LIMIT_MAX },
    offset: { type: "integer", description: "Rows to skip, to read the next page.", minimum: 0, maximum: 1_000_000 },
  },
  required: [],
  additionalProperties: false,
};

const statsSchema: InputSchema = { type: "object", properties: {}, required: [], additionalProperties: false };

const unresolvedSchema: InputSchema = {
  type: "object",
  properties: {
    by: { type: "string", description: "Group the calls by the reason they are unresolved (the default) or by the name they call.", enum: UNRESOLVED_GROUPINGS },
    reason: { type: "string", description: "Only the calls of this reason.", enum: UNRESOLVED_CALL_REASONS },
    name: { type: "string", description: "Only the calls of this name: obj.method for the member on that receiver, method for every call of that name.", pattern: NOT_BLANK },
    area: { ...AREA, description: "Only calls whose caller's file is in this area or one nested in it." },
    skip_areas: { ...SKIP_AREAS, description: `Leave out calls whose caller's file is in these areas, such as ["${TESTS_AREA}"].` },
    limit: { type: "integer", description: "How many groups to return.", minimum: 1, maximum: UNRESOLVED_LIMIT_MAX },
    offset: { type: "integer", description: "How many groups to skip, to page.", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
  required: [],
  additionalProperties: false,
};

const areasSchema: InputSchema = {
  type: "object",
  properties: { unplaced: { type: "integer", description: "How many unplaced files to list; 0 for just the count.", minimum: 0, maximum: 1000 } },
  required: [],
  additionalProperties: false,
};

/** The input schema's integers need a ceiling; no project has this many area pairs or file pairs. */
const EDGES_OFFSET_MAX = 1_000_000;

const edgesSchema: InputSchema = {
  type: "object",
  properties: {
    from: { type: "string", description: "The area the edges leave.", pattern: NOT_BLANK },
    to: { type: "string", description: "The area the edges enter.", pattern: NOT_BLANK },
    kind: { type: "string", description: "Only calls or only imports; both when left out.", enum: AREA_EDGE_KINDS },
    limit: { type: "integer", description: "How many pairs or rows to return.", minimum: 1, maximum: AREA_EDGES_LIMIT_MAX },
    offset: { type: "integer", description: "How many pairs or rows to skip.", minimum: 0, maximum: EDGES_OFFSET_MAX },
  },
  required: [],
  additionalProperties: false,
};

const conceptsSchema: InputSchema = {
  type: "object",
  properties: {
    name: { type: "string", description: "One concept by its name or id." },
    query: { type: "string", description: "Only concepts with each word in name or body." },
  },
  required: [],
  additionalProperties: false,
};

const duplicatesSchema: InputSchema = {
  type: "object",
  properties: {
    by: { type: "string", description: "Group by the same short name across files, or by the same signature with parameter names set aside; both when left out.", enum: DUPLICATE_BY },
    kind: { type: "string", description: "Only symbols of this kind.", enum: DUPLICATE_KINDS },
    min: { type: "integer", description: "The smallest group to list.", minimum: 2, maximum: 1000 },
    area: AREA,
    skip_areas: SKIP_AREAS,
    limit: { type: "integer", description: "How many groups to return.", minimum: 1, maximum: DUPLICATES_LIMIT_MAX },
    offset: { type: "integer", description: "How many groups to skip, to page through them.", minimum: 0, maximum: 100_000 },
  },
  required: [],
  additionalProperties: false,
};

/** The input schema's integers need a ceiling; no call chain is this deep. */
const IMPACT_DEPTH_MAX = 1_000;

const impactSchema: InputSchema = {
  type: "object",
  properties: {
    name: { type: "string", description: "A symbol's name, Class.method or path#name, or a file's path.", pattern: NOT_BLANK },
    path: { type: "string", description: "The symbol's file, when several share the name." },
    depth: { type: "integer", description: "The most calls away to walk; no limit when left out.", minimum: 1, maximum: IMPACT_DEPTH_MAX },
    may: { type: "boolean", description: "Walk may edges too, listing the callers and tests they reach apart; false when left out." },
    limit: { type: "integer", description: "Callers per page.", minimum: 1, maximum: IMPACT_LIMIT_MAX },
    offset: { type: "integer", description: "Callers to skip, to read the next page.", minimum: 0, maximum: 1_000_000 },
  },
  required: ["name"],
  additionalProperties: false,
};

const testsForSchema: InputSchema = {
  type: "object",
  properties: { names: { type: "array", description: "Symbols (name, Class.method or path#name) or file paths the change touches.", items: { type: "string", pattern: NOT_BLANK } } },
  required: ["names"],
  additionalProperties: false,
};

const pathSchema: InputSchema = {
  type: "object",
  properties: {
    from: { type: "string", description: "The symbol the paths start at: a name, Class.method or path#name.", pattern: NOT_BLANK },
    to: { type: "string", description: "The symbol the paths end at: a name, Class.method or path#name.", pattern: NOT_BLANK },
    max_depth: { type: "integer", description: `The most calls a path may have; ${PATH_MAX_DEPTH} when left out.`, minimum: 1, maximum: PATH_MAX_DEPTH_CAP },
  },
  required: ["from", "to"],
  additionalProperties: false,
};

export const TOOLS = {
  code_graph_map: {
    group: "planning",
    description:
      "Show the repo's directories and files from the code graph, with summaries and symbol counts. Use it first, to get the lie of a repo before reading files. Returns JSON: the directories under path to depth, each with its files, and whether the list was cut short.",
    inputSchema: mapSchema,
    answer: ({ db, layer: { layer } }, input) => {
      const { path, depth } = validateInput<{ path?: string; depth?: number }>("code_graph_map", mapSchema, input);
      return { json: projectMap(db, layer, { path, depth }) };
    },
  },
  code_graph_find: {
    group: "planning",
    description:
      "Find where something lives: a symbol by name, a file or folder by its name or the end of its path (case ignored), or words in names, docs and summaries. Exact matches come first; word matches from symbols, files and folders are merged by rank, so files are not crowded out by symbols. Use it instead of searching files when you know a name or a topic. Returns JSON: ranked hits with kind, path and line, or, with no hit, the nearest names and what the graph did not read.",
    inputSchema: findSchema,
    answer: ({ db, layer: { layer } }, input) => {
      const { query, k, area, skip_areas } = validateInput<{ query: string; k?: number; area?: string; skip_areas?: string[] }>("code_graph_find", findSchema, input);
      const filter = filterFor(db, layer, area, skip_areas);
      const hits = find(db, layer, query, k, filter);
      if (hits.length > 0) return { json: { hits } };
      const nearest = nearestNames(db, layer, query, filter);
      return { json: { hits, ...(nearest.length === 0 ? {} : { nearest }), ...notReadNote(db, layer) } };
    },
  },
  code_graph_symbol: {
    group: "coding",
    description:
      "Look up a symbol, or a file by path, in the code graph: definition, callers or importers, calls and tests; references link only on proof. May edges, possible but unproven calls such as to an override, are listed apart as mayCallers and mayCallees, labelled \"may, 1 of N\". tableReaders lists the symbols that read a table it writes, with the table's name. settingsRead lists the keys it reads, with file and line. settingReaders lists the readers of a setting or a key below it. A name with no definition that the project calls, such as a library function, returns its callers as callsTo, grouped by call state. Use it before a change to see what may break. Returns JSON: one card per symbol of that name, and how many more share it.",
    inputSchema: symbolSchema,
    answer: ({ db, layer: { layer } }, input) => {
      const { name, path } = validateInput<{ name: string; path?: string }>("code_graph_symbol", symbolSchema, input);
      const result = lookupSymbol(db, layer, name, path);
      return { json: result.cards.length > 0 ? result : { ...result, ...notReadNote(db, layer, path ?? name) } };
    },
  },
  code_graph_scope: {
    group: "planning",
    description:
      "Draft a change's scope from an objective and anchors: files and why, their tests, and concepts anchored there. It widens what it finds by callers, importers and tests, and follows table reads and writes to the file that defines the table, giving defines:<table> as the why. Use it instead of reading files to plan a change. Returns JSON: files and tests with why each is in scope, anchors not found, and concepts.",
    inputSchema: scopeSchema,
    answer: ({ db, layer: { layer } }, input) => {
      const { objective = "", anchors = [], k, area, skip_areas } = validateInput<{ objective?: string; anchors?: string[]; k?: number; area?: string; skip_areas?: string[] }>(
        "code_graph_scope",
        scopeSchema,
        input,
      );
      if (objective.trim() === "" && anchors.length === 0) throw new InputError(`code_graph_scope needs an objective or at least one anchor, got objective ${JSON.stringify(objective)} and no anchors`);
      const result = scope(db, layer, { objective, anchors, k, filter: filterFor(db, layer, area, skip_areas) });
      return { json: result.files.length === 0 && result.tests.length === 0 ? { ...result, ...notReadNote(db, layer) } : result };
    },
  },
  code_graph_stats: {
    group: "planning",
    description:
      "Show what the code graph holds: the commit it was built from, its counts of files, symbols and references, its languages, its calls by state and its notes. Use it to judge how far to trust the graph's answers for this repo. Returns text, as `code-graph stats` prints it.",
    inputSchema: statsSchema,
    answer: (read, input) => {
      validateInput("code_graph_stats", statsSchema, input);
      return { text: statsLines(statsOf(read.db, read.layer)) };
    },
  },
  code_graph_unresolved: {
    group: "debugging-review",
    description:
      "List the project's unresolved calls, those the graph could not prove go to the project or outside it, grouped by the reason the language's tool gave or by the called name, with counts and sample call sites. Use it to tell a defect of the graph from an expected miss, such as a dynamic import or a runtime global, without a name to start from. Returns JSON: one page of groups, the most calls first, each with its count, its top names or its reasons, and its first call sites with how many more; and the total groups and calls.",
    inputSchema: unresolvedSchema,
    answer: ({ db, layer: { layer } }, input) => {
      const { by, reason, name, area, skip_areas, limit, offset } = validateInput<{
        by?: UnresolvedGrouping;
        reason?: string;
        name?: string;
        area?: string;
        skip_areas?: string[];
        limit?: number;
        offset?: number;
      }>("code_graph_unresolved", unresolvedSchema, input);
      try {
        return { json: unresolvedCalls(db, layer, { by, reason, name, area, skipAreas: skip_areas, limit, offset }) };
      } catch (error) {
        if (error instanceof UnknownAreaError) throw new InputError(`${error.message}; call code_graph_area_list to see them`);
        throw error;
      }
    },
  },
  code_graph_duplicates: {
    group: "coding",
    description:
      "List named symbols that look like copies: the same short name defined in two or more files (functions and methods as one family), or the same signature once parameter names are set aside, such as `(value: unknown): value is Record<string, unknown>` under several names. Use it to scope removing duplicated helpers without knowing their names. Returns JSON: groups, name groups first, each by count, most first, with its key, count, members (qualified name, kind, file, lines) and how many more; the total and how many groups are past this page.",
    inputSchema: duplicatesSchema,
    answer: ({ db, layer: { layer } }, input) => {
      const { by, kind, min, area, skip_areas, limit, offset } = validateInput<{ by?: DuplicatesOptions["by"]; kind?: string; min?: number; area?: string; skip_areas?: string[]; limit?: number; offset?: number }>(
        "code_graph_duplicates",
        duplicatesSchema,
        input,
      );
      // Checked here first, so an unknown area is refused with the names the graph has.
      filterFor(db, layer, area, skip_areas);
      return { json: duplicates(db, layer, { by, kind, min, area, skipAreas: skip_areas, limit, offset }) };
    },
  },
  code_graph_dead: {
    group: "debugging-review",
    description:
      "List dead code without knowing a name first: production functions, methods and classes nothing references (unused), those only test code calls (test-only), exported ones used only in their own file (file-local), and tables production code reads but never writes (unwritten-table). Types, interfaces and test code are never listed; entry points are. Each row counts the unresolved calls that share its short name: the higher the count, the likelier a call the graph could not prove reaches it, a false positive. Use it to find unused or test-only code before a cleanup or a review. Returns JSON: totals per list, and a page of rows, each list surest first.",
    inputSchema: deadSchema,
    answer: ({ db, layer: { layer } }, input) => {
      const { category, kind, area, skip_areas, limit, offset } = validateInput<{
        category?: DeadCodeCategory;
        kind?: DeadCodeKind;
        area?: string;
        skip_areas?: string[];
        limit?: number;
        offset?: number;
      }>("code_graph_dead", deadSchema, input);
      try {
        return { json: deadCode(db, layer, { category, kind, filter: filterFor(db, layer, area, skip_areas), limit, offset }) };
      } catch (error) {
        if (error instanceof OlderExtractorError) throw new InputError(error.message);
        throw error;
      }
    },
  },
  code_graph_impact: {
    group: "planning",
    description:
      "List what a change to a symbol (or to each symbol of a file) may break: its callers at every depth over proven calls and constructions, each with its depth, the symbol it calls and the line, a cycle walked once; then the tests that cover the symbol or any caller. With may, callers reached only through may edges, possible but unproven calls, are listed apart as mayCallers, labelled, and never counted in callers. Use it to size a change before editing, instead of following callers one symbol card at a time. Returns JSON: the symbol, a page of callers nearest first with the total, and the tests; or, for a name several symbols share, the candidates.",
    inputSchema: impactSchema,
    answer: ({ db, layer: { layer } }, input) => {
      const { name, path, depth, may, limit, offset } = validateInput<{ name: string; path?: string; depth?: number; may?: boolean; limit?: number; offset?: number }>("code_graph_impact", impactSchema, input);
      const result = impact(db, layer, name, { path, maxDepth: depth, may, limit, offset });
      return { json: result.symbol === null && result.miss.candidates === undefined ? { ...result, ...notReadNote(db, layer, path ?? name) } : result };
    },
  },
  code_graph_tests_for: {
    group: "planning",
    description:
      "List the tests to run for a change: the tests that cover the named symbols directly or through their callers at any depth, over proven calls, each once, with the symbol it reaches and how many calls away. Use it to pick the tests to run after a change instead of running them all. Returns JSON: the symbols found, the tests nearest first, and the names that matched no single symbol, with candidates or nearest names.",
    inputSchema: testsForSchema,
    answer: ({ db, layer: { layer } }, input) => {
      const { names } = validateInput<{ names: string[] }>("code_graph_tests_for", testsForSchema, input);
      if (names.length === 0) throw new InputError("code_graph_tests_for needs at least one name in names, got []");
      return { json: testsFor(db, layer, names) };
    },
  },
  code_graph_path: {
    group: "debugging-review",
    description:
      "List the call paths from one symbol to another over proven calls and constructions, shortest first, at most 10, each as its symbols with file, line and the line of each call. With no path within max_depth calls, says so and gives the cap. Use it to learn how a request reaches a function, or to check that one part does not reach another, without reading the code between. Returns JSON: from, to, the paths and whether more were cut; or the names that matched no single symbol.",
    inputSchema: pathSchema,
    answer: ({ db, layer: { layer } }, input) => {
      const { from, to, max_depth } = validateInput<{ from: string; to: string; max_depth?: number }>("code_graph_path", pathSchema, input);
      return { json: callPaths(db, layer, from, to, max_depth) };
    },
  },
  code_graph_area_list: {
    group: "planning",
    description:
      "List the repo's areas, the named parts files belong to, with patterns, placements, file counts and whether each still matches, a placement whose symbol is gone marked gone, and the files in no area. Use it to learn the repo's parts and the names the area fields of find and scope take. Returns JSON: the areas, and the unplaced files' count and first files.",
    inputSchema: areasSchema,
    listedWhen: (db) => listAreas(db).some((area) => !area.builtin),
    answer: ({ db, layer: { layer } }, input) => {
      const { unplaced = 50 } = validateInput<{ unplaced?: number }>("code_graph_area_list", areasSchema, input);
      return { json: { areas: listAreas(db).map(areaAnswer), unplaced: unplacedFiles(db, layer, unplaced) } };
    },
  },
  code_graph_edges: {
    group: "coding",
    description:
      "List the resolved calls and imports from one area into another, to check the project's layering against its design. With from and to: the file pairs between them, each with its count and sample edges. With only from or only to: the edge counts to or from each other area, files in no area as null. With neither: the counts between every pair of areas. Edges inside one area are left out of counts. Use it instead of a linter run to see which parts depend on which. Returns JSON: the pairs or rows, most first, paged by limit and offset, with their totals.",
    inputSchema: edgesSchema,
    listedWhen: (db) => listAreas(db).some((area) => !area.builtin),
    answer: ({ db, layer: { layer } }, input) => {
      const { from, to, kind, limit, offset } = validateInput<{ from?: string; to?: string; kind?: AreaEdgeKind; limit?: number; offset?: number }>("code_graph_edges", edgesSchema, input);
      try {
        return { json: areaEdges(db, layer, { from, to, kind, limit, offset }) };
      } catch (error) {
        if (error instanceof UnknownAreaError) throw new InputError(`${error.message}; call code_graph_area_list to see each area with its files`);
        throw error;
      }
    },
  },
  code_graph_concept_list: {
    group: "planning",
    description:
      "List the code graph's concepts, the flows and rules that span files, or read one by name. Use it to learn how something moves through the code or what must always hold before changing it. Returns JSON: each concept with its body, anchors, design page and whether they still exist.",
    inputSchema: conceptsSchema,
    listedWhen: (db) => listConcepts(db).length > 0,
    answer: ({ db }, input) => {
      const { name, query } = validateInput<{ name?: string; query?: string }>("code_graph_concept_list", conceptsSchema, input);
      if (name === undefined) return { json: { concepts: listConcepts(db, query) } };
      const concept: Concept | null = getConcept(db, name);
      if (concept === null) throw new InputError(`no concept ${JSON.stringify(name)} in the code graph; call code_graph_concept_list without name to see the concepts it has`);
      return { json: { concepts: [concept] } };
    },
  },
} satisfies Record<string, ReadTool>;

export type ToolName = keyof typeof TOOLS;

/** Each group's lead tool, the one to reach for first in that job; the other tools of the group point to it. */
const GROUP_LEADS: Record<ToolGroup, { tool: ToolName; pointer: string }> = {
  planning: { tool: "code_graph_scope", pointer: "To plan a change, code_graph_scope drafts its files and tests in one call." },
  coding: { tool: "code_graph_symbol", pointer: "While coding, code_graph_symbol shows one symbol's callers, calls and tests before you change it." },
  "debugging-review": { tool: "code_graph_path", pointer: "To debug or review, code_graph_path shows how one symbol reaches another." },
};

/** The description a tool is listed with: its own, then, for all but its group's lead, a pointer to that lead. */
export function toolDescription(name: ToolName): string {
  const { group, description } = TOOLS[name];
  const lead = GROUP_LEADS[group];
  return lead.tool === name ? description : `${description} ${lead.pointer}`;
}

export const isToolName = (name: string): name is ToolName => Object.hasOwn(TOOLS, name);
