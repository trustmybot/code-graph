// An area's placements: the functions and classes it holds by name, each as its path and its
// qualified name (CODE_GRAPH.md, "Areas"; trustmybot/tmb#308). A placement stores the name, not a
// row id, so it holds across a rebuild, as a concept's anchor does. The planner places them and
// code-graph stores and checks them; areas.ts reads them through this file.
import type { Database } from "bun:sqlite";
import { BASE_LAYER } from "../database/index.ts";

/** A function or a class an area holds by name. Two overloads of one qualified name are one placement. */
export type Placement = { path: string; qualifiedName: string };

export const placementText = (placement: Placement): string => `${placement.path}#${placement.qualifiedName}`;

/** Whether the layer holds a symbol of the placement's path and exact qualified name. */
function symbolPresent(db: Database, placement: Placement, layer: string): boolean {
  if (placement.qualifiedName === "") return false;
  return db.query("SELECT 1 FROM symbols WHERE layer = ? AND path = ? AND qualified_name = ?").get(layer, placement.path, placement.qualifiedName) !== null;
}

/** Each placement once, in the order first given. */
export function distinctPlacements(placements: readonly Placement[]): Placement[] {
  return [...new Map(placements.map((p) => [placementText(p), p])).values()];
}

/** The placements that name no symbol of the base branch, each as `path#QualifiedName`. */
export function missingPlacements(db: Database, placements: readonly Placement[]): string[] {
  return placements.filter((p) => !symbolPresent(db, p, BASE_LAYER)).map(placementText);
}

/** The area's placements in the order written, each with whether the last check found its symbol. */
export function placementsOf(db: Database, areaId: string): (Placement & { present: boolean })[] {
  const rows = db.query("SELECT path, qualified_name, present FROM area_placements WHERE area_id = ? ORDER BY ordinal").all(areaId) as {
    path: string;
    qualified_name: string;
    present: number;
  }[];
  return rows.map((row) => ({ path: row.path, qualifiedName: row.qualified_name, present: row.present === 1 }));
}

/** Replaces the area's placements with these, each found at write time. */
export function writePlacements(db: Database, areaId: string, placements: readonly Placement[]): void {
  db.run("DELETE FROM area_placements WHERE area_id = ?", [areaId]);
  placements.forEach((p, ordinal) => {
    db.run("INSERT INTO area_placements (area_id, ordinal, path, qualified_name, present) VALUES (?, ?, ?, ?, 1)", [areaId, ordinal, p.path, p.qualifiedName]);
  });
}

/** Re-checks every placement against the base layer; returns the placements gone, by area id. */
export function recheckPlacements(db: Database): Map<string, string[]> {
  const rows = db.query("SELECT area_id, ordinal, path, qualified_name FROM area_placements ORDER BY area_id, ordinal").all() as {
    area_id: string;
    ordinal: number;
    path: string;
    qualified_name: string;
  }[];
  const gone = new Map<string, string[]>();
  for (const row of rows) {
    const placement = { path: row.path, qualifiedName: row.qualified_name };
    const present = symbolPresent(db, placement, BASE_LAYER);
    db.run("UPDATE area_placements SET present = ? WHERE area_id = ? AND ordinal = ?", [present ? 1 : 0, row.area_id, row.ordinal]);
    if (!present) gone.set(row.area_id, [...(gone.get(row.area_id) ?? []), placementText(placement)]);
  }
  return gone;
}

/** The ids of the areas that place a symbol of the path. */
export function areaIdsPlacingIn(db: Database, path: string): string[] {
  return (db.query("SELECT DISTINCT area_id FROM area_placements WHERE path = ?").all(path) as { area_id: string }[]).map((row) => row.area_id);
}

/** The files of a layer that hold a symbol one of the areas places, or any area when `areaIds` is omitted. */
export function filesPlacedIn(db: Database, layer: string, areaIds?: readonly string[]): Set<string> {
  if (areaIds !== undefined && areaIds.length === 0) return new Set();
  const only = areaIds === undefined ? "" : ` AND p.area_id IN (${areaIds.map(() => "?").join(", ")})`;
  const rows = db
    .query(`SELECT DISTINCT p.path FROM area_placements p JOIN symbols s ON s.layer = ? AND s.path = p.path AND s.qualified_name = p.qualified_name WHERE 1 = 1${only}`)
    .all(layer, ...(areaIds ?? [])) as { path: string }[];
  return new Set(rows.map((row) => row.path));
}
