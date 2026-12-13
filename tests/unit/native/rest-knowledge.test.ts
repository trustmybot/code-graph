// The rest of the knowledge exports from the Rust addon (docs/RUST_MIGRATION.md, "Step 4: the rest,
// and the switch"): areaFilter and symbolAreaFilter on nested and overlapping areas, placementText,
// conceptsOn, databaseOfPath, getArea, and the database diagrams (databaseDiagram, databaseOverview,
// diagramMermaid) on a graph with several named databases; and the small helpers
// isUnresolvedCallReason, normalizeSignature and languageNamed. Each native answer must be the one the
// deleted TypeScript gave, down to its JSON text, frozen in
// tests/fixtures/expected/unit/native/rest-knowledge.json (tests/lib/frozen.ts; ids, commits and times
// named by stable-answer.ts); a filter must keep and drop the same paths and symbols, and a refusal must
// be in the same words. The graph is built and its knowledge written through the package's exports.
// Runs against a real git repository.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  areaFilter,
  BASE_LAYER,
  buildLayer,
  databaseDiagram,
  type DatabaseDiagram,
  databaseOverview,
  diagramMermaid,
  graphDbPath,
  LANGUAGES,
  listDatabases,
  type NamedDatabase,
  openGraphDb,
  type Placement,
  symbolAreaFilter,
  UNRESOLVED_CALL_REASONS,
  upsertArea,
  upsertConcept,
  upsertDatabase,
} from "../../../src/index.ts";
import {
  areaFilterNative,
  conceptsOnNative,
  databaseDiagramNative,
  databaseOfPathNative,
  databaseOverviewNative,
  diagramMermaidNative,
  getAreaNative,
  isUnresolvedCallReasonNative,
  languageNamedNative,
  normalizeSignatureNative,
  placementTextNative,
  symbolAreaFilterNative,
} from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { git } from "../../lib/git.ts";
import type { Actor } from "../../lib/workspace.ts";
import { ensureNativeAddon } from "./parity.ts";
import { stableFrozen } from "./stable-answer.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const lines = (...l: string[]) => [...l, ""].join("\n");
const frozen = frozenAnswers(import.meta.path);
const same = stableFrozen(import.meta.path);

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "db/shop/001.sql": lines(
    "CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers (id), warehouse_id INTEGER REFERENCES warehouses (id));",
  ),
  // Added columns, a reshaping alteration, and a table whose names Mermaid cannot hold as written.
  "db/shop/002.sql": lines(
    "ALTER TABLE orders ADD COLUMN note TEXT;",
    "ALTER TABLE customers DROP COLUMN name;",
    'CREATE TABLE "line items" (id INTEGER PRIMARY KEY, "2nd col" double precision NOT NULL, price NUMERIC(10, 2), order_id INTEGER REFERENCES orders (id));',
  ),
  // A second database that also creates `orders`, with other columns, and states `events` twice, differently.
  "db/audit/001.sql": lines(
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, event TEXT);",
    "CREATE TABLE events (id INTEGER PRIMARY KEY, order_id INTEGER REFERENCES orders (id), customer_id INTEGER REFERENCES customers (id));",
  ),
  "db/audit/002.sql": "CREATE TABLE events (id INTEGER, extra TEXT);\n",
  // Created in a file no database holds.
  "scripts/seed.sql": "CREATE TABLE seeds (id INTEGER);\n",
  // A table the code only uses: no creating statement anywhere.
  "src/app.ts": lines("declare const db: { query(s: string): unknown };", "export function readLedger() {", '  return db.query("SELECT * FROM ledger");', "}"),
  "src/core/price.ts": lines("export class Pricer {", "  price(n: number): number { return n; }", "}", "export function round(n: number): number { return n; }"),
  "src/core/tax.ts": "export function tax(n: number): number { return n; }\n",
  "src/billing/invoice.ts": "export function invoice(): number { return 1; }\n",
  "src/misc/placed.ts": lines("export function placedFn(): number { return 1; }", "export function other(): number { return 2; }"),
  "tests/price.test.ts": lines('import { round } from "../src/core/price";', "round(3);"),
};

let repo: string;
let db: Database;
let dbFile: string;
let commit: string;

beforeAll(async () => {
  ensureNativeAddon();
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-rest-")));
  git(repo, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "fixture");
  commit = git(repo, "rev-parse", "HEAD");
  db = openGraphDb(repo);
  dbFile = graphDbPath(repo);
  await buildLayer(db, repo, commit, BASE_LAYER);
  const area = (input: Parameters<typeof upsertArea>[2]) => expect("area" in upsertArea(db, PLANNER, input, commit)).toBe(true);
  // core holds tax, nested in it; money overlaps core; pricing places a class whose member it holds too.
  area({ name: "core", purpose: "The core.", include: ["src/core/**"], exclude: [] });
  area({ name: "tax", purpose: "Taxes.", include: ["src/core/tax.ts"], exclude: [], parent: "core" });
  area({ name: "money", purpose: "Money.", include: ["src/core/price.ts", "src/billing/**"], exclude: [] });
  area({ name: "pricing", purpose: "Pricing.", include: [], exclude: [], placements: [{ path: "src/core/price.ts", qualifiedName: "Pricer" }] });
  area({ name: "placed", purpose: "One function.", include: [], exclude: [], placements: [{ path: "src/misc/placed.ts", qualifiedName: "placedFn" }] });
  const concept = (name: string, anchors: Placement[]) => expect(upsertConcept(db, PLANNER, { name, kind: "rule", body: `The ${name} rule.`, anchors }, { repoDir: repo, commit }).concept).not.toBeNull();
  concept("rounding", [{ path: "src/core/price.ts", qualifiedName: "round" }]);
  concept("billing", [{ path: "src/billing/invoice.ts", qualifiedName: "" }, { path: "src/core/price.ts", qualifiedName: "" }]);
  concept("taxes", [{ path: "src/core/tax.ts", qualifiedName: "tax" }]);
}, 600_000);

afterAll(() => {
  db?.close();
  if (repo) rmSync(repo, { recursive: true, force: true });
});

/** What `run` answers or the message it throws. */
function outcome<T>(run: () => T): { ok: T } | { error: string } {
  try {
    return { ok: run() };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

const layerPaths = (): string[] => (db.query("SELECT path FROM files WHERE layer = ? ORDER BY path").all(BASE_LAYER) as { path: string }[]).map((r) => r.path);
const layerSymbols = (): Placement[] =>
  (db.query("SELECT DISTINCT path, qualified_name AS qualifiedName FROM symbols WHERE layer = ? ORDER BY path, qualified_name").all(BASE_LAYER) as Placement[]).map((s) => ({ path: s.path, qualifiedName: s.qualifiedName }));

describe("areaFilterNative and symbolAreaFilterNative", () => {
  const cases: { area?: string; skip?: string[] }[] = [
    {},
    { skip: [] },
    { area: "core" },
    { area: "tax" },
    { area: "money" },
    { area: "pricing" },
    { area: "placed" },
    { skip: ["tax"] },
    { skip: ["tests"] },
    { area: "core", skip: ["tax"] },
    { area: "money", skip: ["core"] },
    { area: "core", skip: ["money", "pricing"] },
    { area: "nope" },
    { area: "core", skip: ["nope"] },
    { area: "nope", skip: ["gone"] },
  ];

  test("keep and drop the same paths as areaFilter, nested and overlapping areas included", () => {
    const paths = [...layerPaths(), "src/none.ts", ""];
    let kept = 0;
    for (const options of cases) {
      const actual = frozen.expect(
        `areaFilter ${JSON.stringify(options)}`,
        outcome(() => {
          const filter = areaFilterNative(dbFile, BASE_LAYER, options);
          return filter === null ? null : paths.map(filter);
        }),
      );
      if ("ok" in actual && actual.ok !== null) kept += actual.ok.filter(Boolean).length;
    }
    // The cases are present: filters that keep some files, and refusals naming the areas.
    expect(kept).toBeGreaterThan(0);
    expect(outcome(() => areaFilter(db, BASE_LAYER, { area: "nope" }))).toEqual({ error: expect.stringContaining("no area nope in the code graph; the areas are tests, ") });
    const coreSkipTax = areaFilter(db, BASE_LAYER, { area: "core", skip: ["tax"] })!;
    expect(["src/core/price.ts", "src/core/tax.ts"].map(coreSkipTax)).toEqual([true, false]);
  });

  test("keep and drop the same symbols as symbolAreaFilter, a placed class's member included", () => {
    const symbols = [...layerSymbols(), { path: "src/none.ts", qualifiedName: "x" }];
    for (const options of cases) {
      frozen.expect(
        `symbolAreaFilter ${JSON.stringify(options)}`,
        outcome(() => {
          const filter = symbolAreaFilterNative(dbFile, BASE_LAYER, options);
          return filter === null ? null : symbols.map(filter);
        }),
      );
    }
    const pricing = symbolAreaFilter(db, BASE_LAYER, { area: "pricing" })!;
    expect([{ path: "src/core/price.ts", qualifiedName: "Pricer.price" }, { path: "src/core/price.ts", qualifiedName: "round" }].map(pricing)).toEqual([true, false]);
  });
});

describe("placementTextNative, conceptsOnNative and getAreaNative", () => {
  test("answer as placementText, conceptsOn and getArea did", () => {
    for (const placement of [{ path: "src/a.ts", qualifiedName: "A.b" }, { path: "src/a.ts", qualifiedName: "" }, { path: "", qualifiedName: "x#y" }]) {
      frozen.expect(`placementText ${JSON.stringify(placement)}`, placementTextNative(placement));
    }
    for (const paths of [[], ["src/core/price.ts"], ["src/core/price.ts", "src/billing/invoice.ts", "src/core/tax.ts"], ["src/none.ts"]]) {
      same(`conceptsOn ${JSON.stringify(paths)}`, conceptsOnNative(dbFile, paths));
    }
    expect(conceptsOnNative(dbFile, ["src/core/price.ts"]).map((c) => c.name)).toEqual(["billing", "rounding"]);
    const tax = getAreaNative(dbFile, "tax")!;
    for (const name of ["tax", "tests", "pricing", "none", ""]) same(`getArea ${JSON.stringify(name)}`, getAreaNative(dbFile, name));
    same("getArea by the id of tax", getAreaNative(dbFile, tax.id));
    expect(tax.parent).toBe("core");
  });
});

describe("databaseOfPathNative", () => {
  test("gives each path the database databaseOfPath gave it, the first by name when two hold it", () => {
    const named = (name: string, include: string[], exclude: string[] = []): NamedDatabase => ({ id: name, name, purpose: "", include, exclude, updatedAt: "" });
    const sets: NamedDatabase[][] = [
      [],
      [named("shop", ["db/shop"]), named("audit", ["db/audit/**"], ["db/audit/002.sql"])],
      // "B" sorts before "a" by code unit, and both hold db/x.sql.
      [named("a", ["db/**"]), named("B", ["db/x.sql"]), named("c", ["*.sql"])],
    ];
    const paths = ["db/shop/001.sql", "db/audit/001.sql", "db/audit/002.sql", "db/x.sql", "x.sql", "src/app.ts", "db/shop/001.sql"];
    for (const [i, databases] of sets.entries()) {
      frozen.expect(`databaseOfPath set ${i}`, paths.map(databaseOfPathNative(databases)));
    }
    expect(databaseOfPathNative(sets[2]!)("db/x.sql")).toBe("B");
  });
});

describe("the database diagrams", () => {
  const sameDiagrams = (stage: string): void => {
    const names = [undefined, ...listDatabases(db).map((d) => d.name), "nope"];
    for (const name of names) {
      const actual = frozen.expect(`databaseDiagram ${stage} ${name ?? "all"}`, outcome(() => databaseDiagramNative(dbFile, BASE_LAYER, name)));
      if ("ok" in actual) frozen.expect(`diagramMermaid ${stage} ${name ?? "all"}`, diagramMermaidNative(actual.ok));
    }
    same(`databaseOverview ${stage}`, databaseOverviewNative(dbFile, BASE_LAYER));
  };

  test("with no database named, one diagram of every table, as the TypeScript drew it", () => {
    expect(listDatabases(db)).toEqual([]);
    sameDiagrams("none named");
    expect(outcome(() => databaseDiagramNative(dbFile, BASE_LAYER, "nope"))).toEqual({ error: "no database nope in the code graph; none is named yet" });
  });

  test("with several databases named, each diagram, the overview and the Mermaid text are the TypeScript's", () => {
    for (const [name, include] of [
      ["shop", ["db/shop"]],
      ["audit", ["db/audit/**"]],
    ] as const) {
      expect("database" in upsertDatabase(db, PLANNER, { name, purpose: `The ${name} database.`, include: [...include] })).toBe(true);
    }
    sameDiagrams("shop and audit named");
    // The cases are present: marks of each kind, a table only linked to, and names Mermaid cannot hold.
    const shop = databaseDiagram(db, BASE_LAYER, "shop");
    const marks = new Set([...shop.tables, ...databaseDiagram(db, BASE_LAYER, "audit").tables].flatMap((t) => t.marks));
    expect([...marks].sort()).toEqual(["not_defined_in_repo", "reshaped", "stated_differently"]);
    expect(diagramMermaid(shop)).toContain('"line items" {');
    expect(databaseOverview(db, BASE_LAYER).tablesInNoDatabase).toBe(2);
  });

  test("diagramMermaid's text of a diagram with names and types Mermaid cannot hold", () => {
    const diagram: DatabaseDiagram = {
      tables: [
        { name: 'a "quoted"\nname', defined: true, columns: [{ name: "été", type: "", notNull: true, primaryKey: true }, { name: "123", type: "double precision", notNull: false, primaryKey: false }, { name: "ok_id", type: "int[]", notNull: false, primaryKey: false }], marks: ["reshaped", "stated_differently"] },
        { name: "empty", defined: false, columns: [], marks: ["not_defined_in_repo"] },
        { name: "plain", defined: true, columns: [], marks: [] },
      ],
      links: [{ from: 'a "quoted"\nname', columns: ["ok_id", "123"], to: "empty", referred: [] }],
    };
    frozen.expect("diagramMermaid of names Mermaid cannot hold", diagramMermaidNative(diagram));
    frozen.expect("diagramMermaid of no table", diagramMermaidNative({ tables: [], links: [] }));
  });
});

describe("the small helpers", () => {
  test("isUnresolvedCallReasonNative answers as isUnresolvedCallReason did", () => {
    for (const reason of [...UNRESOLVED_CALL_REASONS, "", "Indirect", "not stated", "other"]) {
      frozen.expect(`isUnresolvedCallReason ${JSON.stringify(reason)}`, isUnresolvedCallReasonNative(reason));
    }
  });

  test("normalizeSignatureNative answers as normalizeSignature did", () => {
    const cases: [string, string | undefined][] = [
      ["function isRecord(v: unknown): v is Record<string, unknown>", undefined],
      ["const asTable = (x: unknown): x is Record<string, unknown> =>", "typescript"],
      ["func (r *R) Name(x int, y string) error", "go"],
      ["int count(const char *name, int n)", "c"],
      ["def f(a: int, *args, **kw) -> str:", "python"],
      ["(a, b)", undefined],
      ["class X", undefined],
      ["f(a: int", undefined],
      ["", ""],
    ];
    for (const [signature, lang] of cases) frozen.expect(`normalizeSignature ${JSON.stringify([signature, lang ?? null])}`, normalizeSignatureNative(signature, lang));
  });

  test("languageNamedNative answers languageNamed's module by the fields that choose its files", () => {
    for (const name of [...LANGUAGES.map((l) => l.name), "none", "TypeScript", ""]) {
      frozen.expect(`languageNamed ${JSON.stringify(name)}`, languageNamedNative(name));
    }
  });
});
