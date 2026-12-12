// The change-sizing reads (trustmybot/code-graph#25): what calls a symbol at every depth (impact),
// which tests to run for a change (testsFor), and how one symbol reaches another (callPaths). Each
// reads one layer of the stored graph and never builds it. The walks follow must edges of the call
// kinds only; may edges are walked only when asked, and their callers are kept apart, never counted
// with the must ones (CODE_GRAPH.md, "Edges on proof").
import type { Database } from "bun:sqlite";
import { areasOfSymbols, placementText } from "./knowledge/index.ts";
import { NODE_LABELS } from "./languages/index.ts";
import { CALL_EDGES, isTestFile, moduleOf, type NearName, nearestNames, type SymbolRow, symbolsNamed, testCodeOf } from "./lookups.ts";

/** The edge kinds the walks follow from a symbol to its callers: calls and constructions. */
export const IMPACT_EDGES: readonly string[] = ["calls", "instantiates"];
/** The edge kinds by which test code reaches a symbol it covers. */
const TEST_EDGES: readonly string[] = [...CALL_EDGES, "imports", "covers"];

export const IMPACT_LIMIT = 50;
export const IMPACT_LIMIT_MAX = 500;
export const PATH_MAX_DEPTH = 8;
export const PATH_MAX_DEPTH_CAP = 20;
/** The most paths a path answer lists; the rest are counted as cut. */
export const PATHS_MAX = 10;
/** The most partial paths a path search extends before it stops and says the answer was cut. */
const PATH_SEARCH_BUDGET = 100_000;

/** A symbol, or a file's node, as these answers name it. */
export type ImpactNode = { qualifiedName: string; kind: string; path: string; line: number | null };

/** A caller found by a walk: how many calls away it is, the symbol it calls on its way, and the line of that call. */
export type ImpactCaller = ImpactNode & { depth: number; calls: string; callLine: number | null };

/** A caller reached only through a may edge: "may, 1 of N" when its own call is the may edge, else "may". */
export type MayImpactCaller = ImpactCaller & { label: string };

/** A test that covers a symbol: the test file, or `path#Name` for a test placed in a production file; what it reaches; how far from the asked symbol. */
export type CoveringTest = { test: string; reaches: { qualifiedName: string; path: string }; depth: number };

/** A name that resolved to no single symbol: the candidates when several share it, else the nearest names. */
export type NameMiss = { name: string; candidates?: ImpactNode[]; nearest?: NearName[] };

export type ImpactAnswer =
  | {
      symbol: ImpactNode;
      /** The deepest level walked; null when unbounded. */
      depth: number | null;
      callers: ImpactCaller[];
      total: number;
      offset: number;
      limit: number;
      more: number;
      tests: CoveringTest[];
      mayCallers?: MayImpactCaller[];
      mayTotal?: number;
      mayMore?: number;
      mayTests?: CoveringTest[];
    }
  | { symbol: null; miss: NameMiss };

export type TestsForAnswer = { symbols: ImpactNode[]; tests: (CoveringTest & { symbol: string })[]; misses: NameMiss[] };

export type PathStep = ImpactNode & { callLine?: number | null };
export type CallPath = { length: number; steps: PathStep[] };
export type PathAnswer =
  | { from: ImpactNode; to: ImpactNode; maxDepth: number; paths: CallPath[]; cut: boolean; note?: string }
  | { from: ImpactNode | null; to: ImpactNode | null; misses: NameMiss[] };

type Node = ImpactNode & { id: number };
type Edge = Node & { callLine: number | null; target: number; candidates?: number };
type Reached = Node & { depth: number; via: number; callLine: number | null; may: boolean; candidates?: number };

const nodeOf = (row: SymbolRow): Node => ({ id: row.id, qualifiedName: row.qualified_name, kind: row.kind, path: row.path, line: row.start_line });
const shown = ({ qualifiedName, kind, path, line }: ImpactNode): ImpactNode => ({ qualifiedName, kind, path, line });

/**
 * The symbol a name means, as `symbol` resolves it: a file by its path, else the symbols of that
 * name, qualified or short, case ignored, in `path` when given. `path#Name` names the file too.
 * Several matches are a miss with the candidates; none, a miss with the nearest names.
 */
export function resolveName(db: Database, layer: string, name: string, path?: string): { row: SymbolRow } | { miss: NameMiss } {
  let trimmed = name.trim().replace(/^\.\//, "");
  let file = path;
  const hash = trimmed.indexOf("#");
  if (file === undefined && hash > 0 && hash < trimmed.length - 1) {
    file = trimmed.slice(0, hash);
    trimmed = trimmed.slice(hash + 1);
  }
  const module = file === undefined || file === trimmed ? moduleOf(db, layer, trimmed) : null;
  if (module !== null) return { row: module };
  const rows = symbolsNamed(db, layer, trimmed, file);
  if (rows.length === 1) return { row: rows[0]! };
  if (rows.length > 1) return { miss: { name, candidates: rows.map((row) => shown(nodeOf(row))) } };
  const nearest = nearestNames(db, layer, trimmed);
  return { miss: { name, ...(nearest.length > 0 ? { nearest } : {}) } };
}

/** The symbols a walk starts from: the symbol itself, or every symbol of a file with the file's own node. */
function seedsOf(db: Database, layer: string, row: SymbolRow): number[] {
  if (row.kind !== NODE_LABELS.file) return [row.id];
  return (db.query("SELECT id FROM symbols WHERE layer = ? AND path = ?").all(layer, row.path) as { id: number }[]).map((r) => r.id);
}

// A reference made inside an unnamed function is reported from the nearest named symbol around it, as the card does.
const NAMED_SOURCE = "JOIN symbols src ON src.id = e.src_id JOIN symbols s ON s.id = COALESCE(src.named_id, src.id)";
const EDGE_COLUMNS = "s.id, s.qualified_name AS qualifiedName, s.kind, s.path, s.start_line AS line, e.line AS callLine, e.dst_id AS target";

const placeholders = (values: readonly unknown[]) => values.map(() => "?").join(", ");

/** The must edges of `kinds` into the symbols `ids`, each from the nearest named symbol around it. */
function mustEdgesInto(db: Database, ids: readonly number[], kinds: readonly string[]): Edge[] {
  if (ids.length === 0) return [];
  return db
    .query(
      `SELECT DISTINCT ${EDGE_COLUMNS} FROM edges e ${NAMED_SOURCE}
        WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN (${placeholders(kinds)}) ORDER BY s.path, e.line, s.qualified_name`,
    )
    .all(JSON.stringify(ids), ...kinds) as Edge[];
}

/** The may edges of the call kinds into the symbols `ids`, each with its number of candidates. */
function mayEdgesInto(db: Database, layer: string, ids: readonly number[]): Edge[] {
  if (ids.length === 0) return [];
  return db
    .query(
      `SELECT DISTINCT ${EDGE_COLUMNS}, e.candidates FROM may_edges e ${NAMED_SOURCE}
        WHERE e.layer = ? AND e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN (${placeholders(IMPACT_EDGES)}) ORDER BY s.path, e.line, s.qualified_name`,
    )
    .all(layer, JSON.stringify(ids), ...IMPACT_EDGES) as Edge[];
}

/** Tells test code from production code as the card does: by the file's lane, or a symbol's own areas. */
function testJudge(db: Database, layer: string) {
  const testFiles = new Map<string, boolean>();
  const inTestFile = (path: string) => {
    if (!testFiles.has(path)) testFiles.set(path, isTestFile(db, layer, path));
    return testFiles.get(path)!;
  };
  /** For each node, "file" or "symbol" when it is test code, else null; the areas are read once per batch. */
  return (nodes: readonly Node[]): ("file" | "symbol" | null)[] => {
    const areas = areasOfSymbols(db, layer, nodes.map((n) => ({ path: n.path, qualifiedName: n.qualifiedName })));
    return nodes.map((node, i) => testCodeOf(inTestFile(node.path), node, areas[i]!));
  };
}

type Walk = { reached: Map<number, Reached>; tests: Map<string, CoveringTest> };

/**
 * Walks from `seeds` to their callers, a level at a time, each symbol taken once at its least depth, so a
 * cycle ends the walk. With `may`, may edges are followed as well as must edges. Test code is not walked
 * through: it is a covering test, as the card lists it. `maxDepth` caps the levels; undefined is no cap.
 */
function walkCallers(db: Database, layer: string, seeds: readonly number[], options: { maxDepth?: number; may: boolean; judge: ReturnType<typeof testJudge> }): Walk {
  const reached = new Map<number, Reached>();
  const tests = new Map<string, CoveringTest>();
  const seen = new Set<number>(seeds);
  let frontier = [...seeds];
  let depth = 0;
  while (frontier.length > 0 && (options.maxDepth === undefined || depth < options.maxDepth)) {
    depth += 1;
    const must = mustEdgesInto(db, frontier, IMPACT_EDGES).map((e) => ({ ...e, may: false }));
    const may = options.may ? mayEdgesInto(db, layer, frontier).map((e) => ({ ...e, may: true })) : [];
    const fresh: (Edge & { may: boolean })[] = [];
    for (const edge of [...must, ...may]) {
      if (seen.has(edge.id)) continue;
      seen.add(edge.id);
      fresh.push(edge);
    }
    const verdicts = options.judge(fresh);
    frontier = [];
    fresh.forEach((edge, i) => {
      const verdict = verdicts[i];
      if (verdict === null) {
        reached.set(edge.id, { ...edge, depth, via: edge.target });
        frontier.push(edge.id);
      } else {
        const test = verdict === "file" ? edge.path : placementText(edge);
        if (!tests.has(test)) tests.set(test, { test, reaches: reachesOf(db, edge.target, reached), depth });
      }
    });
  }
  return { reached, tests };
}

const nameOf = (db: Database, id: number) => db.query("SELECT qualified_name AS qualifiedName, path FROM symbols WHERE id = ?").get(id) as { qualifiedName: string; path: string };

function reachesOf(db: Database, id: number, reached: ReadonlyMap<number, Reached>): { qualifiedName: string; path: string } {
  const node = reached.get(id);
  return node === undefined ? nameOf(db, id) : { qualifiedName: node.qualifiedName, path: node.path };
}

/**
 * Adds the tests that reach `ids` by a reference the walk does not follow, such as an import or a
 * `covers` edge, each one level past the symbol it reaches; a test already found keeps its least depth.
 */
function addCoveringTests(db: Database, ids: readonly number[], depthOf: (id: number) => number, reached: ReadonlyMap<number, Reached>, judge: ReturnType<typeof testJudge>, tests: Map<string, CoveringTest>): void {
  const own = new Set(ids);
  const refs = mustEdgesInto(db, ids, TEST_EDGES).filter((r) => !own.has(r.id));
  const verdicts = judge(refs);
  refs.forEach((ref, i) => {
    const verdict = verdicts[i];
    if (verdict === null) return;
    const test = verdict === "file" ? ref.path : placementText(ref);
    const depth = depthOf(ref.target) + 1;
    const known = tests.get(test);
    if (known === undefined || depth < known.depth) tests.set(test, { test, reaches: reachesOf(db, ref.target, reached), depth });
  });
}

const byDepth = <T extends { depth: number; path: string; qualifiedName?: string; test?: string }>(a: T, b: T) =>
  a.depth - b.depth || a.path.localeCompare(b.path) || (a.qualifiedName ?? a.test ?? "").localeCompare(b.qualifiedName ?? b.test ?? "");

function callerRow(db: Database, node: Reached, reached: ReadonlyMap<number, Reached>): ImpactCaller {
  return { ...shown(node), depth: node.depth, calls: reachesOf(db, node.via, reached).qualifiedName, callLine: node.callLine };
}

const sortedTests = (tests: Map<string, CoveringTest>): CoveringTest[] =>
  [...tests.values()].sort((a, b) => a.depth - b.depth || a.test.localeCompare(b.test));

/** The must callers of `row` and the tests covering it or any of them; with `may`, the may callers and their tests apart. */
function impactOf(db: Database, layer: string, row: SymbolRow, options: { maxDepth?: number; may: boolean }) {
  const judge = testJudge(db, layer);
  const seeds = seedsOf(db, layer, row);
  const must = walkCallers(db, layer, seeds, { maxDepth: options.maxDepth, may: false, judge });
  const mustIds = [...seeds, ...must.reached.keys()];
  addCoveringTests(db, mustIds, (id) => must.reached.get(id)?.depth ?? 0, must.reached, judge, must.tests);
  const callers = [...must.reached.values()].sort(byDepth);
  if (!options.may) return { seeds, must, callers };
  const mixed = walkCallers(db, layer, seeds, { maxDepth: options.maxDepth, may: true, judge });
  const mayOnly = [...mixed.reached.values()].filter((node) => !must.reached.has(node.id)).sort(byDepth);
  addCoveringTests(db, mayOnly.map((n) => n.id), (id) => mixed.reached.get(id)!.depth, mixed.reached, judge, mixed.tests);
  const mayTests = new Map([...mixed.tests].filter(([test]) => !must.tests.has(test)));
  return { seeds, must, callers, mixed, mayOnly, mayTests };
}

/**
 * The callers of a symbol (of each symbol of a file) at every depth over must edges, each with its
 * depth, a page of them by `offset` and `limit`, and the tests that cover the symbol or a caller.
 * With `may`, the callers reached only through may edges come apart, labelled, with their own tests.
 */
export function impact(db: Database, layer: string, name: string, options: { path?: string; maxDepth?: number; may?: boolean; limit?: number; offset?: number } = {}): ImpactAnswer {
  const resolved = resolveName(db, layer, name, options.path);
  if ("miss" in resolved) return { symbol: null, miss: resolved.miss };
  const limit = options.limit ?? IMPACT_LIMIT;
  const offset = options.offset ?? 0;
  const may = options.may ?? false;
  const found = impactOf(db, layer, resolved.row, { maxDepth: options.maxDepth, may });
  const page = <T>(rows: readonly T[]) => ({ rows: rows.slice(offset, offset + limit), more: Math.max(0, rows.length - offset - limit) });
  const callers = page(found.callers);
  const answer: ImpactAnswer = {
    symbol: shown(nodeOf(resolved.row)),
    depth: options.maxDepth ?? null,
    callers: callers.rows.map((node) => callerRow(db, node, found.must.reached)),
    total: found.callers.length,
    offset,
    limit,
    more: callers.more,
    tests: sortedTests(found.must.tests),
  };
  if (found.mixed === undefined) return answer;
  const mayPage = page(found.mayOnly);
  return {
    ...answer,
    mayCallers: mayPage.rows.map((node) => ({
      ...callerRow(db, node, found.mixed.reached),
      label: node.may && node.candidates !== undefined ? `may, 1 of ${node.candidates}` : "may",
    })),
    mayTotal: found.mayOnly.length,
    mayMore: mayPage.more,
    mayTests: sortedTests(found.mayTests),
  };
}

/**
 * The tests to run for a change to the named symbols: those covering each directly or through its
 * callers (the walk of `impact`, must edges only), once each at its least depth, with the symbol
 * asked about and the symbol the test reaches.
 */
export function testsFor(db: Database, layer: string, names: readonly string[]): TestsForAnswer {
  const symbols: ImpactNode[] = [];
  const misses: NameMiss[] = [];
  const tests = new Map<string, CoveringTest & { symbol: string }>();
  for (const name of names) {
    const resolved = resolveName(db, layer, name);
    if ("miss" in resolved) {
      misses.push(resolved.miss);
      continue;
    }
    const node = shown(nodeOf(resolved.row));
    symbols.push(node);
    for (const test of sortedTests(impactOf(db, layer, resolved.row, { may: false }).must.tests)) {
      const known = tests.get(test.test);
      if (known === undefined || test.depth < known.depth) tests.set(test.test, { ...test, symbol: node.qualifiedName });
    }
  }
  return { symbols, tests: [...tests.values()].sort((a, b) => a.depth - b.depth || a.test.localeCompare(b.test)), misses };
}

/**
 * The call paths over must edges from one symbol to another, shortest first, at most `maxDepth` calls
 * long, each as its symbols with the line of each call; at most PATHS_MAX of them. With none, a note
 * says so and gives the cap.
 */
export function callPaths(db: Database, layer: string, fromName: string, toName: string, maxDepth = PATH_MAX_DEPTH): PathAnswer {
  const from = resolveName(db, layer, fromName);
  const to = resolveName(db, layer, toName);
  if ("miss" in from || "miss" in to) {
    return {
      from: "row" in from ? shown(nodeOf(from.row)) : null,
      to: "row" in to ? shown(nodeOf(to.row)) : null,
      misses: [..."miss" in from ? [from.miss] : [], ..."miss" in to ? [to.miss] : []],
    };
  }
  const start = nodeOf(from.row);
  const goal = nodeOf(to.row);
  // Backward from the goal: how many calls each symbol is from it, and every call edge among those symbols.
  const distance = new Map<number, number>([[goal.id, 0]]);
  const nodes = new Map<number, Node>([
    [start.id, start],
    [goal.id, goal],
  ]);
  const calls = new Map<number, Map<number, number | null>>();
  let frontier = [goal.id];
  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const next: number[] = [];
    for (const edge of mustEdgesInto(db, frontier, IMPACT_EDGES)) {
      const out = calls.get(edge.id) ?? new Map<number, number | null>();
      const line = out.get(edge.target);
      if (!out.has(edge.target) || (edge.callLine !== null && (line === null || line === undefined || edge.callLine < line))) out.set(edge.target, edge.callLine);
      calls.set(edge.id, out);
      if (!distance.has(edge.id)) {
        distance.set(edge.id, depth);
        nodes.set(edge.id, { id: edge.id, qualifiedName: edge.qualifiedName, kind: edge.kind, path: edge.path, line: edge.line });
        next.push(edge.id);
      }
    }
    frontier = next;
  }
  const answer = { from: shown(start), to: shown(goal), maxDepth };
  if (!distance.has(start.id)) return { ...answer, paths: [], cut: false, note: `No call path from ${start.qualifiedName} to ${goal.qualifiedName} within ${maxDepth} calls; pass a larger max depth to look further.` };
  // Forward from the start, a breadth-first search over paths, so the shortest come first; a symbol is used once per path.
  const paths: CallPath[] = [];
  const queue: { ids: number[]; lines: (number | null)[] }[] = [{ ids: [start.id], lines: [] }];
  let cut = false;
  let expanded = 0;
  for (let at = 0; at < queue.length; at++) {
    const { ids, lines } = queue[at]!;
    const last = ids[ids.length - 1]!;
    if (last === goal.id) {
      if (paths.length === PATHS_MAX) {
        cut = true;
        break;
      }
      paths.push({ length: lines.length, steps: ids.map((id, i) => ({ ...shown(nodes.get(id)!), ...(i > 0 ? { callLine: lines[i - 1]! } : {}) })) });
      continue;
    }
    if (++expanded > PATH_SEARCH_BUDGET) {
      cut = true;
      break;
    }
    const outs = [...(calls.get(last) ?? new Map<number, number | null>())].sort(([a], [b]) => distance.get(a)! - distance.get(b)! || a - b);
    for (const [target, line] of outs) {
      if (ids.includes(target) || lines.length + 1 + distance.get(target)! > maxDepth) continue;
      queue.push({ ids: [...ids, target], lines: [...lines, line] });
    }
  }
  return { ...answer, paths, cut };
}
