// A graph file opened at its path, wherever it lies, as openGraphDb opens a project's: on the addon's
// own connection (src/native/graph-database.ts), never with a second SQLite library in the test's
// process (docs/RUST_MIGRATION.md, "One SQLite library per process"). For the tests that read or
// write a copy of a graph, or any graph file not in a project's data folder.
import { GraphDatabase } from "../../src/native/graph-database.ts";
import { nativeAddon, type NativeGraphConnection } from "../../src/native/index.ts";

type Opener = { openGraphConnection(file: string, program?: string, readOnly?: boolean, busyTimeoutMs?: number): NativeGraphConnection };

/** The graph file at `file`, made or upgraded when written; read-only, it must exist and is never changed. */
export function openGraphFile(file: string, options: { readOnly?: boolean } = {}): GraphDatabase {
  return new GraphDatabase((nativeAddon() as unknown as Opener).openGraphConnection(file, undefined, options.readOnly ?? false));
}

/** Runs `use` on the graph file at `file`, opened as `openGraphFile` opens it, and closes it. */
export function withGraphFile<T>(file: string, use: (db: GraphDatabase) => T, options: { readOnly?: boolean } = {}): T {
  const db = openGraphFile(file, options);
  try {
    return use(db);
  } finally {
    db.close();
  }
}
