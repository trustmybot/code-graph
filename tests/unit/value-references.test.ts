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
import { deadCode, impact, openGraphDb, testsFor } from "../../src/index.ts";
import { gitRepo } from "../lib/project.ts";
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
    const listed = rows.map((r) => r.qualifiedName);
    expect(listed).not.toContain("start");
    expect(listed).not.toContain("stop");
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
