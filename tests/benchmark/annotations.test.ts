// Who owns a call written in a Python annotation (trustmybot/tmb#141): a def's parameter
// annotations and its return annotation are evaluated where the def is written, so a call in one
// belongs to the code around the def (the file for a top-level def, the class for a method, the
// outer function for a nested def), never to the annotated function. `from __future__ import
// annotations` defers when an annotation runs, not where it is written, so the owner stays. The
// graph and Python's own parser must each follow the rule and agree. Every expectation is written
// from the rule, by hand.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { resolveCommit } from "../../src/git-source.ts";
import { graphCallCounts, withGraph } from "./graph.ts";
import { pythonGroundTruth, groundTruthCounts } from "./python.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const BODY = [
  "def make():", // 1
  "    return 1", // 2
  "", // 3
  "def top(", // 4
  "    x: make(),", // 5: a parameter annotation of a top-level def, so the file's
  ") -> make():", // 6: its return annotation, so the file's
  "    return make()", // 7: in the body, so top's
  "", // 8
  "class Shelf:", // 9
  "    def put(", // 10
  "        self,", // 11
  "        item: make(),", // 12: a method's parameter annotation, so the class's
  "    ) -> make():", // 13: its return annotation, so the class's
  "        return make()", // 14: in the body, so the method's
  "", // 15
  "def outer():", // 16
  "    def inner(z: make()) -> make():", // 17: both outer's
  "        return make()", // 18: inner's
  "    return inner", // 19
  "",
];
const PY = BODY.join("\n");
// The same file with the future import on a line of its own before it: each line moves down by one.
const FUTURE = ["from __future__ import annotations", ...BODY].join("\n");

let repo = "";
let sha = "";
beforeAll(() => {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-annotations-")));
  writeFileSync(path.join(repo, "ann.py"), PY);
  writeFileSync(path.join(repo, "future.py"), FUTURE);
  for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "fixture"]]) {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  }
  sha = resolveCommit(repo, "HEAD")!;
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

type Owned = { kind: string; name: string; callee: string; line: number };
const owners = (db: Database, file: string): Owned[] =>
  db
    .query(
      `SELECT s.kind AS kind, s.qualified_name AS name, e.dst_name AS callee, e.line AS line
         FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.call_state IS NOT NULL AND s.path = ? ORDER BY e.line, s.qualified_name`,
    )
    .all(file) as Owned[];

// Each call of `make` by the line it is on and who owns it, for a file whose lines start `shift`
// lines down from BODY's.
const expectedOwners = (file: string, shift: number): Owned[] =>
  [
    { kind: "file", name: file, line: 5 },
    { kind: "file", name: file, line: 6 },
    { kind: "function", name: "top", line: 7 },
    { kind: "type", name: "Shelf", line: 12 },
    { kind: "type", name: "Shelf", line: 13 },
    { kind: "method", name: "Shelf.put", line: 14 },
    { kind: "function", name: "outer", line: 17 },
    { kind: "function", name: "outer", line: 17 },
    { kind: "function", name: "inner", line: 18 },
  ].map((o) => ({ ...o, callee: "make", line: o.line + shift }));

// The calls by owner as both sides count them: `file:start-end` for a function, `file:` for the
// file and a class body.
const expectedCounts = (file: string, shift: number): Record<string, number> => {
  const at = (start: number, end: number) => `${file}:${start + shift}-${end + shift}`;
  return { [`${file}:`]: 4, [at(4, 7)]: 1, [at(10, 14)]: 1, [at(16, 19)]: 2, [at(17, 18)]: 1 };
};

const fixtures: [string, string, number][] = [
  ["ann.py", "as written", 0],
  ["future.py", "with `from __future__ import annotations`", 1],
];

describe("Python: a call in an annotation belongs to the code around the annotated def", () => {
  test.each(fixtures)("the graph: %s (%s) gives each annotation's call to the file, the class or the outer function", async (file, _how, shift) => {
    const got = await withGraph(repo, sha, {}, (db) => owners(db, file));
    const name = (o: Owned) => (o.kind === "file" ? file : o.name);
    expect(got.map((o) => ({ ...o, name: name(o) }))).toEqual(expectedOwners(file, shift));
  });

  const hasPython = spawnSync("python3", ["-I", "-c", "pass"]).status === 0;
  if (!hasPython) {
    console.warn("skipped: Python's ground truth: no python3 on PATH");
    test.skip("Python's ground truth (skipped: no python3 on PATH)", () => {});
    return;
  }

  test.each(fixtures)("Python's own parser and the graph agree on each call's owner: %s (%s)", async (file, _how, shift) => {
    const text = file === "ann.py" ? PY : FUTURE;
    const { calls } = groundTruthCounts(pythonGroundTruth(new Map([[file, text]])));
    expect(Object.fromEntries(calls)).toEqual(expectedCounts(file, shift));
    const graph = await withGraph(repo, sha, {}, (db) => graphCallCounts(db, new Set([file])).byFunction);
    expect(Object.fromEntries(graph)).toEqual(Object.fromEntries(calls));
  });
});
