// stats from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read side"): it answers exactly
// what statsOf answers on the same graph.db and layer, and refuses an unknown layer and a graph of a
// newer schema in the TypeScript read's words. The graph is built by today's TypeScript indexer;
// rust-analyzer's adapter has its answers replaced, on a stand-in rust-analyzer on PATH, so the
// fixture has resolved, external and unresolved calls, and unresolved reasons, without Rust tools.
// Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../../src/build.ts";
import { BASE_LAYER, GRAPH_SCHEMA_VERSION, graphDbPath, layerRow, newerGraphRefusal, openGraphDb, openGraphFileReadOnly } from "../../../src/database/db.ts";
import type { OpenedTool, ToolAnswer } from "../../../src/languages/contract.ts";
import { rustAnalyzer } from "../../../src/languages/rust/tool.ts";
import { statsNative } from "../../../src/native/index.ts";
import { openRead, statsOf } from "../../../src/read/index.ts";
import { restoreEnv, setEnv } from "../../lib/env.ts";
import { git } from "../../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../../lib/project.ts";
import { ensureNativeAddon, expectNativeParity } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const CARGO_TOML = '[package]\nname = "orchard"\nversion = "0.1.0"\nedition = "2021"\n';

const LIB = ["pub fn walk(n: u32) -> u32 {", "    held(n) + dyn_call(n) + plain(n) + plain_again(n) + outside(n) + walk(n - 1)", "}", ""].join("\n");

let project: string;
let bin: string;
let scratch: string;
let dbFile: string;
const realOpen = rustAnalyzer.open;

/** A copy of the base layer's row under `layer`, with the columns in `set` written straight into it. */
function writeLayer(db: Database, layer: string, set: { strategy_note?: string | null; actionable_note?: string | null; not_read?: string }): void {
  db.run("CREATE TEMP TABLE copied AS SELECT * FROM layers WHERE layer = ?", [BASE_LAYER]);
  db.run("UPDATE copied SET layer = ?", [layer]);
  for (const [column, value] of Object.entries(set)) db.run(`UPDATE copied SET ${column} = ?`, [value]);
  db.run("INSERT INTO layers SELECT * FROM copied");
  db.run("DROP TABLE copied");
}

beforeAll(async () => {
  ensureNativeAddon();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-stats-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-stats-bin-")));
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-stats-scratch-")));
  writeFileSync(path.join(bin, "rust-analyzer"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'rust-analyzer 1.95.0 (fake 2026-01-01)'; exit 0; fi\nexit 1\n");
  chmodSync(path.join(bin, "rust-analyzer"), 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
  // Two reasons tie at one call each, two calls state none, `outside` is external and `walk` resolves.
  const opened: OpenedTool = {
    answer(input) {
      const walk = input.nodes.findIndex((n) => n.name === "walk");
      const answers: Record<string, ToolAnswer> = {
        held: { state: "unresolved", reason: "indirect" },
        dyn_call: { state: "unresolved", reason: "untyped-receiver" },
        plain: { state: "unresolved" },
        plain_again: { state: "unresolved" },
        outside: { state: "external" },
        walk: { nodes: [walk] },
      };
      return input.calls.map((c) => answers[c.name] ?? { state: "unresolved" });
    },
  };
  rustAnalyzer.open = () => opened;
  git(project, "init", "-q", "-b", "main");
  const sha = commitFiles(project, {
    ".gitignore": RECORD_IGNORE,
    "Cargo.toml": CARGO_TOML,
    "src/lib.rs": LIB,
    // A language the graph does not read, and a path a rule leaves out.
    "scripts/tool.rb": "def tool\n  1\nend\n",
    "dist/bundle.js": "console.log(1);\n",
  });
  const db = openGraphDb(project, null);
  try {
    await buildLayer(db, project, sha, BASE_LAYER, { force: true, strategy: "type-based" });
    writeLayer(db, "json-notes", { strategy_note: JSON.stringify(["Python by name; no checker", "act on this", "Go by name"]), actionable_note: JSON.stringify(["act on this"]) });
    writeLayer(db, "prose-notes", { strategy_note: "Python by name; act on this; TypeScript react; no checker", actionable_note: "act on this" });
    writeLayer(db, "no-notes", { strategy_note: null, actionable_note: null });
    writeLayer(db, "statements", { not_read: JSON.stringify({ languages: [{ name: "Ruby", files: 1 }], leftOut: [], statements: 3 }) });
    writeLayer(db, "bad-not-read", { not_read: "not json" });
  } finally {
    db.close();
  }
  dbFile = graphDbPath(project);
}, 600_000);

afterAll(() => {
  rustAnalyzer.open = realOpen;
  restoreEnv();
  for (const dir of [project, bin, scratch]) if (dir) rmSync(dir, { recursive: true, force: true });
});

const typeScriptStats = (db: Database, layer: string) => statsOf(db, layerRow(db, layer)!);

/** The message `run` throws. */
function errorOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected an error, got none");
}

/** A copy of the graph under `dir`/.code-graph, its schema set to `version`; the copy's path. */
function graphOfSchema(dir: string, version: number): string {
  const file = graphDbPath(dir);
  mkdirSync(path.dirname(file), { recursive: true });
  copyFileSync(dbFile, file);
  const db = new Database(file);
  db.run(`PRAGMA user_version = ${version}`);
  db.close();
  return file;
}

describe("stats from the Rust addon", () => {
  test("deep-equals statsOf on a build with resolved, external and unresolved calls, tied reasons and calls with none", () => {
    const expected = expectNativeParity(dbFile, BASE_LAYER, statsNative, typeScriptStats);
    // The fixture gives what the test is about.
    expect(expected.calls).toEqual({ resolved: 1, external: 1, unresolved: 4 });
    expect(expected.unresolvedCalls).toEqual([
      { reason: "not-stated", calls: 2 },
      { reason: "indirect", calls: 1 },
      { reason: "untyped-receiver", calls: 1 },
    ]);
  });

  test("deep-equals statsOf on a language the graph does not read and a path left out", () => {
    const expected = expectNativeParity(dbFile, BASE_LAYER, statsNative, typeScriptStats);
    expect(expected.notRead.languages).toEqual([{ name: "Ruby", files: 1 }]);
    expect(expected.notRead.leftOut).toEqual([{ rule: "dist/", files: 1 }]);
    expect("statements" in expected.notRead).toBe(false);
  });

  test("deep-equals statsOf on notes written as a JSON array", () => {
    const expected = expectNativeParity(dbFile, "json-notes", statsNative, typeScriptStats);
    expect(expected.notes).toEqual({ actionable: ["act on this"], informational: ["Python by name; no checker", "Go by name"] });
  });

  test("deep-equals statsOf on older prose notes, split only on whole \"; \" runs", () => {
    const expected = expectNativeParity(dbFile, "prose-notes", statsNative, typeScriptStats);
    expect(expected.notes).toEqual({ actionable: ["act on this"], informational: ["Python by name; TypeScript react; no checker"] });
  });

  test("deep-equals statsOf on a layer with no notes", () => {
    expect(expectNativeParity(dbFile, "no-notes", statsNative, typeScriptStats).notes).toEqual({ actionable: [], informational: [] });
  });

  test("deep-equals statsOf on stored statements not parsed, and on a not_read that is not JSON", () => {
    expect(expectNativeParity(dbFile, "statements", statsNative, typeScriptStats).notRead).toEqual({ languages: [{ name: "Ruby", files: 1 }], leftOut: [], statements: 3 });
    expect(expectNativeParity(dbFile, "bad-not-read", statsNative, typeScriptStats).notRead).toEqual({ languages: [], leftOut: [] });
  });

  test("an unknown layer is refused in the words of the TypeScript read", () => {
    const expected = errorOf(() => openRead(project, undefined, { db: dbFile, layer: "no-such-layer" }));
    expect(expected).toBe(`no layer "no-such-layer" in the code graph at ${dbFile}; name a layer the graph holds`);
    expect(errorOf(() => statsNative(dbFile, "no-such-layer"))).toBe(expected);
  });

  test("a graph of a newer schema is refused as newerGraphRefusal words it", () => {
    const dir = path.join(scratch, "newer");
    const file = graphOfSchema(dir, GRAPH_SCHEMA_VERSION + 1);
    const native = errorOf(() => statsNative(file, BASE_LAYER));
    expect(native).toBe(newerGraphRefusal(file, GRAPH_SCHEMA_VERSION + 1));
    expect(errorOf(() => openGraphDb(dir))).toBe(native);
  });

  test("a graph of an older schema is refused as a read-only open words it, not upgraded", () => {
    const file = graphOfSchema(path.join(scratch, "older"), GRAPH_SCHEMA_VERSION - 1);
    expect(errorOf(() => statsNative(file, BASE_LAYER))).toBe(errorOf(() => openGraphFileReadOnly(file)));
  });
});
