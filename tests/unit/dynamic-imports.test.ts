// A TypeScript or JavaScript `import()` or `require()` whose path the file itself gives links to the
// file it loads and to the names taken from it, as a static import does, by name and by type
// (trustmybot/code-graph#77). One whose path cannot be known is an unresolved import, and
// `testsFor` names the test files that hold one when it finds no test for a symbol.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, lookupSymbol, openGraphDb, testsFor } from "../../src/index.ts";

setDefaultTimeout(120_000);

const STRATEGIES = ["name-based", "type-based"] as const;
const LOADED = "src/shop/cart.ts";

const REPO: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "tsconfig.json": JSON.stringify({
    compilerOptions: { module: "esnext", target: "esnext", moduleResolution: "bundler", allowImportingTsExtensions: true, noEmit: true, allowJs: true, jsx: "preserve", paths: { "@/*": ["./src/*"] } },
  }),
  [LOADED]: [
    "export function total(n: number) { return n; }",
    "export function other() { return 0; }",
    "export const RATE = 3;",
    "export class Basket { add() { return 1; } }",
    "export default function checkout() { return 1; }",
    "",
  ].join("\n"),
  "src/shop/Card.tsx": "export function Card() { return null; }\nexport default function Panel() { return null; }\n",
  "src/shop/index.ts": 'export { total as sum, Basket } from "./cart";\nexport * from "./more";\n',
  "src/shop/more.ts": "export function starred() { return 1; }\n",
  "src/shop/old.cjs": "function legacy() { return 1; }\nmodule.exports = { legacy };\n",
  "src/untested.ts": "export function lonely() { return 1; }\n",
};

/** Each way to name the path, written as the argument of `import()` in a file two folders down. */
const PATHS: Record<string, { head?: string; arg: string }> = {
  "a relative literal": { arg: '"../../src/shop/cart"' },
  "a relative literal with its ending": { arg: '"../../src/shop/cart.ts"' },
  "a path alias of the tsconfig": { arg: '"@/shop/cart"' },
  "a template with no hole": { arg: "`../../src/shop/cart.ts`" },
  "a template of a constant": { head: 'const NAME = "cart";', arg: "`../../src/shop/${NAME}.ts`" },
  "a sum of literals": { arg: '"../../src/" + "shop/cart.ts"' },
  "a constant of a constant": { head: 'const DIR = "../../src/shop";\nconst FILE = `${DIR}/cart.ts`;', arg: "FILE" },
  "join and import.meta.dir": { head: 'import { join } from "node:path";', arg: 'join(import.meta.dir, "..", "..", "src", "shop", "cart.ts")' },
  "join under a new name": { head: 'import { join as under } from "path";', arg: 'under(import.meta.dirname, "../../src/shop/cart.ts")' },
  "path.resolve by default": { head: 'import path from "node:path";\nconst ROOT = path.resolve(import.meta.dir, "../..");', arg: 'path.join(ROOT, "src/shop/cart.ts")' },
  "path.join as a namespace": { head: 'import * as nodePath from "path";', arg: 'nodePath.join(nodePath.dirname(import.meta.filename), "../../src/shop/cart.ts")' },
  "a template over a folder": { arg: "`${import.meta.dir}/../../src/shop/cart.ts`" },
  "a sum over a folder": { arg: '__dirname + "/../../src/shop/cart.ts"' },
  "dirname of __filename": { head: 'import { dirname, resolve } from "path";', arg: 'resolve(dirname(__filename), "../../src/shop/cart.ts")' },
  "a URL's href": { arg: 'new URL("../../src/shop/cart.ts", import.meta.url).href' },
  "a URL's file path": { head: 'import { fileURLToPath } from "node:url";', arg: 'fileURLToPath(new URL("../../src/shop/cart.ts", import.meta.url))' },
  "the folder of the file's own URL": {
    head: 'import { dirname, join } from "node:path";\nimport { fileURLToPath } from "node:url";\nconst __dirname = dirname(fileURLToPath(import.meta.url));',
    arg: 'join(__dirname, "../../src/shop/cart.ts")',
  },
  "a folder's URL": { head: 'import url from "url";\nconst HERE = url.fileURLToPath(new URL(".", import.meta.url));', arg: "`${HERE}../../src/shop/cart.ts`" },
};

const L = '"../../src/shop/cart"';
/** Each way to take the names, as the body of a function `run`, with what `run` reaches. */
const FORMS: Record<string, { body: string; calls?: string[]; instantiates?: string[]; references?: string[]; imports: string[]; top?: string; ext?: string }> = {
  "destructured, called": { body: `const { total } = await import(${L}); total(1);`, calls: ["total"], imports: ["total"] },
  "a module given a type of the file's own": { body: `const m = (await import(${L})) as { total(n: number): number }; m.total(1);`, calls: ["total"], imports: ["", "total"] },
  "names given a type of the file's own": { body: `const { total } = (await import(${L})) as { total: (n: number) => number }; total(1);`, calls: ["total"], imports: ["total"] },
  "destructured under a new name, called": { body: `const { total: t } = await import(${L}); t(1);`, calls: ["total"], imports: ["total"] },
  "destructured, constructed": { body: `const { Basket } = await import(${L}); new Basket();`, instantiates: ["Basket"], imports: ["Basket"] },
  "destructured, a method of an object made of it": { body: `const { Basket } = await import(${L}); const b = new Basket(); b.add();`, calls: ["Basket.add"], instantiates: ["Basket"], imports: ["Basket"] },
  "destructured, read as a value": { body: `const { total, RATE } = await import(${L}); return [total, RATE];`, references: ["RATE", "total"], imports: ["RATE", "total"] },
  "destructured default": { body: `const { default: pay } = await import(${L}); pay();`, calls: ["checkout"], imports: ["", "checkout"] },
  "a member of the awaited load, called": { body: `(await import(${L})).total(1);`, calls: ["total"], imports: ["total"] },
  "a member of the awaited load, read": { body: `return (await import(${L})).RATE;`, references: ["RATE"], imports: ["RATE"] },
  "a member of the awaited load, bound": { body: `const add = (await import(${L})).total; add(1);`, calls: ["total"], references: ["total"], imports: ["total"] },
  "a namespace, called and read": { body: `const m = await import(${L}); m.total(m.RATE);`, calls: ["total"], references: ["RATE"], imports: ["", "RATE", "total"] },
  "a namespace, constructed": { body: `const m = await import(${L}); new m.Basket();`, instantiates: ["Basket"], imports: ["", "Basket"] },
  "a namespace's default": { body: `const m = await import(${L}); m.default();`, calls: ["checkout"], imports: ["", "", "checkout"] },
  "then, destructured": { body: `return import(${L}).then(({ total }) => total(1));`, calls: ["total"], imports: ["total"] },
  "then, a namespace": { body: `return import(${L}).then((m) => m.total(1));`, calls: ["total"], imports: ["", "total"] },
  "then, a function expression": { body: `return import(${L}).then(function (m) { return m.RATE; });`, references: ["RATE"], imports: ["", "RATE"] },
  "require, destructured": { body: `const { total } = require(${L}); total(1);`, calls: ["total"], imports: ["total"] },
  "require, a member": { body: `require(${L}).total(1);`, calls: ["total"], imports: ["total"] },
  "require, a namespace": { body: `const m = require(${L}); m.total(1);`, calls: ["total"], imports: ["", "total"] },
  "loaded at the top of the file": { top: `const { total, RATE } = await import(${L});`, body: "total(RATE);", calls: ["total"], references: ["RATE"], imports: ["RATE", "total"] },
  "required at the top of the file": { top: `const cart = require(${L});\nconst add = require(${L}).total;`, body: "add(cart.RATE); cart.other();", calls: ["other", "total"], references: ["RATE", "total"], imports: ["", "RATE", "other", "total"] },
  "a JSX element": { body: 'const { Card } = await import("../../src/shop/Card"); return <Card />;', instantiates: ["Card"], imports: ["Card"], ext: "tsx" },
  "a JSX element of a namespace": { body: 'const m = await import("../../src/shop/Card"); return <m.Card />;', instantiates: ["Card"], imports: ["", "Card"], ext: "tsx" },
  "a JSX element of the default": { body: 'const Panel = (await import("../../src/shop/Card")).default; return <Panel />;', instantiates: ["Panel"], references: ["Panel"], imports: ["", "Panel"], ext: "tsx" },
  "a name re-exported under another": { body: 'const { sum } = await import("../../src/shop"); sum(1);', calls: ["total"], imports: ["", "total"] },
  "a name a star re-exports": { body: 'const m = await import("../../src/shop/index.ts"); m.starred();', calls: ["starred"], imports: ["", "", "starred"] },
  "a CommonJS file": { body: 'const { legacy } = require("../../src/shop/old.cjs"); legacy();', calls: ["legacy"], imports: ["legacy"] },
  "awaited with others, by place": {
    body: `const [{ total }, m] = await Promise.all([import(${L}), import("../../src/shop/more")]); total(m.starred());`,
    calls: ["starred", "total"],
    imports: ["", "starred", "total"],
  },
  "awaited with others at the top of the file": {
    top: `const [, { total: t, RATE }] = await Promise.all([1, import(${L})]);`,
    body: "t(RATE);",
    calls: ["total"],
    references: ["RATE"],
    imports: ["RATE", "total"],
  },
  "nothing taken": { body: `await import(${L});`, imports: [""] },
};

/** Loads of rule 1's limits: no edge to `total`; `unknown` when the path cannot be known. */
const LIMITS: Record<string, { text: string; unknown: boolean; typed?: string[] }> = {
  "a parameter": { text: "export async function run(p: string) { const { total } = await import(p); total(1); }", unknown: true },
  "a part that is a parameter": { text: "export async function run(p: string) { (await import(`../../src/shop/${p}.ts`)).total(1); }", unknown: true },
  "a loop variable": { text: `export async function run() { for (const p of [${L}]) { const { total } = await import(p); total(1); } }`, unknown: true },
  "an array's element": { text: `const ALL = [${L}];\nexport async function run() { const { total } = await import(ALL[0]!); total(1); }`, unknown: true },
  "a let": { text: `let p = ${L};\nexport async function run() { const { total } = await import(p); total(1); }`, unknown: true },
  "a name bound twice": { text: `var p = ${L};\nvar p = "./other";\nexport async function run() { const { total } = await import(p); total(1); }`, unknown: true },
  "a constant a parameter hides": { text: `const p = ${L};\nexport async function run(p: string) { const { total } = await import(p); total(1); }`, unknown: true },
  "process.cwd()": { text: 'import { join } from "node:path";\nexport async function run() { const { total } = await import(join(process.cwd(), "src/shop/cart.ts")); total(1); }', unknown: true },
  "a resolve that starts at the working folder": { text: 'import { resolve } from "node:path";\nexport async function run() { const { total } = await import(resolve("src/shop/cart.ts")); total(1); }', unknown: true },
  "a join of the file's own": { text: 'const join = (...p: string[]) => p[0]!;\nexport async function run() { const { total } = await import(join(import.meta.dir, "../../src/shop/cart.ts")); total(1); }', unknown: true },
  "a join a parameter hides": { text: 'import { join } from "node:path";\nexport async function run(join: (...p: string[]) => string) { const { total } = await import(join(import.meta.dir, "../../src/shop/cart.ts")); total(1); }', unknown: true },
  "a join of another module": { text: 'import { join } from "./paths";\nexport async function run() { const { total } = await import(join(import.meta.dir, "../../src/shop/cart.ts")); total(1); }', unknown: true },
  "a __dirname that is a parameter": { text: 'export async function run(__dirname: string) { const { total } = await import(__dirname + "/../../src/shop/cart.ts"); total(1); }', unknown: true },
  "a file outside the repo": { text: 'import { join } from "node:path";\nexport async function run() { const { total } = await import(join(import.meta.dir, "../../../src/shop/cart.ts")); total(1); }', unknown: false },
  "a file that is not there": { text: 'import { join } from "node:path";\nexport async function run() { const { total } = await import(join(import.meta.dir, "../../src/shop/gone.ts")); total(1); }', unknown: false },
  "a literal of a file that is not there": { text: 'export async function run() { const { total } = await import("../../src/shop/gone"); total(1); }', unknown: false },
  "a require of the file's own": { text: `const require = (p: string) => ({ total: (n: number) => n });\nexport function run() { const { total } = require(${L}); total(1); }`, unknown: false },
  "a taken name a parameter hides": { text: `const { total } = await import("../../src/shop/more");\nexport function run(total: (n: number) => void) { total(1); }`, unknown: false },
  // The compiler answers for the call by the variable's type, whatever is assigned to it.
  "a namespace assigned again": { text: `let m = await import(${L});\nm = {} as never;\nexport function run() { m.other(); }`, unknown: false, typed: ["other"] },
};

const slug = (name: string) => name.replace(/[^a-z0-9]+/gi, "-");
const files: Record<string, string> = { ...REPO, "tests/deep/paths.ts": "export const join = (...p: string[]) => p[0]!;\n" };
const pathFile = (name: string) => `tests/deep/path-${slug(name)}.test.ts`;
const formFile = (name: string) => `tests/deep/form-${slug(name)}.test.${FORMS[name]!.ext ?? "ts"}`;
const limitFile = (name: string) => `limits/deep/${slug(name)}.ts`;
for (const [name, { head, arg }] of Object.entries(PATHS)) {
  files[pathFile(name)] = `${head ?? ""}\nexport async function run() {\n  const { total } = await import(${arg});\n  total(1);\n}\n`;
}
for (const [name, { top, body }] of Object.entries(FORMS)) files[formFile(name)] = `${top ?? ""}\nexport async function run() { ${body} }\n`;
for (const [name, { text }] of Object.entries(LIMITS)) files[limitFile(name)] = `${text}\nexport {};\n`;
files["limits/deep/paths.ts"] = files["tests/deep/paths.ts"]!;

let project: string;
let graph: Database;

type Row = { name: string; dst: string | null; hint: string | null };

/** The edges of one kind out of a file: each one's name, its target as `path:name`, a file's as its path, and its hint. */
function rows(layer: string, file: string, kind: string): Row[] {
  return graph
    .query(
      `SELECT e.dst_name AS name, e.hint, CASE WHEN d.kind = 'file' THEN d.path ELSE d.path || ':' || d.qualified_name END AS dst
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = ? AND s.path = ? AND e.kind = ? ORDER BY dst`,
    )
    .all(layer, file, kind) as Row[];
}

/** The targets in src/ of a file's edges of one kind, sorted: each symbol's name, "" for a file itself. */
const reached = (layer: string, file: string, kind: string): string[] =>
  rows(layer, file, kind)
    .filter((r) => r.dst?.startsWith("src/"))
    .map((r) => r.dst!.split(":")[1] ?? "")
    .sort();

beforeAll(async () => {
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-dynamic-imports-")));
  git(project, "init", "-q", "-b", "main");
  const sha = commitFiles(project, files);
  graph = openGraphDb(project, null);
  // One layer of each strategy, named after it.
  for (const strategy of STRATEGIES) {
    const stats = await buildLayer(graph, project, sha, strategy, { force: true, strategy });
    expect(stats.strategy).toBe(strategy);
  }
});

afterAll(() => {
  graph?.close();
  if (project !== undefined) rmSync(project, { recursive: true, force: true });
});

for (const strategy of STRATEGIES) {
  describe(strategy, () => {
    for (const name of Object.keys(PATHS)) {
      test(`the path is known: ${name}`, () => {
        expect(reached(strategy, pathFile(name), "imports")).toEqual(["total"]);
        expect(reached(strategy, pathFile(name), "calls")).toEqual(["total"]);
        expect(testsFor(graph, strategy, [`${LOADED}#total`]).tests.map((t) => t.test)).toContain(pathFile(name));
      });
    }

    for (const [name, want] of Object.entries(FORMS)) {
      test(`the names are taken: ${name}`, () => {
        for (const kind of ["calls", "instantiates", "references", "imports"] as const) {
          expect({ [kind]: reached(strategy, formFile(name), kind) }).toEqual({ [kind]: want[kind] ?? [] });
        }
      });
    }

    for (const [name, { unknown, typed }] of Object.entries(LIMITS)) {
      test(`no edge: ${name}`, () => {
        expect(reached(strategy, limitFile(name), "calls")).toEqual(strategy === "type-based" ? (typed ?? []) : []);
        for (const kind of ["references", "imports"]) {
          expect(rows(strategy, limitFile(name), kind).filter((r) => r.dst?.startsWith(`${LOADED}:`))).toEqual([]);
        }
        const notKnown = rows(strategy, limitFile(name), "imports").filter((r) => r.hint === "<unknown path>");
        expect(notKnown.map((r) => r.dst)).toEqual(unknown ? [null] : []);
      });
    }

    test("the symbol's card lists the caller and the importer", () => {
      const callers = JSON.stringify(lookupSymbol(graph, strategy, "total", LOADED));
      expect(callers).toContain(pathFile("a relative literal"));
      expect(callers).toContain(formFile("destructured, called"));
    });
  });
}

describe("a path that cannot be known", () => {
  const unknown = Object.values(LIMITS).filter((l) => l.unknown).length;
  const missing = ["a file outside the repo", "a file that is not there", "a literal of a file that is not there"].filter((name) => name in LIMITS).length;

  test("counts as an unresolved import, as one of a file that is not there does", () => {
    for (const strategy of STRATEGIES) {
      const row = graph.query("SELECT unresolved_imports AS n FROM layers WHERE layer = ?").get(strategy) as { n: number };
      expect(row.n).toBe(unknown + missing);
    }
  });
});

describe("testsFor names the test files whose load it could not follow", () => {
  let repo: string;
  let db: Database;

  beforeAll(async () => {
    repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-not-followed-")));
    git(repo, "init", "-q", "-b", "main");
    const texts: Record<string, string> = {
      ".gitignore": RECORD_IGNORE,
      "src/a.ts": "export function lonely() { return 1; }\nexport function covered() { return 2; }\n",
      "src/load.ts": "export const load = (p: string) => import(p);\n",
      "tests/covered.test.ts": 'import { covered } from "../src/a";\ncovered();\n',
    };
    for (let n = 10; n < 35; n++) texts[`tests/t${n}.test.ts`] = "const at = process.argv[2]!;\nawait import(at);\nrequire(at + 1);\n";
    const sha = commitFiles(repo, texts);
    db = openGraphDb(repo, null);
    await buildLayer(db, repo, sha, "b", { force: true, strategy: "name-based" });
  });

  afterAll(() => {
    db?.close();
    rmSync(repo, { recursive: true, force: true });
  });

  test("when a symbol has no test: each file once, at its first load, bounded, with how many more", () => {
    const answer = testsFor(db, "b", ["lonely"]);
    expect(answer.tests).toEqual([]);
    expect(answer.notFollowed!.files).toHaveLength(20);
    expect(answer.notFollowed!.files[0]).toEqual({ path: "tests/t10.test.ts", line: 2 });
    expect(answer.notFollowed!.more).toBe(5);
    expect(answer.notFollowed!.files.map((f) => f.path)).not.toContain("src/load.ts");
  });

  test("when one of several symbols has none, and never when each has a test", () => {
    expect(testsFor(db, "b", ["covered", "lonely"]).notFollowed!.more).toBe(5);
    expect(testsFor(db, "b", ["covered"])).not.toHaveProperty("notFollowed");
    expect(testsFor(db, "b", ["nothingOfThisName"])).not.toHaveProperty("notFollowed");
  });
});
