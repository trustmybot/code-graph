// The read commands: find, symbol, scope, map, stats, edges, unresolved, duplicates, dead, impact, tests-for and path. Each answers from the base layer as it was
// built, says what it was read from, and says when the graph is behind HEAD (or --ref); none builds.
import type { Database } from "bun:sqlite";
import { AREA_EDGE_KINDS, type AreaEdgeKind, AREA_EDGES_LIMIT, AREA_EDGES_LIMIT_MAX, areaEdges, BASE_LAYER, DUPLICATE_BY, type DuplicateBy, DUPLICATE_KINDS, duplicates, DUPLICATES_LIMIT_MAX, find, lookupSymbol, nearestNames, notReadNote, projectMap, scope } from "../index.ts";
import { areaFilter, DEAD_CODE_CATEGORIES, DEAD_CODE_KINDS, DEAD_CODE_LIMIT, DEAD_CODE_LIMIT_MAX, deadCode, type DeadCodeCategory, type DeadCodeKind, symbolAreaFilter } from "../index.ts";
import { answerRead, freshnessLines, type GraphRead, openRead, type ReadAsked, repoTop, statsLines, statsOf } from "../read/index.ts";
import { areaEdgesLines, duplicatesLines, findLines, mapLines, scopeLines, symbolLines, unresolvedLines } from "./format.ts";
import { isUnresolvedCallReason, UNRESOLVED_CALL_REASONS, UNRESOLVED_GROUPINGS, UNRESOLVED_LIMIT_DEFAULT, UNRESOLVED_LIMIT_MAX, unresolvedCalls, type UnresolvedGrouping } from "../index.ts";
import { deadLines, impactLines, pathLines, testsForLines } from "./format.ts";
import { callPaths, impact, IMPACT_LIMIT, IMPACT_LIMIT_MAX, PATH_MAX_DEPTH, PATH_MAX_DEPTH_CAP, PATHS_MAX, testsFor } from "../index.ts";
import { COMMON_USAGE, type Io, parseCommand, PROGRAM, UsageError, writeJson } from "./io.ts";

const REF_USAGE = "  --ref <ref>    the commit to compare the graph to; default HEAD";

export const FIND_USAGE = `Usage: ${PROGRAM} find <query>
  Find where a symbol, file or topic lives in the code.
  Exact matches come first: a symbol by name, then a file or folder whose name or
  path end equals the query, case ignored (CODE_GRAPH.md matches docs/CODE_GRAPH.md).
  Word matches from symbols, files and folders follow, merged by rank.
${REF_USAGE}
${COMMON_USAGE}`;

export const SYMBOL_USAGE = `Usage: ${PROGRAM} symbol <name or file> [--path <file>]
  Show a symbol's (or a file's) callers, importers, callees and tests.
  For a name the project calls but never defines, such as a library function, lists its callers.
  --path <file>  the symbol's file, when several share the name
${REF_USAGE}
${COMMON_USAGE}`;

export const SCOPE_USAGE = `Usage: ${PROGRAM} scope --objective <text> [--anchor <symbol or file>]...
  Draft a change's files and tests from the code graph; needs an objective or an anchor.
  --objective <text>  what the change should achieve
  --anchor <name>     a symbol (name, Class.method or path#name) or a file the change is about; repeatable
${REF_USAGE}
${COMMON_USAGE}`;

export const MAP_USAGE = `Usage: ${PROGRAM} map [<dir>] [--depth <n>]
  Show the repo's directories and files with their summaries.
  --depth <n>    directory levels to show, the start included (1 to 20)
${REF_USAGE}
${COMMON_USAGE}`;

export const STATS_USAGE = `Usage: ${PROGRAM} stats
  Show what the graph holds: the commit it was built from, its languages, its calls by state and its notes.
${REF_USAGE}
${COMMON_USAGE}`;

export const EDGES_USAGE = `Usage: ${PROGRAM} edges [--from <area>] [--to <area>] [--kind call|import] [--limit <n>] [--offset <n>]
  List the resolved calls and imports from one area into another, to check the layering.
  With --from and --to, the file pairs between them with sample edges; with one of them, the
  counts to or from each other area; with neither, the counts between every pair of areas.
  --from <area>   the area the edges leave
  --to <area>     the area the edges enter
  --kind <kind>   only calls (call) or only imports (import); both by default
  --limit <n>     how many pairs or rows to show (1 to ${AREA_EDGES_LIMIT_MAX}); default ${AREA_EDGES_LIMIT}
  --offset <n>    how many pairs or rows to skip; default 0
${REF_USAGE}
${COMMON_USAGE}`;

export const UNRESOLVED_USAGE = `Usage: ${PROGRAM} unresolved [--by reason|name] [--reason <reason>] [--name <name>] [--area <area>] [--skip-area <area>]... [--limit <n>] [--offset <n>]
  List the calls the graph could not resolve, grouped by reason or by called name, the most first,
  each with its first call sites.
  --by <how>         group by reason (default) or by name
  --reason <reason>  only the calls of this reason: ${UNRESOLVED_CALL_REASONS.join(", ")}
  --name <name>      only the calls of this name; obj.method for the member on that receiver
  --area <area>      only calls whose caller's file is in this area or one nested in it
  --skip-area <area> leave out calls whose caller's file is in this area; repeatable
  --limit <n>        groups per page, 1 to ${UNRESOLVED_LIMIT_MAX}; default ${UNRESOLVED_LIMIT_DEFAULT}
  --offset <n>       groups to skip, to page; default 0
${REF_USAGE}
${COMMON_USAGE}`;

export const DUPLICATES_USAGE = `Usage: ${PROGRAM} duplicates [--by name|signature] [--kind <kind>] [--min <n>] [--area <area>] [--skip-area <area>]... [--limit <n>] [--offset <n>]
  List named symbols that look like copies: the same short name defined in two or more files,
  or the same signature once parameter names are set aside. Name groups come first, each by count.
  --by <way>         name or signature; both when left out
  --kind <kind>      only symbols of this kind: ${DUPLICATE_KINDS.join(", ")}
  --min <n>          the smallest group to list (2 to 1000); default 2
  --area <area>      only members in this area and those nested in it
  --skip-area <area> leave out members in this area; repeatable
  --limit <n>        how many groups to print (1 to ${DUPLICATES_LIMIT_MAX}); default 20
  --offset <n>       how many groups to skip, to page through them
${REF_USAGE}
${COMMON_USAGE}`;

export const DEAD_USAGE = `Usage: ${PROGRAM} dead [--category <list>] [--kind <kind>] [--area <area>] [--skip-area <area>]... [--limit <n>] [--offset <n>]
  List dead code: production functions, methods and classes nothing references (unused), those only
  test code calls (test-only), exported ones used only in their own file (file-local), and tables
  production code reads but never writes (unwritten-table). Types, interfaces and test code are never
  listed; entry points are. Each row counts the unresolved calls sharing its name: a likely false positive.
  --category <list>  only this list: ${DEAD_CODE_CATEGORIES.join(", ")}
  --kind <kind>      only this kind: ${DEAD_CODE_KINDS.join(", ")}
  --area <area>      only this area and those nested in it
  --skip-area <area> leave out this area; repeatable
  --limit <n>        rows per page, 1 to ${DEAD_CODE_LIMIT_MAX}; default ${DEAD_CODE_LIMIT}
  --offset <n>       rows to skip, to read the next page; default 0
${REF_USAGE}
${COMMON_USAGE}`;

export const IMPACT_USAGE = `Usage: ${PROGRAM} impact <name or file> [--path <file>] [--depth <n>] [--may] [--limit <n>] [--offset <n>]
  List what a change to a symbol (or to each symbol of a file) may break: its callers at every depth
  over proven calls and constructions, each with its depth, then the tests that cover the symbol or
  any caller. A cycle is walked once. With --may, callers reached only through a may edge, a possible
  but unproven call, are listed apart and labelled, never counted with the proven ones.
  --path <file>  the symbol's file, when several share the name (or write path#name)
  --depth <n>    the most calls away to walk, 1 or more; no limit by default
  --may          walk may edges too, and list their callers and tests apart
  --limit <n>    callers per page, 1 to ${IMPACT_LIMIT_MAX}; default ${IMPACT_LIMIT}
  --offset <n>   callers to skip, to read the next page; default 0
${REF_USAGE}
${COMMON_USAGE}`;

export const TESTS_FOR_USAGE = `Usage: ${PROGRAM} tests-for <name or file>...
  List the tests to run for a change: those that cover each named symbol (or file) directly or
  through its callers at any depth, over proven calls, each once, with the symbol it reaches and
  how many calls away it is. Write path#name for a name several files define.
${REF_USAGE}
${COMMON_USAGE}`;

export const PATH_USAGE = `Usage: ${PROGRAM} path <from> <to> [--max-depth <n>]
  List the call paths from one symbol to another over proven calls and constructions, shortest
  first, at most ${PATHS_MAX} paths, each as its symbols with the line of each call. With no path within
  the cap, says so. Write path#name for a name several files define.
  --max-depth <n>  the most calls a path may have, 1 to ${PATH_MAX_DEPTH_CAP}; default ${PATH_MAX_DEPTH}
${REF_USAGE}
${COMMON_USAGE}`;

/** A read given --repo names the repo in the index command it suggests, so that command builds the same repo from where the read ran. */
const askedBy = (values: { repo?: string }): ReadAsked => ({ nameRepo: values.repo !== undefined });

/** Opens the graph of the repo the options name, and answers or prints help. */
async function read<T extends object>(
  io: Io,
  values: { repo?: string; ref?: string; json?: boolean },
  answer: (db: Database) => T,
  lines: (answer: T) => string[],
): Promise<number> {
  const asked = askedBy(values);
  const graph: GraphRead = openRead(repoTop(io.cwd, values.repo), values.ref, asked);
  const result = answerRead(graph, answer);
  if (values.json) writeJson(io, result);
  else io.out([...freshnessLines(result.freshness, asked), ...lines(result)].join("\n"));
  return 0;
}

export async function findCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, { ref: { type: "string" } });
  if (values.help) return help(io, FIND_USAGE);
  const query = positionals.join(" ").trim();
  if (query === "") throw new UsageError("find needs a query: a symbol's name, a path, or words");
  return read(
    io,
    values,
    (db) => {
      const hits = find(db, BASE_LAYER, query);
      if (hits.length > 0) return { hits };
      const nearest = nearestNames(db, BASE_LAYER, query);
      return { hits, ...(nearest.length === 0 ? {} : { nearest }), ...notReadNote(db, BASE_LAYER) };
    },
    findLines,
  );
}

export async function symbolCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, { ref: { type: "string" }, path: { type: "string" } });
  if (values.help) return help(io, SYMBOL_USAGE);
  if (positionals.length !== 1 || positionals[0]!.trim() === "") throw new UsageError(`symbol takes one symbol name or file path, got ${positionals.length}`);
  const name = positionals[0]!;
  return read(
    io,
    values,
    (db) => {
      const result = lookupSymbol(db, BASE_LAYER, name, values.path);
      return result.cards.length > 0 ? result : { ...result, ...notReadNote(db, BASE_LAYER, values.path ?? name) };
    },
    symbolLines,
  );
}

export async function scopeCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, { ref: { type: "string" }, objective: { type: "string" }, anchor: { type: "string", multiple: true } });
  if (values.help) return help(io, SCOPE_USAGE);
  if (positionals.length > 0) throw new UsageError(`scope takes its objective as --objective <text>, got ${positionals.join(" ")}`);
  const objective = values.objective ?? "";
  const anchors = values.anchor ?? [];
  if (objective.trim() === "" && anchors.length === 0) throw new UsageError("scope needs --objective <text> or at least one --anchor");
  return read(
    io,
    values,
    (db) => {
      const result = scope(db, BASE_LAYER, { objective, anchors });
      return result.files.length === 0 && result.tests.length === 0 ? { ...result, ...notReadNote(db, BASE_LAYER) } : result;
    },
    scopeLines,
  );
}

export async function mapCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, { ref: { type: "string" }, depth: { type: "string" } });
  if (values.help) return help(io, MAP_USAGE);
  if (positionals.length > 1) throw new UsageError(`map takes at most one directory, got ${positionals.length}`);
  const depth = values.depth === undefined ? undefined : Number(values.depth);
  if (depth !== undefined && !(Number.isInteger(depth) && depth >= 1 && depth <= 20)) throw new UsageError(`--depth must be a whole number from 1 to 20, got ${values.depth}`);
  return read(io, values, (db) => projectMap(db, BASE_LAYER, { path: positionals[0], depth }), mapLines);
}

export async function statsCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, { ref: { type: "string" } });
  if (values.help) return help(io, STATS_USAGE);
  if (positionals.length > 0) throw new UsageError(`stats takes no arguments, got ${positionals.join(" ")}`);
  const asked = askedBy(values);
  const graph = openRead(repoTop(io.cwd, values.repo), values.ref, asked);
  const result = answerRead(graph, (db) => statsOf(db, graph.layer));
  if (values.json) writeJson(io, result);
  else io.out([...freshnessLines(result.freshness, asked), ...statsLines(result)].join("\n"));
  return 0;
}

/** A whole number option from `min` to `max` (no ceiling when left out), or undefined when not given; anything else is a usage error. */
function wholeNumber(name: string, value: string | undefined, min: number, max?: number): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!(value.trim() !== "" && Number.isSafeInteger(n) && n >= min && (max === undefined || n <= max))) {
    throw new UsageError(`--${name} must be a whole number from ${min}${max === undefined ? "" : ` to ${max}`}, got ${value}`);
  }
  return n;
}

export async function edgesCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, {
    ref: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    kind: { type: "string" },
    limit: { type: "string" },
    offset: { type: "string" },
  });
  if (values.help) return help(io, EDGES_USAGE);
  if (positionals.length > 0) throw new UsageError(`edges takes its areas as --from and --to, got ${positionals.join(" ")}`);
  const kind = values.kind;
  if (kind !== undefined && !(AREA_EDGE_KINDS as readonly string[]).includes(kind)) throw new UsageError(`--kind must be ${AREA_EDGE_KINDS.join(" or ")}, got ${kind}`);
  const limit = wholeNumber("limit", values.limit, 1, AREA_EDGES_LIMIT_MAX);
  const offset = wholeNumber("offset", values.offset, 0);
  return read(io, values, (db) => areaEdges(db, BASE_LAYER, { from: values.from, to: values.to, kind: kind as AreaEdgeKind | undefined, limit, offset }), areaEdgesLines);
}

export async function unresolvedCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, {
    ref: { type: "string" },
    by: { type: "string" },
    reason: { type: "string" },
    name: { type: "string" },
    area: { type: "string" },
    "skip-area": { type: "string", multiple: true },
    limit: { type: "string" },
    offset: { type: "string" },
  });
  if (values.help) return help(io, UNRESOLVED_USAGE);
  if (positionals.length > 0) throw new UsageError(`unresolved takes no arguments, got ${positionals.join(" ")}`);
  const by = values.by ?? "reason";
  if (!(UNRESOLVED_GROUPINGS as readonly string[]).includes(by)) throw new UsageError(`--by must be ${UNRESOLVED_GROUPINGS.join(" or ")}, got ${by}`);
  if (values.reason !== undefined && !isUnresolvedCallReason(values.reason)) throw new UsageError(`--reason must be one of ${UNRESOLVED_CALL_REASONS.join(", ")}, got ${values.reason}`);
  const limit = wholeNumber("limit", values.limit, 1, UNRESOLVED_LIMIT_MAX);
  const offset = wholeNumber("offset", values.offset, 0);
  return read(
    io,
    values,
    (db) => unresolvedCalls(db, BASE_LAYER, { by: by as UnresolvedGrouping, reason: values.reason, name: values.name, area: values.area, skipAreas: values["skip-area"], limit, offset }),
    unresolvedLines,
  );
}

export async function duplicatesCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, {
    ref: { type: "string" },
    by: { type: "string" },
    kind: { type: "string" },
    min: { type: "string" },
    area: { type: "string" },
    "skip-area": { type: "string", multiple: true },
    limit: { type: "string" },
    offset: { type: "string" },
  });
  if (values.help) return help(io, DUPLICATES_USAGE);
  if (positionals.length > 0) throw new UsageError(`duplicates takes no arguments, got ${positionals.join(" ")}`);
  const by = values.by;
  if (by !== undefined && !(DUPLICATE_BY as readonly string[]).includes(by)) throw new UsageError(`--by must be one of ${DUPLICATE_BY.join(", ")}, got ${by}`);
  if (values.kind !== undefined && !DUPLICATE_KINDS.includes(values.kind)) throw new UsageError(`--kind must be one of ${DUPLICATE_KINDS.join(", ")}, got ${values.kind}`);
  const options = {
    by: by as DuplicateBy | undefined,
    kind: values.kind,
    min: wholeNumber("min", values.min, 2, 1000),
    area: values.area,
    skipAreas: values["skip-area"],
    limit: wholeNumber("limit", values.limit, 1, DUPLICATES_LIMIT_MAX),
    offset: wholeNumber("offset", values.offset, 0, 100_000),
  };
  return read(io, values, (db) => duplicates(db, BASE_LAYER, options), duplicatesLines);
}

export async function deadCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, {
    ref: { type: "string" },
    category: { type: "string" },
    kind: { type: "string" },
    area: { type: "string" },
    "skip-area": { type: "string", multiple: true },
    limit: { type: "string" },
    offset: { type: "string" },
  });
  if (values.help) return help(io, DEAD_USAGE);
  if (positionals.length > 0) throw new UsageError(`dead takes no arguments, got ${positionals.join(" ")}`);
  const { category, kind } = values;
  if (category !== undefined && !(DEAD_CODE_CATEGORIES as readonly string[]).includes(category)) throw new UsageError(`--category must be one of ${DEAD_CODE_CATEGORIES.join(", ")}, got ${category}`);
  if (kind !== undefined && !(DEAD_CODE_KINDS as readonly string[]).includes(kind)) throw new UsageError(`--kind must be one of ${DEAD_CODE_KINDS.join(", ")}, got ${kind}`);
  const limit = wholeNumber("limit", values.limit, 1, DEAD_CODE_LIMIT_MAX);
  const offset = wholeNumber("offset", values.offset, 0);
  const areas = { area: values.area, skip: values["skip-area"] };
  return read(
    io,
    values,
    (db) => {
      // An area the graph does not have is a failure it explains, naming the areas it has.
      const path = areaFilter(db, BASE_LAYER, areas);
      const symbol = symbolAreaFilter(db, BASE_LAYER, areas);
      const filter = path === null || symbol === null ? null : { path, symbol };
      return deadCode(db, BASE_LAYER, { category: category as DeadCodeCategory | undefined, kind: kind as DeadCodeKind | undefined, filter, limit, offset });
    },
    deadLines,
  );
}

export async function impactCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, {
    ref: { type: "string" },
    path: { type: "string" },
    depth: { type: "string" },
    may: { type: "boolean" },
    limit: { type: "string" },
    offset: { type: "string" },
  });
  if (values.help) return help(io, IMPACT_USAGE);
  if (positionals.length !== 1 || positionals[0]!.trim() === "") throw new UsageError(`impact takes one symbol name or file path, got ${positionals.length}`);
  const name = positionals[0]!;
  const options = {
    path: values.path,
    maxDepth: wholeNumber("depth", values.depth, 1),
    may: values.may ?? false,
    limit: wholeNumber("limit", values.limit, 1, IMPACT_LIMIT_MAX),
    offset: wholeNumber("offset", values.offset, 0),
  };
  return read(
    io,
    values,
    (db) => {
      const result = impact(db, BASE_LAYER, name, options);
      return result.symbol === null && result.miss.candidates === undefined ? { ...result, ...notReadNote(db, BASE_LAYER, values.path ?? name) } : result;
    },
    impactLines,
  );
}

export async function testsForCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, { ref: { type: "string" } });
  if (values.help) return help(io, TESTS_FOR_USAGE);
  const names = positionals.filter((name) => name.trim() !== "");
  if (names.length === 0) throw new UsageError("tests-for needs at least one symbol name or file path");
  return read(io, values, (db) => testsFor(db, BASE_LAYER, names), testsForLines);
}

export async function pathCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, { ref: { type: "string" }, "max-depth": { type: "string" } });
  if (values.help) return help(io, PATH_USAGE);
  if (positionals.length !== 2 || positionals.some((name) => name.trim() === "")) throw new UsageError(`path takes two symbol names, from and to, got ${positionals.length}`);
  const maxDepth = wholeNumber("max-depth", values["max-depth"], 1, PATH_MAX_DEPTH_CAP);
  return read(io, values, (db) => callPaths(db, BASE_LAYER, positionals[0]!, positionals[1]!, maxDepth), pathLines);
}

function help(io: Io, usage: string): number {
  io.out(usage);
  return 0;
}
