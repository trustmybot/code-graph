// Value references (trustmybot/code-graph#66, and #58's second half): a name read as a value, not
// called, is stored as a `references` edge, never as a call. A function held in a table is reached
// through the variable that holds it, so tests_for and impact go on from that variable to the code
// that reads it, the hop labelled; dead code counts a function written in an object as used when
// the object is read.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorsOf, runCli } from "./rust-cli.ts";
import { deadCode, impact, lookupSymbol, openGraphDb, testsFor } from "../../src/index.ts";
import { commitFiles, gitRepo } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";

setDefaultTimeout(30_000);

const FILES: Record<string, string> = {
  "src/checks.ts": [
    "export function oldBuildChecks() { return 1; }",
    "export function loopedCheck() { return 2; }",
    "export const MACHINE_CHECKS = [{ name: 'old builds', run: oldBuildChecks }];",
    "export const arrowCheck = () => 6;",
    "export const LOOPED = [loopedCheck, arrowCheck];",
    "export const HOOKS: Record<string, () => number> = {",
    "  start: () => 3,",
    "  stop() { return 4; },",
    "};",
    "export const ORPHANS = { lost: () => 5 };",
    "",
  ].join("\n"),
  "src/run.ts": [
    "import { HOOKS, LOOPED, MACHINE_CHECKS } from './checks.ts';",
    "function runEach(list: readonly { run(): number }[]) { return list.map((c) => c.run()); }",
    "export function runChecks() { return runEach(MACHINE_CHECKS); }",
    "export function runLooped() { let n = 0; for (const c of LOOPED) n += c(); return n; }",
    "export function fire(name: string) { return HOOKS[name](); }",
    "export function count() { return runEach([]).length + helper(); }",
    "function helper() { return 0; }",
    "",
  ].join("\n"),
  "tests/run.test.ts": [
    "import { fire, runChecks, runLooped } from '../src/run.ts';",
    "runChecks();",
    "runLooped();",
    "fire('start');",
    "",
  ].join("\n"),
};

let scratch: string;
let repo: string;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-value-references-")));
  repo = path.join(scratch, "doctor");
  gitRepo(repo, FILES);
  const err: string[] = [];
  expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: (t) => err.push(t), cwd: repo })).toBe(0);
  expect(err.join("\n")).toBe("");
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function read<T>(answer: (db: ReturnType<typeof openGraphDb>) => T): T {
  const db = openGraphDb(repo);
  try {
    return answer(db);
  } finally {
    db.close();
  }
}

type EdgeRow = { src: string; dst: string | null; dstName: string; kind: string; callState: string | null };

const edgesFrom = (name: string): EdgeRow[] =>
  read((db) =>
    db
      .query(
        `SELECT s.qualified_name AS src, d.qualified_name AS dst, e.dst_name AS dstName, e.kind, e.call_state AS callState
         FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
         WHERE e.layer = ? AND s.qualified_name = ? ORDER BY e.line, e.kind, e.dst_name`,
      )
      .all(MAIN_LAYER, name) as EdgeRow[],
  );

describe("the edge kind", () => {
  test("a variable passed as an argument, looped over or read by key is a resolved references edge, never a call", () => {
    expect(edgesFrom("runChecks").filter((e) => e.dstName === "MACHINE_CHECKS")).toEqual([
      { src: "runChecks", dst: "MACHINE_CHECKS", dstName: "MACHINE_CHECKS", kind: "references", callState: null },
    ]);
    expect(edgesFrom("runLooped").filter((e) => e.dstName === "LOOPED")).toEqual([{ src: "runLooped", dst: "LOOPED", dstName: "LOOPED", kind: "references", callState: null }]);
    expect(edgesFrom("fire").filter((e) => e.dstName === "HOOKS")).toEqual([{ src: "fire", dst: "HOOKS", dstName: "HOOKS", kind: "references", callState: null }]);
  });

  test("a function written as a value is referenced by what holds it, and no value reference is a call or left unresolved", () => {
    expect(edgesFrom("LOOPED").map((e) => [e.dst, e.kind])).toEqual([
      ["arrowCheck", "references"],
      ["loopedCheck", "references"],
    ]);
    expect(edgesFrom("MACHINE_CHECKS")).toEqual([{ src: "MACHINE_CHECKS", dst: "oldBuildChecks", dstName: "oldBuildChecks", kind: "references", callState: null }]);
    const unresolvedValues = read((db) => db.query("SELECT count(*) AS n FROM edges WHERE layer = ? AND kind = 'references' AND dst_id IS NULL").get(MAIN_LAYER) as { n: number });
    expect(unresolvedValues.n).toBe(0);
  });

  test("the calls of a function that also reads a table are as before: one resolved call each", () => {
    expect(edgesFrom("count").filter((e) => e.kind === "calls")).toEqual([
      { src: "count", dst: "helper", dstName: "helper", kind: "calls", callState: "resolved" },
      { src: "count", dst: "runEach", dstName: "runEach", kind: "calls", callState: "resolved" },
    ]);
    expect(edgesFrom("runChecks").filter((e) => e.kind === "calls")).toEqual([{ src: "runChecks", dst: "runEach", dstName: "runEach", kind: "calls", callState: "resolved" }]);
  });
});

describe("the walk through a holder", () => {
  test("tests_for a function held in an array passed as an argument reaches the test, the hop labelled", () => {
    const answer = read((db) => testsFor(db, MAIN_LAYER, ["oldBuildChecks"]));
    expect(answer.tests).toEqual([
      {
        test: "tests/run.test.ts",
        reaches: { qualifiedName: "runChecks", path: "src/run.ts" },
        depth: 3,
        symbol: "oldBuildChecks",
        held: "held in MACHINE_CHECKS, referenced by runChecks",
      },
    ]);
  });

  test("tests_for a function held in an array a loop reads reaches the test", () => {
    const answer = read((db) => testsFor(db, MAIN_LAYER, ["loopedCheck"]));
    expect(answer.tests.map((t) => [t.test, t.held])).toEqual([["tests/run.test.ts", "held in LOOPED, referenced by runLooped"]]);
  });

  test("impact lists the reader of the holder, labelled, and the test", () => {
    const answer = read((db) => impact(db, MAIN_LAYER, "oldBuildChecks"));
    if (answer.symbol === null) throw new Error("oldBuildChecks was not found");
    const callers = (answer as Extract<typeof answer, { callers: unknown }>).callers;
    expect(callers.map((c) => [c.qualifiedName, c.depth, c.held ?? null])).toEqual([
      ["MACHINE_CHECKS", 1, null],
      ["runChecks", 2, "held in MACHINE_CHECKS, referenced by runChecks"],
    ]);
    expect((answer as Extract<typeof answer, { tests: unknown }>).tests.map((t) => t.test)).toEqual(["tests/run.test.ts"]);
  });
});

describe("dead code", () => {
  test("a function written in an object that is read is not unused; one in an object nothing reads is", () => {
    const rows = read((db) => deadCode(db, MAIN_LAYER, {})).rows;
    const unused = rows.filter((r) => r.category === "unused").map((r) => r.qualifiedName);
    // `fire` reads the object that holds them, and only a test calls `fire`.
    const chain = rows.filter((r) => r.reachability === "test-only-chain").map((r) => r.qualifiedName);
    expect(chain).toEqual(expect.arrayContaining(["start", "stop"]));
    expect(unused).not.toContain("oldBuildChecks");
    expect(unused).toContain("lost");
  });
});

// Where a variable is read (trustmybot/code-graph#76): in its own file and in another, in each
// position a value can take, and never where the name is another binding, a key, a target or a type.
const READS: Record<string, string> = {
  arg: "export function arg() { return String(V); }",
  returned: "export function returned() { return V; }",
  template: "export function template() { return `a ${V}`; }",
  plus: "export function plus() { return 'a' + V; }",
  ternaryValue: "export function ternaryValue(c: boolean) { return c ? V : ''; }",
  ternaryTest: "export function ternaryTest() { return V ? 1 : 2; }",
  compared: "export function compared(x: string) { return x === V; }",
  nullish: "export function nullish(x?: string) { return x ?? V; }",
  arrowBody: "export const arrowBody = () => V;",
  jsxChild: "export function jsxChild() { return <b>{V}</b>; }",
  jsxAttribute: "export function jsxAttribute() { return <b title={V} />; }",
  asType: "export function asType() { return V as string; }",
  nonNull: "export function nonNull() { return V!; }",
  parens: "export function parens() { return (V); }",
  parameterDefault: "export function parameterDefault(x = V) { return x; }",
  destructuredDefault: "export function destructuredDefault({ x = V }: { x?: string }) { return x; }",
  inObject: "export function inObject(o: object) { return V in o; }",
  computedKey: "export function computedKey() { return { [V]: 1 }; }",
  index: "export function index(o: Record<string, number>) { return o[V]; }",
  awaited: "export async function awaited() { await V; }",
  switchCase: "export function switchCase(x: string) { switch (x) { case V: return 1; } return 0; }",
  tested: "export function tested() { if (V) { return 1; } return 0; }",
  thrown: "export function thrown() { throw V; }",
};

const NO_READS = [
  "export function localConst() { const V = 'x'; return `${V}` + V; }",
  "export function parameter(V: string) { return V === 'x' ? V : `${V}`; }",
  "export function destructured({ V }: { V: string }) { return V + V; }",
  "export function renamed({ a: V }: { a: string }) { return (V); }",
  "export function hoisted(c: boolean) { if (c) { var V = 'x'; } return V + ''; }",
  "export function siblingCase(x: number) { switch (x) { case 1: let V = 'a'; return V; default: V = 'b'; return V + ''; } }",
  "export function localEnum() { enum V { A } return V.A; }",
  "export namespace N { export const V = 'n'; export function inNamespace() { return V + ''; } }",
  "export const held = class V { self() { return [V]; } };",
  "export function key(o: { V: number }) { return { V: o.V }; }",
  "export function typed() { let x: typeof V | undefined; return x; }",
  "export function typedMember() { let x: typeof V.length | undefined; return x; }",
  "export function typedIndex(o: { [V]: string }) { return o; }",
];

const READ_FILES: Record<string, string> = {
  "src/v.ts": "export const V = 'v';\nexport const W = 'w';\n",
  "src/cross.tsx": `import { V } from "./v.ts";\n${Object.values(READS).join("\n")}\n`,
  "src/same.tsx": `const V: string = "v";\n${Object.values(READS).join("\n").replaceAll("export ", "")}\n`,
  "src/none-cross.ts": `import { V } from "./v.ts";\n${NO_READS.join("\n")}\n`,
  "src/none-same.ts": `let V: string = "v";\n${NO_READS.join("\n")}\nfunction target() { V = "x"; (V) = "y"; V += "z"; [V] = ["w"]; ({ V } = { V: "u" }); }\nexport { V };\n`,
  "src/runs.ts": [
    'const RUN_SQL = "SELECT id FROM runs";',
    "export function argument() { return String(RUN_SQL); }",
    "export function returnedSql() { return RUN_SQL; }",
    "export function interpolated() { return `${RUN_SQL} WHERE id = 1`; }",
    "export const { host: HOST } = { host: 'h' };",
    "export function connect() { return `http://${HOST}`; }",
    "",
  ].join("\n"),
  "src/columns.ts": "export const RUN_COLUMNS = ['id', 'state'];\n",
  "src/view.tsx": 'import { RUN_COLUMNS } from "./columns.ts";\nfunction Table(p: { columns: string[] }) { return <i>{p.columns.length}</i>; }\nexport function RunsView() { return <Table columns={RUN_COLUMNS} />; }\n',
};

describe.each(["name-based", "type-based"])("where a variable is read, %s", (strategy) => {
  let project: string;

  beforeAll(async () => {
    project = path.join(scratch, `reads-${strategy}`);
    gitRepo(project, { ".gitignore": ".code-graph/\n", "package.json": '{"type":"module"}\n', "tsconfig.json": '{"compilerOptions":{"jsx":"preserve","allowImportingTsExtensions":true,"noEmit":true}}\n', ...READ_FILES });
    const err: string[] = [];
    const code = await runCli(["index", "--strategy", strategy], { out: () => {}, err: (t) => err.push(t), cwd: project });
    expect([code, errorsOf(err)]).toEqual([0, ""]);
  });

  /** Each function that references the variable `name` of the file `dst`, from the file `src`, sorted. */
  const readers = (src: string, dst: string, name: string): string[] => {
    const db = openGraphDb(project);
    try {
      const rows = db
        .query(
          `SELECT s.qualified_name AS name FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
           WHERE e.layer = ? AND e.kind = 'references' AND s.path = ? AND d.path = ? AND d.qualified_name = ? ORDER BY 1`,
        )
        .all(MAIN_LAYER, src, dst, name) as { name: string }[];
      return rows.map((r) => r.name);
    } finally {
      db.close();
    }
  };

  test("each value position makes one edge from the function that reads an imported variable", () => {
    expect(readers("src/cross.tsx", "src/v.ts", "V")).toEqual(Object.keys(READS).sort());
  });

  test("each value position makes one edge from the function that reads a variable of its own file", () => {
    expect(readers("src/same.tsx", "src/same.tsx", "V")).toEqual(Object.keys(READS).sort());
  });

  test("the card of a const lists the functions of its file that read it, and of a TSX attribute's value the component", async () => {
    const card = async (name: string): Promise<string> => {
      const out: string[] = [];
      expect(await runCli(["symbol", name], { out: (t) => out.push(t), err: () => {}, cwd: project })).toBe(0);
      return out.join("\n");
    };
    const sql = await card("RUN_SQL");
    for (const reader of ["argument", "returnedSql", "interpolated"]) expect(sql).toContain(reader);
    expect(await card("RUN_COLUMNS")).toContain("RunsView");
    expect(await card("HOST")).toContain("connect");
  });

  test("a shadowing name, a property key, an assignment target, a type and an export make no edge", () => {
    expect(readers("src/none-cross.ts", "src/v.ts", "V")).toEqual([]);
    expect(readers("src/none-same.ts", "src/none-same.ts", "V")).toEqual([]);
  });
});

// A member read and not called is proven as a call of it written there is. Each function is named by
// what it reads; `typed` marks what only the TypeScript compiler proves, as it does for the call.
const MEMBER_FILES: Record<string, string> = {
  "src/shop.ts": [
    "export class Shelf { restock() {} }",
    "export class Shop {",
    "  private shelf = new Shelf();",
    "  closed = false;",
    "  onArgument() {}",
    "  onBound() {}",
    "  onHeld() {}",
    "  onArrow = () => {};",
    "  onCalled() {}",
    "  onAssigned() {}",
    "  onLoose() {}",
    "  onKeyed() {}",
    "  get total() { return 1; }",
    "  static make() {}",
    "  argument(el: { on(n: string, f: () => void): void }) { el.on('x', this.onArgument); el.on('y', this.onArgument); }",
    "  bound() { return this.onBound.bind(this); }",
    "  held() { return { open: this.onHeld }; }",
    "  arrow() { return [this.onArrow]; }",
    "  getter() { return `${this.total}`; }",
    "  ofField() { return this.shelf.restock; }",
    "  called() { this.onCalled(); (this.onCalled)(); }",
    "  assigned(f: () => void) { this.onAssigned = f; }",
    "  plainField() { return this.closed; }",
    "  classOf() { return this.constructor; }",
    "}",
    "export function parameter(shop: Shop) { return shop.onArgument; }",
    "export function made() { const shop = new Shop(); return shop.onArgument; }",
    "export function ofClass() { return Shop.make; }",
    "export function loose(shop: any) { return shop.onLoose; }",
    "export function keyed(shop: Shop) { return shop['onKeyed']; }",
    "export const closed = () => 1;",
    "",
  ].join("\n"),
  "src/result.js": "export class Result { constructor(done) { this.done = done; } isDone() { return !!this.done; } static done() { return new Result(true); } }\n",
  "src/consts.ts": "export const COLUMNS = ['id'];\nexport const SQL = 'SELECT id FROM runs';\n",
  "src/index.ts": "export { COLUMNS, SQL } from './consts.ts';\n",
  "src/view.tsx": [
    "import { COLUMNS, SQL } from './index.ts';",
    "import * as consts from './consts.ts';",
    "function Table(p: { columns: string[] }) { return <i>{p.columns.length}</i>; }",
    "export function attribute() { return <Table columns={COLUMNS} />; }",
    "export function template() { return `${SQL} WHERE id = 1`; }",
    "export function namespaced() { return `${consts.SQL} WHERE id = 1`; }",
    "",
  ].join("\n"),
};

describe.each(["name-based", "type-based"])("a member read as a value, %s", (strategy) => {
  let project: string;

  beforeAll(async () => {
    project = path.join(scratch, `members-${strategy}`);
    gitRepo(project, { ".gitignore": ".code-graph/\n", "package.json": '{"type":"module"}\n', "tsconfig.json": '{"compilerOptions":{"jsx":"preserve","allowJs":true,"allowImportingTsExtensions":true,"noEmit":true}}\n', ...MEMBER_FILES });
    const err: string[] = [];
    const code = await runCli(["index", "--strategy", strategy], { out: () => {}, err: (t) => err.push(t), cwd: project });
    expect([code, errorsOf(err)]).toEqual([0, ""]);
  });

  const ask = <T>(answer: (db: ReturnType<typeof openGraphDb>) => T): T => {
    const db = openGraphDb(project);
    try {
      return answer(db);
    } finally {
      db.close();
    }
  };
  /** Each edge of `kind` out of a symbol of `file`, as "reader > target", one line per edge, sorted. */
  const edgesOf = (kind: string, file: string): string[] =>
    ask((db) =>
      (
        db
          .query(
            `SELECT s.qualified_name || ' > ' || d.qualified_name AS edge FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
             WHERE e.layer = ? AND e.kind = ? AND s.path = ? ORDER BY 1`,
          )
          .all(MAIN_LAYER, kind, file) as { edge: string }[]
      ).map((r) => r.edge),
    );
  const typed = strategy === "type-based";

  test("a method, an accessor and a function in a field are read through this, a typed receiver and their class", () => {
    expect(edgesOf("references", "src/shop.ts")).toEqual(
      [
        "Shop.argument > Shop.onArgument",
        "Shop.arrow > Shop.onArrow",
        "Shop.bound > Shop.onBound",
        "Shop.getter > Shop.total",
        "Shop.held > Shop.onHeld",
        "Shop.ofField > Shelf.restock",
        "made > Shop.onArgument",
        "ofClass > Shop",
        "ofClass > Shop.make",
        "parameter > Shop.onArgument",
        ...(typed ? ["keyed > Shop.onKeyed"] : []),
      ].sort(),
    );
  });

  test("a call keeps its own edge alone, and a static method is no field of its name", () => {
    expect(edgesOf("calls", "src/shop.ts")).toEqual(["Shop.called > Shop.onCalled", "Shop.called > Shop.onCalled"]);
    expect(edgesOf("references", "src/result.js")).toEqual([]);
  });

  test("a constant is read as a JSX attribute's value and in a template string through a file that re-exports it", () => {
    expect(edgesOf("references", "src/view.tsx")).toEqual(["attribute > COLUMNS", "namespaced > SQL", "template > SQL"]);
  });

  test("a method read is not unused; one read on no proof is listed with that use counted, and the class's own data counts for none", () => {
    const unused = new Map(ask((db) => deadCode(db, MAIN_LAYER, { category: "unused", limit: 200 })).rows.map((r) => [r.qualifiedName, r.unresolvedSameName]));
    for (const read of ["onArgument", "onBound", "onHeld", "onArrow", "total", "make"]) expect(unused.has(`Shop.${read}`), read).toBe(false);
    expect(unused.has("Shelf.restock")).toBe(false);
    expect(unused.get("Shop.onLoose")).toBe(1);
    expect(unused.get("Shop.onAssigned")).toBe(0);
    expect(unused.get("closed")).toBe(0);
    expect(unused.get("Shop.onKeyed")).toBe(typed ? undefined : 1);
  });
});

// A read whose receiver is known is settled when the member holds no function: it is no use of a method
// that shares its name. One whose receiver nothing proves, or whose member may hold a function, is
// kept with no target, as an unresolved call is.
const READERS = 60;
const SETTLED_FILES: Record<string, string> = {
  "src/job.ts": "export class Job { status() { return 1; } }\nexport class Opener { onOpen() {} loose() {} }\nexport class Tagged { tag() {} }\n",
  "src/reply.ts": "export type State = 'on' | 'off';\nexport interface Reply { status: number; loose: any; onOpen: () => void; late?: State }\nexport class Ticket { constructor(readonly note: string) {} status = 'new'; }\nexport class Pass extends Ticket {}\n",
  "src/a.ts": [
    "import { Pass, type Reply, Ticket } from './reply.ts';",
    "interface Own { status: string[] | null }",
    "enum Phase { status }",
    ...Array.from({ length: 30 }, (_, i) => `export function read${i}(a: Reply) { return a.status; }`),
    "export function own(a: Own) { return a.status; }",
    "export function ticket(a: Ticket) { return a.status; }",
    "export function pass(a: Pass) { return a.status; }",
    "export function phase() { return Phase.status; }",
    "export function opens(a: Reply) { return a.onOpen; }",
    "export function anything(a: Reply) { return a.loose; }",
    "",
  ].join("\n"),
  // Only the compiler knows the type of these receivers.
  "src/typed.ts": [
    "import type { Reply, Ticket } from './reply.ts';",
    "import type { Job } from './job.ts';",
    "export function either(a: Reply | Ticket) { return a.status; }",
    "export function outside(a: Response) { return a.status; }",
    "export function counted(a: Record<string, number>) { return a.status; }",
    "export function literal() { const a = { status: 1 }; return a.status; }",
    "export function made(a: Pick<Reply, 'status'>) { return a.status; }",
    "export function maybe(a: Reply | Job) { return a.status; }",
    "export function missing(a: string[]) { return a.loose; }",
    "interface Handler extends Function { note: string }",
    "interface Deep<T> extends Handler { of: T }",
    "export function tagFunction(a: { tag: Function & { note: string } }) { return a.tag; }",
    "export function tagHandler(a: { tag: Handler }) { return a.tag; }",
    "export function tagDeep(a: { tag: Deep<string> }) { return a.tag; }",
    "export function tagOpen<T>(a: { tag: T & { displayName?: string } }) { return a.tag; }",
    // No function is one of these.
    "export function tagData(a: { tag: { x: number } & { y: number } }) { return a.tag; }",
    "export function tagBrand(a: { tag: string & { brand: 1 } }) { return a.tag; }",
    "export function tagText<T>(a: { tag: T & string }) { return a.tag; }",
    "export function tagBound<T extends { x: number }>(a: { tag: T & { y: number } }) { return a.tag; }",
    "",
  ].join("\n"),
  "src/late.ts": "export function late(job: any) { return job.status(); }\n",
  // A name many functions read on no proof, and one calls, in the file that comes last.
  "src/many.ts": ["export class Sheet { close() {} }", ...Array.from({ length: READERS }, (_, i) => `export function many${i}(a: any) { return a.close; }`), ""].join("\n"),
  "src/zlast.ts": "export function zlast(a: any) { a.close(); }\n",
};

describe.each(["name-based", "type-based"])("a read of a member that is known, %s", (strategy) => {
  const typed = strategy === "type-based";
  const TYPED_ONLY = ["either", "outside", "counted", "literal", "made"];
  let project: string;
  let first: string;
  let second: string;

  beforeAll(async () => {
    project = path.join(scratch, `settled-${strategy}`);
    first = gitRepo(project, { ".gitignore": ".code-graph/\n", "package.json": '{"type":"module"}\n', "tsconfig.json": '{"compilerOptions":{"strict":true,"allowImportingTsExtensions":true,"noEmit":true}}\n', ...SETTLED_FILES });
    const err: string[] = [];
    const code = await runCli(["index", "--strategy", strategy], { out: () => {}, err: (t) => err.push(t), cwd: project });
    expect([code, errorsOf(err)]).toEqual([0, ""]);
    second = commitFiles(project, { "src/job.ts": "export class Job {}\nexport class Opener {}\n", "src/many.ts": SETTLED_FILES["src/many.ts"]!.replace("close() {}", "") }, "second");
  });

  const ask = <T>(answer: (db: ReturnType<typeof openGraphDb>) => T): T => {
    const db = openGraphDb(project);
    try {
      return answer(db);
    } finally {
      db.close();
    }
  };
  const unresolvedOf = (name: string): { count: number; sample: string[] } => {
    const { unresolved } = ask((db) => lookupSymbol(db, MAIN_LAYER, name)).cards[0]!;
    return { count: unresolved.count, sample: unresolved.sample.map((r) => r.qualifiedName) };
  };

  test("the card of a method counts the one unproven call of its name, and no read of data", () => {
    const { count, sample } = unresolvedOf("Job.status");
    // By name the types only the compiler knows stay unproven.
    expect([...sample].sort()).toEqual(typed ? ["late"] : ["late", "maybe", ...TYPED_ONLY].sort());
    expect(count).toBe(sample.length);
    expect(sample[0]).toBe("late");
  });

  test("the dead-code listing and diff count that call alone", async () => {
    const rows = ask((db) => deadCode(db, MAIN_LAYER, { limit: 200 })).rows;
    const expected = typed ? 1 : 2 + TYPED_ONLY.length;
    // `maybe` reads Job.status, which the compiler proves.
    expect(rows.find((r) => r.qualifiedName === "Job.status")?.unresolvedSameName).toBe(typed ? undefined : expected);
    const out: string[] = [];
    expect(await runCli(["diff", first, second, "--json", "--strategy", strategy], { out: (t) => out.push(t), err: () => {}, cwd: project })).toBe(0);
    const removed = (JSON.parse(out.join("\n")) as { removed: { items: { symbol: { qualifiedName: string }; unresolved: { total: number; items: { qualifiedName: string }[] } }[] } }).removed.items;
    const status = removed.find((r) => r.symbol.qualifiedName === "Job.status")!;
    expect(status.unresolved.total).toBe(expected);
    expect(status.unresolved.items[0]!.qualifiedName).toBe("late");
    const close = removed.find((r) => r.symbol.qualifiedName === "Sheet.close")!;
    expect([close.unresolved.total, close.unresolved.items[0]!.qualifiedName]).toEqual([READERS + 1, "zlast"]);
  });

  test("a member that holds a function, or anything, may be the method, so its read is kept", () => {
    expect(unresolvedOf("Opener.onOpen")).toEqual({ count: 1, sample: ["opens"] });
    // An array declares no `loose`, so nothing proves what `missing` reads.
    expect(unresolvedOf("Opener.loose")).toEqual({ count: 2, sample: ["anything", "missing"] });
  });

  test("a type that extends Function, or meets a type parameter with no bound, may hold a function", () => {
    const { sample } = unresolvedOf("Tagged.tag");
    const kept = ["tagDeep", "tagFunction", "tagHandler", "tagOpen"];
    expect([...sample].sort()).toEqual(typed ? kept : [...kept, "tagBound", "tagBrand", "tagData", "tagText"].sort());
  });

  test("in a sample that is cut, calls come before reads", () => {
    const { count, sample } = unresolvedOf("Sheet.close");
    expect(count).toBe(READERS + 1);
    expect(sample.length).toBeLessThan(count);
    expect(sample.slice(0, 2)).toEqual(["zlast", "many0"]);
  });
});

// An accessor with a getter and a setter is two methods of one name: a read runs the getter, and the
// two are used or unused as one.
const ACCESSOR_FILES: Record<string, string> = {
  "src/pair.ts": [
    "export class Pair { get v() { return 1; } set v(x) {} useV() { return this.v; } }",
    "export class Split {",
    "  set w(x: number) {}",
    "  get w() { return 1; }",
    "  static get w() { return 2; }",
    "  static set w(x: number) {}",
    "}",
    "export class Spread {",
    "  get u() { return 1; }",
    "  set u(x: number) { if (x !== this.u) this.u = x; }",
    "  static u() {}",
    "}",
    "export class Below extends Pair { useBase() { return this.v; } }",
    "export class Alone {",
    "  get only() { return 1; }",
    "  set only(x: number) { if (x !== this.only) this.write(x); }",
    "  write(x: number) { this.only = x; }",
    "}",
    "export class Twice { get t() { return 1; } set t(x: number) {} plain() {} }",
    "export function readV(p: Pair) { return p.v; }",
    "export function writeT(p: Twice) { p.t = 1; }",
    "export function splitW(p: Split) { return p.w; }",
    "",
  ].join("\n"),
};

describe.each(["name-based", "type-based"])("an accessor with a getter and a setter, %s", (strategy) => {
  const typed = strategy === "type-based";
  let project: string;

  beforeAll(async () => {
    project = path.join(scratch, `accessor-${strategy}`);
    gitRepo(project, { ".gitignore": ".code-graph/\n", "package.json": '{"type":"module"}\n', "tsconfig.json": '{"compilerOptions":{"strict":true,"noEmit":true}}\n', ...ACCESSOR_FILES });
    const err: string[] = [];
    const code = await runCli(["index", "--strategy", strategy], { out: () => {}, err: (t) => err.push(t), cwd: project });
    expect([code, errorsOf(err)]).toEqual([0, ""]);
  });

  const ask = <T>(answer: (db: ReturnType<typeof openGraphDb>) => T): T => {
    const db = openGraphDb(project);
    try {
      return answer(db);
    } finally {
      db.close();
    }
  };

  test("a read has an edge to the getter, and an assignment has none", () => {
    const edges = ask((db) =>
      db
        .query(
          `SELECT s.qualified_name AS reader, d.signature AS target FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
           WHERE e.layer = ? AND e.kind = 'references' AND d.kind = 'method' ORDER BY 1, 2`,
        )
        .all(MAIN_LAYER) as { reader: string; target: string }[],
    ).map((e) => `${e.reader} > ${e.target}`);
    expect(edges).toEqual(
      [
        "Alone.only > get only()",
        "Below.useBase > get v()",
        "Pair.useV > get v()",
        "readV > get v()",
        // By name a static accessor and an object's of one name are not told apart.
        ...(typed ? ["Spread.u > get u()", "splitW > get w()"] : []),
      ].sort(),
    );
  });

  test("the pair is unused when neither half is used from outside it, and used when one is", () => {
    const unused = ask((db) => deadCode(db, MAIN_LAYER, { category: "unused", limit: 200 })).rows.map((r) => r.qualifiedName);
    expect(unused).not.toContain("Pair.v");
    expect(unused.filter((name) => name === "Alone.only")).toHaveLength(2);
    expect(unused.filter((name) => name === "Twice.t")).toHaveLength(2);
    // The static pair of the name is one of its own, which nothing reads.
    expect(unused.filter((name) => name === "Split.w")).toHaveLength(typed ? 2 : 4);
  });
});

// The two halves are told by their syntax, whatever holds the accessor and whatever stands before its name.
const HELD_ACCESSOR_FILES: Record<string, string> = {
  "src/ref.ts": [
    "export function makeRef() { let held = 1; return { get value() { return held; }, set value(x) { held = x; } }; }",
    "export function useRef() { const r = makeRef(); r.value = 2; return r.value; }",
    "export function makeIdle() { const held = { get idle() { return 1; }, set idle(x: number) {} }; return 1; }",
    "export function makeOwn() { const held = { get own() { return 1; }, set own(x: number) { if (x !== this.own) this.own = x; } }; return 1; }",
    "export function makeNamed() {",
    "  return {",
    "    get 'named'() { return 1; },",
    "    set ['named'](x: number) {},",
    "  };",
    "}",
    "export function useNamed() { const r = makeNamed(); return r.named; }",
    "",
  ].join("\n"),
  "src/decorated.js": [
    "export const input = (options) => (value) => value;",
    "export class A {",
    "  @input() get jv() { return 1; }",
    "  @input() set jv(x) {}",
    "  @input({ alias: 'set (x' }) @input() get both() { return 1; }",
    "  @input() set both(x) {}",
    "  @input() static get both() { return 1; }",
    "  @input() static set both(x) {}",
    "  @input() get idle() { return 1; }",
    "  @input() set idle(x) {}",
    "  @input() get own() { return 1; }",
    "  @input() set own(x) { if (x !== this.own) this.own = x; }",
    "}",
    "export function readA() { const a = new A(); return [a.jv, a.both]; }",
    "",
  ].join("\n"),
};

test("an accessor of an object literal, and a decorated one, is used or unused as a pair by type", async () => {
  const project = path.join(scratch, "accessor-held");
  const tsconfig = '{"compilerOptions":{"strict":true,"noEmit":true,"allowJs":true}}\n';
  gitRepo(project, { ".gitignore": ".code-graph/\n", "package.json": '{"type":"module"}\n', "tsconfig.json": tsconfig, ...HELD_ACCESSOR_FILES });
  const err: string[] = [];
  const code = await runCli(["index", "--strategy", "type-based"], { out: () => {}, err: (t) => err.push(t), cwd: project });
  expect([code, errorsOf(err)]).toEqual([0, ""]);
  const db = openGraphDb(project);
  try {
    const { rows } = deadCode(db, MAIN_LAYER, { category: "unused", limit: 200 });
    const halves = rows.filter((r) => !/^(make|use|read)/.test(r.qualifiedName) || r.qualifiedName.includes("."));
    // Of `both`, the two listed are the static pair, which nothing reads.
    expect(halves.map((r) => `${r.path}:${r.line} ${r.qualifiedName}`).sort()).toEqual([
      "src/decorated.js:10 A.idle",
      "src/decorated.js:11 A.own",
      "src/decorated.js:12 A.own",
      "src/decorated.js:7 A.both",
      "src/decorated.js:8 A.both",
      "src/decorated.js:9 A.idle",
      "src/ref.ts:3 idle",
      "src/ref.ts:3 idle",
      "src/ref.ts:4 own",
      "src/ref.ts:4 own",
    ]);
  } finally {
    db.close();
  }
});

// Python reads a name by the same rule, its scopes Python's own. Each
// position is read in the file that binds the name, through `from conf import V`, and through
// `from conf import V as R`; the function of each case is named by its key.
const PY_READS: Record<string, string> = {
  argument: "def argument(): return str(V)",
  keyword_value: "def keyword_value(): return dict(a=V)",
  splat: "def splat(): return dict(*V)",
  double_splat: "def double_splat(): return dict(**V)",
  operand: "def operand(): return 'a' + V",
  negated: "def negated(): return not V",
  either: "def either(x): return x or V",
  compared: "def compared(x): return x == V",
  contained: "def contained(x): return x in V",
  returned: "def returned(): return V",
  returned_pair: "def returned_pair(): return 1, V",
  yielded: "def yielded(): yield V",
  yielded_from: "def yielded_from(): yield from V",
  awaited: "async def awaited(): await V",
  raised: "def raised(): raise V",
  asserted: "def asserted(x): assert x, V",
  assigned: "def assigned():\n    x = V\n    return x",
  chained: "def chained():\n    x = y = V\n    return x, y",
  annotated_value: "def annotated_value():\n    x: str = V\n    return x",
  added: "def added(x):\n    x += V\n    return x",
  walrus_value: "def walrus_value():\n    if (x := V): return x",
  list_element: "def list_element(): return [V]",
  tuple_element: "def tuple_element(): return (V, 1)",
  set_element: "def set_element(): return {V}",
  dict_key: "def dict_key(): return {V: 1}",
  dict_value: "def dict_value(): return {'a': V}",
  hole: "def hole(): return f'a {V}'",
  hole_format: "def hole_format(x): return f'{x:{V}}'",
  hole_pair: "def hole_pair(): return f'{V, 1}'",
  condition: "def condition():\n    if V: return 1",
  elif_condition: "def elif_condition(x):\n    if x: return 1\n    elif V: return 2",
  while_condition: "def while_condition():\n    while V: pass",
  ternary: "def ternary(x): return 1 if V else x",
  iterable: "def iterable():\n    for x in V: print(x)",
  comprehension_iterable: "def comprehension_iterable(): return [x for x in V]",
  comprehension_element: "def comprehension_element(xs): return [V for x in xs]",
  comprehension_condition: "def comprehension_condition(xs): return {x for x in xs if V}",
  own_iterable: "def own_iterable(): return [V for V in V]",
  attribute_object: "def attribute_object(): return V.size",
  method_receiver: "def method_receiver(): return V.upper()",
  subscript_object: "def subscript_object(): return V[0]",
  subscript_index: "def subscript_index(x): return x[V]",
  slice_bound: "def slice_bound(x): return x[1:V]",
  written_item: "def written_item(): V[0] = 1",
  written_attribute: "def written_attribute(): V.size = 1",
  deleted_item: "def deleted_item(): del V[0]",
  managed: "def managed():\n    with V: pass",
  managed_as: "def managed_as():\n    with V as f: return f",
  caught: "def caught():\n    try: pass\n    except V: pass",
  matched: "def matched():\n    match V:\n        case _: return 1",
  case_value: "def case_value(x):\n    match x:\n        case V.size: return 1",
  case_class: "def case_class(x):\n    match x:\n        case V(): return 1",
  case_guard: "def case_guard(x):\n    match x:\n        case y if V: return y",
  parenthesized: "def parenthesized(): return (V)",
  declared_global: "def declared_global():\n    global V\n    return V",
  used_in_class: "class used_in_class:\n    size = V",
  past_class_name: "def past_class_name():\n    class Inner:\n        V = 1\n        def get(self): return 1\n    return V, Inner",
  metaclass_like: "def metaclass_like():\n    class Inner(metaclass=V): pass\n    return Inner",
  local_default: "def local_default():\n    def inner(V=V): return 1\n    return inner()",
  decorator_argument: "def decorator_argument(wrap):\n    @wrap(V)\n    def inner(): return 1\n    return inner()",
};

const PY_NO_READS = [
  // Uses that have an edge already, or name nothing.
  "def callee(): return V()",
  "def callee_in_parentheses(): return (V)()",
  "def decorated():\n    @V\n    def inner(): return 1\n    return inner()",
  "def decorated_dotted():\n    @V.start\n    def inner(): return 1\n    return inner()",
  "def based():\n    class Inner(V): pass\n    return Inner",
  "def annotated(x: V, *y: V, z: list[V] = None) -> V:\n    w: V = x\n    return w, y, z",
  "def keyword_name(): return dict(V=1)",
  "def keyword_pattern(x):\n    match x:\n        case dict(V=1): return 1",
  "def imported():\n    import V.part\n    return 1",
  "def attribute_name(x): return x.V",
  // Names Python binds nearer than the module.
  "def parameter(V): return V",
  "def parameter_default(V=1): return V",
  "def parameter_typed(V: int, *a): return V",
  "def parameter_splat(*V): return V",
  "def parameter_double_splat(**V): return V",
  "def local():\n    V = 1\n    return V",
  "def local_after():\n    print(V)\n    V = 1",
  "def local_annotated():\n    V: int\n    return V",
  "def local_added():\n    V += 1",
  "def unpacked(x):\n    a, (V, *b) = x\n    return V, a, b",
  "def unpacked_rest(x):\n    a, *V = x\n    return V, a",
  "def looped(x):\n    for V in x: print(V)",
  "def opened(x):\n    with x as V: return V",
  "def opened_pair(x):\n    with x as (a, V): return V, a",
  "def caught_as():\n    try: pass\n    except OSError as V: return V",
  "def walrus(x):\n    if (V := x): return V",
  "def nested_def():\n    def V(): return 1\n    return V",
  "def nested_class():\n    class V: pass\n    return V",
  "def local_import():\n    import V\n    return V",
  "def deleted():\n    del V\n    return V",
  "def outer_local():\n    V = 1\n    def inner(): return V\n    return inner()",
  "def in_nonlocal():\n    V = 1\n    def inner():\n        nonlocal V\n        V = 2\n        return V\n    return inner()",
  "def comprehension(x): return [V for V in x]",
  "def comprehension_pair(x): return {k: V for k, V in x}",
  "def generator(x): return sum(V for V in x if V)",
  "def lambda_parameter(): return lambda V: V",
  "class body:\n    V = 1\n    size = V",
  "def walrus_in_comprehension(x):\n    y = [V := a for a in x]\n    return V, y",
  "def walrus_in_condition(x): return any((V := a) for a in x) and V",
  "def walrus_in_nested(x):\n    y = [[(V := b) for b in a] for a in x]\n    return V, y",
  "def walrus_in_default():\n    def inner(a=(V := 1)): return a\n    return V, inner",
  "def walrus_in_lambda(): return lambda x: ([V := a for a in x], V)",
  "def captured(x):\n    match x:\n        case V: return V",
  "def captured_in_list(x):\n    match x:\n        case [a, V]: return V, a",
  "def captured_rest(x):\n    match x:\n        case [a, *V]: return V, a",
  "def captured_mapping(x):\n    match x:\n        case {'a': V}: return V",
  "def captured_mapping_rest(x):\n    match x:\n        case {'a': 1, **V}: return V",
  "def captured_as(x):\n    match x:\n        case (1 | 2) as V: return V",
  "def captured_in_class(x):\n    match x:\n        case dict(a=V): return V",
  "def captured_positional(x):\n    match x:\n        case int(V): return V",
  "def type_parameter[V](x): return V",
  "def type_parameter_bound[V: int](x): return V",
  "def type_parameter_many[*V](x): return V",
  "class generic[V]:\n    size = V\n    def get(self): return V",
  "def aliased():\n    type V = int\n    return V",
];

const PY_NAMES = "from conf import V\n";
const renamed = (text: string): string => text.replace(/\bV\b/g, "R");
const PY_READ_FILES: Record<string, string> = {
  "conf.py": [
    "V = 'v'",
    "TWICE = 1",
    "TWICE = 2",
    "def handler(): return 1",
    "class Shape: pass",
    "try:",
    "    from missing import EITHER",
    "except ImportError:",
    "    EITHER = None",
    "",
  ].join("\n"),
  "cross.py": `${PY_NAMES}${Object.values(PY_READS).join("\n")}\n`,
  "alias.py": `from conf import V as R\n${Object.values(PY_READS).map(renamed).join("\n")}\n`,
  "same.py": `V = 'v'\n${Object.values(PY_READS).join("\n")}\n`,
  "none_cross.py": `${PY_NAMES}${PY_NO_READS.join("\n")}\n`,
  "none_alias.py": `from conf import V as R\n${PY_NO_READS.map(renamed).join("\n")}\n`,
  "none_same.py": `V = 'v'\n${PY_NO_READS.join("\n")}\ndef writes():\n    global V\n    V = 1\n    del V\n    V += 1\n`,
  "holders.py": [
    "from conf import handler, Shape as Form",
    "from typing import TYPE_CHECKING, overload",
    "if TYPE_CHECKING:",
    "    from conf import V",
    "def own(): return 1",
    "TABLE = {'a': own, 'b': handler, 'c': Form, 'd': own}",
    "def with_default(x=own): return x",
    "def later():",
    "    from conf import V as late",
    "    return late, V",
    "@overload",
    "def many(x: int): ...",
    "@overload",
    "def many(x: str): ...",
    "def many(x): return x",
    "def reads_many(): return [many]",
    "count = 0",
    "def bump():",
    "    global count",
    "    count = count + 1",
    "",
  ].join("\n"),
  "twice.py": "from conf import TWICE\ndef reads_twice(): return TWICE\n",
  // Names no one binding proves.
  "unproven.py": [
    "from conf import EITHER, V as SWAPPED",
    "from os import sep",
    "try:",
    "    from conf import V",
    "except ImportError:",
    "    V = None",
    "try:",
    "    from conf import V as R",
    "except ImportError:",
    "    from os import sep as R",
    "again = 1",
    "again = 2",
    "grown = 1",
    "grown += 1",
    "def replaced(): return 1",
    "def install(x):",
    "    global replaced, SWAPPED",
    "    replaced = SWAPPED = x",
    "[drawn := x for x in 'ab']",
    "drawn = 1",
    "def reads(): return [EITHER, SWAPPED, sep, V, R, again, grown, replaced, drawn, unknown]",
    "",
  ].join("\n"),
  // A package's name is its own before it is a submodule's.
  "pkg/__init__.py": "from .shapes import Square\nfrom .shapes import make as build\nfrom .stars import *\nfrom .fast import SPEED\ntry:\n    from .slow import SPEED\nexcept ImportError:\n    pass\n",
  "pkg/shapes.py": "class Square: pass\ndef make(): return 1\n",
  "pkg/stars.py": "SKY = 1\n",
  "pkg/fast.py": "SPEED = 2\n",
  "pkg/slow.py": "SPEED = 1\n",
  "pkg/palette.py": "palette = {}\n",
  "pkg/user.py": "from . import Square, build as construct, SKY, SPEED, palette\ndef reads_package(): return [Square, construct, SKY]\ndef reads_unproven(): return [SPEED, palette, palette.palette]\n",
};

describe.each(["name-based", "type-based"])("where Python reads a name, %s", (strategy) => {
  let project: string;

  beforeAll(async () => {
    project = path.join(scratch, `python-reads-${strategy}`);
    gitRepo(project, { ".gitignore": ".code-graph/\n", ...PY_READ_FILES });
    const err: string[] = [];
    const code = await runCli(["index", "--strategy", strategy], { out: () => {}, err: (t) => err.push(t), cwd: project });
    expect([code, errorsOf(err)]).toEqual([0, ""]);
  });

  /** Each `references` edge out of the file `src`, as `[reader, target's file, target]`, sorted. */
  const references = (src: string): string[][] => {
    const db = openGraphDb(project);
    try {
      const rows = db
        .query(
          `SELECT s.qualified_name AS name, d.path, d.qualified_name AS target FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
           WHERE e.layer = ? AND e.kind = 'references' AND s.path = ? ORDER BY 1, 2, 3`,
        )
        .all(MAIN_LAYER, src) as { name: string; path: string; target: string }[];
      return rows.map((r) => [r.name, r.path, r.target]);
    } finally {
      db.close();
    }
  };

  test.each([
    ["cross.py", "conf.py"],
    ["alias.py", "conf.py"],
    ["same.py", "same.py"],
  ])("each value position of %s makes one edge from its reader to the module's variable", (src, dst) => {
    // Two of the readers return a class of their own too.
    const own = ["metaclass_like", "past_class_name"].map((name) => [name, src, "Inner"]);
    expect(references(src)).toEqual([...Object.keys(PY_READS).map((name) => [name, dst, "V"]), ...own].sort());
  });

  test.each(["none_cross.py", "none_alias.py", "none_same.py"])("a use that is no read and a shadowed name make no edge to the module's variable in %s", (src) => {
    // What is read there is a function or a class inside the reader, under the name `V` or another.
    const name = src === "none_alias.py" ? "R" : "V";
    expect(references(src)).toEqual([
      ["based", src, "Inner"],
      ["nested_class", src, name],
      ["nested_def", src, name],
      ["walrus_in_default", src, "inner"],
    ]);
    const db = openGraphDb(project);
    try {
      const kinds = db.query("SELECT DISTINCT d.kind FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND e.kind = 'references' AND s.path = ? ORDER BY 1").all(MAIN_LAYER, src);
      expect(kinds).toEqual([{ kind: "function" }, { kind: "type" }]);
    } finally {
      db.close();
    }
  });

  test("a function and a class are read as a variable is, once per reader, a default's by the code around the function", () => {
    expect(references("holders.py")).toEqual([
      ["TABLE", "conf.py", "Shape"],
      ["TABLE", "conf.py", "handler"],
      ["TABLE", "holders.py", "own"],
      ["bump", "holders.py", "count"],
      ["holders.py", "holders.py", "own"],
      ["later", "conf.py", "V"],
      ["reads_many", "holders.py", "many"],
    ]);
  });

  test("a name bound twice, by an import and by a value, or rebound through `global` makes no edge", () => {
    expect(references("unproven.py")).toEqual([]);
  });

  test("a variable another module assigns twice is one symbol, which its importer reads", () => {
    expect(references("twice.py")).toEqual([["reads_twice", "conf.py", "TWICE"]]);
  });

  test("a name a package gives is followed to its declaration, and a submodule is no value of its name", () => {
    expect(references("pkg/user.py")).toEqual([
      ["reads_package", "pkg/shapes.py", "Square"],
      ["reads_package", "pkg/shapes.py", "make"],
      ["reads_package", "pkg/stars.py", "SKY"],
      // `palette.palette` is the name the submodule holds.
      ["reads_unproven", "pkg/palette.py", "palette"],
    ]);
  });

  test("an unproven read is no edge and is not counted as unresolved", () => {
    const db = openGraphDb(project);
    try {
      expect(db.query("SELECT count(*) AS n FROM edges WHERE layer = ? AND kind = 'references' AND dst_id IS NULL").get(MAIN_LAYER)).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});

describe("a call of a name Python binds nearer than the module", () => {
  test.each([
    ["`:=` in a comprehension", "def use(xs):\n    [go := x for x in xs]\n    return go()"],
    ["a `match` capture", "def use(x):\n    match x:\n        case [go]: return go()"],
    ["`del`", "def use():\n    del go\n    return go()"],
    ["a type parameter", "def use[go](x): return go()"],
  ])("%s is no call of the module's function", async (_, use) => {
    const project = mkdtempSync(path.join(scratch, "python-calls-"));
    gitRepo(project, { ".gitignore": ".code-graph/\n", "a.py": `def go(): return 1\n${use}\ndef plain(): return go()\n` });
    expect(await runCli(["index", "--strategy", "name-based"], { out: () => {}, err: () => {}, cwd: project })).toBe(0);
    const db = openGraphDb(project);
    try {
      const callers = db
        .query("SELECT s.qualified_name AS name FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND e.kind = 'calls' AND d.qualified_name = 'go'")
        .all(MAIN_LAYER);
      expect(callers).toEqual([{ name: "plain" }]);
    } finally {
      db.close();
    }
  });
});

// A name reached through an imported module, `conf.RATE`: a read, a call and a call of a class, for
// each form of import. The reader of each case is named by its form.
const MODULE_FORMS: Record<string, readonly [statement: string, module: string]> = {
  plain: ["import shop.conf", "shop.conf"],
  alias: ["import shop.conf as c", "c"],
  top: ["import rates", "rates"],
  top_alias: ["import rates as r", "r"],
  from_package: ["from shop import conf", "conf"],
  from_package_alias: ["from shop import conf as c", "c"],
  no_init: ["import tools.conf", "tools.conf"],
  no_init_from: ["from tools import conf", "conf"],
  whole_package: ["import shop", "shop.conf"],
  two_submodules: ["import shop.conf\nimport shop.other", "shop.conf"],
  given_by_a_module: ["import shop.other", "shop.other.conf"],
  imported_by_a_module: ["from shop import other", "other.loaded"],
};
const MODULE_USES = (m: string): string => `def reads(): return [${m}.RATE, ${m}.RATE]\ndef calls(): return ${m}.total(1)\ndef makes(): return ${m}.Shop()\n`;
const CONF = "RATE = 1\ndef total(x): return x\nclass Shop:\n    LIMIT = 5\n    def make(self): return 1\nclass conf:\n    RATE = 2\n    FLAG = 3\n    def total(self): return 1\n    def flag(self): return 1\n";

const MODULE_FILES: Record<string, string> = {
  "shop/__init__.py": "from .conf import RATE as GIVEN\nfrom .stars import *\nfrom .run import run\ntry:\n    from .conf import RATE as EITHER\nexcept ImportError:\n    EITHER = 1\ndef both(): return 1\ndef named(): return GIVEN\n",
  "shop/conf.py": CONF,
  "shop/stars.py": "SKY = 1\ndef glow(): return 1\n",
  "shop/run.py": "def run(): return 1\n",
  "shop/both.py": "def go(): return 1\n",
  "shop/other.py": "from . import conf\nimport shop.conf as loaded\n",
  "rates.py": CONF,
  "tools/conf.py": CONF,
  ...Object.fromEntries(Object.entries(MODULE_FORMS).map(([form, [statement, module]]) => [`form_${form}.py`, `${statement}\n${MODULE_USES(module)}`])),
  "shop/form_relative.py": `from . import conf\n${MODULE_USES("conf")}`,
  "shop/form_relative_alias.py": `from . import conf as c\n${MODULE_USES("c")}`,
  "form_local.py": "def reads():\n    import shop.conf\n    return shop.conf.RATE\ndef calls():\n    from shop import conf\n    return conf.total(1)\ndef makes():\n    import shop.conf as c\n    return c.Shop()\n",
  "deeper.py": [
    "import rates, shop",
    "from rates import RATE",
    "def attribute(): return rates.RATE.real",
    "def method(): return rates.RATE.bit_length()",
    "def item(): rates.RATE[0] = 1",
    "def class_field(): return rates.Shop.LIMIT",
    "def class_method(): return rates.Shop.make(1)",
    "def writes_class_field(): rates.Shop.LIMIT = 1",
    "def held(x): return isinstance(x, rates.Shop)",
    "def callback(): return [rates.total]",
    "def matched(x):\n    match x:\n        case rates.RATE: return 1",
    "def matched_either(x):\n    match x:\n        case rates.RATE | None: return 1",
    "def matched_class(x):\n    match x:\n        case rates.Shop(): return 1",
    "def both_ways(): return RATE + rates.RATE",
    "def given(): return [shop.GIVEN, shop.SKY, shop.run]",
    "def given_calls(): return shop.glow(), shop.run()",
    "@rates.total\ndef decorated(): return 1",
    "def default(x=rates.RATE): return x",
    "",
  ].join("\n"),
  // Each of these makes no edge through the module.
  "none.py": [
    "import rates, shop, missing",
    "import rates as swapped",
    "try:\n    import rates as twice\nexcept ImportError:\n    twice = None",
    "try:\n    import rates as either\nexcept ImportError:\n    import shop as either",
    "def install(x):\n    global swapped\n    swapped = x",
    "def parameter(rates): return rates.RATE, rates.total(1), rates.Shop()",
    "def local(x):\n    rates = x\n    return rates.RATE, rates.total(1)",
    "def looped(xs): return [rates.RATE for rates in xs]",
    "def around(rates):\n    def inner(): return rates.RATE\n    return inner",
    "def bound_twice(): return twice.RATE, twice.total(1), either.RATE, either.total(1)",
    "def rebound(): return swapped.RATE, swapped.total(1)",
    "def writes():\n    rates.RATE = 1\n    rates.RATE += 1\n    rates.RATE, x = 1, 2\n    del rates.RATE\n    with x as rates.RATE: pass\n    for rates.RATE in x: pass",
    "def annotated(x: rates.Shop) -> rates.Shop:\n    y: rates.Shop = x\n    return y",
    "def of_package(): return missing.RATE, missing.total(1)",
    "def unknown(): return rates.nothing, rates.nothing(1)",
    "def called(): return (rates.total)(1)",
    "def variable(): return rates.RATE()",
    "def submodules(): return shop.conf, shop.both, shop.both(), shop.EITHER",
    "",
  ].join("\n"),
  // A class that shares the module's name is never what the module's name is.
  "shop/same_name.py": "from . import conf\nimport shop.conf as c\ndef from_import(): return conf.FLAG, conf.flag()\ndef aliased(): return c.FLAG, c.flag()\ndef writes(): conf.FLAG = 1\n",
  "conf.py": "class conf:\n    FLAG = 1\n    def flag(self): return 1\n",
  "shop/same_name_twice.py": "try:\n    from shop import conf\nexcept ImportError:\n    conf = None\ntry:\n    import shop.conf as c\nexcept ImportError:\n    c = None\ndef twice(): return conf.FLAG, conf.flag(), c.FLAG, c.flag()\n",
  "same_name.py": "import conf\ndef plain(): return conf.FLAG, conf.flag()\ndef writes(): conf.FLAG = 1\ndef of_class(): return conf.conf.FLAG\n",
};

describe.each(["name-based", "type-based"])("a name reached through an imported Python module, %s", (strategy) => {
  let project: string;
  const named = strategy === "name-based";

  beforeAll(async () => {
    project = path.join(scratch, `python-modules-${strategy}`);
    gitRepo(project, { ".gitignore": ".code-graph/\n", ...MODULE_FILES });
    const err: string[] = [];
    const code = await runCli(["index", "--strategy", strategy], { out: () => {}, err: (t) => err.push(t), cwd: project });
    expect([code, errorsOf(err)]).toEqual([0, ""]);
  });

  type Row = { reader: string; kind: string; target: string | null; name: string; state: string | null; reason: string | null };
  /** Each edge out of the file `src` but its imports, by its reader, its kind and its target. */
  const rowsOf = (src: string): Row[] => {
    const db = openGraphDb(project);
    try {
      return db
        .query(
          `SELECT s.qualified_name AS reader, e.kind, d.path || ':' || d.qualified_name AS target, e.dst_name AS name, e.call_state AS state, e.reason
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
           WHERE e.layer = ? AND s.path = ? AND e.kind != 'imports' ORDER BY 1, 2, 3`,
        )
        .all(MAIN_LAYER, src) as Row[];
    } finally {
      db.close();
    }
  };
  const edgesOf = (src: string, kinds: readonly string[]): string[][] =>
    rowsOf(src).filter((r) => r.target !== null && kinds.includes(r.kind)).map((r) => [r.reader, r.kind, r.target!]);

  const forms: [string, string][] = [
    ...Object.entries(MODULE_FORMS).map(([form]): [string, string] => [`form_${form}.py`, form.startsWith("top") ? "rates.py" : form.startsWith("no_init") ? "tools/conf.py" : "shop/conf.py"]),
    ["shop/form_relative.py", "shop/conf.py"],
    ["shop/form_relative_alias.py", "shop/conf.py"],
    ["form_local.py", "shop/conf.py"],
  ];

  test.each(forms)("%s reads, calls and makes the names of its module", (src, dst) => {
    expect(edgesOf(src, ["references"])).toEqual([["reads", "references", `${dst}:RATE`]]);
    if (!named) return;
    expect(edgesOf(src, ["calls", "instantiates"])).toEqual([
      ["calls", "calls", `${dst}:total`],
      ["makes", "instantiates", `${dst}:Shop`],
    ]);
  });

  test("a longer name reads what the module holds, and a class's field as the class's own name does", () => {
    const reads = (name: string): string[][] => edgesOf("deeper.py", ["references"]).filter((r) => r[0] === name).map((r) => [r[2]!]);
    for (const name of ["attribute", "method", "item", "matched", "matched_either", "both_ways"]) expect([name, reads(name)]).toEqual([name, [["rates.py:RATE"]]]);
    for (const name of ["class_field", "class_method", "writes_class_field", "held", "matched_class"]) expect([name, reads(name)]).toEqual([name, [["rates.py:Shop"]]]);
    expect(reads("callback")).toEqual([["rates.py:total"]]);
    expect(reads("deeper.py")).toEqual([["rates.py:RATE"]]);
    expect(reads("given")).toEqual([["shop/conf.py:RATE"], ["shop/run.py:run"], ["shop/stars.py:SKY"]]);
    expect(edgesOf("deeper.py", ["reads_field", "writes_field"])).toEqual([
      ["class_field", "reads_field", "rates.py:Shop.LIMIT"],
      ["writes_class_field", "writes_field", "rates.py:Shop.LIMIT"],
    ]);
  });

  test("a call through a module is a call and no read, a decorator among them", () => {
    if (named) {
      expect(edgesOf("deeper.py", ["calls"])).toEqual([
        ["class_method", "calls", "rates.py:Shop.make"],
        ["deeper.py", "calls", "rates.py:total"],
        ["given_calls", "calls", "shop/run.py:run"],
        ["given_calls", "calls", "shop/stars.py:glow"],
      ]);
    }
    expect(edgesOf("deeper.py", ["references"]).filter((r) => r[0] === "given_calls")).toEqual([]);
  });

  test("a hidden name, a second binding, a submodule, a target, `del` and an annotation make no edge", () => {
    // `around` returns the function inside it.
    expect(edgesOf("none.py", ["references", "reads_field", "writes_field"])).toEqual([["around", "references", "none.py:inner"]]);
    if (named) expect(edgesOf("none.py", ["calls", "instantiates"])).toEqual([]);
  });

  test("a module is no class of its name", () => {
    for (const src of ["shop/same_name.py", "shop/same_name_twice.py", "same_name.py"]) {
      const edges = edgesOf(src, ["reads_field", "writes_field", "calls", "references"]).filter((r) => r[0] !== "of_class");
      expect([src, edges]).toEqual([src, []]);
    }
    expect(edgesOf("same_name.py", ["reads_field", "references"])).toEqual([
      ["of_class", "reads_field", "conf.py:conf.FLAG"],
      ["of_class", "references", "conf.py:conf"],
    ]);
  });

  test("an unproven read is dropped, and an unproven call is counted with its reason", () => {
    const rows = rowsOf("none.py");
    expect(rows.filter((r) => r.target === null && r.state === null)).toEqual([]);
    const state = (reader: string): (string | null)[][] => rows.filter((r) => r.reader === reader).map((r) => [r.name, r.state, r.reason]);
    if (!named) return;
    expect(state("unknown")).toEqual([["nothing", "unresolved", "no-declaration"]]);
    expect(state("of_package")).toEqual([["total", "external", null]]);
    expect(state("variable")).toEqual([["RATE", "unresolved", null]]);
    expect(state("bound_twice")).toEqual([
      ["total", "unresolved", null],
      ["total", "unresolved", null],
    ]);
  });
});

// A class reached through an imported module, as a base (`class A(conf.Shop)`) and as the holder of
// a method or a class attribute (`conf.Shop.make()`): each gives the edges `Shop` gives after
// `from conf import Shop`.
const CLASS_USES = (shop: string): string =>
  [
    `class Sub(${shop}):`,
    "    def own(self): return self.make(), self.LIMIT, self.grand(), self.nothing()",
    `class Again(${shop}, metaclass=${shop}): pass`,
    `def method(): return ${shop}.make(1), ${shop}.grand(1), ${shop}.nothing(1)`,
    `def attribute(): return ${shop}.LIMIT, ${shop}.nothing`,
    `def writes(): ${shop}.LIMIT = 1`,
    `@${shop}.make\ndef decorated(x: ${shop}) -> ${shop}: return x`,
    "",
  ].join("\n");
const SHOPS = "class Root:\n    def grand(self): return 1\nclass Shop(Root):\n    LIMIT = 5\n    def make(self): return 1\n";
const CLASS_FORMS: Record<string, readonly [through: string, module: string, direct: string]> = {
  plain: ["import shop.conf", "shop.conf", "shop.conf"],
  alias: ["import shop.conf as c", "c", "shop.conf"],
  top: ["import rates", "rates", "rates"],
  top_alias: ["import rates as r", "r", "rates"],
  from_package: ["from shop import conf", "conf", "shop.conf"],
  from_package_alias: ["from shop import conf as c", "c", "shop.conf"],
  no_init: ["import tools.conf", "tools.conf", "tools.conf"],
  no_init_from: ["from tools import conf", "conf", "tools.conf"],
  whole_package: ["import shop", "shop.conf", "shop.conf"],
  two_submodules: ["import shop.conf\nimport shop.other", "shop.conf", "shop.conf"],
  given_by_a_module: ["import shop.other", "shop.other.conf", "shop.conf"],
  imported_by_a_module: ["from shop import other", "other.loaded", "shop.conf"],
  re_exported: ["import shop.given", "shop.given", "shop.conf"],
  given_by_a_star: ["import shop.starred as s", "s", "shop.conf"],
};
const CLASS_FILES: Record<string, string> = {
  "shop/__init__.py": "from . import conf\n",
  "shop/conf.py": SHOPS,
  "shop/other.py": "from . import conf\nimport shop.conf as loaded\n",
  "shop/given.py": "from .conf import Shop\n",
  "shop/starred.py": "from .conf import *\n",
  "rates.py": SHOPS,
  "tools/conf.py": SHOPS,
  ...Object.fromEntries(
    Object.entries(CLASS_FORMS).flatMap(([form, [statement, module, direct]]) => [
      [`through_${form}.py`, `${statement}\n${CLASS_USES(`${module}.Shop`)}`],
      [`direct_${form}.py`, `from ${direct} import Shop\n${CLASS_USES("Shop")}`],
    ]),
  ),
  "shop/through_relative.py": `from . import conf\n${CLASS_USES("conf.Shop")}`,
  "shop/direct_relative.py": `from .conf import Shop\n${CLASS_USES("Shop")}`,
  "shop/through_relative_alias.py": `from . import conf as c\n${CLASS_USES("c.Shop")}`,
  "shop/direct_relative_alias.py": `from .conf import Shop\n${CLASS_USES("Shop")}`,
  "local.py": "def base():\n    import shop.conf\n    class Sub(shop.conf.Shop): pass\n    return Sub\ndef method():\n    from shop import conf\n    return conf.Shop.make(1)\ndef attribute():\n    import shop.conf as c\n    return c.Shop.LIMIT\n",
  // A second level: a base reached through a module whose own base is, and an override of its method.
  "middle.py": "import rates\nclass Middle(rates.Shop):\n    def grand(self): return 2\n",
  "last.py": "import middle\nclass Last(middle.Middle):\n    def go(self): return self.make(), self.grand(), self.LIMIT\n",
  "split.py": "import rates, tools.conf\nclass Split(rates.Shop, tools.conf.Shop):\n    def go(self): return self.make()\n",
  "outside.py": "import missing, rates\nclass Outside(rates.Shop, missing.Other):\n    def go(self): return self.make()\n",
  // What each case names is not proven, or is no class.
  "twice.py": "if fast:\n    class Pair:\n        def make(self): return 1\nelse:\n    class Pair:\n        def make(self): return 2\ntry:\n    from rates import Shop\nexcept ImportError:\n    class Shop:\n        def make(self): return 3\nclass Outer:\n    class Inner: pass\n    def Named(self): return 1\nTOTAL = 1\ndef run(): return 1\n",
  "built.py": "from rates import *\nfrom unknown import *\n",
  "package/__init__.py": "class Part:\n    def make(self): return 1\n",
  "package/Part.py": "def make(): return 1\n",
  "none.py": [
    "import rates, twice, built, package, missing",
    "from twice import Outer",
    "import rates as swapped",
    "try:\n    import rates as maybe\nexcept ImportError:\n    maybe = None",
    "try:\n    import rates as either\nexcept ImportError:\n    import tools.conf as either",
    "def install(x):\n    global swapped\n    swapped = x",
    ...["maybe.Shop", "either.Shop", "swapped.Shop", "twice.Pair", "twice.Shop", "built.Shop", "package.Part", "missing.Shop", "rates.Nothing", "twice.Outer.Inner", "twice.Outer.Named", "Outer.Named", "twice.TOTAL"].map(
      (name, i) => `class Based${i}(${name}):\n    def go(self): return self.make(), self.LIMIT\ndef method${i}(): return ${name}.make(1)\ndef attribute${i}(): return ${name}.LIMIT`,
    ),
    "def parameter(rates):\n    class Based(rates.Shop): pass\n    return rates.Shop.make(1), rates.Shop.LIMIT",
    "def looped(xs): return [(rates.Shop.make(1), rates.Shop.LIMIT) for rates in xs]",
    "class Holder:\n    rates = None\n    class Based(rates.Shop): pass\n    x = rates.Shop.LIMIT\n    y = rates.Shop.make(1)",
    "class Typed[rates](rates.Shop):\n    def go(self): return self.make()",
    "",
  ].join("\n"),
};

describe.each(["name-based", "type-based"])("a class reached through an imported Python module, %s", (strategy) => {
  let project: string;
  const named = strategy === "name-based";

  beforeAll(async () => {
    project = path.join(scratch, `python-module-classes-${strategy}`);
    gitRepo(project, { ".gitignore": ".code-graph/\n", ...CLASS_FILES });
    const err: string[] = [];
    const code = await runCli(["index", "--strategy", strategy], { out: () => {}, err: (t) => err.push(t), cwd: project });
    expect([code, errorsOf(err)]).toEqual([0, ""]);
  });

  /** Each reference of the file `src` but its imports: its reader, kind, target, name, state and reason. */
  const rowsOf = (src: string): (string | null)[][] => {
    const db = openGraphDb(project);
    try {
      return db
        .query(
          `SELECT s.qualified_name, e.kind, d.path || ':' || d.qualified_name, e.dst_name, e.call_state, e.reason
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
           WHERE e.layer = ? AND s.path = ? AND e.kind != 'imports' ORDER BY 1, 2, 3, 4`,
        )
        .values(MAIN_LAYER, src) as (string | null)[][];
    } finally {
      db.close();
    }
  };
  const edgesOf = (src: string): (string | null)[][] => rowsOf(src).filter((r) => r[2] !== null).map((r) => r.slice(0, 3));

  const forms: [string, string, string][] = [
    ...Object.entries(CLASS_FORMS).map(([form, [, , direct]]): [string, string, string] => [`through_${form}.py`, `direct_${form}.py`, `${direct.replace(".", "/")}.py`]),
    ["shop/through_relative.py", "shop/direct_relative.py", "shop/conf.py"],
    ["shop/through_relative_alias.py", "shop/direct_relative_alias.py", "shop/conf.py"],
  ];

  test.each(forms)("%s gives the edges of %s", (through, direct, dst) => {
    // The file itself is a reader too, by its own name.
    const listed = (src: string): string[] => rowsOf(src).map((r) => JSON.stringify(r.map((v) => (v === src ? "" : v)))).sort();
    expect(listed(through)).toEqual(listed(direct));
    const edges = edgesOf(through);
    for (const edge of [
      ["Sub", "instantiates", `${dst}:Shop`],
      ["Again", "instantiates", `${dst}:Shop`],
      ["Sub.own", "calls", `${dst}:Shop.make`],
      ["Sub.own", "calls", `${dst}:Root.grand`],
      ["Sub.own", "reads_field", `${dst}:Shop.LIMIT`],
      ["method", "calls", `${dst}:Shop.make`],
      ["attribute", "reads_field", `${dst}:Shop.LIMIT`],
      ["writes", "writes_field", `${dst}:Shop.LIMIT`],
      [through, "calls", `${dst}:Shop.make`],
      // The metaclass, read where the class is written.
      [through, "references", `${dst}:Shop`],
    ]) expect(edges).toContainEqual(edge);
  });

  test("an import made inside a function gives them there", () => {
    const edges = edgesOf("local.py");
    expect(edges).toContainEqual(["Sub", "instantiates", "shop/conf.py:Shop"]);
    expect(edges).toContainEqual(["method", "calls", "shop/conf.py:Shop.make"]);
    expect(edges).toContainEqual(["attribute", "reads_field", "shop/conf.py:Shop.LIMIT"]);
  });

  test("a member is looked up through each base in turn, an override first", () => {
    expect(edgesOf("last.py")).toEqual([
      ["Last", "instantiates", "middle.py:Middle"],
      ["Last.go", "calls", "middle.py:Middle.grand"],
      ["Last.go", "calls", "rates.py:Shop.make"],
      ["Last.go", "reads_field", "rates.py:Shop.LIMIT"],
    ]);
    if (!named) return;
    // Two bases that each give the name, and a base outside the repo, prove no member.
    for (const [src, reader] of [["split.py", "Split.go"], ["outside.py", "Outside.go"]] as const) {
      expect([src, edgesOf(src).filter((r) => r[0] === reader)]).toEqual([src, []]);
      expect(edgesOf(src).filter((r) => r[1] === "instantiates")).not.toEqual([]);
    }
  });

  test("a name not proven, hidden or no class makes no edge, and an unproven base leaves no reference", () => {
    const rows = rowsOf("none.py");
    const kinds = named ? ["instantiates", "calls", "reads_field"] : ["instantiates", "reads_field"];
    expect(rows.filter((r) => r[2] !== null && kinds.includes(r[1]!))).toEqual([]);
    expect(rows.filter((r) => r[1] === "instantiates")).toEqual([]);
  });
});
