// What the unit tests read from the deleted src/lookups.ts that the package does not export: two
// caps the answers keep, and a symbol's call counts read off the graph database as lookups.ts read
// them, counted by the package's `countsOf`.
import type { Database } from "bun:sqlite";
import { type CallCounts, countsOf } from "../../../src/index.ts";

/** The most rows one list of a symbol's card holds; the rest are counted. */
export const CARD_LIST_MAX = 50;

/** The most files a scope answer names as holding a table's creating write. */
export const TABLE_DEFINERS_MAX = 5;

/** The calls of the symbol `id` and of the unnamed functions it owns, counted by state. */
export function callCounts(db: Database, id: number): CallCounts {
  const rows = db
    .query(
      `SELECT call_state AS state, count(*) AS n FROM edges
        WHERE (src_id = ? OR src_id IN (SELECT id FROM symbols WHERE named_id = ?)) AND call_state IS NOT NULL GROUP BY call_state`,
    )
    .all(id, id) as Parameters<typeof countsOf>[0];
  return countsOf(rows);
}
