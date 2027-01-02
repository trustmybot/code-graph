// Markup's links to the stylesheet selectors it names (CODE_GRAPH.md, "Markup that names a
// selector"): a class or an id written as text in JSX or HTML links the symbol that holds the markup
// to the selector of exactly that name. A must edge when the file loads the stylesheet or one
// stylesheet alone defines the name, a may edge to each definer when a few do, none past that, and
// none for a name the code computes. The items of an array there are names as text is; an object's
// key is a may edge alone, since a helper may take it for an option. A `<style>` block of a markup file counts for its own file alone.
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, impact, lookupSymbol, openGraphDb, testsFor } from "../../src/index.ts";
import { cardLinesNative } from "../../src/native/index.ts";
import { gitRepo } from "../lib/project.ts";

setDefaultTimeout(30_000);

const LAYER = "base";
const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const FILES: Record<string, string> = {
  // `.card` has one definer; `.note` two, of which Card.tsx loads one; `.row` two and `.lit` three,
  // loaded by no file that names them; `.shared` four.
  "src/site.css": lines(".card { top: 0 }", ".note, .row, .lit, .shared { top: 0 }", "#masthead { top: 0 }", ".plain-page #footer { top: 0 }"),
  "src/print.css": lines(".note, .shared { color: black }"),
  "src/dark.css": lines(".row, .lit, .shared { color: white }", ".tile { color: white }"),
  "src/wide.css": lines(".lit, .shared { width: 100% }"),
  // A stylesheet whose classes are scoped to its importers: `.tile` here is not `.tile` of dark.css.
  "src/tile.module.css": lines(".tile { top: 0 }", ".tile-wide { top: 0 }", ".card { top: 1px }"),
  "src/Card.tsx": lines(
    'import "./print.css";',
    'import { join } from "./join";',
    "export function Card({ on, kind }: { on: boolean; kind: string }) {",
    '  return <div className="card note" id="masthead">',
    "    <p className={join('row', on && 'lit', on ? 'shared' : kind)} />",
    "    <p className={`card-${kind}`} id={kind} />",
    "  </div>;",
    "}",
  ),
  "src/join.ts": lines("export function join(...names: unknown[]): string { return names.filter(Boolean).join(' '); }"),
  "src/Tile.jsx": lines(
    'import styles from "./tile.module.css";',
    "export function Tile() {",
    "  return <li className={styles.tile}><b className={styles['tile-wide']} /><i className={styles.missing} /><u className=\"tile\" /></li>;",
    "}",
    "export const Rows = () => [1, 2].map(() => <tr className=\"row\" />);",
  ),
  "pages/index.html": lines("<!doctype html>", '<body class="plain-page card">', '  <div id="footer" class="note">x</div>', '  <p class="{{ theme }} lit">y</p>', "</body>"),
  "tests/card.test.tsx": lines('import { Card } from "../src/Card";', "export function checksCard() { return <Card on kind=\"a\" />; }"),
};

// Names that the `<style>` blocks of markup files define, some of them in stylesheets too.
const BLOCKS: Record<string, string> = {
  "a.html": lines("<style>.hero { top: 0 } .card { top: 0 } .wide { top: 0 }</style>", '<div class="card hero wide sheet">x</div>'),
  "b.html": lines("<style>.card { top: 1px }</style>", '<div class="hero card">x</div>', '<div class="scoped-box global-box svelte-box">x</div>'),
  "c.html": lines('<div class="hero card wide sheet pair">x</div>'),
  "Scoped.vue": lines("<style scoped>", ".scoped-box, .card, .sheet, .pair { top: 0 }", "</style>"),
  "Global.vue": lines("<style>", ".global-box, .card, .sheet, .pair { top: 0 }", "</style>"),
  "Box.svelte": lines("<style>", ".svelte-box, .card, .sheet, .pair { top: 0 }", "</style>"),
  "App.tsx": lines(
    'import Scoped from "./Scoped.vue";',
    'import "./Global.vue";',
    'import page from "./a.html";',
    "export function App() {",
    '  return <Scoped><p className="hero scoped-box global-box svelte-box card pair" /><p className={page.hero} /></Scoped>;',
    "}",
  ),
  // `.card` and `.sheet` have one stylesheet, `.pair` two and `.wide` four.
  "site.css": lines(".card, .sheet, .pair, .wide { top: 0 }"),
  "two.css": lines(".pair, .wide { top: 0 }"),
  "three.css": lines(".wide { top: 0 }"),
  "four.css": lines(".wide { top: 0 }"),
};

// Names written as the items of an array and as the keys of an object. Every class of kit.css has one
// definer but `.pair`, so a name written as text is a must edge; Loads.tsx imports kit.css.
const KIT = ["solo", "item", "deep", "lit", "on", "open", "shut", "wide", "tall", "short", "both", "pair", "lg", "size", "tone", "slots", "root", "calc", "inner", "flat", "bare", "width", "many"];
const KEYS: Record<string, string> = {
  "kit.css": lines(...KIT.map((name) => `.${name} { top: 0 }`)),
  "other.css": lines(".pair { top: 0 }"),
  "kit.module.css": lines(".card { top: 0 }", ".wide { top: 0 }"),
  "help.ts": lines("export const join = (...names: unknown[]): string => names.join(' ');", "export const button = (options: object): string => String(options);"),
  "Array.tsx": lines('import { join } from "./help";', "export const A = ({ on }: { on: boolean }) => <p className={join(['solo', ['deep wide', on && 'lit'], on ? 'open' : 'shut'])} />;"),
  "Direct.tsx": lines("export const D = ({ on }: { on: boolean }) => <p className={['item', on && 'lit', { flat: on }]} id={['solo']} />;"),
  "Keys.tsx": lines(
    'import { join } from "./help";',
    "export const K = ({ on, short }: { on: boolean; short: boolean }) => <p className={join('solo', { on, open: on, 'wide  tall': !on, short: short }, [{ pair: on }], on && { inner: true })} />;",
  ),
  "Loads.tsx": lines('import "./kit.css";', 'import { join } from "./help";', "export const L = ({ on }: { on: boolean }) => <p className={join({ pair: on })} />;"),
  "Both.tsx": lines('import { join } from "./help";', "export const B = ({ on }: { on: boolean }) => <p className={join({ both: on }, on || 'both')} />;"),
  "Options.tsx": lines(
    'import { button, join } from "./help";',
    "export const O = ({ on, pick }: { on: boolean; pick: string }) => <p className={button({ size: 'lg', width: 2, tone: on ? 'lg' : 'solo', many: ['a'], slots: { root: on }, calc: () => on })}>",
    "  <b className={join(button({ open: on, lit: on }))} />",
    "  <i className={join({ [pick]: on, ['item']: on, [`${pick}-wide`]: on })} />",
    "</p>;",
  ),
  "Style.tsx": lines("export const S = ({ on }: { on: boolean }) => <p style={{ width: on }} title={String({ open: on })} data-x={['item']} className={{ bare: on }} />;"),
  "Module.tsx": lines('import { join } from "./help";', 'import styles from "./kit.module.css";', "export const M = ({ on }: { on: boolean }) => <p className={join([styles.wide], { [styles.card]: on })} />;"),
};

let scratch: string;
let db: Database;
let blocks: Database;
let keys: Database;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-selector-links-")));
  const repo = path.join(scratch, "styled");
  const sha = gitRepo(repo, FILES);
  db = openGraphDb(repo, null);
  await buildLayer(db, repo, sha, LAYER, { force: true, strategy: "name-based" });
  const blocksRepo = path.join(scratch, "blocks");
  const blocksSha = gitRepo(blocksRepo, BLOCKS);
  blocks = openGraphDb(blocksRepo, null);
  await buildLayer(blocks, blocksRepo, blocksSha, LAYER, { force: true, strategy: "name-based" });
  const keysRepo = path.join(scratch, "keys");
  const keysSha = gitRepo(keysRepo, KEYS);
  keys = openGraphDb(keysRepo, null);
  await buildLayer(keys, keysRepo, keysSha, LAYER, { force: true, strategy: "name-based" });
});

afterAll(() => {
  db?.close();
  blocks?.close();
  keys?.close();
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
});

/** The must edges into the selector `name` of `file`, each as its source's file and name. */
const users = (name: string, file: string): string[] =>
  lookupSymbol(db, LAYER, name, file)
    .cards.flatMap((card) => card.callers)
    .map((user) => `${user.path} ${user.qualifiedName}`);

/** The may edges into the selector `name` of `file`, each with its label and rule. */
const mayUsers = (name: string, file: string): string[] =>
  lookupSymbol(db, LAYER, name, file)
    .cards.flatMap((card) => card.possibleCallers)
    .map((user) => `${user.path} ${user.qualifiedName} ${user.label} ${user.rule}`);

test("a class or an id written as text in TSX, JSX and HTML links its owner to the selector of that name", () => {
  // The component function owns its markup; a page's file owns its own.
  expect(users(".card", "src/site.css")).toEqual(["pages/index.html pages/index.html", "src/Card.tsx Card"]);
  expect(users("#masthead", "src/site.css")).toEqual(["src/Card.tsx Card"]);
  expect(users("#footer", "src/site.css")).toEqual(["pages/index.html pages/index.html"]);
  expect(users(".plain-page", "src/site.css")).toEqual(["pages/index.html pages/index.html"]);
  const edges = db
    .query("SELECT s.path || ' ' || e.kind || ' ' || e.dst_name || ' ' || e.resolution || ' ' || e.line AS row FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND d.kind = 'selector' ORDER BY s.path, e.rowid")
    .all(LAYER) as { row: string }[];
  expect(edges.map(({ row }) => row)).toEqual([
    "pages/index.html references .plain-page exact 2",
    "pages/index.html references .card exact 2",
    "pages/index.html references #footer exact 3",
    "src/Card.tsx references .card exact 4",
    "src/Card.tsx references .note exact 4",
    "src/Card.tsx references #masthead exact 4",
    "src/Card.tsx references .shared exact 5",
    "src/Tile.jsx references .tile exact 3",
    "src/Tile.jsx references .tile-wide exact 3",
    "src/Tile.jsx references .tile exact 3",
  ]);
});

test("symbol on a selector lists its users in place of the sentence that none is linked", () => {
  const card = lookupSymbol(db, LAYER, ".card", "src/site.css").cards[0]!;
  expect(cardLinesNative(card)).toEqual(["selector .card  src/site.css:1-1", "  used by:", "    pages/index.html  pages/index.html:2", "    Card  src/Card.tsx:4", "  tests:", "    tests/card.test.tsx"]);
  const row = lookupSymbol(db, LAYER, ".row", "src/site.css").cards[0]!;
  expect(cardLinesNative(row)).toEqual(["selector .row  src/site.css:2-2", "  possible users:", "    Card  src/Card.tsx:5  possible, 1 of 2 (selector-name)", "    Rows  src/Tile.jsx:5  possible, 1 of 2 (selector-name)"]);
  const unused = lookupSymbol(db, LAYER, ".shared", "src/wide.css").cards[0]!;
  expect(cardLinesNative(unused)).toEqual(["selector .shared  src/wide.css:1-1", "  used by: the graph links no markup or code to a selector; search the files for its name."]);
});

test("impact and tests-for answer for a selector through its users", () => {
  const answer = impact(db, LAYER, ".card", { path: "src/site.css" });
  if (answer.symbol === null) throw new Error(`expected a symbol, got ${JSON.stringify(answer)}`);
  expect(answer.callers.map((user) => `${user.path} ${user.qualifiedName} ${user.depth}`)).toEqual(["pages/index.html pages/index.html 1", "src/Card.tsx Card 1"]);
  expect(answer.tests.map((hit) => hit.test)).toEqual(["tests/card.test.tsx"]);
  expect(testsFor(db, LAYER, [".card"], "src/site.css").tests.map((hit) => hit.test)).toEqual(["tests/card.test.tsx"]);
});

test("a must edge needs the file to load the stylesheet, or one stylesheet alone to define the name", () => {
  // Two stylesheets define `.note`: Card.tsx loads print.css, so its `note` is that one's; the page loads neither.
  expect(users(".note", "src/print.css")).toEqual(["src/Card.tsx Card"]);
  expect(users(".note", "src/site.css")).toEqual([]);
  expect(mayUsers(".note", "src/print.css")).toEqual(["pages/index.html pages/index.html possible, 1 of 2 selector-name"]);
  expect(mayUsers(".note", "src/site.css")).toEqual(["pages/index.html pages/index.html possible, 1 of 2 selector-name"]);
});

test("a name several stylesheets define and the file loads none of is a may edge to each, up to three", () => {
  for (const file of ["src/site.css", "src/dark.css"]) {
    expect(users(".row", file)).toEqual([]);
    expect(mayUsers(".row", file)).toEqual(["src/Card.tsx Card possible, 1 of 2 selector-name", "src/Tile.jsx Rows possible, 1 of 2 selector-name"]);
  }
  for (const file of ["src/site.css", "src/dark.css", "src/wide.css"]) {
    expect(users(".lit", file)).toEqual([]);
    expect(mayUsers(".lit", file)).toEqual(["src/Card.tsx Card possible, 1 of 3 selector-name"]);
  }
  // Four stylesheets define `.shared`: no edge at all, though Card.tsx loads one of them and names it.
  expect(users(".shared", "src/print.css")).toEqual(["src/Card.tsx Card"]);
  for (const file of ["src/site.css", "src/dark.css", "src/wide.css"]) {
    expect(users(".shared", file)).toEqual([]);
    expect(mayUsers(".shared", file)).toEqual([]);
  }
});

test("a computed name and a value a template writes make no edge", () => {
  const out = db
    .query("SELECT e.dst_name FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = ? AND s.path IN ('src/Card.tsx', 'pages/index.html') AND e.kind = 'references' AND e.dst_name LIKE '.%' ORDER BY e.dst_name")
    .all(LAYER) as { dst_name: string }[];
  // `card-${kind}`, `id={kind}` and the page's `{{ theme }} lit` give nothing; a use names no node of its own.
  expect(out.map((row) => row.dst_name)).toEqual([".card", ".card", ".note", ".plain-page", ".shared"]);
  expect(db.query("SELECT COUNT(*) AS n FROM edges WHERE layer = ? AND kind IN ('uses_selector', 'imports_unbound')").get(LAYER)).toEqual({ n: 0 });
  expect(db.query("SELECT COUNT(*) AS n FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = ? AND s.path = 'pages/index.html' AND e.dst_id IS NULL").get(LAYER)).toEqual({ n: 0 });
});

test("a class read from the name an import binds a stylesheet under is that stylesheet's alone", () => {
  expect(users(".tile", "src/tile.module.css")).toEqual(["src/Tile.jsx Tile"]);
  expect(users(".tile-wide", "src/tile.module.css")).toEqual(["src/Tile.jsx Tile"]);
  // `className="tile"` written as text is the one open stylesheet's `.tile`, never the scoped one's.
  expect(users(".tile", "src/dark.css")).toEqual(["src/Tile.jsx Tile"]);
  // The scoped stylesheet's `.card` is none of the markup that writes `card` as text.
  expect(users(".card", "src/tile.module.css")).toEqual([]);
  expect(mayUsers(".card", "src/tile.module.css")).toEqual([]);
});

/** The links of `file` to selectors in the repo of BLOCKS, each as "must" or "may" with the selector and its file. */
const blockLinks = (file: string): string[] =>
  (["edges", "may_edges"] as const).flatMap((table) =>
    (blocks.query(`SELECT d.qualified_name || ' ' || d.path AS link FROM ${table} e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND s.path = ? AND d.kind = 'selector' ORDER BY link`).all(LAYER, file) as { link: string }[]).map(
      ({ link }) => `${table === "edges" ? "must" : "may"} ${link}`,
    ),
  );

test("a name the page's own style block defines is that block's alone, whatever else defines it", () => {
  // `.card` is in site.css and the blocks of five files, `.wide` in four stylesheets; `.sheet` is not in this page's block.
  expect(blockLinks("a.html")).toEqual(["must .card a.html", "must .hero a.html", "must .sheet site.css", "must .wide a.html"]);
});

test("a style block of an HTML, Vue or Svelte file defines no name for another page", () => {
  // `.hero` and the three component names have no definer but blocks of other files.
  expect(blockLinks("b.html")).toEqual(["must .card b.html"]);
});

test("a style block of an HTML, Vue or Svelte file defines no name for TSX, imported or not, and blocks count toward no number of definers", () => {
  expect(blockLinks("App.tsx")).toEqual(["must .card site.css", "may .pair site.css", "may .pair two.css"]);
  expect(blockLinks("c.html")).toEqual(["must .card site.css", "must .sheet site.css", "may .pair site.css", "may .pair two.css"]);
  const candidates = blocks.query("SELECT DISTINCT candidates AS n, rule FROM may_edges WHERE layer = ?").all(LAYER);
  expect(candidates).toEqual([{ n: 2, rule: "selector-name" }]);
});

/** The links of `file` to selectors in the repo of KEYS: a must edge as "must", a may edge as its rule and number of candidates, each with the selector and its file. */
const keyLinks = (file: string): string[] =>
  (
    keys
      .query(
        `SELECT how || ' ' || d.qualified_name || ' ' || d.path AS link FROM (
           SELECT 'must' AS how, src_id, dst_id, layer FROM edges
           UNION ALL SELECT rule || ' ' || candidates, src_id, dst_id, layer FROM may_edges
         ) e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
         WHERE e.layer = ? AND s.path = ? AND d.kind = 'selector' ORDER BY link`,
      )
      .all(LAYER, file) as { link: string }[]
  ).map(({ link }) => link);

test("the items of an array in a class attribute link as names written as text, nested arrays included", () => {
  expect(keyLinks("Array.tsx")).toEqual(["must .deep kit.css", "must .lit kit.css", "must .open kit.css", "must .shut kit.css", "must .solo kit.css", "must .wide kit.css"]);
  // Outside a call too, where an object among the items maps classes to conditions. An id is no list.
  expect(keyLinks("Direct.tsx")).toEqual(["must .item kit.css", "must .lit kit.css", "selector-key 1 .flat kit.css"]);
});

test("a key of an object passed to a call is a may edge with its own rule, even where a name written as text is proven", () => {
  // `{ on }` is `{ on: on }`, and a key written as a string is split at white space.
  expect(keyLinks("Keys.tsx")).toEqual([
    "must .solo kit.css",
    "selector-key 1 .inner kit.css",
    "selector-key 1 .on kit.css",
    "selector-key 1 .open kit.css",
    "selector-key 1 .short kit.css",
    "selector-key 1 .tall kit.css",
    "selector-key 1 .wide kit.css",
    "selector-key 2 .pair kit.css",
    "selector-key 2 .pair other.css",
  ]);
  // The stylesheet the file loads is the one meant, and the edge is still a may edge.
  expect(keyLinks("Loads.tsx")).toEqual(["selector-key 1 .pair kit.css"]);
  // A name also written as text, after the key, keeps its must edge alone.
  expect(keyLinks("Both.tsx")).toEqual(["must .both kit.css"]);
  const on = lookupSymbol(keys, LAYER, ".on", "kit.css").cards[0]!;
  expect(cardLinesNative(on)).toContain("    K  Keys.tsx:2  possible, 1 of 1 (selector-key)");
});

test("an option of a variant helper, a key of a call in a call and a computed key are no class", () => {
  // A value of text, a number, an array, an object or a function is no condition.
  expect(keyLinks("Options.tsx")).toEqual([]);
});

test("an object in another attribute, or as the class attribute's own value, names no class", () => {
  expect(keyLinks("Style.tsx")).toEqual([]);
});

test("a computed key that reads a stylesheet's class links as the class read elsewhere does", () => {
  expect(keyLinks("Module.tsx")).toEqual(["must .card kit.module.css", "must .wide kit.module.css"]);
});
