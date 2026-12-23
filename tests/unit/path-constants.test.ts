// A path in TypeScript or JavaScript that starts from a constant of another file is known when that
// constant is, so what it loads, runs or reads is linked and its tests are listed, by name and by type
// (CODE_GRAPH.md, "How a name is looked up"). A parse is kept by the file's own text, so a change of
// the file that holds the constant alone moves the links of the files that use it.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, openGraphDb, testsFor, unresolvedCalls } from "../../src/index.ts";

setDefaultTimeout(120_000);

const STRATEGIES = ["name-based", "type-based"] as const;
const lines = (...l: string[]) => [...l, ""].join("\n");
const CHILD = 'import { spawnSync } from "node:child_process";\nimport { readFileSync } from "node:fs";\nimport { join } from "node:path";';
const ROOT_IS = (up: string) => lines('import { join } from "node:path";', `export const ROOT = join(import.meta.dir, "${up}");`, 'export const CLI = join(ROOT, "src/cli.ts");');

/** A chain of `n` constants, each in a file of its own and the value of the one before it. */
const chain = (n: number): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [
      `tests/chain${n}/c${i + 1}.ts`,
      i + 1 === n ? 'export const P = import.meta.dir + "/../../src/cli.ts";\n' : `import { P as next } from "./c${i + 2}";\nexport const P = next;\n`,
    ]),
  );

const FILES: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "tsconfig.json": JSON.stringify({
    compilerOptions: { module: "esnext", target: "esnext", moduleResolution: "bundler", allowImportingTsExtensions: true, noEmit: true, allowJs: true, paths: { "@t/*": ["./tests/lib/*"] } },
  }),
  "src/cli.ts": lines("export function main() { return 1; }", "main();"),
  "src/store.ts": lines("export function open() { return 1; }", "export function close() { return 2; }"),
  "other/src/cli.ts": lines("export function second() { return 3; }", "second();"),

  "tests/lib/paths.ts": ROOT_IS("../.."),
  "tests/lib/index.ts": lines('export { ROOT as REPO, CLI } from "./paths";', 'export * from "./urls";', 'export * as paths from "./paths";'),
  "tests/lib/urls.ts": lines("export const HERE = import.meta.url;", 'export const SRC = new URL("../../src/", import.meta.url);', 'export const STORE = "src/store.ts";', "const inner = HERE;", "export default inner;"),
  "tests/lib/old.cjs": lines('const path = require("path");', 'const ROOT = path.resolve(__dirname, "../..");', "module.exports = { ROOT };"),

  "tests/direct.test.ts": lines(CHILD, 'import { ROOT } from "./lib/paths";', 'spawnSync("bun", [join(ROOT, "src/cli.ts")]);'),
  "tests/whole.test.ts": lines(CHILD, 'import { CLI } from "./lib/paths";', 'spawnSync("bun", [CLI]);'),
  "tests/renamed.test.ts": lines(CHILD, 'import { ROOT as R } from "./lib/paths";', "const CLI = `${R}/src/cli.ts`;", 'spawnSync("bun", [CLI]);'),
  "tests/through.test.ts": lines(CHILD, 'import { REPO } from "./lib";', 'readFileSync(join(REPO, "src/cli.ts"), "utf8");'),
  "tests/star.test.ts": lines(CHILD, 'import { SRC, HERE } from "@t/index";', 'readFileSync(new URL("cli.ts", SRC));', 'new Worker(new URL("../../src/cli.ts", HERE));'),
  "tests/space.test.ts": lines(CHILD, 'import * as lib from "./lib";', 'spawnSync("bun", [lib.paths.CLI]);'),
  "tests/default.test.ts": lines(CHILD, 'import here from "./lib/urls";', 'readFileSync(new URL("../../src/cli.ts", here));'),
  "tests/old.test.cjs": lines('const { spawnSync } = require("child_process");', 'const { ROOT } = require("./lib/old.cjs");', 'spawnSync("bun", [ROOT + "/src/cli.ts"]);'),
  "tests/load.test.ts": lines('import { join } from "node:path";', 'import { REPO } from "./lib";', 'import { STORE } from "./lib/urls";', "const { open: start } = await import(join(REPO, STORE));", "start();", 'const store = require(`${REPO}/src/store`);', "store.close();"),

  // Each names no file on proof.
  "tests/none/values.ts": lines(
    'import { join } from "node:path";',
    'export let changed = join(import.meta.dir, "../..");',
    'export var older = join(import.meta.dir, "../..");',
    'export const given = process.env.ROOT ?? join(import.meta.dir, "../..");',
    'export const asked = join(process.argv[2]!, "src/cli.ts");',
    "export const cwd = process.cwd();",
    'export const paths = { cli: join(import.meta.dir, "../../src/cli.ts") };',
    'export function at(root: string) { return join(root, "src/cli.ts"); }',
    'const hidden = join(import.meta.dir, "../..");',
    "export const one = () => hidden;",
  ),
  "tests/none/values.test.ts": lines(
    CHILD,
    'import { changed, older, given, asked, cwd, paths, at, hidden } from "./values";',
    'for (const root of [changed, older, given, cwd, hidden]) spawnSync("bun", [join(root, "src/cli.ts")]);',
    'spawnSync("bun", [join(changed, "src/cli.ts"), join(older, "src/cli.ts"), join(given, "src/cli.ts"), join(cwd, "src/cli.ts"), join(hidden, "src/cli.ts")]);',
    'spawnSync("bun", [asked, paths.cli, at("..")]);',
  ),
  "tests/none/a.ts": lines('import { B } from "./b";', 'export const A = B + "/../../src/cli.ts";'),
  "tests/none/b.ts": lines('import { A } from "./a";', "export const B = A;"),
  "tests/none/loop1.ts": 'export { X } from "./loop2";\n',
  "tests/none/loop2.ts": 'export { X } from "./loop1";\n',
  "tests/none/cycle.test.ts": lines(CHILD, 'import { A } from "./a";', 'import { X } from "./loop1";', 'spawnSync("bun", [A, X]);'),
  "tests/none/hidden.test.ts": lines(CHILD, 'import { CLI } from "../lib/paths";', 'export const run = (CLI: string) => spawnSync("bun", [CLI]);'),
  "tests/none/load.test.ts": lines('import { given } from "./values";', "const { open: start } = await import(given + '/src/store.ts');", "start();"),

  ...chain(8),
  ...chain(9),
  "tests/chain8.test.ts": lines(CHILD, 'import { P } from "./chain8/c1";', 'spawnSync("bun", [P]);'),
  "tests/chain9.test.ts": lines(CHILD, 'import { P } from "./chain9/c1";', 'spawnSync("bun", [P]);'),
};

/**
 * Code around a load whose path stays unknown, by what it shows. Each is indexed twice, with the path
 * from another file's constant and from the file's own, and must read alike.
 */
const UNKNOWN: Record<string, string[]> = {
  "a typed require": ["const plugin: Plugin = require(PLUGIN);", "plugin.start();"],
  "a typed import": ["const plugin: Plugin = await import(PLUGIN);", "plugin.start();"],
  "a typed then": ["import(PLUGIN).then((m: Plugin) => m.stop());"],
  "a getter read": ["const c: Config = require(PLUGIN);", "export function host() { return c.host; }"],
  "an untyped require": ["const plugin = require(PLUGIN);", "plugin.start();", "export function again() { return plugin.host + plugin.start(); }"],
  "an untyped import": ["const plugin = await import(PLUGIN);", "plugin.start();"],
  "an untyped then": ["import(PLUGIN).then((m) => m.stop());"],
  "a member of the load": ["require(PLUGIN).start();", "(await import(PLUGIN)).stop();"],
  "names taken": ["const { start, Shop: Own } = await import(PLUGIN);", "start(start);", "export class Mine extends Own {}", "export function sell() { const own = new Own(); own.start(); Own.stop(); }"],
  "a class of the load's": ["const Own = require(PLUGIN);", "Own.start();", "export const sell = () => new Own.Shop().start();"],
  "beside a load that is known": ["const { open: opened } = await import(STORE);", "const plugin: Plugin = await import(PLUGIN);", "opened();", "plugin.start();"],
  "beside another unknown": ["const plugin: Plugin = require(PLUGIN);", "const c: Config = require(PLUGIN + '/config');", "plugin.start(c.host);", "plugin.stop();"],
};
const unknownFile = (form: string, given: "another" | "own") => `src/plugins/${form.replaceAll(/\W/g, "-")}.${given}.ts`;
for (const [form, code] of Object.entries(UNKNOWN)) {
  const types = 'import { Plugin, Config } from "./plugin";';
  FILES[unknownFile(form, "another")] = lines('import { PLUGIN, STORE } from "./config";', types, ...code);
  FILES[unknownFile(form, "own")] = lines('import { STORE } from "./config"; const PLUGIN = process.env.PLUGIN!;', types, ...code);
}
Object.assign(FILES, {
  "src/plugins/config.ts": lines('export const PLUGIN = process.env.PLUGIN ?? "./default";', 'export const STORE = import.meta.dir + "/../store.ts";'),
  "src/plugins/plugin.ts": lines(
    "export class Plugin { start(from?: unknown) { return from; } stop() { return 2; } }",
    "export class Config { get host() { return name(); } set host(to: string) { name(); } }",
    "function name() { return ''; }",
  ),
});

const RUN = ["tests/chain8.test.ts", "tests/direct.test.ts", "tests/old.test.cjs", "tests/renamed.test.ts", "tests/space.test.ts", "tests/star.test.ts", "tests/whole.test.ts"];
const READ = ["tests/default.test.ts", "tests/star.test.ts", "tests/through.test.ts"];

let repo: string;
let db: Database;
let first: string;
let moved: string;

const layerOf = (strategy: string) => `checkout:${strategy}`;

beforeAll(async () => {
  installPinnedTools();
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-path-constants-")));
  git(repo, "init", "-q", "-b", "main");
  first = commitFiles(repo, FILES);
  moved = commitFiles(repo, { "tests/lib/paths.ts": ROOT_IS("../../other") });
  db = openGraphDb(repo, null);
  for (const strategy of STRATEGIES) await buildLayer(db, repo, first, layerOf(strategy), { force: true, strategy });
});

afterAll(() => {
  db?.close();
  if (repo !== undefined) rmSync(repo, { recursive: true, force: true });
});

/** The edges of some kinds, as `source kind file`, or the name and state of one that ends nowhere. */
const edges = (layer: string, ...kinds: string[]) =>
  (
    db
      .query(
        `SELECT s.path || ' ' || e.kind || ' ' || coalesce(d.path, e.dst_name || ' ' || e.hint) AS edge FROM edges e
         JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
         WHERE e.layer = ? AND e.kind IN (SELECT value FROM json_each(?)) ORDER BY edge`,
      )
      .all(layer, JSON.stringify(kinds)) as { edge: string }[]
  ).map((r) => r.edge);
/** All a layer says of a file's references but those to the constants themselves, with the file's own name left out. */
const edgeRows = (layer: string, file: string) =>
  db
    .query<Record<"kind" | "dst_name" | "hint" | "dst", string>, [string, string]>(
      `SELECT s.qualified_name AS src, e.kind, e.dst_name, e.line, e.hint, e.resolution, e.call_state, e.reason, e.strategy,
              iif(d.path = s.path, 'own', d.path) || ' ' || iif(d.kind = 'file', '', d.qualified_name) AS dst
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = ? AND s.path = ? AND NOT (e.kind = 'references' AND e.dst_name = 'PLUGIN')
         AND NOT (e.kind = 'imports' AND e.dst_name = 'PLUGIN' AND e.hint = './config') AND s.qualified_name <> 'PLUGIN'
       ORDER BY e.line, e.pos, e.kind, e.dst_name, e.hint, dst`,
    )
    .all(layer, file)
    // The file's own row is named by its path.
    .map((row) => JSON.parse(JSON.stringify(row).replaceAll(file, "own")) as typeof row);
const testsOf = (layer: string, name: string) =>
  testsFor(db, layer, [name])
    .tests.map((t) => t.test)
    .sort();

describe.each([...STRATEGIES])("%s", (strategy) => {
  const layer = layerOf(strategy);

  test("a file run or read through a constant of another file is linked, and no other", () => {
    expect(edges(layer, "runs", "reads_file")).toEqual([...RUN.map((t) => `${t} runs src/cli.ts`), ...READ.map((t) => `${t} reads_file src/cli.ts`)].sort());
  });

  test("the tests that run or read it are its tests, and those that run it are the tests of what it calls", () => {
    expect(testsOf(layer, "src/cli.ts")).toEqual([...new Set([...RUN, ...READ])].sort());
    expect(testsOf(layer, "other/src/cli.ts")).toEqual([]);
    expect(testsOf(layer, "main")).toEqual(RUN);
  });

  test("a load through one links the names taken from it", () => {
    expect(testsOf(layer, "open")).toEqual(["tests/load.test.ts"]);
    expect(testsOf(layer, "close")).toEqual(["tests/load.test.ts"]);
  });

  test("a load no constant settles is an unresolved import, and nothing keeps what a path is made of", () => {
    const unknown = edges(layer, "imports").filter((e) => e.startsWith("tests/") && e.includes("<"));
    expect(unknown).toEqual(["tests/none/load.test.ts imports given + '/src/store.ts' <unknown path>"]);
    const kept = db.query("SELECT count(*) AS n FROM edges WHERE layer = ? AND (hint LIKE '<path of>%' OR dst_name LIKE '%<path of>%')").get(layer);
    expect(kept).toEqual({ n: 0 });
  });

  test.each(Object.keys(UNKNOWN))("%s of a path no file gives is read as if the file itself showed the path unknown", (form) => {
    const another = edgeRows(layer, unknownFile(form, "another"));
    expect(another).toEqual(edgeRows(layer, unknownFile(form, "own")));
    expect(another).toContainEqual(expect.objectContaining({ kind: "imports", hint: "<unknown path>" }));
    expect(another.filter((e) => e.kind !== "imports" && String(e.hint).includes("<"))).toEqual([]);
  });

  test("a receiver's written type gives the call when the path of its load is unknown", () => {
    const ends = (form: string) => edgeRows(layer, unknownFile(form, "another")).filter((e) => ["calls", "references"].includes(e.kind)).map((e) => e.dst);
    expect(ends("a typed require")).toContain("src/plugins/plugin.ts Plugin.start");
    expect(ends("a typed import")).toContain("src/plugins/plugin.ts Plugin.start");
    expect(ends("a typed then")).toContain("src/plugins/plugin.ts Plugin.stop");
    expect(ends("a getter read")).toContain("src/plugins/plugin.ts Config.host");
    expect(ends("beside a load that is known")).toEqual(expect.arrayContaining(["src/plugins/plugin.ts Plugin.start", "src/store.ts open"]));
  });

  test("an unresolved call on a load of an unknown path is listed by the name the code writes", () => {
    const { groups } = unresolvedCalls(db, layer, { by: "name", name: "plugin.start", sites: 20 });
    const files = groups.flatMap((group) => group.sites.map((site) => site.path));
    for (const given of ["another", "own"] as const) expect(files).toContain(unknownFile("an untyped require", given));
  });

  test("a commit that changes only the file with the constant moves the links", async () => {
    const next = `${layer}-moved`;
    const built = await buildLayer(db, repo, moved, next, { strategy });
    expect(built.parsed).toBeLessThanOrEqual(1);
    const users = ["tests/direct.test.ts", "tests/renamed.test.ts", "tests/space.test.ts", "tests/through.test.ts", "tests/whole.test.ts"];
    expect(testsOf(next, "other/src/cli.ts")).toEqual(users);
    expect(testsOf(next, "src/cli.ts")).toEqual([...new Set([...RUN, ...READ])].filter((t) => !users.includes(t)).sort());
    // And back again, on the layer that moved.
    await buildLayer(db, repo, first, next, { strategy });
    expect(testsOf(next, "src/cli.ts")).toEqual(testsOf(layer, "src/cli.ts"));
  });
});
