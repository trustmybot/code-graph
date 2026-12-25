// Uses the dead-code listing has to see in TypeScript, by both strategies (CODE_GRAPH.md, "The
// dead-code listing finds unused and test-only code"): a namespace import read by a computed key or
// taken apart by a pattern, a call through a cast, a package that imports itself by its own name, a
// member named as a modifier, and a class's methods written with no body. Beside each use stands code
// that nothing uses, which stays listed.
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, deadCode, openGraphDb, resolveCommit, type ResolutionStrategy } from "../../../src/index.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { gitRepo } from "../../lib/project.ts";
import { MAIN_LAYER } from "../../lib/values.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const STRATEGIES: ResolutionStrategy[] = ["name-based", "type-based"];
const lines = (...all: string[]) => [...all, ""].join("\n");
/** A module that exports a function of each name. */
const functions = (...names: string[]) => lines(...names.map((name) => `export function ${name}() { return 1; }`));

const NAMESPACES: Record<string, string> = {
  "src/keyed.ts": functions("keyedOne", "keyedTwo") + functions("keyedPrivate").replace("export ", ""),
  "src/cast.ts": functions("castKeyed"),
  "src/listed.ts": functions("listed"),
  "src/again.ts": functions("throughLocal"),
  "src/below.ts": functions("throughStar"),
  "src/space.ts": 'export * from "./below";\n',
  "src/kit.ts": 'export * as space from "./space";\n',
  "src/named.ts": functions("stringKey", "stringKeyUnused"),
  "src/shadowed.ts": functions("shadowedOnly"),
  "src/pattern.ts": functions("plain", "renamed", "defaulted", "local", "assigned", "patternUnused"),
  "src/rest.ts": functions("inRest"),
  "src/copied.ts": functions("copiedRead", "copiedUnused"),
  "src/imported.ts": functions("onlyImported"),
  "src/main.ts": lines(
    'import * as keyed from "./keyed";',
    'import * as cast from "./cast";',
    'import * as all from "./listed";',
    'import * as again from "./again";',
    'import { space } from "./kit";',
    'import * as named from "./named";',
    'import * as shadowed from "./shadowed";',
    'import * as pattern from "./pattern";',
    'import * as rest from "./rest";',
    'import * as copied from "./copied";',
    'import * as imported from "./imported";',
    "const { plain, renamed: other, defaulted = () => 0 } = pattern;",
    "const copy = { ...copied };",
    "export function main(key: string) {",
    "  const held = again;",
    "  const { local } = pattern;",
    "  let assigned;",
    "  ({ assigned } = pattern);",
    "  const { ...others } = rest;",
    "  plain(); other(); defaulted(); local(); assigned(); copy.copiedRead();",
    "  return [(keyed as any)[key], (cast as any)[key](), Object.values(all), (held as any)[key], (space as any)[key], (named as any)['stringKey'], others];",
    "}",
    "export function hides(shadowed: Record<string, unknown>, key: string) { return shadowed[key]; }",
    'main("keyedOne");',
    "hides({}, typeof imported);",
  ),
};

const MEMBERS: Record<string, string> = {
  "src/casts.ts": lines(
    "export class Host { asAny() {} angle() {} own() {} uncalled() {} run() { (this as any).own(); } }",
    "export function use(host: Host) { (host as any).asAny(); (<any>host).angle(); host.run(); }",
    "use(new Host());",
  ),
  "src/modifiers.ts": lines(
    "export class Weird {",
    "  abstract() { return 1; }",
    "  after() { return 2; }",
    "  last() { return 3; }",
    "}",
    "export function weird(it: Weird) { return it.abstract() + it.after(); }",
    "weird(new Weird());",
  ),
  "src/bodiless.ts": lines(
    "declare class Outside { one(): void; static two(x: number): string }",
    "export class Partly { maybe?(): void; optional?() {} overloaded(): void; overloaded(x?: number) {} }",
    "export function bodiless(a: Outside, b: Partly) { return [a, b]; }",
    "bodiless(null as never, new Partly());",
  ),
};

const OWN_NAME: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "@acme/kit",
    exports: {
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
      "./deep": { types: "./gone/deep.d.cts", workshop: "./src/deep.ts" },
      "./parts/*": "./src/parts/*.ts",
    },
  }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { rootDir: "./src", outDir: "./dist", strict: true, module: "esnext", moduleResolution: "bundler" }, include: ["src"] }),
  "src/index.ts": functions("fromEntry", "entryUnused") + "export class Made { called() {} uncalled() {} }\nexport const make = () => new Made();\n",
  "src/deep.ts": functions("fromDeep", "deepUnused"),
  "src/parts/a.ts": functions("fromPart", "partUnused"),
  "demo/main.ts": lines(
    'import { fromEntry, make } from "@acme/kit";',
    'import { fromDeep } from "@acme/kit/deep";',
    'import { fromPart } from "@acme/kit/parts/a";',
    "fromEntry(); fromDeep(); fromPart(); make().called();",
  ),
  // The folder a plain `main` names its source in.
  "plain/package.json": JSON.stringify({ name: "plain", main: "lib/start.js" }),
  "plain/lib/start.ts": functions("fromMain", "mainUnused"),
  "plain/demo.ts": 'import { fromMain } from "plain";\nfromMain();\n',
};

const roots: string[] = [];
const graphs = new Map<string, Database>();
beforeAll(installPinnedTools);
beforeAll(async () => {
  for (const [name, files] of Object.entries({ NAMESPACES, MEMBERS, OWN_NAME })) {
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-missed-uses-")));
    roots.push(repo);
    gitRepo(repo, files);
    for (const strategy of STRATEGIES) {
      const db = openGraphDb(path.join(repo, strategy));
      graphs.set(`${name} ${strategy}`, db);
      await buildLayer(db, repo, resolveCommit(repo, "HEAD")!, MAIN_LAYER, { force: true, strategy });
    }
  }
}, 600_000);
afterAll(() => {
  for (const db of graphs.values()) db.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe.each(STRATEGIES)("%s", (strategy) => {
  const rows = (repo: string) => deadCode(graphs.get(`${repo} ${strategy}`)!, MAIN_LAYER, { category: "unused", limit: 200 }).rows;
  const unused = (repo: string) => rows(repo).map((row) => row.qualifiedName).sort();

  test("a namespace read by a computed key, as a whole or by a pattern uses its exports, and no other code", () => {
    expect(unused("NAMESPACES")).toEqual(["copiedUnused", "keyedPrivate", "onlyImported", "patternUnused", "shadowedOnly", "stringKeyUnused"]);
  });

  test("each export a computed key may read has a may edge, one of as many as the module exports", () => {
    const found = graphs
      .get(`NAMESPACES ${strategy}`)!
      .query("SELECT d.qualified_name AS name, m.kind, m.candidates FROM may_edges m JOIN symbols d ON d.id = m.dst_id WHERE m.rule = 'whole-module' ORDER BY name")
      .all();
    expect(found).toEqual([
      { name: "castKeyed", kind: "references", candidates: 1 },
      { name: "inRest", kind: "references", candidates: 1 },
      { name: "keyedOne", kind: "references", candidates: 2 },
      { name: "keyedTwo", kind: "references", candidates: 2 },
      { name: "listed", kind: "references", candidates: 1 },
      { name: "throughLocal", kind: "references", candidates: 1 },
      { name: "throughStar", kind: "references", candidates: 1 },
    ]);
  });

  test("a call through a cast is an unresolved use of the name it calls", () => {
    const shared = Object.fromEntries(rows("MEMBERS").map((row) => [row.qualifiedName, row.unresolvedSameName]));
    expect(shared).toMatchObject({ "Host.asAny": 1, "Host.angle": 1, "Host.own": 1, "Host.uncalled": 0 });
  });

  test("a method named abstract and the ones after it are members, and one with no body is no unused code", () => {
    const listed = unused("MEMBERS").filter((name) => !name.startsWith("Host."));
    expect(listed).toEqual(["Partly.optional", "Partly.overloaded", "Weird.last"]);
  });

  test("a package that imports itself by its own name uses its own sources", () => {
    // What `make()` returns is known by type alone.
    const byName = strategy === "name-based" ? ["Made.called"] : [];
    expect(unused("OWN_NAME")).toEqual([...byName, "Made.uncalled", "deepUnused", "entryUnused", "mainUnused", "partUnused"]);
  });
});
