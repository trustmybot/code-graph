// `code-graph diff` (trustmybot/code-graph#24): on a small Python repo with two commits, the symbols
// the candidate added, removed and changed, each changed or removed one with its callers on the base
// and its tests, each changed one with the calls it gained and lost; the layers it leaves in
// graph.db; and git diff's forms, each comparing the sides `git diff` compares with the same
// arguments, the index and the working folder included. Each runs the Rust binary (tests/unit/rust-cli.ts).
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "../rust-cli.ts";
import { openSqlite } from "../../lib/graph-file.ts";
import { lookupSymbol, openGraphDb, testsFor } from "../../../src/index.ts";
import { git } from "../../lib/git.ts";
import { dependencyFolder } from "../../lib/pinned-tools.ts";
import { commitFiles, gitRepo } from "../../lib/project.ts";
import { MAIN_LAYER } from "../../lib/values.ts";
import { privateStateDir } from "../../lib/private-folder.ts";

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

async function cg(args: string[], cwd = repo, env: Record<string, string> = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd, env });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

type Symbol = { qualifiedName: string; kind: string; path: string; startLine: number | null; endLine: number | null; signature: string };
type Caller = { qualifiedName: string; kind: string; path: string; line: number | null; edge: string };
type MayCaller = Caller & { rule: string; label: string };
type Reference = { qualifiedName: string; kind: string; path: string; line: number | null };
type Edge = { edge: string; path: string; kind: string; qualifiedName: string };
type Cut<T> = { total: number; items: T[] };
type References = { callers: Cut<Caller>; possibleCallers: Cut<MayCaller>; testCallers: Cut<Caller>; readers: Cut<Caller>; writers: Cut<Caller>; unresolved: Cut<Reference>; tests: Cut<string> };
type Removed = References & { symbol: Symbol };
type Changed = References & { base: Symbol; candidate: Symbol; why: string[]; gained: Cut<Edge>; lost: Cut<Edge> };
type Side = { ref: string; source: "commit" | "index" | "working-folder"; commit: string; layer: string };
type Answer = {
  repo: string;
  base: Side;
  candidate: Side;
  strategy: string;
  added: Cut<Symbol>;
  removed: Cut<Removed>;
  changed: Cut<Changed>;
  filesWithoutSymbols: Cut<string>;
};

async function diffJson(...args: string[]): Promise<Answer> {
  const run = await cg(["diff", "--strategy", "name-based", "--json", ...args]);
  expect(run.err).toBe("");
  expect(run.code).toBe(0);
  return JSON.parse(run.out) as Answer;
}

/** The files of every symbol the answer lists, sorted. */
const listedFiles = (answer: Answer) =>
  [...new Set([...answer.added.items.map((s) => s.path), ...answer.removed.items.map((r) => r.symbol.path), ...answer.changed.items.map((c) => c.base.path)])].sort();

/** The files `git diff --name-only <args>` lists, sorted. */
const gitDiffFiles = (...args: string[]) =>
  git(repo, "diff", "--name-only", "--no-renames", ...args)
    .split("\n")
    .filter((f) => f !== "")
    .sort();

/** The tree a commit holds. */
const treeOf = (commit: string) => git(repo, "rev-parse", `${commit}^{tree}`);

/**
 * Stages a new file, changes a tracked one only in the working folder and leaves an untracked one,
 * so the index, the working folder and HEAD each hold another tree.
 */
function changeIndexAndWorkingFolder(): void {
  writeFileSync(path.join(repo, "staged.py"), lines("def staged():", "    return 6"));
  git(repo, "add", "staged.py");
  writeFileSync(path.join(repo, "app.py"), BASE["app.py"] + lines("", "", "def later():", "    return 7"));
  writeFileSync(path.join(repo, "untracked.py"), lines("def untracked():", "    return 8"));
}

/** What a diff must leave as it was: the status, the index file's bytes, the refs, HEAD and the files. */
function repoState() {
  const read = (file: string) => readFileSync(path.join(repo, file)).toString("base64");
  const index = read(".git/index");
  return {
    index,
    status: git(repo, "--no-optional-locks", "status", "--porcelain"),
    refs: git(repo, "for-each-ref"),
    head: git(repo, "rev-parse", "HEAD"),
    symbolicHead: git(repo, "symbolic-ref", "HEAD"),
    files: ["app.py", "staged.py", "untracked.py", "shop.py"].map(read),
  };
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

  test("a changed or removed symbol lists its production callers on the base, may edges apart, its test callers apart, and its tests", async () => {
    const answer = await diffJson("HEAD~1", "HEAD");
    const row = (c: Caller) => `${c.path}#${c.qualifiedName}:${c.line} ${c.edge}`;
    const gone = answer.removed.items.find((r) => r.symbol.qualifiedName === "gone")!;
    expect(gone.callers.items.map(row)).toEqual(["app.py#main:5 calls"]);
    expect(gone.callers.total).toBe(1);
    expect(gone.testCallers.items.map(row)).toEqual(["tests/test_shop.py#test_gone:9 calls"]);
    expect(gone.testCallers.total).toBe(1);
    expect(gone.possibleCallers).toEqual({ total: 0, items: [] });
    expect(gone.tests.items).toEqual(["tests/test_shop.py"]);
    const edited = answer.changed.items[0]!;
    expect(edited.callers.items.map((c) => `${c.path}#${c.qualifiedName}`)).toEqual(["app.py#main"]);
    expect(edited.testCallers.items.map((c) => `${c.path}#${c.qualifiedName}`)).toEqual(["tests/test_shop.py#test_edited"]);
    expect(edited.possibleCallers.total).toBe(0);
    expect(edited.tests.items).toEqual(["tests/test_shop.py"]);
    const text = await cg(["diff", "HEAD~1", "HEAD", "--strategy", "name-based"]);
    expect(text.code).toBe(0);
    expect(text.out).toContain(`HEAD~1 (${base.slice(0, 12)}, layer diff:${base}) -> HEAD (${candidate.slice(0, 12)}, layer diff:${candidate}): 1 added, 3 removed, 1 changed`);
    expect(text.out).toContain("\n    callers (1):\n      function app.py#main:5 (calls)\n    test callers (1):\n      function tests/test_shop.py#test_gone:9 (calls)\n");
    expect(text.out).toContain("\n    tests (1):\n      tests/test_shop.py");
  });

  test("a changed Python class constant lists its production readers and writers apart, and a test that reads it as a test caller", async () => {
    commitFiles(
      repo,
      {
        "conf.py": lines("class Config:", "    RATE = 2", "", "", "def setup():", "    Config.RATE = 5"),
        "pricing.py": lines("from conf import Config", "", "", "def price():", "    return Config.RATE * 10"),
        "tests/test_conf.py": lines("from conf import Config", "", "", "def test_rate():", "    assert Config.RATE == 2"),
      },
      "constant",
    );
    commitFiles(repo, { "conf.py": lines("class Config:", "    RATE = 3", "", "", "def setup():", "    Config.RATE = 5") }, "new rate");
    const answer = await diffJson("HEAD~1", "HEAD");
    const rate = answer.changed.items.find((c) => c.base.qualifiedName === "Config.RATE")!;
    expect(rate.base.kind).toBe("field");
    expect(rate.readers).toEqual({ total: 1, items: [{ path: "pricing.py", line: 5, qualifiedName: "price", kind: "function", edge: "reads_field" }] });
    expect(rate.writers).toEqual({ total: 1, items: [{ path: "conf.py", line: 6, qualifiedName: "setup", kind: "function", edge: "writes_field" }] });
    expect(rate.testCallers).toEqual({ total: 1, items: [{ path: "tests/test_conf.py", line: 5, qualifiedName: "test_rate", kind: "function", edge: "reads_field" }] });
    expect(rate.callers.total).toBe(0);
    expect(rate.possibleCallers.total).toBe(0);
    const text = await cg(["diff", "HEAD~1", "HEAD", "--strategy", "name-based"]);
    expect(text.code).toBe(0);
    expect(text.out).toContain(
      [
        "    test callers (1):",
        "      function tests/test_conf.py#test_rate:5 (reads_field)",
        "    readers (1):",
        "      function pricing.py#price:5 (reads_field)",
        "    writers (1):",
        "      function conf.py#setup:6 (writes_field)",
      ].join("\n"),
    );
  });

  test("a changed or removed symbol counts the unresolved references to its name on the base, as its card does, in a row of their own", async () => {
    const mirror = (...load: string[]) => lines("class Mirror:", ...load, "", "    def quiet(self):", `        return ${load.length}`);
    const before = commitFiles(
      repo,
      {
        "mirror.py": mirror("    def release(self):", "        return 1", "", "    def load(self):", "        return 2"),
        "sync.py": lines("def push(mirror):", "    mirror.release()", "    return mirror.load()", "", "", "def pull(mirror):", "    mirror.release()"),
      },
      "mirror",
    );
    const after = commitFiles(repo, { "mirror.py": mirror("    def load(self):", "        return 3"), "sync.py": lines("def push(mirror):", "    return mirror.load()") }, "no release");
    const answer = await diffJson(before, after);
    const release = answer.removed.items.find((r) => r.symbol.qualifiedName === "Mirror.release")!;
    const changed = (name: string) => answer.changed.items.find((c) => c.base.qualifiedName === name)!;
    expect(release.callers.total).toBe(0);
    expect(release.unresolved).toEqual({
      total: 2,
      items: [
        { qualifiedName: "push", kind: "function", path: "sync.py", line: 2 },
        { qualifiedName: "pull", kind: "function", path: "sync.py", line: 7 },
      ],
    });
    expect(changed("Mirror.load").unresolved).toEqual({ total: 1, items: [{ qualifiedName: "push", kind: "function", path: "sync.py", line: 3 }] });
    expect(changed("Mirror.quiet").unresolved).toEqual({ total: 0, items: [] });
    const db = openGraphDb(repo);
    try {
      for (const [name, unresolved] of [
        ["Mirror.release", release.unresolved],
        ["Mirror.load", changed("Mirror.load").unresolved],
        ["Mirror.quiet", changed("Mirror.quiet").unresolved],
      ] as const) {
        const card = lookupSymbol(db, answer.base.layer, name).cards[0]!;
        expect({ total: card.unresolved.count, items: card.unresolved.sample }).toEqual(unresolved);
      }
    } finally {
      db.close();
    }
    const text = await cg(["diff", before, after, "--strategy", "name-based"]);
    expect(text.code).toBe(0);
    const blockOf = (name: string) => text.out.split(/\n(?=  \S)/).find((block) => block.includes(`#${name} (`))!;
    expect(blockOf("Mirror.release")).toContain(
      ["", "    unresolved references to its name, which may or may not mean it (2):", "      function sync.py#push:2", "      function sync.py#pull:7"].join("\n"),
    );
    expect(blockOf("Mirror.release")).not.toContain("callers");
    expect(blockOf("Mirror.load")).toContain("unresolved references to its name, which may or may not mean it (1):");
    expect(blockOf("Mirror.quiet")).not.toContain("unresolved");
  });

  test.each(["name-based", "type-based"])("a call proven to reach a library is no unresolved reference to a symbol of its name, in the diff as on the card (%s)", async (strategy) => {
    const registry = (value: number) => lines("export class Registry {", `  get(key: string): number { return key.length + ${value}; }`, "}");
    const use = lines(
      "const seen = new Map<string, number>();",
      'export function library() { return seen.get("a"); }',
      "",
      'export function unknown(registry: any) { return registry.get("b"); }',
    );
    // The compiler's default library has no Map, so the project names one that does.
    const tsconfig = JSON.stringify({ compilerOptions: { target: "ES2022" } });
    const before = commitFiles(repo, { "registry.ts": registry(1), "tsconfig.json": tsconfig, "use.ts": use }, "registry");
    const after = commitFiles(repo, { "registry.ts": registry(2) }, "another value");
    // A state folder of its own, with the TypeScript compiler and with installs off: a type-based
    // build would install the tools it misses.
    const stateDir = privateStateDir();
    mkdirSync(path.join(stateDir, "tools"), { recursive: true });
    symlinkSync(dependencyFolder("typescript5"), path.join(stateDir, "tools", "typescript"), "dir");
    writeFileSync(path.join(stateDir, "tools.json"), JSON.stringify({ install: false }));
    const run = await cg(["diff", before, after, "--json", "--strategy", strategy], repo, { CODE_GRAPH_STATE_DIR: stateDir });
    expect(run.code).toBe(0);
    const answer = JSON.parse(run.out) as Answer;
    const get = answer.changed.items.find((c) => c.base.qualifiedName === "Registry.get")!;
    expect(get.unresolved).toEqual({ total: 1, items: [{ qualifiedName: "unknown", kind: "function", path: "use.ts", line: 4 }] });
    const db = openGraphDb(repo);
    try {
      const states = db.query("SELECT line, call_state, strategy FROM edges WHERE layer = ? AND dst_name = 'get' ORDER BY line").all(answer.base.layer);
      expect(states).toEqual([
        { line: 2, call_state: "external", strategy },
        { line: 4, call_state: "unresolved", strategy },
      ]);
      const card = lookupSymbol(db, answer.base.layer, "Registry.get").cards[0]!;
      expect({ total: card.unresolved.count, items: card.unresolved.sample }).toEqual(get.unresolved);
    } finally {
      db.close();
    }
  });

  test("a changed or removed class lists the tests tests-for gives for it on each layer, those of its methods included", async () => {
    const shape = (name: string, factor: number) => lines(`class ${name}:`, "    @staticmethod", "    def scale(x):", `        return x * ${factor}`);
    // Each test reaches the class only through a function that calls its method.
    const area = (module: string, name: string) => lines(`from ${module} import ${name}`, "", "", `def ${module}_area():`, `    return ${name}.scale(1)`);
    const testOf = (module: string, test: string) => lines(`from ${module}_area import ${module}_area`, "", "", `def ${test}():`, `    assert ${module}_area()`);
    const before = commitFiles(
      repo,
      {
        "box.py": shape("Box", 2),
        "box_area.py": area("box", "Box"),
        "jar.py": shape("Jar", 2),
        "jar_area.py": area("jar", "Jar"),
        "tests/test_box.py": testOf("box", "test_box"),
        "tests/test_jar.py": testOf("jar", "test_jar"),
      },
      "shapes",
    );
    for (const file of ["jar.py", "jar_area.py", "tests/test_box.py", "tests/test_jar.py"]) rmSync(path.join(repo, file));
    const after = commitFiles(repo, { "box.py": shape("Box", 3), "tests/test_box_again.py": testOf("box", "test_box_again") }, "one shape");
    const answer = await diffJson(before, after);
    const box = answer.changed.items.find((c) => c.base.qualifiedName === "Box")!;
    const jar = answer.removed.items.find((r) => r.symbol.qualifiedName === "Jar")!;
    expect(box.tests.items).toEqual(["tests/test_box.py", "tests/test_box_again.py"]);
    expect(jar.tests.items).toEqual(["tests/test_jar.py"]);
    const db = openGraphDb(repo);
    try {
      const tests = (layer: string, name: string) => testsFor(db, layer, [name]).tests.map((t) => t.test);
      expect([...tests(answer.base.layer, "Box"), ...tests(answer.candidate.layer, "Box")].sort()).toEqual(box.tests.items);
      expect(tests(answer.base.layer, "Jar")).toEqual(jar.tests.items);
    } finally {
      db.close();
    }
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

  test("leaves the checkout's layer as it was; a second diff of other commits keeps the first run's diff layers", async () => {
    expect((await cg(["index", "--ref", "HEAD~1", "--strategy", "name-based"])).code).toBe(0);
    const ownLayer = layers().find((l) => l.layer === MAIN_LAYER)!;
    expect(ownLayer.commit_sha).toBe(base);
    // The checkout's layer holds the base commit: the diff reads it and builds only the candidate.
    const first = await diffJson("HEAD~1", "HEAD");
    expect(first.base.layer).toBe(MAIN_LAYER);
    expect(first.candidate.layer).toBe(`diff:${candidate}`);
    expect(layers().map((l) => l.layer)).toEqual([MAIN_LAYER, `diff:${candidate}`]);
    const third = commitFiles(repo, { "extra.py": lines("def extra():", "    return 5") }, "third");
    const second = await diffJson(candidate, third);
    expect(named(second.added.items)).toEqual(["extra.py#extra"]);
    expect(layers().map((l) => l.layer)).toEqual([MAIN_LAYER, `diff:${candidate}`, `diff:${third}`].sort());
    // A run comparing other commits leaves the first run's layer, which a concurrent first run may still read.
    const latest = await diffJson(base, third);
    expect(latest.base.layer).toBe(MAIN_LAYER);
    expect(layers().map((l) => l.layer)).toEqual([MAIN_LAYER, `diff:${candidate}`, `diff:${third}`].sort());
    expect(layers().find((l) => l.layer === MAIN_LAYER)).toEqual(ownLayer);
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

  test("a ref that names no commit fails with a message naming it; more than two sides is a usage error", async () => {
    const missing = await cg(["diff", "HEAD", "no-such-ref"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toBe(`code-graph diff: no-such-ref names no commit in ${repo}`);
    const forms =
      "diff takes git diff's forms: <commit> <commit>, <commit>..<commit>, <commit>...<commit>, <commit> (against the working folder), none (the index against the working folder) or --cached [<commit>] (against the index), each then [-- <path>...]";
    const three = await cg(["diff", "HEAD~1", "HEAD", "main"]);
    expect(three.code).toBe(2);
    expect(three.err).toStartWith(`code-graph diff: ${forms}; got 3 commits: HEAD~1 HEAD main\nUsage: code-graph diff`);
    const range = await cg(["diff", "HEAD~1..HEAD..main"]);
    expect(range.code).toBe(2);
    expect(range.err).toStartWith(`code-graph diff: ${forms}; HEAD~1..HEAD..main has more than two sides\n`);
    const cached = await cg(["diff", "--cached", "HEAD~1", "HEAD"]);
    expect(cached.code).toBe(2);
    expect(cached.err).toStartWith(`code-graph diff: ${forms}; --cached takes at most one commit, got HEAD~1 HEAD\n`);
    for (const option of ["--no-index", "--stat", "-M"]) {
      const other = await cg(["diff", option, "HEAD~1", "HEAD"]);
      expect(other.code).toBe(2);
      expect(other.err).toStartWith(`code-graph diff: ${forms}; ${option} is not one of them\n`);
    }
    const help = await cg(["diff", "--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toStartWith("Usage: code-graph diff [<commit> [<commit>] | <commit>..<commit> | <commit>...<commit> | --cached [<commit>]] [-- <path>...]");
    for (const form of ["diff <a> <b>, diff <a>..<b>", "diff <a>...<b>", "diff <a>  ", "diff  ", "diff --cached [<a>]", "-- <path>..."]) {
      expect(help.out).toContain(form);
    }
    // The cleanup rule: this run's diff layers, the 4 newest and any built within the last hour stay.
    expect(help.out).toContain("Of the diff layers,\n  it keeps this run's, the 4 built most recently and any built within the last hour, and drops the\n  rest.");
    expect(help.out).not.toContain("latest run");
  });

  test("docs/USAGE.md's Commands section lists diff's forms", () => {
    const page = readFileSync(path.join(import.meta.dir, "..", "..", "..", "docs", "USAGE.md"), "utf8");
    const usage = page.slice(page.indexOf("## Commands"), page.indexOf("## Languages"));
    expect(usage).toContain("code-graph diff main...HEAD -- src");
    expect(usage).toContain("<a> <b>, <a>..<b>, <a>...<b>, <a>, none, --cached [<a>], then -- <path>...");
  });
});

describe("code-graph diff takes git diff's forms", () => {
  test("diff A B and diff A..B compare commit A against commit B", async () => {
    const two = await diffJson("HEAD~1", "HEAD");
    const range = await diffJson("HEAD~1..HEAD");
    expect(two.base).toMatchObject({ ref: "HEAD~1", source: "commit", commit: base });
    expect(two.candidate).toMatchObject({ ref: "HEAD", source: "commit", commit: candidate });
    expect(range.base).toEqual(two.base);
    expect(range.candidate).toEqual(two.candidate);
    expect({ ...range, base: null, candidate: null }).toEqual({ ...two, base: null, candidate: null });
    expect(listedFiles(two)).toEqual(gitDiffFiles("HEAD~1", "HEAD"));
    expect(listedFiles(range)).toEqual(gitDiffFiles("HEAD~1..HEAD"));
  });

  test("diff A...B compares the merge base of A and B against B", async () => {
    git(repo, "checkout", "-q", "-b", "side", base);
    const side = commitFiles(repo, { "side.py": lines("def branch():", "    return 9") }, "side");
    git(repo, "checkout", "-q", "main");
    const forward = await diffJson("main...side");
    expect(forward.base).toMatchObject({ ref: "the merge base of main and side", source: "commit", commit: base });
    expect(forward.candidate).toMatchObject({ ref: "side", source: "commit", commit: side });
    expect(named(forward.added.items)).toEqual(["side.py#branch"]);
    expect(forward.removed.total + forward.changed.total).toBe(0);
    expect(listedFiles(forward)).toEqual(gitDiffFiles("main...side"));
    // main..side compares main itself, so it lists what main added as removed.
    const twoDots = await diffJson("main..side");
    expect(twoDots.base.commit).toBe(candidate);
    expect(listedFiles(twoDots)).toEqual(gitDiffFiles("main..side"));
    expect(named(twoDots.removed.items.map((r) => r.symbol))).toContain("shop.py#fresh");
    const back = await diffJson("side...main");
    expect(back.base.commit).toBe(base);
    expect(listedFiles(back)).toEqual(gitDiffFiles("side...main"));
    const text = await cg(["diff", "main...side", "--strategy", "name-based"]);
    expect(text.out).toStartWith(`the merge base of main and side (${base.slice(0, 12)}, layer diff:${base}) -> side (${side.slice(0, 12)}, layer diff:${side}): 1 added, 0 removed, 0 changed`);
  });

  test("diff A compares commit A against the working folder's tracked files", async () => {
    changeIndexAndWorkingFolder();
    const answer = await diffJson("HEAD");
    expect(answer.base).toMatchObject({ ref: "HEAD", source: "commit", commit: candidate });
    expect(answer.candidate).toMatchObject({ ref: "working folder", source: "working-folder" });
    expect(answer.candidate.layer).toBe(`diff:${answer.candidate.commit}`);
    expect(named(answer.added.items)).toEqual(["app.py#later", "staged.py#staged"]);
    expect(listedFiles(answer)).toEqual(gitDiffFiles("HEAD"));
    expect(listedFiles(await diffJson("HEAD~1"))).toEqual(gitDiffFiles("HEAD~1"));
    const text = await cg(["diff", "HEAD", "--strategy", "name-based"]);
    expect(text.out).toStartWith(`HEAD (${candidate.slice(0, 12)}, layer ${answer.base.layer}) -> working folder (${answer.candidate.commit.slice(0, 12)}, layer ${answer.candidate.layer}): 2 added, 0 removed, 0 changed`);
  });

  test("diff with no commit compares the index against the working folder; untracked files are left out", async () => {
    changeIndexAndWorkingFolder();
    const answer = await diffJson();
    expect(answer.base).toMatchObject({ ref: "index", source: "index" });
    expect(answer.candidate).toMatchObject({ ref: "working folder", source: "working-folder" });
    expect(named(answer.added.items)).toEqual(["app.py#later"]);
    expect(answer.removed.total + answer.changed.total).toBe(0);
    expect(listedFiles(answer)).toEqual(gitDiffFiles());
    // The index side holds the tree the index stages, as git write-tree writes it.
    const staged = git(repo, "ls-files", "-s").split("\n").length;
    expect(git(repo, "ls-tree", "-r", answer.base.commit).split("\n").length).toBe(staged);
    expect(git(repo, "rev-parse", `${answer.base.commit}^`)).toBe(candidate);
    const text = await cg(["diff", "--strategy", "name-based"]);
    expect(text.out).toStartWith(`index (${answer.base.commit.slice(0, 12)}, layer ${answer.base.layer}) -> working folder (${answer.candidate.commit.slice(0, 12)}, layer ${answer.candidate.layer}): 1 added, 0 removed, 0 changed`);
  });

  test("diff with no commit lists a same-size edit made in the second its file was staged", async () => {
    // A file's change time cannot be set, so git must not compare it: only the times set here decide.
    git(repo, "config", "core.trustctime", "false");
    const shop = path.join(repo, "shop.py");
    const stagedAt = 1_600_000_000;
    writeFileSync(shop, CANDIDATE_SHOP.replace("return 4", "return 5"));
    utimesSync(shop, stagedAt, stagedAt);
    git(repo, "add", "shop.py");
    utimesSync(path.join(repo, ".git", "index"), stagedAt, stagedAt);
    writeFileSync(shop, CANDIDATE_SHOP.replace("return 4", "return 6"));
    utimesSync(shop, stagedAt, stagedAt);

    const answer = await diffJson();
    expect(answer.changed.items.map((c) => c.candidate.qualifiedName)).toEqual(["fresh"]);
    expect(listedFiles(answer)).toEqual(["shop.py"]);
  });

  test("diff --cached [A] and --staged compare commit A, default HEAD, against the index", async () => {
    changeIndexAndWorkingFolder();
    const cached = await diffJson("--cached");
    expect(cached.base).toMatchObject({ ref: "HEAD", source: "commit", commit: candidate });
    expect(cached.candidate).toMatchObject({ ref: "index", source: "index" });
    expect(named(cached.added.items)).toEqual(["staged.py#staged"]);
    expect(listedFiles(cached)).toEqual(gitDiffFiles("--cached"));
    const staged = await diffJson("--staged", "HEAD~1");
    expect(staged.base).toMatchObject({ ref: "HEAD~1", source: "commit", commit: base });
    expect(staged.candidate).toEqual(cached.candidate);
    expect(named(staged.added.items)).toEqual(["shop.py#fresh", "staged.py#staged"]);
    expect(listedFiles(staged)).toEqual(gitDiffFiles("--staged", "HEAD~1"));
    // The index side holds what the index stages, not the working folder's change to app.py.
    expect(treeOf(cached.candidate.commit)).not.toBe(treeOf((await diffJson("HEAD")).candidate.commit));
  });

  test("-- <path>... lists only the symbols in those paths, while callers and tests outside them still show", async () => {
    const shop = await diffJson("HEAD~1", "HEAD", "--", "shop.py");
    expect(named(shop.removed.items.map((r) => r.symbol))).toEqual(["shop.py#gone"]);
    expect(named(shop.added.items)).toEqual(["shop.py#fresh"]);
    expect(named(shop.changed.items.map((c) => c.base))).toEqual(["shop.py#edited"]);
    const gone = shop.removed.items[0]!;
    expect(gone.callers.items.map((c) => `${c.path}#${c.qualifiedName}`)).toEqual(["app.py#main"]);
    expect(gone.testCallers.items.map((c) => `${c.path}#${c.qualifiedName}`)).toEqual(["tests/test_shop.py#test_gone"]);
    expect(gone.tests.items).toEqual(["tests/test_shop.py"]);
    expect(listedFiles(shop)).toEqual(gitDiffFiles("HEAD~1", "HEAD", "--", "shop.py"));
    // A folder or a glob names the files under it, as git's pathspec does; one with no change lists nothing.
    expect(listedFiles(await diffJson("HEAD~1", "HEAD", "--", "*.py", "tests"))).toEqual(gitDiffFiles("HEAD~1", "HEAD", "--", "*.py", "tests"));
    const tests = await diffJson("HEAD~1", "HEAD", "--", "tests");
    expect([tests.added.total, tests.removed.total, tests.changed.total]).toEqual([0, 0, 0]);
    // A path is read from the current folder, as git reads it.
    const run = await cg(["diff", "HEAD~1", "HEAD", "--strategy", "name-based", "--json", "--", "../util.py"], path.join(repo, "tests"));
    expect(run.code).toBe(0);
    const util = JSON.parse(run.out) as Answer;
    expect(named(util.removed.items.map((r) => r.symbol))).toEqual(["util.py#doomed", "util.py#spare"]);
    expect(util.removed.items[0]!.callers.items.map((c) => `${c.path}#${c.qualifiedName}`)).toEqual(["user.py#use"]);
    // With the working-folder form too.
    changeIndexAndWorkingFolder();
    const working = await diffJson("HEAD", "--", "app.py");
    expect(named(working.added.items)).toEqual(["app.py#later"]);
  });

  test("building the index and working-folder sides leaves the index, HEAD, refs and files as they were", async () => {
    changeIndexAndWorkingFolder();
    const before = repoState();
    await diffJson();
    await diffJson("--cached");
    await diffJson("HEAD~1");
    expect(repoState()).toEqual(before);
  });

  test("no repo hook runs on the copy of the index, and the user's index stays byte for byte", async () => {
    const marker = path.join(scratch, "hook-ran");
    const hooks = path.join(repo, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    for (const hook of ["post-index-change", "pre-commit", "post-commit"]) {
      writeFileSync(path.join(hooks, hook), `#!/bin/sh\necho ${hook} >> '${marker}'\n`, { mode: 0o755 });
    }
    // The hook runs when git writes an index, as it would on the temp copy without the guard.
    changeIndexAndWorkingFolder();
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    const before = repoState();
    await diffJson();
    await diffJson("--cached");
    await diffJson("HEAD~1");
    expect(existsSync(marker)).toBe(false);
    expect(repoState()).toEqual(before);
  });

  test("during a merge conflict the index forms fail naming the unmerged paths, and two commits still compare", async () => {
    git(repo, "checkout", "-q", "-b", "side", base);
    commitFiles(repo, { "shop.py": lines("def gone():", "    return 10") }, "side");
    git(repo, "checkout", "-q", "main");
    expect(() => git(repo, "merge", "-q", "side")).toThrow();
    const index = readFileSync(path.join(repo, ".git", "index")).toString("base64");
    for (const args of [[], ["--cached"], ["--staged", "HEAD~1"]]) {
      const run = await cg(["diff", ...args]);
      expect(run.code).toBe(1);
      expect(run.err).toBe(
        `code-graph diff: the index of ${repo} has unmerged paths, as in a merge conflict: shop.py; resolve them before comparing the index, or compare a commit against the working folder or two commits, such as diff HEAD, diff HEAD <commit> or diff <commit>...<commit>`,
      );
    }
    expect(readFileSync(path.join(repo, ".git", "index")).toString("base64")).toBe(index);
    const merged = await diffJson("main...side");
    expect(merged.base.commit).toBe(base);
    expect(named(merged.changed.items.map((c) => c.base))).toEqual(["shop.py#gone"]);
  });

  test("during a merge conflict diff HEAD compares HEAD against the working folder, conflict markers included, and leaves the index as it was", async () => {
    git(repo, "checkout", "-q", "-b", "side", base);
    commitFiles(repo, { "shop.py": lines("def gone():", "    return 10") }, "side");
    git(repo, "checkout", "-q", "main");
    expect(() => git(repo, "merge", "-q", "side")).toThrow();
    const conflicted = readFileSync(path.join(repo, "shop.py"), "utf8");
    expect(conflicted).toContain("<<<<<<<");
    const state = () => ({
      index: readFileSync(path.join(repo, ".git", "index")).toString("base64"),
      status: git(repo, "--no-optional-locks", "status", "--porcelain"),
      head: git(repo, "rev-parse", "HEAD"),
      shop: readFileSync(path.join(repo, "shop.py"), "utf8"),
    });
    const before = state();
    const run = await cg(["diff", "--strategy", "name-based", "--json", "HEAD"]);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    const answer = JSON.parse(run.out) as Answer;
    expect(answer.base).toMatchObject({ ref: "HEAD", source: "commit", commit: candidate });
    expect(answer.candidate.source).toBe("working-folder");
    const tree = git(repo, "rev-parse", `${answer.candidate.commit}^{tree}`);
    expect(git(repo, "cat-file", "-p", `${tree}:shop.py`)).toBe(conflicted.trimEnd());
    const touched = [...answer.added.items, ...answer.removed.items.map((r) => r.symbol), ...answer.changed.items.map((c) => c.candidate)];
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.every((s) => s.path === "shop.py")).toBe(true);
    expect(state()).toEqual(before);
  });

  test("an unchanged working folder reuses its diff layer on a rerun; a change builds a new one", async () => {
    changeIndexAndWorkingFolder();
    const first = await diffJson();
    const db = openSqlite(path.join(repo, ".code-graph", "graph.db"));
    try {
      // A count the reuse check does not read: a rebuild writes it again, a reuse keeps it.
      db.run("UPDATE layers SET files = 999");
    } finally {
      db.close();
    }
    const again = await diffJson();
    expect(again).toEqual(first);
    const db2 = openSqlite(path.join(repo, ".code-graph", "graph.db"));
    try {
      expect(db2.query("SELECT layer, files FROM layers ORDER BY layer").all()).toEqual(
        [first.base.layer, first.candidate.layer].sort().map((layer) => ({ layer, files: 999 })),
      );
    } finally {
      db2.close();
    }
    writeFileSync(path.join(repo, "app.py"), BASE["app.py"] + lines("", "", "def later():", "    return 70"));
    const changed = await diffJson();
    expect(changed.candidate.commit).not.toBe(first.candidate.commit);
    expect(changed.base).toEqual(first.base);
  });

  test("a repo with no commit yet cannot use the index or working-folder forms, and says so", async () => {
    const empty = path.join(scratch, "empty");
    mkdirSync(empty);
    git(empty, "init", "-q");
    writeFileSync(path.join(empty, "a.py"), lines("def a():", "    return 1"));
    git(empty, "add", "a.py");
    for (const args of [[], ["--cached"], ["HEAD"]]) {
      const run = await cg(["diff", ...args], empty);
      expect(run.code).toBe(1);
      expect(run.err).toBe(`code-graph diff: ${realpathSync(empty)} has no commit yet; the index and the working folder are compared against HEAD, so commit first`);
    }
  });
  test("a new same-named nested function is the only one added, named with what holds it; a changed file with no symbol is listed apart", async () => {
    const checks = (names: string[]) => lines(...names.flatMap((name, at) => [`export function ${name}() {`, `  const fix = { apply() { return ${at}; } };`, "  return fix;", "}", ""]));
    const before = commitFiles(repo, { "checks.ts": checks(["oldBuildChecks", "sessionEntryChecks"]), "notes.txt": "one\n" }, "checks");
    const after = commitFiles(repo, { "checks.ts": checks(["freshChecks", "oldBuildChecks", "sessionEntryChecks"]).replace(/return (\d); \}/g, (_, n) => `return ${Number(n) - 1}; }`), "notes.txt": "two\n" }, "fresh checks");
    const answer = await diffJson(before, after);
    expect(named(answer.added.items).filter((n) => n.includes("apply"))).toEqual(["checks.ts#freshChecks › apply"]);
    expect(answer.removed.total).toBe(0);
    expect(answer.changed.total).toBe(0);
    expect(answer.filesWithoutSymbols.items).toEqual(["notes.txt"]);
  });
});
