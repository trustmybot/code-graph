// The dead-code listing (CODE_GRAPH.md, "Answers and the Code page"): the functions and classes no
// production code reaches, and the tables production code reads but never writes, found without a
// name to start from. It reads the same edges as a symbol's card, through the card's own queries
// and its rule for test code, so the listing and the card always agree. It judges only what the
// graph can: a type, an interface or a field is never called, so only functions, methods and classes
// are listed as unused; an entry point, such as a main or a handler, is listed as unused too.
import type { Database } from "bun:sqlite";
import { areasOfSymbols } from "../knowledge/index.ts";
import { NODE_LABELS } from "../languages/index.ts";
import { type AreaFilters, CALL_EDGES, isTestFile, mayEdgesInto, namedSymbolsOfKinds, type RefInto, refsInto, type SymbolRow, type TableRef, tableRefs, tablesOf, testCodeOf } from "../lookups.ts";

/** The four lists, in the order the answer gives them. */
export const DEAD_CODE_CATEGORIES = ["unused", "test-only", "file-local", "unwritten-table"] as const;
export type DeadCodeCategory = (typeof DEAD_CODE_CATEGORIES)[number];

/** The kinds a row can be: a function, a method or a class (a type), and a table (a data source). */
export const DEAD_CODE_KINDS = [NODE_LABELS.function, NODE_LABELS.method, NODE_LABELS.type, NODE_LABELS.dataSource] as const;
export type DeadCodeKind = (typeof DEAD_CODE_KINDS)[number];

export const DEAD_CODE_LIMIT = 50;
export const DEAD_CODE_LIMIT_MAX = 200;

/** A type the graph can judge: one its signature calls a class, which a call constructs; an interface or an alias never is. */
const CLASS_SIGNATURE = /\bclass\b/;

/**
 * One listed symbol or table. `unresolvedSameName` counts the unresolved calls whose name is its short
 * name: a call the graph could not prove may still reach it, so the higher the count, the likelier
 * the row is a false positive.
 */
export type DeadCodeRow = { category: DeadCodeCategory; kind: string; qualifiedName: string; path: string; line: number | null; unresolvedSameName: number };

export type DeadCodeOptions = {
  category?: DeadCodeCategory;
  kind?: DeadCodeKind;
  /** Keeps a symbol by its own areas, as find does; a table by its production readers. */
  filter?: AreaFilters | null;
  limit?: number;
  offset?: number;
};

export type DeadCodeAnswer = {
  /** The rows of each list the kind and area filters keep, whatever the category asked. */
  totals: Record<DeadCodeCategory, number>;
  /** This page: the lists in order, each surest first (fewest unresolved calls of its name), then by path and line. */
  rows: DeadCodeRow[];
  offset: number;
  limit: number;
  /** The rows of the asked lists after this page. */
  more: number;
};

/** A row and what the area filter judges it by. */
type Listed = { row: DeadCodeRow; keptBy: { path: string; qualifiedName: string }[] };

/** The functions, methods and classes the graph can judge. */
function judgedSymbols(db: Database, layer: string, kind: DeadCodeKind | undefined): SymbolRow[] {
  const kinds = kind === undefined ? [NODE_LABELS.function, NODE_LABELS.method, NODE_LABELS.type] : kind === NODE_LABELS.dataSource ? [] : [kind];
  return namedSymbolsOfKinds(db, layer, kinds).filter((row) => row.kind !== NODE_LABELS.type || CLASS_SIGNATURE.test(row.signature));
}

/** How many unresolved calls name each short name. */
function unresolvedByName(db: Database, layer: string): Map<string, number> {
  const rows = db.query("SELECT dst_name AS name, count(*) AS n FROM edges WHERE layer = ? AND call_state = 'unresolved' GROUP BY dst_name").all(layer) as { name: string; n: number }[];
  return new Map(rows.map((row) => [row.name, row.n]));
}

/** Judges whether references are test code, as the card does; each file's lane and each symbol's areas are read once. */
function testCodeJudge(db: Database, layer: string): (refs: readonly { path: string; qualifiedName: string; kind: string }[]) => boolean[] {
  const testFile = new Map<string, boolean>();
  const lane = new Map<string, boolean>();
  return (refs) => {
    const key = (ref: { path: string; qualifiedName: string }) => `${ref.path}#${ref.qualifiedName}`;
    const unseen = [...new Map(refs.filter((ref) => !lane.has(key(ref))).map((ref) => [key(ref), ref])).values()];
    const areas = areasOfSymbols(db, layer, unseen);
    unseen.forEach((ref, i) => {
      if (!testFile.has(ref.path)) testFile.set(ref.path, isTestFile(db, layer, ref.path));
      lane.set(key(ref), testCodeOf(testFile.get(ref.path)!, ref, areas[i]!) !== null);
    });
    return refs.map((ref) => lane.get(key(ref))!);
  };
}

function byTarget<T extends { target: number }>(refs: readonly T[]): Map<number, T[]> {
  const map = new Map<number, T[]>();
  for (const ref of refs) map.set(ref.target, [...(map.get(ref.target) ?? []), ref]);
  return map;
}

/** The list a production function or class is in, or null when production code reaches it from another file. */
function categoryOf(symbol: SymbolRow, callers: RefInto[], importers: RefInto[], mayCallers: { path: string; test: boolean }[], isTest: (refs: RefInto[]) => boolean[]): DeadCodeCategory | null {
  if (callers.length === 0 && importers.length === 0 && mayCallers.length === 0) return "unused";
  if (callers.length > 0 && isTest(callers).every(Boolean) && mayCallers.every((ref) => ref.test)) return "test-only";
  if (symbol.exported === 1 && [...callers, ...importers, ...mayCallers].every((ref) => ref.path === symbol.path)) return "file-local";
  return null;
}

function symbolRows(db: Database, layer: string, kind: DeadCodeKind | undefined, unresolved: Map<string, number>, isTestRef: ReturnType<typeof testCodeJudge>): Listed[] {
  const all = judgedSymbols(db, layer, kind);
  // Symbols in test code are never listed: the graph cannot judge what a test needs.
  const lanes = isTestRef(all.map((row) => ({ path: row.path, qualifiedName: row.qualified_name, kind: row.kind })));
  const symbols = all.filter((_, i) => !lanes[i]);
  const ids = symbols.map((row) => row.id);
  // A call or a may edge from the symbol itself, as in a recursion, is no use of it.
  const notSelf = <T extends { id: number; target: number }>(refs: T[]) => refs.filter((ref) => ref.id !== ref.target);
  const callers = byTarget(notSelf(refsInto(db, ids, CALL_EDGES)));
  const importers = byTarget(refsInto(db, ids, ["imports"]));
  const mays = byTarget(notSelf(mayEdgesInto(db, layer, ids)));
  const listed: Listed[] = [];
  for (const symbol of symbols) {
    const mayRefs = mays.get(symbol.id) ?? [];
    const mayTest = isTestRef(mayRefs.map((ref) => ({ path: ref.path, qualifiedName: ref.qualified_name, kind: ref.kind })));
    const category = categoryOf(
      symbol,
      callers.get(symbol.id) ?? [],
      (importers.get(symbol.id) ?? []).filter((ref) => ref.path !== symbol.path),
      mayRefs.map((ref, i) => ({ path: ref.path, test: mayTest[i]! })),
      isTestRef,
    );
    if (category === null) continue;
    const row = { category, kind: symbol.kind, qualifiedName: symbol.qualified_name, path: symbol.path, line: symbol.start_line, unresolvedSameName: unresolved.get(symbol.name) ?? 0 };
    listed.push({ row, keptBy: [{ path: symbol.path, qualifiedName: symbol.qualified_name }] });
  }
  return listed;
}

/** The tables production code reads and only test code writes, or nothing writes; a creating write defines a table and puts no row in it. */
function tableRows(db: Database, layer: string, unresolved: Map<string, number>, isTestRef: ReturnType<typeof testCodeJudge>): Listed[] {
  const production = <T extends { path: string; qualifiedName: string; kind: string }>(refs: T[]) => {
    const test = isTestRef(refs);
    return refs.filter((_, i) => !test[i]);
  };
  const readers = new Map<number, TableRef[]>();
  for (const ref of production(tableRefs(db, layer, "reads_data"))) readers.set(ref.tableId, [...(readers.get(ref.tableId) ?? []), ref]);
  const writers = new Set(production(tableRefs(db, layer, "writes_data").filter((ref) => !ref.creating)).map((ref) => ref.tableId));
  const listed: Listed[] = [];
  for (const table of tablesOf(db, layer)) {
    const reading = readers.get(table.id) ?? [];
    if (reading.length === 0 || writers.has(table.id)) continue;
    const row = { category: "unwritten-table" as const, kind: table.kind, qualifiedName: table.qualified_name, path: table.path, line: table.start_line, unresolvedSameName: unresolved.get(table.name) ?? 0 };
    listed.push({ row, keptBy: reading.map((ref) => ({ path: ref.path, qualifiedName: ref.qualifiedName })) });
  }
  return listed;
}

/** Surest first: the fewest unresolved calls of its name, then by path, line and name. */
function surestFirst(a: DeadCodeRow, b: DeadCodeRow): number {
  return a.unresolvedSameName - b.unresolvedSameName || a.path.localeCompare(b.path) || (a.line ?? Infinity) - (b.line ?? Infinity) || a.qualifiedName.localeCompare(b.qualifiedName);
}

/**
 * The layer's dead code in four lists: production functions and classes nothing references
 * (`unused`), those only test code calls (`test-only`), exported ones only their own file uses
 * (`file-local`), and tables production code reads but no production code writes
 * (`unwritten-table`). Each row counts the unresolved calls of its name, shown and never filtered.
 */
export function deadCode(db: Database, layer: string, options: DeadCodeOptions = {}): DeadCodeAnswer {
  const limit = Math.min(Math.max(options.limit ?? DEAD_CODE_LIMIT, 1), DEAD_CODE_LIMIT_MAX);
  const offset = Math.max(options.offset ?? 0, 0);
  const unresolved = unresolvedByName(db, layer);
  const isTestRef = testCodeJudge(db, layer);
  const kind = options.kind;
  const listed = [
    ...(kind === undefined || kind !== NODE_LABELS.dataSource ? symbolRows(db, layer, kind, unresolved, isTestRef) : []),
    ...(kind === undefined || kind === NODE_LABELS.dataSource ? tableRows(db, layer, unresolved, isTestRef) : []),
  ];
  const filter = options.filter ?? null;
  const kept = filter === null ? listed.map((l) => l.row) : listed.filter((l) => l.keptBy.some((symbol) => filter.symbol(symbol))).map((l) => l.row);
  const totals = Object.fromEntries(DEAD_CODE_CATEGORIES.map((category) => [category, kept.filter((row) => row.category === category).length])) as Record<DeadCodeCategory, number>;
  const asked = (options.category === undefined ? DEAD_CODE_CATEGORIES : [options.category]).flatMap((category) => kept.filter((row) => row.category === category).sort(surestFirst));
  return { totals, rows: asked.slice(offset, offset + limit), offset, limit, more: Math.max(0, asked.length - offset - limit) };
}
