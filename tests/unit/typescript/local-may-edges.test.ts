// The shared value reading of the may edge rules, the local rule, and two answers of the tool, in
// type-based resolution for TypeScript, TSX and JavaScript (README.md beside the TypeScript rules,
// "May edges" and "Where a call goes"; CODE_GRAPH.md, "Edges on proof"):
// - the value reading looks through wrappers, takes each side of `??`, `||` and a conditional, reads a
//   `const` through its initializer and a call with one proven target of the repo through its
//   `return` expressions, for the parameter rule and the member rule alike;
// - a call of a local bound once stays unresolved and gets a may edge to each candidate of its value;
// - an immediately invoked function expression written in a named symbol is resolved with no edge
//   when the function has no node of its own; one the graph names goes to that node by a must edge;
// - a call of the result of an outside call stays unresolved, as an outside function may hand back a
//   function of the repo.
// Each expectation is read off those rules, on a small made-up repo with a made-up installed package;
// a line marked `// site:<name>` is the call a test names.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../../src/build.ts";
import { openGraphDb } from "../../../src/database/db.ts";
import { callCounts, lookupSymbol, type SymbolCard } from "../../../src/lookups.ts";
import { checkLayer, commitTexts, compilerProgram } from "../../benchmark/typescript_edges.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { git } from "../../lib/git.ts";
import { commitFiles, RECORD_IGNORE, writeFiles } from "../../lib/project.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const lines = (...l: string[]) => [...l, ""].join("\n");

// An installed package, which git does not hold: its declarations are outside the repo.
const INSTALLED = {
  "node_modules/table-kit/package.json": JSON.stringify({ name: "table-kit", version: "1.0.0", types: "index.d.ts" }),
  "node_modules/table-kit/index.d.ts": lines(
    "export interface Case {",
    "  (label: string, fn: () => void): void;",
    "  each(rows: readonly unknown[]): Case;",
    "  skipIf(cond: boolean): Case;",
    "}",
    "export declare const check: Case;",
    "export declare function hand<T>(f: T): T;",
    "export declare function outsideMaker(): () => void;",
  ),
};

const FILES: Record<string, string> = {
  "src/targets.ts": lines(
    "export function alpha(): void {}",
    "export function beta(): void {}",
    "export function gamma(): void {}",
    "export function delta(): void {}",
    "export function print(s: string): void {}",
    "export function pick(): () => void {",
    "  return alpha;",
    "}",
    "export function identity<T>(f: T): T {",
    "  return f;",
    "}",
    "export function reader(prefix: string) {",
    "  return (x: string) => prefix + x;",
    "}",
    "export const maker = (n: number) => () => n;",
    "export async function later(): Promise<() => void> {",
    "  return alpha;",
    "}",
    "export function* many(): Generator<() => void> {",
    "  yield alpha;",
    "}",
    "export const held = beta;",
  ),
  // Each shape of the value reading, through the parameter rule.
  "src/param.ts": lines(
    'import { alpha, beta, delta, gamma, held, identity, pick, reader } from "./targets";',
    'import { outsideMaker } from "table-kit";',
    "export function wrapped(cb: () => void) {",
    "  cb(); // site:wrapped",
    "}",
    "export function useWrapped() {",
    "  wrapped(alpha as () => void);",
    "  wrapped(beta!);",
    "  wrapped(<() => void>gamma);",
    "  wrapped((delta satisfies () => void));",
    "}",
    "export function either(cb: () => void) {",
    "  cb(); // site:either",
    "}",
    "export function useEither(o: { f?: () => void }, c: boolean) {",
    "  either(o.f ?? alpha);",
    "  either(c ? beta : o.f!);",
    "  either(undefined || gamma);",
    "}",
    "export function constant(cb: () => void) {",
    "  cb(); // site:constant",
    "}",
    "export function useConstant() {",
    "  const h = alpha;",
    "  constant(h);",
    "  constant(held);",
    "}",
    "export function result(cb: (...a: never[]) => unknown) {",
    "  cb(); // site:result",
    "}",
    "export function useResult() {",
    "  result(pick());",
    "  result(identity(gamma));",
    '  result(reader("p"));',
    "}",
    "export function unproven(cb: () => void) {",
    "  cb(); // site:unproven",
    "}",
    "export function useUnproven(o: { f: () => void }) {",
    "  unproven(outsideMaker());",
    "  unproven(o.f ?? o.f);",
    "  let v = alpha;",
    "  v = beta;",
    "  unproven(v);",
    "}",
  ),
  // Each shape of the value reading, through the member rule.
  "src/member.ts": lines(
    'import { alpha, beta, delta, gamma, identity, pick } from "./targets";',
    "export interface Slots {",
    "  wrapped: () => void;",
    "  either: () => void;",
    "  constant: () => void;",
    "  result: () => void;",
    "}",
    "export function fill(c: boolean, o: { f?: () => void }): Slots {",
    "  const local = gamma;",
    "  return { wrapped: alpha!, either: c ? beta : o.f!, constant: local, result: c ? pick() : identity(delta) };",
    "}",
    "export function useSlots(s: Slots) {",
    "  s.wrapped(); // site:wrapped",
    "  s.either(); // site:either",
    "  s.constant(); // site:constant",
    "  s.result(); // site:result",
    "}",
  ),
  // The local rule: what gives candidates.
  "src/locals.ts": lines(
    'import { alpha, beta, later, maker, many, pick, print, reader } from "./targets";',
    "export function textual(opts: { prefix: string }) {",
    "  const textOf = reader(opts.prefix);",
    '  return textOf("x"); // site:textOf',
    "}",
    "export function logging(opts: { log?: (s: string) => void }) {",
    "  const log = opts.log ?? print;",
    '  log("x"); // site:log',
    "}",
    "export function counted() {",
    "  const next = maker(1);",
    "  return next(); // site:maker",
    "}",
    "export function assignedOnce(c: boolean) {",
    "  let f: () => void;",
    "  f = c ? alpha : beta;",
    "  f(); // site:assignedOnce",
    "}",
    "export function varOnce() {",
    "  var g;",
    "  g = pick();",
    "  g(); // site:varOnce",
    "}",
    "export function viaParam(cb: () => void) {",
    "  const k = cb;",
    "  k(); // site:viaParam",
    "}",
    "export function useViaParam() {",
    "  viaParam(beta);",
    "}",
    "export function cyclic() {",
    "  const a: () => void = loop();",
    "  a(); // site:cycle",
    "  function loop(): () => void {",
    "    return a;",
    "  }",
    "}",
    // What gives none.
    "export function twice(c: boolean) {",
    "  let f = alpha;",
    "  if (c) f = beta;",
    "  f(); // site:twice",
    "}",
    "export function assignedTwice() {",
    "  let f: () => void;",
    "  f = alpha;",
    "  f = beta;",
    "  f(); // site:assignedTwice",
    "}",
    "export function unprovenValue(o: { run: () => void }) {",
    "  const f = o.run;",
    "  f(); // site:unprovenValue",
    "}",
    "export function asyncValue() {",
    "  const f = later() as unknown as () => void;",
    "  f(); // site:asyncValue",
    "}",
    "export function generatorValue() {",
    "  const f = many() as unknown as () => void;",
    "  f(); // site:generatorValue",
    "}",
    "export function nested() {",
    "  let f: (() => void) | undefined;",
    "  const set = () => {",
    "    f = alpha;",
    "  };",
    "  set();",
    "  f!(); // site:nested",
    "}",
    "export function compound() {",
    "  let f: (() => void) | undefined;",
    "  f ??= alpha;",
    "  f(); // site:compound",
    "}",
    "export function arrayDestructured() {",
    "  const [f] = [alpha];",
    "  f(); // site:arrayDestructured",
    "}",
    "export function letInitialized() {",
    "  let f = alpha;",
    "  f(); // site:letInitialized",
    "}",
    "export function looped(fns: Array<() => void>) {",
    "  for (const f of fns) f(); // site:looped",
    "}",
  ),
  // An immediately invoked function expression.
  "src/iife.ts": lines(
    'import { alpha, beta } from "./targets";',
    "export function setup() {",
    "  (() => { // site:arrowIife",
    "    alpha();",
    "  })();",
    "  (function () { // site:functionIife",
    "    beta();",
    "  })();",
    "  ((() => 1) as () => number)(); // site:wrappedIife",
    "  (function* () {})(); // site:generatorIife",
    "}",
    "export class Box {",
    "  value = (() => 2)(); // site:fieldIife",
    "}",
    "export const top = (() => 3)(); // site:moduleIife",
  ),
  // A function expression the graph names, called on the spot.
  "src/named.ts": lines(
    'import { alpha } from "./targets";',
    "export function namedExpr() {",
    "  return (function inner() { // site:namedIife",
    "    return alpha();",
    "  })();",
    "}",
    "export function factorial() {",
    "  return (function fact(n: number): number { // site:recursiveIife",
    "    return n <= 1 ? 1 : n * fact(n - 1); // site:recursiveCall",
    "  })(3);",
    "}",
    "export function wrappedNamed() {",
    "  return ((function held() { // site:wrappedNamedIife",
    "    return 1;",
    "  }) as () => number)();",
    "}",
    "export function namedGenerator() {",
    "  (function* gen() {})(); // site:namedGeneratorIife",
    "}",
  ),
  // The same in a JavaScript file.
  "src/named.js": lines(
    "export function jsNamed() {",
    "  return (function x() { // site:jsNamedIife",
    "    return 1;",
    "  })();",
    "}",
    "export function jsRecursive() {",
    "  return (function count(n) { // site:jsRecursiveIife",
    "    return n === 0 ? 0 : count(n - 1); // site:jsRecursiveCall",
    "  })(2);",
    "}",
    "export function jsUnnamed() {",
    "  return (function () { // site:jsUnnamedIife",
    "    return 1;",
    "  })();",
    "}",
  ),
  // A call of the result of an outside call.
  "src/each.ts": lines(
    'import { check, hand } from "table-kit";',
    "export function repoFn(): void {}",
    "export function suite(cond: boolean) {",
    '  check.each([1, 2])("a", () => {}); // site:each',
    '  check.skipIf(cond)("b", () => {}); // site:skipIf',
    "  hand(repoFn)(); // site:hand",
    "}",
  ),
  // A JavaScript file reads the same way.
  "src/plain.js": lines(
    'import { pick } from "./targets";',
    "export function schedule() {",
    "  const task = pick();",
    "  task(); // site:schedule",
    "}",
  ),
};

type MayRow = { path: string; line: number; dst: string; candidates: number; rule: string };
type CallRow = { src: string; dst_id: number | null; call_state: string; resolution: string };

/** The line of the call a marker comment is on. */
function siteLine(file: string, marker: string): number {
  const at = FILES[file]!.split("\n").findIndex((l) => l.endsWith(`// site:${marker}`));
  if (at === -1) throw new Error(`no line marked // site:${marker} in ${file}`);
  return at + 1;
}

let project: string;
let sha: string;
let db: Database;
let rows: MayRow[];

beforeAll(async () => {
  // Type-based resolution loads the TypeScript compiler from code-graph's tools folder; the setup installs code-graph's pinned copy.
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-ts-local-may-")));
  git(project, "init", "-q", "-b", "main");
  writeFiles(project, INSTALLED);
  sha = commitFiles(project, { ".gitignore": `${RECORD_IGNORE}node_modules/\n`, ...FILES });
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

/** A rule's may edges of the call a marker names, as `target (candidates)`. */
function at(file: string, marker: string, rule: string): string[] {
  const line = siteLine(file, marker);
  return rows.filter((r) => r.path === file && r.line === line && r.rule === rule).map((r) => `${r.dst} (${r.candidates})`);
}

/** Every may edge on a marked line, whatever its rule. */
function anyAt(file: string, marker: string): string[] {
  const line = siteLine(file, marker);
  return rows.filter((r) => r.path === file && r.line === line).map((r) => `${r.dst} ${r.rule}`);
}

/** The call rows on a marked line that carry a state, the first a call is written with: caller, target, state and resolution. */
function callAt(file: string, marker: string): CallRow[] {
  return db
    .query(
      `SELECT s.qualified_name AS src, e.dst_id, e.call_state, e.resolution FROM edges e JOIN symbols s ON s.id = e.src_id
        WHERE e.layer = 'b' AND s.path = ? AND e.line = ? AND e.call_state IS NOT NULL ORDER BY e.pos`,
    )
    .all(file, siteLine(file, marker)) as CallRow[];
}

const UNRESOLVED = (src: string): CallRow[] => [{ src, dst_id: null, call_state: "unresolved", resolution: "unresolved" }];

describe("type-based resolution, TypeScript: the value reading, through the parameter rule", () => {
  test("wrappers pass a value on unchanged: parentheses, as, !, a type assertion and satisfies", () => {
    expect(at("src/param.ts", "wrapped", "parameter")).toEqual(["alpha (4)", "beta (4)", "delta (4)", "gamma (4)"]);
  });

  test("?? , || and a conditional give what each side gives, and a side that gives nothing cancels no other", () => {
    expect(at("src/param.ts", "either", "parameter")).toEqual(["alpha (3)", "beta (3)", "gamma (3)"]);
  });

  test("a const, local or module-level, is read through its initializer", () => {
    expect(at("src/param.ts", "constant", "parameter")).toEqual(["alpha (2)", "beta (2)"]);
  });

  test("a call with one proven target is read through its returns: a name, a parameter bound to the call's argument, a returned arrow's named symbol", () => {
    expect(at("src/param.ts", "result", "parameter")).toEqual(["alpha (3)", "gamma (3)", "reader (3)"]);
  });

  test("an outside call, a member of no proven value on each side, and a let give nothing", () => {
    expect(at("src/param.ts", "unproven", "parameter")).toEqual([]);
  });
});

describe("type-based resolution, TypeScript: the value reading, through the member rule", () => {
  test("a store through a wrapper", () => {
    expect(at("src/member.ts", "wrapped", "member")).toEqual(["alpha (1)"]);
  });

  test("a store of a conditional whose other side gives nothing", () => {
    expect(at("src/member.ts", "either", "member")).toEqual(["beta (1)"]);
  });

  test("a store of a local const", () => {
    expect(at("src/member.ts", "constant", "member")).toEqual(["gamma (1)"]);
  });

  test("a store of a call's result, through the returns of its proven target", () => {
    expect(at("src/member.ts", "result", "member")).toEqual(["alpha (2)", "delta (2)"]);
  });
});

describe("type-based resolution, TypeScript: may edges for a call of a local bound once", () => {
  test("a local bound to a factory's result gets the named symbol that holds the function it returns, and stays unresolved", () => {
    expect(at("src/locals.ts", "textOf", "local")).toEqual(["reader (1)"]);
    expect(callAt("src/locals.ts", "textOf")).toEqual(UNRESOLVED("textual"));
    const card = lookupSymbol(db, "b", "textual", "src/locals.ts").cards[0]!;
    expect(card.mayCallees.map((r) => [r.qualifiedName, r.rule, r.label])).toEqual([["reader", "local", "may, 1 of 1"]]);
  });

  test("a returned arrow of an arrow factory is followed to the factory's named symbol", () => {
    expect(at("src/locals.ts", "maker", "local")).toEqual(["maker (1)"]);
  });

  test("a local bound to a ?? gets the side the reading proves", () => {
    expect(at("src/locals.ts", "log", "local")).toEqual(["print (1)"]);
  });

  test("a let or var declared without a value and assigned once in its function is read through that assignment", () => {
    expect(at("src/locals.ts", "assignedOnce", "local")).toEqual(["alpha (2)", "beta (2)"]);
    expect(at("src/locals.ts", "varOnce", "local")).toEqual(["alpha (1)"]);
  });

  test("a local bound to a parameter is followed to the function's callers", () => {
    expect(at("src/locals.ts", "viaParam", "local")).toEqual(["beta (1)"]);
  });

  test("a cycle through a const and a call's returns ends with no candidate", () => {
    expect(anyAt("src/locals.ts", "cycle")).toEqual([]);
    expect(callAt("src/locals.ts", "cycle")).toEqual(UNRESOLVED("cyclic"));
  });

  test("a JavaScript file reads the same way", () => {
    expect(at("src/plain.js", "schedule", "local")).toEqual(["alpha (1)"]);
    expect(callAt("src/plain.js", "schedule")).toEqual(UNRESOLVED("schedule"));
  });

  const none: [string, string][] = [
    ["twice", "twice"],
    ["assignedTwice", "assignedTwice"],
    ["unprovenValue", "unprovenValue"],
    ["asyncValue", "asyncValue"],
    ["generatorValue", "generatorValue"],
    ["nested", "nested"],
    ["compound", "compound"],
    ["arrayDestructured", "arrayDestructured"],
    ["letInitialized", "letInitialized"],
    ["looped", "looped"],
  ];
  for (const [marker, src] of none) {
    test(`${marker}: the call stays unresolved with no may edge`, () => {
      expect(anyAt("src/locals.ts", marker)).toEqual([]);
      expect(callAt("src/locals.ts", marker)).toEqual(UNRESOLVED(src));
    });
  }
});

describe("type-based resolution, TypeScript: an immediately invoked function expression", () => {
  const OWN = (src: string): CallRow[] => [{ src, dst_id: null, call_state: "resolved", resolution: "exact" }];

  test("written in a named symbol, through parentheses or a wrapper, it is resolved with no target", () => {
    expect(callAt("src/iife.ts", "arrowIife")).toEqual(OWN("setup"));
    expect(callAt("src/iife.ts", "functionIife")).toEqual(OWN("setup"));
    expect(callAt("src/iife.ts", "wrappedIife")).toEqual(OWN("setup"));
    expect(callAt("src/iife.ts", "fieldIife")).toEqual(OWN("Box"));
  });

  test("no edge goes from the symbol to itself, and the calls in its body keep their edges", () => {
    const self = db.query("SELECT COUNT(*) AS n FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = 'b' AND e.src_id = e.dst_id AND s.path = 'src/iife.ts'").get() as { n: number };
    expect(self.n).toBe(0);
    const inner = db.query("SELECT d.qualified_name AS dst FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = 'b' AND e.kind = 'calls' AND s.path = 'src/iife.ts' AND d.path = 'src/targets.ts' ORDER BY d.qualified_name").all();
    expect(inner).toEqual([{ dst: "alpha" }, { dst: "beta" }]);
  });

  test("a generator's, and one written outside every named symbol, keep today's answer", () => {
    expect(callAt("src/iife.ts", "generatorIife")).toEqual(UNRESOLVED("setup"));
    const top = callAt("src/iife.ts", "moduleIife");
    expect(top.map((r) => [r.dst_id, r.call_state])).toEqual([[null, "unresolved"]]);
  });
});

describe("type-based resolution, TypeScript and JavaScript: a function expression the graph names, called on the spot", () => {
  /** The call rows on a marked line that carry a state: caller, the qualified name of the node it resolves to, state and resolution. */
  const linkedAt = (file: string, marker: string) =>
    db
      .query(
        `SELECT s.qualified_name AS src, d.qualified_name AS dst, e.call_state, e.resolution FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'b' AND s.path = ? AND e.line = ? AND e.call_state IS NOT NULL ORDER BY e.pos`,
      )
      .all(file, siteLine(file, marker));
  /** The qualified name of the node a file declares for a function, by its name. */
  const nodeNamed = (file: string, name: string): string => {
    const found = db.query("SELECT qualified_name AS q FROM symbols WHERE layer = 'b' AND path = ? AND name = ?").all(file, name) as { q: string }[];
    if (found.length !== 1) throw new Error(`${found.length} nodes named ${name} in ${file}`);
    return found[0]!.q;
  };
  const TO = (src: string, dst: string) => [{ src, dst, call_state: "resolved", resolution: "exact" }];

  test("a named function expression called on the spot has a must edge to its node, never an own answer", () => {
    expect(linkedAt("src/named.ts", "namedIife")).toEqual(TO("namedExpr", nodeNamed("src/named.ts", "inner")));
  });

  test("through a wrapper that passes the function on unchanged, the call still goes to its node", () => {
    expect(linkedAt("src/named.ts", "wrappedNamedIife")).toEqual(TO("wrappedNamed", nodeNamed("src/named.ts", "held")));
  });

  test("a self-recursive named expression: the call on the spot and the call by its name inside its body both go to its node", () => {
    const fact = nodeNamed("src/named.ts", "fact");
    expect(linkedAt("src/named.ts", "recursiveIife")).toEqual(TO("factorial", fact));
    expect(linkedAt("src/named.ts", "recursiveCall")).toEqual(TO(fact, fact));
  });

  test("the node's only caller is the symbol that calls it on the spot", () => {
    const inner = lookupSymbol(db, "b", "inner", "src/named.ts").cards[0]!;
    expect(inner.callers.map((c) => c.qualifiedName)).toEqual(["namedExpr"]);
  });

  test("a named generator expression, which no rule proves, stays unresolved", () => {
    expect(callAt("src/named.ts", "namedGeneratorIife")).toEqual(UNRESOLVED("namedGenerator"));
  });

  test("a JavaScript file: a named expression and a self-recursive one go to their nodes, an unnamed one is still own", () => {
    expect(linkedAt("src/named.js", "jsNamedIife")).toEqual(TO("jsNamed", nodeNamed("src/named.js", "x")));
    const count = nodeNamed("src/named.js", "count");
    expect(linkedAt("src/named.js", "jsRecursiveIife")).toEqual(TO("jsRecursive", count));
    expect(linkedAt("src/named.js", "jsRecursiveCall")).toEqual(TO(count, count));
    expect(callAt("src/named.js", "jsUnnamedIife")).toEqual([{ src: "jsUnnamed", dst_id: null, call_state: "resolved", resolution: "exact" }]);
  });
});

describe("type-based resolution, TypeScript: a call of the result of an outside call", () => {
  test("the inner call is external and the outer call stays unresolved: an outside function may hand back a function of the repo", () => {
    for (const marker of ["each", "skipIf", "hand"]) {
      // Both calls start at one place: the inner call is external, the call of its result unresolved.
      const calls = db
        .query("SELECT e.dst_name AS name, e.call_state AS state FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = 'b' AND s.path = 'src/each.ts' AND e.line = ? AND e.call_state IS NOT NULL ORDER BY length(e.dst_name)")
        .all(siteLine("src/each.ts", marker)) as { name: string; state: string }[];
      expect(calls.map((c) => c.state)).toEqual(["external", "unresolved"]);
    }
  });

  test("the judge finds no edge wrong and every call counted once", () => {
    const texts = commitTexts(project, sha);
    const { edges, calls } = checkLayer(db, compilerProgram(project, sha, texts), texts, "b");
    expect(edges.wrong).toEqual([]);
    expect(calls.differ).toEqual([]);
    expect(calls.externalWrong).toEqual([]);
    expect(calls.classified).toBe(calls.compiler);
  });
});

describe("type-based resolution, TypeScript: the may edges change no must edge", () => {
  test("every call with a local may edge is one unresolved call with no must edge", () => {
    const sites = db.query("SELECT DISTINCT src_id, pos FROM may_edges WHERE layer = 'b' AND rule = 'local'").all() as { src_id: number; pos: number }[];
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
