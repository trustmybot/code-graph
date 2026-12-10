// The project's named SQL databases (CODE_GRAPH.md, "A database's entity-relationship diagram"): a
// name, a one-line purpose, and path patterns to include and to leave out, saying where the
// statements that create the database's tables are written. Only the planner writes one. Like the
// areas, they are not derived from git: a rebuild keeps them. A file belongs to one database at most,
// so a statement does too: a write whose patterns would hold a file another database holds is refused.
import type { Database } from "bun:sqlite";
import { newId } from "../id.ts";
import type { Actor } from "../actor.ts";
import { BASE_LAYER } from "../database/index.ts";
import { globMatcher } from "./glob.ts";

export type NamedDatabase = {
  id: string;
  name: string;
  purpose: string;
  include: string[];
  exclude: string[];
  updatedAt: string;
};

type DatabaseRow = { id: string; name: string; purpose: string; include: string; exclude: string; updated_at: string };

/** Why a database cannot be written or removed as asked. */
export type DatabaseRefusal = { reason: string };

function load(row: DatabaseRow): NamedDatabase {
  return { id: row.id, name: row.name, purpose: row.purpose, include: JSON.parse(row.include) as string[], exclude: JSON.parse(row.exclude) as string[], updatedAt: row.updated_at };
}

/** The named databases, by name. */
export function listDatabases(db: Database): NamedDatabase[] {
  return (db.query("SELECT id, name, purpose, include, exclude, updated_at FROM databases ORDER BY name").all() as DatabaseRow[]).map(load);
}

export function getDatabase(db: Database, idOrName: string): NamedDatabase | null {
  const row = db.query("SELECT id, name, purpose, include, exclude, updated_at FROM databases WHERE id = ? OR name = ?").get(idOrName, idOrName) as DatabaseRow | null;
  return row === null ? null : load(row);
}

/** Whether a database's patterns hold a path: one include pattern matches it and no exclude pattern does. */
export function databaseHolds(database: Pick<NamedDatabase, "include" | "exclude">): (path: string) => boolean {
  const include = database.include.map(globMatcher);
  const exclude = database.exclude.map(globMatcher);
  return (path) => include.some((m) => m(path)) && !exclude.some((m) => m(path));
}

/**
 * The database each path's statements belong to, or null for none. Writes refuse two databases
 * holding one file of the base branch; a file added later that two hold goes to the first by name,
 * so each statement still belongs to one.
 */
export function databaseOfPath(databases: readonly NamedDatabase[]): (path: string) => string | null {
  const holds = [...databases].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((d) => ({ name: d.name, holds: databaseHolds(d) }));
  const cache = new Map<string, string | null>();
  return (path) => {
    let owner = cache.get(path);
    if (owner === undefined) {
      owner = holds.find((d) => d.holds(path))?.name ?? null;
      cache.set(path, owner);
    }
    return owner;
  };
}

/**
 * Writes a database, replacing the one of the same name. Its name is not blank, its purpose is one
 * line, and it includes at least one pattern, none blank. A write whose patterns hold a file of the
 * base branch that another database holds is refused, naming both and the file.
 */
export function upsertDatabase(db: Database, actor: Actor, input: { name: string; purpose: string; include: string[]; exclude?: string[] }): { database: NamedDatabase } | DatabaseRefusal {
  const name = input.name.trim();
  const purpose = input.purpose.trim();
  const include = input.include.map((p) => p.trim());
  const exclude = (input.exclude ?? []).map((p) => p.trim());
  if (name === "") return { reason: `a database needs a name, got "${input.name}"` };
  if (purpose === "") return { reason: `the database ${name} needs a one-line purpose` };
  if (/[\r\n]/.test(purpose)) return { reason: `the database ${name}'s purpose must be one line, got ${JSON.stringify(input.purpose)}` };
  if (include.length === 0) return { reason: `the database ${name} needs at least one pattern saying where its creating statements are written` };
  const blank = [...include, ...exclude].some((p) => p === "");
  if (blank) return { reason: `the database ${name}'s patterns must not be blank, got ${JSON.stringify([...input.include, ...(input.exclude ?? [])])}` };

  const files = (db.query("SELECT path FROM files WHERE layer = ? ORDER BY path").all(BASE_LAYER) as { path: string }[]).map((r) => r.path);
  const holds = databaseHolds({ include, exclude });
  for (const other of listDatabases(db)) {
    if (other.name === name) continue;
    const otherHolds = databaseHolds(other);
    const shared = files.find((file) => holds(file) && otherHolds(file));
    if (shared !== undefined) {
      return { reason: `the databases ${name} and ${other.name} would both hold ${shared}; a statement belongs to one database, so leave the file out of one of them with an exclude pattern` };
    }
  }

  const existing = getDatabase(db, name);
  const now = new Date().toISOString();
  const who = JSON.stringify(actor);
  if (existing !== null) {
    db.run("UPDATE databases SET purpose = ?, include = ?, exclude = ?, updated_by = ?, updated_at = ? WHERE id = ?", [purpose, JSON.stringify(include), JSON.stringify(exclude), who, now, existing.id]);
  } else {
    db.run("INSERT INTO databases (id, name, purpose, include, exclude, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
      newId(),
      name,
      purpose,
      JSON.stringify(include),
      JSON.stringify(exclude),
      who,
      who,
      now,
      now,
    ]);
  }
  return { database: getDatabase(db, name)! };
}

/** Removes a database by name or id; its tables fall back to the diagram of the tables in no named database. */
export function removeDatabase(db: Database, name: string): { removed: string } | DatabaseRefusal {
  const database = getDatabase(db, name.trim());
  if (database === null) return { reason: `no database ${name} in the code graph` };
  db.run("DELETE FROM databases WHERE id = ?", [database.id]);
  return { removed: database.name };
}

export class UnknownDatabaseError extends Error {
  constructor(
    readonly database: string,
    readonly known: string[],
  ) {
    super(`no database ${database} in the code graph; ${known.length === 0 ? "none is named yet" : `the databases are ${known.join(", ")}`}`);
  }
}
