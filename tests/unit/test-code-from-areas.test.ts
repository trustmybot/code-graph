// The built-in "tests" area says which files the code graph calls test code: a
// file's lane is the area's file rule (the test rule plus its patterns, never its placements), and a
// function or a class is test code when "tests" is among its own areas, placed itself, through the
// placed symbol around it, or by its file. Cards and find say so for symbols as well as for files.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, deadCode, EXTRACTOR_VERSION, find, lookupSymbol, scope, type SymbolCard, testFilesOf } from "../../src/index.ts";
import { BASE_LAYER, GRAPH_SCHEMA_VERSION, lanesOfSymbols, openGraphDb, taskLayer, testsFor, TESTS_AREA, upsertArea } from "../../src/index.ts";
import { getAreaNative } from "../../src/native/index.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";
import { commitFiles } from "../lib/project.ts";
import { runCli } from "./rust-cli.ts";

/** An area by id or name, with its placements: the Rust core's getArea (getArea of the deleted src/knowledge/areas.ts). */
const getArea = (db: Database, idOrName: string) => getAreaNative(db.filename, idOrName);

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "claude-code" } as Actor;

const MONEY = [
  "export function round(n: number) { return n; }",
  "export function total() { return round(1); }",
  "export function testRound() { return round(2); }",
  "export function onlyTested() { return 3; }",
  "export function testOnly() { return onlyTested(); }",
  "export function runAll() { return testOnly(); }",
  "export class MoneyTests {",
  "  checkTotal() { return total(); }",
  "}",
  "",
].join("\n");

const CPP_TEST_BODY = "TEST(DBTest, Empty) {\n  int x = Open();\n}\n";

const FIXTURE: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/billing.ts": "export function charge() { return 1; }\n",
  // The test rule misses this one; an include pattern on "tests" adds it.
  "src/checks/smoke.ts": 'import { charge } from "../billing";\nexport function smoke() { return charge(); }\n',
  // The test rule holds this one; an exclude pattern on "tests" takes it out.
  "tests/legacy/old.ts": 'import { charge } from "../../src/billing";\nexport function old() { return charge(); }\n',
  "src/money.ts": MONEY,
  // Calls the test function placed in src/money.ts: never a test of what that function calls.
  "src/money.test.ts": 'import { testOnly } from "./money";\ntestOnly();\n',
  "db/db.cc": `int Open() { return 1; }\n\n${CPP_TEST_BODY}`,
  "db/db_check.cc": `int Open();\n\n${CPP_TEST_BODY}`,
  "test/db_test.cc": `int Open();\n\n${CPP_TEST_BODY}`,
  "README.md": "# shop\n",
};

let project: string;
let store: Store;

beforeEach(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-test-code-")));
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
  await indexProject(project, store, { rebuild: false });
});

afterEach(() => {
  store.close();
  rmSync(project, { recursive: true, force: true });
});

/** Runs `body` on the graph of the base branch, at its commit. */
async function onGraph<T>(body: (db: Database, commit: string) => T | Promise<T>): Promise<T> {
  const view = await openView(project, store);
  try {
    return await body(view.db, view.freshness.commit);
  } finally {
    view.db.close();
  }
}

type AreaInput = Parameters<typeof upsertArea>[2];

function writeTests(db: Database, commit: string, input: Partial<AreaInput>): void {
  const result = upsertArea(db, PLANNER, { name: TESTS_AREA, purpose: "the tests", include: [], exclude: [], ...input }, commit);
  if ("reason" in result) throw new Error(result.reason);
}

const lanesOf = (db: Database, layer: string) =>
  Object.fromEntries((db.query("SELECT path, lane FROM files WHERE layer = ? ORDER BY path").all(layer) as { path: string; lane: string }[]).map((r) => [r.path, r.lane]));

const fileHit = (db: Database, file: string) => find(db, BASE_LAYER, file).find((hit) => hit.kind === "file" && hit.path === file);
const symbolHit = (db: Database, name: string, file: string) => find(db, BASE_LAYER, name).find((hit) => hit.kind === "symbol" && hit.path === file && hit.qualifiedName === name);
const card = (db: Database, name: string, file?: string): SymbolCard => {
  const cards = lookupSymbol(db, BASE_LAYER, name, file).cards;
  expect(cards.length).toBe(1);
  return cards[0]!;
};

describe("a file's lane is the tests area's file rule", () => {
  test("an include pattern makes a file test code, and an exclude pattern production code, in find, scope and a symbol's tests, without a rebuild", async () => {
    await onGraph((db, sha) => {
      // Before: the test rule alone.
      expect(fileHit(db, "src/checks/smoke.ts")).toMatchObject({ codeType: "product" });
      expect(fileHit(db, "tests/legacy/old.ts")).toMatchObject({ codeType: "test" });
      expect(card(db, "charge").tests).toEqual(["tests/legacy/old.ts"]);

      writeTests(db, sha, { include: ["src/checks"], exclude: ["tests/legacy"] });

      expect(fileHit(db, "src/checks/smoke.ts")).toMatchObject({ codeType: "test" });
      expect(fileHit(db, "tests/legacy/old.ts")).toMatchObject({ codeType: "product" });
      expect(card(db, "src/checks/smoke.ts").codeType).toBe("test");
      expect(card(db, "tests/legacy/old.ts").codeType).toBe("product");
      expect(card(db, "charge").tests).toEqual(["src/checks/smoke.ts"]);
      expect(symbolHit(db, "smoke", "src/checks/smoke.ts")).toMatchObject({ codeType: "test" });
      expect(symbolHit(db, "old", "tests/legacy/old.ts")).toMatchObject({ codeType: "product" });
      const scoped = scope(db, BASE_LAYER, { objective: "", anchors: ["charge"] });
      expect(scoped.tests.map((f) => f.path)).toEqual(["src/checks/smoke.ts"]);
      expect(scoped.files.map((f) => f.path)).toContain("tests/legacy/old.ts");
      expect(scoped.draft.tests).toEqual(["src/checks/smoke.ts"]);
    });
  });

  test("the one function answers a path's lane by the area, for paths the graph does not hold too", async () => {
    await onGraph((db, sha) => {
      expect([...testFilesOf(db, ["src/checks/smoke.ts", "tests/legacy/old.ts", "src/new.test.ts", "src/new.ts"])]).toEqual(["tests/legacy/old.ts", "src/new.test.ts"]);
      writeTests(db, sha, { include: ["src/checks"], exclude: ["tests/legacy"] });
      expect([...testFilesOf(db, ["src/checks/smoke.ts", "tests/legacy/old.ts", "src/new.test.ts", "src/new.ts"])]).toEqual(["src/checks/smoke.ts", "src/new.test.ts"]);
      expect(testFilesOf(db, []).size).toBe(0);
    });
  });

  test("writing the tests area rewrites the lane of every layer, and a file holding only a placed test function stays production", async () => {
    await onGraph(async (db, sha) => {
      const other = taskLayer("x");
      await buildLayer(db, project, sha, other);
      writeTests(db, sha, { include: ["src/checks"], symbols: [{ path: "src/money.ts", qualifiedName: "testRound" }] });
      for (const layer of [BASE_LAYER, other]) {
        expect(lanesOf(db, layer)).toMatchObject({ "src/checks/smoke.ts": "test", "src/money.ts": "product", "src/billing.ts": "product", "tests/legacy/old.ts": "test" });
      }
    });
  });
});

describe("a function or a class is test code when tests is among its areas", () => {
  test("a function placed in tests inside a production file, and a member of a placed class, answer test; the file and its other functions answer product", async () => {
    await onGraph((db, sha) => {
      writeTests(db, sha, {
        symbols: [
          { path: "src/money.ts", qualifiedName: "testRound" },
          { path: "src/money.ts", qualifiedName: "MoneyTests" },
        ],
      });
      expect(card(db, "testRound").codeType).toBe("test");
      expect(symbolHit(db, "testRound", "src/money.ts")).toMatchObject({ codeType: "test" });
      expect(card(db, "MoneyTests").codeType).toBe("test");
      expect(card(db, "MoneyTests.checkTotal").codeType).toBe("test");
      expect(symbolHit(db, "MoneyTests.checkTotal", "src/money.ts")).toMatchObject({ codeType: "test" });
      expect(card(db, "round").codeType).toBe("product");
      expect(symbolHit(db, "round", "src/money.ts")).toMatchObject({ codeType: "product" });
      expect(card(db, "src/money.ts").codeType).toBe("product");
      expect(fileHit(db, "src/money.ts")).toMatchObject({ codeType: "product" });
      // A function of a test file is test code by its file.
      expect(lanesOfSymbols(db, BASE_LAYER, [{ path: "tests/legacy/old.ts", qualifiedName: "old" }, { path: "src/money.ts", qualifiedName: "total" }])).toEqual(["test", "product"]);
      // The test function is a test of what it calls, by name, and the card's tests reach as deep as
      // testsFor: checkTotal calls total, which calls round.
      expect(card(db, "round").tests).toEqual(["src/money.ts#testRound", "src/money.ts#MoneyTests.checkTotal"]);
      expect(card(db, "total").tests).toEqual(["src/money.ts#MoneyTests.checkTotal"]);
    });
  });

  test("a function of a test file placed by name in another area stays test code, on its card, in tests-for, the dead-code list and diff", async () => {
    const OLD = "tests/legacy/old.ts";
    const first = await onGraph((db, sha) => {
      const written = upsertArea(db, PLANNER, { name: "billing", purpose: "the bills", include: [], exclude: [], symbols: [{ path: OLD, qualifiedName: "old" }] }, sha);
      expect(written).toHaveProperty("area");
      expect(card(db, "old").areas).toContain("billing");
      expect(card(db, "old").codeType).toBe("test");
      expect(symbolHit(db, "old", OLD)).toMatchObject({ codeType: "test" });
      expect(card(db, "charge").tests).toEqual([OLD]);
      expect(testsFor(db, BASE_LAYER, ["src/billing.ts#charge"]).tests.map((t) => t.test)).toEqual([OLD]);
      // Nothing calls it, and it is no unused production code.
      expect(deadCode(db, BASE_LAYER, { category: "unused" }).rows.map((row) => row.qualifiedName)).not.toContain("old");
      return sha;
    });
    commitFiles(project, { "src/billing.ts": "export function charge() { return 2; }\n" }, "second");
    const out: string[] = [];
    expect(await runCli(["diff", "--strategy", "name-based", "--json", first, "HEAD"], { out: (t) => out.push(t), err: () => {}, cwd: project })).toBe(0);
    type Callers = { items: { qualifiedName: string }[] };
    const { changed } = JSON.parse(out.join("\n")) as { changed: { items: { callers: Callers; testCallers: Callers; tests: { items: string[] } }[] } };
    const [charge] = changed.items;
    expect(changed.items.length).toBe(1);
    expect(charge!.callers.items.map((caller) => caller.qualifiedName)).toEqual(["smoke"]);
    expect(charge!.testCallers.items.map((caller) => caller.qualifiedName)).toEqual(["old"]);
    expect(charge!.tests.items).toEqual([OLD]);
  });

  test("a production function called only by a placed test function lists it as path#QualifiedName, and that function's callers are not followed", async () => {
    await onGraph((db, sha) => {
      // Before the placement, testOnly is production code, so the test file calling it reaches onlyTested.
      expect(card(db, "onlyTested").tests).toEqual(["src/money.test.ts"]);
      writeTests(db, sha, { symbols: [{ path: "src/money.ts", qualifiedName: "testOnly" }] });
      const onlyTested = card(db, "onlyTested");
      expect(onlyTested.callers.map((c) => c.qualifiedName)).toEqual(["testOnly"]);
      expect(onlyTested.tests).toEqual(["src/money.ts#testOnly"]);
      // The test file still tests testOnly itself, by path.
      expect(card(db, "testOnly").tests).toEqual(["src/money.test.ts"]);
    });
  });

  test("a C or C++ macro-made test body is test code when its file is in tests by rule or pattern, and when it alone is placed in a production file", async () => {
    await onGraph((db, sha) => {
      const bodies = (db.query("SELECT path, qualified_name FROM symbols WHERE layer = ? AND kind = 'function' AND start_line = 3 AND path LIKE '%.cc' ORDER BY path").all(BASE_LAYER) as {
        path: string;
        qualified_name: string;
      }[]).map((r) => ({ path: r.path, qualifiedName: r.qualified_name }));
      expect(bodies.map((b) => b.path)).toEqual(["db/db.cc", "db/db_check.cc", "test/db_test.cc"]);
      const [inProduction, byPattern, byRule] = bodies as [(typeof bodies)[number], (typeof bodies)[number], (typeof bodies)[number]];
      expect(lanesOfSymbols(db, BASE_LAYER, bodies)).toEqual(["product", "product", "test"]);

      writeTests(db, sha, { include: ["db/*_check.cc"], symbols: [inProduction] });

      expect(lanesOfSymbols(db, BASE_LAYER, [inProduction, byPattern, byRule])).toEqual(["test", "test", "test"]);
      expect(card(db, inProduction.qualifiedName, "db/db.cc").codeType).toBe("test");
      expect(card(db, "Open", "db/db.cc").codeType).toBe("product");
      expect(card(db, "db/db.cc").codeType).toBe("product");
      expect(card(db, "Open", "db/db.cc").tests).toEqual([`db/db.cc#${inProduction.qualifiedName}`]);
    });
  });
});

describe("the tests area across a rebuild and an upgrade", () => {
  test("placements on the built-in tests area are accepted and kept across a rebuild; a layer built after the patterns stores the area's lane", async () => {
    await onGraph((db, sha) => {
      writeTests(db, sha, { include: ["src/checks"], exclude: ["tests/legacy"], symbols: [{ path: "src/money.ts", qualifiedName: "testRound" }] });
      expect(getArea(db, TESTS_AREA)).toMatchObject({ builtin: true, symbols: [{ path: "src/money.ts", qualifiedName: "testRound", present: true }] });
    });
    await indexProject(project, store, { rebuild: true });
    await onGraph(async (db, sha) => {
      expect(getArea(db, TESTS_AREA)).toMatchObject({ builtin: true, status: "ok", include: ["src/checks"], exclude: ["tests/legacy"], symbols: [{ path: "src/money.ts", qualifiedName: "testRound", present: true }] });
      expect(card(db, "testRound").codeType).toBe("test");
      const later = taskLayer("later");
      await buildLayer(db, project, sha, later);
      for (const layer of [BASE_LAYER, later]) {
        const lanes = lanesOf(db, layer);
        const tests = testFilesOf(db, Object.keys(lanes));
        for (const [file, lane] of Object.entries(lanes)) expect([file, lane]).toEqual([file, tests.has(file) ? "test" : "product"]);
        expect(lanes).toMatchObject({ "src/checks/smoke.ts": "test", "tests/legacy/old.ts": "product", "src/money.ts": "product" });
      }
    });
  });

  test("an older graph whose tests area has patterns has its layers rebuilt, so no stale lane is read", async () => {
    const reopen = (withPatterns: boolean): number => {
      const db = openGraphDb(project);
      try {
        db.run("UPDATE areas SET include = ? WHERE builtin = 1", [withPatterns ? '["src/checks"]' : "[]"]);
        db.run("UPDATE layers SET extractor = ?", [EXTRACTOR_VERSION]);
        // Schema 22, the last before the step that reads the tests area's patterns.
        db.run("PRAGMA user_version = 22");
      } finally {
        db.close();
      }
      const upgraded = openGraphDb(project);
      try {
        expect(upgraded.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION });
        return (upgraded.query("SELECT extractor FROM layers WHERE layer = ?").get(BASE_LAYER) as { extractor: number }).extractor;
      } finally {
        upgraded.close();
      }
    };
    // Without patterns, schema 23's step keeps the layers, but schema 26's marks every layer as built by an
    // older extractor (it adds the layers' column actionable_note), so a graph of schema 22 is rebuilt either way.
    expect(reopen(false)).toBe(0);
    expect(reopen(true)).toBe(0);
    await onGraph((db) => expect(lanesOf(db, BASE_LAYER)).toMatchObject({ "src/checks/smoke.ts": "test" }));
  });
});
