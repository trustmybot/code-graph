// The uses of a type in a made-up repo, read from its graph by name and, where the language's own
// tool runs or CI requires it, by type (docs/CODE_GRAPH.md, "A use of a type is a `uses_type` edge").
import { afterAll, beforeAll, beforeEach, describe } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, openGraphDb } from "../../src/index.ts";
import { gitRepo, RECORD_IGNORE } from "./project.ts";

/** The language's own tool: whether it runs here, whether this run must have it, and its name. */
export interface Tool {
  runs: boolean;
  required: boolean;
  name: string;
}

/** A layer of the repo. */
export interface TypeUses {
  repo: () => string;
  commit: () => string;
  db: () => Database;
  layer: string;
  /** The uses of a type `file` writes, as "user -> path#type", sorted; a function with no name is "function". */
  from: (file: string) => string[];
  /** The edges of `kind` out of `file`, written the same way. */
  edges: (file: string, kind: string) => string[];
}

/** Runs `tests` over the repo `files` make, once for each strategy; `prepare` writes what its tool needs and git does not hold. */
export function describeTypeUses(language: string, files: Record<string, string>, tool: Tool, tests: (uses: TypeUses) => void, prepare?: (repo: string) => void): void {
  const typed = tool.runs || tool.required;
  if (!typed) console.warn(`skipped: the type-based tests of the uses of a type in ${language}: no ${tool.name}`);
  describe.each(typed ? ["name-based", "type-based"] : ["name-based"])(`a use of a type in ${language}, %s`, (strategy) => {
    let repo: string;
    let commit: string;
    let db: Database;
    const edges = (file: string, kind: string): string[] =>
      (
        db
          .query(
            `SELECT s.qualified_name || ' -> ' || d.path || '#' || d.qualified_name AS edge FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
             WHERE e.layer = ? AND e.kind = ? AND s.path = ?`,
          )
          .all(strategy, kind, file) as { edge: string }[]
      )
        .map((row) => row.edge.replace(/^function at line \d+/, "function"))
        .sort();
    beforeAll(async () => {
      if (strategy === "type-based" && !tool.runs) return;
      repo = realpathSync(mkdtempSync(path.join(tmpdir(), `code-graph-type-uses-${language.toLowerCase()}-`)));
      commit = gitRepo(repo, { ".gitignore": RECORD_IGNORE, ...files });
      prepare?.(repo);
      db = openGraphDb(repo, null);
      await buildLayer(db, repo, commit, strategy, { force: true, strategy: strategy as "name-based" });
    }, 600_000);
    beforeEach(() => {
      if (strategy === "type-based" && !tool.runs) throw new Error(`this run requires ${tool.name}, and it does not run`);
    });
    afterAll(() => {
      db?.close();
      if (repo) rmSync(repo, { recursive: true, force: true });
    });
    tests({ repo: () => repo, commit: () => commit, db: () => db, layer: strategy, edges, from: (file) => edges(file, "uses_type") });
  });
}
