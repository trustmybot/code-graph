// The benchmark's edge precision on a small fixture (trustmybot/tmb#343): every edge is judged, in the
// same file or across files, and a call is matched to the compiler's by its position, the place
// where the name it calls is written (CODE_GRAPH.md, Benchmark and "Name-based and type-based resolution").
// Every expectation is written from the rule, by hand.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER } from "../../src/database/db.ts";
import { resolveCommit } from "../../src/git-source.ts";
import { checkLayer, commitTexts, compilerProgram } from "./typescript_edges.ts";
import { NAME_BASED } from "../../src/database/strategies.ts";
import { withGraph } from "./graph.ts";
import { edgePrecision } from "./typescript.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

// One file, so every edge is in the same file. Line 4 holds two calls of `rate`: the nested
// function's own, which reaches the `rate` declared on line 4, and `price`'s, which reaches line 1.
const SAME = [
  "export function rate() { return 1; }", // 1
  "export function price() {", // 2
  "  function inner() {", // 3
  "    function rate() { return 2; } return rate(); } return rate() + inner();", // 4
  "}", // 5
  "",
].join("\n");

let repo: string;
let commit: string;
beforeAll(() => {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-right-")));
  writeFileSync(path.join(repo, "same.ts"), SAME);
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  }
  commit = resolveCommit(repo, "HEAD")!;
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

type Row = { id: number; pos: number; dst: number; start: number };

/** The edges of `rate` on line 4, in the order the calls are written, with the line their target starts on. */
function rateEdges(db: Database): Row[] {
  return db
    .query(
      `SELECT e.rowid AS id, e.pos AS pos, e.dst_id AS dst, d.start_line AS start
         FROM edges e JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.kind = 'calls' AND e.dst_name = 'rate' AND e.line = 4 ORDER BY e.pos`,
    )
    .all(BASE_LAYER) as Row[];
}

describe("edge precision judges every edge, in the same file too, by position", () => {
  test("each same-file edge that names the compiler's declaration for its call is right", async () => {
    const program = compilerProgram(repo, commit);
    const got = await withGraph(repo, commit, { strategy: NAME_BASED }, (db) => edgePrecision(db, program.lookup));
    // `rate()` in inner, `rate()` in price, and `inner()`: three calls, each to a function of the file.
    expect(got.wrong).toEqual([]);
    expect({ edges: got.edges, right: got.right }).toEqual({ edges: 3, right: 3 });
  });

  test("a same-file edge to another declaration than the compiler's, for the call at its position, is wrong", async () => {
    const program = compilerProgram(repo, commit);
    const got = await withGraph(repo, commit, { strategy: NAME_BASED }, (db) => {
      const [nested, outer] = rateEdges(db);
      expect([nested?.start, outer?.start]).toEqual([4, 1]);
      // Swap the targets of the two `rate` calls on line 4. Both names are on the line, so only
      // the position tells which call each edge is for.
      const swap = db.prepare("UPDATE edges SET dst_id = ? WHERE rowid = ?");
      swap.run(outer!.dst, nested!.id);
      swap.run(nested!.dst, outer!.id);
      return edgePrecision(db, program.lookup);
    });
    expect({ edges: got.edges, right: got.right }).toEqual({ edges: 3, right: 1 });
    expect(got.wrong).toEqual([expect.stringMatching(/^same\.ts:4 calls `rate` -> same\.ts:1-1;/), expect.stringMatching(/^same\.ts:4 calls `rate` -> same\.ts:4-4;/)]);
  });
});

// Line 2 holds two calls of `max`: the repo's function on line 1, and `Math.max`, outside the repo.
const TWO_MAXES = [
  "export function max(a: number, b: number): number { return a > b ? a : b; }", // 1
  "export function run(): number { return max(Math.max(1, 2), 3); }", // 2
  "",
].join("\n");

describe("a call put outside the repo is checked at its position", () => {
  let maxRepo: string;
  let maxCommit: string;
  beforeAll(() => {
    maxRepo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-external-")));
    writeFileSync(path.join(maxRepo, "max.ts"), TWO_MAXES);
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: maxRepo, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    }
    maxCommit = resolveCommit(maxRepo, "HEAD")!;
  });

  afterAll(() => {
    rmSync(maxRepo, { recursive: true, force: true });
  });

  test("a call into the repo marked external is named, though another call of its name on the line is external", async () => {
    const program = compilerProgram(maxRepo, maxCommit);
    const texts = commitTexts(maxRepo, maxCommit);
    const got = await withGraph(maxRepo, maxCommit, { strategy: NAME_BASED }, (db) => {
      const states = db
        .query("SELECT call_state AS state FROM edges WHERE layer = ? AND dst_name = 'max' AND line = 2 AND call_state IS NOT NULL ORDER BY pos")
        .all(BASE_LAYER) as { state: string }[];
      expect(states.map((r) => r.state)).toEqual(["resolved", "external"]);
      // Mark the call of the repo's `max` external by hand: the graph resolves it.
      db.run("UPDATE edges SET call_state = 'external' WHERE layer = ? AND dst_name = 'max' AND line = 2 AND call_state = 'resolved'", [BASE_LAYER]);
      return checkLayer(db, program, texts).calls;
    });
    expect(got.externalWrong).toEqual(["max.ts:2 `max`"]);
  });
});
