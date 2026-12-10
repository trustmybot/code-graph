// A minified bundle is kept as a file but not parsed, whatever its name (trustmybot/tmb#232):
// GitHub Linguist's test, lines that average more than 110 characters. The test runs on JavaScript
// only: TypeScript is written by people and compiled, never shipped minified (trustmybot/tmb#717).
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { indexProject, openView } from "../lib/workspace.ts";
import { isMinifiedScript } from "../../src/languages/typescript/index.ts";
import { find, lookupSymbol } from "../../src/lookups.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { EXTRACTOR_VERSION, MINIFIED } from "../../src/build.ts";
import { languageNamed } from "../../src/languages/index.ts";
import type { ExtractedEdge } from "../../src/languages/contract.ts";
import { NODE_LABELS } from "../../src/languages/contract.ts";
import { type Candidate, Resolver } from "../../src/resolve.ts";
import { git } from "../lib/git.ts";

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

test("Linguist's rule: lines that average more than 110 characters are minified", () => {
  expect(isMinifiedScript(BUNDLE)).toBe(true);
  expect(isMinifiedScript(FIXTURE["static/long-but-readable.js"]!)).toBe(false);
  expect(isMinifiedScript("")).toBe(false);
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

test("hand-written TypeScript is never judged minified, whatever its line length", () => {
  for (const file of LONG_TYPESCRIPT) expect(isMinifiedScript(FIXTURE[file]!)).toBe(true);
  for (const lang of ["typescript", "tsx"]) expect(languageNamed(lang)?.minified).toBeUndefined();
  for (const ending of [".js", ".mjs", ".cjs", ".jsx"]) expect(languageNamed("javascript")?.endings).toContain(ending);
  expect(languageNamed("javascript")?.minified?.(BUNDLE)).toBe(true);
});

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
  // A parsed file imports the minified bundle, a stylesheet no module reads, a JSON settings file the
  // graph reads, and a path that names no file.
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
    // The count moves, the edges do not: only the JSON file has a file node, so only its import has a target.
    const imports = view.db
      .query(
        "SELECT e.hint, t.path AS target FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols t ON t.id = e.dst_id WHERE e.layer = ? AND s.path = ? AND e.kind = 'imports' ORDER BY e.line",
      )
      .all(view.layer, "src/report.ts");
    expect(imports).toEqual([
      { hint: "../static/editor-6.0.1.bundle.js", target: null },
      { hint: "./data.json", target: "src/data.json" },
      { hint: "./report.css", target: null },
      { hint: "./missing", target: null },
    ]);
  } finally {
    view.db.close();
  }
});

test("the commit's whole file list moves only the unresolved-import count, never an edge's target", () => {
  const candidates: Candidate[] = [
    { id: 0, path: "app/main.ts", kind: NODE_LABELS.file, qualified_name: "app/main.ts" },
    { id: 1, path: "app/main.ts", kind: NODE_LABELS.function, qualified_name: "main", parent: 0 },
    { id: 2, path: "app/util.ts", kind: NODE_LABELS.file, qualified_name: "app/util.ts" },
    { id: 3, path: "app/util.ts", kind: NODE_LABELS.function, qualified_name: "helper", parent: 2 },
  ];
  const edges: ExtractedEdge[] = [
    { src: 0, kind: "imports", dst_name: "helper", line: 1, hint: "./util" },
    { src: 0, kind: "imports", dst_name: "facet1", line: 2, hint: "./bundle.js" },
    { src: 0, kind: "imports", dst_name: "panel", line: 3, hint: "./report.css" },
    { src: 0, kind: "imports", dst_name: "gone", line: 4, hint: "./missing" },
    { src: 1, kind: "calls", dst_name: "helper", line: 5, hint: null, call: 1, pos: 0 },
    { src: 1, kind: "calls", dst_name: "facet1", line: 6, hint: null, call: 1, pos: 0 },
    { src: 1, kind: "calls", dst_name: "gone", line: 7, hint: null, call: 1, pos: 0 },
  ];
  const pending = edges.map((edge) => ({ from: "app/main.ts", edge }));
  const tree = new Set(["app/main.ts", "app/util.ts", "app/bundle.js", "app/report.css", "vendor/x.js"]);
  const nodesOnly = new Resolver(candidates, pending);
  const withTree = new Resolver(candidates, pending, undefined, undefined, tree);
  expect(nodesOnly.unresolvedImports).toBe(3);
  expect(withTree.unresolvedImports).toBe(1);
  const targets = (resolver: Resolver) => edges.map((edge) => resolver.resolve("app/main.ts", edge));
  expect(targets(withTree)).toEqual(targets(nodesOnly));
  expect(targets(withTree)).toEqual([{ dst: 3, how: "exact" }, null, null, null, { dst: 3, how: "exact" }, null, null]);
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
