// A layer's note and its two kinds (CODE_GRAPH.md, "Where a language's tool comes from";
// trustmybot/tmb#728): each part of the note is given its kind where it is written, "actionable" for
// a cause the user can change on this machine or in this repo, "informational" for a fact no user can
// change. layers.strategy_note keeps every part; layers.actionable_note holds the actionable ones
// alone, and the build's stats carry both, on a fresh build and on a layer reused as it is. A graph of
// schema 25 opens with the new column and its layers are rebuilt. The Rust tool is a stand-in
// rust-analyzer on PATH whose `scip` run fails, so the test needs no Rust tools; a shell script stands for a language with no language tool.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, EXTRACTOR_VERSION, GRAPH_SCHEMA_VERSION, layerInformationalNoteParts, layerNoteParts, layerNoteText, layerRow, openGraphDb } from "../../src/index.ts";
import { createServer } from "../../src/mcp/index.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";
import { ensureCliBinary } from "./native/cli-binary.ts";
import { runCli } from "./rust-cli.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const CARGO_TOML = '[package]\nname = "orchard"\nversion = "0.1.0"\nedition = "2021"\n';
const LIB = "pub fn walk(n: u32) -> u32 {\n    walk(n - 1)\n}\n";
const SCRIPT = "go() {\n  wc -l\n}\nstart() {\n  go\n}\n";

/** The note the stand-in rust-analyzer gives: its `scip` run fails, a cause the user can change; the build prefixes the language, the tool and the project's folder. */
const WRITTEN_TOOL_NOTE = "rust: rust-analyzer: .: `rust-analyzer scip` failed (no output, exit status 1)";

/** A layer's stored note read back in parts: every part, and the actionable ones. */
const notesOf = (row: { strategy_note: string | null; actionable_note: string | null } | null) => ({ all: layerNoteParts(row?.strategy_note ?? null), actionable: layerNoteParts(row?.actionable_note ?? null) });
const NO_TOOL = "bash: no language tool, so name-based resolution";

let bin: string;
const projects: string[] = [];

/** A note's parts as a build stores them in its column: JSON, or null for none (layerNoteColumn of the deleted src/database/db.ts). */
const layerNoteColumn = (parts: readonly string[]): string | null => (parts.length === 0 ? null : JSON.stringify(parts));

beforeAll(() => {
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-note-kinds-bin-")));
  writeFileSync(path.join(bin, "rust-analyzer"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'rust-analyzer 1.95.0 (fake 2026-01-01)'; exit 0; fi\nexit 1\n");
  chmodSync(path.join(bin, "rust-analyzer"), 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
});

afterAll(() => {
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

describe("schema 26: the upgrade from 25", () => {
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
      expect(GRAPH_SCHEMA_VERSION).toBeGreaterThanOrEqual(26);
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

describe("a note that quotes a tool's error of several lines, with an escape code", () => {
  /** What the stand-in `java -version` prints on standard error before it fails, for the shell's printf. */
  const JAVA_ERROR = "\\033[31mUnable to locate a Java Runtime.\\033[0m\\r\\n\\tPlease install one.\\n";
  /** The note of the build, and the same note as a build stored it before notes were cleaned. */
  let JAVA_NOTE: string;
  let STORED: string;

  let dir: string;
  let sha: string;
  beforeAll(() => {
    ensureCliBinary();
    writeFileSync(path.join(bin, "java"), `#!/bin/sh\nprintf '${JAVA_ERROR}' >&2\nexit 1\n`);
    chmodSync(path.join(bin, "java"), 0o755);
    const noteOf = (error: string) => `java: javac cannot run (the \`java\` at ${path.join(bin, "java")} does not run (\`java -version\` failed: ${error}); install the language's toolchain, as code-graph installs no language), so name-based resolution`;
    JAVA_NOTE = noteOf("Unable to locate a Java Runtime. Please install one.");
    STORED = noteOf("\u001b[31mUnable to locate a Java Runtime.\u001b[0m\r\n\tPlease install one.");
    ({ dir, sha } = repo({ "Till.java": "class Till {\n  int ring() {\n    return 1;\n  }\n}\n", "tools/run.sh": SCRIPT }));
  }, 600_000);

  /** What `code-graph <args>` prints on standard output in the repo. */
  async function cli(...args: string[]): Promise<string> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, { cwd: dir, out: (text) => void out.push(text), err: (text) => void err.push(text) });
    expect({ code, err: code === 0 ? "" : err.join("\n") }).toEqual({ code: 0, err: "" });
    return out.join("\n");
  }

  /** The text of an MCP tool's answer in the repo. */
  async function mcp(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(dir).connect(serverSide);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientSide);
    try {
      const { content } = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
      return content[0]!.text;
    } finally {
      await client.close();
    }
  }

  /** Each answer that shows the layer's notes holds them as one line. */
  async function expectOneLineAnswers(): Promise<void> {
    const all = `${NO_TOOL}; ${JAVA_NOTE}`;
    const header = `Resolution: name-based (${all}). `;
    const stats = (await cli("stats")).split("\n");
    expect(stats[0]).toContain(header);
    expect(stats).toContain(`Note (actionable): ${JAVA_NOTE}`);
    expect(stats).toContain(`Note (informational): ${NO_TOOL}`);
    const json = JSON.parse(await cli("stats", "--json"));
    expect(json.notes).toEqual({ actionable: [JAVA_NOTE], informational: [NO_TOOL] });
    expect(json.freshness.note).toBe(all);
    expect((await cli("find", "ring")).split("\n")[0]).toContain(header);
    expect((await cli("symbol", "ring")).split("\n")[0]).toContain(header);
    expect((await mcp("code_graph_stats")).split("\n")).toContain(`Note (actionable): ${JAVA_NOTE}`);
    expect(JSON.parse(await mcp("code_graph_find", { query: "ring" })).freshness.note).toBe(all);
  }

  test("a build stores it as one line, and every answer that shows notes prints it so", async () => {
    expect((await cli("index")).split("\n")).toContain(`Note: ${NO_TOOL}; ${JAVA_NOTE}`);
    const db = openGraphDb(dir, null);
    try {
      expect(notesOf(layerRow(db, MAIN_LAYER))).toEqual({ all: [NO_TOOL, JAVA_NOTE], actionable: [JAVA_NOTE] });
      expect(layerRow(db, MAIN_LAYER)!.actionable_note).toBe(layerNoteColumn([JAVA_NOTE]));
      const stats = await buildLayer(db, dir, sha, "b", { force: true, strategy: "type-based" });
      expect(stats).toMatchObject({ strategyNote: `${NO_TOOL}; ${JAVA_NOTE}`, actionableNote: JAVA_NOTE });
    } finally {
      db.close();
    }
    await expectOneLineAnswers();
  });

  test("a graph that stores it with its line breaks, as JSON or as an older build's prose, shows it as one line", async () => {
    await cli("index");
    const columns = [
      [layerNoteColumn([NO_TOOL, STORED]), layerNoteColumn([STORED])],
      [`${NO_TOOL}; ${STORED}`, STORED],
    ];
    for (const [strategy, actionable] of columns) {
      const db = openGraphDb(dir, null);
      try {
        db.run("UPDATE layers SET strategy_note = ?, actionable_note = ? WHERE layer = ?", [strategy!, actionable!, MAIN_LAYER]);
        expect(layerNoteText(layerRow(db, MAIN_LAYER)!.strategy_note)).toBe(`${NO_TOOL}; ${JAVA_NOTE}`);
        expect(layerInformationalNoteParts(layerRow(db, MAIN_LAYER)!)).toEqual([NO_TOOL]);
      } finally {
        db.close();
      }
      await expectOneLineAnswers();
    }
  });
});
