// A call of a value that code outside the repo produced, in type-based resolution for TypeScript, TSX
// and JavaScript (README.md beside the TypeScript rules, "Where a call goes"): it is never external on
// the outside code's types alone. Each case below keeps the unresolved answer and the reason it had:
// - a function of the repo handed to the outside call, which it may hand back;
// - an argument typed `any`, which may hold a function of the repo;
// - a receiver the repo created, which may hold functions the repo stored in it;
// - a signature declared in the repo: a generic of the repo returning its argument, or a function of
//   the repo whose return type is a function type;
// - a `let` bound again;
// - a value an outside object kept from another call of the repo, given no function at this call:
//   outside code may keep a function the repo handed it and return it later. It is a value outside
//   code produced, so its reason is `outside-produced` (outside-produced.test.ts holds that reason's
//   shapes); every other case here keeps the reason it had before that reason was added.
// Each expectation is read off those rules, on a small made-up repo with a made-up installed package;
// a line marked `// site:<name>` is the call a test names.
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

// An installed package, which git does not hold: its declarations are outside the repo.
const INSTALLED = {
  "node_modules/relay-kit/package.json": JSON.stringify({ name: "relay-kit", version: "1.0.0", types: "index.d.ts" }),
  "node_modules/relay-kit/index.d.ts": lines(
    "export declare function wrap<T>(f: T): T;",
    "export declare function make(seed: unknown): () => void;",
    "export declare class Emitter {",
    "  on(event: string, f: () => void): void;",
    "  listeners(event: string): (() => void)[];",
    "}",
    "export declare const bus: {",
    "  on(event: string, f: () => void): void;",
    "  listeners(event: string): (() => void)[];",
    "  keep(f: () => void): void;",
    "  current(): () => void;",
    "};",
  ),
};

const FILES: Record<string, string> = {
  "src/results.ts": lines(
    'import { bus, Emitter, make, wrap } from "relay-kit";',
    "export function repoFn(): void {}",
    "export function load(): void {}",
    "export function save(): void {}",
    "export function work(): void {}",
    "type Handler = () => void;",
    "export function keepIt<T>(f: T): T {",
    "  return f;",
    "}",
    "export function mk(): Handler {",
    "  return () => work();",
    "}",
    "export function handedIn() {",
    "  wrap(repoFn)(); // site:handedIn",
    "}",
    "export function loose(seed: any) {",
    "  make(seed)(); // site:loose",
    "}",
    "export function created() {",
    "  const e = new Emitter();",
    '  e.on("x", repoFn);',
    '  e.listeners("x")[0]!(); // site:createdEmitter',
    "  [load, save].forEach((f) => f()); // site:createdArray",
    "}",
    "export function repoGeneric() {",
    "  keepIt(repoFn)(); // site:repoGeneric",
    "}",
    "export function repoReturnType() {",
    "  mk()(); // site:repoReturnType",
    "}",
    "export function boundAgain() {",
    "  let run = make(1);",
    "  run = make(2);",
    "  run(); // site:boundAgain",
    "}",
    "export function keptElsewhere() {",
    '  bus.on("x", repoFn);',
    '  const [first] = bus.listeners("x");',
    "  first!(); // site:keptListener",
    "  bus.keep(work);",
    "  bus.current()(); // site:keptCurrent",
    "}",
  ),
};

type CallRow = { name: string; call_state: string; reason: string | null };

/** The line of the call a marker comment is on. */
function siteLine(file: string, marker: string): number {
  const at = FILES[file]!.split("\n").findIndex((l) => l.endsWith(`// site:${marker}`));
  if (at === -1) throw new Error(`no line marked // site:${marker} in ${file}`);
  return at + 1;
}

let project: string;
let sha: string;
let db: Database;

beforeAll(async () => {
  // Type-based resolution loads the TypeScript compiler from code-graph's tools folder; the setup installs code-graph's pinned copy.
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-ts-outside-results-")));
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

/** The call rows on a marked line that carry a state, the longest name (the outermost call) first. */
function callsAt(marker: string): CallRow[] {
  return db
    .query(
      `SELECT e.dst_name AS name, e.call_state, e.reason FROM edges e JOIN symbols s ON s.id = e.src_id
        WHERE e.layer = 'b' AND s.path = 'src/results.ts' AND e.line = ? AND e.call_state IS NOT NULL ORDER BY length(e.dst_name) DESC, e.pos`,
    )
    .all(siteLine("src/results.ts", marker)) as CallRow[];
}

/** The state and reason of the call of the value, the outermost call on a marked line. */
const calledValue = (marker: string): { state: string; reason: string | null } => {
  const [outer] = callsAt(marker);
  if (outer === undefined) throw new Error(`no call on the line marked ${marker}`);
  return { state: outer.call_state, reason: outer.reason };
};

/** The number of may edges of the calls on a marked line. */
const mayEdgesAt = (marker: string): number =>
  (db.query("SELECT count(*) AS n FROM may_edges m JOIN symbols s ON s.id = m.src_id WHERE m.layer = 'b' AND s.path = 'src/results.ts' AND m.line = ?").get(siteLine("src/results.ts", marker)) as { n: number }).n;

describe("type-based resolution, TypeScript: a value outside code produced is not external on its types alone", () => {
  test("a function of the repo handed to the outside call: the call of its result runs it, so it is unresolved", () => {
    expect(calledValue("handedIn")).toEqual({ state: "unresolved", reason: "indirect" });
  });

  test("an argument typed any may hold a function of the repo: unresolved", () => {
    expect(calledValue("loose")).toEqual({ state: "unresolved", reason: "outside-type-only" });
  });

  test("a receiver the repo created may hold functions the repo stored in it: unresolved", () => {
    expect(calledValue("createdEmitter")).toEqual({ state: "unresolved", reason: "outside-type-only" });
    const forEachCallback = callsAt("createdArray").find((c) => c.name === "f");
    expect(forEachCallback).toEqual({ name: "f", call_state: "unresolved", reason: "indirect" });
  });

  test("a generic of the repo that returns its argument: the signature is declared in the repo, so the call is unresolved", () => {
    expect(calledValue("repoGeneric")).toEqual({ state: "unresolved", reason: "indirect" });
  });

  test("a function of the repo whose return type is a function type: unresolved", () => {
    expect(calledValue("repoReturnType")).toEqual({ state: "unresolved", reason: "indirect" });
  });

  test("a let bound again: unresolved", () => {
    expect(calledValue("boundAgain")).toEqual({ state: "unresolved", reason: "indirect" });
  });

  test("an outside object given no function at this call may return one the repo gave it at another: unresolved, with the reason outside-produced", () => {
    expect(calledValue("keptListener")).toEqual({ state: "unresolved", reason: "outside-produced" });
    expect(calledValue("keptCurrent")).toEqual({ state: "unresolved", reason: "outside-produced" });
  });

  test("none of these calls is external, and none carries a may edge it did not have", () => {
    for (const marker of ["handedIn", "loose", "createdEmitter", "repoGeneric", "repoReturnType", "boundAgain", "keptListener", "keptCurrent"]) {
      expect(calledValue(marker).state).toBe("unresolved");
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
