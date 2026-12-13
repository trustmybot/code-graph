// The knowledge writes and reads of the planner's tools from the Rust addon (docs/RUST_MIGRATION.md,
// "Step 4: the rest, and the switch"): upsertArea, removeArea, areasOf, mainAreasOfPaths, areaFlags,
// listDatabases, getDatabase, upsertDatabase, removeDatabase, parseAnchor and proseLines. Each write
// runs on one copy of a graph built by today's TypeScript indexer through the TypeScript API and on
// another through the addon, in the same order; each answer must be the same, down to its JSON text,
// and so must the rows both copies hold after it. A new id or the time now is written as <id> or
// <now> once checked to be one. Each case also asserts what it claims, so no parity passes on a
// refusal where a write was meant. Runs against a real git repository.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER } from "../../../src/database/db.ts";
import {
  areaFlags,
  areasOf,
  areasOfSymbols,
  getDatabase,
  laneOf,
  lanesOfSymbols,
  listDatabases,
  mainAreasOfPaths,
  parseAnchor,
  proseLines,
  removeArea,
  removeDatabase,
  TESTS_AREA,
  upsertArea,
  upsertConcept,
  upsertDatabase,
} from "../../../src/knowledge/index.ts";
import {
  areaFlagsNative,
  areasOfNative,
  areasOfSymbolsNative,
  getDatabaseNative,
  laneOfNative,
  lanesOfSymbolsNative,
  listDatabasesNative,
  mainAreasOfPathsNative,
  parseAnchorNative,
  proseLinesNative,
  removeAreaNative,
  removeDatabaseNative,
  upsertAreaNative,
  upsertConceptNative,
  upsertDatabaseNative,
} from "../../../src/native/index.ts";
import { git } from "../../lib/git.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";
import { ensureNativeAddon, expectSameAnswer } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const lines = (...l: string[]) => [...l, ""].join("\n");

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "README.md": "# Fixture\n\n## Prices\n\nHow prices are made.\n",
  "db/shop.sql": "CREATE TABLE items (id INTEGER PRIMARY KEY);\n",
  "db/audit.sql": "CREATE TABLE events (id INTEGER PRIMARY KEY);\n",
  "src/core/price.ts": lines("export class Pricer {", "  price(n: number): number { return n; }", "}", "export function round(n: number): number { return n; }"),
  "src/core/tax.ts": "export function tax(n: number): number { return n; }\n",
  "src/billing/invoice.ts": "export function invoice(): number { return 1; }\n",
  "src/login/login.ts": "export function login(): void {}\n",
  "src/misc/placed.ts": lines("export function placedFn(): number { return 1; }", "export function other(): number { return 2; }"),
  "src/misc/loose.ts": "export const loose = 1;\n",
  "qa/check.ts": "export const check = 1;\n",
  "tests/price.test.ts": lines('import { round } from "../src/core/price";', "round(3);"),
};

let project: string;
let store: Store;
let dbFile: string;
let commit: string;
let scratch: string;
/** The copy the TypeScript writes run on, and the one the addon's run on. */
let ts: string;
let rs: string;

beforeAll(async () => {
  ensureNativeAddon();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-writes-")));
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-writes-db-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FILES)) {
    const full = path.join(project, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "fixture");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  writeSetting(store, HUMAN, "branching_strategy", "feature-branch");
  writeSetting(store, HUMAN, "checks", ["true"]);
  await indexProject(project, store, { rebuild: false });
  dbFile = graphDbPath(project);
  commit = git(project, "rev-parse", "HEAD");
  ts = path.join(scratch, "ts.db");
  rs = path.join(scratch, "rs.db");
  const source = new Database(dbFile, { readonly: true });
  try {
    source.run("VACUUM INTO ?", [ts]);
    source.run("VACUUM INTO ?", [rs]);
  } finally {
    source.close();
  }
}, 600_000);

afterAll(() => {
  store?.close();
  for (const dir of [project, scratch]) if (dir) rmSync(dir, { recursive: true, force: true });
});

const ULID = /"[0-7][0-9A-HJKMNP-TV-Z]{25}"/g;
const ISO = /"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"/g;
/** JSON text with each new id and each time written as <id> and <now>. */
const stable = (text: string): string => text.replace(ULID, '"<id>"').replace(ISO, '"<now>"');

/** The rows the writes touch on the graph at `file`, as stable JSON text. */
function tablesOf(file: string): string {
  const db = new Database(file, { readonly: true });
  try {
    return stable(
      JSON.stringify(
        {
          areas: db.query("SELECT a.*, p.name AS parent_name FROM areas a LEFT JOIN areas p ON p.id = a.parent_id ORDER BY a.name").all(),
          placements: db.query("SELECT a.name, p.ordinal, p.path, p.qualified_name, p.present FROM area_placements p JOIN areas a ON a.id = p.area_id ORDER BY a.name, p.ordinal").all(),
          databases: db.query("SELECT * FROM databases ORDER BY name").all(),
          concepts: db.query("SELECT * FROM concepts ORDER BY name").all(),
          anchors: db.query("SELECT c.name, a.ordinal, a.path, a.qualified_name, a.present FROM concept_anchors a JOIN concepts c ON c.id = a.concept_id ORDER BY c.name, a.ordinal").all(),
          lanes: db.query("SELECT layer, path, lane FROM files ORDER BY layer, path").all(),
        },
        null,
        1,
      ),
    );
  } finally {
    db.close();
  }
}

/** Runs `typeScript` on its copy and `native` on the other, asserts the same answer and rows, and returns the answer. */
function sameWrite<T>(typeScript: (db: Database) => T, native: (file: string) => T): T {
  const db = new Database(ts, { strict: true });
  let expected: T;
  try {
    expected = db.transaction(() => typeScript(db)).immediate();
  } finally {
    db.close();
  }
  const actual = native(rs);
  expect(stable(JSON.stringify(actual))).toBe(stable(JSON.stringify(expected)));
  expect(tablesOf(rs)).toBe(tablesOf(ts));
  return expected;
}

/** Runs a read on the TypeScript copy and on the addon's, asserting the same answer. */
function sameRead<T>(typeScript: (db: Database) => T, native: (file: string) => T): T {
  const db = new Database(ts, { readonly: true });
  let expected: T;
  try {
    expected = typeScript(db);
  } finally {
    db.close();
  }
  return expectSameAnswer(native(rs), expected);
}

/** `sameRead` for an answer holding ids and times each copy made on its own: compared as stable JSON text. */
function sameStableRead<T>(typeScript: (db: Database) => T, native: (file: string) => T): T {
  const db = new Database(ts, { readonly: true });
  let expected: T;
  try {
    expected = typeScript(db);
  } finally {
    db.close();
  }
  expect(stable(JSON.stringify(native(rs)))).toBe(stable(JSON.stringify(expected)));
  return expected;
}

type AreaInput = Parameters<typeof upsertArea>[2];
const area = (actor: Actor, input: AreaInput) =>
  sameWrite(
    (db) => upsertArea(db, actor, input, commit),
    (file) => upsertAreaNative(file, actor, input, commit),
  );
const remove = (name: string) =>
  sameWrite(
    (db) => removeArea(db, name),
    (file) => removeAreaNative(file, name),
  );
const reason = (answer: object): string => (answer as { reason: string }).reason;

// The writes run in order on both copies: each test builds on the rows the one before left.
describe("upsertAreaNative and removeAreaNative", () => {
  test("write areas, nested, placed by name, with each placement once", () => {
    const core = area(HUMAN, {
      name: "core",
      purpose: "Prices.",
      include: ["src/core/**"],
      exclude: [],
      placements: [
        { path: "src/misc/placed.ts", qualifiedName: "placedFn" },
        { path: "src/misc/placed.ts", qualifiedName: "placedFn" },
      ],
    });
    expect("area" in core && core.area.placements.length).toBe(1);
    const tax = area(PLANNER, { name: "core-tax", purpose: "Tax.", include: ["src/core/tax.ts"], exclude: [], parent: "core" });
    expect("area" in tax && tax.area.parent).toBe("core");
    const login = area(PLANNER, { name: "login", purpose: "Sign-in.", include: ["src/login"], exclude: [] });
    expect("area" in login && login.area.files).toBe(1);
    const placedOnly = area(PLANNER, { name: "pricer", purpose: "The pricer.", include: [], exclude: [], placements: [{ path: "src/core/price.ts", qualifiedName: "Pricer" }] });
    expect("area" in placedOnly && placedOnly.area.files).toBe(0);
  });

  test("refuse what upsertArea refuses, in its words", () => {
    const refusals: [AreaInput, string][] = [
      [{ name: "empty", purpose: "x", include: [], exclude: [] }, "needs at least one pattern"],
      [{ name: "gone", purpose: "x", include: [], exclude: [], placements: [{ path: "src/core/price.ts", qualifiedName: "nope" }, { path: "src/core/tax.ts", qualifiedName: "" }] }, "name no symbol"],
      [{ name: "nowhere", purpose: "x", include: ["src/nowhere/**", "src/core/**", "zzz"], exclude: [] }, "match no file"],
      [{ name: "orphan", purpose: "x", include: ["src/core/**"], exclude: [], parent: "missing" }, "no area missing to nest under"],
      [{ name: "core", purpose: "x", include: ["src/core/**"], exclude: [], parent: "core" }, "its own parent"],
      [{ name: "deep", purpose: "x", include: ["src/core/**"], exclude: [], parent: "core-tax" }, "one level deep"],
      [{ name: "core", purpose: "x", include: ["src/core/**"], exclude: [], parent: "login" }, "has areas nested in it (core-tax)"],
      [{ name: "hollow", purpose: "x", include: ["src/core/**"], exclude: ["src/core"], parent: "login" }, "would hold no file"],
      [{ name: TESTS_AREA, purpose: "x", include: [], exclude: [], parent: "login" }, "built in and has no parent"],
    ];
    for (const [input, words] of refusals) expect(reason(area(PLANNER, input))).toContain(words);
  });

  test("rewrite an area and the tests area, whose patterns rewrite every file's lane", () => {
    const core = area(PLANNER, { name: "core", purpose: "Prices, rewritten.", include: ["src/core/**"], exclude: ["src/core/tax.ts"] });
    expect("area" in core && core.area.purpose).toBe("Prices, rewritten.");
    const tests = area(HUMAN, { name: TESTS_AREA, purpose: "Tests and qa.", include: ["qa/**"], exclude: [] });
    expect("area" in tests && tests.area.builtin).toBe(true);
    const db = new Database(rs, { readonly: true });
    try {
      expect(db.query("SELECT lane FROM files WHERE layer = ? AND path = 'qa/check.ts'").get(BASE_LAYER)).toEqual({ lane: "test" });
    } finally {
      db.close();
    }
  });

  test("remove areas as removeArea does, refusing the built-in one and a parent", () => {
    expect(reason(remove("missing"))).toBe("no area missing in the code graph");
    expect(reason(remove(TESTS_AREA))).toContain("built in and cannot be removed");
    expect(reason(remove("core"))).toContain("has areas nested in it (core-tax)");
    expect(remove("core-tax")).toEqual({ removed: "core-tax" });
    expect(remove("pricer")).toEqual({ removed: "pricer" });
  });
});

describe("areasOfNative, mainAreasOfPathsNative and areaFlagsNative", () => {
  test("answer the areas of paths, the main ones and the flags as their twins do", () => {
    area(PLANNER, { name: "misc", purpose: "Misc.", include: [], exclude: [], placements: [{ path: "src/misc/placed.ts", qualifiedName: "placedFn" }] });
    const paths = ["src/core/price.ts", "src/misc/placed.ts", "src/core/price.ts", "tests/price.test.ts", "nowhere.ts", "qa/check.ts"];
    const of = sameRead(
      (db) => [...areasOf(db, paths)],
      (file) => [...areasOfNative(file, paths)],
    );
    expect(of.find(([p]) => p === "src/misc/placed.ts")?.[1]).toEqual(["misc"]);
    const main = sameRead(
      (db) => mainAreasOfPaths(db, ["src", "tests", "qa/check.ts", "src/co"]),
      (file) => mainAreasOfPathsNative(file, ["src", "tests", "qa/check.ts", "src/co"]),
    );
    expect(main).toContain("core");
    const symbols = [
      { path: "src/misc/placed.ts", qualifiedName: "placedFn" },
      { path: "src/misc/placed.ts", qualifiedName: "other" },
      { path: "src/core/price.ts", qualifiedName: "Pricer.price" },
      { path: "qa/check.ts", qualifiedName: "check" },
      { path: "nowhere.ts", qualifiedName: "x" },
    ];
    const held = sameRead(
      (db) => areasOfSymbols(db, BASE_LAYER, symbols),
      (file) => areasOfSymbolsNative(file, BASE_LAYER, symbols),
    );
    expect(held[0]).toEqual(["misc"]);
    expect(sameRead((db) => lanesOfSymbols(db, BASE_LAYER, symbols), (file) => lanesOfSymbolsNative(file, BASE_LAYER, symbols))).toContain("test");
    for (const p of ["src/a.ts", "a/__tests__/b.ts", "x_test.go", "conftest.py", "spec"]) expectSameAnswer(laneOfNative(p), laneOf(p));
    const flags = sameRead(
      (db) => areaFlags(db, BASE_LAYER),
      (file) => areaFlagsNative(file, BASE_LAYER),
    );
    expect(flags.unplaced).toBeGreaterThan(0);
  });
});

type DatabaseInput = Parameters<typeof upsertDatabase>[2];
const database = (input: DatabaseInput) =>
  sameWrite(
    (db) => upsertDatabase(db, PLANNER, input),
    (file) => upsertDatabaseNative(file, PLANNER, input),
  );

describe("the named databases' natives", () => {
  test("write, refuse, list, get and remove databases as their twins do", () => {
    const refusals: [DatabaseInput, string][] = [
      [{ name: "  ", purpose: "x", include: ["db/**"] }, 'needs a name, got "  "'],
      [{ name: "shop", purpose: " ", include: ["db/**"] }, "needs a one-line purpose"],
      [{ name: "shop", purpose: "two\nlines", include: ["db/**"] }, 'must be one line, got "two\\nlines"'],
      [{ name: "shop", purpose: "x", include: [] }, "needs at least one pattern"],
      [{ name: "shop", purpose: "x", include: ["db/**", " "], exclude: ["é"] }, 'must not be blank, got ["db/**"," ","é"]'],
    ];
    for (const [input, words] of refusals) expect(reason(database(input))).toContain(words);
    const shop = database({ name: " shop ", purpose: " The shop. ", include: [" db/** "] });
    expect("database" in shop && shop.database.name).toBe("shop");
    expect(reason(database({ name: "audit", purpose: "Audit.", include: ["db/audit.sql"] }))).toContain("the databases audit and shop would both hold db/audit.sql");
    expect("database" in database({ name: "shop", purpose: "The shop, rewritten.", include: ["db/**"], exclude: ["db/audit.sql"] })).toBe(true);
    expect("database" in database({ name: "audit", purpose: "Audit.", include: ["db/audit.sql"] })).toBe(true);
    const all = sameStableRead(listDatabases, listDatabasesNative);
    expect(all.map((d) => d.name)).toEqual(["audit", "shop"]);
    const id = all[0]!.id;
    const nativeId = listDatabasesNative(rs)[0]!.id;
    const byId = getDatabaseNative(rs, nativeId);
    const db = new Database(ts, { readonly: true });
    try {
      expect(stable(JSON.stringify(byId))).toBe(stable(JSON.stringify(getDatabase(db, id))));
    } finally {
      db.close();
    }
    sameStableRead((d) => getDatabase(d, "shop"), (file) => getDatabaseNative(file, "shop"));
    expect(sameRead((d) => getDatabase(d, "none"), (file) => getDatabaseNative(file, "none"))).toBeNull();
    const removed = (name: string) =>
      sameWrite(
        (d) => removeDatabase(d, name),
        (file) => removeDatabaseNative(file, name),
      );
    expect(reason(removed("none"))).toBe("no database none in the code graph");
    expect(removed(" shop ")).toEqual({ removed: "shop" });
  });
});

type ConceptInput = Parameters<typeof upsertConcept>[2];
const concept = (input: ConceptInput) =>
  sameWrite(
    (db) => upsertConcept(db, PLANNER, input, { repoDir: project, commit }),
    (file) => upsertConceptNative(file, PLANNER, input, { repoDir: project, commit }),
  );

describe("upsertConceptNative", () => {
  test("write, refuse and rewrite concepts as upsertConcept does", () => {
    const pricing = concept({ name: "pricing", kind: "rule", body: "Prices are rounded.", anchors: [{ path: "src/core/price.ts", qualifiedName: "Pricer.price" }, { path: "src/core/tax.ts", qualifiedName: "" }], designPage: " ./README.md # Prices " });
    expect(pricing.concept?.designPage).toBe("README.md#prices");
    const gone = concept({ name: "gone", kind: "flow", body: "x", anchors: [{ path: "src/core/price.ts", qualifiedName: "nope" }, { path: "src/none.ts", qualifiedName: "" }], designPage: "docs/none.md" });
    expect(gone).toEqual({ concept: null, missing: ["src/core/price.ts#nope", "src/none.ts"], pageGone: "no file docs/none.md" });
    expect(concept({ name: "heading", kind: "flow", body: "x", anchors: [], designPage: "README.md#Taxes" }).pageGone).toBe("no heading #taxes in README.md");
    const rewritten = concept({ name: "pricing", kind: "flow", body: "Prices are made.", anchors: [{ path: "src/core/price.ts", qualifiedName: "round" }] });
    expect(rewritten.concept?.designPage).toBeNull();
    expect(rewritten.concept?.anchors).toEqual([{ path: "src/core/price.ts", qualifiedName: "round", present: true }]);
  });
});

describe("parseAnchorNative and proseLinesNative", () => {
  test("answer as parseAnchor and proseLines do", () => {
    for (const text of [" ./src/a.ts # A.b ", "docs/x.md", "a#b#c", "", "#x"]) expectSameAnswer(parseAnchorNative(text), parseAnchor(text));
    const markdown = "# A\r\n```ts\ncode\n````\nstill code\n```\n## B\n~~~\nx\n~~~\ntail";
    const prose = expectSameAnswer(proseLinesNative(markdown), proseLines(markdown));
    // A longer fence closes a shorter one of its kind, and the next fence runs to the end.
    expect(prose.map((l) => l.text)).toEqual(["# A", "still code"]);
  });
});
