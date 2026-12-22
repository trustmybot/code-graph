// Links from code to the settings key it reads (CODE_GRAPH.md, "Settings keys"): a `reads_config` edge
// from the symbol that reads to the `setting` node, made only on proof. The build resolves a read any
// language states (its file's specifier and its key path); TypeScript states a static key read on a
// default or namespace import of a JSON file.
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
    const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files });
    const db = openGraphDb(project, null);
    const stats = await buildLayer(db, project, sha, LAYER, { force: true });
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
});
