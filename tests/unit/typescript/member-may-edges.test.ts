// The member rule of type-based resolution for TypeScript, TSX and JavaScript (README.md beside the
// TypeScript rules, "May edges"; CODE_GRAPH.md, "Edges on proof", the fourth may edges): a call of a
// member declared with no body in the repo stays unresolved and gets a may edge to each function,
// method or class of the repo stored in that member. Each expectation is read off that rule, on a
// small made-up repo; a line marked `// site:<name>` is the call a test names.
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
    "export function delta(): void {}",
    "export function start(): void {}",
    "export function makeFn(): () => void {",
    "  return alpha;",
    "}",
  ),
  // The design doc's example read for TypeScript: an interface property filled by two object
  // literals, reached by a name, a string key, and destructurings.
  "src/deps.ts": lines(
    'import { alpha, beta, gamma } from "./targets";',
    "export interface Deps {",
    "  log: (s: string) => void;",
    "  onDone?: () => void;",
    "}",
    "export const first: Deps = { log: alpha };",
    "export const second: Deps = { log: beta };",
    "export function useDeps(deps: Deps) {",
    '  deps.log("x"); // site:log',
    '  deps["log"]("y"); // site:logKey',
    "  const { log } = deps;",
    '  log("z"); // site:destructured',
    "  const { log: renamed } = deps;",
    '  renamed("r"); // site:renamed',
    "}",
    "export function useDefault(deps: Deps) {",
    "  const { onDone = gamma } = deps;",
    "  onDone(); // site:defaulted",
    "}",
    "export function viaParam({ log }: Deps) {",
    '  log("w"); // site:destructuredParam',
    "}",
    "export function viaArrow() {",
    "  return ({ log }: Deps) => log(\"a\"); // site:destructuredArrow",
    "}",
  ),
  // A method signature implemented by two classes and by an object literal's method; a class field
  // filled by a class's own field; a class field assigned in the constructor from a parameter.
  "src/runners.ts": lines(
    'import { alpha, beta, delta, gamma } from "./targets";',
    "export type Named = { label: string };",
    "export type Runner = Named & { run(input: string): void };",
    "export class FastRunner implements Runner {",
    '  label = "fast";',
    "  run(input: string): void {}",
    "}",
    "export class SlowRunner implements Runner {",
    '  label = "slow";',
    "  run(input: string): void {}",
    "}",
    "export const inline: Runner = {",
    '  label: "inline",',
    "  run(input: string) {},",
    "};",
    "export function drive(r: Runner) {",
    '  r.run("go"); // site:run',
    "}",
    "export interface Sink {",
    "  write: (s: string) => void;",
    "}",
    "export class FileSink implements Sink {",
    "  write = gamma;",
    "}",
    "export const memory: Sink = { write: delta };",
    "export function flush(sink: Sink) {",
    '  sink.write("x"); // site:write',
    "}",
    "export class Client {",
    "  private handler: (x: number) => void;",
    "  constructor(handler: (x: number) => void) {",
    "    this.handler = handler;",
    "  }",
    "  send(x: number) {",
    "    this.handler(x); // site:handler",
    "  }",
    "}",
    "export function makeClients() {",
    "  new Client(alpha);",
    "  new Client(gamma);",
    "}",
    "export class Clock {",
    "  private tick: () => string;",
    "  constructor() {",
    '    this.tick = () => "now";',
    "  }",
    "  read() {",
    "    return this.tick(); // site:tick",
    "  }",
    "}",
    "export class Panel {",
    "  onClick: () => void = alpha;",
    "}",
    "export class Button extends Panel {",
    "  onClick = beta;",
    "}",
    "export function clickPanel(p: Panel) {",
    "  p.onClick(); // site:basePanel",
    "}",
    "export function clickButton(b: Button) {",
    "  b.onClick(); // site:subButton",
    "}",
    "export interface Shared {",
    "  ping: () => void;",
    "}",
    "export interface Left extends Shared {",
    "  left: true;",
    "}",
    "export interface Right extends Shared {",
    "  right: true;",
    "}",
    "export const leftOne: Left = { left: true, ping: delta };",
    "export function pingEither(x: Left | Right) {",
    "  x.ping(); // site:sharedUnion",
    "}",
    "export class Stamp {",
    "  stamp: () => void = alpha;",
    "  use() {",
    "    this.stamp(); // site:stamp",
    "  }",
    "}",
  ),
  // A shorthand property, of a function and of a parameter followed to its function's callers.
  "src/hooks.ts": lines(
    'import { beta, start } from "./targets";',
    "export interface Hooks {",
    "  start: () => void;",
    "}",
    "export const fixed: Hooks = { start };",
    "export function hooksFrom(start: () => void): Hooks {",
    "  return { start };",
    "}",
    "export function useHooks(hooks: Hooks) {",
    "  hooksFrom(beta);",
    "  hooks.start(); // site:start",
    "}",
  ),
  // A JavaScript file reads the same way.
  "src/plain.js": lines(
    'import { alpha } from "./targets";',
    "const table = { act: alpha };",
    "export function fire() {",
    "  table.act(); // site:act",
    "}",
  ),
  // An element access with a string key is judged as the property access it names.
  "src/keys.ts": lines(
    "export const tools = {",
    "  go(): void {},",
    "};",
    "export function keyed() {",
    '  Math["max"](1, 2); // site:mathKey',
    "  Math.max(1, 2); // site:mathName",
    '  tools["go"](); // site:toolsKey',
    "  tools.go(); // site:toolsName",
    "}",
  ),
  // A member that is also declared outside the repo: a global script merging with the library.
  "src/globals.ts": lines(
    "interface AbortSignal {",
    "  onabort: ((this: AbortSignal, ev: Event) => any) | null;",
    "}",
  ),
  // The cases that give no candidate.
  "src/none.ts": lines(
    'import { alpha, beta, gamma, makeFn } from "./targets";',
    'import type { Deps } from "./deps";',
    "export function outside(signal: AbortSignal) {",
    "  signal.onabort = alpha;",
    '  const ev = new Event("x");',
    "  signal.onabort!(ev); // site:outside",
    "}",
    "export interface Table {",
    "  [key: string]: () => void;",
    "}",
    "export const table: Table = { act: alpha };",
    "export const record: Record<string, () => void> = { act: alpha };",
    "export type Acts = { act: () => void };",
    "export const full: Acts = { act: alpha };",
    "export function indexed(t: Table, r: Record<string, () => void>, p: Partial<Acts>) {",
    "  t.act(); // site:indexSignature",
    "  r.act(); // site:mapped",
    "  p.act!(); // site:partial",
    "}",
    "export function untyped(deps: any) {",
    "  deps.log(); // site:any",
    "}",
    "export interface First {",
    "  act: () => void;",
    "}",
    "export interface Second {",
    "  act: () => void;",
    "}",
    "export const one: First = { act: alpha };",
    "export const two: Second = { act: beta };",
    "export function pick(x: First | Second) {",
    "  x.act(); // site:union",
    "}",
    "export const either: First | Second = { act: gamma };",
    "export function onlyFirst(f: First) {",
    "  f.act(); // site:firstOnly",
    "}",
    'export function computed(deps: Deps, key: "log") {',
    '  deps[key]("x"); // site:computed',
    "}",
    "export function reassigned({ log }: Deps) {",
    "  log = beta;",
    '  log("x"); // site:reassigned',
    "}",
    "export interface Options {",
    "  done?: () => void;",
    "}",
    "export const options: Options = { done: alpha };",
    "export function unreadDefault(o: Options) {",
    "  const { done = makeFn() } = o;",
    "  done(); // site:unreadDefault",
    "}",
    "export function letBound(deps: Deps) {",
    "  let { log } = deps;",
    '  log("x"); // site:letBound',
    "}",
    "export interface Late {",
    "  go: () => void;",
    "}",
    "export const late: Late = { go: makeFn() };",
    "export function useLate(l: Late) {",
    "  l.go(); // site:unproven",
    "}",
    "export class Base {",
    "  hook: () => void = alpha;",
    "}",
    "export class Derived extends Base {",
    "  fire() {",
    "    super.hook(); // site:super",
    "  }",
    "}",
    "export const resolved = {",
    "  run: () => {},",
    "};",
    "export function useResolved() {",
    "  resolved.run(); // site:resolved",
    "}",
    "declare function opaqueFn(): () => void;",
    "export interface Opaque {",
    "  done?: () => void;",
    "  go: () => void;",
    "}",
    "export const opaque: Opaque = { done: alpha, go: opaqueFn() };",
    "export function useOpaque(o: Opaque) {",
    "  const { done = opaqueFn() } = o;",
    "  done(); // site:opaqueDefault",
    "  o.go(); // site:opaqueStore",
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
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-ts-member-may-")));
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

/** The member rule's may edges of the call a marker names, as `target (candidates)`. */
function at(file: string, marker: string): string[] {
  const line = siteLine(file, marker);
  return rows.filter((r) => r.path === file && r.line === line && r.rule === "member").map((r) => `${r.dst} (${r.candidates})`);
}

/** Every may edge of the call a marker names, of any rule. */
function anyAt(file: string, marker: string): MayRow[] {
  const line = siteLine(file, marker);
  return rows.filter((r) => r.path === file && r.line === line);
}

/** The call rows on a marked line: target and state. */
function callAt(file: string, marker: string): { dst_id: number | null; call_state: string }[] {
  return db
    .query("SELECT e.dst_id, e.call_state FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = 'b' AND s.path = ? AND e.line = ? AND e.call_state IS NOT NULL")
    .all(file, siteLine(file, marker)) as { dst_id: number | null; call_state: string }[];
}

const UNRESOLVED = [{ dst_id: null, call_state: "unresolved" }];

describe("type-based resolution, TypeScript: may edges to what the repo stores in a called member", () => {
  test("an interface property filled by two object literals gives two may edges, each 1 of 2, and the call stays unresolved", () => {
    expect(at("src/deps.ts", "log")).toEqual(["alpha (2)", "beta (2)"]);
    expect(callAt("src/deps.ts", "log")).toEqual(UNRESOLVED);
    const card = lookupSymbol(db, "b", "useDeps", "src/deps.ts").cards[0]!;
    expect(card.mayCallees.filter((r) => r.rule === "member").map((r) => [r.qualifiedName, r.label])).toEqual([
      ["alpha", "may, 1 of 2"],
      ["beta", "may, 1 of 2"],
    ]);
  });

  test("the member reached by a string key or by an object destructuring bound once gets the same candidates", () => {
    expect(at("src/deps.ts", "logKey")).toEqual(["alpha (2)", "beta (2)"]);
    expect(callAt("src/deps.ts", "logKey")).toEqual(UNRESOLVED);
    expect(at("src/deps.ts", "destructured")).toEqual(["alpha (2)", "beta (2)"]);
    expect(at("src/deps.ts", "renamed")).toEqual(["alpha (2)", "beta (2)"]);
    expect(at("src/deps.ts", "destructuredParam")).toEqual(["alpha (2)", "beta (2)"]);
    expect(at("src/deps.ts", "destructuredArrow")).toEqual(["alpha (2)", "beta (2)"]);
  });

  test("a destructuring's default the reading proves is a candidate beside the stores", () => {
    expect(at("src/deps.ts", "defaulted")).toEqual(["gamma (1)"]);
  });

  test("a method signature implemented by two classes and by an object literal's method gives each method", () => {
    expect(at("src/runners.ts", "run")).toEqual(["FastRunner.run (3)", "SlowRunner.run (3)", "run (3)"]);
    expect(callAt("src/runners.ts", "run")).toEqual(UNRESOLVED);
  });

  test("a class's field that fills an interface property is a store of it", () => {
    expect(at("src/runners.ts", "write")).toEqual(["delta (2)", "gamma (2)"]);
  });

  test("a class field assigned in the constructor from a parameter is followed to the constructions", () => {
    expect(at("src/runners.ts", "handler")).toEqual(["alpha (2)", "gamma (2)"]);
    expect(callAt("src/runners.ts", "handler")).toEqual(UNRESOLVED);
  });

  test("a function written in an assignment is its own node; a class field's own value is a store of it", () => {
    expect(at("src/runners.ts", "tick")).toEqual(["tick (1)"]);
    expect(at("src/runners.ts", "stamp")).toEqual(["alpha (1)"]);
  });

  test("no class tree is walked: a base's call reads a subclass's field the compiler ties to it, a subclass's own field reads only its own", () => {
    expect(at("src/runners.ts", "basePanel")).toEqual(["alpha (2)", "beta (2)"]);
    expect(at("src/runners.ts", "subButton")).toEqual(["beta (1)"]);
  });

  test("a union whose members give one symbol is read", () => {
    expect(at("src/runners.ts", "sharedUnion")).toEqual(["delta (1)"]);
  });

  test("a shorthand property stores the value it names, a parameter followed to its function's callers", () => {
    expect(at("src/hooks.ts", "start")).toEqual(["beta (2)", "start (2)"]);
  });

  test("a JavaScript file reads the same way", () => {
    expect(at("src/plain.js", "act")).toEqual(["alpha (1)"]);
    expect(callAt("src/plain.js", "act")).toEqual(UNRESOLVED);
  });
});

describe("type-based resolution, TypeScript: an element access with a string key is judged as its property access", () => {
  test('Math["max"](1, 2) is external, as Math.max(1, 2) is', () => {
    expect(callAt("src/keys.ts", "mathName")).toEqual([{ dst_id: null, call_state: "external" }]);
    expect(callAt("src/keys.ts", "mathKey")).toEqual([{ dst_id: null, call_state: "external" }]);
  });

  test('tools["go"]() resolves to the method tools.go() resolves to', () => {
    const byName = callAt("src/keys.ts", "toolsName");
    expect(byName).toHaveLength(1);
    expect(byName[0]!.call_state).toBe("resolved");
    expect(callAt("src/keys.ts", "toolsKey")).toEqual(byName);
  });
});

describe("type-based resolution, TypeScript: what gives no member candidate", () => {
  const none = [
    // A member also declared outside the repo.
    "outside",
    // An index signature, a mapped type, and a member reached through a mapped type.
    "indexSignature",
    "mapped",
    "partial",
    // A receiver of type any.
    "any",
    // A union whose members give different symbols.
    "union",
    // A computed key that is no string literal.
    "computed",
    // A destructured name bound again, with a default the reading cannot prove, or bound by let.
    "reassigned",
    "opaqueDefault",
    "letBound",
    // A store whose value the reading does not prove: the result of a function with no body.
    "opaqueStore",
    // A member read through super, which reads the base's prototype, where no field is stored.
    "super",
  ];
  for (const marker of none) {
    test(`${marker}: the call stays unresolved with no may edge`, () => {
      expect(callAt("src/none.ts", marker)).toEqual(UNRESOLVED);
      expect(anyAt("src/none.ts", marker)).toEqual([]);
    });
  }

  test("a default and a store of a call's result are read through the returns of the call's proven target", () => {
    expect(at("src/none.ts", "unreadDefault")).toEqual(["alpha (1)"]);
    expect(at("src/none.ts", "unproven")).toEqual(["alpha (1)"]);
  });

  test("an object literal whose contextual type is a union of two types that both declare the member stores in neither", () => {
    expect(at("src/none.ts", "firstOnly")).toEqual(["alpha (1)"]);
  });

  test("a member a must edge resolves is not touched", () => {
    expect(anyAt("src/none.ts", "resolved")).toEqual([]);
    const calls = callAt("src/none.ts", "resolved");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.call_state).toBe("resolved");
  });

  test("every call with a member may edge is one unresolved call with no must edge", () => {
    const sites = db.query("SELECT DISTINCT src_id, pos FROM may_edges WHERE layer = 'b' AND rule = 'member'").all() as { src_id: number; pos: number }[];
    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) {
      const calls = db.query("SELECT dst_id, call_state FROM edges WHERE layer = 'b' AND src_id = ? AND pos = ? AND call_state IS NOT NULL").all(site.src_id, site.pos);
      expect(calls).toEqual(UNRESOLVED);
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
