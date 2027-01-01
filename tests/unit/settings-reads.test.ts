// Links from code to the settings key it reads (CODE_GRAPH.md, "Settings keys"): a `reads_config` edge
// from the symbol that reads to the `setting` node, made only on proof. The build resolves a read any
// language states (its file's specifier and its key path); TypeScript states a key read by static access
// or destructuring on a JSON file's object, or through a named import of the key.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { type BuildStats, buildLayer, openGraphDb } from "../../src/index.ts";

setDefaultTimeout(30_000);

const LAYER = "base";
const lines = (...l: string[]): string => `${l.join("\n")}\n`;

describe("TypeScript reads of a JSON file's keys", () => {
  let project: string;
  beforeEach(() => {
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-settings-reads-")));
    git(project, "init", "-q", "-b", "main");
  });
  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  type Read = { src: string; dst: string; dstPath: string; name: string; hint: string };
  async function built(files: Record<string, string>): Promise<{ stats: BuildStats; reads: Read[]; db: Database }> {
    return graphOf(commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files }));
  }
  async function graphOf(sha: string, strategy: "type-based" | "name-based" = "type-based"): Promise<{ stats: BuildStats; reads: Read[]; db: Database }> {
    const db = openGraphDb(project, null);
    const stats = await buildLayer(db, project, sha, LAYER, { force: true, strategy });
    const reads = db
      .query(
        `SELECT s.qualified_name AS src, d.qualified_name AS dst, d.path AS dstPath, e.dst_name AS name, e.hint AS hint
         FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
         WHERE e.layer = ? AND e.kind = 'reads_config' ORDER BY s.qualified_name, d.qualified_name`,
      )
      .all(LAYER) as Read[];
    return { stats, reads, db };
  }

  const CONFIG = lines("{", '  "version": "1.0.0",', '  "server": { "host": "h", "port": 1 },', '  "files": ["a"]', "}");

  test("dot and string-literal access on default and namespace imports each give one edge to the key read", async () => {
    const { reads, db } = await built({
      "config/app.json": CONFIG,
      "src/version.ts": lines(
        'import app from "../config/app.json" with { type: "json" };',
        "export function version(): string {",
        "  return app.version + app.version;",
        "}",
        'export const host = app["server"]["host"];',
        "export function port(): number {",
        "  return app.server.port;",
        "}",
      ),
      "src/ns.ts": lines('import * as conf from "../config/app.json";', "export function where(): string {", '  return conf.server["host"];', "}"),
    });
    expect(reads).toEqual([
      { src: "host", dst: "server.host", dstPath: "config/app.json", name: "server.host", hint: "../config/app.json" },
      { src: "port", dst: "server.port", dstPath: "config/app.json", name: "server.port", hint: "../config/app.json" },
      { src: "version", dst: "version", dstPath: "config/app.json", name: "version", hint: "../config/app.json" },
      { src: "where", dst: "server.host", dstPath: "config/app.json", name: "server.host", hint: "../config/app.json" },
    ]);
    db.close();
  });

  test("a chain past the keys ends at the deepest key; a called member and a list index end it; a read at the file's top is the file's", async () => {
    const { reads, db } = await built({
      "config/app.json": CONFIG,
      "src/deep.ts": lines(
        'import app from "../config/app.json";',
        "export function size(): number {",
        "  return app.server.host.length;",
        "}",
        "export function parts(): string[] {",
        '  return app.version.split(".");',
        "}",
        "export function first(): string {",
        "  return app.files[0];",
        "}",
        "console.log(app.server.port);",
      ),
    });
    expect(reads.map((r) => [r.src, r.dst, r.name])).toEqual([
      ["first", "files", "files"],
      ["parts", "version", "version"],
      ["size", "server.host", "server.host.length"],
      ["src/deep.ts", "server.port", "server.port"],
    ]);
    db.close();
  });

  test("no edge, and no unresolved reference, for a hidden name, a computed key, a bare use, a type, or a file the graph does not read as settings", async () => {
    const { reads, db } = await built({
      "config/app.json": CONFIG,
      "config/list.json": lines('["a", "b"]'),
      "dist/built.json": lines('{ "version": "1" }'),
      "src/none.ts": lines(
        'import app from "../config/app.json";',
        'import list from "../config/list.json";',
        'import built from "../dist/built.json";',
        'import gone from "./gone.json";',
        "export function param(app: { version: string }): string {",
        "  return app.version;",
        "}",
        "export function local(): string {",
        '  const app = { version: "x" };',
        "  return app.version;",
        "}",
        "export function computed(k: string): unknown {",
        "  return app[k];",
        "}",
        "export function bare(): unknown {",
        "  return app;",
        "}",
        "export type Version = typeof app.version;",
        "export function others(): unknown {",
        "  return [list.length, built.version, gone.version, app.nothing];",
        "}",
      ),
    });
    expect(reads).toEqual([]);
    // The two imports that reach no file of the graph are unresolved as imports; no read is.
    const unresolved = db.query("SELECT kind, hint FROM edges WHERE resolution = 'unresolved' ORDER BY hint").all();
    expect(unresolved).toEqual([
      { kind: "imports", hint: "../dist/built.json" },
      { kind: "imports", hint: "./gone.json" },
    ]);
    db.close();
  });

  test("a chain an assignment, an update or a delete writes is no read; a read beside it, or on its right side, still is", async () => {
    const { reads, db } = await built({
      "config/app.json": CONFIG,
      "src/write.ts": lines(
        'import app from "../config/app.json";',
        'import * as conf from "../config/app.json";',
        "export function writes(): void {",
        '  app.version = "2";',
        '  app["server"]["host"] = "x";',
        "  app.server.port += 1;",
        "  app.server.port++;",
        "  --conf.server.port;",
        "  delete app.files;",
        '  app.files[0] = "b";',
        "}",
        "export function copies(): void {",
        "  conf.version = app.server.host;",
        "}",
        "export function compares(): boolean {",
        "  return app.server.port === 1;",
        "}",
      ),
    });
    expect(reads.map((r) => [r.src, r.dst])).toEqual([
      ["compares", "server.port"],
      ["copies", "server.host"],
    ]);
    db.close();
  });

  // Each case is one form of a read, or one that proves none: the source of src/a.ts, then the source
  // and the key of each edge expected.
  const IMPORT = 'import app from "../config/app.json";';
  const REQUIRE = 'require("../config/app.json")';
  const LOAD = 'await import("../config/app.json", { with: { type: "json" } })';
  const cases: [string, string[], [string, string][]][] = [
    [
      "destructuring in a declaration, with a rename, a default, a nested key and a string key",
      [IMPORT, "export function f() {", '  const { version: v = "0", server: { port = 1 } = {}, "files": list } = app;', "  return [v, port, list];", "}"],
      [
        ["f", "files"],
        ["f", "server.port"],
        ["f", "version"],
      ],
    ],
    [
      "destructuring in an assignment",
      [IMPORT, "export function f(o: { v: string }) {", "  let version: string;", "  ({ version } = app);", "  ({ host: o.v } = app.server);", "  return version;", "}"],
      [
        ["f", "server"],
        ["f", "server.host"],
        ["f", "version"],
      ],
    ],
    [
      "a `let` that nothing writes again, and another name for it",
      [`let app = ${REQUIRE};`, "const same = app;", "export function f() {", "  return same.version + app.server.port;", "}"],
      [
        ["f", "server.port"],
        ["f", "version"],
      ],
    ],
    [
      "`require()` kept in a name, read at once and taken apart",
      [
        `const app = ${REQUIRE};`,
        "export const port = () => app.server.port;",
        `export const version = ${REQUIRE}.version;`,
        "export function f() {",
        `  const { files } = ${REQUIRE};`,
        "  return files;",
        "}",
      ],
      [
        ["f", "files"],
        ["port", "server.port"],
        ["version", "version"],
      ],
    ],
    [
      "a `require` that `createRequire` makes for the file, kept under two names and called at once",
      [
        'import { createRequire as make } from "node:module";',
        'import * as nodeModule from "module";',
        "const require = make(import.meta.url);",
        `const app = ${REQUIRE};`,
        "export const version = () => app.version;",
        "export function host() {",
        "  const req = nodeModule.createRequire(__filename);",
        '  return req("../config/app.json").server.host;',
        "}",
        "export function f() {",
        '  const { files } = make(import.meta.filename)("../config/app.json");',
        "  return files;",
        "}",
      ],
      [
        ["f", "files"],
        ["host", "server.host"],
        ["version", "version"],
      ],
    ],
    ["`import x = require()`", [`import app = ${REQUIRE};`, "export const version = app.version;"], [["version", "version"]]],
    [
      "`await import()` below its `default`, kept in a name, read at once and taken apart",
      [
        "export async function kept() {",
        `  const m = ${LOAD};`,
        "  return m.default.version;",
        "}",
        "export async function once() {",
        `  return (${LOAD}).default.server.port;`,
        "}",
        "export async function apart() {",
        `  const { default: app } = ${LOAD};`,
        "  return app.server.host;",
        "}",
        "export async function within() {",
        `  const { default: { files } } = ${LOAD};`,
        "  return files;",
        "}",
      ],
      [
        ["apart", "server.host"],
        ["kept", "version"],
        ["once", "server.port"],
        ["within", "files"],
      ],
    ],
    [
      "a named import, by its name, another name and `default`",
      [
        'import { version, server as s, default as app } from "../config/app.json";',
        "export const shown = () => ({ version });",
        "export const host = () => s.host;",
        "export const parts = () => version.split('.');",
        "export const files = () => app.files;",
      ],
      [
        ["files", "files"],
        ["host", "server.host"],
        ["parts", "version"],
        ["shown", "version"],
      ],
    ],
    ["through a type assertion", [IMPORT, "export const v = () => (app as any).version;"], [["v", "version"]]],
    [
      "none: a name written again",
      [`let app = ${REQUIRE};`, "app = { version: '2' };", "export function f() {", "  const { files } = app;", "  return [files, app.version];", "}"],
      [],
    ],
    [
      "none: a name a parameter, a local or a catch hides",
      [
        'import app, { version } from "../config/app.json";',
        "export function f(version: string, app: any) {",
        "  const { files } = app;",
        "  return [version, files];",
        "}",
        "export function g(x: { app: any }) {",
        "  try { const { app } = x; return app.version; } catch (version) { return version; }",
        "}",
      ],
      [],
    ],
    [
      "none: a `require` that is a local or a parameter",
      [
        "export function f(require: (p: string) => any) {",
        `  return ${REQUIRE}.version;`,
        "}",
        "export function g(make: () => any) {",
        "  const require = make();",
        `  const { version } = ${REQUIRE};`,
        "  return version;",
        "}",
      ],
      [],
    ],
    [
      "none: a `require` that `createRequire` makes for another place, that is written again, or that a parameter hides",
      [
        'import { createRequire } from "node:module";',
        'const there = createRequire(new URL("../config/", import.meta.url));',
        "let again = createRequire(import.meta.url);",
        "again = there;",
        "const req = createRequire(import.meta.url);",
        "export function f(req: (p: string) => any) {",
        '  return [req("../config/app.json").version, there("./app.json").files, again("../config/app.json").files];',
        "}",
        'export const found = () => req.resolve("../config/app.json").version;',
      ],
      [],
    ],
    [
      "none: a rest element and a computed key",
      [IMPORT, "export function f(k: 'version') {", "  const { [k]: one, ...rest } = app;", "  return [one, rest];", "}"],
      [],
    ],
    [
      "none: an `import()` with no `await`, or read beside its `default`",
      [
        "export async function f() {",
        '  const p: any = import("../config/app.json");',
        "  const { default: d } = p;",
        `  const m: any = ${LOAD};`,
        "  return [p.default, d.version, m.version];",
        "}",
      ],
      [],
    ],
    [
      "none: a named import written, in a type, or exported again",
      [
        'import { version, server } from "../config/app.json";',
        "export type V = typeof version;",
        "export type F = (version: string) => void;",
        "export function f() {",
        "  server.port = 2;",
        "  [server.host] = ['x'];",
        "}",
        "export { version };",
      ],
      [],
    ],
    [
      "none: a path that is made, is no settings file, or leads to no file",
      [
        "export function f(name: string) {",
        "  const { version } = require(`../config/${name}.json`);",
        '  const { host } = require("../config/list.json");',
        '  const { port } = require("./gone.json");',
        "  return [version, host, port];",
        "}",
      ],
      [],
    ],
  ];
  for (const [name, source, expected] of cases) {
    test(`reads: ${name}`, async () => {
      const files = { "config/app.json": CONFIG, "config/list.json": lines('["a"]'), "src/a.ts": lines(...source) };
      const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files });
      for (const strategy of ["type-based", "name-based"] as const) {
        const { reads, db } = await graphOf(sha, strategy);
        expect(reads.map((r) => [r.src, r.dst])).toEqual(expected);
        expect(reads.every((r) => r.dstPath === "config/app.json")).toBe(true);
        db.close();
      }
    });
  }
});
