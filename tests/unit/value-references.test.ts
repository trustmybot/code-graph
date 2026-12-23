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
        .all(BASE_LAYER, src) as { name: string; path: string; target: string }[];
      return rows.map((r) => [r.name, r.path, r.target]);
    } finally {
      db.close();
    }
  };

  test.each([
    ["cross.py", "conf.py"],
    ["alias.py", "conf.py"],
    ["same.py", "same.py"],
  ])("each value position of %s makes one edge from its reader", (src, dst) => {
    expect(references(src)).toEqual(Object.keys(PY_READS).sort().map((name) => [name, dst, "V"]));
  });

  test.each(["none_cross.py", "none_alias.py", "none_same.py"])("a use that is no read and a shadowed name make no edge in %s", (src) => {
    expect(references(src)).toEqual([]);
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
    ]);
  });

  test("an unproven read is no edge and is not counted as unresolved", () => {
    const db = openGraphDb(project);
    try {
      expect(db.query("SELECT count(*) AS n FROM edges WHERE layer = ? AND kind = 'references' AND dst_id IS NULL").get(BASE_LAYER)).toEqual({ n: 0 });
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
        .all(BASE_LAYER);
      expect(callers).toEqual([{ name: "plain" }]);
    } finally {
      db.close();
    }
  });
});
