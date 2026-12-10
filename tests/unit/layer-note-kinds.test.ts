// A layer's note and its two kinds (CODE_GRAPH.md, "Where a language's tool comes from";
// trustmybot/tmb#728): each part of the note is given its kind where it is written, "actionable" for
// a cause the user can change on this machine or in this repo, "informational" for a fact no user can
// change. layers.strategy_note keeps every part; layers.actionable_note holds the actionable ones
// alone, and the build's stats carry both, on a fresh build and on a layer reused as it is. A graph of
// schema 25 opens with the new column and its layers are rebuilt. The Rust tool is rust-analyzer's
// adapter with its answers replaced, on a stand-in rust-analyzer on PATH, so the test needs no Rust
// tools; a shell script stands for a language with no language tool.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, EXTRACTOR_VERSION } from "../../src/build.ts";
import { GRAPH_SCHEMA_VERSION, layerInformationalNoteParts, layerNoteColumn, layerNoteParts, layerRow, openGraphDb } from "../../src/database/db.ts";
import type { OpenedTool, ToolAnswer } from "../../src/languages/contract.ts";
import { rustAnalyzer } from "../../src/languages/rust/tool.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const CARGO_TOML = '[package]\nname = "orchard"\nversion = "0.1.0"\nedition = "2021"\n';
const LIB = "pub fn walk(n: u32) -> u32 {\n    walk(n - 1)\n}\n";
const SCRIPT = "go() {\n  wc -l\n}\nstart() {\n  go\n}\n";

/** What the stand-in tool writes through its `note`; the build prefixes it with the language and the tool. */
const TOOL_NOTE = "the repo's installed crates are missing; fetch them, then index again.";
const WRITTEN_TOOL_NOTE = `rust: rust-analyzer: ${TOOL_NOTE}`;

/** A layer's stored note read back in parts: every part, and the actionable ones. */
const notesOf = (row: { strategy_note: string | null; actionable_note: string | null } | null) => ({ all: layerNoteParts(row?.strategy_note ?? null), actionable: layerNoteParts(row?.actionable_note ?? null) });
const NO_TOOL = "bash: no language tool, so name-based resolution";

let bin: string;
const projects: string[] = [];
const realOpen = rustAnalyzer.open;

beforeAll(() => {
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-note-kinds-bin-")));
  writeFileSync(path.join(bin, "rust-analyzer"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'rust-analyzer 1.95.0 (fake 2026-01-01)'; exit 0; fi\nexit 1\n");
  chmodSync(path.join(bin, "rust-analyzer"), 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
  const opened: OpenedTool = {
    answer(input, writeNote) {
      writeNote(TOOL_NOTE);
      return input.calls.map((): ToolAnswer => ({ state: "unresolved" }));
    },
  };
  rustAnalyzer.open = () => opened;
});

afterAll(() => {
  rustAnalyzer.open = realOpen;
  restoreEnv();
  for (const dir of projects) rmSync(dir, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

/** A new repo with `files` committed; returns its folder and the commit. */
function repo(files: Record<string, string>): { dir: string; sha: string } {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-note-kinds-")));
  projects.push(dir);
  git(dir, "init", "-q", "-b", "main");
  return { dir, sha: commitFiles(dir, { ".gitignore": RECORD_IGNORE, ...files }) };
}

describe("the kinds of a layer's note", () => {
  test("a language with no language tool alone: the note informs, and nothing in it is for the user to act on", async () => {
    const { dir, sha } = repo({ "tools/run.sh": SCRIPT });
    const db = openGraphDb(dir, null);
    try {
      const stats = await buildLayer(db, dir, sha, "b", { force: true, strategy: "type-based" });
      expect(stats.strategyNote).toBe(NO_TOOL);
      expect(stats.actionableNote).toBeNull();
      expect(notesOf(layerRow(db, "b"))).toEqual({ all: [NO_TOOL], actionable: [] });
    } finally {
      db.close();
    }
  });

  test("a tool's own note is for the user to act on", async () => {
    const { dir, sha } = repo({ "Cargo.toml": CARGO_TOML, "src/lib.rs": LIB });
    const db = openGraphDb(dir, null);
    try {
      const stats = await buildLayer(db, dir, sha, "b", { force: true, strategy: "type-based" });
      expect(stats.strategyNote).toBe(WRITTEN_TOOL_NOTE);
      expect(stats.actionableNote).toBe(WRITTEN_TOOL_NOTE);
      expect(notesOf(layerRow(db, "b"))).toEqual({ all: [WRITTEN_TOOL_NOTE], actionable: [WRITTEN_TOOL_NOTE] });
    } finally {
      db.close();
    }
  });

  test("both kinds: the note keeps every part in its order, and the actionable parts are stored apart; a reused layer gives both back", async () => {
    const { dir, sha } = repo({ "Cargo.toml": CARGO_TOML, "src/lib.rs": LIB, "tools/run.sh": SCRIPT });
    const db = openGraphDb(dir, null);
    try {
      const built = await buildLayer(db, dir, sha, "b", { force: true, strategy: "type-based" });
      expect(built.strategyNote).toBe(`${NO_TOOL}; ${WRITTEN_TOOL_NOTE}`);
      expect(built.actionableNote).toBe(WRITTEN_TOOL_NOTE);
      expect(notesOf(layerRow(db, "b"))).toEqual({ all: [NO_TOOL, WRITTEN_TOOL_NOTE], actionable: [WRITTEN_TOOL_NOTE] });
      // Built again at the same commit with nothing changed: the layer is kept as it is, its notes read back.
      const builtAt = layerRow(db, "b")!.built_at;
      const reused = await buildLayer(db, dir, sha, "b", { strategy: "type-based" });
      expect(layerRow(db, "b")!.built_at).toBe(builtAt);
      expect(reused).toMatchObject({ strategyNote: built.strategyNote, actionableNote: WRITTEN_TOOL_NOTE });
    } finally {
      db.close();
    }
  });

  test("a layer built by name-based resolution has neither", async () => {
    const { dir, sha } = repo({ "Cargo.toml": CARGO_TOML, "src/lib.rs": LIB, "tools/run.sh": SCRIPT });
    const db = openGraphDb(dir, null);
    try {
      const stats = await buildLayer(db, dir, sha, "b", { force: true, strategy: "name-based" });
      expect(stats).toMatchObject({ strategyNote: null, actionableNote: null });
      expect(layerRow(db, "b")).toMatchObject({ strategy_note: null, actionable_note: null });
    } finally {
      db.close();
    }
  });
});

describe(`schema ${GRAPH_SCHEMA_VERSION}: the upgrade from 25`, () => {
  test("a graph of schema 25 opens with the column, keeps each layer's note, and its layers, marked as built by an older extractor, are rebuilt", async () => {
    const { dir, sha } = repo({ "Cargo.toml": CARGO_TOML, "src/lib.rs": LIB, "tools/run.sh": SCRIPT });
    const old = openGraphDb(dir, null);
    await buildLayer(old, dir, sha, "base", { force: true, strategy: "type-based" });
    const note = layerRow(old, "base")!.strategy_note;
    // The layers table as schema 25 made it: no column for the parts the user can act on.
    old.run("ALTER TABLE layers DROP COLUMN actionable_note");
    old.run("PRAGMA user_version = 25");
    old.close();
    const upgraded = openGraphDb(dir, null);
    try {
      expect(upgraded.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
      expect(GRAPH_SCHEMA_VERSION).toBe(26);
      expect(layerRow(upgraded, "base")).toMatchObject({ commit_sha: sha, extractor: 0, strategy_note: note, actionable_note: null });
      // The next read at the very same commit rebuilds the layer, which fills the column.
      const rebuilt = await buildLayer(upgraded, dir, sha, "base", { strategy: "type-based" });
      expect(rebuilt.actionableNote).toBe(WRITTEN_TOOL_NOTE);
      expect(layerRow(upgraded, "base")).toMatchObject({ extractor: EXTRACTOR_VERSION, strategy_note: note });
      expect(notesOf(layerRow(upgraded, "base")).actionable).toEqual([WRITTEN_TOOL_NOTE]);
    } finally {
      upgraded.close();
    }
  });

  test("a new graph's layers table holds the column, and opening it again changes nothing", () => {
    const { dir } = repo({ "src/lib.rs": LIB });
    openGraphDb(dir, null).close();
    const db = openGraphDb(dir, null);
    try {
      expect(db.query("SELECT 1 AS found FROM pragma_table_info('layers') WHERE name = 'actionable_note'").get()).toEqual({ found: 1 });
    } finally {
      db.close();
    }
  });
});

describe("the informational parts of a layer's note", () => {
  const informational = (strategy_note: string | null, actionable_note: string | null) => layerInformationalNoteParts({ strategy_note, actionable_note });

  test("a note a build wrote as JSON: every part that is not actionable, unchanged", () => {
    expect(informational(layerNoteColumn([NO_TOOL, WRITTEN_TOOL_NOTE]), layerNoteColumn([WRITTEN_TOOL_NOTE]))).toEqual([NO_TOOL]);
    expect(informational(layerNoteColumn([WRITTEN_TOOL_NOTE]), layerNoteColumn([WRITTEN_TOOL_NOTE]))).toEqual([]);
    expect(informational(layerNoteColumn([NO_TOOL]), null)).toEqual([NO_TOOL]);
    expect(informational(null, null)).toEqual([]);
  });

  test("an older build's prose: the actionable prose comes out only as a whole run of \"; \"-separated segments", () => {
    const action = "go: gopls cannot run (not found); `code-graph tools install` installs it, so name-based resolution";
    expect(informational(`${NO_TOOL}; ${action}`, action)).toEqual([NO_TOOL]);
    expect(informational(`${action}; ${NO_TOOL}`, action)).toEqual([NO_TOOL]);
    expect(informational(`${NO_TOOL}; ${action}; c: no language tool`, action)).toEqual([`${NO_TOOL}; c: no language tool`]);
    expect(informational(action, action)).toEqual([]);
    expect(informational(NO_TOOL, null)).toEqual([NO_TOOL]);
  });

  test("an older build's prose: text that matches only inside a segment is never taken out", () => {
    expect(informational("bash: no tool, so x; y", "so x")).toEqual(["bash: no tool, so x; y"]);
    expect(informational("a; bb", "b")).toEqual(["a; bb"]);
    expect(informational("aa; b", "a")).toEqual(["aa; b"]);
  });
});
