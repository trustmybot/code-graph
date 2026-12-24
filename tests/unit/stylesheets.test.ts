// The classes and ids a stylesheet's rules select by, as nodes of the code graph (CODE_GRAPH.md,
// "Stylesheet selectors"): each is one `selector` node per file, at its first rule, so a lookup of a
// class name gives the stylesheet and the line that style it.
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, callPaths, duplicates, find, impact, lookupSymbol, NODE_LABELS, openGraphDb, scope, testsFor } from "../../src/index.ts";
import { cardLinesNative, symbolLinesNative } from "../../src/native/index.ts";
import { gitRepo } from "../lib/project.ts";

setDefaultTimeout(30_000);

const LAYER = "base";
const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const CODE: Record<string, string> = {
  "src/badge.ts": lines("export function badge() { return 1; }", "export function invoiceTotal() { return badge(); }"),
  "config/ui.json": '{ "badge": "on" }\n',
};

const FILES: Record<string, string> = {
  ...CODE,
  "src/page.ts": lines('import site from "./site.css";', "export function page() { return drawer(site); }"),
  "src/site.css": lines(
    "/* The site's own look. */",
    ".toolbar, .badge {",
    "  color: #fade;",
    "}",
    "#masthead .invoice-total:hover:not(.muted) { top: 0 }",
    "@media print {",
    "  .drawer[data-side=\".left\"] { display: none }",
    "}",
    ".badge { top: 1px }",
  ),
  "src/print.css": lines(".badge { color: black }"),
  // Lines that average more than 110 characters, under a name that does not say so.
  "src/bundle.css": `${Array.from({ length: 40 }, (_, i) => `.packed-${i}{top:0}`).join("")}\n`,
  "src/theme.scss": lines(".nested { &-part { top: 0 } }"),
};

// Names code shares with a selector and with a settings key, in the same case and in another.
const SHARED: Record<string, string> = {
  "src/ui.ts": lines(
    "export function badge() { return 1; }",
    "export function toolbar() { return badge(); }",
    "export function Panel() { return 2; }",
    "export function port() { return 3; }",
    "export function Modal() { return 4; }",
    "export class Server { Port() { return 5; } }",
    "export class Drawer { #side() { return 6; } open() { return this.#side(); } }",
    "export class cache { static size() { return 7; } }",
    "export function screen() { return toolbar() + Panel() + port() + Modal() + new Drawer().open() + cache.size(); }",
  ),
  "tests/ui.test.ts": lines('import { screen } from "../src/ui.ts";', "export function checksScreen() { return screen(); }"),
  "src/ui.css": lines(".badge { top: 0 }", ".panel { top: 0 }", "#masthead { top: 0 }", ".Footer { top: 0 }", ".footer { top: 0 }", "#side { top: 0 }"),
  "config/ui.json": '{ "port": 1, "modal": 2, "server": { "port": 3, "host": "h" }, "theme": "x", "cache": { "size": 4 } }\n',
};

let scratch: string;
let db: Database;
let plain: Database;
let shared: Database;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-stylesheets-")));
  const built = async (name: string, files: Record<string, string>): Promise<Database> => {
    const repo = path.join(scratch, name);
    const sha = gitRepo(repo, files);
    const graph = openGraphDb(repo, null);
    await buildLayer(graph, repo, sha, LAYER, { force: true, strategy: "name-based" });
    return graph;
  };
  db = await built("styled", FILES);
  plain = await built("plain", CODE);
  shared = await built("shared", SHARED);
});

afterAll(() => {
  db?.close();
  plain?.close();
  shared?.close();
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
});

const symbolHits = (query: string) => find(db, LAYER, query, 20).flatMap((hit) => (hit.kind === "symbol" ? [hit] : []));

describe("find", () => {
  test("a class name gives the rule that defines it, with its file and line, first", () => {
    expect(find(db, LAYER, "invoice-total", 20)[0]).toMatchObject({ symbolKind: NODE_LABELS.selector, qualifiedName: ".invoice-total", path: "src/site.css", line: 5 });
    expect(find(db, LAYER, ".toolbar", 20)[0]).toMatchObject({ qualifiedName: ".toolbar", path: "src/site.css", line: 2 });
    expect(find(db, LAYER, "masthead", 20)[0]).toMatchObject({ qualifiedName: "#masthead", path: "src/site.css", line: 5 });
  });

  test("a name code, stylesheets and settings share gives the code first, then the selectors, then the settings", () => {
    expect(symbolHits("badge").filter((hit) => hit.name === "badge").map((hit) => `${hit.qualifiedName} ${hit.path}`)).toEqual(["badge src/badge.ts", ".badge src/print.css", ".badge src/site.css", "badge config/ui.json"]);
  });

  test("words match code before a selector", () => {
    expect(symbolHits("invoice total").map((hit) => hit.qualifiedName)).toEqual(["invoiceTotal", ".invoice-total"]);
  });
});

test("each class and id is one node per file, at its first rule, and what a rule only leaves out or quotes is none", () => {
  const rows = db.query("SELECT path || ' ' || qualified_name || ' ' || name || ' ' || start_line AS row FROM symbols WHERE layer = ? AND kind = 'selector' ORDER BY path, id").all(LAYER) as { row: string }[];
  expect(rows.map(({ row }) => row)).toEqual([
    "src/print.css .badge badge 1",
    "src/site.css .toolbar toolbar 2",
    "src/site.css .badge badge 2",
    "src/site.css #masthead masthead 5",
    "src/site.css .invoice-total invoice-total 5",
    "src/site.css .drawer drawer 7",
    "src/theme.scss .nested nested 1",
    "src/theme.scss .nested-part nested-part 1",
  ]);
});

test("a minified stylesheet stays a file with no selector, and an SCSS file's part is found by its full name", () => {
  const row = (file: string) => db.query("SELECT lang, parse_error FROM files WHERE layer = ? AND path = ?").get(LAYER, file);
  expect(row("src/bundle.css")).toEqual({ lang: "css", parse_error: "minified; not parsed" });
  expect(row("src/theme.scss")).toMatchObject({ parse_error: null });
  expect(find(db, LAYER, "nested-part", 20)[0]).toMatchObject({ qualifiedName: ".nested-part", path: "src/theme.scss", line: 1 });
});

test("a selector's card gives its lines, and no call or reference is taken for one", () => {
  const { cards } = lookupSymbol(db, LAYER, "drawer");
  expect(cards.map((card) => card.symbol)).toMatchObject([{ kind: "selector", qualifiedName: ".drawer", path: "src/site.css", startLine: 7, endLine: 7 }]);
  // `page` calls a `drawer` that nothing defines: the call stays unresolved, and is none of the selector's.
  expect(cards[0]).toMatchObject({ callers: [], unresolved: { count: 0 } });
  expect(lookupSymbol(db, LAYER, "page").cards[0]!.callees).toMatchObject([{ name: "drawer", target: null }]);
  expect(cardLinesNative(cards[0]!)).toEqual(["selector .drawer  src/site.css:7-7", "  used by: the graph links no markup or code to a selector; search the files for its name."]);
});

test("an import of a stylesheet links to its file", () => {
  expect(lookupSymbol(db, LAYER, "src/site.css").cards[0]!.importers.map((importer) => importer.path)).toEqual(["src/page.ts"]);
});

test("duplicates lists the selectors two stylesheets share when asked for that kind", () => {
  expect(duplicates(db, LAYER, { kind: "selector" }).groups.map((group) => group.key)).toEqual(["badge"]);
});

test("stylesheets leave the nodes and edges of the other files as they are without them", () => {
  const graph = (from: Database) =>
    from
      .query(
        `SELECT s.kind, s.path, s.qualified_name, s.start_line, e.kind AS edge, e.dst_name, e.resolution, d.path AS target
           FROM symbols s LEFT JOIN edges e ON e.src_id = s.id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE s.layer = ? AND s.path IN ('src/badge.ts', 'config/ui.json') ORDER BY s.path, s.start_line, s.qualified_name, e.dst_name`,
      )
      .all(LAYER);
  expect(graph(plain).length).toBeGreaterThan(0);
  expect(graph(db)).toEqual(graph(plain));
});

describe("a name code shares with a selector or a settings key", () => {
  /** What each lookup takes `name` for: the kinds and qualified names of the symbols it answers for. */
  const taken = (name: string) => {
    const walked = impact(shared, LAYER, name);
    const covered = testsFor(shared, LAYER, [name]);
    return {
      symbol: lookupSymbol(shared, LAYER, name).cards.map((card) => `${card.symbol.kind} ${card.symbol.qualifiedName}`),
      impact: walked.symbol === null ? walked.miss : `${walked.symbol.kind} ${walked.symbol.qualifiedName}`,
      testsFor: covered.symbols.map((symbol) => `${symbol.kind} ${symbol.qualifiedName}`),
      misses: covered.misses,
    };
  };
  const only = (symbol: string) => ({ symbol: [symbol], impact: symbol, testsFor: [symbol], misses: [] });

  test.each([
    ["a selector, in the same case", "badge", "function badge"],
    ["a settings key, in the same case", "port", "function port"],
    ["a selector, in another case", "panel", "function Panel"],
    ["a settings key, in another case", "modal", "function Modal"],
  ])("means the code: %s", (_shape, name, symbol) => {
    expect(taken(name)).toEqual(only(symbol));
    expect(testsFor(shared, LAYER, [name]).tests.map((covering) => covering.test)).toEqual(["tests/ui.test.ts"]);
    const paths = callPaths(shared, LAYER, "screen", name);
    expect(paths).toMatchObject({ to: { kind: "function", qualifiedName: symbol.split(" ")[1]! } });
    expect(scope(shared, LAYER, { objective: "", anchors: [name] }).files.filter((file) => file.via.includes("anchor")).map((file) => file.path)).toEqual(["src/ui.ts"]);
  });

  test.each([
    [".badge", "selector .badge"],
    [".panel", "selector .panel"],
    ["#masthead", "selector #masthead"],
    ["server.port", "setting server.port"],
  ])("a selector written with its mark and a key written with its path are reached: %s", (name, symbol) => {
    expect(taken(name)).toEqual(only(symbol));
  });

  test.each([
    ["a selector with its mark", "#side", "method Drawer.#side", "src/ui.css", "selector #side"],
    ["a nested key with its path", "cache.size", "method cache.size", "config/ui.json", "setting cache.size"],
  ])("code that has exactly the full name answers, and the file reaches the other: %s", (_shape, name, code, file, other) => {
    expect(taken(name)).toEqual(only(code));
    const anchored = (anchor: string) => scope(shared, LAYER, { objective: "", anchors: [anchor] }).files.filter((hit) => hit.via.includes("anchor")).map((hit) => hit.path);
    expect(anchored(name)).toEqual(["src/ui.ts"]);

    const [kind, qualifiedName] = other.split(" ");
    expect(lookupSymbol(shared, LAYER, name, file).cards.map((card) => card.symbol)).toMatchObject([{ kind, qualifiedName, path: file }]);
    expect(lookupSymbol(shared, LAYER, `${file}#${name}`).cards.map((card) => card.symbol)).toMatchObject([{ kind, qualifiedName, path: file }]);
    expect(impact(shared, LAYER, `${file}#${name}`).symbol).toMatchObject({ kind, qualifiedName, path: file });
    expect(testsFor(shared, LAYER, [`${file}#${name}`]).symbols).toMatchObject([{ kind, qualifiedName, path: file }]);
    expect(anchored(`${file}#${name}`)).toEqual([file]);
  });

  test("a private method's # is no file's end", () => {
    expect(taken("Drawer.#side")).toEqual(only("method Drawer.#side"));
    expect(taken("src/ui.ts#Drawer.#side")).toEqual(only("method Drawer.#side"));
  });

  test.each([
    ["badge", 1],
    ["panel", 1],
    ["Panel", undefined],
    ["PORT", 1],
    ["cache.size", 1],
    ["screen", undefined],
    ["theme", undefined],
  ])("symbol counts the selectors and settings keys of the name that code left out: %s", (name, leftOut) => {
    const answer = lookupSymbol(shared, LAYER, name);
    expect(answer.leftOut).toBe(leftOut);
    const line = "Left out 1 selector or settings key of that name; pass --path <file> or write path#name to see one, and code-graph find to list them.";
    expect(symbolLinesNative(answer).includes(line)).toBe(leftOut !== undefined);
  });

  test("the file reaches a selector or a key whose name the code has", () => {
    expect(lookupSymbol(shared, LAYER, "panel", "src/ui.css").cards.map((card) => card.symbol.qualifiedName)).toEqual([".panel"]);
    expect(impact(shared, LAYER, "config/ui.json#modal").symbol).toMatchObject({ kind: "setting", qualifiedName: "modal" });
  });

  test.each([
    ["masthead", "selector #masthead"],
    ["MASTHEAD", "selector #masthead"],
    ["footer", "selector .footer"],
    ["Footer", "selector .Footer"],
    ["SERVER.HOST", "setting server.host"],
    ["theme", "setting theme"],
    ["Theme", "setting theme"],
  ])("a name no code has in any case reaches the selector or the key, the exact case first: %s", (name, symbol) => {
    expect(taken(name)).toEqual(only(symbol));
  });
});
