// A function written or read as a value is used where it is written (docs/CODE_GRAPH.md, "Edges on
// proof"): a `references` edge goes to it from the symbol that owns the position, or, for one a local
// name holds, from each symbol that reads the name, so dead code does not list it as unused. A member
// under a computed name is used where the literal or the class that holds it is.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { git } from "../../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../../lib/project.ts";
import { buildLayer, deadCode, openGraphDb } from "../../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const lines = (...l: string[]) => [...l, ""].join("\n");

/** Each symbol that owns a value position, with the functions and classes used there. */
const USES: Record<string, string[]> = {
  // A nested function whose name is read.
  listen: ["onEnd", "onSignal"],
  wrap: ["wrapper"],
  early: ["step"],
  makeClass: ["Local"],
  both: ["shared"],
  // A function expression that is itself the value.
  guard: ["guarded"],
  choose: ["first", "second"],
  // Members of a literal in value position, or held by a local that is read.
  query: ["label", "onSuccess", "queryFn"],
  mount: ["blur", "click"],
  pickOne: ["left", "right"],
  // A function assigned to a member or a variable.
  "App.constructor": ["get"],
  fill: ["parse"],
  // Two functions of one name on one line, so the call of it proves neither.
  replace: ["swapped", "swapped"],
  "src/%": ["/favicon.ico"],
};

const UNUSED = ["alone", "dropped", "lost", "param"];

const SOURCE = lines(
  "function take(value) { return value; }",
  'export function listen(port) { function onSignal() {} const onEnd = () => {}; port.once("x", onSignal); return { onEnd }; }',
  "export function wrap(f) { const wrapper = () => f(); return wrapper; }",
  "export function early() { function step() { return 1; } const all = [step]; return all; }",
  "export function makeClass() { class Local {} return Local; }",
  "export function both() { function shared() { return 1; } take(shared); return shared(); }",
  "export function guard() { return function guarded(c) { return c; }; }",
  "export function choose(flag) { const chosen = flag ? function first() {} : function second() {}; return chosen(); }",
  "export function query(id) { return take({ queryFn: () => id, onSuccess() {}, get label() { return id; } }); }",
  "export function mount(el) { const handlers = { click: () => {}, blur() {} }; for (const [k, f] of Object.entries(handlers)) el.on(k, f); }",
  "export function pickOne(name) { const table = [{ left: () => 1 }, { nested: { right() {} } }]; return table[name]; }",
  "export class App { constructor() { this.get = (p) => p; } }",
  "export function fill(x) { x.parse = () => 1; return x; }",
  "export function replace(flag) { let swapped = () => 1; if (flag) { swapped = () => 2; } return swapped(); }",
  'take({ routes: { "/favicon.ico": () => 1 } });',
  // Still unused: nothing reads or calls the function, its holder or the name that hides it.
  "export function idle() { function alone() { return 1; } const table = { lost: () => 1 }; const drop = { dropped() {} }; return 1; }",
  "export function hidden() { function param(param) { return param; } return 1; }",
  "export function called() { function direct() { return 1; } return direct(); }",
);

const FILES: Record<string, string> = {
  "tsconfig.json": '{ "compilerOptions": { "allowJs": true, "target": "es2022", "module": "esnext", "moduleResolution": "bundler", "noEmit": true }, "include": ["src"] }\n',
  "src/typed.ts": SOURCE,
  "src/plain.js": SOURCE,
  "src/computed.ts": lines(
    'export const KEY: unique symbol = Symbol("key");',
    'export class Used { [Symbol.iterator]() {} get [KEY]() { return 1; } static [`${1}`] = () => 1; ["literal"]() {} plain() {} }',
    "export class Unused { [KEY]() {} }",
    "export function make() { return class { [KEY]() {} named() {} }; }",
    "const Read = class { [KEY]() {} };",
    "const Unread = class { [KEY]() {} };",
    "export function literal(o: any) { o.x = { [KEY]: () => 1 }; o[KEY] = function assigned() {}; }",
    "export function lost() { const table = { [KEY]: () => 1, plainLost: () => 1 }; return 1; }",
    "const table = { [KEY]: () => 1 };",
    "const unread = { [KEY]: () => 1, plainUnread: () => 1 };",
    "export const start = () => [new Used(), make(), Read, literal({}), lost(), table];",
  ),
  "src/computed-use.ts": lines('import { start } from "./computed";', "start();"),
  "src/common.js": "exports.unasked = () => 1;\nmodule.exports.kept = function kept() {};\n",
};

const strategies = ["name-based", "type-based"] as const;
const sources = ["src/typed.ts", "src/plain.js"] as const;
let project: string;
let db: Database;

beforeAll(async () => {
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-function-values-")));
  git(project, "init", "-q");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...FILES }, "values");
  db = openGraphDb(project, null);
  for (const strategy of strategies) await buildLayer(db, project, sha, strategy, { force: true, strategy });
}, 600_000);

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

/** The edges of `kind` between symbols of the file, as each source's targets in order, one per edge. */
function targets(layer: string, file: string, kind: string): Record<string, string[]> {
  const rows = db
    .query(
      `SELECT s.qualified_name AS source, d.qualified_name AS target FROM edges e
       JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = ? AND e.kind = ? AND s.path = ? AND d.path = s.path ORDER BY d.qualified_name`,
    )
    .all(layer, kind, file) as { source: string; target: string }[];
  const found: Record<string, string[]> = {};
  for (const { source, target } of rows) (found[source === file ? "src/%" : source] ??= []).push(target);
  return found;
}

const unused = (layer: string, file: string) =>
  deadCode(db, layer, { category: "unused", limit: 200 })
    .rows.filter((r) => r.path === file)
    .map((r) => r.qualifiedName)
    .sort();

for (const strategy of strategies) {
  for (const file of sources) {
    describe(`${strategy} resolution, ${file}`, () => {
      test("each function used as a value has one edge from the symbol that owns the position", () => {
        expect(targets(strategy, file, "references")).toEqual(USES);
      });

      test("dead code lists none of them as unused", () => {
        const listed = unused(strategy, file);
        expect(Object.values(USES).flat().filter((name) => listed.includes(name))).toEqual([]);
      });

      test("a nested function nothing uses and a member of a literal whose name is never read stay unused", () => {
        expect(unused(strategy, file)).toEqual(expect.arrayContaining(UNUSED));
      });

      test("a nested function that is only called has its call and no other edge", () => {
        expect(targets(strategy, file, "calls")["called"]).toEqual(["direct"]);
        expect(targets(strategy, file, "references")["called"]).toBeUndefined();
        expect(unused(strategy, file)).not.toContain("direct");
      });
    });
  }

  test(`${strategy} resolution: a member under a computed name is unused only when the class or the literal that holds it is`, () => {
    const rows = deadCode(db, strategy, { category: "unused", limit: 200 }).rows.filter((r) => r.path === "src/computed.ts");
    expect(rows.map((r) => `${r.line} ${r.qualifiedName}`).sort()).toEqual(
      ["2 Used.literal", "2 Used.plain", "3 Unused", "3 Unused.[KEY]", "4 named", "6 [KEY]", "8 [KEY]", "8 plainLost", "10 [KEY]", "10 plainUnread"].sort(),
    );
  });

  test(`${strategy} resolution: a function a CommonJS file exports in place is an export, not a use`, () => {
    expect(targets(strategy, "src/common.js", "references")).toEqual({});
    expect(unused(strategy, "src/common.js")).toEqual(["kept", "unasked"]);
  });
}
