// Each file of the graph stores its language as Linguist names it and that language's type, and an
// index prints the files per language (trustmybot/tmb#389; CODE_GRAPH.md, "What is not read, and a
// file's language"). A graph of the schema before opens, keeps its rows and fills both at the next
// read. Runs against real git repositories.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, GRAPH_SCHEMA_VERSION, openGraphDb } from "../../src/database/db.ts";
import { languageCounts } from "../../src/knowledge/index.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };

let project: string;
let store: Store;

function commit(files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(project, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "change");
}

// Three TypeScript files, two Markdown, two JSON (a tie with Markdown), one shell script with no
// ending, one file Linguist does not know, and one `.inc` file its rules leave as one of several.
const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/a.ts": "export function a(): number { return 1; }\n",
  "src/b.ts": "export function b(): number { return 2; }\n",
  "src/c.ts": "export function c(): number { return 3; }\n",
  "README.md": "# Fixture\n\nA small repo.\n",
  "docs/guide.md": "# Guide\n",
  "package.json": "{}\n",
  "config/settings.json": "{}\n",
  "bin/run": "#!/usr/bin/env bash\necho hi\n",
  "notes.zzunknown": "nothing\n",
  "lib/shared.inc": "x\n",
};

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-language-counts-")));
  git(project, "init", "-q", "-b", "main");
  commit(FILES);
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  writeSetting(store, HUMAN, "branching_strategy", "feature-branch");
  writeSetting(store, HUMAN, "checks", ["true"]);
});

afterEach(() => {
  store.close();
  rmSync(project, { recursive: true, force: true });
});

type FileLanguage = { path: string; language: string | null; language_type: string | null };

function fileLanguages(): Map<string, FileLanguage> {
  const db = openGraphDb(project);
  try {
    const rows = db.query("SELECT path, language, language_type FROM files WHERE layer = ?").all(BASE_LAYER) as FileLanguage[];
    return new Map(rows.map((row) => [row.path, row]));
  } finally {
    db.close();
  }
}

describe("a file's language and its type", () => {
  test("after an index each file stores Linguist's language and its type; a file with none, or one of several, stores neither", async () => {
    await indexProject(project, store, { rebuild: false });
    const files = fileLanguages();
    expect(files.get("src/a.ts")).toEqual({ path: "src/a.ts", language: "TypeScript", language_type: "programming" });
    expect(files.get("README.md")).toEqual({ path: "README.md", language: "Markdown", language_type: "prose" });
    expect(files.get("package.json")).toEqual({ path: "package.json", language: "JSON", language_type: "data" });
    expect(files.get("bin/run")).toEqual({ path: "bin/run", language: "Shell", language_type: "programming" });
    expect(files.get("notes.zzunknown")).toEqual({ path: "notes.zzunknown", language: null, language_type: null });
    expect(files.get("lib/shared.inc")).toEqual({ path: "lib/shared.inc", language: null, language_type: null });
  });
});

describe(`schema ${GRAPH_SCHEMA_VERSION}: the upgrade from 17`, () => {
  test("a graph of schema 17 opens at 18, keeps its rows, and the next read fills each file's language at the same commit", async () => {
    await indexProject(project, store, { rebuild: false });
    const before = openGraphDb(project);
    before.run("ALTER TABLE files DROP COLUMN language");
    before.run("ALTER TABLE files DROP COLUMN language_type");
    before.run("PRAGMA user_version = 17");
    const fileCount = (before.query("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n;
    before.close();

    const db = openGraphDb(project);
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
      expect(db.query("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: fileCount });
      expect(db.query("SELECT COUNT(*) AS n FROM files WHERE language IS NOT NULL OR language_type IS NOT NULL").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }

    // No commit since: a read rebuilds the layer all the same, as one built by an older extractor.
    (await openView(project, store)).db.close();
    expect(fileLanguages().get("src/a.ts")).toEqual({ path: "src/a.ts", language: "TypeScript", language_type: "programming" });
  });
});

describe("the files per language", () => {
  test("every kept file is counted: most files first, ties by name, no language together and last", async () => {
    await indexProject(project, store, { rebuild: false });
    const db = openGraphDb(project);
    try {
      expect(languageCounts(db, BASE_LAYER)).toEqual([
        { language: "TypeScript", files: 3 },
        { language: "JSON", files: 2 },
        { language: "Markdown", files: 2 },
        { language: "Ignore List", files: 1 },
        { language: "Shell", files: 1 },
        { language: null, files: 2 },
      ]);
    } finally {
      db.close();
    }
  });

  test("an empty layer has no counts", () => {
    const db = openGraphDb(project);
    try {
      expect(languageCounts(db, BASE_LAYER)).toEqual([]);
    } finally {
      db.close();
    }
  });

});
