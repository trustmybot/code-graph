// The reason `outside-produced` in type-based resolution for TypeScript, TSX and JavaScript (README.md
// beside the TypeScript rules, "Why a call is unresolved"; CODE_GRAPH.md, "The three states of a call
// site"): a call of a value code outside the repo produced, with no declaration of the repo saying
// which function it is, stays unresolved with that reason of its own, never external, since outside
// code can hand back a function the repo gave it. Two shapes, read from syntax and the compiler's types:
// - the result of an outside call, called in place, through a `const` or a destructuring;
// - a parameter of a function written in place as an argument of an outside call or `new`.
// Two made-up installed packages of different shapes, one of declared functions and a class, one of
// interfaces behind a default export, get the same reason; a line marked `// site:<name>` is the call
// a test names. The counter-cases keep another reason.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../../src/build.ts";
import { openGraphDb } from "../../../src/database/db.ts";
import { checkLayer, commitTexts, compilerProgram } from "../../benchmark/typescript_edges.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { git } from "../../lib/git.ts";
import { commitFiles, RECORD_IGNORE, writeFiles } from "../../lib/project.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const lines = (...l: string[]) => [...l, ""].join("\n");

// Two installed packages, which git does not hold: their declarations are outside the repo.
const INSTALLED = {
  "node_modules/tally-kit/package.json": JSON.stringify({ name: "tally-kit", version: "1.0.0", types: "index.d.ts" }),
  "node_modules/tally-kit/index.d.ts": lines(
    "export declare function counter(start: number): [number, (n: number) => void];",
    "export declare function gate(on: boolean): (name: string, body: () => void) => void;",
    "export declare const suite: { skipWhen(on: boolean): (name: string, body: () => void) => void };",
    "export declare function maker(): () => void;",
    "export declare function after(ms: number, then: (done: () => void) => void): void;",
    "export declare class Later<T> {",
    "  constructor(run: (settle: (value: T) => void, fail: (error: unknown) => void) => void);",
    "}",
  ),
  "node_modules/spool/package.json": JSON.stringify({ name: "spool", version: "2.0.0", types: "main.d.ts" }),
  "node_modules/spool/main.d.ts": lines(
    "export interface Tap {",
    "  (text: string): void;",
    "}",
    "export interface Spool {",
    "  open(file: string): { write: Tap; close(): void };",
    "  tap(): Tap;",
    "  feed(each: (push: Tap) => void): void;",
    "}",
    "declare const spool: Spool;",
    "export default spool;",
    "export declare function chain(a: number): (b: number) => (c: number) => void;",
  ),
};

const FILES: Record<string, string> = {
  "src/produced.ts": lines(
    'import { after, counter, gate, Later, maker, suite } from "tally-kit";',
    'import spool, { chain } from "spool";',
    "export function work(): void {}",
    "export function repoSet(n: number): void {}",
    "export function repoAfter(then: (done: () => void) => void): void {",
    "  then(work);",
    "}",
    "export function tally() {",
    '  gate(true)("x", () => {}); // site:inPlace',
    '  suite.skipWhen(false)("y", work); // site:inPlaceMember',
    "  const run = maker();",
    "  run(); // site:viaConst",
    "  const [count, setCount] = counter(0);",
    "  setCount(count + 1); // site:viaDestructuring",
    "  after(5, (done) => done()); // site:passedToCall",
    "  new Later<number>((settle, fail) => {",
    "    settle(1); // site:passedToNew",
    "  });",
    "}",
    "export function spooled() {",
    '  spool.tap()("a"); // site:tapInPlace',
    '  const { write } = spool.open("f");',
    '  write("b"); // site:objectDestructuring',
    '  spool.feed((push) => push("c")); // site:feedParameter',
    "  chain(1)(2)(3); // site:chain",
    "}",
    "export function counters() {",
    "  const [, set = repoSet] = counter(0);",
    "  set(1); // site:withDefault",
    "  after(5, (done) => {",
    "    done = work;",
    "    done(); // site:boundAgain",
    "  });",
    "  repoAfter((done) => done()); // site:repoProducer",
    "}",
  ),
};

type CallRow = { name: string; call_state: string; reason: string | null };

/** The line of the call a marker comment is on. */
function siteLine(marker: string): number {
  const at = FILES["src/produced.ts"]!.split("\n").findIndex((l) => l.endsWith(`// site:${marker}`));
  if (at === -1) throw new Error(`no line marked // site:${marker}`);
  return at + 1;
}

let project: string;
let sha: string;
let db: Database;

beforeAll(async () => {
  // Type-based resolution loads the TypeScript compiler from code-graph's tools folder; the setup installs code-graph's pinned copy.
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-ts-outside-produced-")));
  git(project, "init", "-q", "-b", "main");
  writeFiles(project, INSTALLED);
  sha = commitFiles(project, { ".gitignore": `${RECORD_IGNORE}node_modules/\n`, ...FILES });
  db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
});

afterAll(() => {
  db.close();
  rmSync(project, { recursive: true, force: true });
});

/** The call rows on a marked line that carry a state. */
function callsAt(marker: string): CallRow[] {
  return db
    .query(
      `SELECT e.dst_name AS name, e.call_state, e.reason FROM edges e JOIN symbols s ON s.id = e.src_id
        WHERE e.layer = 'b' AND s.path = 'src/produced.ts' AND e.line = ? AND e.call_state IS NOT NULL ORDER BY e.pos`,
    )
    .all(siteLine(marker)) as CallRow[];
}

/** The state and reason of the call of one name on a marked line. */
function call(marker: string, name: string): { state: string; reason: string | null } {
  const row = callsAt(marker).find((c) => c.name === name);
  if (row === undefined) throw new Error(`no call of ${name} on the line marked ${marker}: ${JSON.stringify(callsAt(marker))}`);
  return { state: row.call_state, reason: row.reason };
}

/** The number of may edges of the calls on a marked line. */
const mayEdgesAt = (marker: string): number =>
  (db.query("SELECT count(*) AS n FROM may_edges m JOIN symbols s ON s.id = m.src_id WHERE m.layer = 'b' AND s.path = 'src/produced.ts' AND m.line = ?").get(siteLine(marker)) as { n: number }).n;

const PRODUCED = { state: "unresolved", reason: "outside-produced" };

describe("type-based resolution, TypeScript: a call of a value outside code produced is unresolved with the reason outside-produced", () => {
  test("the result of an outside call, called in place: of a function, and of a member", () => {
    expect(call("inPlace", "gate(true)")).toEqual(PRODUCED);
    expect(call("inPlaceMember", "suite.skipWhen(false)")).toEqual(PRODUCED);
  });

  test("the result of an outside call through a const bound once", () => {
    expect(call("viaConst", "run")).toEqual(PRODUCED);
  });

  test("the result of an outside call through an array destructuring", () => {
    expect(call("viaDestructuring", "setCount")).toEqual(PRODUCED);
  });

  test("a parameter of a function written in place as an argument of an outside call, and of an outside new", () => {
    expect(call("passedToCall", "done")).toEqual(PRODUCED);
    expect(call("passedToNew", "settle")).toEqual(PRODUCED);
  });

  test("a second package of another shape, interfaces behind a default export, gets the same reason in each shape", () => {
    expect(call("tapInPlace", "spool.tap()")).toEqual(PRODUCED);
    expect(call("objectDestructuring", "write")).toEqual(PRODUCED);
    expect(call("feedParameter", "push")).toEqual(PRODUCED);
    expect(call("chain", "chain(1)")).toEqual(PRODUCED);
    expect(call("chain", "chain(1)(2)")).toEqual(PRODUCED);
  });

  test("a default the repo gives a destructured name, a parameter bound again, and a producer of the repo keep the reason indirect", () => {
    for (const [marker, name] of [
      ["withDefault", "set"],
      ["boundAgain", "done"],
      ["repoProducer", "done"],
    ] as const) {
      expect(call(marker, name)).toEqual({ state: "unresolved", reason: "indirect" });
      expect(mayEdgesAt(marker)).toBe(0);
    }
  });

  test("no such call is external, and none carries a may edge", () => {
    for (const marker of ["inPlace", "inPlaceMember", "viaConst", "viaDestructuring", "passedToCall", "passedToNew", "tapInPlace", "objectDestructuring", "feedParameter", "chain"]) {
      for (const row of callsAt(marker)) if (row.reason === "outside-produced") expect(row.call_state).toBe("unresolved");
      expect(mayEdgesAt(marker)).toBe(0);
    }
  });

  test("the judge finds no edge wrong, no call wrongly external, and every call counted once", () => {
    const texts = commitTexts(project, sha);
    const { edges, calls } = checkLayer(db, compilerProgram(project, sha, texts), texts, "b");
    expect(edges.wrong).toEqual([]);
    expect(calls.differ).toEqual([]);
    expect(calls.externalWrong).toEqual([]);
    expect(calls.classified).toBe(calls.compiler);
  });
});
