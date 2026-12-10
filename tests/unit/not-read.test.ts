// The graph names what it does not read (trustmybot/tmb#234): code in a language code-graph has no
// module for is counted by language, files left out by rule are counted by rule, and a lookup
// that finds nothing says so instead of reading as "there is nothing".
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GRAPH_SCHEMA_VERSION, openGraphDb } from "../../src/database/db.ts";
import { fileLanguages, leftOutRule } from "../../src/extract.ts";
import { type GraphView, indexProject, openView } from "../lib/workspace.ts";
import { unreadLanguage, unreadLanguageOf } from "../../src/languages/unread.ts";
import { notReadLines, notReadSummary } from "../../src/not-read.ts";
import { find, lookupSymbol, notReadNote, scope } from "../../src/index.ts";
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

test("a file is counted under the language Linguist names for it when it is code no module reads (trustmybot/tmb#154)", () => {
  const unread = (file: string, text = "") => unreadLanguage(fileLanguages(file, () => text), file);
  expect(unread("cmd/Root.kt")).toBe("Kotlin");
  expect(unread("src/main.rb")).toBe("Ruby");
  expect(unread("lib/x.m", "@interface Gauge : NSObject\n@end\n")).toBe("Objective-C");
  // Vue is markup to Linguist, but holds script.
  expect(unread("App.vue")).toBe("Vue");
  expect(unread("src/a.ts")).toBeNull();
  // C and C++ are read (trustmybot/tmb#355).
  expect(unread("include/x.h", "int x(void);\n")).toBeNull();
  expect(unread("src/x.cc")).toBeNull();
  expect(unread("README.md", "# demo\n")).toBeNull();
  // Linguist's rules leave a `.pl` file with neither Perl's nor Prolog's marks undecided: Perl's module reads it.
  expect(unread("logic/facts.pl", "x.\n")).toBeNull();
  // Undecided between languages no module reads: one of them.
  expect(unread("lib/facts.ecl", "x\n")).toBe("one of ECL, ECLiPSe");
});

test("by its name alone, a path is in the first of its languages that the layer counted", () => {
  const counted = new Set(["Kotlin", "Objective-C"]);
  expect(unreadLanguageOf("cmd/Root.kt", counted)).toBe("Kotlin");
  expect(unreadLanguageOf("lib/x.m", counted)).toBe("Objective-C");
  expect(unreadLanguageOf("src/main.rb", counted)).toBeNull();
  expect(unreadLanguageOf("README.md", counted)).toBeNull();
});

test("Linguist's vendor rules: dist/ and vendor/ are left out, build/ is not", () => {
  expect(leftOutRule("dist/app.js")).toBe("dist/");
  expect(leftOutRule("web/node_modules/x/index.js")).toBe("node_modules/");
  expect(leftOutRule("vendor/lib.go")).toBe("vendor/");
  expect(leftOutRule("build/script.ts")).toBeNull();
});

test("Linguist's lockfiles and minified names are left out at any depth; the wider .lock and .map rules stay", () => {
  for (const dir of ["", "web/", "infra/env/"]) {
    expect(leftOutRule(`${dir}npm-shrinkwrap.json`)).toBe("lockfiles");
    expect(leftOutRule(`${dir}apm.lock.yaml`)).toBe("lockfiles");
    expect(leftOutRule(`${dir}.terraform.lock.hcl`)).toBe("lockfiles");
    expect(leftOutRule(`${dir}lib/a-min.js`)).toBe("minified");
    expect(leftOutRule(`${dir}lib/a.min.css`)).toBe("minified");
    expect(leftOutRule(`${dir}lib/a.min.js`)).toBe("minified");
    expect(leftOutRule(`${dir}yarn.lock`)).toBe("lockfiles");
    expect(leftOutRule(`${dir}Gemfile.lock`)).toBe("lockfiles");
    expect(leftOutRule(`${dir}bun.lockb`)).toBe("lockfiles");
    expect(leftOutRule(`${dir}app.js.map`)).toBe("source maps");
  }
  // Only the whole name: a file that merely ends like one is read.
  expect(leftOutRule("my-npm-shrinkwrap.json")).toBeNull();
  expect(leftOutRule("lib/admin.js")).toBeNull();
  expect(leftOutRule("src/admin.ts")).toBeNull();
  expect(leftOutRule("build/x.ts")).toBeNull();
});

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
