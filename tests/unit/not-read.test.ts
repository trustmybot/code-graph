// The graph names what it does not read (trustmybot/tmb#234): code in a language code-graph has no
// module for is counted by language, files left out by rule are counted by rule, and a lookup
// that finds nothing says so instead of reading as "there is nothing".
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type GraphView, indexProject, openView } from "../lib/workspace.ts";
import { find, GRAPH_SCHEMA_VERSION, lookupSymbol, notReadLines, notReadNote, notReadSummary, openGraphDb, scope } from "../../src/index.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "claude-code" } as Actor;

setDefaultTimeout(30_000);

let project: string;
let store: Store;
const context = () => ({ projectDir: project });

const FIXTURE: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/index.ts": "export function serve() { return 1; }\n",
  "build/script.ts": "export function buildSite() { return 2; }\n",
  "Command.kt": "class Command { fun executeC(): Int = 0 }\n",
  "Args.kt": "class Args { fun noArgs(): Int = 0 }\n",
  "lib/thing.rb": "def thing; end\n",
  "dist/app.js": "export function bundled() {}\n",
  "dist/app.js.map": "{}\n",
  "package-lock.json": "{}\n",
  "README.md": "# demo\n",
};

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-not-read-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FIXTURE)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
});

afterEach(() => {
  store.close();
  rmSync(project, { recursive: true, force: true });
});

// Which language a file is counted under, and which rules leave a file out, are the Rust build's:
// rust/build/src/languages.rs (code_no_module_reads_is_named), rust/read/src/linguist.rs,
// rust/build/src/lib.rs (rules_leave_out_what_the_typescript_does) and tests/unit/native/file-choice.test.ts.

test("the index names the languages it does not read and the files it left out, with counts", async () => {
  const stats = await indexProject(project, store, { rebuild: false });
  expect(stats.notRead).toEqual({
    languages: [
      { name: "Kotlin", files: 2 },
      { name: "Ruby", files: 1 },
    ],
    leftOut: [
      { rule: "dist/", files: 2 },
      { rule: "lockfiles", files: 1 },
    ],
  });
  expect(notReadSummary(stats.notRead)).toBe("not read: Kotlin 2 files, Ruby 1 file; left out: dist/ 2 files, lockfiles 1 file");
  // Unread languages are not "not parsed": that stays for files code-graph reads and could not.
  expect(stats.notParsed).toBe(0);
});

test("a tracked build/ folder is in the graph", async () => {
  await indexProject(project, store, { rebuild: false });
  const view = await openView(project, store);
  try {
    expect(view.db.query("SELECT count(*) AS n FROM symbols WHERE layer = ? AND qualified_name = 'buildSite'").get(view.layer)).toEqual({ n: 1 });
  } finally {
    view.db.close();
  }
});

// Ported from tmb's handler tests: a lookup that comes back empty adds the package's notReadNote,
// as the lookup tools do, and one that finds something adds nothing.
async function onGraph<T>(read: (view: GraphView) => T): Promise<T> {
  const view = await openView(project, store);
  try {
    return read(view);
  } finally {
    view.db.close();
  }
}

test("a lookup that finds nothing names the languages the graph does not read", async () => {
  await onGraph((view) => {
    const found = find(view.db, view.layer, "executeC");
    expect(found.some((h) => h.kind === "symbol")).toBe(false);
    expect(found).toEqual([]);
    expect(notReadNote(view.db, view.layer).unreadLanguages).toEqual([{ name: "Kotlin", files: 2 }, { name: "Ruby", files: 1 }]);

    expect(lookupSymbol(view.db, view.layer, "executeC").cards).toEqual([]);
    const note = notReadNote(view.db, view.layer, "executeC");
    expect(note.unreadLanguages?.map((l) => l.name)).toEqual(["Kotlin", "Ruby"]);
    expect(notReadLines(note)).toEqual(["The code graph does not read Kotlin (2 files), Ruby (1 file); what is there is not searched."]);

    const scoped = scope(view.db, view.layer, { objective: "zzzqqq", anchors: [] });
    expect([scoped.files, scoped.tests]).toEqual([[], []]);
    expect(notReadNote(view.db, view.layer).unreadLanguages?.length).toBe(2);

    // A lookup that finds something says nothing about it: the tools add the note only to an empty answer.
    expect(lookupSymbol(view.db, view.layer, "serve").cards.length).toBe(1);
  });
});

test("a lookup of a file in an unread language says the file is there and its language is not read", async () => {
  await onGraph((view) => {
    expect(lookupSymbol(view.db, view.layer, "Command.kt").cards).toEqual([]);
    const note = notReadNote(view.db, view.layer, "Command.kt");
    expect(note.unreadFile).toEqual({ path: "Command.kt", language: "Kotlin" });
    expect(notReadLines(note)).toEqual(["Command.kt is in the graph, but the code graph does not read Kotlin, so it has no symbols."]);
  });
});

test("a graph of schema 4 takes the new column and is rebuilt with the counts on the next read", async () => {
  await indexProject(project, store, { rebuild: false });
  const old = openGraphDb(project);
  old.run("ALTER TABLE layers DROP COLUMN not_read");
  old.run("UPDATE layers SET extractor = extractor - 1");
  old.run("PRAGMA user_version = 4");
  old.close();
  const view = await openView(project, store);
  try {
    expect(view.db.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
    const row = view.db.query("SELECT not_read FROM layers WHERE layer = 'base'").get() as { not_read: string };
    expect(JSON.parse(row.not_read).languages[0]).toEqual({ name: "Kotlin", files: 2 });
  } finally {
    view.db.close();
  }
});
