// Why an unresolved call has no target, as the build stores and shows it (CODE_GRAPH.md, "The three
// states of a call site"): a tool's unresolved answer may say why, from a closed set of reasons; the
// build stores the reason on the call's row only when the call is unresolved, counts the unresolved
// calls per reason with no reason counted as not-stated, the index summary prints the split, and the
// symbol card's callee row carries the reason and still no target. A graph of schema 23 opens with the
// column and its layers are rebuilt; one of schema 24 keeps its edges and accepts the newer reason. The tool here is rust-analyzer's adapter with its answers
// replaced, on a stand-in rust-analyzer on PATH, so the test needs no Rust tools.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, type BuildStats, EXTRACTOR_VERSION } from "../../src/build.ts";
import { GRAPH_SCHEMA_VERSION, openGraphDb } from "../../src/database/db.ts";
import { type OpenedTool, type ToolAnswer, UNRESOLVED_REASONS } from "../../src/languages/contract.ts";
import { rustAnalyzer } from "../../src/languages/rust/tool.ts";
import { lookupSymbol } from "../../src/lookups.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const CARGO_TOML = '[package]\nname = "orchard"\nversion = "0.1.0"\nedition = "2021"\n';

const LIB = [
  "pub fn walk(n: u32) -> u32 {",
  "    held(n) + dyn_call(n) + plain(n) + outside(n) + walk(n - 1)",
  "}",
  "",
].join("\n");

let project: string;
let bin: string;
let db: Database;
let stats: BuildStats;
const realOpen = rustAnalyzer.open;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-unresolved-reasons-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-unresolved-reasons-bin-")));
  // A rust-analyzer on PATH, so the build finds a copy; its answers are the stand-in's below.
  writeFileSync(path.join(bin, "rust-analyzer"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'rust-analyzer 1.95.0 (fake 2026-01-01)'; exit 0; fi\nexit 1\n");
  chmodSync(path.join(bin, "rust-analyzer"), 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
  // `held` and `dyn_call` are unresolved with a reason, `plain` with none; `outside` is external with
  // a stray reason the build must not store; `walk` resolves.
  const opened: OpenedTool = {
    answer(input) {
      const walk = input.nodes.findIndex((n) => n.name === "walk");
      const answers: Record<string, ToolAnswer> = {
        held: { state: "unresolved", reason: "indirect" },
        dyn_call: { state: "unresolved", reason: "untyped-receiver" },
        plain: { state: "unresolved" },
        outside: { state: "external", reason: "indirect" } as unknown as ToolAnswer,
        walk: { nodes: [walk] },
      };
      return input.calls.map((c) => answers[c.name] ?? { state: "unresolved" });
    },
  };
  rustAnalyzer.open = () => opened;
  git(project, "init", "-q", "-b", "main");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, "Cargo.toml": CARGO_TOML, "src/lib.rs": LIB });
  db = openGraphDb(project, null);
  stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
});

afterAll(() => {
  rustAnalyzer.open = realOpen;
  db?.close();
  restoreEnv();
  rmSync(project, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

type Row = { dst_name: string; call_state: string; reason: string | null };
const callRows = (): Row[] => db.query("SELECT dst_name, call_state, reason FROM edges WHERE layer = 'b' AND call_state IS NOT NULL ORDER BY pos").all() as Row[];

describe("an unresolved call says why", () => {
  test("the reason is stored on unresolved rows only: none on an external or a resolved call", () => {
    expect(callRows()).toEqual([
      { dst_name: "held", call_state: "unresolved", reason: "indirect" },
      { dst_name: "dyn_call", call_state: "unresolved", reason: "untyped-receiver" },
      { dst_name: "plain", call_state: "unresolved", reason: null },
      { dst_name: "outside", call_state: "external", reason: null },
      { dst_name: "walk", call_state: "resolved", reason: null },
    ]);
  });

  test("the stats count the unresolved calls per reason, with no reason counted as not-stated, most first then by name", () => {
    expect(stats.unresolvedCalls).toEqual([
      { reason: "indirect", calls: 1 },
      { reason: "not-stated", calls: 1 },
      { reason: "untyped-receiver", calls: 1 },
    ]);
  });

  test("the symbol card's callee row carries the reason, and no target", () => {
    const card = lookupSymbol(db, "b", "walk").cards[0]!;
    const byName = new Map(card.callees.map((c) => [c.name, c]));
    expect(byName.get("held")).toMatchObject({ state: "unresolved", reason: "indirect", target: null });
    expect(byName.get("dyn_call")).toMatchObject({ state: "unresolved", reason: "untyped-receiver", target: null });
    expect(byName.get("plain")?.reason).toBeUndefined();
    expect(byName.get("outside")?.reason).toBeUndefined();
  });

  test("a reason outside the set is refused by the table", () => {
    expect(() => db.run("UPDATE edges SET reason = 'guessed' WHERE layer = 'b' AND dst_name = 'plain'")).toThrow();
  });

  test("every reason of the set, outside-produced included, is accepted by a new graph's table", () => {
    expect(UNRESOLVED_REASONS).toContain("outside-produced");
    for (const reason of UNRESOLVED_REASONS) {
      db.run("UPDATE edges SET reason = ? WHERE layer = 'b' AND dst_name = 'plain'", [reason]);
      expect(db.query("SELECT reason FROM edges WHERE layer = 'b' AND dst_name = 'plain'").get()).toEqual({ reason });
    }
    db.run("UPDATE edges SET reason = NULL WHERE layer = 'b' AND dst_name = 'plain'");
  });
});

describe(`schema ${GRAPH_SCHEMA_VERSION}: the upgrade from 24`, () => {
  test("a graph of schema 24 keeps its edges and accepts the reason outside-produced", () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-unresolved-reasons-24-")));
    try {
      const old = openGraphDb(dir, null);
      // The edges table as schema 24 made it: its CHECK holds the reasons of its time, without outside-produced.
      const before = UNRESOLVED_REASONS.filter((r) => r !== "outside-produced").map((r) => `'${r}'`).join(", ");
      const shape = (old.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'edges'").get() as { sql: string }).sql;
      old.run("DROP TABLE edges");
      old.run(shape.replace(/reason\s+TEXT CHECK \(reason IN \([^)]*\)\)/, `reason TEXT CHECK (reason IN (${before}))`));
      old.run("INSERT INTO edges (layer, src_id, dst_name, kind, resolution, line, pos, call_state, strategy, reason) VALUES ('base', 1, 'held', 'call', 'unresolved', 3, 10, 'unresolved', 'type-based', 'indirect')");
      expect(() => old.run("UPDATE edges SET reason = 'outside-produced'")).toThrow();
      old.run("PRAGMA user_version = 24");
      old.close();
      const upgraded = openGraphDb(dir, null);
      try {
        expect(upgraded.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
        expect(upgraded.query("SELECT layer, src_id, dst_name, line, pos, call_state, strategy, reason FROM edges").all()).toEqual([
          { layer: "base", src_id: 1, dst_name: "held", line: 3, pos: 10, call_state: "unresolved", strategy: "type-based", reason: "indirect" },
        ]);
        upgraded.run("UPDATE edges SET reason = 'outside-produced'");
        expect(upgraded.query("SELECT reason FROM edges").get()).toEqual({ reason: "outside-produced" });
        expect(() => upgraded.run("UPDATE edges SET reason = 'guessed'")).toThrow();
        expect(upgraded.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'edges' ORDER BY name").all()).toEqual([
          { name: "edges_dst" },
          { name: "edges_name" },
          { name: "edges_src" },
        ]);
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe(`schema ${GRAPH_SCHEMA_VERSION}: the upgrade from 23`, () => {
  test("a graph of schema 23 opens with the reason column, and its layers, built by an older extractor, are rebuilt", () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-unresolved-reasons-old-")));
    try {
      const old = openGraphDb(dir, null);
      old.run("INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved) VALUES ('base', 'abc', 1, '2026-01-01', 0, 0, 0, 0)");
      old.run("ALTER TABLE edges DROP COLUMN reason");
      old.run("PRAGMA user_version = 23");
      old.close();
      const upgraded = openGraphDb(dir, null);
      try {
        expect(upgraded.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
        expect(upgraded.query("SELECT 1 AS found FROM pragma_table_info('edges') WHERE name = 'reason'").get()).toEqual({ found: 1 });
        // The layer is marked as built by an older extractor, below the one that fills the column, so the next read rebuilds it
        // (schema 26 marks every layer so).
        expect(upgraded.query("SELECT layer, extractor FROM layers").all()).toEqual([{ layer: "base", extractor: 0 }]);
        expect(EXTRACTOR_VERSION).toBeGreaterThan(1);
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
