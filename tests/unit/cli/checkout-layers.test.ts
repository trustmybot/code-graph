// The layers of one graph file that a host and the `code-graph` command share: `index` writes the
// layer of the checkout it runs in, never a host's `base`; a read with no layer named takes the one
// at the commit asked about; `index` drops only the layers of worktrees git no longer lists; and the
// declared areas, concepts and databases keep what the host's `base` says of them.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "../rust-cli.ts";
import { BASE_LAYER, buildLayer, dropLayer, EXTRACTOR_VERSION, graphDbPath, listAreas, openGraphDb, unplacedFiles, upsertArea, upsertConcept, upsertDatabase } from "../../../src/index.ts";
import { GraphSession } from "../../../src/mcp/index.ts";
import { git } from "../../lib/git.ts";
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

async function withDb<T>(body: (db: Database) => T | Promise<T>, top = repo): Promise<T> {
  const db = openGraphDb(top);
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

describe("the declared areas, concepts and databases", () => {
  function declare(db: Database, commit: string): void {
    expect(upsertArea(db, HUMAN, { name: "shop", purpose: "The shop.", include: ["src/shop.ts"], exclude: [], placements: [{ path: "tests/shop.test.ts", qualifiedName: "totalTest" }] }, commit)).toHaveProperty("area");
    expect(upsertConcept(db, HUMAN, { name: "pricing", kind: "rule", body: "How a total is made.", anchors: [{ path: "src/shop.ts", qualifiedName: "total" }] }, { repoDir: repo, commit })).toHaveProperty("concept");
    expect(upsertDatabase(db, HUMAN, { name: "orders", purpose: "The orders.", include: ["db/**"] })).toHaveProperty("database");
  }

  /** Commits the shop without its code and SQL, so every declared row would be broken there. */
  function removeDeclared(): void {
    git(repo, "rm", "-q", "src/shop.ts", "tests/shop.test.ts", "db/schema.sql");
    git(repo, "commit", "-q", "-m", "remove");
  }

  test("a checkout build in a graph that holds base changes none of them", async () => {
    await hostBuilds(first);
    await withDb((db) => declare(db, first));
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
