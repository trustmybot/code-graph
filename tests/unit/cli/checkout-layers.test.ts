// The layers of one graph file that a host and the `code-graph` command share: `index` writes the
// layer of the checkout it runs in, never a host's `base`; a host's open for write marks the file,
// and the command then never upgrades it under the host; a read with no layer named takes the one
// at the commit asked about; `index` drops only the layers of worktrees git no longer lists; the
// declared areas, concepts and databases keep what a host's `base` says of them; and a linked worktree
// uses its main checkout's file.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "../rust-cli.ts";
import { BASE_LAYER, buildLayer, dropLayer, EXTRACTOR_VERSION, GRAPH_SCHEMA_VERSION, graphDbPath, listAreas, openGraphDb, openGraphDbReadOnly, unplacedFiles, upsertArea, upsertConcept, upsertDatabase } from "../../../src/index.ts";
import { GraphSession } from "../../../src/mcp/index.ts";
import { git } from "../../lib/git.ts";
import { openSqlite } from "../../lib/graph-file.ts";
import { commitFiles, gitRepo, RECORD_IGNORE } from "../../lib/project.ts";
import { MAIN_LAYER } from "../../lib/values.ts";
import { privateStateDir } from "../../lib/private-folder.ts";

setDefaultTimeout(30_000);

const HUMAN = { kind: "human" } as const;
/** The host program of these tests, one of no real name. */
const HOST = "acme";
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
const asHost = <T>(body: (db: Database) => T | Promise<T>, top = repo): Promise<T> => openedBy(HOST, body, top);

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

describe("the layer index writes", () => {
  test("the main checkout's is checkout:main and a linked worktree's its name under .git/worktrees; never base", async () => {
    expect(await index()).toMatchObject({ current: false, layer: MAIN_LAYER });
    expect(await layers()).toEqual([MAIN_LAYER]);
    const linked = worktree("fix");
    expect(await index(linked)).toMatchObject({ layer: "checkout:fix" });
    expect(await layers()).toEqual(["checkout:fix", MAIN_LAYER]);
    // From a folder below the worktree's top, and for a second worktree whose folder has the same name.
    expect(await index(path.join(linked, "src"))).toMatchObject({ current: true, layer: "checkout:fix" });
    expect(await index(worktree("other/fix"))).toMatchObject({ layer: "checkout:fix1" });
  });

  test("a worktree git names main has another layer than the main checkout", async () => {
    await index();
    const linked = worktree("trees/main");
    expect(git(linked, "rev-parse", "--git-dir")).toEndWith("/worktrees/main");
    commitFiles(linked, { "src/linked.ts": "export const linked = 1;\n" }, "linked");
    expect(await index(linked)).toMatchObject({ current: false, layer: "checkout:worktrees/main" });
    expect(await layers()).toEqual([MAIN_LAYER, "checkout:worktrees/main"]);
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
    const main = await withDb((db) => rowsOf(db, MAIN_LAYER));
    commitFiles(linked, { "src/fixed.ts": "export const fixed = 1;\n" }, "fixed");
    await index(linked);
    expect(await layers()).toEqual(["checkout:fix", MAIN_LAYER]);
    expect(await withDb((db) => rowsOf(db, MAIN_LAYER))).toEqual(main);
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
    // A PATH that holds git alone, so no `java` is found on any machine.
    const bin = path.join(scratch, "bin");
    mkdirSync(bin);
    symlinkSync(Bun.which("git")!, path.join(bin, "git"));
    const env = { CODE_GRAPH_STATE_DIR: noInstalls(), PATH: bin };
    /** The tools the answer could not install, and the languages whose own command it says is missing. */
    const missing = async (): Promise<{ tools: string[]; languages: string[] }> => {
      const answer = JSON.parse((await cg(["tools", "install", "--json"], repo, env)).out) as { failed: { tool: string }[]; notes: string[] };
      return { tools: answer.failed.map((row) => row.tool), languages: answer.notes.map((note) => note.split(":")[0]!) };
    };
    await hostBuilds(first);
    commitFiles(repo, { "src/tool.java": "class Tool {}\n" }, "java");
    // HEAD holds Java, but base, the one layer there is, does not.
    expect(await missing()).toEqual({ tools: ["the TypeScript compiler"], languages: [] });
    await index();
    expect(await layers()).toEqual([BASE_LAYER, MAIN_LAYER]);
    expect(await missing()).toEqual({ tools: ["the TypeScript compiler"], languages: ["java"] });
  });
});

/** A state folder whose tools.json turns installs off, so nothing is downloaded. */
function noInstalls(): string {
  const dir = privateStateDir();
  writeFileSync(path.join(dir, "tools.json"), JSON.stringify({ install: false }));
  return dir;
}

describe("the layer an answer names", () => {
  /** The layer the text and the JSON of a command and of a session's tools name. */
  async function named(top: string, layer?: string): Promise<string[]> {
    const session = new GraphSession(top, { layer });
    const text = async (name: string, args: Record<string, unknown>): Promise<string> => ((await session.call(name, args)).content[0] as { text: string }).text;
    const inLine = (answer: string): string => /^Code graph of .+ at [0-9a-f]{12}, layer (.+?)\. /.exec(answer.split("\n")[0]!)?.[1] ?? "none";
    const said = [JSON.parse(await text("code_graph_find", { query: "total" })).freshness.layer, inLine(await text("code_graph_stats", {}))];
    if (layer !== undefined) return said;
    return [...said, JSON.parse((await cg(["find", "total", "--json"], top)).out).freshness.layer, inLine((await cg(["find", "total"], top)).out)];
  }
  const all = (layer: string): string[] => [layer, layer, layer, layer];

  test("is the one it read: the checkout's, the main checkout's in a new worktree, a host's base", async () => {
    await index();
    expect(await named(repo)).toEqual(all(MAIN_LAYER));
    const linked = worktree("fix");
    expect(await named(linked)).toEqual(all(MAIN_LAYER));
    await index(linked);
    expect(await named(linked)).toEqual(all("checkout:fix"));
    await asHost((db) => buildLayer(db, repo, commitNext("second"), BASE_LAYER, { strategy: "name-based" }));
    expect(await named(repo)).toEqual(all(BASE_LAYER));
  });

  test("is a host's base before the main checkout's layer, when a linked worktree finds both at its commit", async () => {
    await index();
    const linked = worktree("fix");
    await asHost((db) => buildLayer(db, repo, first, BASE_LAYER, { strategy: "name-based" }));
    expect(await named(linked)).toEqual(all(BASE_LAYER));
  });

  test("is the one the caller named, whatever a host calls it", async () => {
    await index();
    const second = commitNext("second");
    await asHost((db) => buildLayer(db, repo, second, "release/7", { strategy: "name-based" }));
    expect(await named(repo, "release/7")).toEqual(["release/7", "release/7"]);
    expect(await named(repo)).toEqual(all(MAIN_LAYER));
  });
});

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

  test("none of a host's, whatever it is called, by index or diff", async () => {
    // The nearest names to the command's own prefixes among them.
    const hosts = [BASE_LAYER, "Checkout:x", "DIFF:x", "checkout", "checkouts:x", "diff", "nightly", "release/7", "x:diff:y"];
    const gone = ["diff:1", "diff:2", "diff:3", "diff:4", "diff:5"];
    await asHost(async (db) => {
      for (const layer of [...hosts, "checkout:gone", ...gone]) await buildLayer(db, repo, first, layer, { strategy: "name-based" });
      // Old enough for a diff's cleanup to drop them, were they its own, and the host's the oldest: it keeps the newest.
      db.run("UPDATE layers SET built_at = CASE WHEN layer IN (SELECT value FROM json_each(?)) THEN '2019-01-01T00:00:00.000Z' ELSE '2020-01-01T00:00:00.000Z' END", [JSON.stringify(hosts)]);
    });
    const rows = () => withDb((db) => hosts.map((layer) => rowsOf(db, layer)));
    const before = await rows();
    const second = commitNext("second");
    await index();
    expect((await cg(["diff", first, second, ...BY_NAME])).code).toBe(0);
    commitNext("third");
    expect((await cg(["diff", first, "HEAD", ...BY_NAME])).code).toBe(0);
    expect(await rows()).toEqual(before);
    const left = await layers();
    // Both cleanups ran: each dropped a layer of the command's own.
    expect(left).not.toContain("checkout:gone");
    expect(gone.filter((layer) => left.includes(layer)).length).toBeLessThan(gone.length);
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
  expect(upsertArea(db, HUMAN, { name: "shop", purpose: "The shop.", include: ["src/shop.ts"], exclude: [], symbols: [{ path: "tests/shop.test.ts", qualifiedName: "totalTest" }] }, commit)).toHaveProperty("area");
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
    for (const column of ["makes_objects", "constructs", "marked_test", "body_hash", "default_export"]) db.run(`ALTER TABLE symbols DROP COLUMN ${column}`);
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
    openGraphDb(plain, null, { dataDir: ".acme", program: HOST }).close();
    expect(existsSync(path.join(plain, ".acme", "graph.db"))).toBe(true);
    expect(existsSync(path.join(plain, ".acme", ".gitignore"))).toBe(false);
    // A workspace's graph lies in folders below the data folder, which is the one that ignores itself.
    const workspace = path.join(scratch, "workspace");
    openGraphDb(workspace, "org/api", { program: HOST }).close();
    expect(readFileSync(path.join(workspace, ".code-graph", ".gitignore"), "utf8")).toBe("*\n");
  });

  test("keeps index, tools install, diff and code_graph_diff from changing a byte of an older graph, which its host then upgrades", async () => {
    await asHost((db) => buildLayer(db, repo, first, BASE_LAYER, { strategy: "name-based" }));
    const second = commitNext("second");
    makeOlder();
    const file = graphDbPath(repo);
    const before = readFileSync(file);
    const refused = (said: string) => {
      expect(said).toContain("is used by a host program and has schema 27");
      expect(said).toContain("update the host");
      expect(said).toContain("run the host's own code-graph, if it has one");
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
      expect(said).toContain("is used by a host program and has schema 27");
      expect(said).toContain("update the host");
      expect(said).toContain("run the host's own code-graph, if it has one");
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
    const db = await withoutGit(() => openGraphDb(repo, null, { program: HOST }));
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

/** The graph file in the folder `top` itself, whatever checkout it is. */
const ownFile = (top: string): string => path.join(top, ".code-graph", "graph.db");

/** What `code-graph find` answers in `cwd`: the commit it read, the repo it names and the name of its first hit, if any. */
async function finds(query: string, cwd: string, env: Record<string, string> = {}): Promise<{ commit: string; repo: string; best?: string }> {
  const run = await cg(["find", query, "--json"], cwd, env);
  expect(run.err).toBe("");
  const { freshness, hits } = JSON.parse(run.out);
  return { commit: freshness.commit, repo: freshness.repo, best: hits[0]?.name };
}

/** Every file under `folder` with its bytes; none when it is missing. */
function filesIn(folder: string): Record<string, string> {
  if (!existsSync(folder)) return {};
  const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return Object.fromEntries(files.map((entry) => path.join(entry.parentPath, entry.name)).sort().map((file) => [file, readFileSync(file, "base64")]));
}

describe("a linked worktree", () => {
  test("reads its main checkout's graph, and index adds its layer there and leaves the main checkout's as it was", async () => {
    await index();
    const main = await withDb((db) => rowsOf(db, MAIN_LAYER));
    const linked = worktree("fix");
    // Before any index there, the main checkout's layer holds the worktree's commit.
    for (const cwd of [linked, path.join(linked, "src")]) expect(await finds("total", cwd)).toMatchObject({ commit: first, repo: linked });
    expect(JSON.stringify(await new GraphSession(linked).call("code_graph_find", { query: "total" }))).toContain(`commit\\":\\"${first}`);

    const fixed = commitFiles(linked, { "src/fixed.ts": "export function fixedTotal(): number {\n  return 3;\n}\n" }, "fixed");
    expect(await index(linked)).toMatchObject({ repo: linked, commit: fixed, current: false, layer: "checkout:fix" });
    expect(await finds("fixedTotal", linked)).toMatchObject({ commit: fixed, repo: linked, best: "fixedTotal" });
    expect((await finds("fixedTotal", repo)).commit).toBe(first);
    expect(await layers()).toEqual(["checkout:fix", MAIN_LAYER]);
    expect(await withDb((db) => rowsOf(db, MAIN_LAYER))).toEqual(main);
    expect(existsSync(path.join(linked, ".code-graph"))).toBe(false);
  });

  test("builds its own layer though the main checkout's holds its commit", async () => {
    await index();
    expect(await index(worktree("fix"))).toMatchObject({ current: false, layer: "checkout:fix" });
    expect(await layers()).toEqual(["checkout:fix", MAIN_LAYER]);
  });

  test("whose commit no layer holds is told to run index, never answered from the main checkout's commit", async () => {
    await index();
    const linked = worktree("fix");
    commitFiles(linked, { "src/fixed.ts": "export const fixed = 1;\n" }, "fixed");
    const run = await cg(["find", "total"], linked);
    expect(run).toMatchObject({ code: 1, err: `code-graph find: no code graph of ${linked} yet; run \`code-graph index\` to build it` });
  });

  test("makes the main checkout's graph when it has none, kept out of git there", async () => {
    const plain = path.join(scratch, "plain");
    gitRepo(plain, { "a.ts": "export const a = 1;\n" });
    git(plain, "worktree", "add", "-q", "--detach", path.join(scratch, "linked"));
    await index(path.join(scratch, "linked"));
    openGraphDb(path.join(scratch, "linked")).close();
    expect(readFileSync(path.join(plain, ".code-graph", ".gitignore"), "utf8")).toBe("*\n");
    expect(git(plain, "status", "--porcelain")).toBe("");
    expect(existsSync(path.join(scratch, "linked", ".code-graph"))).toBe(false);
  });

  test("a host's open there marks the main checkout's graph and makes no folder in the worktree", async () => {
    await index();
    const linked = worktree("fix");
    await asHost(() => {}, linked);
    expect(header().mark).toBe(HOST_MARK);
    expect(existsSync(path.join(linked, ".code-graph"))).toBe(false);
  });

  test("diff compares the worktree's own files, in the main checkout's graph", async () => {
    await index();
    const linked = worktree("fix");
    writeFileSync(path.join(linked, "src/shop.ts"), "export function total(): number {\n  return 1;\n}\nexport function draft(): number {\n  return 4;\n}\n");
    const run = await cg(["diff", "HEAD", ...BY_NAME, "--json"], linked);
    expect(run.err).toBe("");
    const answer = JSON.parse(run.out);
    expect(answer).toMatchObject({ repo: linked, base: { commit: first }, candidate: { source: "working-folder" } });
    expect(answer.added.items.map((symbol: { qualifiedName: string }) => symbol.qualifiedName)).toEqual(["draft"]);
    expect(await layers()).toContain(answer.candidate.layer);
    expect(existsSync(path.join(linked, ".code-graph"))).toBe(false);
  });

  test("leaves an old graph of its own byte for byte as it was, and no command answers from it", async () => {
    const linked = worktree("fix");
    commitFiles(linked, { "src/old.ts": "export function oldOnly(): number {\n  return 5;\n}\n" }, "old");
    // The graph an older index built there: a data folder named outright is opened where it lies.
    const old = openGraphDb(linked, null, { dataDir: ".code-graph" });
    await buildLayer(old, linked, git(linked, "rev-parse", "HEAD"), "checkout:fix", { strategy: "name-based" });
    old.close();
    const before = filesIn(path.join(linked, ".code-graph"));
    expect(Object.keys(before)).toContain(ownFile(linked));
    expect((await cg(["find", "oldOnly"], linked)).err).toContain("no code graph of");

    git(linked, "rm", "-q", "src/old.ts");
    git(linked, "commit", "-q", "-m", "gone");
    const run = await cg(["diff", first, "HEAD", ...BY_NAME], linked);
    expect(run.code).toBe(0);
    await index(linked);
    expect((await finds("oldOnly", linked)).best).toBeUndefined();
    expect(JSON.stringify(await new GraphSession(linked).call("code_graph_find", { query: "oldOnly" }))).not.toContain("src/old.ts");
    expect(filesIn(path.join(linked, ".code-graph"))).toEqual(before);
  });

  test("a read makes no file in either checkout when the main one has no graph", async () => {
    const linked = worktree("fix");
    for (const args of [["find", "total"], ["stats"], ["tools", "install"]]) {
      const run = await cg(args, linked, { CODE_GRAPH_STATE_DIR: noInstalls() });
      expect([args[0], run.code]).toEqual([args[0], 1]);
      expect(run.err).toContain("run `code-graph index`");
    }
    expect((await new GraphSession(linked).call("code_graph_find", { query: "total" })).isError).toBe(true);
    expect(() => openGraphDbReadOnly(linked)).toThrow(`no code graph at ${ownFile(repo)}`);
    for (const top of [repo, linked]) expect(existsSync(path.join(top, ".code-graph"))).toBe(false);
  });

  test("a read makes nothing but SQLite's files beside the main checkout's graph", async () => {
    await index();
    const linked = worktree("fix");
    const before = Object.keys(filesIn(path.join(repo, ".code-graph")));
    await finds("total", linked);
    const made = Object.keys(filesIn(path.join(repo, ".code-graph"))).filter((file) => !before.includes(file));
    expect(made.filter((file) => !/graph\.db-(wal|shm)$/.test(file))).toEqual([]);
    expect(existsSync(path.join(linked, ".code-graph"))).toBe(false);
  });

  test("two that index at the same time both end with their own whole layer", async () => {
    const names = ["left", "right"];
    const tops = names.map(worktree);
    const commits = tops.map((top, i) => commitFiles(top, { [`src/${names[i]}.ts`]: `export function ${names[i]}Total(): number {\n  return ${i};\n}\n` }, names[i]));
    // The first open of the file, which makes its tables, is raced as well.
    await Promise.all(tops.map((top) => index(top)));
    expect(await layers()).toEqual(["checkout:left", "checkout:right"]);
    for (const [i, top] of tops.entries()) {
      expect(await finds(`${names[i]}Total`, top)).toMatchObject({ commit: commits[i], best: `${names[i]}Total` });
      const raced = await withDb((db) => rowsOf(db, `checkout:${names[i]}`));
      const counts = Object.fromEntries(Object.entries(raced).map(([table, rows]) => [table, rows.length]));
      await index(top, "--force");
      const alone = await withDb((db) => rowsOf(db, `checkout:${names[i]}`));
      expect(Object.fromEntries(Object.entries(alone).map(([table, rows]) => [table, rows.length]))).toEqual(counts);
    }
  });

  test("is found from a git hook, whose environment names the worktree's git folder", async () => {
    await index();
    const linked = worktree("fix");
    const run = await cg(["index", ...BY_NAME], linked, { GIT_DIR: git(linked, "rev-parse", "--absolute-git-dir") });
    expect([run.err, run.code]).toEqual(["", 0]);
    expect(await layers()).toEqual(["checkout:fix", MAIN_LAYER]);
    expect(existsSync(path.join(linked, ".code-graph"))).toBe(false);
  });
});

describe("the checkouts that keep their own graph", () => {
  /** `git worktree add` run on the git folder or checkout `of`; the new worktree. */
  const worktreeOf = (of: string, name: string): string => {
    const top = path.join(scratch, name);
    git(of, "worktree", "add", "-q", "--detach", top);
    return top;
  };
  const clone = (...args: string[]): string => git(scratch, "-c", "protocol.file.allow=always", "clone", "-q", ...args);

  const KEEPING: Record<string, () => string> = {
    "a worktree of a bare repo": () => {
      clone("--bare", repo, "shop.git");
      return worktreeOf(path.join(scratch, "shop.git"), "of-bare");
    },
    "a worktree of a bare repo in a folder's .git": () => {
      clone("--bare", repo, "project/.git");
      return worktreeOf(path.join(scratch, "project"), "project/tree");
    },
    "a worktree whose main checkout has a separate git folder": () => {
      clone(`--separate-git-dir=${path.join(scratch, "store")}`, repo, "apart");
      return worktreeOf(path.join(scratch, "apart"), "of-apart");
    },
    "a worktree whose main checkout has a separate git folder named .git": () => {
      mkdirSync(path.join(scratch, "store"));
      clone(`--separate-git-dir=${path.join(scratch, "store", ".git")}`, repo, "apart");
      return worktreeOf(path.join(scratch, "apart"), "of-apart");
    },
    "a worktree whose main checkout had its git folder moved to a .git among other files": () => {
      clone(repo, "apart");
      mkdirSync(path.join(scratch, "store"));
      writeFileSync(path.join(scratch, "store", "notes.txt"), "Not of the repo.\n");
      git(path.join(scratch, "apart"), "init", "-q", `--separate-git-dir=${path.join(scratch, "store", ".git")}`);
      return worktreeOf(path.join(scratch, "apart"), "of-apart");
    },
    "a worktree whose main checkout is missing": () => {
      clone(`--separate-git-dir=${path.join(scratch, "store")}`, repo, "apart");
      const top = worktreeOf(path.join(scratch, "apart"), "of-missing");
      rmSync(path.join(scratch, "apart"), { recursive: true });
      return top;
    },
    "a submodule": () => {
      const outer = path.join(scratch, "outer");
      gitRepo(outer, { "a.ts": "export const a = 1;\n" });
      git(outer, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", repo, "shop");
      return path.join(outer, "shop");
    },
    "a worktree of a submodule": () => worktreeOf(KEEPING["a submodule"]!(), "of-submodule"),
    "a main checkout": () => {
      clone(repo, "copy");
      return path.join(scratch, "copy");
    },
  };

  for (const [name, make] of Object.entries(KEEPING)) {
    test(`${name}: the command, the MCP server and the package agree`, async () => {
      const top = make();
      await index(top);
      expect(existsSync(ownFile(top))).toBe(true);
      expect(graphDbPath(top)).toBe(ownFile(top));
      expect(await finds("total", top)).toMatchObject({ commit: first, repo: top });
      expect(JSON.stringify(await new GraphSession(top).call("code_graph_find", { query: "total" }))).toContain(`commit\\":\\"${first}`);
      // The one graph made, so none lies in a git folder or beside a missing checkout.
      const graphs = readdirSync(scratch, { recursive: true, encoding: "utf8" }).filter((file) => path.basename(file) === "graph.db");
      expect(graphs.map((file) => path.join(scratch, file))).toEqual([ownFile(top)]);
    });
  }

  test("a worktree git can no longer read, as its main checkout was deleted whole", () => {
    const linked = worktree("fix");
    rmSync(repo, { recursive: true });
    expect(graphDbPath(linked)).toBe(ownFile(linked));
  });
});

describe("graphDbPath", () => {
  test("gives a worktree its main checkout's file when some tracked files are deleted there, and when none was ever checked out", () => {
    const linked = worktree("fix");
    rmSync(path.join(repo, "src"), { recursive: true });
    rmSync(path.join(repo, ".gitignore"));
    expect(graphDbPath(linked)).toBe(ownFile(repo));

    const empty = path.join(scratch, "empty");
    git(scratch, "clone", "-q", "--no-checkout", repo, empty);
    git(empty, "worktree", "add", "-q", "--detach", path.join(scratch, "of-empty"));
    expect(graphDbPath(path.join(scratch, "of-empty"))).toBe(ownFile(empty));
  });

  test("gives a linked worktree its main checkout's file, only at its top, in the default folder and with no repo named", () => {
    const linked = worktree("fix");
    expect(graphDbPath(linked)).toBe(ownFile(repo));
    expect(graphDbPath(`${linked}/`)).toBe(ownFile(repo));
    expect(graphDbPath(path.join(linked, "src"))).toBe(ownFile(path.join(linked, "src")));
    for (const dataDir of [".acme", ".code-graph"]) expect(graphDbPath(linked, null, dataDir)).toBe(path.join(linked, dataDir, "graph.db"));
    expect(graphDbPath(linked, "org/api")).toBe(path.join(linked, ".code-graph/graphs/org/api.db"));
    // A repo of a workspace that is itself a worktree keeps the workspace's file.
    expect(graphDbPath(scratch, "fix")).toBe(path.join(scratch, ".code-graph/graphs/fix.db"));
    expect(graphDbPath(repo)).toBe(ownFile(repo));
    expect(graphDbPath(scratch)).toBe(ownFile(scratch));
  });
});

describe("the declared rows when index builds nothing", () => {
  const shop = (db: Database) => db.query("SELECT status, file_count, checked_sha FROM areas WHERE name = 'shop'").get();
  const concept = (db: Database) => db.query("SELECT status, checked_sha FROM concepts").get();
  let linked: string;
  let gone: string;

  beforeEach(async () => {
    await index();
    await withDb((db) => declare(db, first));
    linked = worktree("fix");
    git(linked, "rm", "-q", "src/shop.ts", "tests/shop.test.ts");
    git(linked, "commit", "-q", "-m", "remove");
    gone = git(linked, "rev-parse", "HEAD");
  });

  test("follow an index in a worktree, and the next index in the main checkout brings them back", async () => {
    await index(linked);
    expect(await withDb(shop)).toEqual({ status: "broken", file_count: 0, checked_sha: gone });
    expect(await withDb(concept)).toEqual({ status: "broken", checked_sha: gone });
    const rows = await withDb((db) => rowsOf(db, MAIN_LAYER));

    expect(await index()).toMatchObject({ current: true, layer: MAIN_LAYER });
    expect(await withDb(shop)).toEqual({ status: "ok", file_count: 1, checked_sha: first });
    expect(await withDb(concept)).toEqual({ status: "verified", checked_sha: first });
    // Nothing was built, and a write is checked against the main checkout's layer again.
    const { layers: _, ...kept } = await withDb((db) => rowsOf(db, MAIN_LAYER));
    const { layers: __, ...were } = rows;
    expect(kept).toEqual(were);
    await withDb((db) => expect(upsertArea(db, HUMAN, { name: "again", purpose: "The shop.", include: ["src/shop.ts"], exclude: [] }, first)).toHaveProperty("area"));

    // The layer built last is left as it is, its time too.
    const builtAt = () => withDb((db) => db.query("SELECT layer, built_at FROM layers ORDER BY layer").all());
    const times = await builtAt();
    await index();
    expect(await builtAt()).toEqual(times);
  });

  test("come back though the worktree is gone and its layer dropped by that index", async () => {
    await index(linked);
    git(repo, "worktree", "remove", linked);
    expect(await index()).toMatchObject({ current: true });
    expect(await layers()).toEqual([MAIN_LAYER]);
    expect(await withDb(shop)).toEqual({ status: "ok", file_count: 1, checked_sha: first });
  });

  test("of a host's graph are changed by neither, nor is a layer's time", async () => {
    await asHost((db) => buildLayer(db, repo, first, BASE_LAYER, { strategy: "name-based" }));
    const before = await withDb(declared);
    await index(linked);
    await index();
    expect(await withDb(declared)).toEqual(before);
  });

  test("of a marked graph with no base stay as the last build left them", async () => {
    await index(linked);
    await asHost(() => {});
    const state = () => withDb((db) => [declared(db), db.query("SELECT * FROM layers ORDER BY layer").all()]);
    const before = await state();
    expect(await index()).toMatchObject({ current: true });
    expect(await state()).toEqual(before);
  });
});
