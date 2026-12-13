// listAreas, unplacedFiles, listConcepts and getConcept from the Rust addon (docs/RUST_MIGRATION.md,
// "Step 1: the read side"): each answers exactly what its twin in the deleted src/knowledge answered on
// the same graph.db and layer, frozen in tests/fixtures/expected/unit/native/knowledge.json
// (tests/lib/frozen.ts, ids, commits and times named by stable-answer.ts). The graph is built and its
// areas and concepts written through the package's exports, then a second commit and rebuild marks
// some broken or for review. Each test also asserts the case it claims is in the answer, so no
// parity passes on an empty list. Runs against real git repositories.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Area, BASE_LAYER, type Concept, openGraphDb, TESTS_AREA, upsertArea, upsertConcept } from "../../../src/index.ts";
import { getConceptNative, listAreasNative, listConceptsNative, unplacedFilesNative } from "../../../src/native/index.ts";
import { git } from "../../lib/git.ts";
import { graphDbPath, indexProject, openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";
import { ensureNativeAddon } from "./parity.ts";
import { stableFrozen } from "./stable-answer.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

const HUMAN: Actor = { kind: "human" };
const same = stableFrozen(import.meta.path);
const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const lines = (...l: string[]) => [...l, ""].join("\n");
/** Files no area holds, more than the smaller limits list. */
const LOOSE = 6;

const FIRST: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "README.md": "# Fixture\n\n## Prices\n\nHow prices are made.\n",
  "src/core/price.ts": lines("export function round(n: number): number { return n; }", "export function price(n: number): number { return round(n); }"),
  "src/core/tax.ts": "export function tax(n: number): number { return n; }\n",
  "src/billing/invoice.ts": "export function invoice(): number { return 1; }\n",
  "src/login/login.ts": "export function login(): void {}\n",
  "src/login/session.ts": "export function session(): void {}\n",
  // A file in no area by pattern, held by a placement of one of its functions.
  "src/misc/placed.ts": lines("export function placedFn(): number { return 1; }", "export function other(): number { return 2; }"),
  ...Object.fromEntries(Array.from({ length: LOOSE }, (_, i) => [`src/misc/loose${i}.ts`, `export const loose${i} = ${i};\n`])),
  "tests/price.test.ts": lines('import { price } from "../src/core/price";', "price(3);"),
};

let project: string;
let store: Store;
let dbFile: string;

function writeFiles(files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(project, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
}

function written<T>(result: T | { reason: string }): T {
  if (typeof result === "object" && result !== null && "reason" in result) throw new Error(result.reason);
  return result as T;
}

beforeAll(async () => {
  ensureNativeAddon();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-knowledge-")));
  git(project, "init", "-q", "-b", "main");
  writeFiles(FIRST);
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
  const commit = git(project, "rev-parse", "HEAD");
  const db = openGraphDb(project);
  try {
    written(upsertArea(db, HUMAN, { name: "core", purpose: "Prices.", include: ["src/core/**"], exclude: [], placements: [{ path: "src/misc/placed.ts", qualifiedName: "placedFn" }] }, commit));
    written(upsertArea(db, HUMAN, { name: "core-tax", purpose: "Tax.", include: ["src/core/tax.ts"], exclude: [], parent: "core" }, commit));
    written(upsertArea(db, HUMAN, { name: "billing", purpose: "Invoices.", include: ["src/billing/**"], exclude: [], placements: [{ path: "src/billing/invoice.ts", qualifiedName: "invoice" }] }, commit));
    written(upsertArea(db, HUMAN, { name: "login", purpose: "Sign-in.", include: ["src/login"], exclude: [] }, commit));
    const concepts = [
      upsertConcept(db, PLANNER, { name: "pricing", kind: "rule", body: "Prices are Rounded before tax.", anchors: [{ path: "src/core/price.ts", qualifiedName: "price" }], designPage: "README.md#prices" }, { repoDir: project, commit }),
      upsertConcept(db, PLANNER, { name: "taxing", kind: "rule", body: "Tax is added to the price.", anchors: [{ path: "src/core/price.ts", qualifiedName: "" }, { path: "src/core/tax.ts", qualifiedName: "tax" }] }, { repoDir: project, commit }),
      upsertConcept(db, PLANNER, { name: "invoicing", kind: "flow", body: "An invoice is made from the price.", anchors: [{ path: "src/billing/invoice.ts", qualifiedName: "" }] }, { repoDir: project, commit }),
    ];
    for (const concept of concepts) if (concept.concept === null) throw new Error(`concept not written: ${concept.missing.join(", ")}`);
  } finally {
    db.close();
  }
  // Billing's files go, login grows past a quarter, and tax is renamed: a rebuild marks them.
  rmSync(path.join(project, "src/billing"), { recursive: true });
  writeFiles({
    "src/core/tax.ts": "export function taxOf(n: number): number { return n; }\n",
    "src/login/reset.ts": "export function reset(): void {}\n",
    "src/login/mfa.ts": "export function mfa(): void {}\n",
  });
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "drop billing, grow login, rename tax");
  await indexProject(project, store, { rebuild: true });
}, 600_000);

/** The TypeScript twin's answer to `run` on the graph, read-only, while freezing. */

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

describe("listAreasNative", () => {
  test("lists every area as listAreas does: nested, built in, broken, for review, with placements", () => {
    const areas = same("listAreas", listAreasNative(dbFile));
    const named = (name: string): Area => areas.find((a) => a.name === name)!;
    expect(named(TESTS_AREA)).toMatchObject({ builtin: true, parent: null });
    expect(named("core-tax").parent).toBe("core");
    expect(named("billing")).toMatchObject({ status: "broken", files: 0 });
    expect(named("billing").placements).toEqual([{ path: "src/billing/invoice.ts", qualifiedName: "invoice", present: false }]);
    expect(named("login")).toMatchObject({ status: "review", files: 4, filesWhenWritten: 2 });
    expect(named("core").placements).toEqual([{ path: "src/misc/placed.ts", qualifiedName: "placedFn", present: true }]);
    expect(named("core").statusReason).toBeNull();
  });
});

describe("unplacedFilesNative", () => {
  const unplacedParity = (limit?: number) =>
    same(`unplacedFiles limit ${limit}`, unplacedFilesNative(dbFile, BASE_LAYER, limit));

  test("with no limit, lists the files in no area as unplacedFiles does, a placed file left out", () => {
    const unplaced = unplacedParity();
    expect(unplaced.files).toContain("README.md");
    expect(unplaced.files).toContain("src/misc/loose0.ts");
    expect(unplaced.files).not.toContain("src/misc/placed.ts");
    expect(unplaced.files).not.toContain("tests/price.test.ts");
    expect(unplaced.count).toBe(unplaced.files.length);
  });

  test("the limit caps the list and keeps the count", () => {
    const capped = unplacedParity(2);
    expect(capped.files).toHaveLength(2);
    expect(capped.count).toBeGreaterThan(LOOSE);
    const counted = unplacedParity(0);
    expect(counted.files).toEqual([]);
    expect(counted.count).toBe(capped.count);
    // A negative limit cuts from the end, as slice does.
    expect(unplacedParity(-1).files).toHaveLength(capped.count - 1);
  });
});

describe("listConceptsNative and getConceptNative", () => {
  const listParity = (query?: string): Concept[] =>
    same(`listConcepts ${JSON.stringify(query ?? null)}`, listConceptsNative(dbFile, query));
  /** `idOrName` is named in the case by `label`, as an id changes from run to run. */
  const getParity = (idOrName: string, label = idOrName): Concept | null =>
    same(`getConcept ${label}`, getConceptNative(dbFile, idOrName));

  test("lists every concept, broken ones first, with anchors stale, missing and fine", () => {
    const concepts = listParity();
    expect(concepts.map((c) => c.name)).toEqual(["invoicing", "taxing", "pricing"]);
    const named = (name: string): Concept => concepts.find((c) => c.name === name)!;
    // The file of the anchor is gone.
    expect(named("invoicing")).toMatchObject({ status: "broken", anchors: [{ path: "src/billing/invoice.ts", qualifiedName: "", present: false }] });
    // The file is there, its symbol renamed away.
    expect(named("taxing").status).toBe("broken");
    expect(named("taxing").anchors.map((a) => a.present)).toEqual([true, false]);
    expect(named("pricing")).toMatchObject({ status: "verified", statusReason: null, designPage: "README.md#prices" });
    expect(named("pricing").anchors).toEqual([{ path: "src/core/price.ts", qualifiedName: "price", present: true }]);
  });

  test("a query keeps the concepts holding each of its words, in any case", () => {
    expect(listParity("  ROUNDED\tprices ").map((c) => c.name)).toEqual(["pricing"]);
    expect(listParity("price").map((c) => c.name)).toEqual(["invoicing", "taxing", "pricing"]);
    expect(listParity("price nowhere")).toEqual([]);
  });

  test("reads one concept by name and by id, and null for a missing one", () => {
    const byName = getParity("taxing");
    expect(byName?.name).toBe("taxing");
    const byId = getParity(byName!.id, "by the id of taxing");
    expect(byId?.name).toBe("taxing");
    expect(getParity("no such concept")).toBeNull();
  });
});
