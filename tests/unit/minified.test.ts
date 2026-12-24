// A minified bundle is kept as a file but not parsed, whatever its name (trustmybot/tmb#232):
// GitHub Linguist's test, lines that average more than 110 characters. The test runs on JavaScript
// only: TypeScript is written by people and compiled, never shipped minified (trustmybot/tmb#717).
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";
import { find, lookupSymbol, EXTRACTOR_VERSION, MINIFIED } from "../../src/index.ts";

const HUMAN: Actor = { kind: "human" };

setDefaultTimeout(30_000);

let project: string;
let store: Store;

// One line of many small functions, as a bundler writes it.
const BUNDLE = Array.from({ length: 200 }, (_, i) => `function facet${i}(t){return t+${i}}`).join(";");

const FIXTURE: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/facets.ts": "export function facetResults() { return 1; }\n",
  "static/editor-6.0.1.bundle.js": `${BUNDLE}\n`,
  // Hand-written TypeScript whose lines average more than 110 characters: a re-export index and a view.
  "src/shelf/items.ts": "export function shelfItems() { return []; }\nexport function shelfCount() { return 0; }\n",
  "src/shelf/index.ts": [
    'export { shelfItems, shelfCount } from "./items"; // every item on the shelf and the count of them, re-exported here so that the readers of the shelf import from one place and never from the files behind it',
    "export function shelfHeadlineForTheCatalogPage(title: string, subtitle: string) { const separator = subtitle.length > 0 ? ': ' : ''; return `${title}${separator}${subtitle}`.trim().slice(0, 120); }",
    "",
  ].join("\n"),
  "src/shelf/view.tsx": "export function ShelfView({ title, subtitle }: { title: string; subtitle: string }) { const heading = title.trim(); return <header className='shelf-view'><h1 title={subtitle}>{heading}</h1><p className='shelf-view-subtitle'>{subtitle}</p></header>; }\n",
  "src/checkout.ts": 'import { shelfItems } from "./shelf";\nexport function checkout() { return shelfItems(); }\n',
  "static/long-but-readable.js": `${Array.from({ length: 20 }, (_, i) => `export function step${i}() { return ${i}; }`).join("\n")}\n`,
};

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-minified-")));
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

test("a minified bundle with no .min. in its name stays a file, marked, with no symbol to crowd search", async () => {
  const stats = await indexProject(project, store, { rebuild: false });
  expect(stats.notParsed).toBe(1);
  const view = await openView(project, store);
  try {
    const row = view.db.query("SELECT lang, parse_error FROM files WHERE layer = ? AND path = ?").get(view.layer, "static/editor-6.0.1.bundle.js");
    expect(row).toEqual({ lang: "javascript", parse_error: "minified; not parsed" });
    expect(view.db.query("SELECT count(*) AS n FROM symbols WHERE layer = ? AND path = ?").get(view.layer, "static/editor-6.0.1.bundle.js")).toEqual({ n: 0 });
    // A readable file of the same language is parsed as before.
    expect(view.db.query("SELECT count(*) AS n FROM symbols WHERE layer = ? AND path = ? AND kind = 'function'").get(view.layer, "static/long-but-readable.js")).toEqual({ n: 20 });
    const hits = find(view.db, view.layer, "facet", 5);
    expect(hits[0]).toMatchObject({ kind: "symbol", qualifiedName: "facetResults" });
    expect(hits.some((h) => h.kind === "symbol" && h.path === "static/editor-6.0.1.bundle.js")).toBe(false);
  } finally {
    view.db.close();
  }
});

const LONG_TYPESCRIPT = ["src/shelf/index.ts", "src/shelf/view.tsx"];

test("a .ts and a .tsx file with long lines are parsed, and an import re-exported through the index resolves", async () => {
  await indexProject(project, store, { rebuild: false });
  const view = await openView(project, store);
  try {
    const parseErrors = view.db.query("SELECT path, lang, parse_error FROM files WHERE layer = ? AND path IN (?, ?) ORDER BY path").all(view.layer, ...LONG_TYPESCRIPT);
    expect(parseErrors).toEqual([
      { path: "src/shelf/index.ts", lang: "typescript", parse_error: null },
      { path: "src/shelf/view.tsx", lang: "tsx", parse_error: null },
    ]);
    const symbolsOf = (file: string) => (view.db.query("SELECT name FROM symbols WHERE layer = ? AND path = ? ORDER BY name").all(view.layer, file) as { name: string }[]).map((r) => r.name);
    expect(symbolsOf("src/shelf/index.ts")).toContain("shelfHeadlineForTheCatalogPage");
    expect(symbolsOf("src/shelf/view.tsx")).toContain("ShelfView");
    const [checkout] = lookupSymbol(view.db, view.layer, "checkout").cards;
    const shelfItems = checkout!.callees.filter((c) => c.name === "shelfItems");
    expect(shelfItems.map((c) => c.target?.path ?? null)).toEqual(["src/shelf/items.ts"]);
  } finally {
    view.db.close();
  }
});

test("an import of a real file the graph has no file node for is not counted as unresolved; one of no file is", async () => {
  // A parsed file imports the minified bundle, a stylesheet and a JSON settings file the graph
  // reads, and a path that names no file.
  const files: Record<string, string> = {
    "src/data.json": '{ "rows": 1 }\n',
    "src/report.css": ".report { color: red; }\n",
    "src/report.ts": [
      'import { facet1 } from "../static/editor-6.0.1.bundle.js";',
      'import { rows } from "./data.json";',
      'import { panel } from "./report.css";',
      'import { gone } from "./missing";',
      "export function report() { return facet1(rows, panel) + gone(); }",
      "",
    ].join("\n"),
  };
  for (const [file, text] of Object.entries(files)) writeFileSync(path.join(project, file), text);
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "report");
  const stats = await indexProject(project, store, { rebuild: false });
  expect(stats.unresolvedImports).toBe(1);
  const view = await openView(project, store);
  try {
    // The count moves, the edges do not: only the stylesheet and the JSON file have a file node, so only their imports have a target.
    const imports = view.db
      .query(
        "SELECT e.hint, t.path AS target FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols t ON t.id = e.dst_id WHERE e.layer = ? AND s.path = ? AND e.kind = 'imports' ORDER BY e.line",
      )
      .all(view.layer, "src/report.ts");
    expect(imports).toEqual([
      { hint: "../static/editor-6.0.1.bundle.js", target: null },
      { hint: "./data.json", target: "src/data.json" },
      { hint: "./report.css", target: "src/report.css" },
      { hint: "./missing", target: null },
    ]);
  } finally {
    view.db.close();
  }
});

// The extractor before trustmybot/tmb#717, whose cache held "minified; not parsed" for long-lined TypeScript.
const EXTRACTOR_BEFORE_717 = 107;

test("a graph that cached \"minified; not parsed\" for a TypeScript file parses it on the next build", async () => {
  expect(EXTRACTOR_VERSION).toBeGreaterThan(EXTRACTOR_BEFORE_717);
  await indexProject(project, store, { rebuild: false });
  // Turn the graph into one the older extractor built: every cached parse and layer at its version,
  // the long-lined TypeScript cached as minified.
  const older = await openView(project, store);
  try {
    older.db.run("UPDATE parsed SET extractor = ?", [EXTRACTOR_BEFORE_717]);
    older.db.run("UPDATE parsed SET extraction = NULL, error = ? WHERE lang IN ('typescript', 'tsx')", [MINIFIED]);
    older.db.run("UPDATE layers SET extractor = ?", [EXTRACTOR_BEFORE_717]);
  } finally {
    older.db.close();
  }
  await indexProject(project, store, { rebuild: false });
  const view = await openView(project, store);
  try {
    for (const file of LONG_TYPESCRIPT) {
      expect(view.db.query("SELECT parse_error FROM files WHERE layer = ? AND path = ?").get(view.layer, file)).toEqual({ parse_error: null });
      expect((view.db.query("SELECT count(*) AS n FROM symbols WHERE layer = ? AND path = ?").get(view.layer, file) as { n: number }).n).toBeGreaterThan(0);
    }
  } finally {
    view.db.close();
  }
});
