// Settings keys after code symbols in name lookups (CODE_GRAPH.md, "Settings keys"): a top-level key
// such as `name` has a qualified name equal to its name, yet a lookup of that name lists every code
// symbol of the name before any setting, so the card lookup's cap does not crowd the code out.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NODE_LABELS } from "../../src/languages/index.ts";
import { find, type Hit, lookupSymbol, scope } from "../../src/lookups.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
// More settings named `name` than the card lookup shows.
const SETTINGS = 12;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/person.ts": 'export class Person {\n  name(): string {\n    return "p";\n  }\n}\n',
  "src/kinds.ts": "export type Test = { a: number };\n",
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

test("the card lookup lists the method named `name` first, and the settings of that name after it", async () => {
  const answer = await withView((db, layer) => lookupSymbol(db, layer, "name"));
  expect(answer.cards[0]!.symbol).toMatchObject({ qualifiedName: "Person.name", path: "src/person.ts" });
  expect(answer.cards.slice(1).every((card) => card.symbol.kind === NODE_LABELS.setting)).toBe(true);
  // Settings are still returned, after the code: the rest are counted.
  expect(answer.cards.length + answer.more).toBe(SETTINGS + 1);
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
  expect(settingsLast(typeTest)).toBe(true);
});

test("a full-text match lists code symbols before settings too", async () => {
  // No symbol is named this, so every symbol hit comes from the full-text search.
  const hits = await withView((db, layer) => find(db, layer, "name person", 20));
  expect(hits.some((hit) => hit.kind === "symbol" && hit.qualifiedName === "Person.name")).toBe(true);
  expect(settingsLast(hits)).toBe(true);
});
