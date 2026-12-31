// What people and agents declare in a graph outlives the graph file: `code-graph knowledge export`
// writes the areas, concepts and named databases as one text and `knowledge import` reads it back
// (rust/knowledge/src/transfer.rs), and a schema upgrade and a forced rebuild keep each as it was.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Actor, exportKnowledge, getConcept, getDatabase, GRAPH_SCHEMA_VERSION, importKnowledge, listAreas, listConcepts, listDatabases, openGraphDb, TESTS_AREA, upsertArea, upsertConcept, upsertDatabase } from "../../src/index.ts";
import { GraphSession } from "../../src/mcp/index.ts";
import { git } from "../lib/git.ts";
import { openSqlite } from "../lib/graph-file.ts";
import { commitFiles, gitRepo, RECORD_IGNORE } from "../lib/project.ts";
import { makeOldGraph } from "./native/graph-db.ts";
import { ensureCliBinary } from "./native/cli-binary.ts";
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
    area({ name: "payments", purpose: "Cards and invoices.", include: ["src/pay/**"], exclude: ["src/pay/cards/**"], symbols: [{ path: "src/utils.ts", qualifiedName: "formatInvoice" }] });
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

describe("the size an area had when it was written", () => {
  const status = (name: string) => {
    const area = onGraph((db) => listAreas(db).find((a) => a.name === name)!);
    return [area.status, area.files, area.filesWhenWritten];
  };
  const pay = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`src/new/f${i}.ts`, `export const v${i} = ${i};\n`]));
  const area = (more: object) => ({ formatVersion: 1, areas: [{ name: "new", purpose: "x", include: ["src/new/**"], ...more }] });

  test("an area imported while its files are absent gets it once they are there, and is then judged by it", async () => {
    await index();
    write(area({}));
    await ok("knowledge", "import", "in.json");
    expect(status("new")).toEqual(["broken", 0, 0]);
    commitFiles(repo, { "src/other.ts": "export const other = 1;\n" }, "not its files");
    await index();
    expect(status("new")).toEqual(["broken", 0, 0]);
    commitFiles(repo, pay(3), "its files");
    await index();
    expect(status("new")).toEqual(["ok", 3, 3]);
    commitFiles(repo, pay(6), "twice as many");
    await index();
    expect(status("new")).toEqual(["review", 6, 3]);
  });

  test("an area declared empty, or whose files were deleted after a check, keeps the size it had", async () => {
    commitFiles(repo, pay(2), "its files");
    await index();
    const symbols = [{ path: "src/utils.ts", qualifiedName: "slug" }];
    const empty = { include: ["src/new/**"], exclude: ["src/new/f*"] };
    onGraph((db) => expect(upsertArea(db, PLANNER, { name: "empty", purpose: "x", ...empty, symbols }, commit)).toHaveProperty("area"));
    write({ formatVersion: 1, areas: [...area({}).areas, { name: "imported empty", purpose: "x", ...empty, placements: symbols }] });
    await ok("knowledge", "import", "in.json");
    expect(["new", "empty", "imported empty"].map(status)).toEqual([["ok", 2, 2], ["broken", 0, 0], ["broken", 0, 0]]);
    git(repo, "rm", "-q", "-r", "src/new");
    commitFiles(repo, {}, "deleted");
    await index();
    expect(["new", "empty", "imported empty"].map(status)).toEqual([["broken", 0, 2], ["broken", 0, 0], ["broken", 0, 0]]);
    commitFiles(repo, { ...pay(4), "src/new/g.ts": "export const g = 1;\n" }, "others");
    await index();
    expect(["new", "empty", "imported empty"].map(status)).toEqual([["review", 5, 2], ["review", 1, 0], ["review", 1, 0]]);
  });
});

describe("a file with anything wrong in it changes nothing", () => {
  const area = (name: string, parent?: string) => ({ name, purpose: "", include: ["src/**"], ...(parent === undefined ? {} : { parent }) });
  const cases: [string, unknown, string][] = [
    ["not JSON", "{ no", "the file is not JSON"],
    ["an unknown format version", { ...EXPORTED, formatVersion: 99 }, "formatVersion 99"],
    ["no format version", {}, "no formatVersion"],
    ["an invalid entry after valid ones", { ...EXPORTED, databases: [{ name: "late", purpose: "x", include: [] }] }, 'database "late": include needs at least one pattern'],
    ["a group given twice", `{"formatVersion": 1, "areas": [], "areas": ${JSON.stringify(EXPORTED.areas)}}`, 'the key "areas" is given twice in one object'],
    ["a field given twice in an entry", '{"formatVersion": 1, "areas": [{"name": "new", "purpose": "", "include": ["src/**"], "include": ["qa/**"]}]}', 'the key "include" is given twice in one object'],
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
    // The nested areas are refused by what the graph holds, the others by the file alone.
    for (const file of ["[]", { formatVersion: 1, areas: [area("child", "nobody")] }, { formatVersion: 1, areas: [area("a", "b"), area("b", "c"), area("c")] }, { formatVersion: 1, areas: [area("self", "self")] }]) {
      write(file);
      expect(await cg("knowledge", "import", "in.json")).toMatchObject({ code: 1, out: "", err: expect.stringContaining("nothing was imported from") });
      expect(existsSync(path.join(repo, ".code-graph"))).toBe(false);
    }
    const run = await cg("knowledge", "export");
    expect(run).toMatchObject({ code: 1, out: "" });
    expect(run.err).toContain("no code graph of");
  });

  test("a malformed command line exits 2", async () => {
    for (const args of [[], ["keep"], ["export", "x"], ["import"], ["import", "a", "b"], ["import", "a", "--out", "b"]]) expect((await cg("knowledge", ...args)).code).toBe(2);
  });
});

describe("an export that is not written leaves the file there as it was", () => {
  const OLD = "an older export\n";
  const inRepo = (name: string) => path.join(repo, name);
  const leftovers = (dir: string) => readdirSync(dir).filter((name) => name.includes("code-graph-export"));

  test("a graph with nothing declared replaces no file, and writes a new one", async () => {
    await index();
    writeFileSync(inRepo("kept.json"), OLD);
    symlinkSync("kept.json", inRepo("link.json"));
    for (const out of ["kept.json", "link.json"]) {
      const run = await cg("knowledge", "export", "--out", out);
      expect(run).toMatchObject({ code: 1, out: "" });
      expect(run.err).toContain(`${inRepo(out)} was left as it is`);
      expect(run.err).toContain("declares no area, concept or database");
      expect(readFileSync(inRepo("kept.json"), "utf8")).toBe(OLD);
    }
    await ok("knowledge", "export", "--out", "new.json");
    expect(JSON.parse(readFileSync(inRepo("new.json"), "utf8")).areas.map((a: { name: string }) => a.name)).toEqual(["tests"]);
    // An import of the tests area as it is built in declares nothing either.
    await ok("knowledge", "import", "new.json");
    expect((await cg("knowledge", "export", "--out", "kept.json")).code).toBe(1);
    // Its patterns are a person's.
    onGraph((db) => expect(upsertArea(db, PLANNER, { name: TESTS_AREA, purpose: "Every test.", include: ["qa/**"], exclude: [] }, commit)).toHaveProperty("area"));
    await ok("knowledge", "export", "--out", "kept.json");
    expect(readFileSync(inRepo("kept.json"), "utf8")).toContain("qa/**");
  });

  const SIDES = ["-wal", "-shm", "-journal"];
  /** Exports to `out` are refused as the graph; `kept` are the files whose bytes must stay. */
  async function refusedAsGraph(outs: string[], kept: string[]): Promise<void> {
    const bytes = () => kept.map((file) => readFileSync(file).toString("base64"));
    const names = () => readdirSync(inRepo(".code-graph")).sort();
    const before = { bytes: bytes(), names: names() };
    for (const out of outs) {
      const run = await cg("knowledge", "export", "--out", out);
      expect({ out, code: run.code, stdout: run.out }).toEqual({ out, code: 1, stdout: "" });
      expect(run.err).toContain("it is the code graph of");
      expect(run.err).toContain("name another file");
      expect({ bytes: bytes(), names: names() }).toEqual(before);
    }
  }

  test("the graph, however it is named, and the files SQLite keeps beside it are refused", async () => {
    await index();
    declare();
    const graph = inRepo(".code-graph/graph.db");
    const text = await ok("knowledge", "export");
    const outs = [graph, ".code-graph/graph.db", "src/../.code-graph/graph.db", ...SIDES.map((side) => `${graph}${side}`), ...SIDES.map((side) => `.code-graph/graph.db${side}`)];
    if (process.platform !== "win32") {
      symlinkSync(".code-graph/graph.db", inRepo("link"));
      symlinkSync("link", inRepo("link-to-link"));
      symlinkSync(".code-graph", inRepo("folder"));
      symlinkSync(".code-graph/graph.db-wal", inRepo("dangling"));
      linkSync(graph, inRepo("hard"));
      outs.push("link", "link-to-link", "folder/graph.db", "folder/graph.db-journal", "dangling", "hard");
    }
    const ignoresCase = existsSync(inRepo(".code-graph/GRAPH.DB"));
    if (ignoresCase) outs.push(".code-graph/GRAPH.DB", ".Code-Graph/Graph.db", ".code-graph/GRAPH.DB-WAL");
    // The files beside the graph are named while none is there: macOS's SQLite leaves them after a close.
    onGraph((db) => db.query("PRAGMA wal_checkpoint(TRUNCATE)").all());
    for (const side of SIDES) rmSync(`${graph}${side}`, { force: true });
    await refusedAsGraph(outs, [graph]);
    expect(await ok("knowledge", "export")).toBe(text);

    // Only the graph's own files: another name in its folder, or its name in another folder, is written.
    mkdirSync(inRepo("out"));
    for (const other of [".code-graph/graph.db-kept", "out/graph.db", "out/graph.db-wal"]) {
      await ok("knowledge", "export", "--out", other);
      expect(readFileSync(inRepo(other), "utf8")).toBe(`${text}\n`);
    }
  });

  test("the files SQLite keeps beside an open graph are refused, and what they hold stays", async () => {
    await index();
    const graph = inRepo(".code-graph/graph.db");
    const open = openGraphDb(repo);
    try {
      declare();
      expect(statSync(`${graph}-wal`).size).toBeGreaterThan(0);
      const outs = ["-wal", "-shm"].map((side) => `${graph}${side}`);
      if (process.platform !== "win32") {
        linkSync(`${graph}-wal`, inRepo("hard-wal"));
        outs.push("hard-wal");
      }
      await refusedAsGraph(outs, [graph, `${graph}-wal`]);
    } finally {
      open.close();
    }
    expect(JSON.parse(await ok("knowledge", "export"))).toEqual(EXPORTED);
  });

  test("one concept or one named database alone is something declared", async () => {
    await index();
    writeFileSync(inRepo("kept.json"), OLD);
    onGraph((db) => expect(upsertDatabase(db, PLANNER, { name: "shop", purpose: "Orders.", include: ["db/shop.sql"], exclude: [] })).toHaveProperty("database"));
    await ok("knowledge", "export", "--out", "kept.json");
    expect(readFileSync(inRepo("kept.json"), "utf8")).toContain("db/shop.sql");
  });

  // Windows has neither these permissions nor a limit on a file's size, and root ignores the permissions.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a folder or a file that cannot be written, and a disk that takes only part of it", async () => {
    await index();
    declare();
    mkdirSync(inRepo("out"));
    const kept = inRepo("out/kept.json");
    writeFileSync(kept, OLD);
    chmodSync(inRepo("out"), 0o555);
    try {
      const run = await cg("knowledge", "export", "--out", kept);
      expect(run).toMatchObject({ code: 1, out: "" });
      expect(run.err).toContain(`could not write ${kept}, which is left as it was`);
      // It says why, as the file itself can be written, and what works.
      expect(run.err).toContain(`the folder ${inRepo("out")} takes none`);
      expect(run.err).toContain("leave out --out and send the output to the file");
    } finally {
      chmodSync(inRepo("out"), 0o755);
    }
    chmodSync(kept, 0o444);
    expect(await cg("knowledge", "export", "--out", kept)).toMatchObject({ code: 1, out: "", err: expect.stringContaining(`could not write ${kept}`) });
    chmodSync(kept, 0o644);
    expect(readFileSync(kept, "utf8")).toBe(OLD);

    // A limit on a file's size stops the write part way, as a full disk does.
    onGraph((db) => upsertConcept(db, PLANNER, { name: "Long", kind: "rule", body: "x".repeat(2_000_000), anchors: [{ path: "src/utils.ts", qualifiedName: "" }] }, { repoDir: repo, commit }));
    const limited = Bun.spawnSync(["sh", "-c", 'trap "" XFSZ; ulimit -f 1000; exec "$0" knowledge export --out "$1"', ensureCliBinary(), kept], { cwd: repo });
    expect(limited.stderr.toString()).toContain(`could not write ${kept}`);
    expect(limited.exitCode).toBe(1);
    expect(readFileSync(kept, "utf8")).toBe(OLD);
    expect(leftovers(inRepo("out"))).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("a symlink is followed to its target, there or not yet, and a file keeps its permissions", async () => {
    await index();
    declare();
    mkdirSync(inRepo("out"));
    writeFileSync(inRepo("out/kept.json"), OLD, { mode: 0o600 });
    symlinkSync("out/kept.json", inRepo("first"));
    symlinkSync("first", inRepo("second"));
    symlinkSync("out/new.json", inRepo("dangling"));
    const text = `${await ok("knowledge", "export")}\n`;
    for (const [link, target] of [["second", "out/kept.json"], ["dangling", "out/new.json"]] as const) {
      await ok("knowledge", "export", "--out", link);
      expect(lstatSync(inRepo(link)).isSymbolicLink()).toBe(true);
      expect(readFileSync(inRepo(target), "utf8")).toBe(text);
    }
    expect(lstatSync(inRepo("first")).isSymbolicLink()).toBe(true);
    expect(statSync(inRepo("out/kept.json")).mode & 0o777).toBe(0o600);
    expect([...leftovers(repo), ...leftovers(inRepo("out"))]).toEqual([]);
    // A device takes the text and stays a device.
    await ok("knowledge", "export", "--out", "/dev/null");
    expect(statSync("/dev/null").isFile()).toBe(false);
  });

  test.skipIf(process.platform === "win32")("a new file a killed run left does not block an export", async () => {
    await index();
    declare();
    writeFileSync(inRepo("kept.json"), OLD);
    // `exec` keeps the shell's process id, which the name of the new file starts with.
    const run = Bun.spawnSync(["sh", "-c", ': > ".code-graph-export-$$.tmp"; exec "$0" knowledge export --out kept.json', ensureCliBinary()], { cwd: repo });
    expect({ code: run.exitCode, err: run.stderr.toString() }).toEqual({ code: 0, err: "" });
    expect(readFileSync(inRepo("kept.json"), "utf8")).toBe(`${await ok("knowledge", "export")}\n`);
    expect(leftovers(repo)).toHaveLength(1);
  });

  test.skipIf(process.platform === "win32")("standard output under its name takes the text after what it holds", async () => {
    await index();
    declare();
    const text = `${await ok("knowledge", "export")}\n`;
    const shell = (script: string) => {
      const run = Bun.spawnSync(["sh", "-c", script, ensureCliBinary()], { cwd: repo });
      expect({ code: run.exitCode, err: run.stderr.toString() }).toEqual({ code: 0, err: "" });
      return run.stdout.toString();
    };
    for (const name of ["/dev/stdout", "/dev/fd/1"]) {
      shell(`"$0" knowledge export --out ${name} > out.json`);
      expect(readFileSync(inRepo("out.json"), "utf8")).toBe(text);
      expect(shell(`"$0" knowledge export --out ${name} | cat`)).toBe(text);
    }
    writeFileSync(inRepo("log"), OLD);
    shell('"$0" knowledge export --out /dev/stdout >> log');
    expect(readFileSync(inRepo("log"), "utf8")).toBe(OLD + text);
    expect(leftovers(repo)).toEqual([]);
  });

  // Windows has no such paths, and a sandbox may refuse to open them.
  const opensDescriptors = process.platform !== "win32" && Bun.spawnSync(["sh", "-c", 'file=$(mktemp) && : | tee /dev/fd/3 3> "$file"; code=$?; rm -f "$file"; exit $code']).exitCode === 0;
  test.skipIf(!opensDescriptors)("another open file under its name takes the text after what it holds", async () => {
    await index();
    declare();
    const text = `${await ok("knowledge", "export")}\n`;
    writeFileSync(inRepo("third"), OLD);
    const run = Bun.spawnSync(["sh", "-c", '"$0" knowledge export --out /dev/fd/3 3>> third', ensureCliBinary()], { cwd: repo });
    expect({ code: run.exitCode, err: run.stderr.toString() }).toEqual({ code: 0, err: "" });
    expect(run.stdout.toString()).toContain("Exported the declared");
    expect(readFileSync(inRepo("third"), "utf8")).toBe(OLD + text);
  });
});

const PAGE = 4096;
const graphFile = () => path.join(repo, ".code-graph", "graph.db");
const overwritePage = (bytes: Buffer, page: number) => bytes.fill(0xa5, (page - 1) * PAGE, page * PAGE);

/** Writes what the graph's WAL holds into the file, closes it whole and gives its bytes. */
function settledGraph(): Buffer {
  onGraph((db) => db.query("PRAGMA wal_checkpoint(TRUNCATE)").all());
  for (const side of ["-wal", "-shm"]) rmSync(`${graphFile()}${side}`, { force: true });
  return readFileSync(graphFile());
}

/** The first page of the tree of the table `name`. */
const rootPage = (name: string) => onGraph((db) => (db.query("SELECT rootpage FROM sqlite_master WHERE name = ?").get(name) as { rootpage: number }).rootpage);

/** The numbered steps an error prints. */
const stepsOf = (err: string) => err.split("\n").flatMap((line) => /^ {2}\d+\. (.*)$/.exec(line)?.[1] ?? []);

/** Does what each printed step says, in order: moves the files named, and runs the command in backticks with `newFile` and `file` for its placeholders. */
async function follow(steps: string[], newFile: string, file: string): Promise<void> {
  for (const step of steps) {
    const command = /`code-graph ([^`]+)`/.exec(step)?.[1];
    if (command === undefined) {
      const files = /^move (\S+) aside, with (\S+) and (\S+) when they are there, and keep them$/.exec(step);
      expect(files).not.toBeNull();
      for (const from of files!.slice(1)) if (existsSync(from)) renameSync(from, `${from}.aside`);
    } else {
      const words = command.replace("<a new file>", newFile).replace("<file>", file).split(" ");
      await ok(...words, ...(words[0] === "index" ? ["--strategy", "name-based"] : []));
    }
  }
}

describe("a damaged graph file", () => {
  /** The steps of the export's own error, which starts at the move. */
  function expectExportSteps(err: string): string[] {
    const file = graphFile();
    expect(err).toContain(`The code graph file ${file} is damaged, and the areas, concepts and databases declared in it cannot be read from it.`);
    const steps = stepsOf(err);
    expect(steps).toEqual([
      `move ${file} aside, with ${file}-wal and ${file}-shm when they are there, and keep them`,
      "run `code-graph index`, which builds a new graph",
      "run `code-graph knowledge import <file>`, with an earlier export",
    ]);
    return steps;
  }

  function expectSteps(err: string): string[] {
    const file = graphFile();
    expect(err).toContain(`The code graph file ${file} is damaged. The areas, concepts and databases declared in it may still be readable.`);
    const steps = stepsOf(err);
    expect(steps).toEqual([
      "run `code-graph knowledge export --out <a new file>`, which works when the damage is elsewhere in the file",
      `move ${file} aside, with ${file}-wal and ${file}-shm when they are there, and keep them`,
      "run `code-graph index`, which builds a new graph",
      "run `code-graph knowledge import <file>`, with the file of step 1, or an earlier export when step 1 failed",
    ]);
    return steps;
  }

  const damages: Record<string, (file: string) => void> = {
    "holds other bytes": (file) => writeFileSync(file, "no graph at all, but long enough to have a header\n".repeat(200)),
    "is cut short": (file) => truncateSync(file, PAGE * 3),
    "has its pages overwritten": (file) => {
      const bytes = readFileSync(file);
      bytes.fill(0xa5, PAGE);
      writeFileSync(file, bytes);
    },
    "has lost its tables": (file) => {
      // The first page's header stays, and its list of tables is made empty.
      const bytes = readFileSync(file);
      bytes.fill(0, 100, PAGE);
      bytes[100] = 0x0d;
      bytes[105] = 0x10;
      writeFileSync(file, bytes);
    },
  };
  for (const [what, damage] of Object.entries(damages)) {
    test(`one that ${what} is refused with the steps, and following the export's brings every entry back from an earlier export`, async () => {
      await index();
      declare();
      await ok("knowledge", "export", "--out", "kept.json");
      const kept = readFileSync(path.join(repo, "kept.json"), "utf8");
      const file = graphFile();
      damage(file);
      const damaged = readFileSync(file);
      let steps: string[] = [];
      for (const args of [["knowledge", "import", "kept.json"], ["index", "--strategy", "name-based"], ["index", "--strategy", "name-based", "--force"], ["knowledge", "export"], ["knowledge", "export", "--out", "kept.json"]]) {
        const run = await cg(...args);
        expect(run).toMatchObject({ code: 1, out: "" });
        steps = args[1] === "export" ? expectExportSteps(run.err) : (expectSteps(run.err), []);
        expect(readFileSync(file).equals(damaged)).toBe(true);
        expect(readFileSync(path.join(repo, "kept.json"), "utf8")).toBe(kept);
      }
      await follow(steps, "unused", "kept.json");
      expect(readFileSync(`${file}.aside`).equals(damaged)).toBe(true);
      expect(await ok("knowledge", "export")).toBe(kept.trimEnd());
    });
  }

  test("with a derived table damaged, following the steps brings every entry back with no earlier export", async () => {
    await index();
    declare();
    const text = await ok("knowledge", "export");
    const page = rootPage("symbols");
    writeFileSync(graphFile(), overwritePage(settledGraph(), page));
    const run = await cg("index", "--strategy", "name-based", "--force");
    expect(run).toMatchObject({ code: 1, out: "" });
    await follow(expectSteps(run.err), "saved.json", "saved.json");
    expect(await ok("knowledge", "export")).toBe(text);
  });

  test("each read, diff and tool gives the steps on a damaged graph, and so does each write", async () => {
    await index();
    declare();
    const text = await ok("knowledge", "export");
    const bytes = settledGraph();
    for (const table of ["symbols", "files", "dirs"]) overwritePage(bytes, rootPage(table));
    writeFileSync(graphFile(), bytes);
    const at = ["--strategy", "name-based"];
    for (const args of [["map"], ["symbol", "chargeCard"], ["find", "chargeCard"], ["diff", "HEAD", "HEAD", ...at], ["diff", "HEAD", "HEAD", "--json", ...at], ["concept", "set", "new", "--kind", "rule", "--body", "x", "--anchor", "src/pay/charge.ts#chargeCard"]]) {
      const run = await cg(...args);
      expect({ args, code: run.code, out: run.out }).toEqual({ args, code: 1, out: "" });
      expectSteps(run.err);
    }
    for (const [name, args] of [["code_graph_map", {}], ["code_graph_symbol", { name: "chargeCard" }], ["code_graph_diff", { base: "HEAD", candidate: "HEAD", strategy: "name-based" }]] as const) {
      const answer = await new GraphSession(repo).call(name, args);
      expect({ name, isError: answer.isError }).toEqual({ name, isError: true });
      expect(stepsOf((answer.content[0] as { text: string }).text).map((step) => /`code-graph (\w+(?: \w+)?)/.exec(step)?.[1])).toEqual(["knowledge export", undefined, "index", "knowledge import"]);
      // A graph file a host names is no command's to export or build.
      const named = path.join(repo, "host.db");
      cpSync(graphFile(), named);
      const hosts = await new GraphSession(repo, { db: named, layer: "checkout:main" }).call("code_graph_map", {});
      const said = (hosts.content[0] as { text: string }).text;
      expect(said).toContain(`The code graph file ${named} is damaged.`);
      expect(stepsOf(said)).toHaveLength(3);
      expect(said).not.toContain("`code-graph");
    }
    expect(await ok("knowledge", "export")).toBe(text);
  });

  for (const [what, byte] of [["text that is no UTF-8", 0xa5], ["text that is no JSON", 0x7a]] as const) {
    test(`a forced index gives the steps when a cached parse holds ${what}`, async () => {
      await index();
      declare();
      settledGraph();
      const text = await ok("knowledge", "export");
      const db = openSqlite(graphFile());
      // The bytes of the parse alone, as a write past SQLite would change them.
      db.run("UPDATE parsed SET extraction = CAST(? || CAST(substr(extraction, 9) AS BLOB) AS TEXT) WHERE extraction IS NOT NULL", [Buffer.alloc(8, byte)]);
      db.close();
      const run = await cg("index", "--strategy", "name-based", "--force");
      expect(run).toMatchObject({ code: 1, out: "" });
      await follow(expectSteps(run.err), "saved.json", "saved.json");
      expect(await ok("knowledge", "export")).toBe(text);
    });
  }

  for (const version of [1, 16, 20, 22, GRAPH_SCHEMA_VERSION - 1]) {
    test(`one of schema ${version} is exported as it is, damaged elsewhere or not, and damage in a declared table fails whole`, async () => {
      onGraph(() => {});
      const file = graphFile();
      makeOldGraph(file, version);
      const db = openSqlite(file);
      db.run(`INSERT INTO areas (id, name, purpose, include, exclude, builtin, status, file_count, written_count, created_by, updated_by, created_at, updated_at) VALUES ('A1', 'billing', 'Bills.', '["src/**"]', '[]', 0, 'ok', 0, 0, '"a"', '"a"', 't', 't')`);
      if (version >= 20) db.run("INSERT INTO area_placements (area_id, ordinal, path, qualified_name, present) VALUES ('A1', 0, 'src/b.py', 'q1', 1)");
      if (version >= 22) db.run(`INSERT INTO databases (id, name, purpose, include, exclude, created_by, updated_by, created_at, updated_at) VALUES ('D1', 'shop', 'Orders.', '["db"]', '[]', '"a"', '"a"', 't', 't')`);
      const page = (table: string) => (db.query("SELECT rootpage FROM sqlite_master WHERE name = ?").get(table) as { rootpage: number }).rootpage;
      const [symbols, areas] = [page("symbols"), page("areas")];
      db.query("PRAGMA wal_checkpoint(TRUNCATE)").all();
      db.close();
      for (const side of ["-wal", "-shm"]) rmSync(`${file}${side}`, { force: true });
      const text = await ok("knowledge", "export");
      const given = JSON.parse(text);
      expect(given.areas.find((a: { name: string }) => a.name === "billing").placements).toEqual(version >= 20 ? [{ path: "src/b.py", qualifiedName: "q1" }] : []);
      expect(given.databases.map((d: { name: string }) => d.name)).toEqual(version >= 22 ? ["shop"] : []);
      const whole = readFileSync(file);
      const damaged = overwritePage(Buffer.from(whole), symbols);
      writeFileSync(file, damaged);
      expect(await ok("knowledge", "export")).toBe(text);
      expect(readFileSync(file).equals(damaged)).toBe(true);
      writeFileSync(file, overwritePage(Buffer.from(whole), areas));
      const run = await cg("knowledge", "export");
      expect(run).toMatchObject({ code: 1, out: "" });
      expectExportSteps(run.err);
    });
  }

  test("--repo is in every step's command", async () => {
    writeFileSync(path.join(repo, "in.json"), JSON.stringify(EXPORTED));
    mkdirSync(path.join(repo, ".code-graph"));
    writeFileSync(graphFile(), "no graph at all\n".repeat(400));
    const run = await cg("knowledge", "import", "in.json", "--repo", repo);
    expect(run.err.match(/`code-graph [^`]+`/g)).toEqual([`\`code-graph knowledge export --repo ${repo} --out <a new file>\``, `\`code-graph index --repo ${repo}\``, `\`code-graph knowledge import --repo ${repo} <file>\``]);
  });

  test("whichever page is damaged, an export gives every entry or fails whole, also after a command that stopped on the damage", async () => {
    await index();
    declare();
    // Longer than a page, so its end is on pages that hold nothing but text.
    onGraph((db) => upsertConcept(db, PLANNER, { name: "Long", kind: "rule", body: "é ".repeat(PAGE), anchors: [{ path: "src/utils.ts", qualifiedName: "" }] }, { repoDir: repo, commit }));
    const text = `${await ok("knowledge", "export")}\n`;
    const whole = settledGraph();
    const count = whole.length / PAGE;
    const binary = ensureCliBinary();
    const copies = mkdtempSync(path.join(tmpdir(), "code-graph-pages-"));
    const outcomes = { exported: 0, refused: 0, stopped: 0 };
    const sweep = async (page: number) => {
      const copy = path.join(copies, String(page));
      cpSync(repo, copy, { recursive: true });
      writeFileSync(path.join(copy, ".code-graph", "graph.db"), overwritePage(Buffer.from(whole), page));
      const run = async (...args: string[]) => {
        const done = Bun.spawn([binary, ...args], { cwd: copy, stdout: "ignore", stderr: "pipe" });
        const [err, code] = await Promise.all([new Response(done.stderr).text(), done.exited]);
        return { code, err };
      };
      const before = await run("knowledge", "export", "--out", "before.json");
      const built = await run("index", "--strategy", "name-based", "--force");
      const after = await run("knowledge", "export", "--out", "after.json");
      if (built.code !== 0) {
        outcomes.stopped++;
        expect({ page, steps: stepsOf(built.err).length }).toEqual({ page, steps: 4 });
      }
      for (const [name, { code, err }] of [["before.json", before], ["after.json", after]] as const) {
        const out = path.join(copy, name);
        if (code === 0) expect({ page, name, whole: readFileSync(out, "utf8") === text }).toEqual({ page, name, whole: true });
        else expect({ page, name, steps: stepsOf(err).length, written: existsSync(out) }).toEqual({ page, name, steps: 3, written: false });
      }
      expect({ page, code: after.code }).toEqual({ page, code: before.code });
      outcomes[before.code === 0 ? "exported" : "refused"]++;
      rmSync(copy, { recursive: true });
    };
    try {
      let next = 1;
      const worker = async () => {
        while (next <= count) await sweep(next++);
      };
      await Promise.all(Array.from({ length: 6 }, worker));
    } finally {
      rmSync(copies, { recursive: true, force: true });
    }
    expect(outcomes.exported + outcomes.refused).toBe(count);
    // Each of the five declared tables and the long text has a page; most of the file is elsewhere.
    expect(outcomes.refused).toBeGreaterThan(5);
    expect(outcomes.exported).toBeGreaterThan(outcomes.refused);
    expect(outcomes.stopped).toBeGreaterThan(5);
  });

  test("damage in the indexes of the declared tables loses no entry", async () => {
    await index();
    declare();
    const text = await ok("knowledge", "export");
    const indexes = onGraph((db) => db.query("SELECT rootpage FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('areas', 'area_placements', 'concepts', 'concept_anchors', 'databases')").all() as { rootpage: number }[]);
    expect(indexes.length).toBeGreaterThan(5);
    const bytes = settledGraph();
    for (const { rootpage } of indexes) overwritePage(bytes, rootpage);
    writeFileSync(graphFile(), bytes);
    expect(await ok("knowledge", "export")).toBe(text);
  });

  test("a declared table whose page reads as an empty one is damage, not a graph with fewer entries", async () => {
    await index();
    declare();
    for (const table of ["concepts", "concept_anchors", "area_placements", "databases", "areas"]) {
      const start = (rootPage(table) - 1) * PAGE;
      const bytes = settledGraph();
      const whole = Buffer.from(bytes);
      bytes.fill(0, start, start + PAGE);
      bytes[start] = 0x0d;
      bytes[start + 5] = PAGE >> 8;
      writeFileSync(graphFile(), bytes);
      const run = await cg("knowledge", "export", "--out", "out.json");
      expect(run).toMatchObject({ code: 1, out: "" });
      expectExportSteps(run.err);
      expect(existsSync(path.join(repo, "out.json"))).toBe(false);
      for (const side of ["-wal", "-shm"]) rmSync(`${graphFile()}${side}`, { force: true });
      writeFileSync(graphFile(), whole);
    }
  });

  describe("a failure that is no damage gets no steps, whatever it quotes", () => {
    const expectNoSteps = (run: { code: number; err: string }, says: string) => {
      expect(run.code).toBe(1);
      expect(run.err).toContain(says);
      expect(run.err).not.toContain("is damaged");
      expect(stepsOf(run.err)).toEqual([]);
    };

    test("names in the words SQLite uses", async () => {
      await index();
      for (const parent of ["no such table", "database disk image is malformed", "file is not a database", "malformed database schema"]) {
        write({ formatVersion: 1, areas: [{ name: "child", purpose: "", include: ["src/**"], parent }] });
        expectNoSteps(await cg("knowledge", "import", "in.json"), parent);
      }
      write("[]");
      expectNoSteps(await cg("knowledge", "import", "in.json"), "nothing was imported");
      expectNoSteps(await cg("index", "--ref", "no such table"), "no such table names no commit");
    });

    test("a locked graph", async () => {
      await index();
      settledGraph();
      const holder = openSqlite(graphFile());
      try {
        holder.run("PRAGMA locking_mode = EXCLUSIVE");
        holder.run("BEGIN EXCLUSIVE");
        holder.run("UPDATE areas SET purpose = purpose");
        expectNoSteps(await cg("knowledge", "export"), "locked");
      } finally {
        holder.close();
      }
    });

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("no permission", async () => {
      await index();
      settledGraph();
      write(EXPORTED);
      chmodSync(graphFile(), 0o000);
      try {
        for (const args of [["knowledge", "export"], ["knowledge", "import", "in.json"], ["index", "--strategy", "name-based"]]) expectNoSteps(await cg(...args), "unable to open database file");
      } finally {
        chmodSync(graphFile(), 0o644);
      }
    });

    test("a newer schema, and a file that is no graph yet", async () => {
      mkdirSync(path.join(repo, ".code-graph"));
      openSqlite(graphFile()).close();
      expectNoSteps(await cg("knowledge", "export"), "has schema 0");
      await index();
      const db = openSqlite(graphFile());
      db.run(`PRAGMA user_version = ${GRAPH_SCHEMA_VERSION + 1}`);
      db.close();
      write(EXPORTED);
      for (const args of [["knowledge", "export"], ["knowledge", "import", "in.json"], ["index", "--strategy", "name-based"]]) expectNoSteps(await cg(...args), `schema ${GRAPH_SCHEMA_VERSION + 1}`);
    });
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
      const onGraphFile = <T>(work: (db: ReturnType<typeof openSqlite>) => T): T => {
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
