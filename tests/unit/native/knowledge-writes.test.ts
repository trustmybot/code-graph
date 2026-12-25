// The knowledge writes and reads of the planner's tools from the Rust addon (docs/RUST_MIGRATION.md,
// "Step 4: the rest, and the switch"): upsertArea, removeArea, areasOf, mainAreasOfPaths, areaFlags,
// listDatabases, getDatabase, upsertDatabase, removeDatabase, removeConcept, parseAnchor and proseLines. Each write
// runs through the package's export, on a handle of its own, on a copy of a graph built through the
// package's exports, in order; each
// answer, and the rows the copy holds after it, must be what the deleted TypeScript API answered and
// left on another copy, frozen in tests/fixtures/expected/unit/native/knowledge-writes.json
// (tests/lib/frozen.ts). A new id or the time now is written as <id> or <now>, and a commit as
// <commit 1> (stable-answer.ts). Each case also asserts what it claims, so no parity passes on a
// refusal where a write was meant. The last tests run each write while the caller holds BEGIN
// IMMEDIATE on the handle openGraphDb answered, as tmb runs them: the write must not wait on the
// caller's lock, and commits or rolls back with the caller's transaction. The last ones commit writes
// on other connections and in other processes while the addon's read cache is warm: the next lookups
// must show each committed write at once, with no checkpoint, and never a rolled-back one. Runs
// against a real git repository.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, listAreas, listConcepts, listDatabases, openGraphDb, removeArea, removeConcept, removeDatabase, TESTS_AREA, upsertArea, upsertConcept, upsertDatabase } from "../../../src/index.ts";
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
  type upsertAreaNative,
  type upsertConceptNative,
  type upsertDatabaseNative,
} from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { git } from "../../lib/git.ts";
import { openGraphFile, withGraphFile } from "../../lib/graph-file.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";
import { ensureNativeAddon } from "./parity.ts";
import { stableAnswer } from "./stable-answer.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const lines = (...l: string[]) => [...l, ""].join("\n");
const frozen = frozenAnswers(import.meta.path);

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
/** The copy the addon's writes run on, and, while freezing, the one the TypeScript's ran on. */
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
  rs = path.join(scratch, "rs.db");
  withGraphFile(dbFile, (source) => source.run("VACUUM INTO ?", [rs]));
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
  const db = openGraphFile(file, { readOnly: true });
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

/** `answer` as it is frozen: each new id and time as <id> and <now>, each commit as <commit 1>. */
const settled = (answer: unknown): unknown => stableAnswer(JSON.parse(stable(JSON.stringify(answer) ?? "null")));

/** `write` run on a handle of its own on the graph at `file`, opened as openGraphDb opens one. */
function onHandle<T>(file: string, write: (db: Database) => T): T {
  return withGraphFile(file, write);
}

/** The writes so far, numbering each: each builds on the rows the one before left. */
let writes = 0;

/**
 * Runs `native` on the addon's copy and asserts its answer and the rows the copy then holds are the
 * TypeScript's, frozen as case `write <n> <name>`; returns the answer.
 */
function sameWrite<T>(name: string, native: (file: string) => T): T {
  const actual = native(rs);
  frozen.expect(`write ${++writes} ${name}`, settled({ answer: actual, tables: JSON.parse(tablesOf(rs)) }));
  return actual;
}

/** Runs a read on the addon's copy, asserting the TypeScript's answer, frozen as case `name`. */
function sameRead<T>(name: string, native: (file: string) => T): T {
  return frozen.expect(name, native(rs));
}

/** `sameRead` for an answer holding ids and times each copy made on its own: compared settled. */
function sameStableRead<T>(name: string, native: (file: string) => T): T {
  const actual = native(rs);
  frozen.expect(name, settled(actual));
  return actual;
}

type AreaInput = Parameters<typeof upsertAreaNative>[2];
const area = (actor: Actor, input: AreaInput) =>
  sameWrite(`upsertArea ${actor.kind} ${JSON.stringify(input)}`, (file) => onHandle(file, (db) => upsertArea(db, actor, input, commit)));
const remove = (name: string) =>
  sameWrite(`removeArea ${name}`, (file) => onHandle(file, (db) => removeArea(db, name)));
const reason = (answer: object): string => (answer as { reason: string }).reason;

// The writes run in order: each test builds on the rows the one before left.
describe("upsertAreaNative and removeAreaNative", () => {
  test("write areas, nested, placed by name, with each placement once", () => {
    const core = area(HUMAN, {
      name: "core",
      purpose: "Prices.",
      include: ["src/core/**"],
      exclude: [],
      symbols: [
        { path: "src/misc/placed.ts", qualifiedName: "placedFn" },
        { path: "src/misc/placed.ts", qualifiedName: "placedFn" },
      ],
    });
    expect("area" in core && core.area.symbols.length).toBe(1);
    const tax = area(PLANNER, { name: "core-tax", purpose: "Tax.", include: ["src/core/tax.ts"], exclude: [], parent: "core" });
    expect("area" in tax && tax.area.parent).toBe("core");
    const login = area(PLANNER, { name: "login", purpose: "Sign-in.", include: ["src/login"], exclude: [] });
    expect("area" in login && login.area.files).toBe(1);
    const placedOnly = area(PLANNER, { name: "pricer", purpose: "The pricer.", include: [], exclude: [], symbols: [{ path: "src/core/price.ts", qualifiedName: "Pricer" }] });
    expect("area" in placedOnly && placedOnly.area.files).toBe(0);
  });

  test("refuse what upsertArea refuses, in its words", () => {
    const refusals: [AreaInput, string][] = [
      [{ name: "empty", purpose: "x", include: [], exclude: [] }, "needs at least one pattern"],
      [{ name: "gone", purpose: "x", include: [], exclude: [], symbols: [{ path: "src/core/price.ts", qualifiedName: "nope" }, { path: "src/core/tax.ts", qualifiedName: "" }] }, "these symbols are not in the base branch"],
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
    const db = openGraphFile(rs, { readOnly: true });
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
    area(PLANNER, { name: "misc", purpose: "Misc.", include: [], exclude: [], symbols: [{ path: "src/misc/placed.ts", qualifiedName: "placedFn" }] });
    const paths = ["src/core/price.ts", "src/misc/placed.ts", "src/core/price.ts", "tests/price.test.ts", "nowhere.ts", "qa/check.ts"];
    const of = sameRead("areasOf", (file) => [...areasOfNative(file, paths)]);
    expect(of.find(([p]) => p === "src/misc/placed.ts")?.[1]).toEqual(["misc"]);
    const main = sameRead("mainAreasOfPaths", (file) => mainAreasOfPathsNative(file, ["src", "tests", "qa/check.ts", "src/co"]));
    expect(main).toContain("core");
    const symbols = [
      { path: "src/misc/placed.ts", qualifiedName: "placedFn" },
      { path: "src/misc/placed.ts", qualifiedName: "other" },
      { path: "src/core/price.ts", qualifiedName: "Pricer.price" },
      { path: "qa/check.ts", qualifiedName: "check" },
      { path: "nowhere.ts", qualifiedName: "x" },
    ];
    const held = sameRead("areasOfSymbols", (file) => areasOfSymbolsNative(file, BASE_LAYER, symbols));
    expect(held[0]).toEqual(["misc"]);
    expect(sameRead("lanesOfSymbols", (file) => lanesOfSymbolsNative(file, BASE_LAYER, symbols))).toContain("test");
    for (const p of ["src/a.ts", "a/__tests__/b.ts", "x_test.go", "conftest.py", "spec"]) frozen.expect(`laneOf ${p}`, laneOfNative(p));
    const flags = sameRead("areaFlags", (file) => areaFlagsNative(file, BASE_LAYER));
    expect(flags.unplaced).toBeGreaterThan(0);
  });
});

type DatabaseInput = Parameters<typeof upsertDatabaseNative>[2];
const database = (input: DatabaseInput) =>
  sameWrite(`upsertDatabase ${JSON.stringify(input)}`, (file) => onHandle(file, (db) => upsertDatabase(db, PLANNER, input)));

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
    const all = sameStableRead("listDatabases", listDatabasesNative);
    expect(all.map((d) => d.name)).toEqual(["audit", "shop"]);
    sameStableRead("getDatabase by the id of audit", (file) => getDatabaseNative(file, listDatabasesNative(file)[0]!.id));
    sameStableRead("getDatabase shop", (file) => getDatabaseNative(file, "shop"));
    expect(sameRead("getDatabase none", (file) => getDatabaseNative(file, "none"))).toBeNull();
    const removed = (name: string) => sameWrite(`removeDatabase ${name}`, (file) => onHandle(file, (db) => removeDatabase(db, name)));
    expect(reason(removed("none"))).toBe("no database none in the code graph");
    expect(removed(" shop ")).toEqual({ removed: "shop" });
  });
});

type ConceptInput = Parameters<typeof upsertConceptNative>[2];
const concept = (input: ConceptInput) =>
  sameWrite(`upsertConcept ${JSON.stringify(input)}`, (file) => onHandle(file, (db) => upsertConcept(db, PLANNER, input, { repoDir: project, commit })));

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

describe("removeConcept", () => {
  const removed = (name: string) => onHandle(rs, (db) => removeConcept(db, name));
  /** How many concepts and anchors the copy holds under `name`. */
  const rowsNamed = (name: string) =>
    withGraphFile(rs, (db) => db.query("SELECT count(DISTINCT c.id) AS concepts, count(a.path) AS anchors FROM concepts c LEFT JOIN concept_anchors a ON a.concept_id = c.id WHERE c.name = ?").get(name));

  test("removes a concept by name or id with its anchors, and refuses a name the graph does not hold", () => {
    const write = (name: string) => onHandle(rs, (db) => upsertConcept(db, PLANNER, { name, kind: "rule", body: "x", anchors: [{ path: "src/core/tax.ts", qualifiedName: "tax" }] }, { repoDir: project, commit }));
    write("kept");
    const id = write("by-id").concept!.id;
    write("by-name");
    expect(removed("none")).toEqual({ reason: "no concept none in the code graph" });
    expect(removed("by-name")).toEqual({ removed: "by-name" });
    expect(removed(id)).toEqual({ removed: "by-id" });
    for (const name of ["by-name", "by-id"]) expect(rowsNamed(name)).toEqual({ concepts: 0, anchors: 0 });
    expect(rowsNamed("kept")).toEqual({ concepts: 1, anchors: 1 });
    expect(withGraphFile(rs, (db) => db.query("SELECT count(*) AS n FROM concept_anchors WHERE concept_id NOT IN (SELECT id FROM concepts)").get())).toEqual({ n: 0 });
    removed("kept");
  });
});

describe("parseAnchorNative and proseLinesNative", () => {
  test("answer as parseAnchor and proseLines do", () => {
    for (const text of [" ./src/a.ts # A.b ", "docs/x.md", "a#b#c", "", "#x"]) frozen.expect(`parseAnchor ${JSON.stringify(text)}`, parseAnchorNative(text));
    const markdown = "# A\r\n```ts\ncode\n````\nstill code\n```\n## B\n~~~\nx\n~~~\ntail";
    const prose = frozen.expect("proseLines", proseLinesNative(markdown));
    // A longer fence closes a shorter one of its kind, and the next fence runs to the end.
    expect(prose.map((l) => l.text)).toEqual(["# A", "still code"]);
  });
});

describe("the writes inside the caller's transaction", () => {
  /** Runs `write` while the caller holds BEGIN IMMEDIATE on the handle openGraphDb answers, then ends the transaction with `end`. */
  function inCallerTransaction<T>(end: "COMMIT" | "ROLLBACK", write: (db: Database) => T): T {
    const db = openGraphDb(project);
    try {
      db.exec("BEGIN IMMEDIATE");
      const started = performance.now();
      let answer: T;
      try {
        answer = write(db);
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      expect(performance.now() - started).toBeLessThan(1000);
      expect(answer as object).not.toHaveProperty("reason");
      db.exec(end);
      return answer;
    } finally {
      db.close();
    }
  }

  /** How many rows `sql` counts on another connection: what the caller's transaction left committed. */
  function committed(sql: string, ...params: string[]): number {
    const db = openGraphFile(graphDbPath(project), { readOnly: true });
    try {
      return (db.query(sql).get(...params) as { n: number }).n;
    } finally {
      db.close();
    }
  }

  const areaNamed = (name: string) => committed("SELECT count(*) AS n FROM areas WHERE name = ?", name);
  const databaseNamed = (name: string) => committed("SELECT count(*) AS n FROM databases WHERE name = ?", name);
  const conceptNamed = (name: string) => committed("SELECT count(*) AS n FROM concepts WHERE name = ?", name);
  const placementsOf = (name: string) => committed("SELECT count(*) AS n FROM area_placements p JOIN areas a ON a.id = p.area_id WHERE a.name = ?", name);
  const anchorsOfConcept = (name: string) => committed("SELECT count(*) AS n FROM concept_anchors a JOIN concepts c ON c.id = a.concept_id WHERE c.name = ?", name);

  test("upsertArea and removeArea commit and roll back with the caller", () => {
    const input = { name: "tx-login", purpose: "Sign-in.", include: ["src/login/**"], exclude: [], symbols: [{ path: "src/misc/placed.ts", qualifiedName: "placedFn" }] };
    inCallerTransaction("ROLLBACK", (db) => upsertArea(db, PLANNER, input, commit));
    expect(areaNamed("tx-login")).toBe(0);
    const written = inCallerTransaction("COMMIT", (db) => upsertArea(db, PLANNER, input, commit));
    expect("area" in written && written.area.files).toBe(1);
    expect(areaNamed("tx-login")).toBe(1);
    expect(placementsOf("tx-login")).toBe(1);
    inCallerTransaction("ROLLBACK", (db) => removeArea(db, "tx-login"));
    expect(areaNamed("tx-login")).toBe(1);
    expect(inCallerTransaction("COMMIT", (db) => removeArea(db, "tx-login"))).toEqual({ removed: "tx-login" });
    expect(areaNamed("tx-login")).toBe(0);
    expect(placementsOf("tx-login")).toBe(0);
  });

  test("a write reads what the caller's transaction wrote and has not committed", () => {
    const input = { name: "tx-unsaid", purpose: "x", include: ["src/login/**"], exclude: [] };
    const removed = inCallerTransaction("COMMIT", (db) => {
      upsertArea(db, PLANNER, input, commit);
      const nested = upsertArea(db, PLANNER, { name: "tx-nested", purpose: "y", include: ["src/login/**"], exclude: [], parent: "tx-unsaid" }, commit);
      expect("area" in nested && nested.area.parent).toBe("tx-unsaid");
      removeArea(db, "tx-nested");
      return removeArea(db, "tx-unsaid");
    });
    expect(removed).toEqual({ removed: "tx-unsaid" });
    expect(areaNamed("tx-unsaid") + areaNamed("tx-nested")).toBe(0);
  });

  test("writing the tests area rolls its lanes back with the caller", () => {
    const lane = () => committed("SELECT count(*) AS n FROM files WHERE layer = ? AND path = 'src/misc/loose.ts' AND lane = 'test'", BASE_LAYER);
    expect(lane()).toBe(0);
    inCallerTransaction("ROLLBACK", (db) => upsertArea(db, HUMAN, { name: TESTS_AREA, purpose: "Tests.", include: ["src/misc/loose.ts"], exclude: [] }, commit));
    expect(lane()).toBe(0);
  });

  test("upsertDatabase and removeDatabase commit and roll back with the caller", () => {
    const input = { name: "tx-shop", purpose: "The shop.", include: ["db/shop.sql"] };
    inCallerTransaction("ROLLBACK", (db) => upsertDatabase(db, PLANNER, input));
    expect(databaseNamed("tx-shop")).toBe(0);
    inCallerTransaction("COMMIT", (db) => upsertDatabase(db, PLANNER, input));
    expect(databaseNamed("tx-shop")).toBe(1);
    inCallerTransaction("ROLLBACK", (db) => removeDatabase(db, "tx-shop"));
    expect(databaseNamed("tx-shop")).toBe(1);
    expect(inCallerTransaction("COMMIT", (db) => removeDatabase(db, "tx-shop"))).toEqual({ removed: "tx-shop" });
    expect(databaseNamed("tx-shop")).toBe(0);
  });

  test("upsertConcept commits and rolls back with the caller", () => {
    const input = { name: "tx-signin", kind: "flow" as const, body: "Users sign in.", anchors: [{ path: "src/login/login.ts", qualifiedName: "login" }] };
    inCallerTransaction("ROLLBACK", (db) => upsertConcept(db, PLANNER, input, { repoDir: project, commit }));
    expect(conceptNamed("tx-signin")).toBe(0);
    const written = inCallerTransaction("COMMIT", (db) => upsertConcept(db, PLANNER, input, { repoDir: project, commit }));
    expect(written.concept?.name).toBe("tx-signin");
    expect(conceptNamed("tx-signin")).toBe(1);
    expect(anchorsOfConcept("tx-signin")).toBe(1);
  });
});

describe("a warm read cache and writes committed elsewhere", () => {
  const SRC_INDEX = path.join(import.meta.dir, "..", "..", "..", "src", "index.ts");

  /** The names the package's lookups answer now, through the addon's read cache, on a handle opened as tmb's dashboard opens one per request. */
  function seen(): { areas: string[]; concepts: string[]; databases: string[] } {
    const db = openGraphDb(project);
    try {
      return {
        areas: listAreas(db).map((a) => a.name),
        concepts: listConcepts(db).map((c) => c.name),
        databases: listDatabases(db).map((d) => d.name),
      };
    } finally {
      db.close();
    }
  }

  /** Names `suffix`'s area, concept and database inside BEGIN IMMEDIATE on a connection of this process, then ends it with `end`; no checkpoint. */
  function writeHere(suffix: string, end: "COMMIT" | "ROLLBACK"): void {
    const db = openGraphDb(project);
    try {
      db.exec("PRAGMA wal_autocheckpoint = 0");
      db.exec("BEGIN IMMEDIATE");
      upsertDatabase(db, PLANNER, { name: `db-${suffix}`, purpose: "x", include: ["db/shop.sql"] });
      upsertArea(db, PLANNER, { name: `area-${suffix}`, purpose: "x", include: ["src/login/**"], exclude: [] }, commit);
      upsertConcept(db, PLANNER, { name: `concept-${suffix}`, kind: "flow", body: "x", anchors: [] }, { repoDir: project, commit });
      db.exec(end);
    } finally {
      db.close();
    }
  }

  const named = (suffix: string) => ({ area: `area-${suffix}`, concept: `concept-${suffix}`, database: `db-${suffix}` });
  function expectSeen(suffix: string, visible: boolean): void {
    const now = seen();
    const n = named(suffix);
    expect(now.areas.includes(n.area)).toBe(visible);
    expect(now.concepts.includes(n.concept)).toBe(visible);
    expect(now.databases.includes(n.database)).toBe(visible);
  }

  test("a write committed on another connection shows in the next lookups", () => {
    seen();
    expectSeen("here", false);
    writeHere("here", "COMMIT");
    expectSeen("here", true);
  });

  test("a write committed by another process shows in the next lookups of a long-running reader", async () => {
    // Both sides in processes of their own, on a copy of the graph this process never opens, as tmb
    // runs them: a reader that opens the graph per request, as its dashboard does, with the addon's
    // read cache warm across requests, and writers that each open the graph, write and close it.
    // Bun's SQLite closing its handle drops the addon's locks on the graph, so a writer's connection
    // closes as the last one open and deletes graph.db-wal and graph.db-shm; the next makes them
    // anew, while graph.db keeps its inode and modification time.
    const copy = path.join(scratch, "elsewhere");
    cpSync(project, copy, { recursive: true });
    const file = graphDbPath(copy);
    for (const side of ["-wal", "-shm"]) rmSync(file + side, { force: true });
    const reader = path.join(scratch, "read-elsewhere.ts");
    writeFileSync(
      reader,
      lines(
        `import { listAreas, listConcepts, listDatabases, openGraphDb } from ${JSON.stringify(SRC_INDEX)};`,
        "const [project] = process.argv.slice(2);",
        "function seen() {",
        "  const db = openGraphDb(project);",
        "  try {",
        "    return { areas: listAreas(db).map((a) => a.name), concepts: listConcepts(db).map((c) => c.name), databases: listDatabases(db).map((d) => d.name) };",
        "  } finally {",
        "    db.close();",
        "  }",
        "}",
        "console.log(JSON.stringify(seen()));",
        "for await (const line of console) {",
        '  if (line === "end") break;',
        "  console.log(JSON.stringify(seen()));",
        "}",
      ),
    );
    const writer = path.join(scratch, "write-elsewhere.ts");
    writeFileSync(
      writer,
      lines(
        `import { graphDbPath, openGraphDb, openGraphFileReadOnly, upsertArea, upsertConcept, upsertDatabase } from ${JSON.stringify(SRC_INDEX)};`,
        "const [project, commit] = process.argv.slice(2);",
        'const actor = { kind: "agent", role: "planner", host: "host-b" } as const;',
        "const db = openGraphDb(project);",
        "// A second connection held open, so the writes stay in the WAL, never checkpointed into graph.db.",
        "const holder = openGraphFileReadOnly(graphDbPath(project));",
        'holder.query("SELECT count(*) FROM areas").get();',
        'db.exec("BEGIN IMMEDIATE");',
        'upsertDatabase(db, actor, { name: "db-there", purpose: "x", include: ["db/audit.sql"] });',
        'upsertArea(db, actor, { name: "area-there", purpose: "x", include: ["src/billing/**"], exclude: [] }, commit);',
        'upsertConcept(db, actor, { name: "concept-there", kind: "flow", body: "x", anchors: [] }, { repoDir: project, commit });',
        'db.exec("COMMIT");',
        "db.close();",
        'console.log("written");',
        "for await (const _ of console) break;",
        "holder.close();",
      ),
    );
    const child = Bun.spawn(["bun", reader, copy], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const answers = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    /** The reader's next answer. */
    const nextAnswer = async (): Promise<{ areas: string[]; concepts: string[]; databases: string[] }> => {
      while (!pending.includes("\n")) {
        const { value, done } = await answers.read();
        if (done) throw new Error(`the reader ended: ${await new Response(child.stderr).text()}`);
        pending += value;
      }
      const at = pending.indexOf("\n");
      const line = pending.slice(0, at);
      pending = pending.slice(at + 1);
      return JSON.parse(line);
    };
    const ask = () => {
      child.stdin.write("\n");
      child.stdin.flush();
      return nextAnswer();
    };
    try {
      const warm = await nextAnswer();
      expect(warm.databases).not.toContain("db-there");
      expect((await ask()).areas).not.toContain("area-there");
      const before = statSync(file);
      const writing = Bun.spawn(["bun", writer, copy, commit], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      try {
        const { value } = await writing.stdout.pipeThrough(new TextDecoderStream()).getReader().read();
        expect(value).toBe("written\n");
        const after = statSync(file);
        expect([after.ino, after.mtimeMs, after.size]).toEqual([before.ino, before.mtimeMs, before.size]);
        const now = await ask();
        expect(now.databases).toContain("db-there");
        expect(now.areas).toContain("area-there");
        expect(now.concepts).toContain("concept-there");
      } finally {
        writing.stdin.write("\n");
        writing.stdin.end();
        await writing.exited;
      }
      expect(await new Response(writing.stderr).text()).toBe("");
      expect(writing.exitCode).toBe(0);
    } finally {
      child.stdin.write("end\n");
      child.stdin.end();
      await child.exited;
    }
    expect(child.exitCode).toBe(0);
  });

  test("a rolled-back write stays invisible", () => {
    seen();
    writeHere("undone", "ROLLBACK");
    expectSeen("undone", false);
  });
});
