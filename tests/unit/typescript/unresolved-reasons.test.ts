// Why an unresolved TypeScript call has no target (README.md beside the TypeScript rules, "Why a call
// is unresolved"; CODE_GRAPH.md, "The three states of a call site"), and the may edge candidate a
// call's own caller gets only from a function with no node written in it:
// - each unresolved call states a reason read off the compiler's facts: a value is called
//   (indirect), a member of a value with no type (untyped-receiver), a name with no declaration
//   (no-declaration), several definitions in the repo (ambiguous), a signature declared outside the
//   repo by a type alone (outside-type-only), a value outside code produced (outside-produced); a call
//   the compiler gives no answer for states none;
// - a reason is stored on unresolved rows only, and shown on the symbol card's callee rows;
// - a candidate that is the call's caller only because a function with no node is written in it is
//   dropped, and counts in no "1 of N"; the caller named by a real reference, as recursion through a
//   parameter, stays.
// Each expectation is read off those rules, on a small made-up repo with a made-up installed package;
// a line marked `// site:<name>` is the call a test names.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, type BuildStats } from "../../../src/build.ts";
import { openGraphDb } from "../../../src/database/db.ts";
import { lookupSymbol, type SymbolCard } from "../../../src/lookups.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { git } from "../../lib/git.ts";
import { commitFiles, RECORD_IGNORE, writeFiles } from "../../lib/project.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const lines = (...l: string[]) => [...l, ""].join("\n");

// An installed package, which git does not hold: its declarations are outside the repo.
const INSTALLED = {
  "node_modules/sizes-kit/package.json": JSON.stringify({ name: "sizes-kit", version: "1.0.0", types: "index.d.ts" }),
  "node_modules/sizes-kit/index.d.ts": lines("export declare function scaler(by: number): (n: number) => number;", "export declare function sizes(): ((n: number) => number)[];"),
};

const FILES: Record<string, string> = {
  "src/reasons.ts": lines(
    'import { scaler, sizes } from "sizes-kit";',
    "export function viaParameter(cb: () => void) {",
    "  cb(); // site:indirect",
    "}",
    "export function viaAny(x: any) {",
    "  x.grow(); // site:untyped",
    "}",
    "export function viaNothing() {",
    "  // @ts-ignore",
    "  missing(); // site:undeclared",
    "}",
    "var twice = () => 1;",
    "var twice = () => 2;",
    "export function viaTwice() {",
    "  twice(); // site:ambiguous",
    "}",
    "export function viaOutsideType() {",
    "  return sizes()[0]!(3); // site:outsideType",
    "}",
    "export function viaOutsideResult() {",
    "  return scaler(2)(3); // site:outsideProduced",
    "}",
    "export function resolvedOne() {",
    "  return viaNothing(); // site:resolved",
    "}",
  ),
  "src/self.ts": lines(
    "export function alpha(): number {",
    "  return 1;",
    "}",
    "export function makeClock(options: { now?: () => Date }) {",
    "  const clock = options.now ?? (() => new Date());",
    "  return clock(); // site:clock",
    "}",
    "export function chooser(c: boolean) {",
    "  const run = c ? alpha : () => 0;",
    "  return run(); // site:chooser",
    "}",
    "export function visitAll(n: number, next: (n: number, again: any) => void): void {",
    "  if (n > 0) next(n - 1, next); // site:recursion",
    "}",
    "export function start() {",
    "  visitAll(3, visitAll);",
    "}",
    "export function poll(during: () => void = () => undefined) {",
    "  return () => {",
    "    during(); // site:nested",
    "  };",
    "}",
    "export function usePoll() {",
    "  poll();",
    "}",
  ),
  // A declaration file of the repo: signatures with no body, which declare no code of the repo.
  "src/ambient.d.ts": lines("declare function ambient(): void;", "declare namespace Shapes {", "  function draw(): void;", "}"),
  // Each path of the tool that once left an unresolved call with no reason.
  "src/unstated.ts": lines(
    '/// <reference path="./ambient.d.ts" />',
    "export function repoFn(): void {}",
    "export function wrap(s: string) {",
    "  return (f: () => void) => () => f();",
    "}",
    "export function sharedKey() {",
    `  wrap("${"x".repeat(90)}")(repoFn)(); // site:shared`,
    "}",
    "export function notFound(adapter: { opt?: (d: string) => void }) {",
    "  return (d: string) => void adapter.opt!(d); // site:notFound",
    "}",
    "export function viaLiteralMethod(out: { write(text: string): unknown }) {",
    '  out.write("x"); // site:literalMethod',
    "}",
    "export function viaLocalClass() {",
    "  const Local = class {};",
    "  return new Local(); // site:localClass",
    "}",
    "export function viaAmbient() {",
    "  ambient(); // site:ambient",
    "}",
    "export function viaMixedRoots(x: { draw: () => void } | typeof Shapes) {",
    "  x.draw(); // site:mixedRoots",
    "}",
    "export class Orphan {",
    "  constructor() {",
    "    // @ts-ignore",
    "    super(); // site:noBase",
    "  }",
    "}",
  ),
};

type CallRow = { src: string; call_state: string; reason: string | null };
type MayRow = { path: string; line: number; src: string; dst: string; candidates: number; rule: string };

/** The line of the call a marker comment is on. */
function siteLine(file: string, marker: string): number {
  const at = FILES[file]!.split("\n").findIndex((l) => l.endsWith(`// site:${marker}`));
  if (at === -1) throw new Error(`no line marked // site:${marker} in ${file}`);
  return at + 1;
}

let project: string;
let sha: string;
let db: Database;
let stats: BuildStats;
let mayRows: MayRow[];

beforeAll(async () => {
  // Type-based resolution loads the TypeScript compiler from code-graph's tools folder; the setup installs code-graph's pinned copy.
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-ts-reasons-")));
  git(project, "init", "-q", "-b", "main");
  writeFiles(project, INSTALLED);
  sha = commitFiles(project, { ".gitignore": `${RECORD_IGNORE}node_modules/\n`, ...FILES });
  db = openGraphDb(project, null);
  stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  mayRows = db
    .query(
      `SELECT s.path, m.line, s.qualified_name AS src, d.qualified_name AS dst, m.candidates, m.rule
       FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id
       WHERE m.layer = 'b' ORDER BY s.path, m.line, d.qualified_name`,
    )
    .all() as MayRow[];
});

afterAll(() => {
  db.close();
  rmSync(project, { recursive: true, force: true });
});

/** The call rows on a marked line that carry a state: caller, state and reason. */
function callAt(file: string, marker: string): CallRow[] {
  return db
    .query(
      `SELECT s.qualified_name AS src, e.call_state, e.reason FROM edges e JOIN symbols s ON s.id = e.src_id
        WHERE e.layer = 'b' AND s.path = ? AND e.line = ? AND e.call_state IS NOT NULL ORDER BY e.pos`,
    )
    .all(file, siteLine(file, marker)) as CallRow[];
}

/** The may edges of a marked call, as `caller -> target (candidates)`. */
function mayAt(file: string, marker: string): string[] {
  const line = siteLine(file, marker);
  return mayRows.filter((r) => r.path === file && r.line === line).map((r) => `${r.src} -> ${r.dst} (${r.candidates})`);
}

describe("type-based resolution, TypeScript: an unresolved call says why", () => {
  test("a call of a value a parameter holds is indirect", () => {
    expect(callAt("src/reasons.ts", "indirect")).toEqual([{ src: "viaParameter", call_state: "unresolved", reason: "indirect" }]);
  });

  test("a member of a value the compiler has no type for is untyped-receiver", () => {
    expect(callAt("src/reasons.ts", "untyped")).toEqual([{ src: "viaAny", call_state: "unresolved", reason: "untyped-receiver" }]);
  });

  test("a name with no declaration is no-declaration", () => {
    expect(callAt("src/reasons.ts", "undeclared")).toEqual([{ src: "viaNothing", call_state: "unresolved", reason: "no-declaration" }]);
  });

  test("a name defined twice in the repo is ambiguous", () => {
    expect(callAt("src/reasons.ts", "ambiguous")).toEqual([{ src: "viaTwice", call_state: "unresolved", reason: "ambiguous" }]);
  });

  test("a call whose signature is declared outside the repo by a type alone is outside-type-only, and the outer call of it external", () => {
    expect(callAt("src/reasons.ts", "outsideType")).toEqual([
      { src: "viaOutsideType", call_state: "external", reason: null },
      { src: "viaOutsideType", call_state: "unresolved", reason: "outside-type-only" },
    ]);
  });

  test("a call of the result of an outside call is outside-produced, and the outside call external", () => {
    expect(callAt("src/reasons.ts", "outsideProduced")).toEqual([
      { src: "viaOutsideResult", call_state: "external", reason: null },
      { src: "viaOutsideResult", call_state: "unresolved", reason: "outside-produced" },
    ]);
  });

  test("a reason is stored on unresolved rows only", () => {
    expect(callAt("src/reasons.ts", "resolved")).toEqual([{ src: "resolvedOne", call_state: "resolved", reason: null }]);
    const misplaced = db.query("SELECT count(*) AS n FROM edges WHERE layer = 'b' AND reason IS NOT NULL AND call_state IS NOT 'unresolved'").get() as { n: number };
    expect(misplaced.n).toBe(0);
  });

  test("the stats count the unresolved calls per reason, as the edges hold them", () => {
    const held = db.query("SELECT coalesce(reason, 'not-stated') AS reason, count(*) AS calls FROM edges WHERE layer = 'b' AND call_state = 'unresolved' GROUP BY 1").all() as { reason: string; calls: number }[];
    expect(Object.fromEntries(stats.unresolvedCalls.map((c) => [c.reason, c.calls]))).toEqual(Object.fromEntries(held.map((c) => [c.reason, c.calls])));
    for (const reason of ["indirect", "untyped-receiver", "no-declaration", "ambiguous", "outside-type-only", "outside-produced"]) expect(stats.unresolvedCalls.some((c) => c.reason === reason)).toBe(true);
  });

  test("the symbol card's callee row carries the reason, and no target", () => {
    const card = lookupSymbol(db, "b", "viaAny").cards[0] as SymbolCard;
    const row = card.callees.find((c) => c.name === "grow");
    expect(row?.reason).toBe("untyped-receiver");
    expect(row?.target).toBeNull();
  });
});

describe("type-based resolution, TypeScript: every unresolved call states a reason", () => {
  /** The reasons of the unresolved calls on a marked line. */
  const reasonsAt = (marker: string): (string | null)[] =>
    callAt("src/unstated.ts", marker)
      .filter((c) => c.call_state === "unresolved")
      .map((c) => c.reason);

  test("two calls that share a key, which the compiler answers for neither, are tool-error", () => {
    expect(reasonsAt("shared")).toEqual(["tool-error", "tool-error"]);
  });

  test("a call the compiler finds none at, where the graph's name for it is not the compiler's, is tool-error", () => {
    expect(reasonsAt("notFound")).toEqual(["tool-error"]);
  });

  test("a method of a type with no name, and a local holding a class with no node, are indirect: a value is called", () => {
    expect(reasonsAt("literalMethod")).toEqual(["indirect"]);
    expect(reasonsAt("localClass")).toEqual(["indirect"]);
  });

  test("a name declared in the repo only by a signature with no body is no-declaration: no code of the repo is declared", () => {
    expect(reasonsAt("ambient")).toEqual(["no-declaration"]);
  });

  test("a member of a union whose members give different reasons is indirect: the value decides which runs", () => {
    expect(reasonsAt("mixedRoots")).toEqual(["indirect"]);
  });

  test("super(...) in a class with no base is no-declaration", () => {
    expect(reasonsAt("noBase")).toEqual(["no-declaration"]);
  });

  test("no unresolved call is stored without a reason", () => {
    const unstated = db
      .query("SELECT s.path, e.line, e.dst_name FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = 'b' AND e.call_state = 'unresolved' AND e.reason IS NULL")
      .all();
    expect(unstated).toEqual([]);
  });
});

describe("type-based resolution, TypeScript: the caller's own symbol as a may edge candidate", () => {
  test("a call whose only candidate is its caller, from a function with no node written in it, has no may edge", () => {
    expect(mayAt("src/self.ts", "clock")).toEqual([]);
    expect(callAt("src/self.ts", "clock")).toEqual([{ src: "makeClock", call_state: "unresolved", reason: "indirect" }]);
  });

  test("the dropped candidate counts in no 1 of N", () => {
    expect(mayAt("src/self.ts", "chooser")).toEqual(["chooser -> alpha (1)"]);
  });

  test("a candidate from a function with no node written in the caller's own symbol stays when the call is in a node nested in it", () => {
    // The arrow `poll` returns starts the line above the call, and is the call's caller.
    expect(mayAt("src/self.ts", "nested")).toEqual([`function at line ${siteLine("src/self.ts", "nested") - 1} -> poll (1)`]);
  });

  test("the caller named by a real reference, recursion through a parameter, stays", () => {
    expect(mayAt("src/self.ts", "recursion")).toEqual(["visitAll -> visitAll (1)"]);
  });
});
