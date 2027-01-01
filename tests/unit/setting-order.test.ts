// Settings keys and code symbols of one name (CODE_GRAPH.md, "Settings keys"): a top-level key such as
// `name` has a qualified name equal to its name, yet a lookup of that name answers for the code
// symbols of the name alone, and a search lists them before any setting; a key written in full is
// listed first, however much code its words match.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NODE_LABELS } from "../../src/index.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";
import { find, type Hit, lookupSymbol, scope } from "../../src/index.ts";

setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
// More settings named `name` than the card lookup shows.
const SETTINGS = 12;
// More functions whose words match a key's path than a search ranks for the longest list asked here.
const STEP_FUNCTIONS = 60;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/person.ts": 'export class Person {\n  name(): string {\n    return "p";\n  }\n}\n',
  "src/kinds.ts": "export type Test = { a: number };\n",
  "src/steps.ts": Array.from({ length: STEP_FUNCTIONS }, (_, i) => `export function buildWindowsSteps${i}(): number {\n  return ${i};\n}\n`).join(""),
  "ci/windows.json": '{ "build": { "windows": { "steps": 1 } } }\n',
  "bunfig.toml": '[test]\nroot = "."\n',
  ...Object.fromEntries(Array.from({ length: SETTINGS }, (_, i) => [`config/c${String(i).padStart(2, "0")}.json`, '{ "name": "x" }\n'])),
};

let project: string;
let store: Store;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-setting-order-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  await indexProject(project, store, { rebuild: false });
});

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

async function withView<T>(use: (db: Parameters<typeof find>[0], layer: string) => T): Promise<T> {
  const view = await openView(project, store);
  try {
    return use(view.db, view.layer);
  } finally {
    view.db.close();
  }
}

const isSetting = (hit: Hit) => hit.kind === "symbol" && hit.symbolKind === NODE_LABELS.setting;

/** True when no symbol hit that is not a setting comes after a setting. */
function settingsLast(hits: Hit[]): boolean {
  const symbols = hits.filter((hit) => hit.kind === "symbol");
  const firstSetting = symbols.findIndex(isSetting);
  return firstSetting === -1 || symbols.slice(firstSetting).every(isSetting);
}

test("the card lookup of `name` gives the method of that name, and none of the settings", async () => {
  const answer = await withView((db, layer) => lookupSymbol(db, layer, "name"));
  expect(answer.cards.map((card) => card.symbol)).toMatchObject([{ qualifiedName: "Person.name", path: "src/person.ts" }]);
  expect(answer.more).toBe(0);
});

test("a scope anchor of `name` reaches the method's file although more settings share the name than the cap", async () => {
  const result = await withView((db, layer) => scope(db, layer, { objective: "", anchors: ["name"] }));
  expect(result.unresolvedAnchors).toEqual([]);
  expect(result.files.find((file) => file.path === "src/person.ts")?.via).toContain("anchor");
});

test("find ranks the code symbol before a setting of the same name", async () => {
  const name = await withView((db, layer) => find(db, layer, "name", 20));
  expect(name.find((hit) => hit.kind === "symbol")).toMatchObject({ qualifiedName: "Person.name" });
  expect(name.some(isSetting)).toBe(true);
  expect(settingsLast(name)).toBe(true);
  const typeTest = await withView((db, layer) => find(db, layer, "test", 20));
  expect(typeTest.find((hit) => hit.kind === "symbol")).toMatchObject({ qualifiedName: "Test", path: "src/kinds.ts" });
  expect(typeTest.some((hit) => isSetting(hit) && hit.path === "bunfig.toml")).toBe(true);
  // What the query names comes first, the type and then the key. `Test.a` and `test.root` match only by their words: code, then the key.
  expect(typeTest.filter((hit) => hit.kind === "symbol").map((hit) => hit.qualifiedName)).toEqual(["Test", "test", "Test.a", "test.root"]);
});

test("a full-text match lists code symbols before settings too", async () => {
  // No symbol is named this, so every symbol hit comes from the full-text search.
  const hits = await withView((db, layer) => find(db, layer, "name person", 20));
  expect(hits.some((hit) => hit.kind === "symbol" && hit.qualifiedName === "Person.name")).toBe(true);
  expect(settingsLast(hits)).toBe(true);
});

test("a key written in full comes first and scope drafts its file, past more code matches than a search ranks", async () => {
  for (const k of [8, 10]) {
    const hits = await withView((db, layer) => find(db, layer, "build.windows.steps", k));
    expect(hits).toHaveLength(k);
    expect(hits[0]).toMatchObject({ qualifiedName: "build.windows.steps", path: "ci/windows.json" });
    expect(hits.slice(1).every((hit) => hit.path === "src/steps.ts")).toBe(true);
  }
  const drafted = await withView((db, layer) => scope(db, layer, { objective: "build.windows.steps", anchors: [] }));
  expect(drafted.files.map((file) => file.path)).toContain("ci/windows.json");
  // By its words alone, the key follows the code.
  expect((await withView((db, layer) => find(db, layer, "build windows steps", 10))).some(isSetting)).toBe(false);
});
