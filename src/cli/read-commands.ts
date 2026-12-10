// The read commands: find, symbol, scope, map and stats. Each answers from the base layer as it was
// built, says what it was read from, and says when the graph is behind HEAD (or --ref); none builds.
import type { Database } from "bun:sqlite";
import {
  BASE_LAYER,
  callsOf,
  find,
  languageCounts,
  layerNotRead,
  lookupSymbol,
  nearestNames,
  notReadNote,
  notReadSummary,
  projectMap,
  scope,
  unresolvedCallsOf,
} from "../index.ts";
import { callCountsText, findLines, languageCountsLine, mapLines, scopeLines, symbolLines, unresolvedCallsText } from "./format.ts";
import { COMMON_USAGE, type Io, parseCommand, PROGRAM, UsageError, writeJson } from "./io.ts";
import { answerRead, freshnessLines, type GraphRead, openRead, repoTop } from "./repo.ts";

const REF_USAGE = "  --ref <ref>    the commit to compare the graph to; default HEAD";

export const FIND_USAGE = `Usage: ${PROGRAM} find <query>
  Find where a symbol, file or topic lives in the code.
${REF_USAGE}
${COMMON_USAGE}`;

export const SYMBOL_USAGE = `Usage: ${PROGRAM} symbol <name or file> [--path <file>]
  Show a symbol's (or a file's) callers, importers, callees and tests.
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

/** Opens the graph of the repo the options name, and answers or prints help. */
async function read<T extends object>(
  io: Io,
  values: { repo?: string; ref?: string; json?: boolean },
  answer: (db: Database) => T,
  lines: (answer: T) => string[],
): Promise<number> {
  const graph: GraphRead = openRead(repoTop(io.cwd, values.repo), values.ref);
  const result = answerRead(graph, answer);
  if (values.json) writeJson(io, result);
  else io.out([...freshnessLines(result.freshness), ...lines(result)].join("\n"));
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

/** The parts of a note joined by "; " (build.ts, layerNote). */
const noteParts = (note: string | null): string[] => (note === null ? [] : note.split("; "));

/** What the graph holds, with its notes split into the parts the user can act on and the rest. */
export function statsOf(db: Database, layer: GraphRead["layer"]) {
  const actionable = noteParts(layer.actionable_note);
  const informational = noteParts(layer.strategy_note).filter((part) => !actionable.includes(part));
  return {
    commit: layer.commit_sha,
    builtAt: layer.built_at,
    strategy: layer.strategy,
    files: layer.files,
    symbols: layer.symbols,
    functions: layer.functions,
    references: layer.edges,
    unresolvedImports: layer.unresolved_imports,
    notParsed: layer.not_parsed,
    calls: callsOf(db, BASE_LAYER),
    unresolvedCalls: unresolvedCallsOf(db, BASE_LAYER),
    languages: languageCounts(db, BASE_LAYER),
    notRead: layerNotRead(db, BASE_LAYER),
    notes: { actionable, informational },
  };
}

export function statsLines(stats: ReturnType<typeof statsOf>): string[] {
  const notRead = notReadSummary(stats.notRead);
  const lines = [
    `Built from ${stats.commit} at ${stats.builtAt}, by ${stats.strategy} resolution.`,
    `${stats.files} files, ${stats.symbols} symbols, ${stats.functions} functions, ${stats.references} references; ${stats.unresolvedImports} ${stats.unresolvedImports === 1 ? "import" : "imports"} of the repo's own code not resolved to a file; ${stats.notParsed} ${stats.notParsed === 1 ? "file" : "files"} not parsed.`,
    `${callCountsText(stats.calls, unresolvedCallsText(stats.unresolvedCalls))}.`,
  ];
  const languages = languageCountsLine(stats.languages);
  lines.push(`Languages: ${languages === "" ? "none" : languages}.`);
  if (notRead !== "") lines.push(`${notRead.charAt(0).toUpperCase()}${notRead.slice(1)}.`);
  lines.push(...stats.notes.actionable.map((note) => `Note (actionable): ${note}`), ...stats.notes.informational.map((note) => `Note (informational): ${note}`));
  return lines;
}

export async function statsCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, { ref: { type: "string" } });
  if (values.help) return help(io, STATS_USAGE);
  if (positionals.length > 0) throw new UsageError(`stats takes no arguments, got ${positionals.join(" ")}`);
  const graph = openRead(repoTop(io.cwd, values.repo), values.ref);
  const result = answerRead(graph, (db) => statsOf(db, graph.layer));
  if (values.json) writeJson(io, result);
  else io.out([...freshnessLines(result.freshness), ...statsLines(result)].join("\n"));
  return 0;
}

function help(io: Io, usage: string): number {
  io.out(usage);
  return 0;
}
