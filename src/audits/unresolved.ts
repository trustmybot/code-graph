// The project's unresolved calls, listed (CODE_GRAPH.md, "Answers and the Code page"): grouped by
// the reason the language's tool gave or by the called name, each group with its count and sample
// call sites, so a planner can tell a defect of the graph from an expected miss without a name to
// start from. It reads the graph and writes nothing.
import type { Database } from "bun:sqlite";
import { areaFilter } from "../knowledge/index.ts";
import { REASON_NOT_STATED, UNRESOLVED_REASONS } from "../languages/index.ts";
import { CARD_LIST_MAX } from "../lookups.ts";

/** How the unresolved calls are grouped. */
export const UNRESOLVED_GROUPINGS = ["reason", "name"] as const;
export type UnresolvedGrouping = (typeof UNRESOLVED_GROUPINGS)[number];

/** Every reason an unresolved call can be listed under: the tools' reasons, and none stated. */
export const UNRESOLVED_CALL_REASONS = [...UNRESOLVED_REASONS, REASON_NOT_STATED] as const;
export type UnresolvedCallReason = (typeof UNRESOLVED_CALL_REASONS)[number];

/** Groups per page when no limit is given, and the most a page holds. */
export const UNRESOLVED_LIMIT_DEFAULT = 20;
export const UNRESOLVED_LIMIT_MAX = 100;

/** The called names a reason's group lists, the most called first. */
const TOP_NAMES_MAX = 10;

export type UnresolvedCallSite = { caller: string; path: string; line: number | null };
export type UnresolvedNameCount = { name: string; calls: number };
export type UnresolvedReasonCount = { reason: UnresolvedCallReason; calls: number };

/** One reason's calls: their count, the names they call most, and the first call sites with how many more. */
export type UnresolvedReasonGroup = { reason: UnresolvedCallReason; calls: number; names: UnresolvedNameCount[]; moreNames: number; sites: UnresolvedCallSite[]; more: number };
/** One called name's calls, as `receiver.member` when the receiver is stored: their count, their reasons, and the first call sites with how many more. */
export type UnresolvedNameGroup = { name: string; calls: number; reasons: UnresolvedReasonCount[]; sites: UnresolvedCallSite[]; more: number };

export type UnresolvedOptions = {
  by?: UnresolvedGrouping;
  /** Only the calls of this reason. */
  reason?: string;
  /** Only the calls of this name: `obj.method` matches the member written on that receiver, `method` every call of that name. */
  name?: string;
  /** Only the calls whose caller's file is in this area or one nested in it. */
  area?: string;
  /** Leave out the calls whose caller's file is in these areas. */
  skipAreas?: string[];
  limit?: number;
  offset?: number;
};

export type UnresolvedCalls = {
  /** The groups and the calls in them, after the filters, on every page. */
  totalGroups: number;
  totalCalls: number;
  offset: number;
  limit: number;
  /** Where the next page starts; absent on the last page. */
  nextOffset?: number;
} & ({ by: "reason"; groups: UnresolvedReasonGroup[] } | { by: "name"; groups: UnresolvedNameGroup[] });

/** A reason no unresolved call can have; names the reasons there are. */
export class UnknownReasonError extends Error {
  constructor(readonly reason: string) {
    super(`no reason ${reason} for an unresolved call; the reasons are ${UNRESOLVED_CALL_REASONS.join(", ")}`);
  }
}

export const isUnresolvedCallReason = (reason: string): reason is UnresolvedCallReason => (UNRESOLVED_CALL_REASONS as readonly string[]).includes(reason);

type CallRow = { reason: UnresolvedCallReason; name: string; caller: string; path: string; line: number | null };

/** The name a call is listed under: `receiver.member` when its receiver is stored beside it. */
const calledName = (dstName: string, hint: string | null): string => (hint ? `${hint}.${dstName}` : dstName);

/** Counts by key, most first, then by key. */
function ranked<K extends string>(keys: readonly K[]): [K, number][] {
  const counts = new Map<K, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const sitesOf = (rows: readonly CallRow[]) => ({
  sites: rows.slice(0, CARD_LIST_MAX).map((r): UnresolvedCallSite => ({ caller: r.caller, path: r.path, line: r.line })),
  more: Math.max(0, rows.length - CARD_LIST_MAX),
});

/**
 * The layer's unresolved calls, a call counted once on the row that carries its state, grouped by
 * reason or by called name, the most calls first, then by key, and paged by `limit` and `offset`.
 * A call whose language states no reason is listed under not-stated. An unknown reason throws
 * UnknownReasonError, and an unknown area UnknownAreaError.
 */
export function unresolvedCalls(db: Database, layer: string, options: UnresolvedOptions = {}): UnresolvedCalls {
  const by = options.by ?? "reason";
  if (options.reason !== undefined && !isUnresolvedCallReason(options.reason)) throw new UnknownReasonError(options.reason);
  const inArea = areaFilter(db, layer, { area: options.area, skip: options.skipAreas });
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? UNRESOLVED_LIMIT_DEFAULT), 1), UNRESOLVED_LIMIT_MAX);
  const offset = Math.max(Math.trunc(options.offset ?? 0), 0);

  const where = ["e.layer = ?", "e.call_state = 'unresolved'"];
  const params: string[] = [layer];
  if (options.reason === REASON_NOT_STATED) where.push("e.reason IS NULL");
  else if (options.reason !== undefined) {
    where.push("e.reason = ?");
    params.push(options.reason);
  }
  const name = options.name?.trim();
  if (name !== undefined && name !== "") {
    const dot = name.lastIndexOf(".");
    if (dot > 0 && dot < name.length - 1) {
      where.push("(e.dst_name = ? OR (e.dst_name = ? AND e.hint = ?))");
      params.push(name, name.slice(dot + 1), name.slice(0, dot));
    } else {
      where.push("e.dst_name = ?");
      params.push(name);
    }
  }
  // A call in an unnamed function is listed under the named symbol that owns it.
  const rows = (
    db
      .query(
        `SELECT e.reason, e.dst_name, e.hint, s.qualified_name, s.path, e.line FROM edges e
          JOIN symbols src ON src.id = e.src_id JOIN symbols s ON s.id = COALESCE(src.named_id, src.id)
          WHERE ${where.join(" AND ")} ORDER BY s.path, e.line, e.pos`,
      )
      .all(...params) as { reason: UnresolvedCallReason | null; dst_name: string; hint: string | null; qualified_name: string; path: string; line: number | null }[]
  )
    .filter((r) => inArea === null || inArea(r.path))
    .map((r): CallRow => ({ reason: r.reason ?? REASON_NOT_STATED, name: calledName(r.dst_name, r.hint), caller: r.qualified_name, path: r.path, line: r.line }));

  const byKey = new Map<string, CallRow[]>();
  for (const row of rows) {
    const key = by === "reason" ? row.reason : row.name;
    const list = byKey.get(key) ?? [];
    list.push(row);
    byKey.set(key, list);
  }
  const order = [...byKey].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const page = order.slice(offset, offset + limit);
  const paging = { totalGroups: order.length, totalCalls: rows.length, offset, limit, ...(offset + limit < order.length ? { nextOffset: offset + limit } : {}) };
  if (by === "reason") {
    const groups = page.map(([reason, calls]): UnresolvedReasonGroup => {
      const names = ranked(calls.map((c) => c.name));
      return {
        reason: reason as UnresolvedCallReason,
        calls: calls.length,
        names: names.slice(0, TOP_NAMES_MAX).map(([n, count]) => ({ name: n, calls: count })),
        moreNames: Math.max(0, names.length - TOP_NAMES_MAX),
        ...sitesOf(calls),
      };
    });
    return { by, groups, ...paging };
  }
  const groups = page.map(([calledAs, calls]): UnresolvedNameGroup => ({
    name: calledAs,
    calls: calls.length,
    reasons: ranked(calls.map((c) => c.reason)).map(([reason, count]) => ({ reason, calls: count })),
    ...sitesOf(calls),
  }));
  return { by, groups, ...paging };
}
