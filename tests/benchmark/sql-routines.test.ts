// SQL's routines in the code graph against sqlglot, a second parser (trustmybot/tmb#141): over the `.sql`
// files written for this test in sql-corpus/, one folder per dialect named as sqlglot names it, every
// CREATE FUNCTION and CREATE PROCEDURE sqlglot finds is one function node of the graph, by kind, name and
// start line, and the graph has no other. sqlglot is the version pinned in tests/lib/pinned-tools.ts,
// installed by the test setup. A file sqlglot cannot parse is reported and left out of the
// comparison, not counted as a miss.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { sqlglotMissing } from "../lib/pinned-tools.ts";
import { pythonFound, sqlGroundTruth } from "./sql.ts";

setDefaultTimeout(30_000);

const REPO = path.resolve(import.meta.dir, "../..");
const CORPUS = path.join(import.meta.dir, "sql-corpus");

/** The corpus: each dialect's folder and its `.sql` files, as paths relative to the repo. */
function corpus(): Map<string, string[]> {
  const byDialect = new Map<string, string[]>();
  for (const dialect of readdirSync(CORPUS).sort()) {
    const files = readdirSync(path.join(CORPUS, dialect))
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .map((f) => path.relative(REPO, path.join(CORPUS, dialect, f)));
    if (files.length > 0) byDialect.set(dialect, files);
  }
  return byDialect;
}

let project: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-sql-cover-")));
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

/** The graph's routine nodes of a file, as `<kind> <name>@<start line>`: its signature says the kind. */
function routinesOf(db: Database, file: string): string[] {
  return (
    db
      .query("SELECT signature, start_line FROM symbols WHERE layer = 'a' AND path = ? AND kind = 'function' AND (signature LIKE 'function %' OR signature LIKE 'procedure %')")
      .all(file) as { signature: string; start_line: number }[]
  )
    .map((r) => `${r.signature}@${r.start_line}`)
    .sort();
}

describe("sqlglot, a second parser", () => {
  const sqlglotAbsent = pythonFound() ? sqlglotMissing() : "no python3 on PATH";
  if (sqlglotAbsent !== null) console.warn(`skipped: sqlglot's routines: ${sqlglotAbsent}`);
  test.skipIf(sqlglotAbsent !== null)("every CREATE FUNCTION and CREATE PROCEDURE the pinned sqlglot finds in the corpus is one function node of the graph, by kind, name and start line, and the graph has no other (skipped when there is no python3 on PATH or sqlglot is not fetched)", async () => {
    const byDialect = corpus();
    const all = [...byDialect.values()].flat();
    const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...Object.fromEntries(all.map((f) => [f, readFileSync(path.join(REPO, f), "utf8")])) });
    const db = openGraphDb(project, null);
    try {
      await buildLayer(db, project, sha, "a", { force: true, strategy: "name-based" });
      const missing: string[] = [];
      const extra: string[] = [];
      for (const [dialect, files] of byDialect) {
        const ref = await sqlGroundTruth(REPO, dialect, files);
        const unparsed: string[] = [];
        let routines = 0;
        const before = { missing: missing.length, extra: extra.length };
        for (const file of files) {
          const answer = ref.files[file]!;
          if ("error" in answer) {
            unparsed.push(`${file}: ${answer.error}`);
            continue;
          }
          const expected = new Set(answer.routines);
          const found = new Set(routinesOf(db, file));
          routines += expected.size;
          for (const r of expected) if (!found.has(r)) missing.push(`${file} ${r}`);
          for (const r of found) if (!expected.has(r)) extra.push(`${file} ${r}`);
        }
        console.log(
          `sqlglot ${ref.version} ${dialect}: ${files.length - unparsed.length} files, ${routines} routines, ${missing.length - before.missing} missing, ${extra.length - before.extra} extra, ${unparsed.length} files sqlglot could not parse${unparsed.length ? `\n  ${unparsed.join("\n  ")}` : ""}`,
        );
        // Each dialect's fixtures hold routines, so no comparison is empty.
        expect({ dialect, compared: routines > 0 }).toEqual({ dialect, compared: true });
      }
      expect({ missing, extra }).toEqual({ missing: [], extra: [] });
    } finally {
      db.close();
    }
  });
});
