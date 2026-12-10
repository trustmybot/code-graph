// The parameter rule of type-based resolution for TypeScript, TSX and JavaScript (README.md beside
// the TypeScript rules, "May edges"; CODE_GRAPH.md, "Edges on proof"): a call of a parameter `p` of
// a named function F stays unresolved and gets a may edge to each function, method or class of the
// repo F's callers pass for `p`, bound by JavaScript's rule. Each expectation is read off that rule,
// on a small made-up repo; a line marked `// site:<name>` is the call a test names.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../../src/build.ts";
import { openGraphDb } from "../../../src/database/db.ts";
import { callCounts, lookupSymbol, type SymbolCard } from "../../../src/lookups.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { git } from "../../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../../lib/project.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const lines = (...l: string[]) => [...l, ""].join("\n");

const FILES: Record<string, string> = {
  "src/targets.ts": lines(
    "export function alpha(): void {}",
    "export function beta(): void {}",
    "export function gamma(): void {}",
    "export class Job {",
    "  constructor() {}",
    "}",
    "export class Runner {",
    "  go(): void {}",
    "}",
    "export const holder = alpha;",
  ),
  // The design doc's example, a method, a constructor, a default, and a class and a method passed.
  "src/calls.ts": lines(
    'import { alpha, beta, gamma, Job, Runner } from "./targets";',
    "export function run(callback: () => void) {",
    "  return callback(); // site:run",
    "}",
    "export function useRun() {",
    "  run(alpha);",
    "  run(beta);",
    "}",
    "export class Service {",
    "  call(this: Service, fn: () => void) {",
    "    fn(); // site:Service.call",
    "  }",
    "}",
    "export class Task {",
    "  constructor(label: string, step: () => void) {",
    "    step(); // site:Task.constructor",
    "  }",
    "}",
    "export function useService(s: Service) {",
    "  s.call(gamma);",
    '  new Task("t", beta);',
    "}",
    "export function make(kind: new () => object) {",
    "  return new kind(); // site:make",
    "}",
    "export function useMake(r: Runner) {",
    "  make(Job);",
    "  pass(r.go);",
    "}",
    "export function pass(fn: () => void) {",
    "  fn(); // site:pass",
    "}",
    "export function withDefault(cb: () => void = gamma) {",
    "  cb(); // site:withDefault",
    "}",
    "export function rebound(value: () => unknown) {",
    "  value = value() as () => unknown; // site:rebound",
    "}",
    "export function useRebound() {",
    "  rebound(alpha);",
    "}",
  ),
  // A spread, a rest parameter, an arrow function argument and what is passed on.
  "src/shapes.ts": lines(
    'import { alpha, beta, gamma } from "./targets";',
    "export function pair(first: () => void, second: () => void) {",
    "  first(); // site:pair.first",
    "  second(); // site:pair.second",
    "}",
    "export function usePair(list: Array<() => void>) {",
    "  pair(alpha, ...list);",
    "  pair(...list);",
    "}",
    "export function all(...fns: any) {",
    "  fns(); // site:all",
    "}",
    "export function useAll() {",
    "  all(alpha, beta);",
    "}",
    "export function invoke(fn: (g: () => void) => void, arg: () => void) {",
    "  fn(arg); // site:invoke",
    "}",
    "export function wrapper(g: () => void) {",
    "  invoke((h) => h(), alpha);",
    "  g(); // site:wrapper",
    "}",
    "export function useWrapper() {",
    "  wrapper(beta);",
    "}",
    "export function apply(cb: () => void) {",
    "  relay(cb);",
    "}",
    "export function relay(fn: () => void) {",
    "  fn(); // site:relay",
    "}",
    "export function useApply() {",
    "  apply(gamma);",
    "}",
    "export function each(fn: () => void) {",
    "  fn(); // site:each",
    "}",
    "export function drive(cb: (f: () => void) => void, fn: () => void) {",
    "  cb(fn); // site:drive",
    "}",
    "export function useDrive() {",
    "  drive(each, alpha);",
    "}",
  ),
  // A parameter passed on four times reaches its caller; five times does not.
  "src/chains.ts": lines(
    'import { alpha, beta } from "./targets";',
    "export function d0(f: () => void) {",
    "  f(); // site:d0",
    "}",
    "export function d1(f: () => void) {",
    "  d0(f);",
    "}",
    "export function d2(f: () => void) {",
    "  d1(f);",
    "}",
    "export function d3(f: () => void) {",
    "  d2(f);",
    "}",
    "export function d4(f: () => void) {",
    "  d3(f);",
    "}",
    "export function e0(f: () => void) {",
    "  f(); // site:e0",
    "}",
    "export function e1(f: () => void) {",
    "  e0(f);",
    "}",
    "export function e2(f: () => void) {",
    "  e1(f);",
    "}",
    "export function e3(f: () => void) {",
    "  e2(f);",
    "}",
    "export function e4(f: () => void) {",
    "  e3(f);",
    "}",
    "export function e5(f: () => void) {",
    "  e4(f);",
    "}",
    "export function ping(f: () => void, n: number): void {",
    "  f(); // site:ping",
    "  if (n > 0) pong(f, n - 1);",
    "}",
    "export function pong(f: () => void, n: number): void {",
    "  ping(f, n);",
    "}",
    "export function useChains() {",
    "  d4(alpha);",
    "  d1(beta);",
    "  e5(alpha);",
    "  ping(beta, 2);",
    "}",
  ),
  // The cases that give no candidate.
  "src/none.ts": lines(
    'import { alpha, beta, holder } from "./targets";',
    "export function reassigned(cb: () => void) {",
    "  cb = beta;",
    "  cb(); // site:reassigned",
    "}",
    "export function looped(cb: () => void) {",
    "  for (let i = 0; i < 2; i++) {",
    "    cb(); // site:looped",
    "    cb = beta;",
    "  }",
    "}",
    "export function captured(cb: () => void) {",
    "  const swap = () => {",
    "    cb = beta;",
    "  };",
    "  swap();",
    "  cb(); // site:captured",
    "}",
    "export function later(cb: () => void) {",
    "  setTimeout(() => cb(), 1); // site:later",
    "  cb = beta;",
    "}",
    "export function destructured({ go }: { go: () => void }) {",
    "  go(); // site:destructured",
    "}",
    "export function viaArguments(cb: () => void) {",
    "  (arguments[0] as () => void)(); // site:arguments",
    "  cb(); // site:viaArguments",
    "}",
    "export default (cb: () => void = alpha) => cb(); // site:anonymous",
    "declare const unknownFn: () => void;",
    "export function unread(cb: () => void) {",
    "  cb(); // site:unread",
    "}",
    "export function pick(): () => void {",
    "  return alpha;",
    "}",
    "export function useNone(o: { dyn: () => void }, c: boolean) {",
    "  const local = alpha;",
    "  reassigned(alpha);",
    "  looped(alpha);",
    "  captured(alpha);",
    "  later(alpha);",
    "  destructured({ go: alpha });",
    "  viaArguments(alpha);",
    "  unread(pick());",
    "  unread(local);",
    "  unread(o.dyn);",
    "  unread(holder);",
    "  unread(unknownFn);",
    "  unread(c ? alpha : beta);",
    "}",
    "export function opaque(cb: () => void) {",
    "  cb(); // site:opaque",
    "}",
    "export function useOpaque(o: { dyn: () => void }) {",
    "  opaque(o.dyn);",
    "  opaque(unknownFn);",
    "}",
    "export function bound(cb: () => void) {",
    "  cb(); // site:bound",
    "}",
    "export function useBound() {",
    "  bound.call(null, alpha);",
    "  bound.apply(null, [alpha]);",
    "  bound.bind(null, alpha)();",
    "}",
  ),
  // A JavaScript file reads the same way.
  "src/plain.js": lines(
    'import { alpha } from "./targets";',
    "export function schedule(task) {",
    "  task(); // site:schedule",
    "}",
    "export function useSchedule() {",
    "  schedule(alpha);",
    "}",
  ),
};

type MayRow = { path: string; line: number; dst: string; candidates: number; rule: string };

/** The line of the call a marker comment is on. */
function siteLine(file: string, marker: string): number {
  const at = FILES[file]!.split("\n").findIndex((l) => l.endsWith(`// site:${marker}`));
  if (at === -1) throw new Error(`no line marked // site:${marker} in ${file}`);
  return at + 1;
}

let project: string;
let db: Database;
let rows: MayRow[];

beforeAll(async () => {
  // Type-based resolution loads the TypeScript compiler from code-graph's tools folder; the setup installs code-graph's pinned copy.
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-ts-parameter-may-")));
  git(project, "init", "-q", "-b", "main");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...FILES });
  db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  rows = db
    .query(
      `SELECT s.path, m.line, d.qualified_name AS dst, m.candidates, m.rule
       FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id
       WHERE m.layer = 'b' ORDER BY s.path, m.line, d.qualified_name`,
    )
    .all() as MayRow[];
});

afterAll(() => {
  db.close();
  rmSync(project, { recursive: true, force: true });
});

/** The parameter rule's may edges of the call a marker names, as `target (candidates)`. */
function at(file: string, marker: string): string[] {
  const line = siteLine(file, marker);
  return rows.filter((r) => r.path === file && r.line === line && r.rule === "parameter").map((r) => `${r.dst} (${r.candidates})`);
}

/** The call rows on a marked line: target and state. */
function callAt(file: string, marker: string): { dst_id: number | null; call_state: string }[] {
  return db
    .query("SELECT e.dst_id, e.call_state FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = 'b' AND s.path = ? AND e.line = ? AND e.call_state IS NOT NULL")
    .all(file, siteLine(file, marker)) as { dst_id: number | null; call_state: string }[];
}

describe("type-based resolution, TypeScript: may edges to what callers pass for a called parameter", () => {
  test("the design doc's example: run(alpha) and run(beta) give two may edges, each 1 of 2, and the call stays unresolved", () => {
    expect(at("src/calls.ts", "run")).toEqual(["alpha (2)", "beta (2)"]);
    expect(callAt("src/calls.ts", "run")).toEqual([{ dst_id: null, call_state: "unresolved" }]);
    const card = lookupSymbol(db, "b", "run", "src/calls.ts").cards[0]!;
    expect(card.mayCallees.map((r) => [r.qualifiedName, r.rule, r.label])).toEqual([
      ["alpha", "parameter", "may, 1 of 2"],
      ["beta", "parameter", "may, 1 of 2"],
    ]);
  });

  test("a method binds after no receiver and past a this parameter; a construction binds the constructor's parameters", () => {
    expect(at("src/calls.ts", "Service.call")).toEqual(["gamma (1)"]);
    expect(at("src/calls.ts", "Task.constructor")).toEqual(["beta (1)"]);
  });

  test("a class passed is a candidate of the call that constructs it, and a method read through a value of the method", () => {
    expect(at("src/calls.ts", "make")).toEqual(["Job (1)"]);
    expect(at("src/calls.ts", "pass")).toEqual(["Runner.go (1)"]);
  });

  test("a default value is a candidate, and a parameter bound again only by the call's own result keeps its candidates", () => {
    expect(at("src/calls.ts", "withDefault")).toEqual(["gamma (1)"]);
    expect(at("src/calls.ts", "rebound")).toEqual(["alpha (1)"]);
  });

  test("a spread ends what can be bound: arguments before it bind, none at or after it", () => {
    expect(at("src/shapes.ts", "pair.first")).toEqual(["alpha (1)"]);
    expect(at("src/shapes.ts", "pair.second")).toEqual([]);
  });

  test("a rest parameter holds an array of the arguments, never one of them: a call of it gives none", () => {
    expect(at("src/shapes.ts", "all")).toEqual([]);
  });

  test("an arrow function argument gives the named symbol around it, and the call is no caller of that symbol", () => {
    expect(at("src/shapes.ts", "invoke")).toEqual(["wrapper (1)"]);
    // fn(arg) in invoke runs the arrow function, not wrapper: wrapper's g gets only what useWrapper passes.
    expect(at("src/shapes.ts", "wrapper")).toEqual(["beta (1)"]);
  });

  test("a parameter passed on is followed to its function's callers, and a call whose may edge runs F is a caller of F", () => {
    expect(at("src/shapes.ts", "relay")).toEqual(["gamma (1)"]);
    // drive(each, alpha): cb(fn) has a may edge to each and runs it, so fn() in each gets what drive's fn holds.
    expect(at("src/shapes.ts", "drive")).toEqual(["each (1)"]);
    expect(at("src/shapes.ts", "each")).toEqual(["alpha (1)"]);
  });

  test("a parameter passed on is followed four steps at most, and a cycle ends", () => {
    expect(at("src/chains.ts", "d0")).toEqual(["alpha (2)", "beta (2)"]);
    expect(at("src/chains.ts", "e0")).toEqual([]);
    expect(at("src/chains.ts", "ping")).toEqual(["beta (1)"]);
  });

  test("a JavaScript file reads the same way", () => {
    expect(at("src/plain.js", "schedule")).toEqual(["alpha (1)"]);
    expect(callAt("src/plain.js", "schedule")).toEqual([{ dst_id: null, call_state: "unresolved" }]);
  });
});

describe("type-based resolution, TypeScript: what gives no candidate", () => {
  const none = [
    // Bound before the call, in a loop that holds it, in a nested function, or after a call in a nested function.
    "reassigned",
    "looped",
    "captured",
    "later",
    // A destructured parameter, a call of arguments[i], and a function that reads its arguments.
    "destructured",
    "arguments",
    "viaArguments",
    // A function that is no named symbol and is nested in none, its default included.
    "anonymous",
    // Callers passing a member of unknown value and a declared value with no body.
    "opaque",
    // Callers through call, apply and bind.
    "bound",
  ];
  for (const marker of none) {
    test(`${marker}: no may edge`, () => {
      expect(at("src/none.ts", marker)).toEqual([]);
    });
  }

  test("unread: a call's result, a local, a variable holding a function and a conditional are read by the value reading", () => {
    expect(at("src/none.ts", "unread")).toEqual(["alpha (2)", "beta (2)"]);
  });

  test("every call with a parameter may edge is one unresolved call with no must edge", () => {
    const sites = db.query("SELECT DISTINCT src_id, pos FROM may_edges WHERE layer = 'b' AND rule = 'parameter'").all() as { src_id: number; pos: number }[];
    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) {
      const calls = db.query("SELECT dst_id, call_state FROM edges WHERE layer = 'b' AND src_id = ? AND pos = ? AND call_state IS NOT NULL").all(site.src_id, site.pos);
      expect(calls).toEqual([{ dst_id: null, call_state: "unresolved" }]);
    }
  });

  test("the edges, the counts of resolved, external and unresolved calls and the lookups' must answers are the same with and without the may edges", () => {
    const symbols = db.query("SELECT id, name, path FROM symbols WHERE layer = 'b' ORDER BY id").all() as { id: number; name: string; path: string }[];
    const mustOnly = ({ mayCallers: _callers, mayCallees: _callees, more: { mayCallers: _moreCallers, mayCallees: _moreCallees, ...more }, ...card }: SymbolCard) => ({ ...card, more });
    const snapshot = () => ({
      edges: db.query("SELECT src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, strategy FROM edges WHERE layer = 'b' ORDER BY rowid").all(),
      counts: symbols.map((s) => callCounts(db, s.id)),
      cards: symbols.flatMap((s) => lookupSymbol(db, "b", s.name, s.path || undefined).cards).map(mustOnly),
    });
    const withMay = snapshot();
    const saved = db.query("SELECT * FROM may_edges WHERE layer = 'b'").all() as Record<string, unknown>[];
    db.run("DELETE FROM may_edges WHERE layer = 'b'");
    try {
      expect(snapshot()).toEqual(withMay);
    } finally {
      for (const row of saved) {
        const keys = Object.keys(row);
        db.query(`INSERT INTO may_edges (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...(keys.map((k) => row[k]) as never[]));
      }
    }
  });
});
