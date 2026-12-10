// The areas of a function or a class (CODE_GRAPH.md, "Areas"; trustmybot/tmb#308): the areas
// that place it by name first; else, for a member, those of the nearest symbol around it that is
// placed; then its file's areas by pattern. Its main area is the first. A placement on one
// function of a file never puts the file's other functions in that area. A symbol is test code
// when "tests" is among its areas.
import type { Database } from "bun:sqlite";
import type { Placement } from "./area-placements.ts";
import { areasByPattern, listAreas, placingAreas, TESTS_AREA, UnknownAreaError } from "./areas.ts";
import type { Lane } from "./test-paths.ts";

type SymbolRow = { parent_id: number | null };
type ParentRow = { path: string; qualified_name: string; parent_id: number | null };

function placingIds(db: Database, symbol: Placement): string[] {
  const rows = db.query("SELECT DISTINCT area_id FROM area_placements WHERE path = ? AND qualified_name = ?").all(symbol.path, symbol.qualifiedName) as { area_id: string }[];
  return rows.map((row) => row.area_id);
}

/** The ids of the areas placing the symbol itself, else the nearest symbol around it in the layer that is placed. */
function placedIds(db: Database, layer: string, symbol: Placement): string[] {
  const own = placingIds(db, symbol);
  if (own.length > 0) return own;
  const rows = db.query("SELECT parent_id FROM symbols WHERE layer = ? AND path = ? AND qualified_name = ?").all(layer, symbol.path, symbol.qualifiedName) as SymbolRow[];
  const parent = db.query("SELECT path, qualified_name, parent_id FROM symbols WHERE id = ?");
  const found = new Set<string>();
  for (const row of rows) {
    const seen = new Set<number>();
    for (let id = row.parent_id; id !== null && !seen.has(id); ) {
      seen.add(id);
      const around = parent.get(id) as ParentRow | null;
      if (around === null) break;
      const ids = placingIds(db, { path: around.path, qualifiedName: around.qualified_name });
      if (ids.length > 0) {
        for (const placed of ids) found.add(placed);
        break;
      }
      id = around.parent_id;
    }
  }
  return [...found];
}

/** The areas of each symbol, in the order given, its main area first. */
export function areasOfSymbols(db: Database, layer: string, symbols: readonly Placement[]): string[][] {
  const areas = listAreas(db);
  // Each file matched once, however many of its symbols are asked about.
  const byPath = areasByPattern(areas, [...new Set(symbols.map((symbol) => symbol.path))]);
  return symbols.map((symbol) => {
    const placed = placingAreas(areas, placedIds(db, layer, symbol));
    const byFile = byPath.get(symbol.path) ?? [];
    return [...new Set([...placed, ...byFile])];
  });
}

/** A symbol's lane from its areas as areasOfSymbols answers them: test code when "tests" is among them. */
export function laneOfSymbolAreas(areas: readonly string[]): Lane {
  return areas.includes(TESTS_AREA) ? "test" : "product";
}

/** The lane of each symbol, in the order given: test code when "tests" is among its areas. */
export function lanesOfSymbols(db: Database, layer: string, symbols: readonly Placement[]): Lane[] {
  return areasOfSymbols(db, layer, symbols).map(laneOfSymbolAreas);
}

/**
 * A filter over symbols for search and scope: a symbol is kept when any of its areas is `area` or
 * one nested in it, and dropped when any is in `skip` or nested in one; null when neither is asked.
 */
export function symbolAreaFilter(db: Database, layer: string, options: { area?: string; skip?: string[] }): ((symbol: Placement) => boolean) | null {
  if (options.area === undefined && (options.skip ?? []).length === 0) return null;
  const areas = listAreas(db);
  const withChildren = (name: string): string[] => {
    const area = areas.find((a) => a.name === name);
    if (area === undefined) throw new UnknownAreaError(name, areas.map((a) => a.name));
    return [area.name, ...areas.filter((a) => a.parent === area.name).map((a) => a.name)];
  };
  const only = options.area === undefined ? null : new Set(withChildren(options.area));
  const skip = new Set((options.skip ?? []).flatMap(withChildren));
  return (symbol) => {
    const held = areasOfSymbols(db, layer, [symbol])[0]!;
    return (only === null || held.some((name) => only.has(name))) && !held.some((name) => skip.has(name));
  };
}
