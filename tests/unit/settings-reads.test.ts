// Links from code to the settings key it reads (CODE_GRAPH.md, "Settings keys"): a `reads_config` edge
// from the symbol that reads to the `setting` node, made only on proof. The build resolves a read any
// language states (its file's specifier and its key path); TypeScript states a static key read on a
// default or namespace import of a JSON file.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type BuildStats, buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { Collector, NODE_LABELS } from "../../src/languages/contract.ts";
import { type Candidate, Resolver } from "../../src/resolve.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

const LAYER = "base";
const lines = (...l: string[]): string => `${l.join("\n")}\n`;

describe("the build resolves a settings read any language states", () => {
  // A hand-built extraction: a file of no particular language reads keys of a YAML file beside it.
  const candidates: Candidate[] = [
    { id: 0, path: "app/conf.yaml", kind: NODE_LABELS.file, qualified_name: "app/conf.yaml" },
    { id: 1, path: "app/conf.yaml", kind: NODE_LABELS.setting, qualified_name: "db", parent: 0 },
    { id: 2, path: "app/conf.yaml", kind: NODE_LABELS.setting, qualified_name: "db.url", parent: 1 },
    { id: 3, path: "app/run.any", kind: NODE_LABELS.file, qualified_name: "app/run.any" },
    { id: 4, path: "app/other.any", kind: NODE_LABELS.file, qualified_name: "app/other.any" },
    // A key named like a function: a call of that name never resolves to it.
    { id: 5, path: "app/conf.yaml", kind: NODE_LABELS.setting, qualified_name: "start", parent: 0 },
  ];
  const read = (key: string[], file = "./conf.yaml") => {
    const out = new Collector();
    out.settingRead(0, file, key, key.join("."), 1, 0);
    return out.edges[0]!;
  };
  const resolver = new Resolver(candidates, []);

  test("a read of a key resolves to that key's node", () => {
    expect(read(["db", "url"])).toMatchObject({ kind: "reads_config", hint: "./conf.yaml", key: ["db", "url"] });
    expect(resolver.resolve("app/run.any", read(["db", "url"]))).toEqual({ dst: 2, how: "exact" });
    expect(resolver.resolve("app/run.any", read(["db"]))).toEqual({ dst: 1, how: "exact" });
  });

  test("a path past the keys resolves to the deepest leading part that is a key", () => {
    expect(resolver.resolve("app/run.any", read(["db", "url", "host", "x"]))).toEqual({ dst: 2, how: "exact" });
  });

  test("no target when no leading part is a key, or the file is no settings file the graph reads", () => {
    expect(resolver.resolve("app/run.any", read(["cache", "db"]))).toBeNull();
    expect(resolver.resolve("app/run.any", read(["db"], "./other.any"))).toBeNull();
    expect(resolver.resolve("app/run.any", read(["db"], "./missing.yaml"))).toBeNull();
  });

  test("a setting is never a call's target", () => {
    expect(resolver.resolve("app/conf.yaml", { src: 0, kind: "calls", dst_name: "start", line: 1, hint: null, call: 1, pos: 0 })).toBeNull();
    expect(resolver.declaresAtTop("start")).toBe(false);
  });
});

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
    const { stats, reads, db } = await built({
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
    expect(stats.unresolved).toBe(0);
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
