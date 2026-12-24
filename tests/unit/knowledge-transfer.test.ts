// What people and agents declare in a graph outlives the graph file: `code-graph knowledge export`
// writes the areas, concepts and named databases as one text and `knowledge import` reads it back
// (rust/knowledge/src/transfer.rs), and a schema upgrade and a forced rebuild keep each as it was.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Actor, exportKnowledge, getConcept, getDatabase, GRAPH_SCHEMA_VERSION, importKnowledge, listAreas, listConcepts, listDatabases, openGraphDb, TESTS_AREA, upsertArea, upsertConcept, upsertDatabase } from "../../src/index.ts";
import { git } from "../lib/git.ts";
import { openSqlite } from "../lib/graph-file.ts";
import { commitFiles, gitRepo, RECORD_IGNORE } from "../lib/project.ts";
import { makeOldGraph } from "./native/graph-db.ts";
import { runCli } from "./rust-cli.ts";

setDefaultTimeout(60_000);

const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const FILES = {
  ".gitignore": RECORD_IGNORE,
  "src/pay/charge.ts": "export function chargeCard(): void {}\nexport function refund(): void {}\n",
  "src/pay/cards/card.ts": "export function checkCard(): void {}\n",
  "src/utils.ts": "export function formatInvoice(): void {}\nexport function slug(): void {}\n",
  "qa/smoke.ts": "export function smoke(): void {}\n",
  "db/shop.sql": "CREATE TABLE orders (id INTEGER);\n",
  "db/audit.sql": "CREATE TABLE events (id INTEGER);\n",
  "docs/checkout.md": "# Checkout\n\n## Order of steps\n\nCharge, then save.\n",
};

let repo: string;
let commit: string;

beforeEach(() => {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-transfer-")));
  commit = gitRepo(repo, FILES);
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

async function cg(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { cwd: repo, out: (text) => out.push(text), err: (text) => err.push(text) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

async function ok(...args: string[]): Promise<string> {
  const run = await cg(...args);
  expect(run).toMatchObject({ code: 0, err: "" });
  return run.out;
}

const index = (...more: string[]) => ok("index", "--strategy", "name-based", ...more);

function onGraph<T>(work: (db: ReturnType<typeof openGraphDb>) => T): T {
  const db = openGraphDb(repo);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

/** Declares nested areas with a placement, the tests area's patterns, two concepts and a named database. */
function declare(): void {
  onGraph((db) => {
    const area = (input: Parameters<typeof upsertArea>[2]) => expect(upsertArea(db, PLANNER, input, commit)).toHaveProperty("area");
    area({ name: "payments", purpose: "Cards and invoices.", include: ["src/pay/**"], exclude: ["src/pay/cards/**"], placements: [{ path: "src/utils.ts", qualifiedName: "formatInvoice" }] });
    // Sorts before its parent, so an import must link a parent that follows its child.
    area({ name: "cards", purpose: "Card \"checks\", naïve.", include: ["src/pay/cards"], exclude: [], parent: "payments" });
    area({ name: TESTS_AREA, purpose: "Every test.", include: ["qa/**"], exclude: ["qa/old/**"] });
    const concept = (input: Parameters<typeof upsertConcept>[2]) => expect(upsertConcept(db, PLANNER, input, { repoDir: repo, commit }).concept).not.toBeNull();
    concept({ name: "Checkout", kind: "flow", body: "Charged,\nthen invoiced.", anchors: [{ path: "src/utils.ts", qualifiedName: "formatInvoice" }, { path: "src/pay/charge.ts", qualifiedName: "chargeCard" }], designPage: "docs/checkout.md#order-of-steps" });
    concept({ name: "Card rule", kind: "rule", body: "A card is checked.", anchors: [{ path: "src/pay/cards/card.ts", qualifiedName: "" }] });
    expect(upsertDatabase(db, PLANNER, { name: "shop", purpose: "Orders.", include: ["db/*.sql"], exclude: ["db/audit.sql"] })).toHaveProperty("database");
  });
}

/** Every declared row with its id, author and times. */
const rows = () =>
  onGraph((db) =>
    Object.fromEntries(
      [
        ["areas", "SELECT * FROM areas ORDER BY name"],
        ["area_placements", "SELECT * FROM area_placements ORDER BY area_id, ordinal"],
        ["concepts", "SELECT id, name, kind, body, design_page, status, status_reason, created_by, updated_by, created_at, updated_at FROM concepts ORDER BY name"],
        ["concept_anchors", "SELECT * FROM concept_anchors ORDER BY concept_id, ordinal"],
        ["databases", "SELECT * FROM databases ORDER BY name"],
      ].map(([table, sql]) => [table!, db.query(sql!).all()]),
    ),
  );

const EXPORTED = {
  formatVersion: 1,
  areas: [
    { name: "cards", purpose: "Card \"checks\", naïve.", parent: "payments", include: ["src/pay/cards"], exclude: [], placements: [] },
    { name: "payments", purpose: "Cards and invoices.", include: ["src/pay/**"], exclude: ["src/pay/cards/**"], placements: [{ path: "src/utils.ts", qualifiedName: "formatInvoice" }] },
    { name: "tests", purpose: "Every test.", include: ["qa/**"], exclude: ["qa/old/**"], placements: [] },
  ],
  concepts: [
    { name: "Card rule", kind: "rule", body: "A card is checked.", anchors: [{ path: "src/pay/cards/card.ts" }] },
    { name: "Checkout", kind: "flow", body: "Charged,\nthen invoiced.", designPage: "docs/checkout.md#order-of-steps", anchors: [{ path: "src/utils.ts", qualifiedName: "formatInvoice" }, { path: "src/pay/charge.ts", qualifiedName: "chargeCard" }] },
  ],
  databases: [{ name: "shop", purpose: "Orders.", include: ["db/*.sql"], exclude: ["db/audit.sql"] }],
};

const removeGraph = () => rmSync(path.join(repo, ".code-graph"), { recursive: true });
const write = (value: unknown) => writeFileSync(path.join(repo, "in.json"), typeof value === "string" ? value : JSON.stringify(value));

describe("export and import", () => {
  test("a deleted graph gets every declared field back, and a second export is the same bytes", async () => {
    await index();
    declare();
    await ok("knowledge", "export", "--out", "kept.json");
    const first = readFileSync(path.join(repo, "kept.json"), "utf8");
    expect(JSON.parse(first)).toEqual(EXPORTED);
    expect(first).toBe(`${JSON.stringify(EXPORTED, null, 2)}\n`);

    removeGraph();
    await index();
    const said = await ok("knowledge", "import", "kept.json");
    expect(said).toContain("Imported 3 areas, 2 concepts and 1 database");
    expect(said).toContain(`Checked against checkout:main at ${commit.slice(0, 12)}: everything they name is there.`);
    await ok("knowledge", "export", "--out", "again.json");
    expect(readFileSync(path.join(repo, "again.json"), "utf8")).toBe(first);
    onGraph((db) => {
      expect(listAreas(db).map((a) => [a.name, a.parent, a.builtin, a.status, a.files])).toEqual([["tests", null, true, "ok", 1], ["cards", "payments", false, "ok", 1], ["payments", null, false, "ok", 1]]);
      expect(listConcepts(db).map((c) => c.status)).toEqual(["verified", "verified"]);
      // The tests area's patterns decide which files are test code, as when a person writes them.
      expect(db.query("SELECT path FROM files WHERE lane = 'test'").all()).toEqual([{ path: "qa/smoke.ts" }]);
    });
  });

  test("without --out the text goes to stdout and no file is written; it holds nothing the graph worked out", async () => {
    await index();
    declare();
    const before = readdirSync(repo);
    const out = await ok("knowledge", "export");
    expect(readdirSync(repo)).toEqual(before);
    expect(out).toBe(JSON.stringify(EXPORTED, null, 2));
    expect(out).not.toContain(repo);
    expect(out).not.toContain(commit);
    expect(out).not.toMatch(/"(id|status|statusReason|present|createdBy|updatedBy|createdAt|updatedAt|checkedSha)"|host-a|\d{4}-\d\d-\d\dT/);
    expect(onGraph((db) => exportKnowledge(db))).toBe(`${out}\n`);
  });

  test("an entry whose code or page is gone is kept, marked as a rebuild marks it and reported", async () => {
    await index();
    declare();
    const text = onGraph((db) => exportKnowledge(db));
    git(repo, "rm", "-q", "-r", "src/utils.ts", "src/pay/cards", "docs", "db");
    const next = commitFiles(repo, { "src/pay/charge.ts": FILES["src/pay/charge.ts"] + "// moved\n" }, "gone");
    // What a rebuild makes of the same rows, to hold the import against.
    await index();
    const marks = () => onGraph((db) => [...listAreas(db), ...listConcepts(db)].map((row) => [row.name, row.status, row.statusReason]));
    const rebuilt = marks();
    removeGraph();
    await index();
    write(text);
    const at = next.slice(0, 12);
    const answer = JSON.parse(await ok("knowledge", "import", "in.json", "--json"));
    expect(answer).toEqual({
      areas: 3,
      concepts: 2,
      databases: 1,
      checked: { layer: "checkout:main", commit: next },
      problems: [
        { kind: "area", name: "cards", reason: `matches no file at ${at}` },
        { kind: "area", name: "payments", reason: `places symbols gone: src/utils.ts#formatInvoice at ${at}` },
        { kind: "concept", name: "Card rule", reason: `gone at ${at}: src/pay/cards/card.ts` },
        { kind: "concept", name: "Checkout", reason: `gone at ${at}: src/utils.ts#formatInvoice; design page gone at ${at}: no file docs/checkout.md` },
        { kind: "database", name: "shop", reason: `matches no file at ${at}` },
      ],
    });
    expect(marks()).toEqual(rebuilt);
    expect(onGraph((db) => exportKnowledge(db))).toBe(text);
    expect(await ok("knowledge", "import", "in.json")).toContain(`\n  concept Card rule: gone at ${at}: src/pay/cards/card.ts\n`);
  });

  test("entries replace by name and the others stay", async () => {
    await index();
    declare();
    const before = onGraph((db) => getConcept(db, "Checkout")!);
    write({
      formatVersion: 1,
      areas: [{ name: "cards", purpose: "Top level now.", include: ["src/pay/cards"] }],
      concepts: [{ name: "Checkout", kind: "rule", body: "One step.", anchors: [{ path: "./src/pay/charge.ts", qualifiedName: "refund" }] }],
      databases: [{ name: "audit", purpose: "Events.", include: ["db/*.sql"] }],
    });
    const said = await ok("knowledge", "import", "in.json");
    // Two databases hold one file, which a write by hand refuses: kept, and said.
    expect(said).toContain("database audit: holds db/shop.sql");
    onGraph((db) => {
      expect(listAreas(db).map((a) => [a.name, a.parent, a.purpose])).toEqual([["tests", null, "Every test."], ["cards", null, "Top level now."], ["payments", null, "Cards and invoices."]]);
      const after = getConcept(db, "Checkout")!;
      expect(after).toMatchObject({ id: before.id, kind: "rule", body: "One step.", designPage: null });
      expect(after.anchors).toEqual([{ path: "src/pay/charge.ts", qualifiedName: "refund", present: true }]);
      expect(getConcept(db, "Card rule")).not.toBeNull();
      expect(listDatabases(db).map((d) => d.name)).toEqual(["audit", "shop"]);
    });
  });

  test("with no layer built, the entries are stored, and the next index checks them", async () => {
    write({ ...EXPORTED, concepts: [...EXPORTED.concepts, { name: "Lost", kind: "flow", body: "", anchors: [{ path: "src/none.ts" }] }] });
    const said = await ok("knowledge", "import", "in.json");
    expect(said).toContain("No layer is built yet, so they are not checked against the code: the next `code-graph index` checks them.");
    expect(readFileSync(path.join(repo, ".code-graph", ".gitignore"), "utf8")).toBe("*\n");
    await index();
    onGraph((db) => {
      // Not marked for review: an area's size when written is the one this first check finds.
      expect(listAreas(db).map((a) => [a.name, a.status])).toEqual([["tests", "ok"], ["cards", "ok"], ["payments", "ok"]]);
      expect(listConcepts(db).map((c) => [c.name, c.status])).toEqual([["Lost", "broken"], ["Card rule", "verified"], ["Checkout", "verified"]]);
    });
  });
});

describe("a file with anything wrong in it changes nothing", () => {
  const area = (name: string, parent?: string) => ({ name, purpose: "", include: ["src/**"], ...(parent === undefined ? {} : { parent }) });
  const cases: [string, unknown, string][] = [
    ["not JSON", "{ no", "the file is not JSON"],
    ["an unknown format version", { ...EXPORTED, formatVersion: 99 }, "formatVersion 99"],
    ["no format version", {}, "no formatVersion"],
    ["an invalid entry after valid ones", { ...EXPORTED, databases: [{ name: "late", purpose: "x", include: [] }] }, 'database "late": include needs at least one pattern'],
    ["a parent nobody declares", { formatVersion: 1, areas: [area("new"), area("child", "nobody")] }, 'area "child": parent names "nobody"'],
    ["a parent that is nested", { formatVersion: 1, areas: [area("new", "cards")] }, 'area "new": parent names "cards", which is nested in "payments" itself'],
    ["a parent for an area with nested ones", { formatVersion: 1, areas: [area("new"), area("payments", "new")] }, 'area "payments": parent cannot be set: the area "cards" is nested in this one'],
  ];
  for (const [what, file, says] of cases) {
    test(what, async () => {
      await index();
      declare();
      const before = rows();
      write(file);
      const run = await cg("knowledge", "import", "in.json");
      expect(run).toMatchObject({ code: 1, out: "" });
      expect(run.err).toContain("nothing was imported from");
      expect(run.err).toContain(says);
      expect(rows()).toEqual(before);
      const text = typeof file === "string" ? file : JSON.stringify(file);
      expect(onGraph((db) => importKnowledge(db, PLANNER, text, repo))).toEqual({ reason: expect.stringContaining(says) });
      expect(rows()).toEqual(before);
    });
  }

  test("a refused file makes no graph, and an export with none says so", async () => {
    write("[]");
    expect((await cg("knowledge", "import", "in.json")).code).toBe(1);
    expect(existsSync(path.join(repo, ".code-graph"))).toBe(false);
    const run = await cg("knowledge", "export");
    expect(run).toMatchObject({ code: 1, out: "" });
    expect(run.err).toContain("no code graph of");
  });

  test("a malformed command line exits 2", async () => {
    for (const args of [[], ["keep"], ["export", "x"], ["import"], ["import", "a", "b"], ["import", "a", "--out", "b"]]) expect((await cg("knowledge", ...args)).code).toBe(2);
  });
});

describe("what an upgrade and a rebuild keep", () => {
  // Every schema holds areas and concepts; placements came with schema 20 and named databases with 22.
  const oldest = { "an area and a concept": 1, "a placement too": 20, "a named database too": 22 };
  for (const [what, version] of Object.entries(oldest)) {
    test(`${what}: a graph of schema ${version} opens at the newest with each unchanged`, () => {
      onGraph(() => {});
      const file = path.join(repo, ".code-graph", "graph.db");
      makeOldGraph(file, version);
      const declared = [["areas", "name = 'billing'"], ["concepts", "id = 'C2'"], ["concept_anchors", "concept_id = 'C2'"]];
      if (version >= 20) declared.push(["area_placements", "area_id = 'A1'"]);
      if (version >= 22) declared.push(["databases", "id = 'D1'"]);
      const read = () => onGraphFile((db) => declared.map(([table, where]) => db.query(`SELECT * FROM ${table} WHERE ${where}`).all() as Record<string, unknown>[]));
      const onGraphFile = <T>(work: (db: import("bun:sqlite").Database) => T): T => {
        const db = openSqlite(file);
        try {
          return work(db);
        } finally {
          db.close();
        }
      };
      onGraphFile((db) => {
        db.run(`INSERT INTO areas (id, name, purpose, parent_id, include, exclude, builtin, status, file_count, written_count, checked_sha, created_by, updated_by, created_at, updated_at) VALUES ('A1', 'billing', 'Bills.', NULL, '["src/**"]', '["src/old"]', 0, 'review', 3, 2, 'abc', '"a"', '"b"', 't1', 't2')`);
        db.run("INSERT INTO concepts (id, name, kind, body, status, status_reason, checked_at, checked_sha, created_by, updated_by, created_at, updated_at) VALUES ('C2', 'Pay', 'rule', 'b', 'broken', 'r', 't', 'abc', '\"a\"', '\"b\"', 't1', 't2')");
        db.run("INSERT INTO concept_anchors (concept_id, ordinal, path, qualified_name, present) VALUES ('C2', 0, 'src/b.py', 'q1', 1), ('C2', 1, 'src/c.py', '', 0)");
        if (version >= 20) db.run("INSERT INTO area_placements (area_id, ordinal, path, qualified_name, present) VALUES ('A1', 0, 'src/b.py', 'q1', 0)");
        if (version >= 22) db.run(`INSERT INTO databases (id, name, purpose, include, exclude, created_by, updated_by, created_at, updated_at) VALUES ('D1', 'shop', 'Orders.', '["db"]', '[]', '"a"', '"b"', 't1', 't2')`);
      });
      const before = read();
      expect(before.every((held) => held.length > 0)).toBe(true);

      onGraph((db) => expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: GRAPH_SCHEMA_VERSION }));
      // Schema 17 gave concepts a design page: none for a concept written before.
      const expected = version < 17 ? before.map((held, i) => (declared[i]![0] === "concepts" ? held.map((row) => ({ ...row, design_page: null })) : held)) : before;
      expect(read()).toEqual(expected);
    });
  }

  test("a forced rebuild keeps each, named databases included", async () => {
    await index();
    declare();
    const before = rows();
    expect(await index("--force")).not.toContain("is current");
    expect(rows()).toEqual(before);
    expect(onGraph((db) => getDatabase(db, "shop"))).toMatchObject({ include: ["db/*.sql"], exclude: ["db/audit.sql"] });
  });
});
