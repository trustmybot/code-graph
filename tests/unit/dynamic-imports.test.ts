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
  "a namespace import taken apart, in a file with no load": { top: `import * as cart from ${L};\nconst { total: t } = cart;`, body: "t(1);", calls: ["total"], references: ["total"], imports: [""] },
  "a require createRequire makes": { top: `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nconst { total } = require(${L});`, body: "total(1);", calls: ["total"], imports: ["total"] },
  "a require createRequire makes, under another name": { top: 'import { createRequire as make } from "module";', body: `const req = make(import.meta.filename); const m = req(${L}); m.total(m.RATE);`, calls: ["total"], references: ["RATE"], imports: ["", "RATE", "total"] },
  "a require a member of the module makes, never written again": { top: 'import Module from "node:module";\nlet req = Module.createRequire(import.meta.url) as NodeJS.Require;', body: `req(${L}).total(1);`, calls: ["total"], imports: ["total"] },
  "a require a required createRequire makes": { top: 'const { createRequire } = require("node:module");\nconst req = createRequire(__filename);', body: `req(${L}).total(1);`, calls: ["total"], imports: ["total"] },
  "a require used as it is made": { top: 'import * as nodeModule from "node:module";', body: `nodeModule.createRequire(import.meta.url)(${L}).total(1);`, calls: ["total"], imports: ["total"] },
  "a path made with what a created require gives": {
    top: 'import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nconst { join } = req("node:path");',
    body: 'req(join(import.meta.dirname, "../../src/shop/cart.ts")).total(1);',
    calls: ["total"],
    imports: ["total"],
  },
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
  "a createRequire of another module": { text: `import { createRequire } from "./paths";\nconst req = createRequire(import.meta.url);\nexport function run() { req(${L}).total(1); }`, unknown: false },
  "a createRequire of the file's own": { text: `const createRequire = (u: string) => (p: string) => ({ total: (n: number) => n });\nexport function run() { createRequire(import.meta.url)(${L}).total(1); }`, unknown: false },
  "a createRequire for another folder": { text: `import { createRequire } from "node:module";\nconst req = createRequire(new URL("./", import.meta.url));\nexport function run() { req(${L}).total(1); }`, unknown: false },
  "a createRequire for a path that is passed in": { text: `import { createRequire } from "node:module";\nexport function run(__filename: string) { createRequire(__filename)(${L}).total(1); }`, unknown: false },
  "a created require written again": { text: `import { createRequire } from "node:module";\nlet req = createRequire(import.meta.url);\nreq = createRequire("/elsewhere/");\nexport function run() { req(${L}).total(1); }`, unknown: false },
  "a created require a parameter hides": { text: `import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nexport function run(req: (p: string) => any) { req(${L}).total(1); }`, unknown: false },
  "a created require as a parameter's default": { text: `import { createRequire } from "node:module";\nexport function run(req = createRequire(import.meta.url)) { req(${L}).total(1); }`, unknown: false },
  "a created require's resolve": { text: `import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nexport function run() { return req.resolve(${L}); }`, unknown: false },
  "a taken name a parameter hides": { text: `const { total } = await import("../../src/shop/more");\nexport function run(total: (n: number) => void) { total(1); }`, unknown: false },
  // The compiler answers for the call by the variable's type, whatever is assigned to it.
  "a namespace assigned again": { text: `let m = await import(${L});\nm = {} as never;\nexport function run() { m.other(); }`, unknown: false, typed: ["other"] },
};

/**
 * Modules that hold a private `put`: what each gives a file that takes `put` from it, as
 * `path:name`, null for no symbol. `typed` is the compiler's own answer for a call, where it knows
 * more; with `unfollowed`, the compiler gives none for a call of a statically imported name.
 */
const PRIVATE = "function put() { return 1; }\nfunction safePut() { return 2; }\n";
const EXPORTING: Record<string, { ext?: string; text: string; want: string | null; typed?: string; unfollowed?: true }> = {
  "a renamed export": { text: `${PRIVATE}export { safePut as put };`, want: "safePut" },
  "an export under its own name": { text: `${PRIVATE}export { put, safePut };`, want: "put" },
  "a name that is not exported": { text: `${PRIVATE}export { safePut };`, want: null },
  "a name exported as another": { text: `${PRIVATE}export { put as other };`, want: null },
  "a name exported as the default": { text: "export default function put() { return 1; }", want: null },
  "a renamed re-export": { text: 'function put() { return 1; }\nput();\nexport { starred as put } from "../../src/shop/more";', want: "src/shop/more.ts:starred" },
  "a star beside a private name": { text: 'function put() { return 1; }\nput();\nexport * from "./a-renamed-export";', want: "exporting/a-renamed-export.ts:safePut" },
  "a star of a private name": { text: 'export * from "./a-name-that-is-not-exported";', want: null },
  "a default exported under a name": { text: 'function put() { return 1; }\nput();\nexport { default as put } from "../../src/shop/cart";', want: "src/shop/cart.ts:checkout" },
  "an object of a renamed name": { ext: "cjs", text: `${PRIVATE}module.exports = { put: safePut };`, want: "safePut", unfollowed: true },
  "an object of the name": { ext: "cjs", text: `${PRIVATE}module.exports = { put, safePut };`, want: "put" },
  "a property of exports": { ext: "cjs", text: `${PRIVATE}exports.put = safePut;`, want: "safePut" },
  "a property of module.exports": { ext: "cjs", text: `${PRIVATE}module.exports.put = safePut;`, want: "safePut" },
  "an object that lacks the name": { ext: "cjs", text: `${PRIVATE}module.exports = { safePut };`, want: null },
  "another module as the exports": { ext: "cjs", text: 'function put() { return 1; }\nput();\nmodule.exports = require("./an-object-of-a-renamed-name.cjs");', want: null, typed: "exporting/an-object-of-a-renamed-name.cjs:safePut" },
  "a value of no name": { ext: "cjs", text: `${PRIVATE}const wrap = (f) => f;\nmodule.exports = { put: wrap(safePut) };`, want: null },
  "a module that is one function": { ext: "cjs", text: `${PRIVATE}module.exports = safePut;`, want: null },
  "a name set to a module": { ext: "cjs", text: 'const put = require("./a-module-that-is-one-function.cjs");\nfunction api() { return put(); }\napi.put = put;\nmodule.exports = api;', want: "exporting/a-module-that-is-one-function.cjs:safePut", unfollowed: true },
  "a name set to a module of no one symbol": { ext: "cjs", text: 'const put = require("./an-object-of-a-renamed-name.cjs");\nfunction api() { return put; }\nmodule.exports = api;\napi.put = put;', want: "put", unfollowed: true },
};
/** Each way to take `put` from the module `M`, called in `run`. */
const TAKING: Record<string, string> = {
  "import(), destructured": "export async function run() { const { put } = await import(M); put(); }",
  "import(), destructured under a new name": "export async function run() { const { put: p } = await import(M); p(); }",
  "import(), a member": "export async function run() { (await import(M)).put(); }",
  "import(), a namespace": "export async function run() { const m = await import(M); m.put(); }",
  "require(), destructured": "export function run() { const { put } = require(M); put(); }",
  "require(), a member": "export function run() { require(M).put(); }",
  "a static import": "import { put } from M;\nexport function run() { put(); }",
};

/**
 * CommonJS modules that export a function written in place as `put`, on the line that holds IN_PLACE;
 * each holds another symbol of that name where it can.
 */
const DECOY = "function put() { return 1; }\n";
const IN_PLACE: Record<string, string> = {
  "a function on exports": `${DECOY}exports.put = function () { return 2; }; // here`,
  "a function of the same name on exports": `${DECOY}exports.put = function put() { return 2; }; // here`,
  "an arrow function on exports": `${DECOY}exports.put = () => 2; // here`,
  "an async function on exports": `${DECOY}exports.put = async function () { return 2; }; // here`,
  "a generator on exports": `${DECOY}exports.put = function* () { yield 2; }; // here`,
  "a function on module.exports": `${DECOY}module.exports.put = function () { return 2; }; // here`,
  "an arrow function on module.exports": `${DECOY}module.exports.put = async () => 2; // here`,
  "a method of the object": `${DECOY}module.exports = {\n  put() { return 2; }, // here\n};`,
  "a function of the object": `${DECOY}module.exports = {\n  put: function () { return 2; }, // here\n};`,
  "an arrow function of the object": `${DECOY}module.exports = {\n  put: () => 2, // here\n};`,
  "a frozen object": `${DECOY}module.exports = Object.freeze({\n  put() { return 2; }, // here\n});`,
  "an object a variable holds": `${DECOY}const api = {\n  put() { return 2; }, // here\n};\nmodule.exports = api;`,
  "a frozen object a variable holds": `${DECOY}const api = Object.freeze({\n  put: () => 2, // here\n});\nmodule.exports = api;`,
  "a variable and exports, a function": "const put = exports.put = function () { return 2; }; // here",
  "a variable and exports, a name": "function safePut() { return 2; } // here\nconst put = exports.put = safePut;",
  "a function set on a function": `${DECOY}function api() { return 1; }\nmodule.exports = api;\napi.put = () => 2; // here\napi.default = api;`,
  "a function set on a function before": `${DECOY}function api() { return 1; }\napi.put = function () { return 2; }; // here\nmodule.exports = api;`,
  "a function set on a class": `${DECOY}class Api { }\nmodule.exports = Api;\nApi.put = () => 2; // here`,
  "a function set on a variable": `${DECOY}const api = () => 1;\napi.put = () => 2; // here\nmodule.exports = api;`,
  "a function set on a named object": `${DECOY}const api = module.exports = { other: 1 };\napi.put = () => 2; // here`,
  "a function set on a named function": `${DECOY}function f() { return 1; }\nconst api = (module.exports = f);\napi.put = () => 2; // here`,
  "a function set and handed to a call": `${DECOY}const register = (e) => e;\nfunction api() { return 1; }\napi.put = () => 2; // here\nregister(api);\nmodule.exports = api;`,
  "a function set on a function, a name": "function safePut() { return 2; } // here\nfunction api() { return 1; }\nmodule.exports = api;\napi.put = safePut;",
  "exports given to a call": `${DECOY}const fill = (e) => { e.other = () => 2; };\nexports.put = () => 3; // here\nfill(exports);`,
};
/** What a CommonJS module may give as `put` that no file shows for certain. */
const NOT_SHOWN: Record<string, string> = {
  "a class with no symbol": `${DECOY}exports.put = class { };`,
  "a getter": `${DECOY}module.exports = { get put() { return () => 2; } };`,
  "exports a call fills": `${DECOY}const fill = (e) => { e.put = () => 2; };\nfill(exports);`,
  "Object.assign": `${DECOY}Object.assign(exports, { put: () => 2 });`,
  "a function called at once": `${DECOY}(function () { exports.put = () => 2; })();`,
  "a name given two values": `${DECOY}exports.put = () => 2;\nexports.put = () => 3;`,
  "an object changed after": `${DECOY}const api = { put() { return 2; } };\nmodule.exports = api;\napi.put = () => 3;`,
  "Object.assign onto a function": `${DECOY}function api() { return 1; }\napi.put = () => 2;\nmodule.exports = api;\nObject.assign(api, { put: () => 3 });`,
  "two values set on a function": `${DECOY}function api() { return 1; }\napi.put = () => 2;\nmodule.exports = api;\napi.put = () => 3;`,
  "a name set on another function": `${DECOY}function api() { return 1; }\nfunction other() { return 1; }\nother.put = () => 2;\nmodule.exports = api;`,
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
const exportingFile = (name: string) => `exporting/${slug(name)}.${EXPORTING[name]!.ext ?? "ts"}`;
const takingFile = (name: string, way: string) => `taking/${slug(name)}/${slug(way)}.ts`;
for (const [name, { text }] of Object.entries(EXPORTING)) {
  files[exportingFile(name)] = `${text.replaceAll("../../src", "../src")}\n`;
  for (const [way, body] of Object.entries(TAKING)) files[takingFile(name, way)] = `${body.replaceAll("M", JSON.stringify(`../../${exportingFile(name)}`))}\n`;
}
const inPlaceFile = (name: string) => `in-place/${slug(name)}.cjs`;
/** The same module without the other symbol of the name, which `testsFor` asks to choose from. */
const aloneName = (name: string) => `${name}, alone`;
const inPlaceTest = (name: string, way: string) => `tests/in-place/${slug(name)}/${slug(way)}.test.ts`;
const alone = Object.fromEntries(Object.entries(IN_PLACE).map(([name, text]) => [aloneName(name), text.replace(DECOY, "")]));
for (const [name, text] of Object.entries({ ...IN_PLACE, ...alone, ...NOT_SHOWN })) {
  files[inPlaceFile(name)] = `${text}\n`;
  for (const [way, body] of Object.entries(TAKING)) files[inPlaceTest(name, way)] = `${body.replaceAll("M", JSON.stringify(`../../../${inPlaceFile(name)}`))}\n`;
}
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

    for (const [name, { want, typed, unfollowed }] of Object.entries(EXPORTING)) {
      for (const way of Object.keys(TAKING)) {
        test(`what the module exports: ${name}, by ${way}`, () => {
          const at = (target: string | null | undefined) => (target == null ? [] : [target.includes(":") ? target : `${exportingFile(name)}:${target}`]);
          const symbols = (kind: string) => rows(strategy, takingFile(name, way), kind).flatMap((r) => (r.dst?.includes(":") ? [r.dst] : []));
          expect(symbols("imports")).toEqual(at(want));
          const calls = symbols("calls");
          if (strategy === "type-based" && unfollowed && way === "a static import") expect(calls).toEqual([]);
          // The compiler may know a call this reading of the exports leaves out.
          else if (strategy === "type-based" && typed !== undefined && calls.length > 0) expect(calls).toEqual(at(typed));
          else expect(calls).toEqual(at(want));
        });
      }
    }

    for (const [name, text] of Object.entries(IN_PLACE)) {
      const file = inPlaceFile(name);
      const line = text.split("\n").findIndex((l) => l.includes("// here")) + 1;
      const symbol = name.endsWith(", a name") ? "safePut" : "put";
      const ways = Object.keys(TAKING).map((way) => inPlaceTest(name, way)).sort();
      test(`the function written in place has its importers and tests: ${name}`, () => {
        const linked = graph
          .query(
            `SELECT s.path, d.qualified_name AS name, d.start_line AS line FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
             WHERE e.layer = ? AND e.kind = 'imports' AND d.path = ? AND d.kind != 'file' ORDER BY s.path`,
          )
          .all(strategy, file);
        expect(linked).toEqual(ways.map((path) => ({ path, name: symbol, line })));
        for (const card of lookupSymbol(graph, strategy, symbol, file).cards) {
          const here = card.symbol.startLine === line && card.symbol.kind === "function";
          expect(card.importers.map((i) => i.path).sort()).toEqual(here ? ways : []);
          expect([...card.tests].sort()).toEqual(here ? ways : []);
        }
        const covering = testsFor(graph, strategy, [`${inPlaceFile(aloneName(name))}#${symbol}`]).tests.map((t) => t.test);
        expect(covering.sort()).toEqual(Object.keys(TAKING).map((way) => inPlaceTest(aloneName(name), way)).sort());
      });
    }

    for (const name of Object.keys(NOT_SHOWN)) {
      test(`what a file does not show for certain is no import: ${name}`, () => {
        for (const way of Object.keys(TAKING)) {
          const links = rows(strategy, inPlaceTest(name, way), "imports").map((r) => r.dst);
          expect(new Set(links)).toEqual(new Set([inPlaceFile(name)]));
        }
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
