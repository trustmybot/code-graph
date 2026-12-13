// The graph's functions and types the benchmark scores are those of the language being scored: a
// node of another language found inside a string, such as an SQL trigger in a Python string, stays
// in the graph and is left out of the score (CODE_GRAPH.md, Benchmark, "functions found").
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SourceLanguage } from "../../src/languages/contract.ts";
import { resolveCommit } from "../../src/index.ts";
import { graphFunctionLines, graphTypeLines, withGraph } from "./graph.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const LEDGER = [
  "class Ledger:", // 1
  "    def install(self, cur):", // 2
  '        cur.execute("CREATE TRIGGER line_posted AFTER INSERT ON journal_rows BEGIN INSERT INTO journal_sums (n) VALUES (1); END")', // 3: an SQL function node
  "", // 4
  "def post(cur):", // 5
  "    return 1", // 6
  "",
].join("\n");

const PYTHON: ReadonlySet<SourceLanguage> = new Set(["python"]);
const SQL: ReadonlySet<SourceLanguage> = new Set(["sql"]);

let repo: string;
let commit: string;
beforeAll(() => {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-graph-")));
  writeFileSync(path.join(repo, "ledger.py"), LEDGER);
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  }
  commit = resolveCommit(repo, "HEAD")!;
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("the graph's lines in the language being scored", () => {
  test("an SQL trigger in a Python string is not one of the Python file's functions", async () => {
    const got = await withGraph(repo, commit, {}, (db) => ({
      python: graphFunctionLines(db, ["ledger.py"], PYTHON),
      sql: graphFunctionLines(db, ["ledger.py"], SQL),
    }));
    // The trigger is in the graph, as the design wants, under SQL.
    expect(got.sql.get("ledger.py")).toEqual(["3-3"]);
    expect([...(got.python.get("ledger.py") ?? [])].sort()).toEqual(["2-3", "5-6"]);
  });

  test("the file's types are counted in its own language and in no other", async () => {
    const got = await withGraph(repo, commit, {}, (db) => ({ python: graphTypeLines(db, ["ledger.py"], PYTHON), sql: graphTypeLines(db, ["ledger.py"], SQL) }));
    expect(got.python.get("ledger.py")).toEqual(["1-3"]);
    expect(got.sql.size).toBe(0);
  });

  test("a file not asked for gives no lines", async () => {
    const got = await withGraph(repo, commit, {}, (db) => graphFunctionLines(db, [], PYTHON));
    expect(got.size).toBe(0);
  });
});
