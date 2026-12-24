// The classes and ids of SCSS and Less stylesheets and of the `<style>` blocks of HTML, Vue and
// Svelte files, as `selector` nodes of the code graph like those of plain CSS (CODE_GRAPH.md,
// "Stylesheet selectors"): a lookup of a class or id name gives the rule and its line in the file.
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, find, lookupSymbol, NODE_LABELS, openGraphDb } from "../../src/index.ts";
import { gitRepo } from "../lib/project.ts";

setDefaultTimeout(30_000);

const LAYER = "base";
const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const FILES: Record<string, string> = {
  "src/app.ts": lines("export function app() { return 1; }"),
  "styles/theme.scss": lines(
    "// The theme.",
    "$gap: 4px;",
    "%quiet { top: 0 }",
    "@mixin edge($x) { top: $x }",
    "@function half($a) { @return $a / 2; }",
    ".scss-box {",
    "  top: $gap;",
    "  &-part { top: 0 }",
    "  &.scss-open { top: 0 }",
    "  &__row {",
    "    &--wide { @include edge(1px); }",
    "  }",
    "  .icon-#{$name} { @extend %quiet; }",
    "}",
    "#scss-top, .scss-side { &-none { top: 0 } }",
  ),
  "styles/site.less": lines(
    "@gap: 4px;",
    ".edge(@x) { top: @x }",
    ".less-box {",
    "  .edge(1px);",
    "  &-part { top: @gap }",
    "  .@{name}-made { top: 0 }",
    "}",
    "#less-top { &-part { top: 0 } }",
  ),
  "web/page.html": lines("<!doctype html>", "<html><head>", "<style>", ".html-box { top: 0 }", "#html-top .html-row { top: 0 }", "</style>", '</head><body><p class="html-markup">a</p></body></html>'),
  "web/Card.vue": lines("<template>", '  <p class="vue-markup">a</p>', "</template>", "<script>", "export default {};", "</script>", '<style lang="scss" scoped>', ".vue-box {", "  &-part { top: 0 }", "}", "</style>", '<style lang="stylus">', ".vue-other", "  top 0", "</style>"),
  "web/Count.svelte": lines("<script>", "  let n = 0;", "</script>", "<p>{n}</p>", '<style lang="less">', "  .svelte-box { &-part { top: 0 } }", "</style>", "<style>", "  #svelte-top { top: 0 }", "</style>"),
  // Lines that average more than 110 characters.
  "styles/packed.scss": `${Array.from({ length: 40 }, (_, i) => `.packed-${i}{top:0}`).join("")}\n`,
};

let scratch: string;
let db: Database;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-stylesheet-selectors-")));
  const repo = path.join(scratch, "styled");
  const sha = gitRepo(repo, FILES);
  db = openGraphDb(repo, null);
  await buildLayer(db, repo, sha, LAYER, { force: true, strategy: "name-based" });
});

afterAll(() => {
  db?.close();
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
});

const selectorsOf = (file: string): string[] =>
  (db.query("SELECT qualified_name || ' ' || start_line AS row FROM symbols WHERE layer = ? AND kind = 'selector' AND path = ? ORDER BY id").all(LAYER, file) as { row: string }[]).map(({ row }) => row);

test.each([
  ["an SCSS file", "scss-box", ".scss-box", "styles/theme.scss", 6],
  ["an SCSS file, by an id", "scss-top", "#scss-top", "styles/theme.scss", 15],
  ["a Less file", "less-box", ".less-box", "styles/site.less", 3],
  ["a Less file, by an id", "less-top", "#less-top", "styles/site.less", 8],
  ["an HTML file's block", "html-box", ".html-box", "web/page.html", 4],
  ["an HTML file's block, by an id", "html-top", "#html-top", "web/page.html", 5],
  ["a Vue file's block", "vue-box", ".vue-box", "web/Card.vue", 8],
  ["a Svelte file's block", "svelte-box", ".svelte-box", "web/Count.svelte", 6],
  ["a Svelte file's second block", "svelte-top", "#svelte-top", "web/Count.svelte", 9],
])("find with a class or id name gives the rule and its line in %s", (_form, query, qualifiedName, file, line) => {
  expect(find(db, LAYER, query, 20)[0]).toMatchObject({ symbolKind: NODE_LABELS.selector, qualifiedName, path: file, line });
  expect(lookupSymbol(db, LAYER, qualifiedName).cards.map((card) => card.symbol)).toMatchObject([{ kind: "selector", qualifiedName, path: file, startLine: line }]);
});

test.each([
  ["scss-box-part", ".scss-box-part", "styles/theme.scss", 8],
  ["scss-box__row--wide", ".scss-box__row--wide", "styles/theme.scss", 11],
  ["less-box-part", ".less-box-part", "styles/site.less", 5],
  ["less-top-part", "#less-top-part", "styles/site.less", 8],
  ["vue-box-part", ".vue-box-part", "web/Card.vue", 9],
  ["svelte-box-part", ".svelte-box-part", "web/Count.svelte", 6],
])("a part written on a sole literal parent is found by its full name: %s", (query, qualifiedName, file, line) => {
  expect(find(db, LAYER, query, 20)[0]).toMatchObject({ symbolKind: NODE_LABELS.selector, qualifiedName, path: file, line });
});

test("an interpolated name, a mixin, a variable, a function and a placeholder make no selector node", () => {
  expect(selectorsOf("styles/theme.scss")).toEqual([".scss-box 6", ".scss-box-part 8", ".scss-open 9", ".scss-box__row 10", ".scss-box__row--wide 11", "#scss-top 15", ".scss-side 15"]);
  expect(selectorsOf("styles/site.less")).toEqual([".less-box 3", ".less-box-part 5", "#less-top 8", "#less-top-part 8"]);
  // `find` is a search by words too, so what a name must not be is asked of the nodes themselves.
  const named = db.query("SELECT qualified_name FROM symbols WHERE layer = ? AND kind = 'selector' AND name IN ('gap', 'quiet', 'edge', 'half', 'icon', 'made', 'scss-top-none', 'scss-side-none', '-none')").all(LAYER);
  expect(named).toEqual([]);
  expect(lookupSymbol(db, LAYER, ".scss-top-none").cards).toEqual([]);
});

test("a markup file gives the selectors of its style blocks alone, and a block in a language no grammar reads none", () => {
  expect(selectorsOf("web/page.html")).toEqual([".html-box 4", "#html-top 5", ".html-row 5"]);
  expect(selectorsOf("web/Card.vue")).toEqual([".vue-box 8", ".vue-box-part 9"]);
  expect(selectorsOf("web/Count.svelte")).toEqual([".svelte-box 6", ".svelte-box-part 6", "#svelte-top 9"]);
});

test("each file is read by its own module, and a minified stylesheet stays a file with no selector", () => {
  const row = (file: string) => db.query("SELECT lang, parse_error FROM files WHERE layer = ? AND path = ?").get(LAYER, file);
  expect(row("styles/theme.scss")).toEqual({ lang: "scss", parse_error: null });
  expect(row("styles/site.less")).toEqual({ lang: "less", parse_error: null });
  expect(row("web/page.html")).toEqual({ lang: "html", parse_error: null });
  expect(row("web/Card.vue")).toEqual({ lang: "vue", parse_error: null });
  expect(row("web/Count.svelte")).toEqual({ lang: "svelte", parse_error: null });
  expect(row("styles/packed.scss")).toEqual({ lang: "scss", parse_error: "minified; not parsed" });
  expect(selectorsOf("styles/packed.scss")).toEqual([]);
});
