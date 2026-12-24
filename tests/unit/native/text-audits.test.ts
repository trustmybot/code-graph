// The text answers of the build, the stats, the map and the audits from the Rust addon
// (docs/RUST_MIGRATION.md, "Step 1: the read side"): indexedLine, statsLines, notReadSummary,
// mapLines, deadLines, duplicatesLines, unresolvedLines and areaEdgesLines write, for the Rust build's
// or lookup's answer on a graph built by name through the package's exports, exactly the lines their
// deleted TypeScript twins wrote for the TypeScript lookup's answer on the same graph (the build's
// headline: for the same build's counts), frozen in tests/fixtures/expected/unit/native/text-audits.json
// (tests/lib/frozen.ts). A layer copied with its notes and stored counts rewritten, and with no files,
// gives the stats' notes and the empty answers. Each test also asserts that the branch it names is in
// the lines. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  areaEdges,
  BASE_LAYER,
  buildLayer,
  type BuildStats,
  DEAD_CODE_LIMIT_MAX,
  deadCode,
  DUPLICATE_MEMBERS_MAX,
  duplicates,
  graphDbPath,
  openGraphDb,
  openGraphFileReadOnly,
  projectMap,
  unresolvedCalls,
  upsertArea,
} from "../../../src/index.ts";
import {
  areaEdgesLinesNative,
  deadLinesNative,
  duplicatesLinesNative,
  indexedLineNative,
  mapLinesNative,
  notReadSummaryNative,
  statsLinesNative,
  statsNative,
  unresolvedLinesNative,
} from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import type { Actor } from "../../lib/workspace.ts";
import { gitRepo, RECORD_IGNORE } from "../../lib/project.ts";
import { ensureNativeAddon } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const HUMAN: Actor = { kind: "human" };
const lines = (...l: string[]) => [...l, ""].join("\n");
const pad = (i: number) => String(i).padStart(3, "0");
const frozen = frozenAnswers(import.meta.path);
/** The most sites, calls or members a card lists: CARD_LIST_MAX of the deleted src/lookups.ts. */
const CARD_LIST_MAX = 50;
/** The most files and directories a map shows: MAP_MAX_NODES of the deleted src/lookups.ts. */
const MAP_MAX_NODES = 500;
/** A layer with no files, rewritten notes and statements not parsed. */
const NOTED = "noted";
/** More members of one duplicate group than it lists. */
const TWINS = DUPLICATE_MEMBERS_MAX + 2;
/** More calls of one unresolved name than a group lists, and more names of one reason than it lists. */
const SITES = CARD_LIST_MAX + 5;
const NAMES = 12;
/** More calls between one pair of files than a pair lists as samples. */
const HUB_CALLS = 7;

const FILES: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  // Unused, test-only, file-local and unwritten-table rows, and a row whose name an unresolved call uses.
  "src/a.ts": lines(
    "export function unused() { return 1; }",
    "export function onlyTest() { return 2; }",
    "export function local() { return 3; }",
    "export function main() { return local() + used(); }",
    "export function used() { return 4; }",
    "export class Box { open() { return 1; } }",
  ),
  "src/b.ts": lines(
    'import { used } from "./a.ts";',
    'import { c } from "./c.ts";',
    "export function b() { return used() + c(); }",
    "declare const db: { run(s: string): unknown; query(s: string): unknown };",
    'export function readOut() { return db.query("SELECT * FROM outcomes"); }',
  ),
  "src/c.ts": 'declare function load(name: string): { open(): number };\nexport function c() { return load("x").open(); }\n',
  "db/schema.sql": "CREATE TABLE outcomes (x INTEGER);\n",
  "tests/a.test.ts": lines(
    'import { onlyTest } from "../src/a.ts";',
    "declare const db: { run(s: string): unknown };",
    'export function insertOutcome() { return db.run("INSERT INTO outcomes (x) VALUES (1)"); }',
    "onlyTest();",
  ),
  // Many calls from one file of an area into another, and calls into an area from a file in none.
  "src/hub/many.ts": lines('import { used } from "../a.ts";', ...Array.from({ length: HUB_CALLS }, (_, i) => `export function hub${i}() { return used(); }`)),
  "src/entry.ts": lines('import { used } from "./a.ts";', "export function entry() { return used(); }"),
  // More functions of one name and signature than a duplicate group lists.
  ...Object.fromEntries(Array.from({ length: TWINS }, (_, i) => [`src/twins/t${pad(i)}.ts`, "export function same(a: number): number { return a; }\n"])),
  // Unresolved calls: one name called more often than a group lists sites, and more names than a reason lists.
  "src/calls.ts": lines(
    "declare const x: any;",
    `export function many() { ${Array.from({ length: SITES }, () => "x.often();").join(" ")} }`,
    ...Array.from({ length: NAMES }, (_, i) => `export function call${i}() { return x.name${i}(); }`),
  ),
  // A language the graph does not read, and a path a rule leaves out.
  "scripts/tool.rb": "def tool\n  1\nend\n",
  "dist/bundle.js": "console.log(1);\n",
  // More files than a map shows.
  ...Object.fromEntries(Array.from({ length: MAP_MAX_NODES + 10 }, (_, i) => [`gen/f${pad(i)}.md`, `# ${i}\n`])),
};

let scratch: string;
let repo: string;
let dbFile: string;
let built: BuildStats;
let commit: string;

/** A copy of the base layer's row under `layer`, with the columns in `set` written straight into it; the layer has no files. */
function writeLayer(db: Database, layer: string, set: Record<string, string | null>): void {
  db.run("CREATE TEMP TABLE copied AS SELECT * FROM layers WHERE layer = ?", [BASE_LAYER]);
  db.run("UPDATE copied SET layer = ?", [layer]);
  for (const [column, value] of Object.entries(set)) db.run(`UPDATE copied SET ${column} = ?`, [value]);
  db.run("INSERT INTO layers SELECT * FROM copied");
  db.run("DROP TABLE copied");
}

beforeAll(async () => {
  ensureNativeAddon();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-text-audits-")));
  repo = path.join(scratch, "shop");
  commit = gitRepo(repo, FILES);
  const db = openGraphDb(repo);
  try {
    built = await buildLayer(db, repo, commit, BASE_LAYER, { force: true, strategy: "name-based" });
    const areas = [
      upsertArea(db, HUMAN, { name: "core", purpose: "The a module.", include: ["src/a.ts"], exclude: [] }, commit),
      upsertArea(db, HUMAN, { name: "shop", purpose: "The shop.", include: ["src/b.ts", "src/hub/**"], exclude: [] }, commit),
    ];
    for (const result of areas) if ("reason" in result) throw new Error(result.reason);
    writeLayer(db, NOTED, {
      strategy_note: JSON.stringify(["Python by name; no checker", "act on this"]),
      actionable_note: JSON.stringify(["act on this"]),
      not_read: JSON.stringify({ languages: [{ name: "Ruby", files: 1 }, { name: "Go", files: 2 }], leftOut: [{ rule: "dist/", files: 1 }], statements: 3 }),
    });
  } finally {
    db.close();
  }
  dbFile = graphDbPath(repo);
}, 600_000);

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** The lookup's answer on the fixture's graph, opened read-only. */
function answer<T>(lookup: (db: Database) => T): T {
  const db = openGraphFileReadOnly(dbFile);
  try {
    return lookup(db);
  } finally {
    db.close();
  }
}

const statsOfLayer = (layer: string) => statsNative(dbFile, layer);

/** `lines` with the fixture's commit, in full or shortened, and a time named <commit>, <commit short> and <time>: each run makes its own. */
const settled = (lines: string[]): string[] =>
  lines.map((line) =>
    line
      .replaceAll(commit, "<commit>")
      .replaceAll(commit.slice(0, 12), "<commit short>")
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<time>"),
  );

/** Asserts `native` writes for `rustAnswer` the lines the TypeScript wrote, case `name`, settled, and returns them. */
function text<T>(name: string, rustAnswer: T, native: (answer: T) => string[]): string[] {
  const written = native(rustAnswer);
  frozen.expect(name, settled(written));
  return written;
}

describe("indexedLine, statsLines and notReadSummary from the Rust addon", () => {
  test("the headline of a build with unresolved calls, a language not read and a path left out", () => {
    const [expected] = text("indexedLine", built, (stats) => [indexedLineNative("main", stats)]);
    expect(expected).toContain("; not read: Ruby 1 file; left out: dist/ 1 file.");
    expect(expected).toContain("unresolved; unresolved calls by reason: ");
  });

  test("the stats of the build", () => {
    const stats = text("statsLines base", statsOfLayer(BASE_LAYER), statsLinesNative);
    expect(stats).toContain("Not read: Ruby 1 file; left out: dist/ 1 file.");
    expect(stats.some((l) => l.startsWith("Languages: ") && l !== "Languages: none.")).toBe(true);
  });

  test("the stats of a layer with notes of both kinds, statements not parsed and no files", () => {
    const stats = text("statsLines noted", statsOfLayer(NOTED), statsLinesNative);
    expect(stats).toContain("Languages: none.");
    expect(stats).toContain("Not read: Ruby 1 file, Go 2 files; left out: dist/ 1 file; statements not parsed: 3.");
    expect(stats).toContain("Note (actionable): act on this");
    expect(stats).toContain("Note (informational): Python by name; no checker");
  });

  test("notReadSummary of counts of each kind, and of none", () => {
    const cases = { noted: NOTED, base: BASE_LAYER };
    for (const [label, layer] of Object.entries(cases)) {
      frozen.expect(`notReadSummary ${label}`, notReadSummaryNative(statsOfLayer(layer).notRead));
    }
    expect(frozen.expect("notReadSummary of none", notReadSummaryNative({ languages: [], leftOut: [] }))).toBe("");
  });
});

describe("mapLines from the Rust addon", () => {
  test("a map cut short, and the map of a dir the graph lacks", () => {
    const cut = text("mapLines projectMap base { depth: 3 }", answer((db) => projectMap(db, BASE_LAYER, { depth: 3 })), mapLinesNative);
    expect(cut.at(-1)).toBe("…cut short; pass a directory or a smaller --depth.");
    const src = text("mapLines projectMap base { path: \"src\" }", answer((db) => projectMap(db, BASE_LAYER, { path: "src" })), mapLinesNative);
    expect(src.some((l) => l.endsWith(" symbols]"))).toBe(true);
    expect(text("mapLines projectMap base { path: \"nowhere\" }", answer((db) => projectMap(db, BASE_LAYER, { path: "nowhere" })), mapLinesNative)).toEqual(["No directory nowhere in the graph."]);
  });
});

describe("deadLines from the Rust addon", () => {
  test("every dead-code category, with a row whose name an unresolved call uses", () => {
    const written = text("deadLines all", answer((db) => deadCode(db, BASE_LAYER, { limit: DEAD_CODE_LIMIT_MAX })), deadLinesNative);
    for (const category of ["unused:", "test-only:", "file-local:", "unwritten-table:"]) expect(written).toContain(category);
    expect(written.some((l) => / \(\d+ unresolved uses? shares? its name\)  \d+ lines?$/.test(l))).toBe(true);
  });

  test("more rows than a page holds, and a page past the rows", () => {
    expect(text("deadLines deadCode base { limit: 1 }", answer((db) => deadCode(db, BASE_LAYER, { limit: 1 })), deadLinesNative).at(-1)).toMatch(/^…and \d+ more; pass --offset 1\.$/);
    expect(text("deadLines deadCode base { offset: 10_000 }", answer((db) => deadCode(db, BASE_LAYER, { offset: 10_000 })), deadLinesNative)).toContain("No rows.");
  });
});

describe("duplicatesLines from the Rust addon", () => {
  test("name and signature groups with more members than they list, and more groups than a page holds", () => {
    const groups = text("duplicatesLines duplicates base {}", answer((db) => duplicates(db, BASE_LAYER, {})), duplicatesLinesNative);
    expect(groups.some((l) => l.startsWith("name same ("))).toBe(true);
    expect(groups.some((l) => l.startsWith("signature "))).toBe(true);
    expect(groups).toContain("  …and 2 more");
    expect(text("duplicatesLines duplicates base { limit: 1 }", answer((db) => duplicates(db, BASE_LAYER, { limit: 1 })), duplicatesLinesNative).at(-1)).toMatch(/^…\d+ more groups; pass --offset 1\.$/);
  });

  test("a page past the groups, and no duplicates", () => {
    expect(text("duplicatesLines duplicates base { offset: 500 }", answer((db) => duplicates(db, BASE_LAYER, { offset: 500 })), duplicatesLinesNative)[0]).toMatch(/^No groups past 500; there are \d+\.$/);
    expect(text("duplicatesLines duplicates base { min: 1000 }", answer((db) => duplicates(db, BASE_LAYER, { min: 1000 })), duplicatesLinesNative)).toEqual(["No duplicates."]);
  });
});

describe("unresolvedLines from the Rust addon", () => {
  test("groups by reason with more names and sites than they list", () => {
    const byReason = text("unresolvedLines unresolvedCalls base { by: \"reason\" }", answer((db) => unresolvedCalls(db, BASE_LAYER, { by: "reason" })), unresolvedLinesNative);
    expect(byReason.some((l) => l.startsWith("  names: ") && / \(\+\d+ more\)$/.test(l))).toBe(true);
    expect(byReason.some((l) => /^ {4}…and \d+ more$/.test(l))).toBe(true);
  });

  test("groups by name, and a next page", () => {
    const byName = text("unresolvedLines unresolvedCalls base { by: \"name\", limit: 1 }", answer((db) => unresolvedCalls(db, BASE_LAYER, { by: "name", limit: 1 })), unresolvedLinesNative);
    expect(byName.some((l) => l.startsWith("  reasons: "))).toBe(true);
    expect(byName.at(-1)).toBe("…more groups; pass --offset 1.");
  });

  test("a page past the groups, and no unresolved calls", () => {
    expect(text("unresolvedLines unresolvedCalls base { offset: 1000 }", answer((db) => unresolvedCalls(db, BASE_LAYER, { offset: 1000 })), unresolvedLinesNative)[0]).toEndWith("; showing none on this page.");
    expect(text("unresolvedLines unresolvedCalls noted {}", answer((db) => unresolvedCalls(db, NOTED, {})), unresolvedLinesNative)).toEqual(["No unresolved calls."]);
  });
});

describe("areaEdgesLines from the Rust addon", () => {
  test("file pairs with more edges than they sample, and a page of them", () => {
    const pairs = text("areaEdgesLines areaEdges base { from: \"shop\", to: \"core\" }", answer((db) => areaEdges(db, BASE_LAYER, { from: "shop", to: "core" })), areaEdgesLinesNative);
    expect(pairs[0]).toStartWith("calls and imports from shop to core: ");
    expect(pairs.some((l) => /^ {4}…and \d+ more$/.test(l))).toBe(true);
    const page = text("areaEdgesLines areaEdges base { from: \"shop\", to: \"core\", kind: \"call\", limit: 1 }", answer((db) => areaEdges(db, BASE_LAYER, { from: "shop", to: "core", kind: "call", limit: 1 })), areaEdgesLinesNative);
    expect(page[0]).toMatch(/^calls from shop to core: .*; showing 1-1 of \d+ \(--offset, --limit\)$/);
    const past = text("areaEdgesLines areaEdges base { from: \"shop\", to: \"core\", offset: 50 }", answer((db) => areaEdges(db, BASE_LAYER, { from: "shop", to: "core", offset: 50 })), areaEdgesLinesNative);
    expect(past[0]).toContain("; showing none of ");
  });

  test("the edges from an area and into one, with files in no area", () => {
    const from = text("areaEdgesLines areaEdges base { from: \"shop\" }", answer((db) => areaEdges(db, BASE_LAYER, { from: "shop" })), areaEdgesLinesNative);
    expect(from.some((l) => l.startsWith("  to (no area)  "))).toBe(true);
    const into = text("areaEdgesLines areaEdges base { to: \"core\", kind: \"import\" }", answer((db) => areaEdges(db, BASE_LAYER, { to: "core", kind: "import" })), areaEdgesLinesNative);
    expect(into[0]).toStartWith("imports into core from other areas: ");
    expect(into.some((l) => l.startsWith("  from (no area)  "))).toBe(true);
  });

  test("the matrix between areas, and with no edges", () => {
    const matrix = text("areaEdgesLines areaEdges base {}", answer((db) => areaEdges(db, BASE_LAYER, {})), areaEdgesLinesNative);
    expect(matrix[0]).toStartWith("calls and imports between areas: ");
    expect(matrix.some((l) => l.startsWith("  shop -> core  "))).toBe(true);
    expect(text("areaEdgesLines areaEdges noted {}", answer((db) => areaEdges(db, NOTED, {})), areaEdgesLinesNative)).toEqual(["No calls and imports between areas."]);
  });
});
