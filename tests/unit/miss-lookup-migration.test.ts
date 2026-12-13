// Schema 16 follows the rename of the code graph's tools to the code_graph_ prefix: a miss a
// schema-15 code-graph stored under a lookup's old tool name reads and counts under its new one.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GRAPH_SCHEMA_VERSION, openGraphDb, recordMiss } from "../../src/index.ts";

/** The misses recorded in a graph (countMisses of the deleted src/lookups.ts). */
const countMisses = (db: Database): number => (db.query("SELECT count(*) AS n FROM misses").get() as { n: number }).n;

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const AGENT = { kind: "agent", role: "worker", host: "claude-code" } as const;

/** The lookups a miss is recorded for, by the names of the tools that answer them (tmb's GRAPH_LOOKUPS at 2ac0641). */
const GRAPH_LOOKUPS = ["code_graph_map", "code_graph_find", "code_graph_symbol", "code_graph_scope"] as const;

/** A lookup's tool name before the rename: the same name without the code_ prefix. */
const nameBefore16 = (lookup: string): string => lookup.replace(/^code_/, "");

let project: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-miss-lookup-")));
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

const lookups = (db: ReturnType<typeof openGraphDb>): string[] =>
  (db.query("SELECT lookup FROM misses ORDER BY id").all() as { lookup: string }[]).map((row) => row.lookup);

describe("schema 16: a miss's lookup", () => {
  test("a miss stored under an old tool name reads under the new one, and still counts", () => {
    const before = openGraphDb(project, null);
    for (const lookup of GRAPH_LOOKUPS) recordMiss(before, AGENT, nameBefore16(lookup), "q");
    before.run("PRAGMA user_version = 15");
    expect(lookups(before)).not.toContain(GRAPH_LOOKUPS[0]);
    before.close();

    const db = openGraphDb(project, null);
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
      expect(lookups(db)).toEqual([...GRAPH_LOOKUPS]);
      expect(countMisses(db)).toBe(GRAPH_LOOKUPS.length);
    } finally {
      db.close();
    }
  });

  test("a miss already under a new name is left as it is, and a new miss takes the new name", () => {
    const before = openGraphDb(project, null);
    recordMiss(before, AGENT, "code_graph_find", "q");
    before.run("PRAGMA user_version = 15");
    before.close();

    const db = openGraphDb(project, null);
    try {
      recordMiss(db, AGENT, "code_graph_symbol", "q");
      expect(lookups(db)).toEqual(["code_graph_find", "code_graph_symbol"]);
    } finally {
      db.close();
    }
  });
});
