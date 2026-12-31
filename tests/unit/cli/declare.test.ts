// `code-graph area`, `concept` and `database`: in a repo the command line alone indexed, `set` adds
// and replaces an entry by name and `remove` drops it, and the reads and `list` show the result. Each refusal of
// the library's writes exits 1 and leaves the declared rows as they were, and a wrong option exits 2.
// Nothing is written but graph.db, a host's graph is checked against the host's `base`, and
// `code-graph mcp` gains no tool. Each runs the Rust binary (tests/unit/rust-cli.ts).
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "../rust-cli.ts";
import { BASE_LAYER, buildLayer, GRAPH_SCHEMA_VERSION, graphDbPath, listConcepts, listDatabases, openGraphDb, openGraphDbReadOnly, upsertArea, upsertConcept } from "../../../src/index.ts";
import { GraphSession, TOOLS } from "../../../src/mcp/index.ts";
import { git } from "../../lib/git.ts";
import { openSqlite } from "../../lib/graph-file.ts";
import { commitFiles, gitRepo } from "../../lib/project.ts";
import { MAIN_LAYER } from "../../lib/values.ts";

setDefaultTimeout(30_000);

const FILES = {
  "src/shop.ts": "export function total(): number {\n  return 1;\n}\nexport class Cart {\n  add(): void {}\n}\n",
  "src/login.ts": "export function login(): void {}\n",
  "db/shop.sql": "CREATE TABLE orders (id INTEGER PRIMARY KEY);\n",
  "db/audit.sql": "CREATE TABLE events (id INTEGER PRIMARY KEY);\n",
  "docs/design.md": "# Design\n\n## Checkout steps\n\nCharge, then save.\n",
};

let scratch: string;
let repo: string;
let commit: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-declare-")));
  repo = path.join(scratch, "shop");
  commit = gitRepo(repo, FILES);
});

afterEach(() => rmSync(scratch, { recursive: true, force: true }));

type Run = { code: number; out: string; err: string };

async function cg(args: string[], cwd = repo): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** Runs a command that must succeed and answers what it printed. */
async function ok(...args: string[]): Promise<string> {
  const run = await cg(args);
  expect(run).toMatchObject({ code: 0, err: "" });
  return run.out;
}

const json = async (...args: string[]) => JSON.parse(await ok(...args, "--json"));
const index = (...more: string[]) => ok("index", "--strategy", "name-based", ...more);

/** Every declared row, with its id, times and authors. */
function declared(): unknown[][] {
  const db = openGraphDbReadOnly(repo)!;
  try {
    return ["areas", "area_placements", "concepts", "concept_anchors", "databases"].map((table) => db.query(`SELECT * FROM ${table} ORDER BY 1, 2`).all());
  } finally {
    db.close();
  }
}

/** Runs a command that must be refused with `code`, saying `says`, and must change no declared row. */
async function refused(code: number, says: string, ...args: string[]): Promise<void> {
  const before = declared();
  const run = await cg(args);
  expect(run).toMatchObject({ code, out: "" });
  expect(run.err).toContain(says);
  expect(declared()).toEqual(before);
}

const SHOP = ["area", "set", "shop", "--purpose", "The shop."];
const CHECKOUT = ["concept", "set", "checkout", "--kind", "flow", "--body", "Total, then save."];
const ORDERS = ["database", "set", "orders", "--purpose", "The orders."];

describe("code-graph area", () => {
  /** The areas `find` shows on the file. */
  const areasOf = async (file: string): Promise<string[]> => (await json("find", file)).hits[0].areas;

  test("set adds and replaces an area, find shows it, and remove drops it", async () => {
    await index();
    expect(await ok(...SHOP, "--include", "src/**", "--exclude", "src/login.ts")).toBe(`Added area shop: 1 file; checked against the layer ${MAIN_LAYER} at ${commit.slice(0, 12)}.`);
    expect(await areasOf("src/shop.ts")).toEqual(["shop"]);
    expect(await areasOf("src/login.ts")).toEqual([]);
    expect(await ok("find", "src/shop.ts")).toContain("[shop]");
    expect(await ok(...SHOP, "--include", "src/**")).toStartWith("Replaced area shop: 2 files;");
    expect(await areasOf("src/login.ts")).toEqual(["shop"]);
    expect(await ok("area", "remove", "shop")).toBe("Removed area shop.");
    expect(await areasOf("src/shop.ts")).toEqual([]);
  });

  test("--json prints the area as code_graph_area_list gives it, and the name removed", async () => {
    await index();
    const written = await json(...SHOP, "--include", "src/**", "--place", "src/login.ts#login", "--place", "src/shop.ts#Cart.add");
    expect(written).toMatchObject({ name: "shop", files: 2, placed: 2, symbols: [{ path: "src/login.ts", name: "login" }, { path: "src/shop.ts", name: "Cart.add" }] });
    const listed = JSON.parse(((await new GraphSession(repo).call("code_graph_area_list", {})).content[0] as { text: string }).text);
    expect(listed.areas).toContainEqual(written);
    expect(await json("area", "remove", "shop")).toEqual({ removed: "shop" });
  });

  test("a replaced area keeps its placements without --place, and has the given ones with it; its parent and excludes are as given", async () => {
    await index();
    await ok("area", "set", "code", "--purpose", "All code.", "--include", "src/**");
    await ok(...SHOP, "--include", "src/shop.ts", "--parent", "code", "--place", "src/login.ts#login");
    const kept = await json(...SHOP, "--include", "db/**");
    expect(kept).toMatchObject({ parent: null, include: ["db/**"], symbols: [{ path: "src/login.ts", name: "login" }] });
    expect((await json(...SHOP, "--place", "src/shop.ts#total")).symbols).toEqual([{ path: "src/shop.ts", name: "total" }]);
  });

  test("list shows each area with its declared fields and the files in none, and not a removed one", async () => {
    await index();
    const none = await ok("area", "list");
    expect(none).toContain("tests  (built in, ");
    expect(none).toContain("No area is declared; add one with `code-graph area set <name>");
    expect(none).toContain("Files in no area: 5\n  db/audit.sql\n");

    await ok("area", "set", "code", "--purpose", "All code.", "--include", "src/**");
    await ok(...SHOP, "--include", "src/**", "--include", "db/**", "--exclude", "db/audit.sql", "--parent", "code", "--place", "src/login.ts#login");
    const listed = await ok("area", "list");
    expect(listed).toContain("code  (ok, 2 files)\n  All code.\n  include: src/**\n");
    expect(listed).toContain("shop  (ok, 3 files)\n  The shop.\n  include: src/**, db/**\n  exclude: db/audit.sql\n  parent: code\n  - src/login.ts#login\n");
    expect(listed).toEndWith("Files in no area: 2\n  db/audit.sql\n  docs/design.md");
    expect(listed).not.toContain("No area is declared");

    await ok("area", "remove", "shop");
    expect(await ok("area", "list")).not.toContain("shop  (");
    expect((await json("area", "list")).areas.map((area: { name: string }) => area.name)).toEqual(["tests", "code"]);
  });

  test("list says why an area is broken, which placement is gone, and how many more files are in no area", async () => {
    await index();
    await ok(...SHOP, "--include", "src/shop.ts", "--place", "src/login.ts#login");
    const more = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`more/f${i}.ts`, "export {};\n"]));
    commitFiles(repo, { "src/login.ts": "export function signIn(): void {}\n", ...more }, "rename");
    await index();
    const listed = await ok("area", "list");
    expect(listed).toMatch(/^shop  \(broken, 1 file\)\n  status: .*login/m);
    expect(listed).toContain("  - src/login.ts#login  gone");
    const { unplaced } = await json("area", "list");
    expect(unplaced.files).toHaveLength(50);
    expect(listed).toEndWith(`  …and ${unplaced.count - 50} more`);
  });

  test("list --json equals the answer of code_graph_area_list", async () => {
    await index();
    const tool = async () => JSON.parse(((await new GraphSession(repo).call("code_graph_area_list", {})).content[0] as { text: string }).text);
    expect(await json("area", "list")).toEqual(await tool());
    await ok(...SHOP, "--include", "src/shop.ts", "--place", "src/login.ts#login");
    expect(await json("area", "list")).toEqual(await tool());
  });

  test("concept list, with no concept declared, names concept set, and gaps still lists the files", async () => {
    await index();
    const none = "No concept is declared; add one with `code-graph concept set <name>";
    expect(await ok("concept", "list")).toContain(none);
    const gaps = await ok("concept", "list", "--gaps", "files");
    expect(gaps).toContain(none);
    expect(gaps).toContain("\n  src/shop.ts");
  });

  test("edges, with no area declared, names area set", async () => {
    await index();
    const said = await ok("edges");
    expect(said).toContain("Declare an area with `code-graph area set <name>");
    expect(said).not.toContain("only reads");
  });

  test("each refusal of the write exits 1 and changes nothing", async () => {
    await index();
    await ok(...SHOP, "--include", "src/**");
    await ok("area", "set", "cart", "--purpose", "x", "--include", "src/shop.ts", "--parent", "shop");
    const set = (...more: string[]) => ["area", "set", "new", "--purpose", "x", ...more];
    await refused(1, `these patterns match no file of the layer ${MAIN_LAYER}: nowhere/**`, ...set("--include", "src/**", "--include", "nowhere/**"));
    await refused(1, "no area none to nest under", ...set("--include", "src/**", "--parent", "none"));
    await refused(1, "one level deep", ...set("--include", "src/**", "--parent", "cart"));
    await refused(1, "these symbols are not in", ...set("--place", "src/shop.ts#nope"));
    await refused(1, "needs at least one pattern", ...set());
    await refused(1, "would hold no file", ...set("--include", "src/**", "--exclude", "src/**"));
    await refused(1, "has areas nested in it (cart)", "area", "remove", "shop");
    await refused(1, "built in and cannot be removed", "area", "remove", "tests");
    await refused(1, "no area new in the code graph; the areas it has: cart, shop, tests", "area", "remove", "new");
  });
});

describe("an entry whose name starts or ends with a space", () => {
  test("is refused when new, and one the graph holds is replaced and removed", async () => {
    await index();
    const db = openGraphDb(repo);
    const actor = { kind: "human" } as const;
    const area = (name: string) => upsertArea(db, actor, { name, purpose: "x", include: ["src/**"], exclude: [] }, commit);
    const concept = (name: string) => upsertConcept(db, actor, { name, kind: "rule", body: "x", anchors: [{ path: "src/shop.ts", qualifiedName: "" }] }, { repoDir: repo, commit });
    try {
      for (const name of [" shop", "shop ", "\tshop", " "]) {
        const says = name.trim() === "" ? "must not be blank" : "must not start or end with white space";
        expect(area(name)).toEqual({ reason: expect.stringContaining(says) });
        expect(concept(name)).toMatchObject({ concept: null, missing: [], reason: expect.stringContaining(says) });
      }
      expect(listConcepts(db)).toEqual([]);
      // As a version that took such names left them.
      expect(area("shop")).toHaveProperty("area");
      expect(concept("shop").concept).not.toBeNull();
      for (const table of ["areas", "concepts"]) db.run(`UPDATE ${table} SET name = ' shop ' WHERE name = 'shop'`);
      expect(area(" shop ")).toHaveProperty("area");
      expect(concept(" shop ").concept).not.toBeNull();
    } finally {
      db.close();
    }
    const spaced = (args: string[]) => args.map((arg) => (arg === "shop" || arg === "checkout" ? " shop " : arg));
    expect(await ok(...spaced(SHOP), "--include", "src/shop.ts")).toStartWith("Replaced area  shop : 1 file;");
    expect(await ok(...spaced(CHECKOUT), "--anchor", "src/shop.ts")).toStartWith("Replaced concept  shop : a flow");
    // With no entry of that very name, the spaces are left out, as before.
    expect(await ok("area", "set", " login ", "--purpose", "x", "--include", "src/login.ts")).toStartWith("Added area login:");
    expect(await ok("area", "remove", "login ")).toBe("Removed area login.");
    expect(await ok("area", "remove", " shop ")).toBe("Removed area  shop .");
    expect(await ok("concept", "remove", " shop ")).toBe("Removed concept  shop .");
  });
});

describe("code-graph concept", () => {
  /** The concepts `scope` shows for the file. */
  const conceptsOn = async (file: string): Promise<string[]> => (await json("scope", "--anchor", file)).concepts.map((c: { name: string }) => c.name);

  test("set adds and replaces a concept, scope shows it, and remove drops it with its anchors", async () => {
    await index();
    const added = await json(...CHECKOUT, "--anchor", "src/shop.ts#total", "--anchor", "db/shop.sql", "--design-page", "docs/design.md#checkout-steps");
    expect(added).toMatchObject({ kind: "flow", status: "verified", checkedSha: commit, designPage: "docs/design.md#checkout-steps", anchors: [{ path: "src/shop.ts", qualifiedName: "total" }, { path: "db/shop.sql", qualifiedName: "" }] });
    expect(await conceptsOn("src/shop.ts")).toEqual(["checkout"]);
    expect(await ok("scope", "--anchor", "src/shop.ts")).toContain("checkout");
    expect(await ok("concept", "set", "checkout", "--kind", "rule", "--body", "x", "--anchor", "src/login.ts")).toStartWith("Replaced concept checkout: a rule with 1 anchor;");
    expect(await conceptsOn("src/shop.ts")).toEqual([]);
    expect(await conceptsOn("src/login.ts")).toEqual(["checkout"]);
    expect(await ok("concept", "remove", "checkout")).toBe("Removed concept checkout.");
    expect(await conceptsOn("src/login.ts")).toEqual([]);
    expect(declared().slice(2, 4)).toEqual([[], []]);
  });

  test("each refusal of the write exits 1 and changes nothing", async () => {
    await index();
    await refused(1, "no concept checkout in the code graph; it has no concepts", "concept", "remove", "checkout");
    await ok(...CHECKOUT, "--anchor", "src/shop.ts");
    await refused(1, `these anchors name no file or symbol of the layer ${MAIN_LAYER}: src/shop.ts#nope, gone.ts`, ...CHECKOUT, "--anchor", "src/shop.ts#nope", "--anchor", "gone.ts");
    await refused(1, "no file docs/none.md", ...CHECKOUT, "--anchor", "src/shop.ts", "--design-page", "docs/none.md");
    await refused(1, "no heading #none in docs/design.md", ...CHECKOUT, "--anchor", "src/shop.ts", "--design-page", "docs/design.md#none");
    await refused(1, "the concepts it has: checkout", "concept", "remove", "check");
  });
});

describe("code-graph database", () => {
  /** The databases the package lists. */
  function databases() {
    const db = openGraphDbReadOnly(repo)!;
    try {
      return listDatabases(db);
    } finally {
      db.close();
    }
  }

  test("set adds and replaces a named database, the package lists it as --json gave it, and remove drops it", async () => {
    await index();
    const added = await json(...ORDERS, "--include", "db/**", "--exclude", "db/audit.sql");
    expect(added).toMatchObject({ name: "orders", purpose: "The orders.", include: ["db/**"], exclude: ["db/audit.sql"] });
    expect(databases()).toEqual([added]);
    expect(await ok(...ORDERS, "--include", "db/shop.sql")).toStartWith("Replaced database orders: the statements in db/shop.sql;");
    expect(databases()).toMatchObject([{ id: added.id, include: ["db/shop.sql"], exclude: [] }]);
    expect(await ok("database", "remove", "orders")).toBe("Removed database orders.");
    expect(databases()).toEqual([]);
  });

  test("list shows each named database with its declared fields, and not a removed one", async () => {
    await index();
    expect(await ok("database", "list")).toContain("No named database is declared; add one with `code-graph database set <name>");
    expect((await json("database", "list")).databases).toEqual([]);
    await ok(...ORDERS, "--include", "db/**", "--exclude", "db/audit.sql");
    await ok("database", "set", "audit", "--purpose", "The log.", "--include", "db/audit.sql");
    expect(await ok("database", "list")).toEndWith("\naudit\n  The log.\n  include: db/audit.sql\norders\n  The orders.\n  include: db/**\n  exclude: db/audit.sql");
    expect((await json("database", "list")).databases).toEqual(databases());
    await ok("database", "remove", "orders");
    expect(await ok("database", "list")).not.toContain("orders");
  });

  test("each refusal of the write exits 1 and changes nothing", async () => {
    await index();
    await ok(...ORDERS, "--include", "db/**");
    await refused(1, "would both hold db/audit.sql", "database", "set", "audit", "--purpose", "x", "--include", "db/audit.sql");
    await refused(1, "needs at least one pattern", "database", "set", "audit", "--purpose", "x");
    await refused(1, "the named databases it has: orders", "database", "remove", "audit");
  });
});

test("a wrong command line exits 2 with the command's usage and changes nothing", async () => {
  await index();
  const cases: [string, string[]][] = [
    ["area needs a subcommand: list, set or remove", ["area"]],
    ["concept has no subcommand drop", ["concept", "drop", "x"]],
    ["database has no subcommand drop", ["database", "drop", "x"]],
    ["area list takes no arguments, got shop", ["area", "list", "shop"]],
    ["Unknown option '--purpose'", ["database", "list", "--purpose", "x"]],
    ["area set takes one name", ["area", "set", "--purpose", "x"]],
    ["area set takes one name", ["area", "set", "two", "names", "--purpose", "x"]],
    ["Unknown option '--colour'", [...SHOP, "--colour", "red"]],
    ["area set needs --purpose", ["area", "set", "shop", "--include", "src/**"]],
    ["--place takes <path#Qualified.name>, got src/shop.ts", [...SHOP, "--place", "src/shop.ts"]],
    ["--kind must be flow or rule, got idea", ["concept", "set", "x", "--kind", "idea", "--body", "x", "--anchor", "src/shop.ts"]],
    ["concept set needs --body", ["concept", "set", "x", "--kind", "flow", "--body", " ", "--anchor", "src/shop.ts"]],
    ["concept set needs at least one --anchor", CHECKOUT],
    ["Unknown option '--force'", ["database", "remove", "orders", "--force"]],
  ];
  for (const [says, args] of cases) {
    await refused(2, says, ...args);
    expect((await cg(args)).err).toContain(`code-graph ${args[0]} set <name>`);
  }
  for (const command of ["area", "concept", "database"]) {
    for (const args of [[command, "--help"], [command, "list", "--help"], [command, "set", "--help"], [command, "remove", "-h"]]) expect(await ok(...args)).toMatch(new RegExp(`^Usage:[^]* code-graph ${command} set <name>`));
  }
});

test("with no graph built, each command says to run index first and makes none", async () => {
  for (const args of [[...SHOP, "--include", "src/**"], ["area", "list"], ["concept", "remove", "x"], [...ORDERS, "--include", "db/**"], ["database", "list"]]) {
    const run = await cg(args);
    expect(run).toMatchObject({ code: 1, out: "" });
    expect(run.err).toContain(`no code graph of ${repo} yet; run \`code-graph index\` to build it`);
  }
  expect(existsSync(path.join(repo, ".code-graph"))).toBe(false);
});

test("the entries are written to graph.db alone, survive an index, and add no MCP tool that writes", async () => {
  await index();
  // SQLite's own -wal and -shm files come and go beside graph.db.
  const files = () => readdirSync(path.dirname(graphDbPath(repo))).filter((name) => !/^graph\.db-(wal|shm)$/.test(name)).sort();
  expect(files()).toEqual([".gitignore", "graph.db"]);
  await ok(...SHOP, "--include", "src/**");
  await ok(...CHECKOUT, "--anchor", "src/shop.ts");
  await ok(...ORDERS, "--include", "db/**");
  expect(git(repo, "status", "--porcelain")).toBe("");
  expect(files()).toEqual([".gitignore", "graph.db"]);
  commitFiles(repo, { "src/more.ts": "export const more = 1;\n" }, "more");
  await index();
  expect(declared().map((rows) => rows.length)).toEqual([2, 0, 1, 1, 1]);
  const names = new GraphSession(repo).listTools().map((tool) => tool.name);
  expect(names.filter((name) => !(name in TOOLS))).toEqual([]);
  expect(names.filter((name) => /set|remove|database/.test(name))).toEqual([]);
});

describe("in a graph a host program marked as its own", () => {
  /** Opens the graph as a host does, which marks it, and builds the host's `base` at the first commit. */
  async function hostBuilds(): Promise<void> {
    const db = openGraphDb(repo, null, { program: "acme" });
    try {
      await buildLayer(db, repo, commit, BASE_LAYER, { strategy: "name-based" });
    } finally {
      db.close();
    }
  }

  test("a write is checked against the host's base, not the checkout, and the host reads it", async () => {
    await hostBuilds();
    commitFiles(repo, { "src/more.ts": "export const more = 1;\n" }, "more");
    await index();
    await refused(1, "these patterns match no file of the base branch: src/more.ts", ...SHOP, "--include", "src/more.ts");
    expect(await ok(...CHECKOUT, "--anchor", "src/shop.ts")).toEndWith(`checked against the base branch at ${commit.slice(0, 12)}.`);
    const db = openGraphDb(repo, null, { program: "acme" });
    try {
      expect(listConcepts(db).map((concept) => concept.name)).toEqual(["checkout"]);
    } finally {
      db.close();
    }
  });

  test("one of an older schema is refused, as index refuses it, and not upgraded", async () => {
    await hostBuilds();
    const older = GRAPH_SCHEMA_VERSION - 1;
    const version = (set?: number) => {
      const db = openSqlite(graphDbPath(repo));
      try {
        if (set !== undefined) db.run(`PRAGMA user_version = ${set}`);
        return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
      } finally {
        db.close();
      }
    };
    version(older);
    const run = await cg([...SHOP, "--include", "src/**"]);
    expect(run.code).toBe(1);
    expect(run.err).toContain("is used by a host program and has schema");
    expect(version()).toBe(older);
  });
});
