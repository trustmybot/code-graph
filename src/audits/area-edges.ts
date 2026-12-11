// The edges from one area into another: the resolved calls and imports whose source symbol's file is
// in one area and whose target symbol's file is in another, so a planner can check a project's
// layering against its design without running the project's linter. Read-only. A file in several
// areas counts for each, except that an edge counts for no pair of areas that both its files are in.
import type { Database } from "bun:sqlite";
import { areasOf, listAreas, UnknownAreaError } from "../knowledge/index.ts";
import { CALL_EDGES } from "../lookups.ts";

export type AreaEdgeKind = "call" | "import";

export const AREA_EDGE_KINDS: readonly AreaEdgeKind[] = ["call", "import"];
export const AREA_EDGES_LIMIT = 20;
export const AREA_EDGES_LIMIT_MAX = 100;
/** How many sample edges a file pair lists before it gives a more count. */
export const AREA_EDGE_SAMPLES = 5;

export type AreaEdgesOptions = {
  /** The area the edges leave. */
  from?: string;
  /** The area the edges enter. */
  to?: string;
  /** Only calls or only imports; both when left out. */
  kind?: AreaEdgeKind;
  /** How many pairs or rows to return, 1 to AREA_EDGES_LIMIT_MAX. */
  limit?: number;
  /** How many pairs or rows to skip. */
  offset?: number;
};

export type AreaEdgeSample = { caller: string; callee: string; kind: AreaEdgeKind; line: number | null };

/** The edges from one file into another, most first. */
export type AreaFilePair = { source: string; target: string; count: number; samples: AreaEdgeSample[]; more: number };

/** The edges into or out of an area by the other area; `area` null is the files in no area. */
export type AreaEdgeCount = { area: string | null; count: number };

/** The edges from one area into another, in the matrix. */
export type AreaPairCount = { from: string; to: string; count: number };

type Page = { kind: AreaEdgeKind | null; total: number; offset: number; limit: number };

/**
 * The answer: with `from` and `to`, the file pairs between them; with one of them, the counts to or
 * from each other area; with neither, the matrix. `total` counts the pairs or rows before the page,
 * `edges` the edges they hold.
 */
export type AreaEdges =
  | (Page & { view: "pairs"; from: string; to: string; edges: number; pairs: AreaFilePair[] })
  | (Page & { view: "from"; from: string; edges: number; rows: AreaEdgeCount[] })
  | (Page & { view: "to"; to: string; edges: number; rows: AreaEdgeCount[] })
  | (Page & { view: "matrix"; edges: number; rows: AreaPairCount[] });

type EdgeRow = { kind: string; line: number | null; src_path: string; src_name: string; dst_path: string; dst_name: string; imported: string };

const kindOf = (edgeKind: string): AreaEdgeKind => (edgeKind === "imports" ? "import" : "call");

/**
 * The target a sample names: for an import, the name it imports when the edge records one, since the
 * target of an import into a module or barrel is the file itself; otherwise the target symbol.
 */
function calleeOf(edge: EdgeRow): string {
  return edge.kind === "imports" && edge.imported !== "" ? edge.imported : edge.dst_name;
}

function edgeKindsOf(kind: AreaEdgeKind | undefined): string[] {
  if (kind === "call") return [...CALL_EDGES];
  if (kind === "import") return ["imports"];
  return [...CALL_EDGES, "imports"];
}

function checkPage(limit: number, offset: number): void {
  if (!(Number.isInteger(limit) && limit >= 1 && limit <= AREA_EDGES_LIMIT_MAX)) throw new RangeError(`limit must be a whole number from 1 to ${AREA_EDGES_LIMIT_MAX}, got ${limit}`);
  if (!(Number.isInteger(offset) && offset >= 0)) throw new RangeError(`offset must be a whole number from 0, got ${offset}`);
}

/** Most first, then by the keys' text, so pages are stable. */
function byCount<T extends { count: number }>(rows: T[], key: (row: T) => string): T[] {
  return rows.sort((a, b) => b.count - a.count || key(a).localeCompare(key(b)));
}

/**
 * The resolved calls and imports of `layer` from one area into another, as `options` asks.
 * An area the graph does not have throws UnknownAreaError; a limit or offset out of range throws RangeError.
 */
export function areaEdges(db: Database, layer: string, options: AreaEdgesOptions = {}): AreaEdges {
  const { from, to, kind } = options;
  const limit = options.limit ?? AREA_EDGES_LIMIT;
  const offset = options.offset ?? 0;
  checkPage(limit, offset);
  const known = listAreas(db).map((area) => area.name);
  for (const name of [from, to]) if (name !== undefined && !known.includes(name)) throw new UnknownAreaError(name, known);

  const kinds = edgeKindsOf(kind);
  const edges = db
    .query(
      `SELECT e.kind, e.line, s.path AS src_path, s.qualified_name AS src_name, d.path AS dst_path, d.qualified_name AS dst_name, e.dst_name AS imported
         FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.dst_id IS NOT NULL AND e.kind IN (${kinds.map(() => "?").join(", ")})
        ORDER BY s.path, d.path, e.line, s.qualified_name, d.qualified_name`,
    )
    .all(layer, ...kinds) as EdgeRow[];
  const areas = areasOf(db, [...new Set(edges.flatMap((e) => [e.src_path, e.dst_path]))]);
  const areasOfPath = (path: string): string[] => areas.get(path) ?? [];
  /**
   * Whether an edge counts from area `a` (null: no area) into area `b`: its source file is in `a`,
   * its target file in `b`, and not both files in both areas. An edge inside the part two nested or
   * overlapping areas share counts in neither direction, and an edge inside one area never counts.
   */
  const countsFor = (edge: EdgeRow, a: string | null, b: string | null): boolean => {
    const inBoth = (path: string): boolean => a !== null && b !== null && areasOfPath(path).includes(a) && areasOfPath(path).includes(b);
    return !(inBoth(edge.src_path) && inBoth(edge.dst_path));
  };
  const page = { kind: kind ?? null, offset, limit };

  if (from !== undefined && to !== undefined) {
    const pairs = new Map<string, AreaFilePair>();
    let count = 0;
    for (const edge of edges) {
      if (!areasOfPath(edge.src_path).includes(from) || !areasOfPath(edge.dst_path).includes(to) || !countsFor(edge, from, to)) continue;
      count++;
      const key = `${edge.src_path}\0${edge.dst_path}`;
      const pair = pairs.get(key) ?? { source: edge.src_path, target: edge.dst_path, count: 0, samples: [], more: 0 };
      pairs.set(key, pair);
      pair.count++;
      if (pair.samples.length < AREA_EDGE_SAMPLES) pair.samples.push({ caller: edge.src_name, callee: calleeOf(edge), kind: kindOf(edge.kind), line: edge.line });
      else pair.more++;
    }
    const sorted = byCount([...pairs.values()], (p) => `${p.source}\0${p.target}`);
    return { view: "pairs", from, to, ...page, total: sorted.length, edges: count, pairs: sorted.slice(offset, offset + limit) };
  }

  /** The area pairs an edge counts for: each source area to each other target area that countsFor allows; a file in no area is null. */
  const areaPairs = (edge: EdgeRow): [string | null, string | null][] => {
    const placed = (path: string): (string | null)[] => (areasOfPath(path).length === 0 ? [null] : areasOfPath(path));
    const targets = placed(edge.dst_path);
    return placed(edge.src_path).flatMap((a) => targets.filter((b) => b !== a && countsFor(edge, a, b)).map((b): [string | null, string | null] => [a, b]));
  };

  if (from !== undefined || to !== undefined) {
    // The other area of each pair that leaves `from` or enters `to`, each edge counted once per area.
    const other = (edge: EdgeRow): (string | null)[] =>
      from !== undefined ? areaPairs(edge).filter(([a]) => a === from).map(([, b]) => b) : areaPairs(edge).filter(([, b]) => b === to).map(([a]) => a);
    const counts = new Map<string | null, number>();
    let count = 0;
    for (const edge of edges) {
      const areasOfEdge = other(edge);
      if (areasOfEdge.length > 0) count++;
      for (const area of areasOfEdge) counts.set(area, (counts.get(area) ?? 0) + 1);
    }
    const rows = byCount(
      [...counts].map(([area, n]) => ({ area, count: n })),
      (row) => row.area ?? "",
    );
    const answer = { ...page, total: rows.length, edges: count, rows: rows.slice(offset, offset + limit) };
    return from !== undefined ? { view: "from", from, ...answer } : { view: "to", to: to!, ...answer };
  }

  // The matrix is between areas: a file in no area adds no row.
  const counts = new Map<string, AreaPairCount>();
  let count = 0;
  for (const edge of edges) {
    const between = areaPairs(edge).filter((pair): pair is [string, string] => pair[0] !== null && pair[1] !== null);
    if (between.length > 0) count++;
    for (const [a, b] of between) {
      const key = `${a}\0${b}`;
      const row = counts.get(key) ?? { from: a, to: b, count: 0 };
      counts.set(key, row);
      row.count++;
    }
  }
  const rows = byCount([...counts.values()], (row) => `${row.from}\0${row.to}`);
  return { view: "matrix", ...page, total: rows.length, edges: count, rows: rows.slice(offset, offset + limit) };
}
