// stats from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read side"): it answers exactly
// what statsOf in the deleted src/read answered on the same graph.db and layer, and refuses an unknown
// layer and a graph of a newer schema in the TypeScript read's words; those answers are frozen in
// tests/fixtures/expected/unit/native/stats.json (tests/lib/frozen.ts), with the commit, the build time
// and the graph's path, which differ on each run, left out. The graph is built by the package's
// buildLayer with a stand-in rust-analyzer on PATH, whose calls are then given resolved, external and
// unresolved states and unresolved reasons in graph.db, so the fixture has them without Rust tools.
// Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, buildLayer, GRAPH_SCHEMA_VERSION, graphDbPath, newerGraphRefusal, openGraphDb, openGraphFileReadOnly } from "../../../src/index.ts";
import { statsNative } from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { restoreEnv, setEnv } from "../../lib/env.ts";
import { git } from "../../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../../lib/project.ts";
import { ensureNativeAddon } from "./parity.ts";
import { type Io, runCli } from "../rust-cli.ts";
import { openSqlite } from "../../lib/graph-file.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const CARGO_TOML = '[package]\nname = "orchard"\nversion = "0.1.0"\nedition = "2021"\n';

const LIB = ["pub fn walk(n: u32) -> u32 {", "    held(n) + dyn_call(n) + plain(n) + plain_again(n) + outside(n) + walk(n - 1)", "}", ""].join("\n");

let project: string;
let bin: string;
let scratch: string;
let dbFile: string;
/** The fixture's commit, the one every layer was built at. */
let commit: string;
const frozen = frozenAnswers(import.meta.path);

/** The calls of `walk` as the stand-in tool answered them: two reasons tie at one call each, two calls state none, `outside` is external and `walk` resolves. */
const CALL_STATES: Record<string, { state: string; reason: string | null }> = {
  held: { state: "unresolved", reason: "indirect" },
  dyn_call: { state: "unresolved", reason: "untyped-receiver" },
  plain: { state: "unresolved", reason: null },
  plain_again: { state: "unresolved", reason: null },
  outside: { state: "external", reason: null },
  walk: { state: "resolved", reason: null },
};

/**
 * Gives the base layer's calls the states and reasons of CALL_STATES and drops the stand-in tool's
 * notes. `walk` calls itself, so its resolved call is 'exact' with no target node, as the edges table
 * stores a call proven to run the symbol it is written in.
 */
function writeCallStates(db: Database): void {
  for (const [name, { state, reason }] of Object.entries(CALL_STATES)) {
    db.run("UPDATE edges SET call_state = ?, reason = ?, resolution = ? WHERE layer = ? AND kind = 'calls' AND dst_name = ?", [
      state,
      reason,
      state === "resolved" ? "exact" : "unresolved",
      BASE_LAYER,
      name,
    ]);
  }
  db.run("UPDATE layers SET strategy_note = NULL, actionable_note = NULL WHERE layer = ?", [BASE_LAYER]);
}

/** A copy of the base layer's row under `layer`, with the columns in `set` written straight into it. */
function writeLayer(db: Database, layer: string, set: { strategy_note?: string | null; actionable_note?: string | null; not_read?: string }): void {
  db.run("CREATE TEMP TABLE copied AS SELECT * FROM layers WHERE layer = ?", [BASE_LAYER]);
  db.run("UPDATE copied SET layer = ?", [layer]);
  for (const [column, value] of Object.entries(set)) db.run(`UPDATE copied SET ${column} = ?`, [value]);
  db.run("INSERT INTO layers SELECT * FROM copied");
  db.run("DROP TABLE copied");
}

/** The base layer's rows of `table` that `where` picks, copied with the columns in `set` written in. */
function copyRows(db: Database, table: string, where: string, set: Record<string, string | number | null>): void {
  db.run(`CREATE TEMP TABLE copied AS SELECT * FROM ${table} WHERE layer = ? AND ${where}`, [BASE_LAYER]);
  for (const [column, value] of Object.entries(set)) db.run(`UPDATE copied SET ${column} = ?`, [value]);
  db.run(`INSERT INTO ${table} SELECT * FROM copied`);
  db.run("DROP TABLE copied");
}

/** The calls of the base layer under `layer`, resolved by name; with `typed`, one more, resolved by the tool of that language in a file of it. */
function writeCalls(db: Database, layer: string, typed?: string): void {
  copyRows(db, "edges", "call_state IS NOT NULL", { layer, strategy: "name-based" });
  if (typed === undefined) return;
  copyRows(db, "files", "path = 'src/lib.rs'", { layer, path: `typed/${typed}`, lang: typed });
  copyRows(db, "symbols", "id = (SELECT min(src_id) FROM edges WHERE call_state IS NOT NULL)", { layer, path: `typed/${typed}`, id: null });
  const { id } = db.query("SELECT id FROM symbols WHERE layer = ?").get(layer) as { id: number };
  copyRows(db, "edges", "rowid = (SELECT min(rowid) FROM edges WHERE call_state IS NOT NULL)", { layer, src_id: id, strategy: "type-based" });
}

const RUST_FELL_BACK = "rust: rust-analyzer cannot run (it exited 1), so name-based resolution";

beforeAll(async () => {
  ensureNativeAddon();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-stats-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-stats-bin-")));
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-stats-scratch-")));
  writeFileSync(path.join(bin, "rust-analyzer"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'rust-analyzer 1.95.0 (fake 2026-01-01)'; exit 0; fi\nexit 1\n");
  chmodSync(path.join(bin, "rust-analyzer"), 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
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
    writeCallStates(db);
    commit = sha;
    writeLayer(db, "json-notes", { strategy_note: JSON.stringify(["Python by name; no checker", "act on this", "Go by name"]), actionable_note: JSON.stringify(["act on this"]) });
    writeLayer(db, "prose-notes", { strategy_note: "Python by name; act on this; TypeScript react; no checker", actionable_note: "act on this" });
    writeLayer(db, "no-notes", { strategy_note: null, actionable_note: null });
    writeLayer(db, "statements", { not_read: JSON.stringify({ languages: [{ name: "Ruby", files: 1 }], leftOut: [], statements: 3 }) });
    writeLayer(db, "bad-not-read", { not_read: "not json" });
    // Asked to be type-based: every language fell back, or only some did.
    writeLayer(db, "fell-back", { strategy_note: JSON.stringify(["bash: no language tool, so name-based resolution", RUST_FELL_BACK]), actionable_note: JSON.stringify([RUST_FELL_BACK]) });
    writeCalls(db, "fell-back");
    writeLayer(db, "some-fell-back", { strategy_note: JSON.stringify([RUST_FELL_BACK, "python: the user's own Pyrefly 1.5.3 at /bin/pyrefly (ty not found), so type-based resolution"]), actionable_note: JSON.stringify([RUST_FELL_BACK]) });
    writeCalls(db, "some-fell-back", "python");
    writeLayer(db, "no-tool", { strategy_note: JSON.stringify(["bash: no language tool, so name-based resolution"]) });
    writeCalls(db, "no-tool", "rust");
  } finally {
    db.close();
  }
  dbFile = graphDbPath(project);
}, 600_000);

afterAll(() => {
  restoreEnv();
  for (const dir of [project, bin, scratch]) if (dir) rmSync(dir, { recursive: true, force: true });
});

/** A stats answer without what differs on each run: the commit and the build time. */
function steady<T extends { commit: unknown; builtAt: unknown }>(answer: T): Omit<T, "commit" | "builtAt"> {
  const { commit: _commit, builtAt: _builtAt, ...rest } = answer;
  return rest;
}

/** Asserts statsNative answers for `layer` what statsOf answered, past the commit and the build time, and returns the answer. */
function statsParity(layer: string): ReturnType<typeof statsNative> {
  const answer = statsNative(dbFile, layer);
  expect(answer.commit).toBe(commit);
  frozen.expect(`stats of layer ${layer}`, steady(answer));
  return answer;
}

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
  const db = openSqlite(file);
  db.run(`PRAGMA user_version = ${version}`);
  db.close();
  return file;
}

describe("stats from the Rust addon", () => {
  test("answers as statsOf did on a build with resolved, external and unresolved calls, tied reasons and calls with none", () => {
    const expected = statsParity(BASE_LAYER);
    // The fixture gives what the test is about.
    expect(expected.calls).toEqual({ resolved: 1, external: 1, unresolved: 4 });
    expect(expected.unresolvedCalls).toEqual([
      { reason: "not-stated", calls: 2 },
      { reason: "indirect", calls: 1 },
      { reason: "untyped-receiver", calls: 1 },
    ]);
  });

  test("answers as statsOf did on a language the graph does not read and a path left out", () => {
    const expected = statsParity(BASE_LAYER);
    expect(expected.notRead.languages).toEqual([{ name: "Ruby", files: 1 }]);
    expect(expected.notRead.leftOut).toEqual([{ rule: "dist/", files: 1 }]);
    expect("statements" in expected.notRead).toBe(false);
  });

  test("answers as statsOf did on notes written as a JSON array", () => {
    const expected = statsParity("json-notes");
    expect(expected.notes).toEqual({ actionable: ["act on this"], informational: ["Python by name; no checker", "Go by name"] });
  });

  test("answers as statsOf did on older prose notes, split only on whole \"; \" runs", () => {
    const expected = statsParity("prose-notes");
    expect(expected.notes).toEqual({ actionable: ["act on this"], informational: ["Python by name; TypeScript react; no checker"] });
  });

  test("answers as statsOf did on a layer with no notes", () => {
    expect(statsParity("no-notes").notes).toEqual({ actionable: [], informational: [] });
  });

  test("answers as statsOf did on stored statements not parsed, and on a not_read that is not JSON", () => {
    expect(statsParity("statements").notRead).toEqual({ languages: [{ name: "Ruby", files: 1 }], leftOut: [], statements: 3 });
    expect(statsParity("bad-not-read").notRead).toEqual({ languages: [], leftOut: [] });
  });

  test("a type-based layer says name-based when every language fell back, mixed when some did, and type-based when only a toolless one did", () => {
    expect(statsNative(dbFile, "fell-back").strategy).toBe("name-based");
    expect(statsNative(dbFile, "some-fell-back").strategy).toBe("mixed");
    expect(statsNative(dbFile, "no-tool").strategy).toBe("type-based");
  });

  test("code-graph stats and a read's freshness say name-based for a type-based layer whose every language fell back", async () => {
    const copy = path.join(scratch, "fell-back-repo");
    cpSync(project, copy, { recursive: true });
    const db = openSqlite(graphDbPath(copy));
    db.run("UPDATE layers SET strategy_note = ?, actionable_note = ? WHERE layer = ?", [JSON.stringify([RUST_FELL_BACK]), JSON.stringify([RUST_FELL_BACK]), BASE_LAYER]);
    db.run("UPDATE edges SET strategy = 'name-based' WHERE layer = ?", [BASE_LAYER]);
    db.close();
    const out: string[] = [];
    const io: Io = { out: (t) => out.push(t), err: () => {}, cwd: copy };
    expect(await runCli(["stats", "--json"], io)).toBe(0);
    const answer = JSON.parse(out.join("\n"));
    expect(answer.strategy).toBe("name-based");
    expect(answer.freshness.strategy).toBe("name-based");
  });

  test("an unknown layer is refused in the words of the TypeScript read", () => {
    const expected = frozen.value<string>("an unknown layer's refusal").replaceAll("<graph.db>", dbFile);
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
