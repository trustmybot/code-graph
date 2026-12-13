// Each language the code graph reads is a module of its own (trustmybot/tmb#157): a language is
// one folder and one registry line, and a grammar loads only when a file needs it. These are rules of
// the TypeScript build (src/build.ts), which the package no longer runs: the tests build with it directly.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { BASE_LAYER, openGraphDb } from "../../src/database/index.ts";
import { LANGUAGES } from "../../src/languages/registry.ts";
import { lookupSymbol } from "../../src/lookups.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { toy } from "./language-fixture/toy/index.ts";
import { SRC, TESTS_LIB } from "../lib/paths.ts";
import { git } from "../lib/git.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };

let project: string;
let store: Store;

function makeProject(files: Record<string, string>): void {
  for (const [file, text] of Object.entries({ ".gitignore": ".code-graph/\n", ...files })) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
}

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-lang-")));
  git(project, "init", "-q", "-b", "main");
});

/** Builds the project's base layer at HEAD with the TypeScript build. */
async function buildWithTypeScript(projectDir: string): Promise<{ functions: number }> {
  const db = openGraphDb(projectDir);
  try {
    return await buildLayer(db, projectDir, git(projectDir, "rev-parse", "HEAD"), BASE_LAYER, { force: true });
  } finally {
    db.close();
  }
}

afterEach(() => {
  store?.close();
  rmSync(project, { recursive: true, force: true });
});

describe("the registry", () => {
  test("a language added as one folder and one registry line is indexed with no other change", async () => {
    makeProject({ "game/rules.janet": "fn start\n  call move\nfn move\n" });
    LANGUAGES.push(toy);
    try {
      const stats = await buildWithTypeScript(project);
      expect(stats.functions).toBe(2);
      const db = openGraphDb(project);
      try {
        const file = db.query("SELECT lang FROM files WHERE layer = ? AND path = 'game/rules.janet'").get(BASE_LAYER);
        expect(file).toEqual({ lang: "toy" });
        const [move] = lookupSymbol(db, BASE_LAYER, "move").cards;
        expect(move!.callers.map((c) => c.qualifiedName)).toEqual(["start"]);
      } finally {
        db.close();
      }
    } finally {
      LANGUAGES.splice(LANGUAGES.indexOf(toy), 1);
    }
  });

  test("a project with no Python or bash file loads neither grammar", () => {
    makeProject({ "src/a.ts": "export const a = () => 1;\n", "db/schema.sql": "CREATE TABLE t (id INTEGER);\n" });
    store.close();
    // A process of its own, so no other test's parse has loaded a grammar first.
    const script = `
      import { buildLayer } from ${JSON.stringify(path.join(SRC, "build.ts"))};
      import { BASE_LAYER, openGraphDb } from ${JSON.stringify(path.join(SRC, "database", "index.ts"))};
      import { loadedGrammars } from ${JSON.stringify(path.join(SRC, "loader.ts"))};
      import { git } from ${JSON.stringify(path.join(TESTS_LIB, "git.ts"))};
      const project = process.env.CODE_GRAPH_PROBE_PROJECT;
      const db = openGraphDb(project);
      await buildLayer(db, project, git(project, "rev-parse", "HEAD"), BASE_LAYER, { force: true });
      db.close();
      console.log(JSON.stringify(loadedGrammars()));
    `;
    const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 60_000, env: { ...process.env, CODE_GRAPH_PROBE_PROJECT: project } });
    if (result.status !== 0 || result.stdout.trim() === "") throw new Error(`index process: ${result.status} ${result.stderr}`);
    expect(JSON.parse(result.stdout.trim().split("\n").at(-1)!)).toEqual(["typescript"]);
    const reopened = openProjectStore(project, { create: false });
    if (!reopened.ok) throw reopened.error;
    store = reopened.store;
  });
});
