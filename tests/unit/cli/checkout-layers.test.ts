// The layers of one graph file that a host and the `code-graph` command share: `index` writes the
// layer of the checkout it runs in, never a host's `base`; a host's open for write marks the file,
// and the command then never upgrades it under the host; a read with no layer named takes the one
// at the commit asked about; `index` drops only the layers of worktrees git no longer lists; and the
// declared areas, concepts and databases keep what a host's `base` says of them.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "../rust-cli.ts";
import { BASE_LAYER, buildLayer, dropLayer, EXTRACTOR_VERSION, GRAPH_SCHEMA_VERSION, graphDbPath, listAreas, openGraphDb, unplacedFiles, upsertArea, upsertConcept, upsertDatabase } from "../../../src/index.ts";
import { GraphSession } from "../../../src/mcp/index.ts";
import { git } from "../../lib/git.ts";
import { openSqlite } from "../../lib/graph-file.ts";
import { commitFiles, gitRepo, RECORD_IGNORE } from "../../lib/project.ts";
import { MAIN_LAYER } from "../../lib/values.ts";

setDefaultTimeout(30_000);

const HUMAN = { kind: "human" } as const;
const BY_NAME = ["--strategy", "name-based"];

let scratch: string;
let repo: string;
let first: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-layers-")));
  repo = path.join(scratch, "shop");
  first = gitRepo(repo, {
    ".gitignore": RECORD_IGNORE,
    "src/shop.ts": "export function total(): number {\n  return 1;\n}\n",
    "tests/shop.test.ts": "export function totalTest(): number {\n  return 1;\n}\n",
    "db/schema.sql": "CREATE TABLE orders (id INTEGER PRIMARY KEY);\n",
  });
});

afterEach(() => rmSync(scratch, { recursive: true, force: true }));

type Run = { code: number; out: string; err: string };

async function cg(args: string[], cwd = repo, env: Record<string, string> = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd, env });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** Runs `index` by name with --json and answers what it printed. */
async function index(cwd = repo, ...more: string[]): Promise<Record<string, unknown>> {
  const run = await cg(["index", ...BY_NAME, "--json", ...more], cwd);
  expect(run.err).toBe("");
  expect(run.code).toBe(0);
  return JSON.parse(run.out);
}

/** Runs `body` on the graph as the package opens it with no program named, which marks nothing. */
const withDb = <T>(body: (db: Database) => T | Promise<T>, top = repo): Promise<T> => openedBy(undefined, body, top);

/** Runs `body` on the graph as a host that names itself opens it, which marks the graph. */
const asHost = <T>(body: (db: Database) => T | Promise<T>, top = repo): Promise<T> => openedBy("tmb", body, top);

async function openedBy<T>(program: string | undefined, body: (db: Database) => T | Promise<T>, top: string): Promise<T> {
  const db = openGraphDb(top, null, { program });
  try {
    return await body(db);
  } finally {
    db.close();
  }
}

/** Builds `layer` at `commit` as a host does, through the package. */
const hostBuilds = (commit: string, layer = BASE_LAYER, top = repo) => withDb((db) => buildLayer(db, top, commit, layer, { strategy: "name-based" }), top);

const layers = (top = repo): Promise<string[]> => withDb((db) => (db.query("SELECT layer FROM layers ORDER BY layer").all() as { layer: string }[]).map((l) => l.layer), top);

/** Every row of `layer`, in every table that has layers. */
function rowsOf(db: Database, layer: string): Record<string, unknown[]> {
  const tables = ["layers", "dirs", "files", "symbols", "edges", "may_edges", "table_shapes", "shape_columns", "shape_foreign_keys"];
  return Object.fromEntries(tables.map((table) => [table, db.query(`SELECT rowid AS row_id, * FROM ${table} WHERE layer = ? ORDER BY rowid`).all(layer)]));
}

/** Every declared row: the areas, concepts and databases with what was said of each. */
const declared = (db: Database): unknown[][] =>
  ["areas", "area_placements", "concepts", "concept_anchors", "databases"].map((table) => db.query(`SELECT * FROM ${table} ORDER BY 1, 2`).all());

const setLayer = (layer: string, column: string, value: string | number) => withDb((db) => db.run(`UPDATE layers SET ${column} = ? WHERE layer = ?`, [value, layer]));

const commitNext = (name: string): string => commitFiles(repo, { [`src/${name}.ts`]: `export function ${name}(): number {\n  return 2;\n}\n` }, name);

/** The commit a read with no layer named answers from. */
async function readCommit(...more: string[]): Promise<string> {
  const run = await cg(["stats", "--json", ...more]);
  expect(run.err).toBe("");
  return JSON.parse(run.out).freshness.commit;
}

/** Adds a linked worktree in `folder` under the scratch folder; git names it by its last part. */
function worktree(folder: string): string {
  const top = path.join(scratch, folder);
  git(repo, "worktree", "add", "-q", "--detach", top);
  return top;
}

/** Puts a copy of the main checkout's graph in the worktree `top`, so one file holds both checkouts. */
function shareGraph(top: string): void {
  mkdirSync(path.join(top, ".code-graph"), { recursive: true });
  copyFileSync(graphDbPath(repo), graphDbPath(top));
}

describe("the layer index writes", () => {
  test("the main checkout's is checkout:main and a linked worktree's its name under .git/worktrees; never base", async () => {
    expect(await index()).toMatchObject({ current: false, layer: MAIN_LAYER });
    expect(await layers()).toEqual([MAIN_LAYER]);
    const linked = worktree("fix");
    expect(await index(linked)).toMatchObject({ layer: "checkout:fix" });
    expect(await layers(linked)).toEqual(["checkout:fix"]);
    // From a folder below the worktree's top, and for a second worktree whose folder has the same name.
    expect(await index(path.join(linked, "src"))).toMatchObject({ current: true, layer: "checkout:fix" });
    expect(await index(worktree("other/fix"))).toMatchObject({ layer: "checkout:fix1" });
  });

  test("a worktree git names main has another layer than the main checkout", async () => {
    await index();
    const linked = worktree("trees/main");
    expect(git(linked, "rev-parse", "--git-dir")).toEndWith("/worktrees/main");
    shareGraph(linked);
    commitFiles(linked, { "src/linked.ts": "export const linked = 1;\n" }, "linked");
    expect(await index(linked)).toMatchObject({ current: false, layer: "checkout:worktrees/main" });
    expect(await layers(linked)).toEqual([MAIN_LAYER, "checkout:worktrees/main"]);
  });

  test("a build of base or of a checkout layer leaves the other row for row as it was", async () => {
    await hostBuilds(first);
    const base = await withDb((db) => rowsOf(db, BASE_LAYER));
    const second = commitNext("second");
    expect(await index()).toMatchObject({ current: false, layer: MAIN_LAYER, commit: second });
    expect(await withDb((db) => rowsOf(db, BASE_LAYER))).toEqual(base);
    const checkout = await withDb((db) => rowsOf(db, MAIN_LAYER));
    expect(checkout.symbols!.length).toBeGreaterThan(0);
    await hostBuilds(commitNext("third"));
    expect(await withDb((db) => rowsOf(db, MAIN_LAYER))).toEqual(checkout);
  });

  test("a worktree on another commit leaves the main checkout's layer in the same file as it was", async () => {
    await index();
    const linked = worktree("fix");
    shareGraph(linked);
    const main = await withDb((db) => rowsOf(db, MAIN_LAYER), linked);
    commitFiles(linked, { "src/fixed.ts": "export const fixed = 1;\n" }, "fixed");
    await index(linked);
    expect(await layers(linked)).toEqual(["checkout:fix", MAIN_LAYER]);
    expect(await withDb((db) => rowsOf(db, MAIN_LAYER), linked)).toEqual(main);
  });
});

describe("the layer a read answers from when none is named", () => {
  test("base alone answers; then whichever is at the target; neither: the checkout's own", async () => {
    await hostBuilds(first);
    expect(await readCommit()).toBe(first);
    const second = commitNext("second");
    await index();
    // The checkout's is at HEAD, base at the first commit.
    expect(await readCommit()).toBe(second);
    expect(await readCommit("--ref", first)).toBe(first);
    const third = commitNext("third");
    await hostBuilds(third);
    // Now base is at HEAD and the checkout's behind.
    expect(await readCommit()).toBe(third);
    commitNext("fourth");
    const behind = await cg(["stats"]);
    expect(behind.out).toContain(`The code graph is behind: it was built from ${second.slice(0, 12)}`);
  });

  test("with both at the target, the one this extractor version built, then the checkout's own", async () => {
    await index();
    await hostBuilds(first);
    await setLayer(BASE_LAYER, "built_at", "base");
    await setLayer(MAIN_LAYER, "built_at", "own");
    const builtAt = async () => JSON.parse((await cg(["stats", "--json"])).out).freshness.builtAt;
    expect(await builtAt()).toBe("own");
    await setLayer(MAIN_LAYER, "extractor", EXTRACTOR_VERSION - 1);
    expect(await builtAt()).toBe("base");
    await setLayer(BASE_LAYER, "extractor", EXTRACTOR_VERSION - 1);
    expect(await builtAt()).toBe("own");
  });

  test("GraphSession chooses as the commands do, afresh on each call, and reads a layer it is given as named", async () => {
    const said = async (session: GraphSession): Promise<string> => JSON.stringify(await session.call("code_graph_find", { query: "total" }));
    await hostBuilds(first);
    const session = new GraphSession(repo);
    const named = new GraphSession(repo, { layer: BASE_LAYER });
    expect(await said(session)).toContain(`commit\\":\\"${first}`);
    const second = commitNext("second");
    await index();
    expect(await said(session)).toContain(`commit\\":\\"${second}`);
    expect(await said(session)).toContain(`behind\\":false`);
    expect(await said(named)).toContain(`commit\\":\\"${first}`);
    expect(await said(named)).toContain(`behind\\":true`);
  });

  test("diff reads the layer that holds a side's commit, the checkout's or base", async () => {
    await hostBuilds(first);
    const second = commitNext("second");
    await index();
    const run = await cg(["diff", first, second, ...BY_NAME, "--json"]);
    expect(run.err).toBe("");
    const answer = JSON.parse(run.out);
    expect([answer.base.layer, answer.candidate.layer]).toEqual([BASE_LAYER, MAIN_LAYER]);
    expect(await layers()).toEqual([BASE_LAYER, MAIN_LAYER]);
  });

  test("tools install reads the languages of the checkout's layer", async () => {
    await hostBuilds(first);
    commitFiles(repo, { "src/tool.java": "class Tool {}\n" }, "java");
    await index();
    const run = await cg(["tools", "install", "--json"], repo, { CODE_GRAPH_STATE_DIR: noInstalls(), PATH: `${path.dirname(Bun.which("git")!)}` });
    // base holds no Java; the layer at HEAD does.
    expect(run.out + run.err).toMatch(/java/i);
  });
});

/** A state folder whose tools.json turns installs off, so nothing is downloaded. */
function noInstalls(): string {
  const dir = path.join(scratch, "state");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "tools.json"), JSON.stringify({ install: false }));
  return dir;
}

describe("what index builds again", () => {
  test("nothing when base holds the commit as index would build it, unless --force, which builds the checkout's own", async () => {
    await hostBuilds(first);
    const base = await withDb((db) => rowsOf(db, BASE_LAYER));
    expect(await index()).toEqual({ repo, ref: "HEAD", commit: first, current: true, layer: BASE_LAYER, strategy: "name-based" });
    expect((await cg(["index", ...BY_NAME])).out).toBe(
      `The code graph of ${repo} is current: its layer base was built from HEAD at ${first.slice(0, 12)} by this code-graph; nothing to build (--force builds this checkout's own layer).`,
    );
    expect(await layers()).toEqual([BASE_LAYER]);
    expect(await index(repo, "--force")).toMatchObject({ current: false, layer: MAIN_LAYER });
    expect(await withDb((db) => rowsOf(db, BASE_LAYER))).toEqual(base);
  });

  test("a file parsed for one layer is not parsed again for another", async () => {
    await hostBuilds(first);
    commitNext("second");
    // The two code files and the SQL file come from base's parses; only the new file is parsed.
    expect(await index()).toMatchObject({ layer: MAIN_LAYER, parsed: 1, reused: 3 });
  });

  test("in a graph another extractor version built, only the checkout's own layer", async () => {
    await hostBuilds(first);
    await hostBuilds(first, "task:01ABC");
    await index(repo, "--force");
    await withDb((db) => db.run("UPDATE layers SET extractor = ?", [EXTRACTOR_VERSION - 1]));
    const others = await withDb((db) => [rowsOf(db, BASE_LAYER), rowsOf(db, "task:01ABC")]);
    expect(await index()).toMatchObject({ current: false, layer: MAIN_LAYER });
    expect(await withDb((db) => [rowsOf(db, BASE_LAYER), rowsOf(db, "task:01ABC")])).toEqual(others);
    expect(await withDb((db) => db.query("SELECT extractor FROM layers WHERE layer = ?").get(MAIN_LAYER))).toEqual({ extractor: EXTRACTOR_VERSION });
  });
});

describe("the layers index drops", () => {
  const OTHERS = [BASE_LAYER, "diff:abc", "feature:01F", "later:x", "task:01T"];

  /** The main graph holding every kind of layer and those of the worktrees `gone` and `kept`; `gone`'s folder is deleted. */
  async function withEveryKind(): Promise<void> {
    worktree("kept");
    rmSync(worktree("gone"), { recursive: true });
    for (const layer of [...OTHERS, "checkout:gone", "checkout:kept"]) await hostBuilds(first, layer);
  }

  test("only a checkout layer whose worktree git no longer lists, also when it builds nothing", async () => {
    await withEveryKind();
    // Deleted from disk but not pruned, git still lists it.
    await index();
    expect(await layers()).toEqual([...OTHERS, "checkout:gone", "checkout:kept"].sort());
    git(repo, "worktree", "prune", "--expire", "now");
    expect(await index()).toMatchObject({ current: true });
    expect(await layers()).toEqual([...OTHERS, "checkout:kept"].sort());
    await index(repo, "--force");
    git(repo, "worktree", "remove", "kept");
    await index(repo, "--force");
    expect(await layers()).toEqual([...OTHERS, MAIN_LAYER].sort());
  });

  test("a locked worktree whose folder is missing keeps its layer", async () => {
    const top = worktree("away");
    git(repo, "worktree", "lock", top);
    rmSync(top, { recursive: true });
    git(repo, "worktree", "prune", "--expire", "now");
    await hostBuilds(first, "checkout:away");
    await index();
    expect(await layers()).toEqual(["checkout:away", MAIN_LAYER]);
  });

  test("nothing when git cannot list the worktrees", async () => {
    await hostBuilds(first, "checkout:gone");
    const bin = path.join(scratch, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$1" = worktree ]; then exit 1; fi\nexec "${Bun.which("git")}" "$@"\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    const run = await cg(["index", ...BY_NAME], repo, { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
    expect(run.code).toBe(0);
    expect(await layers()).toEqual(["checkout:gone", MAIN_LAYER]);
    await index();
    expect(await layers()).toEqual([MAIN_LAYER]);
  });
});

/** The page `declare` names when told to. */
const DESIGN_PAGE = "docs/pricing.md";

/** Declares an area, a concept, with the design page `designPage` when given, and a database, each true of the shop at `commit`. */
function declare(db: Database, commit: string, designPage?: string): void {
  expect(upsertArea(db, HUMAN, { name: "shop", purpose: "The shop.", include: ["src/shop.ts"], exclude: [], placements: [{ path: "tests/shop.test.ts", qualifiedName: "totalTest" }] }, commit)).toHaveProperty("area");
  const concept = { name: "pricing", kind: "rule" as const, body: "How a total is made.", anchors: [{ path: "src/shop.ts", qualifiedName: "total" }], ...(designPage === undefined ? {} : { designPage }) };
  expect(upsertConcept(db, HUMAN, concept, { repoDir: repo, commit }).concept).not.toBeNull();
  expect(upsertDatabase(db, HUMAN, { name: "orders", purpose: "The orders.", include: ["db/**"] })).toHaveProperty("database");
}

/** Commits the shop without its code and SQL, so every declared row would be broken there. */
function removeDeclared(): void {
  git(repo, "rm", "-q", "src/shop.ts", "tests/shop.test.ts", "db/schema.sql");
  git(repo, "commit", "-q", "-m", "remove");
}

describe("the declared areas, concepts and databases", () => {
  test("a checkout build in a host's graph that holds base changes none of them", async () => {
    await hostBuilds(first);
    await asHost((db) => declare(db, first));
    const before = await withDb(declared);
    commitNext("second");
    removeDeclared();
    expect(await index()).toMatchObject({ current: false, layer: MAIN_LAYER });
    expect(await withDb(declared)).toEqual(before);
    // A write is still checked against base, which holds the file.
    await withDb((db) => expect(upsertArea(db, HUMAN, { name: "again", purpose: "The shop.", include: ["src/shop.ts"], exclude: [] }, first)).toHaveProperty("area"));
  });

  test("with no base, the checkout layer just built fills the tests area and checks every row", async () => {
    await index();
    const areas = () => withDb((db) => listAreas(db).map((a) => [a.name, a.status, a.files]));
    expect(await areas()).toEqual([["tests", "ok", 1]]);
    await withDb((db) => declare(db, first));
    await index(repo, "--force");
    expect(await areas()).toEqual([["tests", "ok", 1], ["shop", "ok", 1]]);
    // A read that joins the declared rows to the checkout's layer.
    expect(await withDb((db) => unplacedFiles(db, MAIN_LAYER))).toEqual({ count: 2, files: [".gitignore", "db/schema.sql"] });
    commitNext("second");
    removeDeclared();
    await index();
    expect(await areas()).toEqual([["tests", "ok", 0], ["shop", "broken", 0]]);
    expect(await withDb((db) => db.query("SELECT status FROM concepts").all())).toEqual([{ status: "broken" }]);
  });

  test("with no base, a write is checked against the checkout layer built last", async () => {
    await hostBuilds(first, "checkout:older");
    const second = commitNext("second");
    await hostBuilds(second, "checkout:newer");
    await withDb((db) => db.run("UPDATE layers SET built_at = '2026-01-01T00:00:00.000Z' WHERE layer = 'checkout:older'"));
    await hostBuilds(first, "task:01T");
    await withDb((db) => {
      expect(upsertArea(db, HUMAN, { name: "second", purpose: "New.", include: ["src/second.ts"], exclude: [] }, second)).toHaveProperty("area");
      expect(upsertArea(db, HUMAN, { name: "none", purpose: "None.", include: ["src/none.ts"], exclude: [] }, second)).toEqual({ reason: "these patterns match no file of the layer checkout:newer: src/none.ts" });
      dropLayer(db, "checkout:newer");
      expect(upsertArea(db, HUMAN, { name: "second", purpose: "New.", include: ["src/second.ts"], exclude: [] }, second)).toHaveProperty("reason");
    });
  });
});

/** The two marks of a host's graph (rust/knowledge/src/host_mark.rs). */
const HOST_MARK = 0x63676873;
const RECHECK_DUE_MARK = 0x63676864;

/** The graph's mark and schema version, read on a connection that writes nothing. */
function header(top = repo): { mark: number; schema: number } {
  const db = openSqlite(graphDbPath(top), { readonly: true });
  try {
    const one = (name: string) => Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, number>)[0]!;
    return { mark: one("application_id"), schema: one("user_version") };
  } finally {
    db.close();
  }
}

/** Takes the graph back to schema 27, as a program of that schema made it. */
function makeOlder(): void {
  const db = openSqlite(graphDbPath(repo));
  try {
    for (const column of ["makes_objects", "constructs"]) db.run(`ALTER TABLE symbols DROP COLUMN ${column}`);
    db.run("PRAGMA user_version = 27");
  } finally {
    db.close();
  }
}

describe("a host's mark", () => {
  test("is set by a host's open, never by code-graph's, and stays after a rebuild, a cleanup and an upgrade", async () => {
    await index();
    await hostBuilds(first, "task:01T");
    expect(header().mark).toBe(0);
    await asHost(() => {});
    expect(header().mark).toBe(HOST_MARK);
    await asHost((db) => buildLayer(db, repo, first, BASE_LAYER, { force: true, strategy: "name-based" }));
    await index(repo, "--force");
    expect(header().mark).toBe(HOST_MARK);
    await asHost((db) => dropLayer(db, "task:01T"));
    expect(header().mark).toBe(HOST_MARK);
    makeOlder();
    await asHost(() => {});
    expect(header()).toEqual({ mark: HOST_MARK, schema: GRAPH_SCHEMA_VERSION });
  });

  test("a graph the package makes in .code-graph keeps itself out of git; a folder of another name gets nothing", async () => {
    const plain = path.join(scratch, "plain");
    gitRepo(plain, { "a.ts": "export const a = 1;\n" });
    const status = () => git(plain, "status", "--porcelain", "--untracked-files=all");
    await asHost(() => {}, plain);
    expect(readFileSync(path.join(plain, ".code-graph", ".gitignore"), "utf8")).toBe("*\n");
    expect(status()).toBe("");
    writeFileSync(path.join(plain, ".code-graph", ".gitignore"), "graph.db*\n.gitignore\n");
    await asHost(() => {}, plain);
    expect(readFileSync(path.join(plain, ".code-graph", ".gitignore"), "utf8")).toBe("graph.db*\n.gitignore\n");
    openGraphDb(plain, null, { dataDir: ".host", program: "tmb" }).close();
    expect(existsSync(path.join(plain, ".host", "graph.db"))).toBe(true);
    expect(existsSync(path.join(plain, ".host", ".gitignore"))).toBe(false);
    // A workspace's graph lies in folders below the data folder, which is the one that ignores itself.
    const workspace = path.join(scratch, "workspace");
    openGraphDb(workspace, "org/api", { program: "tmb" }).close();
    expect(readFileSync(path.join(workspace, ".code-graph", ".gitignore"), "utf8")).toBe("*\n");
  });

  test("keeps index, tools install, diff and code_graph_diff from changing a byte of an older graph, which its host then upgrades", async () => {
    await asHost((db) => buildLayer(db, repo, first, BASE_LAYER, { strategy: "name-based" }));
    const second = commitNext("second");
    makeOlder();
    const file = graphDbPath(repo);
    const before = readFileSync(file);
    const refused = (said: string) => {
      expect(said).toContain("update the host");
      expect(said).toContain("run the host's own code-graph");
      expect(readFileSync(file).equals(before)).toBe(true);
    };
    for (const args of [["index", ...BY_NAME], ["tools", "install"], ["diff", first, second, ...BY_NAME]]) {
      const run = await cg(args, repo, { CODE_GRAPH_STATE_DIR: noInstalls() });
      expect([args[0], run.code]).toEqual([args[0], 1]);
      refused(run.err);
    }
    const answer = await new GraphSession(repo).call("code_graph_diff", { base: first, candidate: second, strategy: "name-based" });
    expect(answer.isError).toBe(true);
    refused(JSON.stringify(answer.content));
    // A reader of schema 27 still reads the graph.
    const reader = openSqlite(file, { readonly: true });
    expect(reader.query("SELECT commit_sha FROM layers WHERE layer = 'base'").get()).toEqual({ commit_sha: first });
    reader.close();
    expect(header()).toEqual({ mark: HOST_MARK, schema: 27 });
    await asHost(() => {});
    expect(header()).toEqual({ mark: HOST_MARK, schema: GRAPH_SCHEMA_VERSION });
    expect(await index()).toMatchObject({ current: false, layer: MAIN_LAYER });
  });

  test("makes a read of an older graph name the host's two ways out, never index, which would refuse too", async () => {
    await asHost((db) => buildLayer(db, repo, first, BASE_LAYER, { strategy: "name-based" }));
    makeOlder();
    const before = readFileSync(graphDbPath(repo));
    const command = await cg(["symbol", "total"]);
    expect(command.code).toBe(1);
    const call = await new GraphSession(repo).call("code_graph_symbol", { name: "total" });
    expect(call.isError).toBe(true);
    for (const said of [command.err, JSON.stringify(call.content)]) {
      expect(said).toContain("update the host");
      expect(said).toContain("run the host's own code-graph");
      expect(said).not.toContain("code-graph index");
    }
    expect(readFileSync(graphDbPath(repo)).equals(before)).toBe(true);
  });

  test("index upgrades an older graph with no mark", async () => {
    await hostBuilds(first);
    makeOlder();
    commitNext("second");
    await index();
    expect(header()).toEqual({ mark: 0, schema: GRAPH_SCHEMA_VERSION });
  });

  test("decides whether index re-checks the declared rows of a graph that holds base", async () => {
    await hostBuilds(first);
    await withDb((db) => expect(upsertArea(db, HUMAN, { name: "code", purpose: "The code.", include: ["src/**"], exclude: [] }, first)).toHaveProperty("area"));
    const area = () => withDb((db) => db.query("SELECT file_count, status, checked_sha FROM areas WHERE name = 'code'").get());
    const second = commitNext("second");
    await index();
    // The base is an older command's: the area follows the checkout, and so does a write.
    expect(await area()).toEqual({ file_count: 2, status: "review", checked_sha: second });
    await withDb((db) => expect(upsertArea(db, HUMAN, { name: "second", purpose: "New.", include: ["src/second.ts"], exclude: [] }, second)).toHaveProperty("area"));
    await asHost(() => {});
    const before = await withDb(declared);
    expect(await area()).toEqual({ file_count: 1, status: "ok", checked_sha: first });
    const third = commitNext("third");
    expect(await index()).toMatchObject({ current: false, commit: third });
    expect(await withDb(declared)).toEqual(before);
    await asHost((db) => expect(upsertArea(db, HUMAN, { name: "third", purpose: "New.", include: ["src/third.ts"], exclude: [] }, first)).toEqual({ reason: "these patterns match no file of the base branch: src/third.ts" }));
    // No row was deleted, broken or not, and the old base is still there.
    expect(await withDb((db) => listAreas(db).map((a) => a.name).sort())).toEqual(["code", "second", "tests"]);
    expect(await layers()).toEqual([BASE_LAYER, MAIN_LAYER]);
  });
});

describe("the first mark of a graph whose declared rows follow a checkout", () => {
  let base: string;

  /** What was last said of each declared row, and at which commit. */
  const said = (db: Database) => ({
    area: db.query("SELECT status, checked_sha FROM areas WHERE name = 'shop'").get(),
    concept: db.query("SELECT status, checked_sha FROM concepts").get(),
  });
  const onBase = () => ({ area: { status: "ok", checked_sha: base }, concept: { status: "verified", checked_sha: base } });

  /** Runs `body` while git finds no repo in the project's folder. */
  async function withoutGit<T>(body: () => T | Promise<T>): Promise<T> {
    renameSync(path.join(repo, ".git"), path.join(scratch, "git-away"));
    try {
      return await body();
    } finally {
      renameSync(path.join(scratch, "git-away"), path.join(repo, ".git"));
    }
  }

  beforeEach(async () => {
    base = commitFiles(repo, { [DESIGN_PAGE]: "# Pricing\n" }, "design");
    await hostBuilds(base);
    await withDb((db) => declare(db, base, DESIGN_PAGE));
    git(repo, "rm", "-q", DESIGN_PAGE);
    removeDeclared();
    await index();
    const head = git(repo, "rev-parse", "HEAD");
    expect(await withDb(said)).toEqual({ area: { status: "broken", checked_sha: head }, concept: { status: "broken", checked_sha: head } });
  });

  test("puts them back on base, though the host exits before it builds", async () => {
    await asHost(() => {});
    expect(header().mark).toBe(HOST_MARK);
    expect(await withDb(said)).toEqual(onBase());
  });

  test("leaves them and the re-check due when base's commit cannot be read, and the next open does it", async () => {
    const before = await withDb(declared);
    await withoutGit(() => asHost(() => {}));
    expect(header().mark).toBe(RECHECK_DUE_MARK);
    expect(await withDb(declared)).toEqual(before);
    // A graph with the re-check due is a host's: a checkout build leaves its rows alone.
    await index(repo, "--force");
    expect(await withDb(declared)).toEqual(before);
    await asHost(() => {});
    expect(header().mark).toBe(HOST_MARK);
    expect(await withDb(said)).toEqual(onBase());
  });

  test("a build of base that finds it current does the re-check due", async () => {
    const db = await withoutGit(() => openGraphDb(repo, null, { program: "tmb" }));
    try {
      expect(header().mark).toBe(RECHECK_DUE_MARK);
      const builtAt = () => db.query("SELECT built_at FROM layers WHERE layer = 'base'").get();
      const kept = builtAt();
      await buildLayer(db, repo, base, BASE_LAYER, { strategy: "name-based" });
      expect(builtAt()).toEqual(kept);
      expect(said(db)).toEqual(onBase());
      expect(header().mark).toBe(HOST_MARK);
    } finally {
      db.close();
    }
  });
});

test("a session's next call sees that a host dropped the layer it reads, and names it", async () => {
  await asHost((db) => buildLayer(db, repo, first, "task:01T", { strategy: "name-based" }));
  const session = new GraphSession(repo, { layer: "task:01T" });
  expect((await session.call("code_graph_find", { query: "total" })).isError).toBeUndefined();
  await asHost((db) => dropLayer(db, "task:01T"));
  const next = await session.call("code_graph_find", { query: "total" });
  expect(next.isError).toBe(true);
  expect(JSON.stringify(next.content)).toContain("task:01T");
});
