// `code-graph diff <base> <candidate>` (trustmybot/code-graph#24): on a small Python repo with two
// commits, the symbols the candidate added, removed and changed, each changed or removed one with its
// callers on the base and its tests, each changed one with the calls it gained and lost; and the
// layers it leaves in graph.db. Each runs the Rust binary (tests/unit/rust-cli.ts).
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "../rust-cli.ts";
import { openSqlite } from "../../lib/graph-file.ts";
import { commitFiles, gitRepo } from "../../lib/project.ts";

setDefaultTimeout(60_000);

const lines = (...l: string[]) => [...l, ""].join("\n");

const BASE = {
  "shop.py": lines(
    "def gone():",
    "    return 1",
    "",
    "",
    "def edited():",
    "    return old_helper()",
    "",
    "",
    "def old_helper():",
    "    return 2",
    "",
    "",
    "def new_helper():",
    "    return 3",
    "",
    "",
    "def moved():",
    "    return 3",
  ),
  "app.py": lines("from shop import edited, gone", "", "", "def main():", "    return gone() + edited()"),
  "tests/test_shop.py": lines("from shop import edited, gone", "", "", "def test_edited():", "    assert edited() == 2", "", "", "def test_gone():", "    assert gone() == 1"),
  "util.py": lines("def doomed():", "    return 0", "", "", "def spare():", "    return 1"),
  "user.py": lines("from util import doomed, spare", "", "", "def use():", "    return doomed() + spare()"),
};

/** `gone` removed, `edited` calling new_helper instead of old_helper, `moved` pushed down by blank lines, `fresh` added. */
const CANDIDATE_SHOP = lines(
  "# the shop",
  "",
  "",
  "def edited():",
  "    return new_helper()",
  "",
  "",
  "def old_helper():",
  "    return 2",
  "",
  "",
  "def new_helper():",
  "    return 3",
  "",
  "",
  "",
  "",
  "def moved():",
  "    return 3",
  "",
  "",
  "def fresh():",
  "    return 4",
);

let scratch: string;
let repo: string;
let base: string;
let candidate: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-diff-")));
  repo = path.join(scratch, "shop");
  base = gitRepo(repo, BASE);
  rmSync(path.join(repo, "util.py"));
  candidate = commitFiles(repo, { "shop.py": CANDIDATE_SHOP }, "second");
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

type Run = { code: number; out: string; err: string };

async function cg(args: string[]): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd: repo });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

type Symbol = { qualifiedName: string; kind: string; path: string; startLine: number | null; endLine: number | null; signature: string };
type Caller = { qualifiedName: string; kind: string; path: string; line: number | null; edge: string };
type MayCaller = Caller & { rule: string; label: string };
type Edge = { edge: string; path: string; kind: string; qualifiedName: string };
type Cut<T> = { total: number; items: T[] };
type Removed = { symbol: Symbol; callers: Cut<Caller>; mayCallers: Cut<MayCaller>; tests: Cut<string> };
type Changed = { base: Symbol; candidate: Symbol; why: string[]; callers: Cut<Caller>; mayCallers: Cut<MayCaller>; tests: Cut<string>; gained: Cut<Edge>; lost: Cut<Edge> };
type Answer = {
  repo: string;
  base: { ref: string; commit: string; layer: string };
  candidate: { ref: string; commit: string; layer: string };
  strategy: string;
  added: Cut<Symbol>;
  removed: Cut<Removed>;
  changed: Cut<Changed>;
};

async function diffJson(...args: string[]): Promise<Answer> {
  const run = await cg(["diff", ...args, "--strategy", "name-based", "--json"]);
  expect(run.err).toBe("");
  expect(run.code).toBe(0);
  return JSON.parse(run.out) as Answer;
}

const named = (symbols: { qualifiedName: string; path: string }[]) => symbols.map((s) => `${s.path}#${s.qualifiedName}`);

/** The layers graph.db holds, with the commit and build time of each. */
function layers(): { layer: string; commit_sha: string; built_at: string }[] {
  const db = openSqlite(path.join(repo, ".code-graph", "graph.db"));
  try {
    return db.query("SELECT layer, commit_sha, built_at FROM layers ORDER BY layer").all() as { layer: string; commit_sha: string; built_at: string }[];
  } finally {
    db.close();
  }
}

describe("code-graph diff", () => {
  test("lists the added, removed and changed symbols; one that only moved is not listed", async () => {
    const answer = await diffJson("HEAD~1", "HEAD");
    expect(answer.base).toMatchObject({ ref: "HEAD~1", commit: base });
    expect(answer.candidate).toMatchObject({ ref: "HEAD", commit: candidate });
    expect(named(answer.added.items)).toEqual(["shop.py#fresh"]);
    expect(answer.added.total).toBe(1);
    expect(named(answer.removed.items.map((r) => r.symbol))).toEqual(["shop.py#gone", "util.py#doomed", "util.py#spare"]);
    expect(named(answer.changed.items.map((c) => c.base))).toEqual(["shop.py#edited"]);
    expect(answer.changed.items[0]!.why).toEqual(["text"]);
    const all = [...answer.added.items, ...answer.removed.items.map((r) => r.symbol), ...answer.changed.items.map((c) => c.base)];
    expect(named(all)).not.toContain("shop.py#moved");
  });

  test("a changed or removed symbol lists its callers on the base, may edges apart, and its tests", async () => {
    const answer = await diffJson("HEAD~1", "HEAD");
    const gone = answer.removed.items.find((r) => r.symbol.qualifiedName === "gone")!;
    expect(gone.callers.items.map((c) => `${c.path}#${c.qualifiedName}:${c.line} ${c.edge}`)).toEqual(["app.py#main:5 calls", "tests/test_shop.py#test_gone:9 calls"]);
    expect(gone.callers.total).toBe(2);
    expect(gone.mayCallers).toEqual({ total: 0, items: [] });
    expect(gone.tests.items).toEqual(["tests/test_shop.py"]);
    const edited = answer.changed.items[0]!;
    expect(edited.callers.items.map((c) => `${c.path}#${c.qualifiedName}`)).toEqual(["app.py#main", "tests/test_shop.py#test_edited"]);
    expect(edited.mayCallers.total).toBe(0);
    expect(edited.tests.items).toEqual(["tests/test_shop.py"]);
    const text = await cg(["diff", "HEAD~1", "HEAD", "--strategy", "name-based"]);
    expect(text.code).toBe(0);
    expect(text.out).toContain(`HEAD~1 (${base.slice(0, 12)}) -> HEAD (${candidate.slice(0, 12)}): 1 added, 3 removed, 1 changed`);
    expect(text.out).toContain("\n    callers (2):\n      function app.py#main:5 (calls)\n");
    expect(text.out).toContain("\n    tests (1):\n      tests/test_shop.py");
  });

  test("a changed symbol lists the call it gained and the one it lost", async () => {
    const edited = (await diffJson("HEAD~1", "HEAD")).changed.items[0]!;
    expect(edited.gained.items).toEqual([{ edge: "calls", path: "shop.py", kind: "function", qualifiedName: "new_helper" }]);
    expect(edited.lost.items).toEqual([{ edge: "calls", path: "shop.py", kind: "function", qualifiedName: "old_helper" }]);
    expect(edited.gained.total).toBe(1);
    expect(edited.lost.total).toBe(1);
  });

  test("a file deleted in the candidate has every symbol removed, each with its callers on the base", async () => {
    const answer = await diffJson("HEAD~1", "HEAD");
    const util = answer.removed.items.filter((r) => r.symbol.path === "util.py");
    expect(util.map((r) => [r.symbol.qualifiedName, r.callers.items.map((c) => `${c.path}#${c.qualifiedName}`)])).toEqual([
      ["doomed", ["user.py#use"]],
      ["spare", ["user.py#use"]],
    ]);
  });

  test("leaves the base layer as it was; a second diff of other commits keeps the first run's diff layers", async () => {
    expect((await cg(["index", "--ref", "HEAD~1", "--strategy", "name-based"])).code).toBe(0);
    const baseLayer = layers().find((l) => l.layer === "base")!;
    expect(baseLayer.commit_sha).toBe(base);
    // The base layer holds the base commit: the diff reads it and builds only the candidate.
    const first = await diffJson("HEAD~1", "HEAD");
    expect(first.base.layer).toBe("base");
    expect(first.candidate.layer).toBe(`diff:${candidate}`);
    expect(layers().map((l) => l.layer)).toEqual(["base", `diff:${candidate}`]);
    const third = commitFiles(repo, { "extra.py": lines("def extra():", "    return 5") }, "third");
    const second = await diffJson(candidate, third);
    expect(named(second.added.items)).toEqual(["extra.py#extra"]);
    expect(layers().map((l) => l.layer)).toEqual(["base", `diff:${candidate}`, `diff:${third}`].sort());
    // A run comparing other commits leaves the first run's layer, which a concurrent first run may still read.
    const latest = await diffJson(base, third);
    expect(latest.base.layer).toBe("base");
    expect(layers().map((l) => l.layer)).toEqual(["base", `diff:${candidate}`, `diff:${third}`].sort());
    expect(layers().find((l) => l.layer === "base")).toEqual(baseLayer);
  });

  test("a rerun of the same diff reuses its diff layers without rebuilding them, refreshes their built time and gives the same answer", async () => {
    const first = await diffJson("HEAD~1", "HEAD");
    expect(first.base.layer).toBe(`diff:${base}`);
    expect(first.candidate.layer).toBe(`diff:${candidate}`);
    const built = layers();
    expect(built.map((l) => l.layer)).toEqual([`diff:${base}`, `diff:${candidate}`].sort());
    // A count the reuse check does not read: a rebuild writes it again, a reuse keeps it.
    const db = openSqlite(path.join(repo, ".code-graph", "graph.db"));
    try {
      db.run("UPDATE layers SET files = 999");
    } finally {
      db.close();
    }
    const again = await diffJson("HEAD~1", "HEAD");
    expect(again).toEqual(first);
    const reused = layers();
    expect(reused.map((l) => [l.layer, l.commit_sha])).toEqual(built.map((l) => [l.layer, l.commit_sha]));
    reused.forEach((l, i) => expect(l.built_at >= built[i]!.built_at).toBe(true));
    const db2 = openSqlite(path.join(repo, ".code-graph", "graph.db"));
    try {
      expect(db2.query("SELECT DISTINCT files FROM layers").all()).toEqual([{ files: 999 }]);
    } finally {
      db2.close();
    }
  });

  test("a ref that names no commit fails with a message naming it; a missing commit is a usage error", async () => {
    const missing = await cg(["diff", "HEAD", "no-such-ref"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toBe(`code-graph diff: no-such-ref names no commit in ${repo}`);
    const one = await cg(["diff", "HEAD"]);
    expect(one.code).toBe(2);
    expect(one.err).toStartWith("code-graph diff: diff takes a base and a candidate commit, got HEAD\nUsage: code-graph diff");
    const help = await cg(["diff", "--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toStartWith("Usage: code-graph diff <base> <candidate>");
  });
});
